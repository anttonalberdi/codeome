// Codeome — main process.
const platformTools = require('./platform');
const { localPtySpec, unsupportedHpcPtySpec } = require('./spawn-spec');
const { app, powerSaveBlocker, BrowserWindow, ipcMain, dialog, shell, Menu, nativeTheme, clipboard, ClipboardItem, crashReporter, Notification } = require('electron');
const path = require('path');
const { windowOptions } = require('./window-options');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const config = require('./config');
const notifySettings = require('./notifysettings');
const { createNotifyThrottle } = require('./notifythrottle');
const github = require('./github');
const { pollProject, commentOnIssue } = require('./githubissues');
const { buildStartWorkPrompt } = require('./issueprompt');
const { createIssueStore } = require('./issuestore');
const { createIssuesPoller } = require('./issuespoller');
const { triageIssue } = require('./issuetriage');
const { oneShot } = require('./oneshot');
const { issueNotificationText } = require('./remote-ntfy');
const ssh = require('./ssh');
const sftp = require('./sftp');
const slurm = require('./slurm');
const zenodo = require('./zenodo');
const kit = require('./kit');
const instructions = require('./instructions');
const inkscape = require('./inkscape');
const jobs = require('./jobs');
const procstats = require('./procstats');
const { buildPayload } = require('./metricsview');
const { parseWorktrees } = require('./worktrees');
const usage = require('./usage');
const scratch = require('./scratch');
const stats = require('./stats');
const { CodexSession } = require('./codexchat');
const chat = require('./chat');
const touched = require('./touched');
const ChatCode = require('../renderer/js/chat-code');
const { applyPresence, shouldRecord } = require('./presence');
const { applyGroups } = require('./groups');
const inbox = require('./inbox');
const { createInboxWire } = require('./inboxwire');
const { createInboxIpc, createOutboxWatcher } = require('./inboxipc');
const projectChat = require('./projectchat');
const policy = require('./policy');
const resources = require('./resources');
const { createAwake } = require('./awake');
const { createRemote, validateTabsPayload } = require('./remote');
const { createServer } = require('./remote-server');
const { createAuth, createLimiter } = require('./remote-auth');
const { createService } = require('./remote-service');
const { execFile } = require('node:child_process');
const forumstore = require('./forumstore');
const { createHost } = require('./forumhost');
const rtools = require('./rtools');
const setup = require('./setup');
const updates = require('./updates');
const vpn = require('./vpn');
const login = require('./login');
const gdoc = require('./gdoc');
const browser = require('./browser');
const browserBroker = require('./browser-broker');
const { createRuns: createBrowserRuns } = require('./browser-runs');
const { createPolicy: createBrowserPolicy, settingsOf: browserSettingsOf } = require('./browser-policy');
const secrets = require('./secrets');
const secretsSync = require('./secrets-sync');
const { createStore } = require('./secret-files');
const templates = require('./templates');
const { createCloneManager } = require('./clone');
const { run, q, expandHome, augmentedEnv } = require('./util');
const crashlog = require('./crashlog');

let quitting = false;
let exceptionDialogOpen = false;
let lastExceptionDialogAt = 0;
crashReporter.start({ uploadToServer: false, compress: true });
process.on('uncaughtException', (err) => {
  crashlog.logError('uncaughtException', err);
  if (quitting || exceptionDialogOpen || Date.now() - lastExceptionDialogAt < 10000) return;
  exceptionDialogOpen = true;
  lastExceptionDialogAt = Date.now();
  // This listener replaces Electron's default exception dialog, so show it explicitly.
  try { dialog.showErrorBox('Codeome error', String(err && (err.stack || err.message) || err)); }
  catch {} finally { exceptionDialogOpen = false; }
});
process.on('unhandledRejection', (reason) => crashlog.logError('unhandledRejection', reason));
app.on('render-process-gone', (_e, wc, details) => {
  crashlog.log(details.reason === 'clean-exit' ? 'info' : 'error', 'render process gone', { reason: details.reason, exitCode: details.exitCode, type: 'renderer' });
  if (quitting || !win || win.isDestroyed() || wc !== win.webContents) return;
  dialog.showMessageBox(win, { type: 'error', message: 'Codeome renderer stopped', detail: `Reason: ${details.reason}`, buttons: ['Reload', 'OK'], defaultId: 0, cancelId: 1 })
    .then(({ response }) => { if (response === 0 && !wc.isDestroyed()) wc.reload(); });
});
app.on('child-process-gone', (_e, details) => {
  crashlog.log(details.reason === 'clean-exit' ? 'info' : 'error', 'child process gone', { reason: details.reason, exitCode: details.exitCode, type: details.type, name: details.name || details.serviceName });
});

let pty = null;
let ptyError = '';
try { pty = require('node-pty'); } catch (e) { ptyError = String(e.message || e); }

let win = null;
const ptys = new Map();
const ptyMeta = new Map();
const chats = new Map(); // chat id → chat.Session
const notifyThrottle = createNotifyThrottle({ notify: (chatId, payload, merged) => showChatNotification(chatId, payload.kind, merged) });
const transfers = new Map();
const clones = createCloneManager({ fs, spawn: require('child_process').spawn, executable: () => platformTools.resolveExecutable('git'), send: (channel, payload) => send(channel, payload), logError: (e) => crashlog.logError('clone cleanup', e) });
let cfg = null;
let issueStore = null;
let issuePoller = null;
let triagingIssue = null;
let triagingDone = Promise.resolve();
const lastIssueComments = new Map();
let secretFileStore = null;
const placedSecrets = new Set();
let heartbeatTimer = null;
let rendererLogTimer = null;
let rendererLogStart = 0;
let rendererLogCount = 0;
let rendererSuppressed = 0;
let rendererLast = '';
let rendererLastKey = '';
let rendererLastSource = '';
const rendererForwarded = new Set();

function flushRendererLogs() {
  clearTimeout(rendererLogTimer);
  rendererLogTimer = null;
  if (rendererSuppressed) crashlog.log('warn', `${rendererSuppressed} renderer log lines suppressed`);
  rendererLogStart = 0; rendererLogCount = 0; rendererSuppressed = 0; rendererLast = ''; rendererLastKey = ''; rendererLastSource = '';
  rendererForwarded.clear();
}

function logRendererLine(message, source) {
  if (!rendererLogStart || Date.now() - rendererLogStart >= 10000) {
    if (rendererLogStart) flushRendererLogs();
    rendererLogStart = Date.now();
    rendererLogTimer = setTimeout(flushRendererLogs, 10000);
    rendererLogTimer.unref();
  }
  const key = message.split(/\r?\n/, 1)[0].replace(/^Uncaught(?: \(in promise\))?\s*/, '');
  if ((source === 'renderer console' && rendererForwarded.has(key)) || message === rendererLast || (source !== rendererLastSource && key === rendererLastKey) || rendererLogCount >= 20) { rendererSuppressed++; return; }
  rendererLast = message; rendererLastKey = key; rendererLastSource = source;
  rendererLogCount++;
  if (source === 'renderer') rendererForwarded.add(key);
  crashlog.log('error', `${source}: ${message}`);
}

function send(channel, payload) { if (win && !win.isDestroyed()) win.webContents.send(channel, payload); }
const inboxWire = createInboxWire({ inbox, chats, touched, send: (id, msg) => send('chat:event', { id, msg }) });
const { refresh: refreshOutbox, close: closeOutbox } = createOutboxWatcher({ inboxWire, chats,
  appVersion: require('../package.json').version });
const remote = createRemote({ send, loadChat: chat.loadChat });
const remoteService = createService({ createServer, createAuth, createLimiter, remote, sessions: chats,
  loadChat: chat.loadChat, listChats: chat.listChats, getConfig: () => cfg,
  getIssueProjects: () => openRoots(),
  getIssues: (project) => issueStore?.list(project) || [],
  getSecret: config.getSecret, setSecret: config.setSecret,
  getDevices: () => cfg.remoteDevices, saveDevices: (devices) => { cfg = config.save({ ...cfg, remoteDevices: devices }); },
  staticDir: path.join(__dirname, '..', 'renderer', 'mobile'), execFile, send });
remoteService.on('status-changed', (state) => send('remote:status', state));

