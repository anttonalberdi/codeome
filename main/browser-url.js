// The one place that decides how a web address is shown to an agent, a log or an approval card. Queries and fragments
// are dropped (they carry tokens and personal data), so is any login in front of the host, and a path segment that
// looks like a token (24 or more letters, digits, "_" or "-") becomes "…". Use safeUrl() for every address that leaves
// the main process; scrubUrls() does the same for addresses inside free text (page titles, error messages, outlines).
const TOKENISH = /^[A-Za-z0-9_-]{24,}$/;

function safeUrl(url) {
  const s = String(url == null ? '' : url).trim();
  if (s === 'about:blank') return s;
  let u;
  try { u = new URL(s); } catch { return s.split(/[?#]/)[0].replace(/\/\/[^/]*@/, '//').slice(0, 200); }
  if (!/^(https?|wss?):$/.test(u.protocol)) return u.protocol + '…';
  const path = u.pathname.split('/').map((seg) => { const p = seg.split(';')[0]; return TOKENISH.test(p) ? '…' : p; }).join('/');
  const out = u.protocol + '//' + u.host + path;
  return out.length > 300 ? out.slice(0, 299) + '…' : out;
}

const scrubUrls = (text) => String(text == null ? '' : text).replace(/\b(?:https?|wss?):\/\/[^\s"'<>)\]]+/gi, (m) => safeUrl(m));

module.exports = { safeUrl, scrubUrls };
