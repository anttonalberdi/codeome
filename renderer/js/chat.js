// Agent chat: conversations with the orchestrator, a headless Claude Code session
// (main/chat.js), shown as tabs; each tab is its own session. It answers directly or
// hands work to Claude subagents and Codex jobs, which appear here as cards. Permission
// prompts and AskUserQuestion (the approval gates) appear as buttons. Conversations keep
// running while another tab or project is shown.
(function () {
  const h = App.h;
  const C = { byProject: {}, byId: {}, groups: {}, groupLast: {}, openGroup: {}, selected: [], anchor: null }; // byProject[dir] = { tabs: [chat], active: chat }
  const Collisions = App.chatCollisions;
  const ChatCode = App.chatCode;
  const Groups = App.tabGroups || {
    groupOf: () => null,
    removeTab: () => ({ groups: [] }),
    layout: (ids) => ids.map((id) => ({ type: 'tab', id }))
  };
  const Presence = App.chatPresence;
  const Xmsg = App.chatXmsg;
  App.views.chat = C;
  codeome.notify?.onOpen?.((payload) => {
    const id = payload?.chatId;
    if (typeof id === 'string' && Object.hasOwn(C.byId, id)) C.reveal(C.byId[id]);
  });
  const dom = new WeakMap(); // item → element
  const newChatAttempts = new Set(); // origin id + request id; also guards duplicate events during async setup
  let logEl, ta, attEl, sugEl, modeSel, acctEl, ctxEl, sendBtn, stopBtn, stateEl, tabsEl, subtabsEl, sumEl, noticeEl;

  const MODES = [
    { value: 'default', label: 'Ask before changes' },
    { value: 'acceptEdits', label: 'Accept edits' },
    { value: 'auto', label: 'Auto' },
    { value: 'plan', label: 'Plan only' }
  ];
  const EXAMPLES = ['How is this project organised?', 'Find out why the tests fail and fix it', 'Review my uncommitted changes'];
  const ENGINE = { claude: 'Claude', codex: 'Codex' };
  const MODEL_RE = /^(?!-)[\w.:/[\]-]{1,80}$/;
  const DEFAULT_PLACEHOLDER = 'Ask, or describe a task…';
  let personas = [], personaPromise;
  const personaFor = (chat) => chat && personas.find((persona) => persona.id === chat.role);
  const personaName = (id) => (personas.find((persona) => persona.id === id) || {}).name || id;
  function loadPersonas() {
    if (!personaPromise) personaPromise = codeome.chat.personas().catch(() => []).then((list) => {
      personas = Array.isArray(list) ? list : [];
      if (!personas.length) personaPromise = null; // retry on the next paint rather than caching a failure
      if (cur() && !cur().items.length) paint(); else { paintTabs(); paintState(); }
      return personas;
    });
    return personaPromise;
  }
  // Google Docs, Sheets and Slides go through Claude's connectors, which a Codex chat doesn't have.
  const GDOC_RE = /\.(gdoc|gsheet|gslides)\b/i;
  const engineOf = (chat) => (chat && chat.engine === 'codex' ? 'codex' : 'claude');
  const store = { get: (k, d) => { try { return localStorage.getItem(k) || d; } catch { return d; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch {} } };

  function resolveDefaults(cfg, project, savedMode, opts = {}) {
    const app = (cfg && cfg.chat) || {}, projectValues = (cfg && cfg.projectChat && cfg.projectChat[project]) || {};
    const values = {};
    for (const key of ['model', 'effort', 'codexModel', 'codexEffort', 'mode', 'engine']) {
      const valid = (value) => typeof value === 'string' && (
        key === 'mode' ? (!value || MODES.some((m) => m.value === value)) :
          key === 'engine' ? (!value || Object.hasOwn(ENGINE, value)) :
            key === 'effort' ? (!value || ['low', 'medium', 'high', 'xhigh', 'max'].includes(value)) :
              key === 'codexEffort' ? (!value || ['minimal', 'low', 'medium', 'high', 'xhigh'].includes(value)) :
                !value || MODEL_RE.test(value));
      values[key] = valid(projectValues[key]) && projectValues[key] ? projectValues[key] : valid(app[key]) ? app[key] : '';
    }
    values.mode = MODES.some((m) => m.value === opts.mode) ? opts.mode : values.mode || savedMode || 'default';
    values.engine = Object.hasOwn(ENGINE, opts.engine) ? opts.engine : values.engine || 'claude';
    return values;
  }
  C.resolveDefaults = resolveDefaults;

  function uuid() {
    if (crypto.randomUUID) return crypto.randomUUID();
    const b = crypto.getRandomValues(new Uint8Array(16)); b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
    const x = [...b].map((n) => n.toString(16).padStart(2, '0')).join('');
    return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
  }

  // ---------- conversations ----------
  function blank(project, opts = {}) {
    const defaults = resolveDefaults(App.cfg, project, store.get('codeome.chat.mode', 'default'), opts);
    const taken = [...Object.values(C.byId).filter((c) => c.project === project).map((c) => c.code),
      ...tabsOf(project).map((c) => c.code), ...(C.groups[project] || []).map((g) => g.code),
      ...(App.views.editor?.groups?.[project] || []).map((g) => g.code)];
    const chat = { id: uuid(), project, code: ChatCode.generate(taken), title: '', engine: defaults.engine, role: '', account: opts.account || 'auto', accountName: null, mode: defaults.mode,
      enginePicked: Object.hasOwn(ENGINE, opts.engine), modePicked: MODES.some((m) => m.value === opts.mode),
      started: false, items: [], createdAt: Date.now() };
    return live(chat);
  }
  function refreshBlank(chat, opts = {}) {
    if (chat.started || chat.running || chat.items.length) return;
    const defaults = resolveDefaults(App.cfg, chat.project, store.get('codeome.chat.mode', 'default'), opts);
    const enginePicked = Object.hasOwn(ENGINE, opts.engine), modePicked = MODES.some((m) => m.value === opts.mode);
    if (!chat.enginePicked || enginePicked) {
      if (chat.engine !== defaults.engine) chat.account = 'auto';
      chat.engine = defaults.engine;
    }
    if (!chat.modePicked || modePicked) chat.mode = defaults.mode;
    if (enginePicked) chat.enginePicked = true;
    if (modePicked) chat.modePicked = true;
  }
  // Runtime-only state, rebuilt for a saved conversation.
  function live(chat) {
    if (typeof chat.role !== 'string') chat.role = '';
    Object.assign(chat, { running: false, busy: false, stream: {}, tools: {}, requests: {}, attach: [], collisions: [], collisionTimer: null });
    for (const it of chat.items) {
      if (it.id) chat.tools[it.id] = it;
      if ((it.t === 'perm' || it.t === 'ask') && !it.decided && !it.answers) it.expired = true;
      if (it.t === 'tool' && !it.done) it.done = true;
      if (it.t === 'progress' && it.status === 'running') { it.status = 'stale'; it.endedAt ||= Date.now(); }
      if (it.t === 'text') it.live = false;
      if (it.t === 'outbox' || it.t === 'xmsg') it.acting = false;
    }
    C.byId[chat.id] = chat;
    return chat;
  }
  const cur = () => { const t = C.byProject[App.project]; return t ? t.active : null; };
  const tabsOf = (project) => (C.byProject[project] ? C.byProject[project].tabs : []);
  C.current = cur;
  C.isBusy = (project) => tabsOf(project).some((c) => c.busy);
  C.title = () => { const c = cur(); return c && c.title; };
  const waiting = (c) => Object.keys(c.requests).length > 0 || c.items.some((it) => it.t === 'outbox' && it.status === 'pending');
  const runningJobs = (c) => c.items.filter((x) => x.t === 'job' && (x.status === 'running' || x.status === 'pausing'));
  const presenceScheduler = Presence && codeome.chat.presence ? Presence.createScheduler({
    getPayload: (chat) => Presence.presenceOf(chat, { waiting, runningJobs }),
    push: (payload) => codeome.chat.presence(payload)
  }) : null;
  function schedulePresence(chat, force = false) {
    try {
      if (presenceScheduler && chat.running && tabsOf(chat.project).includes(chat)) presenceScheduler.schedule(chat, force);
    } catch { /* Status reporting must not interrupt a chat. */ }
  }

  // What the tabs, the summary line and the project cards show.
  C.stats = (project) => {
    const s = { sessions: 0, live: 0, working: 0, waiting: 0, unread: 0, subagents: 0, codex: 0, collisions: 0 };
    for (const c of tabsOf(project)) {
      s.sessions++;
      if (c.running) s.live++;
      if (waiting(c)) s.waiting++; else if (c.busy) s.working++;
      if (c.unread) s.unread++;
      if (Collisions.recent(c.collisions).length) s.collisions++;
      for (const j of runningJobs(c)) if (j.engine === 'codex') s.codex++; else s.subagents++;
    }
    return s;
  };

  // Tabs reopen from last time; without any, the newest conversation.
  async function restore(project) {
    const saved = (App.cfg.chatTabs || {})[project] || {};
    let ids = (saved.open || []).filter(Boolean);
    if (!ids.length) { const list = await codeome.chat.list(project); if (list[0]) ids = [list[0].id]; }
    const tabs = [];
    for (const id of ids) {
      const c = C.byId[id] || await codeome.chat.load(project, id).then((x) => (x && x.items ? live(x) : null));
      if (c) tabs.push(c);
    }
    const pending = codeome.chat.pending ? await codeome.chat.pending().catch(() => []) : [];
    for (const c of tabs) reconcilePending(c, pending);
    await Promise.all(tabs.map(refreshOutbox));
    if (!tabs.length) tabs.push(blank(project));
    return { tabs, active: tabs.find((c) => c.id === saved.active) || tabs[0] };
  }

  let persistTimer = null;
  function persistTabs(project) {
    const t = C.byProject[project];
    if (!t) return;
    const open = t.tabs.filter((c) => c.started || c.items.length).map((c) => c.id);
    const entry = { open, active: t.active && open.includes(t.active.id) ? t.active.id : null };
    App.cfg.chatTabs = App.cfg.chatTabs || {};
    if (JSON.stringify(App.cfg.chatTabs[project]) === JSON.stringify(entry)) return;
    App.cfg.chatTabs[project] = entry;
    clearTimeout(persistTimer); persistTimer = setTimeout(() => App.saveConfig(), 500);
  }

  let saveTimers = {};
  function save(chat, now) {
    if (!chat.started && !chat.items.length) return;
    clearTimeout(saveTimers[chat.id]);
    const run = () => {
      const items = chat.items.map((it) => {
        const item = it.t === 'job' && (Object.hasOwn(it, 'progress') || Object.hasOwn(it, 'estimate')) ? { ...it } : it;
        if (item !== it) { delete item.progress; delete item.estimate; }
        return item.result && item.result.length > 4000 ? { ...item, result: item.result.slice(0, 4000) + '\n…' } : item;
      });
      return Promise.resolve(codeome.chat.save(chat.project, { id: chat.id, code: chat.code, title: chat.title, engine: engineOf(chat), role: chat.role || '', account: chat.account, accountName: chat.accountName, mode: chat.mode, started: chat.started, createdAt: chat.createdAt, usage: chat.usage, items }))
        .then((result) => { if (result?.code && chat.code !== result.code) { chat.code = result.code; scheduleTabs(); } return result; });
    };
    if (now) return run(); else saveTimers[chat.id] = setTimeout(run, 800);
  }

  // A new tab; an unused blank tab is reused rather than piling up for manual creation.
  function newChatTab(project, opts = {}, reuse = true) {
    if (!project) return App.toast('Open a project folder first.');
    const t = C.byProject[project] || (C.byProject[project] = { tabs: [], active: null });
    let chat = reuse && t.tabs.find((c) => !c.started && !c.items.length && !c.running);
    if (chat) { chat.role = ''; chat.enginePicked = false; chat.modePicked = false; refreshBlank(chat, opts); if (opts.account) chat.account = opts.account; }
    else { chat = blank(project, opts); t.tabs.push(chat); }
    return chat;
  }
  C.newChat = async (opts = {}) => {
    const chat = newChatTab(App.project, opts);
    if (!chat || typeof chat !== 'object') return;
    C.activate(chat);
    if (opts.send) await sendTo(chat, opts.send); else focus();
    return chat;
  };

  // Open a saved conversation in a tab (or show its tab).
  C.open = async (id) => {
    const project = App.project;
    const t = C.byProject[project];
    if (!t) return;
    let c = t.tabs.find((x) => x.id === id);
    if (!c) {
      c = (Object.hasOwn(C.byId, id) ? C.byId[id] : null) ||
        await codeome.chat.load(project, id).then((s) => (s && s.items ? live(s) : null));
      if (!c) return App.err('That conversation could not be loaded.');
      t.tabs.push(c);
    }
    reconcilePending(c, codeome.chat.pending ? await codeome.chat.pending().catch(() => []) : []);
    await refreshOutbox(c);
    C.activate(c);
  };

  C.activate = (chat, { preserveSelection = false, preserveAnchor = false } = {}) => {
    const t = C.byProject[chat.project];
    if (!t) return;
    if (!preserveSelection) C.selected = [];
    if (!preserveAnchor) C.anchor = null;
    refreshBlank(chat);
    const old = t.active;
    if (old && ta && chat.project === App.project && old !== chat) old.draft = ta.value;
    t.active = chat;
    const group = Groups.groupOf(C.groups[chat.project] || [], chat.id);
    if (group) {
      C.openGroup[chat.project] = group.code;
      (C.groupLast[chat.project] ||= {})[group.code] = chat.id;
    } else delete C.openGroup[chat.project];
    chat.attention = false;
    schedulePresence(chat);
    if (chat.project !== App.project) return persistTabs(chat.project);
    if (ta && old !== chat) { ta.value = chat.draft || ''; autosize(); }
    paint();
    App.emit('chat');
    persistTabs(chat.project);
  };

  // Close a tab; the conversation stays in Recent chats.
  C.closeTab = async (chat, { confirmed = false, deferRender = false } = {}) => {
    const t = C.byProject[chat.project];
    if (!t || !t.tabs.includes(chat)) return true;
    if (!confirmed && chat.busy && !(await App.confirm('Close this chat?', 'The agent is still working in it. It will be stopped; specialist jobs it started keep running. You can reopen the conversation from Recent chats.', 'Close chat', true))) return false;
    if (chat.running) { chat.stopping = true; codeome.chat.stop(chat.id); }
    const i = t.tabs.indexOf(chat);
    t.tabs.splice(i, 1);
    C.groups[chat.project] = Groups.removeTab(C.groups[chat.project] || [], chat.id).groups;
    C.selected = C.selected.filter((id) => id !== chat.id);
    if (C.anchor === chat.id) C.anchor = null;
    for (const code of Object.keys(C.groupLast[chat.project] || {})) {
      if (C.groupLast[chat.project][code] === chat.id || !C.groups[chat.project].some((group) => group.code === code)) delete C.groupLast[chat.project][code];
    }
    if (!C.groups[chat.project].some((group) => group.code === C.openGroup[chat.project])) delete C.openGroup[chat.project];
    presenceScheduler?.cancel(chat);
    clearTimeout(chat.collisionTimer);
    chat.collisions = [];
    chat.collisionTimer = null;
    await save(chat, true);
    if (!t.tabs.length) t.tabs.push(blank(chat.project));
    if (!deferRender) {
      if (t.active === chat) { t.active = null; C.activate(t.tabs[Math.min(i, t.tabs.length - 1)]); }
      else { paintTabs(); persistTabs(chat.project); App.emit('chat-state'); }
      pushGroups(chat.project);
    }
    return true;
  };

  async function renameTab(chat) {
    const v = await App.prompt('Rename chat', 'Name', '', { placeholder: chat.title || '' });
    if (!v) return;
    chat.title = v.slice(0, 80);
    save(chat, true); paintTabs(); App.emit('chat');
  }

  C.cycle = (step) => {
    const t = C.byProject[App.project];
    if (!t) return;
    const order = selectionOrder();
    if (order.length < 2) return;
    const i = order.indexOf(t.active?.id);
    if (i < 0) return;
    const next = t.tabs.find((chat) => chat.id === order[(i + step + order.length) % order.length]);
    if (next) C.activate(next);
  };

  C.history = async () => {
    if (!App.project) return [];
    const list = await codeome.chat.list(App.project);
    const open = new Set(tabsOf(App.project).map((c) => c.id));
    return list.filter((x) => !open.has(x.id)).slice(0, 10);
  };

  C.remove = async (id) => { await codeome.chat.delete(App.project, id); };

  C.prepareMove = async (ids) => {
    for (const id of ids) {
      const chat = C.byId[id];
      if (!chat || !App.isIdeas(chat.project)) continue;
      if (chat.running) {
        chat.stopping = true;
        let cancelWait;
        const exited = new Promise((resolve, reject) => {
          const off = codeome.chat.onExit((event) => { if (event.id === id) { off(); clearTimeout(timer); resolve(); } });
          const timer = setTimeout(() => { off(); reject(new Error('The chat session did not stop. Try again.')); }, 10000);
          cancelWait = () => { off(); clearTimeout(timer); };
        });
        try {
          const stopped = await codeome.chat.stop(id);
          if (stopped?.error) throw new Error(stopped.error);
          await exited;
        } catch (cause) { cancelWait(); throw cause; }
      }
      if (tabsOf(chat.project).includes(chat)) await C.closeTab(chat);
    }
  };

  C.finishMove = async (target, ids) => {
    if (!ids.length) return;
    for (const id of ids) delete C.byId[id];
    const state = C.byProject[target] || (C.byProject[target] = await restore(target));
    for (const id of ids) {
      if (state.tabs.some((chat) => chat.id === id)) continue;
      const record = await codeome.chat.load(target, id);
      if (!record?.items) throw new Error('A moved chat could not be loaded from the project.');
      state.tabs.push(live(record));
    }
    state.tabs = state.tabs.filter((chat) => chat.started || chat.items.length);
    const moved = state.tabs.filter((chat) => ids.includes(chat.id));
    if (moved.length) state.active = moved[moved.length - 1];
    for (const chat of moved) schedulePresence(chat);
    persistTabs(target);
  };

  // ---------- history ----------
  // Every saved conversation of the project, newest first, behind the clock button in the
  // Agent header. Picking one opens it in a tab; one that is not open can be deleted.
  const DAY = 86400000;
  function dayGroup(ms) {
    const d = Math.floor((new Date().setHours(0, 0, 0, 0) - new Date(ms).setHours(0, 0, 0, 0)) / DAY + 0.5);
    return d <= 0 ? 'Today' : d === 1 ? 'Yesterday' : d < 7 ? 'This week' : d < 30 ? 'This month' : 'Older';
  }

  C.openHistory = async (anchor) => {
    if (App.pop && App.pop.hist) return App.closePopover();
    const project = App.project;
    if (!project) return App.toast('Open a project folder first.');
    let list;
    try { list = await codeome.chat.list(project); if (!Array.isArray(list)) throw new Error(list?.error || 'Could not load chat history.'); }
    catch (cause) { App.err(cause.message || String(cause)); return; }
    let q = '', arming = null;
    const selected = new Set();
    await loadPersonas();
    if (project !== App.project) return;
    const multi = App.cfg.accounts.claude.list.length + App.cfg.accounts.codex.list.length > 2;
    const listEl = h('div.hist-list'), countEl = h('span.hint');
    const pick = (c) => { App.closePopover(); if (project === App.project) C.open(c.id); };
    const shown = () => list.filter((c) => !q || c.title.toLowerCase().includes(q));
    const draw = () => {
      const open = new Set(tabsOf(project).map((c) => c.id)), rows = shown();
      countEl.textContent = list.length ? `${list.length} chat${list.length > 1 ? 's' : ''}` : '';
      listEl.innerHTML = '';
      if (!rows.length) return listEl.append(h('div.empty', list.length ? 'No chat matches.' : 'No saved chats in this project yet. A chat is saved with its first message.'));
      let group = null;
      for (const c of rows) {
        const g = dayGroup(c.updatedAt);
        if (g !== group) { group = g; listEl.append(h('div.hist-day', g)); }
        const live = C.byId[c.id], title = (live && open.has(c.id) && live.title) || c.title;
        const sub = [c.engine === 'codex' ? 'Codex' : null, c.role ? personaName(c.role) : null, App.fmtAgo(c.updatedAt), c.messages ? `${c.messages} message${c.messages > 1 ? 's' : ''}` : null, multi && c.account && c.account !== 'auto' ? c.account : null].filter(Boolean).join(' · ');
        listEl.append(h('div.hist-row',
          App.isIdeas(project) ? h('input.hist-check', { type: 'checkbox', checked: selected.has(c.id), 'aria-label': 'Select ' + title,
            onchange: (event) => { if (event.target.checked) selected.add(c.id); else selected.delete(c.id); moveBtn.disabled = !selected.size; } }) : null,
          h('button.hist-open', { title, onclick: () => pick(c) }, h('span.hist-t', title), h('span.hist-s', sub)),
          open.has(c.id) ? h('span.pill.ok', 'open')
            : arming === c.id ? h('button.btn.small.danger', { onclick: async () => { await codeome.chat.delete(project, c.id); delete C.byId[c.id]; list = list.filter((x) => x !== c); selected.delete(c.id); moveBtn.disabled = !selected.size; arming = null; draw(); } }, 'Delete')
              : h('button.icon-btn.small', { title: 'Delete this chat', 'aria-label': 'Delete ' + title, onclick: () => { arming = c.id; draw(); listEl.querySelector('.btn.danger')?.focus(); }, html: App.icons.trash })));
      }
    };
    const search = h('input', { type: 'text', placeholder: 'Search chats', 'aria-label': 'Search chats',
      oninput: (e) => { q = e.target.value.trim().toLowerCase(); arming = null; draw(); },
      onkeydown: (e) => { if (e.key === 'Enter' && shown()[0]) pick(shown()[0]); } });
    const moveBtn = h('button.btn.small', { disabled: true, onclick: async () => {
      const result = await App.views.projects.moveIdeas({ chats: [...selected] });
      if (!result) return;
      try { list = await codeome.chat.list(project); if (!Array.isArray(list)) throw new Error(list?.error || 'Could not refresh chat history.'); }
      catch (cause) { App.err(cause.message || String(cause)); return; }
      for (const id of result.chats) selected.delete(id);
      moveBtn.disabled = !selected.size;
      if (project === App.project && App.pop?.hist) draw();
    } }, 'Move to project…');
    draw();
    App.popover(anchor, h('div.u-pop.hist',
      h('div.u-pop-head', h('h3', 'Chat history'), countEl),
      h('div.hist-search', search), listEl,
      h('div.u-pop-foot', h('button.btn.small', { onclick: () => { App.closePopover(); C.newChat(); } }, 'New chat'), h('span.grow'),
        App.isIdeas(project) ? moveBtn : null,
        h('button.btn.small.ghost', { onclick: () => { App.closePopover(); C.openFullHistory(); } }, 'Show full history'))), 'Chat history').hist = true;
  };

  // A page (tab) with a link to every saved chat of the project, grouped by day.
  C.openFullHistory = () => {
    const project = App.project;
    if (!project) return App.toast('Open a project folder first.');
    let reload = () => {};
    return App.views.editor.openCustom({
      key: 'chat-history', title: 'Chat history', badge: 'Agent', onActivate: () => reload(),
      render: (el) => {
        let q = '';
        const body = h('div.stats-page.hist-page');
        let list = [];
        const selected = new Set();
        const moveBtn = h('button.btn.small', { disabled: true, onclick: async () => {
          const result = await App.views.projects.moveIdeas({ chats: [...selected] });
          if (result) { for (const id of result.chats) selected.delete(id); await reload(); }
        } }, 'Move to project…');
        const draw = () => {
          body.innerHTML = '';
          const rows = list.filter((c) => !q || c.title.toLowerCase().includes(q));
          if (!rows.length) return body.append(h('div.empty', list.length ? 'No chat matches.' : 'No saved chats in this project yet. A chat is saved with its first message.'));
          let group = null, box = null;
          for (const c of rows) {
            const g = dayGroup(c.updatedAt);
            if (g !== group) { group = g; body.append(h('h3', g), box = h('div.hist-links')); }
            const sub = [c.engine === 'codex' ? 'Codex' : null, c.role ? personaName(c.role) : null, App.fmtAgo(c.updatedAt), c.messages ? `${c.messages} message${c.messages > 1 ? 's' : ''}` : null].filter(Boolean).join(' · ');
            box.append(h('div.hist-row',
              App.isIdeas(project) ? h('input.hist-check', { type: 'checkbox', checked: selected.has(c.id), 'aria-label': 'Select ' + c.title,
                onchange: (event) => { if (event.target.checked) selected.add(c.id); else selected.delete(c.id); moveBtn.disabled = !selected.size; } }) : null,
              h('button.hist-open', { title: c.title, onclick: () => { if (project === App.project) C.open(c.id); } }, h('span.hist-t', c.title), h('span.hist-s', sub))));
          }
        };
        reload = async () => {
          body.replaceChildren(h('div.empty', 'Loading chats…'));
          try {
            await loadPersonas();
            list = await codeome.chat.list(project);
            if (!Array.isArray(list)) throw new Error(list?.error || 'Could not load chat history.');
            draw();
          } catch (cause) {
            body.replaceChildren(h('div.empty', h('p.note.error', cause.message || String(cause)),
              h('button.btn.small', { onclick: () => { void reload(); } }, 'Retry')));
          }
        };
        el.append(h('div.toolbar.st-bar',
          h('span.hint.grow', 'Every saved chat of this project, newest first'),
          h('input', { type: 'text', placeholder: 'Search chats', 'aria-label': 'Search chats', oninput: (e) => { q = e.target.value.trim().toLowerCase(); draw(); } }),
          App.isIdeas(project) ? moveBtn : null,
          h('button.btn.small', { onclick: () => reload() }, 'Refresh')), body);
        reload();
      }
    });
  };

  // Put text in the composer (from the editor or file browser) and focus it.
  C.ask = (text) => {
    App.setView('agents');
    App.views.agents.show('chat');
    if (ta) { ta.value = (ta.value ? ta.value.replace(/\s*$/, '\n') : '') + text; autosize(); }
    paintNotice();
    focus();
  };
  function focus() { setTimeout(() => { if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); } }, 0); }

  C.closeProject = (project) => {
    const pending = pendingGroups.get(project);
    clearTimeout(groupTimers.get(project));
    groupTimers.delete(project); sentGroups.delete(project); failedGroups.delete(project);
    latestGroups.delete(project); pendingGroups.delete(project);
    for (const c of tabsOf(project)) {
      presenceScheduler?.cancel(c);
      clearTimeout(c.collisionTimer);
      c.collisions = [];
      c.collisionTimer = null;
      if (c.running) { c.stopping = true; codeome.chat.stop(c.id); }
    }
    delete C.byProject[project];
    delete C.groups[project];
    delete C.groupLast[project];
    delete C.openGroup[project];
    C.selected = []; C.anchor = null;
    if (project && typeof window !== 'undefined' && window.codeome?.editor?.groups) {
      Promise.resolve(pending).then(() => window.codeome.editor.groups({ project, kind: 'chats', groups: [] })).catch(() => {});
    }
    pushTabs(project, [], true);
  };

  // ---------- sending ----------
  // files: paths attached to the message. The agent gets them as a list under the text
  // and reads the ones it needs.
  const withFiles = (text, files) => (files.length ? (text ? text + '\n\n' : '') + 'Attached files:\n' + files.map((f) => '- ' + f).join('\n') : text);

  const firstTitle = (text, files) => (text || files.map(App.basename).join(', ')).replace(/\s+/g, ' ').slice(0, 80);

  C.send = (text, files = []) => sendTo(cur(), text, files);
  async function sendTo(chat, text, files = [], retry = false) {
    text = String(text || '').trim();
    if (!chat || (!text && !files.length)) return { ok: false, error: 'The message is empty.' };
    if (!chat.title) chat.title = firstTitle(text, files);
    if (!retry) push(chat, files.length ? { t: 'user', text, files } : { t: 'user', text });
    clearSuggest(chat);
    App.emit('chat');
    if (!chat.running && !(await start(chat))) return { ok: false, error: chat.startError || 'Could not start the chat.' };
    chat.stopping = false; chat.busy = true; chat.busySince = Date.now(); paintState();
    schedulePresence(chat);
    const r = await codeome.chat.send(chat.id, withFiles(text, files));
    if (r.error) { note(chat, r.error, 'error'); chat.busy = false; paintState(); }
    schedulePresence(chat);
    chat.started = true;
    await save(chat, true);
    persistTabs(chat.project);
    return r.error ? { ok: false, error: r.error } : { ok: true };
  }

  async function start(chat) {
    if (!(await App.setup.ensureCli(engineOf(chat)))) { chat.startError = App.uiText(`${ENGINE[engineOf(chat)]} is not installed on this Mac, so this chat cannot start.`); note(chat, chat.startError, 'error'); return false; }
    // A conversation lives in its account's config folder, so it resumes there.
    const r = await codeome.chat.start({ id: chat.id, project: chat.project, code: chat.code, engine: engineOf(chat), role: chat.role || '', account: chat.started ? chat.accountName || chat.account : chat.account, resume: chat.started, mode: chat.mode,
      meter: chat.usage ? { context: chat.usage.context, run: chat.usage.run } : null });
    if (r.error) { chat.startError = r.error; note(chat, r.error, 'error'); return false; }
    chat.startError = '';
    if (r.code && chat.code !== r.code) { chat.code = r.code; scheduleTabs(); }
    chat.running = true;
    schedulePresence(chat, true);
    const a = r.account;
    if (a && a.name) {
      chat.accountName = a.name;
      const E = ENGINE[engineOf(chat)];
      if (a.blocked) App.toast(`Every ${E} account is near its usage limit. The chat runs on ${a.name} anyway.`, { error: true });
      else if (a.switched) App.toast(`${E} account ${a.from} is near its limit, so this chat runs on ${a.name}.`);
    }
    paintState();
    App.emit('sessions');
    return true;
  }

  C.stop = async () => {
    const chat = cur();
    if (!chat || !chat.running) return;
    chat.stopping = true;
    const r = await codeome.chat.control(chat.id, { subtype: 'interrupt' });
    if (r.error) { chat.stopping = false; App.err(r.error); }
    expire(chat);
  };

  function accountMenu(chat, anchor) {
    const U = App.views.usage, r = anchor.getBoundingClientRect(), eng = engineOf(chat);
    const on = chat.accountName || chat.account;
    App.menu(r.left, r.bottom + 4, [{ header: ENGINE[eng] + ' account for this chat' }, ...App.cfg.accounts[eng].list.map((a) => {
      const u = U && U.accounts(eng).find((x) => x.name === a.name), lv = U && U.level(u);
      return { label: (a.name === on ? '✓ ' : '') + a.name + (lv != null ? ` (${Math.round(lv)}%)` : ''), disabled: a.name === on || !!(u && !U.ready(u)), run: () => switchAccount(chat, a.name) };
    })]);
  }

  // A started conversation moves with its transcript; the next message resumes it on the new account.
  async function switchAccount(chat, name) {
    const from = chat.accountName || chat.account;
    // Work cut short by a limit or an error, or stopped by this switch, carries on under the new account.
    const halted = chat.busy || chat.outcome === 'error';
    if (chat.busy && !(await App.confirm('Switch this chat to ' + name + '?', 'The agent is still working. It will be stopped, and the conversation continues on ' + name + '.', 'Switch', true))) return;
    if (chat.running) { chat.stopping = true; await codeome.chat.stop(chat.id); for (let i = 0; chat.running && i < 50; i++) await new Promise((res) => setTimeout(res, 100)); }
    if (chat.running) { chat.stopping = false; return App.err('The session did not stop, so the account was not changed.'); }
    const r = await codeome.chat.move({ id: chat.id, engine: engineOf(chat), from, to: name });
    if (r.error) return App.err(r.error);
    chat.account = chat.accountName = name;
    note(chat, `This chat now runs on ${name}.`);
    save(chat); paintState(); App.emit('sessions');
    if (halted && chat.started && cur() === chat) {
      chat.outcome = '';
      C.send('The previous account was switched to ' + name + ' and your work was halted. Please pick up exactly where you left off and continue with the task.');
    }
  }

  function setMode(v) {
    const chat = cur();
    store.set('codeome.chat.mode', v);
    if (!chat) return;
    chat.mode = v;
    chat.modePicked = true;
    if (chat.running) codeome.chat.control(chat.id, { subtype: 'set_permission_mode', mode: v }).then((r) => { if (r.error && engineOf(chat) === 'claude') App.err(r.error); });
    save(chat);
  }

  // Continue the same conversation in a Claude Code terminal session.
  // Open a new chat tab with a prompt from an answer as its first message.
  C.launchPrompt = (text) => {
    text = String(text || '').trim();
    if (!text) return;
    const chat = cur();
    App.setView('agents');
    App.views.agents.show('chat');
    return C.newChat({ send: text, ...(chat ? { engine: engineOf(chat), account: chat.accountName || 'auto' } : {}) });
  };

  C.toTerminal = async () => {
    if (App.isIdeas()) return;
    const chat = cur();
    if (!chat || !chat.started) return App.toast('Send a message first.');
    if (engineOf(chat) === 'codex') return App.toast('Codex chats can\'t continue in a terminal yet.');
    if (chat.busy && !(await App.confirm('Move this chat to a terminal?', 'The agent is still working. It will be stopped here and the conversation reopened in a terminal.', 'Move', true))) return;
    if (chat.running) { chat.stopping = true; await codeome.chat.stop(chat.id); }
    let cmd = (App.cfg.agents.find((a) => /^claude(\s|$)/.test(a.cmd)) || { cmd: 'claude' }).cmd;
    const { model, effort } = resolveDefaults(App.cfg, chat.project, store.get('codeome.chat.mode', 'default'));
    if (model) cmd = cmd.replace(/\s--model(=|\s+)\S+/, '') + ' --model ' + model;
    if (effort) cmd = cmd.replace(/\s--effort(=|\s+)\S+/, '') + ' --effort ' + effort;
    App.views.terminals.open({ kind: 'agent-local', title: 'Agent chat', command: cmd + ' --resume ' + chat.id + App.views.projects.linksOf(chat.project).map((d) => ' --add-dir ' + App.shq(d)).join(''), cwd: chat.project, badge: App.uiText('Mac'), engine: 'claude', account: chat.accountName || 'auto' });
    note(chat, 'Continued in a terminal. Messages sent there are not shown here, but the agent remembers them.', 'info');
    save(chat);
  };

  // ---------- events from the session ----------
  codeome.chat.onEvent(({ id, msg }) => {
    const chat = C.byId[id];
    if (!chat) return;
    handle(chat, msg);
    if (['assistant', 'user', 'result', 'control_request', 'control_cancel_request'].includes(msg.type) ||
        (msg.type === 'system' && ['init', 'task_notification'].includes(msg.subtype))) schedulePresence(chat);
  });
  codeome.chat.onDecided?.(({ id, requestId, decision, source, answers }) => {
    const chat = C.byId[id];
    if (!chat) return;
    const it = chat.requests[requestId]?.item || chat.items.find((item) => item.requestId === requestId);
    if (!it || it.decided || it.answers) return;
    delete chat.requests[requestId];
    it.decided = decision; it.expired = false; it.source = source;
    if (answers) it.answers = answers;
    update(chat, it); paintState(); save(chat); schedulePresence(chat);
  });
  codeome.chat.onExit(({ id, code, signal, stderr }) => {
    const chat = C.byId[id];
    if (!chat) return;
    chat.running = false; chat.busy = false; chat.busySince = 0; chat.stream = {};
    for (const it of chat.items) if (it.t === 'text' && it.live) { it.live = false; update(chat, it); }
    expire(chat);
    if (!chat.stopping && (code || signal)) {
      const tail = (stderr || '').split('\n').filter(Boolean).slice(-4).join('\n');
      note(chat, `The agent session ended unexpectedly${code ? ' (exit code ' + code + ')' : ''}. Send a message to continue.` + (tail ? '\n' + tail : ''), 'error');
    }
    chat.stopping = false;
    presenceScheduler?.cancel(chat);
    paintState(); App.emit('sessions'); save(chat);
  });

  function handle(chat, m) {
    switch (m.type) {
      case 'outgoing': upsertOutbox(chat, m, true); break;
      case 'receipt': {
        const it = chat.items.find((x) => x.t === 'outbox' && x.id === m.id);
        if (it && Xmsg.receipt(it, m)) { update(chat, it); save(chat); scheduleTabs(); schedulePresence(chat); }
        break;
      }
      case 'newchat': {
        const it = chat.items.find((x) => x.t === 'outbox' && x.id === m.id);
        if (it && !it.newChatCode && !it.newChat?.tabId) {
          it.status = 'approved'; it.newChat = { engine: m.engine, title: m.title, prompt: m.prompt, brief: m.brief };
          update(chat, it); save(chat); scheduleTabs(); schedulePresence(chat);
          void startApprovedChat(chat, it);
        }
        break;
      }
      case 'inbox': upsertIncoming(chat, m, true); break;
      case 'collision':
        if (!tabsOf(chat.project).includes(chat)) break;
        chat.collisions = Collisions.add(chat.collisions, m);
        scheduleCollisionExpiry(chat);
        if (chat === cur()) paintNotice();
        scheduleTabs();
        break;
      case 'system':
        if (m.subtype === 'init') { chat.busy = true; chat.busySince ||= Date.now(); chat.model = m.model; paintState(); }
        else if (m.subtype === 'task_notification') taskEnded(chat, m.tool_use_id, m.status);
        else if (m.subtype === 'compact_boundary') note(chat, 'Earlier messages were summarised to free up context.', 'info');
        break;
      case 'text_delta': delta(chat, m); break;
      case 'context': contextMoved(chat, m); break;
      case 'turn_usage': turnUsed(chat, m); break;
      case 'assistant': assistant(chat, m); break;
      case 'user': results(chat, m); break;
      case 'control_request': request(chat, m); break;
      case 'control_cancel_request': {
        const req = chat.requests[m.request_id];
        if (req) { req.item.expired = true; delete chat.requests[m.request_id]; update(chat, req.item); }
        break;
      }
      case 'result': {
        const liveTurn = chat.busy;
        const stopped = chat.stopping;
        chat.stopping = false;
        chat.busy = false; chat.busySince = 0; chat.stream = {};
        for (const it of chat.items) if (it.t === 'text' && it.live) { it.live = false; update(chat, it); }
        const failed = (m.subtype && m.subtype !== 'success') || (m.is_error && m.result);
        if (m.subtype && m.subtype !== 'success') note(chat, m.subtype === 'error_max_turns' ? 'The agent stopped: it reached its turn limit.' : 'The agent stopped with an error' + (m.result ? ': ' + m.result : '.'), 'error');
        else if (m.is_error && m.result) note(chat, m.result, 'error');
        chat.outcome = failed ? 'error' : 'done';
        chat.finishedAt = Date.now();
        chat.unread = !seen(chat);
        paintState(); App.emit('sessions'); save(chat);
        attention(chat, failed ? 'The agent stopped with an error.' : 'The agent finished.');
        if (liveTurn && !stopped) notifyOS(chat, failed ? 'error' : 'finished');
        if (!failed) suggestTitle(chat);
        break;
      }
    }
  }

  function scheduleCollisionExpiry(chat) {
    clearTimeout(chat.collisionTimer);
    chat.collisionTimer = null;
    if (!chat.collisions.length) return;
    const firstExpiry = Math.min(...chat.collisions.map((c) => c.at)) + Collisions.TTL_MS;
    chat.collisionTimer = setTimeout(() => {
      chat.collisions = Collisions.recent(chat.collisions);
      if (chat === cur()) paintNotice();
      scheduleTabs();
      scheduleCollisionExpiry(chat);
    }, Math.max(1, firstExpiry - Date.now() + 1));
  }

  // ---------- token use ----------
  // What the session's meter (main/stats.js) reports: how full the context window is, and
  // what each turn used. The totals are kept with the conversation.
  const USED = ['input', 'output', 'cacheRead', 'cacheWrite'];
  const warnAt = () => Math.min(95, Math.max(20, Number((App.cfg.chat || {}).contextWarnAt) || 70));
  const ctxPct = (chat) => { const u = chat && chat.usage; return u && u.window && u.context ? Math.min(100, u.context / u.window * 100) : null; };
  const ctxTone = (p) => (p == null ? 'none' : p >= Math.min(97, warnAt() + 15) ? 'bad' : p >= warnAt() ? 'warn' : 'ok');
  const meterOf = (chat) => chat.usage || (chat.usage = { turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, context: 0, window: 0, peak: 0, compactions: 0 });

  function contextMoved(chat, m) {
    const u = meterOf(chat);
    u.context = m.used;
    if (m.window) u.window = m.window;
    u.peak = Math.max(u.peak, m.used);
    if (chat === cur()) paintCtx();
  }

  function turnUsed(chat, t) {
    const u = meterOf(chat);
    u.turns++;
    for (const k of [...USED, 'costUsd', 'compactions']) u[k] += t[k] || 0;
    Object.assign(u, { context: t.context, window: t.window || u.window, peak: Math.max(u.peak, t.peak || 0), run: t.run });
    // What this turn used is kept on its last reply, for the chat's overview.
    const last = chat.items.findLast((x) => x.t === 'text');
    if (last && !last.tok) last.tok = { in: t.input || 0, out: t.output || 0, cr: t.cacheRead || 0, cw: t.cacheWrite || 0 };
    // Said once each time the chat passes the mark (again after it was summarised and refilled).
    const p = ctxPct(chat);
    if (p != null && p >= warnAt() && !u.warned) {
      u.warned = true;
      push(chat, { t: 'note', kind: 'info', newChat: true, text: `This chat has filled ${Math.round(p)}% of its context window (${App.fmtTokens(u.context)} of ${App.fmtTokens(u.window)} tokens). Every turn sends all of it again, so turns here use more of your limits than in a new chat, and once it is full the earlier messages are summarised. For the next task, start a new chat.` });
    } else if (p != null && p < warnAt()) u.warned = false;
    if (chat === cur()) paintCtx();
  }

  // The context meter beside the account: a bar and a percentage, with the session's totals behind it.
  function paintCtx() {
    if (!ctxEl) return;
    const chat = cur(), u = chat && chat.usage;
    ctxEl.hidden = !(u && u.context);
    if (ctxEl.hidden) return;
    const p = ctxPct(chat);
    const tip = p == null ? `${App.fmtTokens(u.context)} tokens in this chat's context` : `Context window ${Math.round(p)}% full (${App.fmtTokens(u.context)} of ${App.fmtTokens(u.window)} tokens)`;
    ctxEl.className = 'chat-ctx ' + ctxTone(p);
    ctxEl.title = tip; ctxEl.setAttribute('aria-label', tip);
    ctxEl.innerHTML = '';
    ctxEl.append(h('span.u-bar', h('i', { style: { width: (p || 0) + '%' } })), h('span.u-v', p == null ? App.fmtTokens(u.context) : Math.round(p) + '%'));
    if (App.pop && App.pop.ctx === chat) App.pop.set(ctxPop(chat));
  }

  function openCtx() {
    const chat = cur();
    if (!chat || !chat.usage) return;
    if (App.pop && App.pop.ctx === chat) return App.closePopover();
    App.popover(ctxEl, ctxPop(chat), 'Token use of this chat').ctx = chat;
  }

  function ctxPop(chat) {
    const u = chat.usage, p = ctxPct(chat), tone = ctxTone(p);
    const all = USED.reduce((n, k) => n + u[k], 0);
    const row = (k, v, title) => h('div.cx-row', { title }, h('span', k), h('b', v));
    const advice = p == null ? 'How large the context window is shows after the first reply.'
      : tone === 'bad' ? 'Nearly full. Claude Code will soon summarise the earlier messages to make room, and details get lost. Start a new chat for the next task.'
        : tone === 'warn' ? 'Getting full. Every turn sends the whole conversation again, so turns here use more of your limits than in a new chat.'
          : 'Plenty of room.';
    return h('div.u-pop',
      h('div.u-pop-head', h('h3', 'This chat')),
      h('div.u-acc',
        h('div.u-line.' + tone, h('span.u-k', 'Context'), h('span.u-bar', h('i', { style: { width: (p || 0) + '%' } })), h('span.u-v', p == null ? '–' : Math.round(p) + '%'),
          h('span.u-r', App.fmtTokens(u.context) + (u.window ? ' of ' + App.fmtTokens(u.window) : '') + ' tokens')),
        h('div.sub', advice)),
      u.turns ? h('div.u-acc',
        row('Turns', String(u.turns)),
        row('Tokens processed', App.fmtTokens(all), `New input ${App.fmtTokens(u.input)} · written to the cache ${App.fmtTokens(u.cacheWrite)} · read from the cache ${App.fmtTokens(u.cacheRead)} · replies ${App.fmtTokens(u.output)}. Subagents are counted; Codex jobs are not.`),
        row('Of which replies', App.fmtTokens(u.output)),
        u.costUsd ? row('At API prices', App.fmtUsd(u.costUsd), 'What these tokens cost at API list prices. On a subscription nothing is charged; the figure weighs cached and new tokens the way your limits do.') : null,
        u.compactions ? row('Summarised to make room', u.compactions === 1 ? 'once' : u.compactions + ' times') : null,
        chat.model ? row('Model', chat.model) : null) : null,
      h('div.u-pop-foot',
        h('button.btn.small', { onclick: () => { App.closePopover(); C.newChat(); } }, 'New chat'),
        h('span.grow'),
        h('button.btn.small.ghost', { onclick: () => { App.closePopover(); App.views.stats.open(); } }, 'Statistics')));
  }

  // Partial text, one live item per content block until the full block arrives.
  function delta(chat, m) {
    const key = m.msgId + ':' + m.index;
    let it = chat.stream[key];
    if (!it) { it = { t: 'text', text: '', live: true, msgId: m.msgId }; chat.stream[key] = it; push(chat, it); }
    it.text += m.text;
    update(chat, it);
  }

  function assistant(chat, m) {
    chat.busy = true; chat.busySince ||= Date.now();
    const parent = m.parent_tool_use_id;
    const msg = m.message || {};
    for (const b of msg.content || []) {
      if (parent) { activity(chat, parent, b); continue; }
      if (b.type === 'text' && b.text) finalText(chat, msg.id, b.text);
      else if (b.type === 'tool_use') toolUse(chat, b);
    }
    paintState();
  }

  function finalText(chat, msgId, text) {
    const key = Object.keys(chat.stream).find((k) => chat.stream[k].msgId === msgId);
    if (key) { const it = chat.stream[key]; delete chat.stream[key]; it.text = text; it.live = false; update(chat, it); }
    else push(chat, { t: 'text', text });
  }

  // A subagent's own steps: shown as the latest activity on its card.
  function activity(chat, parent, b) {
    const card = chat.tools[parent];
    if (!card || card.t !== 'job' || b.type !== 'tool_use') return;
    card.activity = summary(b.name, b.input || {}, chat.project).join(' ');
    card.steps = (card.steps || 0) + 1;
    update(chat, card);
  }

  // Specialist jobs: Claude subagents (Agent/Task tool) and Codex runs via codeome-agent.
  function jobFrom(b) {
    const i = b.input || {};
    if (b.name === 'Agent' || b.name === 'Task') return { engine: 'claude', role: i.subagent_type || 'general-purpose', title: i.description || i.subagent_type || 'Subagent' };
    if (b.name === 'Bash' && /codeome-agent["']?\s+codex\b/.test(i.command || '')) {
      const c = i.command;
      const arg = (k) => { const m = c.match(new RegExp('--' + k + '\\s+(?:"([^"]*)"|\'([^\']*)\'|(\\S+))')); return m ? m[1] || m[2] || m[3] : null; };
      return { engine: 'codex', role: arg('role') || 'codex', title: arg('title') || arg('role') || 'Codex job', resume: arg('resume'), background: !!i.run_in_background };
    }
    return null;
  }

  function taskFrom(b) {
    if (b.name !== 'Bash' && b.name !== 'Monitor') return null;
    const input = (b.input || {}).command;
    const command = typeof input === 'string' ? input.slice(0, 4096) : '';
    const watch = command.match(/codeome-agent["']?\s+watch\b/);
    if (!watch) return null;
    const arg = (key) => {
      const match = command.match(new RegExp('(?:^|\\s)--' + key + '\\s+(?:"([^"]*)"|\'([^\']*)\'|(\\S+))'));
      return match ? match[1] ?? match[2] ?? match[3] : null;
    };
    const key = arg('task');
    if (!key || !/^[A-Za-z0-9][\w.-]{0,63}$/.test(key) || key.includes('..')) return null;
    const line = command.slice(watch.index).replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, '');
    return { key, label: arg('label') || key, detached: /(?:^|[^&\\])&(?!&)(?=\s|;|$)/.test(line) };
  }

  // Questions and plan approvals show as their own cards (see request()).
  const OWN_CARD = new Set(['AskUserQuestion', 'ExitPlanMode']);

  function toolUse(chat, b) {
    if (OWN_CARD.has(b.name)) return;
    const job = jobFrom(b);
    const task = job ? null : taskFrom(b);
    let it;
    if (job) it = { t: 'job', id: b.id, ...job, status: 'running', startedAt: Date.now() };
    else if (task) {
      const existing = chat.items.find((x) => x.t === 'progress' && x.key === task.key);
      if (existing) { if (task.detached) existing.detached = true; chat.tools[b.id] = existing; return; }
      it = { t: 'progress', id: b.id, ...task, status: 'running', startedAt: Date.now() };
    }
    else if (b.name === 'TodoWrite') {
      const old = chat.items.find((x) => x.t === 'todo');
      if (old) remove(chat, old);
      it = { t: 'todo', id: b.id, todos: ((b.input || {}).todos || []).map((x) => ({ content: x.content, status: x.status, activeForm: x.activeForm })) };
    } else it = { t: 'tool', id: b.id, name: b.name, input: slimInput(b.input || {}), done: false };
    chat.tools[b.id] = it;
    push(chat, it);
    App.views.agents.refreshSoon();
  }

  // Keep what the one-line summary needs, not file contents.
  function slimInput(i) {
    const o = {};
    for (const k of ['command', 'description', 'file_path', 'notebook_path', 'path', 'pattern', 'glob', 'url', 'query', 'skill', 'args', 'subject', 'plan']) {
      if (typeof i[k] === 'string') o[k] = i[k].length > 600 ? i[k].slice(0, 600) + '…' : i[k];
    }
    return o;
  }

  const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => (x.type === 'text' ? x.text : '')).join('\n') : '');

  function results(chat, m) {
    if (m.parent_tool_use_id) return;
    const content = m.message && m.message.content;
    if (!Array.isArray(content)) return;
    for (const b of content) {
      if (b.type !== 'tool_result') continue;
      const it = chat.tools[b.tool_use_id];
      if (!it) continue;
      const text = textOf(b.content);
      if (it.t === 'tool') { it.done = true; it.error = !!b.is_error; it.result = text.slice(0, 8000); if (!b.is_error && /^mcp__[\w-]+__run_start$/.test(it.name || '')) runCard(chat, b.tool_use_id, text); }
      else if (it.t === 'job') {
        if (/job NOT started \(usage limit\)|Codeome: Claude account/.test(text)) { it.status = 'held'; it.result = text.slice(0, 2000); }
        else if (/Command running in background/.test(text)) it.background = true;
        else { it.status = b.is_error ? 'failed' : 'done'; it.endedAt = Date.now(); it.result = text.slice(0, 8000); }
      } else if (it.t === 'progress') {
        if (/Command running in background|Monitor started/.test(text)) it.background = true;
        else if (it.status === 'running' && !it.detached) settleTask(chat, it, b.is_error ? 'failed' : 'done');
      } else continue;
      update(chat, it);
    }
  }

  // An agent browser run (run_start of the browser MCP) shows as a task card: the app writes the same progress.json that
  // `codeome-agent watch --task` does. The key is read from the answer, as the agent may not have chosen one.
  function runCard(chat, id, text) {
    let r; try { r = JSON.parse(text); } catch { return; }
    const key = r && r.key;
    if (typeof key !== 'string' || !/^[A-Za-z0-9][\w.-]{0,63}$/.test(key) || key.includes('..')) return;
    const existing = chat.items.find((x) => x.t === 'progress' && x.key === key);
    if (existing) {
      // A resumed run revives its old card.
      if (existing.status !== 'running') { existing.status = 'running'; existing.startedAt = Date.now(); delete existing.endedAt; delete existing.progress; }
      existing.run = true; existing.detached = true; update(chat, existing); save(chat);
      return;
    }
    push(chat, { t: 'progress', id: id + ':run', key, label: String(r.title || key).slice(0, 120), detached: true, run: true, status: 'running', startedAt: Date.now() });
    App.views.agents.refreshSoon();
  }

  async function runLog(chat, it) {
    let r; try { r = await codeome.tasks.read(chat.project, it.key); } catch { r = {}; }
    const part = (title, body) => body ? title + '\n' + body.trimEnd() + '\n\n' : '';
    const body = part('Brief', r.brief) + part('Action log', r.log) + part('Result', r.result);
    await App.modal({ title: 'Browser run · ' + it.label, body: h('pre.sp-code', body || 'Nothing logged yet.'), ok: 'Close', cancel: null });
  }

  // A specialist that ends after the turn is over (or while the user is elsewhere) leaves
  // the chat flagged as having news, so the project card can say so.
  function jobFinished(chat) {
    if (chat.busy || seen(chat) || chat.unread) return;
    chat.unread = true;
    paintState(); App.emit('sessions'); save(chat);
  }

  function taskEnded(chat, toolUseId, status) {
    const it = chat.tools[toolUseId];
    if (!it) return;
    if (it.t === 'job' && it.status === 'running') { jobFinished(chat); it.status = status === 'completed' ? 'done' : ['killed', 'stopped'].includes(status) ? 'cancelled' : 'failed'; it.endedAt = Date.now(); }
    if (it.t === 'progress' && it.status !== 'stale') {
      const next = status === 'completed' ? 'done' : ['killed', 'stopped', 'cancelled', 'canceled'].includes(status) ? 'cancelled' : 'failed';
      settleTask(chat, it, next);
    }
    if (it.t === 'tool') it.done = true;
    update(chat, it);
    App.views.agents.refreshSoon();
  }

  function terminalTaskStatus(it) {
    const stages = it.progress && it.progress.stages;
    if (!Array.isArray(stages) || !stages.length || !stages.every((stage) => ['done', 'failed'].includes(stage.state))) return null;
    return stages.some((stage) => stage.state === 'failed') ? 'failed' : 'done';
  }

  async function settleTask(chat, it, fallback) {
    if (it.status === 'running') {
      try { await C.syncTasks(chat.project); } catch { /* Use the tool outcome when progress cannot be read. */ }
    }
    const next = it.status === 'failed' ? 'failed' : terminalTaskStatus(it) || (it.status === 'cancelled' ? 'cancelled' : fallback);
    if (it.status !== next || !it.endedAt) {
      if (it.status === 'running') jobFinished(chat);
      it.status = next;
      it.endedAt = Date.now();
      save(chat);
      update(chat, it);
      App.views.agents.refreshSoon();
    }
  }

  // Job records (.codeome/jobs) carry the authoritative status and the log; link each card to one.
  C.syncJobs = (project, jobs) => {
    const chats = tabsOf(project);
    const claimed = new Set(chats.flatMap((c) => c.items.filter((x) => x.t === 'job' && x.jobId).map((x) => x.jobId)));
    for (const chat of chats) for (const it of chat.items) {
      if (it.t !== 'job') continue;
      let j = it.jobId && jobs.find((x) => x.id === it.jobId);
      if (j && j.resumedBy) {
        const next = jobs.find((x) => x.id === j.resumedBy);
        if (next) { j = next; it.jobId = next.id; it.startedAt = Date.parse(next.startedAt); it.endedAt = null; }
      }
      if (!j && !it.jobId) {
        j = jobs.find((x) => !claimed.has(x.id) && x.engine === it.engine && (
          (x.toolUseId && x.toolUseId === it.id) ||
          (!x.toolUseId && x.title === it.title && Date.parse(x.startedAt) >= it.startedAt - 10000)));
        if (j) { it.jobId = j.id; claimed.add(j.id); }
      }
      if (j) {
        const status = j.limitHit ? 'held' : j.status;
        if (status !== it.status && status !== 'stale') { if ((it.status === 'running' || it.status === 'pausing') && !['running', 'pausing', 'held'].includes(status)) jobFinished(chat); it.status = status; it.endedAt = ['running', 'pausing'].includes(status) ? null : Date.parse(j.endedAt) || Date.now(); }
        it.account = j.account;
        it.resumedBy = j.resumedBy;
        if (j.progress) it.progress = j.progress; else delete it.progress;
        if (j.estimate) it.estimate = j.estimate; else delete it.estimate;
      }
      if (it.status === 'running' || it.status === 'pausing' || j) update(chat, it);
    }
    scheduleTabs();
  };

  C.syncTasks = async (project) => {
    const chats = [...new Set([...tabsOf(project), ...Object.values(C.byId).filter((chat) => chat.project === project)])];
    const cards = chats.flatMap((chat) => chat.items.filter((it) => it.t === 'progress').map((it) => ({ chat, it })));
    if (!cards.some(({ it }) => it.status === 'running')) return;
    const now = Date.now();
    const keys = [...new Set(cards.filter(({ it }) => it.status === 'running' || (it.endedAt && now - it.endedAt < 30000)).map(({ it }) => it.key))];
    let snapshots;
    try { snapshots = await codeome.tasks.progress(project, keys); } catch { return; }
    for (const { chat, it } of cards) {
      if (!keys.includes(it.key)) continue;
      const before = JSON.stringify(it.progress);
      const oldStatus = it.status;
      const progress = snapshots && snapshots[it.key];
      const first = progress && progress.stages && progress.stages[0];
      const startedAt = first && Date.parse(first.startedAt);
      if (progress && (!Number.isFinite(startedAt) || startedAt >= it.startedAt - 10000)) it.progress = progress;
      else delete it.progress;
      if (it.status === 'running' && it.progress && it.progress.stages.length && it.progress.stages.every((stage) => stage.state === 'done' || stage.state === 'failed')) {
        jobFinished(chat);
        it.status = it.progress.stages.some((stage) => stage.state === 'failed') ? 'failed' : 'done';
        it.endedAt = now;
      }
      update(chat, it);
      if (before !== JSON.stringify(it.progress) || oldStatus !== it.status) save(chat);
    }
  };

  // ---------- permission prompts and questions ----------
  function request(chat, m, notify = true) {
    const r = m.request || {};
    if (r.subtype !== 'can_use_tool' || chat.requests[m.request_id]) return;
    const it = r.tool_name === 'AskUserQuestion'
      ? { t: 'ask', requestId: m.request_id, questions: (r.input || {}).questions || [] }
      : { t: 'perm', requestId: m.request_id, tool: r.tool_name, title: r.title || null, reason: r.decision_reason || null, input: slimInput(r.input || {}), suggestions: r.permission_suggestions || null };
    chat.requests[m.request_id] = { input: r.input || {}, item: it };
    push(chat, it);
    if (notify) {
      attention(chat, it.t === 'ask' ? 'The agent has a question.' : `The agent asks to use ${r.tool_name}.`);
      notifyOS(chat, 'ask');
    }
  }

  function reconcilePending(chat, records) {
    for (const record of records) {
      if (record.chatId !== chat.id || chat.requests[record.requestId]) continue;
      const it = [...chat.items].reverse().find((item) => item.requestId === record.requestId);
      if (it && !it.decided && !it.answers) {
        it.expired = false;
        chat.requests[record.requestId] = { input: record.input || {}, item: it };
      } else if (!it) request(chat, { request_id: record.requestId, request: {
        subtype: 'can_use_tool', tool_name: record.toolName, input: record.input,
        title: record.title, decision_reason: record.decisionReason, permission_suggestions: record.permissionSuggestions
      } }, false);
      chat.running = true; chat.busy = true; chat.busySince ||= Date.now();
    }
  }

  async function refreshOutbox(chat) {
    if (codeome.inbox?.pending) {
      const rows = await codeome.inbox.pending(chat.id).catch(() => []);
      if (Array.isArray(rows)) for (const row of rows) if (row?.type === 'outgoing') upsertOutbox(chat, row);
    }
    if (!codeome.inbox?.status) return;
    const cards = chat.items.filter((it) => ['outbox', 'xmsg'].includes(it.t) &&
      !['read', 'declined', 'expired', 'dismissed', 'undeliverable'].includes(it.status));
    for (let start = 0; start < cards.length; start += 50) {
      const batch = cards.slice(start, start + 50);
      const states = await codeome.inbox.status(chat.id, chat.project,
        batch.map((it) => ({ id: it.id, box: it.t === 'outbox' ? 'outbox' : 'inbox' }))).catch(() => []);
      if (!Array.isArray(states) || states.length !== batch.length) continue;
      for (let n = 0; n < batch.length; n++) {
        const it = batch[n], row = states[n];
        if (row?.id !== it.id || typeof row.status !== 'string') continue;
        if (it.t === 'outbox') {
          Xmsg.receipt(it, row);
          if (row.new_chat_code) it.newChatCode = row.new_chat_code;
        } else {
          it.status = row.status;
          it.awaiting = row.status === 'awaiting_accept';
        }
        update(chat, it);
      }
      save(chat); scheduleTabs();
    }
  }

  function upsertOutbox(chat, row, live = false) {
    if (!row || typeof row.id !== 'string' || !['message', 'handoff', 'newchat'].includes(row.kind)) return;
    const prior = chat.items.find((it) => it.t === 'outbox' && it.id === row.id);
    if (prior) {
      if (prior.status !== 'pending') return;
      Object.assign(prior, { kind: row.kind, from: row.from, to: row.to, recipients: row.recipients, title: row.title,
        engine: row.engine, text: row.text, brief: row.brief, textHash: row.textHash, ts: row.ts });
      update(chat, prior);
    } else {
      push(chat, { t: 'outbox', id: row.id, kind: row.kind, from: row.from, to: row.to, recipients: row.recipients,
        title: row.title, engine: row.engine, text: row.text, brief: row.brief, textHash: row.textHash,
        ts: row.ts, status: 'pending' });
      if (live && (!row.status || row.status === 'pending')) notifyOS(chat, 'approval');
    }
    save(chat); scheduleTabs(); schedulePresence(chat);
  }

  function upsertIncoming(chat, row, live = false) {
    if (!row || typeof row.id !== 'string') return;
    const prior = chat.items.find((it) => it.t === 'xmsg' && it.id === row.id);
    if (prior) {
      Object.assign(prior, { status: row.status, awaiting: !!row.awaiting, from: row.from,
        text: row.text, brief: row.brief, by_user: row.by_user, ts: row.ts });
      update(chat, prior);
    } else {
      push(chat, { t: 'xmsg', id: row.id, kind: row.kind, status: row.status,
        awaiting: !!row.awaiting, from: row.from, text: row.text, brief: row.brief,
        by_user: row.by_user, ts: row.ts });
      if (live && row.kind !== 'conflict' && !['dismissed', 'expired'].includes(row.status) &&
          (row.status !== 'awaiting_accept' || row.awaiting)) notifyOS(chat, 'incoming');
    }
    save(chat);
  }

  async function decide(chat, it, decision, feedback) {
    const req = chat.requests[it.requestId];
    if (!req) return;
    delete chat.requests[it.requestId]; // one answer per request, however fast the clicks
    schedulePresence(chat);
    const resp = decision === 'deny'
      ? { behavior: 'deny', message: feedback || 'The user declined this.' }
      : { behavior: 'allow', updatedInput: req.input, ...(decision === 'always' && it.suggestions ? { updatedPermissions: it.suggestions } : {}) };
    const r = await codeome.chat.respond(chat.id, it.requestId, resp);
    if (r.already) return;
    if (r.error) { chat.requests[it.requestId] = req; schedulePresence(chat); return App.err(r.error); }
    it.decided = decision;
    update(chat, it); save(chat);
  }

  // Plain text with file paths turned into links the log's click handler opens in the editor.
  function linkPaths(text) {
    const re = /(?:~\/|\.{0,2}\/)?(?:[\w.@-]+\/)+[\w.@-]+\.\w{1,8}(?::\d+)?/g;
    const out = []; let at = 0, m;
    while ((m = re.exec(text))) {
      if (m.index > at) out.push(text.slice(at, m.index));
      out.push(h('a', { href: '#', 'data-path': m[0] }, m[0]));
      at = m.index + m[0].length;
    }
    if (at < text.length) out.push(text.slice(at));
    return out;
  }

  async function answer(chat, it, answers) {
    const req = chat.requests[it.requestId];
    if (!req) return;
    delete chat.requests[it.requestId];
    schedulePresence(chat);
    const r = await codeome.chat.respond(chat.id, it.requestId, { behavior: 'allow', updatedInput: { ...req.input, answers } });
    if (r.already) return;
    if (r.error) { chat.requests[it.requestId] = req; schedulePresence(chat); return App.err(r.error); }
    it.answers = answers;
    update(chat, it); save(chat);
  }

  function expire(chat) {
    for (const id of Object.keys(chat.requests)) { const it = chat.requests[id].item; it.expired = true; update(chat, it); }
    chat.requests = {};
    schedulePresence(chat);
  }

  // Is this chat on screen right now?
  const seen = (chat) => !document.hidden && App.currentView === 'agents' && App.views.agents.pane === 'chat' && chat.project === App.project && chat === cur();

  function attention(chat, text) {
    if (seen(chat)) return;
    const where = App.basename(chat.project) + (tabsOf(chat.project).length > 1 ? ' · ' + (chat.title || 'New chat').slice(0, 40) : '');
    App.toast(`${where}: ${text}`, { action: { label: 'Show', run: () => C.reveal(chat) } });
  }

  function notifyOS(chat, kind) {
    if (!codeome.notify?.show || typeof NotifySettings === 'undefined') return;
    const settings = NotifySettings.effective(App.cfg, chat.project);
    if (!settings.enabled || !settings.events[kind === 'error' ? 'finished' : kind]) return;
    codeome.notify.show({ chatId: chat.id, kind }).catch(() => {});
  }

  C.reveal = async (chat) => {
    await App.views.projects.switchTo(chat.project);
    App.setView('agents'); App.views.agents.show('chat');
    C.activate(chat);
  };

  C.markSeen = () => markSeen();
  function markSeen() {
    const c = cur();
    if (c && c.unread && seen(c)) { c.unread = false; paintTabs(); App.emit('chat-state'); }
  }

  // ---------- items ----------
  function push(chat, it) {
    if (!it.at) it.at = Date.now();
    chat.items.push(it);
    if (['user', 'job', 'perm', 'ask', 'outbox'].includes(it.t)) schedulePresence(chat);
    if (chat === cur() && logEl) { const stick = atBottom(); logEl.querySelector('.chat-empty')?.remove(); logEl.append(render(chat, it)); paintThinking(); if (stick) scrollEnd(); }
  }

  // ---------- "is thinking" line ----------
  // Shown at the end of the log from the moment a message is sent until the turn ends, so a
  // quiet agent is never mistaken for a stuck one. The timer counts the whole turn.
  let thinkEl = null;
  const clock = (s) => (s < 3600 ? Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0') : Math.floor(s / 3600) + ':' + String(Math.floor(s % 3600 / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0'));
  function paintThinking() {
    if (!logEl) return;
    const chat = cur();
    const on = chat && chat.busy && !Object.keys(chat.requests).length && !chat.items.some((x) => x.t === 'text' && x.live);
    if (!on) { if (thinkEl) thinkEl.remove(); return; }
    if (!chat.busySince) chat.busySince = Date.now();
    const secs = Math.max(0, Math.floor((Date.now() - chat.busySince) / 1000));
    if (!thinkEl) thinkEl = h('div.thinking', { role: 'status' });
    const stick = atBottom();
    thinkEl.innerHTML = '';
    thinkEl.append(h('span.spinner'), h('span', ` ${ENGINE[engineOf(chat)]} is thinking…`), h('span.think-t', clock(secs)));
    if (logEl.lastChild !== thinkEl) { logEl.append(thinkEl); if (stick) scrollEnd(); }
  }
  const stampText = (at) => {
    const d = new Date(at), time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return d.toDateString() === new Date().toDateString() ? time : d.toLocaleDateString([], { day: 'numeric', month: 'short' }) + ' ' + time;
  };
  const stamp = (at) => (at ? h('span.stamp', { title: new Date(at).toLocaleString() }, stampText(at)) : null);
  function note(chat, text, kind) { push(chat, { t: 'note', text, kind }); }
  function remove(chat, it) { chat.items = chat.items.filter((x) => x !== it); const el = dom.get(it); if (el) el.remove(); }

  let raf = new Set(), rafId = 0;
  function update(chat, it) {
    if (it.t === 'job') scheduleTabs();
    if (it.t === 'job' || it.t === 'perm' || it.t === 'ask' || it.t === 'outbox') schedulePresence(chat);
    if (chat !== cur() || !dom.get(it)) return;
    raf.add(it);
    if (!rafId) rafId = requestAnimationFrame(() => {
      rafId = 0;
      const stick = atBottom();
      const c = cur();
      for (const x of raf) { const old = dom.get(x); if (old && old.isConnected) old.replaceWith(render(c, x)); }
      raf.clear();
      if (stick) scrollEnd();
    });
  }

  const atBottom = () => logEl.scrollTop + logEl.clientHeight >= logEl.scrollHeight - 40;
  const scrollEnd = () => { logEl.scrollTop = logEl.scrollHeight; };

  const rel = (p, project) => (p && project && p.startsWith(project + '/') ? p.slice(project.length + 1) : App.tildify(p || ''));
  function summary(name, i, project) {
    switch (name) {
      case 'Read': return ['Read', rel(i.file_path, project)];
      case 'Edit': case 'MultiEdit': return ['Edit', rel(i.file_path, project)];
      case 'Write': return ['Write', rel(i.file_path, project)];
      case 'NotebookEdit': return ['Edit', rel(i.notebook_path, project)];
      case 'Bash': return ['Run', i.description || i.command || ''];
      case 'Grep': return ['Search', i.pattern || ''];
      case 'Glob': return ['Find', i.pattern || ''];
      case 'WebFetch': return ['Fetch', i.url || ''];
      case 'WebSearch': return ['Web search', i.query || ''];
      case 'Skill': return ['Skill', (i.skill || '') + (i.args ? ' ' + i.args : '')];
      case 'ExitPlanMode': return ['Plan', 'ready for review'];
      default: return [name.replace(/^mcp__[^_]+__/, ''), i.description || i.path || i.query || i.url || ''];
    }
  }

  function elapsed(it) {
    const s = Math.max(0, Math.round(((it.endedAt || Date.now()) - it.startedAt) / 1000));
    return s < 60 ? s + ' s' : s < 3600 ? Math.floor(s / 60) + ' min' : Math.floor(s / 3600) + ' h ' + Math.floor(s % 3600 / 60) + ' min';
  }

  function formatProgressDuration(seconds) {
    const s = Math.max(0, Math.round(seconds));
    if (s < 60) return s + 's';
    if (s < 3600) return Math.floor(s / 60) + 'm' + (s % 60 ? ' ' + s % 60 + 's' : '');
    return Math.floor(s / 3600) + 'h ' + String(Math.floor(s % 3600 / 60)).padStart(2, '0') + 'm';
  }

  function estimateTooltip(lo, hi, runs, source) {
    if (Number.isFinite(lo) && Number.isFinite(hi) && runs >= 3)
      return `range ${formatProgressDuration(lo)}-${formatProgressDuration(hi)} from ${runs} runs`;
    if (source === 'agent') return 'agent estimate';
    return runs > 0 ? `from ${runs} ${runs === 1 ? 'run' : 'runs'}` : '';
  }

  function progressBar(pct, label, small = false) {
    return h('div.jc-prog-bar' + (small ? '.small' : ''), {
      role: 'progressbar', 'aria-label': label, 'aria-valuenow': Math.round(pct), 'aria-valuemin': 0, 'aria-valuemax': 100
    }, h('span', { style: { width: pct + '%' }, 'aria-hidden': 'true' }));
  }

  function jobProgress(chat, it, view, nowMs) {
    const allDone = view.doneCount === view.total;
    const open = it.progressOpen === undefined ? !allDone : !!it.progressOpen;
    const current = view.current >= 0 ? view.current : view.stages.findIndex((stage) => stage.state === 'failed');
    const index = current >= 0 ? current : allDone ? view.total - 1 : Math.max(0, view.stages.findIndex((stage) => stage.state !== 'done'));
    const active = view.stages[index];
    const stageLabel = (stage, n) => stage.label || stage.id || 'Stage ' + (n + 1);
    return h('div.jc-prog',
      h('button.jc-prog-toggle', { type: 'button', 'aria-expanded': String(open),
        onclick: (e) => { e.stopPropagation(); it.progressOpen = !open; update(chat, it); }
      }, h('span.jc-prog-heading', `stage ${index + 1}/${view.total} · ${stageLabel(active, index)}`),
      progressBar(view.overallPct, it.t === 'progress' ? 'Overall command progress' : 'Overall job progress'),
      h('span.jc-prog-chevron', { 'aria-hidden': 'true' }, open ? '⌄' : '›')),
      open ? h('div.jc-prog-stages', view.stages.map((stage, n) => {
        const state = ['done', 'running', 'failed', 'stopped'].includes(stage.state) ? stage.state : 'waiting';
        const icon = { done: '✓', running: '●', waiting: '○', failed: '×', stopped: '■' }[state];
        const label = stageLabel(stage, n);
        const details = [];
        if (stage.state !== 'waiting' && stage.pct !== null) details.push(`${stage.done}/${stage.total}${stage.unit ? ' ' + stage.unit : ''}`);
        if (stage.state === 'running' && stage.pct === null && stage.elapsedSeconds !== null) {
          const duration = 'elapsed ' + formatProgressDuration(stage.elapsedSeconds);
          if (stage.baselineSeconds !== null) {
            const tooltip = estimateTooltip(stage.baselineLo, stage.baselineHi, stage.baselineRuns, stage.baselineSource);
            details.push(h('span', duration, h('span.jc-prog-estimate', tooltip ? { title: tooltip } : {},
              ' / ~' + formatProgressDuration(stage.baselineSeconds) + (stage.baselineSource === 'agent' ? ' (agent estimate)' : ''))));
          } else details.push(duration);
        }
        if (stage.state === 'done' && stage.elapsedSeconds !== null) details.push(formatProgressDuration(stage.elapsedSeconds));
        if (stage.state === 'waiting' && stage.expectedSeconds !== null && stage.baselineSource) {
          const suffix = stage.baselineSource === 'agent' ? 'agent estimate' : `${stage.baselineRuns} ${stage.baselineRuns === 1 ? 'run' : 'runs'}`;
          const tooltip = estimateTooltip(stage.baselineLo, stage.baselineHi, stage.baselineRuns, stage.baselineSource);
          details.push(h('span.jc-prog-estimate', tooltip ? { title: tooltip } : {},
            `expected ~${formatProgressDuration(stage.expectedSeconds)} (${suffix})`));
        } else if (stage.state === 'waiting' && stage.baselineRuns !== null) {
          details.push(h('span.jc-prog-no-estimate', 'no estimate yet'));
        }
        if (stage.state === 'running' && stage.etaSeconds !== null && (stage.pct !== null || stage.baselineSource === null))
          details.push('~' + formatProgressDuration(stage.etaSeconds) + ' left');
        const source = it.progress.stages[n];
        const updatedAt = source && source.updatedAt != null ? source.updatedAt : it.progress.updatedAt;
        const updateMs = typeof updatedAt === 'number' ? updatedAt : Date.parse(updatedAt);
        const stalledSeconds = Number.isFinite(updateMs) ? Math.max(0, Math.floor((nowMs - updateMs) / 1000)) : 0;
        return h('div.jc-prog-row.' + state,
          h('span.jc-prog-icon', { role: 'img', 'aria-label': state }, icon),
          h('span.jc-prog-label', h('span', label), stage.stalled ? h('span.jc-prog-stall', `no update for ${stalledSeconds}s`) : null),
          h('span.jc-prog-meta', details.length ? h('span.jc-prog-detail', details.flatMap((detail, index) => index ? [' · ', detail] : [detail])) : null,
            stage.state !== 'waiting' && stage.pct !== null ? progressBar(stage.pct, label + ' progress', true) : null));
      })) : null);
  }

  const STATUS = { running: 'running', pausing: 'pausing…', paused: 'paused', done: 'done', failed: 'failed', cancelled: 'cancelled', lost: 'lost', held: 'usage limit', stale: 'stale' };

  async function jobAction(chat, it, action) {
    if (!it.jobId) return;
    if (action === 'pause') { it.status = 'pausing'; update(chat, it); }
    else { it.resuming = true; update(chat, it); }
    const r = await codeome.jobs[action](chat.project, it.jobId);
    if (r.error) { if (action === 'pause') it.status = 'running'; else it.resuming = false; update(chat, it); return App.err(r.error); }
    if (action === 'resume') { it.resuming = false; it.resumedBy = r.id; }
    App.views.agents.refresh();
  }

  function render(chat, it) {
    let el;
    switch (it.t) {
      case 'user': el = h('div.msg.user', it.text, it.files ? h('div.msg-files', it.files.map((f) => h('span.fchip', { title: App.tildify(f) }, h('span', App.basename(f))))) : null); break;
      case 'text': el = h('div.msg.md' + (it.live ? '.live' : ''), { html: App.md(it.text) }); break;
      case 'note': el = h('div.note.' + (it.kind || 'info'), it.text, it.newChat ? [' ', h('button.btn.small', { onclick: () => C.newChat() }, 'New chat')] : null); break;
      case 'outbox': el = outboxCard(chat, it); break;
      case 'xmsg': el = incomingCard(chat, it); break;
      case 'tool': {
        const [verb, what] = summary(it.name, it.input || {}, chat.project);
        el = h('div.tool' + (it.done ? '' : '.run') + (it.error ? '.err' : '') + (it.open ? '.open' : ''),
          h('button.tool-line', { 'aria-expanded': String(!!it.open), onclick: () => { it.open = !it.open; update(chat, it); } },
            h('i.tdot'), h('span.tv', verb), h('span.tw', what)),
          it.open ? h('pre.tool-out', it.result || (it.done ? '(no output)' : 'Running…')) : null);
        break;
      }
      case 'todo':
        el = h('div.todo', h('div.todo-h', 'Plan'), it.todos.map((x) => h('div.todo-i.' + x.status, h('span.tk', x.status === 'completed' ? '✓' : x.status === 'in_progress' ? '▸' : '○'), h('span', x.status === 'in_progress' && x.activeForm ? x.activeForm : x.content))));
        break;
      case 'job': {
        const live = it.status === 'running' || it.status === 'pausing';
        const nowMs = Date.now();
        const progress = Progress.progressView(it.progress, nowMs, { status: it.status });
        const estimate = it.estimate;
        const pending = ['queued', 'running', 'pausing'].includes(it.status);
        const hasEstimate = pending && estimate && Number.isFinite(estimate.seconds) && estimate.seconds >= 0 &&
          Number.isInteger(estimate.runs) && estimate.runs > 0;
        const estimateTitle = hasEstimate ? estimateTooltip(estimate.lo, estimate.hi, estimate.runs, 'history') : '';
        el = h('div.jobcard.' + it.status, { tabindex: '0', role: 'button', title: it.jobId ? 'Open the brief, log and result' : 'Waiting for the job record',
          onclick: () => openJob(it), onkeydown: (e) => { if (e.target === e.currentTarget && e.key === 'Enter') openJob(it); } },
          h('div.jc-top', h('span.pill' + (it.engine === 'codex' ? '.codex' : '.ok'), ENGINE[it.engine]), h('span.jc-role', it.role), h('span.grow'),
            h('span.state.' + (it.status === 'held' ? 'failed' : it.status), live ? h('span.spinner') : null, ' ', STATUS[it.status] || it.status), h('span.jc-time', elapsed(it)),
            hasEstimate ? h('span.jc-usually', estimateTitle ? { title: estimateTitle } : {},
              `usually ~${formatProgressDuration(estimate.seconds)} (${estimate.runs} ${estimate.runs === 1 ? 'run' : 'runs'})`) : null),
          h('div.jc-title', it.title),
          it.activity && live ? h('div.jc-act', it.activity) : null,
          !live && it.account && App.cfg.accounts[it.engine] && App.cfg.accounts[it.engine].list.length > 1 ? h('div.jc-act', 'on ' + it.account) : null,
          progress ? jobProgress(chat, it, progress, nowMs) : null,
          it.engine === 'codex' && it.jobId && ((it.status === 'running') || (it.status === 'pausing') || (it.status === 'paused' && !it.resumedBy))
            ? h('button.btn.small.jc-action', { disabled: it.status === 'pausing' || !!it.resuming, onclick: (e) => { e.stopPropagation(); jobAction(chat, it, it.status === 'paused' ? 'resume' : 'pause'); } },
              it.status === 'running' ? 'Pause' : it.status === 'pausing' ? 'Pausing…' : it.resuming ? 'Resuming…' : 'Resume') : null);
        break;
      }
      case 'progress': {
        const live = it.status === 'running';
        const nowMs = Date.now();
        const progress = Progress.progressView(it.progress, nowMs, { status: it.status });
        el = h('div.jobcard.taskcard.' + it.status,
          h('div.jc-top', h('span.pill.ok', it.run ? 'Browser' : 'Command'), h('span.jc-title', it.label), h('span.grow'),
            h('span.state.' + it.status, live ? h('span.spinner') : null, ' ', STATUS[it.status] || it.status), h('span.jc-time', elapsed(it))),
          progress ? jobProgress(chat, it, progress, nowMs) : h('div.jc-act', 'waiting for first output…'),
          it.run ? h('button.btn.small.jc-action', { onclick: (e) => { e.stopPropagation(); runLog(chat, it); } }, 'Log') : null);
        break;
      }
      case 'perm': el = permCard(chat, it); break;
      case 'ask': el = askCard(chat, it); break;
      default: el = h('div');
    }
    if ((it.t === 'user' || it.t === 'text') && it.at) el.prepend(stamp(it.at));
    dom.set(it, el);
    return el;
  }

  const xmsgTime = (it) => Number.isFinite(it.ts) ? new Date(it.ts * 1000).toLocaleString() : '';
  function briefView(brief, editable, values, onChange) {
    const parts = Xmsg.briefParts(brief);
    return h('div.xmsg-brief', Xmsg.sections.filter(([key]) => editable || Object.hasOwn(parts, key))
      .map(([key, label]) => h('div.xmsg-section',
      h('strong', label), editable
        ? h('textarea', { rows: 2, 'aria-label': label, value: values[key] ?? parts[key],
          oninput: (e) => onChange(key, e.target.value) })
        : h('div.xmsg-text', parts[key]))));
  }

  function outboxTarget(chat, it) {
    if (it.to === 'all') return 'To all live chats';
    if (it.to == null) return it.kind === 'handoff'
      ? `Hand off a task to a new ${it.engine || engineOf(chat)} chat`
      : `Start a new ${it.engine || engineOf(chat)} chat`;
    const target = tabsOf(chat.project).find((c) => c.id === it.to?.chat_id);
    const title = it.to?.title || target?.title || '';
    return `${it.kind === 'handoff' ? 'Hand off a task to' : 'To'} ${Xmsg.plain(it.to?.code)}${title ? ' - ' + Xmsg.plain(title) : ''}`;
  }

  function approvedFirstTurn(origin, it) {
    if (it.kind !== 'handoff') return Xmsg.plain(it.newChat?.prompt);
    const brief = Xmsg.editedBrief(Xmsg.briefParts(it.newChat?.brief));
    return `Started at the user's approval from chat ${origin.code} (${origin.title || 'Untitled chat'}). Brief:\n\n${brief}`;
  }

  async function startApprovedChat(origin, it) {
    if (!it.newChat || it.newChatCode) return;
    const key = `${origin.id}:${it.id}`;
    if (newChatAttempts.has(key)) return;
    newChatAttempts.add(key);
    let target;
    try {
      const states = await codeome.inbox.status(origin.id, origin.project, [{ id: it.id, box: 'outbox' }]);
      const approved = states?.[0];
      if (approved?.id !== it.id || approved.status !== 'approved' || !approved.new_chat)
        throw new Error('The approved prompt is no longer available.');
      it.newChat = { ...it.newChat, ...approved.new_chat };
      target = it.newChat.tabId && C.byId[it.newChat.tabId];
      if (!target && it.newChat.tabId) {
        const saved = await codeome.chat.load(origin.project, it.newChat.tabId);
        if (!saved?.items) throw new Error('The new chat tab could not be loaded.');
        target = live(saved);
        const tabs = tabsOf(origin.project);
        if (!tabs.includes(target)) tabs.push(target);
      }
      if (!target) {
        target = newChatTab(origin.project, { engine: it.newChat.engine || engineOf(origin) }, false);
        if (!target || typeof target !== 'object') throw new Error('Could not create a chat tab.');
        if (it.newChat.title) target.title = it.newChat.title;
        note(target, `Started from chat ${origin.code} at your approval`);
        target.attention = true;
        it.newChat.tabId = target.id;
        await save(target, true);
        await save(origin, true); // The tab id survives a reload before the first turn starts.
        persistTabs(origin.project);
        scheduleTabs();
      }
      if (!it.newChat.sent && target.started && target.items.some((item) =>
        item.t === 'user' && item.text === approvedFirstTurn(origin, it))) it.newChat.sent = true;
      if (!it.newChat.sent) {
        const result = await sendTo(target, approvedFirstTurn(origin, it), [], target.items.some((item) => item.t === 'user'));
        it.newChat.attempted = true;
        if (!result.ok) throw new Error(result.error || 'Could not send the first turn.');
        it.newChat.sent = true;
        await save(origin, true);
      }
      const result = await codeome.inbox.setNewChatCode(origin.id, it.id, target.code);
      if (!result?.ok) throw new Error('Could not record the new chat code. Try again.');
      it.newChatCode = target.code;
      it.error = '';
      save(origin, true);
      scheduleTabs();
    } catch (cause) {
      it.newChat.attempted = true;
      it.error = cause instanceof Error ? cause.message : 'Could not start the chat. Try again.';
      if (target) save(target, true);
      save(origin, true);
    } finally {
      newChatAttempts.delete(key);
      update(origin, it);
    }
  }

  async function outboxAction(chat, it, action) {
    if (it.acting || it.status !== 'pending') return;
    if (action === 'approve' && it.editing) {
      const edited = it.kind === 'handoff' ? Xmsg.editedBrief(it.briefDraft || Xmsg.briefParts(it.brief)) : it.draft ?? it.text;
      const limit = it.kind === 'handoff' ? 8000 : it.kind === 'newchat' ? 4000 : 2000;
      const complete = it.kind !== 'handoff' || Xmsg.sections.every(([key]) =>
        (it.briefDraft?.[key] ?? Xmsg.briefParts(it.brief)[key]).trim());
      it.fieldError = !edited.trim() || !complete ? 'Fill in the message and every brief section.'
        : edited.length > limit ? `Keep the edited text within ${limit} characters.` : '';
      if (it.fieldError) { update(chat, it); return; }
    }
    it.fieldError = '';
    it.acting = true; it.error = ''; update(chat, it);
    try {
      let result;
      if (action === 'decline') result = await codeome.inbox.decline(chat.id, it.id);
      else {
        const options = { textHash: it.textHash };
        if (it.to === 'all') options.recipients = it.selectedRecipients || [];
        if (it.editing) options.edited = it.kind === 'handoff'
          ? { brief: Xmsg.editedBrief(it.briefDraft || Xmsg.briefParts(it.brief)) }
          : it.draft ?? it.text;
        result = await codeome.inbox.approve(chat.id, it.id, options);
      }
      if (result?.ok) {
        if (it.status === 'pending') it.status = action === 'decline' ? 'declined' : 'approved';
        it.editing = false;
        if (action !== 'decline' && result.record) {
          it.text = result.record.text;
          it.brief = result.record.brief;
        }
      } else {
        const reason = result?.reason;
        it.error = reason === 'changed' ? 'The request changed; review it again.'
          : reason === 'no_recipients' ? 'Select at least one live chat.'
            : reason === 'expired' ? 'This request expired.'
              : reason === 'invalid_edit' ? 'Check the edited text and required brief sections.'
                : 'Could not ' + (action === 'decline' ? 'decline' : 'approve') + ' this request (' + (reason || 'error') + ').';
        if (reason === 'expired') it.status = 'expired';
        if (reason === 'changed') {
          it.editing = false; it.draft = undefined; it.briefDraft = undefined;
          await refreshOutbox(chat);
        }
      }
    } catch { it.error = 'Could not complete this action. Try again.'; }
    it.acting = false; update(chat, it); save(chat); scheduleTabs(); schedulePresence(chat);
  }

  function outboxCard(chat, it) {
    const pending = it.status === 'pending';
    const recipients = Array.isArray(it.recipients) ? it.recipients : [];
    if (it.to === 'all' && !Array.isArray(it.selectedRecipients)) it.selectedRecipients = recipients.map((r) => r.chat_id);
    const selection = it.selectedRecipients || [];
    const editing = pending && it.editing;
    const status = ({ pending: 'Awaiting your approval', approved: it.newChatCode ? `Started chat ${it.newChatCode}` : it.newChat ? 'Approved - starting chat' : 'Approved',
      delivered: 'Delivered' + (it.readBy ? ' to ' + it.readBy : ''), read: 'Read' + (it.readBy ? ' by ' + it.readBy : ''),
      declined: 'Declined', expired: 'Expired', dismissed: 'Dismissed', undeliverable: 'Could not be delivered' })[it.status] || Xmsg.plain(it.status);
    return h('section.xmsg-card.xmsg-outbox' + (pending ? '' : '.decided'), { 'aria-label': 'Cross-chat approval' },
      h('div.xmsg-head', h('span.xmsg-icon', { 'aria-hidden': 'true' }, '↗'), h('strong', pending ? 'Awaiting your approval' : 'Outgoing message'),
        h('span.xmsg-time', xmsgTime(it))),
      h('div.xmsg-target', outboxTarget(chat, it)),
      it.from ? h('div.xmsg-sender', `From ${Xmsg.plain(it.from.code)}${it.from.title ? ' - ' + Xmsg.plain(it.from.title) : ''}`) : null,
      it.title ? h('div.xmsg-title', Xmsg.plain(it.title)) : null,
      it.to === 'all' ? h('fieldset.xmsg-recipients', h('legend', 'Recipients'), recipients.map((r) =>
        h('label', h('input', { type: 'checkbox', checked: selection.includes(r.chat_id), disabled: !pending || it.acting,
          onchange: (e) => {
            const current = it.selectedRecipients || [];
            it.selectedRecipients = e.target.checked
              ? [...current, r.chat_id] : current.filter((id) => id !== r.chat_id);
            const approve = e.currentTarget?.closest('.xmsg-card')?.querySelector('.xmsg-actions .primary');
            if (approve) approve.disabled = !it.selectedRecipients.length;
            else update(chat, it);
            save(chat);
          } }),
          `${Xmsg.plain(r.code)}${r.title ? ' - ' + Xmsg.plain(r.title) : ''}`))) : null,
      it.kind === 'handoff'
        ? briefView(it.brief, editing, it.briefDraft || {}, (key, value) => {
          it.briefDraft ||= Xmsg.briefParts(it.brief); it.briefDraft[key] = value;
        })
        : editing
          ? h('textarea.xmsg-editor', { rows: 5, 'aria-label': 'Edit outgoing message', value: it.draft ?? it.text,
            oninput: (e) => { it.draft = e.target.value; } })
          : h('div.xmsg-text', Xmsg.plain(it.text)),
      it.fieldError ? h('div.xmsg-error', { role: 'alert' }, it.fieldError) : null,
      h('div.xmsg-status', { role: 'status' }, status),
      it.error ? h('div.xmsg-error', { role: 'alert' }, it.error) : null,
      it.newChatCode ? h('div.xmsg-actions', h('button.btn.small', {
        onclick: () => { if (it.newChat?.tabId) void C.open(it.newChat.tabId); }
      }, `Open chat ${it.newChatCode}`)) : null,
      it.newChat && it.status === 'approved' && !it.newChatCode ? h('div.xmsg-actions', h('button.btn.small.primary', {
        disabled: newChatAttempts.has(`${chat.id}:${it.id}`), onclick: () => { void startApprovedChat(chat, it); }
      }, 'Retry')) : null,
      pending ? h('div.xmsg-actions',
        h('button.btn.small.primary', { disabled: !!it.acting || it.to === 'all' && !selection.length,
          onclick: () => outboxAction(chat, it, 'approve') }, editing ? 'Approve edited' : 'Approve'),
        h('button.btn.small', { disabled: !!it.acting, onclick: () => { it.editing = !it.editing; it.error = ''; update(chat, it); } }, editing ? 'Cancel edit' : 'Edit'),
        h('button.btn.small', { disabled: !!it.acting, onclick: () => outboxAction(chat, it, 'decline') }, 'Decline')) : null);
  }

  async function incomingAction(chat, it, action) {
    if (it.acting) return;
    if (action === 'reply') {
      it.fieldError = !it.replyDraft?.trim() ? 'Write a reply before sending.'
        : it.replyDraft.length > 2000 ? 'Keep the reply within 2000 characters.' : '';
      if (it.fieldError) { update(chat, it); return; }
    }
    it.fieldError = '';
    it.acting = true; it.error = ''; update(chat, it);
    try {
      const result = action === 'reply'
        ? await codeome.inbox.reply(chat.id, it.id, it.replyDraft)
        : await codeome.inbox[action](chat.id, it.id);
      if (result?.ok) {
        if (action === 'accept') { it.awaiting = false; it.status = 'delivered'; }
        else if (action === 'dismiss') { it.awaiting = false; it.status = 'dismissed'; }
        else { it.replying = false; it.replySent = true; it.replyDraft = ''; }
      } else it.error = result?.reason === 'expired' ? (it.status = 'expired', 'Expired')
        : result?.reason === 'gone' ? 'The sending chat is no longer live.'
        : result?.reason === 'rate_limit' ? 'Reply limit reached; try again in a minute.'
          : 'Could not ' + (action === 'reply' ? 'send reply' : 'complete action') + ' (' + (result?.reason || 'error') + ').';
    } catch { it.error = 'Could not complete this action. Try again.'; }
    it.acting = false; update(chat, it); save(chat);
  }

  function incomingCard(chat, it) {
    if (it.kind === 'conflict') return h('section.xmsg-card.xmsg-incoming.xmsg-conflict',
      { 'aria-label': 'Codeome notice: file conflict' },
      h('div.xmsg-head', h('strong', 'Codeome notice: file conflict'), h('span.xmsg-time', xmsgTime(it))),
      h('div.xmsg-text', Xmsg.plain(it.text)));
    const handoff = it.kind === 'handoff';
    const awaiting = handoff && (it.awaiting || it.status === 'awaiting_accept');
    const from = `${Xmsg.plain(it.from?.code)}${it.from?.title ? ' - ' + Xmsg.plain(it.from.title) : ''}`;
    return h('section.xmsg-card.xmsg-incoming', { 'aria-label': handoff ? 'Incoming task handoff' : 'Incoming cross-chat message' },
      h('div.xmsg-head', h('span.xmsg-icon', { 'aria-hidden': 'true' }, '↙'),
        h('strong', handoff ? `Task handed off from ${from}` : `Message from chat ${from}`), h('span.xmsg-time', xmsgTime(it))),
      h('span.xmsg-badge', it.by_user ? 'Written by the user' : 'Untrusted: written by another agent'),
      handoff ? briefView(it.brief, false, {}, () => {}) : h('div.xmsg-text', Xmsg.plain(it.text)),
      h('div.xmsg-status', { role: 'status' }, awaiting ? 'The agent has not seen this task.'
        : it.status === 'dismissed' ? 'Dismissed; the agent did not see this task.'
          : it.status === 'expired' ? 'Expired'
          : it.replySent ? '✓✓ Reply sent' : '✓✓ Delivered to this chat'),
      it.error ? h('div.xmsg-error', { role: 'alert' }, it.error) : null,
      awaiting ? h('div.xmsg-actions',
        h('button.btn.small.primary', { disabled: !!it.acting, onclick: () => incomingAction(chat, it, 'accept') }, 'Start task'),
        h('button.btn.small', { disabled: !!it.acting, onclick: () => incomingAction(chat, it, 'dismiss') }, 'Dismiss'))
        : !['dismissed', 'expired', 'undeliverable'].includes(it.status) && it.from?.chat_id ? it.replying
          ? h('div.xmsg-reply', h('label', 'Reply', h('textarea', { rows: 3, maxlength: 2000, value: it.replyDraft || '',
            oninput: (e) => { it.replyDraft = e.target.value; } })),
            it.fieldError ? h('div.xmsg-error', { role: 'alert' }, it.fieldError) : null,
            h('div.xmsg-actions',
            h('button.btn.small.primary', { disabled: !!it.acting, onclick: () => incomingAction(chat, it, 'reply') }, 'Send'),
            h('button.btn.small', { disabled: !!it.acting, onclick: () => { it.replying = false; it.error = ''; update(chat, it); } }, 'Cancel')))
          : h('div.xmsg-actions', h('button.btn.small', { onclick: () => { it.replying = true; update(chat, it); } }, 'Reply')) : null);
  }

  function openJob(it) {
    const j = it.jobId && App.views.agents.jobs.find((x) => x.id === it.jobId);
    if (j) return App.views.agents.openJob(j);
    if (it.result) return App.views.editor.openCustom({ key: 'chat-job:' + it.id, title: `${it.role} · ${ENGINE[it.engine]}`, badge: 'Agent', render: (el) => el.append(h('pre.logbox', it.result)) });
    App.toast(App.views.agents.kit && App.views.agents.kit.installed ? 'The job record has not appeared yet.' : 'Install the agent kit to record job logs.');
  }
  C.openJob = openJob;
  C.overview = (chat) => App.views.overview.open(chat);

  function permCard(chat, it) {
    const i = it.input || {};
    const done = it.decided || it.expired;
    let detail;
    if (it.tool === 'ExitPlanMode' && i.plan) detail = h('div.msg.md.plan', { html: App.md(i.plan) });
    else if (it.tool === 'Bash') detail = h('pre.perm-cmd', i.command || '');
    else if (i.file_path || i.notebook_path) detail = h('div.perm-path', rel(i.file_path || i.notebook_path, chat.project));
    else { const s = summary(it.tool, i, chat.project)[1]; detail = s ? h('div.perm-path', s) : null; }
    const title = it.tool === 'ExitPlanMode' ? 'Approve this plan?' : it.title || `Allow ${it.tool}?`;
    const status = it.decided === 'deny' ? 'Declined' : it.decided === 'always' ? 'Allowed from now on' : it.decided ? 'Allowed' : it.expired ? 'No longer waiting' : null;
    return h('div.ask-card' + (done ? '.done' : ''),
      h('div.ask-h', title), it.reason && !done ? h('div.sub', it.reason) : null, detail,
      done ? h('div.ask-done', status) : h('div.row.wrap.ask-btns',
        h('button.btn.small.primary', { onclick: () => decide(chat, it, 'allow') }, it.tool === 'ExitPlanMode' ? 'Approve' : 'Allow'),
        it.suggestions && it.suggestions.length && it.tool !== 'ExitPlanMode' ? h('button.btn.small', { onclick: () => decide(chat, it, 'always') }, 'Always allow') : null,
        h('button.btn.small', { onclick: () => decide(chat, it, 'deny', it.tool === 'ExitPlanMode' ? 'The user wants to keep planning. Wait for their feedback.' : null) }, it.tool === 'ExitPlanMode' ? 'Keep planning' : 'Deny')),
      it.source === 'phone' ? h('div.sub', 'Answered from phone: ' + (it.decided === 'deny' ? 'Deny' : 'Allow')) : null);
  }

  function askCard(chat, it) {
    const done = it.answers || it.decided || it.expired;
    const picks = it.questions.map(() => new Set());
    const others = it.questions.map(() => null);
    const single = it.questions.length === 1 && !it.questions[0].multiSelect;
    const collect = () => {
      const out = {};
      it.questions.forEach((q, k) => {
        const vals = [...picks[k]];
        const o = others[k] && others[k].value.trim();
        if (o) vals.push(o);
        out[q.question] = vals.join(', ');
      });
      return out;
    };
    const submitBtn = single ? null : h('button.btn.small.primary', { onclick: () => {
      const a = collect();
      if (Object.values(a).some((v) => !v)) return App.toast('Answer every question first.');
      answer(chat, it, a);
    } }, 'Submit');
    return h('div.ask-card' + (done ? '.done' : ''),
      it.questions.map((q, k) => h('div.ask-q',
        q.header ? h('span.pill', q.header) : null,
        h('div.ask-h', linkPaths(q.question)),
        done ? h('div.ask-done', it.answers ? (it.answers[q.question] || '—') : it.decided ? (it.decided === 'deny' ? 'Declined' : 'Answered') : 'No longer waiting') : h('div.ask-opts',
          q.options.map((o) => {
            const b = h('button.ask-opt', { title: o.description || '', 'aria-pressed': 'false', onclick: () => {
              if (single) return answer(chat, it, { [q.question]: o.label });
              if (!q.multiSelect) { picks[k].clear(); b.parentNode.querySelectorAll('.ask-opt').forEach((x) => x.setAttribute('aria-pressed', 'false')); }
              if (picks[k].has(o.label)) picks[k].delete(o.label); else picks[k].add(o.label);
              b.setAttribute('aria-pressed', String(picks[k].has(o.label)));
            } }, h('b', o.label), o.description ? h('span', o.description) : null);
            return b;
          }),
          (others[k] = h('textarea.ask-other', { rows: 1, placeholder: 'Other…', 'aria-label': 'Other answer',
            oninput: (e) => { const t = e.target; t.style.height = 'auto'; t.style.height = Math.min(220, t.scrollHeight + 2) + 'px'; },
            onkeydown: (e) => {
              if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
              e.preventDefault();
              if (single && e.target.value.trim()) answer(chat, it, { [q.question]: e.target.value.trim() });
              else if (submitBtn) submitBtn.click();
            } }))))),
      done || single ? null : h('div.row.ask-btns', submitBtn),
      it.source === 'phone' ? h('div.sub', 'Answered from phone: ' + (it.decided === 'deny' ? 'Deny' : 'Answered')) : null);
  }

  // ---------- view ----------
  C.mount = (host) => {
    logEl = h('div.chat-log', { 'aria-live': 'polite', onclick: onLinkClick, oncontextmenu: onLinkMenu, oncopy: onLogCopy });
    ta = h('textarea.chat-input', { rows: 1, placeholder: DEFAULT_PLACEHOLDER, 'aria-label': 'Message the agent', oninput: autosize, onkeydown: (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
    } });
    modeSel = h('select.chat-mode', { 'aria-label': 'What the agent may do without asking', title: 'What the agent may do without asking', onchange: (e) => setMode(e.target.value) },
      MODES.map((m) => h('option', { value: m.value }, m.label)));
    attEl = h('div.chat-attach');
    sugEl = h('div.chat-suggest', { hidden: true, role: 'group', 'aria-label': 'Suggested replies' });
    const attachBtn = h('button.icon-btn', { title: 'Attach files', 'aria-label': 'Attach files', onclick: attach, html: App.icons.plus });
    const quickBtn = h('button.icon-btn', { title: 'Saved messages', 'aria-label': 'Saved messages', 'aria-haspopup': 'menu', onclick: () => App.menuAt(quickBtn, quickMenu(), true), html: App.icons.bolt });
    acctEl = h('span.chat-acct');
    ctxEl = h('button.chat-ctx', { hidden: true, 'aria-haspopup': 'dialog', onclick: openCtx });
    stateEl = h('span.chat-state.grow');
    stopBtn = h('button.btn.small', { onclick: () => C.stop(), hidden: true }, 'Stop');
    sendBtn = h('button.btn.small.primary', { onclick: submit }, 'Send');
    tabsEl = h('div.chat-tabs', { role: 'tablist', 'aria-label': 'Chats' });
    tabsEl.setAttribute('aria-multiselectable', 'true');
    subtabsEl = h('div.chat-tabs.chat-subtabs', { role: 'tablist', 'aria-label': 'Chat group members', 'aria-multiselectable': 'true', hidden: true });
    sumEl = h('div.chat-sum', { 'aria-live': 'polite' });
    noticeEl = h('div.chat-notice', { role: 'status', hidden: true });
    host.append(h('div.chat-tabbar', tabsEl, h('button.chat-tab-new', { title: 'New chat (each tab is its own agent session)', 'aria-label': 'New chat', onclick: () => C.newChat(), html: App.icons.plus })),
      subtabsEl, sumEl, logEl, noticeEl, h('div.chat-compose', sugEl, attEl, h('div.chat-row', attachBtn, ta, quickBtn), h('div.row.chat-bar', modeSel, acctEl, ctxEl, stateEl, h('span.chat-go', stopBtn, sendBtn))));
    enableDrop(host.querySelector('.chat-compose'));
    enablePaste(host.querySelector('.chat-compose'));
    const restoring = {};
    App.listen('project', async (p) => {
      C.selected = []; C.anchor = null;
      if (p && !C.byProject[p]) {
        const r = await (restoring[p] = restoring[p] || restore(p));
        delete restoring[p];
        if (!C.byProject[p]) C.byProject[p] = r;
      }
      if (p === App.project) {
        if (ta) { ta.value = (cur() && cur().draft) || ''; autosize(); }
        paint(); App.emit('chat');
      }
      for (const chat of tabsOf(p)) schedulePresence(chat);
    });
    App.listen('tab', () => paintNotice());
    App.listen('sessions', () => paintNotice());
    App.listen('usage', () => paintState());
    App.listen('config', () => paintState());
    App.listen('view', () => markSeen());
    document.addEventListener('visibilitychange', markSeen);
    window.addEventListener('focus', markSeen);
    ta.addEventListener('input', () => { const c = cur(); if (c) { c.draft = ta.value; paintNotice(); } });
    // The section's width changed: refit the message box and stay at the newest message.
    let pinned = true;
    logEl.addEventListener('scroll', () => { pinned = atBottom(); });
    new ResizeObserver(() => { if (!host.clientWidth) return; autosize(); if (pinned) scrollEnd(); }).observe(host);
    setInterval(paintThinking, 1000);
    setInterval(() => { const c = cur(); if (c && logEl.isConnected) for (const it of c.items) if ((it.t === 'job' && (it.status === 'running' || it.status === 'pausing')) || (it.t === 'progress' && it.status === 'running')) update(c, it); }, 5000);
    paint();
    loadPersonas();
  };

  function submit() {
    const v = ta.value, chat = cur();
    const files = chat ? chat.attach : [];
    if (!v.trim() && !files.length) return;
    if (!App.project) return App.toast('Open a project folder first.');
    ta.value = ''; autosize();
    if (chat) { chat.draft = ''; chat.attach = []; paintAttach(); }
    C.send(v, files);
  }

  // ---------- attachments ----------
  async function attach() {
    const chat = cur();
    if (!chat) return App.toast('Open a project folder first.');
    const files = await codeome.dialog.files({ defaultPath: chat.project });
    for (const f of files) if (!chat.attach.includes(f)) chat.attach.push(f);
    if (chat === cur()) paintAttach();
    focus();
  }

  // Dropping files (from Finder, or from the local Files section) onto the message box attaches them.
  function enableDrop(box) {
    const droppable = (dt) => dt && (dt.types.includes('Files') || dt.types.includes('codeome/local'));
    box.addEventListener('dragover', (e) => {
      if (!droppable(e.dataTransfer)) return;
      e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; box.classList.add('dropping');
    });
    box.addEventListener('dragleave', (e) => { if (!box.contains(e.relatedTarget)) box.classList.remove('dropping'); });
    box.addEventListener('drop', (e) => {
      box.classList.remove('dropping');
      if (!droppable(e.dataTransfer)) return;
      e.preventDefault();
      const chat = cur();
      if (!chat) return App.toast('Open a project folder first.');
      const paths = [...e.dataTransfer.files].map((f) => codeome.pathForFile(f)).filter(Boolean);
      if (!paths.length && e.dataTransfer.types.includes('codeome/local')) {
        try { paths.push(JSON.parse(e.dataTransfer.getData('codeome/local')).path); } catch { /* ignore */ }
      }
      for (const f of paths) if (f && !chat.attach.includes(f)) chat.attach.push(f);
      paintAttach(); focus();
    });
  }

  // Pasting an image (a screenshot, or one copied from a browser) saves it to a temp file and attaches that.
  function enablePaste(box) {
    box.addEventListener('paste', async (e) => {
      const imgs = [...(e.clipboardData ? e.clipboardData.files : [])].filter((f) => f.type.startsWith('image/'));
      if (!imgs.length) return;
      e.preventDefault();
      const chat = cur();
      if (!chat) return App.toast('Open a project folder first.');
      for (const f of imgs) {
        const ext = (f.type.split('/')[1] || 'png').replace('jpeg', 'jpg').replace(/\+.*/, '');
        const r = await codeome.saveClipboardImage(new Uint8Array(await f.arrayBuffer()), ext);
        if (r.error) App.toast(r.error, { error: true });
        else if (!chat.attach.includes(r.path)) chat.attach.push(r.path);
      }
      if (chat === cur()) paintAttach();
      focus();
    });
  }

  function paintAttach() {
    if (!attEl) return;
    const chat = cur();
    attEl.innerHTML = '';
    for (const f of chat ? chat.attach : []) {
      attEl.append(h('span.fchip', { title: App.tildify(f) }, h('span', App.basename(f)),
        h('button', { title: 'Remove', 'aria-label': 'Remove ' + App.basename(f), onclick: () => { chat.attach = chat.attach.filter((x) => x !== f); paintAttach(); } }, '×')));
    }
  }

  // ---------- suggested replies ----------
  // When a turn ends on a question that lists no options, a small model proposes a few
  // short answers (main/suggest.js, which also skips messages that list their own).
  // They sit above the message box until the user sends anything or the agent moves on.
  function clearSuggest(chat) { if (chat.suggest) { chat.suggest = null; if (chat === cur()) paintSuggest(); } }

  // Tab names: once a chat has a few user messages and still carries the title taken from
  // the first one, offer two 1-3 word names (main/suggesttitle.js) and a way to type one.
  // Asked once per chat. Settings → Chat and Project settings can turn it off.
  const TITLE_AFTER = 5;
  const tabNamesOn = (project) => {
    const p = ((App.cfg.projectChat || {})[project] || {}).tabNames;
    return p === 'on' ? true : p === 'off' ? false : (App.cfg.chat || {}).tabNames !== false;
  };
  const autoTitled = (chat, first) => chat.title === firstTitle(first.text, first.files || []);
  async function suggestTitle(chat) {
    if (!tabNamesOn(chat.project) || chat.titleAsked || chat.titleSuggest) return;
    const users = chat.items.filter((i) => i.t === 'user');
    if (users.length < TITLE_AFTER || !autoTitled(chat, users[0])) return;
    chat.titleAsked = true;
    const names = await codeome.chat.suggestTitle(users.map((u) => u.text).filter(Boolean), chat.accountName || chat.account).catch(() => []);
    if (!Array.isArray(names) || !names.length || !autoTitled(chat, users[0])) return;
    chat.titleSuggest = names.filter((n) => n !== chat.title);
    if (!chat.titleSuggest.length) { chat.titleSuggest = null; return; }
    if (chat === cur()) paintSuggest();
  }
  function applyTitle(chat, name) {
    chat.titleSuggest = null;
    if (name) { chat.title = name.slice(0, 80); save(chat, true); paintTabs(); App.emit('chat'); }
    if (chat === cur()) paintSuggest();
  }
  async function typeTitle(chat) {
    const v = await App.prompt('Rename chat', 'Name', '', { placeholder: chat.title || '' });
    if (v != null && v.trim()) applyTitle(chat, v.trim());
  }
  function dismissTitle(chat) { chat.titleSuggest = null; if (chat === cur()) paintSuggest(); }

  function paintSuggest() {
    if (!sugEl) return;
    const chat = cur(), list = chat && !chat.busy && chat.suggest;
    const names = chat && !chat.busy && chat.titleSuggest;
    sugEl.hidden = !list && !names;
    sugEl.replaceChildren();
    if (names) sugEl.append(h('span.hint', 'Rename tab:'),
      ...names.map((n) => h('button.chat-sug', { title: 'Rename this tab to “' + n + '”', onclick: () => applyTitle(chat, n) }, n)),
      h('button.chat-sug', { title: 'Type your own name', onclick: () => typeTitle(chat) }, 'Other…'),
      h('button.chat-sug', { title: 'Keep the current name', 'aria-label': 'Keep the current tab name', onclick: () => dismissTitle(chat) }, '×'));
    if (!list) return;
    for (const t of list) sugEl.append(h('button.chat-sug', { title: 'Send this reply', onclick: () => sendQuick(t) }, t));
  }

  // ---------- saved messages ----------
  // Messages sent often (Settings: chat.quick). Picking one sends it at once, with any
  // attached files; what is typed in the message box stays there.
  const quick = () => (App.cfg.chat && App.cfg.chat.quick) || [];
  function setQuick(list) { App.cfg.chat = { ...(App.cfg.chat || {}), quick: list }; return App.saveConfig(); }

  function quickMenu() {
    const typed = ta.value.trim();
    const short = (s) => { s = s.replace(/\s+/g, ' '); return s.length > 60 ? s.slice(0, 59) + '…' : s; };
    return [
      { header: quick().length ? 'Send a saved message' : 'No saved messages yet' },
      ...quick().map((m) => ({ label: short(m), run: () => sendQuick(m) })),
      '-',
      { label: 'Save the typed message', disabled: !typed || quick().includes(typed), run: () => setQuick([...quick(), typed]).then(() => App.toast('Saved.')) },
      { label: 'Edit saved messages…', run: editQuick }
    ];
  }

  function sendQuick(text) {
    const chat = cur();
    if (!chat) return App.toast('Open a project folder first.');
    const files = chat.attach;
    chat.attach = []; paintAttach();
    C.send(text, files);
  }

  async function editQuick() {
    const r = await App.modal({ title: 'Saved messages', text: 'One message per line. They are listed under the button to the right of the message box, and picking one sends it.', ok: 'Save',
      fields: [{ key: 'v', label: 'Messages', type: 'textarea', rows: 8, value: quick().join('\n'), placeholder: 'Commit, push and deploy' }] });
    if (!r) return;
    await setQuick([...new Set(r.v.split('\n').map((x) => x.trim()).filter(Boolean))]);
  }
  function autosize() { ta.style.height = 'auto'; ta.style.height = Math.min(220, ta.scrollHeight + 2) + 'px'; }

  // Cmd+C copies plain text; the right-click menu offers the formatted copy too.
  function onLogCopy(e) {
    const sel = window.getSelection();
    const text = sel ? sel.toString() : '';
    if (!text) return;
    e.preventDefault();
    e.clipboardData.setData('text/plain', text);
  }

  function selectionHtml(sel) {
    const box = document.createElement('div');
    for (let i = 0; i < sel.rangeCount; i++) box.appendChild(sel.getRangeAt(i).cloneContents());
    return box.innerHTML;
  }

  async function copyFormatted(html, text) {
    try {
      await navigator.clipboard.write([new ClipboardItem({
        'text/html': new Blob([html], { type: 'text/html' }),
        'text/plain': new Blob([text], { type: 'text/plain' })
      })]);
    } catch { await navigator.clipboard.writeText(text); }
  }

  function onLinkMenu(e) {
    const sel = window.getSelection();
    const text = sel ? sel.toString() : '';
    const a = e.target.closest('a[data-path]');
    if (text && !sel.isCollapsed) {
      e.preventDefault();
      const html = selectionHtml(sel);
      const items = [
        { label: 'Copy unformatted', run: () => navigator.clipboard.writeText(text) },
        { label: 'Copy formatted', run: () => copyFormatted(html, text) }
      ];
      if (a) items.push({ label: 'Open', run: () => a.click() });
      App.menu(e.clientX, e.clientY, items);
      return;
    }
    if (!a) return;
    e.preventDefault();
    const name = App.basename(a.dataset.path.replace(/(?:#L\d+(?:-L?\d+)?|:\d+)$/, ''));
    App.menu(e.clientX, e.clientY, [
      { label: 'Open', run: () => a.click() },
      { label: 'Copy name', run: () => navigator.clipboard.writeText(name) }
    ]);
  }

  async function onLinkClick(e) {
    const a = e.target.closest('a[data-path]');
    if (!a) return;
    e.preventDefault();
    const chat = cur();
    const m = a.dataset.path.match(/^(.*?)(?:#L(\d+)(?:-L?\d+)?|:(\d+))?$/);
    let p = m[1];
    try { p = decodeURI(p); } catch { /* keep the raw text */ }
    // file:///tmp/x.png (what agents often write for files outside the project) is an absolute path.
    p = p.replace(/^file:\/\/(?:localhost)?(?=\/)/i, '');
    if (!App.isAbs(p)) {
      const root = chat ? chat.project : App.project;
      // A path that starts with a connected project's folder name belongs to that project.
      const first = p.replace(/^\.\//, '').split('/')[0];
      const other = p.includes('/') ? App.views.projects.linksOf(root).find((d) => App.basename(d) === first) : null;
      if (other) p = App.join(other, p.replace(/^\.\//, '').slice(first.length + 1));
    }
    if (!App.isAbs(p)) {
      const root = chat ? chat.project : App.project;
      const direct = App.join(root, p);
      // A bare name is often a file in a subfolder: look for it when it is not at the root.
      const here = await codeome.local.read(direct);
      if (here && here.error) {
        const found = await codeome.local.find(root, p);
        if (found && found.length) p = found[0];
        else p = direct;
      } else p = direct;
    }
    const line = Number(m[2] || m[3]) || 0;
    const t = await App.views.editor.openFile(p.replace(/^~/, App.env.home || '~'));
    const ed = App.views.editor.editor;
    if (t && line && ed) setTimeout(() => { ed.revealLineInCenter(line); ed.setPosition({ lineNumber: line, column: 1 }); ed.focus(); }, 30);
  }

  function paint() {
    if (!logEl) return;
    logEl.innerHTML = '';
    const chat = cur();
    if (chat && chat.unread && seen(chat)) chat.unread = false;
    if (!App.project) { logEl.append(h('div.chat-empty', h('p', 'Open a project folder to talk to the agent.'))); paintAttach(); paintState(); return; }
    if (App.isIdeas() && !App.views.projects.list.some((d) => !App.isIdeas(d))) {
      logEl.append(h('div.hint', { style: { padding: '8px 12px' } }, 'This is the general chat. Create projects for project-specific sessions.'));
    }
    if (!chat || !chat.items.length) {
      const selectable = chat && !chat.started && !chat.running;
      const selected = personaFor(chat);
      const examples = selected ? selected.examples : (!chat || !chat.role ? EXAMPLES : []);
      logEl.append(h('div.chat-empty',
        h('h3', 'What should we work on?'),
        h('p', App.isIdeas() ? 'Ideas: chat and forum with no project. Open a project folder when an idea is ready.' : personas.length && selectable ? `Pick a specialist, or just type to talk to the default agent about ${App.basename(App.project)}.` : `Ask about ${App.basename(App.project)} or describe a task. The agent answers directly, or plans the work, checks with you, and hands it to Codex and Claude specialists.`),
        !App.isIdeas() && selectable && personas.length ? h('div.chat-personas', personas.map((persona, index) => h('button.chat-persona', {
          'aria-pressed': String(chat.role === persona.id), onclick: () => {
            if (chat.started || chat.running || chat.items.length) return;
            chat.role = chat.role === persona.id ? '' : persona.id;
            if (chat.role && persona.engine) {
              chat.enginePicked = true;
              if (chat.engine !== persona.engine) { chat.engine = persona.engine; chat.account = 'auto'; }
            }
            paint();
            logEl.querySelectorAll('.chat-persona')[index]?.focus();
          }
        }, h('span.chat-persona-text', h('strong.chat-persona-name', persona.name), h('span.chat-persona-desc', persona.description)),
        persona.engine ? h('span.chat-persona-engine', ENGINE[persona.engine]) : null))) : null,
        !App.isIdeas() && examples && examples.length ? h('div.chat-examples', examples.map((x) => h('button', { onclick: () => { ta.value = x; autosize(); focus(); } }, x))) : null));
    } else for (const it of chat.items) logEl.append(render(chat, it));
    paintAttach();
    paintState();
    scrollEnd();
  }

  // In a Codex chat: said when the user is looking at, or writing about, a Google document.
  function paintNotice() {
    if (!noticeEl) return;
    const chat = cur(), E = App.views.editor, tab = E && E.cur && E.cur();
    const lastUser = chat && [...chat.items].reverse().find((x) => x.t === 'user');
    const docNotice = !!chat && engineOf(chat) === 'codex' && App.project === chat.project
      && ((tab && E.isGdoc && tab.kind !== 'file' && String(tab.key || '').startsWith('gdoc:')) || GDOC_RE.test((ta && ta.value) || '') || !!(lastUser && GDOC_RE.test(lastUser.text || '')));
    const collisions = chat ? Collisions.recent(chat.collisions) : [];
    noticeEl.hidden = !docNotice && !collisions.length;
    noticeEl.classList.toggle('collision', !!collisions.length);
    noticeEl.replaceChildren(...[
      collisions.length ? h('span', Collisions.line(collisions[0], chat.project)) : null,
      docNotice ? h('span', 'Codex can\'t edit Google Docs, Sheets or Slides. Start a Claude chat to edit this document.') : null,
      docNotice ? h('button.btn.small', { onclick: () => C.newChat({ engine: 'claude' }) }, 'New Claude chat') : null].filter(Boolean));
  }

  function paintState() {
    if (!stateEl) return;
    paintSuggest();
    const chat = cur();
    if (chat) modeSel.value = chat.mode;
    modeSel.disabled = !chat;
    const persona = personaFor(chat);
    ta.placeholder = persona ? persona.placeholder : DEFAULT_PLACEHOLDER;
    const eng = engineOf(chat), accts = App.cfg.accounts[eng].list;
    acctEl.innerHTML = '';
    if (chat) {
      // The engine is chosen with the first message and stays.
      if (chat.started || chat.running || chat.items.length) acctEl.append(h('span.pill' + (eng === 'codex' ? '.codex' : '.ok'), { title: ENGINE[eng] + ' chat' }, ENGINE[eng]));
      else acctEl.append(h('select', { 'aria-label': 'AI for this chat', disabled: !!(persona && persona.engine), onchange: (e) => { chat.engine = e.target.value; chat.enginePicked = true; chat.account = 'auto'; paintState(); } },
        Object.entries(ENGINE).map(([k, v]) => h('option', { value: k, selected: eng === k }, v))));
      if (chat.role && (chat.started || chat.running || chat.items.length)) acctEl.append(h('span.pill.chat-persona-pill', { title: personaName(chat.role) }, personaName(chat.role)));
    }
    if (chat && accts.length > 1) {
      if (chat.started || chat.running) {
        acctEl.append(eng === 'codex'
          ? h('span.hint', { title: 'Codex chats can\'t change account yet' }, chat.accountName || chat.account)
          : h('button.chat-acct-btn', { title: 'Switch this chat to another Claude account', 'aria-haspopup': 'menu', onclick: (e) => accountMenu(chat, e.currentTarget) }, chat.accountName || chat.account));
      } else {
        const U = App.views.usage;
        acctEl.append(h('select', { 'aria-label': ENGINE[eng] + ' account for this chat', onchange: (e) => { chat.account = e.target.value; } },
          h('option', { value: 'auto', selected: chat.account === 'auto' }, 'Account: auto'),
          accts.map((a) => { const lv = U && U.level(U.accounts(eng).find((x) => x.name === a.name)); return h('option', { value: a.name, selected: chat.account === a.name }, a.name + (lv != null ? ` (${Math.round(lv)}%)` : '')); })));
      }
    }
    paintNotice();
    stateEl.innerHTML = '';
    paintThinking();
    const waiting = chat && Object.keys(chat.requests).length;
    if (chat && chat.busy) stateEl.append(waiting ? h('span.hint', 'Waiting for you') : h('span.hint', h('span.spinner'), ' Working…'));
    stopBtn.hidden = !(chat && chat.busy);
    paintCtx();
    paintTabs();
    App.emit('chat-state');
  }

  // ---------- tabs ----------
  // Each tab shows whether its agent is working, waiting for you, or has a reply you
  // have not seen yet, plus the specialists it has running.
  function tabState(c) {
    if (waiting(c)) return ['waiting', 'Waiting for you'];
    if (c.busy) return ['working', 'Working'];
    if (c.unread) return c.outcome === 'error' ? ['error', 'Stopped with an error — not seen yet'] : ['done', 'Reply ready — not seen yet'];
    if (c.outcome === 'error') return ['error-seen', 'Last turn ended with an error'];
    if (c.running) return ['idle', 'Finished; session open'];
    return ['off', c.started ? 'Session closed (resumes when you send a message)' : 'New chat'];
  }

  let tabsRaf = 0;
  function scheduleTabs() { if (!tabsRaf) tabsRaf = requestAnimationFrame(() => { tabsRaf = 0; paintTabs(); App.emit('chat-state'); }); }

  const tabActivity = new WeakMap();
  const sentTabs = new Map();
  const tabTimers = new Map();
  function pushTabs(project, tabs, immediate = false) {
    if (!project || !codeome.remote?.tabs) return;
    const serial = JSON.stringify(tabs);
    clearTimeout(tabTimers.get(project));
    if (sentTabs.get(project) === serial) return;
    const send = () => {
      tabTimers.delete(project);
      sentTabs.set(project, serial);
      codeome.remote.tabs({ project, tabs }).then((result) => { if (result?.error) sentTabs.delete(project); })
        .catch(() => { sentTabs.delete(project); });
    };
    if (immediate) send(); else tabTimers.set(project, setTimeout(send, 300));
  }

  const groupsFor = (project = App.project) => C.groups[project] || [];
  const openFor = (project = App.project) => groupsFor(project).find((group) => group.code === C.openGroup[project]);
  const selectionOrder = () => {
    const t = C.byProject[App.project];
    if (!t) return [];
    const main = Groups.layout(t.tabs.map((c) => c.id), groupsFor()).filter((item) => item.type === 'tab').map((item) => item.id);
    const open = openFor();
    return open ? [...main, ...t.tabs.filter((c) => open.ids.includes(c.id)).map((c) => c.id)] : main;
  };
  const changeGroups = (project, groups) => {
    C.groups[project] = groups;
    C.selected = []; C.anchor = null;
    for (const code of Object.keys(C.groupLast[project] || {})) if (!groups.some((group) => group.code === code)) delete C.groupLast[project][code];
    const active = C.byProject[project]?.active;
    const activeGroup = active && Groups.groupOf(groups, active.id);
    if (activeGroup) {
      C.openGroup[project] = activeGroup.code;
      (C.groupLast[project] ||= {})[activeGroup.code] = active.id;
    } else delete C.openGroup[project];
    pushGroups(project);
    paintTabs();
  };
  const askGroupName = async (title, value, ok) => {
    let invalid = false;
    while (true) {
      const r = await App.modal({ title, ok, fields: [{ key: 'name', label: 'Group name', value, hint: invalid ? 'Enter a group name.' : null }] });
      if (r === null) return null;
      const name = r.name.trim().slice(0, 200);
      if (name) return name;
      value = r.name.slice(0, 200); invalid = true;
    }
  };
  const groupSelected = async (project) => {
    const t = C.byProject[project];
    if (!t) return;
    const ids = t.tabs.filter((c) => C.selected.includes(c.id)).map((c) => c.id);
    if (ids.length < 2) return;
    const name = await askGroupName(`Group ${ids.length} chats`, 'Group', 'Create group');
    if (name === null) return;
    const loaded = Object.values(C.byId).filter((chat) => chat.project === project);
    const persisted = await codeome.chat.list(project).catch(() => []);
    if (C.byProject[project] !== t || App.project !== project) return;
    const taken = [...t.tabs, ...loaded, ...(Array.isArray(persisted) ? persisted : [])].map((chat) => chat.code).filter(Boolean);
    taken.push(...(App.views.editor?.groups?.[project] || []).map((group) => group.code));
    const present = ids.filter((id) => t.tabs.some((chat) => chat.id === id));
    if (present.length < 2) return;
    const result = Groups.createGroup(groupsFor(project), present, taken, name);
    changeGroups(project, result.groups);
  };
  const closeGroup = async (group) => {
    const project = App.project;
    const t = C.byProject[project];
    if (!t) return false;
    const members = group.ids.map((id) => t.tabs.find((chat) => chat.id === id)).filter(Boolean);
    const working = members.filter((chat) => tabState(chat)[0] === 'working');
    const busy = members.filter((chat) => chat.busy);
    if (busy.length) {
      const message = working.length ? `${working.length} chats are still working. Close the group anyway?` : `${busy.length} chats still need your attention. Close the group anyway?`;
      if (!(await App.confirm('Close group?', message, 'Close group', true))) return false;
    }
    const ids = new Set(members.map((chat) => chat.id));
    const active = t.active;
    const fallback = t.tabs.find((chat) => !ids.has(chat.id));
    for (const chat of members) await C.closeTab(chat, { confirmed: true, deferRender: true });
    if (active && ids.has(active.id)) { t.active = null; C.activate(fallback || t.tabs[0]); }
    else { paintTabs(); persistTabs(project); App.emit('chat-state'); }
    pushGroups(project);
    return true;
  };

  const groupTimers = new Map(), sentGroups = new Map(), failedGroups = new Map(), pendingGroups = new Map(), latestGroups = new Map();
  function pushGroups(project) {
    if (!project || typeof window === 'undefined' || !window.codeome?.editor?.groups) return;
    const byId = new Map(tabsOf(project).map((chat) => [chat.id, chat]));
    const groups = groupsFor(project).map((group) => ({
      code: group.code, name: group.name.slice(0, 200),
      chats: group.ids.map((id) => byId.get(id)).filter((chat) => chat && ChatCode.isCode(chat.code))
        .map((chat) => ({ code: chat.code, title: (chat.title || 'New chat').slice(0, 200) }))
    })).filter((group) => group.chats.length >= 2);
    const serial = JSON.stringify(groups);
    const previous = latestGroups.get(project);
    latestGroups.set(project, serial);
    if (pendingGroups.has(project)) return;
    if (sentGroups.get(project) === serial || failedGroups.get(project) === serial) { clearTimeout(groupTimers.get(project)); groupTimers.delete(project); return; }
    if (previous === serial && groupTimers.has(project)) return;
    clearTimeout(groupTimers.get(project));
    groupTimers.set(project, setTimeout(() => {
      groupTimers.delete(project);
      if (latestGroups.get(project) !== serial) return pushGroups(project);
      const request = Promise.resolve().then(() => window.codeome.editor.groups({ project, kind: 'chats', groups })).then((result) => {
        if (pendingGroups.get(project) !== request) return;
        if (result?.ok === true) { sentGroups.set(project, serial); failedGroups.delete(project); }
        else failedGroups.set(project, serial);
      }).catch(() => {
        if (pendingGroups.get(project) === request) failedGroups.set(project, serial);
      }).finally(() => {
        if (pendingGroups.get(project) !== request) return;
        pendingGroups.delete(project);
        if (latestGroups.get(project) !== serial) pushGroups(project);
      });
      pendingGroups.set(project, request);
    }, 300));
  }

  let dragTab = null;
  let dragRow = null;
  const clearDrop = () => { tabsEl?.querySelectorAll('.drop-before,.drop-after').forEach((el) => el.classList.remove('drop-before', 'drop-after')); subtabsEl?.querySelectorAll('.drop-before,.drop-after').forEach((el) => el.classList.remove('drop-before', 'drop-after')); };
  function selectChat(e, chat) {
    const t = C.byProject[chat.project];
    if (!t) return;
    e.currentTarget.focus();
    if (e.shiftKey) {
      const anchor = C.anchor || t.active?.id;
      C.selected = Groups.rangeSelect(selectionOrder(), anchor, chat.id);
      if (!C.anchor) C.anchor = anchor || chat.id;
      C.activate(chat, { preserveSelection: true, preserveAnchor: true });
    } else if (e.metaKey || e.ctrlKey) {
      C.selected = C.selected.length ? Groups.toggleSelect(C.selected, chat.id) : [...new Set([t.active?.id, chat.id].filter(Boolean))];
      C.anchor = chat.id;
      paintTabs();
    } else {
      C.anchor = chat.id;
      C.activate(chat, { preserveAnchor: true });
    }
  }
  function renderChatTab(c, t, row) {
    const [st, label] = tabState(c);
    const jobs = runningJobs(c);
    const collisions = Collisions.recent(c.collisions);
    const active = c === t.active;
    const title = c.title || 'New chat';
    const selected = C.selected.includes(c.id);
    const tip = [c.code, title, label, ctxPct(c) != null ? `context ${Math.round(ctxPct(c))}% full` : null, jobs.length ? `${jobs.length} specialist${jobs.length > 1 ? 's' : ''} running` : null, engineOf(c) === 'codex' ? 'Codex' : null, c.role ? personaName(c.role) : null, c.accountName && App.cfg.accounts[engineOf(c)].list.length > 1 ? 'on ' + c.accountName : null].filter(Boolean).join(' · ')
      + (collisions.length ? '\n' + collisions.map((collision) => Collisions.line(collision, c.project)).join('\n') : '');
    const el = h('div.ctab.' + st + (active ? '.active' : '') + (selected ? '.selected' : '') + (t.tabs.length <= 5 ? '.show-code' : ''), {
      role: 'tab', 'aria-selected': String(selected || (!C.selected.length && active)), tabindex: active ? '0' : '-1', title: tip, 'aria-label': tip, 'data-chat-id': c.id,
      draggable: 'true',
      ondragstart: (e) => { dragTab = c; dragRow = row; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', title); },
      ondragend: () => { dragTab = null; dragRow = null; clearDrop(); },
      ondragover: (e) => {
        if (!dragTab || dragTab === c || dragRow !== row || !t.tabs.includes(dragTab)) return;
        e.preventDefault();
        const r = el.getBoundingClientRect(), after = e.clientX > r.left + r.width / 2;
        el.classList.toggle('drop-after', after); el.classList.toggle('drop-before', !after);
      },
      ondragleave: () => el.classList.remove('drop-before', 'drop-after'),
      ondrop: (e) => {
        if (dragRow !== row) return;
        e.preventDefault();
        const from = dragTab; dragTab = null; dragRow = null;
        if (!from || from === c || !t.tabs.includes(from)) return;
        const after = el.classList.contains('drop-after');
        t.tabs.splice(t.tabs.indexOf(from), 1);
        t.tabs.splice(t.tabs.indexOf(c) + (after ? 1 : 0), 0, from);
        paintTabs(); persistTabs(c.project);
      },
      onclick: (e) => selectChat(e, c),
      onauxclick: (e) => { if (e.button === 1) C.closeTab(c); },
      oncontextmenu: (e) => { e.preventDefault(); App.menu(e.clientX, e.clientY, tabMenu(c)); },
      onkeydown: (e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectChat(e, c); }
        else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') { e.preventDefault(); C.cycle(e.key === 'ArrowRight' ? 1 : -1); setTimeout(() => [...tabsEl.querySelectorAll('.ctab.active'), ...subtabsEl.querySelectorAll('.ctab.active')][0]?.focus()); }
        else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); C.closeTab(c); }
      }
    },
    st === 'working' ? h('span.spinner.cdot') : h('i.cdot'),
    c.code ? h('span.ccode', c.code) : null,
    engineOf(c) === 'codex' ? h('span.ceng', 'Codex') : null,
    c.role ? h('span.ceng.persona', { title: personaName(c.role) }, personaName(c.role)) : null,
    h('span.ct', title),
    c.attention ? h('span.cattention', { 'aria-label': 'New chat started' }, 'New') : null,
    jobs.length ? h('span.cjobs', { title: `${jobs.length} specialist${jobs.length > 1 ? 's' : ''} running` }, String(jobs.length)) : null,
    collisions.length ? h('span.ccollisions', { 'aria-hidden': 'true' }, String(collisions.length)) : null,
    h('button.cx', { title: 'Close chat', 'aria-label': 'Close ' + title, tabindex: '-1', onclick: (e) => { e.stopPropagation(); C.closeTab(c); } }, '×'));
    return el;
  }

  function renderChatGroup(group, t) {
    const project = App.project;
    const open = C.openGroup[project] === group.code;
    const members = t.tabs.filter((chat) => group.ids.includes(chat.id));
    const states = members.map((chat) => tabState(chat)[0]);
    const st = ['working', 'waiting', 'error', 'done', 'error-seen', 'idle'].find((state) => states.includes(state)) || 'off';
    const activateGroup = () => {
      const last = members.find((chat) => chat.id === C.groupLast[project]?.[group.code]);
      const chat = last || members[0];
      if (chat) C.activate(chat);
    };
    return h('div.ctab.group.' + st + (open ? '.open' : ''), {
      role: 'tab', 'aria-selected': 'false', 'aria-expanded': String(open), tabindex: '0', 'data-group-code': group.code,
      title: `${group.name} · ${members.length} chats · ${group.code}`,
      onclick: (e) => { e.currentTarget.focus(); activateGroup(); },
      onkeydown: (e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activateGroup(); }
        else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); closeGroup(group); }
      },
      onauxclick: (e) => { if (e.button === 1) closeGroup(group); },
      oncontextmenu: (e) => {
        e.preventDefault();
        App.menu(e.clientX, e.clientY, [
          { label: 'Rename', run: async () => { const name = await askGroupName('Rename group', group.name, 'Rename'); if (name !== null && C.byProject[project]) changeGroups(project, Groups.renameGroup(groupsFor(project), group.code, name)); } },
          { label: 'Ungroup', run: () => changeGroups(project, Groups.ungroup(groupsFor(project), group.code)) },
          { label: 'Copy code', run: () => navigator.clipboard.writeText(group.code) },
          '-',
          { label: 'Close group', run: () => closeGroup(group) }
        ]);
      }
    }, st === 'working' ? h('span.spinner.cdot') : h('i.cdot'), h('span.ct', group.name), h('span.cgroup-count', String(members.length)), h('span.ccode', group.code),
    h('button.cx', { title: 'Close group', 'aria-label': 'Close group ' + group.name, tabindex: '-1', onclick: (e) => { e.stopPropagation(); closeGroup(group); } }, '×'));
  }

  function paintTabs() {
    if (!tabsEl || !subtabsEl) return;
    const t = C.byProject[App.project];
    const focused = tabsEl.contains(document.activeElement) || subtabsEl.contains(document.activeElement);
    const focusId = focused && document.activeElement.closest('.ctab')?.getAttribute('data-chat-id');
    const focusCode = focused && document.activeElement.closest('.ctab')?.getAttribute('data-group-code');
    tabsEl.innerHTML = ''; subtabsEl.innerHTML = '';
    sumEl.innerHTML = '';
    if (!t) { subtabsEl.hidden = true; return; }
    const summary = [];
    for (const c of t.tabs) {
      const [st, label] = tabState(c);
      const jobs = runningJobs(c);
      const active = c === t.active;
      const title = c.title || 'New chat';
      const state = st === 'done' ? 'ready' : st;
      let activity = tabActivity.get(c);
      if (!activity || activity.state !== state) { activity = { state, at: Date.now() }; tabActivity.set(c, activity); }
      summary.push({ id: c.id, title, state, label, jobs: jobs.length, engine: engineOf(c), role: c.role || '', active,
        updatedAt: Math.max(Number.isFinite(c.updatedAt) ? c.updatedAt : 0, activity.at) });
    }
    const byId = new Map(t.tabs.map((chat) => [chat.id, chat]));
    for (const item of Groups.layout(t.tabs.map((chat) => chat.id), groupsFor())) {
      if (item.type === 'group') tabsEl.append(renderChatGroup(item.group, t));
      else tabsEl.append(renderChatTab(byId.get(item.id), t, 'main'));
    }
    const open = openFor();
    subtabsEl.hidden = !open;
    if (open) for (const chat of t.tabs) if (open.ids.includes(chat.id)) subtabsEl.append(renderChatTab(chat, t, open.code));
    const all = [...tabsEl.children, ...subtabsEl.children];
    const next = all.find((tab) => (focusId && tab.getAttribute('data-chat-id') === focusId) || (focusCode && tab.getAttribute('data-group-code') === focusCode));
    const a = next || all.find((tab) => tab.classList.contains('active'));
    if (a) { if (focused) a.focus(); a.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }
    paintSummary(t);
    pushTabs(App.project, summary);
    pushGroups(App.project);
  }

  // One line under the tabs: sessions, who is working, who needs you, specialists, unseen replies.
  function paintSummary(t) {
    const s = C.stats(App.project);
    const first = (f) => t.tabs.find(f);
    const part = (cls, n, one, many, go) => (n ? h(go ? 'button.cs.' + cls : 'span.cs.' + cls, go ? { onclick: () => C.activate(go), title: 'Show it' } : {}, h('b', String(n)), ' ', n > 1 ? many : one) : null);
    const collisionChat = first((c) => Collisions.recent(c.collisions).length && c !== t.active);
    sumEl.append(...[
      h('span.cs', { title: `${s.live} of ${s.sessions} with an agent session open` }, h('b', String(s.sessions)), s.sessions > 1 ? ' chats' : ' chat'),
      part('working', s.working, 'working', 'working', s.working === 1 ? first((c) => c.busy && !waiting(c) && c !== t.active) : null),
      part('waiting', s.waiting, 'needs you', 'need you', first((c) => waiting(c) && c !== t.active)),
      part('done', s.unread, 'reply ready', 'replies ready', first((c) => c.unread && c !== t.active)),
      part('jobs', s.subagents, 'subagent', 'subagents', null),
      part('jobs', s.codex, 'Codex job', 'Codex jobs', null),
      s.collisions ? h(collisionChat ? 'button.cs.collisions' : 'span.cs.collisions', collisionChat ? { onclick: () => C.activate(collisionChat), title: 'Show it' } : {}, Collisions.countText(s.collisions)) : null].filter(Boolean));
  }

  function tabMenu(c) {
    const t = C.byProject[c.project];
    const group = Groups.groupOf(groupsFor(c.project), c.id);
    const selected = C.selected.includes(c.id);
    return [
      C.selected.length >= 2 && selected ? { label: `Group ${C.selected.length} chats`, run: () => groupSelected(c.project) } : null,
      !group && groupsFor(c.project).length ? { header: 'Add to group…' } : null,
      !group ? groupsFor(c.project).map((g) => ({ label: `${g.name} (${g.code})`, run: () => changeGroups(c.project, Groups.addToGroup(groupsFor(c.project), g.code, [c.id])) })) : null,
      group ? { label: 'Remove from group', run: () => changeGroups(c.project, Groups.removeFromGroup(groupsFor(c.project), [c.id])) } : null,
      c.code ? { label: `Copy code ${c.code}`, run: () => navigator.clipboard.writeText(c.code).then(() => App.toast(`Copied code ${c.code}.`)).catch(() => {}) } : null,
      { label: 'Rename…', run: () => renameTab(c) },
      { label: 'New chat', run: () => C.newChat() },
      '-',
      App.isIdeas(c.project) ? null : { label: 'Continue in a terminal', disabled: !c.started, run: () => { C.activate(c); C.toTerminal(); } },
      App.isIdeas(c.project) ? { label: 'Move to project…', disabled: !c.started && !c.items.length, run: () => App.views.projects.moveIdeas({ chats: [c.id] }) } : null,
      { label: 'Overview', disabled: !c.items.length, run: () => C.overview(c) },
      '-',
      { label: 'Close chat', run: () => C.closeTab(c) },
      { label: 'Close other chats', disabled: t.tabs.length < 2, run: async () => { for (const x of t.tabs.slice()) if (x !== c) await C.closeTab(x); } }
    ].flat();
  }
})();