function createWindow() {
  win = new BrowserWindow(windowOptions({ platform: process.platform, dark: nativeTheme.shouldUseDarkColors }));
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  // Links clicked in previews or panels open in the default browser.
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('unresponsive', () => crashlog.log('warn', 'renderer unresponsive'));
  win.webContents.on('responsive', () => crashlog.log('info', 'renderer responsive'));
  win.webContents.on('render-process-gone', clearRemoteTabs);
  win.webContents.on('destroyed', clearRemoteTabs);
  win.webContents.on('did-fail-load', (_e, code, description, _url, isMainFrame) => {
    crashlog.log('error', 'renderer load failed', { code, description, isMainFrame });
  });
  win.webContents.on('console-message', (event, level, message) => {
    const details = event.details || event;
    if (details.level === 'error' || level === 3) logRendererLine(String(details.message || message).slice(0, 2000), 'renderer console');
  });
  win.on('focus', () => { if (issuePoller) issuePoller.refresh(); });
  win.on('closed', () => { gdoc.closeAll(win); browser.closeAll(win); clearRemoteTabs(); win = null; });
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const cmd = (name) => () => send('menu', name);
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    { label: 'File', submenu: [
      { label: 'Open Project…', accelerator: 'CmdOrCtrl+O', click: cmd('open-folder') },
      { label: 'Close Project', accelerator: 'CmdOrCtrl+Shift+W', click: cmd('close-project') },
      { label: 'New File', accelerator: 'CmdOrCtrl+N', click: cmd('new-file') },
      { label: 'Save', accelerator: 'CmdOrCtrl+S', click: cmd('save') },
      { label: 'Close Tab', accelerator: 'CmdOrCtrl+W', click: cmd('close-tab') },
      { type: 'separator' },
      { label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: cmd('settings') }
    ] },
    { role: 'editMenu' },
    { label: 'Go', submenu: [
      { label: 'Agent Chat', accelerator: 'CmdOrCtrl+1', click: cmd('view-agents') },
      { label: 'Files', accelerator: 'CmdOrCtrl+2', click: cmd('view-files') },
      { label: 'Slurm Jobs', accelerator: 'CmdOrCtrl+3', click: cmd('view-slurm') },
      { label: 'Git & GitHub', accelerator: 'CmdOrCtrl+4', click: cmd('view-git') },
      { label: 'Publish (Zenodo, PyPI)', accelerator: 'CmdOrCtrl+5', click: cmd('view-publish') },
      { label: 'Packages', accelerator: 'CmdOrCtrl+6', click: cmd('view-packages') },
      { label: 'Plots', accelerator: 'CmdOrCtrl+7', click: cmd('view-plots') },
      { label: 'File Transfer', accelerator: 'CmdOrCtrl+8', click: cmd('transfer') },
      { label: 'Project Settings', accelerator: 'CmdOrCtrl+9', click: cmd('view-projectSettings') },
      { label: 'New Agent Chat', accelerator: 'CmdOrCtrl+Shift+N', click: cmd('new-chat') },
      { label: 'Next Agent Chat', accelerator: 'CmdOrCtrl+Shift+]', click: cmd('next-chat') },
      { label: 'Previous Agent Chat', accelerator: 'CmdOrCtrl+Shift+[', click: cmd('prev-chat') },
      { type: 'separator' },
      { label: 'Next Project', accelerator: 'Ctrl+Tab', click: cmd('next-project') },
      { label: 'Previous Project', accelerator: 'Ctrl+Shift+Tab', click: cmd('prev-project') },
      { type: 'separator' },
      { label: 'Toggle Terminal Panel', accelerator: 'CmdOrCtrl+J', click: cmd('toggle-panel') },
      { label: 'New Local Terminal', accelerator: 'CmdOrCtrl+T', click: cmd('new-terminal') },
      { label: 'New HPC Terminal', accelerator: 'CmdOrCtrl+Shift+T', click: cmd('new-hpc-terminal') },
      { label: 'R Console', click: cmd('r-console') },
      { label: 'Preview Current File', accelerator: platformTools.isMac ? 'CmdOrCtrl+Shift+V' : 'Ctrl+Alt+V', click: cmd('preview') }
    ] },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
    { role: 'help', submenu: [{ label: 'Reveal Logs', click: () => shell.showItemInFolder(crashlog.logPath()) }] }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------- terminals ----------
function loginShell() { return platformTools.requireLoginShell(); }

// zsh sessions start from a small config that loads the user's own files, then colours the
// stock prompt (env, user@host, folder, symbol) with the terminal's ANSI palette, so it
// follows the app theme. A prompt the user has customised is left alone.
const ZSH_FILES = {
  '.zshenv': '[[ -r "$CODEOME_USER_ZDOTDIR/.zshenv" ]] && source "$CODEOME_USER_ZDOTDIR/.zshenv"\n',
  '.zprofile': '[[ -r "$CODEOME_USER_ZDOTDIR/.zprofile" ]] && source "$CODEOME_USER_ZDOTDIR/.zprofile"\n',
  '.zlogin': '[[ -r "$CODEOME_USER_ZDOTDIR/.zlogin" ]] && source "$CODEOME_USER_ZDOTDIR/.zlogin"\n',
  '.zshrc': [
    'ZDOTDIR="$CODEOME_USER_ZDOTDIR"',
    '[[ -r "$ZDOTDIR/.zshrc" ]] && source "$ZDOTDIR/.zshrc"',
    'if [[ "${PROMPT#\\(*\\) }" == \'%n@%m %1~ %# \' ]]; then',
    '  _codeome_prompt() {',
    '    local e="${CONDA_DEFAULT_ENV:-${VIRTUAL_ENV:t}}"',
    '    [[ -n $e ]] && e="%F{5}($e)%f " || e=',
    '    PROMPT="${e}%F{2}%n@%m%f %F{4}%1~%f %(?.%F{3}.%F{1})%#%f "',
    '  }',
    '  precmd_functions+=(_codeome_prompt)',
    'fi',
    ''
  ].join('\n')
};
function zshEnv() {
  if (platformTools.isWin || path.basename(loginShell()) !== 'zsh') return {};
  const dir = path.join(app.getPath('userData'), 'zsh');
  fs.mkdirSync(dir, { recursive: true });
  for (const [f, body] of Object.entries(ZSH_FILES)) if (!fs.existsSync(path.join(dir, f)) || fs.readFileSync(path.join(dir, f), 'utf8') !== body) fs.writeFileSync(path.join(dir, f), body);
  return { ZDOTDIR: dir, CODEOME_USER_ZDOTDIR: process.env.ZDOTDIR || os.homedir() };
}

// Loads the project's secrets file on the HPC, when it has one, at the start of a session.
// The shared transfer lane belongs to no project and gets none.
const hpcSecrets = (spec) => (spec.project && !spec.global && !spec.noSecrets ? secretsSync.sourceCmd(spec.project) + '; ' : '');

function ptySpec(spec) {
  const unsupported = unsupportedHpcPtySpec(spec, { cwd: os.homedir() });
  if (unsupported) return unsupported;
  const local = ['shell', 'task', 'agent-local', 'console'].includes(spec.kind);
  const sh = local || ['install', 'update', 'keygen', 'hpc-copy-key'].includes(spec.kind) ? loginShell() : null;
  const cwd = expandHome(spec.cwd) || os.homedir();
  const host = cfg.hpc.host;
  switch (spec.kind) {
    case 'shell': case 'task': case 'agent-local': case 'console': return localPtySpec(spec, { cwd });
    // The logins in a terminal, offered when the background one (login.js) fails.
    case 'hpc-login': ssh.clearStaleSockets(); return { file: 'ssh', args: ssh.masterArgs(host), cwd: os.homedir() };
    case 'storage-login': ssh.clearStaleSockets(); return { file: 'ssh', args: ssh.masterArgs(sto()), cwd: os.homedir() };
    case 'hpc-console': return { file: 'ssh', args: ssh.shellArgs(host, `bash -lc ${q(`${hpcSecrets(spec)}cd ${spec.cwd && spec.cwd !== '~' ? q(spec.cwd) : '~'} 2>/dev/null; ${spec.command}`)}`), cwd: os.homedir() };
    case 'hpc-shell': {
      return { file: 'ssh', args: ssh.shellArgs(host, hpcSecrets(spec) + ssh.colorShell(spec.cwd && spec.cwd !== '~' ? q(spec.cwd) : '')), cwd: os.homedir() };
    }
    case 'agent-hpc': {
      const dir = spec.cwd || '~';
      const inner = `${hpcSecrets(spec)}cd ${dir === '~' ? '~' : q(dir)} && ${spec.command}; exec $SHELL -l`;
      let remote;
      if (cfg.hpc.useTmux && spec.session && !spec.noSecrets) {
        // Persistent session: reattach if it already exists. The name carries the project's hash (a
        // same-named folder elsewhere) and a keyed hash of its secrets, so changed secrets start a new
        // session. Without secrets loaded (spec.noSecrets) there is no reattaching.
        const name = spec.session + (spec.project ? '-' + secretsSync.hash8(spec.project) + '-' + secretsSync.tag(cfg.secrets, spec.project, config.getSecret, installSalt()) : '');
        remote = `command -v tmux >/dev/null && tmux new-session -A -s ${q(name)} ${q(inner)} || bash -lc ${q(inner)}`;
      } else remote = `bash -lc ${q(inner)}`;
      return { file: 'ssh', args: ssh.shellArgs(host, remote), cwd: os.homedir() };
    }
    case 'hpc-task': return { file: 'ssh', args: ssh.shellArgs(host, `bash -lc ${q(`${hpcSecrets(spec)}cd ${q(spec.cwd || '~')} 2>/dev/null; ${spec.command}; echo; echo "[process exited with $?]"; exec $SHELL -l`)}`), cwd: os.homedir() };
    // A lane of queued HPC <-> storage copies: a plain HPC shell that the transfer queue types
    // one copy at a time into, so it reuses the terminal instead of opening one per copy.
    case 'hpc-lane': return { file: 'ssh', args: ssh.shellArgs(host, hpcSecrets(spec) ? `${hpcSecrets(spec)}exec $SHELL -l` : undefined), cwd: os.homedir() };
    // HPC setup steps report how they finished.
    case 'install': {
      const ic = spec.brew ? { command: setup.BREW_INSTALL } : setup.installCommand(spec.tools || []);
      if (!ic) throw new Error('Codeome does not know how to install ' + (spec.tools || []).join(', '));
      return { file: sh, args: ['-l', '-c', finished(ic.command)], cwd: os.homedir() };
    }
    // Updating Claude Code or Codex the way that copy was installed.
    case 'update': {
      const engines = (spec.engines || []).filter((e) => e === 'claude' || e === 'codex');
      if (!engines.length) throw new Error('Nothing to update.');
      const cmds = engines.map((e) => updates.updateCommand(e, updates.installedVia(whichSync(cliCmd(e)))));
      return { file: sh, args: ['-l', '-c', finished(cmds.join(' && '))], cwd: os.homedir() };
    }
    case 'keygen': {
      const p = keyTarget(spec.key);
      return { file: sh, args: ['-l', '-c', finished(`${platformTools.isWin ? q(platformTools.toPosixForShell(platformTools.resolveExecutable('ssh-keygen', { env: augmentedEnv() }))) : 'ssh-keygen'} -t ed25519 -f ${q(platformTools.toPosixForShell(p))} -C ${q(os.userInfo().username + '@codeome')}`)], cwd: os.homedir() };
    }
    case 'hpc-copy-key': {
      const pub = fs.readFileSync(keyTarget(spec.key, true) + '.pub', 'utf8');
      if (!/^(ssh|ecdsa|sk)-[\w@.-]+ [A-Za-z0-9+/=]+( [^\n]*)?\s*$/.test(pub)) throw new Error('That does not look like an ssh public key.');
      return { file: sh, args: ['-l', '-c', finished(['ssh', ...ssh.copyKeyArgs(host, pub)].map(q).join(' '))], cwd: os.homedir() };
    }
    default: throw new Error('Unknown terminal kind ' + spec.kind);
  }
}

function whichSync(tool) {
  try { return platformTools.fromPosixForShell(require('child_process').execFileSync(loginShell(), ['-l', '-c', `command -v ${q(tool)}`], { encoding: 'utf8', timeout: 8000, windowsHide: true }).trim().split('\n').pop()); } catch { return ''; }
}

// A one-off command that ends by saying how it went, keeping its exit status.
const finished = (cmd) => `${cmd}; s=$?; echo; if [ $s -eq 0 ]; then echo "[done]"; else echo "[failed with exit code $s]"; fi; exit $s`;

// An ssh key under ~/.ssh: the one to create (must not exist yet) or to copy (must exist).
function keyTarget(key, existing = false) {
  const p = path.resolve(expandHome(key || '~/.ssh/id_ed25519'));
  if (!p.startsWith(path.join(os.homedir(), '.ssh') + path.sep)) throw new Error('Keys live in ~/.ssh.');
  if (existing ? !fs.existsSync(p + '.pub') : fs.existsSync(p)) throw new Error(existing ? 'No public key at ' + key + '.pub' : key + ' already exists.');
  return p;
}

// PyPI tokens go straight from the Keychain into the process env; the UI never sees them.
function secretEnv(name) {
  if (!name || !/^pypi:(pypi|testpypi)$/.test(name)) return {};
  const t = config.getSecret(name);
  return t ? { TWINE_USERNAME: '__token__', TWINE_PASSWORD: t } : {};
}

// Your own secrets (Settings → Secrets) become environment variables where each is switched on:
// in terminals, tasks and consoles on this Mac, or in agent sessions, of the projects it is open to.
// HPC sessions get none.
const SECRET_SCOPE = { shell: 'terminals', task: 'terminals', console: 'terminals', 'agent-local': 'agents' };
const userSecretEnv = (scope, project) => secrets.envFor(cfg.secrets, scope, config.getSecret, project, (s, value) => {
  const file = secretFileStore.place(s, value);
  placedSecrets.add(s.name);
  return file;
});

const HPC_SOURCING = ['hpc-console', 'hpc-task', 'hpc-lane', 'hpc-shell', 'agent-hpc'];
const spawning = new Set();
ipcMain.handle('pty:spawn', async (_e, spec) => {
  let notice = false;
  // Bring the project's secrets file up to date first, so the new session loads it. If that fails
  // the session starts without it rather than load a file that may hold revoked values.
  if (spec && HPC_SOURCING.includes(spec.kind) && spec.project && !spec.global) {
    spawning.add(spec.id);
    const r = await syncSecretsQuietly(spec.project);
    // The tab may have been closed while the sync ran.
    if (!spawning.delete(spec.id)) return { error: 'Closed before it started.' };
    if (!r || !r.ok) { spec = { ...spec, noSecrets: true }; notice = hpcSecretsOn() || loadSynced().some((e) => e.project === spec.project); }
  }
  if (!pty) return { error: 'Terminal backend failed to load: ' + ptyError + '\nRun "npm run rebuild" in the project folder.' };
  try {
    // Claude Code / Codex sessions on this Mac run on a chosen account.
    let acct = null;
    if (spec.kind === 'agent-local' && usage.ENV_VAR[spec.engine]) { acct = launchOn(spec.engine, spec.account, spec.command); spec = { ...spec, command: acct.command }; }
    const s = ptySpec(spec);
    const env = augmentedEnv({ ...userSecretEnv(SECRET_SCOPE[spec.kind], spec.project), TERM: 'xterm-256color', COLORTERM: 'truecolor', CLICOLOR: '1', TERM_PROGRAM: 'Codeome', ...(['shell', 'task', 'agent-local'].includes(spec.kind) ? zshEnv() : {}), ...(spec.env || {}), ...secretEnv(spec.secretEnv), ...(acct ? acct.env : {}) });
    if (acct) for (const k of acct.unset) delete env[k];
    const p = pty.spawn(s.file, s.args, { name: 'xterm-256color', cols: spec.cols || 100, rows: spec.rows || 30, cwd: fs.existsSync(s.cwd) ? s.cwd : os.homedir(), env });
    ptys.set(spec.id, p);
    ptyMeta.set(spec.id, { project: spec.project, kind: spec.kind });
    if (notice) send('pty:data', { id: spec.id, data: '\r\n[Codeome: your HPC secrets could not be updated, so this session did not load them.]\r\n' });
    p.onData((d) => send('pty:data', { id: spec.id, data: d }));
    // The saved password goes from the Keychain into ssh's prompt; the UI never sees it.
    if (spec.kind === 'hpc-login' || spec.kind === 'hpc-copy-key') p.onData(ssh.passwordFiller(config.getSecret('hpc:password'), (s) => p.write(s)));
    if (spec.kind === 'storage-login') p.onData(ssh.passwordFiller(config.getSecret('storage:password'), (s) => p.write(s)));
    p.onExit(({ exitCode, signal }) => {
      crashlog.log(exitCode === 0 && !signal ? 'info' : 'warn', 'pty exit', { id: spec.id, code: exitCode, signal });
      ptys.delete(spec.id); ptyMeta.delete(spec.id); send('pty:exit', { id: spec.id, code: exitCode });
    });
    return { ok: true, pid: p.pid, account: acct && acct.info };
  } catch (e) { return { error: String(e.message || e) }; }
});
ipcMain.on('pty:write', (_e, { id, data }) => { const p = ptys.get(id); if (p) p.write(data); });
ipcMain.on('pty:resize', (_e, { id, cols, rows }) => { const p = ptys.get(id); if (p && cols > 0 && rows > 0) { try { p.resize(cols, rows); } catch {} } });
ipcMain.on('pty:kill', (_e, { id }) => { spawning.delete(id); const p = ptys.get(id); if (p) { try { p.kill(); } catch {} ptys.delete(id); ptyMeta.delete(id); } });

// ---------- config & secrets ----------
ipcMain.handle('config:get', () => { const { remoteDevices, ...publicConfig } = cfg; return publicConfig; });
ipcMain.on('log:renderer', (event, payload) => {
  if (!win || win.isDestroyed() || event.sender !== win.webContents) return;
  if (typeof payload !== 'string' && (!payload || typeof payload !== 'object' || Array.isArray(payload))) return;
  const value = typeof payload === 'string' ? payload : { message: payload.message, stack: payload.stack };
  if (typeof value !== 'string' && typeof value.message !== 'string' && typeof value.stack !== 'string') return;
  const message = typeof value === 'string' ? value : [value.message, value.stack].filter((part) => typeof part === 'string').join('\n');
  logRendererLine(message.slice(0, 2000), 'renderer');
});
ipcMain.handle('policy:defaults', () => policy.POLICY_DEFAULTS);
ipcMain.handle('scratch:dir', () => ({ dir: scratch.dir() }));
// A pasted image has no file on disk; save it under the temp folder so the agent can be given its path.
ipcMain.handle('clipboard:saveImage', (_e, { data, ext } = {}) => {
  if (!(data instanceof Uint8Array) || !data.length || data.length > 50 * 1024 * 1024) return { error: 'Image too large or empty.' };
  const e = /^(png|jpe?g|gif|webp|bmp)$/i.test(ext || '') ? ext.toLowerCase() : 'png';
  const dir = path.join(os.tmpdir(), 'codeome', 'pasted');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'pasted-' + new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex') + '.' + e);
  fs.writeFileSync(file, Buffer.from(data));
  return { path: file };
});
// Codeome's own version. app.getVersion() gives Electron's when the app is started from another script.
ipcMain.handle('app:version', () => require('../package.json').version);
ipcMain.handle('config:set', (_e, c) => {
  for (const e of Object.keys(usage.ENV_VAR)) for (const a of (c.accounts && c.accounts[e] ? c.accounts[e].list : [])) a.dir = a.dir == null ? usage.folderFor(e, a.name) : usage.normDir(e, a.dir); // a new account gets its folder here
  const accountsChanged = JSON.stringify(c.accounts) !== JSON.stringify(cfg.accounts);
  const syncShape = (list) => JSON.stringify(list, (key, value) => key === 'group' ? undefined : value);
  const secretsChanged = syncShape(c.secrets) !== syncShape(cfg.secrets);
  const oldSecrets = cfg.secrets || [];
  cfg = config.save({ ...c, gitAccounts: cfg.gitAccounts, projectAccounts: cfg.projectAccounts,
    projectIssues: cfg.projectIssues, remoteDevices: cfg.remoteDevices, browserPolicy: cfg.browserPolicy,
    notifications: notifySettings.sanitize(c.notifications),
    projectNotify: notifySettings.sanitizeProject(c.projectNotify) });
  if (typeof remote !== 'undefined' && remote?.events) {
    pruneRemoteTabs();
    remote.events.emit('config-changed');
  }
  remoteService.sync();
  awake.sync();
  for (const old of oldSecrets) {
    if (!old || secrets.kindOf(old) !== 'file') continue;
    const next = (cfg.secrets || []).find((s) => s && s.name === old.name);
    const narrowed = next && Array.isArray(next.projects) &&
      (!Array.isArray(old.projects) || old.projects.some((project) => !next.projects.includes(project)));
    if (!next || secrets.kindOf(next) !== 'file' || (old.ext || '') !== (next.ext || '') ||
        (!next.terminals && !next.agents) || narrowed) {
      try { secretFileStore.remove(old.name); } catch {}
      placedSecrets.delete(old.name);
    }
  }
  applyProxy();
  if (secretsChanged) syncAllSecretsQuietly();
  if (accountsChanged) mirrorGeneralQuietly();
  // The new list shows at once; who is signed in and the Codex limits follow.
  publishUsage();
  if (accountsChanged) refreshUsage(true);
  const { remoteDevices, ...publicConfig } = cfg;
  return publicConfig;
});
ipcMain.handle('remote:status', () => remoteService.status());
const pendingRemoteTabs = new Map();
function knownRemoteProjects() {
  return new Set([...(cfg.openProjects || []), cfg.activeProject,
    ...[...chats.values()].map((session) => session.cwd), ...[...remote.sessions.values()].map((entry) => entry.project)]
    .filter(Boolean).map((project) => path.resolve(project)));
}
function pruneRemoteTabs() {
  const known = knownRemoteProjects();
  for (const key of remote.tabs.keys()) if (!known.has(key)) {
    remote.tabs.delete(key);
    remote.events.emit('tabs', key);
  }
  for (const [key, state] of pendingRemoteTabs) if (!known.has(key)) {
    clearTimeout(state.timer);
    pendingRemoteTabs.delete(key);
  }
}
function clearRemoteTabs() {
  for (const state of pendingRemoteTabs.values()) clearTimeout(state.timer);
  pendingRemoteTabs.clear();
  remote.clearTabs();
}
ipcMain.handle('remote:tabs', (_e, payload) => {
  const known = knownRemoteProjects();
  if (!validateTabsPayload(payload, known)) return { error: 'Invalid tab summary.' };
  const project = path.resolve(payload.project);
  pruneRemoteTabs();
  const queued = pendingRemoteTabs.get(project);
  if (queued) { queued.tabs = payload.tabs; return { ok: true }; }
  remote.setTabs(project, payload.tabs);
  const state = { tabs: null };
  pendingRemoteTabs.set(project, state);
  const flush = () => {
    if (!state.tabs) { pendingRemoteTabs.delete(project); return; }
    const tabs = state.tabs;
    state.tabs = null;
    remote.setTabs(project, tabs);
    state.timer = setTimeout(flush, 250);
  };
  state.timer = setTimeout(flush, 250);
  return { ok: true };
});
ipcMain.handle('remote:pair', () => remoteService.pair());
ipcMain.handle('remote:revoke', (_e, { id }) => remoteService.revoke(id));
ipcMain.handle('remote:tailscale', () => remoteService.tailscale());
ipcMain.handle('remote:serve', (_e, payload) => {
  if (payload?.expectedHttpsPort !== undefined && ![443, 8443].includes(payload.expectedHttpsPort))
    return { error: 'invalid-action' };
  if (payload?.action === 'setup') return remoteService.serveSetup(payload.expectedHttpsPort);
  if (payload?.action === 'stop') return remoteService.serveStop();
  return { error: 'invalid-action' };
});
ipcMain.handle('remote:ntfy', (_e, action) => remoteService.ntfy(action));
ipcMain.handle('secret:set', (_e, { key, value }) => { config.setSecret(key, value); return true; });
ipcMain.handle('secret:has', (_e, key) => config.hasSecret(key));
// Your own secrets. The window names them and never reads a value back: a copy goes from
// the Keychain straight to the clipboard, and is taken off it again after a while.
const COPY_SECONDS = 30;
let copied = null;
function clearCopied() {
  if (!copied) return;
  clearTimeout(copied.timer);
  if (clipboard.readText() === copied.value) clipboard.clear();
  copied = null;
}
// Your own secrets on the HPC (secrets-sync.js): sent over the open connection when it is up, and
// never reported beyond names and counts. Failures are silent, as the connection may simply be down.
const hpcSecretsOn = () => (cfg.secrets || []).some((s) => s && s.hpc);
// Host and project pairs whose file may exist on the HPC, kept across restarts so that taking a secret
// away reaches them even when closed or after the host changed. Paths and host names only.
const syncedFile = () => path.join(app.getPath('userData'), 'secrets-synced.json');
function loadSynced() {
  try { return JSON.parse(fs.readFileSync(syncedFile(), 'utf8')).filter((e) => e && typeof e.host === 'string' && typeof e.project === 'string'); } catch { return []; }
}
function markSynced(host, project, on) {
  try {
    const rest = loadSynced().filter((e) => !(e.host === host && e.project === project));
    fs.writeFileSync(syncedFile(), JSON.stringify(on ? [...rest, { host, project }] : rest));
  } catch {}
}
// A random per-install key for naming sessions by their secrets without exposing values.
function installSalt() {
  const f = path.join(app.getPath('userData'), 'secrets-salt');
  try { return fs.readFileSync(f); } catch {}
  const salt = require('crypto').randomBytes(32);
  try { fs.mkdirSync(app.getPath('userData'), { recursive: true }); fs.writeFileSync(f, salt, { mode: 0o600 }); } catch {}
  return salt;
}
// The sync of one project to one host. An old host (no longer the configured one) gets an empty set,
// which deletes the file there. Resolves null when it could not run, leaving the pair recorded.
async function syncPair(host, project) {
  if (!host || !project || clones.has(project) || (cfg.cloneUrls || {})[project] || !(await ssh.check(host)).connected) return null;
  const old = host !== cfg.hpc.host;
  return secretsSync.sync(project, () => ({ host, list: old ? [] : cfg.secrets, get: config.getSecret, exec: ssh.exec, track: markSynced }));
}
async function syncSecretsQuietly(project) {
  try { return await syncPair(cfg.hpc.host, project); } catch { return null; }
}
const syncAllSecretsQuietly = async () => {
  const pairs = new Map(loadSynced().map((e) => [e.host + '\0' + e.project, e]));
  if (hpcSecretsOn() && cfg.hpc.host) for (const p of [...(cfg.openProjects || []), cfg.activeProject]) if (p) pairs.set(cfg.hpc.host + '\0' + p, { host: cfg.hpc.host, project: p });
  for (const e of pairs.values()) { try { await syncPair(e.host, e.project); } catch {} }
};
ipcMain.handle('secrets:sync', async (_e, project) => {
  if (!project) return { error: 'No project.' };
  if (!cfg.hpc.host) return { error: 'No HPC host is set in Settings.' };
  if (!(await ssh.check(cfg.hpc.host)).connected) return { error: 'Not connected to the HPC.' };
  return syncPair(cfg.hpc.host, project);
});
ipcMain.handle('secrets:hpcStatus', async (_e, project) => ({ connected: !!cfg.hpc.host && (await ssh.check(cfg.hpc.host)).connected, ...secretsSync.plan(cfg.secrets, project, config.getSecret) }));
ipcMain.handle('secrets:set', (_e, { name, value, kind, ext }) => {
  const bad = secrets.nameError(name);
  if (bad) return { error: bad };
  const existing = (cfg.secrets || []).find((s) => s && s.name === name);
  const currentKind = existing && secrets.kindOf(existing);
  const nextKind = kind === undefined ? currentKind || 'text' : kind;
  if (nextKind !== 'text' && nextKind !== 'file') return { error: 'Choose Text or File.' };
  if (currentKind && nextKind !== currentKind) return { error: 'Remove the secret before changing its type.' };
  const nextExt = ext === undefined && existing ? existing.ext : ext;
  const badExt = secrets.extError(nextExt);
  if (badExt) return { error: badExt };
  if (!value) return { error: nextKind === 'file' ? secrets.valueError('file', value) : 'Enter a value.' };
  const badValue = secrets.valueError(nextKind, value);
  if (badValue) return { error: badValue };
  try {
    config.setSecret(secrets.key(name), String(value));
    if (nextKind === 'file' && existing && placedSecrets.has(name)) secretFileStore.place({ ...existing, ext: nextExt }, value);
  } catch { return { error: 'Could not save the secret.' }; }
  syncAllSecretsQuietly();
  return { ok: true };
});
ipcMain.handle('secrets:remove', (_e, name) => {
  const bad = secrets.nameError(name);
  if (bad) return { error: bad };
  if (placedSecrets.has(name) || (cfg.secrets || []).some((s) => s && s.name === name && secrets.kindOf(s) === 'file')) {
    try { secretFileStore.remove(name); } catch {}
  }
  placedSecrets.delete(name);
  try { config.setSecret(secrets.key(name), ''); }
  catch { return { error: 'Could not remove the secret.' }; }
  syncAllSecretsQuietly();
  return { ok: true };
});
ipcMain.handle('secrets:has', (_e, names) => (Array.isArray(names) ? names : []).map((n) => !secrets.nameError(n) && config.hasSecret(secrets.key(n))));
ipcMain.handle('secrets:copy', (_e, name) => {
  if ((cfg.secrets || []).some((s) => s && s.name === name && secrets.kindOf(s) === 'file')) return { error: 'File secrets cannot be copied.' };
  const value = secrets.nameError(name) ? '' : config.getSecret(secrets.key(name));
  if (!value) return { error: 'No value is saved for ' + name + '.' };
  clearCopied();
  clipboard.writeText(value);
  copied = { value, timer: setTimeout(clearCopied, COPY_SECONDS * 1000) };
  return { ok: true, seconds: COPY_SECONDS };
});

// ---------- dialogs & shell ----------
ipcMain.handle('dialog:folder', async (_e, opts = {}) => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], defaultPath: expandHome(opts.defaultPath) });
  return r.canceled ? null : r.filePaths[0];
});
ipcMain.handle('dialog:files', async (_e, opts = {}) => {
  const r = await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'], defaultPath: expandHome(opts.defaultPath) });
  return r.canceled ? [] : r.filePaths;
});
ipcMain.handle('dialog:save', async (_e, opts = {}) => {
  const r = await dialog.showSaveDialog(win, { defaultPath: opts.defaultPath ? expandHome(opts.defaultPath) : undefined, filters: opts.filters });
  return r.canceled ? null : r.filePath;
});
ipcMain.handle('dialog:confirm', async (_e, { message, detail, ok }) => {
  const r = await dialog.showMessageBox(win, { type: 'question', buttons: [ok || 'OK', 'Cancel'], defaultId: 1, cancelId: 1, message, detail });
  return r.response === 0;
});
// Clone a git URL into a new folder under the default project folder (or `parent`).
ipcMain.handle('project:clone', async (_e, { url, parent } = {}) => {
  url = String(url || '').trim();
  if (!/^(https?:\/\/|ssh:\/\/|git:\/\/)[^\s]+$/.test(url) && !/^[\w.-]+@[\w.-]+:[^\s]+$/.test(url)) return { error: 'Not a git URL. Use https://…, ssh://… or git@host:owner/repo.git.' };
  const name = url.replace(/[/:]+$/, '').split(/[/:]/).pop().replace(/\.git$/, '');
  if (!/^[\w][\w.-]*$/.test(name)) return { error: 'Could not work out a folder name from that URL.' };
  const base = path.resolve(expandHome(parent || cfg.projectsDir) || path.join(os.homedir(), 'Codeome'));
  const dir = path.join(base, name);
  return clones.start({ url, base, dir });
});
ipcMain.handle('project:cloneCancel', (_e, { dir } = {}) => clones.cancel(dir));
ipcMain.handle('project:cloneList', () => clones.list());
ipcMain.handle('project:templates', () => ({ types: templates.TYPES, licenses: templates.LICENSES }));
ipcMain.handle('project:create', async (_e, { type, name, opts = {} } = {}) => {
  const base = path.resolve(expandHome(cfg.projectsDir || '~/Codeome'));
  return templates.create({ base, type, name, opts, fs, git });
});
ipcMain.handle('shell:open', (_e, url) => shell.openExternal(url));
ipcMain.handle('shell:reveal', (_e, p) => shell.showItemInFolder(p));
ipcMain.handle('shell:openPath', (_e, p) => shell.openPath(p));

