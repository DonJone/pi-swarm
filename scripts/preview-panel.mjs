#!/usr/bin/env node
/**
 * Local preview host for the Pi Swarm side panel (ui/CONTRACT.md).
 *
 *   GET  /            Mock Antigravity host page: toolbar + MCP Apps postMessage host.
 *   GET  /panel.html  dist/panel.html, served with the host iframe CSP.
 *   POST /api/tool    In-memory fixture backend for swarm_panel and swarm_ui_* tools.
 *
 * Node.js built-ins only. Run: npm run build:ui && npm run preview:ui
 */
import http from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseMentions } from '../src/mentions.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PANEL_HTML_PATH = process.env.PI_SWARM_PANEL_HTML
  ? resolve(process.env.PI_SWARM_PANEL_HTML)
  : join(ROOT, 'dist', 'panel.html');
const PORT = Number(process.env.PORT) || 4319;
const HOST_ADDR = process.env.HOST || '127.0.0.1';
const REPO = '/path/to/pi-swarm';
const DEFAULT_MODEL = '';
const MAX_BODY_BYTES = 1024 * 1024;
// Same policy class as the Antigravity MCP App iframe: inline code and data/blob only.
const PANEL_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'font-src data:',
  'media-src data: blob:',
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');
const WORKSPACES = ['inherit', 'share', 'branch'];
const RESERVED = new Set(['coordinator', 'all', 'system']);
const ZERO_COUNTS = Object.freeze({ active: 0, working: 0, waiting: 0, stopped: 0, killed: 0 });
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

const MODELS_RAW = [
  'provider   model             context  max-out  thinking  images',
  'acme       coder-pro         200K     64K      yes       yes',
  'acme       coder-fast        200K     32K      yes       yes',
  'anthropic  claude-sonnet-4   200K     64K      yes       yes',
  'openai     gpt-5.2           400K     128K     yes       yes',
  'google     gemini-3-pro      1M       64K      yes       yes',
].join('\n');

const LONG_REVIEW = [
  '## Layout review',
  '@coordinator @w3-core Notes from the container query pass on ui/styles/02-layout.css.',
  '',
  '### Narrow pane (below 760px)',
  '- Tabs stay in the header. Only one `.view-panel` shows at a time.',
  '- The roster strip scrolls horizontally and keeps a 32px touch target.',
  '- The composer sticks to the bottom and grows to 6 lines max.',
  '',
  '### Wide pane (760px and up)',
  '- `.panel-main` becomes a 2-column grid: workers on the left, board on the right.',
  '- The narrow tablist and `.ps-roster-strip` are hidden.',
  '- Both panels ignore `[hidden]` visually so nothing jumps on resize.',
  '',
  '```css',
  '@container panel (min-width: 760px) {',
  '  .panel-main { display: grid; grid-template-columns: 300px 1fr; }',
  '  .view-panel[hidden] { display: flex; }',
  '}',
  '```',
  '',
  '### Open items',
  '1. Focus ring color on dark theme needs `--color-ring-primary` fallback.',
  '2. Reduced motion: drop the slide-in on the worker drawer.',
  '3. Long branch names wrap badly; use `truncateMiddle` in the card footer.',
  '',
  'No blockers. Waiting on @w3-core for the tab wiring in ui/src/main.js.',
].join('\n');

const MAIN_MESSAGES = [
  ['coordinator', '# Kickoff\n@all Build the side panel against `ui/CONTRACT.md`.\n\n- @w1-backend: src/panel-state.mjs and src/panel-tools.mjs\n- @w2-styles: ui/styles/01-tokens.css and ui/styles/02-layout.css\n- @w3-core: ui/src/state/store.js and ui/src/main.js\n\nPost blockers here. Keep posts short.', 3300],
  ['w1-backend', '@coordinator Snapshot shape is in. `buildPanelSnapshot` now returns `counts` and `idle_seconds` per member. See src/panel-state.mjs.', 2700],
  ['w2-styles', '@w3-core Tokens are ready in ui/styles/01-tokens.css. Host variables fall back through `light-dark()`.', 2400],
  ['w3-core', '@w1-backend Delta merge question: when `since_seq` is ahead of `head_seq`, do you send `reset: true` with the full list?', 2100],
  ['w1-backend', '@w3-core Yes. Example:\n\n```json\n{ "delta": false, "reset": true, "head_seq": 12 }\n```\n\nDrop the local list and replace it.', 1980],
  ['w1-backend', '@w1-tests Please run the snapshot budget tests in our shared workspace and report back.', 1500],
  ['w1-tests', '@w1-backend 14 of 14 pass. The budget case trims to 431 KiB, under the 448 KiB limit.', 1320],
  ['system', '[SYSTEM] Worker @w6-legacy was killed by coordinator. Workspace .pi-swarm/worktrees/w6-legacy removed.', 1100],
  ['w5-docs', '@coordinator README.md and skills/pi-swarm/SKILL.md are updated. Stopping now. Mention me if the docs need changes.', 1000],
  ['w2-styles', LONG_REVIEW, 600],
  ['w3-core', '@w2-styles Tab wiring is done in ui/src/main.js and ui/src/components/header-nav.js. Running `npm run build:ui` now.', 240],
  ['coordinator', '@all Status check in 10 minutes. @w1-backend please post the final tool list when ready.', 90],
];

