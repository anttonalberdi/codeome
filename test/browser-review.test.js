// Cross-review fixes of the agent browser: activation keys, approval binding, queueing, revocation, sensitive fields,
// local addresses, URL stripping, downloads. The real-browser counterparts are in test/browser-e2e.js.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createBroker } = require('../main/browser-broker');
const { createPolicy, isLocalHost, isLocalAddress, isActivationKey, gateDecision, settingsOf } = require('../main/browser-policy');
const { createSession } = require('../main/browser-cdp');
const { safeUrl, scrubUrls } = require('../main/browser-url');
const { classify, pageSource } = require('../main/browser-sensitive');
const { safeDownloadDir, reserveDownload } = require('../main/browser-fs');
const { createResolver, createRequestGuard, checkConnected } = require('../main/browser-net');

const PROJECT = '/proj';
const text = (r) => (r.content || []).map((c) => c.text || '').join('\n');

// A broker over fake host/session; page and info can change while a card is open.
function rig({ answers = [], info = { submit: false }, settings = {}, delayMs = 0 } = {}) {
  const calls = [], cards = [], state = { url: 'https://a.test/', pageId: 'p1', info };
  const sess = {
    resolveRef: (ref) => ({ ref, backendNodeId: ref === 'e1' ? 11 : 12, role: ref === 'e3' ? 'combobox' : ref === 'e1' ? 'button' : 'textbox', name: 'n' + ref }),
    inspect: async () => state.info, inspectFocus: async (k) => { calls.push(['inspectFocus', k]); return state.info; }, inspectChange: async () => state.change || { changeRisk: false },
    click: async (r) => { calls.push(['click', r]); return {}; }, type: async (r, t, o) => { calls.push(['type', r, t]); if (state.onType) await state.onType(o); return {}; },
    pressKey: async (k) => { calls.push(['pressKey', k]); return {}; },
    selectOption: async (r, v, o) => { calls.push(['selectOption', r, v, o.allowSubmit]); return { label: 'x' }; }
  };
  const host = { url: async () => state.url, page: async () => ({ url: state.url, pageId: state.pageId, title: 'T' }), session: async () => sess, normalize: (u) => u };
  const policy = createPolicy({
    settings: () => ({ delay: delayMs, allow: ['a.test'], ...settings }),
    ask: async (_c, req) => { cards.push(req); const a = answers.shift(); return typeof a === 'function' ? a() : a; }
  });
  const broker = createBroker({ host, policy });
  const token = broker.register('chat1', PROJECT);
  return { broker, policy, state, calls, cards, token, call: (tool, args) => broker.call({ token, project: PROJECT, tool, args }) };
}
const did = (calls, n) => calls.filter((c) => c[0] === n);

test('activation keys: Enter, NumpadEnter and Space are gated on a submit control; failed inspection fails closed', async () => {
  for (const key of ['Enter', 'NumpadEnter', 'Space', ' ']) {
    const r = rig({ info: { submit: true, text: 'Go' }, answers: ['Deny'] });
    const out = await r.call('press_key', { key });
    assert.strictEqual(out.ok, false, key);
    assert.match(out.error, /did not approve/, key);
    assert.strictEqual(r.cards.length, 1, key);
    assert.strictEqual(did(r.calls, 'pressKey').length, 0, key);
  }
  assert.strictEqual(isActivationKey('Tab'), false);
  const free = rig({ info: { submit: false, text: 'Next' } });
  assert.ok((await free.call('press_key', { key: 'Space' })).ok);
  assert.strictEqual(free.cards.length, 0);
  const broken = rig({ answers: ['Deny'] });
  broken.state.info = null; // the page cannot be asked
  const out = await broken.call('press_key', { key: 'Space' });
  assert.strictEqual(out.ok, false);
  assert.match(broken.cards[0].question, /could not be checked/);
  assert.strictEqual(did(broken.calls, 'pressKey').length, 0);
  assert.strictEqual(gateDecision('press_key', { key: 'Tab' }, { info: { unknown: true } }, settingsOf({})).needs, false);
});

