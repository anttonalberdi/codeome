// Settings stored as JSON in the app's user-data folder; tokens are encrypted
// with the macOS Keychain via Electron's safeStorage.
const fs = require('fs');
const { isAbsoluteProject } = require('./platform');
const path = require('path');
const os = require('os');
const { app, safeStorage } = require('electron');
const { kindOf, extError } = require('./secrets');
const notifySettings = require('./notifysettings');

const DEFAULTS = {
  localRoot: path.join(os.homedir()),
  projectsDir: '',         // where a project cloned from a git URL gets its folder; '' is ~/Codeome
  hpc: {
    host: '',              // an alias from ~/.ssh/config, or user@login.cluster.org
    remoteRoot: '~',       // starting folder on the HPC
    agentRoot: '',         // where agents put the projects they run on the HPC, one folder each; '' leaves it to them
    vpnCheckHost: '',      // optional host to probe to tell whether the VPN is up
    autoReconnect: true,   // open the connection again when it drops
    useTmux: true,         // run remote agent sessions inside tmux so they survive disconnects
    // How the HPC's network is reached. system: campus, or a VPN for the whole Mac (Cisco Secure Client);
    // tunnel: Codeome's own OpenConnect tunnel, used only for its connections to the HPC.
    vpn: { mode: 'system', server: '', user: '', port: 11080, args: '' }
  },
  // Long-term storage reached over SFTP, e.g. ERDA (io.erda.dk); it needs no shell.
  storage: {
    host: '',              // an alias from ~/.ssh/config, a host name, or user@io.erda.dk
    user: '',              // the username, e.g. you@example.org; '' uses the login or ~/.ssh/config
    root: '',              // starting folder; '' is the login folder
    hpcHost: ''            // how the HPC reaches it for direct copies; '' uses host
  },
  // The R console: a command on this Mac, and one on the HPC (e.g. "module load R && R …").
  r: { local: 'R --no-save --quiet', remote: 'R --no-save --quiet' },
  // The Plots view: capture plots from R consoles, and the canvas they are drawn and exported at.
  // fit: draw at the size of the panel; otherwise w × h in `unit` (in, cm, mm, px) at dpi.
  plots: { capture: true, show: true, fit: true, w: 7, h: 5, unit: 'in', dpi: 300, bg: 'white', format: 'pdf' },
  // Inkscape turns figures into publication-ready ones. '' finds it in Applications or on the PATH; set a path to override.
  figures: { inkscape: '' },
  agents: [
    { name: 'Claude Code', cmd: 'claude' },
    { name: 'Codex', cmd: 'codex' }
  ],
  python: { local: 'python3', remote: 'python3' },
  zenodo: { sandbox: false },
  // Claude Code sessions started by Codeome: leave Claude's co-author trailer and "Generated with
  // Claude Code" line out of commits and pull requests (passed with --settings; your files are untouched).
  claude: { noCoAuthor: true },
  // Your own secrets, by name: { name, note, group?, terminals, agents, hpc, projects, kind, ext? }. The values are in the
  // Keychain-encrypted store; group is display-only metadata. See secrets.js for where each is set as an environment variable.
  secrets: [],
  editor: { fontSize: 13, theme: 'auto' },
  slurm: { refreshSeconds: 20, historyDays: 3 },
  // An account is { name, dir }: name is the email it signs in with, dir its config folder
  // (CLAUDE_CONFIG_DIR / CODEX_HOME), chosen by Codeome; '' is the CLI's default. The CLI's
  // own folder starts as 'Default' and takes its email once it is signed in.
  accounts: {
    claude: { active: 'Default', list: [{ name: 'Default', dir: '' }] },
    codex: { active: 'Default', list: [{ name: 'Default', dir: '' }] }
  },
  // Agent jobs are held back once the 5-hour or weekly limit passes this percentage.
  usage: { stopAt: 90, codexRefreshSeconds: 180 },
  remote: {
    enabled: false,
    mode: 'serve',         // 'serve' or 'tailnet'
    port: 0,               // 0 uses port 47821
    phoneSendModes: 'default', // chats that accept messages from the phone: 'default' (default mode only), 'auto' (also auto), 'all' (also accept-edits and bypass)
    phoneBashAllow: ['ls', 'cat', 'head', 'tail', 'wc', 'pwd', 'echo', 'git status', 'git diff', 'git log', 'git show', 'git branch', 'npm test', 'npm run test', 'node --test', 'pytest', 'grep', 'rg', 'find', 'which', 'date'],
    requireDesktopFor: [
      { tool: 'Bash', pattern: '\\brm\\s+-(?:rf|fr)\\b' },
      { tool: 'Bash', pattern: '\\bsudo\\b' },
      { tool: 'Bash', pattern: '\\b(?:curl|wget)\\b[^\\n|]{0,200}\\|\\s*(?:ba)?sh\\b' },
      { tool: 'Bash', pattern: '\\bgit\\s+push\\b' },
      { tool: 'Bash', pattern: '\\bssh\\b' },
      { tool: 'Write', outsideProject: true },
      { tool: 'Edit', outsideProject: true },
      { role: 'hpc-operator' }
    ],
    ntfy: { enabled: false, server: 'https://ntfy.sh' },
    notifyOnlyWhenAway: true
  },
  // model: the orchestrator's Claude model; '' uses the command's own. modelPicked: chosen in Settings.
  // effort: its effort level (low … max); '' leaves it to the model.
  // quick: messages sent often, listed under the button beside the message box.
  // codexModel/codexEffort: the same for chats on Codex ('' leaves them to Codex).
  // keepAwake: stop the Mac idle-sleeping while an agent turn is running.
  // suggest: show clickable replies (a small model call) under a question that offers none.
  // tabNames: after five messages, offer short names for a tab still titled with the first message.
  // contextWarnAt: a chat suggests starting a new one once its context window is this full (%).
  chat: { model: 'sonnet', modelPicked: false, effort: '', codexModel: '', codexEffort: '', mode: '', engine: '', quick: ['Commit, push and deploy'], contextWarnAt: 70, suggest: true, tabNames: true, keepAwake: true },
  forum: { defaultBudget: 0, summaryTokens: 6000, recentMessages: 8, checkModel: 'haiku', codexCheckModel: '', checkEffort: 'low', checkTimeoutMs: 30000 },
  issues: { enabled: false, pollMinutes: 10, model: 'sonnet', notify: true, triageCap: 3,
    dailyTriageCap: 30, autoTriageOutsiders: true, authors: 'everyone', label: '' },
  notifications: notifySettings.sanitize(),
  projectNotify: {},    // project path → notification overrides; absent fields inherit
  projectIssues: {},      // project path → { enabled, enabledAt }; first enable time is an ISO string or null
  chatTabs: {},           // project → { open: [chat ids], active } for the chat tabs
  cloneUrls: {},
  openProjects: [],       // project cards in the left column, in order
  projectColors: {},      // project → hue (0–359) of its card and title-bar tag; picked when first opened
  projectGroups: [],      // groups of cards, in order: { id, name, collapsed }
  projectGroup: {},       // project → id of its group; kept when the project is closed
  savedGroups: {},        // name → project paths to open together
  scratchpads: {},        // project → the text of its scratchpad, shown when no file is open
  projectLinks: {},       // project → [projects connected to it]; both ways, kept when a project is closed
  projectHpc: {},         // project → { paths: [HPC folders] }; first folder is the root
  gitAccounts: [],        // GitHub account metadata; tokens stay in the encrypted secret store
  projectAccounts: {},    // project → GitHub account id; kept when the project is closed
  remoteDevices: [],      // paired device metadata and token hashes; never plaintext tokens
  policyDefaults: {},     // app-wide agent policy switch values
  projectPolicy: {},      // project path → agent policy switch values
  browserPolicy: {},      // project path → the agent browser's rules: { allow, never, allowLocal, gateEverySubmit, keywords, patterns, delay }; see browser-policy.js
  projectChat: {},        // project path → agent chat defaults
  showHidden: true,       // list dotfiles (.gitignore, .readthedocs.yaml…) in the file views
  activeProject: null,
  projectLayout: {},      // project → { side, fold, panelH, panelOff }: sidebar width, folded side, terminal panel height and fold
  projectViews: {},       // project → { view, pane } it was left on; restored when switching back or reopening
  // panes: the Files view's sections (local / remote / storage) → { title, collapsed, weight };
  // pkgPanes: the same for the Packages view (python / r), plus shown: true|false for R;
  // transfer: the Transfer view → { left, right: { host, dirs }, queueH, parallel }.
  ui: { projectsSort: 'custom', projectsCollapsed: false, panes: {}, pkgPanes: {}, slurmPanes: {}, gitPanes: {}, transfer: {} },
  recentFolders: [],
  transferFavs: { local: [], remote: [], storage: [] }  // favourite folders of the Transfer view, per host
};

