/**
 * Workers view: summary, parent -> helper tree, and killed workers.
 *
 * Contract: ui/CONTRACT.md sections 3 and 4.5.
 * DOM is built with createElement and textContent only.
 */
import * as fmt from '../utils/format.js';
import { announce } from '../utils/a11y.js';

const STATUS_LABEL = { working: 'Working', waiting: 'Waiting', stopped: 'Stopped', killed: 'Killed' };
const STATUS_RANK = { working: 0, waiting: 1, stopped: 2, killed: 3 };
const SHARD_RE = /^(.+)-(\d+)$/;

function fallbackIdle(seconds) {
  const total = Math.floor(Number(seconds));
  if (!Number.isFinite(total) || total < 0) return '';
  if (total < 60) return `${total}s`;
  if (total < 3600) return `${Math.floor(total / 60)}m ${total % 60}s`;
  return `${Math.floor(total / 3600)}h ${Math.floor((total % 3600) / 60)}m`;
}

function fallbackShortModel(spec) {
  if (!spec) return 'default';
  const parts = String(spec).split('/');
  return parts[parts.length - 1] || String(spec);
}

const formatIdle = typeof fmt.formatIdle === 'function' ? fmt.formatIdle : fallbackIdle;
const shortModel = typeof fmt.shortModel === 'function' ? fmt.shortModel : fallbackShortModel;
const truncateMiddle =
  typeof fmt.truncateMiddle === 'function' ? fmt.truncateMiddle : (s, n = 44) => String(s).slice(0, n);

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

function pickMembers(store, state, killed) {
  const selector = killed ? store.selectKilledMembers : store.selectActiveMembers;
  if (typeof selector === 'function') {
    try {
      const list = selector.call(store);
      if (Array.isArray(list)) return list;
    } catch {
      /* fall back below */
    }
  }
  return (state.members || []).filter(
    (m) => m && m.name !== 'coordinator' && (killed ? m.status === 'killed' : m.status !== 'killed'),
  );
}

function summaryText(active) {
  const counts = { working: 0, waiting: 0, stopped: 0 };
  for (const m of active) if (m.status in counts) counts[m.status] += 1;
  const parts = Object.keys(counts)
    .filter((key) => counts[key] > 0)
    .map((key) => `${counts[key]} ${key}`);
  return parts.length ? parts.join(', ') : 'No active workers';
}

function countTreeStatuses(nodes) {
  const counts = { working: 0, waiting: 0, stopped: 0, total: 0 };
  const visit = (list) => {
    for (const node of list) {
      const s = node.member.status;
      if (s in counts) counts[s] += 1;
      counts.total += 1;
      if (node.children.length) visit(node.children);
    }
  };
  visit(nodes);
  return counts;
}

function primaryStatus(counts) {
  if (counts.working > 0) return 'working';
  if (counts.waiting > 0) return 'waiting';
  return 'stopped';
}

function formatGroupCounts(counts) {
  const parts = [];
  if (counts.working > 0) parts.push(`${counts.working} working`);
  if (counts.waiting > 0) parts.push(`${counts.waiting} waiting`);
  if (counts.stopped > 0) parts.push(`${counts.stopped} stopped`);
  return parts.join(', ') || `${counts.total} total`;
}