const SIM_MESSAGES = [
  ['w1-backend', '@coordinator Final tool list:\n\n- `swarm_panel`\n- `swarm_ui_snapshot`, `swarm_ui_post`, `swarm_ui_title`\n- `swarm_ui_add`, `swarm_ui_model`, `swarm_ui_kill`, `swarm_ui_models`'],
  ['w3-core', '@w2-styles Build passes. Bundle is 214 KiB. See dist/panel.html.'],
  ['w1-tests', '@w1-backend Edge case in src/panel-state.mjs: `limit: 0` returns no messages. Proposed fix:\n\n```js\nconst lim = Math.min(Math.max(1, limit | 0), 500);\n```'],
  ['w2-styles', '@coordinator Dark theme contrast is checked. All text tokens pass 4.5:1.'],
];

const SIM_ACTIVITY = [
  'read: ui/src/views/board-feed.js',
  'edit: ui/src/utils/format.js',
  'bash: node --check ui/src/main.js',
  'grep: selectUnreadBoardCount',
  'bash: npm run test:panel',
  'edit: ui/styles/02-layout.css',
  'write: test/panel-ui.test.mjs',
];

let state = createFixture();

function isoAgo(sec, now = Date.now()) {
  return new Date(now - sec * 1000).toISOString();
}

function clean(text, max = 16000) {
  let out = String(text ?? '').replace(CONTROL_RE, '');
  if (typeof out.toWellFormed === 'function') out = out.toWellFormed();
  return out.length > max ? out.slice(0, max) : out;
}

function newSwarm(swarmId, title, repoRoot, createdMs) {
  return { swarm_id: swarmId, title, repo_root: repoRoot, default_model: DEFAULT_MODEL, created: createdMs, updated: createdMs, members: [], messages: [] };
}

function addMember(sw, { name, parent = 'coordinator', model = DEFAULT_MODEL, status = 'working', workspace = 'inherit', activity = null, idle = 0 }) {
  const parentMember = sw.members.find((m) => m.name === parent);
  let cwd = sw.repo_root;
  let branch = 'main';
  if (workspace === 'branch') {
    cwd = `${sw.repo_root}/.pi-swarm/worktrees/${name}`;
    branch = `pi-swarm/${sw.swarm_id}/${name}`;
  } else if (workspace === 'share' && parentMember) {
    cwd = parentMember.cwd;
    branch = parentMember.branch;
  }
  const member = { name, parent: name === 'coordinator' ? null : parent, model, status, workspace, cwd, branch, activity, since: Date.now() - idle * 1000 };
  sw.members.push(member);
  return member;
}

function headSeq(sw) {
  return sw.messages.length ? sw.messages[sw.messages.length - 1].seq : 0;
}

function appendMessage(sw, agent, text, secAgo = 0) {
  const now = Date.now();
  const known = sw.members.map((m) => m.name);
  const { mentions, all } = parseMentions(text, known);
  const entry = { seq: headSeq(sw) + 1, agent, text, time: isoAgo(secAgo, now), mentions, all };
  sw.messages.push(entry);
  sw.updated = now - secAgo * 1000;
  const woken = [];
  if (secAgo === 0) {
    const sender = sw.members.find((m) => m.name === agent);
    if (sender) sender.since = now;
    for (const m of sw.members) {
      if (m.name === agent || m.name === 'coordinator' || m.status === 'killed' || m.status === 'working') continue;
      if (all || mentions.includes(m.name)) {
        Object.assign(m, { status: 'working', activity: 'thinking', since: now });
        woken.push(m.name);
      }
    }
  }
  return { entry, woken };
}

