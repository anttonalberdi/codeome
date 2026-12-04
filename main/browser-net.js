// Network-level enforcement for the pages of the agent browser, installed on the browser session by browser.js
// (webRequest.onBeforeRequest / onResponseStarted). It sees every request of every frame, popup and form submission:
//   - while the agent is working, a main-frame or subframe navigation to a site the project has not approved is cancelled
//     (the same rule as the navigation guard, now also for subframes and form posts);
//   - a request to a name or address that is local or private, as a name OR as the addresses it resolves to, is cancelled
//     unless the project allows local addresses (so a public name pointing at 127.0.0.1 or 169.254.169.254 gets nowhere).
// Honest limit: the address we resolve here and the address Chromium connects to are two separate lookups. A host that
// answers differently the second time (DNS rebinding) can slip past onBeforeRequest. Electron 44 has no hook to pin the
// result of Chromium's resolver (no setResolveHostFunction), so the race is narrowed (short cache, same OS resolver)
// and then detected: onResponseStarted carries the IP Chromium really connected to, and a local one stops the page
// and is reported. That cannot undo a request that was already sent (a blind GET or POST).
const dns = require('dns');
const { isLocalHost, isLocalAddress } = require('./browser-policy');
const { safeUrl } = require('./browser-url');

const FRAMES = new Set(['mainFrame', 'subFrame']);
const WEB = /^(https?|wss?):$/;

const defaultLookup = (host) => dns.promises.lookup(host, { all: true, verbatim: true }).then((r) => r.map((x) => x.address));

// lookup(host) → Promise of the addresses; answers are cached for ttl ms.
function createResolver({ lookup = defaultLookup, ttl = 10000, now = Date.now } = {}) {
  const cache = new Map();
  return async function resolve(host) {
    const hit = cache.get(host);
    if (hit && hit.until > now()) return hit.addrs;
    const addrs = await lookup(host);
    cache.set(host, { until: now() + ttl, addrs });
    if (cache.size > 500) cache.delete(cache.keys().next().value);
    return addrs;
  };
}

// guard(project, url) → null or { reason } (browser-policy guard); guardAddress(project, host, addrs) → null or { reason }.
// projectOf(webContentsId) → the project of the page, or '' when it is not one of ours.
function createRequestGuard({ resolver, guard, guardAddress, projectOf }) {
  return async function verdict(details) {
    const project = projectOf(details.webContentsId);
    if (!project) return null;
    let u;
    try { u = new URL(details.url); } catch { return null; }
    const frame = FRAMES.has(details.resourceType);
    if (frame && guard) { const r = guard(project, details.url); if (r) return r; }
    if (!WEB.test(u.protocol) || !guardAddress) return null;
    const host = u.hostname.replace(/^\[|\]$/g, '');
    let addrs = [];
    if (!isLocalHost(host)) {
      try { addrs = await resolver(host); } catch { return guardAddress(project, host, null, 'could not be resolved'); }
    }
    return guardAddress(project, host, addrs);
  };
}

// The address Chromium connected to (onResponseStarted): a local one → { reason }.
function checkConnected(details, { projectOf, guardAddress }) {
  const project = projectOf(details.webContentsId);
  if (!project || !details.ip || !guardAddress) return null;
  const host = (() => { try { return new URL(details.url).hostname; } catch { return ''; } })();
  return isLocalAddress(details.ip) ? guardAddress(project, host || safeUrl(details.url), [details.ip]) : null;
}

module.exports = { createResolver, createRequestGuard, checkConnected, FRAMES };
