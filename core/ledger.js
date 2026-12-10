/* Ledgerline core: a payments ledger with idempotency, retries, signed webhooks,
   refunds and reconciliation. Pure logic, no DOM and no storage of its own:
   the caller supplies a store, so the same code runs in the browser and in Node. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Ledgerline = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function createLedger(opts) {
    const o = Object.assign({ providerSecret: 'whsec_provider_sandbox', merchantSecret: 'whsec_merchant_sandbox', maxSkew: 300, latency: 240 }, opts || {});
    const store = o.store || memoryStore();
    let S = load();
    const listeners = [];

    function blank() { return { charges: {}, order: [], provider: {}, refunds: [], log: [], nonces: {}, outbound: [], recon: null }; }
    function load() { try { return Object.assign(blank(), JSON.parse(store.get() || '{}')); } catch (e) { return blank(); } }
    function save() { try { store.set(JSON.stringify(S)); } catch (e) {} listeners.forEach(f => f()); }
    function onChange(f) { listeners.push(f); }
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    function rid(n) { n = n || 8; let s = ''; for (let i = 0; i < n; i++) s += 'abcdefghijklmnopqrstuvwxyz0123456789'[Math.floor(Math.random() * 36)]; return s; }
    function log(kind, tag, msg) { S.log.unshift({ kind: kind, tag: tag, msg: msg, at: Date.now() }); if (S.log.length > 200) S.log.pop(); save(); }

    async function hmac(secret, msg) {
      const enc = new TextEncoder();
      const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      const sig = await crypto.subtle.sign('HMAC', key, enc.encode(msg));
      return Array.prototype.map.call(new Uint8Array(sig), b => b.toString(16).padStart(2, '0')).join('');
    }

    /* ---- simulated provider ---- */
    function settle(charge) {
      const pid = 'ch_' + rid(10);
      S.provider[pid] = { id: pid, chargeId: charge.id, amount: charge.amount, state: 'succeeded', refunded: 0 };
      return pid;
    }
    function gatewayCall(charge, fault) {
      return new Promise(function (resolve) {
        setTimeout(function () {
          if (fault === 'decline') return resolve({ ok: false, error: 'card_declined' });
          if (fault === 'timeout' || fault === 'lost') { settle(charge); return resolve({ ok: false, error: 'timeout', maybeSettled: true }); }
          resolve({ ok: true, providerId: settle(charge) });
        }, o.latency);
      });
    }
    function providerFor(chargeId) { return Object.values(S.provider).find(p => p.chargeId === chargeId); }

    /* ---- charges ---- */
    async function charge(req) {
      const key = req.key, amount = req.amount, faults = req.faults || [];
      if (S.charges[key]) {
        const c = S.charges[key];
        log('info', 'idempotent', 'key ' + key + ' seen before, returning ' + c.id + ' (' + c.state + '). No second charge.');
        return c;
      }
      const c = { id: 'pi_' + rid(10), key: key, amount: amount, label: req.label || '', state: 'pending', attempts: 0, providerId: null, refunded: 0 };
      S.charges[key] = c; S.order.push(key); save();
      log('info', 'request', 'charge ' + c.id + ' for ' + amount + ' with key ' + key);
      for (let i = 0; i < 3; i++) {
        c.attempts++; save();
        const r = await gatewayCall(c, faults[i] || 'none');
        if (r.ok) {
          c.state = 'succeeded'; c.providerId = r.providerId; save();
          log('ok', 'charge', c.id + ' succeeded on attempt ' + c.attempts + ' (' + r.providerId + ')');
          await outbound(c, 'charge.succeeded');
          return c;
        }
        if (r.maybeSettled) {
          log('warn', 'retry', 'attempt ' + c.attempts + ' timed out. Asking the provider whether it settled before retrying.');
          const p = providerFor(c.id);
          if (p) {
            c.state = 'succeeded'; c.providerId = p.id; save();
            log('ok', 'verify', 'provider already settled it as ' + p.id + '. Retry skipped, one charge.');
            await outbound(c, 'charge.succeeded');
            return c;
          }
        }
        log('warn', 'retry', 'attempt ' + c.attempts + ' failed: ' + r.error + '. Backing off ' + (120 * (i + 1)) + 'ms.');
        await sleep(120 * (i + 1));
      }
      c.state = 'failed'; save();
      log('bad', 'charge', c.id + ' failed after ' + c.attempts + ' attempts');
      await outbound(c, 'charge.failed');
      return c;
    }

    /* ---- inbound webhooks ---- */
    function signProvider(body, ts) { return hmac(o.providerSecret, ts + '.' + body); }
    async function inbound(ev) {
      const payload = { id: (ev && ev.replayOf) || 'evt_' + rid(10), type: 'charge.succeeded', charge: ev && ev.chargeId, ts: Math.floor(Date.now() / 1000) };
      const body = JSON.stringify(payload);
      const ts = Math.floor(Date.now() / 1000) - ((ev && ev.ageSeconds) || 0);
      let sig = await signProvider(body, ts);
      if (ev && ev.tamper) sig = '00' + sig.slice(2);
      return applyWebhook(body, ts, sig);
    }
    async function applyWebhook(body, ts, sig) {
      const now = Math.floor(Date.now() / 1000);
      if (Math.abs(now - ts) > o.maxSkew) { log('bad', 'webhook', 'rejected: timestamp ' + Math.abs(now - ts) + 's off, outside the 5 minute window'); return { ok: false, reason: 'stale' }; }
      const expected = await signProvider(body, ts);
      if (sig !== expected) { log('bad', 'webhook', 'rejected: HMAC signature does not match the body'); return { ok: false, reason: 'signature' }; }
      const evt = JSON.parse(body);
      if (S.nonces[evt.id]) { log('warn', 'webhook', 'rejected: ' + evt.id + ' already applied (replay protection)'); return { ok: false, reason: 'replay' }; }
      S.nonces[evt.id] = now;
      const c = Object.values(S.charges).find(x => x.id === evt.charge);
      if (c && c.state === 'pending') c.state = 'succeeded';
      log('ok', 'webhook', 'accepted ' + evt.id + ' for ' + evt.charge + '. Applied once.');
      save();
      return { ok: true };
    }

    /* ---- outbound webhooks ---- */
    async function outbound(c, type) {
      const evt = { id: 'evt_out_' + rid(8), type: type, charge: c.id, amount: c.amount, state: c.state, ts: Math.floor(Date.now() / 1000) };
      const body = JSON.stringify(evt);
      const sig = await hmac(o.merchantSecret, evt.ts + '.' + body);
      S.outbound.unshift({ id: evt.id, body: body, sig: sig, ts: evt.ts, type: type });
      if (S.outbound.length > 20) S.outbound.pop();
      log('info', 'outbound', 'signed ' + type + ' to the merchant (' + evt.id + ')');
      save();
      return { body: body, sig: sig };
    }
    async function verifyOutbound() {
      const last = S.outbound[0];
      if (!last) { log('bad', 'outbound', 'nothing sent yet'); return false; }
      const expected = await hmac(o.merchantSecret, last.ts + '.' + last.body);
      if (expected === last.sig) { log('ok', 'outbound', 'signature verifies for ' + last.id); return true; }
      log('bad', 'outbound', 'signature does NOT verify for ' + last.id);
      return false;
    }

    /* ---- refunds ---- */
    function refund(chargeId, amount, key) {
      const existing = S.refunds.find(r => r.key === key);
      if (existing) { log('info', 'idempotent', 'refund key ' + key + ' seen before, returning ' + existing.id + '. No second refund.'); return existing; }
      const c = Object.values(S.charges).find(x => x.id === chargeId) || Object.values(S.charges).find(x => x.state === 'succeeded');
      if (!c) { log('bad', 'refund', 'no charge to refund'); return null; }
      const remaining = c.amount - c.refunded;
      if (amount > remaining) { log('bad', 'refund', 'refund ' + amount + ' exceeds the ' + remaining + ' left on ' + c.id); return null; }
      const r = { id: 're_' + rid(10), key: key, chargeId: c.id, amount: amount, at: Date.now() };
      S.refunds.push(r); c.refunded += amount;
      c.state = c.refunded >= c.amount ? 'refunded' : 'partially_refunded';
      const p = Object.values(S.provider).find(x => x.chargeId === c.id);
      if (p) { p.refunded += amount; p.state = p.refunded >= p.amount ? 'refunded' : 'partially_refunded'; }
      save();
      log('ok', 'refund', amount + ' refunded on ' + c.id + ' (' + c.state + ')');
      return r;
    }

    /* ---- reconciliation ---- */
    function driftProvider() {
      const pid = 'ch_' + rid(10);
      S.provider[pid] = { id: pid, chargeId: 'pi_unknown_' + rid(4), amount: 4900, state: 'succeeded', refunded: 0 };
      const any = Object.values(S.provider)[0];
      if (any) any.amount = any.amount + 100;
      save();
      log('warn', 'provider', 'provider ledger changed behind the engine: one unknown charge, one amount drift');
    }
    function reconcile() {
      const mismatches = [];
      const charges = Object.values(S.charges);
      const byCharge = {};
      Object.values(S.provider).forEach(p => { byCharge[p.chargeId] = p; });
      charges.forEach(c => {
        const p = byCharge[c.id];
        if (!p) { if (c.state === 'succeeded') mismatches.push({ kind: 'missing_at_provider', charge: c.id, detail: 'engine says succeeded, provider has no such charge' }); return; }
        if (p.amount !== c.amount) mismatches.push({ kind: 'amount_drift', charge: c.id, detail: 'engine ' + c.amount + ', provider ' + p.amount });
        if (p.state !== c.state) mismatches.push({ kind: 'state_drift', charge: c.id, detail: 'engine ' + c.state + ', provider ' + p.state });
        if ((p.refunded || 0) !== (c.refunded || 0)) mismatches.push({ kind: 'refund_drift', charge: c.id, detail: 'engine ' + c.refunded + ', provider ' + p.refunded });
      });
      Object.values(S.provider).forEach(p => {
        if (!charges.some(c => c.id === p.chargeId)) mismatches.push({ kind: 'unknown_at_engine', charge: p.chargeId, detail: 'provider has ' + p.id + ' for ' + p.amount + ' that the engine never recorded' });
      });
      S.recon = { at: Date.now(), mismatches: mismatches };
      save();
      log(mismatches.length ? 'warn' : 'ok', 'reconcile', mismatches.length ? mismatches.length + ' mismatch(es) found' : 'engine and provider agree on every charge');
      return mismatches;
    }

    function reset() { S = blank(); save(); }
    function clearLog() { S.log = []; save(); }

    return {
      get state() { return S; }, onChange: onChange, clearLog: clearLog, reset: reset,
      charge: charge, inbound: inbound, applyWebhook: applyWebhook, verifyOutbound: verifyOutbound,
      refund: refund, reconcile: reconcile, driftProvider: driftProvider, log: log,
      hmac: hmac, signProvider: signProvider,
      providerSecret: o.providerSecret, merchantSecret: o.merchantSecret
    };
  }

  function memoryStore() {
    const m = {};
    return { get: function () { return m.v; }, set: function (v) { m.v = v; } };
  }

  return { create: createLedger, memoryStore: memoryStore };
});
