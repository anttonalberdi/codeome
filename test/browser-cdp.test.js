const test = require('node:test');
const assert = require('node:assert');
const { createSession } = require('../main/browser-cdp');

// A debugger stand-in: records every command and answers from a small fake page.
function fake() {
  const calls = [], listeners = [];
  const ax = (nodeId, backend, role, name, extra = {}) => ({ nodeId, backendDOMNodeId: backend, role: { value: role }, name: { value: name }, childIds: [], ...extra });
  const nodes = [
    ax('1', 1, 'RootWebArea', 'Form', { childIds: ['2', '3', '4', '5', '6', '7'] }),
    ax('2', 10, 'heading', 'Sign up', { properties: [{ name: 'level', value: { value: 1 } }] }),
    ax('3', 11, 'textbox', 'Name', { value: { value: 'Ada' } }),
    ax('4', 12, 'textbox', 'Password', { value: { value: 'hunter2' } }),
    ax('5', 13, 'combobox', 'Country'),
    ax('6', 14, 'button', 'Submit'),
    ax('7', 15, 'link', 'Hidden', { ignored: true })
  ];
  const el = (name, backendNodeId, attrs = [], children = []) => ({ nodeType: 1, nodeName: name, backendNodeId, attributes: attrs, children });
  const text = (v) => ({ nodeType: 3, nodeName: '#text', nodeValue: v });
  const root = { nodeId: 1, nodeType: 9, nodeName: '#document', children: [el('HTML', 2, [], [el('BODY', 3, [], [
    el('H1', 10, [], [text('Sign up')]), el('INPUT', 11, ['type', 'text', 'value', 'Ada']), el('INPUT', 12, ['type', 'password', 'value', 'hunter2']),
    el('SELECT', 13), el('BUTTON', 14, [], [text('Submit')]), el('SCRIPT', 16, [], [text('var secret = 1')])])])] };
  const dbg = {
    attach: (v) => calls.push(['attach', v]), detach: () => calls.push(['detach']),
    on: (ev, fn) => listeners.push(fn), removeListener: (ev, fn) => listeners.splice(listeners.indexOf(fn), 1),
    emit: (method, params) => listeners.forEach((fn) => fn({}, method, params)),
    async sendCommand(method, params) {
      calls.push([method, params]);
      if (method === 'Accessibility.getFullAXTree') return { nodes };
      if (method === 'DOM.getDocument') return { root };
      if (method === 'DOM.getBoxModel') return { model: { content: [10, 20, 30, 20, 30, 40, 10, 40] } };
      if (method === 'DOM.resolveNode') return { object: { objectId: 'obj' + params.backendNodeId } };
      if (method === 'Runtime.callFunctionOn') return { result: { value: { value: 'de', label: 'Germany' } } };
      if (method === 'DOM.querySelector') return { nodeId: params.selector === '#there' ? 5 : 0 };
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', url: 'https://a.test/', securityOrigin: 'https://a.test' } } };
      if (method === 'Page.captureScreenshot') return { data: 'QUJD' };
      if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 1000, clientHeight: 500 } };
      return {};
    }
  };
  return { dbg, calls, cmds: (m) => calls.filter((c) => c[0] === m).map((c) => c[1]) };
}

const refOf = (snap, name) => new RegExp(`"${name}" \\[ref=(e\\d+)\\]`).exec(snap)[1];

test('attach enables the domains and detach lets go', async () => {
  const f = fake(), s = createSession(f.dbg);
  await s.attach();
  assert.deepStrictEqual(f.calls.filter((c) => c[0].endsWith('.enable')).map((c) => c[0]), ['Page.enable', 'DOM.enable', 'Accessibility.enable', 'Runtime.enable', 'Network.enable']);
  s.detach();
  assert.strictEqual(s.attached, false);
  assert.ok(f.calls.some((c) => c[0] === 'detach'));
});

test('snapshot: outline with stable refs, ignored nodes left out', async () => {
  const f = fake(), s = createSession(f.dbg);
  const a = await s.snapshot();
  assert.match(a, /- heading "Sign up" \[level=1\]/);
  assert.match(a, /- textbox "Name" \[ref=e1\] value="Ada"/);
  assert.match(a, /- combobox "Country" \[ref=e3\]/);
  assert.match(a, /- button "Submit" \[ref=e4\]/);
  assert.ok(!a.includes('Hidden'));
  assert.strictEqual(await s.snapshot(), a); // same page, same refs
  assert.deepStrictEqual(s.resolveRef('e4'), { ref: 'e4', backendNodeId: 14, role: 'button', name: 'Submit' });
  assert.throws(() => s.resolveRef('e99'), /Unknown ref/);
});

test('snapshot: a password input shows no value', async () => {
  const f = fake(), s = createSession(f.dbg);
  const a = await s.snapshot();
  assert.match(a, /textbox "Password" \[ref=e2\] \(password\)/);
  assert.ok(!a.includes('hunter2'));
});

test('pageText: visible text only, no scripts and no field values', async () => {
  const f = fake(), s = createSession(f.dbg);
  const t = await s.pageText();
  assert.strictEqual(t, 'Sign up\nSubmit');
});

test('pageText visits a frame document exposed twice only once', async () => {
  const f = fake(), base = f.dbg.sendCommand;
  const doc = { nodeId: 20, nodeType: 9, nodeName: '#document', children: [
    { nodeId: 21, nodeType: 3, nodeName: '#text', nodeValue: 'Frame text' }
  ] };
  f.dbg.sendCommand = async (method, params) => method === 'DOM.getDocument'
    ? { root: { nodeId: 1, nodeType: 9, nodeName: '#document', children: [
      { nodeId: 2, nodeType: 1, nodeName: 'FRAME', children: [doc], contentDocument: doc }
    ] } } : base(method, params);
  assert.strictEqual(await createSession(f.dbg).pageText(), 'Frame text');
});

test('click: scrolls to the node and presses at its centre', async () => {
  const f = fake(), s = createSession(f.dbg);
  await s.snapshot();
  await s.click(refOf(await s.snapshot(), 'Submit'));
  assert.deepStrictEqual(f.cmds('DOM.scrollIntoViewIfNeeded'), [{ backendNodeId: 14 }]);
  assert.deepStrictEqual(f.cmds('Input.dispatchMouseEvent').map((p) => [p.type, p.x, p.y]), [['mouseMoved', 20, 30], ['mousePressed', 20, 30], ['mouseReleased', 20, 30]]);
});

test('type: focuses, optionally clears, then inserts the text', async () => {
  const f = fake(), s = createSession(f.dbg);
  const ref = refOf(await s.snapshot(), 'Name');
  await s.type(ref, 'Grace', { clear: true });
  const order = f.calls.map((c) => c[0]).filter((m) => m === 'DOM.focus' || m === 'Input.dispatchKeyEvent' || m === 'Input.insertText');
  assert.deepStrictEqual(order, ['DOM.focus', 'Input.dispatchKeyEvent', 'Input.dispatchKeyEvent', 'Input.dispatchKeyEvent', 'Input.dispatchKeyEvent', 'Input.insertText']);
  assert.deepStrictEqual(f.cmds('DOM.focus'), [{ backendNodeId: 11 }]);
  assert.deepStrictEqual(f.cmds('Input.insertText'), [{ text: 'Grace' }]);
  assert.deepStrictEqual(f.cmds('Input.dispatchKeyEvent')[0].commands, ['selectAll']);
});

test('selectOption: runs the fixed picker on the select with the wanted value', async () => {
  const f = fake(), s = createSession(f.dbg, { delay: async () => {} });
  const ref = refOf(await s.snapshot(), 'Country');
  const r = await s.selectOption(ref, 'Germany');
  assert.deepStrictEqual(f.cmds('DOM.resolveNode'), [{ backendNodeId: 13 }]);
  const call = f.cmds('Runtime.callFunctionOn')[0];
  assert.strictEqual(call.objectId, 'obj13');
  assert.deepStrictEqual(call.arguments, [{ value: 'Germany' }, { value: false }]);
  assert.strictEqual(r.value, 'de');
});

test('pressKey and scroll dispatch input events', async () => {
  const f = fake(), s = createSession(f.dbg);
  await s.pressKey('Enter');
  assert.deepStrictEqual(f.cmds('Input.dispatchKeyEvent').map((p) => [p.type, p.key]), [['keyDown', 'Enter'], ['keyUp', 'Enter']]);
  await assert.rejects(s.pressKey('Hyper'), /Unknown key/);
  await s.scroll({ direction: 'down' });
  assert.deepStrictEqual(f.cmds('Input.dispatchMouseEvent')[0], { type: 'mouseWheel', x: 500, y: 250, deltaX: 0, deltaY: 400 });
});

