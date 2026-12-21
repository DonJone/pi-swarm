/**
 * Pi Swarm side panel MCP App wiring (ui/CONTRACT.md section 1.2).
 * Registers the ui://pi-swarm/panel.html resource, the swarm_panel entrypoint,
 * and the app-only swarm_ui_* tools that the sandboxed panel iframe calls.
 * Node.js built-ins only.
 */
import { readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COORDINATOR } from './mentions.mjs';
import { buildPanelSnapshot } from './panel-state.mjs';
import { THINKING_LEVELS_LIST } from './pi-worker.mjs';

export const PANEL_RESOURCE_URI = 'ui://pi-swarm/panel.html';
export const PANEL_MIME_TYPE = 'text/html;profile=mcp-app';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PANEL_TABS = ['workers', 'live'];
const LEGACY_TABS = Object.freeze({ overview: 'workers', board: 'live', graph: 'workers', diffs: 'workers' });
const WORKSPACES = ['inherit', 'share', 'branch'];
const SWARM_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const MAX_TEXT_CHARS = 32000;
const MAX_TASKS = 32;
const APP_ONLY_META = Object.freeze({ ui: { visibility: ['app'] } });
const SWARM_ID_PROP = { type: 'string', description: 'Optional swarm_id (defaults to the active swarm).' };
const SESSION_ID_PROP = { type: 'string', description: 'Optional caller session identifier (Conversation ID) to select that session\'s swarm.' };

function extractSessionId(args, ctx) {
  const explicit = optString(args?.session_id, 128);
  if (explicit) return explicit;
  const meta = ctx?.meta;
  if (!meta || typeof meta !== 'object') return null;
  for (const key of ['sessionId', 'session_id', 'conversationId', 'conversation_id']) {
    const val = optString(meta[key], 128);
    if (val) return val;
  }
  return null;
}

/**
 * Return the absolute path of the built panel HTML.
 * PI_SWARM_PANEL_HTML overrides the default <repoRoot>/dist/panel.html.
 */
