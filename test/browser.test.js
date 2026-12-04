const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { normalizeUrl, downloadPath, PARTITION } = require('../main/browser');

test('normalizeUrl: addresses, bare hosts and searches', () => {
  assert.strictEqual(normalizeUrl('https://example.org/a?b=1'), 'https://example.org/a?b=1');
  assert.strictEqual(normalizeUrl('http://example.org'), 'http://example.org/');
  assert.strictEqual(normalizeUrl('example.org/path'), 'https://example.org/path');
  assert.strictEqual(normalizeUrl('localhost:3000'), 'https://localhost:3000');
  assert.strictEqual(normalizeUrl(''), 'about:blank');
  assert.strictEqual(normalizeUrl('two words'), 'https://duckduckgo.com/?q=two%20words');
});

test('normalizeUrl: only web pages open', () => {
  assert.throws(() => normalizeUrl('file:///etc/passwd'), /http and https/);
  assert.throws(() => normalizeUrl('javascript:alert(1)'), /http and https/);
  assert.throws(() => normalizeUrl('chrome://settings'), /http and https/);
});

test('downloadPath: stays in the folder and never overwrites', () => {
  const dir = path.join('/p', 'dl'), taken = new Set([path.join(dir, 'a.csv'), path.join(dir, 'a (1).csv')]);
  const ex = (p) => taken.has(p);
  assert.strictEqual(downloadPath(dir, 'b.csv', ex), path.join(dir, 'b.csv'));
  assert.strictEqual(downloadPath(dir, 'a.csv', ex), path.join(dir, 'a (2).csv'));
  assert.strictEqual(downloadPath(dir, '../../etc/passwd', ex), path.join(dir, 'passwd'));
  assert.strictEqual(downloadPath(dir, '', ex), path.join(dir, 'download'));
});

test('the profile is its own persistent partition', () => assert.strictEqual(PARTITION, 'persist:browser'));
