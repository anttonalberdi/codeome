const test = require('node:test');
const assert = require('node:assert');
const net = require('net');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'main', 'browser-mcp.js');

function fakeBroker() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-test-'));
  const addr = process.platform === 'win32' ? '\\\\.\\pipe\\mcp-test-' + process.pid : path.join(dir, 's');
  const seen = [];
  const server = net.createServer((s) => {
    let buf = '';
    s.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const req = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); seen.push(req);
        let res;
        if (req.token !== 'tok') res = { ok: false, error: 'Not authorized.' };
        else if (req.op === 'list') res = { ok: true, tools: [{ name: 'tabs_list', description: 'List', inputSchema: { type: 'object', properties: {} } }] };
        else if (req.tool === 'boom') res = { ok: false, error: 'No page.' };
        else res = { ok: true, content: [{ type: 'text', text: 'ran ' + req.tool + ' ' + JSON.stringify(req.args) }] };
        s.write(JSON.stringify(res) + '\n');
      }
    });
  });
  return new Promise((resolve) => server.listen(addr, () => resolve({ addr, seen, close: () => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); } })));
}

function client(env) {
  const p = spawn(process.execPath, [SCRIPT], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = new Map(); let buf = '', id = 0;
  p.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); const w = waiting.get(m.id); if (w) { waiting.delete(m.id); w(m); } }
  });
  return {
    send: (method, params) => new Promise((resolve) => { const n = ++id; waiting.set(n, resolve); p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n'); }),
    notify: (method) => p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n'),
    raw: (s) => p.stdin.write(s),
    end: () => { p.stdin.end(); p.kill(); }
  };
}

test('initialize, tools/list and tools/call over stdio against a fake broker', async () => {
  const b = await fakeBroker();
  const c = client({ BROWSER_SOCKET: b.addr, BROWSER_TOKEN: 'tok', BROWSER_PROJECT: '/proj' });
  try {
    const init = await c.send('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    assert.strictEqual(init.result.protocolVersion, '2025-03-26');
    assert.deepStrictEqual(init.result.capabilities, { tools: {} });
    assert.strictEqual(init.result.serverInfo.name, 'codeome-browser');
    c.notify('notifications/initialized');
    assert.deepStrictEqual((await c.send('ping')).result, {});
    const list = await c.send('tools/list');
    assert.strictEqual(list.result.tools[0].name, 'tabs_list');
    const call = await c.send('tools/call', { name: 'click', arguments: { ref: 'e1' } });
    assert.deepStrictEqual(call.result, { content: [{ type: 'text', text: 'ran click {"ref":"e1"}' }] });
    const bad = await c.send('tools/call', { name: 'boom', arguments: {} });
    assert.deepStrictEqual(bad.result, { content: [{ type: 'text', text: 'No page.' }], isError: true });
    assert.strictEqual((await c.send('nope')).error.code, -32601);
    assert.ok(b.seen.every((r) => r.token === 'tok' && r.project === '/proj'));
  } finally { c.end(); b.close(); }
});

test('a wrong token comes back as a tool error; no broker is a clear error', async () => {
  const b = await fakeBroker();
  const c = client({ BROWSER_SOCKET: b.addr, BROWSER_TOKEN: 'wrong' });
  try {
    const r = await c.send('tools/call', { name: 'tabs_list', arguments: {} });
    assert.deepStrictEqual(r.result, { content: [{ type: 'text', text: 'Not authorized.' }], isError: true });
  } finally { c.end(); b.close(); }
  const c2 = client({ BROWSER_SOCKET: path.join(os.tmpdir(), 'no-such-socket'), BROWSER_TOKEN: 'x' });
  try {
    const r = await c2.send('tools/call', { name: 'tabs_list', arguments: {} });
    assert.strictEqual(r.result.isError, true);
    assert.match(r.result.content[0].text, /Cannot reach the Codeome browser/);
    c2.raw('not json\n');
  } finally { c2.end(); }
});
