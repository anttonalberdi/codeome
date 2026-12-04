// Where the agent browser's rules live. The broker (browser-broker.js) calls every hook here for every tool call, in
// this order: begin → paused → delay → checkSite → gate → paused → (handler) → redact → end. All of it runs in the main
// process, so it holds whatever permission mode the chat is in: no Claude permission prompt is involved. ctx is
// { project, chatId, tool, act }. Questions to the user go through deps.ask, which shows a card in that chat.
//
//   begin(ctx) / end(ctx)    the agent starts / finishes a call (drives the "Agent controlling" badge)
//   paused(ctx)              → true while the user has taken over (the call is refused)
//   delay(ctx)               → ms to wait before an acting call (rate limit)
//   checkSite(url, ctx)      → { allow: true } or { allow: false, reason }  (url: the page or address the call touches)
//   gate(tool, args, target, ctx) → { allow: true } or { allow: false, reason }
//                            (target: { url, title, element, elements, info })
//   secret(name, ctx)        → the value of a project secret that agents may use, or throws
//   redact(text, ctx)        → the text with secret values removed, for results and the log
//   guard(project, url)      → synchronous check for a navigation the page makes (see browser.js setGuard)
const { URL } = require('url');
const { domainToASCII } = require('url');
const secretsLib = require('./secrets');
const { safeUrl } = require('./browser-url');
const { LABEL: SENSITIVE_LABEL } = require('./browser-sensitive');

const DEFAULT_KEYWORDS = ['submit', 'send', 'invite', 'purchase', 'buy', 'pay', 'order', 'confirm', 'delete', 'remove', 'publish', 'post', 'share', 'email'];
const DEFAULTS = { allow: [], never: [], allowLocal: false, gateEverySubmit: true, keywords: DEFAULT_KEYWORDS, patterns: [], delay: 500 };
const ACTIVE_MS = 8000;          // the badge stays on this long after the last call
const ASK_TIMEOUT_MS = 10 * 60 * 1000;
const ONCE_MS = 30 * 60 * 1000;  // "Once" lets the agent use a site for this long
const MASK = SENSITIVE_LABEL;
const NO_WORKAROUND = ' Do not try to work around this (no other address, proxy, cache or archive of the same site): tell the user instead.';

const list = (v, max = 200) => [...new Set((Array.isArray(v) ? v : []).map((x) => String(x || '').trim().toLowerCase().replace(/^\*?\./, '')).filter(Boolean))].slice(0, max);

// A project's raw saved settings → the settings in force, with defaults filled in and bad values dropped.
function settingsOf(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const delay = Number(r.delay);
  const patterns = (Array.isArray(r.patterns) ? r.patterns : []).map(String).filter((p) => { try { new RegExp(p, 'i'); return p.length < 200; } catch { return false; } }).slice(0, 50);
  return {
    allow: list(r.allow), never: list(r.never),
    allowLocal: r.allowLocal === true,
    gateEverySubmit: r.gateEverySubmit !== false,
    keywords: Array.isArray(r.keywords) ? list(r.keywords, 100) : DEFAULT_KEYWORDS.slice(),
    patterns,
    delay: Number.isFinite(delay) && delay >= 0 ? Math.min(delay, 60000) : DEFAULTS.delay
  };
}

// ---------- scope and site rules ----------
// An IPv4 address in any form an address bar or the OS resolver accepts (dotted, decimal, octal, hex, short forms such
// as 127.1) → 4 bytes, or null when the text is not one.
function parseV4(text) {
  const parts = String(text).split('.');
  if (parts.length < 1 || parts.length > 4) return null;
  const nums = parts.map((p) => {
    if (/^0x[0-9a-f]+$/i.test(p)) return parseInt(p, 16);
    if (/^0[0-7]*$/.test(p)) return p === '0' || p === '' ? 0 : parseInt(p, 8);
    if (/^[1-9]\d*$/.test(p)) return parseInt(p, 10);
    return NaN;
  });
  if (nums.some((n) => !Number.isFinite(n))) return null;
  const last = nums.pop();
  if (nums.some((n) => n > 255) || last >= 256 ** (4 - nums.length)) return null;
  const out = [...nums, ...[3, 2, 1, 0].slice(nums.length).map((sh) => Math.floor(last / 256 ** sh) % 256)];
  return out;
}

