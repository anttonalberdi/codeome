const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRuns } = require('../main/browser-runs');
const { createBroker } = require('../main/browser-broker');
const { createPolicy } = require('../main/browser-policy');
const { readProgressFile, tasks } = require('../main/jobs');

const SECRET = 'sEcr3t-run-value';
const proj = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'codeome-runs-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const lines = (f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const runFile = (p, k) => path.join(p, '.codeome', 'browser', 'runs', k + '.jsonl');
const taskFile = (p, k, f) => path.join(p, '.codeome', 'jobs', '.tasks', k, f);

function setup(t, over = {}) {
  const project = proj(t), sess = { resolveRef: (ref) => ({ ref, role: 'textbox', name: 'Name' }), type: async () => ({}), click: async () => ({}), snapshot: async () => '' };
  const host = { tabs: async () => [], open: async (p, url) => ({ pageId: 'p1', url }), navigate: async (p, url) => ({ url }), close: async () => {}, url: async () => 'https://a.test/', session: async () => sess };
  const policy = createPolicy({ settings: () => ({ allow: ['a.test'], delay: 0 }), secrets: () => ({ PW: SECRET }) });
  const runs = createRuns({ scrub: (x, ctx) => policy.redact(x, ctx) });
  const broker = createBroker({ host, policy, runs, log: (e) => runs.logCall(e) });
  const token = broker.register('chat1', project);
  const call = (tool, args) => broker.call({ token, project, tool, args });
  const text = (r) => r.ok ? JSON.parse(r.content[0].text) : r;
  return { project, runs, broker, call, text, policy, ...over };
}

