// Browser tab: web pages in native views that the main process (main/browser.js) lays over `host`. The sign-ins live
// in a persistent profile shared by every project. The "Agent controlling" badge shows while an agent is using the
// browser of this project; Pause makes every agent tool call fail until Take over is clicked again (the state lives
// in the main process, per project).
(function () {
  const h = App.h;
  const B = {};
  App.views.browser = B;

  B.open = () => App.views.editor.openCustom({
    key: 'browser', title: 'Browser', badge: 'Web',
    render: (el, tab) => {
      const project = App.project;
      const host = h('div', { style: { flex: 1, minHeight: 0 } });
      let pages = [], active = null, editing = false;
      const strip = h('div.toolbar');
      const back = h('button.btn.small', { title: 'Back', 'aria-label': 'Back', onclick: () => codeome.browser.history(tab.id, 'back') }, '←');
      const fwd = h('button.btn.small', { title: 'Forward', 'aria-label': 'Forward', onclick: () => codeome.browser.history(tab.id, 'forward') }, '→');
      const reload = h('button.btn.small', { title: 'Reload', 'aria-label': 'Reload', onclick: () => codeome.browser.history(tab.id, 'reload') }, '↻');
      const url = h('input.grow', { type: 'text', placeholder: 'Search or enter an address', 'aria-label': 'Address', spellcheck: false,
        onfocus: () => { editing = true; url.select(); }, onblur: () => { editing = false; paintUrl(); },
        onkeydown: async (e) => {
          if (e.key === 'Escape') { url.blur(); return; }
          if (e.key !== 'Enter') return;
          const r = await codeome.browser.navigate(tab.id, url.value);
          if (r.error) status.textContent = r.error; else { status.textContent = ''; url.blur(); }
        } });
      const status = h('span.hint');
      // The agent's presence: tab.agentControl.set(on, paused) is driven by the main process (browser:agent).
      const badge = h('span.hint', { hidden: true }, 'Agent controlling');
      const pause = h('button.btn.small', { hidden: true, title: 'Stop the agent from using the browser until you hand it back', onclick: () => tab.agentControl && tab.agentControl.toggle() }, 'Pause');
      tab.agentControl = {
        on: false, paused: false,
        set(on, paused) {
          this.on = !!on; this.paused = !!paused;
          badge.hidden = !this.on || this.paused; badge.textContent = 'Agent controlling'; pause.hidden = !this.on;
          pause.textContent = this.paused ? 'Take over' : 'Pause';
          if (this.paused) { status.textContent = 'Agent paused: you are in control.'; } else if (status.textContent.startsWith('Agent paused')) status.textContent = '';
        },
        // Pausing is decided in the main process; its answer sets the buttons.
        toggle() { codeome.browser.pause(project, !this.paused).then((s) => s && this.set(s.on, s.paused)); }
      };
      el.append(h('div.toolbar', back, fwd, reload, url, status, badge, pause), strip, host);

      const paintUrl = () => { const p = pages.find((x) => x.pageId === active); if (p && !editing) url.value = p.url === 'about:blank' ? '' : p.url; };
      const paint = () => {
        const p = pages.find((x) => x.pageId === active);
        back.disabled = !(p && p.canGoBack); fwd.disabled = !(p && p.canGoForward);
        strip.innerHTML = '';
        strip.append(...pages.map((x) => h('span', { style: { display: 'inline-flex', gap: '2px' } },
          h('button.btn.small' + (x.pageId === active ? '.active' : ''), { title: x.url, onclick: () => codeome.browser.switchPage(tab.id, x.pageId) }, (x.loading ? '… ' : '') + (x.title || x.url || 'New page').slice(0, 28)),
          pages.length > 1 ? h('button.btn.small.ghost', { title: 'Close page', 'aria-label': 'Close page', onclick: () => codeome.browser.closePage(tab.id, x.pageId) }, '×') : null)),
          h('button.btn.small.ghost', { title: 'New page', 'aria-label': 'New page', onclick: () => codeome.browser.newPage(tab.id, '').then(() => url.focus()) }, '+'));
        paintUrl();
      };

      // The pages are native views above the DOM: hidden whenever the tab is not shown, a dialog, menu or popover is up,
      // or a page such as Settings covers the editor; room is made for toasts and tooltips.
      const layers = ['overlay', 'menu-pop'].map((id) => document.getElementById(id));
      const place = () => {
        const r = host.getBoundingClientRect();
        const covered = () => !host.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
        const shown = host.isConnected && r.width > 0 && r.height > 0 && layers.every((l) => l.hidden) && !document.querySelector('.popover') && !covered();
        let { x, y, width, height } = r;
        const over = (e) => { const b = e && e.getBoundingClientRect(); return b && b.width && b.height && b.left < x + width && b.right > x && b.top < y + height && b.bottom > y ? b : null; };
        const toasts = over(document.getElementById('toasts'));
        if (toasts && toasts.top > y) height = toasts.top - 8 - y;
        const tip = over(document.getElementById('tip'));
        if (tip) { const d = tip.bottom + 4 - y; if (d > 0 && d < height) { y += d; height -= d; } }
        codeome.browser.place(tab.id, shown && height > 0 ? { x, y, width, height } : null);
      };
      const ro = new ResizeObserver(place); ro.observe(host);
      const mo = new MutationObserver(place); for (const l of layers) mo.observe(l, { attributes: true, attributeFilter: ['hidden'] });
      mo.observe(document.body, { childList: true });
      mo.observe(document.getElementById('toasts'), { childList: true });
      mo.observe(document.getElementById('app'), { attributes: true, attributeFilter: ['class'] });
      window.addEventListener('resize', place);
      const off = codeome.browser.onState((s) => { if (s.id !== tab.id) return; pages = s.pages; active = s.active; paint(); });
      const offAgent = codeome.browser.onAgent((s) => { if (s.project === project) tab.agentControl.set(s.on, s.paused); });
      codeome.browser.agentState(project).then((s) => { if (s) tab.agentControl.set(s.on, s.paused); }).catch(() => {});
      const offDl = codeome.browser.onDownload((d) => { if (d.id === tab.id) App.toast(d.state === 'completed' ? 'Downloaded to ' + d.file : 'Download ' + d.state + '.'); });
      tab.layout = place;
      tab.onClose = () => { ro.disconnect(); mo.disconnect(); window.removeEventListener('resize', place); off(); offAgent(); offDl(); codeome.browser.close(tab.id); };
      codeome.browser.open(tab.id, App.project).then(() => { place(); setTimeout(() => url.focus(), 50); });
    }
  });
  // An agent asked for a page while no Browser tab was open: open one (the same as the Browser command).
  // Only for the project the chat belongs to: another project's chat never gets a tab opened in this one.
  codeome.browser.onEnsure((e) => { if (!App.isIdeas() && (!e || !e.project || e.project === App.project)) B.open(); });
})();
