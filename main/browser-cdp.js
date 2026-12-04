// The DevTools-protocol layer behind the browser tab. It takes a `debugger`-like object (Electron's
// webContents.debugger: attach, detach, sendCommand, and on('message', (event, method, params))) so it can be tested
// with a fake. Agents act on `ref` ids from snapshot(), never on pixels or selectors they made up. There is
// deliberately no call that evaluates caller-supplied JavaScript and none that returns cookies or storage.

const { safeUrl } = require('./browser-url');
const { classify, pageSource } = require('./browser-sensitive');

const INTERACTIVE = new Set(['link', 'button', 'textbox', 'searchbox', 'combobox', 'listbox', 'checkbox', 'radio', 'switch',
  'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'slider', 'spinbutton', 'option', 'treeitem']);
const STRUCTURE = new Set(['heading', 'img', 'table', 'row', 'cell', 'columnheader', 'rowheader', 'list', 'listitem', 'form', 'dialog', 'alert', 'navigation', 'main', 'banner', 'contentinfo', 'region', 'StaticText']);
const SKIP_TEXT = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
const CONSOLE_MAX = 200, NETWORK_MAX = 500;
// After a dropdown change, navigations and form submissions are cancelled for this long (see selectOption).
const SELECT_HOLD_MS = 2000, HOLD_STEP_MS = 100;

// key name → CDP key event fields.
const KEYS = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' }, NumpadEnter: { key: 'Enter', code: 'NumpadEnter', vk: 13, text: '\r' }, Tab: { key: 'Tab', code: 'Tab', vk: 9 },
  Escape: { key: 'Escape', code: 'Escape', vk: 27 }, Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  Delete: { key: 'Delete', code: 'Delete', vk: 46 }, Space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 }, ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 }, ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  Home: { key: 'Home', code: 'Home', vk: 36 }, End: { key: 'End', code: 'End', vk: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', vk: 33 }, PageDown: { key: 'PageDown', code: 'PageDown', vk: 34 }
};

// Marks a ring buffer: oldest entries drop out once `max` is reached.
function push(buf, item, max) { buf.push(item); if (buf.length > max) buf.shift(); }

// Addresses in network entries go through the shared helper: no query, fragment or login, token-like path parts hidden.
const redactUrl = safeUrl;

