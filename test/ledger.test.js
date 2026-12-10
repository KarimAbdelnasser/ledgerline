const test = require('node:test');
const assert = require('node:assert');
const { create, memoryStore } = require('../core/ledger.js');

const mk = () => create({ store: memoryStore(), latency: 1 });
const charges = l => Object.values(l.state.charges);
const providerCharges = l => Object.values(l.state.provider);

test('idempotency: the same key twice makes one charge and one provider charge', async () => {
  const l = mk();
  const a = await l.charge({ key: 'order_1', amount: 4900 });
  const b = await l.charge({ key: 'order_1', amount: 4900 });
  assert.strictEqual(a.id, b.id);
  assert.strictEqual(charges(l).length, 1);
  assert.strictEqual(providerCharges(l).length, 1);
  assert.strictEqual(a.state, 'succeeded');
});

test('idempotency: the same key with a different amount still returns the first charge', async () => {
  const l = mk();
  const a = await l.charge({ key: 'k', amount: 1000 });
  const b = await l.charge({ key: 'k', amount: 99000 });
  assert.strictEqual(b.amount, 1000);
  assert.strictEqual(a.id, b.id);
});

test('retry: a dropped response does not double charge', async () => {
  const l = mk();
  const c = await l.charge({ key: 'o2', amount: 12500, faults: ['timeout'] });
  assert.strictEqual(c.state, 'succeeded');
  assert.strictEqual(c.attempts, 1);
  assert.strictEqual(providerCharges(l).length, 1);
});

test('retry: two drops in a row still settle once', async () => {
  const l = mk();
  const c = await l.charge({ key: 'o3', amount: 3000, faults: ['timeout', 'timeout'] });
  assert.strictEqual(c.state, 'succeeded');
  assert.strictEqual(providerCharges(l).length, 1);
});

test('retry: a decline fails after three attempts and never reaches the provider', async () => {
  const l = mk();
  const c = await l.charge({ key: 'o4', amount: 800, faults: ['decline', 'decline', 'decline'] });
  assert.strictEqual(c.state, 'failed');
  assert.strictEqual(c.attempts, 3);
  assert.strictEqual(providerCharges(l).length, 0);
});

test('webhooks: a signed callback is applied once', async () => {
  const l = mk();
  const c = await l.charge({ key: 'o5', amount: 500 });
  const r = await l.inbound({ chargeId: c.id });
  assert.strictEqual(r.ok, true);
});

test('webhooks: a replayed callback is refused', async () => {
  const l = mk();
  const c = await l.charge({ key: 'o6', amount: 500 });
  await l.inbound({ chargeId: c.id });
  const id = Object.keys(l.state.nonces)[0];
  const again = await l.inbound({ chargeId: c.id, replayOf: id });
  assert.strictEqual(again.ok, false);
  assert.strictEqual(again.reason, 'replay');
});

test('webhooks: a tampered body fails the signature check', async () => {
  const l = mk();
  const c = await l.charge({ key: 'o7', amount: 500 });
  const r = await l.inbound({ chargeId: c.id, tamper: true });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'signature');
});

test('webhooks: a callback older than the window is refused', async () => {
  const l = mk();
  const c = await l.charge({ key: 'o8', amount: 500 });
  const r = await l.inbound({ chargeId: c.id, ageSeconds: 600 });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'stale');
});

test('outbound: the merchant can verify the signature it received', async () => {
  const l = mk();
  await l.charge({ key: 'o9', amount: 700 });
  assert.strictEqual(await l.verifyOutbound(), true);
});

test('refunds: partial then the rest, and the state follows', async () => {
  const l = mk();
  const c = await l.charge({ key: 'o10', amount: 10000 });
  l.refund(c.id, 4000, 'rf1');
  assert.strictEqual(l.state.charges.o10.state, 'partially_refunded');
  l.refund(c.id, 6000, 'rf2');
  assert.strictEqual(l.state.charges.o10.state, 'refunded');
  assert.strictEqual(providerCharges(l)[0].refunded, 10000);
});

test('refunds: the same refund key returns the first refund', () => {
  const l = mk();
  return l.charge({ key: 'o11', amount: 5000 }).then(c => {
    const a = l.refund(c.id, 1000, 'rfx');
    const b = l.refund(c.id, 1000, 'rfx');
    assert.strictEqual(a.id, b.id);
    assert.strictEqual(l.state.refunds.length, 1);
    assert.strictEqual(c.refunded, 1000);
  });
});

test('refunds: over-refunding is refused', async () => {
  const l = mk();
  const c = await l.charge({ key: 'o12', amount: 1000 });
  const r = l.refund(c.id, 1500, 'rfy');
  assert.strictEqual(r, null);
  assert.strictEqual(c.refunded, 0);
});

test('reconciliation: clean when both sides agree, and it names every drift', async () => {
  const l = mk();
  await l.charge({ key: 'o13', amount: 2000 });
  assert.deepStrictEqual(l.reconcile(), []);
  l.driftProvider();
  const m = l.reconcile();
  const kinds = m.map(x => x.kind).sort();
  assert.deepStrictEqual(kinds, ['amount_drift', 'unknown_at_engine']);
});