function file(name) { return path.join(app.getPath('userData'), name); }

function deepMerge(base, over) {
  if (Array.isArray(base) || typeof base !== 'object' || base === null) return over === undefined ? base : over;
  const out = { ...base };
  for (const k of Object.keys(over || {})) {
    if (['__proto__', 'constructor', 'prototype'].includes(k)) continue;
    out[k] = deepMerge(base[k], over[k]);
  }
  return out;
}

function forumSettings(value) {
  const forum = deepMerge(DEFAULTS.forum, value);
  for (const [key, lo, hi] of [['defaultBudget', 0, 20], ['summaryTokens', 1000, 50000], ['recentMessages', 2, 30], ['checkTimeoutMs', 1000, 120000]]) {
    const n = Number(forum[key]);
    forum[key] = Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.floor(n))) : DEFAULTS.forum[key];
  }
  if (!['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(forum.checkEffort)) forum.checkEffort = 'low';
  for (const key of ['checkModel', 'codexCheckModel'])
    if (typeof forum[key] !== 'string' || forum[key].length > 100) forum[key] = DEFAULTS.forum[key];
  return forum;
}

function issueSettings(value) {
  const issues = value && typeof value === 'object' && !Array.isArray(value) ? deepMerge(DEFAULTS.issues, value) : { ...DEFAULTS.issues };
  for (const [key, lo, hi] of [['pollMinutes', 2, 1440], ['triageCap', 0, 20], ['dailyTriageCap', 0, 500]]) {
    const n = issues[key];
    issues[key] = Number.isInteger(n) ? Math.max(lo, Math.min(hi, n)) : DEFAULTS.issues[key];
  }
  for (const key of ['enabled', 'notify', 'autoTriageOutsiders'])
    if (typeof issues[key] !== 'boolean') issues[key] = DEFAULTS.issues[key];
  if (!['everyone', 'collaborators'].includes(issues.authors)) issues.authors = DEFAULTS.issues.authors;
  for (const key of ['model', 'label'])
    if (typeof issues[key] !== 'string' || issues[key].length > 100) issues[key] = DEFAULTS.issues[key];
  if (!/^[A-Za-z0-9][\w.:\/-]*$/.test(issues.model)) issues.model = DEFAULTS.issues.model;
  return issues;
}

function validIssueTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return false;
  const date = new Date(Date.UTC(Number(value.slice(0, 4)), Number(value.slice(5, 7)) - 1, Number(value.slice(8, 10))));
  return Number.isFinite(Date.parse(value)) && date.toISOString().slice(0, 10) === value.slice(0, 10);
}