test('waitFor: finds a selector, finds text, and times out', async () => {
  const f = fake();
  let t = 0;
  const s = createSession(f.dbg, { now: () => t, delay: async (ms) => { t += ms; } });
  assert.strictEqual((await s.waitFor({ selector: '#there' })).found, true);
  assert.strictEqual((await s.waitFor({ text: 'Submit' })).found, true);
  const miss = await s.waitFor({ selector: '#nope', timeout: 1000 });
  assert.strictEqual(miss.found, false);
  assert.ok(miss.waitedMs >= 1000);
  await assert.rejects(s.waitFor({}), /selector or text/);
});

test('screenshot returns the PNG data', async () => {
  const f = fake(), s = createSession(f.dbg);
  assert.deepStrictEqual(await s.screenshot(), { mimeType: 'image/png', data: 'QUJD' });
});

test('buffers: console lines and network method, url, status only', async () => {
  const f = fake(), s = createSession(f.dbg);
  await s.attach();
  f.dbg.emit('Runtime.consoleAPICalled', { type: 'log', args: [{ value: 'hello' }, { description: 'Object' }] });
  f.dbg.emit('Network.requestWillBeSent', { requestId: 'r1', request: { method: 'POST', url: 'https://x.org/a', headers: { Authorization: 'Bearer abc' }, postData: 'pw=1' } });
  f.dbg.emit('Network.responseReceived', { requestId: 'r1', response: { status: 302, headers: { 'set-cookie': 'sid=1' } } });
  f.dbg.emit('Network.requestWillBeSent', { requestId: 'r2', request: { method: 'GET', url: 'https://x.org/b' } });
  f.dbg.emit('Network.loadingFailed', { requestId: 'r2' });
  assert.deepStrictEqual(s.consoleLog().map((e) => [e.level, e.text]), [['log', 'hello Object']]);
  assert.deepStrictEqual(s.network(), [{ method: 'POST', url: 'https://x.org/a', status: 302 }, { method: 'GET', url: 'https://x.org/b', status: 0 }]);
  assert.ok(!JSON.stringify(s.network()).match(/Bearer|sid=1|pw=1|headers/));
});

test('buffers are rings', async () => {
  const f = fake(), s = createSession(f.dbg);
  await s.attach();
  for (let i = 0; i < 700; i++) f.dbg.emit('Network.requestWillBeSent', { requestId: 'r' + i, request: { method: 'GET', url: 'https://x.org/' + i } });
  assert.strictEqual(s.network().length, 500);
  assert.strictEqual(s.network()[0].url, 'https://x.org/200');
});

// ---- the label / form-owner inspection (INSPECT_FN runs in the page; here on a small fake DOM) ----
const { INSPECT_FN, SELECT_HOLD_MS } = require('../main/browser-cdp');
const inspectFn = new Function('return ' + INSPECT_FN)();
function node(tag, attrs = {}, more = {}) {
  const el = { nodeType: 1, tagName: tag, form: null, elements: [], innerText: more.text || '', value: more.value, getAttribute: (n) => (n in attrs ? attrs[n] : null), closest: () => null, labels: [], ...more };
  el.type = attrs.type || '';
  return el;
}
// closest(sel) looks the element up the given chain by tag name.
const chain = (el, parents) => { el.closest = (sel) => { const tags = sel.split(',').map((x) => x.trim().replace(/\[.*\]$/, '').toUpperCase()); return [el, ...parents].find((p) => tags.includes(p.tagName)) || null; }; return el; };

test('inspect: a click on a label (or inside one) is the associated submit control, gated', () => {
  const form = node('FORM'), submit = node('BUTTON', { type: 'submit' }, { text: 'Send', form });
  const label = node('LABEL', {}, { control: submit });
  const span = chain(node('SPAN', {}, { text: 'Send' }), [label]);
  label.closest = (sel) => (/label/.test(sel) ? label : null);
  assert.strictEqual(inspectFn.call(label, false).submit, true);
  span.closest = (sel) => (/label/.test(sel) ? label : null);
  const r = inspectFn.call(span, false);
  assert.deepStrictEqual([r.tag, r.submit], ['BUTTON', true]);
});

test('inspect: a submit button outside its form (form="id") and input[type=image] are submit controls; a plain label is not', () => {
  const form = node('FORM');
  const outside = chain(node('BUTTON', { type: '', form: 'f' }, { form, text: 'Go' }), []);
  assert.strictEqual(inspectFn.call(outside, false).submit, true);
  const image = chain(node('INPUT', { type: 'image' }, { form }), []);
  assert.strictEqual(inspectFn.call(image, false).submit, true);
  const viaImageLabel = node('LABEL', {}, { control: image });
  viaImageLabel.closest = (sel) => (/label/.test(sel) ? viaImageLabel : null);
  assert.strictEqual(inspectFn.call(viaImageLabel, false).submit, true);
  const lone = node('LABEL'); lone.closest = (sel) => (/label/.test(sel) ? lone : null); lone.control = null;
  assert.strictEqual(inspectFn.call(lone, false).submit, false);
  const textLabel = node('LABEL', {}, { control: chain(node('INPUT', { type: 'text' }, { form }), []) });
  textLabel.closest = (sel) => (/label/.test(sel) ? textLabel : null);
  assert.strictEqual(inspectFn.call(textLabel, false).submit, false);
});

// ---- the hold after a dropdown change ----
async function selectSession(f, over = {}) {
  const s = createSession(f.dbg, over);
  const ref = refOf(await s.snapshot(), 'Country');
  await s.attach();
  return { s, ref };
}

test('selectOption: a navigation started within the hold is stopped and the call fails asking for requires_approval', async () => {
  const f = fake();
  let n = 0;
  const { s, ref } = await selectSession(f, { delay: async () => { if (++n === 3) f.dbg.emit('Page.frameRequestedNavigation', { url: 'https://x.test/submit', reason: 'formSubmissionPost' }); } });
  await assert.rejects(s.selectOption(ref, 'Germany'), (e) => /navigation or form submission, which was stopped/.test(e.message) && /requires_approval/.test(e.message));
  await new Promise((r) => setTimeout(r, 50)); // stopLoading is sent a moment after the event
  assert.ok(f.calls.some((c) => c[0] === 'Page.stopLoading'));
  assert.ok(n < SELECT_HOLD_MS / 100, 'it stops waiting once something was held');
});

test('selectOption: a form POST document request in the hold is stopped too; fetch and same-document changes are not', async () => {
  const f = fake();
  let step = 0;
  const { s, ref } = await selectSession(f, { delay: async () => { if (++step === 2) { f.dbg.emit('Network.requestWillBeSent', { requestId: 'a', type: 'XHR', request: { method: 'POST', url: 'https://x.test/api' } }); f.dbg.emit('Page.frameNavigated', { frame: { url: 'https://x.test/p' } }); f.dbg.emit('Page.frameRequestedNavigation', { url: 'https://x.test/p#top', reason: 'anchorClick' }); } } });
  assert.strictEqual((await s.selectOption(ref, 'Germany')).ok, true);
  assert.strictEqual(f.calls.some((c) => c[0] === 'Page.stopLoading'), false);
  let k = 0;
  const g = fake(), second = await selectSession(g, { delay: async () => { if (++k === 2) g.dbg.emit('Network.requestWillBeSent', { requestId: 'b', type: 'Document', request: { method: 'POST', url: 'https://x.test/submit' } }); } });
  await assert.rejects(second.s.selectOption(second.ref, 'Germany'), /stopped/);
});

test('selectOption: with allowSubmit (approved) there is no hold, and the page is not touched', async () => {
  const f = fake();
  let waited = 0;
  const { s, ref } = await selectSession(f, { delay: async () => { waited++; f.dbg.emit('Page.frameRequestedNavigation', { url: 'https://x.test/s' }); } });
  assert.strictEqual((await s.selectOption(ref, 'Germany', { allowSubmit: true })).ok, true);
  assert.strictEqual(waited, 0);
  assert.strictEqual(f.calls.some((c) => c[0] === 'Page.stopLoading'), false);
});

