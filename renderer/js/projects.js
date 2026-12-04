// Left column: one card per open project. Each project keeps its own editor tabs,
// terminal and agent sessions (which keep running while another project is shown)
// and its place in the HPC file browser. Each project has a color (a hue) shared by its
// card and the tag in the title bar; it is picked when the project is first opened.
// Cards can be put in named groups, which fold to their header. The groups come first,
// in their own order, and the projects in no group follow.
// Projects can also be connected to each other: the agent chat of a project works across
// the folders of the projects connected to it. The card shows a chain and how many, and
// the tag in the title bar is followed by a smaller tag for each of them.
(function () {
  const h = App.h;
  const P = { list: [], state: {}, cloning: {} }; // state[dir] = { remoteDir, jobs }
  App.views.projects = P;
  let el, dragging = null, draggingGroup = null, pending = 0;
  let pointerInList = false, focusInList = false, renderPending = false;
  let issueCounts = {};
  let cloneRecovery;
  const cloneEvents = {};
  const cloneCompleted = {};
  let cloneSequence = 0;
  const cancelledClones = new Set();

  P.init = () => {
    el = document.getElementById('projects');
    App.cfg.cloneUrls = App.cfg.cloneUrls || {};
    codeome.project?.onCloneProgress((p) => {
      cloneEvents[p.dir] = ++cloneSequence;
      P.cloning[p.dir] = { ...P.cloning[p.dir], ...p, url: P.cloning[p.dir]?.url || App.cfg.cloneUrls[p.dir] };
      render();
    });
    codeome.project?.onCloneDone(({ dir, error }) => {
      cloneEvents[dir] = ++cloneSequence;
      if (cancelledClones.delete(dir)) return;
      if (error) P.cloning[dir] = { ...P.cloning[dir], url: P.cloning[dir]?.url || App.cfg.cloneUrls[dir], error };
      else {
        cloneCompleted[dir] = cloneEvents[dir];
        delete cloneEvents[dir];
        delete P.cloning[dir];
        delete App.cfg.cloneUrls[dir];
        App.saveConfig();
      }
      render();
      if (!error && App.project === dir) App.emit('project', dir);
    });
    cloneRecovery = (codeome.project?.cloneList() || Promise.resolve([])).then((clones) => {
      for (const clone of clones) if (!cloneEvents[clone.dir] && !cloneCompleted[clone.dir]) P.cloning[clone.dir] = { ...clone, url: App.cfg.cloneUrls[clone.dir] };
      for (const dir of App.cfg.openProjects || []) if (App.cfg.cloneUrls[dir] && !P.cloning[dir] && !cloneCompleted[dir]) P.cloning[dir] = { url: App.cfg.cloneUrls[dir], error: 'Clone interrupted' };
      render();
    });
    const finishDrag = () => {
      if (!dragging && !draggingGroup) return;
      // Let the target drop handler use the drag state before clearing it.
      setTimeout(() => { dragging = draggingGroup = null; render(); }, 0);
    };
    document.addEventListener('dragend', finishDrag, true);
    document.addEventListener('drop', finishDrag, true);
    // Dropping a folder from Finder opens it as a project.
    // Internal drags carry only text, so 'Files' alone tells a Finder drop apart (a card that re-renders
    // mid-drag never fires dragend and would leave `dragging` stale).
    const external = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
    el.addEventListener('dragover', (e) => { if (!external(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; el.classList.add('file-drop'); });
    el.addEventListener('dragleave', (e) => { if (!el.contains(e.relatedTarget)) el.classList.remove('file-drop'); });
    el.addEventListener('drop', async (e) => {
      el.classList.remove('file-drop');
      if (!external(e)) return;
      e.preventDefault();
      dragging = draggingGroup = null;
      const paths = [...e.dataTransfer.files].map((f) => codeome.pathForFile(f)).filter(Boolean);
      const dirs = [];
      for (const p of paths) if (!(await codeome.local.list(p)).error) dirs.push(p);
      if (!dirs.length) { App.err('Drop a folder to open it as a project.'); return; }
      for (const [i, dir] of dirs.entries()) await P.open(dir, null, { activate: i === dirs.length - 1 });
    });
    P.list = (App.cfg.openProjects || []).filter(Boolean);
    App.cfg.projectColors = App.cfg.projectColors || {};
    App.cfg.projectGroups = (App.cfg.projectGroups || []).filter((g) => g && g.id);
    App.cfg.projectGroup = App.cfg.projectGroup || {};
    App.cfg.savedGroups = App.cfg.savedGroups || {};
    App.cfg.projectLinks = App.cfg.projectLinks || {};
    const ideas = App.scratchDir;
    App.cfg.recentFolders = (App.cfg.recentFolders || []).filter((d) => d !== ideas);
    if (App.cfg.localRoot === ideas) App.cfg.localRoot = null;
    delete App.cfg.projectColors[ideas];
    delete App.cfg.projectGroup[ideas];
    delete App.cfg.projectLinks[ideas];
    if (App.cfg.projectPolicy && !P.list.includes(ideas)) delete App.cfg.projectPolicy[ideas];
    if (App.cfg.projectChat && !P.list.includes(ideas)) delete App.cfg.projectChat[ideas];
    if (App.cfg.projectNotify && !P.list.includes(ideas)) delete App.cfg.projectNotify[ideas];
    for (const dir of Object.keys(App.cfg.projectLinks)) App.cfg.projectLinks[dir] = App.cfg.projectLinks[dir].filter((d) => d !== ideas);
    P.list = shown();
    P.list.forEach(colorOf);
    const tag = document.getElementById('project-btn');
    tag.onclick = () => (App.project ? App.menuAt(tag, tagMenu()) : P.open());
    tag.oncontextmenu = (e) => { e.preventDefault(); if (App.project) App.menu(e.clientX, e.clientY, tagMenu()); };
    initWidthHandle();
    applyCollapsed();
    // Unsaved files and live sessions change the cards.
    App.listen('view', () => P.rememberView(true));
    App.listen('sessions', schedule);
    App.listen('chat-state', schedule);
    setInterval(pollJobs, 5000);
    if (codeome.issues?.onChanged) codeome.issues.onChanged(({ counts }) => { if (counts && typeof counts === 'object') { issueCounts = counts; render(); } });
    if (codeome.issues?.counts) codeome.issues.counts().then((result) => { if (!result.error && result.data) { issueCounts = result.data; render(); } });
    render();
  };

  // Restore the cards from last time (or the most recent folder).
  P.restore = async () => {
    await cloneRecovery;
    if (!P.list.length && App.cfg.recentFolders[0]) P.list = [App.cfg.recentFolders[0]];
    const want = P.list.includes(App.cfg.activeProject) ? App.cfg.activeProject : P.list[0];
    if (want) await P.switchTo(want); else render();
    pollJobs();
  };

  // group: the group the project goes into; without one it returns to the group it was last in.
  P.open = async (dir, group, { activate = true, promptLinks = true } = {}) => {
    dir = dir || await chooseProject();
    if (!dir) return;
    const added = !P.list.includes(dir);
    if (added) P.list.push(dir);
    if (group && !App.isIdeas(dir)) { setGroup(dir, group); group.collapsed = false; }
    P.list = shown();
    if (!App.isIdeas(dir)) colorOf(dir);
    if (activate) await P.switchTo(dir);
    else { App.cfg.openProjects = P.list.slice(); await App.saveConfig(); render(); }
    if (!added || !activate || !promptLinks || App.isIdeas(dir) || P.cloning[dir]) return;
    const closed = linksOf(dir).filter((d) => !P.list.includes(d));
    const available = [];
    for (const linked of closed) if (!(await codeome.local.list(linked)).error) available.push(linked);
    if (!available.length) return;
    const picked = await App.modal({ title: 'Open connected projects?', ok: 'Open selected',
      text: `Connected to ${App.basename(dir)}:`,
      fields: available.map((linked, i) => ({ key: 'p' + i, type: 'check', label: App.tildify(linked), value: true })) });
    if (picked) for (const [i, linked] of available.entries()) {
      if (picked['p' + i]) await P.open(linked, null, { activate: false, promptLinks: false });
    }
  };

  P.openIdeas = async () => {
    try {
      const result = await codeome.scratch.dir();
      if (!result?.dir) throw new Error(result?.error || 'Ideas folder is unavailable.');
      App.scratchDir = result.dir;
      await P.open(result.dir);
    } catch (e) { App.err(e.message || String(e)); }
  };

  // The New project dialog: pick a folder, or paste a git URL to clone into the default project folder.
  async function chooseProject() {
    const root = App.cfg.projectsDir || '~/Codeome';
    const url = h('input', { type: 'text', placeholder: 'https://github.com/owner/repo.git', spellcheck: 'false', autocomplete: 'off' });
    const err = h('div.hint', { role: 'alert' });
    const ov = document.getElementById('overlay');
    return new Promise((resolve) => {
      const dismiss = () => { ov.hidden = true; ov.replaceChildren(); ov.onclick = null; document.removeEventListener('keydown', onKey, true); };
      const close = (v) => { dismiss(); resolve(v || null); };
      const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } };
      const clone = () => {
        const value = url.value.trim();
        if (!value) return;
        err.textContent = '';
        const started = cloneSequence;
        codeome.project.clone({ url: value }).then((r) => {
          if (r.error) { err.textContent = r.error; return; }
          if (!(cloneEvents[r.dir] > started) && !(cloneCompleted[r.dir] > started)) P.cloning[r.dir] = { phase: 'Starting', percent: null, detail: '', url: value };
          else if (P.cloning[r.dir]) P.cloning[r.dir].url = value;
          if (P.cloning[r.dir]) App.cfg.cloneUrls[r.dir] = value;
          delete cloneCompleted[r.dir];
          close();
          P.open(r.dir, null, { promptLinks: false });
        }).catch((e) => { err.textContent = e.message || String(e); });
      };
      const go = h('button.btn.primary', { onclick: clone }, 'Clone and open');
      url.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); clone(); } };
      const m = h('div.modal', { role: 'dialog', 'aria-modal': 'true', 'aria-label': 'New project' },
        h('header', h('h2', 'New project')),
        h('div.body',
          h('fieldset', h('button.btn', { onclick: async () => {
            dismiss();
            resolve(await P.newProject());
          } }, 'Create a new project…')),
          h('fieldset', h('label.field', h('span', App.uiText('A folder on this Mac')),
            h('button.btn', { onclick: async () => { const d = await codeome.dialog.folder({ defaultPath: App.isIdeas() ? App.cfg.localRoot : App.project || App.cfg.localRoot }); if (d) close(d); } }, 'Choose folder…'))),
          h('fieldset', h('button.btn', { onclick: async () => { close(); await P.openIdeas(); } }, '💡 Discuss an idea (no project)')),
          h('fieldset', h('label.field', h('span', 'Or a git URL'), url,
            h('div.hint', `It is cloned into a new folder in ${root}. Change that folder in Settings → Projects.`)), err)),
        h('footer', h('button.btn', { onclick: () => close() }, 'Cancel'), go));
      ov.replaceChildren(m); ov.hidden = false;
      ov.onclick = (e) => { if (e.target === ov) close(); };
      document.addEventListener('keydown', onKey, true);
      setTimeout(() => url.focus(), 0);
    });
  }

  // Move saved Ideas conversations into a real project. The picker is the same folder
  // picker used by New project; a folder chosen here may be new to the sidebar.
  P.moveIdeas = async ({ chats = [], forums = [] }) => {
    if (!App.isIdeas() || (!chats.length && !forums.length)) return null;
    const target = await chooseMoveTarget();
    if (!target) return null;
    const scratch = App.scratchDir;
    try {
      await App.views.chat.prepareMove(chats);
      await App.views.forum.prepareMove(forums);
      const result = await codeome.scratch.promote({ target, chats, forums });
      // A failed batch may already have moved some entries. Reconcile from disk in
      // both cases rather than trusting the returned counts alone.
      const [chatList, forumList] = await Promise.all([codeome.chat.list(scratch), codeome.forum.list(scratch)]);
      if (chatList?.error) throw new Error(chatList.error);
      if (forumList?.error) throw new Error(forumList.error);
      const remainingChats = new Set(chatList.map((c) => c.id));
      const remainingForums = new Set((forumList.forums || []).map((f) => f.id));
      const movedChats = chats.filter((id) => !remainingChats.has(id));
      const movedForums = forums.filter((id) => !remainingForums.has(id));
      await App.views.chat.finishMove(target, movedChats);
      if (result?.error) App.err(result.error);
      else if (!result?.moved) App.err('Could not move the selected Ideas.');
      if (movedChats.length || movedForums.length) {
        await P.open(target, null, { promptLinks: false });
        await App.views.forum.reload();
      } else await App.views.forum.reload();
      if (result?.moved) App.toast(`Moved ${result.moved.chats} chats and ${result.moved.forums} forums to ${App.basename(target)}`);
      return { chats: movedChats, forums: movedForums };
    } catch (cause) {
      App.err(cause.message || String(cause));
      await App.views.forum.reload();
      return { chats: [], forums: [] };
    }
  };

  function chooseMoveTarget() {
    const choices = P.list.filter((dir) => !App.isIdeas(dir));
    const ov = document.getElementById('overlay');
    return new Promise((resolve) => {
      const close = (dir) => { ov.hidden = true; ov.replaceChildren(); ov.onclick = null; document.removeEventListener('keydown', onKey, true); resolve(dir || null); };
      const onKey = (event) => { if (event.key === 'Escape') { event.preventDefault(); close(); } };
      const select = h('select', { 'aria-label': 'Project folder' },
        choices.map((dir) => h('option', { value: dir }, App.basename(dir))));
      const error = h('div.agent-field-error', { role: 'alert' });
      const choose = async () => {
        const dir = await codeome.dialog.folder({ defaultPath: App.cfg.localRoot || App.cfg.projectsDir });
        if (!dir) return;
        if (App.isIdeas(dir)) { error.textContent = 'Choose a project folder outside Ideas.'; return; }
        close(dir);
      };
      const modal = h('div.modal', { role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Move to project' },
        h('header', h('h2', 'Move to project')),
        h('div.body',
          choices.length ? h('label.field', h('span', 'Open project'), select) : h('p.hint', 'No other projects are open.'),
          h('button.btn', { type: 'button', onclick: choose }, 'Choose or create folder…'), error),
        h('footer', h('button.btn', { onclick: () => close() }, 'Cancel'),
          h('button.btn.primary', { disabled: !choices.length, onclick: () => close(select.value) }, 'Move')));
      ov.replaceChildren(modal); ov.hidden = false;
      ov.onclick = (event) => { if (event.target === ov) close(); };
      document.addEventListener('keydown', onKey, true);
      setTimeout(() => (choices.length ? select : modal.querySelector('.body button')).focus(), 0);
    });
  }

  // Records the current view (and Agent pane) for the active project; kept across restarts.
  P.rememberView = (save) => {
    if (!App.project) return;
    const views = App.cfg.projectViews = App.cfg.projectViews || {};
    const cur = { view: App.currentView, pane: App.views.agents.pane };
    const old = views[App.project];
    if (old && old.view === cur.view && old.pane === cur.pane) return;
    views[App.project] = cur;
    if (save) App.saveConfig();
  };

  P.switchTo = async (dir) => {
    if (dir && dir === App.project) return;
    if (App.project) {
      state(App.project).remoteDir = App.remoteDir;
      P.rememberView();
    }
    App.closePopover();
    App.project = dir;
    if (dir && !App.isIdeas(dir)) {
      App.cfg.localRoot = dir;
      App.cfg.recentFolders = [dir, ...App.cfg.recentFolders.filter((d) => d !== dir)].slice(0, 8);
    }
    App.cfg.openProjects = P.list.slice();
    App.cfg.activeProject = dir;
    const saved = dir && (App.cfg.projectViews || {})[dir];
    paintTag();
    document.title = dir ? (App.isIdeas(dir) ? '💡 Ideas' : App.basename(dir)) + ' — Codeome' : 'Codeome';
    render();
    if (!P.cloning[dir]) App.emit('project', dir);
    // Return to the view (and Agent pane) this project was left on.
    if (!P.cloning[dir] && saved && saved.view && (!App.isIdeas(dir) || ['agents', 'projectSettings'].includes(saved.view))) {
      if (saved.view === 'agents' && saved.pane && (!App.isIdeas(dir) || saved.pane !== 'jobs')) App.views.agents.show(saved.pane);
      if (saved.view !== App.currentView) App.setView(saved.view);
    }
    const rd = dir && state(dir).remoteDir;
    if (!P.cloning[dir] && !App.isIdeas(dir) && rd && App.hpcConnected && rd !== App.remoteDir) App.views.files.go('remote', rd);
    await App.saveConfig();
  };

  P.close = async (dir, { silent = false } = {}) => {
    const T = App.views.terminals, E = App.views.editor;
    const live = T.list.filter((t) => t.project === dir && t.alive).map((t) => t.title);
    const busyChats = App.views.chat.stats(dir).working + App.views.chat.stats(dir).waiting;
    if (busyChats) live.unshift(busyChats > 1 ? `${busyChats} agent chats` : 'the agent chat');
    if (!silent && live.length && !(await App.confirm(`Close ${App.isIdeas(dir) ? 'Ideas' : App.basename(dir)}?`,
      `${live.length > 1 ? 'These' : 'This'} will be stopped: ${live.join(', ')}. Sessions kept in tmux on the HPC and specialist jobs keep running.`, 'Close project', true))) return;
    if (!silent && !(await E.closeProject(dir))) return;
    if (P.cloning[dir]) {
      if (!P.cloning[dir].error) {
        const started = cloneEvents[dir];
        const result = await codeome.project.cloneCancel({ dir });
        if (result.ok && cloneEvents[dir] === started) cancelledClones.add(dir);
      }
      delete P.cloning[dir];
      delete App.cfg.cloneUrls[dir];
      delete cloneEvents[dir];
    }
    T.closeProject(dir);
    App.views.chat.closeProject(dir);
    const i = P.list.indexOf(dir);
    if (i >= 0) P.list.splice(i, 1);
    if (App.isIdeas(dir) && App.cfg.projectPolicy) delete App.cfg.projectPolicy[dir];
    if (App.isIdeas(dir) && App.cfg.projectChat) delete App.cfg.projectChat[dir];
    if (App.isIdeas(dir) && App.cfg.projectNotify) delete App.cfg.projectNotify[dir];
    delete P.state[dir];
    if (App.project === dir) await P.switchTo(P.list[Math.min(i, P.list.length - 1)] || null);
    else { App.cfg.openProjects = P.list.slice(); await App.saveConfig(); render(); }
  };

  P.cycle = (step) => {
    if (P.list.length < 2) return;
    const i = P.list.indexOf(App.project);
    const next = P.list[(i + step + P.list.length) % P.list.length], g = groupOf(next);
    if (g) g.collapsed = false;
    P.switchTo(next);
  };

  // Saved groups reopen a set of projects; column groups only arrange their cards.
  P.saveGroup = async (name, dirs = P.list) => {
    name = (name || '').trim();
    const projects = [...new Set(dirs.filter((d) => P.list.includes(d) && !App.isIdeas(d)))];
    if (!name || !projects.length) return false;
    const saved = App.cfg.savedGroups = App.cfg.savedGroups || {};
    if (Object.hasOwn(saved, name) && !(await App.confirm('Replace project group?', `Replace ${name} with the projects open now?`, 'Replace'))) return false;
    App.cfg.savedGroups = { ...saved, [name]: projects };
    await App.saveConfig();
    return true;
  };

  P.loadGroup = async (name) => {
    const dirs = (App.cfg.savedGroups || {})[name];
    if (!Array.isArray(dirs)) return [];
    const available = [], skipped = [];
    for (const dir of dirs) {
      if (!dir || App.isIdeas(dir) || (await codeome.local.list(dir)).error) skipped.push(dir);
      else available.push(dir);
    }
    for (const dir of available) if (!P.list.includes(dir)) await P.open(dir, null, { activate: false, promptLinks: false });
    if (available.length) await P.switchTo(available[0]);
    if (skipped.length) App.toast(`Skipped missing project${skipped.length === 1 ? '' : 's'}: ${skipped.map((d) => App.tildify(d)).join(', ')}`);
    return available;
  };

  P.renameGroup = async (oldName, newName) => {
    newName = (newName || '').trim();
    const saved = App.cfg.savedGroups || {};
    if (!newName || !Object.hasOwn(saved, oldName) || (Object.hasOwn(saved, newName) && oldName !== newName)) return false;
    if (oldName === newName) return true;
    const renamed = { ...saved, [newName]: saved[oldName] };
    delete renamed[oldName];
    App.cfg.savedGroups = renamed;
    await App.saveConfig();
    return true;
  };

  P.deleteGroup = async (name) => {
    const saved = App.cfg.savedGroups || {};
    if (!Object.hasOwn(saved, name)) return false;
    delete saved[name];
    await App.saveConfig();
    return true;
  };

  function askSavedGroupName(title, current = '') {
    const ov = document.getElementById('overlay');
    return new Promise((resolve) => {
      const error = h('div.agent-field-error', { role: 'alert' });
      const input = h('input', { type: 'text', value: current, autocomplete: 'off', oninput: () => { error.textContent = ''; } });
      const close = (name) => { ov.hidden = true; ov.replaceChildren(); ov.onclick = null; document.removeEventListener('keydown', onKey, true); resolve(name); };
      const submit = () => {
        const name = input.value.trim();
        if (!name) { error.textContent = 'Enter a group name.'; input.focus(); return; }
        if (current && name !== current && Object.hasOwn(App.cfg.savedGroups || {}, name)) {
          error.textContent = 'A group with this name already exists.'; input.focus(); return;
        }
        close(name);
      };
      const onKey = (e) => {
        if (e.key === 'Escape') { e.preventDefault(); close(null); }
        else if (e.key === 'Enter' && e.target === input) { e.preventDefault(); submit(); }
      };
      ov.replaceChildren(h('div.modal', { role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
        h('header', h('h2', title)),
        h('div.body', h('label.field', h('span', 'Group name'), input, error)),
        h('footer', h('button.btn', { onclick: () => close(null) }, 'Cancel'),
          h('button.btn.primary', { onclick: submit }, current ? 'Rename' : 'Save'))));
      ov.hidden = false;
      ov.onclick = (e) => { if (e.target === ov) close(null); };
      document.addEventListener('keydown', onKey, true);
      setTimeout(() => input.focus(), 0);
    });
  }

  function savedGroupsPopover(anchor) {
    const saved = App.cfg.savedGroups || {};
    const names = Object.keys(saved);
    const run = (fn) => async () => { App.closePopover(); await fn(); };
    App.popover(anchor, h('div.saved-groups',
      h('div.cp-head', 'Project groups'),
      h('button.btn', { disabled: !P.list.some((d) => !App.isIdeas(d)), onclick: run(async () => {
        const name = await askSavedGroupName('Save open projects as group');
        if (name) await P.saveGroup(name);
      }) }, 'Save open projects as group…'),
      names.length ? h('div.sg-list', names.map((name) => h('div.sg-row',
        h('button.sg-load', { title: `Open ${name}`, onclick: run(() => P.loadGroup(name)) }, name),
        h('button.sg-action', { 'aria-label': `Rename ${name}`, title: `Rename ${name}`, onclick: run(async () => {
          const next = await askSavedGroupName('Rename project group', name);
          if (next) await P.renameGroup(name, next);
        }) }, 'Rename'),
        h('button.sg-action', { 'aria-label': `Delete ${name}`, title: `Delete ${name}`, onclick: run(async () => {
          if (await App.confirm('Delete project group?', `Delete ${name}? The projects stay open.`, 'Delete', true)) await P.deleteGroup(name);
        }) }, 'Delete')))) : h('div.hint', 'No saved groups yet.')),
      'Project groups');
  }

  // ---------- groups ----------
  // cfg.projectGroups = [{ id, name, collapsed }] in the order shown; cfg.projectGroup maps
  // a project to its group's id, and is kept when the project is closed.
  const groupOf = (dir) => App.isIdeas(dir) ? null : App.cfg.projectGroups.find((g) => g.id === App.cfg.projectGroup[dir]) || null;
  const members = (g) => P.list.filter((d) => groupOf(d) === g); // g = null: the projects in no group
  const shown = () => [...App.cfg.projectGroups.flatMap(members), ...members(null)];
  function setGroup(dir, g) { if (App.isIdeas(dir)) return; if (g) App.cfg.projectGroup[dir] = g.id; else delete App.cfg.projectGroup[dir]; }

  const activity = () => App.cfg.ui?.projectsSort === 'activity';
  P.setSort = (sort) => {
    if (dragging || draggingGroup || !['custom', 'activity'].includes(sort)) return;
    App.cfg.ui = App.cfg.ui || {};
    App.cfg.ui.projectsSort = sort;
    App.saveConfig();
    render();
  };

  function saveOrder() {
    P.list = shown();
    App.cfg.openProjects = P.list.slice(); App.saveConfig();
    render();
  }

  // Put a project last in a group, or last among the ungrouped ones.
  function moveTo(dir, g) {
    setGroup(dir, g);
    P.list.splice(P.list.indexOf(dir), 1); P.list.push(dir);
    saveOrder();
  }

  // pick: also offer the open projects as checkboxes, those in no group first.
  P.addGroup = async (pick) => {
    if (activity()) pick = false;
    const loose = P.list.filter((d) => !groupOf(d)), grouped = P.list.filter((d) => groupOf(d));
    const choices = pick ? [...loose, ...grouped].filter((d) => !App.isIdeas(d)) : [];
    const v = await App.modal({
      title: 'New group', ok: 'Create',
      fields: [{ key: 'name', label: 'Name', placeholder: 'e.g. Thesis' },
        ...(choices.length ? [{ legend: 'Projects to put in it' }, { filter: true, placeholder: 'Filter projects…' }] : []),
        ...choices.map((d, i) => ({ key: 'p' + i, type: 'check', label: App.basename(d) + (groupOf(d) ? ` (now in ${groupOf(d).name})` : ''), value: false }))]
    });
    const name = v && v.name.trim();
    if (!name) return null;
    const g = { id: 'g' + Date.now().toString(36), name, collapsed: false };
    App.cfg.projectGroups.push(g);
    choices.forEach((d, i) => { if (v['p' + i]) { setGroup(d, g); P.list.splice(P.list.indexOf(d), 1); P.list.push(d); } });
    if (activity()) { App.saveConfig(); render(); }
    else saveOrder();
    return g;
  };

  async function renameGroup(g) {
    const name = await App.prompt('Rename group', 'Name', g.name, { ok: 'Rename' });
    if (!name) return;
    g.name = name;
    saveOrder();
  }

  // Its projects stay open and join the ungrouped ones.
  function removeGroup(g) {
    for (const [dir, id] of Object.entries(App.cfg.projectGroup)) if (id === g.id) delete App.cfg.projectGroup[dir];
    App.cfg.projectGroups.splice(App.cfg.projectGroups.indexOf(g), 1);
    saveOrder();
  }

  function moveGroup(g, step) {
    const all = App.cfg.projectGroups, i = all.indexOf(g), j = i + step;
    if (j < 0 || j >= all.length) return;
    [all[i], all[j]] = [all[j], all[i]];
    saveOrder();
  }

  function toggleGroup(g) { g.collapsed = !g.collapsed; App.saveConfig(); render(); }

  // The most pressing state among a folded group's projects, as the class of its dot.
  function mark(dirs) {
    const of = (dir) => {
      const cs = App.views.chat.stats(dir);
      if (cs.waiting) return 'm-wait';
      if (cs.working || state(dir).jobs) return 'm-jobs';
      if (cs.unread) return 'm-done';
      if (issueCounts[dir] > 0) return 'm-issue';
      return App.views.editor.tabs.some((t) => t.project === dir && t.dirty) ? 'm-dirty' : null;
    };
    const marks = dirs.map(of);
    return ['m-wait', 'm-jobs', 'm-done', 'm-issue', 'm-dirty'].find((m) => marks.includes(m)) || null;
  }

  function groupMenu(g) {
    const all = App.cfg.projectGroups, i = all.indexOf(g), n = members(g).length;
    return [
      { label: g.collapsed ? 'Expand' : 'Collapse', run: () => toggleGroup(g) },
      { label: 'Rename…', run: () => renameGroup(g) },
      { label: 'Open a project here…', run: () => P.open(null, g) },
      '-',
      { label: 'Move up', disabled: i <= 0, run: () => moveGroup(g, -1) },
      { label: 'Move down', disabled: i >= all.length - 1, run: () => moveGroup(g, 1) },
      '-',
      { label: n ? 'Ungroup projects' : 'Delete group', run: () => removeGroup(g) }
    ];
  }

  function groupBlock(g) {
    const dirs = members(g), n = dirs.length;
    const dot = g.collapsed ? mark(dirs) : null;
    const head = h('button.pg-head' + (g.collapsed && dirs.includes(App.project) ? '.active' : ''), {
      'data-g': g.id, draggable: 'true', 'aria-expanded': String(!g.collapsed),
      title: `${g.name} · ${n} project${n === 1 ? '' : 's'}`,
      onclick: () => toggleGroup(g),
      oncontextmenu: (e) => { e.preventDefault(); App.menu(e.clientX, e.clientY, groupMenu(g)); },
      ondragstart: (e) => { draggingGroup = g; dragging = null; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', g.name); },
      ondragend: () => { draggingGroup = null; el.querySelectorAll('.drop-before,.drop-after').forEach((x) => x.classList.remove('drop-before', 'drop-after')); /* Flush renders skipped during the drag. */ render(); },
      ondragover: (e) => {
        if (draggingGroup) {
          if (draggingGroup === g) return;
          e.preventDefault();
          const r = head.getBoundingClientRect(), after = e.clientY > r.top + r.height / 2;
          head.classList.toggle('drop-after', after); head.classList.toggle('drop-before', !after);
          return;
        }
        if (!dragging) return;
        e.preventDefault(); head.classList.add('drop-in');
      },
      ondragleave: () => head.classList.remove('drop-in', 'drop-before', 'drop-after'),
      ondrop: (e) => {
        e.preventDefault();
        if (draggingGroup) {
          const moved = draggingGroup, after = head.classList.contains('drop-after');
          draggingGroup = null;
          if (moved === g) return;
          const all = App.cfg.projectGroups;
          all.splice(all.indexOf(moved), 1);
          all.splice(all.indexOf(g) + (after ? 1 : 0), 0, moved);
          saveOrder();
          return;
        }
        if (!dragging) return;
        const dir = dragging; dragging = null;
        moveTo(dir, g);
      }
    },
    h('span.pg-chev', { html: `<svg viewBox="0 0 16 16"><path d="${g.collapsed ? 'm6 4 4 4-4 4' : 'm4 6 4 4 4-4'}" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>` }),
    h('span.pg-name', g.name),
    dot ? h('i.' + dot) : null,
    h('span.pg-count', String(n)));
    return h('div.pg', { role: 'group', 'aria-label': g.name }, head,
      g.collapsed ? null : h('div.pg-body', n ? dirs.map(card) : h('div.pg-empty', 'Drag a project here')));
  }

  // ---------- connections ----------
  // cfg.projectLinks maps a project to the projects it is connected to. A connection goes
  // both ways and is direct: A–B and B–C do not connect A and C. Chats pick a change up
  // when they next start (see chat:start in main.js).
  const linksOf = (dir) => App.isIdeas(dir) ? [] : (App.cfg.projectLinks[dir] || []).filter((d) => !App.isIdeas(d));
  P.linksOf = linksOf;
  function setLink(a, b, on) {
    for (const [x, y] of [[a, b], [b, a]]) {
      const l = linksOf(x).filter((d) => d !== y);
      if (on) l.push(y);
      if (l.length) App.cfg.projectLinks[x] = l; else delete App.cfg.projectLinks[x];
    }
    App.saveConfig();
    render();
    paintTag();
  }
  const LINK_ICON = '<svg viewBox="0 0 16 16"><path d="M6.8 9.2a2.6 2.6 0 0 0 3.7 0l2.2-2.2a2.6 2.6 0 0 0-3.7-3.7l-.9.9M9.2 6.8a2.6 2.6 0 0 0-3.7 0L3.3 9a2.6 2.6 0 0 0 3.7 3.7l.9-.9" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';

  // The other open projects, and connected ones that are closed, each with a checkbox.
  P.linkPicker = (dir) => {
    const others = [...new Set([...P.list, ...linksOf(dir)])].filter((d) => d !== dir && !App.isIdeas(d));
    const items = others.map((d) => {
      const box = h('input', { type: 'checkbox', checked: linksOf(dir).includes(d), onchange: () => setLink(dir, d, box.checked) });
      const el = h('label.lp-item', { title: App.tildify(d) }, box,
        h('span.lp-dot.ptint', { style: '--ph: ' + colorOf(d) }),
        h('span.lp-name', App.basename(d)),
        P.list.includes(d) ? null : h('span.lp-note', 'closed'));
      return { el, name: App.basename(d).toLowerCase() };
    });
    const none = h('div.lp-note', { hidden: true }, 'No project matches.');
    const find = h('input.lp-find', { type: 'search', placeholder: 'Filter projects…', 'aria-label': 'Filter projects', spellcheck: 'false', autocomplete: 'off' });
    find.addEventListener('input', () => {
      const q = find.value.trim().toLowerCase();
      let shown = 0;
      for (const it of items) { const ok = !q || it.name.includes(q); it.el.hidden = !ok; if (ok) shown++; }
      none.hidden = shown > 0;
    });
    return h('div.link-pick',
      h('div.cp-head', 'Connect ', h('b', App.basename(dir)), ' to'),
      others.length ? [find, h('div.lp-list', items.map((it) => it.el)), none] : h('div.lp-note', 'Open another project to connect it.'),
      h('div.lp-help', 'The agent chat of each project can read and edit the other\'s files. Chats that are running pick this up when they restart.'));
  };
  function pickLinks(dir, anchor) {
    // A card that has been rebuilt (or is hidden when the list is collapsed) cannot anchor a popover.
    if (!anchor || !anchor.isConnected || !anchor.getClientRects().length) anchor = document.getElementById('project-btn');
    const body = P.linkPicker(dir);
    const p = App.popover(anchor, body, 'Connected projects');
    p.pop.classList.add('color-pop');
    p.set(body);
  }

  const state = (dir) => (P.state[dir] = P.state[dir] || {});

  // Running agent jobs per project, read from each project's .codeome/jobs/.
  let polling = false;
  async function pollJobs() {
    if (polling || document.hidden || !P.list.length) return;
    polling = true;
    try {
      let changed = false;
      await Promise.all(P.list.filter((dir) => !App.isIdeas(dir) && !P.cloning[dir]).map(async (dir) => {
        const list = await codeome.jobs.list(dir);
        // Codex jobs end outside the chat stream; reconcile every project's chats with
        // the job records, not only the open one's, so its card gets the finished marker.
        App.views.chat.syncJobs(dir, list);
        await App.views.chat.syncTasks(dir);
        const n = list.filter((j) => j.status === 'running').length;
        if (state(dir).jobs !== n) { state(dir).jobs = n; changed = true; }
      }));
      if (changed) render();
    } finally { polling = false; }
  }

  function schedule() { if (!pending) pending = requestAnimationFrame(() => { pending = 0; render(); }); }

  function initials(name) {
    const parts = name.replace(/\.[^.]+$/, '').split(/[-_\s.]+/).filter(Boolean);
    return ((parts.length > 1 ? parts[0][0] + parts[1][0] : name.slice(0, 2)) || '?').toUpperCase();
  }

  // ---------- project colors ----------
  // Twelve hues 30° apart. A new project takes the one furthest from the other open
  // projects' hues; ties go to the earliest in PICK, so the first few are well spread.
  const HUES = [[0, 'Red'], [30, 'Orange'], [60, 'Yellow'], [90, 'Lime'], [120, 'Green'], [150, 'Jade'],
    [180, 'Teal'], [210, 'Blue'], [240, 'Indigo'], [270, 'Violet'], [300, 'Magenta'], [330, 'Pink']];
  const PICK = [210, 30, 120, 300, 180, 0, 270, 90, 150, 330, 240, 60];
  const gap = (a, b) => { const d = Math.abs(a - b) % 360; return Math.min(d, 360 - d); };

  function colorOf(dir) {
    if (App.isIdeas(dir)) return 45;
    const c = App.cfg.projectColors;
    if (c[dir] == null) {
      const used = P.list.filter((d) => d !== dir && c[d] != null).map((d) => c[d]);
      const far = (hue) => Math.min(Infinity, ...used.map((u) => gap(hue, u)));
      c[dir] = PICK.reduce((best, hue) => (far(hue) > far(best) ? hue : best));
    }
    return c[dir];
  }

  function setColor(dir, hue, save = true) {
    App.cfg.projectColors[dir] = hue;
    render();
    paintTag();
    if (save) App.saveConfig();
  }

  function paintTag() {
    const tag = document.getElementById('project-btn'), dir = App.project;
    document.getElementById('project-name').textContent = dir ? (App.isIdeas(dir) ? '💡 Ideas' : App.basename(dir)) : 'No folder open';
    tag.classList.toggle('empty', !dir);
    if (dir) tag.style.setProperty('--ph', colorOf(dir)); else tag.style.removeProperty('--ph');
    tag.title = dir ? (App.isIdeas(dir) ? 'Ideas · chat and forum' : App.tildify(dir)) : App.uiText('Open a project folder (⌘O)');
    tag.setAttribute('aria-label', dir ? (App.isIdeas(dir) ? 'Ideas' : `Project ${App.basename(dir)}`) : 'Open a project folder');
    // The projects connected to it follow as smaller tags, each after a chain link.
    const links = document.getElementById('project-links');
    links.innerHTML = '';
    for (const d of dir ? linksOf(dir) : []) {
      links.append(h('span.tag-chain', { html: LINK_ICON }),
        h('button.project-tag.sub.ptint', {
          style: '--ph: ' + colorOf(d), title: App.tildify(d), 'aria-label': `Connected project ${App.basename(d)}`,
          onclick: () => P.open(d)
        }, App.basename(d)));
    }
  }

  // Swatches and a hue slider under the card or tag; changes show as you pick.
  function pickColor(dir, anchor) {
    const swatches = HUES.map(([hue, name]) => h('button.swatch.ptint', {
      style: '--ph: ' + hue, title: name, 'aria-label': name, onclick: () => { setColor(dir, hue); sync(); }
    }));
    const slider = h('input.hue-slider', {
      type: 'range', min: 0, max: 359, step: 1, value: colorOf(dir), 'aria-label': 'Hue',
      oninput: () => { setColor(dir, +slider.value, false); sync(); },
      onchange: () => App.saveConfig()
    });
    const sync = () => {
      const cur = colorOf(dir);
      swatches.forEach((b, i) => b.setAttribute('aria-pressed', String(HUES[i][0] === cur)));
      slider.value = cur;
    };
    sync();
    const body = h('div.color-pick',
      h('div.cp-head', 'Color of ', h('b', App.basename(dir))),
      h('div.swatches', swatches),
      h('label.cp-hue', h('span', 'Any hue'), slider));
    const p = App.popover(anchor, body, 'Project color');
    p.pop.classList.add('color-pop');
    p.set(body);
  }

  function tagMenu() {
    const dir = App.project, tag = document.getElementById('project-btn');
    if (App.isIdeas(dir)) return [
      { label: 'Open a project…', key: App.uiText('⌘O'), run: () => P.open() },
      { label: 'Close Ideas', key: App.uiText('⇧⌘W'), run: () => P.close(dir) }
    ];
    return [
      { label: 'Project color…', run: () => pickColor(dir, tag) },
      { label: 'Reveal in Finder', run: () => codeome.shell.reveal(dir) },
      { label: 'Copy path', run: () => navigator.clipboard.writeText(dir) },
      { label: 'Connect to projects…', run: () => pickLinks(dir, tag) },
      App.views.packages.r.detected && !App.views.packages.r.project ? { label: 'Set up as R project…', run: () => App.views.packages.setupRProject() } : null,
      '-',
      { label: 'Open another project…', key: App.uiText('⌘O'), run: () => P.open() },
      { label: 'Deselect project (no-project chat)', run: () => P.openIdeas() },
      { label: 'Close project', key: App.uiText('⇧⌘W'), danger: true, run: () => P.close(dir) }
    ];
  }

  function render() {
    if (!el) return;
    if (dragging || draggingGroup || (activity() && (pointerInList || focusInList))) { renderPending = true; return; }
    renderPending = false;
    pointerInList = focusInList = false;
    renderClonePanel();
    const focused = el.contains(document.activeElement), fg = focused && document.activeElement.dataset.g;
    const fd = focused && document.activeElement.dataset.dir, fs = focused && document.activeElement.dataset.sort;
    const keepTop = el.querySelector('.proj-list')?.scrollTop || 0;
    el.innerHTML = '';
    // Dropping a card on the empty part of the list takes it out of its group.
    const list = h('div.proj-list', {
      role: 'tablist', 'aria-orientation': 'vertical', 'aria-label': 'Projects',
      onmouseenter: () => { pointerInList = true; },
      onmouseleave: () => { pointerInList = false; if (renderPending) render(); },
      onfocusin: () => { focusInList = true; },
      onfocusout: (e) => { if (!list.contains(e.relatedTarget)) { focusInList = false; if (renderPending) render(); } },
      onclick: (e) => { if (e.target === list && !App.isIdeas()) P.openIdeas(); },
      ondragover: (e) => { if (dragging && groupOf(dragging) && !e.target.closest('.pg')) e.preventDefault(); },
      ondrop: (e) => {
        if (!dragging || e.target.closest('.pg, .proj')) return;
        e.preventDefault();
        const dir = dragging; dragging = null;
        moveTo(dir, null);
      }
    });
    if (activity()) {
      ProjectSort.sortByActivity(P.list.filter((dir) => !App.isIdeas(dir)), (dir) =>
        ({ ...App.views.chat.stats(dir), jobs: state(dir).jobs })).forEach((dir) => list.append(card(dir)));
    } else {
      App.cfg.projectGroups.forEach((g) => list.append(groupBlock(g)));
      members(null).filter((dir) => !App.isIdeas(dir)).forEach((dir) => list.append(card(dir)));
    }
    const collapsed = !!App.cfg.ui.projectsCollapsed;
    const top = h('div.proj-top', { role: 'group', 'aria-label': 'Project sorting' },
      ...[['custom', 'Custom', 'Custom sorting'], ['activity', 'Activity', 'Sort by activity']].map(([value, label, title]) =>
        h('button.proj-sort' + ((activity() ? 'activity' : 'custom') === value ? '.active' : ''), {
          title, 'aria-label': title, 'aria-pressed': String((activity() ? 'activity' : 'custom') === value), 'data-sort': value, onclick: () => P.setSort(value)
        }, h('span.proj-sort-label', label), h('span.proj-sort-short', value === 'custom' ? 'C' : 'A'))));
    el.append(top, list, searchBox(), h('div.proj-foot',
      h('button.proj-add', { title: App.uiText('Open a project (⌘O)'), 'aria-label': 'Open a project', onclick: () => P.open() }, h('span', { html: App.icons.plus }), collapsed ? null : h('span', 'Project')),
      h('button.proj-add', { title: activity() ? 'Switch to Custom sorting to use groups' : 'New group of projects', 'aria-label': 'New group of projects', disabled: activity(), onclick: () => P.addGroup(true) }, h('span', { html: collapsed ? GROUP_ICON : App.icons.plus }), collapsed ? null : h('span', 'Group')),
      h('button.proj-add', { title: activity() ? 'Switch to Custom sorting to use groups' : 'Project groups', 'aria-label': 'Project groups', disabled: activity(), onclick: (e) => savedGroupsPopover(e.currentTarget) }, h('span', { html: GROUP_ICON }), collapsed ? null : h('span', 'Saved')),
      h('button.proj-fold', { title: collapsed ? 'Show project names' : 'Hide project names', 'aria-label': collapsed ? 'Expand project column' : 'Collapse project column', onclick: toggleCollapsed },
        h('span', { html: `<svg viewBox="0 0 16 16"><path d="${collapsed ? 'm6 4 4 4-4 4' : 'm10 4-4 4 4 4'}" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>` }))));
    list.scrollTop = keepTop;
    if (focused) { const a = (fd && [...el.querySelectorAll('.proj')].find((c) => c.dataset.dir === fd)) || (fs && el.querySelector(`.proj-sort[data-sort="${fs}"]`)) || (fg && el.querySelector(`.pg-head[data-g="${fg}"]`)) || el.querySelector('.proj.active') || el.querySelector('.proj-add'); if (a) a.focus({ preventScroll: true }); }
  }
  // Find-a-project field above the footer buttons; its matches open upwards. Built once so typing survives re-renders.
  let search = null;
  function searchBox() {
    if (search) return search;
    const results = h('div.proj-find-results', { role: 'listbox', hidden: true });
    const input = h('input.proj-find-input', { type: 'search', placeholder: 'Find a project…', 'aria-label': 'Find a project', spellcheck: 'false', autocomplete: 'off' });
    const close = () => { results.hidden = true; results.innerHTML = ''; };
    const pick = (dir) => { input.value = ''; close(); input.blur(); P.switchTo(dir); };
    const refresh = () => {
      const q = input.value.trim().toLowerCase();
      results.innerHTML = '';
      if (!q) { results.hidden = true; return; }
      const hits = P.list.filter((d) => !App.isIdeas(d) && App.basename(d).toLowerCase().includes(q));
      results.hidden = false;
      if (!hits.length) { results.append(h('div.pf-none', 'No matching project')); return; }
      hits.forEach((dir) => results.append(h('button.pf-item', { type: 'button', role: 'option', title: App.tildify(dir), style: '--ph: ' + colorOf(dir), onmousedown: (e) => e.preventDefault(), onclick: () => pick(dir) }, h('i'), h('span', App.basename(dir)))));
    };
    input.addEventListener('input', refresh);
    input.addEventListener('focus', refresh);
    input.addEventListener('blur', () => setTimeout(close, 100));
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { input.value = ''; close(); input.blur(); }
      else if (e.key === 'Enter') { const first = results.querySelector('.pf-item'); if (first) first.click(); }
    });
    search = h('div.proj-find', results, input);
    return search;
  }
  const GROUP_ICON = '<svg viewBox="0 0 16 16"><path d="M2.5 3.5h11v3.5h-11zM2.5 9h11v3.5h-11z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>';

  function cloneText(clone) {
    return clone.percent == null ? 'Starting clone…' : `${clone.phase || 'Cloning'} ${clone.percent}%`;
  }

  function renderClonePanel() {
    const dir = App.project, clone = P.cloning[dir];
    const panel = document.getElementById('clone-panel');
    document.getElementById('app').classList.toggle('cloning', !!clone);
    panel.hidden = !clone;
    if (!clone) { panel.replaceChildren(); return; }
    const retry = async () => {
      const url = clone.url;
      await P.close(dir, { silent: true });
      const started = cloneSequence;
      const r = await codeome.project.clone({ url });
      if (r.error) { P.cloning[dir] = { url, error: r.error }; App.cfg.cloneUrls[dir] = url; await P.open(dir, null, { promptLinks: false }); return; }
      if (!(cloneEvents[r.dir] > started) && !(cloneCompleted[r.dir] > started)) P.cloning[r.dir] = { phase: 'Starting', percent: null, detail: '', url };
      else if (P.cloning[r.dir]) P.cloning[r.dir].url = url;
      if (P.cloning[r.dir]) App.cfg.cloneUrls[r.dir] = url;
      delete cloneCompleted[r.dir];
      await P.open(r.dir, null, { promptLinks: false });
    };
    const bar = h('progress', { max: 100, 'aria-label': 'Clone progress' });
    if (clone.percent != null) bar.value = clone.percent;
    panel.replaceChildren(h('div.clone-panel-content',
      h('h2', App.basename(dir)),
      clone.error ? h('p', { role: 'alert' }, clone.error) : bar,
      clone.error ? null : h('p.hint', `${cloneText(clone)}${clone.detail ? ' · ' + clone.detail : ''}`),
      clone.error ? h('div.clone-actions', h('button.btn', { onclick: () => P.close(dir) }, 'Remove project'),
        h('button.btn.primary', { onclick: retry, disabled: !clone.url }, 'Retry')) :
        h('button.btn', { onclick: () => P.close(dir) }, 'Cancel')));
  }

  function card(dir) {
    const ideas = App.isIdeas(dir), name = ideas ? 'Ideas' : App.basename(dir);
    const active = dir === App.project;
    const clone = P.cloning[dir];
    const jobs = state(dir).jobs || 0;
    const sessions = App.views.terminals.list.filter((t) => t.project === dir && t.alive).length;
    const cs = App.views.chat.stats(dir);
    const issues = ideas ? 0 : issueCounts[dir] || 0;
    const working = cs.working > 0;
    const unsaved = App.views.editor.tabs.filter((t) => t.project === dir && t.dirty).length;
    const links = linksOf(dir), linkText = links.length ? `connected to ${links.map(App.basename).join(', ')}` : '';
    const workingText = cs.working > 1 ? `${cs.working} agents working` : 'agent working';
    const stat = [
      cs.waiting ? h('span.ps-wait', `${cs.waiting > 1 ? cs.waiting + ' chats need' : 'agent needs'} you`) : null,
      working ? h('span.ps-jobs', h('i'), workingText) : null,
      jobs ? h('span.ps-jobs', working ? null : h('i'), `${jobs} job${jobs > 1 ? 's' : ''}`) : null,
      cs.unread ? h('span.ps-done', `✓ ${cs.unread > 1 ? cs.unread + ' tasks' : 'task'} finished`) : null,
      issues ? h('span.ps-issue', `${issues} new issue${issues > 1 ? 's' : ''}`) : null,
      sessions ? h('span', `${sessions} session${sessions > 1 ? 's' : ''}`) : null,
      unsaved ? h('span.ps-dirty', `${unsaved} unsaved`) : null
    ].filter(Boolean);
    const label = [name, cs.waiting ? `${cs.waiting} chat${cs.waiting > 1 ? 's' : ''} waiting for you` : '', working ? workingText : '', jobs ? `${jobs} agent job${jobs > 1 ? 's' : ''} running` : '', cs.unread ? `${cs.unread} unseen agent repl${cs.unread > 1 ? 'ies' : 'y'}` : '', issues ? `${issues} unseen GitHub issue${issues > 1 ? 's' : ''}` : '', sessions ? `${sessions} live session${sessions > 1 ? 's' : ''}` : '', unsaved ? `${unsaved} unsaved file${unsaved > 1 ? 's' : ''}` : '', linkText].filter(Boolean).join(', ');
    const c = h('div.proj.ptint' + (active ? '.active' : ''), {
      role: 'tab', 'data-dir': dir, 'aria-selected': String(active), 'aria-label': label, tabindex: active ? '0' : '-1', draggable: String(!ideas && !activity()),
      title: ideas ? 'Chat and forum with no project' : App.tildify(dir), style: '--ph: ' + colorOf(dir),
      onclick: () => { if (active && !ideas) P.openIdeas(); else P.switchTo(dir); },
      onauxclick: (e) => { if (e.button === 1) P.close(dir); },
      oncontextmenu: (e) => { e.preventDefault(); App.menu(e.clientX, e.clientY, menu(dir, c)); },
      onkeydown: (e) => {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          const cards = [...el.querySelectorAll('.proj')];
          const next = cards[(cards.indexOf(c) + (e.key === 'ArrowDown' ? 1 : -1) + cards.length) % cards.length];
          if (next) next.focus();
        } else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); P.switchTo(dir); }
      },
      ondragstart: (e) => { if (ideas || activity()) { e.preventDefault(); return; } dragging = dir; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', dir); },
      ondragend: () => { dragging = null; el.querySelectorAll('.drop-before,.drop-after').forEach((x) => x.classList.remove('drop-before', 'drop-after')); /* Flush renders skipped during the drag. */ render(); },
      ondragover: (e) => {
        if (!dragging || dragging === dir) return;
        e.preventDefault();
        const r = c.getBoundingClientRect(), after = e.clientY > r.top + r.height / 2;
        c.classList.toggle('drop-after', after); c.classList.toggle('drop-before', !after);
      },
      ondragleave: () => c.classList.remove('drop-before', 'drop-after'),
      ondrop: (e) => {
        e.preventDefault();
        if (!dragging || dragging === dir) return;
        const after = c.classList.contains('drop-after');
        setGroup(dragging, groupOf(dir));
        P.list.splice(P.list.indexOf(dragging), 1);
        P.list.splice(P.list.indexOf(dir) + (after ? 1 : 0), 0, dragging);
        dragging = null;
        saveOrder();
      }
    },
    h('span.pmono', ideas ? '💡' : initials(name), cs.waiting ? h('i.m-wait') : jobs || working ? h('i.m-jobs') : cs.unread ? h('i.m-done') : issues ? h('i.m-issue') : (unsaved ? h('i.m-dirty') : null)),
    h('span.pinfo',
      h('span.prow', h('span.pname', name),
        links.length ? h('span.plink', { title: 'Connected to ' + links.map(App.basename).join(', '), onclick: (e) => { e.stopPropagation(); pickLinks(dir, c); }, html: LINK_ICON + links.length }) : null),
      clone ? h('span.pstat', clone.error ? 'Clone failed' : cloneText(clone)) : null,
      h('span.ppath', ideas ? 'Chat and forum' : App.tildify(App.dirname(dir))),
      stat.length ? h('span.pstat', stat) : null));
    return c;
  }

  function menu(dir, card) {
    if (App.isIdeas(dir)) return [
      dir !== App.project ? { label: 'Switch to Ideas', run: () => P.switchTo(dir) } : null,
      { label: 'Close Ideas', run: () => P.close(dir) }
    ];
    const g = groupOf(dir), near = members(g), i = near.indexOf(dir);
    return [
      dir !== App.project ? { label: 'Switch to project', run: () => P.switchTo(dir) } : null,
      { label: 'Project color…', run: () => pickColor(dir, card) },
      { label: 'Reveal in Finder', run: () => codeome.shell.reveal(dir) },
      { label: 'Copy path', run: () => navigator.clipboard.writeText(dir) },
      { label: 'Connect to projects…', run: () => pickLinks(dir, card) },
      dir === App.project && App.views.packages.r.detected && !App.views.packages.r.project ? { label: 'Set up as R project…', run: () => App.views.packages.setupRProject() } : null,
      ...(!activity() ? ['-'] : []),
      !activity() ? { label: 'Move up', disabled: i <= 0, run: () => move(dir, -1) } : null,
      !activity() ? { label: 'Move down', disabled: i >= near.length - 1, run: () => move(dir, 1) } : null,
      ...(!activity() ? ['-'] : []),
      ...App.cfg.projectGroups.filter((x) => !activity() && x !== g).map((x) => ({ label: `Move to ${x.name}`, run: () => moveTo(dir, x) })),
      !activity() ? { label: 'Move to a new group…', run: async () => { const x = await P.addGroup(); if (x) moveTo(dir, x); } } : null,
      !activity() && g ? { label: `Remove from ${g.name}`, run: () => moveTo(dir, null) } : null,
      '-',
      { label: 'Close project', key: App.uiText('⇧⌘W'), danger: true, run: () => P.close(dir) }
    ];
  }

  function move(dir, step) {
    // Within its group: the neighbours there are neighbours in P.list too.
    const near = members(groupOf(dir)), other = near[near.indexOf(dir) + step];
    if (!other) return;
    const i = P.list.indexOf(dir), j = P.list.indexOf(other);
    [P.list[i], P.list[j]] = [P.list[j], P.list[i]];
    saveOrder();
  }

  function applyCollapsed() {
    const c = !!App.cfg.ui.projectsCollapsed;
    document.getElementById('app').classList.toggle('proj-collapsed', c);
    const w = App.cfg.ui.projectsWidth;
    if (!c && w) document.documentElement.style.setProperty('--proj-w', w + 'px');
    else document.documentElement.style.removeProperty('--proj-w');
  }
  // A handle on the column's right edge sets its width; double-click restores the default.
  function initWidthHandle() {
    const grip = document.createElement('div');
    grip.className = 'proj-grip';
    grip.title = 'Drag to resize (double-click to reset)';
    el.after(grip);
    const MIN = 150, MAX = 420;
    grip.addEventListener('mousedown', (e) => {
      if (App.cfg.ui.projectsCollapsed) return;
      e.preventDefault();
      const left = el.getBoundingClientRect().left;
      const move = (ev) => {
        App.cfg.ui.projectsWidth = Math.round(Math.min(MAX, Math.max(MIN, ev.clientX - left)));
        applyCollapsed();
      };
      const up = () => {
        removeEventListener('mousemove', move); removeEventListener('mouseup', up);
        document.body.style.cursor = '';
        App.saveConfig(); App.views.editor.layout();
      };
      document.body.style.cursor = 'col-resize';
      addEventListener('mousemove', move); addEventListener('mouseup', up);
    });
    grip.addEventListener('dblclick', () => {
      delete App.cfg.ui.projectsWidth; App.saveConfig(); applyCollapsed(); App.views.editor.layout();
    });
  }
  function toggleCollapsed() {
    App.cfg.ui.projectsCollapsed = !App.cfg.ui.projectsCollapsed;
    App.saveConfig();
    applyCollapsed();
    render();
    App.views.editor.layout();
  }

  P.render = render;
})();