test('lifecycle: start, steps, status, end write progress.json, log, brief and result', async (t) => {
  const { project, call, text } = setup(t);
  const s = text(await call('run_start', { key: 'coauthors', title: 'Add co-authors', total: 3, brief: 'Enter 3 rows' }));
  assert.deepStrictEqual([s.key, s.resumed, s.completed, s.next_index], ['coauthors', false, [], 1]);
  await call('navigate', { url: 'https://a.test/form?token=abc#x' });
  await call('type', { ref: 'e1', text: 'Jane Doe' });
  const st = text(await call('run_step', { index: 1, label: 'Adding Jane Doe' }));
  assert.deepStrictEqual([st.completed, st.next_index], [[1], 2]);
  assert.deepStrictEqual(text(await call('run_status', {})).completed, [1]);
  text(await call('run_step', { index: 2, label: 'Adding John Roe', status: 'skipped' }));
  const p = readProgressFile(taskFile(project, 'coauthors', 'progress.json'));
  assert.ok(p, 'progress.json passes the jobs.js validation');
  assert.deepStrictEqual([p.stages.length, p.stages[0].state, p.stages[0].done, p.stages[0].total, p.stages[0].unit, p.stages[0].label], [1, 'running', 2, 3, 'steps', 'Skipped: Adding John Roe']);
  assert.ok(tasks.progress(project, ['coauthors']).coauthors, 'the task card reads it');
  text(await call('run_step', { index: 3, label: 'Adding Ann Lee' }));
  text(await call('run_end', { summary: 'All three added.', status: 'done' }));
  const end = readProgressFile(taskFile(project, 'coauthors', 'progress.json')).stages[0];
  assert.deepStrictEqual([end.state, end.done, !!end.endedAt], ['done', 3, true]);
  assert.match(fs.readFileSync(taskFile(project, 'coauthors', 'brief.md'), 'utf8'), /Enter 3 rows/);
  assert.match(fs.readFileSync(taskFile(project, 'coauthors', 'result.md'), 'utf8'), /All three added/);
  const log = fs.readFileSync(taskFile(project, 'coauthors', 'log.txt'), 'utf8');
  assert.match(log, /navigate .*a\.test .*https:\/\/a\.test\/form/);
  assert.match(log, /run_step .*#1 done .*Adding Jane Doe/);
  assert.deepStrictEqual(tasks.read(project, 'coauthors').result.trim(), 'All three added.');
});

test('a default key is made from the title; bad keys and totals are refused', async (t) => {
  const { call, text } = setup(t);
  assert.match(text(await call('run_start', { title: 'Fill the form!', total: 2 })).key, /^fill-the-form-[0-9a-f]{6}$/);
  for (const key of ['../x', 'a/b', '.hid', 'x'.repeat(65)]) assert.strictEqual((await call('run_start', { key, title: 't', total: 2 })).ok, false, key);
  assert.strictEqual((await call('run_start', { title: 't', total: 0 })).ok, false);
  assert.strictEqual((await call('run_step', { index: 1, label: 'x' })).ok, true, 'the first run of the chat is still active');
  assert.strictEqual((await call('run_step', { index: 3, label: 'x' })).ok, false);
});

test('run_step without a run is refused, and a failed step is retried on resume', async (t) => {
  const { project, call, text } = setup(t);
  assert.match((await call('run_step', { index: 1, label: 'x' })).error, /run_start/);
  text(await call('run_start', { key: 'r1', title: 'T', total: 4 }));
  text(await call('run_step', { index: 1, label: 'a' }));
  text(await call('run_step', { index: 2, label: 'b', status: 'failed' }));
  text(await call('run_step', { index: 3, label: 'c' }));
  const s = text(await call('run_status', {}));
  assert.deepStrictEqual([s.completed, s.pending, s.last_step, s.next_index, s.failed], [[1, 3], [2, 4], 3, 2, [2]]);
  assert.match(readProgressFile(taskFile(project, 'r1', 'progress.json')).stages[0].label, /^c$/);
});

test('resume after a crash: a fresh Runs reads the jsonl and reports next_index', async (t) => {
  const a = setup(t);
  a.text(await a.call('run_start', { key: 'big', title: 'Big job', total: 68 }));
  for (let i = 1; i <= 14; i++) a.text(await a.call('run_step', { index: i, label: 'Adding person ' + i }));
  // Simulated crash: a half-written last line, then a new process (new Runs, new broker) over the same project.
  fs.appendFileSync(runFile(a.project, 'big'), '{"tool":"run_step","ok":true,"index":15,"la');
  const runs = createRuns({});
  const broker = createBroker({ host: { session: async () => ({}) }, policy: createPolicy({ settings: () => ({ delay: 0 }) }), runs });
  const token = broker.register('chat-new', a.project);
  const call = (tool, args) => broker.call({ token, project: a.project, tool, args });
  assert.strictEqual((await call('run_step', { index: 15, label: 'x' })).ok, false, 'a new chat has no run of its own until it starts or resumes one');
  const st = JSON.parse((await call('run_status', { key: 'big' })).content[0].text);
  assert.deepStrictEqual([st.completed_count, st.completed.length, st.last_step, st.next_index], [14, 14, 14, 15]);
  const r = JSON.parse((await call('run_start', { key: 'big', title: 'Big job', total: 68 })).content[0].text);
  assert.deepStrictEqual([r.resumed, r.completed_count, r.last_step, r.next_index], [true, 14, 14, 15]);
  assert.strictEqual(JSON.parse((await call('run_step', { index: 15, label: 'Adding person 15' })).content[0].text).next_index, 16);
  const raw = fs.readFileSync(runFile(a.project, 'big'), 'utf8').split('\n').filter(Boolean);
  assert.strictEqual(raw.filter((l) => { try { JSON.parse(l); return false; } catch { return true; } }).length, 1, 'only the torn line is unreadable; it is closed, not merged into the next');
  const p = readProgressFile(taskFile(a.project, 'big', 'progress.json')).stages[0];
  assert.deepStrictEqual([p.done, p.total, p.label], [15, 68, 'Adding person 15']);
});

test('the log holds no typed text, no secret values, and no query strings', async (t) => {
  const { project, call, text } = setup(t);
  text(await call('run_start', { key: 'priv', title: 'Private', total: 1 }));
  await call('navigate', { url: 'https://a.test/p?token=TOPSECRETQUERY&x=1' });
  await call('type', { ref: 'e1', text: 'Jane Doe typed text' });
  await call('type', { ref: 'e1', secret: 'PW' });
  await call('type', { ref: 'e1', text: 'oops ' + SECRET });
  await call('click', { ref: 'e1' });
  await call('find', { query: 'Jane Doe' });
  text(await call('run_step', { index: 1, label: 'Entered ' + SECRET }));
  const files = [runFile(project, 'priv'), taskFile(project, 'priv', 'log.txt'), taskFile(project, 'priv', 'progress.json')];
  for (const f of files) {
    const body = fs.readFileSync(f, 'utf8');
    for (const bad of ['Jane Doe', 'TOPSECRETQUERY', SECRET, 'x=1']) assert.ok(!body.includes(bad), `${path.basename(f)} must not contain ${bad}`);
  }
  const typed = lines(runFile(project, 'priv')).filter((e) => e.tool === 'type');
  assert.strictEqual(typed[0].args.text, '<19 chars>');
  assert.strictEqual(typed[1].args.secret, 'PW');
});

test('calls outside a run go to _adhoc.jsonl, with host and outcome', async (t) => {
  const { project, call } = setup(t);
  await call('navigate', { url: 'https://a.test/x?y=1' });
  await call('navigate', { url: 'https://blocked.invalid/' });
  const l = lines(runFile(project, '_adhoc'));
  assert.deepStrictEqual([l[0].tool, l[0].host, l[0].outcome, l[0].args.url], ['navigate', 'a.test', 'ok', 'https://a.test/x']);
  assert.strictEqual(l[1].outcome, 'error');
  assert.ok(!fs.existsSync(path.join(project, '.codeome', 'jobs', '.tasks')));
});

test('isolation: a chat writes only into its own project, and cannot name another project or path', async (t) => {
  const a = setup(t), b = setup(t);
  const runs = createRuns({});
  const broker = createBroker({ host: a.broker.host || { session: async () => ({}) }, policy: createPolicy({ settings: () => ({ delay: 0 }) }), runs });
  const ta = broker.register('ca', a.project), tb = broker.register('cb', b.project);
  const call = (token, project, tool, args) => broker.call({ token, project, tool, args });
  assert.strictEqual((await call(ta, b.project, 'run_start', { key: 'x', title: 't', total: 1 })).ok, false, 'token of A with the project of B');
  assert.ok((await call(ta, a.project, 'run_start', { key: 'shared', title: 'A', total: 2 })).ok);
  assert.ok((await call(ta, a.project, 'run_step', { index: 1, label: 'a' })).ok);
  assert.strictEqual((await call(tb, b.project, 'run_status', { key: 'shared' })).ok, false, 'B cannot see A\'s run');
  assert.strictEqual((await call(tb, b.project, 'run_step', { index: 1, label: 'b' })).ok, false, 'B has no run of its own');
  assert.ok(!fs.existsSync(path.join(b.project, '.codeome', 'browser', 'runs', 'shared.jsonl')));
  assert.strictEqual((await call(tb, b.project, 'run_status', { key: '../../etc/x' })).ok, false);
  assert.ok(fs.existsSync(runFile(a.project, 'shared')));
});

test('a symlinked .codeome folder is refused', async (t) => {
  const { project, call } = setup(t);
  const elsewhere = proj(t);
  fs.symlinkSync(elsewhere, path.join(project, '.codeome'));
  assert.strictEqual((await call('run_start', { key: 'k', title: 't', total: 1 })).ok, false);
  assert.deepStrictEqual(fs.readdirSync(elsewhere), []);
});

test('a paused browser shows as paused on the card, and clears when resumed', async (t) => {
  const { project, call, text, runs } = setup(t);
  text(await call('run_start', { key: 'p', title: 'T', total: 3 }));
  text(await call('run_step', { index: 1, label: 'Adding Jane' }));
  runs.setPaused(project, true);
  assert.strictEqual(readProgressFile(taskFile(project, 'p', 'progress.json')).stages[0].label, 'paused · Adding Jane');
  runs.setPaused(project, false);
  assert.strictEqual(readProgressFile(taskFile(project, 'p', 'progress.json')).stages[0].label, 'Adding Jane');
});

test('a run ended as failed gives a failed stage; the run can be resumed afterwards', async (t) => {
  const { project, call, text } = setup(t);
  text(await call('run_start', { key: 'f', title: 'T', total: 2 }));
  text(await call('run_step', { index: 1, label: 'one' }));
  text(await call('run_end', { summary: 'Stopped by a login wall.', status: 'failed' }));
  assert.strictEqual(readProgressFile(taskFile(project, 'f', 'progress.json')).stages[0].state, 'failed');
  const r = text(await call('run_start', { key: 'f', title: 'T', total: 2 }));
  assert.deepStrictEqual([r.resumed, r.next_index, r.ended], [true, 2, null]);
  assert.strictEqual(readProgressFile(taskFile(project, 'f', 'progress.json')).stages[0].state, 'running');
});

test('out-of-order success: next_index is the lowest not done, completed and pending are explicit', async (t) => {
  const { call, text } = setup(t);
  text(await call('run_start', { key: 'ooo', title: 'T', total: 6 }));
  text(await call('run_step', { index: 5, label: 'five' }));
  text(await call('run_step', { index: 2, label: 'two', status: 'skipped' }));
  const s = text(await call('run_status', {}));
  assert.deepStrictEqual([s.completed, s.pending, s.pending_count, s.next_index, s.last_step], [[2, 5], [1, 3, 4, 6], 4, 1, 5]);
  for (const i of [1, 3, 4, 6]) text(await call('run_step', { index: i, label: 'x' }));
  const all = text(await call('run_status', {}));
  assert.deepStrictEqual([all.completed, all.pending, all.next_index], [[1, 2, 3, 4, 5, 6], [], 7]);
});

test('a resumed run with only failed steps keeps its history', async (t) => {
  const { call, text } = setup(t);
  text(await call('run_start', { key: 'onlyfail', title: 'T', total: 3 }));
  text(await call('run_step', { index: 1, label: 'a', status: 'failed' }));
  const r = text(await call('run_start', { key: 'onlyfail', title: 'T', total: 3 }));
  assert.strictEqual(r.resumed, true);
  assert.deepStrictEqual([r.failed, r.next_index, r.pending], [[1], 1, [1, 2, 3]]);
  // and a rebuild from the file (a restart) agrees: the failure is still there
  const st = text(await call('run_status', { key: 'onlyfail' }));
  assert.deepStrictEqual(st.failed, [1]);
});

test('replay: a second run_start flagged resumed keeps failed-only history', () => {
  const { replay, summary } = require('../main/browser-runs');
  const lines = [{ tool: 'run_start', ok: true, title: 'T', total: 3, resumed: false }, { tool: 'run_step', ok: true, index: 1, label: 'a', status: 'failed' }, { tool: 'run_start', ok: true, title: 'T', total: 3, resumed: true }].map((e) => JSON.stringify(e)).join('\n');
  assert.deepStrictEqual(summary(replay(lines)).failed, [1]);
});

test('run_status pages the pending list: offset and limit, next_pending_offset, pending_count is the truth', async (t) => {
  const { call, text } = setup(t);
  text(await call('run_start', { key: 'many', title: 'Many', total: 450 }));
  for (let i = 1; i <= 10; i++) text(await call('run_step', { index: i, label: 'r' + i }));
  const p1 = text(await call('run_status', {}));
  assert.deepStrictEqual([p1.pending.length, p1.pending[0], p1.pending_count, p1.pending_offset, p1.next_pending_offset], [200, 11, 440, 0, 200]);
  const p2 = text(await call('run_status', { offset: p1.next_pending_offset }));
  assert.deepStrictEqual([p2.pending.length, p2.pending[0], p2.next_pending_offset], [200, 211, 400]);
  const p3 = text(await call('run_status', { offset: 400, limit: 100 }));
  assert.deepStrictEqual([p3.pending.length, p3.pending[0], p3.pending[39], p3.next_pending_offset], [40, 411, 450, null]);
  assert.strictEqual(text(await call('run_status', { limit: 5 })).pending.length, 5);
  assert.match((await call('run_status', {})).content ? 'ok' : '', /ok/);
  assert.match(require('../main/browser-broker').tools.run_status.description, /pending_count 0/);
});