function projectIssuesSettings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out = {};
  for (const [project, entry] of Object.entries(value)) {
    if (!isAbsoluteProject(project) || !entry || typeof entry !== 'object' || Array.isArray(entry) ||
        typeof entry.enabled !== 'boolean' || (entry.enabledAt !== null && !validIssueTime(entry.enabledAt))) continue;
    out[project] = { enabled: entry.enabled, enabledAt: entry.enabledAt };
  }
  return out;
}

function projectHpcSettings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out = {};
  for (const [project, entry] of Object.entries(value)) {
    if (!isAbsoluteProject(project) || !entry || !Array.isArray(entry.paths)) continue;
    const paths = [...new Set(entry.paths.filter((p) => typeof p === 'string').map((p) => p.trim()).filter((p) => isAbsoluteProject(p) || p.startsWith('~')).map((p) => p.replace(/\/+$/, '') || '/'))];
    if (paths.length) out[project] = { paths };
  }
  return out;
}

function secretSettings(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((s) => s && typeof s === 'object' && !Array.isArray(s)).map((s) => {
    const entry = {};
    for (const field of ['name', 'note', 'terminals', 'agents', 'hpc', 'projects'])
      if (Object.prototype.hasOwnProperty.call(s, field)) entry[field] = s[field];
    if (typeof s.group === 'string') {
      const group = s.group.trim().slice(0, 60);
      if (group) entry.group = group;
    }
    entry.kind = kindOf(s);
    if (entry.kind === 'file' && s.ext && !extError(s.ext)) entry.ext = s.ext;
    return entry;
  });
}

