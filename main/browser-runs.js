// Run tracking for the agent browser. An agent that works through a long list (one co-author row per step) starts a run
// with run_start, marks each step with run_step and closes it with run_end (browser-broker.js tools). This module keeps
// the files; the broker only calls it.
//   <project>/.codeome/jobs/.tasks/<key>/progress.json  what a task card reads (jobs.js taskProgress): one stage, steps done / total
//   <project>/.codeome/jobs/.tasks/<key>/log.txt        the readable action log the card opens (also brief.md and result.md)
//   <project>/.codeome/browser/runs/<key>.jsonl          one JSON line per tool call and run event: the resume log
//   <project>/.codeome/browser/runs/_adhoc.jsonl         calls made outside a run
// The jsonl is the truth: a run is rebuilt from it (after a crash or a restart) and progress.json is derived from it.
// Typed text and values are never written (the broker passes lengths), URLs have no query, and every text goes through
// scrub(text, ctx). A run belongs to one project: every path is built from the project of the caller's token, and a
// chat writes only the run it started (or resumed) itself.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SAFE_KEY = /^[A-Za-z0-9][\w.-]{0,63}$/;
const STEP_STATES = ['done', 'failed', 'skipped'];
const END_STATES = ['done', 'failed', 'stopped'];
const MAX_TOTAL = 100000;

const clip = (s, n) => { s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '') || 'run';
const iso = (t) => new Date(t).toISOString();

// Make the folders below the project, refusing a symlink anywhere on the way.
function safeDir(project, parts) {
  if (typeof project !== 'string' || !path.isAbsolute(project)) throw new Error('Bad project.');
  let dir = project;
  for (const p of parts) {
    dir = path.join(dir, p);
    let st = null;
    try { st = fs.lstatSync(dir); } catch { fs.mkdirSync(dir); st = fs.lstatSync(dir); }
    if (!st.isDirectory()) throw new Error('Not a real folder: ' + path.relative(project, dir));
  }
  return dir;
}

// Append one JSON line; a half line left by a crash is closed first. sync: fsync before returning.
function appendLine(file, obj, sync) {
  const fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW || 0), 0o644);
  try {
    const size = fs.fstatSync(fd).size;
    let lead = '';
    if (size > 0) { const b = Buffer.alloc(1); fs.readSync(fd, b, 0, 1, size - 1); if (b[0] !== 10) lead = '\n'; }
    fs.writeSync(fd, lead + JSON.stringify(obj) + '\n');
    if (sync) fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

function appendText(file, text) {
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW || 0), 0o644);
  try { fs.writeSync(fd, text); } finally { fs.closeSync(fd); }
}