// ---------- Inkscape ----------
const detectInkscape = async () => inkscape.writeStatus(await inkscape.detect({ configured: expandHome((cfg.figures || {}).inkscape || ''), shell: loginShell() }));
ipcMain.handle('inkscape:detect', () => detectInkscape());
// Opens a figure in Inkscape's own window. Only files Inkscape reads, and only ones that exist.
ipcMain.handle('inkscape:open', async (_e, file) => {
  try {
    if (typeof file !== 'string' || !path.isAbsolute(file) || !inkscape.OPENABLE.test(file)) return { error: 'Inkscape opens SVG, PDF, EPS and EMF files.' };
    if (!fs.existsSync(file)) return { error: 'That file no longer exists.' };
    const d = await detectInkscape();
    if (!d.path) return { error: 'Inkscape is not installed. Settings → Figures shows how to install it.' };
    const [cmd, args] = inkscape.openCommand(d.path, file);
    const r = await run(cmd, args, { timeout: 20000 });
    return r.code === 0 ? { ok: true } : { error: (r.stderr || 'Inkscape did not start.').trim().split('\n')[0] };
  } catch (e) { return { error: e.message }; }
});

// ---------- Google Docs ----------
// Google Drive sometimes fails the first read of a pointer file it has not fetched yet, so a failure is tried again.
ipcMain.handle('gdoc:open', async (_e, { id, path: file }) => {
  for (let i = 0; ; i++) {
    try { return gdoc.open(win, id, expandHome(file), send); } catch (e) {
      if (i === 2) return { error: String(e.message || e) };
      await new Promise((r) => setTimeout(r, 400));
    }
  }
});
ipcMain.handle('gdoc:reload', (_e, id) => gdoc.reload(id));
ipcMain.on('gdoc:place', (_e, { id, bounds }) => gdoc.place(id, bounds));
ipcMain.on('gdoc:dark', (_e, { id, on }) => gdoc.setDark(id, on));
ipcMain.on('gdoc:close', (_e, { id }) => gdoc.close(id, win));

// ---------- Browser tab ----------
ipcMain.handle('browser:open', (_e, { id, project }) => browser.open(win, id, send, project ? expandHome(project) : ''));
ipcMain.handle('browser:navigate', (_e, { id, url }) => browser.navigate(id, url));
ipcMain.on('browser:history', (_e, { id, action }) => browser.history(id, action));
ipcMain.handle('browser:newPage', (_e, { id, url }) => browser.newPage(id, url));
ipcMain.on('browser:switchPage', (_e, { id, pageId }) => browser.switchPage(id, pageId));
ipcMain.on('browser:closePage', (_e, { id, pageId }) => browser.closePage(id, pageId));
ipcMain.on('browser:place', (_e, { id, bounds }) => browser.place(id, bounds));
ipcMain.on('browser:close', (_e, { id }) => browser.close(id, win));

// ---------- local files ----------
ipcMain.handle('local:list', async (_e, dir) => {
  dir = expandHome(dir);
  try {
    const names = await fs.promises.readdir(dir);
    const entries = [];
    for (const name of names) {
      try {
        const st = await fs.promises.stat(path.join(dir, name));
        entries.push({ name, dir: st.isDirectory(), size: st.size, mtime: st.mtimeMs, birthtime: st.birthtimeMs });
      } catch { entries.push({ name, dir: false, size: 0, mtime: 0, broken: true }); }
    }
    entries.sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name));
    return { cwd: dir, entries };
  } catch (e) { return { error: String(e.message || e) }; }
});
ipcMain.handle('local:worktrees', async (_e, root) => {
  if (typeof root !== 'string' || !root) return { worktrees: [] };
  try {
    const project = expandHome(root);
    const realpath = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
    const r = await git(project, ['worktree', 'list', '--porcelain'], { timeout: 5000 });
    if (r.code !== 0) {
      if (/not a git repository|spawn git ENOENT/i.test(r.stderr)) return { worktrees: [] };
      return { error: (r.stderr || r.stdout || 'Could not list worktrees.').trim() };
    }
    return { root: realpath(project), worktrees: parseWorktrees(r.stdout)
      .filter((tree) => fs.existsSync(tree.path))
      .map((tree) => ({ ...tree, path: realpath(tree.path) })) };
  } catch (e) { return { error: String(e.message || e) }; }
});
// Find files under a project whose path ends with `rel`; newest first.
ipcMain.handle('local:find', async (_e, { root, rel }) => {
  root = expandHome(root);
  const tail = path.sep + rel.replace(/^\.?\//, '').split('/').join(path.sep);
  const skip = new Set(['node_modules', '.git', '__pycache__', '.venv', 'venv', '.snakemake', '.cache']);
  const hits = [];
  let seen = 0;
  const walk = async (dir, depth) => {
    if (depth > 8 || seen > 20000 || hits.length > 50) return;
    let ents;
    try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      seen++;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (!skip.has(e.name)) await walk(full, depth + 1); }
      else if ((path.sep + path.relative(root, full)).endsWith(tail)) {
        try { hits.push({ path: full, mtime: (await fs.promises.stat(full)).mtimeMs }); } catch {}
      }
    }
  };
  await walk(root, 0);
  hits.sort((a, b) => b.mtime - a.mtime);
  return hits.map((h) => h.path);
});
// Search a folder tree for files and folders whose path contains `query` (case-insensitive).
ipcMain.handle('local:search', async (_e, { root, query }) => {
  root = expandHome(root);
  const q = String(query || '').toLowerCase().trim();
  if (!q) return { results: [] };
  const skip = new Set(['node_modules', '.git', '__pycache__', '.venv', 'venv', '.snakemake', '.cache']);
  const results = [];
  let seen = 0, truncated = false;
  const walk = async (dir, depth) => {
    if (depth > 12) return;
    let ents;
    try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (truncated) return;
      if (++seen > 100000 || results.length >= 300) { truncated = true; return; }
      const full = path.join(dir, e.name);
      const rel = path.relative(root, full);
      if (rel.toLowerCase().includes(q)) results.push({ path: full, rel, dir: e.isDirectory() });
      if (e.isDirectory() && !skip.has(e.name)) await walk(full, depth + 1);
    }
  };
  await walk(root, 0);
  results.sort((a, b) => (path.basename(a.rel).toLowerCase().includes(q) ? 0 : 1) - (path.basename(b.rel).toLowerCase().includes(q) ? 0 : 1) || a.rel.length - b.rel.length);
  return { results, truncated };
});
ipcMain.handle('local:read', async (_e, p) => {
  try {
    const st = await fs.promises.stat(p);
    if (st.size > 20 * 1024 * 1024) return { error: 'File larger than 20 MB — open it with another app.' };
    return { content: await fs.promises.readFile(p, 'utf8') };
  } catch (e) { return { error: String(e.message || e) }; }
});
ipcMain.handle('local:write', async (_e, { path: p, content }) => {
  try { await fs.promises.writeFile(p, content, 'utf8'); return { ok: true }; } catch (e) { return { error: String(e.message || e) }; }
});
ipcMain.handle('local:mkdir', async (_e, p) => { try { await fs.promises.mkdir(p, { recursive: true }); return { ok: true }; } catch (e) { return { error: e.message }; } });
ipcMain.handle('local:rename', async (_e, { from, to }) => { try { await fs.promises.rename(from, to); return { ok: true }; } catch (e) { return { error: e.message }; } });
ipcMain.handle('local:trash', async (_e, p) => { try { await shell.trashItem(p); return { ok: true }; } catch (e) { return { error: e.message }; } });
ipcMain.handle('local:home', () => os.homedir());

// ---------- HPC ----------
// With Codeome's tunnel on, ssh to the HPC host goes through it (and direct when it isn't running).
function applyProxy() {
  const v = cfg.hpc.vpn;
  ssh.setProxy(cfg.hpc.host, v.mode === 'tunnel' ? setup.proxyCommand(setup.portOf(v)) : '');
}

ipcMain.handle('hpc:status', () => ssh.check(cfg.hpc.host));
ipcMain.handle('hpc:disconnect', () => ssh.disconnect(cfg.hpc.host));
ipcMain.handle('hpc:vpn', async () => {
  if (!platformTools.hpcSupported()) return { error: platformTools.HPC_UNSUPPORTED_MESSAGE, unsupported: true };
  const v = cfg.hpc.vpn;
  // While Codeome's own sign-in runs, the open port alone does not make it up (see setup.tunnelReady).
  if (v.mode === 'tunnel') return { known: true, tunnel: true, up: !(tunnel && !tunnel.ended && tunnelState.phase !== 'up') && await setup.portOpen(setup.portOf(v)) };
  const t = await setup.vpnTarget(cfg);
  if (!t) return { known: false };
  return { known: true, up: (await setup.probe(t.host, t.port)).result === 'ok', host: t.host };
});
ipcMain.handle('remote:list', (_e, dir) => ssh.list(cfg.hpc.host, dir));
ipcMain.handle('remote:read', (_e, p) => ssh.readFile(cfg.hpc.host, p));
ipcMain.handle('remote:write', (_e, { path: p, content }) => ssh.writeFile(cfg.hpc.host, p, content));
ipcMain.handle('remote:mkdir', async (_e, p) => { const r = await ssh.exec(cfg.hpc.host, `mkdir -p ${q(p)}`); return r.code === 0 ? { ok: true } : { error: r.stderr.trim() }; });
ipcMain.handle('remote:renameDevice', (_e, { id, label }) => remoteService.rename(id, label));
ipcMain.handle('remote:rename', async (_e, { from, to }) => {
  const r = await ssh.exec(cfg.hpc.host, `mv ${q(from)} ${q(to)}`); return r.code === 0 ? { ok: true } : { error: r.stderr.trim() };
});
ipcMain.handle('remote:delete', async (_e, p) => { const r = await ssh.exec(cfg.hpc.host, `rm -rf -- ${q(p)}`); return r.code === 0 ? { ok: true } : { error: r.stderr.trim() }; });
ipcMain.handle('remote:du', async (_e, p) => { const r = await ssh.exec(cfg.hpc.host, `du -sh ${q(p)} 2>/dev/null | cut -f1`, { timeout: 120000 }); return { size: r.stdout.trim() }; });
ipcMain.handle('remote:quota', async () => {
  const r = await ssh.exec(cfg.hpc.host, `(command -v lfs >/dev/null && lfs quota -h -u "$USER" "$HOME" 2>/dev/null) || quota -s 2>/dev/null || df -h "$HOME"`, { timeout: 20000 });
  return { text: r.stdout.trim() || r.stderr.trim() };
});