/** Group sharded root workers (`<prefix>-1..k`) so each squad's status stands out first. */
function groupForest(forest) {
  const prefixCounts = new Map();
  for (const node of forest) {
    const match = SHARD_RE.exec(node.member.name);
    if (match) prefixCounts.set(match[1], (prefixCounts.get(match[1]) || 0) + 1);
  }

  const buckets = new Map();
  const entries = [];
  for (const node of forest) {
    const match = SHARD_RE.exec(node.member.name);
    const prefix = match && prefixCounts.get(match[1]) >= 2 ? match[1] : null;
    if (prefix) {
      let bucket = buckets.get(prefix);
      if (!bucket) {
        bucket = { key: prefix, label: prefix, nodes: [], grouped: true, order: entries.length };
        buckets.set(prefix, bucket);
        entries.push(bucket);
      }
      bucket.nodes.push(node);
    } else {
      entries.push({ key: node.member.name, label: node.member.name, nodes: [node], grouped: false, order: entries.length });
    }
  }

  for (const entry of entries) {
    entry.nodes.sort((a, b) => (STATUS_RANK[a.member.status] ?? 9) - (STATUS_RANK[b.member.status] ?? 9));
    entry.counts = countTreeStatuses(entry.nodes);
    entry.status = primaryStatus(entry.counts);
  }

  entries.sort((a, b) => {
    if (b.counts.working !== a.counts.working) return b.counts.working - a.counts.working;
    if (a.grouped !== b.grouped) return a.grouped ? -1 : 1;
    if (b.counts.waiting !== a.counts.waiting) return b.counts.waiting - a.counts.waiting;
    return a.order - b.order;
  });
  return entries;
}

/** Group members under their parent. Members with a missing parent are roots. */
function buildForest(members) {
  const byName = new Map(members.map((m) => [m.name, m]));
  const children = new Map();
  const roots = [];
  for (const m of members) {
    const parent = m.parent;
    if (parent && parent !== m.name && byName.has(parent)) {
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(m);
    } else {
      roots.push(m);
    }
  }
  const reached = new Set();
  const walk = (member, depth) => {
    reached.add(member.name);
    const kids = (children.get(member.name) || []).filter((kid) => !reached.has(kid.name));
    return { member, depth, children: kids.map((kid) => walk(kid, depth + 1)) };
  };
  const forest = roots.map((m) => walk(m, 0));
  // Parent cycles: show the rest at the root level.
  for (const m of members) if (!reached.has(m.name)) forest.push(walk(m, 0));
  return forest;
}

function formatRamGb(mb) {
  if (!Number.isFinite(mb) || mb <= 0) return '';
  const gb = mb / 1024;
  return gb >= 10 ? `${gb.toFixed(0)}G` : `${gb.toFixed(1)}G`;
}

function renderNodesStrip(nodes) {
  if (!Array.isArray(nodes) || nodes.length === 0) return null;
  const visible = nodes.filter((n) => n && (n.enabled || n.active_workers > 0 || n.transport === 'ssh'));
  if (!visible.length) return null;
  return el(
    'div',
    { class: 'ps-nodes-strip', role: 'region', 'aria-label': 'Cluster nodes' },
    visible.map((n) => {
      const status = n.status || 'unknown';
      const dotClass =
        status === 'online'
          ? 'ps-dot ps-dot--waiting'
          : status === 'offline'
            ? 'ps-dot ps-dot--killed'
            : 'ps-dot ps-dot--stopped';
      const mem = formatRamGb(n.mem_available_mb);
      const cap = n.enabled ? `${n.active_workers}/${n.max_workers}` : 'off';
      const metaText = status === 'offline' ? 'offline' : mem ? `${cap} ${mem}` : cap;
      const titleParts = [
        `${n.id} (${n.transport}${n.active_endpoint ? `: ${n.active_endpoint}` : n.host ? `: ${n.host}` : ''})`,
        `status: ${status}`,
        `workers: ${n.active_workers}/${n.max_workers}`,
      ];
      if (mem) titleParts.push(`free RAM: ${mem}${n.mem_total_mb ? ` / ${formatRamGb(n.mem_total_mb)}` : ''}`);
      return el(
        'span',
        { class: 'ps-node-pill', 'data-node': n.id, 'data-status': status, title: titleParts.join(' | ') },
        [
          el('span', { class: dotClass, 'aria-hidden': 'true' }),
          el('span', { class: 'ps-node-pill-name', text: n.id }),
          el('span', { class: 'ps-node-pill-meta', text: metaText }),
        ],
      );
    }),
  );
}

function shortBranch(branch) {
  const tail = String(branch).split('/').pop() || String(branch);
  return truncateMiddle(tail, 24);
}

