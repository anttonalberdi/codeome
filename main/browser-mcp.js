#!/usr/bin/env node
// Stdio MCP server for the agent browser: JSON-RPC over lines, no dependencies. It holds no logic of its own; tools/list
// and tools/call are relayed to the broker in the Codeome app (browser-broker.js) over the socket in BROWSER_SOCKET,
// carrying BROWSER_TOKEN and BROWSER_PROJECT. Run as `ELECTRON_RUN_AS_NODE=1 <electron binary> browser-mcp.js`.
const net = require('net');
const readline = require('readline');

const VERSION = '2024-11-05';
const REPLY_TIMEOUT = 11 * 60 * 1000; // longer than the 10 minutes the broker waits for the user to approve a step

// One request line to the broker, one response line back.
function relay(env, payload) {
  return new Promise((resolve, reject) => {
    if (!env.BROWSER_SOCKET || !env.BROWSER_TOKEN) return reject(new Error('The Codeome browser is not available: BROWSER_SOCKET or BROWSER_TOKEN is not set.'));
    const sock = net.connect(env.BROWSER_SOCKET);
    let buf = '', done = false;
    const end = (err, val) => { if (done) return; done = true; clearTimeout(timer); sock.destroy(); err ? reject(err) : resolve(val); };
    const timer = setTimeout(() => end(new Error('The Codeome browser did not answer in time.')), REPLY_TIMEOUT);
    sock.setEncoding('utf8');
    sock.on('connect', () => sock.write(JSON.stringify({ token: env.BROWSER_TOKEN, project: env.BROWSER_PROJECT || '', ...payload }) + '\n'));
    sock.on('data', (d) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i < 0) return;
      try { end(null, JSON.parse(buf.slice(0, i))); } catch { end(new Error('Bad answer from the Codeome browser.')); }
    });
    sock.on('error', (e) => end(new Error('Cannot reach the Codeome browser (' + e.code + '). Is Codeome still running?')));
    sock.on('close', () => end(new Error('The Codeome browser closed the connection.')));
  });
}

const text = (s) => [{ type: 'text', text: s }];

async function handle(msg, env) {
  switch (msg.method) {
    case 'initialize':
      return { protocolVersion: (msg.params && msg.params.protocolVersion) || VERSION, capabilities: { tools: {} }, serverInfo: { name: 'codeome-browser', version: '1' } };
    case 'ping': return {};
    case 'tools/list': {
      const r = await relay(env, { op: 'list' });
      if (!r.ok) throw Object.assign(new Error(r.error || 'Request failed.'), { rpc: -32000 });
      return { tools: r.tools };
    }
    case 'tools/call': {
      const p = msg.params || {};
      try {
        const r = await relay(env, { tool: p.name, args: p.arguments || {} });
        return r.ok ? { content: r.content } : { content: text(r.error || 'Request failed.'), isError: true };
      } catch (e) { return { content: text(e.message), isError: true }; }
    }
    default: throw Object.assign(new Error('Method not found: ' + msg.method), { rpc: -32601 });
  }
}

function serve(input, output, env) {
  const reply = (o) => output.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
  const rl = readline.createInterface({ input });
  rl.on('line', async (line) => {
    line = line.trim();
    if (!line) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return reply({ id: null, error: { code: -32700, message: 'Parse error' } }); }
    if (msg.id === undefined || msg.id === null) return; // notifications (initialized, cancelled) need no answer
    try { reply({ id: msg.id, result: await handle(msg, env) }); }
    catch (e) { reply({ id: msg.id, error: { code: e.rpc || -32603, message: e.message } }); }
  });
  return rl;
}

if (require.main === module) serve(process.stdin, process.stdout, process.env);

module.exports = { serve, relay };
