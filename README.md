# Ledgerline

A payments engine for businesses that need to be certain they took the money exactly once.

The gateway is simulated inside the project, so the demo is watchable without a merchant account and without moving real money. Every failure mode a real provider throws at you can be triggered on purpose: a dropped response, a duplicate callback, a callback that arrives late, a callback that never arrives, a refund that gets retried.

**Live demo:** https://ledgerline-payments.vercel.app/

## What it proves

| Scene | What you press | What it shows |
| --- | --- | --- |
| Idempotency | Send the same charge twice | One charge at the provider, the same charge id returned both times |
| Retries with backoff | Charge with a dropped response | The engine asks the provider whether it settled before retrying, so the retry cannot double charge |
| Inbound webhooks | Signed, replayed, tampered, 10 minutes late | HMAC-SHA256 over `timestamp.body`, a 5 minute window, and a used-event-id store |
| Outbound webhooks | Send, then verify | The merchant receives a signed event and verifies the signature itself |
| Refunds | 40%, the rest, repeat the key, over-refund | Partial and full refunds are idempotent by their own key and cannot exceed the charge |
| Reconciliation | Run, then let the provider drift | A job that compares engine state against provider reporting and names every mismatch |

## Stack

- Plain ES2020 JavaScript, no framework and no build step for the front end.
- Node 18+ for the API, tests and the core module. Node's built-in `node:test` is the test runner.
- Web Crypto (`crypto.subtle`) for HMAC-SHA256, in both the browser and Node.
- Browser state persists in `localStorage`; the Node API keeps state in memory.

## Run it locally

```bash
git clone https://github.com/KarimAbdelnasser/ledgerline.git
cd ledgerline

# front end (no build step)
python3 -m http.server 8080
# open http://localhost:8080

# API
node server.js            # http://localhost:4000

# tests
node --test test/ledger.test.js
```

## Architecture

```
core/ledger.js     the engine: charges, retries, webhooks, refunds, reconciliation.
                   No DOM, no storage of its own: the caller passes a store, so the
                   same module runs in the browser and in Node.
engine.js          browser adapter: wires core/ledger.js to localStorage.
ui.js              scenarios, controls, ledger tables, event log.
index.html         the page.
style.css          the styles.
server.js          a small HTTP API over the same core, for curl and for tests.
test/ledger.test.js  the test suite.
```

Two invariants hold the design together:

1. **A charge is keyed by the client's idempotency key.** The first request creates the charge; every repeat returns that same charge and never reaches the gateway. This is the only thing that makes a retry safe.
2. **A timeout is not a failure.** When the gateway does not answer, the engine reads the provider's state for that charge before it decides to retry. A blind retry is how double charges happen.

Webhook signatures cover `timestamp + "." + body`, so a signature cannot be replayed against a different body or reused outside the window. Accepted event ids are stored, so a duplicate delivery of the same event is a no-op rather than a second state change.

## API

All endpoints take and return JSON.

```
GET  /health                     { ok, service }
GET  /state                      the whole ledger: charges, provider, refunds, recon

POST /charges                    { key, amount, faults?: ["timeout"|"decline"] }
POST /refunds                    { chargeId, amount, key }
POST /webhooks/inbound           { chargeId, ageSeconds?, tamper?, replayOf? }
POST /webhooks/outbound/verify   verifies the last event sent to the merchant
POST /reconcile                  { mismatches: [...] }
```

Amounts are integers in the currency's minor unit, so 4900 is $49.00.

```bash
curl -s localhost:4000/charges -H 'content-type: application/json' \
  -d '{"key":"order_1","amount":4900}'

curl -s localhost:4000/charges -H 'content-type: application/json' \
  -d '{"key":"order_1","amount":4900}'   # same charge id, no second charge
```

## Tests

```bash
node --test test/ledger.test.js
```

14 tests covering both invariants and every scene: idempotent repeat, same key with a different amount, a dropped response, two drops in a row, a decline that exhausts its attempts, a signed callback applied once, a replay refused, a tampered body refused, a stale callback refused, outbound signature verification, partial then full refund, refund key reuse, over-refund refused, and reconciliation clean then drifted.

## Notes and limits

- This is a simulation, not a payment processor. No card data is collected or stored, no provider account exists, and nothing here moves money.
- The provider state is in memory (API) or `localStorage` (demo). Restarting clears it.
- Amounts are integers in minor units; there is no currency conversion and no multi-currency ledger.