test('an approved action aborts when the page or the element changed while the card was open', async () => {
  const mk = (change) => { const r = rig({ info: { submit: true, text: 'Go' }, answers: [() => { change(r.state); return 'Approve'; }] }); return r; };
  let r = mk((s) => { s.url = 'https://a.test/other'; });
  let out = await r.call('click', { ref: 'e1' });
  assert.match(out.error, /page changed while this action was waiting/);
  r = mk((s) => { s.pageId = 'p2'; });
  assert.match((await r.call('click', { ref: 'e1' })).error, /page changed/);
  r = mk((s) => { s.info = { submit: true, text: 'Go', form: { fields: [{ label: 'x', value: 'changed' }] } }; });
  out = await r.call('click', { ref: 'e1' });
  assert.match(out.error, /changed while this action was waiting/);
  assert.strictEqual(did(r.calls, 'click').length, 0);
  r = mk(() => {});
  assert.ok((await r.call('click', { ref: 'e1' })).ok);
});

test('a custom-dropdown click that waited for approval is re-checked: option changed, replaced or gone means no click', async () => {
  // the session's selectOption makes its clicks through the check it is given, as customSelect does
  const make = (change) => {
    const calls = [], cards = [], state = { info: { submit: true, text: 'Denmark' }, id: 51, gone: false };
    const sess = {
      resolveRef: (ref) => { if (state.gone) throw new Error('Unknown ref ' + ref); return { ref, backendNodeId: ref === 'e5' ? state.id : 40, role: ref === 'e5' ? 'option' : 'combobox', name: ref === 'e5' ? 'Denmark' : 'Country' }; },
      inspect: async (ref) => { if (state.gone) throw new Error('gone'); return state.info; }, inspectChange: async () => ({ changeRisk: false }),
      selectOption: async (r, v, o) => { await o.check('e5'); calls.push(['option-click']); return { label: 'Denmark' }; }
    };
    const host = { url: async () => 'https://a.test/', page: async () => ({ url: 'https://a.test/', pageId: 'p1', title: 'T' }), session: async () => sess, normalize: (u) => u };
    const policy = createPolicy({ settings: () => ({ delay: 0, allow: ['a.test'] }), ask: async (_c, req) => { cards.push(req); change(state); return 'Approve'; } });
    const broker = createBroker({ host, policy });
    const token = broker.register('chat1', PROJECT);
    return { calls, cards, call: () => broker.call({ token, project: PROJECT, tool: 'select_option', args: { ref: 'e3', value: 'Denmark' } }) };
  };
  let r = make((s) => { s.info = { submit: true, text: 'Delete everything' }; });
  let out = await r.call();
  assert.strictEqual(out.ok, false);
  assert.match(out.error, /changed while this click was waiting/);
  assert.strictEqual(r.cards.length, 1);
  assert.strictEqual(r.calls.length, 0);
  r = make((s) => { s.id = 99; });
  assert.match((await r.call()).error, /changed while this click was waiting/);
  assert.strictEqual(r.calls.length, 0);
  r = make((s) => { s.gone = true; });
  assert.match((await r.call()).error, /no longer on the page/);
  assert.strictEqual(r.calls.length, 0);
  r = make(() => {});
  assert.strictEqual((await r.call()).ok, true);
  assert.strictEqual(r.calls.length, 1);
});

test('a token revoked while the card is open cannot execute after approval', async () => {
  const r = rig({ info: { submit: true }, answers: [() => { r.broker.revoke('chat1'); return 'Approve'; }] });
  const out = await r.call('click', { ref: 'e1' });
  assert.deepStrictEqual(out, { ok: false, error: 'Not authorized.' });
  assert.strictEqual(did(r.calls, 'click').length, 0);
});