// An IPv6 address (no brackets; a zone id is ignored; an embedded IPv4 tail is understood) → 16 bytes, or null.
function parseV6(text) {
  let s = String(text).split('%')[0].toLowerCase();
  if (!s.includes(':') || /[^0-9a-f:.]/.test(s)) return null;
  const tail = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (tail) {
    const v4 = parseV4(tail[1]);
    if (!v4) return null;
    s = s.slice(0, -tail[1].length) + ((v4[0] << 8) | v4[1]).toString(16) + ':' + ((v4[2] << 8) | v4[3]).toString(16);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const groups = (x) => (x === '' ? [] : x.split(':'));
  const head = groups(halves[0]), rest = halves.length === 2 ? groups(halves[1]) : [];
  if (halves.length === 1 && head.length !== 8) return null;
  if (halves.length === 2 && head.length + rest.length > 7) return null;
  const all = halves.length === 2 ? [...head, ...Array(8 - head.length - rest.length).fill('0'), ...rest] : head;
  const bytes = [];
  for (const g of all) { if (!/^[0-9a-f]{1,4}$/.test(g)) return null; const n = parseInt(g, 16); bytes.push(n >> 8, n & 255); }
  return bytes;
}

const isLocalV4 = ([a, b, c]) => a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
  (a === 192 && b === 0 && c === 0) || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19));

// An address (as text, any form) is local, private, link-local, multicast or otherwise not the public internet.
// Anything that cannot be read as an address counts as local (fail closed).
function isLocalAddress(ip) {
  let host = String(ip || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  const v4 = host.includes(':') ? null : parseV4(host);
  if (v4) return isLocalV4(v4);
  const b = parseV6(host);
  if (!b) return true;
  const zeros = (from, to) => b.slice(from, to).every((x) => x === 0);
  if (zeros(0, 15) && (b[15] === 0 || b[15] === 1)) return true; // :: and ::1
  if (zeros(0, 10) && b[10] === 255 && b[11] === 255) return isLocalV4(b.slice(12)); // ::ffff:a.b.c.d (IPv4-mapped)
  if (zeros(0, 12)) return isLocalV4(b.slice(12)); // ::a.b.c.d (IPv4-compatible)
  if (b[0] === 0 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zeros(4, 12)) return isLocalV4(b.slice(12)); // 64:ff9b::/96 NAT64
  if (b[0] === 0x20 && b[1] === 0x02) return isLocalV4(b.slice(2, 6)); // 2002::/16 6to4
  if (b[0] === 0x01 && b[1] === 0 && zeros(2, 8)) return true; // 100::/64 discard
  return (b[0] & 0xfe) === 0xfc || (b[0] === 0xfe && (b[1] & 0xc0) >= 0x80) || b[0] === 0xff; // fc00::/7, fe80::/10 and fec0::/10, ff00::/8
}

// The host of a URL (or the text of a host: brackets, a login in front, a trailing dot and punycode are understood) is
// the local machine or a private network, judged by the name or the address it spells. Names that merely RESOLVE to a
// private address are caught by the request hook (browser-net.js), not here.
function isLocalHost(host) {
  host = String(host || '').trim().toLowerCase();
  if (host.includes('@')) host = host.slice(host.lastIndexOf('@') + 1);
  host = host.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host) return true;
  if (host.includes(':')) return isLocalAddress(host);
  host = domainToASCII(host);
  if (!host) return true;
  if (parseV4(host)) return isLocalAddress(host);
  if (/^(0x[0-9a-f]*|\d+)$/.test(host.split('.').pop())) return true; // looks like an address but is not a valid one
  if (host === 'localhost' || /\.(localhost|local|internal|lan|localdomain|intranet|corp|private|home\.arpa)$/.test(host)) return true;
  return !host.includes('.'); // a bare name such as "intranet" is not on the public web
}

const hostMatches = (host, entries) => entries.some((e) => host === e || host.endsWith('.' + e));