// Codeome's VPN tunnel runs without a terminal (see vpn.js); the window shows its prompts.
// A saved password goes from the Keychain straight to openconnect. One typed in a dialog
// is saved only once the tunnel is up, so a wrong one is never kept.
let tunnel = null, tunnelState = { phase: 'stopped' }, pendingPassword = '';
ipcMain.handle('vpn:start', () => {
  if (!platformTools.hpcSupported()) return { error: platformTools.HPC_UNSUPPORTED_MESSAGE, unsupported: true };
  if (tunnel && !tunnel.ended) return { ok: true, state: tunnel.state() };
  if (!pty) return { error: 'Terminal backend failed to load: ' + ptyError };
  const v = cfg.hpc.vpn;
  let command;
  try { command = setup.tunnelCommand(v); } catch (e) { return { error: e.message }; }
  pendingPassword = '';
  tunnel = vpn.start({
    spawn: () => pty.spawn(loginShell(), ['-l', '-c', command], { name: 'xterm-256color', cols: 200, rows: 30, cwd: os.homedir(), env: augmentedEnv({ TERM: 'xterm-256color' }) }),
    ready: setup.tunnelReady(cfg),
    user: v.user, password: config.getSecret('vpn:password'),
    emit: (s) => { tunnelState = s; send('vpn:state', s); },
    onUp: () => { if (pendingPassword) config.setSecret('vpn:password', pendingPassword); pendingPassword = ''; }
  });
  return { ok: true, state: tunnel.state() };
});
ipcMain.handle('vpn:answer', (_e, { id, value, save }) => {
  if (!tunnel) return false;
  const kind = tunnelState.prompt && tunnelState.prompt.kind;
  const ok = tunnel.answer(id, value);
  if (ok && kind === 'password') pendingPassword = save ? String(value) : '';
  return ok;
});
ipcMain.handle('vpn:stop', () => { if (tunnel) tunnel.stop(); return true; });
ipcMain.handle('vpn:state', () => tunnelState);
ipcMain.handle('vpn:log', () => (tunnel ? tunnel.log() : ''));

// The shared HPC and storage connections open without a terminal too (see login.js).
// A saved password goes from the Keychain straight to ssh; one typed in a dialog
// is saved only once the connection is up.
const logins = {};
const loginHost = (target) => (target === 'storage' ? sto() : cfg.hpc.host);
const loginSecret = (target) => target + ':password';
ipcMain.handle('login:start', (_e, target) => {
  if (!platformTools.hpcSupported()) return { error: platformTools.HPC_UNSUPPORTED_MESSAGE, unsupported: true };
  if (target !== 'hpc' && target !== 'storage') return { error: 'Unknown connection ' + target };
  const cur = logins[target];
  if (cur && !cur.session.ended) return { ok: true, state: cur.session.state() };
  if (!pty) return { error: 'Terminal backend failed to load: ' + ptyError };
  const host = loginHost(target), secret = loginSecret(target);
  if (!host) return { error: 'No host is set in Settings.' };
  const l = { state: { phase: 'starting' }, pending: '' };
  logins[target] = l;
  l.session = login.start({
    spawn: () => { ssh.clearStaleSockets(); return pty.spawn('ssh', ssh.masterArgs(host), { name: 'xterm-256color', cols: 200, rows: 30, cwd: os.homedir(), env: augmentedEnv({ TERM: 'xterm-256color' }) }); },
    verify: async () => (await ssh.check(host)).connected,
    password: secret ? config.getSecret(secret) : '',
    emit: (s) => { l.state = s; send('login:state', { target, ...s }); },
    onUp: () => { if (secret && l.pending) config.setSecret(secret, l.pending); l.pending = ''; if (target === 'hpc') syncAllSecretsQuietly(); }
  });
  return { ok: true, state: l.session.state() };
});
ipcMain.handle('login:answer', (_e, { target, id, value, save }) => {
  const l = logins[target];
  if (!l) return false;
  const kind = l.state.prompt && l.state.prompt.kind;
  const ok = l.session.answer(id, value);
  if (ok && kind === 'password') l.pending = save ? String(value) : '';
  return ok;
});
ipcMain.handle('login:stop', (_e, target) => { const l = logins[target]; if (l) l.session.stop(); return true; });
ipcMain.handle('login:state', (_e, target) => !platformTools.hpcSupported() ? { target, phase: 'failed', reason: platformTools.HPC_UNSUPPORTED_MESSAGE, unsupported: true } : (logins[target] ? { target, ...logins[target].state } : { target, phase: 'stopped' }));
ipcMain.handle('login:log', (_e, target) => (logins[target] ? logins[target].session.log() : ''));
const stopLogins = () => { for (const l of Object.values(logins)) l.session.stop(); };

ipcMain.handle('setup:status', () => platformTools.hpcSupported() ? setup.status(cfg, loginShell()) : { error: platformTools.HPC_UNSUPPORTED_MESSAGE, unsupported: true });
ipcMain.handle('setup:testVpn', () => setup.testVpn(cfg));
ipcMain.handle('setup:testLogin', async () => {
  if (!platformTools.hpcSupported()) return { error: platformTools.HPC_UNSUPPORTED_MESSAGE, unsupported: true };
  if (!cfg.hpc.host) return { result: 'nohost' };
  const r = await ssh.testLogin(cfg.hpc.host);
  return { result: setup.classifyLogin(r.code, r.stderr), detail: r.stderr.trim().split('\n').filter((l) => !/^Warning: Permanently added/.test(l)).slice(-2).join(' ') };
});
ipcMain.handle('setup:addHost', (_e, spec) => { try { return setup.addHost(spec); } catch (e) { return { error: e.message }; } });
ipcMain.handle('setup:install', (_e, tools) => { const ic = setup.installCommand(tools || []); return ic && { ...ic, brewInstall: setup.BREW_INSTALL }; });

// ---------- long-term storage (SFTP) ----------
const sto = () => sftp.target(cfg.storage.host, cfg.storage.user);
ipcMain.handle('storage:status', () => ssh.check(sto()));
ipcMain.handle('storage:disconnect', () => ssh.disconnect(sto()));
ipcMain.handle('storage:list', (_e, dir) => sftp.list(sto(), dir));
ipcMain.handle('storage:read', (_e, p) => sftp.readFile(sto(), p));
ipcMain.handle('storage:write', (_e, { path: p, content }) => sftp.writeFile(sto(), p, content));
ipcMain.handle('storage:mkdir', (_e, p) => sftp.mkdir(sto(), p));
ipcMain.handle('storage:rename', (_e, { from, to }) => sftp.rename(sto(), from, to));
ipcMain.handle('storage:delete', (_e, { path: p, dir }) => sftp.remove(sto(), p, dir));
ipcMain.handle('storage:fetch', (_e, p) => sftp.fetch(sto(), p));
// HPC ↔ storage copies run sftp on the HPC itself, in a terminal there.
ipcMain.handle('storage:hpcCommand', (_e, { direction, src, destDir }) => {
  if (!platformTools.hpcSupported()) return { error: platformTools.HPC_UNSUPPORTED_MESSAGE, unsupported: true };
  try { return { command: sftp.hpcCommand(cfg.storage.hpcHost || sto(), direction, src, destDir) }; } catch (e) { return { error: e.message }; }
});

let rsyncIsGnu = false;
if (platformTools.hpcSupported()) run('rsync', ['--version'], { timeout: 5000 }).then((r) => { rsyncIsGnu = /rsync\s+version\s+3/.test(r.stdout) && !/openrsync/.test(r.stdout); });

// Percent and rate from rsync's or sftp's progress output.
function progressOf(s) {
  const m = s.match(/(\d+)%[^\n\r]*?([\d.]+[kKMGT]?B\/s)?/g);
  if (!m) return null;
  const last = m[m.length - 1];
  return { pct: Number(last.match(/(\d+)%/)[1]), rate: (last.match(/([\d.]+[kKMGT]?B\/s)/) || [])[1] || '' };
}

// Transfers between this Mac and the HPC use rsync over the master connection
// (resumable and incremental); to and from the storage, sftp. A copy within this Mac
// is a local rsync, and one within the HPC a cp there.
// t: {id, from, to, src, destDir} with from/to in local | remote | storage. The queue
// (renderer/js/transfer.js) decides when each one starts, and names it.
ipcMain.handle('transfer:start', (_e, t) => {
  const id = /^tx\w+$/.test(t.id || '') && !transfers.has(t.id) ? t.id : 'tx' + Date.now() + Math.random().toString(36).slice(2, 6);
  const done = (code, error) => { transfers.delete(id); send('transfer:done', { id, code, error: code ? error : '' }); };
  if (!platformTools.hpcSupported() && (t.from !== 'local' || t.to !== 'local')) return { error: platformTools.HPC_UNSUPPORTED_MESSAGE, unsupported: true };
  const pair = [t.from, t.to].sort().join('-');
  const dest = t.destDir.replace(/\/?$/, '/');
  // A child process whose output carries the progress; its last lines explain a failure.
  const spawnTx = (cmd, args) => {
    const { spawn } = require('child_process');
    const child = spawn(platformTools.resolveExecutable(cmd, { env: augmentedEnv() }), args, { env: augmentedEnv() });
    transfers.set(id, { kill: (sig) => child.kill(sig) });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out = (out + d).slice(-2000); const p = progressOf(String(d)); if (p) send('transfer:progress', { id, ...p }); });
    child.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    child.on('close', (code) => done(code == null ? -1 : code, (err.trim() || out.trim()).split(/[\r\n]+/).slice(-2).join(' ')));
    child.on('error', (e) => done(-1, e.message));
    return { id };
  };
  if (pair === 'local-remote') {
    const host = cfg.hpc.host, up = t.from === 'local';
    // macOS ships openrsync, which lacks some GNU rsync flags; Homebrew rsync gets resumable transfers.
    return spawnTx('rsync', ['-a', ...(rsyncIsGnu ? ['--partial'] : []), '--progress', '-e', ssh.rsyncSshCommand(), up ? t.src : `${host}:${q(t.src)}`, up ? `${host}:${q(dest)}` : dest]);
  }
  if (pair === 'local-local') return spawnTx('rsync', ['-a', '--progress', t.src, dest]);
  // -tt: cancelling the copy here also ends the cp on the HPC.
  if (pair === 'remote-remote') return spawnTx('ssh', ssh.execArgs(cfg.hpc.host, `cp -a -- ${q(t.src)} ${q(dest)}`, ['-tt']));
  if (pair === 'local-storage') {
    if (!sto()) return { error: 'Set up the storage in Settings first.' };
    let batchFile;
    try {
      batchFile = path.join(cacheDir(), id + '.sftp');
      fs.writeFileSync(batchFile, sftp.transferBatch(t.from === 'local' ? 'up' : 'down', t.src, dest));
    } catch (e) { return { error: e.message }; }
    const args = sftp.transferArgs(sto(), batchFile);
    let out = '';
    const finish = (code) => { fs.rm(batchFile, { force: true }, () => {}); done(code, out.replace(/\r/g, '\n').split('\n').map((l) => l.trim()).filter((l) => l && !/^sftp>|%|^Progress meter/.test(l)).slice(-2).join(' ') || 'sftp exited with ' + code); };
    const onData = (d) => { out = (out + d).slice(-4000); const p = progressOf(String(d)); if (p) send('transfer:progress', { id, ...p }); };
    // sftp only draws its progress meter on a terminal.
    if (pty) {
      const p = pty.spawn('sftp', args, { name: 'xterm-256color', cols: 120, rows: 10, cwd: os.homedir(), env: augmentedEnv() });
      transfers.set(id, { kill: () => { try { p.kill(); } catch {} } });
      p.onData(onData);
      p.onExit(({ exitCode }) => finish(exitCode));
    } else {
      const { spawn } = require('child_process');
      const child = spawn('sftp', args, { env: augmentedEnv() });
      transfers.set(id, { kill: (sig) => child.kill(sig) });
      child.stdout.on('data', onData); child.stderr.on('data', onData);
      child.on('close', finish);
      child.on('error', (e) => done(-1, e.message));
    }
    return { id };
  }
  if (pair === 'remote-storage') return { error: 'Copies between the HPC and the storage run in an HPC terminal.' };
  return { error: 'Copying within the storage is not supported: SFTP has no copy.' };
});
ipcMain.handle('transfer:cancel', (_e, id) => { const c = transfers.get(id); if (c) c.kill('SIGINT'); return true; });

// ---------- Slurm ----------
ipcMain.handle('slurm:queue', () => slurm.queue(cfg.hpc.host));
ipcMain.handle('slurm:history', () => slurm.history(cfg.hpc.host, cfg.slurm.historyDays));
ipcMain.handle('slurm:details', (_e, id) => slurm.details(cfg.hpc.host, id));
ipcMain.handle('slurm:tail', (_e, { file, lines }) => slurm.tail(cfg.hpc.host, file, lines));
ipcMain.handle('slurm:cancel', (_e, id) => slurm.cancel(cfg.hpc.host, id));
ipcMain.handle('slurm:submit', (_e, p, tag) => slurm.submit(cfg.hpc.host, p, tag));
ipcMain.handle('slurm:tag', (_e, project) => slurm.projectTag(project));
ipcMain.handle('slurm:partitions', () => slurm.partitions(cfg.hpc.host));
ipcMain.handle('slurm:resources', () => slurm.resources(cfg.hpc.host));

// ---------- Preview / rendering ----------
const cacheDir = () => { const d = path.join(app.getPath('userData'), 'preview-cache'); fs.mkdirSync(d, { recursive: true }); return d; };

ipcMain.handle('preview:render', async (_e, file) => {
  const ext = path.extname(file).toLowerCase();
  const dir = path.dirname(file);
  const stem = path.basename(file, ext);
  let r;
  if (ext === '.qmd' || ext === '.ipynb' || ((ext === '.rmd' || ext === '.md') && !!whichSync('quarto') && ext !== '.rmd')) {
    r = await run('quarto', ['render', file, '--to', 'html'], { cwd: dir, timeout: 15 * 60000, onStderr: (s) => send('preview:log', s), onStdout: (s) => send('preview:log', s) });
  } else if (ext === '.rmd') {
    r = await run('Rscript', ['-e', `rmarkdown::render(${JSON.stringify(file)}, output_format = "html_document")`], { cwd: dir, timeout: 15 * 60000, onStderr: (s) => send('preview:log', s), onStdout: (s) => send('preview:log', s) });
  } else return { error: 'Nothing to render for ' + ext };
  const out = path.join(dir, stem + '.html');
  if (r.code !== 0) return { error: (r.stderr || r.stdout).split('\n').slice(-25).join('\n') };
  if (!fs.existsSync(out)) return { error: 'Render finished but no HTML found at ' + out };
  return { html: out };
});

ipcMain.handle('preview:fetchRemote', async (_e, remotePath) => {
  if (!platformTools.hpcSupported()) return { error: platformTools.HPC_UNSUPPORTED_MESSAGE, unsupported: true };
  const dest = path.join(cacheDir(), Date.now() + '-' + path.basename(remotePath));
  const r = await run('scp', ['-o', `ControlPath=${ssh.CONTROL_PATH}`, '-o', 'ControlMaster=no', `${cfg.hpc.host}:${remotePath}`, dest], { timeout: 10 * 60000 });
  if (r.code !== 0) return { error: r.stderr.trim() };
  return { local: dest };
});

