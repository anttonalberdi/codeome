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
