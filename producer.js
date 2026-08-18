/**
 * QStash event producer for DominoPub.
 *
 * Publishes a sample business event (order) to RECEIVER_PUBLIC_URL via
 * Upstash QStash `Client.publish()`. QStash then POSTs the payload to the
 * receiver, which writes a Domino document through DRAPI.
 *
 * Delivery options (delay, retries, notBefore) can be set from the CLI:
 *
 *   node producer.js
 *   node producer.js --delay 10s --retries 3
 *   node producer.js --not-before 1735689600
 *   node producer.js --direct          # local: POST receiver, skip QStash
 *
 * When QSTASH_TOKEN is still the placeholder value, this script falls back
 * to a direct HTTP POST so `npm run publish:event` works against mock-drapi
 * without an Upstash account.
 */

import "dotenv/config";
import axios from "axios";
import { Client } from "@upstash/qstash";

const QSTASH_URL = process.env.QSTASH_URL || "https://qstash-us-east-1.upstash.io";
const QSTASH_TOKEN = process.env.QSTASH_TOKEN || "";
const DESTINATION = process.env.RECEIVER_PUBLIC_URL || "http://localhost:8080/api/events";

/**
 * Parse `node producer.js --delay 10s --retries 3 --direct` style flags.
 *
 * @param {string[]} argv
 * @returns {{ delay?: string, retries?: number, retryDelay?: string, notBefore?: number, direct: boolean }}
 */
function parseArgs(argv) {
  const opts = { direct: false };

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = argv[i + 1];

    if (flag === "--direct") {
      opts.direct = true;
      continue;
    }
    if (flag === "--delay" && next) {
      opts.delay = next;
      i += 1;
      continue;
    }
    if (flag === "--retries" && next) {
      opts.retries = Number(next);
      i += 1;
      continue;
    }
    if (flag === "--retry-delay" && next) {
      opts.retryDelay = next;
      i += 1;
      continue;
    }
    if ((flag === "--not-before" || flag === "--notBefore") && next) {
      opts.notBefore = Number(next);
      i += 1;
    }
  }

  return opts;
}

/**
 * Sample order event. Extra CLI tokens after flags are ignored so operators
 * can wrap this script and swap the body later without touching QStash options.
 *
 * @returns {Record<string, unknown>}
 */
function buildSampleEvent() {
  const orderId = `ORD-${Date.now()}`;
  return {
    eventType: "order.created",
    orderId,
    customerName: "Acme Corp",
    amount: 1499.0,
    currency: "USD",
    timestamp: new Date().toISOString(),
  };
}

/**
 * True when the token is unset or still the committed placeholder.
 *
 * @param {string} token
 * @returns {boolean}
 */
function isPlaceholderToken(token) {
  return !token || token.startsWith("your_");
}

/**
 * Publish through QStash. `publish` (not publishJSON) is used so the Content-Type
 * and raw body are explicit — matching what Receiver.verify() hashes on delivery.
 *
 * @param {Record<string, unknown>} event
 * @param {ReturnType<typeof parseArgs>} opts
 */
async function publishViaQstash(event, opts) {
  const client = new Client({
    baseUrl: QSTASH_URL,
    token: QSTASH_TOKEN,
  });

  const publishOpts = {
    url: DESTINATION,
    body: JSON.stringify(event),
    headers: {
      "Content-Type": "application/json",
      // Free ngrok serves an HTML interstitial unless this header is present.
      "ngrok-skip-browser-warning": "1",
    },
  };

  if (opts.delay) publishOpts.delay = opts.delay;
  if (Number.isFinite(opts.retries)) publishOpts.retries = opts.retries;
  if (opts.retryDelay) publishOpts.retryDelay = opts.retryDelay;
  if (Number.isFinite(opts.notBefore)) publishOpts.notBefore = opts.notBefore;

  const result = await client.publish(publishOpts);
  console.log("[producer] published via QStash");
  console.log(JSON.stringify({ destination: DESTINATION, event, result, options: opts }, null, 2));
}

/**
 * POST the event straight at the receiver. Use this (or the placeholder-token
 * fallback) when QStash cannot reach localhost. Requires SKIP_SIGNATURE_VERIFY=true.
 *
 * @param {Record<string, unknown>} event
 */
async function publishDirect(event) {
  const response = await axios.post(DESTINATION, event, {
    headers: { "Content-Type": "application/json" },
    validateStatus: () => true,
    timeout: 15_000,
  });

  console.log("[producer] published directly (QStash bypass)");
  console.log(
    JSON.stringify(
      { destination: DESTINATION, event, status: response.status, body: response.data },
      null,
      2,
    ),
  );

  if (response.status < 200 || response.status >= 300) {
    process.exitCode = 1;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const event = buildSampleEvent();
  const useDirect = opts.direct || isPlaceholderToken(QSTASH_TOKEN);

  if (useDirect && !opts.direct && isPlaceholderToken(QSTASH_TOKEN)) {
    console.warn(
      "[producer] QSTASH_TOKEN is a placeholder — posting directly to the receiver.\n" +
        "            Set a real token (and a public RECEIVER_PUBLIC_URL) to go through QStash.\n" +
        "            Receiver must run with SKIP_SIGNATURE_VERIFY=true for this path.",
    );
  }

  if (useDirect) {
    await publishDirect(event);
    return;
  }

  await publishViaQstash(event, opts);
}

main().catch((error) => {
  console.error("[producer] failed:", error.message);
  process.exitCode = 1;
});
