// The browser tab: ordinary web pages in WebContentsViews laid over the tab's area, in one persistent session
// (persist:browser) so sign-ins survive restarts. A tab holds several pages, one shown at a time. Pages are plain web
// content: sandboxed, no preload, no Node. Downloads go to <project>/.codeome/browser/downloads/ and are never opened.
// Later slices drive the pages through browser-cdp.js; cdp(id) hands out that layer for the page now showing.
const { WebContentsView, session } = require('electron');
const fs = require('fs');
const path = require('path');
const { createSession } = require('./browser-cdp');
const { downloadPath, safeDownloadDir, reserveDownload } = require('./browser-fs');
const { createResolver, createRequestGuard, checkConnected, FRAMES } = require('./browser-net');

const PARTITION = 'persist:browser';
const HOME = 'about:blank';
const panes = new Map(); // tab id → { win, send, project, pages: Map(pageId → { view, cdp }), active, bounds, seq }
const byContents = new Map(); // webContents id → pane, for the download handler
let guard = null; // (project, url) → null, or { reason } to cancel a navigation; see setGuard
let guardAddress = null; // (project, host, addrs) → null, or { reason } to cancel a request to a local address; see setGuard
let resolver = createResolver();

// What the URL field holds → an address to load. Only web pages: file:, javascript: and the like are refused;
// text that is not an address becomes a search.
function normalizeUrl(input) {
  const s = String(input || '').trim();
  if (!s) return HOME;
  if (s === 'about:blank') return s;
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^[^/]+:\d+(\/|$)/.test(s)) {
    let u;
    try { u = new URL(s); } catch { throw new Error('Not a valid address.'); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Only http and https addresses can be opened here.');
    return u.href;
  }
  if (!/\s/.test(s) && (/^[^/]+\.[a-z]{2,}(:\d+)?([/?#]|$)/i.test(s) || /^localhost(:\d+)?([/?#]|$)/i.test(s) || /^\d{1,3}(\.\d{1,3}){3}(:\d+)?([/?#]|$)/.test(s))) return 'https://' + s;
  return 'https://duckduckgo.com/?q=' + encodeURIComponent(s);
}

let ses = null;
function browserSession() {
  if (ses) return ses;
  ses = session.fromPartition(PARTITION);
  const projectOf = (id) => { const pane = byContents.get(id); return pane ? pane.project : ''; };
  const requests = createRequestGuard({ resolver: (host) => resolver(host), guard: (p, u) => guard && guard(p, u), guardAddress: (...a) => guardAddress && guardAddress(...a), projectOf });
  // Every request of every page of this session: frames, subframes, popups, form posts, scripts, images (see browser-net.js).
  ses.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    requests(details).then((r) => callback({ cancel: !!r }), () => callback({ cancel: true }));
  });
  // What Chromium actually connected to: a local address that slipped past the lookup stops the page (DNS rebinding backstop).
  ses.webRequest.onResponseStarted({ urls: ['<all_urls>'] }, (details) => {
    try {
      if (!checkConnected(details, { projectOf, guardAddress: (...a) => guardAddress && guardAddress(...a) })) return;
      const pane = byContents.get(details.webContentsId), p = pane && [...pane.pages.values()].find((x) => x.view.webContents.id === details.webContentsId);
      if (p && FRAMES.has(details.resourceType)) p.view.webContents.stop();
    } catch {}
  });
  ses.on('will-download', (_e, item, wc) => {
    const pane = wc && byContents.get(wc.id);
    if (!pane || !pane.project) return item.cancel();
    // Checked again for every download: a folder or file made into a link since the last one is refused.
    let file;
    try { file = reserveDownload(safeDownloadDir(pane.project), item.getFilename()); } catch { return item.cancel(); }
    item.setSavePath(file);
    item.once('done', (_ev, state) => {
      let ok = state;
      try { if (!fs.lstatSync(file).isFile()) ok = 'interrupted'; } catch { ok = 'interrupted'; }
      pane.downloads.push({ file, state: ok });
      pane.send('browser:download', { id: pane.id, file, state: ok });
    });
  });
  return ses;
}

const pageInfo = (pane, pageId, p) => {
  const wc = p.view.webContents, h = wc.navigationHistory;
  return { pageId, url: wc.getURL(), title: wc.getTitle(), loading: wc.isLoading(), canGoBack: h.canGoBack(), canGoForward: h.canGoForward(), active: pageId === pane.active };
};

function report(pane) {
  const pages = [];
  for (const [pageId, p] of pane.pages) if (!p.view.webContents.isDestroyed()) pages.push(pageInfo(pane, pageId, p));
  pane.send('browser:state', { id: pane.id, pages, active: pane.active });
}

function layout(pane) {
  for (const [pageId, p] of pane.pages) {
    if (pane.bounds && pageId === pane.active) {
      const b = pane.bounds;
      p.view.setBounds({ x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) });
      p.view.setVisible(true);
    } else p.view.setVisible(false);
  }
}

function addPage(pane, url) {
  const view = new WebContentsView({ webPreferences: { session: browserSession(), sandbox: true, contextIsolation: true, nodeIntegration: false } });
  view.setVisible(false);
  pane.win.contentView.addChildView(view);
  const pageId = 'p' + (++pane.seq), wc = view.webContents;
  pane.pages.set(pageId, { view, cdp: null });
  byContents.set(wc.id, pane);
  // A page that asks for a new window gets a new page in this tab; the browser never opens windows of its own.
  // The same checks as any navigation run first: while an agent is working, a popup to a site that is not approved or
  // not allowed is refused before a page exists for it.
  wc.setWindowOpenHandler(({ url: u }) => {
    try { const n = normalizeUrl(u); if (!(guard && guard(pane.project, n))) addPage(pane, n); } catch {}
    return { action: 'deny' };
  });
  // While an agent is working (the guard knows), a page may not take the tab to a site the project has not approved:
  // links, scripts and every step of a redirect chain are checked, and a refused navigation is cancelled.
  const refuse = (e, u) => { if (guard && guard(pane.project, u)) { e.preventDefault(); return true; } return false; };
  wc.on('will-navigate', (e, u) => refuse(e, u));
  wc.on('will-redirect', (e, u) => refuse(e, u));
  wc.on('did-start-navigation', (details, u, isInPlace, isMainFrame) => {
    const d = details && typeof details === 'object' && 'url' in details ? details : { url: u, isSameDocument: isInPlace, isMainFrame };
    if (d.isMainFrame && !d.isSameDocument && !/^chrome-error:/.test(d.url) && guard && guard(pane.project, d.url)) { try { wc.stop(); } catch {} }
  });
  for (const ev of ['did-navigate', 'did-navigate-in-page', 'page-title-updated', 'did-start-loading', 'did-stop-loading']) wc.on(ev, () => report(pane));
  pane.active = pageId;
  layout(pane);
  if (url && url !== HOME) wc.loadURL(url).catch(() => {}); else wc.loadURL(HOME).catch(() => {});
  report(pane);
  return pageId;
}

// send(channel, payload) reports 'browser:state' { id, pages, active } and 'browser:download' { id, file, state }.
function open(win, id, send, project) {
  if (panes.has(id)) return { ok: true };
  const pane = { id, win, send, project: project || '', pages: new Map(), active: null, bounds: null, seq: 0, downloads: [] };
  panes.set(id, pane);
  addPage(pane, HOME);
  return { ok: true };
}

const pageOf = (id, pageId) => { const pane = panes.get(id); return pane && pane.pages.get(pageId || pane.active); };

function navigate(id, url) {
  const p = pageOf(id);
  if (!p) return { error: 'No page.' };
  try { p.view.webContents.loadURL(normalizeUrl(url)).catch(() => {}); return { ok: true }; } catch (e) { return { error: e.message }; }
}

function history(id, action) {
  const p = pageOf(id);
  if (!p) return;
  const wc = p.view.webContents, h = wc.navigationHistory;
  if (action === 'back' && h.canGoBack()) h.goBack();
  else if (action === 'forward' && h.canGoForward()) h.goForward();
  else if (action === 'reload') wc.reload();
}

function newPage(id, url) {
  const pane = panes.get(id);
  if (!pane) return { error: 'No browser tab.' };
  try { return { pageId: addPage(pane, normalizeUrl(url)) }; } catch (e) { return { error: e.message }; }
}

function switchPage(id, pageId) {
  const pane = panes.get(id);
  if (!pane || !pane.pages.has(pageId)) return;
  pane.active = pageId;
  layout(pane);
  report(pane);
}

function dropPage(pane, pageId) {
  const p = pane.pages.get(pageId);
  if (!p) return;
  pane.pages.delete(pageId);
  if (p.cdp) p.cdp.detach();
  byContents.delete(p.view.webContents.id);
  if (pane.win && !pane.win.isDestroyed()) pane.win.contentView.removeChildView(p.view);
  if (!p.view.webContents.isDestroyed()) p.view.webContents.close();
}

function closePage(id, pageId) {
  const pane = panes.get(id);
  if (!pane || !pane.pages.has(pageId)) return;
  dropPage(pane, pageId);
  if (!pane.pages.size) addPage(pane, HOME);
  else if (pane.active === pageId) pane.active = [...pane.pages.keys()].pop();
  layout(pane);
  report(pane);
}

// bounds: { x, y, width, height } in window coordinates, or null to hide the pages.
function place(id, bounds) {
  const pane = panes.get(id);
  if (!pane) return;
  pane.bounds = bounds || null;
  layout(pane);
}

// The CDP layer for the page now showing (attached on first use). For the agent tools of a later slice.
async function cdp(id) {
  const p = pageOf(id);
  if (!p) throw new Error('No page.');
  if (!p.cdp) p.cdp = createSession(p.view.webContents.debugger);
  await p.cdp.attach();
  return p.cdp;
}

// For the agent broker: the tab id of the pane of `project`. Never another project's pane: a chat only ever sees
// the browser of its own project.
function find(project) {
  if (!project) return null;
  const want = path.resolve(project);
  for (const pane of panes.values()) if (pane.project && path.resolve(pane.project) === want) return pane.id;
  return null;
}

// Downloads finished since the last call, for the pane (the agent is told their files are untrusted).
function takeDownloads(id) {
  const pane = panes.get(id);
  return pane ? pane.downloads.splice(0) : [];
}

// fn(project, url) is asked about every top-level navigation a page makes; it returns { reason } to cancel it.
// Must be synchronous. Navigations the user makes in the address bar are not asked.
// addressFn(project, host, addrs) is asked about every request to a host that is local or resolves to a local address.
function setGuard(fn, addressFn) { guard = typeof fn === 'function' ? fn : null; guardAddress = typeof addressFn === 'function' ? addressFn : null; }
// For tests: replace the name lookup of the request hook (host → Promise of addresses).
function _setLookup(lookup) { resolver = createResolver({ lookup, ttl: 0 }); }

function list(id) {
  const pane = panes.get(id), out = [];
  if (pane) for (const [pageId, p] of pane.pages) if (!p.view.webContents.isDestroyed()) out.push(pageInfo(pane, pageId, p));
  return out;
}

function close(id, win) {
  const pane = panes.get(id);
  if (!pane) return;
  panes.delete(id);
  if (win) pane.win = win;
  for (const pageId of [...pane.pages.keys()]) dropPage(pane, pageId);
}

function closeAll(win) { for (const id of [...panes.keys()]) close(id, win); }

module.exports = { normalizeUrl, downloadPath, open, navigate, history, newPage, switchPage, closePage, place, cdp, find, takeDownloads, setGuard, _setLookup, list, close, closeAll, PARTITION, _panes: panes };
