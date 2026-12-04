// End-to-end check of the agent browser's safety layer, in a real Electron browser view.
// Usage: env -u ELECTRON_RUN_AS_NODE npx electron test/browser-e2e.js   (npm run test:browser-e2e)
// A local HTTP server serves a form (text field, password, dropdown, submit button) and records what is submitted.
// Tool calls go through the broker exactly as the MCP server sends them; the "user" is the ask() function below.
const { app, BrowserWindow } = require('electron');
const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');

// alias.test is an ordinary-looking name that Chromium resolves to 127.0.0.1 (the lookup of the request hook is replaced below).
app.commandLine.appendSwitch('host-resolver-rules', 'MAP alias.test 127.0.0.1');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codeome-browser-e2e-'));
app.setPath('userData', path.join(tmp, 'profile'));
const PROJECT = path.join(tmp, 'project');
fs.mkdirSync(PROJECT, { recursive: true });
const SECRET = 'sEcr3t-e2e-value';

const submissions = [], hits = [];
const TOKENLIKE = 'AbCdEfGhIjKlMnOpQrStUvWxYz012345';
const server = http.createServer((req, res) => {
  hits.push(req.method + ' ' + req.url);
  if (req.method === 'POST') {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => { submissions.push(Object.fromEntries(new URLSearchParams(body))); res.setHeader('content-type', 'text/html'); res.end('<title>Thanks</title><p>Received.</p>'); });
    return;
  }
  if (req.url.startsWith('/fx/img/')) { res.setHeader('content-type', 'image/gif'); return res.end(Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')); }
  { const body = req.url.startsWith('/fx/') ? fxPage(req.url.split('?')[0], server.address().port) : null; if (body) { res.setHeader('content-type', 'text/html'); return res.end(body); } }
  if (req.url.startsWith('/popup')) { res.setHeader('content-type', 'text/html'); return res.end('<!doctype html><title>Popup page</title><a href="https://popup.invalid/x?tk=1" target="_blank">Open window</a>'); }
  if (req.url.startsWith('/redframe')) { res.setHeader('content-type', 'text/html'); return res.end('<!doctype html><body style="margin:0;background:#f00">frame</body>'); }
  if (req.url.startsWith('/frames')) { res.setHeader('content-type', 'text/html'); return res.end(`<!doctype html><title>Frames</title><body style="margin:0;background:#fff"><iframe src="http://alias.test:${server.address().port}/redframe" style="position:absolute;left:0;top:0;width:200px;height:200px;border:0"></iframe></body>`); }
  if (req.url.startsWith('/dlgselect')) { // the change handler alerts, then posts a form after the alert was dismissed
    res.setHeader('content-type', 'text/html');
    return res.end(`<!doctype html><title>Dialog select</title><body><form id="f" method="post" action="/submit"><input name="name" value="dlg"><label>Country <select id="c" name="country"><option value="">Choose</option><option value="dk">Denmark</option></select></label></form>
      <script>document.addEventListener('change', function () { alert('changed'); setTimeout(function () { document.getElementById('f').submit(); }, 150); });</script></body>`);
  }
  if (req.url.startsWith('/delegated')) {
    res.setHeader('content-type', 'text/html');
    return res.end(`<!doctype html><title>Delegated</title><body><form method="post" action="/submit"><input name="name" value="d"><label>Country <select name="country"><option value="">Choose</option><option value="dk">Denmark</option></select></label></form>
      <script>document.addEventListener('change', function (e) { setTimeout(function () { e.target.form.submit(); }, 300); });</script></body>`);
  }
  if (req.url.startsWith('/redirect')) { res.writeHead(302, { location: 'https://elsewhere.invalid/landing?token=abc' }); return res.end(); }
  res.setHeader('content-type', 'text/html');
  res.end(`<!doctype html><title>Order form</title><body>
    <h1>Details</h1>
    <form method="post" action="/submit">
      <label>Your name <input name="name" type="text"></label>
      <label>Passphrase <input name="pw" type="password"></label>
      <label>Api key <input name="apikey" type="text" value="${TOKENLIKE}"></label>
      <label>Country <select name="country"><option value="">Choose</option><option value="dk">Denmark</option><option value="es">Spain</option></select></label>
      <button type="submit">Go</button>
    </form></body>`);
});


// Frame fixtures: an author list (icon-only edit/delete links, an image submit, "Add Another Author", a modal edit form).
// Every action writes to document.title and to a visible #status line, so get_page_text shows what ran, also in cross-origin frames.
const FX_NAMES = ['Nanna Gaun', 'Ole Hansen', 'Maria Lopez', 'Jan Kowalski'];
const fxAuthorList = () => `<!doctype html><title>Authors</title><body style="margin:0">
<h2>Author list</h2>
<table border=1>${FX_NAMES.map((n, i) => `<tr><td>${i + 1}</td><td>${n}</td><td>author</td>
<td><a href="javascript:void(0)" onclick="openEdit(${i})"><img src="/fx/img/pencil.gif" width=16 height=16></a></td>
<td><a href="javascript:void(0)" onclick="st('deleted${i}')"><img src="/fx/img/trash.gif" width=16 height=16></a></td></tr>`).join('')}</table>
<a href="javascript:void(0)" onclick="st('added')">Add Another Author</a>
<p id="status">status: idle</p>
<div id="dlg" role="dialog" aria-label="Edit author" style="display:none;position:absolute;left:20px;top:250px;background:#eee;border:1px solid #000;padding:10px">
 <form id="f" onsubmit="st('saved:'+document.getElementById('email').value+'/'+document.getElementById('country').value);document.getElementById('dlg').style.display='none';return false">
 <label>Email <input type="text" id="email"></label>
 <label>Country <select id="country"><option value="">Choose</option><option value="dk">Denmark</option><option value="es">Spain</option></select></label>
 <label>Passphrase <input type="password" id="pw"></label>
 <input type="submit" id="save" value="Save"></form>
</div>
<script>function st(v){document.title=v;document.getElementById('status').textContent='status: '+v}
function openEdit(i){document.getElementById('dlg').style.display='block';document.getElementById('email').value='';document.getElementById('country').value='';document.title='edit'+i}</script></body>`;
const fxPage = (u, port) => {
  const x = `http://alias.test:${port}/fx/author-list`;
  const top = (src) => `<!doctype html><title>Top</title><body style="margin:0"><h1>Manuscript</h1><div style="height:60px"></div><iframe src="${src}" style="margin-left:50px;width:800px;height:560px;border:0"></iframe>`;
  const inner = (src) => `<!doctype html><body style="margin:0"><p>Inner page text</p><iframe src="${src}" style="width:700px;height:500px;border:0"></iframe>`;
  switch (u) {
    case '/fx/author-list': return fxAuthorList();
    case '/fx/inner': return inner('/fx/author-list');
    case '/fx/inner-x': return inner(x);
    case '/fx/top-same': return top('/fx/inner');
    case '/fx/top-cross': return top('/fx/inner-x');
    case '/fx/top-direct-cross': return top(x);
    case '/fx/alert': return `<!doctype html><title>Alert</title><button onclick="alert('x');document.title='after-alert'">Alert me</button><button onclick="document.title='confirm:'+confirm('sure?')">Confirm me</button>`;
    default: return null;
  }
};

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : '  -> ' + detail));
}
const text = (r) => (r.content || []).map((c) => c.text || '').join('\n');

