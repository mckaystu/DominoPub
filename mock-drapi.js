/**
 * Mock HCL Domino REST API (Keep / DRAPI) for local DominoPub development.
 *
 * Listens on the host/port from DRAPI_BASE_URL (default http://localhost:8880) and
 * implements the two endpoints the QStash receiver needs:
 *
 *   POST /api/v1/auth      — username/password → JWT-style bearer token
 *   POST /api/v1/document  — create a document in a named dataSource (scope)
 *
 * Token store is in-memory. Restarting this process invalidates all bearers,
 * which is a convenient way to exercise the receiver's 401-retry path.
 */

import "dotenv/config";
import crypto from "node:crypto";
import express from "express";

const DEFAULT_BASE = "http://localhost:8880";
const baseUrl = new URL(process.env.DRAPI_BASE_URL || DEFAULT_BASE);
const PORT = Number(baseUrl.port || 8880);

const EXPECTED_USER = process.env.DRAPI_USER || "DominoAdmin";
const EXPECTED_PASSWORD = process.env.DRAPI_PASSWORD || "password123";

/** @type {Map<string, { username: string, expiresAt: number }>} */
const tokens = new Map();

const TOKEN_TTL_SECONDS = 3600;

const app = express();
app.use(express.json({ limit: "1mb" }));

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "mock-drapi", tokens: tokens.size });
});

/**
 * Password grant used by Domino Keep Swagger UI and Hippo's POST /auth.
 * Request:  { "username": "...", "password": "..." }
 * Response: { "bearer": "...", "expire": ISO-8601, "expSeconds": number }
 */
app.post("/api/v1/auth", (req, res) => {
  const username = String(req.body?.username ?? "");
  const password = String(req.body?.password ?? "");

  if (!username || !password) {
    return res.status(400).json({
      message: "username and password are required",
      status: 400,
      errorId: 4000,
    });
  }

  if (username !== EXPECTED_USER || password !== EXPECTED_PASSWORD) {
    return res.status(401).json({
      message: "Unwelcome visitor",
      status: 401,
      errorId: 9999,
    });
  }

  const bearer = crypto.randomBytes(24).toString("hex");
  const expSeconds = TOKEN_TTL_SECONDS;
  const expiresAt = Date.now() + expSeconds * 1000;

  tokens.set(bearer, { username, expiresAt });

  return res.status(200).json({
    bearer,
    expire: new Date(expiresAt).toISOString(),
    expSeconds,
  });
});

/**
 * Extract a Bearer token from Authorization, rejecting Basic / missing headers.
 *
 * @param {import("express").Request} req
 * @returns {string | null}
 */
function readBearer(req) {
  const header = req.headers.authorization;
  if (!header || typeof header !== "string") return null;
  const [scheme, token] = header.split(" ");
  if (scheme?.toLowerCase() !== "bearer" || !token) return null;
  return token;
}

/**
 * Create a document in the requested dataSource.
 * Query:  ?dataSource=<scope name>
 * Body:   JSON fields including Form (mirrors Keep POST /document)
 * Auth:   Authorization: Bearer <jwt>
 */
app.post("/api/v1/document", (req, res) => {
  const token = readBearer(req);
  if (!token) {
    return res.status(401).json({
      message: "Unable to find an authentication provider to handle token",
      status: 401,
      errorId: 1133,
    });
  }

  const session = tokens.get(token);
  if (!session || session.expiresAt <= Date.now()) {
    tokens.delete(token);
    return res.status(401).json({
      message: "Unwelcome visitor",
      status: 401,
      errorId: 9999,
    });
  }

  const dataSource = String(req.query.dataSource ?? "");
  if (!dataSource) {
    return res.status(400).json({
      message: "dataSource query parameter is required",
      status: 400,
      errorId: 4001,
    });
  }

  const form = req.body?.Form ?? req.body?.form;
  if (!form) {
    return res.status(400).json({
      message: "Document body must include Form",
      status: 400,
      errorId: 4002,
    });
  }

  const unid = crypto.randomBytes(16).toString("hex").toUpperCase();
  const noteid = `0x${crypto.randomBytes(3).toString("hex").toUpperCase()}`;

  return res.status(201).json({
    "@unid": unid,
    "@noteid": noteid,
    "@created": new Date().toISOString(),
    dataSource,
    Form: form,
    ...req.body,
  });
});

app.use((_req, res) => {
  res.status(404).json({
    message: "This is not the URL you seek!",
    status: 404,
  });
});

app.listen(PORT, () => {
  console.log(`[mock-drapi] listening on ${baseUrl.origin}`);
  console.log(`[mock-drapi] POST ${baseUrl.origin}/api/v1/auth`);
  console.log(`[mock-drapi] POST ${baseUrl.origin}/api/v1/document?dataSource=<scope>`);
});