// The state of an address under a project's settings: allow | ask | never | blocked (outside the scope).
// approved: hosts the user allowed "once". about:blank is always fine.
function siteState(settings, url, approved = new Set()) {
  const s = String(url || '');
  if (!s || s === 'about:blank') return { state: 'allow', host: '' };
  let u;
  try { u = new URL(s); } catch { return { state: 'blocked', host: '', reason: 'this is not a valid web address.' }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { state: 'blocked', host: '', reason: `${u.protocol} addresses are not allowed; only http and https pages can be opened.` };
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (hostMatches(host, settings.never)) return { state: 'never', host, reason: `${host} is blocked for this project.` };
  if (isLocalHost(host)) {
    if (!settings.allowLocal) return { state: 'blocked', host, reason: `${host} is a local or private address, which agents may not open unless the user allows it in this project's Browser settings.` };
    return { state: 'allow', host };
  }
  if (hostMatches(host, settings.allow) || approved.has(host)) return { state: 'allow', host };
  return { state: 'ask', host };
}

// ---------- the confirmation gate ----------
// Decides whether an action must be approved by the user before it runs. The submit-control test (info.submit, worked
// out in the page by browser-cdp.js inspect) is the real rule; the keyword and pattern matching below is only a
// heuristic backstop for controls that do not look like submit buttons (a styled link that says "Delete account").
// Do not rely on it alone, and expect both misses and false alarms.
// info: { tag, type, role, text, submit, form } of the target (click, or the focused element for Enter), when known.
// Keys that activate the focused control: Enter and NumpadEnter (a button, or implicit submission of a form) and Space (a button).
const isActivationKey = (key) => { const k = String(key == null ? '' : key); return k === ' ' || /^(enter|numpadenter|space|spacebar)$/i.test(k); };

function gateDecision(tool, args, target, settings) {
  const a = args || {};
  // Dismissing a native dialog never asks: it cancels whatever the page was about to do.
  if (tool === 'handle_dialog' && a.action !== 'accept') return { needs: false };
  if (a.requires_approval === true) return { needs: true, why: a.reason ? `the agent marked this step: ${String(a.reason).slice(0, 300)}` : 'the agent marked this step as needing approval' };
  const picks = tool === 'select_option' || tool === 'fill_form';
  const acting = tool === 'click' || tool === 'click_at' || tool === 'handle_dialog' || (tool === 'press_key' && isActivationKey(a.key)) || picks;
  if (!acting) return { needs: false };
  const info = (target && target.info) || {}, el = (target && target.element) || {};
  // The page could not be asked what this would activate: fail closed.
  if (info.unknown) return { needs: true, why: 'the page could not be checked to see what this would do' };
  if (picks) return info.changeRisk && settings.gateEverySubmit ? { needs: true, why: 'changing a dropdown here runs a script that could submit a form' } : { needs: false };
  // Accepting a native dialog confirms what the page asked ("Delete this author?"), or leaves the page (beforeunload).
  if (tool === 'handle_dialog' && info.dialog === 'beforeunload') return { needs: true, why: 'accepting would leave the page and drop what is on it' };
  if (info.submit && settings.gateEverySubmit) return { needs: true, why: info.formHandler ? 'it is inside a form whose submit handler could send it' : info.posts ? 'its script submits a form' : 'it would submit a form' };
  // What the control says, what it is called (alt, title, its image), its row when it has no name of its own (click_at), and
  // the script of a javascript: link or onclick, which can be named "deleteRow(3)" on an icon-only link.
  const words = [el.name, info.text, info.name, info.label, info.code, el.name || info.text ? '' : info.row, info.dialog === 'confirm' ? 'confirm' : ''].filter(Boolean).join(' ').toLowerCase();
  if (words) {
    for (const k of settings.keywords) {
      const re = new RegExp('(^|[^a-z0-9])' + k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      if (re.test(words)) return { needs: true, why: `its label contains "${k}"` };
    }
    const label = `${el.role || info.role || ''} ${words}`;
    for (const p of settings.patterns) { try { if (new RegExp(p, 'i').test(label)) return { needs: true, why: `it matches the pattern ${p}` }; } catch {} }
  }
  return { needs: false };
}

const clipText = (s, n) => { s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

function gateQuestion(tool, args, target, why, host) {
  const el = target.element || {}, info = target.info || {};
  const name = el.name || info.text || info.label || '';
  const lines = [`Approve this browser action?`, `Action: ${tool}${args && args.key ? ' ' + args.key : ''}${tool === 'handle_dialog' ? ' (' + (args.action || '') + ')' : ''}`];
  if (tool === 'click_at') lines.push(`At: (${Number(args.x)}, ${Number(args.y)}) in the page`);
  if (tool === 'handle_dialog') lines.push(`Dialog: ${info.dialog || 'native'} "${clipText(info.text, 200)}"`);
  else if (el.ref || name || info.label) lines.push(`Target: ${el.role || info.role || 'element'}${name ? ` "${clipText(name, 100)}"` : ''}`);
  lines.push(`Page: ${host || 'unknown'}${target.title ? ' — ' + clipText(target.title, 100) : ''}`, `Why asked: ${why}`);
  const fields = info.form && info.form.fields;
  if (fields && fields.length) {
    lines.push('Values that will be submitted:');
    for (const f of fields.slice(0, 40)) lines.push(`  ${clipText(f.label || f.name || f.type, 60)}: ${f.secret ? MASK : clipText(f.value, 200) || '(empty)'}`);
  }
  return lines.join('\n');
}

// ---------- the policy ----------
// deps: settings(project) → the saved settings of the project; update(project, fn) → saves fn(rawSettings);
// ask(ctx, { question, header, options: [{ label, description }] }) → Promise of the chosen label, or null;
// secrets(project) → { NAME: value } of the secrets agents may use in the project; onAgent(project, { on, paused }).
function createPolicy(deps = {}) {
  const now = deps.now || Date.now;
  const settings = (project) => settingsOf(deps.settings ? deps.settings(project) : null);
  const paused = new Set(), inFlight = new Map(), lastEnd = new Map(), once = new Map(), asking = new Map(), notes = new Map(), timers = new Map();
  const onceKey = (project, host) => project + '\0' + host;
  const approvedHosts = (project) => {
    const out = new Set();
    for (const [k, until] of once) { const [p, h] = k.split('\0'); if (p === project && until > now()) out.add(h); else if (until <= now()) once.delete(k); }
    return out;
  };

  const active = (project) => (inFlight.get(project) || 0) > 0 || (lastEnd.has(project) && now() - lastEnd.get(project) < ACTIVE_MS);
  function publish(project) {
    if (deps.onAgent) { try { deps.onAgent(project, state(project)); } catch {} }
    clearTimeout(timers.get(project));
    if (active(project) && !(inFlight.get(project) > 0)) {
      const t = setTimeout(() => publish(project), ACTIVE_MS + 50);
      if (t.unref) t.unref();
      timers.set(project, t);
    }
  }
  const state = (project) => ({ on: active(project) || paused.has(project), active: active(project), paused: paused.has(project) });

  const sec = (project) => { try { return (deps.secrets && deps.secrets(project)) || {}; } catch { return {}; } };

  function note(project, text) { const l = notes.get(project) || []; l.push(text); notes.set(project, l.slice(-5)); }

  // One card per key; every caller waiting on it can be released at once by cancelAsks (a pause, a revoked token).
  const waiters = new Set();
  async function askOnce(ctx, key, req) {
    let entry = asking.get(key);
    if (!entry) {
      entry = { ctx, p: null };
      entry.p = Promise.resolve(deps.ask ? deps.ask(ctx, req) : null).catch(() => null).finally(() => { if (asking.get(key) === entry) asking.delete(key); });
      asking.set(key, entry);
    }
    return new Promise((resolve) => {
      const w = { ctx, cancel: () => { waiters.delete(w); resolve(null); } };
      waiters.add(w);
      entry.p.then((v) => { waiters.delete(w); resolve(v); });
    });
  }
  // Answers every open question of `match(ctx)` as declined (null), so the calls waiting on them go on to stop, and asks
  // the chat to take the card away (deps.dismiss) where it can. Without this a pending card would hold the project's queue.
  function cancelAsks(match) {
    for (const w of [...waiters]) if (match(w.ctx)) w.cancel();
    for (const [key, entry] of [...asking]) {
      if (!match(entry.ctx)) continue;
      asking.delete(key);
      if (deps.dismiss) { try { deps.dismiss(entry.ctx); } catch {} }
    }
  }

  return {
    settings,
    setPaused(project, on) { on ? paused.add(project) : paused.delete(project); if (on) cancelAsks((c) => c.project === project); publish(project); return state(project); },
    state,
    begin(ctx) { inFlight.set(ctx.project, (inFlight.get(ctx.project) || 0) + 1); publish(ctx.project); },
    end(ctx) { inFlight.set(ctx.project, Math.max(0, (inFlight.get(ctx.project) || 1) - 1)); lastEnd.set(ctx.project, now()); publish(ctx.project); },
    paused: (ctx) => paused.has(ctx.project),
    // At least `delay` ms between the end of one acting call and the start of the next, per project.
    delay(ctx) {
      if (!ctx.act) return 0;
      return lastEnd.has(ctx.project) ? Math.max(0, lastEnd.get(ctx.project) + settings(ctx.project).delay - now()) : 0;
    },

    async checkSite(url, ctx) {
      const st = settings(ctx.project);
      const r = siteState(st, url, approvedHosts(ctx.project));
      if (r.state === 'allow') return { allow: true };
      if (r.state === 'blocked' || r.state === 'never') return { allow: false, reason: r.reason + NO_WORKAROUND };
      const host = r.host;
      const answer = await askOnce(ctx, 'site\0' + ctx.project + '\0' + host, {
        header: 'Browser access',
        question: `Allow ${host}?\nThe agent wants to use the browser on ${safeUrl(url)}.`,
        options: [{ label: 'Once', description: 'For the next half hour' }, { label: 'Always for this project', description: 'Add it to the approved sites' }, { label: 'Never', description: 'Block this site' }]
      });
      if (answer === 'Once') { once.set(onceKey(ctx.project, host), now() + ONCE_MS); return { allow: true }; }
      if (answer === 'Always for this project') {
        if (deps.update) deps.update(ctx.project, (raw) => ({ ...raw, allow: list([...(raw.allow || []), host]), never: list(raw.never).filter((x) => x !== host) }));
        return { allow: true };
      }
      if (answer === 'Never' && deps.update) deps.update(ctx.project, (raw) => ({ ...raw, never: list([...(raw.never || []), host]), allow: list(raw.allow).filter((x) => x !== host) }));
      return { allow: false, reason: (answer === 'Never' ? `the user blocked ${host}.` : `the user did not approve ${host}.`) + NO_WORKAROUND };
    },

    async gate(tool, args, target, ctx) {
      const d = gateDecision(tool, args, target, settings(ctx.project));
      if (!d.needs) return { allow: true };
      let host = ''; try { host = new URL(target.url).host; } catch {}
      const answer = await askOnce(ctx, 'gate\0' + ctx.chatId + '\0' + Math.random(), {
        header: 'Approval needed',
        question: gateQuestion(tool, args, target, d.why, host),
        options: [{ label: 'Approve', description: 'Let the agent do this' }, { label: 'Deny', description: 'Do not do it' }]
      });
      return answer === 'Approve' ? { allow: true, asked: true } : { allow: false, reason: 'the user did not approve this action. It was not performed. Do not retry it or try another way to do the same thing; ask the user how to proceed.' };
    },

    // The value of a project secret that agents may use. Never put it in an error or a log.
    secret(name, ctx) {
      const all = sec(ctx.project);
      if (secretsLib.nameError(name) || !Object.prototype.hasOwnProperty.call(all, name)) throw new Error(`The secret ${String(name).slice(0, 64)} is not available to agents in this project. Ask the user to allow it in Settings → Secrets.`);
      return all[name];
    },

    // Last line of defence: any secret value the agents of this project may use is removed from what goes back.
    redact(text, ctx) {
      let out = String(text);
      for (const v of Object.values(sec(ctx.project))) if (typeof v === 'string' && v.length >= 4 && out.includes(v)) out = out.split(v).join('[secret]');
      return out;
    },

    // A navigation the page makes by itself (a link, a redirect) while the agent is working. Synchronous because the
    // navigation has to be cancelled on the spot; a site that still needs a question is refused and the agent is told.
    guard(project, url) {
      if (!active(project)) return null;
      const r = siteState(settings(project), url, approvedHosts(project));
      if (r.state === 'allow') return null;
      const reason = r.state === 'ask' ? `${r.host} has not been approved for this project` : r.reason;
      note(project, `A navigation to ${safeUrl(url)} was blocked: ${reason}.` + NO_WORKAROUND);
      return { reason };
    },
    // A request a page makes to `host`, which resolves to `addrs` (null: could not be resolved), while the agent is
    // working. Local and private targets are refused unless the project allows them. See browser-net.js for the limits.
    guardAddress(project, host, addrs, failReason) {
      if (!active(project) || settings(project).allowLocal) return null;
      let why = null;
      if (addrs == null) why = `${host} ${failReason || 'could not be checked'}`;
      else if (isLocalHost(host) || addrs.some(isLocalAddress)) why = `${host} is, or points to, a local or private address`;
      if (!why) return null;
      note(project, `A request to ${host} was blocked: ${why}.` + NO_WORKAROUND);
      return { reason: why };
    },
    takeNotes(project) { const l = notes.get(project) || []; notes.delete(project); return l; },
    forgetChat(chatId) { cancelAsks((c) => c.chatId === chatId); },
    cancelAsks,
    approvedHosts
  };
}

module.exports = { createPolicy, settingsOf, siteState, isLocalHost, isLocalAddress, isActivationKey, gateDecision, gateQuestion, DEFAULTS, DEFAULT_KEYWORDS, MASK };
