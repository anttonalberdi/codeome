const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseProgress } = require('../main/clone');

test('parses each percentage phase', () => {
  for (const phase of ['Counting objects', 'Compressing objects', 'Receiving objects', 'Resolving deltas', 'Updating files']) {
    assert.deepEqual(parseProgress(`${phase}:  42% (21/50)`), { phase, percent: 42, detail: '' });
  }
});

test('parses the last progress line, remote prefixes and throughput', () => {
  assert.deepEqual(parseProgress('remote: Counting objects: 10% (1/10)\rReceiving objects: 42% (21/50), 1.2 MiB | 800 KiB/s\rnoise'),
    { phase: 'Receiving objects', percent: 42, detail: '1.2 MiB | 800 KiB/s' });
  assert.deepEqual(parseProgress('remote: Compressing objects: 100% (5/5)'), { phase: 'Compressing objects', percent: 100, detail: '' });
});

test('parses progress without a percentage and ignores garbage', () => {
  assert.deepEqual(parseProgress('remote: Enumerating objects: 12, done.'), { phase: 'Enumerating objects', percent: null, detail: '12, done.' });
  assert.deepEqual(parseProgress("Cloning into '/tmp/repo'..."), { phase: 'Cloning into', percent: null, detail: "'/tmp/repo'..." });
  assert.equal(parseProgress('fatal: something failed'), null);
});

const { EventEmitter } = require('node:events');
const { createCloneManager } = require('../main/clone');
function fixture({ existing = false, spawnThrows = false } = {}) {
  const removed = [], events = [];
  const proc = new EventEmitter();
  proc.stdout = { resume() {} }; proc.stderr = new EventEmitter(); proc.kill = () => { proc.killed = true; };
  let timeout;
  const fs = { mkdirSync(dir, opts) { if (!opts && existing) { const e = new Error('exists'); e.code = 'EEXIST'; throw e; } }, rmSync(dir) { removed.push(dir); } };
  const manager = createCloneManager({ fs, spawn() { if (spawnThrows) throw new Error('spawn failed'); return proc; }, executable: () => 'git', send: (channel, payload) => events.push({ channel, ...payload }), setTimer: (fn) => { timeout = fn; return 1; }, clearTimer() {} });
  return { manager, proc, removed, events, timeout: () => timeout(), start: () => manager.start({ url: 'https://example.com/repo', base: '/tmp', dir: '/tmp/repo' }) };
}
test('existing targets and duplicate clones are never removed', () => {
  const existing = fixture({ existing: true }); assert.match(existing.start().error, /already exists/); existing.manager.stopAll(); assert.deepEqual(existing.removed, []);
  const f = fixture(); assert.deepEqual(f.start(), { dir: '/tmp/repo' }); assert.match(f.start().error, /already exists/); assert.deepEqual(f.removed, []);
});
test('cancel and failure remove created targets', () => {
  for (const cancel of [true, false]) {
    const f = fixture(); f.start();
    if (cancel) f.manager.cancel('/tmp/repo'); else f.proc.stderr.emit('data', 'fatal: failed\n');
    f.proc.emit('close', 1);
    assert.deepEqual(f.removed, ['/tmp/repo']); assert.equal(f.events.at(-1).error, cancel ? 'Cancelled' : 'fatal: failed'); assert.deepEqual(f.manager.list(), []);
  }
});
test('timeout and spawn errors finish and clean up', () => {
  const f = fixture(); f.start(); f.timeout(); f.proc.emit('close', null);
  assert.equal(f.events.at(-1).error, 'Clone timed out after 10 minutes'); assert.deepEqual(f.removed, ['/tmp/repo']);
  const g = fixture(); g.start(); g.proc.emit('error', new Error('spawn failed'));
  assert.equal(g.events.at(-1).error, 'spawn failed'); assert.deepEqual(g.manager.list(), []); assert.deepEqual(g.removed, ['/tmp/repo']);
  const h = fixture({ spawnThrows: true }); h.start(); assert.equal(h.events.at(-1).error, 'spawn failed'); assert.deepEqual(h.removed, ['/tmp/repo']);
});