test('a token revoked while the delay runs cannot execute either', async () => {
  const r = rig({ delayMs: 80 });
  await r.call('scroll', {}).catch(() => {});
  const p = r.call('type', { ref: 'e2', text: 'x' });
  setTimeout(() => r.broker.revoke('chat1'), 20);
  assert.strictEqual((await p).error, 'Not authorized.');
  assert.strictEqual(did(r.calls, 'type').length, 0);
});

test('acting calls of one project run one at a time, each waiting out the delay', async () => {
  const r = rig({ delayMs: 60 });
  const order = [];
  let running = 0, overlap = false;
  r.state.onType = async () => { running++; if (running > 1) overlap = true; order.push('start'); await new Promise((x) => setTimeout(x, 30)); order.push('end'); running--; };
  const t0 = Date.now();
  const all = await Promise.all([r.call('type', { ref: 'e2', text: 'a' }), r.call('type', { ref: 'e2', text: 'b' }), r.call('type', { ref: 'e2', text: 'c' })]);
  assert.ok(all.every((x) => x.ok), JSON.stringify(all));
  assert.strictEqual(overlap, false);
  assert.deepStrictEqual(order, ['start', 'end', 'start', 'end', 'start', 'end']);
  assert.ok(Date.now() - t0 >= 2 * 60, 'two of the three waited the delay: ' + (Date.now() - t0));
});

test('pause during a type action stops it between steps (shouldStop reaches the session)', async () => {
  const r = rig();
  r.state.onType = async (o) => { r.policy.setPaused(PROJECT, true); assert.match(o.shouldStop(), /Paused/); };
  assert.ok((await r.call('type', { ref: 'e2', text: 'x' })).ok);
  r.policy.setPaused(PROJECT, false);
});

test('select_option and fill_form: a dropdown whose change could submit needs approval; approval allows the submit', async () => {
  const r = rig({ answers: ['Approve'] });
  r.state.change = { changeRisk: true };
  const out = await r.call('select_option', { ref: 'e3', value: 'dk' });
  assert.ok(out.ok);
  assert.match(r.cards[0].question, /could submit a form/);
  assert.deepStrictEqual(did(r.calls, 'selectOption'), [['selectOption', 'e3', 'dk', true]]);
  const d = rig({ answers: ['Deny'] });
  d.state.change = { changeRisk: true };
  assert.strictEqual((await d.call('fill_form', { fields: [{ ref: 'e3', value: 'dk' }] })).ok, false);
  assert.strictEqual(did(d.calls, 'selectOption').length, 0);
  const safe = rig();
  assert.ok((await safe.call('select_option', { ref: 'e3', value: 'dk' })).ok);
  assert.strictEqual(safe.cards.length, 0);
  assert.deepStrictEqual(did(safe.calls, 'selectOption'), [['selectOption', 'e3', 'dk', false]]);
  const off = rig({ settings: { gateEverySubmit: false } });
  off.state.change = { changeRisk: true };
  assert.ok((await off.call('select_option', { ref: 'e3', value: 'dk' })).ok);
  assert.strictEqual(off.cards.length, 0);
  assert.strictEqual(did(off.calls, 'selectOption')[0][3], false, 'without approval the page-side submit block stays on');
});

