// Exposes a narrow, typed bridge to the renderer.
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const invoke = (ch) => (...a) => ipcRenderer.invoke(ch, ...a);
const on = (ch) => (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on(ch, h); return () => ipcRenderer.removeListener(ch, h); };

contextBridge.exposeInMainWorld('codeome', {
  platform: process.platform,
  version: invoke('app:version'),
  logError: (error) => ipcRenderer.send('log:renderer', error),
  pathForFile: (f) => { try { return webUtils.getPathForFile(f); } catch { return ''; } },
  config: { get: invoke('config:get'), set: invoke('config:set') },
  notify: {
    show: (payload) => ipcRenderer.invoke('notify:show', payload),
    test: (project) => ipcRenderer.invoke('notify:test', { project }),
    onOpen: on('notify:open')
  },
  policy: { defaults: invoke('policy:defaults') },
  secret: { set: (key, value) => ipcRenderer.invoke('secret:set', { key, value }), has: invoke('secret:has') },
  secrets: {
    set: (name, value, kind, ext) => ipcRenderer.invoke('secrets:set', { name, value, kind, ext }), remove: invoke('secrets:remove'),
    has: invoke('secrets:has'), copy: invoke('secrets:copy'),
    sync: invoke('secrets:sync'), hpcStatus: invoke('secrets:hpcStatus')
  },
  project: { clone: invoke('project:clone'), cloneCancel: invoke('project:cloneCancel'), cloneList: invoke('project:cloneList'), create: invoke('project:create'), templates: invoke('project:templates'), onCloneProgress: on('project:cloneProgress'), onCloneDone: on('project:cloneDone') },
  saveClipboardImage: (data, ext) => ipcRenderer.invoke('clipboard:saveImage', { data, ext }),
  scratch: { dir: invoke('scratch:dir'), promote: invoke('scratch:promote') },
  dialog: { folder: invoke('dialog:folder'), files: invoke('dialog:files'), save: invoke('dialog:save'), confirm: invoke('dialog:confirm') },
  shell: { open: invoke('shell:open'), reveal: invoke('shell:reveal'), openPath: invoke('shell:openPath') },
  inkscape: { detect: invoke('inkscape:detect'), open: invoke('inkscape:open') },
  pty: {
    spawn: invoke('pty:spawn'),
    write: (id, data) => ipcRenderer.send('pty:write', { id, data }),
    resize: (id, cols, rows) => ipcRenderer.send('pty:resize', { id, cols, rows }),
    kill: (id) => ipcRenderer.send('pty:kill', { id }),
    onData: on('pty:data'), onExit: on('pty:exit')
  },
  local: {
    list: invoke('local:list'), worktrees: invoke('local:worktrees'), find: (root, rel) => ipcRenderer.invoke('local:find', { root, rel }),
    search: (root, query) => ipcRenderer.invoke('local:search', { root, query }), read: invoke('local:read'),
    write: (path, content) => ipcRenderer.invoke('local:write', { path, content }),
    mkdir: invoke('local:mkdir'), rename: (from, to) => ipcRenderer.invoke('local:rename', { from, to }),
    trash: invoke('local:trash'), home: invoke('local:home')
  },
  hpc: { status: invoke('hpc:status'), disconnect: invoke('hpc:disconnect'), vpn: invoke('hpc:vpn'), quota: invoke('remote:quota') },
  vpn: {
    start: invoke('vpn:start'), stop: invoke('vpn:stop'), state: invoke('vpn:state'), log: invoke('vpn:log'),
    answer: (id, value, save) => ipcRenderer.invoke('vpn:answer', { id, value, save }), onState: on('vpn:state')
  },
  login: {
    start: invoke('login:start'), stop: invoke('login:stop'), state: invoke('login:state'), log: invoke('login:log'),
    answer: (target, id, value, save) => ipcRenderer.invoke('login:answer', { target, id, value, save }), onState: on('login:state')
  },
  setup: { status: invoke('setup:status'), testLogin: invoke('setup:testLogin'), testVpn: invoke('setup:testVpn'), install: invoke('setup:install'), addHost: invoke('setup:addHost') },
  remote: {
    status: invoke('remote:status'), pair: invoke('remote:pair'),
    tabs: (payload) => ipcRenderer.invoke('remote:tabs', payload),
    revoke: (id) => ipcRenderer.invoke('remote:revoke', { id }),
    tailscale: invoke('remote:tailscale'), serve: (payload) => ipcRenderer.invoke('remote:serve', payload),
    ntfy: (action) => ipcRenderer.invoke('remote:ntfy', action),
    onStatus: on('remote:status'),
    list: invoke('remote:list'), read: invoke('remote:read'),
    write: (path, content) => ipcRenderer.invoke('remote:write', { path, content }),
    mkdir: invoke('remote:mkdir'),
    rename: (from, to) => ipcRenderer.invoke('remote:rename', { from, to }),
    renameDevice: (id, label) => ipcRenderer.invoke('remote:renameDevice', { id, label }),
    delete: invoke('remote:delete'), du: invoke('remote:du')
  },
  storage: {
    status: invoke('storage:status'), disconnect: invoke('storage:disconnect'),
    list: invoke('storage:list'), read: invoke('storage:read'),
    write: (path, content) => ipcRenderer.invoke('storage:write', { path, content }),
    mkdir: invoke('storage:mkdir'), rename: (from, to) => ipcRenderer.invoke('storage:rename', { from, to }),
    delete: (path, dir) => ipcRenderer.invoke('storage:delete', { path, dir }), fetch: invoke('storage:fetch'),
    hpcCommand: (direction, src, destDir) => ipcRenderer.invoke('storage:hpcCommand', { direction, src, destDir })
  },
  transfer: { start: invoke('transfer:start'), cancel: invoke('transfer:cancel'), onProgress: on('transfer:progress'), onDone: on('transfer:done') },
  slurm: {
    queue: invoke('slurm:queue'), history: invoke('slurm:history'), details: invoke('slurm:details'),
    tail: (file, lines) => ipcRenderer.invoke('slurm:tail', { file, lines }),
    cancel: invoke('slurm:cancel'), submit: invoke('slurm:submit'), tag: invoke('slurm:tag'), partitions: invoke('slurm:partitions'), resources: invoke('slurm:resources')
  },
  preview: { render: invoke('preview:render'), fetchRemote: invoke('preview:fetchRemote'), onLog: on('preview:log') },
  git: {
    status: invoke('git:status'), dirty: invoke('git:dirty'), diff: invoke('git:diff'), show: invoke('git:show'),
    run: (root, args) => ipcRenderer.invoke('git:run', { root, args }),
    gh: (root, args) => ipcRenderer.invoke('gh:run', { root, args })
  },
  issues: {
    list: (project) => ipcRenderer.invoke('issues:list', { project }),
    refresh: (project) => ipcRenderer.invoke('issues:refresh', { project }),
    assess: (project, number) => ipcRenderer.invoke('issues:assess', { project, number }),
    startWork: (project, number, force) => ipcRenderer.invoke('issues:startWork', { project, number, force }),
    setStatus: (project, number, status, until, chat) => ipcRenderer.invoke('issues:setStatus', { project, number, status, until, chat }),
    comment: (project, number, body) => ipcRenderer.invoke('issues:comment', { project, number, body }),
    markSeen: (project, numbers) => ipcRenderer.invoke('issues:markSeen', { project, numbers }),
    enable: (project, enabled) => ipcRenderer.invoke('issues:enable', { project, enabled }),
    counts: invoke('issues:counts'), onChanged: on('issues:changed'), onOpen: on('issues:open')
  },
  gitAccounts: {
    list: invoke('gitacct:list'), add: (provider, host, token) => ipcRenderer.invoke('gitacct:add', { provider, host, token }),
    validate: (id) => ipcRenderer.invoke('gitacct:validate', { id }),
    remove: (id) => ipcRenderer.invoke('gitacct:remove', { id }),
    importGh: (host) => ipcRenderer.invoke('gitacct:import-gh', { host }),
    bind: (root, id) => ipcRenderer.invoke('gitacct:bind', { root, id }),
    identityGet: (root) => ipcRenderer.invoke('gitacct:identity-get', { root }),
    identitySet: (root, name, email) => ipcRenderer.invoke('gitacct:identity-set', { root, name, email })
  },
  zenodo: {
    list: invoke('zenodo:list'), create: invoke('zenodo:create'), update: invoke('zenodo:update'),
    upload: invoke('zenodo:upload'), publish: invoke('zenodo:publish'), newVersion: invoke('zenodo:newVersion'),
    onProgress: on('zenodo:progress')
  },
  pip: { list: invoke('pip:list'), hasToken: invoke('pypi:hasToken') },
  plots: {
    install: invoke('plots:install'), render: invoke('plots:render'), copy: invoke('plots:copy'),
    canvas: (where, text) => ipcRenderer.invoke('plots:canvas', { where, text })
  },
  rpkg: { list: invoke('rpkg:list') },
  kit: { status: invoke('kit:status'), install: (project, groups) => ipcRenderer.invoke('kit:install', { project, groups }) },
  skills: { list: invoke('skills:list') },
  instructions: {
    status: invoke('instructions:status'), ensure: invoke('instructions:ensure'),
    defaults: (type, description) => ipcRenderer.invoke('instructions:defaults', { type, description }),
    create: (project, answers, name) => ipcRenderer.invoke('instructions:create', { project, answers, name })
  },
  global: { list: invoke('global:list'), setAgent: (project, name, patch) => ipcRenderer.invoke('global:setAgent', { project, name, patch }) },
  general: { agents: invoke('general:agents'), sync: invoke('general:sync') },
  agents: {
    list: invoke('agents:list'), models: invoke('agents:models'),
    set: (project, name, patch) => ipcRenderer.invoke('agents:set', { project, name, patch }),
    create: invoke('agents:create'), promote: invoke('agents:promote')
  },
  metrics: { agents: invoke('metrics:agents') },
  jobs: {
    list: invoke('jobs:list'), clear: invoke('jobs:clear'),
    read: (project, id, part) => ipcRenderer.invoke('jobs:read', { project, id, part }),
    cancel: (project, id) => ipcRenderer.invoke('jobs:cancel', { project, id }),
    pause: (project, id) => ipcRenderer.invoke('jobs:pause', { project, id }),
    resume: (project, id) => ipcRenderer.invoke('jobs:resume', { project, id })
  },
  tasks: { progress: (project, keys) => ipcRenderer.invoke('tasks:progress', { project, keys }), read: (project, key) => ipcRenderer.invoke('tasks:read', { project, key }) },
  editor: { groups: (payload) => ipcRenderer.invoke('editor:groups', payload) },
  chat: {
    start: invoke('chat:start'), presence: invoke('chat:presence'), personas: invoke('chat:personas'), stop: invoke('chat:stop'), move: invoke('chat:move'),
    suggest: (text, account) => ipcRenderer.invoke('chat:suggest', { text, account }),
    suggestTitle: (messages, account) => ipcRenderer.invoke('chat:suggest-title', { messages, account }),
    send: (id, text) => ipcRenderer.invoke('chat:send', { id, text }),
    respond: (id, requestId, response) => ipcRenderer.invoke('chat:respond', { id, requestId, response }),
    control: (id, request) => ipcRenderer.invoke('chat:control', { id, request }),
    save: (project, chat) => ipcRenderer.invoke('chat:save', { project, chat }),
    list: invoke('chat:list'), load: (project, id) => ipcRenderer.invoke('chat:load', { project, id }), pending: invoke('chat:pending'),
    delete: (project, id) => ipcRenderer.invoke('chat:delete', { project, id }),
    onEvent: on('chat:event'), onExit: on('chat:exit'), onDecided: on('chat:decided')
  },
  inbox: {
    pending: (chatId) => ipcRenderer.invoke('inbox:pending', { chatId }),
    status: (chatId, project, cards) => ipcRenderer.invoke('inbox:status', { chatId, project, cards }),
    approve: (chatId, id, options) => ipcRenderer.invoke('inbox:approve', { chatId, id, ...options }),
    decline: (chatId, id) => ipcRenderer.invoke('inbox:decline', { chatId, id }),
    accept: (chatId, id) => ipcRenderer.invoke('inbox:accept', { chatId, id }),
    dismiss: (chatId, id) => ipcRenderer.invoke('inbox:dismiss', { chatId, id }),
    reply: (chatId, id, text) => ipcRenderer.invoke('inbox:reply', { chatId, id, text }),
    setNewChatCode: (chatId, id, code) => ipcRenderer.invoke('inbox:setNewChatCode', { chatId, id, code })
  },
  forum: {
    create: invoke('forum:create'), open: (project, id) => ipcRenderer.invoke('forum:open', { project, id }),
    list: invoke('forum:list'), close: (id) => ipcRenderer.invoke('forum:close', { id }),
    delete: (project, id) => ipcRenderer.invoke('forum:delete', { project, id }),
    rename: (id, title) => ipcRenderer.invoke('forum:rename', { id, title }),
    post: (id, text) => ipcRenderer.invoke('forum:post', { id, text }),
    allow: (id, handId) => ipcRenderer.invoke('forum:allow', { id, handId }),
    dismiss: (id, handId) => ipcRenderer.invoke('forum:dismiss', { id, handId }),
    mute: (id, seatId, muted) => ipcRenderer.invoke('forum:mute', { id, seatId, muted }),
    stop: (id) => ipcRenderer.invoke('forum:stop', { id }),
    setBudget: (id, n) => ipcRenderer.invoke('forum:setBudget', { id, n }),
    setSettings: (id, settings) => ipcRenderer.invoke('forum:setSettings', { id, settings }),
    attachDoc: (id, file) => ipcRenderer.invoke('forum:attachDoc', { id, file }),
    detachDoc: (id) => ipcRenderer.invoke('forum:detachDoc', { id }),
    grantWrite: (id, seatId, instruction) => ipcRenderer.invoke('forum:grantWrite', { id, seatId, instruction }),
    onEvent: on('forum:event')
  },
  stats: { get: invoke('stats:get') },
  awake: { get: invoke('awake:state'), onState: on('awake:state') },
  usage: {
    get: invoke('usage:get'), refresh: invoke('usage:refresh'), found: invoke('usage:found'),
    setActive: (engine, name) => ipcRenderer.invoke('usage:setActive', { engine, name }),
    onUpdate: on('usage:update')
  },
  gdoc: {
    open: (id, path) => ipcRenderer.invoke('gdoc:open', { id, path }), reload: invoke('gdoc:reload'),
    place: (id, bounds) => ipcRenderer.send('gdoc:place', { id, bounds }),
    dark: (id, on) => ipcRenderer.send('gdoc:dark', { id, on }),
    close: (id) => ipcRenderer.send('gdoc:close', { id }),
    onState: on('gdoc:state')
  },
  browser: {
    open: (id, project) => ipcRenderer.invoke('browser:open', { id, project }),
    navigate: (id, url) => ipcRenderer.invoke('browser:navigate', { id, url }),
    history: (id, action) => ipcRenderer.send('browser:history', { id, action }),
    newPage: (id, url) => ipcRenderer.invoke('browser:newPage', { id, url }),
    switchPage: (id, pageId) => ipcRenderer.send('browser:switchPage', { id, pageId }),
    closePage: (id, pageId) => ipcRenderer.send('browser:closePage', { id, pageId }),
    place: (id, bounds) => ipcRenderer.send('browser:place', { id, bounds }),
    close: (id) => ipcRenderer.send('browser:close', { id }),
    policy: (project) => ipcRenderer.invoke('browser:policy', { project }),
    setPolicy: (project, patch) => ipcRenderer.invoke('browser:policySet', { project, patch }),
    pause: (project, paused) => ipcRenderer.invoke('browser:pause', { project, paused }),
    agentState: (project) => ipcRenderer.invoke('browser:agentState', { project }),
    onState: on('browser:state'), onDownload: on('browser:download'), onEnsure: on('browser:ensure'), onAgent: on('browser:agent'), onPolicy: on('browser:policy')
  },
  env: { detect: invoke('env:detect') },
  tools: { updates: invoke('tools:updates') },
  onMenu: on('menu')
});
