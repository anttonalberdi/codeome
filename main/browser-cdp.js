// The DevTools-protocol layer behind the browser tab. It takes a `debugger`-like object (Electron's
// webContents.debugger: attach, detach, sendCommand, and on('message', (event, method, params))) so it can be tested
// with a fake. Agents act on `ref` ids from snapshot(), never on pixels or selectors they made up. There is
// deliberately no call that evaluates caller-supplied JavaScript and none that returns cookies or storage.

const { safeUrl } = require('./browser-url');
const { classify, pageSource } = require('./browser-sensitive');

const INTERACTIVE = new Set(['link', 'button', 'textbox', 'searchbox', 'combobox', 'listbox', 'checkbox', 'radio', 'switch',
  'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'slider', 'spinbutton', 'option', 'treeitem']);
const STRUCTURE = new Set(['heading', 'img', 'table', 'row', 'cell', 'columnheader', 'rowheader', 'list', 'listitem', 'form', 'dialog', 'alertdialog', 'alert', 'navigation', 'main', 'banner', 'contentinfo', 'region', 'StaticText']);
const SKIP_TEXT = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
const OPTION_ROLES = new Set(['option', 'menuitem', 'menuitemradio', 'menuitemcheckbox', 'treeitem']);
const CONTAINER_ROLES = new Set(['table', 'grid', 'treegrid', 'list']);
const CELL_ROLES = new Set(['cell', 'gridcell', 'columnheader', 'rowheader']);
const FIELD_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider']); // their text is a typed value, never page text
const TABLE_MAX_ROWS = 200;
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
  // Links and controls that post a form by script: a javascript: address or an onclick (of the element or a few ancestors)
  // that calls submit(), requestSubmit() or __doPostBack(); a control inside a form that has an onsubmit handler.
  var code = /^\\s*javascript:/i.test(String(b.getAttribute('href') || '')) ? String(b.getAttribute('href')) : '';
  for (var anc = el, depth = 0; anc && anc.nodeType === 1 && depth < 5; anc = anc.parentElement, depth++) code += ' ' + String(anc.getAttribute('onclick') || '');
  var posts = /\\.submit\\s*\\(|requestSubmit\\s*\\(|__doPostBack\\s*\\(/i.test(code);
  var formHandler = !!(form && !field && form.getAttribute('onsubmit') != null);
  if (posts || formHandler) submit = true;
  // What the control is called when it has no text (alt, title, an image inside, the file name of its image) and the row it is in.
  var lab = b.getAttribute('aria-label') || b.getAttribute('title') || b.getAttribute('alt') || '';
  if (!lab && b.querySelector) { var im = b.querySelector('img, input[type=image], [aria-label], [title]'); if (im) lab = im.getAttribute('alt') || im.getAttribute('title') || im.getAttribute('aria-label') || String(im.getAttribute('src') || '').split(/[?#]/)[0].split('/').pop().replace(/\\.[A-Za-z0-9]{1,5}$/, '').replace(/[-_.+]+/g, ' '); }
  if (!lab && (tag === 'INPUT' || tag === 'IMG')) lab = String(b.getAttribute('src') || '').split(/[?#]/)[0].split('/').pop().replace(/\\.[A-Za-z0-9]{1,5}$/, '').replace(/[-_.+]+/g, ' ');
  var rowEl = el.closest && el.closest('tr, li, [role=row]'), rowText = '';
  if (rowEl) { var skip = /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|TEXTAREA|SELECT|INPUT)$/; (function collect(x) { if (!x || rowText.length > 200 || skip.test(x.nodeName)) return; if (x.nodeType === 1 && (x.isContentEditable || /^(|true|plaintext-only)$/i.test(String(x.getAttribute('contenteditable') == null ? 'false' : x.getAttribute('contenteditable'))))) return; if (x.nodeType === 3) rowText += ' ' + x.nodeValue; for (var c = x.firstChild; c; c = c.nextSibling) collect(c); })(rowEl); }
  var out = { tag: tag, type: type, role: b.getAttribute('role') || '', text: clip((field ? '' : (b.innerText || b.value)) || b.getAttribute('aria-label') || '', 120), submit: submit, form: null, field: field, inForm: !!form, formHandler: formHandler, posts: posts, code: clip(code, 120), label: clip(lab, 60), row: clip(rowText, 80) };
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

// ---- labels for elements without a usable name (icon-only links, image buttons) ----
// Icon names that people search for by what the icon does.
const ICON_SYNONYMS = { pencil: 'edit', pen: 'edit', modify: 'edit', trash: 'delete', bin: 'delete', garbage: 'delete', recycle: 'delete', remove: 'delete', warning: 'alert', plus: 'add', disk: 'save', floppy: 'save' };
const IMAGE_BUTTONS = new Set(['image', 'submit', 'button', 'reset']);
const ROW_TAGS = new Set(['TR', 'LI']);
const NO_ROW_TEXT = new Set([...SKIP_TEXT, 'TEXTAREA', 'SELECT', 'INPUT']);
// The file name (no extension, no query) of an address, as words; '' for data:, javascript: and fragment-only addresses.
function fileWords(u) {
  u = String(u || '').trim();
  if (!u || /^(data|javascript|blob|mailto|tel):/i.test(u) || u[0] === '#') return '';
  let seg = u.split(/[?#]/)[0].split('/').filter(Boolean).pop() || '';
  try { seg = decodeURIComponent(seg); } catch {}
  return clip(seg.replace(/\.[A-Za-z0-9]{1,5}$/, '').replace(/[-_.+]+/g, ' '), 40);
}
const synonymOf = (raw) => { for (const w of String(raw).toLowerCase().split(/[^a-z]+/)) if (ICON_SYNONYMS[w]) return ICON_SYNONYMS[w]; return ''; };

// opts.delay(ms) lets tests run the waiting loops without real time.
function createSession(dbg, opts = {}) {
  const delay = opts.delay || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = opts.now || Date.now;
  // sid '' is the page itself; anything else is the session of an out-of-process frame (see onAttached).
  const sendTo = (sid, method, params) => (sid ? dbg.sendCommand(method, params, sid) : dbg.sendCommand(method, params));
  const send = (method, params) => sendTo('', method, params);
  const consoleBuf = [], networkBuf = [], pending = new Map(); // requestId → network entry
  // Refs (eN) survive snapshots while the node lives. A node is identified by its session and backend id, since backend ids
  // of different sessions can be equal; the ref says where it is: { sid, frameId, backendNodeId, role, name }.
  const refByKey = new Map(), refs = new Map();
  let lastRefs = new Set(); // the refs the latest snapshot showed
  const nodeKey = (sid, id) => (sid || '') + ':' + id;
  let counter = 0, attached = false;
  const maskedNodes = new Set(); // fields that were given a project secret (nodeKey): always hidden
  const filledNodes = new Set(); // fields the agent filled in itself (nodeKey): shown to it, unless password-like or secret-typed
  // Out-of-process frames (cross-site iframes): sessionId → { sid, targetId (= the frame id), url, ready, owner }. Sessions end
  // when the frame navigates or goes away, and new ones attach; a ref into an ended session is stale and is refused.
  const targets = new Map();
  // Native dialogs (alert, confirm, prompt, beforeunload) that are open now: session id → { sid, type, message, defaultPrompt }.
  // A page with one open does not answer Runtime, DOM or Input commands until it is handled, so nothing is sent to it then.
  const dialogs = new Map(), dialogWaiters = new Set();
  const frameTags = new Map(); // frame id → f1, f2…
  const tagOf = (frameId) => { if (!frameTags.has(frameId)) frameTags.set(frameId, 'f' + (frameTags.size + 1)); return frameTags.get(frameId); };
  const targetOf = (frameId) => { for (const t of targets.values()) if (t.targetId === frameId) return t; return null; };
  // The hold after a dropdown change (selectOption): until holdUntil, a navigation or form submission the page starts is
  // stopped on the spot and counted in heldNav.
  let holdUntil = 0, heldNav = 0, mainUrl = '', mainFrameId = '', fetchOn = false, holdPending = false; // holdPending: a change handler is still running (suspended on a dialog)
  const fetchSids = new Set(); // frame sessions that got Fetch.enable for the hold
  const holding = () => holdUntil > 0 && (holdPending || now() < holdUntil);
  const sameDocument = (url) => { try { const a = new URL(url), b = new URL(mainUrl); a.hash = ''; b.hash = ''; return a.href === b.href; } catch { return false; } };
  // Page.stopLoading is sent a moment later, not from inside the event handler: Electron crashes when it is called there.
  const holdNavigation = () => { heldNav++; const t = setTimeout(() => { Promise.resolve().then(() => send('Page.stopLoading')).catch(() => {}); }, 20); if (t.unref) t.unref(); };
  // While the hold is on, the Fetch domain pauses document requests before they are sent: a form submission (any non-GET) or
  // a request of the main frame is answered with an empty 204 (the page stays as it is, nothing leaves the machine); the
  // documents of subframes go on. This is what makes the hold more than a report.
  const onPaused = (p, sid = '') => {
    const nav = holding() && ((p.request && p.request.method !== 'GET' && p.request.method !== 'HEAD') || (!sid && (!p.frameId || !mainFrameId || p.frameId === mainFrameId)));
    if (nav) { heldNav++; sendTo(sid, 'Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 204, responseHeaders: [] }).catch(() => {}); }
    else sendTo(sid, 'Fetch.continueRequest', { requestId: p.requestId }).catch(() => {});
    if (!holding() && fetchOn) fetchOff().catch(() => {});
  };
  const fetchOff = async () => {
    fetchOn = false;
    const sids = [...fetchSids]; fetchSids.clear();
    try { await send('Fetch.disable'); } catch {}
    for (const sid of sids) { try { await sendTo(sid, 'Fetch.disable'); } catch {} }
  };
  // (Re)arms the Fetch interception for the hold on the page and on the frame session that has the control.
  const armFetch = async (...sids) => {
    try {
      await send('Fetch.enable', { patterns: [{ resourceType: 'Document' }] }); fetchOn = true;
      for (const sid of new Set(sids)) if (sid) { await sendTo(sid, 'Fetch.enable', { patterns: [{ resourceType: 'Document' }] }); fetchSids.add(sid); }
    } catch {}
  };
  const stopIf = (shouldStop) => { const r = shouldStop && shouldStop(); if (r) throw new Error(typeof r === 'string' ? r : 'Stopped.'); };

  // A frame from another site lives in its own process and gets its own debugging session (flat Target auto-attach). Its
  // domains are enabled here, and it is asked to auto-attach its own cross-site children.
  const onAttached = (p) => {
    const ti = p.targetInfo || {};
    if (!p.sessionId || ti.type !== 'iframe') return;
    const t = { sid: p.sessionId, targetId: ti.targetId, url: ti.url || '', owner: null };
    t.ready = (async () => {
      for (const d of ['Page', 'DOM', 'Accessibility', 'Runtime']) await sendTo(t.sid, d + '.enable');
      await sendTo(t.sid, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    })().catch(() => {});
    targets.set(t.sid, t);
  };
  const onDetached = (p) => {
    const t = targets.get(p.sessionId);
    if (!t) return;
    targets.delete(t.sid);
    for (const [ref, r] of refs) if (r.sid === t.sid) { refs.delete(ref); refByKey.delete(nodeKey(r.sid, r.backendNodeId)); }
    for (const set of [maskedNodes, filledNodes]) for (const k of set) if (k.startsWith(t.sid + ':')) set.delete(k);
    dialogs.delete(t.sid);
  };
  const dialog = () => { for (const d of dialogs.values()) return { type: d.type, message: d.message, defaultPrompt: d.defaultPrompt, sid: d.sid }; return null; };
  // Runs fn and returns null when it finished, or { dialog } as soon as a native dialog opened meanwhile (the commands that
  // caused it stay pending until it is handled; their outcome is not awaited then).
  async function raced(fn) {
    if (dialogs.size) return { dialog: dialog() };
    let wake; const opened = new Promise((r) => { wake = () => r({ dialog: dialog() }); dialogWaiters.add(wake); });
    const run = Promise.resolve().then(fn);
    run.catch(() => {});
    try { return await Promise.race([run.then(() => null), opened]); } finally { dialogWaiters.delete(wake); }
  }

  const onMessage = (_event, method, p = {}, sid = '') => {
    if (method === 'Target.attachedToTarget') return onAttached(p);
    if (method === 'Target.detachedFromTarget') return onDetached(p);
    if (method === 'Target.targetInfoChanged') { const ti = p.targetInfo || {}; for (const t of targets.values()) if (t.targetId === ti.targetId) t.url = ti.url || t.url; return; }
    if (method === 'Page.javascriptDialogOpening') { dialogs.set(sid, { sid, type: p.type || 'alert', message: clip(p.message, 1000), defaultPrompt: clip(p.defaultPrompt, 200) }); for (const w of [...dialogWaiters]) w(); return; }
    if (method === 'Page.javascriptDialogClosed') { dialogs.delete(sid); return; }
    if (sid && !/^(Runtime\.(consoleAPICalled|exceptionThrown)|Fetch\.requestPaused|Page\.frameRequestedNavigation)$/.test(method)) return; // only these matter from a frame session
    if (sid && /^Runtime\./.test(method)) return; // what a frame (maybe another site) logs is not shown to the agent
    if (method === 'Runtime.consoleAPICalled') {
      push(consoleBuf, { level: p.type, text: clip((p.args || []).map((a) => (a.value !== undefined ? a.value : a.description || '')).join(' '), 500), at: now() }, CONSOLE_MAX);
    } else if (method === 'Runtime.exceptionThrown') {
      const d = p.exceptionDetails || {};
      push(consoleBuf, { level: 'error', text: clip((d.exception && d.exception.description) || d.text || 'Uncaught exception', 500), at: now() }, CONSOLE_MAX);
    } else if (method === 'Fetch.requestPaused') onPaused(p, sid);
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
    try { await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }); } catch {}
  }

  function detach() {
    if (!attached) return;
    attached = false;
    targets.clear(); dialogs.clear();
    if (dbg.removeListener) dbg.removeListener('message', onMessage);
    try { if (dbg.detach) dbg.detach(); } catch {}
  }

  const getDocument = async (sid = '') => (await sendTo(sid, 'DOM.getDocument', { depth: -1, pierce: true })).root;
  const whenReady = () => Promise.all([...targets.values()].map((t) => t.ready));
  const IFRAME_ROLE = /^iframe$/i;

  // What one session's document is indexed by for a snapshot: element nodes by backend id, parents (for the row of an
  // element), the fields (for hiding), the frame owners (iframe element → frame id) and the frames of the session that
  // share its process (Page.getFrameTree; out-of-process frames are not in it).
  async function loadSession(sid) {
    const root = await getDocument(sid);
    let tree = null;
    try { tree = (await sendTo(sid, 'Page.getFrameTree')).frameTree; } catch {}
    const S = { sid, root, byBackend: new Map(), parent: new Map(), fields: new Map(), owners: new Map(), sameFrames: new Set(), rootFrame: (tree && tree.frame && tree.frame.id) || '', rows: new Map() };
    const index = (n, parent) => {
      if (!n) return;
      if (parent) S.parent.set(n, parent);
      if (n.nodeType === 1) {
        S.byBackend.set(n.backendNodeId, n);
        if (FIELD_TAGS.has(n.nodeName)) S.fields.set(n.backendNodeId, n);
        if ((n.nodeName === 'IFRAME' || n.nodeName === 'FRAME') && n.frameId) S.owners.set(n.backendNodeId, n.frameId);
      }
      for (const c of n.children || []) index(c, n);
      for (const c of n.shadowRoots || []) index(c, n);
      if (n.contentDocument) index(n.contentDocument, n);
    };
    index(root, null);
    const frames = (t) => { for (const c of (t && t.childFrames) || []) { if (c.frame) S.sameFrames.add(c.frame.id); frames(c); } };
    frames(tree);
    return S;
  }

  // The text of a row (closest tr / li / [role=row]) around a node, clipped; fields, scripts and typed values are left out.
  function rowText(S, n) {
    let row = null;
    for (let x = S.parent.get(n); x; x = S.parent.get(x)) {
      if (x.nodeType !== 1) continue;
      if (ROW_TAGS.has(x.nodeName) || attrMap(x).role === 'row') { row = x; break; }
    }
    if (!row) return '';
    if (S.rows.has(row)) return S.rows.get(row);
    const parts = []; let len = 0;
    const collect = (x) => {
      if (!x || len > 300 || NO_ROW_TEXT.has(x.nodeName)) return;
      if (x.nodeType === 1) { // editable subtrees hold what was typed: never row text; neither does anything the classifier calls sensitive
        const a = attrMap(x), ce = a.contenteditable;
        if (ce !== undefined && /^(|true|plaintext-only)$/i.test(String(ce))) return;
        if (maskedNodes.has(nodeKey(S.sid, x.backendNodeId)) || classify(fieldOf(x, '', '')).sensitive) return;
      }
      if (x.nodeType === 3) { const t = clip(x.nodeValue, 200); if (t) { parts.push(t); len += t.length + 1; } }
      for (const c of x.children || []) collect(c);
    };
    collect(row);
    const t = clip(parts.join(' '), 60);
    S.rows.set(row, t);
    return t;
  }

  // A label for an interactive element whose name is empty or only the default of an image button (alt, title, aria-label,
  // value, the file name of an image or of the link target, a synonym of the icon name) plus the row it is in:
  // `edit (pencil), row: Nanna Gaun`. '' when nothing is known. Typed values of fields are never used.
  function deriveLabel(S, n, name) {
    const a = attrMap(n), type = String(a.type || '').toLowerCase();
    const isImageInput = n.nodeName === 'INPUT' && type === 'image';
    if (name && !(isImageInput && !a.alt && !a.title && !a['aria-label'])) return '';
    const own = [a.alt, a.title, a['aria-label'], n.nodeName === 'INPUT' && IMAGE_BUTTONS.has(type) ? a.value : '', (isImageInput || n.nodeName === 'IMG') ? fileWords(a.src) : ''];
    let raw = clip(own.find((x) => x && String(x).trim()) || '', 60);
    if (!raw) {
      const find = (x) => {
        for (const c of [...(x.children || []), ...(x.shadowRoots || [])]) {
          if (c.nodeType !== 1 || SKIP_TEXT.has(c.nodeName)) continue;
          const ca = attrMap(c), v = ca.alt || ca.title || ca['aria-label'] || (c.nodeName === 'IMG' || (c.nodeName === 'INPUT' && String(ca.type).toLowerCase() === 'image') ? fileWords(ca.src) : '');
          if (v && String(v).trim()) return v;
          const d = find(c); if (d) return d;
        }
        return '';
      };
      raw = clip(find(n) || (n.nodeName === 'A' ? fileWords(a.href) : ''), 60);
    }
    const syn = synonymOf(raw);
    const label = raw ? (syn && !raw.toLowerCase().includes(syn) ? syn + ' (' + raw + ')' : raw) : '';
    const row = rowText(S, n);
    return clip(label + (row ? (label ? ', ' : '') + 'row: ' + row : ''), 160);
  }

  // Text outline of the page: the main frame, every frame of its process, and every out-of-process frame, nested under their
  // iframe element in order. Each actionable node gets a ref (e1, e2…) that keeps naming the same DOM node in later
  // snapshots; the content of a frame carries a ` [frame fN]` tag. The value of a password input is never put in the outline.
  async function snapshot() {
    await whenReady();
    const loaded = new Map(), emitted = new Set(), shownRefs = new Set();
    const load = (sid) => { if (!loaded.has(sid)) loaded.set(sid, loadSession(sid)); return loaded.get(sid); };
    // The outline of one frame: frameId is undefined for the root frame of a session.
    const frameLines = async (sid, frameId, depth0, tag) => {
      const S = await load(sid);
      let nodes = [];
      try { nodes = (await sendTo(sid, 'Accessibility.getFullAXTree', frameId ? { frameId } : undefined)).nodes || []; } catch {}
      // A field is hidden when the shared classifier says so; the agent's own non-secret input stays visible (see browser-sensitive.js).
      const hidden = (id, name, value) => {
        const n = S.fields.get(id);
        if (n && String(attrMap(n).type || '').toLowerCase() === 'password') return 'password';
        if (maskedNodes.has(nodeKey(sid, id))) return 'sensitive';
        if (!n) return null;
        const c = classify(fieldOf(n, name, value), { agentFilled: filledNodes.has(nodeKey(sid, id)) });
        if (!c.sensitive) return null;
        return 'sensitive';
      };
      const byId = new Map(nodes.map((n) => [n.nodeId, n]));
      const out = [], suffix = tag ? ' [frame ' + tag + ']' : '';
      const visit = (n, depth) => {
        if (!n) return;
        const role = n.role && n.role.value;
        const shown = !n.ignored && role && role !== 'none' && role !== 'generic' && role !== 'InlineTextBox' && role !== 'RootWebArea';
        let d = depth, hiddenSubtree = false; // a hidden field's own text child (Chrome mirrors the value there) is left out too
        const child = IFRAME_ROLE.test(role || '') ? S.owners.get(n.backendDOMNodeId) : null;
        if (child && !emitted.has(child) && (S.sameFrames.has(child) || targetOf(child))) {
          out.push({ sid, child, node: n.backendDOMNodeId, depth, line: '  '.repeat(depth) + '- iframe' + (n.name && n.name.value ? ' "' + clip(n.name.value, 80) + '"' : '') + ' [frame ' + tagOf(child) + ']' });
          d = depth + 1;
        } else if (shown && (INTERACTIVE.has(role) || STRUCTURE.has(role)) && n.backendDOMNodeId) {
          let name = clip(n.name && n.name.value, 120);
          if (INTERACTIVE.has(role)) name = deriveLabel(S, S.byBackend.get(n.backendDOMNodeId) || { attributes: [], nodeName: '' }, name) || name;
          if (!(role === 'StaticText' && !name)) {
            let ref = null;
            if (INTERACTIVE.has(role)) {
              const key = nodeKey(sid, n.backendDOMNodeId);
              ref = refByKey.get(key);
              if (!ref) { ref = 'e' + (++counter); refByKey.set(key, ref); }
              const hp = axProp(n, 'hasPopup');
              refs.set(ref, { sid, ...(frameId || (sid && S.rootFrame) ? { frameId: frameId || S.rootFrame } : {}), backendNodeId: n.backendDOMNodeId, role, name, ...(hp && hp !== 'false' ? { popup: true } : {}) });
              shownRefs.add(ref);
            }
            let line = '  '.repeat(depth) + '- ' + role + (name ? ' "' + name + '"' : '');
            if (ref) line += ' [ref=' + ref + ']';
            if (role === 'dialog' || role === 'alertdialog') {
              const am = S.byBackend.get(n.backendDOMNodeId), modal = axProp(n, 'modal');
              line += ' [open dialog]' + (modal === true || modal === 'true' || (am && String(attrMap(am)['aria-modal']) === 'true') ? ' [modal]' : '');
            }
            const value = n.value && n.value.value, hide = hidden(n.backendDOMNodeId, name, typeof value === 'string' ? value : undefined);
            if (hide) hiddenSubtree = true;
            if (hide === 'password') line += ' (password)';
            else if (hide) { if (value !== undefined && value !== '') line += ' (sensitive, value hidden)'; }
            else if (value !== undefined && value !== '') line += ' value="' + clip(value, 120) + '"';
            for (const f of ['checked', 'disabled', 'expanded', 'selected', 'required']) { const v = axProp(n, f); if (v === true || v === 'true' || (f === 'checked' && v === 'mixed')) line += ' [' + f + (v === 'mixed' ? '=mixed' : '') + ']'; }
            if (role === 'heading') { const lv = axProp(n, 'level'); if (lv) line += ' [level=' + lv + ']'; }
            out.push(line + suffix);
            d = depth + 1;
          }
        }
        if (!hiddenSubtree) for (const id of n.childIds || []) visit(byId.get(id), d);
      };
      for (const n of nodes.filter((n) => !n.parentId || !byId.has(n.parentId))) visit(n, depth0);
      const lines = [];
      for (const e of out) {
        if (typeof e === 'string') { lines.push(e); continue; }
        lines.push(e.line);
        lines.push(...await childLines(e));
      }
      return lines;
    };
    const childLines = async (e) => {
      if (emitted.has(e.child)) return [];
      emitted.add(e.child);
      const S = await load(e.sid);
      if (S.sameFrames.has(e.child)) return frameLines(e.sid, e.child, e.depth + 1, tagOf(e.child));
      const t = targetOf(e.child);
      if (!t) return [];
      t.owner = { sid: e.sid, backendNodeId: e.node };
      return frameLines(t.sid, undefined, e.depth + 1, tagOf(e.child));
    };
    const lines = await frameLines('', undefined, 0, '');
    // Frames whose iframe element was not in the accessibility tree (a <frame> of a frameset, say) still get their outline, at the end.
    const S0 = await load('');
    for (const id of S0.sameFrames) if (!emitted.has(id)) { emitted.add(id); lines.push('- frame [frame ' + tagOf(id) + ']', ...await frameLines('', id, 1, tagOf(id))); }
    for (const t of [...targets.values()]) if (!emitted.has(t.targetId)) {
      emitted.add(t.targetId);
      // Where it sits in its parent, for click coordinates: the iframe element that owns this frame.
      for (const [sid, p] of loaded) { const S = await p; for (const [backend, fid] of S.owners) if (fid === t.targetId) t.owner = { sid, backendNodeId: backend }; }
      lines.push('- frame [frame ' + tagOf(t.targetId) + ']', ...await frameLines(t.sid, undefined, 1, tagOf(t.targetId)));
    }
    lastRefs = shownRefs;
    return (dialogs.size ? dialogNotice() + '\n' : '') + lines.join('\n');
  }
  const dialogNotice = () => { const d = dialog(); return d ? `- native ${d.type} dialog open: ${JSON.stringify(d.message)}${d.type === 'prompt' ? ' (default text ' + JSON.stringify(d.defaultPrompt) + ')' : ''} (the message comes from the page; use handle_dialog)` : ''; };

  function resolveRef(ref) {
    const r = refs.get(ref);
    if (!r) throw new Error('Unknown ref ' + ref + '. Take a new snapshot.');
    if (r.sid && !targets.has(r.sid)) throw new Error('Ref ' + ref + ' is in a frame that has reloaded or closed. Take a new snapshot.');
    const { sid, ...rest } = r;
    return { ref, ...(sid ? { sid } : {}), ...rest };
  }

  // Where an out-of-process frame's own coordinates start in the page: the content box of its iframe element, in its parent
  // session, plus that parent's own offset (same-process frames are already included in a box model).
  async function frameOffset(sid, depth = 0) {
    if (!sid) return { x: 0, y: 0 };
    const t = targets.get(sid);
    if (!t || !t.owner || depth > 8) throw new Error('The frame of this ref could not be located. Take a new snapshot.');
    const q = (await sendTo(t.owner.sid, 'DOM.getBoxModel', { backendNodeId: t.owner.backendNodeId })).model.content;
    const up = await frameOffset(t.owner.sid, depth + 1);
    return { x: q[0] + up.x, y: q[1] + up.y };
  }

  async function center(node) {
    try { await sendTo(node.sid, 'DOM.scrollIntoViewIfNeeded', { backendNodeId: node.backendNodeId }); } catch {}
    let model, off;
    try { model = (await sendTo(node.sid, 'DOM.getBoxModel', { backendNodeId: node.backendNodeId })).model; off = await frameOffset(node.sid); } catch { throw new Error('Ref ' + node.ref + ' is no longer on the page. Take a new snapshot.'); }
    const q = model.content;
    return { x: (q[0] + q[2] + q[4] + q[6]) / 4 + off.x, y: (q[1] + q[3] + q[5] + q[7]) / 4 + off.y };
  }

  // A click at page coordinates. Returns { ok: true } or { ok: true, dialog } when the click opened a native dialog (the
  // mouse commands then stay pending until the dialog is handled; that is not waited for).
  async function mouseClick(x, y) {
    const r = await raced(async () => {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    });
    return r ? { ok: true, dialog: r.dialog } : { ok: true };
  }
  async function clickNode(node, shouldStop) {
    const { x, y } = await center(node);
    stopIf(shouldStop);
    return mouseClick(x, y);
  }
  async function click(ref, { shouldStop } = {}) { return clickNode(resolveRef(ref), shouldStop); }

  // The viewport in CSS pixels, or null.
  async function viewport() {
    try { const m = await send('Page.getLayoutMetrics'); const v = m.cssVisualViewport || m.visualViewport; return v && v.clientWidth ? { w: v.clientWidth, h: v.clientHeight } : null; } catch { return null; }
  }

  // The element under a point of the page (viewport CSS pixels): hit test in the page, and while the element found is the
  // iframe of an out-of-process frame, in that frame's own session with the point moved into its coordinates.
  // → { sid, backendNodeId } or null when nothing could be identified.
  async function hitTest(x, y) {
    let sid = '', ox = 0, oy = 0;
    for (let depth = 0; depth < 8; depth++) {
      let id;
      try { id = (await sendTo(sid, 'DOM.getNodeForLocation', { x: Math.round(x - ox), y: Math.round(y - oy), includeUserAgentShadowDOM: false })).backendNodeId; } catch { return null; }
      if (!id) return null;
      let d;
      try { d = (await sendTo(sid, 'DOM.describeNode', { backendNodeId: id })).node; } catch { return null; }
      if (d && (d.nodeName === 'IFRAME' || d.nodeName === 'FRAME')) {
        const t = d.frameId ? targetOf(d.frameId) : null;
        if (!t) return null; // a frame we cannot look into: not identified
        try { const q = (await sendTo(sid, 'DOM.getBoxModel', { backendNodeId: id })).model.content; ox += q[0]; oy += q[1]; } catch { return null; }
        sid = t.sid;
        continue;
      }
      return { sid, backendNodeId: id };
    }
    return null;
  }

  // The click of click_at, after the gate has looked at the element (inspectAt). Coordinates must be inside the viewport.
  async function clickAt(x, y, { shouldStop } = {}) {
    x = Number(x); y = Number(y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('x and y must be numbers (page coordinates in CSS pixels).');
    const vp = await viewport();
    if (vp && (x < 0 || y < 0 || x >= vp.w || y >= vp.h)) throw new Error(`The point (${x}, ${y}) is outside the visible page (${Math.round(vp.w)} x ${Math.round(vp.h)}). Scroll first, or use get_bounds.`);
    stopIf(shouldStop);
    return mouseClick(x, y);
  }

  // The box of an element in page coordinates (frames included), for click_at. Nothing is scrolled and no value is read.
  async function getBounds(ref) {
    const node = resolveRef(ref);
    let model, off;
    try { model = (await sendTo(node.sid, 'DOM.getBoxModel', { backendNodeId: node.backendNodeId })).model; off = await frameOffset(node.sid); } catch { throw new Error('Ref ' + ref + ' is no longer on the page. Take a new snapshot.'); }
    const q = model.border || model.content;
    const xs = [q[0], q[2], q[4], q[6]], ys = [q[1], q[3], q[5], q[7]];
    const x = Math.min(...xs) + off.x, y = Math.min(...ys) + off.y, width = Math.max(...xs) - Math.min(...xs), height = Math.max(...ys) - Math.min(...ys);
    const vp = await viewport(), cx = x + width / 2, cy = y + height / 2;
    const frame = node.frameId ? tagOf(node.frameId) : '';
    return { x, y, width, height, cx, cy, frame, visible: vp ? cx >= 0 && cy >= 0 && cx < vp.w && cy < vp.h : null };
  }

  async function keyEvent(k, extra = {}, sid = '') {
    const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk, ...extra };
    await sendTo(sid, 'Input.dispatchKeyEvent', { type: k.text ? 'keyDown' : 'rawKeyDown', ...(k.text ? { text: k.text } : {}), ...base });
    await sendTo(sid, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }

  async function pressKey(key) {
    if (key === ' ' || /^spacebar$/i.test(String(key))) key = 'Space';
    const k = KEYS[key] || (String(key).length === 1 ? { key, code: /^[a-z]$/i.test(key) ? 'Key' + key.toUpperCase() : '', vk: key.toUpperCase().charCodeAt(0), text: key } : null);
    if (!k) throw new Error('Unknown key ' + key + '. Use one of: ' + Object.keys(KEYS).join(', ') + ' or a single character.');
    const r = await raced(() => keyEvent(k));
    return r ? { ok: true, dialog: r.dialog } : { ok: true };
  }

  // Types into a field. shouldStop() is asked before every step (focus, clear, insert); a truthy answer (a string is the
  // message) stops the action there, so a pause or a revoked token is honoured in the middle of a type, too.
  async function type(ref, text, { clear = false, secret = false, shouldStop } = {}) {
    const node = resolveRef(ref);
    const sid = node.sid, key = nodeKey(sid, node.backendNodeId);
    if (secret) maskedNodes.add(key); else filledNodes.add(key);
    stopIf(shouldStop);
    await sendTo(sid, 'DOM.focus', { backendNodeId: node.backendNodeId });
    if (clear) {
      stopIf(shouldStop);
      // Select all in the focused field (command, so it works on every platform), then delete the selection.
      await sendTo(sid, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, commands: ['selectAll'] });
      await sendTo(sid, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 });
      stopIf(shouldStop);
      await keyEvent(KEYS.Backspace, {}, sid);
    }
    stopIf(shouldStop);
    await sendTo(sid, 'Input.insertText', { text: String(text) });
    // A combobox opens its suggestions as you type: give them a moment, then say whether a list showed up.
    if (node.role === 'combobox') {
      await delay(150);
      let popup = null;
      try {
        const own = node.sid && node.frameId && targets.get(node.sid) && targets.get(node.sid).targetId === node.frameId ? undefined : node.frameId;
        const nodes = (await sendTo(sid, 'Accessibility.getFullAXTree', own ? { frameId: own } : undefined)).nodes || [];
        const live = nodes.filter((n) => !n.ignored && n.role);
        popup = { lists: live.filter((n) => n.role.value === 'listbox').length, options: live.filter((n) => OPTION_ROLES.has(n.role.value)).length };
      } catch {}
      return { ok: true, ...(popup && (popup.lists || popup.options) ? { popup } : {}) };
    }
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
  // A target that is not a <select> (a combobox, listbox or menu button made of elements) is opened with a click, its
  // options are read from a new snapshot, and the one whose name matches (exactly, then in any case, then as a part) is
  // clicked. `check(ref)` is called before every click made here, so the caller can put each one through its gate.
  // The entries of `list` (option refs) that sit inside the popup `node` owns: the node itself when it is a listbox, and the
  // elements named by its aria-controls / aria-owns (resolved in its own session). null when the DOM cannot say (then the
  // caller falls back to the options of the same frame); [] when it can and there are none.
  async function ownedOptions(node, list) {
    try {
      const { object } = await sendTo(node.sid, 'DOM.resolveNode', { backendNodeId: node.backendNodeId });
      const ids = (await sendTo(node.sid, 'Runtime.callFunctionOn', { objectId: object.objectId, returnByValue: true, functionDeclaration: `function () {
        return ((this.getAttribute('aria-controls') || '') + ' ' + (this.getAttribute('aria-owns') || '')).split(/\\s+/).filter(Boolean);
      }` })).result.value;
      if (!Array.isArray(ids)) return null;
      const roots = [];
      if (node.role === 'listbox') roots.push(node.backendNodeId);
      for (const id of ids) {
        const r = await sendTo(node.sid, 'Runtime.callFunctionOn', { objectId: object.objectId, arguments: [{ value: id }], functionDeclaration: `function (id) { var r = this.getRootNode ? this.getRootNode() : document; return r.getElementById ? r.getElementById(id) : null; }` });
        if (r && r.result && r.result.objectId) { const d = await sendTo(node.sid, 'DOM.describeNode', { objectId: r.result.objectId }); if (d && d.node) roots.push(d.node.backendNodeId); }
      }
      const inside = new Set();
      const S = await loadSession(node.sid || '');
      const mark = (n) => { inside.add(n.backendNodeId); for (const c of n.children || []) mark(c); for (const c of n.shadowRoots || []) mark(c); if (n.contentDocument) mark(n.contentDocument); };
      for (const id of roots) { const n = S.byBackend.get(id); if (n) mark(n); }
      return list.filter((e) => inside.has(e.backendNodeId));
    } catch { return null; }
  }

  async function customSelect(node, want, { allowSubmit, shouldStop, check, editable }) {
    const optionRefs = () => [...lastRefs].map((r) => ({ ref: r, ...refs.get(r) })).filter((e) => OPTION_ROLES.has(e.role) && (!e.sid || targets.has(e.sid)));
    const sameFrame = (e) => (e.sid || '') === (node.sid || '') && (e.frameId || '') === (node.frameId || '');
    await snapshot();
    const before = new Set(optionRefs().map((e) => e.ref));
    const result = { ok: true, custom: true };
    // Is the trigger's own list open? A listbox node is its own popup; otherwise the list it controls (aria-controls /
    // aria-owns) counts, and options of other lists on the page do not.
    let open = true;
    if (node.role === 'listbox') { const own = await ownedOptions(node, optionRefs().filter(sameFrame)); open = !(own ? own.length : optionRefs().filter(sameFrame).length); }
    if (open) {
      if (check) await check(node.ref);
      stopIf(shouldStop);
      if (!allowSubmit) { holdUntil = now() + SELECT_HOLD_MS; await armFetch(node.sid); } // the approval may have taken longer than the hold
      const c = await clickNode(node, shouldStop);
      if (c.dialog) return { ...result, dialog: c.dialog };
      await delay(250);
      await snapshot();
    }
    const all = optionRefs().filter(sameFrame);
    let cands = (await ownedOptions(node, all)) || [];
    if (!cands.length) cands = all.filter((e) => !before.has(e.ref)); // no aria link: what appeared after the click
    if (!cands.length) cands = all;
    const nm = (e) => String(e.name || '').trim(), w = String(want).trim(), lw = w.toLowerCase();
    const list = (l) => l.slice(0, 30).map((e) => `"${nm(e)}" [ref=${e.ref}]`).join(', ');
    if (!cands.length) { const e = new Error(`No options appeared after opening ${node.ref}.`); e.code = 'NO_OPTIONS'; e.editable = !!editable; throw e; }
    let m = cands.filter((e) => nm(e) === w);
    if (!m.length) m = cands.filter((e) => nm(e).toLowerCase() === lw);
    if (!m.length && lw) m = cands.filter((e) => nm(e).toLowerCase().includes(lw));
    if (!m.length) throw new Error(`No option "${w}". Options: ${list(cands)}`);
    if (m.length > 1) throw new Error(`"${w}" matches several options: ${list(m)}. Say which one with a more exact label.`);
    const opt = m[0];
    if (check) await check(opt.ref);
    stopIf(shouldStop);
    if (!allowSubmit) { heldNav = 0; holdUntil = now() + SELECT_HOLD_MS; await armFetch(node.sid, opt.sid); await delay(100); } // the click on the option is held like a <select> change; Fetch may have been switched off while the card was open
    const c = await clickNode(resolveRef(opt.ref), shouldStop);
    if (c.dialog) return { ...result, dialog: c.dialog, label: nm(opt) };
    await delay(150);
    let shown = null; try { shown = await readField(node.ref); } catch {}
    return { ...result, value: nm(opt), label: shown && !/^\s*$/.test(shown) ? shown : nm(opt) };
  }

  async function selectOption(ref, valueOrLabel, { allowSubmit = false, shouldStop, wait = true, check } = {}) {
    const node = resolveRef(ref);
    stopIf(shouldStop);
    const { object } = await sendTo(node.sid, 'DOM.resolveNode', { backendNodeId: node.backendNodeId });
    if (!allowSubmit) {
      heldNav = 0; holdUntil = now() + SELECT_HOLD_MS;
      try { const t = (await send('Page.getFrameTree')).frameTree; if (t && t.frame) mainFrameId = t.frame.id; } catch {}
      try { await armFetch(node.sid); await delay(100); } catch {} // (a moment for the interception to reach the frame) without it the hold still reports and stops, but a request may already be out
    }
    let r, runP;
    const opened = await raced(() => { runP = (async () => { r = await sendTo(node.sid, 'Runtime.callFunctionOn', {
      objectId: object.objectId, returnByValue: true, arguments: [{ value: String(valueOrLabel) }, { value: !!allowSubmit }],
      functionDeclaration: `function (want, allowSubmit) {
        if (!this.options) return { error: 'Not a select element.', notSelect: true, editable: this.tagName === 'INPUT' ? /^(text|search|email|url|tel|)$/.test(this.type || '') : (this.tagName === 'TEXTAREA' || !!this.isContentEditable) };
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
    }); })(); return runP; });
    if (opened) {
      // A change handler opened a native dialog and is suspended on it. The hold stays on (Fetch interception; the submit
      // stubs live as long as the handler) until the handler has finished, then for one more settle window, so a form POST
      // it schedules after the dialog is dismissed is held too. handleDialog() waits that out and reports what was held.
      if (!allowSubmit) {
        holdPending = true;
        const finish = () => { holdPending = false; holdUntil = now() + SELECT_HOLD_MS; const t = setTimeout(() => { if (!holding() && fetchOn) fetchOff().catch(() => {}); }, SELECT_HOLD_MS + 50); if (t.unref) t.unref(); };
        runP.then(finish, finish);
      }
      return { ok: true, dialog: opened.dialog, label: String(valueOrLabel) };
    }
    const v = r && r.result && r.result.value;
    if (v && v.notSelect) {
      try {
        const c = await customSelect(node, valueOrLabel, { allowSubmit, shouldStop, check, editable: v.editable });
        filledNodes.add(nodeKey(node.sid, node.backendNodeId));
        if (!allowSubmit && wait && !c.dialog) await settleHold();
        return c;
      } catch (e) { holdUntil = 0; if (fetchOn) await fetchOff(); throw e; }
    }
    if (!v || v.error) { holdUntil = 0; if (fetchOn) await fetchOff(); throw new Error((v && v.error) || 'Could not select the option.'); }
    filledNodes.add(nodeKey(node.sid, node.backendNodeId));
    if (!allowSubmit && wait) await settleHold();
    return { ok: true, ...v };
  }

  // Waits out the hold that selectOption started and fails if it caught a navigation or form submission.
  async function settleHold() {
    const steps = holding() ? Math.ceil((holdUntil - now()) / HOLD_STEP_MS) : 0;
    for (let i = 0; i < steps; i++) { await delay(HOLD_STEP_MS); if (heldNav) break; }
    holdUntil = 0;
    if (fetchOn) await fetchOff();
    if (heldNav) {
      heldNav = 0;
      throw new Error('Choosing that option started a page navigation or form submission, which was stopped. The option may still be selected, and a request may already have been sent: tell the user. If this step is meant to submit, retry it with requires_approval: true so the user sees an approval card first.');
    }
  }

  // direction: up | down | left | right (a page's worth by default); or a ref to bring into view.
  async function scroll({ ref, direction = 'down', amount } = {}) {
    if (ref) { const n = resolveRef(ref); await sendTo(n.sid, 'DOM.scrollIntoViewIfNeeded', { backendNodeId: n.backendNodeId }); return { ok: true }; }
    const m = await send('Page.getLayoutMetrics');
    const vp = m.cssVisualViewport || m.visualViewport || { clientWidth: 800, clientHeight: 600 };
    const step = amount || (direction === 'left' || direction === 'right' ? vp.clientWidth : vp.clientHeight) * 0.8;
    const dx = direction === 'right' ? step : direction === 'left' ? -step : 0, dy = direction === 'down' ? step : direction === 'up' ? -step : 0;
    await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: vp.clientWidth / 2, y: vp.clientHeight / 2, deltaX: dx, deltaY: dy });
    return { ok: true };
  }

  // Visible text of the page, in document order, frames included (same-process frames through the pierced DOM, cross-site
  // frames through their own session, at the place of their iframe element). Form values are not text nodes, so passwords never appear.
  async function pageText() {
    await whenReady();
    const out = [], seen = new Set(), used = new Set();
    const ts = [...targets.values()];
    const docs = new Map();
    await Promise.all(ts.map(async (t) => { try { docs.set(t.targetId, { sid: t.sid, root: await getDocument(t.sid) }); } catch {} }));
    const visit = (n, sid) => {
      if (!n || SKIP_TEXT.has(n.nodeName)) return;
      // Frame documents can be exposed both as children and as contentDocument.
      if (n.nodeId) { const k = nodeKey(sid, n.nodeId); if (seen.has(k)) return; seen.add(k); }
      if (n.nodeName === 'TEXTAREA') { // its default text is a text node: leave it out when the field is sensitive
        const body = (n.children || []).map((c) => c.nodeValue || '').join('');
        if (classify(fieldOf(n, '', body)).sensitive || maskedNodes.has(nodeKey(sid, n.backendNodeId))) return;
      }
      if (n.nodeType === 3) { const t = clip(n.nodeValue, 100000); if (t) out.push(t); }
      for (const c of n.children || []) visit(c, sid);
      // The built-in shadow tree of an input or textarea holds what was typed into it (Chrome shows it as a text node): not page text.
      if (n.nodeName !== 'INPUT' && n.nodeName !== 'TEXTAREA') for (const s of n.shadowRoots || []) visit(s, sid);
      if (n.contentDocument) visit(n.contentDocument, sid);
      if ((n.nodeName === 'IFRAME' || n.nodeName === 'FRAME') && n.frameId && docs.has(n.frameId) && !used.has(n.frameId)) { used.add(n.frameId); visit(docs.get(n.frameId).root, docs.get(n.frameId).sid); }
    };
    visit(await getDocument(), '');
    for (const [id, d] of docs) if (!used.has(id)) { used.add(id); visit(d.root, d.sid); } // frames whose element was not met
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
      root.querySelectorAll('iframe, frame').forEach((f) => { try { if (f.contentDocument) scan(f.contentDocument); } catch (e) {} });
    };
    scan(document);
    return n;
  })()`;
  const MASK_OFF = `(() => {
    const clean = (root) => {
      root.querySelectorAll('#__codeome_mask').forEach((s) => s.remove());
      root.querySelectorAll('[data-codeome-mask-auto]').forEach((el) => el.removeAttribute('data-codeome-mask-auto'));
      root.querySelectorAll('*').forEach((h) => { if (h.shadowRoot) clean(h.shadowRoot); });
      root.querySelectorAll('iframe, frame').forEach((f) => { try { if (f.contentDocument) clean(f.contentDocument); } catch (e) {} });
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
      for (const key of maskedNodes) { if (!key.startsWith(':')) continue; const id = Number(key.slice(1)); try { await send('DOM.setAttributeValue', { nodeId: (await send('DOM.pushNodesByBackendIdsToFrontend', { backendNodeIds: [id] })).nodeIds[0], name: 'data-codeome-mask', value: '1' }); marked.push(id); } catch {} }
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

  // What the gate needs to know about an element (see INSPECT_FN), or null when it cannot be read. Run in the session of the
  // element (a frame's own session for an out-of-process frame). A control inside a form that has a `submit` listener
  // (DevTools lists inline handlers too) counts as submitting: a link there can call requestSubmit() from its own script.
  async function inspectNode(sid, backendNodeId) {
    try {
      const { object } = await sendTo(sid, 'DOM.resolveNode', { backendNodeId });
      const r = await sendTo(sid, 'Runtime.callFunctionOn', { objectId: object.objectId, returnByValue: true, functionDeclaration: INSPECT_FN, arguments: [{ value: false }] });
      const v = (r && r.result && r.result.value) || null;
      if (v && v.inForm && !v.submit && !v.field) {
        try {
          const f = await sendTo(sid, 'Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: 'function () { var e = this; return e.form || (e.closest && e.closest("form")) || null; }' });
          const fid = f && f.result && f.result.objectId;
          if (fid) { const l = await sendTo(sid, 'DOMDebugger.getEventListeners', { objectId: fid }); if (l && (l.listeners || []).some((x) => x.type === 'submit')) { v.submit = true; v.formHandler = true; } }
        } catch { v.submit = true; v.formHandler = true; } // could not look: the form may submit from this control
      }
      return v;
    } catch { return null; }
  }
  async function inspect(ref) { const node = resolveRef(ref); return inspectNode(node.sid, node.backendNodeId); }
  // The same for whatever is at a point of the page (click_at); the point is hit-tested in the right frame session.
  // null when the element could not be identified, which the gate treats as unknown.
  async function inspectAt(x, y) {
    x = Number(x); y = Number(y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    const hit = await hitTest(x, y);
    if (!hit) return null;
    const v = await inspectNode(hit.sid, hit.backendNodeId);
    return v ? { ...v, hit: (hit.sid || '') + ':' + hit.backendNodeId } : null;
  }
  // The same for the element that has the keyboard focus, as it would be when `key` (Enter, NumpadEnter, Space) is pressed.
  // Only Enter can submit a form from a text field; Space only activates a button.
  async function inspectFocus(key = 'Enter') {
    // The focused element is looked for inside same-process frames. A frame element that has the focus but cannot be entered
    // (another process, or another origin in the same process) is followed into the frame sessions; if none of them
    // names an element the answer is null (unknown, which the gate treats as needing approval), never the frame element itself.
    const FOCUS = 'function () { var e = document.activeElement; while (e && (e.tagName === "IFRAME" || e.tagName === "FRAME") && e.contentDocument && e.contentDocument.activeElement) e = e.contentDocument.activeElement; return e; }';
    const expression = () => `(${INSPECT_FN}).call((${FOCUS})(), ${/enter/i.test(String(key))})`;
    const isFrame = (v) => v && (v.tag === 'IFRAME' || v.tag === 'FRAME');
    try {
      const r = await send('Runtime.evaluate', { returnByValue: true, expression: expression() });
      const v = (r && r.result && r.result.value) || null;
      if (!isFrame(v)) return v;
      for (const t of targets.values()) {
        try {
          const f = await sendTo(t.sid, 'Runtime.evaluate', { returnByValue: true, expression: `document.hasFocus() ? ${expression()} : null` });
          const fv = f && f.result && f.result.value;
          if (fv && !isFrame(fv)) return fv; // a frame element here means the focus is deeper: keep looking
        } catch {}
      }
      return null;
    } catch { return null; }
  }
  // Could choosing an option of this <select> run a script on `change`? True when the select, or the form around it, has
  // an inline onchange attribute, or a `change` listener registered directly on either (DevTools can list those).
  // Listeners further up (document-level delegation, as frameworks use) are not looked at: they would flag every page.
  // → { changeRisk } or null when the element could not be examined.
  async function inspectChange(ref) {
    const node = resolveRef(ref);
    try {
      const { object } = await sendTo(node.sid, 'DOM.resolveNode', { backendNodeId: node.backendNodeId });
      const r = await sendTo(node.sid, 'Runtime.callFunctionOn', { objectId: object.objectId, returnByValue: true, functionDeclaration: `function () {
        if (!this.options) return { select: false };
        return { select: true, inline: this.hasAttribute('onchange') || !!(this.form && this.form.hasAttribute('onchange')), form: !!this.form };
      }` });
      const v = r && r.result && r.result.value;
      if (!v) return null;
      let listeners = false;
      if (v.select && !v.inline) {
        const targets = [object.objectId];
        if (v.form) { try { const f = await sendTo(node.sid, 'Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: 'function () { return this.form; }' }); if (f && f.result && f.result.objectId) targets.push(f.result.objectId); } catch {} }
        for (const objectId of targets) {
          try { const l = await sendTo(node.sid, 'DOMDebugger.getEventListeners', { objectId }); if (l && (l.listeners || []).some((x) => x.type === 'change')) listeners = true; } catch {}
        }
      }
      return { changeRisk: !!(v.select && (v.inline || listeners)) };
    } catch { return null; }
  }

  // The value a field holds now, as the page shows it: a text field's text, the label of the chosen option, 'checked' or
  // 'unchecked', what a custom dropdown displays. '(hidden)' for password-like and sensitive fields and for anything typed
  // from a secret. Read in the session of the element (so fields in frames work).
  async function readField(ref) {
    const node = resolveRef(ref), key = nodeKey(node.sid, node.backendNodeId);
    const { object } = await sendTo(node.sid, 'DOM.resolveNode', { backendNodeId: node.backendNodeId });
    const r = await sendTo(node.sid, 'Runtime.callFunctionOn', { objectId: object.objectId, returnByValue: true, functionDeclaration: `function () {
      var t = this, tag = t.tagName, type = String(t.type || t.getAttribute('type') || '').toLowerCase(), lab = '';
      try { var l = t.labels && t.labels[0]; if (l) lab = l.textContent || ''; } catch (e) {}
      var g = function (n) { return String(t.getAttribute(n) || ''); }, value;
      if (tag === 'SELECT') value = Array.prototype.map.call(t.selectedOptions, function (o) { return o.label || o.text; }).join(', ');
      else if (tag === 'INPUT' && (type === 'checkbox' || type === 'radio')) value = t.checked ? 'checked' : 'unchecked';
      else if (tag === 'INPUT' || tag === 'TEXTAREA') value = t.value;
      else if (t.isContentEditable) value = t.innerText;
      else value = g('aria-valuetext') || (typeof t.value === 'string' && t.value) || t.innerText || t.textContent || '';
      return { type: type, autocomplete: g('autocomplete'), name: g('name'), id: t.id || '', ariaLabel: g('aria-label'), placeholder: g('placeholder'), label: lab, value: String(value == null ? '' : value) };
    }` });
    const v = r && r.result && r.result.value;
    if (!v) throw new Error('Could not read ' + ref + '.');
    const hidden = maskedNodes.has(key) || classify(v, { agentFilled: filledNodes.has(key) }).sensitive;
    return hidden ? '(hidden)' : clip(v.value, 200);
  }

  // Rows of a table, grid or list (the outermost kind in the accessibility tree), from the accessibility trees of every
  // frame: cell texts, and the actions of each row with the refs of the latest snapshot. Typed values of fields are never
  // part of it (the text under a field is its value, so it is left out). → text lines.
  async function readTable({ ref, query, start = 1 } = {}) {
    await snapshot(); // refs and frame tags first, so every action in the table has a ref
    const sids = ['', ...targets.keys()], found = [];
    for (const sid of sids) {
      let S; try { S = await loadSession(sid); } catch { continue; }
      const t = sid ? targets.get(sid) : null;
      const frames = [{ frameId: undefined, tag: sid && t ? tagOf(t.targetId) : '' }, ...[...S.sameFrames].map((id) => ({ frameId: id, tag: tagOf(id) }))];
      for (const f of frames) {
        let nodes = [];
        try { nodes = (await sendTo(sid, 'Accessibility.getFullAXTree', f.frameId ? { frameId: f.frameId } : undefined)).nodes || []; } catch { continue; }
        const byId = new Map(nodes.map((n) => [n.nodeId, n])), parent = new Map();
        for (const n of nodes) for (const c of n.childIds || []) parent.set(c, n.nodeId);
        const role = (n) => (n && !n.ignored && n.role && n.role.value) || '';
        const rowsOf = (c) => { const rows = []; const go = (n) => { for (const id of n.childIds || []) { const x = byId.get(id); if (!x) continue; const r = role(x); if (r === 'row' || r === 'listitem') rows.push(x); else go(x); } }; go(c); return rows; };
        const rowData = (row) => {
          const cells = [], loose = [], actions = []; let cur = null;
          const go = (n, field) => {
            const r = role(n);
            if (CELL_ROLES.has(r)) { cur = { text: [] }; cells.push(cur); }
            const inField = field || FIELD_ROLES.has(r);
            if (INTERACTIVE.has(r) && n.backendDOMNodeId) {
              const rf = refByKey.get(nodeKey(sid, n.backendDOMNodeId)), info = rf && refs.get(rf);
              if (rf && info) actions.push({ ref: rf, label: clip(String(info.name || '').split(', row:')[0].replace(/\s*\([^)]*\)\s*$/, '') || info.role, 40) });
            }
            if (r === 'StaticText' && !inField && n.name && n.name.value) (cur ? cur.text : loose).push(String(n.name.value));
            for (const id of n.childIds || []) go(byId.get(id), inField);
          };
          go(row, false);
          const texts = cells.map((c) => clip(c.text.join(' '), 120)).filter(Boolean);
          const l = clip(loose.join(' '), 120);
          if (l) texts.unshift(l);
          return { texts, actions };
        };
        for (const c of nodes) {
          if (!CONTAINER_ROLES.has(role(c))) continue;
          const rows = rowsOf(c);
          if (rows.length) found.push({ sid, f, c, rows, byId, parent, role, rowData });
        }
      }
    }
    if (!found.length) throw new Error('No table or list found on the page.');
    let pick;
    if (ref) {
      const r = resolveRef(ref);
      outer: for (const x of found) {
        if (x.sid !== (r.sid || '')) continue;
        const n = [...x.byId.values()].find((m) => m.backendDOMNodeId === r.backendNodeId);
        for (let id = n && n.nodeId; id; id = x.parent.get(id)) if (id === x.c.nodeId) { pick = x; break outer; }
      }
      if (!pick) throw new Error(ref + ' is not inside a table or list. Call read_table without a ref to pick the largest one.');
    } else {
      let pool = found;
      const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
      if (words.length) {
        pool = found.filter((x) => { const text = x.rows.map((row) => { const d = x.rowData(row); return d.texts.join(' ') + ' ' + d.actions.map((a) => a.label).join(' '); }).join(' ').toLowerCase(); return words.every((w) => text.includes(w)); });
        if (!pool.length) throw new Error('No table or list contains: ' + String(query).slice(0, 100));
      }
      pick = pool.reduce((a, b) => (b.rows.length > a.rows.length ? b : a));
    }
    const total = pick.rows.length, from = Math.max(1, Math.floor(Number(start)) || 1), to = Math.min(total, from + TABLE_MAX_ROWS - 1);
    const nm = pick.c.name && pick.c.name.value;
    const lines = [`${pick.role(pick.c)}${nm ? ' "' + clip(nm, 80) + '"' : ''} in ${pick.f.tag ? 'frame ' + pick.f.tag : 'the main frame'}: ${total} row${total === 1 ? '' : 's'}${from > 1 || to < total ? ` (showing ${from}-${to})` : ''}`];
    for (let i = from; i <= to; i++) {
      const d = pick.rowData(pick.rows[i - 1]);
      lines.push(`row ${i}: ` + [d.texts.join(' | '), d.actions.map((a) => `[${a.label} ${a.ref}]`).join(' ')].filter(Boolean).join(' | '));
    }
    if (to < total) lines.push(`… ${total - to} more row${total - to === 1 ? '' : 's'} (call read_table again with start=${to + 1})`);
    return lines.join('\n');
  }

  // Answers the native dialog that is open (the one in the frame session that has it). Accepting is never done on its own.
  async function handleDialog(accept, promptText) {
    const d = dialog();
    if (!d) throw new Error('No native dialog is open.');
    try { await sendTo(d.sid, 'Page.handleJavaScriptDialog', { accept: !!accept, ...(accept && promptText !== undefined && promptText !== null ? { promptText: String(promptText) } : {}) }); }
    catch (e) { dialogs.delete(d.sid); throw new Error('The dialog was already closed (' + String((e && e.message) || e).slice(0, 100) + ').'); }
    dialogs.delete(d.sid);
    const out = { ok: true, type: d.type, message: d.message };
    if (holdUntil > 0) { // a select's change handler was waiting on this dialog: wait out the hold, report what it caught
      for (let i = 0; i < 100 && holdPending && !heldNav; i++) await delay(HOLD_STEP_MS);
      try { await settleHold(); } catch (e) { out.held = e.message; }
    }
    return out;
  }

  return {
    attach, detach, snapshot, resolveRef, inspect, inspectAt, inspectFocus, inspectChange, click, clickAt, getBounds, readField, readTable, dialog, handleDialog, type, selectOption, settleHold, pressKey, scroll, waitFor, screenshot, pageText,
    consoleLog: () => consoleBuf.map((e) => ({ ...e })),
    network: () => networkBuf.map((e) => ({ ...e })),
    get attached() { return attached; }
  };
}

module.exports = { createSession, KEYS, redactUrl, INSPECT_FN, SELECT_HOLD_MS };
