/**
 * QStash event receiver and HCL Domino REST (DRAPI) bridge.
 *
 * QStash delivers signed HTTP POSTs to /api/events. After verifying the
 * Upstash-Signature header, this process maps the business event onto a
 * Domino document create:
 *
 *   POST {DRAPI_BASE_URL}/api/v1/document?dataSource={DRAPI_DATASOURCE}
 *
 * Auth against Keep is a password-grant JWT (POST /api/v1/auth). The bearer
 * is cached in process memory and refreshed on 401 so a token expiry does
 * not drop the inbound QStash message.
 *
 * Return 2xx to QStash only after Domino accepts the document. Any other
 * status causes QStash to retry according to the publish options.
 */

import "dotenv/config";
import express from "express";
import axios from "axios";
import { Receiver } from "@upstash/qstash";

const PORT = Number(process.env.RECEIVER_PORT || 8080);
const PUBLIC_URL = process.env.RECEIVER_PUBLIC_URL || `http://localhost:${PORT}/api/events`;

const DRAPI_BASE_URL = (process.env.DRAPI_BASE_URL || "http://localhost:8880").replace(/\/$/, "");
const DRAPI_DATASOURCE = process.env.DRAPI_DATASOURCE || "customers";
const DRAPI_FORM = process.env.DRAPI_FORM || "Order";
const DRAPI_USER = process.env.DRAPI_USER || "DominoAdmin";
const DRAPI_PASSWORD = process.env.DRAPI_PASSWORD || "";

const CURRENT_KEY = process.env.QSTASH_CURRENT_SIGNING_KEY || "";
const NEXT_KEY = process.env.QSTASH_NEXT_SIGNING_KEY || "";

/**
 * True when env looks like the committed placeholder, or the operator
 * explicitly opted out of signature checks for local --direct publishes.
 *
 * @param {string | undefined} value
 * @returns {boolean}
 */
function isPlaceholder(value) {
  return !value || value.startsWith("your_");
}

const SKIP_SIGNATURE_VERIFY =
  process.env.SKIP_SIGNATURE_VERIFY === "true" ||
  (isPlaceholder(CURRENT_KEY) && isPlaceholder(NEXT_KEY));

const qstashReceiver = SKIP_SIGNATURE_VERIFY
  ? null
  : new Receiver({
      currentSigningKey: CURRENT_KEY,
      nextSigningKey: NEXT_KEY,
    });

/** @type {{ bearer: string, expiresAt: number } | null} */
let cachedToken = null;

const drapi = axios.create({
  baseURL: DRAPI_BASE_URL,
  timeout: 15_000,
  headers: { Accept: "application/json", "Content-Type": "application/json" },
  validateStatus: () => true,
});

/**
 * Exchange Domino HTTP credentials for a Keep JWT and cache it until near expiry.
 *
 * @returns {Promise<string>}
 */
async function obtainBearerToken() {
  const response = await drapi.post("/api/v1/auth", {
    username: DRAPI_USER,
    password: DRAPI_PASSWORD,
  });

  if (response.status < 200 || response.status >= 300) {
    throw new Error(
      `DRAPI auth failed HTTP ${response.status}: ${JSON.stringify(response.data)}`,
    );
  }

  const bearer = String(response.data?.bearer || response.data?.token || "");
  if (!bearer) {
    throw new Error("DRAPI auth response did not include a bearer token");
  }

  const ttlSeconds = Number(response.data?.expSeconds ?? response.data?.expireSeconds ?? 3600);
  const safetyWindowMs = 30_000;
  cachedToken = {
    bearer,
    expiresAt: Date.now() + Math.max(ttlSeconds, 60) * 1000 - safetyWindowMs,
  };

  return bearer;
}

/**
 * Return a cached bearer, refreshing if it is missing or about to expire.
 *
 * @returns {Promise<string>}
 */
async function getBearerToken() {
  if (cachedToken && Date.now() < cachedToken.expiresAt) {
    return cachedToken.bearer;
  }
  return obtainBearerToken();
}

/**
 * Map a QStash business event onto a Keep document body.
 *
 * @param {Record<string, unknown>} event
 * @param {string | undefined} messageId
 * @returns {Record<string, unknown>}
 */