// ---------- Git & GitHub ----------
async function git(cwd, args, opts = {}) { return run('git', args, { cwd, timeout: opts.timeout || 60000, env: opts.env }); }
// The folders git and gh may run in: the open projects, and the active one while it is not listed yet.
function openRoots() { return [...(cfg.openProjects || []), cfg.activeProject].filter((p) => typeof p === 'string' && p && !scratch.isScratch(p) && !clones.has(p) && !(cfg.cloneUrls || {})[p]); }
function accountContext(root) { return github.contextFor({ accounts: cfg.gitAccounts, bindings: cfg.projectAccounts }, root, config.getSecret); }
ipcMain.handle('git:status', async (_e, cwd) => {
  if (!github.inProject(cwd, openRoots())) return { error: 'Choose an open project.' };
  const top = await git(cwd, ['rev-parse', '--show-toplevel']);
  if (top.code !== 0) return { repo: false };
  const root = top.stdout.trim();
  if (!github.inProject(root, openRoots())) return { error: 'Choose an open project.' };
  // A bound account that cannot be used must not hide the repository: the view shows the reason and lets you change it.
  let ctx = null, accountError = null;
  try { ctx = accountContext(root); } catch (e) { accountError = String(e.message || e); }
  const st = await git(root, ['status', '--porcelain=v1', '-b', '-uall']);
  const lines = st.stdout.split('\n').filter(Boolean);
  const head = (lines.shift() || '').replace(/^## /, '');
  const files = lines.map((l) => ({ x: l[0], y: l[1], path: l.slice(3).replace(/^.* -> /, '') }));
  const remote = (await git(root, ['remote', 'get-url', 'origin'])).stdout.trim();
  const log = (await git(root, ['log', '-n', '15', '--pretty=format:%h\t%s\t%an\t%cr'])).stdout.split('\n').filter(Boolean).map((l) => { const [h, s, a, t] = l.split('\t'); return { hash: h, subject: s, author: a, when: t }; });
  const ghCall = github.ghInvocation(ctx, ['auth', 'status', ...(ctx && ctx.account.host !== 'github.com' ? ['--hostname', ctx.account.host] : [])]);
  const gh = await run('gh', ghCall.args, { timeout: 8000, env: ghCall.env });
  return { repo: true, root, head, files, remote, log, gh: gh.code === 0,
    accountId: Object.hasOwn(cfg.projectAccounts, root) ? cfg.projectAccounts[root] : null, accountError,
    ...(ctx ? { account: { id: ctx.account.id, login: ctx.account.login, host: ctx.account.host, status: ctx.account.status } } : {}) };
});
// Cheap check for the rail marker: how many paths have uncommitted changes.
ipcMain.handle('git:dirty', async (_e, cwd) => {
  const st = await git(cwd, ['status', '--porcelain=v1', '-unormal'], { timeout: 15000 });
  if (st.code !== 0) return { repo: false, changes: 0 };
  return { repo: true, changes: st.stdout.split('\n').filter(Boolean).length };
});
ipcMain.handle('git:diff', async (_e, { root, file, staged }) => {
  const r = await git(root, ['diff', ...(staged ? ['--cached'] : []), '--', file]);
  if (r.stdout) return { diff: r.stdout };
  // untracked file: show it as all-new
  const p = path.join(root, file);
  try { return { diff: (await fs.promises.readFile(p, 'utf8')).split('\n').map((l) => '+' + l).join('\n'), untracked: true }; } catch { return { diff: '' }; }
});
ipcMain.handle('git:show', async (_e, { root, file }) => { const r = await git(root, ['show', `HEAD:${file}`]); return { content: r.code === 0 ? r.stdout : '' }; });
ipcMain.handle('git:run', async (_e, { root, args }) => {
  const error = github.checkGitArgs(args);
  if (error) return { error };
  if (!github.inProject(root, openRoots())) return { error: 'Choose an open project.' };
  let ctx;
  if (['push', 'pull', 'fetch'].includes(args[0])) {
    try { ctx = accountContext(root); } catch (e) { return { error: String(e.message || e) }; }
  }
  const invocation = github.gitInvocation(ctx, args);
  const r = await git(root, invocation.args, { timeout: 180000, env: invocation.env });
  const token = invocation.env.CODEOME_GIT_TOKEN;
  const stdout = token ? github.redact(r.stdout, [token]) : r.stdout;
  const stderr = token ? github.redact(r.stderr, [token]) : r.stderr;
  return r.code === 0 ? { ok: true, out: (stdout + stderr).trim() } : { error: (stderr || stdout).trim() };
});
ipcMain.handle('gh:run', async (_e, { root, args }) => {
  const error = github.checkGhArgs(args);
  if (error) return { error };
  if (!github.inProject(root, openRoots())) return { error: 'Choose an open project.' };
  let ctx;
  if (args[0] !== 'browse') {
    try { ctx = accountContext(root); } catch (e) { return { error: String(e.message || e) }; }
  }
  const invocation = github.ghInvocation(ctx, args);
  const r = await run('gh', invocation.args, { cwd: root, timeout: 180000, env: invocation.env });
  const token = invocation.env.CODEOME_GIT_TOKEN;
  const stdout = token ? github.redact(r.stdout, [token]) : r.stdout;
  const stderr = token ? github.redact(r.stderr, [token]) : r.stderr;
  return r.code === 0 ? { ok: true, out: (stdout + stderr).trim() } : { error: (stderr || stdout).trim() };
});

// ---------- Zenodo ----------
function zArgs() { const t = config.getSecret('zenodo:' + (cfg.zenodo.sandbox ? 'sandbox' : 'prod')); if (!t) throw new Error('Add your Zenodo token in Settings.'); return [t, cfg.zenodo.sandbox]; }
const wrap = (fn) => async (_e, ...a) => { try { return { data: await fn(...a) }; } catch (e) { return { error: String(e.message || e) }; } };
ipcMain.handle('zenodo:list', wrap(() => zenodo.list(...zArgs())));
ipcMain.handle('zenodo:create', wrap((meta) => zenodo.create(...zArgs(), meta)));
ipcMain.handle('zenodo:update', wrap(({ id, metadata }) => zenodo.update(...zArgs(), id, metadata)));
ipcMain.handle('zenodo:upload', wrap(({ id, file }) => zenodo.upload(...zArgs(), id, file, (p) => send('zenodo:progress', { id, file, p }))));
ipcMain.handle('zenodo:publish', wrap((id) => zenodo.publish(...zArgs(), id)));
ipcMain.handle('zenodo:newVersion', wrap((id) => zenodo.newVersion(...zArgs(), id)));

// ---------- GitHub issue inbox ----------
function issueRoot(project) {
  if (typeof project !== 'string' || ['__proto__', 'constructor', 'hasOwnProperty'].includes(project) ||
      !github.inProject(project, openRoots()) ||
      !openRoots().some((root) => path.resolve(root) === path.resolve(project))) throw new Error('Choose an open project.');
  return path.resolve(project);
}
function issueCounts() {
  return Object.fromEntries([...new Set(openRoots().map((root) => path.resolve(root)))].map((project) => [project, issueStore.unseenCount(project)]));
}
function issueChanged(project) { send('issues:changed', { project, counts: issueCounts() }); remoteService.issuesChanged(); }
async function assessIssue(project, number, { automatic = false } = {}) {
  if (triagingIssue) throw new Error('An issue is already being assessed.');
  const issue = issueStore.list(project).find((item) => item.number === number);
  if (!issue) throw new Error('Issue not found.');
  if (!automatic && issue.triage && !issueStore.needsTriage(project, number)) throw new Error('Issue has already been assessed.');
  if (!issueStore.recordTriageRun(cfg.issues.dailyTriageCap)) throw new Error('Daily triage limit reached');
  if (automatic) issueStore.markAutoTriaged(project, number);
  triagingIssue = { project, number };
  let finish;
  triagingDone = new Promise((resolve) => { finish = resolve; });
  try {
    issueChanged(project);
    const acct = launchOn('claude', null, cliCmd('claude'));
    const dir = (cfg.accounts.claude.list.find((a) => a.name === acct.info.name) || {}).dir || '';
    const env = { ...acct.env };
    if (!dir) for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'])
      if (process.env[key]) env[key] = process.env[key];
    const result = await triageIssue({ issue, project, oneShot: (engine, options) => oneShot(engine, {
      ...options, bin: cliCmd(engine), dir
    }), model: cfg.issues.model, env, timeoutMs: 90000 });
    if (result.error) return result;
    const current = issueStore.list(project).find((item) => item.number === number);
    if (!current || current.updatedAt !== issue.updatedAt || current.title !== issue.title ||
        current.body !== issue.body || JSON.stringify(current.labels) !== JSON.stringify(issue.labels))
      return { error: 'Issue changed during assessment.' };
    return issueStore.setTriage(project, number, result);
  } catch { return { error: 'Could not assess this issue.' }; }
  finally { triagingIssue = null; try { issueChanged(project); } finally { finish(); } }
}
async function triageNewIssues(project, numbers) {
  const cap = cfg.issues?.triageCap ?? 3;
  if (!cap) return;
  const pending = new Set(numbers);
  const items = issueStore.list(project).filter((item) => pending.has(item.number) && !item.triage && !item.autoTriaged &&
    (cfg.issues.autoTriageOutsiders !== false || item.authorAssociation !== 'NONE'));
  for (const item of items.slice(0, cap)) {
    if (triagingIssue) await triagingDone;
    const current = issueStore.list(project).find((entry) => entry.number === item.number);
    if (!current || current.triage || current.autoTriaged || issueStore.triageRunCount() >= cfg.issues.dailyTriageCap) continue;
    await assessIssue(project, item.number, { automatic: true });
  }
}
function notifyNewIssues(project, { added } = {}) {
  if (!cfg.issues?.notify || !added?.length) return;
  remoteService.notifyIssues(project, added.length);
  if (!win || win.isDestroyed() || win.isFocused() || !Notification.isSupported()) return;
  try {
    const notification = new Notification({ title: 'Codeome', body: issueNotificationText(project, added.length) });
    notification.on('click', () => {
      if (!win || win.isDestroyed()) return;
      win.show();
      win.focus();
      send('issues:open', { project });
    });
    notification.show();
  } catch { /* OS notifications are optional. */ }
}
function validNotifySender(event) {
  return !!win && !win.isDestroyed() && event?.sender === win.webContents &&
    event.senderFrame === win.webContents.mainFrame;
}
const activeChatNotifications = new Set();
let lastTest = -Infinity;
function notifyAllowed(settings, kind) {
  const eventKind = kind === 'error' ? 'finished' : kind;
  return settings.enabled && settings.events[eventKind] && !notifySettings.isQuiet(settings.quietHours, new Date()) &&
    (!settings.onlyUnfocused || (win && !win.isDestroyed() && !win.isFocused())) && Notification.isSupported();
}
function showChatNotification(chatId, kind, merged = false) {
  const session = chats.get(chatId);
  if (!session || typeof session.cwd !== 'string') return false;
  const settings = notifySettings.effective(cfg, session.cwd);
  if (!notifyAllowed(settings, kind)) return false;
  let notification;
  try {
    notification = new Notification({ title: 'Codeome',
      body: notifySettings.body(session.cwd, kind, merged), silent: !settings.sound });
    notification.on('click', () => {
      activeChatNotifications.delete(notification);
      try {
        if (!win || win.isDestroyed()) return;
        win.show();
        win.focus();
        send('notify:open', { chatId });
      } catch { /* OS notifications are optional. */ }
    });
    notification.on('close', () => activeChatNotifications.delete(notification));
    if (activeChatNotifications.size >= 50) activeChatNotifications.delete(activeChatNotifications.values().next().value);
    activeChatNotifications.add(notification);
    notification.show();
    return true;
  } catch { if (notification) activeChatNotifications.delete(notification); return false; }
}
ipcMain.handle('notify:show', (event, payload) => {
  if (!validNotifySender(event) || !payload || typeof payload !== 'object' || Array.isArray(payload) ||
      typeof payload.chatId !== 'string' || payload.chatId.length > 128 ||
      !/^[A-Za-z0-9_-]+$/.test(payload.chatId) || !chats.has(payload.chatId) ||
      !['finished', 'error', 'ask', 'approval', 'incoming'].includes(payload.kind)) return { ok: false };
  const settings = notifySettings.effective(cfg, chats.get(payload.chatId).cwd);
  if (!notifyAllowed(settings, payload.kind)) return { ok: false };
  notifyThrottle.push(payload.chatId, settings.minSeconds, { kind: payload.kind });
  return { ok: true };
});
ipcMain.handle('notify:test', (event, _payload) => {
  if (!validNotifySender(event)) return { ok: false, supported: false };
  const supported = Notification.isSupported();
  if (!supported) return { ok: false, supported };
  const now = Date.now();
  if (now - lastTest < 2000) return { ok: false, supported, throttled: true };
  try {
    new Notification({ title: 'Codeome', body: 'test notification' }).show();
    lastTest = now;
    return { ok: true, supported };
  } catch { return { ok: false, supported }; }
});
ipcMain.handle('issues:list', wrap(({ project }) => {
  project = issueRoot(project);
  return { items: issueStore.list(project).map((item) => ({ ...item,
    triaging: triagingIssue?.project === project && triagingIssue.number === item.number,
    triageStale: !!item.triage && issueStore.needsTriage(project, item.number) })), settings: { global: cfg.issues,
    project: cfg.projectIssues[project] || { enabled: false, enabledAt: null } }, lastError: issuePoller.lastError(project) };
}));
ipcMain.handle('issues:refresh', wrap(async ({ project }) => issuePoller.refresh(issueRoot(project), { force: true })));
ipcMain.handle('issues:assess', wrap(({ project, number }) => {
  project = issueRoot(project);
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error('Issue number must be a positive integer.');
  if (!cfg.issues.enabled || !cfg.projectIssues[project]?.enabled) throw new Error('Issue inbox is disabled for this project.');
  return assessIssue(project, number);
}));
ipcMain.handle('issues:startWork', wrap(({ project, number, force }) => {
  project = issueRoot(project);
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error('Issue number must be a positive integer.');
  const item = issueStore.list(project).find((entry) => entry.number === number);
  if (!item) throw new Error('Issue not found.');
  if (item.triage && issueStore.needsTriage(project, number)) throw new Error('Issue assessment is stale. Re-Assess before starting work.');
  if (item.triage && !['fix', 'plan'].includes(item.triage.action)) throw new Error('This issue assessment does not call for starting work.');
  if (!item.triage && force !== true) throw new Error('Assess this issue first, or explicitly start without assessment.');
  return { prompt: buildStartWorkPrompt({ item, project, nonce: crypto.randomBytes(16).toString('hex') }),
    title: `Issue #${number}: ${String(item.title || '').replace(/[\x00-\x1f\x7f-\x9f\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, '').slice(0, 60)}` };
}));
ipcMain.handle('issues:setStatus', wrap(({ project, number, status, until, chat }) => {
  project = issueRoot(project);
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error('Issue number must be a positive integer.');
  if (chat !== undefined && (status !== 'in-progress' || typeof chat !== 'string' ||
      !/^[\w-]{1,64}$/.test(chat))) throw new Error('Invalid issue chat ID.');
  const item = issueStore.setStatus(project, number, status, { until, chat });
  issueChanged(project);
  return item;
}));
ipcMain.handle('issues:comment', wrap(async ({ project, number, body }) => {
  project = issueRoot(project);
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error('Issue number must be a positive integer.');
  if (typeof body !== 'string' || !body.trim() || body.length > 65000)
    throw new Error('Comment body must contain 1 to 65000 characters and not be blank.');
  if (!issueStore.list(project).some((item) => item.number === number)) throw new Error('Issue not found.');
  const key = project + ':' + number;
  const now = Date.now();
  for (const [commentKey, time] of lastIssueComments) {
    if (now - time >= 10000) lastIssueComments.delete(commentKey);
  }
  if (now - (lastIssueComments.get(key) || 0) < 10000) throw new Error('Wait 10 seconds before commenting on this issue again.');
  lastIssueComments.set(key, now);
  const result = await commentOnIssue({ store: accountStore(), root: project, getSecret: config.getSecret,
    fetch, run, number, body });
  if (!result) throw new Error('Could not find a GitHub account and remote for this project.');
  if (result.error) throw new Error(result.error.message);
  try {
    issueStore.setStatus(project, number, 'done');
    issueChanged(project);
  } catch {} // The comment is already posted; keep its URL as the result.
  return { url: result.url };
}));
ipcMain.handle('issues:markSeen', wrap(({ project, numbers }) => {
  project = issueRoot(project);
  if (!Array.isArray(numbers) || !numbers.every((number) => Number.isSafeInteger(number) && number > 0))
    throw new Error('Issue numbers must be positive integers.');
  issueStore.markSeen(project, numbers);
  issueChanged(project);
  return true;
}));
ipcMain.handle('issues:enable', wrap(({ project, enabled }) => {
  project = issueRoot(project);
  if (typeof enabled !== 'boolean') throw new Error('Issue setting must be enabled or disabled.');
  if (enabled && !issueStore.pollState(project).enabledAt) issueStore.enable(project);
  if (!enabled) issueStore.disable(project);
  cfg.projectIssues[project] = { enabled, enabledAt: enabled ? issueStore.pollState(project).enabledAt : null };
  cfg = config.save(cfg);
  issuePoller.reset(project);
  if (enabled) issuePoller.refresh(project, { force: true });
  issueChanged(project);
  return cfg.projectIssues[project];
}));
ipcMain.handle('issues:counts', wrap(() => issueCounts()));

// ---------- GitHub accounts ----------
function accountStore() { return { accounts: cfg.gitAccounts, bindings: cfg.projectAccounts }; }
function saveAccounts(store) {
  cfg.gitAccounts = store.accounts;
  cfg.projectAccounts = store.bindings;
  cfg = config.save(cfg);
}
function projectRoot(root) {
  if (!github.inProject(root, openRoots())) throw new Error('Choose an open project.');
  return path.resolve(root);
}
async function addGitAccount({ provider: providerId, host, token }) {
  if (typeof token !== 'string' || !token.trim()) throw new Error('Enter a GitHub token.');
  token = token.trim();
  if (!config.secretsEncrypted()) throw new Error('GitHub accounts require encrypted secret storage on this device.');
  try {
    const result = await github.provider(providerId).validate(token, host, { fetch });
    if (result.status === 'invalid' || result.status === 'error') throw new Error(result.message || 'GitHub rejected the token.');
    if (typeof result.login !== 'string' || !result.login.trim()) throw new Error('GitHub did not return an account login.');
    const id = crypto.randomUUID();
    const added = github.addAccount(accountStore(), { provider: providerId, host, login: result.login, status: result.status, scopes: result.scopes, checkedAt: new Date().toISOString() }, id);
    config.setSecret('github:' + id, token);
    saveAccounts(added.store);
    return { ...github.publicView(added.account), ...(result.warnings ? { warnings: result.warnings } : {}) };
  } catch (e) { throw new Error(github.redact(String(e.message || e), [token])); }
}
ipcMain.handle('gitacct:list', wrap(() => ({ accounts: cfg.gitAccounts.map(github.publicView), bindings: { ...cfg.projectAccounts } })));
ipcMain.handle('gitacct:add', wrap(addGitAccount));
ipcMain.handle('gitacct:validate', wrap(async ({ id }) => {
  const account = cfg.gitAccounts.find((a) => a.id === id);
  if (!account) throw new Error('GitHub account not found.');
  const token = config.getSecret('github:' + id);
  if (!token) throw new Error('GitHub token is missing for this account.');
  let result;
  try { result = await github.provider(account.provider).validate(token, account.host, { fetch }); }
  catch (e) { throw new Error(github.redact(String(e.message || e), [token])); }
  if (result.status === 'error') throw new Error('Could not reach GitHub. Try again later.');
  const updated = { ...account, status: result.status, login: result.login || account.login, scopes: result.scopes, checkedAt: new Date().toISOString() };
  saveAccounts({ ...accountStore(), accounts: cfg.gitAccounts.map((a) => a.id === id ? updated : a) });
  return github.publicView(updated);
}));
ipcMain.handle('gitacct:remove', wrap(({ id }) => {
  if (typeof id !== 'string' || !cfg.gitAccounts.some((account) => account.id === id)) throw new Error('GitHub account not found.');
  saveAccounts(github.removeAccount(accountStore(), id));
  config.setSecret('github:' + id, '');
  return true;
}));
ipcMain.handle('gitacct:import-gh', wrap(async ({ host = 'github.com' } = {}) => {
  const error = github.checkHost(host);
  if (error) throw new Error('Invalid GitHub host: ' + error);
  if (!config.secretsEncrypted()) throw new Error('GitHub accounts require encrypted secret storage on this device.');
  const r = await run('gh', ['auth', 'token', '--hostname', host], { timeout: 10000 });
  if (r.code !== 0 || !r.stdout.trim()) throw new Error('gh is not signed in for that host.');
  return addGitAccount({ provider: 'github', host, token: r.stdout.trim() });
}));
ipcMain.handle('gitacct:bind', wrap(({ root, id }) => {
  root = projectRoot(root);
  const store = github.bind(accountStore(), root, id);
  saveAccounts(store);
  return Object.hasOwn(store.bindings, root) ? store.bindings[root] : null;
}));
async function gitIdentity(root) {
  const get = async (local, key) => {
    const args = ['config', ...(local ? ['--local'] : []), '--get', key];
    const r = await run('git', args, { cwd: root, timeout: 10000 });
    if (r.code !== 0 && r.code !== 1) throw new Error((r.stderr || 'Could not read git identity.').trim());
    return r.code === 0 ? r.stdout.trim() : '';
  };
  const [name, email, effectiveName, effectiveEmail] = await Promise.all([
    get(true, 'user.name'), get(true, 'user.email'), get(false, 'user.name'), get(false, 'user.email')
  ]);
  return { name, email, effectiveName, effectiveEmail };
}
ipcMain.handle('gitacct:identity-get', wrap(({ root }) => gitIdentity(projectRoot(root))));
ipcMain.handle('gitacct:identity-set', wrap(async ({ root, name, email }) => {
  root = projectRoot(root);
  for (const value of [name, email]) {
    if (typeof value !== 'string' || /[\0\r\n]/.test(value) || value.length > 256) throw new Error('Git identity values must be at most 256 characters without NUL or newlines.');
  }
  name = name.trim(); email = email.trim();
  if (name.startsWith('-') || email.startsWith('-')) throw new Error('Git identity values must not start with a hyphen.');
  for (const [key, value] of [['user.name', name], ['user.email', email]]) {
    const r = await run('git', ['config', '--local', ...(value ? [key, value] : ['--unset', key])], { cwd: root, timeout: 10000 });
    if (r.code !== 0 && !(r.code === 5 && !value)) throw new Error('Could not set ' + key + ': ' + (r.stderr || 'git config failed.').trim());
  }
  return gitIdentity(root);
}));

// ---------- Python packages ----------
ipcMain.handle('pip:list', async (_e, { where, python, cwd }) => {
  const cmd = `${where !== 'hpc' && platformTools.isWin ? (/^py\s+-3$/.test(python) ? 'py -3' : q(platformTools.toPosixForShell(python))) : python} -m pip list --format=json --disable-pip-version-check`;
  const r = where === 'hpc' ? await ssh.exec(cfg.hpc.host, `bash -lc ${q(cmd)}`, { timeout: 60000 })
    : await run(loginShell(), ['-l', '-c', cmd], { cwd: expandHome(cwd), timeout: 60000 });
  try { return { packages: JSON.parse(r.stdout.trim().split('\n').pop()) }; } catch { return { error: (r.stderr || r.stdout || 'pip failed').trim() }; }
});

// ---------- R: plots and packages ----------
const rWhere = (where) => (where === 'hpc' ? cfg.hpc.host : null);
ipcMain.handle('plots:install', async (_e, where) => { try { return await rtools.install(where, rWhere(where)); } catch (e) { return { error: e.message }; } });
ipcMain.handle('plots:canvas', async (_e, { where, text }) => { try { return await rtools.setCanvas(where, rWhere(where), text); } catch (e) { return { error: e.message }; } });
ipcMain.handle('plots:render', async (_e, o) => {
  try {
    const d = path.join(cacheDir(), 'plots'); fs.mkdirSync(d, { recursive: true });
    return await rtools.render(o, { host: rWhere(o.where), cacheDir: d, shell: loginShell(), rcmd: o.where === 'hpc' ? cfg.r.remote : cfg.r.local });
  } catch (e) { return { error: e.message }; }
});
ipcMain.handle('plots:copy', async (_e, p) => {
  try {
    if (path.extname(p).toLowerCase() !== '.png') return { error: 'Only PNG images can be copied.' };
    await clipboard.write([new ClipboardItem({ 'image/png': new Blob([fs.readFileSync(p)], { type: 'image/png' }) })]);
    return { ok: true };
  } catch (e) { return { error: 'Could not copy the image: ' + e.message }; }
});
ipcMain.handle('rpkg:list', async (_e, { where, cwd, outdated }) => {
  try {
    const inst = await rtools.install(where, rWhere(where));
    if (inst.error) return inst;
    return await rtools.listPackages({ where, outdated, cwd: where === 'hpc' ? cwd : expandHome(cwd), host: rWhere(where), shell: loginShell(),
      rcmd: (where === 'hpc' ? cfg.r.remote : cfg.r.local) || 'R --no-save --quiet' });
  } catch (e) { return { error: e.message }; }
});
ipcMain.handle('pypi:hasToken', (_e, which) => config.hasSecret('pypi:' + which));

// ---------- agent kit & jobs ----------
ipcMain.handle('kit:status', (_e, project) => { try { return kit.status(project); } catch (e) { return { error: e.message }; } });
ipcMain.handle('kit:install', (_e, { project, groups }) => { try { return kit.install(project, { groups }); } catch (e) { return { error: e.message }; } });
// Global agents and skills are the ones in the active Claude account's folder (each account has its own).
const claudeAccount = () => { const c = cfg.accounts.claude; return c.list.find((a) => a.name === c.active) || c.list[0] || { name: 'Default', dir: '' }; };
const claudeDir = () => expandHome(claudeAccount().dir || usage.DEFAULT_DIR.claude);
const claudeAccountDirs = () => [...new Set((cfg.accounts.claude.list.length ? cfg.accounts.claude.list : [{ dir: '' }])
  .map((a) => expandHome(a.dir || usage.DEFAULT_DIR.claude)))];
function mirrorGeneralQuietly() {
  try { kit.mirrorGeneral({ home: usage.home(), accountDirs: claudeAccountDirs() }); } catch (e) { console.error('general agent mirror', e); }
}
ipcMain.handle('skills:list', (_e, project) => { try { return { skills: kit.skillList(project, claudeDir()) }; } catch (e) { return { error: e.message }; } });
ipcMain.handle('instructions:status', (_e, project) => { try { return instructions.status(project); } catch (e) { return { error: e.message }; } });
ipcMain.handle('instructions:ensure', (_e, project) => { try { return instructions.ensure(project); } catch (e) { return { error: e.message }; } });
ipcMain.handle('instructions:defaults', (_e, args) => {
  try {
    const { type, description } = args || {};
    return instructions.answerDefaults(type, description);
  } catch (e) { return { error: e.message }; }
});
ipcMain.handle('instructions:create', (_e, args) => {
  try {
    const { project, answers, name } = args || {};
    if (typeof project !== 'string' || !path.isAbsolute(project)) return { error: 'Project must be an absolute path.' };
    const projectInfo = fs.statSync(project, { throwIfNoEntry: false });
    if (!projectInfo || !projectInfo.isDirectory()) return { error: 'Project must be an existing directory.' };
    if (!answers || typeof answers !== 'object' || Array.isArray(answers) ||
        (Object.getPrototypeOf(answers) !== Object.prototype && Object.getPrototypeOf(answers) !== null)) {
      return { error: 'Answers must be a plain object.' };
    }
    if (name !== undefined && typeof name !== 'string') return { error: 'Name must be a string.' };
    return instructions.createFromAnswers(project, answers, name);
  } catch (e) { return { error: e.message }; }
});
ipcMain.handle('agents:list', (_e, project) => { try { return { agents: kit.agents(project, claudeDir()) }; } catch (e) { return { error: e.message }; } });
ipcMain.handle('agents:create', (_e, args) => {
  try {
    const { scope, project, name, description, engine, tools, body } = args;
    const result = kit.createAgent({ scope, project, name, description, engine, tools, body, home: usage.home() });
    if (scope === 'general' && !result.error) result.mirror = kit.mirrorGeneral({ home: usage.home(), accountDirs: claudeAccountDirs() });
    return result;
  } catch (e) { return { error: e.message }; }
});
ipcMain.handle('agents:promote', (_e, args) => {
  try {
    const { project, name, toGeneral, toProjects } = args;
    const known = new Set([...(cfg.openProjects || []), ...((cfg.projectLinks || {})[project] || [])].filter((p) => p !== project));
    const targets = Array.isArray(toProjects) ? toProjects : [];
    const accepted = targets.filter((p) => known.has(p));
    const result = kit.promoteAgent({ project, name, toGeneral, toProjects: accepted, home: usage.home(), accountDirs: claudeAccountDirs() });
    for (const p of targets) if (!known.has(p)) result.projects[p] = { error: 'Not a known project' };
    return result;
  } catch (e) { return { error: e.message }; }
});
ipcMain.handle('general:agents', () => { try { return kit.generalAgents(usage.home()); } catch (e) { return { error: e.message }; } });
ipcMain.handle('general:sync', () => { try { return kit.mirrorGeneral({ home: usage.home(), accountDirs: claudeAccountDirs() }); } catch (e) { return { error: e.message }; } });
ipcMain.handle('global:list', (_e, project) => {
  try { const dir = claudeDir(); return { dir, account: claudeAccount().name, accounts: cfg.accounts.claude.list.length, agents: kit.globalAgents(dir, project), skills: kit.globalSkills(dir, project) }; }
  catch (e) { return { error: e.message }; }
});
ipcMain.handle('global:setAgent', (_e, { project, name, patch }) => { try { return { agent: kit.setGlobalAgent(claudeDir(), name, patch, project) }; } catch (e) { return { error: e.message }; } });
ipcMain.handle('agents:set', (_e, { project, name, patch }) => { try { return { agent: kit.setAgent(project, name, patch) }; } catch (e) { return { error: e.message }; } });
ipcMain.handle('agents:models', () => {
  const c = cfg.accounts.codex;
  const acct = c.list.find((a) => a.name === c.active) || c.list[0] || { dir: '' };
  return { codex: usage.codexModels(acct.dir) };
});
ipcMain.handle('metrics:agents', async () => {
  try {
    const items = [...chats].map(([id, session]) => ({ kind: 'chat', id, project: session.cwd, label: session.getTitle() || id, pid: session.proc?.pid }));
    for (const [id, p] of ptys) {
      const meta = ptyMeta.get(id);
      if (meta) items.push({ kind: 'terminal', id, project: meta.project, label: meta.kind || id, pid: p.pid });
    }
    const projects = [...new Set(cfg.openProjects || [])];
    const listed = await Promise.all(projects.map((project) => jobs.list(project).catch(() => [])));
    listed.forEach((entries, i) => {
      for (const j of entries) if (['running', 'pausing'].includes(j.status) && Number.isInteger(j.pid) && j.pid > 4 && jobs.alive(j.pid)) items.push({ kind: 'job', id: j.id, project: projects[i], label: j.title || j.role || j.id, pid: j.pid });
    });
    const roots = [...new Set(items.map((item) => item.pid).filter((pid) => Number.isInteger(pid) && pid > 0))];
    const totals = await procstats.sample(roots);
    return buildPayload({ items, totals, appMetrics: app.getAppMetrics(), ncpu: os.cpus().length });
  } catch (e) { return { error: String(e.message || e) }; }
});
ipcMain.handle('jobs:list', (_e, project) => clones.has(project) ? [] : jobs.list(project));
ipcMain.handle('jobs:read', (_e, { project, id, part }) => jobs.read(project, id, part));
ipcMain.handle('jobs:cancel', (_e, { project, id }) => jobs.cancel(project, id));
ipcMain.handle('jobs:pause', (_e, { project, id }) => jobs.pause(project, id));
ipcMain.handle('jobs:resume', (_e, { project, id }) => jobs.resume(project, id));
ipcMain.handle('jobs:clear', (_e, project) => jobs.clear(project));
ipcMain.handle('tasks:progress', (_e, { project, keys }) => jobs.tasks.progress(project, keys));
ipcMain.handle('tasks:read', (_e, { project, key }) => jobs.tasks.read(project, key));

// ---------- Agent browser broker ----------
// Claude chats reach the Browser tab through a stdio MCP server (browser-mcp.js) that relays to this broker.
const BROWSER_MCP = 'codeome-browser';
// Run cards and the action log of the agent browser (.codeome/jobs/.tasks/<key>, .codeome/browser/runs); secrets are scrubbed by the policy.
const browserRuns = createBrowserRuns({ scrub: (text, ctx) => browserPolicy.redact(text, ctx) });
const browserPolicy = createBrowserPolicy({
  settings: (project) => (cfg.browserPolicy || {})[project],
  update: (project, fn) => { cfg.browserPolicy = { ...(cfg.browserPolicy || {}), [project]: fn((cfg.browserPolicy || {})[project] || {}) }; try { config.save(cfg); } catch (e) { console.error('browser policy', e); } send('browser:policy', { project }); },
  // A question about the browser is a card in the chat that asked it (the same card as an AskUserQuestion), so it also reaches the phone.
  ask: (ctx, req) => { const s = chats.get(ctx.chatId); return s && s.askLocal ? s.askLocal(req) : Promise.resolve(null); },
  dismiss: (ctx) => { const s = chats.get(ctx.chatId); if (s && s.cancelLocal) s.cancelLocal(); },
  // The secrets the project's agents may use (agents on, open to this project); file secrets are left out.
  secrets: (project) => secrets.envFor(cfg.secrets, 'agents', config.getSecret, project),
  onAgent: (project, state) => { browserRuns.setPaused(project, state.paused); send('browser:agent', { project, ...state }); }
});
browser.setGuard((project, url) => browserPolicy.guard(project, url), (project, host, addrs, why) => browserPolicy.guardAddress(project, host, addrs, why));
const browserBrokerSvc = browserBroker.createBroker({
  host: browserBroker.createHost({ browser, ensure: async (project) => { send('browser:ensure', { project }); } }),
  policy: browserPolicy,
  runs: browserRuns,
  log: (entry) => { browserRuns.logCall(entry); try { crashlog.log('info', 'agent browser', entry); } catch {} }
});
ipcMain.handle('browser:policy', (_e, { project }) => browserSettingsOf((cfg.browserPolicy || {})[project]));
ipcMain.handle('browser:policySet', (_e, { project, patch }) => {
  if (typeof project !== 'string' || !project || !patch || typeof patch !== 'object') return { error: 'Bad request.' };
  const next = browserSettingsOf({ ...browserSettingsOf((cfg.browserPolicy || {})[project]), ...patch });
  cfg.browserPolicy = { ...(cfg.browserPolicy || {}), [project]: next };
  try { config.save(cfg); } catch (e) { return { error: e.message }; }
  return next;
});
ipcMain.handle('browser:pause', (_e, { project, paused }) => browserPolicy.setPaused(project, !!paused));
ipcMain.handle('browser:agentState', (_e, { project }) => browserPolicy.state(project));
const browserMcpDir = () => path.join(app.getPath('userData'), 'browser-mcp');
// The MCP server runs under the app's own binary as plain Node. In a packaged app the script is unpacked from the asar.
const browserMcpScript = () => path.join(__dirname, 'browser-mcp.js').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
// A private config file per chat (it holds the chat's token, so it is not put on the command line); returns its path.
function browserMcpConfig(chatId, project) {
  const token = browserBrokerSvc.register(chatId, project);
  const file = path.join(browserMcpDir(), chatId + '.json');
  fs.mkdirSync(browserMcpDir(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { [BROWSER_MCP]: { command: process.execPath, args: [browserMcpScript()],
    env: { ELECTRON_RUN_AS_NODE: '1', BROWSER_SOCKET: browserBrokerSvc.address, BROWSER_TOKEN: token, BROWSER_PROJECT: project } } } }), { mode: 0o600 });
  return file;
}
function browserMcpRevoke(chatId) {
  browserBrokerSvc.revoke(chatId);
  try { fs.rmSync(path.join(browserMcpDir(), chatId + '.json'), { force: true }); } catch {}
}
browserBrokerSvc.start().catch((e) => console.error('browser broker', e));

