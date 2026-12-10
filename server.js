/* Local API over the same core the browser uses. node server.js, then curl it. */
const http = require('node:http');
const { create, memoryStore } = require('./core/ledger.js');

const ledger = create({ store: memoryStore(), latency: 40 });
const PORT = process.env.PORT || 4000;

const routes = {
  'GET /health': () => ({ ok: true, service: 'ledgerline' }),
  'GET /state': () => ledger.state,
  'POST /charges': body => ledger.charge({ key: body.key, amount: body.amount, faults: body.faults || [] }),
  'POST /refunds': body => ledger.refund(body.chargeId, body.amount, body.key),
  'POST /webhooks/inbound': body => ledger.inbound(body),
  'POST /webhooks/outbound/verify': () => ledger.verifyOutbound(),
  'POST /reconcile': () => ({ mismatches: ledger.reconcile() })
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const key = req.method + ' ' + url.pathname;
  const handler = routes[key];
  if (!handler) { res.writeHead(404, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'not found' })); }
  let raw = '';
  for await (const chunk of req) raw += chunk;
  let body = {};
  if (raw) { try { body = JSON.parse(raw); } catch (e) { res.writeHead(400, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'invalid json' })); } }
  try {
    const out = await handler(body);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(out));
  } catch (e) {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
});

if (require.main === module) server.listen(PORT, () => console.log('ledgerline api on http://localhost:' + PORT));
module.exports = server;
