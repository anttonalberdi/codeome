// Dev helper: launch the app with a throwaway profile, run a UI script, save screenshots, quit.
// Usage: electron test/shot.js <outdir> [scenario]
const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');
// SHOT_BG=1 (set by docs/scripts/capture.sh): capture in the background. No Dock icon, no focus, the window
// stays hidden, and the pictures are taken through the DevTools protocol at SHOT_SCALE (default 2) x.
// SHOT_THEME=dark|light forces the theme for every scenario just before the capture.
const BG = !!process.env.SHOT_BG;
if (BG) {
  if (app.dock) app.dock.hide();
  if (process.platform === 'darwin') app.setActivationPolicy('accessory');
  app.commandLine.appendSwitch('disable-renderer-backgrounding');
  app.commandLine.appendSwitch('disable-background-timer-throttling');
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
  app.on('browser-window-created', (_e, w) => { w.hide(); w.webContents.setBackgroundThrottling(false); });
}
const rest = process.argv.slice(process.argv.findIndex((a) => a.endsWith('shot.js')) + 1);
const out = path.resolve(rest[0] || 'shots');
const scenario = rest[1] || 'welcome';
app.setPath('userData', path.join(out, 'profile'));
fs.mkdirSync(path.join(out, 'profile'), { recursive: true });
// SHOT_STORAGE: a local folder the storage section browses through a stand-in sftp
// that talks to this Mac's own sftp-server instead of a real host.
// SHOT_HISTORY saves made-up chats, so that run keeps Codeome's own files in the output folder.
if (process.env.SHOT_HISTORY) process.env.CODEOME_HOME = path.join(out, 'home');
const storageDir = process.env.SHOT_STORAGE;
if (storageDir) {
  const bin = path.join(out, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'sftp'), '#!/bin/sh\n# drop the destination (last argument)\nn=$#; i=0; for a; do i=$((i+1)); [ $i -lt $n ] && set -- "$@" "$a"; done; shift $n\nexec /usr/bin/sftp -D /usr/libexec/sftp-server "$@"\n', { mode: 0o755 });
  process.env.PATH = bin + ':' + process.env.PATH;
}
const extra = {
  policydefaults: { policyDefaults: { slurmSubmit: 'never', requirePlan: 'on' } },
  projectsettings: { policyDefaults: { slurmSubmit: 'never' }, projectPolicy: { [path.resolve(__dirname, '..')]: { slurmSubmit: 'ask' } },
    projectChat: { [path.resolve(__dirname, '..')]: { mode: 'plan' } } },
  'project-notifications': { projectNotify: { [path.resolve(__dirname, '..')]: {
    events: { finished: false }, minSeconds: 120, quietHours: { enabled: true, start: '23:00', end: '07:00' }
  } } },
  transfer: { storage: { host: 'erda', root: storageDir || '' } },
  files: { storage: { host: 'erda', root: storageDir || '' }, ui: { panes: { remote: { collapsed: false }, storage: { title: 'ERDA archive', weight: 1.4 }, local: { weight: 1 } } } },
  // SHOT_HOST: the HPC login to check (default myhpc). Uses Codeome's own VPN tunnel.
  'settings-hpc': { hpc: { host: process.env.SHOT_HOST || 'myhpc', vpn: { mode: process.env.SHOT_VPN_MODE || 'tunnel', server: 'vpn.example.org', user: '', port: 11097, args: '' } } },
  'settings-storage': { storage: { host: 'io.erda.dk', user: 'you@example.org' } },
  vpn: { hpc: { host: 'myhpc', vpn: { mode: 'tunnel', server: 'vpn.example.org', user: '', port: 11097, args: '' } } }
}[scenario] || {};
fs.writeFileSync(path.join(out, 'profile', 'config.json'), JSON.stringify({ recentFolders: [path.resolve(__dirname, '..')], hpc: { host: 'myhpc' }, ...extra }));
require('../main/main.js');
if (scenario === 'settings-git') {
  const { ipcMain } = require('electron');
  const accounts = [
    { id: 'shot-valid', provider: 'github', host: 'github.com', login: 'lab-research', status: 'valid', scopes: ['repo'], checkedAt: new Date(Date.now() - 3600000).toISOString() },
    { id: 'shot-invalid', provider: 'github', host: 'ghe.example.org', login: 'old-account', status: 'invalid', scopes: null, checkedAt: new Date(Date.now() - 86400000).toISOString() }
  ];
  ipcMain.removeHandler('gitacct:list');
  ipcMain.handle('gitacct:list', () => ({ data: { accounts, bindings: {} } }));
  ipcMain.removeHandler('gitacct:validate');
  ipcMain.handle('gitacct:validate', (_e, { id }) => ({ data: accounts.find((a) => a.id === id) }));
}
if (scenario === 'git-account') {
  const { ipcMain } = require('electron');
  const root = path.resolve(__dirname, '..');
  const accountError = process.env.SHOT_ACCOUNT_ERROR ? 'The bound account token is missing.' : null;
  ipcMain.removeHandler('git:status');
  ipcMain.handle('git:status', () => ({ repo: true, root, head: 'feature/github-accounts...origin/feature/github-accounts',
    files: [], remote: 'https://github.com/lab-research/codeome.git',
    log: [{ hash: 'a1b2c3d', subject: 'Add GitHub accounts', author: 'Alex Example', when: '2 hours ago' }],
    gh: !accountError, accountId: 'a1', accountError,
    ...(accountError ? {} : { account: { id: 'a1', login: 'lab-research', host: 'github.com', status: 'valid' } }) }));
  ipcMain.removeHandler('gitacct:list');
  ipcMain.handle('gitacct:list', () => ({ data: { accounts: [
    { id: 'a1', provider: 'github', host: 'github.com', login: 'lab-research', status: 'valid', scopes: ['repo'] },
    { id: 'a2', provider: 'github', host: 'ghe.example.org', login: 'old-account', status: 'invalid', scopes: null }
  ], bindings: { [root]: 'a1' } } }));
  ipcMain.removeHandler('gitacct:identity-get');
  ipcMain.handle('gitacct:identity-get', () => ({ data: { name: 'Alex Example', email: '', effectiveName: 'Alex Example', effectiveEmail: 'alex@example.org' } }));
}

