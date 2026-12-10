(() => {
  function tabsFor(tab) {
    return [...tab.closest('[role=tablist]').querySelectorAll('[role=tab]')];
  }
  function select(tab) {
    for (const item of tabsFor(tab)) {
      const panel = document.getElementById(item.getAttribute('aria-controls'));
      if (!panel) continue;
      panel.hidden = item !== tab;
      item.tabIndex = item === tab ? 0 : -1;
      item.setAttribute('aria-selected', String(item === tab));
      item.classList.toggle('active', item === tab);
    }
  }
  document.addEventListener('click', (event) => {
    const tab = event.target.closest?.('[role=tablist] [role=tab][aria-controls]');
    if (tab) select(tab);
  });
  document.addEventListener('keydown', (event) => {
    const tab = event.target.closest?.('[role=tablist] [role=tab][aria-controls]');
    if (!tab) return;
    const tabs = tabsFor(tab);
    const index = tabs.indexOf(tab);
    const next = { ArrowLeft: (index + tabs.length - 1) % tabs.length, ArrowRight: (index + 1) % tabs.length, Home: 0, End: tabs.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    tabs[next].focus();
    tabs[next].click();
  });
  document.addEventListener('DOMContentLoaded', () => {
    window.lucide?.createIcons();
    for (const list of document.querySelectorAll('[role=tablist]')) {
      const tab = list.querySelector('[role=tab][aria-selected=true][aria-controls], [role=tab].active[aria-controls]') ?? list.querySelector('[role=tab][aria-controls]');
      if (tab) select(tab);
    }
  });
})();