async function main() {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;

  const browser = require('../main/browser');
  const broker = require('../main/browser-broker');
  const { createPolicy } = require('../main/browser-policy');

  const win = new BrowserWindow({ show: false, width: 1000, height: 700, webPreferences: { backgroundThrottling: false } });
  await win.loadURL('about:blank');
  browser.open(win, 'e2e-tab', () => {}, PROJECT);
  browser.place('e2e-tab', { x: 0, y: 0, width: 1000, height: 700 });

  const cards = []; let nextAnswer = () => null;
  const saved = {};
  const policy = createPolicy({
    settings: () => ({ allowLocal: true, delay: 50, ...saved }), // allowLocal for this run only: the server is on 127.0.0.1
    update: (_p, fn) => Object.assign(saved, fn(saved)),
    ask: async (_ctx, req) => { cards.push(req); return nextAnswer(req); },
    secrets: () => ({ E2E_SECRET: SECRET })
  });
  browser.setGuard((project, url) => policy.guard(project, url));
  const { createRuns } = require('../main/browser-runs');
  const runs = createRuns({ scrub: (t, ctx) => policy.redact(t, ctx) });
  const svc = broker.createBroker({ host: broker.createHost({ browser, ensure: async () => {} }), policy, runs, log: (e) => runs.logCall(e) });
  const token = svc.register('chat-e2e', PROJECT);
  const call = (tool, args = {}) => svc.call({ token, project: PROJECT, tool, args });
  const refOf = (outline, role, name) => { const m = new RegExp(`${role} "${name}[^"]*" \\[ref=(e\\d+)\\]`).exec(outline); if (!m) throw new Error(`no ${role} ${name} in:\n${outline}`); return m[1]; };

  async function fillForm() {
    const opened = await call('navigate', { url: base + '/' });
    if (!opened.ok) throw new Error('navigate: ' + opened.error);
    const page = text(await call('read_page'));
    const name = refOf(page, 'textbox', 'Your name'), pw = refOf(page, 'textbox', 'Passphrase'), country = refOf(page, 'combobox', 'Country'), go = refOf(page, 'button', 'Go');
    const filled = await call('fill_form', { fields: [{ ref: name, value: 'Ada Lovelace' }, { ref: country, value: 'Denmark' }, { ref: pw, secret: 'E2E_SECRET' }] });
    return { page, go, filled };
  }

  // Reading: the page is read, password never shown, text is wrapped as untrusted.
  const first = await fillForm();
  check('read_page shows the form, wrapped as untrusted page content', /<untrusted_page_content>/.test(first.page) && /heading "Details"/.test(first.page), first.page);
  check('fill_form fills a text field, a dropdown and a secret by name', first.filled.ok, first.filled.error);
  const after = text(await call('read_page'));
  check('the outline shows the typed name and the selected option', /value="Ada Lovelace"/.test(after) && /Denmark/.test(after), after);
  check('the password field is masked and the secret value is nowhere in the outline or page text', /\(password\)/.test(after) && !after.includes(SECRET) && !text(await call('get_page_text')).includes(SECRET), after);
  const shot = await call('screenshot');
  check('a screenshot is returned (password fields hidden while capturing)', shot.ok && shot.content[0].type === 'image' && shot.content[0].data.length > 100, JSON.stringify(shot).slice(0, 200));
  check('no card yet for filling in fields', cards.length === 0, JSON.stringify(cards));

  // (a) click Submit blocks, nothing submitted
  let release, decided = false;
  nextAnswer = () => new Promise((r) => { release = (v) => { decided = true; r(v); }; });
  let settled = false;
  const pending = call('click', { ref: first.go }).then((r) => { settled = true; return r; });
  await wait(1500);
  check('(a) click on Submit blocks waiting for the user', !settled && cards.length === 1, `settled=${settled} cards=${cards.length}`);
  check('(a) the server has NO submission while it waits', submissions.length === 0, JSON.stringify(submissions));
  const q = cards[0] ? cards[0].question : '';
  check('the approval card shows tool, target, page and field values, secrets masked', /Action: click/.test(q) && /button "Go"/.test(q) && /127\.0\.0\.1/.test(q) && /Your name: Ada Lovelace/.test(q) && /Country: Denmark/.test(q) && /Passphrase: \(sensitive, value hidden\)/.test(q) && /Api key: \(sensitive, value hidden\)/.test(q) && !q.includes(TOKENLIKE) && !q.includes(SECRET), q);
  // (b) approve
  release('Approve');
  const approved = await pending;
  await wait(800);
  check('(b) after approval the click goes through', approved.ok && !text(approved).includes(SECRET), JSON.stringify(approved));
  check('(b) the submission arrives, with the secret entered but never reported', submissions.length === 1 && submissions[0].name === 'Ada Lovelace' && submissions[0].country === 'dk' && submissions[0].pw === SECRET, JSON.stringify(submissions));

  // (c) deny
  const second = await fillForm();
  cards.length = 0;
  nextAnswer = () => 'Deny';
  const denied = await call('click', { ref: second.go });
  await wait(800);
  check('(c) after denial the call fails with a clear message', !denied.ok && /did not approve/.test(denied.error) && /not performed/.test(denied.error), JSON.stringify(denied));
  check('(c) after denial there is no new submission', submissions.length === 1, JSON.stringify(submissions));

  // Enter in the form is gated too
  cards.length = 0; nextAnswer = () => 'Deny';
  await call('click', { ref: refOf(text(await call('read_page')), 'textbox', 'Your name') });
  const enter = await call('press_key', { key: 'Enter' });
  await wait(500);
  check('Enter in a form field is gated as well', !enter.ok && cards.length === 1 && submissions.length === 1, JSON.stringify({ enter, cards: cards.length, n: submissions.length }));

  // Space on a focused submit button is gated too (Tab from the name field until the button has the focus)
  {
    const f = await fillForm();
    const cdp = await browser.cdp(browser.find(PROJECT));
    cards.length = 0; nextAnswer = () => 'Deny';
    await call('click', { ref: refOf(f.page, 'textbox', 'Passphrase') });
    check('the inspection of a focused password field does not contain its value', !JSON.stringify(await cdp.inspectFocus('Enter')).includes(SECRET));
    // The keyboard focus goes to the Go button (Tab navigation through synthesized keys is not reliable here).
    const dbgr = [...browser._panes.get(browser.find(PROJECT)).pages.values()].find((p) => p.view.webContents.getURL().startsWith(base)).view.webContents.debugger;
    await dbgr.sendCommand('Runtime.evaluate', { expression: "document.querySelector('button').focus()" });
    check('the Go button has the keyboard focus', (await cdp.inspectFocus('Space')).tag === 'BUTTON');
    cards.length = 0;
    const before = submissions.length;
    const space = await call('press_key', { key: 'Space' });
    await wait(500);
    check('Space on a focused submit button is gated', !space.ok && cards.length === 1 && /Action: press_key Space/.test(cards[0].question) && submissions.length === before, JSON.stringify({ space, cards: cards.length, n: submissions.length - before }));
    cards.length = 0;
    const npad = await call('press_key', { key: 'NumpadEnter' });
    await wait(500);
    check('NumpadEnter on a focused submit button is gated', !npad.ok && cards.length === 1 && submissions.length === before, JSON.stringify({ npad, cards: cards.length }));
  }

  // an approved action aborts when the page changed while the card was pending
  {
    const f = await fillForm();
    const before = submissions.length, id = browser.find(PROJECT);
    nextAnswer = async () => { browser.navigate(id, base + '/?changed=1'); await wait(800); return 'Approve'; };
    const changed = await call('click', { ref: f.go });
    await wait(500);
    check('an approved click aborts when the page changed while the card was open', !changed.ok && /page changed while this action was waiting/.test(changed.error) && submissions.length === before, JSON.stringify({ changed, n: submissions.length - before }));
  }

  // a revoked token cannot execute after approval
  {
    const f = await fillForm();
    const before = submissions.length;
    const tokenRev = svc.register('chat-revoked', PROJECT);
    nextAnswer = () => { svc.revoke('chat-revoked'); return 'Approve'; };
    const revoked = await svc.call({ token: tokenRev, project: PROJECT, tool: 'click', args: { ref: f.go } });
    await wait(500);
    check('a token revoked while the card is open cannot execute after approval', !revoked.ok && revoked.error === 'Not authorized.' && submissions.length === before, JSON.stringify({ revoked, n: submissions.length - before }));
    nextAnswer = () => null;
  }

  // a sensitive field the page pre-filled: not in the outline, masked in the screenshot path
  {
    await fillForm();
    const outline = text(await call('read_page')), pageText = text(await call('get_page_text'));
    check('a sensitive text field value is not in the outline or page text', /"Api key" \[ref=e\d+\] \(sensitive, value hidden\)/.test(outline) && !outline.includes(TOKENLIKE) && !pageText.includes(TOKENLIKE), outline);
    const pane = browser._panes.get(browser.find(PROJECT)), dbg = [...pane.pages.values()].find((p) => p.view.webContents.getURL().startsWith(base)).view.webContents.debugger;
    const orig = dbg.sendCommand.bind(dbg);
    let maskedAtCapture = null;
    dbg.sendCommand = async (method, params) => {
      if (method === 'Page.captureScreenshot') {
        const r = await orig('Runtime.evaluate', { returnByValue: true, expression: "(() => { const e = document.querySelector('[name=apikey]'), p = document.querySelector('[name=pw]'); return [e.hasAttribute('data-codeome-mask-auto'), p.hasAttribute('data-codeome-mask-auto') || p.type === 'password', !!document.getElementById('__codeome_mask')]; })()" });
        maskedAtCapture = r.result.value;
      }
      return orig(method, params);
    };
    const shot2 = await call('screenshot');
    dbg.sendCommand = orig;
    check('the screenshot path masks the sensitive text field while capturing', shot2.ok && maskedAtCapture && maskedAtCapture[0] && maskedAtCapture[1] && maskedAtCapture[2], JSON.stringify(maskedAtCapture));
    const leftover = await orig('Runtime.evaluate', { returnByValue: true, expression: "document.querySelectorAll('[data-codeome-mask-auto], #__codeome_mask').length" });
    check('the screenshot masking is removed afterwards', leftover.result.value === 0, JSON.stringify(leftover));
  }

  // a cross-origin frame is hidden in screenshots (its fields cannot be checked), and shown again afterwards
  {
    const prevAllow = saved.allow;
    saved.allow = [...(saved.allow || []), 'alias.test'];
    const opened = await call('navigate', { url: base + '/frames' });
    await wait(1500);
    const { nativeImage } = require('electron');
    const redAt = (data) => { const img = nativeImage.createFromBuffer(Buffer.from(data, 'base64')), sz = img.getSize(), k = sz.width / 1000 || 1; const b = img.toBitmap(); const o = (Math.round(100 * k) * sz.width + Math.round(100 * k)) * 4; return b[o + 2] > 200 && b[o + 1] < 60; }; // BGRA
    const pane = browser._panes.get(browser.find(PROJECT)), dbg = [...pane.pages.values()].find((p) => p.view.webContents.getURL().includes('/frames')).view.webContents.debugger;
    const control = await dbg.sendCommand('Page.captureScreenshot', { format: 'png' });
    const shot = await call('screenshot');
    const stillThere = await dbg.sendCommand('Runtime.evaluate', { returnByValue: true, expression: "getComputedStyle(document.querySelector('iframe')).visibility + '/' + document.querySelectorAll('[data-codeome-hide-frame], #__codeome_mask').length" });
    check('control: without masking, the cross-origin frame is visible in a capture', opened.ok && redAt(control.data), JSON.stringify(opened).slice(0, 200));
    check('a cross-origin frame is hidden in the screenshot, with a note', shot.ok && !redAt(shot.content[0].data) && /1 frame from other sites was hidden/.test(shot.content.map((c) => c.text || '').join(' ')), JSON.stringify(shot.content.map((c) => c.type + ':' + (c.text || ''))));
    check('the frame is visible again afterwards and no marker is left', stillThere.result.value === 'visible/0', JSON.stringify(stillThere));
    saved.allow = prevAllow;
    if (prevAllow === undefined) delete saved.allow;
  }

  // a delegated change listener that submits later: held at the browser boundary, retried with approval
  {
    await call('navigate', { url: base + '/delegated' });
    const sel = refOf(text(await call('read_page')), 'combobox', 'Country');
    const before = submissions.length;
    cards.length = 0; nextAnswer = () => null;
    const held = await call('select_option', { ref: sel, value: 'dk' });
    await wait(1200);
    check('a delayed submit after select_option is stopped and the call asks for requires_approval', !held.ok && /requires_approval/.test(held.error) && /stopped/.test(held.error) && cards.length === 0, JSON.stringify(held));
    check('...and the server saw no submission', submissions.length === before, JSON.stringify({ n: submissions.length - before, hits: hits.slice(-3) }));
    await call('navigate', { url: base + '/delegated' });
    const sel2 = refOf(text(await call('read_page')), 'combobox', 'Country');
    nextAnswer = () => 'Approve';
    const approvedSel = await call('select_option', { ref: sel2, value: 'dk', requires_approval: true, reason: 'the page submits on change' });
    await wait(1200);
    check('with requires_approval and an approved card the same select goes through (and submits)', approvedSel.ok && cards.length === 1 && submissions.length === before + 1, JSON.stringify({ approvedSel, cards: cards.length, n: submissions.length - before }));
    nextAnswer = () => null;
  }

  // a select whose change handler is suspended on an alert and posts a form after it was dismissed: nothing reaches the server unapproved
  {
    await call('navigate', { url: base + '/dlgselect' });
    const sel = refOf(text(await call('read_page')), 'combobox', 'Country');
    const before = submissions.length, hitsBefore = hits.length;
    cards.length = 0; nextAnswer = () => null;
    const opened = await call('select_option', { ref: sel, value: 'dk' });
    await wait(600); // longer than the hold window would be if the dialog ended it early
    const hd = await call('handle_dialog', { action: 'accept' });
    await wait(1500);
    const posts = hits.slice(hitsBefore).filter((h) => /^POST /.test(h));
    check('a select whose handler alerts, then posts after dismissal: the server sees no POST', opened.ok !== undefined && hd.ok && cards.length === 0 && submissions.length === before && posts.length === 0, JSON.stringify({ opened: JSON.stringify(opened).slice(0, 200), hd: JSON.stringify(hd).slice(0, 300), n: submissions.length - before, posts }));
    check('...and handle_dialog reports that a submission was stopped', /requires_approval/.test(text(hd)), JSON.stringify(hd).slice(0, 300));
  }

  // tabs_list strips query strings and fragments
  {
    await call('navigate', { url: base + '/?token=SECRETQUERY#frag' });
    const tabs = text(await call('tabs_list')), nav = await call('navigate', { url: base + '/?code=SECRETCODE#x' });
    check('tabs_list and navigate results carry no query string or fragment', /127\.0\.0\.1/.test(tabs) && !/SECRET|\?|#/.test(tabs.replace(/<[^>]*>/g, '').split('\n').filter((l) => /^p\d/.test(l)).join('\n')) && !/SECRETCODE|\?code/.test(text(nav)), tabs + '\n' + text(nav));
  }

  // a popup to an unapproved host is denied
  {
    await call('navigate', { url: base + '/popup' });
    const id = browser.find(PROJECT), pagesBefore = browser.list(id).length;
    cards.length = 0; nextAnswer = () => null;
    // The link is clicked from the page itself, with a user gesture, a moment after an agent call (so the agent counts as working):
    // a synthesized mouse click does not reach a page that is not visible in this headless window.
    const wcx = [...browser._panes.get(id).pages.values()].find((p) => p.view.webContents.getURL().startsWith(base + '/popup')).view.webContents;
    await wcx.debugger.sendCommand('Runtime.evaluate', { userGesture: true, expression: "document.querySelector('a').click()" });
    await wait(1000);
    const after = await call('read_page');
    const pagesNow = browser.list(id);
    check('a popup to an unapproved host is denied (no new page) and reported', pagesNow.length === pagesBefore && !pagesNow.some((p) => /popup\.invalid/.test(p.url)) && /popup\.invalid.*blocked/.test(text(after)), JSON.stringify({ after: text(after).slice(-300), pagesNow: pagesNow.map((p) => p.url) }));
  }

  // (d) pause
  policy.setPaused(PROJECT, true);
  const t0 = Date.now();
  const paused = await call('read_page');
  check('(d) while paused the next call stops at once', !paused.ok && paused.error === 'Paused by the user. Wait or ask them to resume.' && Date.now() - t0 < 500, JSON.stringify(paused));
  policy.setPaused(PROJECT, false);
  check('after Take over the agent can read again', (await call('read_page')).ok);

  // (e) unapproved host
  cards.length = 0; nextAnswer = () => 'Never';
  const away = await call('navigate', { url: 'https://unapproved.invalid/' });
  check('(e) an unapproved host is refused after asking the user', !away.ok && /Allow unapproved\.invalid\?/.test((cards[0] || {}).question || '') && /Do not try to work around/.test(away.error), JSON.stringify({ away, cards }));
  cards.length = 0;
  const again = await call('navigate', { url: 'https://unapproved.invalid/' });
  check('(e) once blocked with Never, the host is refused without asking again', !again.ok && cards.length === 0, JSON.stringify(again));

  // redirect to an unapproved site while the agent is working
  cards.length = 0; nextAnswer = () => null;
  const redirected = await call('navigate', { url: base + '/redirect' });
  const now = (browser.list(browser.find(PROJECT)).find((p) => p.active) || {}).url || '';
  check('a redirect to an unapproved site is cancelled and reported', redirected.ok && /blocked/.test(text(redirected)) && !/elsewhere\.invalid/.test(now) && !text(redirected).includes('token=abc'), JSON.stringify({ redirected, now }));

  // scope
  const file = await call('navigate', { url: 'file:///etc/passwd' });
  check('file: addresses are refused', !file.ok && /Do not try to work around/.test(file.error), JSON.stringify(file));

  // run card: three steps against the real page, then a simulated restart (new Runs and broker over the same files) resumes
  await call('navigate', { url: base + '/' });
  const started = JSON.parse(text(await call('run_start', { key: 'e2e-run', title: 'Fill three forms', total: 3, brief: 'Three rows' })));
  const form = text(await call('read_page'));
  await call('fill_form', { fields: [{ ref: refOf(form, 'textbox', 'Your name'), value: 'Typed Value' }] });
  await call('run_step', { index: 1, label: 'Adding Row One' });
  await call('run_step', { index: 2, label: 'Adding Row Two' });
  const progressFile = path.join(PROJECT, '.codeome', 'jobs', '.tasks', 'e2e-run', 'progress.json');
  const prog = require('../main/jobs').tasks.progress(PROJECT, ['e2e-run'])['e2e-run'];
  check('run: progress.json is readable as a task card, 2/3 with the current step', started.resumed === false && prog && prog.stages[0].done === 2 && prog.stages[0].total === 3 && prog.stages[0].label === 'Adding Row Two', fs.readFileSync(progressFile, 'utf8'));
  const runLog = fs.readFileSync(path.join(PROJECT, '.codeome', 'browser', 'runs', 'e2e-run.jsonl'), 'utf8');
  check('run: the action log has the calls, host and step, and neither typed text nor the secret', /"tool":"fill_form"/.test(runLog) && /"host":"127.0.0.1"/.test(runLog) && !runLog.includes('Typed Value') && !runLog.includes(SECRET), runLog);
  const runs2 = createRuns({ scrub: (t, ctx) => policy.redact(t, ctx) }); // the app was restarted
  const svc2 = broker.createBroker({ host: broker.createHost({ browser, ensure: async () => {} }), policy, runs: runs2, log: (e) => runs2.logCall(e) });
  const token2 = svc2.register('chat-e2e-2', PROJECT);
  const call2 = (tool, args = {}) => svc2.call({ token: token2, project: PROJECT, tool, args });
  const resumed = JSON.parse(text(await call2('run_start', { key: 'e2e-run', title: 'Fill three forms', total: 3 })));
  check('run: after a restart run_start resumes at step 3', resumed.resumed === true && resumed.completed_count === 2 && resumed.completed.join() === '1,2' && resumed.next_index === 3, JSON.stringify(resumed));
  await call2('run_step', { index: 3, label: 'Adding Row Three' });
  await call2('run_end', { summary: 'Done.', status: 'done' });
  const fin = require('../main/jobs').tasks.progress(PROJECT, ['e2e-run'])['e2e-run'].stages[0];
  check('run: ended 3/3 and done', fin.state === 'done' && fin.done === 3, JSON.stringify(fin));
  console.log('sample progress.json:\n' + fs.readFileSync(progressFile, 'utf8') + '\nsample jsonl:\n' + fs.readFileSync(path.join(PROJECT, '.codeome', 'browser', 'runs', 'e2e-run.jsonl'), 'utf8').split('\n').slice(0, 6).join('\n'));

  // Frames: same-origin nested, cross-origin nested and cross-origin direct iframes with icon-only links, a modal and a gated Save; native dialogs.
  {
    const prevAllow = saved.allow;
    saved.allow = [...(saved.allow || []), 'alias.test'];
    const waitFor = async (fn, ms = 8000) => { const end = Date.now() + ms; let v; while (Date.now() < end) { try { v = await fn(); if (v) return v; } catch {} await wait(100); } return v; };
    const callT = (tool, args = {}) => Promise.race([call(tool, args), wait(15000).then(() => ({ ok: false, error: 'TIMEOUT 15s (' + tool + ')' }))]);
    const tabWc = () => [...browser._panes.get(browser.find(PROJECT)).pages.values()].find((p) => p.view.webContents.getURL().includes('/fx/')).view.webContents;
    // The hidden window ignores the first click and only hit-tests frames after a frame was drawn.
    const prime = async () => { const d = tabWc().debugger; for (const t of ['mouseMoved', 'mousePressed', 'mouseReleased']) await d.sendCommand('Input.dispatchMouseEvent', { type: t, x: 990, y: 690, button: 'left', clickCount: 1 }); await d.sendCommand('Page.captureScreenshot', { format: 'png' }); await wait(200); };
    const pageNow = async () => text(await callT('read_page'));
    const statusNow = async () => { const t = text(await callT('get_page_text')); const m = /status: (\S+)/.exec(t); return m ? m[1] : null; };
    const centre = async (ref) => { const m = /centre=\(([\d.]+), ([\d.]+)\)/.exec(text(await callT('get_bounds', { ref }))); return m ? { x: Number(m[1]), y: Number(m[2]) } : null; };
    const rowLink = (page, kind, name) => { const m = new RegExp(`link "${kind}[^"]*row: [^"]*${name}[^"]*" \\[ref=(e\\d+)\\][^\\n]*`).exec(page); return m ? { ref: m[1], line: m[0] } : null; };

    async function variant(label, url) {
      const nav = await callT('navigate', { url });
      let page = await waitFor(async () => { const p = await pageNow(); return rowLink(p, 'edit', 'Nanna Gaun') && /Add Another Author/.test(p) ? p : null; });
      if (!page) { check(label + ': the framed author list is in read_page', false, nav.ok ? (await pageNow()).slice(0, 1500) : nav.error); return; }
      await prime();
      const edit = rowLink(page, 'edit', 'Nanna Gaun'), del = rowLink(page, 'delete', 'Nanna Gaun');
      check(label + ': refs for framed elements carry [frame fN] tags', !!edit && !!del && /\[frame f\d+\]/.test(edit.line) && /\[frame f\d+\]/.test(page), edit && edit.line);
      const f1 = text(await callT('find', { query: 'edit Nanna Gaun' })), f2 = text(await callT('find', { query: 'edit Ole Hansen' }));
      const r1 = /\[ref=(e\d+)\]/.exec(f1), r2 = /\[ref=(e\d+)\]/.exec(f2);
      check(label + ': find("edit <name>") returns that row\'s edit ref', !!r1 && !!r2 && r1[1] === edit.ref && r2[1] !== r1[1] && rowLink(page, 'edit', 'Ole Hansen').ref === r2[1], f1 + ' | ' + f2);
      check(label + ': find("Add Another Author") returns a ref', /\[ref=e\d+\]/.test(text(await callT('find', { query: 'Add Another Author' }))));
      const tb = text(await callT('read_table')).replace(/^<untrusted_page_content>\n/, '');
      check(label + ': read_table lists the rows with action refs', /^table( .*)? in (frame f\d+|the main frame): 4 rows/.test(tb) && /row 1: 1 \| Nanna Gaun \| author \| \[edit e\d+\] \[delete e\d+\]/.test(tb) && /row 4: 4 \| Jan Kowalski/.test(tb), tb.split('\n').slice(0, 3).join(' / '));

      // delete icon: gated by its label, nothing happens when denied
      cards.length = 0; nextAnswer = () => 'Deny';
      const dn = await callT('click', { ref: del.ref });
      check(label + ': click on the framed delete icon asks and, denied, does nothing', !dn.ok && cards.length === 1 && /delete/.test(cards[0].question) && (await statusNow()) === 'idle', JSON.stringify({ dn, cards: cards.length, st: await statusNow() }));

      async function openAndFill(email, country) {
        const p = await pageNow(), e = rowLink(p, 'edit', 'Nanna Gaun');
        cards.length = 0; nextAnswer = () => null;
        const c = await callT('click', { ref: e.ref });
        const after = await waitFor(async () => { const t = await pageNow(); return /dialog "Edit author"/.test(t) && /textbox "Email" \[ref=e\d+\]/.test(t) ? t : null; });
        if (!c.ok || !after) return { ok: false, why: c.ok ? 'modal did not open' : c.error, after: after || await pageNow() };
        const em = /textbox "Email" \[ref=(e\d+)\]/.exec(after), co = /combobox "Country" \[ref=(e\d+)\]/.exec(after), pw = /textbox "Passphrase" \[ref=(e\d+)\]/.exec(after);
        const ff = text(await callT('fill_form', { fields: [{ ref: em[1], value: email }, { ref: co[1], value: country }, { ref: pw[1], value: 'hunter2-pass' }] }));
        return { ok: true, after, ff, noCards: cards.length === 0 };
      }

      // 1. open the modal by ref, fill it, Save by ref: asks, nothing before approval, runs after
      const o1 = await openAndFill('a@b.example', 'Denmark');
      check(label + ': a click on the framed pencil opens the modal (no card), marked [open dialog]', o1.ok && o1.noCards && /dialog "Edit author" \[open dialog\]/.test(o1.after), o1.why || o1.after);
      if (!o1.ok) return;
      check(label + ': fill_form fills the framed text field and dropdown and reports the values back, password hidden', /"a@b\.example"/.test(o1.ff) && /"Denmark"/.test(o1.ff) && !o1.ff.includes('hunter2-pass'), o1.ff.replace(/\n/g, ' | '));
      const afterFill = await pageNow(), pt = text(await callT('get_page_text'));
      check(label + ': the framed password is masked in read_page and get_page_text', /\(password\)/.test(afterFill) && !afterFill.includes('hunter2-pass') && !pt.includes('hunter2-pass'), afterFill.split('\n').filter((l) => /Passphrase/.test(l)).join(' | '));
      const save = /button "Save" \[ref=(e\d+)\]/.exec(afterFill);
      cards.length = 0; let statusAtAsk = 'unset';
      nextAnswer = async () => { statusAtAsk = await statusNow(); return 'Approve'; };
      const sv = await callT('click', { ref: save[1] });
      const saved1 = await waitFor(async () => (await statusNow()) === 'saved:a@b.example/dk');
      check(label + ': Save by ref asks, did nothing before approval, ran after', sv.ok && cards.length === 1 && /Action: click/.test(cards[0].question) && statusAtAsk === 'idle' && !!saved1, JSON.stringify({ sv, cards: cards.length, statusAtAsk, now: await statusNow() }));

      // 2. reopen, Save through click_at: denied does nothing, approved runs
      const o2 = await openAndFill('c@d.example', 'Spain');
      if (!o2.ok) { check(label + ': the modal reopens', false, o2.why + '\n' + o2.after); return; }
      const sv2 = /button "Save" \[ref=(e\d+)\]/.exec(await pageNow());
      await callT('scroll', { ref: sv2[1] });
      const pt2 = await centre(sv2[1]);
      cards.length = 0; nextAnswer = () => 'Deny';
      const d2 = await callT('click_at', { x: pt2.x, y: pt2.y });
      await wait(300);
      check(label + ': click_at over Save asks and, denied, does nothing', !d2.ok && cards.length === 1 && /Action: click_at/.test(cards[0].question) && (await statusNow()) === 'saved:a@b.example/dk', JSON.stringify({ d2, cards: cards.length, st: await statusNow() }));
      cards.length = 0; nextAnswer = () => 'Approve';
      const a2 = await callT('click_at', { x: pt2.x, y: pt2.y });
      const saved2 = await waitFor(async () => (await statusNow()) === 'saved:c@d.example/es');
      check(label + ': click_at over Save, approved, runs', a2.ok && cards.length === 1 && !!saved2, JSON.stringify({ a2, cards: cards.length, st: await statusNow() }));
      nextAnswer = () => null;
    }
    await variant('frames A same-origin nested', base + '/fx/top-same');
    await variant('frames B cross-origin nested', base + '/fx/top-cross');
    await variant('frames C cross-origin direct', base + '/fx/top-direct-cross');

    // native dialogs: no hang, shown in read_page, handle_dialog accept/dismiss (accept of a confirm asks)
    await callT('navigate', { url: base + '/fx/alert' });
    const pg = await waitFor(async () => { const t = await pageNow(); return /button "Confirm me"/.test(t) ? t : null; });
    await prime();
    const b1 = /button "Alert me" \[ref=(e\d+)\]/.exec(pg)[1], b2 = /button "Confirm me" \[ref=(e\d+)\]/.exec(pg)[1];
    const evalTitle = async () => (await tabWc().debugger.sendCommand('Runtime.evaluate', { expression: 'document.title', returnByValue: true })).result.value;
    cards.length = 0; nextAnswer = () => null;
    let t0 = Date.now();
    const ck = await callT('click', { ref: b1 }); // the first dialog of a hidden window can take about 5 s to be reported
    check('dialogs: click on a button that alerts returns (no hang) with a note', ck.ok && Date.now() - t0 < 12000 && /native alert dialog opened: "x"; call handle_dialog/.test(text(ck)), JSON.stringify(ck).slice(0, 300) + ' ' + (Date.now() - t0) + 'ms');
    t0 = Date.now();
    const rp = text(await callT('read_page'));
    check('dialogs: read_page shows the open dialog without hanging', /native alert dialog open: "x"/.test(rp) && Date.now() - t0 < 4000, rp.slice(0, 300));
    check('dialogs: another click while it is open returns the notice', /Nothing was done: A native alert dialog opened/.test(text(await callT('click', { ref: b2 }))));
    const hd = await callT('handle_dialog', { action: 'accept' });
    check('dialogs: handle_dialog accept on an alert needs no card', hd.ok && /accepted/.test(text(hd)) && cards.length === 0, JSON.stringify(hd).slice(0, 200));
    check('dialogs: the page continues after the alert is accepted', !!(await waitFor(async () => (await evalTitle()) === 'after-alert', 5000)), await evalTitle());
    cards.length = 0; nextAnswer = () => 'Approve'; // the button is labelled "Confirm me", so the gate asks by its keyword
    const cc = await callT('click', { ref: b2 });
    check('dialogs: click on a button that confirms returns a note', cc.ok && /native confirm dialog opened: "sure\?"/.test(text(cc)), JSON.stringify(cc).slice(0, 300));
    cards.length = 0; nextAnswer = () => null;
    const hc = await callT('handle_dialog', { action: 'dismiss' });
    check('dialogs: dismissing a confirm never asks and the page sees false', hc.ok && cards.length === 0 && !!(await waitFor(async () => (await evalTitle()) === 'confirm:false', 5000)), JSON.stringify({ hc, cards: cards.length, title: await evalTitle() }));
    nextAnswer = () => 'Approve';
    const cc2 = await callT('click', { ref: b2 }); // asks again (keyword), approved
    cards.length = 0; nextAnswer = () => 'Approve';
    const ha = await callT('handle_dialog', { action: 'accept' });
    check('dialogs: accepting a confirm asks first, then the page sees true', cc2.ok && ha.ok && cards.length === 1 && /Dialog: confirm "sure\?"/.test(cards[0].question) && !!(await waitFor(async () => (await evalTitle()) === 'confirm:true', 5000)), JSON.stringify({ cc2: JSON.stringify(cc2).slice(0, 300), ha, cards: cards.map((c) => c.question), title: await evalTitle() }));
    nextAnswer = () => null; cards.length = 0;
    saved.allow = prevAllow;
    if (prevAllow === undefined) delete saved.allow;
  }

  const strict = broker.createBroker({ host: broker.createHost({ browser, ensure: async () => {} }), policy: createPolicy({ settings: () => ({ delay: 0 }) }) });
  const t2 = strict.register('chat-strict', PROJECT);
  const local = await strict.call({ token: t2, project: PROJECT, tool: 'navigate', args: { url: base + '/' } });
  check('local addresses are refused unless allowLocal is set for the project', !local.ok && /local or private address/.test(local.error), JSON.stringify(local));
  // a name that resolves to 127.0.0.1 is refused at the request level when the project does not allow local addresses
  const strictPolicy = createPolicy({ settings: () => ({ delay: 0, allow: ['alias.test'] }) });
  browser.setGuard((project, url) => strictPolicy.guard(project, url), (...a) => strictPolicy.guardAddress(...a));
  browser._setLookup(async (h) => (h === 'alias.test' ? ['127.0.0.1'] : []));
  const strict2 = broker.createBroker({ host: broker.createHost({ browser, ensure: async () => {} }), policy: strictPolicy });
  const t3 = strict2.register('chat-alias', PROJECT);
  const port = server.address().port;
  hits.length = 0;
  const viaAlias = await strict2.call({ token: t3, project: PROJECT, tool: 'navigate', args: { url: `http://alias.test:${port}/alias-hit` } });
  await wait(800);
  check('a name resolving to 127.0.0.1 is blocked without allowLocal (the server sees no request)', viaAlias.ok && /alias\.test.*blocked/.test(text(viaAlias)) && !hits.some((h) => /alias-hit/.test(h)), JSON.stringify({ viaAlias: text(viaAlias).slice(-300), hits }));
  // and with allowLocal on, the same name is let through (the control: the request really reaches the server)
  const lenient = createPolicy({ settings: () => ({ delay: 0, allow: ['alias.test'], allowLocal: true }) });
  browser.setGuard((project, url) => lenient.guard(project, url), (...a) => lenient.guardAddress(...a));
  const len2 = broker.createBroker({ host: broker.createHost({ browser, ensure: async () => {} }), policy: lenient });
  const t4 = len2.register('chat-alias2', PROJECT);
  await len2.call({ token: t4, project: PROJECT, tool: 'navigate', args: { url: `http://alias.test:${port}/alias-hit` } });
  await wait(500);
  check('control: with allowLocal the same name reaches the server', hits.some((h) => /alias-hit/.test(h)), JSON.stringify(hits));
}

const finish = (code) => { try { server.close(); } catch {} try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} app.exit(code); };
setTimeout(() => { console.log('FAIL timed out'); finish(1); }, 300000).unref();
app.whenReady().then(main).then(() => {
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  finish(failed.length ? 1 : 0);
}).catch((e) => { console.log('FAIL ' + (e && e.stack || e)); finish(1); });