const steps = {
  welcome: [],
  'ideas-welcome': [`App.views.projects.switchTo(null); 0`],
  ideas: [`App.views.projects.openIdeas().then(() => { App.setView('agents'); App.views.agents.show('chat'); }); 0`],
  'ideas-move': [`(async () => {
    await App.views.projects.open(${JSON.stringify(path.resolve(__dirname, '..'))});
    await App.views.projects.openIdeas();
    App.setView('agents'); App.views.agents.show('chat');
    void App.views.projects.moveIdeas({ chats: ['shot-preview'] });
  })(); 0`],
  editor: [`App.views.editor.openFile(${JSON.stringify(path.resolve(__dirname, '../main/slurm.js'))})`],
  slurm: [`App.views.slurm.refresh = ()=>{}; App.hpcConnected = true; App.emit('hpc', true); App.views.slurm.queue = [{id:'4810231',name:'metaspades_assembly',state:'RUNNING',elapsed:'5:12:40',limit:'1-00:00:00',cpus:'32',partition:'gpu',reason:'node-a17',workdir:'/projects/holo/asm'},{id:'4810240',name:'kraken2_classify',state:'PENDING',elapsed:'0:00',limit:'8:00:00',cpus:'16',partition:'standard',reason:'(Priority)'}]; App.views.slurm.history=[{id:'4810101',name:'fastp_qc',state:'COMPLETED',elapsed:'00:42:10',exitcode:'0:0',maxrss:'3.1G',end:new Date(Date.now()-3600e3).toISOString()},{id:'4810099',name:'bowtie2_map',state:'OUT_OF_MEMORY',elapsed:'01:02:00',exitcode:'0:125',maxrss:'64G',end:new Date(Date.now()-7200e3).toISOString()}]; App.emit('jobs',{running:1,pending:1,failed:1}); App.views.slurm.resources = {total:{nodes:42,offline:2,cpus:2560,cpusUsed:1984,mem:20480000,memUsed:9216000,gpus:8,gpusUsed:5},partitions:[{name:'standard',nodes:36,offline:2,cpus:2176,cpusUsed:1900,mem:17408000,memUsed:8000000,gpus:0,gpusUsed:0,pendingJobs:212,pendingCpus:3392},{name:'gpu',nodes:4,offline:0,cpus:384,cpusUsed:84,mem:3072000,memUsed:1216000,gpus:8,gpusUsed:5,pendingJobs:0,pendingCpus:0}]}; if (${JSON.stringify(process.env.SHOT_DARK || '')}) document.documentElement.dataset.theme = 'dark'; App.setView('slurm'); App.views.slurm.render();`],
  projectsettings: [`(async () => { await App.openProject(${JSON.stringify(path.resolve(__dirname, '..'))}); document.documentElement.style.setProperty('--side-w', '380px'); App.setView('projectSettings'); })(); 0`],
  'project-notifications': [`(async () => { await App.openProject(${JSON.stringify(path.resolve(__dirname, '..'))}); document.documentElement.style.setProperty('--side-w', '420px'); App.setView('projectSettings'); setTimeout(() => { const card = [...document.querySelectorAll('.view[data-view="projectSettings"] .ps-card')].find((el) => el.querySelector('.ps-card-title')?.textContent === 'Notifications'); card?.scrollIntoView(); }, 800); })(); 0`],
  policydefaults: [`App.views.settings.open('policy'); 0`],
  // SHOT_PROJECT: a repository to show (e.g. one with many changed files).
  // SHOT_SIDE / SHOT_PANEL: sidebar width and terminal panel height in px, to check tight layouts.
  git: [`App.openProject(${JSON.stringify(process.env.SHOT_PROJECT || path.resolve(__dirname, '..'))}).then(() => {
    if (${JSON.stringify(process.env.SHOT_SIDE || '')}) document.documentElement.style.setProperty('--side-w', ${JSON.stringify(process.env.SHOT_SIDE || '')} + 'px');
    if (${JSON.stringify(process.env.SHOT_PANEL || '')}) document.documentElement.style.setProperty('--panel-h', ${JSON.stringify(process.env.SHOT_PANEL || '')} + 'px');
    App.setView('git');
  }); 0`],
  'git-account': [`(async () => { await App.openProject(${JSON.stringify(path.resolve(__dirname, '..'))});
    document.documentElement.style.setProperty('--side-w', '420px');
    App.env.tools.gh = true;
    App.setView('git');
  })(); 0`],
  // Three file sections; the storage one lists SHOT_STORAGE through the stand-in sftp.
  files: [`(async () => {
    await App.views.projects.open(${JSON.stringify(path.resolve(__dirname, '..'))});
    App.setView('files');
    App.storageConnected = true; App.emit('storage', true);
    if (${JSON.stringify(process.env.SHOT_COLLAPSE || '')}) { App.views.files.toggle('remote'); App.views.files.rename('local'); document.querySelector('.pane-rename').value = 'Laptop'; document.querySelector('.pane-rename').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' })); }
    if (${JSON.stringify(process.env.SHOT_DARK || '')}) { document.documentElement.dataset.theme = 'dark'; App.views.editor.applyTheme(); }
    // SHOT_DOWNLOAD: also copy a file and a folder up to the storage, and a file down into this folder.
    const dl = ${JSON.stringify(process.env.SHOT_DOWNLOAD || '')};
    if (dl) {
      await new Promise((r) => setTimeout(r, 1500));
      const F = App.views.files, root = ${JSON.stringify(path.resolve(__dirname, '..'))};
      await F.transfer('local', root + '/LICENSE', 'storage', F.storage.dir);
      await F.transfer('local', root + '/kit/roles', 'storage', F.storage.dir);
      await F.transfer('storage', F.storage.dir + '/reads_R1.fastq.gz', 'local', dl);
    }
  })(); 0`],
  // The Transfer view: this Mac on the left, SHOT_STORAGE (through the stand-in sftp) on the right,
  // with a few copies queued both ways. SHOT_DARK for the dark theme.
  transfer: [`(async () => {
    const root = ${JSON.stringify(path.resolve(__dirname, '..'))};
    await App.openProject(root);
    if (${JSON.stringify(process.env.SHOT_DARK || '')}) { document.documentElement.dataset.theme = 'dark'; App.views.editor.applyTheme(); }
    App.storageConnected = true; App.emit('storage', true);
    const X = App.views.transfer;
    App.cfg.ui.transfer = { left: { host: 'local' }, right: { host: 'storage' }, parallel: ${BG ? 2 : 1} };
    X.open();
    await new Promise((r) => setTimeout(r, 1500));
    const { left, right } = X.panes;
    X.enqueue('local', [{ path: root + '/kit/roles', dir: true }, { path: root + '/LICENSE', size: 1071 }, { path: root + '/README.md', size: 20516 }], 'storage', right.dir);
    X.enqueue('storage', [{ path: right.dir + '/reads_R1.fastq.gz', size: 3e6 }], 'local', ${JSON.stringify(process.env.SHOT_DOWNLOAD || '')} || left.dir);
    X.enqueue('local', [{ path: root + '/no-such-file', size: 1 }], 'storage', right.dir);
    if (${JSON.stringify(process.env.SHOT_DOWNLOAD || '')}) X.enqueue('local', [{ path: root + '/kit', dir: true }], 'local', ${JSON.stringify(process.env.SHOT_DOWNLOAD || '')});
    left.sel = new Set(['main', 'package.json']); document.querySelectorAll('.xf-row')[0].dispatchEvent(new MouseEvent('click', { metaKey: true, bubbles: true }));
  })(); 0`],
  // SHOT_RMD: an R Markdown file. Opens it, then runs its second chunk in a new R console.
  rmd: [`(async () => {
    const f = ${JSON.stringify(process.env.SHOT_RMD || '')};
    await App.openProject(${JSON.stringify(path.dirname(process.env.SHOT_RMD || __dirname))});
    const t = await App.views.editor.openFile(f);
    if (${JSON.stringify(process.env.SHOT_DARK || '')}) { document.documentElement.dataset.theme = 'dark'; App.views.editor.applyTheme(); App.views.terminals.retheme(); }
    const c = App.views.rmd.parseChunks(t.model.getLinesContent())[1];
    App.views.editor.editor.setPosition({ lineNumber: c.start + 1, column: 1 });
    App.views.rmd.runChunk(t.model, c.start + 1);
    setTimeout(() => { App.views.editor.editor.setPosition({ lineNumber: c.end + 3, column: 1 }); App.views.editor.sendSelection(App.views.editor.editor); }, 2500);
  })(); 0`],
  diff: [`App.views.editor.diff({key:'d',title:'x.R',original:'a <- 1\\nb <- 2\\n',modified:'a <- 1\\nb <- 3\\nc <- 4\\n',lang:'r'}); 0`],
  // SHOT_PROJECT: a folder with the agent kit installed and some jobs recorded.
  agents: [`App.openProject(${JSON.stringify(process.env.SHOT_PROJECT || path.resolve(__dirname, '..'))}).then(() => { App.setView('agents'); setTimeout(() => { const j = App.views.agents.jobs.find((x) => x.engine === 'codex'); if (j) App.views.agents.openJob(j); }, 1200); }); 0`],
  'chat-collision': [`(async () => {
    await App.openProject(${JSON.stringify(path.resolve(__dirname, '..'))});
    App.setView('agents'); App.views.agents.show('chat');
    const C = App.views.chat;
    for (let i = 0; i < 40 && !C.current(); i++) await new Promise((r) => setTimeout(r, 50));
    const first = C.current();
    first.title = 'Update parser'; first.code = 'BCDF'; first.note = 'Parser edits need review.'; first.started = true;
    await C.newChat();
    const second = C.current();
    second.title = 'Review renderer collision indicators in a very narrow chat tab';
    second.code = 'GHJK'; second.note = 'Checking the tab display.'; second.started = true;
    C.activate(second);
  })(); 0`],
  xmsg: [`(async () => {
    await App.openProject(${JSON.stringify(path.resolve(__dirname, '..'))});
    App.setView('agents'); App.views.agents.show('chat');
    const C = App.views.chat;
    for (let i = 0; i < 40 && !C.current(); i++) await new Promise((r) => setTimeout(r, 50));
    await C.newChat();
    const chat = C.current();
    chat.title = 'Cross-chat approvals'; chat.code = 'GHJK'; chat.started = true;
    const ts = Date.now() / 1000;
    const brief = { goal: 'Review the parser change', context: 'The tests fail after the recent import update.',
      constraints: 'Keep the existing API.', acceptance_check: 'Parser tests pass.', out_of_scope: 'No release work.' };
    chat.items.push(
      { t: 'outbox', id: '1-abcdef01', kind: 'message', status: 'pending', to: { code: 'BCDF', chat_id: 'peer', title: 'Parser review' }, text: 'Can you check the failing parser test?', ts },
      { t: 'outbox', id: '2-abcdef02', kind: 'message', status: 'pending', to: 'all', recipients: [
        { code: 'BCDF', chat_id: 'peer', title: 'Parser review' }, { code: 'TVWX', chat_id: 'other', title: 'Release notes' }], text: 'Please share your current status.', ts },
      { t: 'outbox', id: '3-abcdef03', kind: 'handoff', status: 'pending', to: null, title: 'Fix parser tests', brief, ts },
      { t: 'outbox', id: '4-abcdef04', kind: 'message', status: 'read', to: { code: 'BCDF', chat_id: 'peer' }, readBy: 'BCDF', text: 'I sent the test case.', ts },
      { t: 'xmsg', id: '5-abcdef05', kind: 'message', status: 'delivered', from: { code: 'TVWX', title: 'Release notes', chat_id: 'other' }, text: 'The release draft is ready for review.', ts },
      { t: 'xmsg', id: '6-abcdef06', kind: 'handoff', status: 'awaiting_accept', awaiting: true, from: { code: 'BCDF', title: 'Parser review', chat_id: 'peer' }, brief, ts },
      { t: 'xmsg', id: '7-abcdef07', kind: 'message', status: 'delivered', from: { code: 'BCDF', title: 'Parser review', chat_id: 'peer' }, text: '<img src=x onerror=alert(1)>', ts }
    );
    C.activate(chat);
    document.querySelector('.chat-log').style.zoom = '.8';
    // SHOT_SCROLL=top shows the pending approval cards at the top of the log instead of the newest ones.
    if (${JSON.stringify(process.env.SHOT_SCROLL || '')} === 'top') document.querySelector('.chat-log').scrollTop = 0;
  })(); 0`],
  estimates: [`(async () => {
    await App.openProject(${JSON.stringify(path.resolve(__dirname, '..'))});
    App.setView('agents'); App.views.agents.show('chat');
    const C = App.views.chat;
    for (let i = 0; i < 40 && !C.current(); i++) await new Promise((r) => setTimeout(r, 50));
    await C.newChat();
    const chat = C.current();
    chat.title = 'Expected durations'; chat.started = true;
    // The fake progress card has no task folder, so the periodic sync would delete its stages: switch it off here.
    C.syncTasks = async () => {};
    const now = Date.now();
    const at = (seconds) => new Date(now - seconds * 1000).toISOString();
    chat.items.push(
      { t: 'progress', id: 'estimate-progress', label: 'Process project files', status: 'running', startedAt: now - 180000,
        progress: { updatedAt: at(10), stages: [
          { id: 'prepare', label: 'Prepare inputs', state: 'done', startedAt: at(180), endedAt: at(135) },
          { id: 'process', label: 'Process data', state: 'running', kind: 'indeterminate', startedAt: at(65), baselineSeconds: 240,
            baselineSource: 'history', baselineRuns: 5, baselineLo: 190, baselineHi: 310, updatedAt: at(10) },
          { id: 'check', label: 'Check outputs', state: 'waiting', baselineSeconds: 120,
            baselineSource: 'history', baselineRuns: 5, baselineLo: 42, baselineHi: 78 },
          { id: 'report', label: 'Write report', state: 'waiting', baselineSeconds: 180, baselineSource: 'agent', baselineRuns: 0 },
          { id: 'archive', label: 'Archive results', state: 'waiting', baselineRuns: 0 }
        ] } },
      { t: 'job', id: 'estimate-job', jobId: 'shot-estimate', engine: 'codex', role: 'frontend', title: 'Build the dashboard',
        status: 'running', startedAt: now - 105000, estimate: { seconds: 540, runs: 10, lo: 420, hi: 660 } }
    );
    C.activate(chat);
  })(); 0`],
  // Run: npx electron test/shot.js <outdir> forum; use SHOT_DARK=1 for the dark theme.
  forum: [`(async () => {
    const project = ${JSON.stringify(path.resolve(__dirname, '..'))};
    await App.openProject(project);
    if (${JSON.stringify(process.env.SHOT_DARK || '')}) { document.documentElement.dataset.theme = 'dark'; App.views.editor.applyTheme(); }
    document.documentElement.style.setProperty('--side-w', '430px');
    App.setView('agents'); App.views.agents.show('forum');
    const now = Date.now(), at = (n) => now - (8 - n) * 60000;
    App.views.forum.demo({ id: '00000000-0000-4000-8000-000000000001', project, title: 'Release readiness review',
      seats: [
        { id: 'claude-1', engine: 'claude', name: 'Claude', muted: false, state: 'speaking' },
        { id: 'codex-1', engine: 'codex', name: 'Codex', muted: false, state: 'idle' }
      ],
      transcript: [
        { id: 'm1', at: at(1), speaker: 'user', kind: 'message', text: 'Can we ship **v0.4** on Friday? Check the migration and release notes.' },
        { id: 'm2', at: at(2), speaker: 'claude-1', kind: 'message', text: 'The release notes cover the API changes. The remaining risk is the **database migration** on older projects.' },
        { id: 'm3', at: at(3), speaker: 'codex-1', kind: 'message', text: 'I ran the migration tests locally. All **42 tests pass**, including the rollback path.' },
        { id: 's1', at: at(4), speaker: 'system', kind: 'summary', text: 'The team reviewed the API changes and migration. Tests pass; the rollback instructions still need a documentation pass.' },
        { id: 'm4', at: at(5), speaker: 'user', kind: 'message', text: 'Please check the rollback section in the attached document too.' },
        { id: 'm5', at: at(6), speaker: 'claude-1', kind: 'message', text: 'I found one gap: the recovery step should mention the backup path. I can edit the document on request.' },
        { id: 'm6', at: at(7), speaker: 'codex-1', kind: 'message', text: 'Suggested checklist:\\n- Verify the backup\\n- Run the migration\\n- Test a rollback on a copy' }
      ],
      hands: [
        { id: 'h1', seatId: 'claude-1', reason: 'I can tighten the rollback wording.', msgId: 'm6' },
        { id: 'h2', seatId: 'codex-1', reason: 'I have one extra test case to propose.', msgId: 'm6' }
      ],
      budget: 0, budgetLimit: 2, summary: '',
      usage: {
        'claude-1': { turns: 3, input: 4920, output: 960, cacheRead: 12000, costUsd: 0.24, checks: 4, checkTokens: 520 },
        'codex-1': { turns: 2, input: 2860, output: 720, cacheRead: 4000, costUsd: 0.11, checks: 3, checkTokens: 310 }
      },
      doc: { kind: 'md', path: project + '/README.md' }
    });
  })(); 0`],
  settings: [`document.documentElement.dataset.theme=${JSON.stringify(process.env.SHOT_THEME || 'dark')}; App.views.editor.applyTheme(); App.views.terminals.retheme(); App.views.settings.open(${JSON.stringify(process.env.SHOT_SECTION || '')}); 0`],
  'settings-git': [`if (${JSON.stringify(process.env.SHOT_DARK || '')}) { document.documentElement.dataset.theme = 'dark'; App.views.editor.applyTheme(); } App.views.settings.open('git'); 0`],
  'settings-notifications': [`App.views.settings.open('notifications'); 0`],
  // The HPC setup checklist; SHOT_TEST also runs the key test.
  'settings-hpc': [`if (${JSON.stringify(process.env.SHOT_DARK || '')}) { document.documentElement.dataset.theme = 'dark'; App.views.editor.applyTheme(); } App.views.settings.open('hpc').then(() => { if (!${JSON.stringify(process.env.SHOT_TOP || '')}) setTimeout(() => document.querySelector('.su-list').scrollIntoView(), 600); }); if (${JSON.stringify(process.env.SHOT_TEST || '')}) setTimeout(() => App.setup.testLogin(), 800); if (${JSON.stringify(process.env.SHOT_VPN || '')}) setTimeout(() => App.setup.testVpn(), 800); 0`],
  // Signing in to Codeome's VPN tunnel; put a stand-in openconnect first on PATH (and SHELL=/bin/sh).
  // SHOT_VPN_STEP: user (nothing saved: asks for the username), password (asks for it), mfa (all saved).
  vpn: [`(async () => {
    const step = ${JSON.stringify(process.env.SHOT_VPN_STEP || 'user')};
    if (step !== 'user') { App.cfg.hpc.vpn.user = 'abc123'; await App.saveConfig(); }
    await codeome.secret.set('vpn:password', step === 'mfa' ? 'pw' : '');
    if (${JSON.stringify(process.env.SHOT_DARK || '')}) { document.documentElement.dataset.theme = 'dark'; App.views.editor.applyTheme(); }
    await App.views.settings.open('hpc');
    App.setup.startVpn();
  })(); 0`],
  // The storage host, username, password and connection.
  'settings-storage': [`if (${JSON.stringify(process.env.SHOT_DARK || '')}) { document.documentElement.dataset.theme = 'dark'; App.views.editor.applyTheme(); } App.views.settings.open('storage'); 0`],
  // SHOT_PROJECT: a folder with the agent kit installed. Opens the Agents section.
  'settings-agents': [`App.openProject(${JSON.stringify(process.env.SHOT_PROJECT || path.resolve(__dirname, '..'))}).then(() => { if (${JSON.stringify(process.env.SHOT_DARK || '')}) { document.documentElement.dataset.theme = 'dark'; App.views.editor.applyTheme(); } App.views.settings.open('agents'); }); 0`],
  // The Skills card, below the team. Use a SHOT_PROJECT that has the kit installed.
  'settings-skills': [`App.openProject(${JSON.stringify(process.env.SHOT_PROJECT || path.resolve(__dirname, '..'))}).then(async () => { if (${JSON.stringify(process.env.SHOT_DARK || '')}) { document.documentElement.dataset.theme = 'dark'; App.views.editor.applyTheme(); } await App.views.settings.open('agents'); setTimeout(() => { const r = document.querySelector('.sk-row'); if (r) r.parentElement.parentElement.scrollIntoView(); }, 1200); }); 0`],
  // Four chat tabs in different states (made up; no agent sessions are started).
  // The empty chat's specialist list. SHOT_PERSONA: the name of the row to select first.
  personas: [`(async () => {
    await App.openProject(${JSON.stringify(process.env.SHOT_PROJECT || path.resolve(__dirname, '..'))}); App.setView('agents');
    await new Promise((r) => setTimeout(r, 900));
    App.views.chat.newChat();
    if (${JSON.stringify(process.env.SHOT_DARK || '')}) { document.documentElement.dataset.theme = 'dark'; App.views.editor.applyTheme(); }
    await new Promise((r) => setTimeout(r, 500));
    const want = ${JSON.stringify(process.env.SHOT_PERSONA || '')};
    if (want) [...document.querySelectorAll('.chat-persona')].find((b) => b.textContent.includes(want))?.click();
  })(); 0`],
  chats: [`(async () => {
    const P = ${JSON.stringify(process.env.SHOT_PROJECT || path.resolve(__dirname, '..'))};
    await App.openProject(P); App.setView('agents');
    await new Promise((r) => setTimeout(r, 900));
    const C = App.views.chat;
    const mk = (title, f) => { C.newChat(); const c = C.current(); c.title = title; c.started = true; c.items.push({ t: 'user', text: title }); f(c); return c; };
    const now = Date.now();
    const first = mk('Fix the failing assembly tests', (c) => { c.running = c.busy = true; c.items.push({ t: 'job', id: 'j1', engine: 'codex', role: 'debugger', title: 'Find why test_assembly fails', status: 'running', startedAt: now - 95000 }, { t: 'job', id: 'j2', engine: 'claude', role: 'explorer', title: 'Map the assembly module', status: 'running', startedAt: now - 40000, activity: 'Read main/assembly.py' }); });
    mk('Plan the 0.4 release', (c) => { c.running = c.busy = true; const it = { t: 'ask', requestId: 'r1', questions: [{ question: 'Ship the kit update in 0.4?', header: 'Release', options: [{ label: 'Yes', description: 'Bump to 0.4.0' }, { label: 'Later' }] }] }; c.items.push(it); c.requests.r1 = { input: {}, item: it }; });
    mk('How is this project organised?', (c) => { c.running = true; c.unread = true; c.outcome = 'done'; c.items.push({ t: 'text', text: 'Three parts: **main/** (Electron), **renderer/** (UI) and **kit/**.' }); });
    const d = mk('Review my uncommitted changes', (c) => { c.running = true; c.items.push({ t: 'tool', id: 't1', name: 'Bash', input: { command: 'git diff --stat' }, done: true }, { t: 'text', text: 'The diff touches **4 files**. Two findings:\\n\\n1. renderer/js/chat.js:120 — the draft is lost when a tab closes.\\n2. Missing test for withModel.' }); });
    // SHOT_QUICK: also attach two files and open the saved-messages menu.
    if (${JSON.stringify(process.env.SHOT_QUICK || '')}) { d.items.push({ t: 'user', text: 'Does this match the README?', files: [P + '/README.md'] }); d.attach.push(P + '/package.json', P + '/main/chat.js'); }
    // SHOT_FIRST: show the first chat (the one with two running jobs) instead of the last.
    C.activate(${JSON.stringify(process.env.SHOT_FIRST || '')} ? first : d);
    if (${JSON.stringify(process.env.SHOT_SIDE || '')}) document.documentElement.style.setProperty('--side-w', ${JSON.stringify(process.env.SHOT_SIDE || '')} + 'px');
    if (${JSON.stringify(process.env.SHOT_DARK || '')}) { document.documentElement.dataset.theme = 'dark'; App.views.editor.applyTheme(); }
    if (${JSON.stringify(process.env.SHOT_QUICK || '')}) setTimeout(() => document.querySelector('.chat-row .icon-btn:last-child').click(), 300);
    // SHOT_HISTORY: save a few made-up chats and open the history.
    if (${JSON.stringify(process.env.SHOT_HISTORY || '')}) {
      const id = (n) => '00000000-0000-4000-8000-00000000000' + n;
      for (const [n, title] of ['Why is the Slurm queue empty?', 'Write the 0.3 release notes', 'Explain the transfer queue'].entries()) await codeome.chat.save(P, { id: id(n), title, started: true, items: [{ t: 'user', text: title }, { t: 'text', text: 'Done.' }] });
      await codeome.chat.save(P, { id: d.id, title: d.title, started: true, items: d.items });
      setTimeout(() => document.querySelector('.agent-head [aria-label="Chat history"]').click(), 300);
    }
  })(); 0`],
  // A chat whose context is filling up, and the Statistics tab. The meter's messages are sent
  // from here as a session would send them. CODEOME_HOME: a folder with stats/turns.jsonl to show.
  // SHOT_POPOVER: also open the chat's token popover.
  stats: [`(async () => {
    await App.openProject(${JSON.stringify(path.resolve(__dirname, '..'))}); App.setView('agents');
    await new Promise((r) => setTimeout(r, 900));
    const C = App.views.chat;
    C.newChat(); const c = C.current(); c.title = 'Rework the transfer queue'; c.started = c.running = true; c.model = 'claude-opus-5-5';
    c.items.push({ t: 'user', text: c.title }, { t: 'text', text: 'Done: the queue now retries a failed copy **twice** before it gives up.' });
    C.activate(c);
    if (${JSON.stringify(process.env.SHOT_DARK || '')}) { document.documentElement.dataset.theme = 'dark'; App.views.editor.applyTheme(); }
  })(); 0`],
  // A chat with two parallel jobs (one merged, one still running) inside an approved plan, opened as its overview.
  overview: [`(async () => {
    await App.openProject(${JSON.stringify(path.resolve(__dirname, '..'))}); App.setView('agents');
    await new Promise((r) => setTimeout(r, 900));
    const C = App.views.chat;
    C.newChat(); const c = C.current(); c.title = 'Add the overview'; c.started = true;
    const t0 = Date.now() - 3 * 3600e3, m = (n) => t0 + n * 60e3;
    c.items.push(
      { t: 'user', text: 'Show each chat as a tree over time', at: m(0) },
      { t: 'text', text: 'I will look at how chats are stored first.', at: m(1), tok: { in: 2100, out: 640, cr: 12000, cw: 0 } },
      { t: 'perm', tool: 'ExitPlanMode', input: { plan: '# Plan: chat overview\\nmodel, view, menu' }, decided: 'allow', at: m(3) },
      { t: 'job', id: 'j1', engine: 'claude', role: 'explorer', title: 'Map the chat code', status: 'done', startedAt: m(4), endedAt: m(7), at: m(4) },
      { t: 'job', id: 'j2', engine: 'codex', role: 'implementer', title: 'Overview model builder', status: 'done', startedAt: m(5), endedAt: m(14), at: m(5) },
      { t: 'job', id: 'j3', engine: 'codex', role: 'tester', title: 'Overview tests', status: 'running', startedAt: m(15), at: m(15) },
      { t: 'text', text: 'The explorer and the model builder are back; tests are still running.', at: m(16), tok: { in: 900, out: 410, cr: 30000, cw: 1200 } },
      { t: 'user', text: 'Great, ship it', at: m(60) },
      { t: 'text', text: 'Done.', at: m(61), tok: { in: 300, out: 90, cr: 34000, cw: 0 } });
    c.usage = { turns: 3, input: 3300, output: 1140, cacheRead: 76000, cacheWrite: 1200, costUsd: 0.84 };
    C.activate(c);
    if (${JSON.stringify(process.env.SHOT_DARK || '')}) { document.documentElement.dataset.theme = 'dark'; App.views.editor.applyTheme(); }
    setTimeout(() => C.overview(c), 400);
  })(); 0`],
  // A shell with some output and the find bar open on a word in it.
  'terminal-search': [`(async () => {
    await App.openProject(${JSON.stringify(path.resolve(__dirname, '..'))});
    const t = await App.views.terminals.localShell(${JSON.stringify(path.resolve(__dirname, '..'))});
    setTimeout(() => {
      codeome.pty.write(t.id, "PS1='alex@example:~/projects/codeome$ '; clear; for i in 1 2 3 4 5 6; do echo \\"sample_$i  reads=$((i*120000))  status=ok\\"; done; echo 'sample_7  reads=0  status=failed'; echo 'sample_8  reads=95000  status=ok'\\r");
      setTimeout(() => { t.find.open(); const i = t.el.querySelector('.term-find-input'); i.value = 'sample'; i.dispatchEvent(new Event('input')); }, 1500);
    }, 1500);
  })(); 0`],
  // SHOT_PROJECT: an R project. Starts an R console there and draws a few plots.
  // SHOT_PLOTS: also pick a journal size and open the plots in a tab ('tab').
  plots: [`(async () => {
    const P = ${JSON.stringify(process.env.SHOT_PROJECT || path.resolve(__dirname, '..'))};
    await App.openProject(P);
    if (${JSON.stringify(process.env.SHOT_DARK || '')}) { document.documentElement.dataset.theme = 'dark'; App.views.editor.applyTheme(); App.views.terminals.retheme(); }
    document.documentElement.style.setProperty('--side-w', '380px');
    await App.views.terminals.sendR('plot(1:10, main = "Base graphics"); abline(h = 5, col = "tomato")');
    await App.views.terminals.sendR('hist(rnorm(500), col = "grey80", main = "Histogram")');
    await App.views.terminals.sendR('library(ggplot2); ggplot(mtcars, aes(wt, mpg, colour = factor(cyl))) + geom_point(size = 2) + theme_minimal()');
    const mode = ${JSON.stringify(process.env.SHOT_PLOTS || '')};
    if (mode) setTimeout(() => {
      const v = App.views.plots.viewers[0];
      v.preset.value = 'col1'; v.preset.dispatchEvent(new Event('change'));
      if (mode === 'tab') App.views.plots.openTab();
    }, 5000);
    // SHOT_EXPORT: a folder to export the current plot to, in every format, and copy it.
    const ex = ${JSON.stringify(process.env.SHOT_EXPORT || '')};
    if (ex) setTimeout(async () => {
      const e = App.views.plots.current(), cv = App.views.plots.canvas();
      for (const fmt of ['png', 'pdf', 'svg', 'tiff', 'jpeg', 'eps']) {
        const r = await codeome.plots.render({ where: e.where, dir: e.dir, id: e.id, rev: e.rev, fmt, w: cv.w, h: cv.h, res: cv.dpi, bg: cv.bg, out: ex + '/plot.' + fmt });
        console.warn('export', fmt, JSON.stringify(r));
      }
      await App.views.plots.copy();
      console.warn('code', App.views.plots.code('ggsave'), '|', App.views.plots.code('device'));
    }, 7000);
  })(); 0`],
  // SHOT_PROJECT: an R project; the Packages view with its Python and R sections.
  packages: [`(async () => {
    await App.openProject(${JSON.stringify(process.env.SHOT_PROJECT || path.resolve(__dirname, '..'))});
    if (${JSON.stringify(process.env.SHOT_DARK || '')}) { document.documentElement.dataset.theme = 'dark'; App.views.editor.applyTheme(); }
    document.documentElement.style.setProperty('--side-w', '380px');
    App.setView('packages');
    // SHOT_RFILTER: filter the R library list, to keep a long system library out of the picture.
    const rf = ${JSON.stringify(process.env.SHOT_RFILTER || '')};
    if (rf) setTimeout(() => { const i = document.querySelector('[aria-label="Filter installed R packages"]'); i.value = rf; i.dispatchEvent(new Event('input')); }, 2500);
  })(); 0`],
  // Settings → Accounts & limits with five made-up accounts: confirmed, signed out, another sign-in, and one doubled.
  'settings-accounts': [`(async () => {
    const now = Date.now() / 1000, nextTue = (() => { const d = new Date(); d.setDate(d.getDate() + ((2 - d.getDay() + 7) % 7 || 7)); d.setHours(12, 0, 0, 0); return d.getTime() / 1000; })(), w = (a, b) => ({ fiveHour: { pct: a, resetsAt: now + 4800 }, weekly: { pct: b, resetsAt: nextTue } });
    const fake = { version: 1, stopAt: 90,
      claude: { active: 'me@example.org', accounts: [
        { name: 'me@example.org', dir: '', email: 'me@example.org', plan: 'max', signedIn: true, windows: w(93, 61), asOf: now - 90 },
        { name: 'lab@example.org', dir: '~/.claude-lab-example-org', email: 'lab@example.org', plan: 'pro', signedIn: true, windows: w(12, 34), asOf: now - 600 },
        { name: 'teaching@example.org', dir: '~/.claude-teaching-example-org', signedIn: false, signedOut: true, windows: {} }] },
      codex: { active: 'me@example.org', accounts: [
        { name: 'me@example.org', dir: '', email: 'me@example.org', plan: 'plus', signedIn: true, windows: { weekly: w(41, 77).weekly }, asOf: now - 120 }, // a plan with no 5-hour window
        { name: 'lab@example.org', dir: '~/.codex-lab-example-org', email: 'me@example.org', plan: 'plus', signedIn: true, mismatch: true, signedOut: true, windows: w(41, 77), asOf: now - 120 }] } };
    for (const e of ['claude', 'codex']) App.cfg.accounts[e] = { active: fake[e].active, list: fake[e].accounts.map((a) => ({ name: a.name, dir: a.dir })) };
    const U = App.views.usage;
    const put = () => { U.snap = fake; U.paint(); };
    put(); setInterval(() => { if (U.snap !== fake) { put(); App.emit('usage', fake); } }, 150);
    if (${JSON.stringify(process.env.SHOT_DARK || '')}) { document.documentElement.dataset.theme = 'dark'; App.views.editor.applyTheme(); }
    await App.views.settings.open('accounts');
  })(); 0`],
  // Two project cards, a file in each, and usage bars from made-up readings.
  projects: [`(async () => {
    const now = Date.now() / 1000, nextTue = (() => { const d = new Date(); d.setDate(d.getDate() + ((2 - d.getDay() + 7) % 7 || 7)); d.setHours(12, 0, 0, 0); return d.getTime() / 1000; })(), w = (a, b) => ({ fiveHour: { pct: a, resetsAt: now + 4800 }, weekly: { pct: b, resetsAt: nextTue } });
    App.views.usage.snap = { version: 1, stopAt: 90,
      claude: { active: 'me@example.org', accounts: [{ name: 'me@example.org', dir: '', email: 'me@example.org', plan: 'max', signedIn: true, windows: w(93, 61), asOf: now - 90 }, { name: 'lab@example.org', dir: '~/.claude-lab-example-org', email: 'lab@example.org', plan: 'pro', signedIn: true, windows: w(12, 34), asOf: now - 600 }] },
      codex: { active: 'me@example.org', accounts: [{ name: 'me@example.org', dir: '', email: 'me@example.org', plan: 'plus', signedIn: true, windows: w(41, 77), asOf: now - 120 }] } };
    App.cfg.accounts.claude.list = [{ name: 'me@example.org', dir: '' }, { name: 'lab@example.org', dir: '~/.claude-lab-example-org' }];
    App.views.usage.paint();
    const fake = App.views.usage.snap;
    setTimeout(() => { App.views.usage.snap = fake; App.views.usage.paint(); App.emit('usage', fake); }, 1800);
    await App.openProject(${JSON.stringify(process.env.SHOT_PROJECT2 || path.resolve(__dirname, '../kit'))});
    await App.views.editor.openFile(${JSON.stringify(path.resolve(__dirname, '../kit/manifest.json'))});
    // SHOT_LINK: connect this project to the other one and to a closed one, shown as chained tags in the title bar.
    if (${JSON.stringify(process.env.SHOT_LINK || '')}) App.cfg.projectLinks[${JSON.stringify(path.resolve(__dirname, '..'))}] = [${JSON.stringify(process.env.SHOT_PROJECT2 || path.resolve(__dirname, '../kit'))}, ${JSON.stringify(path.resolve(__dirname, '../renderer'))}];
    await App.views.projects.open(${JSON.stringify(path.resolve(__dirname, '..'))});
    await App.views.editor.openFile(${JSON.stringify(path.resolve(__dirname, '../main/usage.js'))});
    App.views.projects.state[${JSON.stringify(process.env.SHOT_PROJECT2 || path.resolve(__dirname, '../kit'))}] = { jobs: 2 };
    App.views.projects.render();
    App.setView('agents');
    if (${JSON.stringify(process.env.SHOT_LIGHT || '')}) { document.documentElement.dataset.theme = 'light'; App.views.editor.applyTheme(); document.querySelector('.proj-fold').click(); }
    if (${JSON.stringify(process.env.SHOT_POPOVER || '')}) setTimeout(() => document.querySelector('.u-eng').click(), 2000);
    if (${JSON.stringify(process.env.SHOT_DARK || '')}) { document.documentElement.dataset.theme = 'dark'; App.views.editor.applyTheme(); }
    // SHOT_COLOR: open the color picker from the title-bar tag (a swatch number also picks that swatch).
    const pick = ${JSON.stringify(process.env.SHOT_COLOR || '')};
    if (pick) setTimeout(() => { document.getElementById('project-btn').click(); document.querySelector('#menu-pop button').click(); if (+pick) document.querySelectorAll('.swatch')[+pick].click(); }, 2000);
  })(); 0`],
  // Settings → Secrets with three made-up secrets. SHOT_ENV: also start a terminal and an agent
  // session and log which of them each one sees.
  'settings-secrets': [`(async () => {
    if (${JSON.stringify(process.env.SHOT_DARK || '')}) { document.documentElement.dataset.theme = 'dark'; App.views.editor.applyTheme(); }
    for (const n of ['GITHUB_TOKEN', 'HF_TOKEN', 'ZENODO_COPY']) await codeome.secrets.set(n, 'made-up-' + n.toLowerCase());
    App.cfg.secrets = [{ name: 'GITHUB_TOKEN', note: 'Fine-grained, read-only. Expires March 2027', terminals: true, agents: true }, { name: 'HF_TOKEN', note: '', terminals: true, agents: false, projects: [${JSON.stringify(path.resolve(__dirname, '..'))}] }, { name: 'ZENODO_COPY', note: 'Copy only', terminals: false, agents: false }, { name: 'LOST', note: '', terminals: false, agents: false }];
    await App.saveConfig();
    await App.views.settings.open('secrets');
    if (${JSON.stringify(process.env.SHOT_PICK || '')}) document.querySelectorAll('.sec-scope')[1].click();
    if (${JSON.stringify(process.env.SHOT_ENV || '')}) {
      const seen = {};
      codeome.pty.onData(({ id, data }) => { seen[id] = (seen[id] || '') + data; });
      const cmd = 'echo "sees:[$GITHUB_TOKEN][$HF_TOKEN][$ZENODO_COPY]"';
      await codeome.pty.spawn({ id: 'shot-task', kind: 'task', command: cmd, cwd: '~', project: ${JSON.stringify(path.resolve(__dirname, '..'))} });
      await codeome.pty.spawn({ id: 'shot-other', kind: 'task', command: cmd, cwd: '~', project: '/somewhere/else' });
      await codeome.pty.spawn({ id: 'shot-agent', kind: 'agent-local', command: cmd, cwd: '~' });
      await new Promise((r) => setTimeout(r, 1800));
      for (const id of Object.keys(seen)) console.warn(id, (seen[id].match(/sees:\\[[^\\n\\r]*/) || ['nothing'])[0]);
      console.warn('copy', JSON.stringify(await codeome.secrets.copy('ZENODO_COPY')), JSON.stringify(await codeome.secrets.copy('LOST')), JSON.stringify(await codeome.secrets.set('PATH', 'x')));
    }
  })(); 0`],
  // Five project cards in two groups, the second folded, and one card in no group.
  // SHOT_NARROW: also collapse the column to monograms.
  groups: [`(async () => {
    const root = ${JSON.stringify(path.resolve(__dirname, '..'))}, dirs = ['kit', 'main', 'renderer', 'test'].map((d) => root + '/' + d);
    for (const d of [...dirs, root]) await App.openProject(d);
    App.cfg.projectGroups = [{ id: 'a', name: 'Thesis', collapsed: false }, { id: 'b', name: 'Teaching', collapsed: true }, { id: 'c', name: 'Side projects', collapsed: false }];
    App.cfg.projectGroup = { [dirs[0]]: 'a', [root]: 'a', [dirs[1]]: 'b', [dirs[2]]: 'b' };
    App.cfg.projectLinks = { [root]: [dirs[0], dirs[3]], [dirs[0]]: [root], [dirs[3]]: [root] };
    App.views.projects.state[dirs[1]] = { jobs: 1 };
    App.views.projects.render();
    if (${JSON.stringify(process.env.SHOT_DARK || '')}) { document.documentElement.dataset.theme = 'dark'; App.views.editor.applyTheme(); }
    if (${JSON.stringify(process.env.SHOT_NARROW || '')}) document.querySelector('.proj-fold').click();
    // SHOT_LINKS: open the connections of the active project from its chain.
    if (${JSON.stringify(process.env.SHOT_LINKS || '')}) document.querySelector('.proj.active .plink').click();
  })(); 0`]
};

