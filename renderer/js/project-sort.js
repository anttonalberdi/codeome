(function () {
  function sortByActivity(dirs, getSignals) {
    const tier = (s) => {
      s = s || {};
      if (s.waiting > 0) return 3;
      if (s.unread > 0) return 2;
      if (s.working > 0 || s.jobs > 0 || s.subagents > 0 || s.codex > 0) return 1;
      return 0;
    };
    return dirs.map((dir, index) => ({ dir, index, tier: tier(getSignals(dir)) }))
      .sort((a, b) => b.tier - a.tier || a.index - b.index).map((item) => item.dir);
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = { sortByActivity };
  if (typeof window !== 'undefined') window.ProjectSort = { sortByActivity };
})();