// ---------- agent chat ----------
// One headless Claude Code orchestrator per conversation; see chat.js.
const suggest = require('./suggest');
const suggestTitle = require('./suggesttitle');
const claudeCmd = () => (cfg.agents.find((a) => /^claude(\s|$)/.test(a.cmd)) || { cmd: 'claude' }).cmd;

const codexCmd = () => (cfg.agents.find((a) => /^codex(\s|$)/.test(a.cmd)) || { cmd: 'codex' }).cmd;

// Holds off idle sleep while any agent turn is running (Settings > Chat > Keep Mac awake).
const awake = createAwake({ blocker: powerSaveBlocker, enabled: () => !cfg || !cfg.chat || cfg.chat.keepAwake !== false,
  onChange: (held) => send('awake:state', held) });
ipcMain.handle('awake:state', () => awake.held());

function createAgentSession({ id, project, engine, account, resume, mode, meter, forum = false, persona, code }) {
  const scratchMode = scratch.isScratch(project);
  let kitInstalled = false;
  if (!scratchMode) try { kitInstalled = kit.status(project).installed; } catch {}
  const command = engine === 'codex' ? codexCmd() : claudeCmd();
  const acct = launchOn(engine, account, command);
  const dir = (cfg.accounts[engine].list.find((a) => a.name === acct.info.name) || {}).dir || '';
  const [bin, ...extra] = command.trim().split(/\s+/);
  const env = augmentedEnv({ ...userSecretEnv('agents', project), ...acct.env, TERM_PROGRAM: 'Codeome' });
  for (const k of acct.unset) delete env[k];
  // The projects connected to this one: their folders, and (Claude) their CLAUDE.md files too.
  const linked = scratchMode ? [] : ((cfg.projectLinks || {})[project] || []).filter((d) => d !== project && fs.existsSync(d));
  // The job runner makes them writable for the Codex specialists it starts.
  if (linked.length) env.CODEOME_LINKED = linked.join(path.delimiter);
  const autoAllow = (r) => kitInstalled && r.tool_name === 'Bash' && chat.isJobRunner(r.input && r.input.command);
  const meterOpt = resume ? { ...(meter || {}), resumed: true } : {};
  const livePolicy = () => policy.policyFor(cfg, project);
  // Prompts and CLI settings are fixed at spawn; permission decisions read cfg on every request.
  const policyAtSpawn = livePolicy();
  const localResources = resources.resolve(policyAtSpawn.localResources);
  if (localResources) Object.assign(env, localResources.env);
  env.CODEOME_CHAT_ID = id;
  delete env.CODEOME_CHAT_CODE;
  if (!forum && ChatCode.isCode(code)) env.CODEOME_CHAT_CODE = code;
  const prefix = localResources ? localResources.prefix : [];
  const chatDefaults = projectChat(cfg, project);
  const getTitle = () => chat.loadChat(project, id)?.title || '';
  // Names of the secrets this session gets (never values), for the prompt.
  const secretsInfo = (() => {
    const local = new Set(Object.keys(userSecretEnv('agents', project)));
    const plan = secretsSync.plan(cfg.secrets, project, config.getSecret);
    const onHpc = new Set(plan.names);
    const list = (cfg.secrets || []).filter((x) => x && (local.has(x.name) || onHpc.has(x.name))).map((x) => ({ name: x.name, local: local.has(x.name), hpc: onHpc.has(x.name), kind: secrets.kindOf(x) }));
    return { list, hpcPath: plan.path };
  })();
  let s;
  if (engine === 'codex') {
    s = new CodexSession({ id, cwd: project, shell: loginShell(), bin, args: [], env, prefix, autoAllow: forum ? () => false : autoAllow, meter: meterOpt, resume: !!resume, addDirs: linked, policy: livePolicy, getTitle,
      instructions: forum ? chat.forumPrompt(project) + policy.policyPrompt(policyAtSpawn) : chat.codexPrompt({ kitInstalled, linked, hpc: cfg.hpc, secrets: secretsInfo, persona, cwd: project, policyAtSpawn, code }), model: chatDefaults.codexModel, effort: chatDefaults.codexEffort });
  } else {
    if (linked.length) env.CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD = '1';
    s = new chat.Session({ id, cwd: project, shell: loginShell(), bin, args: chat.buildArgs({ id, resume, mode, kitInstalled, extra, model: chatDefaults.model, effort: chatDefaults.effort, linked, hpc: cfg.hpc, secrets: secretsInfo, settings: statusline && statusline.settings, mcpConfig: forum || !browserBrokerSvc.address ? '' : browserMcpConfig(id, project), persona, cwd: project, policyAtSpawn, code: forum ? undefined : code, ...(forum ? { prompt: chat.forumPrompt(project) } : {}) }), env, prefix, autoAllow: forum ? () => false : autoAllow, meter: meterOpt, policy: livePolicy, mode, getTitle });
    s.on('exit', () => browserMcpRevoke(id));
    s.on('rateLimits', (rl) => { if (rl) { try { chat.recordUsage(dir, rl); } catch (e) { console.error('chat usage', e); } } });
  }
  s.permissionMode = mode;
  if (!forum && ChatCode.isCode(code)) s.code = code;
  awake.track(id, s);
  s.on('exit', (r) => {
    crashlog.log(r.code === 0 && !r.signal ? 'info' : 'warn', 'chat exit',
      { id, code: r.code, signal: r.signal, ...(r.stderr ? { stderr: String(r.stderr).trimStart().split(/\r?\n/, 1)[0].slice(0, 200) } : {}) });
  });
  return { s, acct, dir };
}