app.whenReady().then(() => {
  setTimeout(async () => {
    let dbg, error;
    try {
    const win = BrowserWindow.getAllWindows()[0];
    if (scenario === 'xmsg') win.setSize(1500, 1400);
    // SHOT_W: window width in px, to check the title bar in a narrow window.
    if (process.env.SHOT_W) win.setSize(Number(process.env.SHOT_W), win.getSize()[1]);
    win.webContents.on('console-message', (_e, level, msg) => { if (level >= 1) console.log('[renderer]', msg); });
    for (const s of steps[scenario] || []) { try { await win.webContents.executeJavaScript(s); } catch (e) { console.log('step error', e.message); } }
    await new Promise((r) => setTimeout(r, Number(process.env.SHOT_WAIT) || 2500));
    if (scenario === 'chat-collision') {
      const chats = await win.webContents.executeJavaScript('App.views.chat.byProject[App.project].tabs.map((c) => ({ id: c.id, title: c.title, code: c.code, note: c.note }))');
      const file = path.resolve(__dirname, '../renderer/js/chat.js');
      win.webContents.send('chat:event', { id: chats[0].id, msg: { type: 'collision', path: file, tool: 'Edit', others: [{ chat_id: chats[1].id, engine: 'codex', title: chats[1].title, code: chats[1].code, note: chats[1].note, ts: Date.now() / 1000 }] } });
      win.webContents.send('chat:event', { id: chats[1].id, msg: { type: 'collision', path: file, tool: 'Edit', others: [{ chat_id: chats[0].id, engine: 'claude', title: chats[0].title, code: chats[0].code, note: chats[0].note, ts: Date.now() / 1000 }] } });
      await new Promise((r) => setTimeout(r, 150));
      const visible = await win.webContents.executeJavaScript(`({ notice: document.querySelector('.chat-notice').textContent,
        badges: document.querySelectorAll('.ctab .ccollisions').length,
        codes: [...document.querySelectorAll('.ctab .ccode')].map((el) => el.textContent),
        ellipsised: document.querySelector('.ctab.active .ct').scrollWidth > document.querySelector('.ctab.active .ct').clientWidth,
        summary: document.querySelector('.chat-sum').textContent,
        tooltip: document.querySelector('.ctab.active').title })`);
      if (!visible.notice.includes('Also edited by BCDF Update parser (Claude): renderer/js/chat.js — note: Parser edits need review.') ||
          visible.badges !== 2 || !visible.codes.includes('BCDF') || !visible.codes.includes('GHJK') ||
          !visible.ellipsised || !visible.summary.includes('2 collisions') ||
          !visible.tooltip.includes('GHJK · ') || !visible.tooltip.includes('BCDF Update parser (Claude): renderer/js/chat.js — note: Parser edits need review.'))
        throw new Error('Collision UI is missing its notice, codes, ellipsis, badges, summary or tooltip.');
    }
    if (scenario === 'browser') {
      await win.webContents.executeJavaScript(`App.views.browser.open(); 0`);
      await new Promise((r) => setTimeout(r, 600));
      await win.webContents.executeJavaScript(`codeome.browser.navigate(App.views.editor.tabs.find((t) => t.key === 'browser').id, 'https://example.org'); 0`);
      await new Promise((r) => setTimeout(r, 3000));
    }
    if (scenario === 'stats') {
      const id = await win.webContents.executeJavaScript('App.views.chat.current().id');
      const say = (msg) => win.webContents.send('chat:event', { id, msg });
      say({ type: 'context', used: 61000, window: 0 });
      say({ type: 'turn_usage', input: 5200, output: 9100, cacheRead: 1840000, cacheWrite: 96000, costUsd: 2.41, context: 148200, peak: 148200, window: 200000, compactions: 0, run: {} });
      say({ type: 'result', subtype: 'success' });
      await win.webContents.executeJavaScript(`App.views.stats.open(); if (${JSON.stringify(process.env.SHOT_POPOVER || '')}) setTimeout(() => document.querySelector('.chat-ctx').click(), 400); 0`);
    }
    // SHOT_NOJOB: leave the job's detail tab closed (the made-up job has no log to show).
    if (scenario === 'slurm') await win.webContents.executeJavaScript(`App.views.slurm.stop(); App.views.slurm.render(); if (!${JSON.stringify(process.env.SHOT_NOJOB || '')}) App.views.slurm.openJob(App.views.slurm.queue[0]);`).catch((e)=>console.log(e.message));
    await new Promise((r) => setTimeout(r, 800));
    // Capture runs hide update toasts (they reflect this Mac's installed tools, not the app).
    if (BG) await win.webContents.insertCSS('#toasts { display: none !important; }');
    const theme = process.env.SHOT_THEME;
    if (theme) {
      await win.webContents.executeJavaScript(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}; App.views.editor.applyTheme(); try { App.views.terminals.retheme(); } catch {} 0`);
      await new Promise((r) => setTimeout(r, 900));
    }
    let shoot;
    if (BG) {
      dbg = win.webContents.debugger;
      dbg.attach('1.3');
      const scale = Number(process.env.SHOT_SCALE) || 2;
      const [w, h] = await win.webContents.executeJavaScript('[innerWidth, innerHeight]');
      await dbg.sendCommand('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: scale, mobile: false });
      await new Promise((r) => setTimeout(r, 700));
      shoot = async (clip) => Buffer.from((await dbg.sendCommand('Page.captureScreenshot', { format: 'png', fromSurface: true, ...(clip ? { clip: { ...clip, scale: 1 } } : {}) })).data, 'base64');
    } else shoot = async (clip) => (await win.webContents.capturePage(clip)).toPNG();
    fs.writeFileSync(path.join(out, scenario + '.png'), await shoot());
    // SHOT_CLIP: a CSS selector; also save just that element (12px padding, kept inside the window) as
    // <scenario>-clip.png, or SHOT_CLIP_NAME.png. SHOT_CLIP_ALL=1 joins every match into one rectangle.
    if (process.env.SHOT_CLIP) {
      const r = await win.webContents.executeJavaScript(`(() => {
        const els = [...document.querySelectorAll(${JSON.stringify(process.env.SHOT_CLIP)})].filter((e) => e.getBoundingClientRect().width);
        if (!els.length) return null;
        const bs = (${JSON.stringify(process.env.SHOT_CLIP_ALL || '')} ? els : els.slice(0, 1)).map((e) => e.getBoundingClientRect());
        const x1 = Math.min(...bs.map((b) => b.left)), y1 = Math.min(...bs.map((b) => b.top)), x2 = Math.max(...bs.map((b) => b.right)), y2 = Math.max(...bs.map((b) => b.bottom));
        const x = Math.max(0, Math.floor(x1 - 12)), y = Math.max(0, Math.floor(y1 - 12));
        return { x, y, width: Math.min(innerWidth, Math.ceil(x2 + 12)) - x, height: Math.min(innerHeight, Math.ceil(y2 + 12)) - y };
      })()`);
      if (r) fs.writeFileSync(path.join(out, path.basename(process.env.SHOT_CLIP_NAME || scenario + '-clip') + '.png'), await shoot(r));
      else console.log('clip: no element matches', process.env.SHOT_CLIP);
    }
    if (scenario === 'projectsettings') {
      const layout = await win.webContents.executeJavaScript(`(() => {
        const panel = document.querySelector('.view[data-view="projectSettings"]');
        const cards = [...panel.querySelectorAll('.ps-card')];
        panel.scrollTop = panel.scrollHeight;
        const bounds = panel.getBoundingClientRect();
        const visible = (element) => {
          const rect = element.getBoundingClientRect();
          return rect.top >= bounds.top - 1 && rect.bottom <= bounds.bottom + 1;
        };
        return { cardsFit: cards.every((card) => card.scrollHeight <= card.clientHeight + 2),
          bottomVisible: visible(panel.querySelector('[data-chat-key="engine"]')) && visible(panel.querySelector('.ps-footer')) };
      })()`);
      if (!layout.cardsFit) throw new Error('Project settings card contents are clipped.');
      if (!layout.bottomVisible) throw new Error('Project settings cannot scroll to its last row and footer.');
      await new Promise((r) => setTimeout(r, 150));
      fs.writeFileSync(path.join(out, 'projectsettings-bottom.png'), await shoot());
    }
    if (scenario === 'project-notifications') {
      await win.webContents.executeJavaScript(`(() => {
        const panel = document.querySelector('.view[data-view="projectSettings"]');
        const card = [...panel.querySelectorAll('.ps-card')].find((el) => el.querySelector('.ps-card-title')?.textContent === 'Notifications');
        if (!card) throw new Error('Notifications card is missing.');
        panel.scrollTop = card.offsetTop + card.offsetHeight - panel.clientHeight + 24;
      })()`);
      await new Promise((r) => setTimeout(r, 150));
      fs.writeFileSync(path.join(out, 'project-notifications-bottom.png'), await shoot());
    }
    const errs = await win.webContents.executeJavaScript('window.__errs || []').catch(() => []);
    console.log('saved', scenario, errs.length ? errs : '');
    } catch (e) {
      error = e;
      console.error('screenshot capture failed:', e);
    } finally {
      if (dbg) {
        try { if (dbg.isAttached()) dbg.detach(); } catch (e) { error = e; console.error('CDP detach failed:', e); }
      }
    }
    app.exit(error ? 1 : 0);
  }, 5000);
});