function renderCard(m, state) {
  const status = STATUS_LABEL[m.status] ? m.status : 'stopped';
  const name = m.name;
  const selected = state.selectedWorker === name;
  const filtered = state.filters?.member === name;

  const card = el('div', {
    class: `ps-worker-card${selected ? ' is-selected' : ''}`,
    'data-name': name,
    'data-status': status,
  });

  const top = el('div', { class: 'ps-worker-top' }, [
    el('span', { class: `ps-dot ps-dot--${status}`, 'aria-hidden': 'true' }),
    el('button', {
      type: 'button',
      class: 'ps-worker-name',
      'data-action': 'open',
      'data-name': name,
      'data-focus-key': `open:${name}`,
      title: `Open details for ${name}`,
      text: name,
    }),
    el('span', { class: `ps-worker-status ps-worker-status--${status}`, text: STATUS_LABEL[status] }),
  ]);
  if (status === 'working') {
    const idle = formatIdle(m.idle_seconds);
    if (idle) top.append(el('span', { class: 'ps-worker-idle', title: `Last activity ${idle} ago`, text: idle }));
  }
  card.append(top);

  const previewText = status === 'working' ? m.activity || 'Working' : m.last_message;
  if (previewText) {
    card.append(
      el('p', {
        class: 'ps-worker-preview',
        'data-kind': status === 'working' ? 'activity' : 'message',
        title: previewText,
        text: previewText,
      }),
    );
  }

  const meta = el('div', { class: 'ps-worker-meta' }, [
    el('span', { class: 'ps-worker-model', title: m.model || 'Default model', text: shortModel(m.model) }),
  ]);
  const tags = [];
  const showNodeTag = m.node && (m.node !== 'local' || (Array.isArray(state.nodes) && state.nodes.length > 1));
  if (showNodeTag) {
    tags.push(
      el('span', {
        class: 'ps-tag ps-tag--node',
        title: `Node: ${m.node}`,
        text: m.node,
      }),
    );
  }
  if (m.workspace && m.workspace !== 'inherit') {
    const tagText = m.workspace === 'branch' && m.branch ? `branch ${shortBranch(m.branch)}` : m.workspace;
    tags.push(
      el('span', {
        class: `ps-tag ps-tag--${m.workspace}`,
        title: m.branch ? `${m.workspace}: ${m.branch}` : m.workspace,
        text: tagText,
      }),
    );
  }
  if (tags.length) {
    meta.append(el('span', { class: 'ps-worker-tags' }, tags));
  }
  card.append(meta);

  const actionsRow = el('div', { class: 'ps-worker-actions' });
  if (status !== 'killed') {
    actionsRow.append(
      el('button', {
        type: 'button',
        class: 'ps-btn ps-btn--ghost ps-btn--sm',
        'data-action': 'mention',
        'data-name': name,
        'data-focus-key': `mention:${name}`,
        'aria-label': `Mention ${name}`,
        text: '@Mention',
      }),
    );
  }
  actionsRow.append(
    el('button', {
      type: 'button',
      class: 'ps-btn ps-btn--ghost ps-btn--sm',
      'data-action': 'filter',
      'data-name': name,
      'data-focus-key': `filter:${name}`,
      'aria-pressed': filtered ? 'true' : 'false',
      'aria-label': filtered ? 'Clear board filter' : `Show posts for ${name} on the board`,
      text: filtered ? 'Clear filter' : 'Filter',
    }),
  );
  card.append(actionsRow);
  return card;
}

function renderNodes(nodes, state) {
  return nodes.map(({ member, depth, children }) => {
    const node = el('li', { class: 'ps-worker-node', 'data-depth': depth });
    node.style.setProperty('--depth', String(depth));
    node.append(renderCard(member, state));
    if (children.length) {
      node.append(el('ul', { class: 'ps-worker-children', role: 'list' }, renderNodes(children, state)));
    }
    return node;
  });
}