ipcMain.handle('chat:start', (_e, { id, project, account, resume, mode, meter, engine: asked, role, code: askedCode }) => {
  if (chats.has(id)) return { ok: true, code: chats.get(id).code };
  if (!project || !fs.existsSync(project)) return { error: 'Project folder not found.' };
  const engine = chat.engineOf(asked);
  const persona = typeof role === 'string' ? role : undefined;
  try {
    const taken = new Set(chat.listChats(project).filter((c) => c.id !== id).map((c) => c.code));
    const code = ChatCode.isCode(askedCode) && !taken.has(askedCode) ? askedCode : ChatCode.generate(taken);
    const { s, acct } = createAgentSession({ id, project, engine, account, resume, mode, meter, persona, code });
    s.on('message', (msg) => {
      send('chat:event', { id, msg });
      if (msg?.type === 'collision' && Array.isArray(msg.others))
        for (const other of msg.others) inboxWire.conflict(id, { path: msg.path, other: { chatId: other.chat_id } });
      inboxWire.onAssistantEvent(id, msg);
    });
    remote.attach(s, id, { project, engine, role: persona, seed: resume });
    // Codex limits are read from its app-server by the usage poll, so only Claude's are recorded here.
    s.on('turn', (t) => { if (scratch.isScratch(project)) return; try { stats.record({ at: Date.now(), session: id, project, account: acct.info.name, engine, ...t }); } catch (e) { console.error('chat stats', e); } });
    s.on('exit', (r) => { try { touched.clear(project, id); } catch {} notifyThrottle.forget(id); chats.delete(id); send('chat:exit', { id, ...r }); });
    s.start();
    chats.set(id, s);
    if (shouldRecord({ forum: false, scratch: scratch.isScratch(project), hasCodeomeDir: fs.existsSync(path.join(project, '.codeome')) })) {
      try { touched.start(project, id, { engine, title: s.getTitle(), code }); } catch {}
      if (!scratch.isScratch(project)) refreshOutbox(project);
    }
    return { ok: true, account: acct.info, code };
  } catch (e) { remote.detach(id); return { error: String(e.message || e) }; }
});
ipcMain.handle('chat:presence', (_e, payload) => applyPresence(chats, payload, { touched }));
ipcMain.handle('editor:groups', (_e, payload) => applyGroups(payload, {
  isKnownProject: (project) => [...knownRemoteProjects()].some((known) => {
    try { return fs.realpathSync(known) === project; } catch { return false; }
  })
}));

const inboxIpc = createInboxIpc({ chats, inboxWire, getWindow: () => win, loadChat: chat.loadChat });
for (const [name, handler] of Object.entries(inboxIpc)) ipcMain.handle(`inbox:${name}`, handler);

const forumHost = createHost({ getCfg: () => cfg, send, claudeCmd, codexCmd, launchOn, stats,
  makeAgentSession: (seat, project) => createAgentSession({ id: seat.sessionId, project, engine: seat.engine,
    account: seat.account, resume: !!seat.started, mode: 'plan', forum: true }).s });
forumHost.register(ipcMain);
ipcMain.handle('scratch:promote', (_e, { target, chats: chatIds, forums: forumIds } = {}) => {
  try {
    const from = scratch.dir();
    target = scratch.checkMove(from, target);
    if (!Array.isArray(chatIds) || !Array.isArray(forumIds) ||
      new Set(chatIds).size !== chatIds.length || new Set(forumIds).size !== forumIds.length)
      throw new Error('Bad promotion selection.');
    if (chatIds.some((id) => typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id))) throw new Error('Bad chat');
    if (forumIds.some((id) => typeof id !== 'string' || !forumstore.validId(id))) throw new Error('Bad forum');
    const accountPath = (dir) => path.resolve(expandHome(dir || usage.DEFAULT_DIR.claude));
    const realAccountPath = (dir) => {
      const p = accountPath(dir);
      try { return fs.realpathSync(p); } catch { return p; }
    };
    const claudeAccountDir = (name) => {
      const n = !name || name === 'auto' ? cfg.accounts.claude.active : name;
      const account = cfg.accounts.claude.list.find((a) => a.name === n || (a.aka || []).includes(n));
      return account ? accountPath(account.dir) : null;
    };
    const rollback = (created) => { for (const p of created.reverse()) try { fs.rmSync(p, { recursive: true, force: true }); } catch {} };
    const warnings = [];
    let movedChats = 0, movedForums = 0;
    for (const id of chatIds) {
      if (chats.has(id)) throw new Error('The session is still running.');
      const record = chat.loadChat(from, id);
      if (!record && chat.loadChat(target, id)?.project === target) continue;
      if (!record || record.project !== from) throw new Error('Chat not found.');
      const created = [], changes = {};
      try {
        if (record.started && chat.engineOf(record.engine) === 'claude') {
          const accountDir = claudeAccountDir(record.accountName || record.account);
          const copied = accountDir ? chat.copyProjectSession(accountDir, id, from, target) : { missing: true, created: [] };
          created.push(...copied.created);
          if (copied.missing) {
            changes.started = false;
            warnings.push({ type: 'chat', id, message: accountDir
              ? 'Claude transcript not found; this chat will start a new session.'
              : 'Claude account not configured; this chat will start a new session.' });
          }
        }
        chat.moveChat(id, from, target, changes);
      } catch (error) { rollback(created); throw error; }
      movedChats++;
    }
    for (const id of forumIds) {
      const record = forumstore.load(from, id);
      if (!record && forumstore.load(target, id)) continue;
      if (!record) throw new Error('Forum not found.');
      const active = forumHost.forums.get(id);
      if (active && active.project !== from) throw new Error('Forum belongs to another project.');
      if (active) forumHost.close(id);
      const latest = active ? forumstore.load(from, id) : record;
      const created = [], seats = (latest.seats || []).map((seat) => ({ ...seat }));
      try {
        for (const seat of seats) {
          if (!seat.started || seat.engine !== 'claude') continue;
          const account = cfg.accounts.claude.list.find((a) =>
            (!seat.account || a.name === seat.account || (a.aka || []).includes(seat.account)) &&
            realAccountPath(a.dir) === realAccountPath(seat.dir));
          if (!account) {
            seat.started = false;
            warnings.push({ type: 'forum', id, seatId: seat.id, message: 'Seat account folder is not configured; this seat will start a new session.' });
            continue;
          }
          const copied = chat.copyProjectSession(accountPath(account.dir), seat.sessionId, from, target);
          created.push(...copied.created);
          if (copied.missing) {
            seat.started = false;
            warnings.push({ type: 'forum', id, seatId: seat.id, message: 'Claude transcript not found; this seat will start a new session.' });
          }
        }
        forumstore.move(id, from, target, { seats });
      } catch (error) { rollback(created); throw error; }
      movedForums++;
    }
    return { moved: { chats: movedChats, forums: movedForums }, ...(warnings.length ? { warnings } : {}) };
  } catch (e) { return { error: String(e.message || e) }; }
});
// Move a stopped conversation to another Claude account, where its next message resumes it.
ipcMain.handle('chat:move', (_e, { id, from, to, engine }) => {
  if (chat.engineOf(engine) === 'codex') return { error: 'Codex chats can\'t change account yet.' };
  if (chats.has(id)) return { error: 'The session is still running.' };
  try {
    const dirOf = (name) => {
      const n = !name || name === 'auto' ? cfg.accounts.claude.active : name;
      const a = cfg.accounts.claude.list.find((x) => x.name === n || (x.aka || []).includes(n));
      if (!a) throw new Error('No Claude account named ' + n + '.');
      return path.resolve(expandHome(a.dir || usage.DEFAULT_DIR.claude));
    };
    const a = dirOf(from), b = dirOf(to);
    if (a !== b) chat.moveSession(a, b, id);
    return { ok: true };
  } catch (e) { return { error: String(e.message || e) }; }
});
ipcMain.handle('chat:send', (_e, { id, text }) => { const s = chats.get(id); if (!s) return { error: 'The session is not running.' }; inboxWire.onUserTurn(id); s.user(text); remote.recordUser(id, text); return { ok: true }; });
ipcMain.handle('chat:respond', (_e, { id, requestId, response }) => remote.respond(id, requestId, response, 'desktop'));
ipcMain.handle('chat:pending', () => remote.registry.list());
ipcMain.handle('chat:control', async (_e, { id, request }) => { const s = chats.get(id); if (!s) return { error: 'The session is not running.' }; const result = await s.control(request); if (!result?.error && request?.subtype === 'set_permission_mode') s.permissionMode = request.mode; return result; });
ipcMain.handle('chat:suggest', (_e, { text, account }) => {
  if ((cfg.chat || {}).suggest === false) return [];
  const a = cfg.accounts.claude.list.find((x) => x.name === account);
  return suggest.suggest({ text, dir: a && a.dir, bin: claudeCmd().trim().split(/\s+/)[0] });
});
ipcMain.handle('chat:suggest-title', (_e, { messages, account }) => {
  const a = cfg.accounts.claude.list.find((x) => x.name === account);
  return suggestTitle.suggestTitle({ messages, dir: a && a.dir, bin: claudeCmd().trim().split(/\s+/)[0] });
});
ipcMain.handle('chat:stop', (_e, id) => { notifyThrottle.forget(id); const s = chats.get(id); if (s) s.stop(); return { ok: true }; });
ipcMain.handle('chat:save', (_e, { project, chat: c }) => { try { const result = chat.saveChat(project, c); if (result.ok) remote.events.emit('chat-saved', project); return result; } catch (e) { return { error: e.message }; } });
ipcMain.handle('chat:list', (_e, project) => chat.listChats(project));
ipcMain.handle('chat:personas', () => chat.listPersonas());
ipcMain.handle('chat:load', (_e, { project, id }) => chat.loadChat(project, id));
ipcMain.handle('chat:delete', (_e, { project, id }) => { const result = chat.deleteChat(project, id); if (result.ok) { remote.events.emit('chat-saved', project); if (!chats.has(id)) remote.detach(id); } return result; });
// What the sessions used over the last days, with each session's chat title where it still exists.
ipcMain.handle('stats:get', (_e, days) => {
  try {
    const sum = stats.summary(stats.read(), { days: Number(days) || 30 });
    const titles = {};
    for (const s of sum.sessions) {
      if (!titles[s.project]) { titles[s.project] = {}; for (const c of chat.listChats(s.project)) titles[s.project][c.id] = c.title; }
      s.title = titles[s.project][s.session] || null;
    }
    return { ...sum, file: stats.file() };
  } catch (e) { return { error: e.message }; }
});