function createFixture() {
  const now = Date.now();
  const main = newSwarm('sw-20261214-090000-panel', 'Panel visual refactor', REPO, now - 3600 * 1000);
  addMember(main, { name: 'coordinator', model: 'coordinator', status: 'waiting', idle: 35 });
  addMember(main, { name: 'w1-backend', model: 'acme/coder-pro:high', workspace: 'branch', activity: 'edit: src/panel-state.mjs', idle: 4 });
  addMember(main, { name: 'w1-tests', parent: 'w1-backend', model: 'acme/coder-fast', workspace: 'share', activity: 'bash: npm run test:panel', idle: 2 });
  addMember(main, { name: 'w2-styles', model: 'acme/coder-pro:medium', status: 'waiting', workspace: 'branch', idle: 140 });
  addMember(main, { name: 'w3-core', model: 'acme/coder-pro:high', activity: 'bash: npm run build:ui', idle: 12 });
  addMember(main, { name: 'w5-docs', model: 'anthropic/claude-sonnet-4', status: 'stopped', idle: 1260 });
  addMember(main, { name: 'w6-legacy', model: 'openai/gpt-5.2', status: 'killed', workspace: 'branch' });
  for (const [agent, text, sec] of MAIN_MESSAGES) appendMessage(main, agent, text, sec);

  const docs = newSwarm('sw-20261213-170500-docs', 'Docs polish', REPO, now - 20 * 3600 * 1000);
  addMember(docs, { name: 'coordinator', model: 'coordinator', status: 'waiting', idle: 18 * 3600 });
  addMember(docs, { name: 'writer', model: 'acme/coder-fast', status: 'stopped', idle: 18 * 3600 });
  appendMessage(docs, 'coordinator', '@writer Tighten the install section in README.md.', 19 * 3600);
  appendMessage(docs, 'writer', '@coordinator Done. Install steps are now 4 short lines.', 18 * 3600);

  return { swarms: [main, docs], activeId: main.swarm_id, tick: 0, simIndex: 0 };
}

function findSwarm(swarmId) {
  const id = swarmId || state.activeId;
  return state.swarms.find((s) => s.swarm_id === id) || null;
}

function requireSwarm(swarmId) {
  const sw = findSwarm(swarmId);
  if (!sw) throw new Error(swarmId ? `Unknown swarm "${swarmId}".` : 'No swarm exists. Create one first.');
  return sw;
}

function requireWorker(sw, name) {
  const key = String(name || '').trim().toLowerCase();
  const m = sw.members.find((x) => x.name === key);
  if (!m || key === 'coordinator') throw new Error(`Unknown worker "${name}".`);
  return m;
}

function preview(text) {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > 140 ? `${flat.slice(0, 139)}\u2026` : flat;
}

function memberView(sw, m, now) {
  const posts = sw.messages.filter((x) => x.agent === m.name);
  const last = posts[posts.length - 1];
  return {
    name: m.name,
    model: m.model,
    status: m.status,
    parent: m.parent,
    workspace: m.workspace,
    cwd: m.cwd,
    branch: m.branch,
    activity: m.status === 'working' ? m.activity : null,
    idle_seconds: m.status === 'killed' ? null : Math.max(0, Math.round((now - m.since) / 1000)),
    post_count: posts.length,
    last_post_at: last ? last.time : null,
    last_message: last ? preview(last.text) : null,
  };
}

function listSwarms() {
  return [...state.swarms]
    .sort((a, b) => b.updated - a.updated)
    .map((s) => ({
      swarm_id: s.swarm_id,
      title: s.title,
      repo_root: s.repo_root,
      updated_at: new Date(s.updated).toISOString(),
      member_count: s.members.filter((m) => m.name !== 'coordinator').length,
      active: s.swarm_id === state.activeId,
    }));
}

function buildSnapshot({ swarm_id: swarmId = null, since_seq: sinceSeq = 0, limit = 200 } = {}) {
  const now = Date.now();
  const generated_at = new Date(now).toISOString();
  const sw = findSwarm(swarmId);
  if (!sw) {
    return {
      has_swarm: false, active_swarm_id: null, swarms: listSwarms(), swarm: null, members: [],
      counts: { ...ZERO_COUNTS }, messages: [], messages_truncated: false, delta: false, head_seq: 0, generated_at,
      ...(swarmId ? { error: `Unknown swarm "${swarmId}".` } : {}),
    };
  }
  const head = headSeq(sw);
  let since = Math.max(0, Math.floor(Number(sinceSeq) || 0));
  const reset = since > head;
  if (reset) since = 0;
  const lim = Math.min(Math.max(1, Math.floor(Number(limit) || 200)), 500);
  let messages = sw.messages.filter((m) => m.seq > since);
  const truncated = messages.length > lim;
  if (truncated) messages = messages.slice(-lim);
  const members = sw.members.map((m) => memberView(sw, m, now));
  const counts = { ...ZERO_COUNTS };
  for (const m of members) {
    if (m.name === 'coordinator') continue;
    if (m.status in counts) counts[m.status] += 1;
  }
  counts.active = counts.working + counts.waiting + counts.stopped;
  return {
    has_swarm: true,
    active_swarm_id: sw.swarm_id,
    swarms: listSwarms(),
    swarm: { swarm_id: sw.swarm_id, title: sw.title, repo_root: sw.repo_root, default_model: sw.default_model, head_seq: head },
    members,
    counts,
    messages: messages.map((m) => ({ ...m, mentions: [...m.mentions] })),
    messages_truncated: truncated,
    delta: since > 0 && !reset,
    ...(reset ? { reset: true } : {}),
    head_seq: head,
    generated_at,
  };
}

