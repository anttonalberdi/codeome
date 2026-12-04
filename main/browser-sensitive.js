// One classifier for "this form field holds something sensitive", used for the outline, the page text, the approval
// card and screenshots (the last two run it inside the page: pageSource() is the same rules as JavaScript text, kept
// in step with classify() by a test). A field is sensitive when
//   hard: it is type=password, or its autocomplete says one-time-code, cc-* , current-password or new-password
//   soft: its name, id, aria-label, placeholder or label says token / secret / api key / otp / 2fa / passcode / pin /
//         ssn / card / cvv / iban, or its value looks like a token (24+ characters of [A-Za-z0-9_-.+/=], no spaces)
// Fields the agent filled in itself stay visible to it unless they are hard or were filled from a project secret.
// Limit: this is a heuristic. A secret in a field with an innocent name and a short value is not recognised.
const NAME_SOURCE = 'token|secret|api[-_ ]?key|otp|2fa|passcode|passw(?:or)?d|cvv|cvc|iban|ssn|card|(?:^|[^a-z])pin(?:[^a-z]|$)';
const AUTOCOMPLETE_SOURCE = '(?:^|\\s)(?:one-time-code|cc-[a-z-]+|current-password|new-password)(?:\\s|$)';
const TOKEN_SOURCE = '^[A-Za-z0-9_\\-.+/=]{24,}$';
const NAME_RE = new RegExp(NAME_SOURCE, 'i'), AC_RE = new RegExp(AUTOCOMPLETE_SOURCE, 'i'), TOKEN_RE = new RegExp(TOKEN_SOURCE);
const NO_VALUE_CHECK = /^(submit|button|reset|image|checkbox|radio|hidden|file)$/;
const LABEL = '(sensitive, value hidden)';

// f: { type, autocomplete, name, id, ariaLabel, placeholder, label, value }. → { sensitive, hard }
function classify(f, { agentFilled = false } = {}) {
  const type = String(f.type || '').toLowerCase();
  if (type === 'password' || AC_RE.test(String(f.autocomplete || ''))) return { sensitive: true, hard: true };
  if (agentFilled) return { sensitive: false, hard: false };
  const names = [f.name, f.id, f.ariaLabel, f.placeholder, f.label].map((x) => String(x || '')).join(' ');
  if (NAME_RE.test(names)) return { sensitive: true, hard: false };
  const v = f.value;
  if (typeof v === 'string' && !NO_VALUE_CHECK.test(type) && TOKEN_RE.test(v)) return { sensitive: true, hard: false };
  return { sensitive: false, hard: false };
}

// JavaScript text of `function __codeomeSensitive(el)`: true when the form field element `el` is sensitive.
function pageSource() {
  return `function __codeomeSensitive(el) {
    var NAME = new RegExp(${JSON.stringify(NAME_SOURCE)}, 'i'), AC = new RegExp(${JSON.stringify(AUTOCOMPLETE_SOURCE)}, 'i'), TOKEN = new RegExp(${JSON.stringify(TOKEN_SOURCE)});
    var g = function (n) { try { return String((el.getAttribute && el.getAttribute(n)) || ''); } catch (e) { return ''; } };
    var t = String(el.type || g('type')).toLowerCase();
    if (t === 'password' || AC.test(g('autocomplete'))) return true;
    var lab = ''; try { var l = el.labels && el.labels[0]; if (l) lab = l.textContent || ''; } catch (e) {}
    if (NAME.test([g('name'), el.id || '', g('aria-label'), g('placeholder'), lab].join(' '))) return true;
    var v = el.value;
    return typeof v === 'string' && !${NO_VALUE_CHECK}.test(t) && TOKEN.test(v);
  }`;
}

module.exports = { classify, pageSource, LABEL, NAME_RE };