// ---------- usage limits & accounts ----------
// Live readings per account, keyed engine → account folder (an account can change its name).
const readings = { claude: {}, codex: {} };
const rk = (a) => usage.accountKey(a.dir);
const identities = { claude: {} };
let statusline = null;
const cliCmd = (engine) => ((cfg.agents.find((a) => new RegExp('^' + engine + '(\\s|$)').test(a.cmd)) || {}).cmd || engine).split(' ')[0];

function accountsOf(engine) {
  const now = Date.now() / 1000;
  return cfg.accounts[engine].list.map((a) => {
    const r = readings[engine][rk(a)] || {};
    const id = engine === 'claude' ? identities.claude[rk(a)] || {} : r.account || {};
    // true / false once the CLI has answered, null while nothing is known yet.
    const signedIn = engine === 'claude' ? (identities.claude[rk(a)] ? !id.signedOut : null) : (r.account === undefined ? null : !!r.account);
    return { name: a.name, dir: a.dir, key: rk(a), email: id.email || null, plan: id.plan || (r.limits && r.limits.plan) || null,
      ...usage.signInState(a.name, signedIn, id.email), windows: r.windows || {}, reached: !!r.reached, asOf: r.asOf || null, error: r.error || null,
      level: usage.level({ windows: r.windows || {}, reached: r.reached, asOf: r.asOf }, now) };
  });
}

function snapshot() {
  const eng = (e) => ({ active: cfg.accounts[e].active, accounts: accountsOf(e) });
  return { version: 1, updatedAt: Date.now() / 1000, stopAt: cfg.usage.stopAt, claude: eng('claude'), codex: eng('codex') };
}

let lastSnap = '';
function publishUsage() {
  const snap = snapshot();
  const sig = JSON.stringify({ ...snap, updatedAt: 0 });
  try { usage.writeSnapshot(snap); } catch (e) { console.error('usage snapshot', e); }
  if (sig !== lastSnap) { lastSnap = sig; send('usage:update', snap); }
  return snap;
}

function readClaudeUsage() {
  for (const a of cfg.accounts.claude.list) {
    const r = usage.readClaude(a.dir);
    readings.claude[rk(a)] = r.asOf ? { windows: r.windows, asOf: r.asOf } : {};
  }
}

let codexBusy = null;
function refreshCodex() {
  if (codexBusy) return codexBusy;
  codexBusy = Promise.all(cfg.accounts.codex.list.map(async (a) => {
    const r = await usage.queryCodex(a.dir, cliCmd('codex'));
    const prev = readings.codex[rk(a)] || {};
    readings.codex[rk(a)] = r.limits
      ? { windows: r.limits.windows, reached: r.limits.reached, limits: r.limits, account: r.account, asOf: Date.now() / 1000 }
      : { ...prev, account: r.account !== undefined ? r.account : prev.account, error: r.error };
  })).finally(() => { codexBusy = null; });
  return codexBusy;
}

// Ask Claude Code for each signed-in account's usage and record it where the status line does.
let claudeBusy = null;
function refreshClaude() {
  if (claudeBusy) return claudeBusy;
  claudeBusy = Promise.all(cfg.accounts.claude.list.map(async (a) => {
    if ((identities.claude[rk(a)] || {}).signedOut) return;
    const r = await usage.queryClaude(a.dir, cliCmd('claude'));
    if (r.rateLimits) { try { chat.recordUsage(a.dir, r.rateLimits); } catch (e) { console.error('claude usage', e); } }
  })).then(readClaudeUsage).finally(() => { claudeBusy = null; });
  return claudeBusy;
}

async function refreshIdentities() {
  await Promise.all(cfg.accounts.claude.list.map(async (a) => {
    const id = await usage.claudeIdentity(a.dir, cliCmd('claude'));
    if (id) identities.claude[rk(a)] = id;
  }));
}

async function refreshUsage(full) {
  readClaudeUsage();
  if (full) await Promise.all([refreshCodex(), refreshIdentities().then(refreshClaude)]);
  return publishUsage();
}

// Which account a new session uses: the requested one, or (auto) the active one
// while it has headroom and otherwise the account with the most.
const noCoAuthor = () => !cfg.claude || cfg.claude.noCoAuthor !== false;

function launchOn(engine, requested, command) {
  readClaudeUsage();
  const list = accountsOf(engine);
  // A chat started before its account took its email still asks for the old name.
  const asked = requested && requested !== 'auto' ? cfg.accounts[engine].list.find((a) => a.name === requested || (a.aka || []).includes(requested)) : null;
  let chosen = asked ? list.find((a) => a.name === asked.name) : null;
  let info = null;
  if (!chosen) {
    const p = usage.pick(list, cfg.accounts[engine].active, cfg.usage.stopAt);
    chosen = p.account || p.from || list[0];
    info = { switched: !!p.switched, from: p.from && p.from.name, blocked: !!p.blocked };
  }
  if (engine === 'claude' && statusline) { try { usage.writeSettings(statusline, noCoAuthor()); } catch (e) { console.error('claude settings', e); } }
  const l = usage.launch(engine, chosen ? chosen.dir : '', command, engine === 'claude' && statusline ? statusline.settings : null);
  return { ...l, info: { name: chosen ? chosen.name : null, level: chosen ? chosen.level : null, ...(info || {}) } };
}

ipcMain.handle('usage:get', () => snapshot());
ipcMain.handle('usage:refresh', () => refreshUsage(true));
// Config folders on this Mac that are signed in but are no account yet, with who they belong to.
ipcMain.handle('usage:found', async () => {
  const out = { claude: [], codex: [] };
  await Promise.all(Object.keys(out).map((e) => Promise.all(usage.findFolders(e, cfg.accounts[e].list.map((a) => a.dir)).map(async (dir) => {
    const id = e === 'claude' ? await usage.claudeIdentity(dir, cliCmd('claude')) : (await usage.queryCodex(dir, cliCmd('codex'))).account;
    if (id && id.email) out[e].push({ dir, email: id.email, plan: id.plan || null });
  }))));
  return out;
});
ipcMain.handle('usage:setActive', (_e, { engine, name }) => {
  if (!cfg.accounts[engine] || !cfg.accounts[engine].list.some((a) => a.name === name)) return { error: 'Unknown account ' + name };
  cfg.accounts[engine].active = name;
  cfg = config.save(cfg);
  mirrorGeneralQuietly();
  return publishUsage();
});

function startUsage() {
  mirrorGeneralQuietly();
  try { statusline = usage.installStatusline(path.join(__dirname, 'codeome-statusline'), noCoAuthor()); } catch (e) { console.error('statusline', e); }
  refreshUsage(true);
  // Both CLIs are asked every few minutes; between two checks, Claude readings are also
  // files a running session's status line rewrites.
  const dir = path.join(usage.home(), 'usage');
  try { fs.mkdirSync(dir, { recursive: true }); let t = null; fs.watch(dir, () => { clearTimeout(t); t = setTimeout(() => refreshUsage(false), 500); }); } catch {}
  setInterval(() => refreshUsage(false), 30000);
  let lastAsked = Date.now();
  setInterval(() => { if (Date.now() - lastAsked >= (cfg.usage.codexRefreshSeconds || 180) * 1000) { lastAsked = Date.now(); Promise.all([refreshCodex(), refreshClaude()]).then(publishUsage); } }, 15000);
  setInterval(() => refreshIdentities().then(publishUsage), 15 * 60000);
}

// ---------- Claude Code and Codex versions ----------
const updatesFile = () => path.join(app.getPath('userData'), 'updates.json');
// opts: { force, suggest } — see updates.check.
ipcMain.handle('tools:updates', async (_e, opts = {}) => {
  const engines = { codeome: { path: '', version: require('../package.json').version } };
  await Promise.all(['claude', 'codex'].map(async (e) => {
    const bin = await setup.locate(cliCmd(e), loginShell());
    if (!bin) return;
    const r = await run(bin, ['--version'], { timeout: 10000, env: augmentedEnv() });
    const v = updates.semver(r.stdout + ' ' + r.stderr);
    engines[e] = { path: bin, version: v ? v.join('.') : '' };
  }));
  // A private repository answers 404 to anonymous requests, which would read as "no release":
  // ask through the signed-in gh first.
  const ghBin = await setup.locate('gh', loginShell());
  const fetchLatest = async (engine) => {
    if (engine === 'codeome' && ghBin) {
      const r = await run(ghBin, ['api', `repos/${updates.REPO}/releases/latest`, '--jq', '.tag_name'], { timeout: 15000, env: augmentedEnv() });
      const v = updates.semver(r.stdout);
      if (r.code === 0 && v) return v.join('.');
    }
    return updates.fetchLatest(engine);
  };
  const res = await updates.check({ file: updatesFile(), engines, force: !!opts.force, suggest: !!opts.suggest, fetchLatest });
  return { ...res, installed: Object.fromEntries(Object.entries(engines).map(([e, i]) => [e, i.version])) };
});

// ---------- environment detection ----------
ipcMain.handle('env:detect', async () => {
  const prerequisites = await setup.prerequisites();
  const shell = platformTools.isWin ? platformTools.findBash() : loginShell();
  const tools = ['git', 'gh', 'quarto', 'R', 'Rscript', 'python3', 'rsync', 'ssh', 'sftp', 'tmux', 'claude', 'codex'].concat(cfg.agents.map((a) => a.cmd.split(' ')[0]));
  const out = {};
  await Promise.all(tools.map(async (t) => { out[t] = shell ? (await run(shell, ['-l', '-c', `command -v ${t}`], { timeout: 8000 })).code === 0 : false; }));
  if (platformTools.isWin) out.python3 = prerequisites.find((t) => t.id === 'python3').ok;
  const installable = platformTools.isWin ? [] : Object.keys(out).filter((t) => !out[t] && setup.RECIPES[t]);
  const ink = await detectInkscape().catch(() => null);
  return { tools: out, inkscape: ink, prerequisites, installable, recipes: platformTools.isWin ? {} : setup.RECIPES, ptyOk: !!pty, ptyError, platform: process.platform, home: os.homedir(), tmp: path.join(os.tmpdir(), 'codeome') };
});

app.whenReady().then(() => {
  secretFileStore = createStore(app.getPath('userData'));
  try { secretFileStore.sweepStale(); } catch {}
  const logDir = process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Logs', 'Codeome') : path.join(app.getPath('userData'), 'logs');
  const prev = crashlog.previousRun(logDir);
  crashlog.init({ dir: logDir, version: app.getVersion() });
  cfg = config.load();
  for (const dir of cfg.openProjects || []) {
    if (!(cfg.cloneUrls || {})[dir] || clones.has(dir)) continue;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { crashlog.logError('interrupted clone cleanup', e); }
  }
  issueStore = createIssueStore({ file: path.join(app.getPath('userData'), 'issues.json') });
  issuePoller = createIssuesPoller({ store: issueStore, getConfig: () => cfg,
    projects: () => [...new Set(openRoots().map((root) => path.resolve(root)))].filter((root) => cfg.projectIssues[root]?.enabled),
    poll: (root, state, settings) => pollProject({ store: accountStore(), root, getSecret: config.getSecret,
      fetch, now: Date.now, run, state, settings }),
    onChange: (project, changes) => { issueChanged(project); notifyNewIssues(project, changes); },
    triageHook: triageNewIssues });
  remoteService.sync();
  applyProxy();
  app.setName('Codeome');
  // Packaged, the dock icon comes from build/icon.icns; under `npm start` it would be Electron's.
  if (!app.isPackaged && app.dock) app.dock.setIcon(path.join(__dirname, '..', 'build', 'icon.png'));
  buildMenu();
  createWindow();
  if (prev && prev.abnormal) {
    const previousWindow = win;
    previousWindow.webContents.once('did-finish-load', async () => {
      if (previousWindow.isDestroyed()) return;
      if (!previousWindow.isVisible()) previousWindow.show();
      const report = `Version: ${prev.version || 'unknown'}\nLast heartbeat: ${prev.lastBeat || 'unknown'}\n\n${(prev.tail || []).slice(-15).join('\n')}`;
      const { response } = await dialog.showMessageBox(previousWindow, { type: 'warning', title: 'Codeome closed unexpectedly last time',
        message: 'Codeome closed unexpectedly last time', detail: report, buttons: ['Open log', 'Copy report', 'OK'], defaultId: 2, cancelId: 2 });
      if (response === 0) shell.showItemInFolder(crashlog.logPath());
      if (response === 1) clipboard.writeText(report);
    });
  }
  let warnedWorkingSet = 0;
  heartbeatTimer = setInterval(() => {
    const projects = new Set();
    for (const [id, session] of chats) {
      try { touched.heartbeat(session.cwd, id); } catch (err) { crashlog.logError('touched heartbeat', err); }
      if (shouldRecord({ forum: false, scratch: scratch.isScratch(session.cwd),
        hasCodeomeDir: fs.existsSync(path.join(session.cwd, '.codeome')) }) && !scratch.isScratch(session.cwd)) projects.add(session.cwd);
    }
    for (const project of projects) refreshOutbox(project);
    try {
      const mem = app.getAppMetrics().map((m) => ({ type: m.type, pid: m.pid, workingSetSize: m.memory.workingSetSize }));
      crashlog.heartbeat({ mem });
      const total = mem.reduce((sum, m) => sum + m.workingSetSize, 0);
      if (total <= 3 * 1024 * 1024) warnedWorkingSet = 0;
      else if (!warnedWorkingSet || total > warnedWorkingSet + 500 * 1024) {
        crashlog.log('warn', 'working set exceeds 3 GB', { totalWorkingSetSizeKB: total });
        warnedWorkingSet = total;
      }
    } catch (err) { crashlog.logError('heartbeat', err); }
  }, 30000);
  heartbeatTimer.unref();
  startUsage();
  issuePoller.start();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on('before-quit', () => {
  quitting = true;
  notifyThrottle.close();
  clones.stopAll();
  try { closeOutbox(); } catch {}
  if (typeof issuePoller !== 'undefined' && issuePoller) issuePoller.stop();
  remoteService.stop();
  awake.dispose();
  try { forumHost.disposeAll(); clearCopied(); stopLogins(); if (tunnel) tunnel.stop(); }
  finally { try { if (secretFileStore) secretFileStore.cleanupAll(); } catch {} clearInterval(heartbeatTimer); flushRendererLogs(); try { crashlog.markClean(); } catch {} }
});
app.on('will-quit', () => { try { if (secretFileStore) secretFileStore.cleanupAll(); } catch {} });
app.on('window-all-closed', () => { clones.stopAll(); forumHost.disposeAll(); stopLogins(); if (tunnel) tunnel.stop(); for (const p of ptys.values()) { try { p.kill(); } catch {} } for (const c of chats.values()) c.stop(); if (process.platform !== 'darwin') app.quit(); });
app.on('quit', () => { try { browserBrokerSvc.close(); } catch {} });
