// Parse git clone's carriage-return-separated progress messages.
function parseProgress(chunk) {
  const lines = String(chunk).split(/[\r\n]+/);
  for (const line of lines.reverse()) {
    const text = line.replace(/^remote:\s*/, '');
    const m = /^(Counting objects|Compressing objects|Receiving objects|Resolving deltas|Updating files):\s+(\d+)%(?:[^,]*,\s*(.*))?/.exec(text);
    if (m) return { phase: m[1], percent: +m[2], detail: (m[3] || '').trim() };
    const plain = /^(Enumerating objects):\s*(.*)$/.exec(text) || /^(Cloning into)\s*(.*)$/.exec(text);
    if (plain) return { phase: plain[1], percent: null, detail: plain[2].trim() };
  }
  return null;
}

module.exports = { parseProgress };

function createCloneManager({ fs, spawn, executable, send, logError = () => {}, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const path = require('path');
  const clones = new Map();
  const existsError = (dir) => `${dir} already exists. Open it as a folder instead, or remove it first.`;
  function cleanup(dir, clone) {
    if (!clone.created || path.dirname(dir) !== clone.base) return;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { logError(e); }
  }
  function start({ url, base, dir }) {
    if (clones.has(dir) || path.dirname(dir) !== base) return { error: existsError(dir) };
    try { fs.mkdirSync(base, { recursive: true }); fs.mkdirSync(dir); }
    catch (e) { return { error: e.code === 'EEXIST' ? existsError(dir) : String(e.message || e) }; }
    const clone = { base, created: true, phase: 'Cloning into', percent: null, detail: '', cancelled: false, timedOut: false };
    clones.set(dir, clone);
    let err = '', finished = false, timer;
    function finish(error) {
      if (finished) return;
      finished = true; clearTimer(timer);
      if (error) cleanup(dir, clone);
      clones.delete(dir);
      send('project:cloneDone', { dir, ...(error ? { error } : {}) });
    }
    try {
      const p = clone.process = spawn(executable(), ['clone', '--progress', '--', url, dir], { windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
      timer = setTimer(() => { clone.timedOut = true; p.kill(); }, 600000);
      p.stdout.resume();
      p.stderr.on('data', (d) => {
        const t = String(d); err = (err + t).slice(-4000);
        const progress = parseProgress(t);
        if (progress) { Object.assign(clone, progress); send('project:cloneProgress', { dir, ...progress }); }
      });
      p.on('error', (e) => finish(clone.cancelled ? 'Cancelled' : clone.timedOut ? 'Clone timed out after 10 minutes' : String(e.message || e)));
      p.on('close', (code) => finish(clone.cancelled ? 'Cancelled' : clone.timedOut ? 'Clone timed out after 10 minutes' : code !== 0 ? (err.trim().split(/[\r\n]+/).filter(Boolean).slice(-4).join('\n') || 'git clone failed') : ''));
    } catch (e) { finish(String(e.message || e)); }
    return { dir };
  }
  function cancel(dir) {
    const clone = clones.get(dir);
    if (!clone) return { error: 'Clone not found.' };
    clone.cancelled = true; clone.process.kill();
    return { ok: true };
  }
  function stopAll() {
    for (const [dir, clone] of clones) {
      clone.cancelled = true;
      try { clone.process.kill(); } catch {}
      cleanup(dir, clone);
    }
  }
  return { start, cancel, stopAll, has: (dir) => clones.has(dir), list: () => [...clones].map(([dir, { phase, percent, detail }]) => ({ dir, phase, percent, detail })) };
}

module.exports.createCloneManager = createCloneManager;
