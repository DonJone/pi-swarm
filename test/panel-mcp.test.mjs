/**
 * Panel MCP integration tests (ui/CONTRACT.md sections 1.1 to 1.3).
 *
 * Runs the refactored panel backend end to end against a real SwarmHub,
 * IpcServer, and McpStdioServer on in-memory streams, plus one stdio smoke
 * test of src/mcp-server.mjs. Workers use the mock pi binary
 * (test/mock-pi.mjs). Each test uses a new temporary data dir.
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { SwarmHub } from '../src/hub.mjs';
import { IpcServer } from '../src/ipc-server.mjs';
import { McpStdioServer } from '../src/mcp-protocol.mjs';
import { registerSwarmTools } from '../src/mcp-server.mjs';
import { SNAPSHOT_BUDGET_BYTES, SNAPSHOT_MAX_BYTES, buildPanelSnapshot } from '../src/panel-state.mjs';
import {
  PANEL_MIME_TYPE,
  PANEL_RESOURCE_URI,
  loadPanelHtml,
  registerPanelTools,
  resolvePanelHtmlPath,
} from '../src/panel-tools.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_PI = join(__dirname, 'mock-pi.mjs');
const MCP_SERVER = join(__dirname, '..', 'src', 'mcp-server.mjs');
chmodSync(MOCK_PI, 0o755);

const RESOURCE_NOT_FOUND = -32002;
const PROTOCOL_VERSION = '2025-06-18';
const CORE_TOOLS = ['swarm', 'swarm_post', 'swarm_read', 'swarm_wait'];
const APP_ONLY_TOOLS = [
  'swarm_ui_snapshot',
  'swarm_ui_post',
  'swarm_ui_title',
  'swarm_ui_add',
  'swarm_ui_model',
  'swarm_ui_kill',
  'swarm_ui_models',
];
const LEGACY_TOOLS = ['swarm_init', 'swarm_ui_events', 'swarm_ui_init', 'swarm_ui_diff', 'swarm_ui_merge'];
const REQUIRED_ARGS = {
  swarm_ui_snapshot: [],
  swarm_ui_post: ['text'],
  swarm_ui_title: ['title'],
  swarm_ui_add: ['name', 'brief'],
  swarm_ui_model: ['model'],
  swarm_ui_kill: [],
  swarm_ui_models: [],
};
const SNAPSHOT_KEYS = [
  'has_swarm', 'active_swarm_id', 'swarms', 'swarm', 'members', 'counts',
  'messages', 'messages_truncated', 'delta', 'head_seq', 'generated_at',
];
const MEMBER_KEYS = [
  'name', 'model', 'status', 'parent', 'workspace', 'cwd', 'branch',
  'activity', 'idle_seconds', 'post_count', 'last_post_at', 'last_message',
];
const ZERO_COUNTS = { active: 0, working: 0, waiting: 0, stopped: 0, killed: 0 };

const FIXTURE_HTML = [
  '<!doctype html>',
  '<html lang="en" data-theme="light">',
  '<head><meta charset="utf-8"><title>Pi Swarm</title><style>body{margin:0}</style></head>',
  '<body><div id="app" class="panel-shell" data-active-tab="live"></div>',
  '<script>document.documentElement.dataset.ready = "1";</script>',
  '</body></html>',
  '',
].join('\n');

let fixtureDir = null;
let fixturePath = null;
let savedPanelEnv;

before(() => {
  fixtureDir = mkdtempSync(join(tmpdir(), 'pi-swarm-panel-fixture-'));
  fixturePath = join(fixtureDir, 'panel.html');
  writeFileSync(fixturePath, FIXTURE_HTML, 'utf8');
  savedPanelEnv = process.env.PI_SWARM_PANEL_HTML;
  process.env.PI_SWARM_PANEL_HTML = fixturePath;
});

after(() => {
  if (savedPanelEnv === undefined) delete process.env.PI_SWARM_PANEL_HTML;
  else process.env.PI_SWARM_PANEL_HTML = savedPanelEnv;
  if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Newline-delimited JSON-RPC 2.0 client on a writable and a readable stream. */
