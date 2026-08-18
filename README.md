# DominoPub

Node.js prototype that uses **Upstash QStash** as an HTTP-first message publisher/queue and bridges incoming webhooks to **HCL Domino REST (DRAPI / Keep)**.

```text
producer.js  --publish-->  QStash  --signed POST-->  receiver.js  --JWT + POST /document-->  Domino Keep
                                              \--direct (local)-->/
```

Developer: Stuart McKay, HCLSoftware 2026

## Layout

```text
DominoPub/
├── receiver.js       # Express webhook: verify QStash, write DRAPI document
├── producer.js       # Client.publish() sample order events
├── mock-drapi.js     # Local Keep stand-in on :8880
├── .env.example      # Copy to .env (never commit .env)
└── package.json
```

| Script | Command |
| --- | --- |
| Mock Keep | `npm run start:mock-drapi` |
| Event receiver | `npm run start:receiver` |
| Publish a sample order | `npm run publish:event` |

Requires **Node.js 18+**.

## Quick start (local, no Upstash)

```bash
git clone https://github.com/mckaystu/DominoPub.git
cd DominoPub
cp .env.example .env
npm install
```

Leave these running in two terminals:

```bash
npm run start:mock-drapi
npm run start:receiver
```

Then publish:

```bash
npm run publish:event
```

Placeholder `QSTASH_TOKEN` values make the producer POST straight at `http://localhost:8080/api/events`. A successful run returns HTTP **201** and a mock `@unid`.

Run every `npm` command from **this directory** (`DominoPub/`), not from a parent `dist/` or repo root.

## Environment

Copy `.env.example` to `.env`. Do not commit `.env`.

| Variable | Purpose |
| --- | --- |
| `QSTASH_URL` | QStash API base (regional), e.g. `https://qstash-us-east-1.upstash.io` |
| `QSTASH_TOKEN` | QStash publish token |
| `QSTASH_CURRENT_SIGNING_KEY` | Current webhook signing key |
| `QSTASH_NEXT_SIGNING_KEY` | Next key (rotation) |
| `RECEIVER_PORT` | Local Express port (default `8080`) |
| `RECEIVER_PUBLIC_URL` | URL QStash POSTs to, including `/api/events` |
| `SKIP_SIGNATURE_VERIFY` | `true` for local `--direct` publishes only |
| `DRAPI_BASE_URL` | Keep host, e.g. `http://localhost:8880` (paths `/api/v1/...` are appended) |
| `DRAPI_DATASOURCE` | Keep scope name (default `customers`) |
| `DRAPI_FORM` | Notes form name written on the document (default `Order`) |
| `DRAPI_USER` / `DRAPI_PASSWORD` | Password-grant credentials for `POST /api/v1/auth` |

## QStash over a public tunnel (ngrok)

QStash cannot reach `localhost`. Expose the receiver with HTTPS, then put that URL in `RECEIVER_PUBLIC_URL`.

### 1. Install ngrok

Two **separate** commands. Do not wrap the authtoken in `<angle brackets>` — zsh treats `<` as redirection.

```bash
brew install ngrok/ngrok/ngrok
```

Copy the token from [dashboard.ngrok.com/get-started/your-authtoken](https://dashboard.ngrok.com/get-started/your-authtoken), then:

```bash
ngrok config add-authtoken YOUR_AUTHTOKEN_HERE
```

### 2. Start local services

```bash
npm run start:mock-drapi    # terminal 1 — keep running
npm run start:receiver      # terminal 2 — keep running
```

### 3. Open the tunnel

```bash
ngrok http 8080             # terminal 3 — keep running
```

Ngrok prints a forwarding line:

```text
Forwarding  https://a1b2c3d4.ngrok-free.app -> http://localhost:8080
```

### 4. Point `.env` at the tunnel

Use the **https** host plus the webhook path:

```bash
RECEIVER_PUBLIC_URL=https://a1b2c3d4.ngrok-free.app/api/events
SKIP_SIGNATURE_VERIFY=false
```

Set real `QSTASH_TOKEN`, `QSTASH_CURRENT_SIGNING_KEY`, and `QSTASH_NEXT_SIGNING_KEY` from the [Upstash QStash console](https://console.upstash.com/). Restart the receiver so it reloads `.env`. Signature verification uses this public URL.

On the free ngrok plan the hostname changes every time you restart ngrok. Update `RECEIVER_PUBLIC_URL` and restart the receiver after each new tunnel.

### 5. Publish through QStash

```bash
npm run publish:event
node producer.js --delay 10s --retries 3
node producer.js --retry-delay "pow(2, retried) * 1000"
node producer.js --not-before 1735689600
```

QStash retries on non-2xx. The receiver returns **201** only after Keep accepts the document, and **502** if DRAPI fails so the message is retried.

Force a local POST (skip QStash) even with real keys:

```bash
node producer.js --direct
```

`--direct` requires `SKIP_SIGNATURE_VERIFY=true`.

## Live Domino Keep

Point `DRAPI_*` at a real Keep server instead of the mock:

```bash
DRAPI_BASE_URL=https://your-domino-host:8880
DRAPI_DATASOURCE=customers
DRAPI_FORM=Order
DRAPI_USER=DominoAdmin
DRAPI_PASSWORD=...
```

`DRAPI_BASE_URL` is the host (and port). The receiver appends `/api/v1/auth` and `/api/v1/document`. Do not set it to `/admin/ui`.

## DRAPI contract

| Step | Method | Path | Notes |
| --- | --- | --- | --- |
| Auth | `POST` | `/api/v1/auth` | `{ username, password }` → `{ bearer, expSeconds }` |
| Create | `POST` | `/api/v1/document?dataSource=customers` | Body includes `Form=Order`. Bearer cached; one retry on HTTP 401. |

Mock Keep echoes `@unid` with HTTP **201**.

Sample event body from `producer.js`:

```json
{
  "eventType": "order.created",
  "orderId": "ORD-1735689600000",
  "customerName": "Acme Corp",
  "amount": 1499,
  "currency": "USD",
  "timestamp": "2026-08-18T01:48:27.622Z"
}
```

## Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| `cd: no such file or directory: DominoPub` | Shell is not in `projects/agents`. Use the absolute path. |
| `Missing script: "start:receiver"` | `npm run` was not executed inside `DominoPub/` (no matching `package.json`). |
| `zsh: parse error near '\n'` on ngrok auth | Authtoken was wrapped in `<...>`. Paste the token with no angle brackets. |
| Producer says “QStash bypass” | `QSTASH_TOKEN` is still the placeholder. Expected for local demo. |
| QStash publish works but receiver never fires | `RECEIVER_PUBLIC_URL` is still `localhost`, or ngrok is down, or the receiver was not restarted after `.env` changed. |
| Signature verification fails | `SKIP_SIGNATURE_VERIFY` must be `false` for real QStash; `RECEIVER_PUBLIC_URL` must match the URL QStash POSTs to. |
| Ngrok returns an HTML interstitial | Free-plan browser warning. Producer sends `ngrok-skip-browser-warning` on QStash publishes. |
| DRAPI 401 after a while | Token expired. Receiver refreshes the bearer and retries once. Restart mock-drapi to drop all tokens and exercise that path. |