// Run in the page on an element (this): what the confirmation gate needs to know about it. Fixed code; nothing the
// agent writes ends up in it. Values of password-like fields are replaced by a mask here, before they leave the page.
const SENS = pageSource().replace(/`/g, '');
const INSPECT_FN = `function (enter) {
  ${SENS}
  var el = this;
  if (!el || el.nodeType !== 1) return null;
  // A click on a <label>, or anything inside one, activates the control it belongs to (label.control: the one named by
  // for=, or the first labelable descendant): that control is what gets inspected. A label that has none stays as it is.
  try { var lab0 = el.closest && el.closest('label'); if (lab0 && lab0.control && lab0.control !== el) el = lab0.control; } catch (e) {}
  var clip = function (s, n) { s = String(s == null ? '' : s).replace(/\\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
  // A <button>, input[type=submit|image] has .form (the enclosing form, or the one named by its form="id" attribute, also
  // from outside it); <summary>/<a>/[role=button] are looked at as before.
  var b = el.closest ? (el.closest('button, input[type=submit], input[type=image], [role=button], a') || el) : el;
  var tag = b.tagName, type = String(b.getAttribute('type') || '').toLowerCase();
  var form = el.form || (el.closest && el.closest('form')) || b.form || null;
  var submit = false;
  if (tag === 'BUTTON') submit = !!b.form && (type === '' || type === 'submit');
  else if (tag === 'INPUT' && (type === 'submit' || type === 'image')) submit = !!b.form;
  else if (enter && tag === 'INPUT' && form && !/^(button|reset|checkbox|radio|file|range|color)$/.test(type)) submit = true;
  // A field's value is never the "text" of the element (it is what the user typed, maybe a password); a button's is its label.
  var field = tag === 'INPUT' ? !/^(submit|button|reset|image)$/.test(type) : (tag === 'TEXTAREA' || tag === 'SELECT');
  var out = { tag: tag, type: type, role: b.getAttribute('role') || '', text: clip((field ? '' : (b.innerText || b.value)) || b.getAttribute('aria-label') || '', 120), submit: submit, form: null };
  if (form && submit) {
    var fields = [];
    Array.prototype.forEach.call(form.elements, function (f) {
      var t = String(f.type || '').toLowerCase(), n = f.tagName;
      if (n === 'FIELDSET' || n === 'BUTTON' || /^(submit|button|reset|image|hidden)$/.test(t)) return;
      var lab = f.labels && f.labels[0], own = '';
      if (lab) Array.prototype.forEach.call(lab.childNodes, function (c) { if (c.nodeType === 3) own += c.nodeValue; });
      var label = own.trim() || (lab && lab.textContent) || f.getAttribute('aria-label') || f.name || f.id || f.placeholder || '';
      var secret = __codeomeSensitive(f);
      var v;
      if (n === 'SELECT') v = Array.prototype.map.call(f.selectedOptions, function (o) { return o.label || o.text; }).join(', ');
      else if (t === 'checkbox' || t === 'radio') { if (!f.checked) return; v = 'checked' + (f.value && f.value !== 'on' ? ' (' + f.value + ')' : ''); }
      else if (t === 'file') v = Array.prototype.map.call(f.files || [], function (x) { return x.name; }).join(', ');
      else v = f.value;
      fields.push({ label: clip(label, 60), type: t || n.toLowerCase(), secret: secret, value: secret ? '' : clip(v, 200) });
    });
    out.form = { fields: fields.slice(0, 40) };
  }
  return out;
}`;

const attrMap = (n) => { const a = n.attributes || [], m = {}; for (let i = 0; i + 1 < a.length; i += 2) m[a[i].toLowerCase()] = a[i + 1]; return m; };

// Every node of a DOM.getDocument tree, in document order (frames and shadow roots included).
function* walk(node) {
  if (!node) return;
  yield node;
  for (const c of node.children || []) yield* walk(c);
  for (const s of node.shadowRoots || []) yield* walk(s);
  if (node.contentDocument) yield* walk(node.contentDocument);
}

const FIELD_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
// What the sensitive-field classifier (browser-sensitive.js) needs, from a DOM node's attributes.
const fieldOf = (n, label, value) => { const a = attrMap(n); return { type: a.type, autocomplete: a.autocomplete, name: a.name, id: a.id, ariaLabel: a['aria-label'], placeholder: a.placeholder, label, value }; };

const axProp = (node, name) => { const p = (node.properties || []).find((x) => x.name === name); return p && p.value ? p.value.value : undefined; };
const clip = (s, n) => { s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

// opts.delay(ms) lets tests run the waiting loops without real time.
function createSession(dbg, opts = {}) {
  const delay = opts.delay || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = opts.now || Date.now;
  const send = (method, params) => dbg.sendCommand(method, params);
  const consoleBuf = [], networkBuf = [], pending = new Map(); // requestId → network entry
  const refByBackend = new Map(), backendByRef = new Map(), info = new Map(); // refs survive snapshots while the node lives
  let counter = 0, attached = false;
  const maskedNodes = new Set(); // fields that were given a project secret: always hidden
  const filledNodes = new Set(); // fields the agent filled in itself: shown to it, unless password-like or secret-typed
  // The hold after a dropdown change (selectOption): until holdUntil, a navigation or form submission the page starts is
  // stopped on the spot and counted in heldNav.
  let holdUntil = 0, heldNav = 0, mainUrl = '', mainFrameId = '', fetchOn = false;
  const holding = () => holdUntil > 0 && now() < holdUntil;
  const sameDocument = (url) => { try { const a = new URL(url), b = new URL(mainUrl); a.hash = ''; b.hash = ''; return a.href === b.href; } catch { return false; } };
  // Page.stopLoading is sent a moment later, not from inside the event handler: Electron crashes when it is called there.
  const holdNavigation = () => { heldNav++; const t = setTimeout(() => { Promise.resolve().then(() => send('Page.stopLoading')).catch(() => {}); }, 20); if (t.unref) t.unref(); };
  // While the hold is on, the Fetch domain pauses document requests before they are sent: a form submission (any non-GET) or
  // a request of the main frame is answered with an empty 204 (the page stays as it is, nothing leaves the machine); the
  // documents of subframes go on. This is what makes the hold more than a report.
  const onPaused = (p) => {
    const nav = holding() && ((p.request && p.request.method !== 'GET' && p.request.method !== 'HEAD') || !p.frameId || !mainFrameId || p.frameId === mainFrameId);
    if (nav) { heldNav++; send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 204, responseHeaders: [] }).catch(() => {}); }
    else send('Fetch.continueRequest', { requestId: p.requestId }).catch(() => {});
    if (!holding() && fetchOn) { fetchOn = false; send('Fetch.disable').catch(() => {}); }
  };
  const stopIf = (shouldStop) => { const r = shouldStop && shouldStop(); if (r) throw new Error(typeof r === 'string' ? r : 'Stopped.'); };

  const onMessage = (_event, method, p = {}) => {
    if (method === 'Runtime.consoleAPICalled') {
      push(consoleBuf, { level: p.type, text: clip((p.args || []).map((a) => (a.value !== undefined ? a.value : a.description || '')).join(' '), 500), at: now() }, CONSOLE_MAX);
    } else if (method === 'Runtime.exceptionThrown') {
      const d = p.exceptionDetails || {};
      push(consoleBuf, { level: 'error', text: clip((d.exception && d.exception.description) || d.text || 'Uncaught exception', 500), at: now() }, CONSOLE_MAX);
    } else if (method === 'Fetch.requestPaused') onPaused(p);
    else if (method === 'Page.frameRequestedNavigation') {
      if (holding() && !(p.url && mainUrl && sameDocument(p.url))) holdNavigation();
    } else if (method === 'Page.frameNavigated') { if (p.frame && !p.frame.parentId) { mainUrl = p.frame.url || mainUrl; mainFrameId = p.frame.id || mainFrameId; } }
    else if (method === 'Page.navigatedWithinDocument') { if (p.url) mainUrl = p.url; }
    else if (method === 'Network.requestWillBeSent') {
      // Method, URL and status only: no headers, cookies or bodies are ever read from the events.
      if (holding() && p.type === 'Document' && p.request && p.request.method !== 'GET' && p.request.method !== 'HEAD') holdNavigation(); // a form POST
      const e = { method: p.request && p.request.method, url: redactUrl(p.request && p.request.url), status: null };
      pending.set(p.requestId, e);
      push(networkBuf, e, NETWORK_MAX);
    } else if (method === 'Network.responseReceived') {
      const e = pending.get(p.requestId);
      if (e && p.response) e.status = p.response.status;
    } else if (method === 'Network.loadingFailed') {
      const e = pending.get(p.requestId);
      if (e && e.status == null) e.status = 0;
      pending.delete(p.requestId);
    } else if (method === 'Network.loadingFinished') pending.delete(p.requestId);
  };

  async function attach() {
    if (attached) return;
    if (dbg.attach) dbg.attach('1.3');
    dbg.on('message', onMessage);
    attached = true;
    for (const d of ['Page', 'DOM', 'Accessibility', 'Runtime', 'Network']) await send(d + '.enable');
  }

  function detach() {
    if (!attached) return;
    attached = false;
    if (dbg.removeListener) dbg.removeListener('message', onMessage);
    try { if (dbg.detach) dbg.detach(); } catch {}
  }

  const getDocument = async () => (await send('DOM.getDocument', { depth: -1, pierce: true })).root;

  // Text outline of the page. Each actionable or structural node gets a ref (e1, e2…) that keeps naming the same DOM
  // node in later snapshots. The value of a password input is never put in the outline.
  async function snapshot() {
    const [{ nodes = [] }, root] = await Promise.all([send('Accessibility.getFullAXTree'), getDocument()]);
    const fields = new Map(); // backendNodeId → the field's DOM node
    for (const n of walk(root)) if (n.nodeType === 1 && FIELD_TAGS.has(n.nodeName)) fields.set(n.backendNodeId, n);
    // A field is hidden when the shared classifier says so; the agent's own non-secret input stays visible (see browser-sensitive.js).
    const hidden = (id, name, value) => {
      const n = fields.get(id);
      if (n && String(attrMap(n).type || '').toLowerCase() === 'password') return 'password';
      if (maskedNodes.has(id)) return 'sensitive';
      if (!n) return null;
      const c = classify(fieldOf(n, name, value), { agentFilled: filledNodes.has(id) });
      if (!c.sensitive) return null;
      return 'sensitive';
    };
    const byId = new Map(nodes.map((n) => [n.nodeId, n]));
    const lines = [];
    const visit = (n, depth) => {
      if (!n) return;
      const role = n.role && n.role.value;
      const shown = !n.ignored && role && role !== 'none' && role !== 'generic' && role !== 'InlineTextBox' && role !== 'RootWebArea';
      let d = depth, hiddenSubtree = false; // a hidden field's own text child (Chrome mirrors the value there) is left out too
      if (shown && (INTERACTIVE.has(role) || STRUCTURE.has(role)) && n.backendDOMNodeId) {
        const name = clip(n.name && n.name.value, 120);
        if (!(role === 'StaticText' && !name)) {
          let ref = null;
          if (INTERACTIVE.has(role)) {
            ref = refByBackend.get(n.backendDOMNodeId);
            if (!ref) { ref = 'e' + (++counter); refByBackend.set(n.backendDOMNodeId, ref); backendByRef.set(ref, n.backendDOMNodeId); }
            info.set(ref, { role, name });
          }
          let line = '  '.repeat(depth) + '- ' + role + (name ? ' "' + name + '"' : '');
          if (ref) line += ' [ref=' + ref + ']';
          const value = n.value && n.value.value, hide = hidden(n.backendDOMNodeId, name, typeof value === 'string' ? value : undefined);
          if (hide) hiddenSubtree = true;
          if (hide === 'password') line += ' (password)';
          else if (hide) { if (value !== undefined && value !== '') line += ' (sensitive, value hidden)'; }
          else if (value !== undefined && value !== '') line += ' value="' + clip(value, 120) + '"';
          for (const f of ['checked', 'disabled', 'expanded', 'selected', 'required']) { const v = axProp(n, f); if (v === true || v === 'true' || (f === 'checked' && v === 'mixed')) line += ' [' + f + (v === 'mixed' ? '=mixed' : '') + ']'; }
          if (role === 'heading') { const lv = axProp(n, 'level'); if (lv) line += ' [level=' + lv + ']'; }
          lines.push(line);
          d = depth + 1;
        }
      }
      if (!hiddenSubtree) for (const id of n.childIds || []) visit(byId.get(id), d);
    };
    const top = nodes.filter((n) => !n.parentId || !byId.has(n.parentId));
    for (const n of top) visit(n, 0);
    return lines.join('\n');
  }

  function resolveRef(ref) {
    const backendNodeId = backendByRef.get(ref);
    if (!backendNodeId) throw new Error('Unknown ref ' + ref + '. Take a new snapshot.');
    return { ref, backendNodeId, ...info.get(ref) };
  }

  async function center(node) {
    try { await send('DOM.scrollIntoViewIfNeeded', { backendNodeId: node.backendNodeId }); } catch {}
    let model;
    try { model = (await send('DOM.getBoxModel', { backendNodeId: node.backendNodeId })).model; } catch { throw new Error('Ref ' + node.ref + ' is no longer on the page. Take a new snapshot.'); }
    const q = model.content;
    return { x: (q[0] + q[2] + q[4] + q[6]) / 4, y: (q[1] + q[3] + q[5] + q[7]) / 4 };
  }

  async function click(ref, { shouldStop } = {}) {
    const node = resolveRef(ref), { x, y } = await center(node);
    stopIf(shouldStop);
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    return { ok: true };
  }

  async function keyEvent(k, extra = {}) {
    const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk, ...extra };
    await send('Input.dispatchKeyEvent', { type: k.text ? 'keyDown' : 'rawKeyDown', ...(k.text ? { text: k.text } : {}), ...base });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }

  async function pressKey(key) {
    if (key === ' ' || /^spacebar$/i.test(String(key))) key = 'Space';
    const k = KEYS[key] || (String(key).length === 1 ? { key, code: /^[a-z]$/i.test(key) ? 'Key' + key.toUpperCase() : '', vk: key.toUpperCase().charCodeAt(0), text: key } : null);
    if (!k) throw new Error('Unknown key ' + key + '. Use one of: ' + Object.keys(KEYS).join(', ') + ' or a single character.');
    await keyEvent(k);
    return { ok: true };
  }

  // Types into a field. shouldStop() is asked before every step (focus, clear, insert); a truthy answer (a string is the
  // message) stops the action there, so a pause or a revoked token is honoured in the middle of a type, too.
  async function type(ref, text, { clear = false, secret = false, shouldStop } = {}) {
    const node = resolveRef(ref);
    if (secret) maskedNodes.add(node.backendNodeId); else filledNodes.add(node.backendNodeId);
    stopIf(shouldStop);
    await send('DOM.focus', { backendNodeId: node.backendNodeId });
    if (clear) {
      stopIf(shouldStop);
      // Select all in the focused field (command, so it works on every platform), then delete the selection.
      await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, commands: ['selectAll'] });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 });
      stopIf(shouldStop);
      await keyEvent(KEYS.Backspace);
    }
    stopIf(shouldStop);
    await send('Input.insertText', { text: String(text) });
    return { ok: true };
  }

  // Picks the <option> of a <select> by value or visible label. The function run in the page is fixed here; callers
  // only supply the value to look for. Choosing fires `input` and `change`, and a page script can submit a form or
  // navigate from those. Unless allowSubmit (the user approved a step that was flagged for exactly this), the function
  // replaces form.submit()/requestSubmit() and cancels `submit` events for the duration of the synchronous dispatch.
  // Handlers that submit later (a timer, a promise, a `change` listener on document or body that cannot be seen from
  // the select) are caught at the browser boundary instead: for SELECT_HOLD_MS after the change every navigation or form
  // submission (Page.frameRequestedNavigation, a non-GET document request) is stopped with Page.stopLoading and the call
  // fails, telling the agent to retry with requires_approval so the user is shown a card; an approved call (allowSubmit)
  // skips all of this. Requests that do not navigate (fetch/XHR, same-document changes) are not touched.
  // The Fetch domain is switched on for the hold, so a navigation's document request is answered with an empty 204 before
  // it is sent (no request leaves, the page stays). Limits: if Fetch cannot be enabled only the after-the-fact stop
  // (Page.stopLoading) is left and a request already sent cannot be recalled; a handler that acts after the hold is not
  // seen; fetch/XHR writes are not navigations and are not stopped. Selects with a visible onchange are gated up front (inspectChange).
  // wait:false (fill_form, which has more fields to do) leaves the waiting to settleHold() after the last field.
  async function selectOption(ref, valueOrLabel, { allowSubmit = false, shouldStop, wait = true } = {}) {
    const node = resolveRef(ref);
    stopIf(shouldStop);
    const { object } = await send('DOM.resolveNode', { backendNodeId: node.backendNodeId });
    if (!allowSubmit) {
      heldNav = 0; holdUntil = now() + SELECT_HOLD_MS;
      try { const t = (await send('Page.getFrameTree')).frameTree; if (t && t.frame) mainFrameId = t.frame.id; } catch {}
      try { await send('Fetch.enable', { patterns: [{ resourceType: 'Document' }] }); fetchOn = true; await delay(100); } catch {} // (a moment for the interception to reach the frame) without it the hold still reports and stops, but a request may already be out
    }
    const r = await send('Runtime.callFunctionOn', {
      objectId: object.objectId, returnByValue: true, arguments: [{ value: String(valueOrLabel) }, { value: !!allowSubmit }],
      functionDeclaration: `function (want, allowSubmit) {
        if (!this.options) return { error: 'Not a select element.' };
        const opts = Array.from(this.options);
        const o = opts.find((x) => x.value === want) || opts.find((x) => x.label === want || x.text.trim() === want);
        if (!o) return { error: 'No option "' + want + '". Options: ' + opts.map((x) => x.label || x.text.trim()).join(', ') };
        let blocked = 0;
        const F = HTMLFormElement.prototype, submit = F.submit, requestSubmit = F.requestSubmit;
        const onSubmit = (e) => { blocked++; e.preventDefault(); e.stopImmediatePropagation(); };
        if (!allowSubmit) { F.submit = function () { blocked++; }; F.requestSubmit = function () { blocked++; }; window.addEventListener('submit', onSubmit, true); }
        try {
          this.value = o.value;
          this.dispatchEvent(new Event('input', { bubbles: true }));
          this.dispatchEvent(new Event('change', { bubbles: true }));
        } finally { if (!allowSubmit) { F.submit = submit; F.requestSubmit = requestSubmit; window.removeEventListener('submit', onSubmit, true); } }
        return { value: o.value, label: o.label || o.text.trim(), blockedSubmit: blocked };
      }`
    });
    const v = r && r.result && r.result.value;
    if (!v || v.error) { holdUntil = 0; if (fetchOn) { fetchOn = false; try { await send('Fetch.disable'); } catch {} } throw new Error((v && v.error) || 'Could not select the option.'); }
    filledNodes.add(node.backendNodeId);
    if (!allowSubmit && wait) await settleHold();
    return { ok: true, ...v };
  }

  // Waits out the hold that selectOption started and fails if it caught a navigation or form submission.
  async function settleHold() {
    const steps = holding() ? Math.ceil((holdUntil - now()) / HOLD_STEP_MS) : 0;
    for (let i = 0; i < steps; i++) { await delay(HOLD_STEP_MS); if (heldNav) break; }
    holdUntil = 0;
    if (fetchOn) { fetchOn = false; try { await send('Fetch.disable'); } catch {} }
    if (heldNav) {
      heldNav = 0;
      throw new Error('Choosing that option started a page navigation or form submission, which was stopped. The option may still be selected, and a request may already have been sent: tell the user. If this step is meant to submit, retry it with requires_approval: true so the user sees an approval card first.');
    }
  }

  // direction: up | down | left | right (a page's worth by default); or a ref to bring into view.
  async function scroll({ ref, direction = 'down', amount } = {}) {
    if (ref) { await send('DOM.scrollIntoViewIfNeeded', { backendNodeId: resolveRef(ref).backendNodeId }); return { ok: true }; }
    const m = await send('Page.getLayoutMetrics');
    const vp = m.cssVisualViewport || m.visualViewport || { clientWidth: 800, clientHeight: 600 };
    const step = amount || (direction === 'left' || direction === 'right' ? vp.clientWidth : vp.clientHeight) * 0.8;
    const dx = direction === 'right' ? step : direction === 'left' ? -step : 0, dy = direction === 'down' ? step : direction === 'up' ? -step : 0;
    await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: vp.clientWidth / 2, y: vp.clientHeight / 2, deltaX: dx, deltaY: dy });
    return { ok: true };
  }

  // Visible text of the page, in document order. Form values are not text nodes, so passwords never appear.
  async function pageText() {
    const out = [];
    const visit = (n) => {
      if (!n || SKIP_TEXT.has(n.nodeName)) return;
      if (n.nodeName === 'TEXTAREA') { // its default text is a text node: leave it out when the field is sensitive
        const body = (n.children || []).map((c) => c.nodeValue || '').join('');
        if (classify(fieldOf(n, '', body)).sensitive || maskedNodes.has(n.backendNodeId)) return;
      }
      if (n.nodeType === 3) { const t = clip(n.nodeValue, 100000); if (t) out.push(t); }
      for (const c of n.children || []) visit(c);
      // The built-in shadow tree of an input or textarea holds what was typed into it (Chrome shows it as a text node): not page text.
      if (n.nodeName !== 'INPUT' && n.nodeName !== 'TEXTAREA') for (const s of n.shadowRoots || []) visit(s);
      if (n.contentDocument) visit(n.contentDocument);
    };
    visit(await getDocument());
    return out.join('\n');
  }

  // Waits until a CSS selector matches or the text shows on the page. Resolves { found, waitedMs }.
  async function waitFor({ selector, text, timeout = 10000 } = {}) {
    if (!selector && !text) throw new Error('waitFor needs a selector or text.');
    const start = now();
    for (;;) {
      let found = false;
      if (selector) {
        const root = (await send('DOM.getDocument', { depth: 0 })).root;
        const r = await send('DOM.querySelector', { nodeId: root.nodeId, selector });
        found = !!(r && r.nodeId);
      } else found = (await pageText()).includes(text);
      if (found) return { found: true, waitedMs: now() - start };
      if (now() - start >= timeout) return { found: false, waitedMs: now() - start };
      await delay(250);
    }
  }

  // Sensitive fields (the shared classifier of browser-sensitive.js, run in the page on every input, textarea and select of
  // the document, open shadow roots and same-origin frames) and fields that were typed a secret are hidden for the
  // capture, then put back. Fields inside cross-origin frames cannot be reached from here, so those frames are hidden
  // for the capture instead (fail closed, see hiddenFrames).
  const MASK_CSS = 'input[type=password], [data-codeome-mask], [data-codeome-mask-auto] { -webkit-text-security: disc !important; color: transparent !important; text-shadow: none !important; background: #888 !important; caret-color: transparent !important; } [data-codeome-hide-frame] { visibility: hidden !important; }';
  const HIDE_ALL_FRAMES_CSS = ' iframe, frame, object, embed { visibility: hidden !important; }';
  const maskOn = (hideAll) => `(() => {
    ${SENS}
    const css = ${JSON.stringify(MASK_CSS)} + ${JSON.stringify(hideAll ? HIDE_ALL_FRAMES_CSS : '')}; let n = 0;
    const scan = (root) => {
      const host = root.documentElement || root, st = (root.ownerDocument || root).createElement('style');
      st.id = '__codeome_mask'; st.textContent = css; host.appendChild(st);
      root.querySelectorAll('input, textarea, select').forEach((el) => { if (__codeomeSensitive(el)) { el.setAttribute('data-codeome-mask-auto', '1'); n++; } });
      root.querySelectorAll('*').forEach((h) => { if (h.shadowRoot) scan(h.shadowRoot); });
      root.querySelectorAll('iframe').forEach((f) => { try { if (f.contentDocument) scan(f.contentDocument); } catch (e) {} });
    };
    scan(document);
    return n;
  })()`;
  const MASK_OFF = `(() => {
    const clean = (root) => {
      root.querySelectorAll('#__codeome_mask').forEach((s) => s.remove());
      root.querySelectorAll('[data-codeome-mask-auto]').forEach((el) => el.removeAttribute('data-codeome-mask-auto'));
      root.querySelectorAll('*').forEach((h) => { if (h.shadowRoot) clean(h.shadowRoot); });
      root.querySelectorAll('iframe').forEach((f) => { try { if (f.contentDocument) clean(f.contentDocument); } catch (e) {} });
    };
    clean(document);
  })()`;
  const originOf = (f) => { if (f.securityOrigin && f.securityOrigin !== '://' && f.securityOrigin !== 'null') return f.securityOrigin; try { return new URL(f.url).origin; } catch { return ''; } };
  // The <iframe>/<frame> elements of the page whose document belongs to another origin than the page's own, or that cannot
  // be vouched for: a frame that is not in Page.getFrameTree (an out-of-process frame, which is what most cross-site frames
  // are in Chromium, is not listed there) counts as foreign. about:blank and about:srcdoc frames have nothing of their own to
  // show and are left alone. → { nodes: [backendNodeId], failed: true when the page's frames could not be listed, or a
  // foreign frame in the tree has no element that could be found (then everything is hidden) }
  async function crossOriginFrames() {
    let tree, root;
    try { tree = (await send('Page.getFrameTree')).frameTree; root = await getDocument(); } catch { return { nodes: [], failed: true }; }
    if (!tree || !tree.frame || !root) return { nodes: [], failed: true };
    const byId = new Map(), top = originOf(tree.frame), foreign = new Set();
    const index = (t) => { for (const c of t.childFrames || []) { const f = c.frame || {}; byId.set(f.id, f); if (f.url !== 'about:blank' && f.url !== 'about:srcdoc' && originOf(f) !== top) foreign.add(f.id); index(c); } };
    index(tree);
    const nodes = [], seen = new Set();
    for (const n of walk(root)) {
      if (n.nodeType !== 1 || (n.nodeName !== 'IFRAME' && n.nodeName !== 'FRAME')) continue;
      const f = byId.get(n.frameId);
      if (!f) { nodes.push(n.backendNodeId); continue; }
      seen.add(f.id);
      if (foreign.has(f.id)) nodes.push(n.backendNodeId);
    }
    return { nodes, failed: [...foreign].some((id) => !seen.has(id)) };
  }

  // The text of a screenshot's result notes: what was hidden.
  const frameNote = (n) => n + ' frame' + (n === 1 ? '' : 's') + ' from other sites ' + (n === 1 ? 'was' : 'were') + ' hidden in this screenshot, because fields in them cannot be checked for sensitive content.';
  async function screenshot() {
    let styled = false;
    const marked = [], framesMarked = [];
    try {
      for (const id of maskedNodes) { try { await send('DOM.setAttributeValue', { nodeId: (await send('DOM.pushNodesByBackendIdsToFrontend', { backendNodeIds: [id] })).nodeIds[0], name: 'data-codeome-mask', value: '1' }); marked.push(id); } catch {} }
      // Cross-origin frames cannot be scanned for sensitive fields: none of their pixels may be captured. Each one's
      // <iframe> element is hidden (visibility), and when that cannot be done for one (or the frames cannot be listed)
      // every frame element is hidden. A hidden frame leaves the page background in its place.
      const cross = await crossOriginFrames();
      let hideAll = cross.failed;
      const hidden = cross.nodes.length;
      for (const backendNodeId of cross.nodes) {
        try {
          await send('DOM.setAttributeValue', { nodeId: (await send('DOM.pushNodesByBackendIdsToFrontend', { backendNodeIds: [backendNodeId] })).nodeIds[0], name: 'data-codeome-hide-frame', value: '1' });
          framesMarked.push(backendNodeId);
        } catch { hideAll = true; }
      }
      styled = true;
      await send('Runtime.evaluate', { expression: maskOn(hideAll) });
      const r = await send('Page.captureScreenshot', { format: 'png' });
      return { mimeType: 'image/png', data: r.data, ...(hidden || hideAll ? { hiddenFrames: hidden, note: hideAll && !hidden ? 'Frames from other sites (if any) were hidden in this screenshot, because fields in them cannot be checked for sensitive content.' : frameNote(hidden) } : {}) };
    } finally {
      if (styled) { try { await send('Runtime.evaluate', { expression: MASK_OFF }); } catch {} }
      for (const id of framesMarked) { try { const n = (await send('DOM.pushNodesByBackendIdsToFrontend', { backendNodeIds: [id] })).nodeIds[0]; await send('DOM.removeAttribute', { nodeId: n, name: 'data-codeome-hide-frame' }); } catch {} }
      for (const id of marked) { try { const n = (await send('DOM.pushNodesByBackendIdsToFrontend', { backendNodeIds: [id] })).nodeIds[0]; await send('DOM.removeAttribute', { nodeId: n, name: 'data-codeome-mask' }); } catch {} }
    }
  }

  // What the gate needs to know about an element (see INSPECT_FN), or null when it cannot be read.
  async function inspect(ref) {
    const node = resolveRef(ref);
    try {
      const { object } = await send('DOM.resolveNode', { backendNodeId: node.backendNodeId });
      const r = await send('Runtime.callFunctionOn', { objectId: object.objectId, returnByValue: true, functionDeclaration: INSPECT_FN, arguments: [{ value: false }] });
      return (r && r.result && r.result.value) || null;
    } catch { return null; }
  }
  // The same for the element that has the keyboard focus, as it would be when `key` (Enter, NumpadEnter, Space) is pressed.
  // Only Enter can submit a form from a text field; Space only activates a button.
  async function inspectFocus(key = 'Enter') {
    try {
      const r = await send('Runtime.evaluate', { returnByValue: true, expression: `(${INSPECT_FN}).call(document.activeElement, ${/enter/i.test(String(key))})` });
      return (r && r.result && r.result.value) || null;
    } catch { return null; }
  }
  // Could choosing an option of this <select> run a script on `change`? True when the select, or the form around it, has
  // an inline onchange attribute, or a `change` listener registered directly on either (DevTools can list those).
  // Listeners further up (document-level delegation, as frameworks use) are not looked at: they would flag every page.
  // → { changeRisk } or null when the element could not be examined.
  async function inspectChange(ref) {
    const node = resolveRef(ref);
    try {
      const { object } = await send('DOM.resolveNode', { backendNodeId: node.backendNodeId });
      const r = await send('Runtime.callFunctionOn', { objectId: object.objectId, returnByValue: true, functionDeclaration: `function () {
        if (!this.options) return { select: false };
        return { select: true, inline: this.hasAttribute('onchange') || !!(this.form && this.form.hasAttribute('onchange')), form: !!this.form };
      }` });
      const v = r && r.result && r.result.value;
      if (!v) return null;
      let listeners = false;
      if (v.select && !v.inline) {
        const targets = [object.objectId];
        if (v.form) { try { const f = await send('Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: 'function () { return this.form; }' }); if (f && f.result && f.result.objectId) targets.push(f.result.objectId); } catch {} }
        for (const objectId of targets) {
          try { const l = await send('DOMDebugger.getEventListeners', { objectId }); if (l && (l.listeners || []).some((x) => x.type === 'change')) listeners = true; } catch {}
        }
      }
      return { changeRisk: !!(v.select && (v.inline || listeners)) };
    } catch { return null; }
  }

  return {
    attach, detach, snapshot, resolveRef, inspect, inspectFocus, inspectChange, click, type, selectOption, settleHold, pressKey, scroll, waitFor, screenshot, pageText,
    consoleLog: () => consoleBuf.map((e) => ({ ...e })),
    network: () => networkBuf.map((e) => ({ ...e })),
    get attached() { return attached; }
  };
}

module.exports = { createSession, KEYS, redactUrl, INSPECT_FN, SELECT_HOLD_MS };