function load() {
  try {
    const saved = JSON.parse(fs.readFileSync(file('config.json'), 'utf8'));
    // An empty model saved before Sonnet became the default was never a choice.
    if (saved.chat && saved.chat.model === '' && !saved.chat.modelPicked) delete saved.chat.model;
    const cfg = deepMerge(DEFAULTS, saved);
    cfg.forum = forumSettings(cfg.forum);
    cfg.issues = issueSettings(saved.issues);
    cfg.notifications = notifySettings.sanitize(saved.notifications);
    cfg.projectNotify = notifySettings.sanitizeProject(saved.projectNotify);
    cfg.projectIssues = projectIssuesSettings(cfg.projectIssues);
    cfg.projectHpc = projectHpcSettings(cfg.projectHpc);
    cfg.secrets = secretSettings(cfg.secrets);
    return cfg;
  }
  catch { return JSON.parse(JSON.stringify(DEFAULTS)); }
}

function save(cfg) {
  const { validateRemoteConfig } = require('./remote-server');
  const error = validateRemoteConfig(cfg.remote);
  if (error) throw new Error(error);
  cfg.forum = forumSettings(cfg.forum);
  cfg.notifications = notifySettings.sanitize(cfg.notifications);
  cfg.projectNotify = notifySettings.sanitizeProject(cfg.projectNotify);
  cfg.projectHpc = projectHpcSettings(cfg.projectHpc);
  cfg.secrets = secretSettings(cfg.secrets);
  fs.mkdirSync(app.getPath('userData'), { recursive: true });
  fs.writeFileSync(file('config.json'), JSON.stringify(cfg, null, 2), { mode: 0o600 });
  if (typeof fs.chmodSync === 'function') fs.chmodSync(file('config.json'), 0o600);
  return cfg;
}

function readSecrets() {
  let buf;
  try {
    buf = fs.readFileSync(file('secrets.bin'));
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw e;
  }
  return JSON.parse(safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(buf) : buf.toString('utf8'));
}

function setSecret(key, value) {
  const s = readSecrets();
  if (value) s[key] = value; else delete s[key];
  const json = JSON.stringify(s);
  const data = safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(json) : Buffer.from(json);
  fs.mkdirSync(app.getPath('userData'), { recursive: true });
  fs.writeFileSync(file('secrets.bin'), data, { mode: 0o600 });
}

function getSecret(key) { try { return readSecrets()[key] || ''; } catch { return ''; } }
function hasSecret(key) { return !!getSecret(key); }
function secretsEncrypted() { return safeStorage.isEncryptionAvailable(); }

module.exports = { load, save, getSecret, setSecret, hasSecret, secretsEncrypted, DEFAULTS };