function toDominoDocument(event, messageId) {
  return {
    Form: DRAPI_FORM,
    OrderId: event.orderId ?? event.OrderId,
    CustomerName: event.customerName ?? event.CustomerName,
    Amount: event.amount ?? event.Amount,
    Currency: event.currency ?? event.Currency ?? "USD",
    EventType: event.eventType ?? event.EventType ?? "order.created",
    EventTimestamp: event.timestamp ?? event.Timestamp ?? new Date().toISOString(),
    QStashMessageId: messageId ?? null,
  };
}

/**
 * POST a document to Keep. On HTTP 401, drop the cache, re-auth, and retry once.
 *
 * @param {Record<string, unknown>} document
 * @returns {Promise<{ status: number, data: unknown }>}
 */
async function createDominoDocument(document) {
  const url = `/api/v1/document?dataSource=${encodeURIComponent(DRAPI_DATASOURCE)}`;

  const attempt = async (bearer) =>
    drapi.post(url, document, {
      headers: { Authorization: `Bearer ${bearer}` },
    });

  let bearer = await getBearerToken();
  let response = await attempt(bearer);

  if (response.status === 401) {
    console.warn("[receiver] DRAPI returned 401 — refreshing bearer and retrying once");
    cachedToken = null;
    bearer = await obtainBearerToken();
    response = await attempt(bearer);
  }

  return { status: response.status, data: response.data };
}

/**
 * Verify the Upstash-Signature JWT against the raw request body.
 *
 * @param {import("express").Request} req
 * @param {string} rawBody
 * @returns {Promise<boolean>}
 */
async function verifyQstashSignature(req, rawBody) {
  if (SKIP_SIGNATURE_VERIFY) {
    return true;
  }

  const signature = req.headers["upstash-signature"];
  if (!signature || typeof signature !== "string") {
    return false;
  }

  try {
    await qstashReceiver.verify({
      signature,
      body: rawBody,
      url: PUBLIC_URL,
    });
    return true;
  } catch (error) {
    console.warn("[receiver] signature verification failed:", error.message);
    return false;
  }
}

const app = express();

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "dominopub-receiver",
    skipSignatureVerify: SKIP_SIGNATURE_VERIFY,
    drapi: DRAPI_BASE_URL,
    dataSource: DRAPI_DATASOURCE,
    form: DRAPI_FORM,
  });
});

// Raw body is required: QStash signs the exact bytes, not a re-serialized JSON object.
app.post("/api/events", express.raw({ type: "*/*", limit: "1mb" }), async (req, res) => {
  const rawBody = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : String(req.body ?? "");

  const valid = await verifyQstashSignature(req, rawBody);
  if (!valid) {
    return res.status(401).json({ ok: false, error: "invalid or missing Upstash-Signature" });
  }

  let event;
  try {
    event = rawBody ? JSON.parse(rawBody) : {};
  } catch {
    return res.status(400).json({ ok: false, error: "event payload is not valid JSON" });
  }

  const messageId = req.headers["upstash-message-id"];
  const document = toDominoDocument(event, typeof messageId === "string" ? messageId : undefined);

  try {
    const result = await createDominoDocument(document);
    if (result.status < 200 || result.status >= 300) {
      console.error("[receiver] DRAPI document create failed", result.status, result.data);
      return res.status(502).json({
        ok: false,
        error: "DRAPI document create failed",
        drapiStatus: result.status,
        drapiBody: result.data,
      });
    }

    const unid = result.data?.["@unid"] ?? null;
    console.log(`[receiver] wrote ${DRAPI_FORM} to ${DRAPI_DATASOURCE} unid=${unid}`);
    return res.status(201).json({ ok: true, unid, drapi: result.data });
  } catch (error) {
    console.error("[receiver] DRAPI bridge error:", error.message);
    return res.status(502).json({ ok: false, error: error.message });
  }
});

app.listen(PORT, () => {
  console.log(`[receiver] listening on http://localhost:${PORT}`);
  console.log(`[receiver] webhook  POST ${PUBLIC_URL}`);
  console.log(`[receiver] signature verify: ${SKIP_SIGNATURE_VERIFY ? "SKIPPED (local)" : "enabled"}`);
  console.log(`[receiver] DRAPI     ${DRAPI_BASE_URL}/api/v1/document?dataSource=${DRAPI_DATASOURCE}`);
});