export function resolvePanelHtmlPath() {
  const override = process.env.PI_SWARM_PANEL_HTML;
  if (typeof override === 'string' && override.trim()) return resolve(override.trim());
  return join(REPO_ROOT, 'dist', 'panel.html');
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** Static fallback page: no script, strict meta CSP. */
function buildFallbackHtml(htmlPath, reason) {
  const csp = [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    'img-src data:',
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<title>Pi Swarm</title>
<style>
:root { color-scheme: light dark; }
body {
  margin: 0;
  padding: 24px;
  font: 14px/1.5 var(--font-sans, system-ui, sans-serif);
  color: var(--color-text-primary, light-dark(#181a1f, #eef0f4));
  background: var(--color-background-primary, light-dark(#ffffff, #141518));
}
main { max-width: 36rem; }
h1 { margin: 0 0 8px; font-size: 16px; }
p { margin: 0 0 12px; color: var(--color-text-secondary, light-dark(#525866, #a3aab8)); }
code {
  padding: 1px 4px;
  border-radius: 4px;
  font: 12px/1.4 ui-monospace, monospace;
  background: var(--color-background-secondary, light-dark(#f6f7f9, #1b1d22));
  overflow-wrap: anywhere;
}
</style>
</head>
<body>
<main>
<h1>Pi Swarm panel is not built</h1>
<p>The panel file is missing. Run <code>npm run build:ui</code> in the pi-swarm folder, then open the panel again.</p>
<p>Expected file: <code>${escapeHtml(htmlPath)}</code></p>
<p>Reason: <code>${escapeHtml(reason)}</code></p>
</main>
</body>
</html>
`;
}

let panelHtmlCache = null;

/** Read the panel HTML (cached by path/mtime/size). Return the fallback page if missing or unreadable. */
export function loadPanelHtml() {
  const htmlPath = resolvePanelHtmlPath();
  try {
    const st = statSync(htmlPath);
    if (
      panelHtmlCache &&
      panelHtmlCache.path === htmlPath &&
      panelHtmlCache.mtimeMs === st.mtimeMs &&
      panelHtmlCache.size === st.size
    ) {
      return panelHtmlCache.html;
    }
    const html = readFileSync(htmlPath, 'utf8');
    if (!html.trim()) {
      panelHtmlCache = null;
      return buildFallbackHtml(htmlPath, 'File is empty.');
    }
    panelHtmlCache = { path: htmlPath, mtimeMs: st.mtimeMs, size: st.size, html };
    return html;
  } catch (err) {
    panelHtmlCache = null;
    const reason = err?.code === 'ENOENT' ? 'File not found.' : err instanceof Error ? err.message : String(err);
    return buildFallbackHtml(htmlPath, reason);
  }
}

function appResult(data) {
  return {
    __mcpResult: true,
    content: [{ type: 'text', text: JSON.stringify(data ?? null) }],
    structuredContent: data,
  };
}

function optString(value, max = 4096) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  return s ? s.slice(0, max) : null;
}

function requireText(value, field, max = MAX_TEXT_CHARS) {
  const s = optString(value, max + 1);
  if (!s) throw new Error(`"${field}" must be a non-empty string.`);
  if (s.length > max) throw new Error(`"${field}" is too long (max ${max} chars).`);
  return s;
}

function swarmIdArg(value) {
  const id = optString(value, 256);
  if (id && !SWARM_ID_RE.test(id)) throw new Error('"swarm_id" is not a valid swarm id.');
  return id;
}

function optInt(value, min, max) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function optTasks(value) {
  if (!Array.isArray(value)) return null;
  const tasks = value
    .map((t) => optString(t, MAX_TEXT_CHARS))
    .filter(Boolean)
    .slice(0, MAX_TASKS);
  return tasks.length > 0 ? tasks : null;
}

/** Map current and legacy tab names to 'workers' | 'live'. */
function normalizeTab(tab, hasFocus) {
  const raw = typeof tab === 'string' ? tab.trim().toLowerCase() : '';
  if (PANEL_TABS.includes(raw)) return raw;
  if (LEGACY_TABS[raw]) return LEGACY_TABS[raw];
  return hasFocus ? 'workers' : 'live';
}

function summarizeSnapshot(snapshot, initialTab, focusWorker) {
  if (!snapshot?.has_swarm) {
    return 'Pi Swarm panel open. No active swarm.';
  }
  const c = snapshot.counts || {};
  const parts = [
    `Pi Swarm panel open on swarm ${snapshot.active_swarm_id}.`,
    `Workers: ${c.active ?? 0} active (${c.working ?? 0} working, ${c.waiting ?? 0} waiting, ${c.stopped ?? 0} stopped).`,
    `Head seq: ${snapshot.head_seq ?? 0}.`,
    `Tab: ${initialTab}.`,
  ];
  if (focusWorker) parts.push(`Worker: ${focusWorker}.`);
  return parts.join(' ');
}

/** Register the panel resource, the swarm_panel entrypoint, and the app-only swarm_ui_* tools. */
export function registerPanelTools(mcp, hub) {
  if (typeof mcp?.registerResource !== 'function') {
    throw new Error('MCP server does not support registerResource().');
  }

  mcp.registerResource(
    {
      uri: PANEL_RESOURCE_URI,
      name: 'Pi Swarm Panel',
      description: 'Interactive Pi Swarm side panel (MCP App).',
      mimeType: PANEL_MIME_TYPE,
      _meta: { ui: { prefersBorder: false } },
    },
    async () => ({ text: loadPanelHtml(), mimeType: PANEL_MIME_TYPE, _meta: { ui: { prefersBorder: false } } }),
  );

  mcp.registerTool(
    {
      name: 'swarm_panel',
      title: 'Pi Swarm',
      description: 'Open the Pi Swarm side panel: grouped worker status first, plus live board and composer.',
      inputSchema: {
        type: 'object',
        properties: {
          swarm_id: SWARM_ID_PROP,
          session_id: SESSION_ID_PROP,
          tab: { type: 'string', enum: PANEL_TABS, description: 'Initial tab: "live" (default) or "workers". Defaults to "workers" when the worker parameter is set.' },
          worker: { type: 'string', description: 'Optional worker name to focus (opens the workers tab).' },
        },
      },
      _meta: {
        ui: { resourceUri: PANEL_RESOURCE_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'Pi Swarm', hideFloatingComposer: true },
            { type: 'global', title: 'Pi Swarm' },
          ],
        },
      },
    },
    async (args = {}, ctx) => {
      const focusWorker = optString(args?.worker, 64);
      const initialTab = normalizeTab(args?.tab, focusWorker);
      const snapshot = buildPanelSnapshot(hub, {
        swarmId: optString(args?.swarm_id, 256),
        sessionId: extractSessionId(args, ctx),
      });
      return {
        __mcpResult: true,
        content: [{ type: 'text', text: summarizeSnapshot(snapshot, initialTab, focusWorker) }],
        structuredContent: { initial_tab: initialTab, focus_worker: focusWorker, snapshot },
      };
    },
  );

  const appTool = (name, description, properties, required, handler) =>
    mcp.registerTool(
      {
        name,
        description: `Panel only. ${description}`,
        inputSchema: { type: 'object', ...(required.length ? { required } : {}), properties },
        _meta: APP_ONLY_META,
      },
      async (args, ctx) => appResult(await handler(args && typeof args === 'object' ? args : {}, ctx)),
    );

  appTool(
    'swarm_ui_snapshot',
    'Return the full or delta panel snapshot.',
    {
      swarm_id: SWARM_ID_PROP,
      session_id: SESSION_ID_PROP,
      since_seq: { type: 'number', description: 'Return posts with seq > since_seq (default 0 = full load).' },
      limit: { type: 'number', description: 'Max posts (1-1000, default 200).' },
    },
    [],
    (a, ctx) =>
      buildPanelSnapshot(hub, {
        swarmId: optString(a.swarm_id, 256),
        sessionId: extractSessionId(a, ctx),
        sinceSeq: optInt(a.since_seq, 0, Number.MAX_SAFE_INTEGER) ?? 0,
        limit: optInt(a.limit, 1, 1000) ?? 200,
      }),
  );

  appTool(
    'swarm_ui_post',
    'Post a board message as coordinator.',
    { swarm_id: SWARM_ID_PROP, text: { type: 'string', description: 'Message text with @mentions.' } },
    ['text'],
    (a) => hub.postMessage({ swarmId: swarmIdArg(a.swarm_id), agent: COORDINATOR, text: requireText(a.text, 'text') }),
  );

  appTool(
    'swarm_ui_title',
    'Set the swarm title (creates a swarm if none is active).',
    {
      swarm_id: SWARM_ID_PROP,
      title: { type: 'string', description: 'Short swarm title.' },
      repo_root: { type: 'string', description: 'Repository path used when a new swarm is created.' },
      fresh: { type: 'boolean', description: 'Force creating a new swarm instead of renaming the active swarm.' },
    },
    ['title'],
    (a) =>
      hub.handleAction({
        swarmId: swarmIdArg(a.swarm_id),
        requester: COORDINATOR,
        action: 'title',
        title: requireText(a.title, 'title', 200),
        repoRoot: optString(a.repo_root),
        fresh: a.fresh === true,
      }),
  );

  appTool(
    'swarm_ui_add',
    'Spawn one worker, n copies, or a sharded batch with tasks[].',
    {
      swarm_id: SWARM_ID_PROP,
      name: { type: 'string', description: 'Lowercase worker name (base name when n or tasks is set).' },
      brief: { type: 'string', description: 'Assignment and definition of done.' },
      n: { type: 'number', description: 'Number of copies (<name>-1..<name>-n).' },
      tasks: { type: 'array', items: { type: 'string' }, description: 'Per-worker slices (<name>-1..<name>-k).' },
      model: { type: 'string', description: 'Pi model spec.' },
      thinking: { type: 'string', enum: [...THINKING_LEVELS_LIST], description: 'Optional thinking level shortcut.' },
      fork: { type: 'string', description: 'Existing worker whose session to fork.' },
      workspace: { type: 'string', enum: WORKSPACES, description: 'inherit (default), share, or branch.' },
      node: { type: 'string', description: 'Optional target node ID or "@tag" (omit for automatic scheduling).' },
      repo_root: { type: 'string', description: 'Repository path used when a new swarm is created.' },
    },
    ['name', 'brief'],
    (a) =>
      hub.handleAction({
        swarmId: swarmIdArg(a.swarm_id),
        requester: COORDINATOR,
        action: 'add',
        name: requireText(a.name, 'name', 64),
        brief: requireText(a.brief, 'brief'),
        n: optInt(a.n, 1, MAX_TASKS),
        tasks: optTasks(a.tasks),
        model: optString(a.model, 200),
        thinking: optString(a.thinking, 32),
        fork: optString(a.fork, 64),
        workspace: WORKSPACES.includes(a.workspace) ? a.workspace : null,
        node: optString(a.node, 64),
        repoRoot: optString(a.repo_root),
      }),
  );

  appTool(
    'swarm_ui_model',
    'Switch a waiting or stopped worker to another model.',
    {
      swarm_id: SWARM_ID_PROP,
      name: { type: 'string', description: 'Worker name.' },
      model: { type: 'string', description: 'Pi model spec.' },
      thinking: { type: 'string', enum: [...THINKING_LEVELS_LIST], description: 'Optional thinking level override.' },
      reason: { type: 'string', description: 'Why the model is switched.' },
    },
    ['model'],
    (a) => {
      const name = requireText(a.name, 'name', 64);
      const model = optString(a.model, 200);
      const thinking = optString(a.thinking, 32);
      if (!model && !thinking) throw new Error('At least one of "model" or "thinking" is required.');
      return hub.handleAction({
        swarmId: swarmIdArg(a.swarm_id),
        requester: COORDINATOR,
        action: 'model',
        name,
        model: model || undefined,
        thinking: thinking || undefined,
        reason: optString(a.reason, 1000),
      });
    },
  );

  appTool(
    'swarm_ui_kill',
    'Permanently stop one worker, or all workers with all=true.',
    {
      swarm_id: SWARM_ID_PROP,
      name: { type: 'string', description: 'Worker name.' },
      all: { type: 'boolean', description: 'Kill all active workers.' },
    },
    [],
    (a) => {
      const name = optString(a.name, 64);
      const all = a.all === true;
      if (all && name) throw new Error('Specify either "all": true or "name", not both.');
      if (!all && !name) throw new Error('"name" or "all": true is required.');
      return hub.handleAction({
        swarmId: swarmIdArg(a.swarm_id),
        requester: COORDINATOR,
        action: 'kill',
        name,
        all,
      });
    },
  );

  appTool(
    'swarm_ui_models',
    'List available pi models.',
    {
      all: { type: 'boolean', description: 'List all models, not only the short list.' },
      search: { type: 'string', description: 'Optional filter text.' },
      node: { type: 'string', description: 'Optional node ID to query models from.' },
    },
    [],
    (a) =>
      hub.handleAction({
        action: 'models',
        all: a.all === true,
        search: optString(a.search, 200) || '',
        node: optString(a.node, 64),
      }),
  );
}