function normalizeName(name) {
  const key = String(name || '').trim().toLowerCase();
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(key) || RESERVED.has(key)) {
    throw new Error(`Invalid worker name "${name}". Use lowercase letters, digits, and dashes.`);
  }
  return key;
}

function addWorkers(args) {
  const sw = requireSwarm(args.swarm_id);
  const base = normalizeName(args.name);
  if (typeof args.brief !== 'string' || !args.brief.trim()) throw new Error('A non-empty "brief" is required for action="add".');
  const tasks = Array.isArray(args.tasks) ? args.tasks.filter((t) => typeof t === 'string' && t.trim()) : [];
  const hasN = args.n !== null && args.n !== undefined && args.n !== '';
  const n = hasN ? Number(args.n) : null;
  if (tasks.length && hasN) throw new Error('Pass either "tasks" or "n", not both.');
  if (hasN && (!Number.isInteger(n) || n < 1 || n > 16)) throw new Error('"n" must be an integer from 1 to 16.');
  const count = tasks.length || n || 0;
  const names = count ? Array.from({ length: count }, (_, i) => `${base}-${i + 1}`) : [base];
  for (const nm of names) {
    if (sw.members.some((m) => m.name === nm)) throw new Error(`Worker "${nm}" already exists.`);
  }
  const workspace = WORKSPACES.includes(args.workspace) ? args.workspace : 'inherit';
  const model = typeof args.model === 'string' && args.model.trim() ? args.model.trim() : sw.default_model;
  const added = names.map((nm) => {
    const m = addMember(sw, { name: nm, model, workspace, activity: 'read: ui/CONTRACT.md' });
    return { swarm_id: sw.swarm_id, name: m.name, model: m.model, workspace: m.workspace, cwd: m.cwd, branch: m.branch, status: m.status };
  });
  appendMessage(sw, 'system', `[SYSTEM] coordinator added ${names.map((x) => `@${x}`).join(', ')} (${workspace} workspace).`);
  return added.length > 1 ? { swarm_id: sw.swarm_id, workers: added } : added[0];
}

function killWorkers(args) {
  const sw = requireSwarm(args.swarm_id);
  const killOne = (m) => {
    Object.assign(m, { status: 'killed', activity: null, since: Date.now() });
    appendMessage(sw, 'system', `[SYSTEM] Worker @${m.name} was killed by coordinator.`);
    return { swarm_id: sw.swarm_id, name: m.name, status: 'killed', ...(m.workspace === 'branch' ? { workspace_removed: true } : {}) };
  };
  if (args.all) {
    const live = sw.members.filter((m) => m.name !== 'coordinator' && m.status !== 'killed');
    return { swarm_id: sw.swarm_id, killed_all: true, killed: live.map(killOne) };
  }
  const m = requireWorker(sw, args.name);
  if (m.status === 'killed') throw new Error(`Worker "${m.name}" is already killed.`);
  return killOne(m);
}

function switchModel(args) {
  const sw = requireSwarm(args.swarm_id);
  const model = typeof args.model === 'string' ? args.model.trim() : '';
  if (!model) throw new Error('A non-empty "model" is required.');
  const target = args.name ? String(args.name).trim().toLowerCase() : 'coordinator';
  const m = target === 'coordinator' ? sw.members.find((x) => x.name === 'coordinator') : requireWorker(sw, target);
  if (m.status === 'killed') throw new Error(`Worker "${m.name}" is killed and cannot switch models.`);
  if (m.status === 'working' && m.name !== 'coordinator') {
    throw new Error(`Worker "${m.name}" is currently working; wait until it is waiting before switching models.`);
  }
  m.model = model;
  return { swarm_id: sw.swarm_id, name: m.name, model, status: m.status };
}