test('isLocalHost / isLocalAddress: every spelling of a local address', () => {
  for (const h of ['localhost', 'LOCALHOST.', 'a.localhost', '127.0.0.1', '127.1', '2130706433', '0x7f000001', '0x7f.0.0.1', '0177.0.0.1', '017700000001', '0.0.0.0', '10.1.2.3', '192.168.0.5', '172.16.0.1', '172.31.255.255', '169.254.169.254', '100.64.0.1', '224.0.0.1', '255.255.255.255', '::1', '[::1]', '::', '::ffff:127.0.0.1', '::ffff:7f00:1', '0:0:0:0:0:ffff:7f00:1', '::127.0.0.1', 'fe80::1', 'fd12::1', 'fc00::1', 'ff02::1', '64:ff9b::7f00:1', '2002:7f00:1::', 'user:pw@127.0.0.1', 'user@localhost', 'intranet', 'printer.local', 'x.internal', '1.2.3.4.5', '0x', '']) {
    assert.strictEqual(isLocalHost(h), true, h);
  }
  for (const h of ['example.com', 'sub.example.co.uk', '8.8.8.8', '93.184.216.34', '2606:4700::1111', '::ffff:8.8.8.8', 'xn--bcher-kva.example', 'bücher.example', 'a.test.', '172.32.0.1', '11.0.0.1', '100.63.0.1']) {
    assert.strictEqual(isLocalHost(h), false, h);
  }
  assert.strictEqual(isLocalAddress('::ffff:10.0.0.1'), true);
  assert.strictEqual(isLocalAddress('not an ip'), true, 'fails closed');
});

test('request guard: a public name that resolves to a local address is refused; allowLocal and an idle agent pass', async () => {
  let active = true, allowLocal = false;
  const policy = createPolicy({ settings: () => ({ allowLocal, allow: ['rebind.test', 'good.test'] }), now: () => 1 });
  const looked = [];
  const resolver = createResolver({ lookup: async (h) => { looked.push(h); if (h === 'fail.test') throw new Error('ENOTFOUND'); return h === 'rebind.test' ? ['93.184.216.34', '127.0.0.1'] : h === 'meta.test' ? ['169.254.169.254'] : ['93.184.216.34']; }, ttl: 1000 });
  const verdict = createRequestGuard({ resolver, guard: (p, u) => policy.guard(p, u), guardAddress: (...a) => policy.guardAddress(...a), projectOf: (id) => (id === 7 ? PROJECT : '') });
  const d = (url, resourceType = 'xhr', id = 7) => ({ url, resourceType, webContentsId: id });
  assert.strictEqual(await verdict(d('http://rebind.test/')), null, 'the agent is not working: the user browses freely');
  policy.begin({ project: PROJECT });
  assert.ok(await verdict(d('http://rebind.test/x')));
  assert.match(policy.takeNotes(PROJECT).join(' '), /rebind\.test.*blocked/);
  assert.ok(await verdict(d('http://meta.test/latest', 'mainFrame')));
  assert.ok(await verdict(d('http://127.0.0.1:8080/', 'image')));
  assert.ok(await verdict(d('http://[::ffff:7f00:1]/', 'script')));
  assert.ok(await verdict(d('http://localhost/', 'fetch')));
  assert.ok(await verdict(d('http://fail.test/', 'xhr')), 'unresolvable: fail closed');
  assert.strictEqual(await verdict(d('http://good.test/x')), null);
  assert.ok(await verdict(d('https://elsewhere.invalid/', 'subFrame')), 'subframe to an unapproved host');
  assert.ok(await verdict(d('https://elsewhere.invalid/', 'mainFrame')), 'main frame to an unapproved host');
  assert.strictEqual(await verdict(d('https://elsewhere.invalid/script.js', 'script')), null, 'sub-resources of public hosts are not site-checked');
  assert.strictEqual(await verdict(d('http://rebind.test/', 'xhr', 99)), null, 'not one of our pages');
  const n = looked.length; await verdict(d('http://good.test/y')); assert.strictEqual(looked.length, n, 'answers are cached');
  allowLocal = true;
  assert.strictEqual(await verdict(d('http://rebind.test/x')), null);
  // the connected address (onResponseStarted)
  allowLocal = false;
  const opts = { projectOf: (id) => (id === 7 ? PROJECT : ''), guardAddress: (...a) => policy.guardAddress(...a) };
  assert.ok(checkConnected({ url: 'http://good.test/', ip: '127.0.0.1', webContentsId: 7 }, opts));
  assert.strictEqual(checkConnected({ url: 'http://good.test/', ip: '93.184.216.34', webContentsId: 7 }, opts), null);
});

