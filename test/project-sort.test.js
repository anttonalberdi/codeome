const test = require('node:test');
const assert = require('node:assert/strict');
const { sortByActivity } = require('../renderer/js/project-sort');

test('activity tiers are stable and missing signals are idle', () => {
  const dirs = ['idle', 'working', 'unread', 'waiting', 'jobs', 'subagents', 'codex', 'unread2', 'missing'];
  const signals = { working: { working: 1 }, unread: { unread: 1, working: 1 }, waiting: { waiting: 1, unread: 1 }, jobs: { jobs: 1 }, subagents: { subagents: 1 }, codex: { codex: 1 }, unread2: { unread: 1 } };
  assert.deepEqual(sortByActivity(dirs, (dir) => signals[dir]), ['waiting', 'unread', 'unread2', 'working', 'jobs', 'subagents', 'codex', 'idle', 'missing']);
  assert.deepEqual(dirs, ['idle', 'working', 'unread', 'waiting', 'jobs', 'subagents', 'codex', 'unread2', 'missing']);
});
