/**
 * Header row for the Pi Swarm panel.
 *
 * Contract: ui/CONTRACT.md sections 2, 3 and 4.5.
 * One compact row: brand (current swarm title + live status), two tabs,
 * and two icon actions. DOM is built with createElement and textContent only.
 */
import { setupRovingTabindex, announce } from '../utils/a11y.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

const ICON_PATHS = {
  plus: ['M8 3.5v9', 'M3.5 8h9'],
  refresh: ['M13 8a5 5 0 1 1-1.46-3.54', 'M13 2.75V5.5h-2.75'],
};

const TAB_DEFS = [
  { id: 'workers', label: 'Workers', panel: 'view-workers' },
  { id: 'live', label: 'Live', panel: 'view-live' },
];

function svgIcon(name, size = 16) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.6');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  for (const d of ICON_PATHS[name] || []) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children) if (child) node.append(child);
  return node;
}

function badgeText(count) {
  return count > 99 ? '99+' : String(count);
}

function liveStatus(state) {
  if (state.pollStatus === 'error') return 'error';
  if (!state.pollEnabled || state.pollStatus === 'paused') return 'paused';
  return 'live';
}

function unreadCount(store) {
  try {
    const value = typeof store.selectUnreadBoardCount === 'function' ? store.selectUnreadBoardCount() : 0;
    return Number.isFinite(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

function formatSwarmOptionLabel(item) {
  const title = item.title || item.swarm_id || 'Swarm';
  const working = Number.isFinite(item.working_workers) ? item.working_workers : null;
  const active = Number.isFinite(item.active_workers) ? item.active_workers : null;
  if (working !== null && working > 0) return `${title} (${working} working)`;
  if (active !== null && active > 0) return `${title} (${active} active)`;
  if (active === 0) return `${title} (done)`;
  return title;
}

export function mountHeaderNav(container, { store, actions }) {
  /* Brand: current swarm title (or selector when multiple swarms exist), plus live status button. */
  const titleEl = el('span', { class: 'ps-swarm-title' });
  const swarmSelect = el('select', { class: 'ps-swarm-select', 'aria-label': 'Active swarm', hidden: true });
  let swarmOptionsSig = '';
  const onSwarmChange = () => {
    if (swarmSelect.value) actions.switchSwarm(swarmSelect.value);
  };
  swarmSelect.addEventListener('change', onSwarmChange);

  const liveDot = el('span', { class: 'ps-live-dot', 'aria-hidden': 'true' });
  const liveLabel = el('span', { class: 'ps-live-label' });
  const liveBtn = el('button', { type: 'button', class: 'ps-live-btn' }, [liveDot, liveLabel]);
  liveBtn.addEventListener('click', () => actions.togglePoll());

  const brand = el('div', { class: 'ps-brand' }, [titleEl, swarmSelect, liveBtn]);

  /* Tabs: only Live and Workers. */
  const tabs = el('div', { class: 'ps-tabs', role: 'tablist', 'aria-label': 'Views' });
  const tabRefs = new Map();
  for (const def of TAB_DEFS) {
    const label = el('span', { class: 'ps-tab-label', text: def.label });
    const badge = el('span', { class: 'ps-tab-badge', 'aria-hidden': 'true', hidden: true });
    const tab = el(
      'button',
      {
        type: 'button',
        class: 'ps-tab',
        id: `tab-${def.id}`,
        role: 'tab',
        'aria-controls': def.panel,
        'aria-selected': 'false',
        tabindex: '-1',
        'data-tab': def.id,
      },
      [label, badge],
    );
    tabRefs.set(def.id, { tab, badge, label: def.label });
    tabs.append(tab);
  }
  const onTabClick = (event) => {
    const tab = event.target.closest('[role="tab"]');
    if (tab && tabs.contains(tab)) actions.setTab(tab.dataset.tab);
  };
  tabs.addEventListener('click', onTabClick);
  const teardownRoving = setupRovingTabindex(tabs, '[role="tab"]', {
    orientation: 'horizontal',
    onSelect: (item) => {
      if (item && item.dataset.tab && store.getState().activeTab !== item.dataset.tab) {
        actions.setTab(item.dataset.tab);
      }
    },
  });

  /* Actions: add and refresh. */
  const addBtn = el('button', { type: 'button', class: 'ps-icon-btn ps-add-btn' }, [svgIcon('plus')]);
  addBtn.addEventListener('click', () => {
    actions.openSpawnDialog(store.getState().hasSwarm ? 'worker' : 'swarm');
  });

  const refreshBtn = el(
    'button',
    { type: 'button', class: 'ps-icon-btn ps-refresh-btn', 'aria-label': 'Refresh', title: 'Refresh' },
    [svgIcon('refresh')],
  );
  refreshBtn.addEventListener('click', () => {
    refreshBtn.classList.add('is-busy');
    Promise.resolve()
      .then(() => actions.refresh())
      .then(() => announce('Refreshed.'))
      .catch((err) => announce(`Refresh failed${err && err.message ? `: ${err.message}` : '.'}`, 'assertive'))
      .finally(() => refreshBtn.classList.remove('is-busy'));
  });

  const headerActions = el('div', { class: 'ps-header-actions' }, [addBtn, refreshBtn]);
  const row = el('div', { class: 'ps-header-row' }, [brand, tabs, headerActions]);
  container.replaceChildren(row);

  function updateBrand(state) {
    const swarms = Array.isArray(state.swarms) ? state.swarms.filter((s) => s && typeof s.swarm_id === 'string' && s.swarm_id) : [];
    const multi = swarms.length > 1;
    const title = state.swarm?.title || (state.hasSwarm ? state.activeSwarmId : '') || 'Pi Swarm';
    titleEl.textContent = title;
    titleEl.hidden = multi;
    swarmSelect.hidden = !multi;
    if (state.swarm?.repo_root) {
      titleEl.title = state.swarm.repo_root;
      swarmSelect.title = state.swarm.repo_root;
    } else {
      titleEl.removeAttribute('title');
      swarmSelect.removeAttribute('title');
    }

    if (multi) {
      const sig = swarms
        .map((s) => `${s.swarm_id}\u0000${formatSwarmOptionLabel(s)}`)
        .join('\u0001');
      if (sig !== swarmOptionsSig) {
        swarmOptionsSig = sig;
        swarmSelect.replaceChildren(
          ...swarms.map((s) =>
            el('option', {
              value: s.swarm_id,
              text: formatSwarmOptionLabel(s),
            }),
          ),
        );
      }
      if (state.activeSwarmId && swarmSelect.value !== state.activeSwarmId) {
        swarmSelect.value = state.activeSwarmId;
      }
    } else {
      swarmOptionsSig = '';
    }

    const status = liveStatus(state);
    const working = state.counts?.working || 0;
    liveBtn.dataset.status = status;
    liveDot.dataset.status = status;
    let label = 'Live';
    let hint = 'Live updates on. Select to pause.';
    if (status === 'error') {
      label = 'Error';
      hint = `Update error${state.error ? `: ${state.error}` : ''}. Select to retry.`;
    } else if (status === 'paused') {
      label = 'Paused';
      hint = 'Updates paused. Select to resume.';
    } else if (working > 0) {
      label = `${working} working`;
      hint = `Live updates on, ${working} working. Select to pause.`;
    }
    liveLabel.textContent = label;
    liveBtn.setAttribute('aria-label', hint);
    liveBtn.title = hint;
  }

  function updateTabs(state) {
    const active = state.activeTab === 'live' ? 'live' : 'workers';
    for (const [id, ref] of tabRefs) {
      const selected = id === active;
      ref.tab.setAttribute('aria-selected', selected ? 'true' : 'false');
      ref.tab.setAttribute('tabindex', selected ? '0' : '-1');
    }

    const live = tabRefs.get('live');
    const unread = active === 'live' ? 0 : unreadCount(store);
    live.badge.hidden = unread === 0;
    live.badge.textContent = unread ? badgeText(unread) : '';
    live.badge.dataset.kind = 'unread';
    if (unread) live.tab.setAttribute('aria-label', `Live, ${unread} unread`);
    else live.tab.removeAttribute('aria-label');

    const workers = tabRefs.get('workers');
    const activeCount = state.counts?.active || 0;
    workers.badge.hidden = activeCount === 0;
    workers.badge.textContent = activeCount ? badgeText(activeCount) : '';
    workers.badge.dataset.kind = 'count';
    if (activeCount) workers.tab.setAttribute('aria-label', `Workers, ${activeCount} active`);
    else workers.tab.removeAttribute('aria-label');
  }

  function updateActions(state) {
    const label = state.hasSwarm ? 'Add worker' : 'New swarm';
    addBtn.setAttribute('aria-label', label);
    addBtn.title = label;
  }

  function update(state = store.getState()) {
    if (!state) return;
    updateBrand(state);
    updateTabs(state);
    updateActions(state);
  }

  function destroy() {
    teardownRoving();
    tabs.removeEventListener('click', onTabClick);
    swarmSelect.removeEventListener('change', onSwarmChange);
    container.replaceChildren();
  }

  update(store.getState());
  return { update, destroy };
}
