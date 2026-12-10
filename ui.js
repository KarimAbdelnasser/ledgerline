const $ = s => document.querySelector(s);
const el = (t, c, h) => { const n = document.createElement(t); if (c) n.className = c; if (h != null) n.innerHTML = h; return n; };
const fmt = n => (n / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
const t0 = Date.now();
const clock = at => { const s = Math.max(0, Math.round((at - t0) / 1000)); return `+${String(s).padStart(2, '0')}s`; };
let busy = false;

const scenarios = [
  {
    id: 'idempotency', title: 'Idempotency',
    desc: 'The same request twice must make one charge and give back the same answer. The client key is what makes that true.',
    controls: [
      { label: 'Send the same charge twice', primary: true, run: async () => {
          const key = 'order_2041';
          await LL.charge({ key, amount: 4900, label: 'Annual plan' });
          await LL.charge({ key, amount: 4900, label: 'Annual plan' });
          LL.log('info', 'client', 'client received the same charge id both times');
        } },
      { label: 'Send it again with a new key', run: async () => { await LL.charge({ key: 'order_2041_b', amount: 4900, label: 'Annual plan' }); } },
      { label: 'Reset sandbox', run: async () => { LL.reset(); } }
    ]
  },
  {
    id: 'retries', title: 'Retries with backoff',
    desc: 'The network drops the answer but the provider took the money. A blind retry would charge twice, so the engine asks the provider first.',
    controls: [
      { label: 'Charge with a dropped response', primary: true, run: async () => { await LL.charge({ key: 'order_' + Date.now(), amount: 12500, faults: ['timeout'], label: 'Team plan' }); } },
      { label: 'Charge with two drops', run: async () => { await LL.charge({ key: 'order_' + Date.now(), amount: 3000, faults: ['timeout', 'timeout'], label: 'Seat add-on' }); } },
      { label: 'Charge that declines', run: async () => { await LL.charge({ key: 'order_' + Date.now(), amount: 800, faults: ['decline', 'decline', 'decline'], label: 'Card on file' }); } }
    ]
  },
  {
    id: 'inbound', title: 'Inbound webhooks',
    desc: 'Callbacks from the provider are signed with HMAC-SHA256 over timestamp and body. Old ones are refused, repeats are refused, edited bodies fail.',
    controls: [
      { label: 'Deliver a signed callback', primary: true, run: async () => { await LL.inbound({ chargeId: lastPending() }); } },
      { label: 'Replay the same callback', run: async () => { await LL.inbound({ chargeId: lastPending(), replayOf: lastEventId() }); } },
      { label: 'Edit the body, keep the signature', run: async () => { await LL.inbound({ chargeId: lastPending(), tamper: true }); } },
      { label: 'Deliver it 10 minutes late', run: async () => { await LL.inbound({ chargeId: lastPending(), ageSeconds: 600 }); } }
    ]
  },
  {
    id: 'outbound', title: 'Outbound webhooks',
    desc: 'The merchant gets a signed event for every outcome. It can verify the signature itself, and the demo does exactly that.',
    controls: [
      { label: 'Send an outcome to the merchant', primary: true, run: async () => {
          const c = Object.values(LL.state.charges).slice(-1)[0];
          if (!c) { LL.log('bad', 'outbound', 'charge something first'); return; }
          await LL.charge({ key: c.key, amount: c.amount });
        } },
      { label: 'Verify the last signature', run: async () => { await LL.verifyOutbound(); } }
    ]
  },
  {
    id: 'refunds', title: 'Refunds',
    desc: 'Partial and full refunds carry their own idempotency key, and cannot go past what was charged.',
    controls: [
      { label: 'Refund 40%', primary: true, run: async () => { refundShare(0.4, 'rf_' + Date.now()); } },
      { label: 'Refund the rest', run: async () => { refundShare(1, 'rf_' + Date.now()); } },
      { label: 'Repeat the last refund key', run: async () => {
          const last = LL.state.refunds.slice(-1)[0];
          if (!last) { LL.log('bad', 'refund', 'no refund yet'); return; }
          LL.refund(last.chargeId, last.amount, last.key);
        } },
      { label: 'Try to over-refund', run: async () => {
          const c = Object.values(LL.state.charges).find(x => x.state === 'succeeded' || x.state === 'partially_refunded');
          if (!c) { LL.log('bad', 'refund', 'no charge to refund'); return; }
          LL.refund(c.id, c.amount + 500, 'rf_over_' + Date.now());
        } }
    ]
  },
  {
    id: 'reconciliation', title: 'Reconciliation',
    desc: 'A job compares the engine against the provider and names every difference. Providers do drift; silence is not a control.',
    controls: [
      { label: 'Run reconciliation', primary: true, run: async () => { LL.reconcile(); } },
      { label: 'Let the provider drift, then reconcile', run: async () => { LL.driftProvider(); LL.reconcile(); } }
    ]
  }
];

function lastPending() {
  const all = Object.values(LL.state.charges);
  const pending = all.filter(c => c.state === 'pending');
  return (pending.length ? pending : all).slice(-1)[0]?.id;
}
function lastEventId() { return Object.keys(LL.state.nonces).slice(-1)[0]; }
function refundShare(share, key) {
  const c = Object.values(LL.state.charges).find(x => x.state === 'succeeded' || x.state === 'partially_refunded');
  if (!c) { LL.log('bad', 'refund', 'no succeeded charge to refund'); return; }
  const remaining = c.amount - c.refunded;
  const amount = share === 1 ? remaining : Math.round(remaining * share);
  LL.refund(c.id, amount, key);
}

/* ---- rendering ---- */
function renderNav() {
  const nav = $('#scenarios');
  nav.innerHTML = '';
  scenarios.forEach(s => {
    const b = el('button', null, s.title);
    b.setAttribute('aria-current', s.id === current ? 'true' : 'false');
    b.onclick = () => { current = s.id; renderNav(); renderStage(); };
    nav.appendChild(b);
  });
}
let current = 'idempotency';

function renderStage() {
  const s = scenarios.find(x => x.id === current);
  $('#sceneTitle').textContent = s.title;
  $('#sceneDesc').textContent = s.desc;
  const c = $('#controls');
  c.innerHTML = '';
  s.controls.forEach(ctl => {
    const b = el('button', ctl.primary ? 'primary' : null, ctl.label);
    b.onclick = async () => {
      if (busy) return; busy = true; document.body.style.cursor = 'progress';
      try { await ctl.run(); } finally { busy = false; document.body.style.cursor = ''; }
    };
    c.appendChild(b);
  });
}

function renderTables() {
  const charges = Object.values(LL.state.charges).sort((a, b) => b.attempts - a.attempts);
  const lt = $('#ledger');
  lt.innerHTML = '';
  if (!charges.length) lt.appendChild(el('tr', null, '<td class="empty">No charges yet.</td>'));
  charges.forEach(c => {
    const tr = el('tr');
    const cls = c.state === 'succeeded' ? 'ok' : c.state === 'failed' ? 'bad' : c.state.includes('refund') ? 'warn' : '';
    tr.innerHTML = `<td>${c.id}</td><td>${c.key}</td><td>${fmt(c.amount)}</td><td><span class="pill ${cls}">${c.state}</span></td><td>${c.attempts}</td>`;
    lt.appendChild(tr);
  });
  const prov = Object.values(LL.state.provider);
  const pt = $('#provider');
  pt.innerHTML = '';
  if (!prov.length) pt.appendChild(el('tr', null, '<td class="empty">Provider has nothing.</td>'));
  prov.forEach(p => {
    const tr = el('tr');
    tr.innerHTML = `<td>${p.id}</td><td>${p.chargeId}</td><td>${fmt(p.amount)}</td><td><span class="pill ok">${p.state}</span></td>`;
    pt.appendChild(tr);
  });
  const m = LL.state.recon ? LL.state.recon.mismatches : null;
  const mb = $('#mismatches');
  if (mb) {
    mb.innerHTML = '';
    if (!m) mb.appendChild(el('div', 'empty', 'Not run yet.'));
    else if (!m.length) mb.appendChild(el('div', 'empty', 'Every charge agrees on both sides.'));
    else m.forEach(x => mb.appendChild(el('div', null, `<span class="pill warn">${x.kind}</span> ${x.charge} <span class="muted">${x.detail}</span>`)));
  }
  const total = charges.filter(c => c.state === 'succeeded' || c.state.includes('refund')).reduce((a, c) => a + c.amount, 0);
  const refunded = LL.state.refunds.reduce((a, r) => a + r.amount, 0);
  $('#cCharges').textContent = charges.length;
  $('#cTaken').textContent = fmt(total - refunded);
  $('#cMismatch').textContent = m ? m.length : 0;
}

function renderLog() {
  const l = $('#log');
  l.innerHTML = '';
  if (!LL.state.log.length) { l.appendChild(el('li', null, '<span class="t">—</span><span class="muted">Nothing yet. Pick a scenario and press a button.</span>')); return; }
  LL.state.log.slice(0, 60).forEach(e => {
    const li = el('li');
    li.innerHTML = `<span class="t">${clock(e.at)}</span><span class="k ${e.kind}">${e.tag}</span><span>${e.msg}</span>`;
    l.appendChild(li);
  });
}

function render() { renderTables(); renderLog(); }

LL.onChange(render);
renderNav(); renderStage(); render();
$('#resetAll').onclick = () => { LL.reset(); };
$('#clearLog').onclick = () => { LL.clearLog(); };