function setTitle(args) {
  const title = typeof args.title === 'string' ? clean(args.title, 200).trim() : '';
  if (!title) throw new Error('A non-empty "title" is required.');
  const repoRoot = typeof args.repo_root === 'string' && args.repo_root.trim() ? args.repo_root.trim() : null;
  let sw = findSwarm(args.swarm_id);
  if (!sw) {
    const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
    sw = newSwarm(args.swarm_id || `sw-${stamp}-${String(state.swarms.length + 1).padStart(3, '0')}`, title, repoRoot || REPO, Date.now());
    addMember(sw, { name: 'coordinator', status: 'waiting' });
    state.swarms.push(sw);
  }
  sw.title = title;
  if (repoRoot) sw.repo_root = repoRoot;
  sw.updated = Date.now();
  state.activeId = sw.swarm_id;
  return { swarm_id: sw.swarm_id, title: sw.title, repo_root: sw.repo_root, default_model: sw.default_model };
}

function simulateActivity() {
  const sw = requireSwarm(null);
  const now = Date.now();
  state.tick += 1;
  sw.members.filter((m) => m.status === 'working').forEach((m, i) => {
    m.activity = SIM_ACTIVITY[(state.tick + i) % SIM_ACTIVITY.length];
    m.since = now - i * 3000;
  });
  const styles = sw.members.find((m) => m.name === 'w2-styles');
  if (styles && styles.status !== 'killed') {
    const toWorking = styles.status !== 'working';
    Object.assign(styles, { status: toWorking ? 'working' : 'waiting', activity: toWorking ? 'edit: ui/styles/02-layout.css' : null, since: now });
  }
  sw.updated = now;
  return { ok: true, tick: state.tick };
}

function simulateMessage() {
  const sw = requireSwarm(null);
  const [agent, text] = SIM_MESSAGES[state.simIndex % SIM_MESSAGES.length];
  state.simIndex += 1;
  const { entry } = appendMessage(sw, agent, text);
  return { ok: true, seq: entry.seq };
}

function listModels(args) {
  const search = !args.all && typeof args.search === 'string' ? args.search.trim().toLowerCase() : '';
  const [header, ...rows] = MODELS_RAW.split('\n');
  const raw = search ? [header, ...rows.filter((r) => r.toLowerCase().includes(search))].join('\n') : MODELS_RAW;
  return { default_model: DEFAULT_MODEL, raw };
}

function mapTab(tab, worker) {
  if (tab === 'live' || tab === 'overview' || tab === 'board') return 'live';
  if (tab === 'workers' || tab === 'graph' || tab === 'diffs') return 'workers';
  return worker ? 'workers' : 'live';
}