function renderEmpty(title, text, action, label) {
  const box = el('div', { class: 'ps-empty' }, [
    el('p', { class: 'ps-empty-title', text: title }),
    el('p', { class: 'ps-empty-text', text }),
  ]);
  if (action) {
    box.append(el('button', { type: 'button', class: 'ps-btn ps-btn--primary ps-btn--sm', 'data-action': action, text: label }));
  }
  return box;
}

export function mountWorkersView(container, { store, actions }) {
  let killedOpen = false;
  let lastSig = '';

  const summary = el('p', { class: 'ps-workers-summary' });
  const addBtn = el('button', {
    type: 'button',
    class: 'ps-btn ps-btn--primary ps-btn--sm',
    'data-action': 'add',
    'aria-label': 'Add worker',
    text: '+ Add',
  });
  const head = el('div', { class: 'ps-workers-head' }, [
    el('h2', { class: 'ps-workers-title sr-only', text: 'Workers' }),
    summary,
    addBtn,
  ]);
  const body = el('div', { class: 'ps-workers-body' });
  container.replaceChildren(head, body);

  const onClick = (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const button = target.closest('[data-action]');
    if (button && container.contains(button)) {
      const name = button.dataset.name || '';
      try {
        switch (button.dataset.action) {
          case 'open':
            actions.openWorkerDrawer(name);
            break;
          case 'mention':
            actions.mentionWorker(name);
            break;
          case 'filter':
            actions.filterByMember(store.getState().filters?.member === name ? '' : name);
            break;
          case 'add':
            actions.openSpawnDialog('worker');
            break;
          case 'new-swarm':
            actions.openSpawnDialog('swarm');
            break;
          case 'jump-group': {
            const groupKey = button.dataset.group || '';
            const section = groupKey
              ? [...body.querySelectorAll('.ps-worker-group')].find((elNode) => elNode.dataset.group === groupKey)
              : null;
            section?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
            break;
          }
          default:
            break;
        }
      } catch (err) {
        console.error('[pi-swarm] workers-view action failed.', err);
      }
      return;
    }
    if (target.closest('a, button, summary, input, select, textarea')) return;
    const card = target.closest('.ps-worker-card');
    if (!card || !container.contains(card)) return;
    const selection = typeof window !== 'undefined' && window.getSelection ? String(window.getSelection()) : '';
    if (selection) return;
    try {
      actions.openWorkerDrawer(card.dataset.name);
    } catch (err) {
      console.error('[pi-swarm] workers-view action failed.', err);
    }
  };
  container.addEventListener('click', onClick);

  function signature(state, active, killed) {
    const pick = (m) => [m.name, m.node, m.status, m.parent, m.model, m.workspace, m.branch, m.activity, m.idle_seconds, m.last_message];
    const pickNode = (n) => [n.id, n.status, n.enabled, n.active_workers, n.max_workers, n.mem_available_mb, n.active_endpoint];
    return JSON.stringify([
      state.hasSwarm,
      state.loading,
      state.selectedWorker,
      state.filters?.member || '',
      (state.nodes || []).map(pickNode),
      active.map(pick),
      killed.map(pick),
    ]);
  }

  function render(state, active, killed) {
    const focused = document.activeElement;
    const focusKey = focused && container.contains(focused) ? focused.getAttribute('data-focus-key') : null;

    const parts = [];
    const nodesStrip = renderNodesStrip(state.nodes);
    if (nodesStrip) parts.push(nodesStrip);
    if (!state.hasSwarm) {
      parts.push(
        state.loading
          ? renderEmpty('Loading workers...', 'Reading the swarm state.')
          : renderEmpty('No swarm yet', 'Start a swarm to see your team here.', 'new-swarm', 'New swarm'),
      );
    } else if (!active.length) {
      parts.push(renderEmpty('No workers yet', 'Add a worker to start on a task.', 'add', 'Add worker'));
    } else {
      const groups = groupForest(buildForest(active));
      const grouped = groups.filter((g) => g.grouped);
      const singles = groups.filter((g) => !g.grouped);

      if (grouped.length) {
        parts.push(
          el(
            'div',
            { class: 'ps-group-strip', role: 'region', 'aria-label': 'Worker groups' },
            grouped.map((g) =>
              el(
                'button',
                {
                  type: 'button',
                  class: 'ps-group-pill',
                  'data-action': 'jump-group',
                  'data-group': g.key,
                  'data-status': g.status,
                  title: `${g.label}: ${formatGroupCounts(g.counts)}`,
                },
                [
                  el('span', { class: `ps-dot ps-dot--${g.status}`, 'aria-hidden': 'true' }),
                  el('span', { class: 'ps-group-pill-name', text: g.label }),
                  el('span', { class: 'ps-group-pill-meta', text: `${g.counts.working}/${g.counts.total}` }),
                ],
              ),
            ),
          ),
        );
      }

      for (const g of grouped) {
        parts.push(
          el('section', { class: 'ps-worker-group', 'data-group': g.key, 'data-status': g.status }, [
            el('div', { class: 'ps-worker-group-head' }, [
              el('span', { class: `ps-dot ps-dot--${g.status}`, 'aria-hidden': 'true' }),
              el('span', { class: 'ps-worker-group-name', text: g.label }),
              el('span', { class: 'ps-worker-group-counts', text: formatGroupCounts(g.counts) }),
            ]),
            el('ul', { class: 'ps-worker-tree', role: 'list', 'aria-label': `${g.label} workers` }, renderNodes(g.nodes, state)),
          ]),
        );
      }

      if (singles.length) {
        parts.push(
          el(
            'ul',
            { class: 'ps-worker-tree', role: 'list', 'aria-label': 'Active workers' },
            renderNodes(
              singles.flatMap((g) => g.nodes),
              state,
            ),
          ),
        );
      }
    }

    if (state.hasSwarm && killed.length) {
      const details = el('details', { class: 'ps-killed-details' }, [
        el('summary', { text: `Killed (${killed.length})` }),
        el(
          'ul',
          { class: 'ps-worker-tree ps-worker-tree--killed', role: 'list', 'aria-label': 'Killed workers' },
          renderNodes(killed.map((member) => ({ member, depth: 0, children: [] })), state),
        ),
      ]);
      details.open = killedOpen;
      details.addEventListener('toggle', () => {
        killedOpen = details.open;
      });
      parts.push(details);
    }

    body.replaceChildren(...parts);

    if (focusKey) {
      for (const node of body.querySelectorAll('[data-focus-key]')) {
        if (node.getAttribute('data-focus-key') === focusKey) {
          node.focus({ preventScroll: true });
          break;
        }
      }
    }
  }

  let lastStatusByName = null;

  function announceStatusChanges(active, killed) {
    const next = new Map([...active, ...killed].map((m) => [m.name, m.status]));
    if (lastStatusByName) {
      for (const [name, status] of next) {
        const prev = lastStatusByName.get(name);
        if (prev === undefined) {
          announce(`${name} added, ${STATUS_LABEL[status] || status}.`);
        } else if (prev !== status) {
          announce(`${name} is now ${STATUS_LABEL[status] || status}.`);
        }
      }
      for (const name of lastStatusByName.keys()) {
        if (!next.has(name)) announce(`${name} removed.`);
      }
    }
    lastStatusByName = next;
  }

  function update(state = store.getState()) {
    if (!state) return;
    const active = state.hasSwarm ? pickMembers(store, state, false) : [];
    const killed = state.hasSwarm ? pickMembers(store, state, true) : [];

    summary.textContent = state.hasSwarm ? summaryText(active) : 'No swarm';
    addBtn.hidden = !state.hasSwarm;

    const sig = signature(state, active, killed);
    if (sig === lastSig) return;
    lastSig = sig;
    if (state.hasSwarm) announceStatusChanges(active, killed);
    render(state, active, killed);
  }

  function destroy() {
    container.removeEventListener('click', onClick);
    container.replaceChildren();
  }

  update(store.getState());
  return { update, destroy };
}