function createRpcClient(input, output) {
  let nextId = 1;
  let buf = '';
  const pending = new Map();
  output.setEncoding('utf8');
  output.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const waiter = pending.get(msg.id);
      if (waiter) {
        pending.delete(msg.id);
        clearTimeout(waiter.timer);
        waiter.resolve(msg);
      }
    }
  });
  return {
    request(method, params = {}, { timeoutMs = 15000 } = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Timeout: no response to "${method}" after ${timeoutMs} ms.`));
        }, timeoutMs);
        pending.set(id, { resolve, timer });
        input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    },
    notify(method, params = {}) {
      input.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    },
    close() {
      for (const waiter of pending.values()) clearTimeout(waiter.timer);
      pending.clear();
    },
  };
}

async function rpcOk(client, method, params = {}) {
  const res = await client.request(method, params);
  assert.equal(res.jsonrpc, '2.0');
  assert.equal(res.error, undefined, `${method} must not fail: ${JSON.stringify(res.error)}`);
  assert.ok(res.result && typeof res.result === 'object', `${method} must return a result object.`);
  return res.result;
}

function callTool(client, name, args = {}) {
  return rpcOk(client, 'tools/call', { name, arguments: args });
}

/** Assert a successful app tool result (JSON text equals structuredContent). Return the data. */
function assertUiResult(result, label) {
  assert.equal(result.isError, false, `${label} must not set isError: ${JSON.stringify(result.content)}`);
  assert.ok(Array.isArray(result.content) && result.content.length > 0, `${label} must return content.`);
  assert.equal(result.content[0].type, 'text');
  assert.ok(result.structuredContent && typeof result.structuredContent === 'object', `${label} must return structuredContent.`);
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent, `${label} text must equal structuredContent.`);
  return result.structuredContent;
}

async function ui(client, name, args = {}) {
  return assertUiResult(await callTool(client, name, args), name);
}

async function uiError(client, name, args, pattern) {
  const result = await callTool(client, name, args);
  assert.equal(result.isError, true, `${name} ${JSON.stringify(args)} must fail.`);
  const text = result.content.map((c) => c.text || '').join('\n');
  if (pattern) assert.match(text, pattern);
  return text;
}

function assertPanelHtml(html) {
  assert.equal(typeof html, 'string');
  assert.ok(html.trim().length > 0, 'Panel HTML must not be empty.');
  assert.match(html, /<html[\s>]/i);
  assert.doesNotMatch(html, /<script\b[^>]*\bsrc\s*=/i, 'Panel HTML must not load external scripts.');
  assert.doesNotMatch(html, /<link\b[^>]*\brel\s*=\s*["']?stylesheet/i, 'Panel HTML must not load external stylesheets.');
}

function assertSnapshotShape(snap) {
  for (const key of SNAPSHOT_KEYS) assert.ok(key in snap, `Snapshot must have "${key}".`);
  assert.equal(typeof snap.has_swarm, 'boolean');
  assert.ok(Array.isArray(snap.swarms));
  assert.ok(Array.isArray(snap.members));
  assert.ok(Array.isArray(snap.messages));
  assert.deepEqual(Object.keys(snap.counts).sort(), Object.keys(ZERO_COUNTS).sort());
  assert.ok(Number.isInteger(snap.head_seq) && snap.head_seq >= 0);
  assert.ok(!Number.isNaN(Date.parse(snap.generated_at)), 'generated_at must be ISO-8601.');
  for (const m of snap.members) {
    for (const key of MEMBER_KEYS) assert.ok(key in m, `Member must have "${key}".`);
    assert.ok(['working', 'waiting', 'stopped', 'killed'].includes(m.status), `Bad status ${m.status}.`);
    assert.ok(['inherit', 'share', 'branch'].includes(m.workspace), `Bad workspace ${m.workspace}.`);
  }
  for (const msg of snap.messages) {
    assert.ok(Number.isInteger(msg.seq));
    assert.equal(typeof msg.agent, 'string');
    assert.equal(typeof msg.text, 'string');
    assert.ok(Array.isArray(msg.mentions));
    assert.equal(typeof msg.all, 'boolean');
  }
}

function assertEmptySnapshot(snap) {
  assertSnapshotShape(snap);
  assert.equal(snap.has_swarm, false);
  assert.equal(snap.active_swarm_id, null);
  assert.equal(snap.swarm, null);
  assert.deepEqual(snap.members, []);
  assert.deepEqual(snap.messages, []);
  assert.deepEqual(snap.counts, ZERO_COUNTS);
  assert.equal(snap.head_seq, 0);
  assert.equal(snap.delta, false);
}

async function waitFor(check, { timeoutMs = 8000, intervalMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(intervalMs);
  }
  return null;
}

/** In-process hub, IPC server, and McpStdioServer with swarm + panel tools. */
async function createHarness() {
  const dataDir = mkdtempSync(join(tmpdir(), 'pi-swarm-panel-'));
  const repoRoot = mkdtempSync(join(tmpdir(), 'pi-swarm-panel-repo-'));
  const hub = new SwarmHub({ dataDir, piBinary: MOCK_PI });
  const ipc = new IpcServer(dataDir, hub);
  hub.setSocketPath(await ipc.start());

  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const mcp = new McpStdioServer({ name: 'pi-swarm', version: '0.1.0', stdin, stdout });
  registerSwarmTools(mcp, hub);
  registerPanelTools(mcp, hub);
  mcp.start();

  const client = createRpcClient(stdin, stdout);
  const initResult = await rpcOk(client, 'initialize', {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'panel-mcp-test', version: '0.0.0' },
  });
  client.notify('notifications/initialized');

  return {
    hub,
    client,
    repoRoot,
    initResult,
    async cleanup() {
      client.close();
      stdin.end();
      await hub.shutdown().catch(() => {});
      await ipc.close().catch(() => {});
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(repoRoot, { recursive: true, force: true });
    },
  };
}

async function withHarness(fn) {
  const h = await createHarness();
  try {
    await fn(h);
  } finally {
    await h.cleanup();
  }
}

function findTool(tools, name) {
  const tool = tools.find((t) => t.name === name);
  assert.ok(tool, `tools/list must include "${name}".`);
  return tool;
}

// ---------------------------------------------------------------------------
// Resources
// ---------------------------------------------------------------------------

test('resolvePanelHtmlPath and loadPanelHtml honor PI_SWARM_PANEL_HTML', () => {
  assert.equal(resolvePanelHtmlPath(), fixturePath);
  assert.equal(loadPanelHtml(), FIXTURE_HTML);
});

test('loadPanelHtml returns a safe fallback page when the file is missing', () => {
  const saved = process.env.PI_SWARM_PANEL_HTML;
  process.env.PI_SWARM_PANEL_HTML = join(fixtureDir, 'missing', 'panel.html');
  try {
    assertPanelHtml(loadPanelHtml());
  } finally {
    process.env.PI_SWARM_PANEL_HTML = saved;
  }
});

test('resources/list and resources/read serve the panel as an MCP App', async () => {
  await withHarness(async ({ client, initResult }) => {
    assert.deepEqual(initResult.capabilities.resources, { subscribe: false, listChanged: false });

    const { resources } = await rpcOk(client, 'resources/list');
    const panel = resources.find((r) => r.uri === PANEL_RESOURCE_URI);
    assert.ok(panel, 'resources/list must include the panel resource.');
    assert.equal(PANEL_RESOURCE_URI, 'ui://pi-swarm/panel.html');
    assert.equal(PANEL_MIME_TYPE, 'text/html;profile=mcp-app');
    assert.equal(panel.mimeType, PANEL_MIME_TYPE);
    assert.deepEqual(panel._meta, { ui: { prefersBorder: false } });

    const read = await rpcOk(client, 'resources/read', { uri: PANEL_RESOURCE_URI });
    assert.equal(read.contents.length, 1);
    const [content] = read.contents;
    assert.equal(content.uri, PANEL_RESOURCE_URI);
    assert.equal(content.mimeType, PANEL_MIME_TYPE);
    assert.equal(content.text, FIXTURE_HTML);
    assert.deepEqual(content._meta, { ui: { prefersBorder: false } });
    assertPanelHtml(content.text);

    const missing = await client.request('resources/read', { uri: 'ui://pi-swarm/unknown.html' });
    assert.equal(missing.result, undefined);
    assert.equal(missing.error.code, RESOURCE_NOT_FOUND);

    const templates = await rpcOk(client, 'resources/templates/list');
    assert.deepEqual(templates.resourceTemplates, []);
  });
});

test('resources/read returns fresh HTML after the file changes', async () => {
  await withHarness(async ({ client }) => {
    const first = await rpcOk(client, 'resources/read', { uri: PANEL_RESOURCE_URI });
    assert.equal(first.contents[0].text, FIXTURE_HTML);
    const updated = FIXTURE_HTML.replace('<title>Pi Swarm</title>', '<title>Pi Swarm v2</title>');
    writeFileSync(fixturePath, updated, 'utf8');
    try {
      const second = await rpcOk(client, 'resources/read', { uri: PANEL_RESOURCE_URI });
      assert.equal(second.contents[0].text, updated);
    } finally {
      writeFileSync(fixturePath, FIXTURE_HTML, 'utf8');
    }
  });
});

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

test('tools/list exposes core tools, swarm_panel entrypoints, and app-only swarm_ui_* tools', async () => {
  await withHarness(async ({ client }) => {
    const { tools } = await rpcOk(client, 'tools/list');
    const names = tools.map((t) => t.name);
    assert.equal(new Set(names).size, names.length, 'Tool names must be unique.');
    assert.deepEqual(
      [...names].sort(),
      [...CORE_TOOLS, 'swarm_panel', ...APP_ONLY_TOOLS].sort(),
      'tools/list must contain exactly the refactored tool set.',
    );
    for (const legacy of LEGACY_TOOLS) assert.ok(!names.includes(legacy), `Legacy tool "${legacy}" must be gone.`);

    for (const name of CORE_TOOLS) {
      const tool = findTool(tools, name);
      assert.notDeepEqual(tool._meta?.ui?.visibility, ['app'], `${name} must stay visible to the model.`);
    }

    const panel = findTool(tools, 'swarm_panel');
    assert.equal(panel.title, 'Pi Swarm');
    assert.equal(panel.inputSchema.type, 'object');
    assert.deepEqual(panel.inputSchema.properties.tab.enum, ['workers', 'live']);
    assert.equal(panel.inputSchema.properties.worker.type, 'string');
    assert.equal(panel.inputSchema.properties.swarm_id.type, 'string');
    assert.ok(!panel.inputSchema.required || panel.inputSchema.required.length === 0, 'swarm_panel args are optional.');
    assert.deepEqual(panel._meta.ui, { resourceUri: PANEL_RESOURCE_URI });
    assert.deepEqual(panel._meta['com.google.antigravity/ui'].entrypoints, [
      { type: 'aux_pane', title: 'Pi Swarm', hideFloatingComposer: true },
      { type: 'global', title: 'Pi Swarm' },
    ]);

    for (const name of APP_ONLY_TOOLS) {
      const tool = findTool(tools, name);
      assert.deepEqual(tool._meta, { ui: { visibility: ['app'] } }, `${name} must be app-only.`);
      assert.equal(tool.inputSchema.type, 'object');
      assert.deepEqual([...(tool.inputSchema.required || [])].sort(), [...REQUIRED_ARGS[name]].sort(), `${name} required args.`);
    }
    const add = findTool(tools, 'swarm_ui_add');
    assert.deepEqual(add.inputSchema.properties.workspace.enum, ['inherit', 'share', 'branch']);
  });
});

test('swarm_panel and swarm_ui_snapshot work when no swarm exists', async () => {
  await withHarness(async ({ client }) => {
    const result = await callTool(client, 'swarm_panel', {});
    assert.equal(result.isError, false);
    assert.equal(result.content[0].type, 'text');
    assert.ok(result.content[0].text.trim().length > 0);
    const { initial_tab: tab, focus_worker: focus, snapshot } = result.structuredContent;
    assert.equal(tab, 'live');
    assert.equal(focus, null);
    assertEmptySnapshot(snapshot);
    assert.deepEqual(snapshot.swarms, []);

    const snap = await ui(client, 'swarm_ui_snapshot', {});
    assertEmptySnapshot(snap);
    assert.equal(snap.messages_truncated, false);

    const unknown = await ui(client, 'swarm_ui_snapshot', { swarm_id: 'sw-does-not-exist' });
    assertEmptySnapshot(unknown);
    assert.equal(typeof unknown.error, 'string');

    const malformed = await ui(client, 'swarm_ui_snapshot', { swarm_id: '../../etc/passwd' });
    assertEmptySnapshot(malformed);
    assert.equal(typeof malformed.error, 'string');

    await uiError(client, 'swarm_ui_post', { text: 'hello' });
  });
});

test('swarm_panel maps tab and worker arguments to the 2-tab layout', async () => {
  await withHarness(async ({ client }) => {
    const cases = [
      [{}, 'live', null],
      [{ tab: 'live' }, 'live', null],
      [{ tab: 'workers' }, 'workers', null],
      [{ tab: 'overview' }, 'workers', null],
      [{ tab: 'board' }, 'live', null],
      [{ tab: 'graph' }, 'workers', null],
      [{ tab: 'diffs' }, 'workers', null],
      [{ worker: 'alpha' }, 'workers', 'alpha'],
      [{ tab: 'live', worker: 'alpha' }, 'live', 'alpha'],
    ];
    for (const [args, tab, focus] of cases) {
      const { structuredContent: sc } = await callTool(client, 'swarm_panel', args);
      assert.equal(sc.initial_tab, tab, `swarm_panel ${JSON.stringify(args)} tab`);
      assert.equal(sc.focus_worker, focus, `swarm_panel ${JSON.stringify(args)} focus`);
    }
  });
});

test('end to end: title, post, and full / delta / reset snapshots', async () => {
  await withHarness(async ({ client, repoRoot }) => {
    const created = await ui(client, 'swarm_ui_title', { title: 'Panel refactor', repo_root: repoRoot });
    assert.match(created.swarm_id, /^[A-Za-z0-9][A-Za-z0-9_-]*$/);
    assert.equal(created.title, 'Panel refactor');
    const swarmId = created.swarm_id;

    const empty = await ui(client, 'swarm_ui_snapshot', {});
    assertSnapshotShape(empty);
    assert.equal(empty.has_swarm, true);
    assert.equal(empty.active_swarm_id, swarmId);
    assert.equal(empty.swarm.swarm_id, swarmId);
    assert.equal(empty.swarm.title, 'Panel refactor');
    assert.equal(typeof empty.swarm.default_model, 'string');
    assert.equal(empty.swarm.head_seq, 0);
    assert.deepEqual(empty.counts, ZERO_COUNTS);
    assert.deepEqual(empty.messages, []);
    const listed = empty.swarms.find((s) => s.swarm_id === swarmId);
    assert.ok(listed, 'swarms[] must list the new swarm.');
    for (const key of ['title', 'repo_root', 'updated_at', 'member_count', 'active']) assert.ok(key in listed, `swarms[] entry needs ${key}.`);
    assert.equal(listed.title, 'Panel refactor');
    assert.equal(typeof listed.active, 'boolean');
    assert.ok(empty.members.some((m) => m.name === 'coordinator'), 'members must include coordinator.');

    const posts = [
      '# Plan\n@all Start with ui/CONTRACT.md.\n\n- one\n- two',
      'Check `src/panel-state.mjs` and ping @nobody.',
      '```js\nconst x = "@all";\n```\nCode only.',
    ];
    const results = [];
    for (const text of posts) results.push(await ui(client, 'swarm_ui_post', { text }));
    assert.deepEqual(results.map((r) => r.seq), [1, 2, 3]);
    assert.equal(results[0].agent, 'coordinator');
    assert.equal(results[0].all, true);
    assert.equal(results[1].all, false);
    assert.equal(results[2].all, false, '@all inside a code block must not count.');

    const full = await ui(client, 'swarm_ui_snapshot', { swarm_id: swarmId });
    assertSnapshotShape(full);
    assert.equal(full.delta, false);
    assert.equal(full.reset, undefined);
    assert.equal(full.head_seq, 3);
    assert.equal(full.swarm.head_seq, 3);
    assert.deepEqual(full.messages.map((m) => m.seq), [1, 2, 3]);
    assert.equal(full.messages[0].text, posts[0]);
    assert.equal(full.messages[0].agent, 'coordinator');
    assert.ok(!Number.isNaN(Date.parse(full.messages[0].time)));
    const coord = full.members.find((m) => m.name === 'coordinator');
    assert.equal(coord.post_count, 3);
    assert.ok(coord.last_post_at && !Number.isNaN(Date.parse(coord.last_post_at)));
    assert.equal(typeof coord.last_message, 'string');
    assert.match(coord.last_message, /Code only\.$/);
    assert.ok(coord.last_message.length <= 140);

    const delta = await ui(client, 'swarm_ui_snapshot', { since_seq: 2 });
    assert.equal(delta.delta, true);
    assert.equal(delta.reset, undefined);
    assert.deepEqual(delta.messages.map((m) => m.seq), [3]);
    assert.equal(delta.head_seq, 3);

    const caughtUp = await ui(client, 'swarm_ui_snapshot', { since_seq: 3 });
    assert.equal(caughtUp.delta, true);
    assert.deepEqual(caughtUp.messages, []);

    const reset = await ui(client, 'swarm_ui_snapshot', { since_seq: 99 });
    assert.equal(reset.reset, true);
    assert.equal(reset.delta, false);
    assert.deepEqual(reset.messages.map((m) => m.seq), [1, 2, 3]);

    const limited = await ui(client, 'swarm_ui_snapshot', { limit: 2 });
    assert.deepEqual(limited.messages.map((m) => m.seq), [2, 3], 'limit keeps the newest posts.');
    assert.equal(limited.messages_truncated, true);

    const renamed = await ui(client, 'swarm_ui_title', { swarm_id: swarmId, title: 'Panel refactor v2' });
    assert.equal(renamed.swarm_id, swarmId);
    const afterRename = await ui(client, 'swarm_ui_snapshot', {});
    assert.equal(afterRename.swarm.title, 'Panel refactor v2');

    const panel = await callTool(client, 'swarm_panel', { swarm_id: swarmId });
    assert.equal(panel.structuredContent.snapshot.has_swarm, true);
    assert.equal(panel.structuredContent.snapshot.head_seq, 3);
  });
});

test('swarm_ui_snapshot sanitizes control and bidi characters and caps previews', async () => {
  await withHarness(async ({ client, repoRoot }) => {
    await ui(client, 'swarm_ui_title', { title: 'Sanitize', repo_root: repoRoot });
    await ui(client, 'swarm_ui_post', { text: 'ok\u0007\u202Ebad\u2066\uFEFF\u009Ftext\tA\nB' });
    const long = `Long ${'word '.repeat(200)}end`;
    await ui(client, 'swarm_ui_post', { text: long });

    const snap = await ui(client, 'swarm_ui_snapshot', {});
    assert.equal(snap.messages[0].text, 'okbadtext\tA\nB');
    const unsafe = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069\uFEFF]/;
    assert.doesNotMatch(JSON.stringify(snap.messages), unsafe);
    assert.ok(snap.messages[1].text.startsWith('Long word'));
    const coord = snap.members.find((m) => m.name === 'coordinator');
    assert.ok(coord.last_message.length <= 140, 'last_message preview must be <= 140 chars.');
    assert.doesNotMatch(coord.last_message, /\s{2,}/, 'Preview must collapse whitespace.');
  });
});

test('swarm_ui_snapshot stays under the byte budget and keeps the newest posts', async () => {
  await withHarness(async ({ client, hub, repoRoot }) => {
    const { swarm_id: swarmId } = await ui(client, 'swarm_ui_title', { title: 'Budget', repo_root: repoRoot });
    const chunk = 'Ab\u00e9\u4e2d'.repeat(4000); // 16000 chars, mixed 1/2/3-byte UTF-8.
    for (let i = 1; i <= 24; i++) {
      await hub.postMessage({ swarmId, agent: 'coordinator', text: `post ${i} ${chunk}` });
    }
    const snap = await ui(client, 'swarm_ui_snapshot', { limit: 1000 });
    assertSnapshotShape(snap);
    const bytes = Buffer.byteLength(JSON.stringify(snap), 'utf8');
    assert.ok(bytes < SNAPSHOT_BUDGET_BYTES, `Snapshot is ${bytes} bytes; budget is ${SNAPSHOT_BUDGET_BYTES}.`);
    assert.ok(SNAPSHOT_BUDGET_BYTES < SNAPSHOT_MAX_BYTES);
    assert.equal(snap.messages_truncated, true);
    assert.equal(snap.head_seq, 24);
    assert.equal(snap.messages.at(-1).seq, 24, 'The newest post must be kept.');
    const seqs = snap.messages.map((m) => m.seq);
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), 'Posts must stay in seq order.');
  });
});

test('swarm_ui_models, add, and kill work with the mock pi binary', async () => {
  await withHarness(async ({ client, repoRoot }) => {
    const models = await ui(client, 'swarm_ui_models', {});
    assert.equal(typeof models.default_model, 'string');
    assert.match(models.raw, /coder-pro/);

    await ui(client, 'swarm_ui_title', { title: 'Workers', repo_root: repoRoot });
    await uiError(client, 'swarm_ui_add', { name: 'helper' }, /brief/);
    await uiError(client, 'swarm_ui_post', { text: '   ' });
    await uiError(client, 'swarm_ui_kill', { name: 'ghost' }, /ghost/);
    await uiError(client, 'swarm_ui_model', { name: 'ghost', model: 'acme/coder-fast' }, /ghost/);

    await ui(client, 'swarm_ui_add', { name: 'helper', brief: 'Say hello and wait.', workspace: 'inherit' });
    const spawned = await waitFor(async () => {
      const s = await ui(client, 'swarm_ui_snapshot', {});
      return s.members.find((m) => m.name === 'helper') ? s : null;
    });
    assert.ok(spawned, 'The new worker must appear in the snapshot.');
    assertSnapshotShape(spawned);
    const helper = spawned.members.find((m) => m.name === 'helper');
    assert.equal(helper.parent, 'coordinator');
    assert.equal(helper.workspace, 'inherit');
    assert.notEqual(helper.status, 'killed');
    assert.equal(spawned.counts.active, 1);
    assert.equal(spawned.counts.active, spawned.counts.working + spawned.counts.waiting + spawned.counts.stopped);

    const killed = await ui(client, 'swarm_ui_kill', { name: 'helper' });
    assert.equal(killed.name, 'helper');
    assert.equal(killed.status, 'killed');
    const after = await ui(client, 'swarm_ui_snapshot', {});
    assert.equal(after.members.find((m) => m.name === 'helper').status, 'killed');
    assert.equal(after.counts.killed, 1);
    assert.equal(after.counts.active, 0);
  });
});

test('swarm_ui_kill rejects empty and ambiguous args', async () => {
  await withHarness(async ({ client }) => {
    await uiError(client, 'swarm_ui_kill', {}, /"name" or "all": true is required/);
    await uiError(client, 'swarm_ui_kill', { all: true, name: 'helper' }, /Specify either "all": true or "name"/);
  });
});

test('swarm_ui_model rejects missing name, rejects missing model/thinking, and succeeds on a valid switch', async () => {
  await withHarness(async ({ client }) => {
    await uiError(client, 'swarm_ui_model', { model: 'acme/coder-fast' }, /name/);
    await uiError(client, 'swarm_ui_model', { name: 'helper', model: '' }, /At least one of "model" or "thinking"/);

    await ui(client, 'swarm_ui_add', { name: 'helper', brief: 'Say hello and wait.', workspace: 'inherit' });
    await waitFor(async () => {
      const s = await ui(client, 'swarm_ui_snapshot', {});
      const helper = s.members.find((m) => m.name === 'helper');
      return helper && helper.status !== 'working' ? helper : null;
    });

    const switched = await ui(client, 'swarm_ui_model', { name: 'helper', model: 'acme/coder-fast' });
    assert.equal(switched.name, 'helper');
  });
});

test('tools/call rejects a tool invocation missing a required argument with isError: true', async () => {
  await withHarness(async ({ client }) => {
    const result = await callTool(client, 'swarm_ui_add', { name: 'helper' });
    assert.equal(result.isError, true);
    const text = result.content.map((c) => c.text || '').join('\n');
    assert.match(text, /missing required argument/);
    assert.match(text, /brief/);
  });
});

test('buildPanelSnapshot hides historical stored swarms and returns only the active swarm', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'pi-swarm-panel-history-'));
  try {
    const first = new SwarmHub({ dataDir, piBinary: MOCK_PI });
    const old = await first.handleAction({ action: 'title', title: 'Old swarm', repoRoot: dataDir });

    const second = new SwarmHub({ dataDir, piBinary: MOCK_PI });
    const idleSnap = buildPanelSnapshot(second);
    assertEmptySnapshot(idleSnap);
    assert.deepEqual(idleSnap.swarms, []);

    const staleReq = buildPanelSnapshot(second, { swarmId: old.swarm_id });
    assertEmptySnapshot(staleReq);
    assert.equal(second.activeSwarmId, null, 'A stale panel snapshot request must not revive a historical swarm.');

    const active = await second.handleAction({ action: 'title', title: 'Current swarm', repoRoot: dataDir });
    const activeSnap = buildPanelSnapshot(second);
    assert.equal(activeSnap.has_swarm, true);
    assert.equal(activeSnap.active_swarm_id, active.swarm_id);
    assert.equal(activeSnap.swarms.length, 1);
    assert.equal(activeSnap.swarms[0].swarm_id, active.swarm_id);
    assert.equal(activeSnap.swarms[0].title, 'Current swarm');
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('panel snapshots list all concurrent in-memory swarms and support session_id without flipping activeSwarmId', async () => {
  await withHarness(async ({ client, hub, repoRoot }) => {
    const swA = await hub.handleAction({
      action: 'add',
      sessionId: 'conv-1',
      title: 'Swarm One',
      repoRoot,
      name: 'w1',
      brief: 'IDLE_ONLY',
    });
    const swB = await hub.handleAction({
      action: 'add',
      sessionId: 'conv-2',
      title: 'Swarm Two',
      repoRoot,
      name: 'w2',
      brief: 'IDLE_ONLY',
    });

    assert.equal(hub.activeSwarmId, swB.swarm_id);

    // Opening panel with session_id selects conv-1's swarm while listing both live swarms.
    const panelA = await callTool(client, 'swarm_panel', { session_id: 'conv-1' });
    const snapA = panelA.structuredContent.snapshot;
    assert.equal(snapA.has_swarm, true);
    assert.equal(snapA.active_swarm_id, swA.swarm_id);
    assert.equal(snapA.swarms.length, 2);
    assert.equal(snapA.swarms.find((s) => s.swarm_id === swA.swarm_id).active, true);
    assert.equal(snapA.swarms.find((s) => s.swarm_id === swB.swarm_id).active, false);

    // Polling swarm A explicitly does NOT overwrite hub.activeSwarmId.
    const pollA = await ui(client, 'swarm_ui_snapshot', { swarm_id: swA.swarm_id });
    assert.equal(pollA.active_swarm_id, swA.swarm_id);
    assert.equal(hub.activeSwarmId, swB.swarm_id);

    // Polling swarm B explicitly returns swarm B and marks B active in swarms[].
    const pollB = await ui(client, 'swarm_ui_snapshot', { swarm_id: swB.swarm_id });
    assert.equal(pollB.active_swarm_id, swB.swarm_id);
    assert.equal(pollB.swarms.find((s) => s.swarm_id === swB.swarm_id).active, true);
    assert.equal(pollB.swarms.find((s) => s.swarm_id === swA.swarm_id).active, false);
  });
});

// ---------------------------------------------------------------------------
// Server entry point
// ---------------------------------------------------------------------------

test('mcp-server.mjs serves the panel resource and swarm_panel over stdio', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'pi-swarm-panel-server-'));
  const child = spawn(process.execPath, [MCP_SERVER, '--data-dir', dataDir], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, PI_BINARY: MOCK_PI, PI_SWARM_PANEL_HTML: fixturePath },
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  const client = createRpcClient(child.stdin, child.stdout);
  try {
    const init = await rpcOk(client, 'initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {} });
    assert.deepEqual(init.capabilities.resources, { subscribe: false, listChanged: false });
    client.notify('notifications/initialized');

    const { resources } = await rpcOk(client, 'resources/list');
    const panel = resources.find((r) => r.uri === PANEL_RESOURCE_URI);
    assert.ok(panel, `Server must list ${PANEL_RESOURCE_URI}. stderr: ${stderr}`);
    assert.equal(panel.mimeType, PANEL_MIME_TYPE);

    const read = await rpcOk(client, 'resources/read', { uri: PANEL_RESOURCE_URI });
    assert.equal(read.contents[0].text, FIXTURE_HTML);

    const { tools } = await rpcOk(client, 'tools/list');
    for (const name of [...CORE_TOOLS, 'swarm_panel', ...APP_ONLY_TOOLS]) findTool(tools, name);

    const result = await callTool(client, 'swarm_panel', {});
    assert.equal(result.isError, false);
    assert.equal(result.structuredContent.initial_tab, 'live');
    assertEmptySnapshot(result.structuredContent.snapshot);
  } finally {
    client.close();
    child.stdin.end();
    const exit = await Promise.race([exited, delay(10000, null, { ref: false })]);
    if (!exit) child.kill('SIGKILL');
    rmSync(dataDir, { recursive: true, force: true });
    assert.ok(exit, 'The MCP server must exit after stdin closes.');
  }
});