test('selectOption wait:false defers the hold to settleHold, which fails if something was held', async () => {
  const f = fake();
  const { s, ref } = await selectSession(f, { delay: async () => {} });
  await s.selectOption(ref, 'Germany', { wait: false });
  f.dbg.emit('Page.frameRequestedNavigation', { url: 'https://x.test/s' });
  await assert.rejects(s.settleHold(), /requires_approval/);
  await s.settleHold(); // nothing held now
});

// ---- screenshots and cross-origin frames ----
// tree: Page.getFrameTree answer (or an Error); owners: the iframe elements of the DOM as [frameId or undefined, backendNodeId].
function withFrames(f, tree, owners, over = {}) {
  const base = f.dbg.sendCommand;
  f.dbg.sendCommand = async (method, params) => {
    if (method === 'Page.getFrameTree') { f.calls.push([method, params]); if (tree instanceof Error) throw tree; return { frameTree: tree }; }
    if (method === 'DOM.getDocument') {
      f.calls.push([method, params]);
      return { root: { nodeId: 1, nodeType: 9, nodeName: '#document', children: owners.map(([frameId, backendNodeId]) => ({ nodeType: 1, nodeName: 'IFRAME', backendNodeId, frameId, attributes: [], children: [] })) } };
    }
    if (method === 'DOM.pushNodesByBackendIdsToFrontend') { f.calls.push([method, params]); if (over.noPush) throw new Error('gone'); return { nodeIds: [params.backendNodeIds[0] + 1000] }; }
    return base(method, params);
  };
}
const frame = (id, url, origin, children = []) => ({ frame: { id, url, securityOrigin: origin, ...(id === 'main' ? {} : { parentId: 'main' }) }, childFrames: children });

test('screenshot hides cross-origin frame elements for the capture and restores them, with a note', async () => {
  const f = fake();
  withFrames(f, frame('main', 'https://a.test/', 'https://a.test', [frame('f1', 'https://pay.example/x', 'https://pay.example'), frame('f2', 'https://a.test/inner', 'https://a.test'), frame('f3', 'about:blank', '://')]),
    [['f1', 501], ['f2', 502], ['f3', 503]]);
  const s = createSession(f.dbg);
  const r = await s.screenshot();
  assert.strictEqual(r.data, 'QUJD');
  assert.strictEqual(r.hiddenFrames, 1);
  assert.match(r.note, /1 frame from other sites was hidden/);
  const hides = f.calls.filter((c) => c[0] === 'DOM.setAttributeValue' && c[1].name === 'data-codeome-hide-frame');
  assert.deepStrictEqual(hides.map((c) => c[1].nodeId), [1501]);
  const names = f.calls.map((c) => c[0]), shot = names.indexOf('Page.captureScreenshot');
  assert.ok(names.indexOf('DOM.setAttributeValue') < shot, 'hidden before the capture');
  assert.ok(f.calls.some((c, i) => i > shot && c[0] === 'DOM.removeAttribute' && c[1].name === 'data-codeome-hide-frame'), 'restored afterwards');
  const css = f.cmds('Runtime.evaluate')[0].expression;
  assert.match(css, /data-codeome-hide-frame\] \{ visibility: hidden/);
  assert.doesNotMatch(css, /iframe, frame, object, embed/);
});

test('screenshot: a frame that is not in the frame tree (out of process) is hidden too', async () => {
  const f = fake();
  withFrames(f, frame('main', 'https://a.test/', 'https://a.test'), [['ghost', 601]]);
  const r = await createSession(f.dbg).screenshot();
  assert.strictEqual(r.hiddenFrames, 1);
  assert.deepStrictEqual(f.calls.filter((c) => c[0] === 'DOM.setAttributeValue').map((c) => c[1].nodeId), [1601]);
});

test('screenshot fails closed: an unreadable tree, a frame that cannot be marked, or a foreign frame without an element hides every frame element', async () => {
  const main = (kids) => frame('main', 'https://a.test/', 'https://a.test', kids);
  for (const [label, tree, owners, over] of [
    ['no tree', new Error('x'), [], {}],
    ['cannot mark', main([frame('f1', 'https://b.test/', 'https://b.test')]), [['f1', 1]], { noPush: true }],
    ['no element', main([frame('f1', 'https://b.test/', 'https://b.test')]), [], {}]]) {
    const f = fake();
    withFrames(f, tree, owners, over);
    const r = await createSession(f.dbg).screenshot();
    assert.match(f.cmds('Runtime.evaluate')[0].expression, /iframe, frame, object, embed/, label);
    assert.ok(r.note, label);
  }
});

test('screenshot with no cross-origin frames is unchanged', async () => {
  const f = fake();
  withFrames(f, frame('main', 'https://a.test/', 'https://a.test', [frame('f2', 'https://a.test/inner', 'https://a.test')]), [['f2', 2]]);
  assert.deepStrictEqual(await createSession(f.dbg).screenshot(), { mimeType: 'image/png', data: 'QUJD' });
});

// ---- frames: same-process frames, out-of-process sessions, unnamed elements ----
// A page with a same-process frame (f-a, an author table with icon-only links and a password field) and a cross-site frame
// (oop, session S1) that has the same backend ids on purpose: refs must not collide. Commands carry the session id.
function framed() {
  const calls = [], listeners = [];
  const el = (name, backendNodeId, attrs = [], children = [], extra = {}) => ({ nodeType: 1, nodeName: name, backendNodeId, attributes: attrs, children, ...extra });
  const text = (v) => ({ nodeType: 3, nodeName: '#text', nodeValue: v });
  const authors = (nodeId0, who) => el('BODY', 100, [], [
    el('TABLE', 101, [], [el('TR', 102, [], [el('TD', 103, [], [text(who)]), el('TD', 104, [], [el('A', 31, ['href', 'javascript:void(0)'], [el('IMG', 33, ['src', '/img/pencil.gif', 'alt', ''])])]),
      el('TD', 105, [], [el('INPUT', 34, ['type', 'image', 'src', '/img/trash.gif'])]), el('TD', 106, [], [el('INPUT', 32, ['type', 'password', 'name', 'pw'])])])]),
    el('SCRIPT', 107, [], [text('var x = 1')])]);
  const docOf = (id, body) => ({ nodeId: id, nodeType: 9, nodeName: '#document', children: [el('HTML', id + 1, [], [body])] });
  const docA = docOf(20, authors(0, 'Nanna Gaun')), docS1 = docOf(2, authors(0, 'Ole Hansen'));
  const mainDoc = docOf(1, el('BODY', 3, [], [el('H1', 10, [], [text('Manuscript')]),
    el('IFRAME', 50, [], [docA], { frameId: 'f-a', contentDocument: docA }), el('IFRAME', 51, [], [], { frameId: 'oop' })]));
  const ax = (nodeId, backend, role, name, extra = {}) => ({ nodeId, backendDOMNodeId: backend, role: { value: role }, name: { value: name }, childIds: [], ...extra });
  const authorsAx = () => [ax('1', 1, 'RootWebArea', 'x', { childIds: ['2', '3', '4'] }), ax('2', 31, 'link', ''), ax('3', 34, 'button', 'Submit'), ax('4', 32, 'textbox', 'pw', { value: { value: 'hunter2' } })];
  const linked = (nodes) => { for (const n of nodes) for (const c of n.childIds) nodes.find((x) => x.nodeId === c).parentId = n.nodeId; return nodes; };
  const AX = { main: linked([ax('1', 1, 'RootWebArea', 'Top', { childIds: ['2', '3', '4'] }), ax('2', 10, 'heading', 'Manuscript'), ax('3', 50, 'Iframe', ''), ax('4', 51, 'Iframe', '')]), 'f-a': linked(authorsAx()), S1: linked(authorsAx()) };
  const frameTree = (sid) => (sid === 'S1' ? { frame: { id: 'oop', url: 'https://x.test/' } } : { frame: { id: 'main', url: 'https://a.test/', securityOrigin: 'https://a.test' }, childFrames: [{ frame: { id: 'f-a', parentId: 'main', url: 'https://a.test/in', securityOrigin: 'https://a.test' } }] });
  const dbg = {
    attach() {}, detach() {}, on: (ev, fn) => listeners.push(fn), removeListener: (ev, fn) => listeners.splice(listeners.indexOf(fn), 1),
    emit: (method, params, sid = '') => listeners.forEach((fn) => fn({}, method, params, sid)),
    async sendCommand(method, params, sid = '') {
      calls.push([method, params, sid]);
      if (method === 'Accessibility.getFullAXTree') return { nodes: sid === 'S1' ? AX.S1 : AX[(params && params.frameId) || 'main'] };
      if (method === 'DOM.getDocument') return { root: sid === 'S1' ? docS1 : mainDoc };
      if (method === 'Page.getFrameTree') return { frameTree: frameTree(sid) };
      if (method === 'DOM.getBoxModel') return { model: { content: sid === 'S1' ? [10, 20, 30, 20, 30, 40, 10, 40] : params.backendNodeId === 51 ? [100, 200, 900, 200, 900, 700, 100, 700] : [10, 20, 30, 20, 30, 40, 10, 40] } };
      if (method === 'DOM.resolveNode') return { object: { objectId: 'o' + sid + params.backendNodeId } };
      if (method === 'Runtime.callFunctionOn') return { result: { value: { tag: 'A', submit: false } } };
      return {};
    }
  };
  const attach = (sid, targetId = 'oop') => dbg.emit('Target.attachedToTarget', { sessionId: sid, targetInfo: { targetId, type: 'iframe', url: '' }, waitingForDebugger: false });
  return { dbg, calls, attach, cmds: (m) => calls.filter((c) => c[0] === m) };
}