// Write a file whole: temp file, fsync, rename.
function writeAtomic(file, text) {
  const tmp = file + '.tmp.' + crypto.randomBytes(4).toString('hex');
  const fd = fs.openSync(tmp, 'w', 0o644);
  try { fs.writeSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}

// Rebuild a run from its jsonl. Lines that do not parse (a torn last line) are skipped.
function replay(text) {
  let st = null;
  for (const line of String(text).split('\n')) {
    let e; try { e = JSON.parse(line); } catch { continue; }
    if (!e || typeof e !== 'object') continue;
    if (e.tool === 'run_start' && e.ok !== false) {
      if (!st || !e.resumed) st = { title: e.title, total: e.total, steps: new Map(), ended: null, last: null };
      st.title = e.title || st.title; st.total = e.total || st.total; st.ended = null;
    } else if (st && e.tool === 'run_step' && e.ok !== false && Number.isInteger(e.index)) {
      st.steps.set(e.index, { label: e.label, status: e.status });
      st.last = { index: e.index, label: e.label, status: e.status };
    } else if (st && e.tool === 'run_end' && e.ok !== false) st.ended = { status: e.status, summary: e.summary };
  }
  return st;
}

// Where a run stands. Steps can be finished in any order (a retried failed row, a row done by hand), so nothing here is a
// cursor you may assume everything before is done:
//   completed       sorted list of the indices that are done or skipped: the agent must skip every one of them
//   pending         the indices not done (failed ones included), sorted: one page of at most `limit` (default and cap PENDING_MAX),
//                   starting at position `offset` of that list. pending_count has the true number; next_pending_offset is the
//                   offset of the next page, or null when this page reaches the end. pending_count 0 means nothing is left.
//   next_index      the lowest index not done (total + 1 when everything is)
//   last_step       the highest completed index: for information only, do not resume from it
const PENDING_MAX = 200;
function summary(st, { limit, offset } = {}) {
  const lim = Math.min(Math.max(Number.isInteger(+limit) && +limit > 0 ? +limit : PENDING_MAX, 1), PENDING_MAX), off = Math.max(Number.isInteger(+offset) && +offset > 0 ? +offset : 0, 0);
  const ok = [...st.steps].filter(([, s]) => s.status !== 'failed').map(([i]) => i).sort((a, b) => a - b);
  const failed = [...st.steps].filter(([, s]) => s.status === 'failed').map(([i]) => i).sort((a, b) => a - b);
  const done = new Set(ok), pending = [];
  let next = 0, seen = 0;
  for (let i = 1; i <= st.total; i++) if (!done.has(i)) { if (!next) next = i; if (seen >= off && pending.length < lim) pending.push(i); seen++; if (pending.length >= lim && next) break; }
  const pendingCount = st.total - ok.filter((i) => i <= st.total).length;
  const nextOff = off + pending.length < pendingCount ? off + pending.length : null;
  return { title: st.title, total: st.total, completed: ok, completed_count: ok.length, pending, pending_count: pendingCount, pending_offset: off, next_pending_offset: nextOff, last_step: ok.length ? ok[ok.length - 1] : 0, next_index: next || st.total + 1, failed, ended: st.ended ? st.ended.status : null };
}

// deps: scrub(text, ctx) → the text without secret values; now() → ms.
function createRuns(deps = {}) {
  const now = deps.now || Date.now;
  const scrub = (t, ctx) => { try { return deps.scrub ? deps.scrub(String(t), ctx) : String(t); } catch { return String(t); } };
  const active = new Map();   // project \0 chatId → key
  const cache = new Map();    // project \0 key → { st, startedAt }
  const paused = new Set();   // projects whose browser is paused
  const akey = (project, chatId) => project + '\0' + chatId;
  const ckey = (project, key) => project + '\0' + key;

  const runsDir = (project) => safeDir(project, ['.codeome', 'browser', 'runs']);
  const taskDir = (project, key) => safeDir(project, ['.codeome', 'jobs', '.tasks', key]);
  const jsonl = (project, key) => path.join(runsDir(project), key + '.jsonl');

  function load(project, key) {
    const k = ckey(project, key);
    if (cache.has(k)) return cache.get(k);
    let text = '';
    try { text = fs.readFileSync(jsonl(project, key), 'utf8'); } catch { return null; }
    const st = replay(text);
    if (!st) return null;
    const r = { st, startedAt: now() };
    cache.set(k, r);
    return r;
  }

  function label(r, project) {
    const st = r.st;
    const base = st.ended ? (st.ended.status === 'done' ? 'Finished' : st.ended.status === 'stopped' ? 'Stopped' : 'Failed') + (st.last ? ' · ' + st.last.label : '')
      : st.last ? (st.last.status === 'failed' ? 'Failed: ' : st.last.status === 'skipped' ? 'Skipped: ' : '') + st.last.label : 'Starting';
    return clip(paused.has(project) && !st.ended ? 'paused · ' + base : base, 120);
  }

  // progress.json, in the format of codeome-agent's tasks: one stage whose done/total are steps.
  function writeProgress(project, key, r) {
    const st = r.st, s = summary(st), t = now();
    const stage = { id: 'run', label: label(r, project), state: st.ended ? (st.ended.status === 'done' ? 'done' : 'failed') : 'running', kind: 'determinate',
      done: s.completed_count, total: st.total, unit: 'steps', startedAt: iso(r.startedAt), ...(st.ended ? { endedAt: iso(t) } : {}), updatedAt: iso(t) };
    writeAtomic(path.join(taskDir(project, key), 'progress.json'), JSON.stringify({ v: 1, updatedAt: iso(t), stages: [stage] }, null, 2) + '\n');
  }

  const textLine = (e) => {
    const bits = [iso(e.at || now()), e.tool];
    if (e.tool === 'run_step') bits.push(`#${e.index} ${e.status}`, e.label);
    else if (e.tool === 'run_start') bits.push(`${e.title} (${e.total} steps${e.resumed ? ', resumed' : ''})`);
    else if (e.tool === 'run_end') bits.push(e.status, e.summary || '');
    else {
      if (e.host) bits.push(e.host);
      if (e.target) bits.push(e.target);
      bits.push(e.ok === false ? 'FAILED' + (e.error ? ': ' + clip(e.error, 160) : '') : 'ok');
      if (e.step) bits.push(`[step ${e.step}]`);
    }
    return bits.filter((b) => b !== '' && b != null).join('  ') + '\n';
  };

  // One event: the jsonl first (fsync for run events), then the readable log.
  function event(project, key, e, sync) {
    appendLine(jsonl(project, key), e, sync);
    try { appendText(path.join(taskDir(project, key), 'log.txt'), textLine(e)); } catch {}
  }

  const mine = (ctx) => {
    const key = active.get(akey(ctx.project, ctx.chatId));
    const r = key && load(ctx.project, key);
    if (!r) throw new Error('No run is started in this chat. Call run_start first.');
    return { key, r };
  };

  return {
    start(ctx, a) {
      const title = clip(scrub(a.title, ctx), 120);
      if (!title) throw new Error('run_start needs a title.');
      const total = a.total;
      if (!Number.isInteger(total) || total < 1 || total > MAX_TOTAL) throw new Error(`total must be a whole number from 1 to ${MAX_TOTAL}.`);
      let key = a.key;
      if (key !== undefined && key !== null && key !== '') { if (typeof key !== 'string' || !SAFE_KEY.test(key) || key.includes('..')) throw new Error('key must be letters, digits, ".", "_" or "-", at most 64 characters.'); }
      else key = slug(title).slice(0, 50) + '-' + crypto.randomBytes(3).toString('hex');
      const prior = load(ctx.project, key);
      // Any recorded step counts (a run with only failed steps is resumed too: its history must not be reset).
      const resumed = !!prior && prior.st.steps.size > 0;
      const at = now();
      taskDir(ctx.project, key);
      event(ctx.project, key, { at, ts: iso(at), tool: 'run_start', ok: true, key, title, total, resumed }, true);
      cache.delete(ckey(ctx.project, key));
      const run = load(ctx.project, key);
      run.startedAt = at;
      if (typeof a.brief === 'string' && a.brief.trim() && (!resumed || !fs.existsSync(path.join(taskDir(ctx.project, key), 'brief.md')))) writeAtomic(path.join(taskDir(ctx.project, key), 'brief.md'), scrub(a.brief, ctx).slice(0, 20000) + '\n');
      active.set(akey(ctx.project, ctx.chatId), key);
      writeProgress(ctx.project, key, run);
      return { key, title, total, resumed, ...summary(run.st) };
    },

    step(ctx, a) {
      const { key, r } = mine(ctx);
      const total = r.st.total;
      if (!Number.isInteger(a.index) || a.index < 1 || a.index > total) throw new Error(`index must be a whole number from 1 to ${total}.`);
      const status = a.status === undefined || a.status === null || a.status === '' ? 'done' : a.status;
      if (!STEP_STATES.includes(status)) throw new Error('status must be done, failed or skipped.');
      const lab = clip(scrub(a.label, ctx), 120);
      if (!lab) throw new Error('run_step needs a label.');
      const at = now();
      event(ctx.project, key, { at, ts: iso(at), tool: 'run_step', ok: true, index: a.index, label: lab, status }, true);
      r.st.steps.set(a.index, { label: lab, status });
      r.st.last = { index: a.index, label: lab, status };
      writeProgress(ctx.project, key, r);
      return { key, ...summary(r.st) };
    },

    status(ctx, a = {}) {
      const key = a.key || active.get(akey(ctx.project, ctx.chatId));
      if (!key || typeof key !== 'string' || !SAFE_KEY.test(key) || key.includes('..')) throw new Error('No run in this chat. Give the key of a run, or call run_start.');
      const r = load(ctx.project, key);
      if (!r) throw new Error('No run with the key ' + key + ' in this project.');
      return { key, paused: paused.has(ctx.project), ...summary(r.st, { limit: a.limit, offset: a.offset }) };
    },

    end(ctx, a) {
      const { key, r } = mine(ctx);
      const status = a.status === undefined || a.status === null || a.status === '' ? 'done' : a.status;
      if (!END_STATES.includes(status)) throw new Error('status must be done, failed or stopped.');
      const text = scrub(a.summary == null ? '' : a.summary, ctx).slice(0, 20000);
      const at = now();
      event(ctx.project, key, { at, ts: iso(at), tool: 'run_end', ok: true, status, summary: clip(text, 500) }, true);
      r.st.ended = { status, summary: clip(text, 500) };
      if (text.trim()) writeAtomic(path.join(taskDir(ctx.project, key), 'result.md'), text + '\n');
      writeProgress(ctx.project, key, r);
      active.delete(akey(ctx.project, ctx.chatId));
      return { key, status, ...summary(r.st) };
    },

    // Every broker log entry: { at, project, chatId, tool, args, ok, error, ms, host, target }. The run events written above
    // are not repeated here; a failed run_* call is.
    logCall(entry) {
      try {
        if (!entry || typeof entry.project !== 'string' || typeof entry.tool !== 'string') return;
        if (entry.tool.startsWith('run_') && entry.ok) return;
        const k = active.get(akey(entry.project, entry.chatId));
        const r = k && load(entry.project, k);
        const e = { at: entry.at, ts: iso(entry.at || now()), tool: entry.tool, host: entry.host || '', target: clip(scrub(entry.target || '', entry), 160), ok: !!entry.ok,
          outcome: entry.ok ? 'ok' : 'error', ...(entry.error ? { error: clip(entry.error, 300) } : {}), ...(entry.ms != null ? { ms: entry.ms } : {}),
          ...(r ? { step: summary(r.st).next_index } : {}), ...(entry.args && Object.keys(entry.args).length ? { args: entry.args } : {}) };
        if (r) event(entry.project, k, e, false);
        else appendLine(path.join(runsDir(entry.project), '_adhoc.jsonl'), e, false);
      } catch {}
    },

    // The browser of a project is paused or taken up again: its running cards say so.
    setPaused(project, on) {
      on = !!on;
      if (paused.has(project) === on) return;
      on ? paused.add(project) : paused.delete(project);
      for (const [a, key] of active) {
        if (a.split('\0')[0] !== project) continue;
        const r = load(project, key);
        if (r) { try { writeProgress(project, key, r); } catch {} }
      }
    },

    forgetChat(chatId) { for (const a of [...active.keys()]) if (a.split('\0')[1] === chatId) active.delete(a); }
  };
}

module.exports = { createRuns, replay, summary, SAFE_KEY };