test('safeUrl: no query, fragment or login; token-like path segments hidden', () => {
  assert.strictEqual(safeUrl('https://u:p@x.test/a/b?token=abc&q=1#frag'), 'https://x.test/a/b');
  assert.strictEqual(safeUrl('https://x.test/reset/abcdefghijklmnopqrstuvwxyz012345/confirm'), 'https://x.test/reset/…/confirm');
  assert.strictEqual(safeUrl('https://x.test/short-path_ok/a1b2'), 'https://x.test/short-path_ok/a1b2');
  assert.strictEqual(safeUrl('https://x.test/a;jsessionid=SECRET/b'), 'https://x.test/a/b');
  assert.strictEqual(safeUrl('about:blank'), 'about:blank');
  assert.strictEqual(safeUrl('data:text/html,secret'), 'data:…');
  assert.strictEqual(safeUrl('not a url?x=1#y'), 'not a url');
  assert.strictEqual(scrubUrls('went to https://x.test/p?token=1#a and (https://y.test/z?k=v)'), 'went to https://x.test/p and (https://y.test/z)');
});

test('tabs_list, navigate results, find, network and errors never carry a query string', async () => {
  const calls = [];
  const sess = { snapshot: async () => '- link "see https://x.test/p?token=SECRET1" [ref=e1]', network: () => [{ method: 'GET', url: 'https://x.test/a?sid=SECRET2', status: 200 }], consoleLog: () => [{ level: 'log', text: 'at https://x.test/b?k=SECRET3' }], click: async () => { throw new Error('failed on https://x.test/c?t=SECRET4'); }, resolveRef: () => ({ role: 'link', name: 'l' }), inspect: async () => ({ submit: false }) };
  const host = { tabs: async () => [{ pageId: 'p1', active: true, title: 'Reset https://x.test/r?t=SECRET5', url: 'https://x.test/reset/abcdefghijklmnopqrstuvwxyz0123?token=SECRET6#frag' }], url: async () => 'https://x.test/', session: async () => sess, navigate: async (_p, u) => ({ url: u + '?code=SECRET7' }), normalize: (u) => u, open: async (_p, u) => ({ pageId: 'p2', url: u + '?code=SECRET8' }) };
  const broker = createBroker({ host, policy: createPolicy({ settings: () => ({ allow: ['x.test'], delay: 0 }) }), log: (e) => calls.push(e) });
  const token = broker.register('c', PROJECT);
  const call = (tool, args) => broker.call({ token, project: PROJECT, tool, args });
  const outs = [await call('tabs_list', {}), await call('find', { query: 'see' }), await call('get_network', {}), await call('get_console', {}), await call('click', { ref: 'e1' }), await call('navigate', { url: 'https://x.test/n' }), await call('tab_open', { url: 'https://x.test/o' })];
  const all = JSON.stringify([outs, calls]);
  assert.ok(!/SECRET\d|\?|#frag/.test(all.replace(/"\?"/g, '')), all);
  assert.match(text(outs[0]), /p1 \(active\): Reset https:\/\/x\.test\/r — https:\/\/x\.test\/reset\/…/);
});

test('sensitive fields: the classifier and the in-page copy of it agree', () => {
  const cases = [
    [{ type: 'password' }, true], [{ type: 'text', autocomplete: 'one-time-code' }, true], [{ type: 'text', autocomplete: 'cc-number' }, true], [{ type: 'text', autocomplete: 'new-password' }, true],
    [{ type: 'text', name: 'api_key' }, true], [{ type: 'text', id: 'otp' }, true], [{ type: 'text', ariaLabel: 'Your PIN' }, true], [{ type: 'text', placeholder: 'Card number' }, true], [{ type: 'text', name: 'iban' }, true],
    [{ type: 'text', label: 'Social security (SSN)' }, true], [{ type: 'text', name: 'x', value: 'AbCdEfGhIjKlMnOpQrStUvWx12' }, true], [{ type: 'text', name: 'x', value: 'sk-abc.DEF+ghi/jkl=mno1234' }, true],
    [{ type: 'text', name: 'name', value: 'Ada Lovelace' }, false], [{ type: 'text', label: 'Shipping address', value: '1 Main St' }, false], [{ type: 'text', name: 'country', value: 'Denmark' }, false], [{ type: 'submit', value: 'AbCdEfGhIjKlMnOpQrStUvWx12' }, false]
  ];
  const el = (f) => ({ type: f.type, id: f.id, value: f.value, labels: f.label ? [{ textContent: f.label }] : [], getAttribute: (n) => ({ type: f.type, autocomplete: f.autocomplete, name: f.name, 'aria-label': f.ariaLabel, placeholder: f.placeholder }[n]) });
  const inPage = new Function(pageSource() + '; return __codeomeSensitive;')();
  for (const [f, want] of cases) {
    assert.strictEqual(classify(f).sensitive, want, JSON.stringify(f));
    assert.strictEqual(inPage(el(f)), want, 'in page: ' + JSON.stringify(f));
  }
  assert.strictEqual(classify({ type: 'text', name: 'pin' }, { agentFilled: true }).sensitive, false, 'agent-filled soft match stays visible');
  assert.strictEqual(classify({ type: 'password' }, { agentFilled: true }).sensitive, true);
});

// A page for the CDP layer: nodes are { backend, role, name, value, dom: { tag, attrs } }.
function pageSession(fields, extra = {}) {
  const log = [];
  const ax = fields.map((f, i) => ({ nodeId: String(i + 1), backendDOMNodeId: f.backend, role: { value: f.role || 'textbox' }, name: { value: f.name }, value: { value: f.value }, childIds: [] }));
  const root = { nodeType: 9, nodeName: '#document', children: fields.map((f) => ({ nodeType: 1, nodeName: f.tag || 'INPUT', backendNodeId: f.backend, attributes: Object.entries(f.attrs || {}).flat(), children: f.tag === 'TEXTAREA' ? [{ nodeType: 3, nodeValue: f.value }] : [] })) };
  const listeners = [];
  const dbg = { attach() {}, detach() {}, on: (_e, f) => listeners.push(f), removeListener() {}, emit: (m, p) => listeners.forEach((f) => f({}, m, p)),
    sendCommand: async (m, p) => { log.push([m, p]); if (extra.send) { const r = await extra.send(m, p, dbg); if (r !== undefined) return r; }
      if (m === 'Accessibility.getFullAXTree') return { nodes: ax }; if (m === 'DOM.getDocument') return { root }; if (m === 'DOM.resolveNode') return { object: { objectId: 'o' + p.backendNodeId } };
      if (m === 'Page.captureScreenshot') return { data: 'QUJD' }; return {}; } };
  return { s: createSession(dbg, { delay: async () => {} }), log, dbg };
}

test('snapshot and page text hide sensitive fields; the agent\'s own plain input stays visible', async () => {
  const { s } = pageSession([
    { backend: 1, name: 'Name', value: 'Ada', attrs: { type: 'text', name: 'name' } },
    { backend: 2, name: 'Recovery', value: 'AbCdEfGhIjKlMnOpQrStUvWx12', attrs: { type: 'text', name: 'recovery' } },
    { backend: 3, name: 'Your PIN', value: '4321', attrs: { type: 'text', name: 'pin' } },
    { backend: 4, name: 'Password', value: 'hunter2', attrs: { type: 'password' } },
    { backend: 5, name: 'Notes', value: 'my token is abc', tag: 'TEXTAREA', attrs: { name: 'api_token' } },
    { backend: 6, name: 'Phone', value: '555', attrs: { type: 'text', name: 'phone' } }
  ]);
  const out = await s.snapshot();
  assert.match(out, /"Name" \[ref=e1\] value="Ada"/);
  assert.match(out, /"Recovery" \[ref=e2\] \(sensitive, value hidden\)/);
  assert.match(out, /"Your PIN" \[ref=e3\] \(sensitive, value hidden\)/);
  assert.match(out, /"Password" \[ref=e4\] \(password\)/);
  for (const v of ['AbCdEfGhIjKl', '4321', 'hunter2', 'my token']) assert.ok(!out.includes(v), v);
  assert.ok(!(await s.pageText()).includes('my token'));
  await s.type('e3', '9999', { clear: true }); // the agent fills the PIN field itself: now visible to it
  assert.match(await s.snapshot(), /"Your PIN" \[ref=e3\] value="4321"/);
  await s.type('e1', 'tok', { secret: true });
  assert.match(await s.snapshot(), /"Name" \[ref=e1\] \(sensitive, value hidden\)/, 'a secret-typed field is hidden again');
});

test('screenshots mask with the same classifier, in the page, and clean up', async () => {
  const { s, log } = pageSession([{ backend: 1, name: 'x', value: 'y', attrs: { type: 'text' } }]);
  await s.screenshot();
  const ev = log.filter((l) => l[0] === 'Runtime.evaluate').map((l) => l[1].expression);
  const shot = log.findIndex((l) => l[0] === 'Page.captureScreenshot');
  const on = log.findIndex((l) => l[0] === 'Runtime.evaluate' && /__codeomeSensitive/.test(l[1].expression) && /setAttribute\('data-codeome-mask-auto'/.test(l[1].expression));
  const off = log.findIndex((l, i) => i > shot && l[0] === 'Runtime.evaluate' && /removeAttribute\('data-codeome-mask-auto'\)/.test(l[1].expression));
  assert.ok(on >= 0 && on < shot && off > shot, JSON.stringify(log.map((l) => l[0])));
  assert.strictEqual(ev.length, 2);
});

test('type: shouldStop is honoured between the clear and insert steps', async () => {
  const { s, log } = pageSession([{ backend: 1, name: 'Name', value: '', attrs: { type: 'text' } }]);
  await s.snapshot();
  let n = 0;
  await assert.rejects(s.type('e1', 'abc', { clear: true, shouldStop: () => (++n > 3 ? 'Paused by the user.' : false) }), /Paused by the user\./);
  assert.ok(!log.some((l) => l[0] === 'Input.insertText'));
  assert.ok(log.some((l) => l[0] === 'Input.dispatchKeyEvent'), 'it did start');
});

test('selectOption: a navigation started by the change is stopped and reported; allowSubmit lets it through', async () => {
  const send = (dbgRef) => async (m, p, dbg) => { if (m === 'Runtime.callFunctionOn') { dbg.emit('Page.frameRequestedNavigation', { reason: 'formSubmissionPost' }); return { result: { value: { value: 'dk', label: 'Denmark', blockedSubmit: 0 } } }; } };
  const a = pageSession([{ backend: 1, name: 'C', role: 'combobox', tag: 'SELECT', attrs: {} }], { send: send() });
  await a.s.attach(); await a.s.snapshot();
  await assert.rejects(a.s.selectOption('e1', 'dk'), /navigation or form submission, which was stopped/);
  await new Promise((r) => setTimeout(r, 50)); // stopLoading is sent a moment after the event
  assert.ok(a.log.some((l) => l[0] === 'Page.stopLoading'));
  const b = pageSession([{ backend: 1, name: 'C', role: 'combobox', tag: 'SELECT', attrs: {} }], { send: send() });
  await b.s.attach(); await b.s.snapshot();
  assert.ok((await b.s.selectOption('e1', 'dk', { allowSubmit: true })).ok);
  assert.ok(!b.log.some((l) => l[0] === 'Page.stopLoading'));
  const call = a.log.find((l) => l[0] === 'Runtime.callFunctionOn')[1];
  assert.deepStrictEqual(call.arguments, [{ value: 'dk' }, { value: false }]);
  assert.match(call.functionDeclaration, /F\.submit = function/);
});

test('inspectChange: inline onchange or a change listener on the select flags it; a plain select does not', async () => {
  const mk = (value, listeners) => pageSession([{ backend: 1, name: 'C', role: 'combobox', tag: 'SELECT', attrs: {} }], { send: async (m, p) => {
    if (m === 'Runtime.callFunctionOn' && /hasAttribute\('onchange'\)/.test(p.functionDeclaration)) return { result: { value } };
    if (m === 'DOMDebugger.getEventListeners') return { listeners };
  } });
  let x = mk({ select: true, inline: true, form: false }, []); await x.s.snapshot();
  assert.deepStrictEqual(await x.s.inspectChange('e1'), { changeRisk: true });
  x = mk({ select: true, inline: false, form: false }, [{ type: 'change' }]); await x.s.snapshot();
  assert.deepStrictEqual(await x.s.inspectChange('e1'), { changeRisk: true });
  x = mk({ select: true, inline: false, form: false }, [{ type: 'click' }]); await x.s.snapshot();
  assert.deepStrictEqual(await x.s.inspectChange('e1'), { changeRisk: false });
});

test('downloads: a symlinked folder is refused, files are created exclusively', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dl-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ok = path.join(dir, 'ok'); fs.mkdirSync(ok);
  const d = safeDownloadDir(ok);
  assert.strictEqual(d, path.join(ok, '.codeome', 'browser', 'downloads'));
  const f1 = reserveDownload(d, 'a.csv'), f2 = reserveDownload(d, 'a.csv');
  assert.deepStrictEqual([path.basename(f1), path.basename(f2)], ['a.csv', 'a (1).csv']);
  // a dangling symlink with the wanted name is not written through: the next name is used
  const outside = path.join(dir, 'outside.txt');
  fs.symlinkSync(outside, path.join(d, 'trap.csv'));
  assert.strictEqual(path.basename(reserveDownload(d, 'trap.csv')), 'trap (1).csv');
  assert.strictEqual(fs.existsSync(outside), false);
  // a symlinked component anywhere under the project
  const bad = path.join(dir, 'bad'); fs.mkdirSync(path.join(bad, '.codeome'), { recursive: true });
  fs.symlinkSync(os.tmpdir(), path.join(bad, '.codeome', 'browser'));
  assert.throws(() => safeDownloadDir(bad), /Not a real folder/);
  const bad2 = path.join(dir, 'bad2'); fs.mkdirSync(path.join(bad2, '.codeome', 'browser'), { recursive: true });
  fs.symlinkSync(os.tmpdir(), path.join(bad2, '.codeome', 'browser', 'downloads'));
  assert.throws(() => safeDownloadDir(bad2), /Not a real folder/);
  assert.throws(() => safeDownloadDir('relative/path'), /Bad project/);
});

test('page text leaves out what Chrome keeps in the built-in shadow tree of an input', async () => {
  const text = (v) => ({ nodeType: 3, nodeName: '#text', nodeValue: v });
  const input = { nodeType: 1, nodeName: 'INPUT', backendNodeId: 1, attributes: ['type', 'text'], children: [], shadowRoots: [{ nodeType: 11, nodeName: '#document-fragment', children: [{ nodeType: 1, nodeName: 'DIV', children: [text('typed-in value')] }] }] };
  const root = { nodeType: 9, nodeName: '#document', children: [{ nodeType: 1, nodeName: 'P', children: [text('Hello')] }, input] };
  const dbg = { attach() {}, detach() {}, on() {}, removeListener() {}, sendCommand: async (m) => (m === 'DOM.getDocument' ? { root } : {}) };
  assert.strictEqual(await createSession(dbg).pageText(), 'Hello');
});