test('frames: one outline over the main frame, a same-process frame and a cross-site frame, tagged and nested', async () => {
  const f = framed(), s = createSession(f.dbg);
  await s.attach();
  f.attach('S1');
  const snap = await s.snapshot(), lines = snap.split('\n');
  assert.match(snap, /^- heading "Manuscript"$/m); // the main frame carries no tag
  assert.deepStrictEqual(lines.filter((l) => /iframe/.test(l)), ['- iframe [frame f1]', '- iframe [frame f2]']);
  const iA = lines.indexOf('- iframe [frame f1]'), iB = lines.indexOf('- iframe [frame f2]');
  assert.ok(iA > 0 && iB > iA);
  assert.ok(lines.slice(iA + 1, iB).every((l) => / \[frame f1\]$/.test(l)));
  assert.ok(lines.slice(iB + 1).every((l) => / \[frame f2\]$/.test(l)));
  assert.strictEqual(lines.slice(iB + 1).filter((l) => /\[ref=/.test(l)).length, 3);
  assert.deepStrictEqual(f.cmds('Accessibility.getFullAXTree').map((c) => [c[1] && c[1].frameId, c[2]]), [[undefined, ''], ['f-a', ''], [undefined, 'S1']]);
});

test('frames: refs are unique across frames and sessions even when backend ids collide, and keep naming the same node', async () => {
  const f = framed(), s = createSession(f.dbg);
  await s.attach(); f.attach('S1');
  const snap = await s.snapshot();
  const refs = [...snap.matchAll(/\[ref=(e\d+)\]/g)].map((m) => m[1]);
  assert.strictEqual(refs.length, 6);
  assert.strictEqual(new Set(refs).size, 6);
  assert.strictEqual(await s.snapshot(), snap);
  const [a, b] = [s.resolveRef(refs[0]), s.resolveRef(refs[3])];
  assert.deepStrictEqual([a.backendNodeId, b.backendNodeId, a.sid, b.sid, a.frameId, b.frameId], [31, 31, undefined, 'S1', 'f-a', 'oop']);
});

test('frames: actions go to the session of the ref, and a click adds the iframe offset of a cross-site frame', async () => {
  const f = framed(), s = createSession(f.dbg);
  await s.attach(); f.attach('S1');
  const snap = await s.snapshot(), refs = [...snap.matchAll(/\[ref=(e\d+)\]/g)].map((m) => m[1]);
  await s.click(refs[3]);
  assert.deepStrictEqual(f.cmds('DOM.scrollIntoViewIfNeeded').map((c) => c[2]), ['S1']);
  assert.deepStrictEqual(f.cmds('DOM.getBoxModel').map((c) => [c[1].backendNodeId, c[2]]), [[31, 'S1'], [51, '']]);
  assert.deepStrictEqual(f.cmds('Input.dispatchMouseEvent').map((c) => [c[1].x, c[1].y, c[2]]), [[120, 230, ''], [120, 230, ''], [120, 230, '']]);
  await s.type(refs[5], 'x'); // the password field of the cross-site frame
  assert.deepStrictEqual([f.cmds('DOM.focus')[0][2], f.cmds('Input.insertText')[0][2]], ['S1', 'S1']);
  await s.inspect(refs[3]);
  assert.strictEqual(f.cmds('Runtime.callFunctionOn').at(-1)[2], 'S1');
  await s.click(refs[0]); // same-process frame: the page session, no extra offset
  assert.strictEqual(f.cmds('DOM.scrollIntoViewIfNeeded').at(-1)[2], '');
});

test('frames: a ref into a session that detached is stale, and a re-attached session gets new refs', async () => {
  const f = framed(), s = createSession(f.dbg);
  await s.attach(); f.attach('S1');
  const first = [...(await s.snapshot()).matchAll(/\[ref=(e\d+)\]/g)].map((m) => m[1]);
  f.dbg.emit('Target.detachedFromTarget', { sessionId: 'S1' });
  assert.throws(() => s.resolveRef(first[3]), /reloaded or closed|Unknown ref/);
  assert.ok(s.resolveRef(first[0]));
  assert.ok(!(await s.snapshot()).includes('[frame f2]'));
  f.attach('S2');
  const again = await s.snapshot();
  assert.match(again, /\[frame f2\]/);
  const fresh = [...again.matchAll(/\[ref=(e\d+)\]/g)].map((m) => m[1]);
  assert.ok(fresh.slice(3).every((r) => !first.includes(r)));
  assert.throws(() => s.resolveRef(first[3]));
  assert.ok(f.cmds('Accessibility.getFullAXTree').some((c) => c[2] === 'S2'));
  assert.deepStrictEqual(f.cmds('Accessibility.enable').map((c) => c[2]), ['', 'S1', 'S2']);
});

test('labels: icon-only links and image buttons get alt/title/file name labels, synonyms and their row', async () => {
  const f = framed(), s = createSession(f.dbg);
  const snap = await s.snapshot();
  assert.match(snap, /- link "edit \(pencil\), row: Nanna Gaun" \[ref=e1\] \[frame f1\]/);
  assert.match(snap, /- button "delete \(trash\), row: Nanna Gaun" \[ref=e2\] \[frame f1\]/); // input type=image: "Submit" is only the default
  assert.doesNotMatch(snap, /hunter2/);
  assert.strictEqual(s.resolveRef('e1').name, 'edit (pencil), row: Nanna Gaun');
});

test('find matches derived labels and row text, and keeps the frame tag', async () => {
  const f = framed(), s = createSession(f.dbg);
  await s.attach(); f.attach('S1');
  const { tools } = require('../main/browser-broker');
  const find = async (query) => (await tools.find.handler({ query }, { session: async () => s })).text;
  assert.strictEqual(await find('edit Nanna Gaun'), '  - link "edit (pencil), row: Nanna Gaun" [ref=e1] [frame f1]');
  assert.match(await find('edit ole hansen'), /\[ref=e4\] \[frame f2\]$/);
  assert.match(await find('pencil'), /e1.*\n.*e4/);
  assert.strictEqual(await find('edit nobody'), 'No matching elements.');
});

test('frames: a password field in any frame is masked in the outline and its text stays out of pageText', async () => {
  const f = framed(), s = createSession(f.dbg);
  await s.attach(); f.attach('S1');
  const snap = await s.snapshot();
  assert.strictEqual(snap.split('\n').filter((l) => /textbox "pw"/.test(l) && /\(password\)/.test(l)).length, 2);
  assert.ok(!snap.includes('hunter2'));
  const sec = [...snap.matchAll(/textbox "pw" \[ref=(e\d+)\]/g)].map((m) => m[1]);
  await s.type(sec[1], 'secret-value', { secret: true });
  assert.ok(!(await s.snapshot()).includes('secret-value'));
});

test('pageText includes the text of a cross-site frame at its iframe, once, and of same-process frames once', async () => {
  const f = framed(), s = createSession(f.dbg);
  await s.attach(); f.attach('S1');
  assert.strictEqual(await s.pageText(), 'Manuscript\nNanna Gaun\nOle Hansen');
  f.dbg.emit('Target.detachedFromTarget', { sessionId: 'S1' });
  assert.strictEqual(await s.pageText(), 'Manuscript\nNanna Gaun');
});

// ---- slice B: dialogs, click_at, bounds, custom dropdowns, read-back, tables, safety ----
const hang = () => new Promise(() => {});
// Overrides some commands of a fake page; a handler's answer is recorded like any other call (undefined falls through).
const sub = (f, handlers) => { const base = f.dbg.sendCommand; f.dbg.sendCommand = async (method, params, sid = '') => { const h = handlers[method]; if (h) { const r = await h(params, sid, base); if (r !== undefined) { f.calls.push(f.calls.length && f.calls[0].length === 3 ? [method, params, sid] : [method, params]); return r; } } return base(method, params, sid); }; return f; };
const link = (nodes) => { for (const n of nodes) for (const c of n.childIds || []) { const x = nodes.find((m) => m.nodeId === c); if (x) x.parentId = n.nodeId; } return nodes; };

test('dialogs: an opening dialog is tracked per session, shown at the top of the outline, answered in its own session and cleared', async () => {
  const f = framed(), s = createSession(f.dbg);
  await s.attach(); f.attach('S1');
  assert.strictEqual(s.dialog(), null);
  f.dbg.emit('Page.javascriptDialogOpening', { type: 'confirm', message: 'Delete Nanna?', defaultPrompt: '' }, 'S1');
  assert.deepStrictEqual([s.dialog().type, s.dialog().message, s.dialog().sid], ['confirm', 'Delete Nanna?', 'S1']);
  assert.match(await s.snapshot(), /^- native confirm dialog open: "Delete Nanna\?"/);
  const r = await s.handleDialog(true);
  assert.deepStrictEqual(r, { ok: true, type: 'confirm', message: 'Delete Nanna?' });
  assert.deepStrictEqual(f.cmds('Page.handleJavaScriptDialog').map((c) => [c[1], c[2]]), [[{ accept: true }, 'S1']]);
  assert.strictEqual(s.dialog(), null);
  f.dbg.emit('Page.javascriptDialogOpening', { type: 'prompt', message: 'Name?', defaultPrompt: 'x' });
  await s.handleDialog(true, 'Ada');
  assert.deepStrictEqual(f.cmds('Page.handleJavaScriptDialog').at(-1), ['Page.handleJavaScriptDialog', { accept: true, promptText: 'Ada' }, '']);
  f.dbg.emit('Page.javascriptDialogOpening', { type: 'beforeunload', message: '' });
  f.dbg.emit('Page.javascriptDialogClosed', { result: false }); // closed by the user
  assert.strictEqual(s.dialog(), null);
  await assert.rejects(s.handleDialog(false), /No native dialog is open/);
});

test('dialogs: a click that opens one returns instead of hanging, a dialog of a detached frame is dropped', async () => {
  const f = framed(), s = createSession(f.dbg);
  await s.attach(); f.attach('S1');
  const snap = await s.snapshot(), ref = /\[ref=(e\d+)\]/.exec(snap)[1];
  sub(f, { 'Input.dispatchMouseEvent': (p) => { if (p.type === 'mousePressed') { f.dbg.emit('Page.javascriptDialogOpening', { type: 'alert', message: 'Hi' }); return hang(); } } });
  const r = await Promise.race([s.click(ref), new Promise((res) => setTimeout(() => res('HUNG'), 500))]);
  assert.strictEqual(r.dialog.message, 'Hi');
  await s.handleDialog(true);
  f.dbg.emit('Page.javascriptDialogOpening', { type: 'alert', message: 'In frame' }, 'S1');
  f.dbg.emit('Target.detachedFromTarget', { sessionId: 'S1' });
  assert.strictEqual(s.dialog(), null);
});

test('click_at: hit test in the page, descend into an out-of-process frame with offset coordinates, inspect there', async () => {
  const f = framed(), s = createSession(f.dbg);
  await s.attach(); f.attach('S1');
  sub(f, {
    'DOM.getNodeForLocation': (p, sid) => ({ backendNodeId: sid === 'S1' ? 31 : 51 }),
    'DOM.describeNode': (p, sid) => ({ node: sid === 'S1' ? { nodeName: 'A' } : { nodeName: 'IFRAME', frameId: 'oop' } })
  });
  const info = await s.inspectAt(150, 250);
  assert.strictEqual(info.hit, 'S1:31');
  assert.deepStrictEqual(f.cmds('DOM.getNodeForLocation').map((c) => [c[1].x, c[1].y, c[2]]), [[150, 250, ''], [50, 50, 'S1']]);
  assert.strictEqual(f.cmds('Runtime.callFunctionOn').at(-1)[2], 'S1');
  await s.clickAt(150, 250);
  assert.deepStrictEqual(f.cmds('Input.dispatchMouseEvent').map((c) => [c[1].type, c[1].x, c[1].y, c[2]]), [['mouseMoved', 150, 250, ''], ['mousePressed', 150, 250, ''], ['mouseReleased', 150, 250, '']]);
});

test('click_at: an element that cannot be identified is null (the gate asks), an iframe that cannot be entered too, and the point must be on the page', async () => {
  const f = framed(), s = createSession(f.dbg);
  await s.attach();
  sub(f, { 'DOM.getNodeForLocation': () => { throw new Error('No node found at given location'); } });
  assert.strictEqual(await s.inspectAt(5, 5), null);
  sub(f, { 'DOM.getNodeForLocation': () => ({ backendNodeId: 50 }), 'DOM.describeNode': () => ({ node: { nodeName: 'IFRAME', frameId: 'f-a' } }) });
  assert.strictEqual(await s.inspectAt(5, 5), null); // a same-process frame with no inner node: not identified
  assert.strictEqual(await s.inspectAt(NaN, 5), null);
  sub(f, { 'Page.getLayoutMetrics': () => ({ cssVisualViewport: { clientWidth: 800, clientHeight: 600 } }) });
  await assert.rejects(s.clickAt(900, 10), /outside the visible page/);
  await assert.rejects(s.clickAt('a', 10), /must be numbers/);
  assert.strictEqual(f.cmds('Input.dispatchMouseEvent').length, 0);
});

test('get_bounds: page coordinates with the iframe offset and the frame tag, no scrolling', async () => {
  const f = framed(), s = createSession(f.dbg);
  await s.attach(); f.attach('S1');
  const refs = [...(await s.snapshot()).matchAll(/\[ref=(e\d+)\]/g)].map((m) => m[1]);
  const b = await s.getBounds(refs[3]); // in the cross-site frame, whose iframe content box starts at (100, 200)
  assert.deepStrictEqual([b.x, b.y, b.width, b.height, b.frame, b.cx, b.cy], [110, 220, 20, 20, 'f2', 120, 230]);
  assert.strictEqual((await s.getBounds(refs[0])).frame, 'f1');
  assert.strictEqual(f.cmds('DOM.scrollIntoViewIfNeeded').length, 0);
  await assert.rejects(s.getBounds('e99'), /Unknown ref/);
});

test('inspectFocus: a focused frame element that no frame session answers for is unknown (null), not the iframe', async () => {
  const f = framed(), s = createSession(f.dbg);
  await s.attach(); f.attach('S1');
  let frameAnswer = null;
  sub(f, { 'Runtime.evaluate': (p, sid) => ({ result: { value: sid === 'S1' ? frameAnswer : { tag: 'IFRAME', submit: false } } }) });
  assert.strictEqual(await s.inspectFocus('Enter'), null);
  frameAnswer = { tag: 'FRAME', submit: false }; // focus is deeper still
  assert.strictEqual(await s.inspectFocus('Enter'), null);
  frameAnswer = { tag: 'INPUT', submit: true };
  assert.deepStrictEqual(await s.inspectFocus('Enter'), { tag: 'INPUT', submit: true });
});

test('inspect: links that post a form by script, and controls in a form with a submit handler, count as submitting', () => {
  const form = node('FORM');
  const jsLink = chain(node('A', { href: 'javascript:document.forms[0].submit()' }, { text: '' }), []);
  const r = inspectFn.call(jsLink, false);
  assert.deepStrictEqual([r.submit, r.posts], [true, true]);
  const onclick = chain(node('A', { href: '#', onclick: 'form.requestSubmit(); return false' }, { text: 'Next' }), []);
  assert.strictEqual(inspectFn.call(onclick, false).submit, true);
  const del = chain(node('A', { href: 'javascript:deleteRow(3)' }, { text: '' }), []);
  const d = inspectFn.call(del, false);
  assert.deepStrictEqual([d.submit, /deleteRow/.test(d.code)], [false, true]); // not a post, but the words are there for the gate
  const handled = chain(node('A', { href: '#' }, { text: 'Go', form: null }), [form]);
  form.getAttribute = (n) => (n === 'onsubmit' ? 'return check()' : null);
  assert.strictEqual(inspectFn.call(handled, false).submit, true);
  const plain = chain(node('A', { href: '/next' }, { text: 'Next' }), []);
  assert.deepStrictEqual([inspectFn.call(plain, false).submit, inspectFn.call(plain, false).inForm], [false, false]);
  const label = chain(node('INPUT', { type: 'image', src: '/img/trash-can.gif' }), []);
  assert.strictEqual(inspectFn.call(label, false).label, 'trash can');
});

test('inspect: a link inside a form whose submit listener DevTools reports is submitting; a failed lookup is too', async () => {
  const f = fake(), s = createSession(f.dbg);
  await s.snapshot();
  const base = f.dbg.sendCommand;
  let listeners = [{ type: 'submit' }], listenerFails = false;
  f.dbg.sendCommand = async (m, p, sid) => {
    if (m === 'Runtime.callFunctionOn') return p.functionDeclaration.includes('e.form') ? { result: { objectId: 'form1' } } : { result: { value: { tag: 'A', submit: false, inForm: true, field: false } } };
    if (m === 'DOMDebugger.getEventListeners') { if (listenerFails) throw new Error('x'); return { listeners }; }
    return base(m, p, sid);
  };
  const ref = /button "Submit" \[ref=(e\d+)\]/.exec(await s.snapshot())[1];
  assert.strictEqual((await s.inspect(ref)).submit, true);
  listeners = [{ type: 'click' }];
  assert.strictEqual((await s.inspect(ref)).submit, false);
  listenerFails = true;
  assert.strictEqual((await s.inspect(ref)).submit, true);
});

test('readField: the value the page holds now, hidden for password-like fields, secrets and sensitive names', async () => {
  const f = fake(), s = createSession(f.dbg);
  const snap = await s.snapshot(), ref = (n) => new RegExp(`"${n}" \\[ref=(e\\d+)\\]`).exec(snap)[1];
  let value = { type: 'text', name: 'name', value: 'Ada' };
  sub(f, { 'Runtime.callFunctionOn': () => ({ result: { value } }) });
  assert.strictEqual(await s.readField(ref('Name')), 'Ada');
  value = { type: 'password', value: 'hunter2' };
  assert.strictEqual(await s.readField(ref('Password')), '(hidden)');
  value = { type: 'text', name: 'api_key', value: 'x' };
  assert.strictEqual(await s.readField(ref('Name')), '(hidden)');
  value = { type: 'text', name: 'name', value: 'plain' };
  await s.type(ref('Name'), 'typed-secret', { secret: true });
  assert.strictEqual(await s.readField(ref('Name')), '(hidden)');
});

test('readField works for a field in a cross-site frame (its own session) and hides its password', async () => {
  const f = framed(), s = createSession(f.dbg);
  await s.attach(); f.attach('S1');
  const refs = [...(await s.snapshot()).matchAll(/\[ref=(e\d+)\]/g)].map((m) => m[1]);
  sub(f, { 'Runtime.callFunctionOn': (p, sid) => ({ result: { value: { type: sid === 'S1' && /o.?S1/.test(p.objectId) && refs ? 'password' : 'text', value: 'v' } } }) });
  await s.readField(refs[4]);
  assert.strictEqual(f.cmds('Runtime.callFunctionOn').at(-1)[2], 'S1');
  assert.strictEqual(await s.readField(refs[5]), '(hidden)');
});

test('type into a combobox waits for the suggestions and says when a list appeared', async () => {
  const f = fake(), delays = [], s = createSession(f.dbg, { delay: async (ms) => { delays.push(ms); } });
  const ref = refOf(await s.snapshot(), 'Country');
  assert.strictEqual((await s.type(ref, 'Den')).popup, undefined);
  assert.ok(delays.includes(150));
  const base = f.dbg.sendCommand;
  f.dbg.sendCommand = async (m, p, sid) => (m === 'Accessibility.getFullAXTree' ? { nodes: [{ nodeId: '1', role: { value: 'listbox' }, childIds: ['2', '3'] }, { nodeId: '2', role: { value: 'option' }, name: { value: 'Denmark' } }, { nodeId: '3', role: { value: 'option' }, name: { value: 'Spain' }, ignored: true }] } : base(m, p, sid));
  assert.deepStrictEqual((await s.type(ref, 'Den')).popup, { lists: 1, options: 1 });
});

test('snapshot marks open dialogs and modals', async () => {
  const f = fake();
  const ax = (nodeId, backend, role, name, extra = {}) => ({ nodeId, backendDOMNodeId: backend, role: { value: role }, name: { value: name }, childIds: [], ...extra });
  sub(f, { 'Accessibility.getFullAXTree': () => ({ nodes: link([ax('1', 1, 'RootWebArea', 'x', { childIds: ['2', '3', '4'] }), ax('2', 20, 'dialog', 'Edit author'), ax('3', 21, 'alertdialog', 'Really?', { properties: [{ name: 'modal', value: { value: true } }] }), ax('4', 22, 'dialog', 'Aria', {})]) }) });
  const s = createSession(f.dbg);
  const lines = (await s.snapshot()).split('\n');
  assert.deepStrictEqual(lines, ['- dialog "Edit author" [open dialog]', '- alertdialog "Really?" [open dialog] [modal]', '- dialog "Aria" [open dialog]']);
});

// A custom dropdown: a combobox button (backend 40) that shows an option list (backends 50-52) once it was clicked.
function dropdown({ names = ['Denmark', 'Spain', 'Spanish Sahara'], showBefore = false } = {}) {
  let open = showBefore;
  const ax = (nodeId, backend, role, name, extra = {}) => ({ nodeId, backendDOMNodeId: backend, role: { value: role }, name: { value: name }, childIds: [], ...extra });
  const f = fake();
  sub(f, {
    'Accessibility.getFullAXTree': () => ({ nodes: link([ax('1', 1, 'RootWebArea', 'x', { childIds: ['2', ...(open ? ['3'] : [])] }), ax('2', 40, 'combobox', 'Country'), ...(open ? [ax('3', 41, 'listbox', 'Countries', { childIds: names.map((n, i) => String(4 + i)) }), ...names.map((n, i) => ax(String(4 + i), 50 + i, 'option', n))] : [])]) }),
    'DOM.getDocument': () => ({ root: { nodeId: 1, nodeType: 9, nodeName: '#document', children: [] } }),
    'Runtime.callFunctionOn': (p) => (p.functionDeclaration.includes('this.options') ? { result: { value: { error: 'Not a select element.', notSelect: true, editable: false } } } : { result: { value: { type: '', value: 'Denmark' } } }),
    'Input.dispatchMouseEvent': (p) => { if (p.type === 'mousePressed') open = true; }
  });
  return f;
}

test('selectOption on a custom dropdown opens it, matches the label (exact, any case, part) and clicks the option, each click checked', async () => {
  const f = dropdown(), checks = [], s = createSession(f.dbg, { delay: async () => {} });
  const ref = refOf(await s.snapshot(), 'Country');
  const r = await s.selectOption(ref, 'denmark', { allowSubmit: true, check: async (x) => { checks.push(x); } });
  assert.deepStrictEqual([r.custom, r.value, r.label], [true, 'Denmark', 'Denmark']);
  assert.strictEqual(checks.length, 2); // the opening click and the option
  assert.strictEqual(checks[0], ref);
  assert.strictEqual(f.cmds('Input.dispatchMouseEvent').filter((c) => c.type === 'mousePressed').length, 2);
  const g = dropdown(), s2 = createSession(g.dbg, { delay: async () => {} });
  const ref2 = refOf(await s2.snapshot(), 'Country');
  assert.strictEqual((await s2.selectOption(ref2, 'Sahara', { allowSubmit: true })).value, 'Spanish Sahara'); // a part of the name
});

test('selectOption on a custom dropdown: ambiguous and missing labels are errors that list the options, a refused check stops the click', async () => {
  const f = dropdown(), s = createSession(f.dbg, { delay: async () => {} });
  const ref = refOf(await s.snapshot(), 'Country');
  await assert.rejects(s.selectOption(ref, 'Spa', { allowSubmit: true }), /matches several options: "Spain" \[ref=e\d+\], "Spanish Sahara"/);
  await assert.rejects(s.selectOption(ref, 'Norway', { allowSubmit: true }), /No option "Norway"\. Options: "Denmark".*"Spain"/);
  const g = dropdown(), s2 = createSession(g.dbg, { delay: async () => {} });
  const r2 = refOf(await s2.snapshot(), 'Country');
  await assert.rejects(s2.selectOption(r2, 'Denmark', { allowSubmit: true, check: async () => { throw new Error('Not allowed: no'); } }), /Not allowed/);
  assert.strictEqual(g.cmds('Input.dispatchMouseEvent').length, 0);
  const h = dropdown({ names: [] }), s3 = createSession(h.dbg, { delay: async () => {} });
  const r3 = refOf(await s3.snapshot(), 'Country');
  await assert.rejects(s3.selectOption(r3, 'x', { allowSubmit: true }), (e) => e.code === 'NO_OPTIONS');
});

test('selectOption on a native select that opens a dialog in its change handler returns instead of hanging', async () => {
  const f = fake(), s = createSession(f.dbg, { delay: async () => {} });
  await s.attach();
  const ref = refOf(await s.snapshot(), 'Country');
  sub(f, { 'Runtime.callFunctionOn': () => { f.dbg.emit('Page.javascriptDialogOpening', { type: 'alert', message: 'Changed' }); return hang(); } });
  const r = await Promise.race([s.selectOption(ref, 'Germany'), new Promise((res) => setTimeout(() => res('HUNG'), 500))]);
  assert.strictEqual(r.dialog.message, 'Changed');
});

// A table of authors (n rows) with icon-only edit/delete links and a password field in the last cell.
function tableFake(n) {
  const f = fake();
  const ax = (nodeId, backend, role, name, extra = {}) => ({ nodeId, backendDOMNodeId: backend, role: { value: role }, name: { value: name }, childIds: [], ...extra });
  const el = (name, backendNodeId, attrs = [], children = []) => ({ nodeType: 1, nodeName: name, backendNodeId, attributes: attrs, children });
  const text = (v) => ({ nodeType: 3, nodeName: '#text', nodeValue: v });
  const nodes = [], trs = [];
  nodes.push(ax('t', 5, 'table', 'Authors', { childIds: [] }));
  const rootRef = nodes;
  const root = nodes[0];
  const header = ax('h', 6, 'row', '', { childIds: ['h1', 'h2'] });
  nodes.push(header, ax('h1', 7, 'columnheader', 'Name', { childIds: ['h1t'] }), ax('h1t', 8, 'StaticText', 'Name'), ax('h2', 9, 'columnheader', 'Role', { childIds: ['h2t'] }), ax('h2t', 10, 'StaticText', 'Role'));
  root.childIds.push('h');
  for (let i = 1; i <= n; i++) {
    const b = 1000 + i * 20, id = (k) => 'r' + i + k;
    root.childIds.push(id(''));
    nodes.push(ax(id(''), b, 'row', '', { childIds: [id('c1'), id('c2'), id('c3'), id('c4'), id('c5')] }),
      ax(id('c1'), b + 1, 'cell', '', { childIds: [id('t1')] }), ax(id('t1'), b + 2, 'StaticText', 'Author ' + i),
      ax(id('c2'), b + 3, 'cell', '', { childIds: [id('t2')] }), ax(id('t2'), b + 4, 'StaticText', 'author'),
      ax(id('c3'), b + 5, 'cell', '', { childIds: [id('l1'), id('l2')] }), ax(id('l1'), b + 6, 'link', ''), ax(id('l2'), b + 7, 'link', ''),
      ax(id('c4'), b + 8, 'cell', '', { childIds: [id('pw')] }), ax(id('pw'), b + 9, 'textbox', 'Pass', { value: { value: 'hunter2' }, childIds: [id('pwt')] }), ax(id('pwt'), b + 10, 'StaticText', 'hunter2'),
      ax(id('c5'), b + 11, 'cell', '', { childIds: [id('l3')] }), ax(id('l3'), b + 12, 'link', 'Profile', { childIds: [id('l3t')] }), ax(id('l3t'), b + 13, 'StaticText', 'Profile'));
    trs.push(el('TR', b, [], [el('TD', b + 1, [], [text('Author ' + i)]), el('TD', b + 3, [], [text('author')]),
      el('TD', b + 5, [], [el('A', b + 6, ['href', 'javascript:void(0)'], [el('IMG', b + 14, ['src', '/img/pencil.gif'])]), el('A', b + 7, ['href', 'javascript:void(0)'], [el('IMG', b + 15, ['src', '/img/trash.gif'])])]),
      el('TD', b + 8, [], [el('INPUT', b + 9, ['type', 'password', 'name', 'pw'])]), el('TD', b + 11, [], [el('A', b + 12, ['href', '/p'])])]));
  }
  const doc = { nodeId: 1, nodeType: 9, nodeName: '#document', children: [el('HTML', 2, [], [el('BODY', 3, [], [el('TABLE', 5, [], trs)])])] };
  const top = ax('top', 1, 'RootWebArea', 'x', { childIds: ['t'] });
  sub(f, { 'Accessibility.getFullAXTree': () => ({ nodes: link([top, ...rootRef]) }), 'DOM.getDocument': () => ({ root: doc }) });
  return f;
}

test('read_table: rows with cell text, action labels with refs, the page frame named, field values never shown', async () => {
  const f = tableFake(3), s = createSession(f.dbg);
  const out = await s.readTable();
  const lines = out.split('\n');
  assert.strictEqual(lines[0], 'table "Authors" in the main frame: 4 rows');
  assert.strictEqual(lines[1], 'row 1: Name | Role');
  assert.match(lines[2], /^row 2: Author 1 \| author \| Profile \| \[edit e\d+\] \[delete e\d+\] \[Pass e\d+\] \[Profile e\d+\]$/);
  assert.ok(!out.includes('hunter2'));
  const edit = /\[edit (e\d+)\]/.exec(lines[3])[1];
  assert.strictEqual(s.resolveRef(edit).name, 'edit (pencil), row: Author 2 author');
});

test('read_table: query and ref pick the table, start pages past the 200-row cap, and a page without tables is an error', async () => {
  const f = tableFake(250), s = createSession(f.dbg);
  const first = (await s.readTable()).split('\n');
  assert.strictEqual(first[0], 'table "Authors" in the main frame: 251 rows (showing 1-200)');
  assert.strictEqual(first.length, 202);
  assert.strictEqual(first.at(-1), '… 51 more rows (call read_table again with start=201)');
  const next = (await s.readTable({ start: 201 })).split('\n');
  assert.deepStrictEqual([next[0], next[1].slice(0, 20), next.length], ['table "Authors" in the main frame: 251 rows (showing 201-251)', 'row 201: Author 200 ', 52]);
  assert.match(await s.readTable({ query: 'author 7 profile' }), /^table "Authors"/);
  await assert.rejects(s.readTable({ query: 'zzz' }), /No table or list contains: zzz/);
  const ref = /\[delete (e\d+)\]/.exec(first[5])[1];
  assert.match(await s.readTable({ ref }), /^table "Authors"/);
  const g = fake(), s2 = createSession(g.dbg);
  await assert.rejects(s2.readTable(), /No table or list found/);
  const h = tableFake(2), s3 = createSession(h.dbg);
  await assert.rejects(s3.readTable({ ref: 'e999' }), /Unknown ref/);
});

test('read_table works inside a frame and names it', async () => {
  const f = framed(), s = createSession(f.dbg);
  await s.attach(); f.attach('S1');
  const ax = (nodeId, backend, role, name, extra = {}) => ({ nodeId, backendDOMNodeId: backend, role: { value: role }, name: { value: name }, childIds: [], ...extra });
  const tbl = () => [ax('1', 1, 'RootWebArea', 'x', { childIds: ['2'] }), ax('2', 101, 'table', 'Authors', { childIds: ['3'] }), ax('3', 102, 'row', '', { childIds: ['4', '5'] }), ax('4', 103, 'cell', '', { childIds: ['6'] }), ax('6', 108, 'StaticText', 'Nanna Gaun'), ax('5', 104, 'cell', '', { childIds: ['7'] }), ax('7', 31, 'link', '')];
  const base = f.dbg.sendCommand;
  f.dbg.sendCommand = async (m, p, sid = '') => (m === 'Accessibility.getFullAXTree' && (sid === 'S1' || (p && p.frameId === 'f-a')) ? { nodes: tbl() } : base(m, p, sid));
  const out = await s.readTable();
  assert.match(out.split('\n')[0], /^table "Authors" in frame f1: 1 row$/); // the same-process frame comes first on equal size
  assert.match(out.split('\n')[1], /^row 1: Nanna Gaun \| \[edit e\d+\]$/);
  const ref = /\[edit (e\d+)\]/.exec(out)[1];
  const viaS1 = [...(await s.snapshot()).matchAll(/link .*\[ref=(e\d+)\] \[frame f2\]/g)][0][1];
  assert.match(await s.readTable({ ref: viaS1 }), /in frame f2/);
  void ref;
});

test('screenshot masks sensitive fields in same-process frames and <frame> elements (the capture script scans both)', async () => {
  const f = fake(), s = createSession(f.dbg);
  await s.screenshot();
  const on = f.cmds('Runtime.evaluate').map((c) => c.expression).find((e) => e.includes('data-codeome-mask-auto'));
  assert.ok(on.includes("querySelectorAll('iframe, frame')") && on.includes('contentDocument') && on.includes('__codeomeSensitive'));
});

// ---- review fixes: hold across a dialog, re-armed Fetch, popup scoping, frame console, editable row text ----
test('selectOption: a change handler suspended on a dialog keeps the hold (Fetch) on until it has finished, and the post-dialog window too', async () => {
  const f = fake();
  let release; const gate = new Promise((r) => { release = r; });
  let clock = 0;
  const s = createSession(f.dbg, { delay: async () => {}, now: () => clock });
  await s.attach();
  const ref = refOf(await s.snapshot(), 'Country');
  sub(f, { 'Runtime.callFunctionOn': async () => { f.dbg.emit('Page.javascriptDialogOpening', { type: 'alert', message: 'Changed' }); await gate; return { result: { value: { value: 'de', label: 'Germany' } } }; } });
  const r = await s.selectOption(ref, 'Germany');
  assert.strictEqual(r.dialog.message, 'Changed');
  assert.ok(f.cmds('Fetch.enable').length >= 1);
  assert.strictEqual(f.cmds('Fetch.disable').length, 0, 'Fetch stays on while the handler is suspended on the dialog');
  clock += 60000; // the dialog stays open far longer than the hold window
  f.dbg.emit('Fetch.requestPaused', { requestId: 'p1', frameId: 'main', request: { method: 'POST', url: 'https://x.test/post' } });
  assert.strictEqual(f.cmds('Fetch.fulfillRequest').length, 1, 'a POST while the dialog is open is answered, not sent');
  const done = s.handleDialog(false);
  await new Promise((res) => setTimeout(res, 20));
  release(); // the handler goes on after the dismissal and schedules a form post
  await new Promise((res) => setTimeout(res, 20));
  f.dbg.emit('Fetch.requestPaused', { requestId: 'p2', frameId: 'main', request: { method: 'POST', url: 'https://x.test/post' } });
  const out = await done;
  assert.strictEqual(f.cmds('Fetch.fulfillRequest').length, 2, 'a POST after the dismissal is held too');
  assert.match(out.held || '', /requires_approval/);
});

test('customSelect re-arms Fetch when the hold is refreshed after an approval wait', async () => {
  const f = dropdown(), s = createSession(f.dbg, { delay: async () => {} });
  const ref = refOf(await s.snapshot(), 'Country');
  await s.attach();
  let t = 0;
  const s2 = createSession(f.dbg, { delay: async () => {}, now: () => t });
  await s2.snapshot();
  const base = f.cmds('Fetch.enable').length;
  await s2.selectOption(ref, 'Denmark', { check: async () => { t += 10000; f.dbg.emit('Fetch.requestPaused', { requestId: 'q', frameId: 'x', request: { method: 'GET', url: 'https://x.test/' } }); } });
  assert.ok(f.cmds('Fetch.enable').length - base >= 3, 'enabled for the select, and again before each click');
});

test('customSelect: an unrelated open list does not stop a closed listbox from opening or supply the option', async () => {
  const f = fake();
  const ax = (nodeId, backend, role, name, extra = {}) => ({ nodeId, backendDOMNodeId: backend, role: { value: role }, name: { value: name }, childIds: [], ...extra });
  const el = (n, b, attrs = [], children = []) => ({ nodeType: 1, nodeName: n, backendNodeId: b, attributes: attrs, children });
  let open = false;
  const doc = { nodeId: 1, nodeType: 9, nodeName: '#document', children: [el('HTML', 2, [], [el('BODY', 3, [], [el('UL', 60, [], [el('LI', 70)]), el('UL', 41, [], [el('LI', 50), el('LI', 51)])])])] };
  sub(f, {
    'Accessibility.getFullAXTree': () => ({ nodes: link([ax('1', 1, 'RootWebArea', 'x', { childIds: ['2', '3'] }), ax('2', 60, 'listbox', 'Mine', { childIds: open ? ['4'] : [] }), ax('3', 41, 'listbox', 'Other', { childIds: ['5', '6'] }), ...(open ? [ax('4', 70, 'option', 'Mine A')] : []), ax('5', 50, 'option', 'Denmark'), ax('6', 51, 'option', 'Spain')]) }),
    'DOM.getDocument': () => ({ root: doc }),
    'Runtime.callFunctionOn': (p) => (p.functionDeclaration.includes('this.options') ? { result: { value: { notSelect: true, editable: false, error: 'Not a select element.' } } } : p.functionDeclaration.includes('aria-controls') ? { result: { value: [] } } : { result: { value: { type: '', value: 'Mine A' } } }),
    'Input.dispatchMouseEvent': (p) => { if (p.type === 'mousePressed') open = true; }
  });
  const s = createSession(f.dbg, { delay: async () => {} });
  const ref = refOf(await s.snapshot(), 'Mine');
  const r = await s.selectOption(ref, 'Mine A', { allowSubmit: true });
  assert.strictEqual(r.value, 'Mine A');
  assert.strictEqual(f.cmds('Input.dispatchMouseEvent').filter((c) => c.type === 'mousePressed').length, 2, 'the closed list was opened, then the option clicked');
});

test('console: messages and exceptions from frame sessions are not copied into the buffer; the main frame is unchanged', async () => {
  const f = framed(), s = createSession(f.dbg);
  await s.attach(); f.attach('S1');
  f.dbg.emit('Runtime.consoleAPICalled', { type: 'log', args: [{ value: 'main' }] });
  f.dbg.emit('Runtime.consoleAPICalled', { type: 'log', args: [{ value: 'secret from another site' }] }, 'S1');
  f.dbg.emit('Runtime.exceptionThrown', { exceptionDetails: { text: 'frame boom', exception: { description: 'Error: frame secret' } } }, 'S1');
  f.dbg.emit('Runtime.exceptionThrown', { exceptionDetails: { text: 'main boom' } });
  assert.deepStrictEqual(s.consoleLog().map((e) => e.text), ['main', 'main boom']);
});

test('read_table: contenteditable text typed into a row never becomes part of a row label', async () => {
  const f = tableFake(1), s = createSession(f.dbg);
  const el = (name, backendNodeId, attrs = [], children = []) => ({ nodeType: 1, nodeName: name, backendNodeId, attributes: attrs, children });
  sub(f, { 'DOM.getDocument': async (p, sid, base) => { const r = await base('DOM.getDocument', p, sid); const tr = (function find(n) { if (n.nodeName === 'TR') return n; for (const c of n.children || []) { const x = find(c); if (x) return x; } return null; })(r.root); tr.children.unshift(el('TD', 9001, [], [el('DIV', 9002, ['contenteditable', 'true'], [{ nodeType: 3, nodeName: '#text', nodeValue: 'hunter2-typed-secret' }])]), el('TD', 9003, [], [el('SPAN', 9004, ['contenteditable', ''], [{ nodeType: 3, nodeName: '#text', nodeValue: 'also-secret' }])])); return r; } });
  const out = await s.readTable();
  assert.ok(!/typed-secret|also-secret/.test(out + JSON.stringify([...Array(30).keys()].map((i) => { try { return s.resolveRef('e' + (i + 1)); } catch { return null; } }))));
  assert.match(out, /row 2: Author 1/);
});