/** Run one fixture tool. Throws Error on bad input (becomes an isError result). */
export function runPreviewTool(name, args = {}) {
  switch (name) {
    case 'swarm_panel': {
      const worker = typeof args.worker === 'string' && args.worker.trim() ? args.worker.trim().toLowerCase() : null;
      return { initial_tab: mapTab(args.tab, worker), focus_worker: worker, snapshot: buildSnapshot({ swarm_id: args.swarm_id }) };
    }
    case 'swarm_ui_snapshot':
      return buildSnapshot(args);
    case 'swarm_ui_post': {
      const sw = requireSwarm(args.swarm_id);
      const text = clean(args.text).trim();
      if (!text) throw new Error('A non-empty "text" is required.');
      const { entry, woken } = appendMessage(sw, 'coordinator', text);
      return { seq: entry.seq, agent: entry.agent, mentions: entry.mentions, all: entry.all, woken };
    }
    case 'swarm_ui_title': return setTitle(args);
    case 'swarm_ui_add': return addWorkers(args);
    case 'swarm_ui_model': return switchModel(args);
    case 'swarm_ui_kill': return killWorkers(args);
    case 'swarm_ui_models': return listModels(args);
    case '_sim_activity': return simulateActivity();
    case '_sim_message': return simulateMessage();
    case '_reset':
      state = createFixture();
      return { ok: true };
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

/** Wrap a tool call as an MCP CallToolResult. */
export function callPreviewTool(name, args = {}) {
  try {
    const data = runPreviewTool(name, args && typeof args === 'object' ? args : {});
    const text = name === 'swarm_panel'
      ? `Pi Swarm panel opened on the ${data.initial_tab} tab.`
      : JSON.stringify(data);
    return { content: [{ type: 'text', text }], structuredContent: data, isError: false };
  } catch (err) {
    return { content: [{ type: 'text', text: String(err?.message || err) }], isError: true };
  }
}

const THEMES = {
  light: {
    '--color-background-primary': '#ffffff', '--color-background-secondary': '#f6f7f9',
    '--color-background-tertiary': '#eef0f4', '--color-background-inverse': '#141518',
    '--color-background-info': '#eff6ff', '--color-background-success': '#ecfdf5',
    '--color-background-warning': '#fffbeb', '--color-background-danger': '#fef2f2',
    '--color-text-primary': '#181a1f', '--color-text-secondary': '#525866',
    '--color-text-tertiary': '#767e8f', '--color-text-inverse': '#ffffff',
    '--color-text-info': '#1d4ed8', '--color-text-success': '#047857',
    '--color-text-warning': '#b45309', '--color-text-danger': '#b91c1c',
    '--color-border-primary': '#dcdfe6', '--color-border-secondary': '#eaedf2',
    '--color-border-info': '#bfdbfe', '--color-border-success': '#a7f3d0',
    '--color-border-warning': '#fde68a', '--color-border-danger': '#fecaca',
    '--color-ring-primary': '#2563eb',
  },
  dark: {
    '--color-background-primary': '#141518', '--color-background-secondary': '#1b1d22',
    '--color-background-tertiary': '#24272f', '--color-background-inverse': '#f6f7f9',
    '--color-background-info': '#172554', '--color-background-success': '#064e3b',
    '--color-background-warning': '#451a03', '--color-background-danger': '#450a0a',
    '--color-text-primary': '#eef0f4', '--color-text-secondary': '#a3aab8',
    '--color-text-tertiary': '#7a8291', '--color-text-inverse': '#141518',
    '--color-text-info': '#93c5fd', '--color-text-success': '#6ee7b7',
    '--color-text-warning': '#fcd34d', '--color-text-danger': '#fca5a5',
    '--color-border-primary': '#2f333d', '--color-border-secondary': '#252830',
    '--color-border-info': '#1e3a8a', '--color-border-success': '#065f46',
    '--color-border-warning': '#78350f', '--color-border-danger': '#7f1d1d',
    '--color-ring-primary': '#60a5fa',
  },
};
for (const vars of Object.values(THEMES)) {
  vars['--font-sans'] = 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  vars['--font-mono'] = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
}

const HOST_PAGE = String.raw`<!doctype html>
<html lang="en" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pi Swarm Preview Host</title>
<style>
  :root { color-scheme: light; font: 13px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif;
    --bg: #eceff4; --bar: #ffffff; --line: #d5dae3; --text: #181a1f; --muted: #5d6474; --btn: #f6f7f9; --on: #2563eb; }
  html[data-theme="dark"] { color-scheme: dark;
    --bg: #0d0e11; --bar: #16181d; --line: #2c303a; --text: #eef0f4; --muted: #9aa1ae; --btn: #20232b; --on: #3b82f6; }
  body { margin: 0; height: 100dvh; display: grid; grid-template-rows: auto 1fr; background: var(--bg); color: var(--text); }
  header { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; padding: 8px 14px; background: var(--bar); border-bottom: 1px solid var(--line); }
  .brand { font-weight: 600; margin-inline-end: 4px; }
  .group { display: inline-flex; gap: 4px; padding-inline-start: 12px; border-inline-start: 1px solid var(--line); }
  button { font: inherit; padding: 4px 10px; border-radius: 6px; border: 1px solid var(--line); background: var(--btn); color: inherit; cursor: pointer; }
  button:hover { border-color: var(--muted); }
  button:focus-visible { outline: 2px solid var(--on); outline-offset: 1px; }
  button[aria-pressed="true"] { background: var(--on); border-color: var(--on); color: #ffffff; }
  #status { margin-inline-start: auto; color: var(--muted); }
  main { display: flex; gap: 14px; padding: 14px; min-height: 0; overflow: auto; }
  #panel-frame { flex: none; width: 400px; height: 100%; border: 1px solid var(--line); border-radius: 8px; background: var(--bar); }
  details { flex: 1 1 280px; min-width: 260px; display: flex; flex-direction: column; border: 1px solid var(--line); border-radius: 8px; background: var(--bar); overflow: hidden; }
  summary { padding: 8px 10px; font-weight: 600; cursor: pointer; border-bottom: 1px solid var(--line); }
  #log { margin: 0; padding: 8px 10px; height: calc(100% - 40px); overflow: auto; font: 11px/1.5 ui-monospace, Menlo, Consolas, monospace; white-space: pre-wrap; word-break: break-word; color: var(--muted); }
  @media (prefers-reduced-motion: no-preference) { #panel-frame { transition: width 160ms ease; } }
</style>
</head>
<body>
<header role="toolbar" aria-label="Preview host controls">
  <span class="brand">Antigravity Preview</span>
  <div class="group" role="group" aria-label="Theme">
    <button type="button" data-theme-value="light" aria-pressed="true">Light</button>
    <button type="button" data-theme-value="dark" aria-pressed="false">Dark</button>
  </div>
  <div class="group" role="group" aria-label="Panel width">
    <button type="button" data-width="400" aria-pressed="true">Aux 400px</button>
    <button type="button" data-width="560" aria-pressed="false">Medium 560px</button>
    <button type="button" data-width="1040" aria-pressed="false">Global 1040px</button>
  </div>
  <div class="group" role="group" aria-label="Fixture">
    <button type="button" id="sim-activity">Simulate Activity</button>
    <button type="button" id="sim-message">Simulate Message</button>
    <button type="button" id="reset">Reset Fixture</button>
  </div>
  <span id="status" role="status" aria-live="polite"></span>
</header>
<main>
  <iframe id="panel-frame" src="/panel.html" title="Pi Swarm side panel" sandbox="allow-scripts allow-same-origin allow-forms" allow="clipboard-write"></iframe>
  <details open>
    <summary>Host RPC log</summary>
    <pre id="log"></pre>
  </details>
</main>
<script>
const THEMES = /*THEMES*/null;
const frame = document.getElementById('panel-frame');
const logEl = document.getElementById('log');
const statusEl = document.getElementById('status');
const lines = [];
let theme = 'light';
let width = 400;
let initialized = false;

function log(dir, text) {
  lines.unshift(new Date().toTimeString().slice(0, 8) + ' ' + dir + ' ' + text);
  if (lines.length > 300) lines.length = 300;
  logEl.textContent = lines.join('\n');
}
function summarize(msg) {
  if (msg.method) return msg.method + (msg.params && msg.params.name ? ' (' + msg.params.name + ')' : '') + (msg.id !== undefined ? ' #' + msg.id : '');
  return (msg.error ? 'error #' + msg.id + ' ' + msg.error.message : 'result #' + msg.id);
}
function setStatus(text) { statusEl.textContent = text; }
function hostContext() {
  return {
    theme: theme,
    displayMode: 'inline',
    availableDisplayModes: ['inline'],
    platform: 'desktop',
    locale: navigator.language || 'en-US',
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    containerDimensions: { width: width, maxHeight: frame.clientHeight || 800 },
    styles: { variables: THEMES[theme] },
  };
}
function post(msg) {
  const out = Object.assign({ jsonrpc: '2.0' }, msg);
  log('->', summarize(out));
  if (frame.contentWindow) frame.contentWindow.postMessage(out, '*');
}
async function callTool(name, args) {
  const res = await fetch('/api/tool', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: name, arguments: args || {} }),
  });
  if (!res.ok) throw new Error('Preview backend returned HTTP ' + res.status);
  return res.json();
}
function notifyContext() {
  if (initialized) post({ method: 'ui/notifications/host-context-changed', params: hostContext() });
}

const requests = {
  'ui/initialize': function (p) {
    return {
      protocolVersion: (p && p.protocolVersion) || '2026-01-26',
      hostInfo: { name: 'antigravity-preview', version: '1.0.0' },
      hostCapabilities: { serverTools: {}, openLinks: {}, message: { text: {} }, updateModelContext: { text: {} }, logging: {} },
      hostContext: hostContext(),
    };
  },
  'ping': function () { return {}; },
  'tools/call': function (p) { return callTool(p.name, p.arguments || {}); },
  'ui/open-link': function (p) { log('HOST', 'open link ' + p.url); setStatus('Open link: ' + p.url); return {}; },
  'ui/message': function (p) { log('HOST', 'message ' + JSON.stringify(p).slice(0, 240)); return {}; },
  'ui/update-model-context': function (p) { log('HOST', 'model context ' + JSON.stringify(p).slice(0, 240)); return {}; },
  'ui/request-display-mode': function () { return { mode: 'inline' }; },
  'com.google.antigravity/toggle-aux-pane': function (p) {
    log('HOST', 'toggle-aux-pane ' + JSON.stringify(p));
    setStatus('Open file: ' + ((p && p.uri) || ''));
    return { isError: false };
  },
};
const notifications = {
  'ui/notifications/initialized': async function () {
    initialized = true;
    post({ method: 'ui/notifications/tool-input', params: { arguments: {} } });
    post({ method: 'ui/notifications/tool-result', params: await callTool('swarm_panel', {}) });
  },
  'ui/notifications/size-changed': function (p) { log('HOST', 'size ' + JSON.stringify(p)); },
  'notifications/message': function (p) { log('APP', JSON.stringify(p).slice(0, 240)); },
};

window.addEventListener('message', async function (ev) {
  if (ev.source !== frame.contentWindow) return;
  const msg = ev.data;
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;
  log('<-', summarize(msg));
  if (typeof msg.method !== 'string') return;
  const isRequest = msg.id !== undefined && msg.id !== null;
  try {
    if (!isRequest) {
      const fn = notifications[msg.method];
      if (fn) await fn(msg.params || {});
      return;
    }
    const handler = requests[msg.method];
    if (!handler) {
      post({ id: msg.id, error: { code: -32601, message: 'Method not found: ' + msg.method } });
      return;
    }
    post({ id: msg.id, result: await handler(msg.params || {}) });
  } catch (err) {
    const message = String((err && err.message) || err);
    if (isRequest) post({ id: msg.id, error: { code: -32603, message: message } });
    else log('ERR', message);
  }
});

function press(selector, attr, value) {
  for (const btn of document.querySelectorAll(selector)) btn.setAttribute('aria-pressed', String(btn.getAttribute(attr) === String(value)));
}
function setTheme(next) {
  theme = next;
  document.documentElement.dataset.theme = next;
  press('[data-theme-value]', 'data-theme-value', next);
  notifyContext();
}
function setWidth(px) {
  width = px;
  frame.style.width = px + 'px';
  press('[data-width]', 'data-width', px);
  requestAnimationFrame(notifyContext);
}
async function runFixture(name, label) {
  try {
    await callTool(name, {});
    setStatus(label);
  } catch (err) {
    setStatus(String(err.message || err));
  }
}

for (const btn of document.querySelectorAll('[data-theme-value]')) btn.addEventListener('click', function () { setTheme(btn.dataset.themeValue); });
for (const btn of document.querySelectorAll('[data-width]')) btn.addEventListener('click', function () { setWidth(Number(btn.dataset.width)); });
document.getElementById('sim-activity').addEventListener('click', function () { runFixture('_sim_activity', 'Activity updated. The panel shows it on the next poll.'); });
document.getElementById('sim-message').addEventListener('click', function () { runFixture('_sim_message', 'Message posted. The panel shows it on the next poll.'); });
document.getElementById('reset').addEventListener('click', async function () {
  await runFixture('_reset', 'Fixture reset. Panel reloaded.');
  initialized = false;
  frame.src = '/panel.html?t=' + Date.now();
});
setTheme(matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
</script>
</body>
</html>`;

function hostPage() {
  return HOST_PAGE.replace('/*THEMES*/null', JSON.stringify(THEMES).replace(/</g, '\\u003c'));
}

function readJson(req) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Request body is too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolveBody(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function send(res, status, type, body, extra = {}) {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra });
  res.end(body);
}

export function createPreviewServer() {
  return http.createServer(async (req, res) => {
    const { pathname } = new URL(req.url || '/', 'http://localhost');
    try {
      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        send(res, 200, 'text/html; charset=utf-8', hostPage());
      } else if (req.method === 'GET' && pathname === '/panel.html') {
        if (!existsSync(PANEL_HTML_PATH)) {
          send(res, 404, 'text/html; charset=utf-8', '<!doctype html><html lang="en"><body><p>Run npm run build:ui first.</p></body></html>');
        } else {
          send(res, 200, 'text/html; charset=utf-8', readFileSync(PANEL_HTML_PATH, 'utf8'), { 'Content-Security-Policy': PANEL_CSP });
        }
      } else if (req.method === 'POST' && pathname === '/api/tool') {
        const body = await readJson(req);
        send(res, 200, 'application/json; charset=utf-8', JSON.stringify(callPreviewTool(body?.name, body?.arguments || {})));
      } else if (pathname === '/favicon.ico') {
        res.writeHead(204);
        res.end();
      } else {
        send(res, 404, 'text/plain; charset=utf-8', 'Not found');
      }
    } catch (err) {
      send(res, 400, 'application/json; charset=utf-8', JSON.stringify({ error: String(err?.message || err) }));
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const server = createPreviewServer();
  server.on('error', (err) => {
    console.error(err.code === 'EADDRINUSE' ? `Port ${PORT} is in use. Set PORT to another value.` : err);
    process.exit(1);
  });
  server.listen(PORT, HOST_ADDR, () => {
    console.log(`Pi Swarm preview host: http://${HOST_ADDR}:${PORT}/`);
    console.log(`Panel HTML: ${PANEL_HTML_PATH}${existsSync(PANEL_HTML_PATH) ? '' : ' (missing, run npm run build:ui)'}`);
  });
}
