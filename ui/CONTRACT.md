# Pi Swarm Panel — Refactor Contract

Visual-first, low-noise Antigravity side panel aligned with the refactored `pi-swarm` backend.
All 6 workers build strictly against this frozen contract so every file integrates cleanly on the first build.

## 0. Mandatory Rules for Every Worker

1. **Ownership Discipline**: Edit ONLY the files assigned to you. Never modify the refactored core backend (`src/hub.mjs`, `src/board-store.mjs`, `src/pi-worker.mjs`, `src/workspace.mjs`, `src/ipc-server.mjs`, `src/mentions.mjs`, `src/worker-extension.ts`, `src/mcp-protocol.mjs`), except `backend-panel` wiring `registerPanelTools` into `src/mcp-server.mjs`.
2. **No Unicode Emojis**: Never put Unicode emojis anywhere in code, UI labels, comments, CSS, tests, or docs. Use crisp inline SVG icons (14-16px, `currentColor`) or plain text.
3. **Simplified Technical English**: Short, direct, active labels and messages.
4. **Strict CSP & Zero Runtime Deps**:
   - `dist/panel.html` runs in an isolated iframe (`default-src 'none'`; inline script/style + `data:`/`blob:` only).
   - No external `<script>`, `<link>`, `@import`, `fetch`, WebSocket, `localStorage`, `sessionStorage`, `IndexedDB`, cookies, `eval`, or `new Function`.
   - Never use `innerHTML` with untrusted text. Build DOM with `document.createElement`, `textContent`, `replaceChildren`, and `renderSafeMessageBody`.
   - `src/*.mjs` uses Node.js built-ins only.
5. **Visual Simplicity & Modern Web Standards**:
   - Content-first, calm hierarchy, generous whitespace, low visual noise.
   - Use Antigravity host CSS variables (`--color-background-*`, `--color-text-*`, `--color-border-*`, `--color-ring-*`, `--font-sans`) with `light-dark()` and `@media (prefers-color-scheme: dark)` fallbacks.
   - Use native `<dialog closedby="any">` opened with `showModal()` (with Safari backdrop-click fallback).
   - Use CSS Container Queries (`container-type: inline-size`) for narrow aux pane (<760px) vs wide split view (>=760px).
   - Respect `prefers-reduced-motion: reduce`.

---

## 1. Backend Panel Layer (`src/panel-state.mjs`, `src/panel-tools.mjs`, `src/mcp-server.mjs`)

### 1.1 `src/panel-state.mjs`
Exports:
- `SNAPSHOT_MAX_BYTES = 512 * 1024`
- `SNAPSHOT_BUDGET_BYTES = 448 * 1024`
- `buildPanelSnapshot(hub, { swarmId = null, sinceSeq = 0, limit = 200 } = {})`

Snapshot shape when no swarm exists (or `requested` swarm is not found):
```js
{
  has_swarm: false,
  active_swarm_id: null,
  swarms: [], // [{ swarm_id, title, repo_root, updated_at, member_count, active }]
  swarm: null,
  members: [],
  counts: { active: 0, working: 0, waiting: 0, stopped: 0, killed: 0 },
  messages: [],
  messages_truncated: false,
  delta: false,
  head_seq: 0,
  generated_at: 'ISO-8601',
  // optional error?: string
}
```

Snapshot shape when a swarm exists:
```js
{
  has_swarm: true,
  active_swarm_id: 'sw-...',
  swarms: [{ swarm_id, title, repo_root, updated_at, member_count, active }],
  swarm: { swarm_id, title, repo_root, default_model, head_seq },
  members: [
    {
      name,           // string
      model,          // string | null
      status,         // 'working' | 'waiting' | 'stopped' | 'killed'
      parent,         // string | null
      workspace,      // 'inherit' | 'share' | 'branch'
      cwd,            // string | null
      branch,         // string | null
      activity,       // string | null
      idle_seconds,   // number | null
      post_count,     // number
      last_post_at,   // string | null
      last_message,   // string | null (sanitized preview <= 140 chars)
    }
  ],
  counts: { active, working, waiting, stopped, killed }, // non-coordinator workers; active = working + waiting + stopped
  messages: [{ seq, agent, text, time, mentions, all }], // seq > sinceSeq (or all up to limit if sinceSeq === 0 or cursor > head_seq)
  messages_truncated: false,
  delta: false,       // true when cursor > 0 and !reset
  // reset?: true     // set when sinceSeq > head_seq forced a full reload
  head_seq: 12,
  generated_at: 'ISO-8601',
}
```

Sanitization rules:
- Strip C0/C1 control chars (except `\t`, `\n`, `\r`) and bidi overrides (`\u202A-\u202E`, `\u2066-\u2069`, `\uFEFF`).
- Ensure valid UTF-8 (`toWellFormed()` when available).
- Keep serialized JSON strictly under `SNAPSHOT_BUDGET_BYTES` by trimming older messages / long text when needed.

### 1.2 `src/panel-tools.mjs`
Exports:
- `PANEL_RESOURCE_URI = 'ui://pi-swarm/panel.html'`
- `PANEL_MIME_TYPE = 'text/html;profile=mcp-app'`
- `resolvePanelHtmlPath()`
- `loadPanelHtml()`
- `registerPanelTools(mcp, hub)`

Registers:
1. Resource `ui://pi-swarm/panel.html` (`mimeType: PANEL_MIME_TYPE`, `_meta: { ui: { prefersBorder: false } }`).
2. Entrypoint tool `swarm_panel`:
   - `title: 'Pi Swarm'`
   - `inputSchema`: optional `{ swarm_id?: string, tab?: 'live' | 'workers', worker?: string }`
   - Map legacy tab values cleanly: `'overview'|'board' -> 'live'`, `'graph'|'diffs' -> 'workers'`. If `worker` is given and `tab` is omitted, default to `'workers'`; else default `'live'`.
   - `_meta`:
     ```js
     {
       ui: { resourceUri: PANEL_RESOURCE_URI },
       'com.google.antigravity/ui': {
         entrypoints: [
           { type: 'aux_pane', title: 'Pi Swarm', hideFloatingComposer: true },
           { type: 'global', title: 'Pi Swarm' },
         ],
       },
     }
     ```
   - Returns `{ __mcpResult: true, content: [{ type: 'text', text }], structuredContent: { initial_tab, focus_worker, snapshot } }`.
3. App-only tools (`_meta: { ui: { visibility: ['app'] } }`), each returning `{ __mcpResult: true, content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data }`:
   - `swarm_ui_snapshot`: `{ swarm_id?, since_seq?, limit? }` -> `buildPanelSnapshot(hub, ...)`
   - `swarm_ui_post`: `{ swarm_id?, text }` -> `hub.postMessage({ swarmId, agent: 'coordinator', text })`
   - `swarm_ui_title`: `{ swarm_id?, title, repo_root? }` -> `hub.handleAction({ swarmId, requester: 'coordinator', action: 'title', title, repoRoot })`
   - `swarm_ui_add`: `{ swarm_id?, name, brief, n?, tasks?, model?, fork?, workspace?, repo_root? }` -> `hub.handleAction({ swarmId, requester: 'coordinator', action: 'add', ... })`
   - `swarm_ui_model`: `{ swarm_id?, name?, model, reason? }` -> `hub.handleAction({ swarmId, requester: 'coordinator', action: 'model', ... })`
   - `swarm_ui_kill`: `{ swarm_id?, name?, all? }` -> `hub.handleAction({ swarmId, requester: 'coordinator', action: 'kill', ... })`
   - `swarm_ui_models`: `{ all?, search? }` -> `hub.handleAction({ action: 'models', all, search })`

### 1.3 `src/mcp-server.mjs`
- Import `registerPanelTools` from `./panel-tools.mjs`.
- Call `registerPanelTools(mcp, hub)` inside `main()` right after `registerSwarmTools(mcp, hub)`.

---

## 2. DOM Shell Contract (`ui/index.template.html`)

Exact required IDs and structure:
```html
<!DOCTYPE html>
<html lang="en" data-theme="light">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>Pi Swarm</title>
  <!-- INLINE_STYLES -->
</head>
<body>
  <a class="skip-link" href="#panel-main">Skip to content</a>

  <div id="app" class="panel-shell" data-active-tab="live">
    <header id="panel-header" class="panel-header"></header>

    <main id="panel-main" class="panel-main" tabindex="-1">
      <section id="view-workers" class="view-panel view-workers" role="tabpanel" aria-labelledby="tab-workers" data-view="workers" hidden></section>

      <section id="view-live" class="view-panel view-live" role="tabpanel" aria-labelledby="tab-live" data-view="live">
        <div id="board-feed-root" class="board-feed-root">
          <div class="ps-boot" data-boot-skeleton>
            <p class="ps-boot-label" role="status">Loading swarm...</p>
          </div>
        </div>
        <div id="board-composer-root" class="board-composer-root"></div>
      </section>
    </main>
  </div>

  <dialog id="worker-drawer-dialog" class="ps-dialog ps-drawer" closedby="any" aria-labelledby="worker-drawer-title"></dialog>
  <dialog id="spawn-dialog" class="ps-dialog ps-modal" closedby="any" aria-labelledby="spawn-dialog-title"></dialog>
  <dialog id="confirm-dialog" class="ps-dialog ps-confirm" closedby="any" aria-labelledby="confirm-dialog-title"></dialog>

  <div id="toast-region" class="toast-region" popover="manual" role="region" aria-label="Notifications" aria-live="polite" aria-atomic="false"></div>
  <div id="sr-announcer" class="sr-only" aria-live="polite" aria-atomic="true"></div>

  <!-- INLINE_SCRIPT -->
</body>
</html>
```

Responsive split rule (CSS Container Query on `.panel-shell` with `container-type: inline-size`):
- Below `760px`: standard tabbed view (`[hidden]` hides inactive `.view-panel`).
- At `>= 760px`: `.panel-main` becomes a 2-column grid (`300px 1fr`), showing `#view-workers` (left sidebar) and `#view-live` (right board) side-by-side simultaneously (overriding `hidden` visually with `display: flex` on both panels, while hiding the compact `.ps-roster-strip` inside `#view-live` and hiding the narrow tablist in `#panel-header`!).

---

## 3. CSS Architecture (`ui/styles/01-tokens.css`, `02-layout.css`, `03-panel.css`)

First line of `01-tokens.css`:
```css
@layer reset, tokens, layout, components, views, utilities;
```

Core tokens (`--ps-*` mapped to Antigravity host tokens with `light-dark()` + `@media (prefers-color-scheme: dark)` fallbacks):
- `--ps-bg`, `--ps-bg-subtle`, `--ps-bg-elevated`, `--ps-bg-hover`
- `--ps-fg`, `--ps-fg-muted`, `--ps-fg-subtle`
- `--ps-border`, `--ps-border-subtle`, `--ps-ring`
- Status semantic colors (`working` blue, `waiting` green, `stopped` amber, `killed` neutral):
  - `--ps-working`, `--ps-working-bg`
  - `--ps-waiting`, `--ps-waiting-bg`
  - `--ps-stopped`, `--ps-stopped-bg`
  - `--ps-killed`, `--ps-killed-bg`
  - `--ps-danger`, `--ps-danger-bg`
- Typography: `--ps-font-sans`, `--ps-font-mono`
- Spacing & Radii: `--ps-space-1` (4px) .. `--ps-space-5` (20px), `--ps-radius-sm` (6px), `--ps-radius-md` (10px), `--ps-radius-lg` (14px), `--ps-radius-pill` (999px).

Shared CSS class names used across JS components:
- Header (`header-nav.js`): `.ps-header-row`, `.ps-brand`, `.ps-swarm-select`, `.ps-swarm-title`, `.ps-live-btn`, `.ps-live-dot`, `.ps-tabs`, `.ps-tab`, `.ps-tab-badge`, `.ps-header-actions`, `.ps-icon-btn`
- Status indicators: `.ps-dot`, `.ps-dot--working`, `.ps-dot--waiting`, `.ps-dot--stopped`, `.ps-dot--killed`, `.ps-badge`, `.ps-badge--working`, `.ps-badge--waiting`, `.ps-badge--stopped`, `.ps-badge--killed`
- Buttons & inputs: `.ps-btn`, `.ps-btn--primary`, `.ps-btn--ghost`, `.ps-btn--danger`, `.ps-btn--sm`, `.ps-input`, `.ps-textarea`, `.ps-select`, `.ps-field`, `.ps-label`, `.ps-hint`
- Board feed (`board-feed.js`):
  - `.ps-roster-strip`, `.ps-worker-chip`, `.ps-worker-chip.is-active`, `.ps-chip-name`, `.ps-chip-activity`
  - `.ps-board-toolbar`, `.ps-filter-pills`, `.ps-pill`, `.ps-search-wrap`, `.ps-search-input`, `.ps-board-stream`, `.ps-jump-latest`
  - `.ps-msg`, `.ps-msg--coordinator`, `.ps-msg--grouped`, `.ps-msg-head`, `.ps-msg-agent`, `.ps-msg-time`, `.ps-msg-seq`, `.ps-msg-actions`, `.ps-msg-body`, `.ps-msg-body.is-clamped`, `.ps-msg-expand`
  - `.ps-msg-system`
  - Markdown-lite (`format.js`): `.ps-md-p`, `.ps-md-heading`, `.ps-md-list`, `.ps-md-codeblock`, `.ps-md-code-head`, `.ps-md-code-copy`, `.ps-md-code`, `.ps-mention`, `.ps-file-link`, `.ps-search-mark`
- Composer (`board-composer.js`): `.ps-composer`, `.ps-composer-box`, `.ps-composer-input`, `.ps-composer-send`, `.ps-mention-menu`, `.ps-mention-item`, `.ps-mention-item[aria-selected="true"]`
- Workers view (`workers-view.js`): `.ps-workers-head`, `.ps-workers-summary`, `.ps-worker-tree`, `.ps-worker-node`, `.ps-worker-card`, `.ps-worker-card.is-selected`, `.ps-worker-top`, `.ps-worker-name`, `.ps-worker-meta`, `.ps-worker-preview`, `.ps-worker-tags`, `.ps-tag`, `.ps-worker-actions`, `.ps-killed-details`, `.ps-empty`
- Dialogs & Drawer (`worker-drawer.js`, `spawn-dialog.js`, `confirm-toast.js`):
  - `.ps-dialog-head`, `.ps-dialog-title`, `.ps-dialog-body`, `.ps-dialog-foot`, `.ps-dl`, `.ps-dl-row`, `.ps-drawer-posts`, `.ps-drawer-post`, `.ps-model-form`, `.ps-advanced-details`, `.ps-toast`, `.ps-toast--info`, `.ps-toast--success`, `.ps-toast--warn`, `.ps-toast--error`

---

## 4. Client JS Module Contracts (`ui/src/`)

### 4.1 `ui/src/bridge/mcp-client.js` (EXISTING — DO NOT MODIFY)
Already provides `createMcpBridge({ onToolInput, onToolResult, onHostContext })`.

### 4.2 `ui/src/state/store.js`
Exports:
- `TABS = Object.freeze(['live', 'workers'])`
- `createStore()`:
  State shape:
  ```js
  {
    connected: false,
    loading: true,
    error: null,
    theme: 'light',
    capabilities: { serverTools: true, message: false, updateModelContext: false, openLinks: false },
    activeTab: 'live',
    pollEnabled: true,
    pollStatus: 'idle', // 'idle' | 'live' | 'paused' | 'error'
    lastSyncedAt: null,
    swarms: [],
    activeSwarmId: null,
    hasSwarm: false,
    swarm: null, // { swarm_id, title, repo_root, default_model, head_seq }
    members: [],
    counts: { active: 0, working: 0, waiting: 0, stopped: 0, killed: 0 },
    messages: [],
    headSeq: 0,
    lastSeenBoardSeq: 0,
    filters: {
      search: '',
      member: '',       // '' or member name (matches sender OR mentioned)
      showKilled: false,
    },
    selectedWorker: null,
    modelsCache: null,  // { default_model, models: string[], raw }
  }
  ```
  Methods:
  - `getState()`
  - `subscribe(listener)` -> unsubscribe fn
  - `setState(partial)`
  - `setFilters(partial)`
  - `setActiveTab(tab)` (marks `lastSeenBoardSeq = headSeq` when tab is `'live'`)
  - `applySnapshot(snapshot)` (merges delta or full messages deduped by `seq`, updates `members`, `counts`, `swarms`, `swarm`, `headSeq`; clears selection on swarm switch)
  - `selectFilteredMessages()` -> messages matching `filters.member` (sender or mentioned/all) and `filters.search`
  - `selectActiveMembers()` -> non-coordinator members with `status !== 'killed'`
  - `selectKilledMembers()` -> non-coordinator members with `status === 'killed'`
  - `selectUnreadBoardCount()` -> count of messages with `seq > lastSeenBoardSeq`

### 4.3 `ui/src/utils/format.js`
Exports:
- `formatRelativeTime(isoString, nowMs = Date.now()): string`
- `formatShortTime(isoString): string`
- `formatIdle(seconds): string` (e.g. `14s`, `2m 10s`, or `''`)
- `shortModel(modelSpec): string` (e.g. `'provider/model:high' -> 'model:high'`; `''` and `'default'` both return `'default'`)
- `truncateMiddle(str, maxLen = 44): string`
- `parseModelsRaw(rawText): string[]`
- `renderSafeMessageBody(text, { knownMembers = [], searchQuery = '', onMentionClick, onFileClick, onCopyCode } = {}): DocumentFragment`

### 4.4 `ui/src/utils/a11y.js`
Exports:
- `announce(message, priority = 'polite'): void`
- `setupRovingTabindex(container, itemSelector, { orientation = 'horizontal', onSelect } = {}): () => void`
- `openAccessibleDialog(dialogEl, { onClose, lightDismiss = true } = {}): () => void`
- `closeAccessibleDialog(dialogEl): void`

### 4.5 Component & View Mount Signatures
Every mounted module returns `{ update(state), destroy() }` (plus dialog methods where noted):
- `ui/src/components/header-nav.js`: `mountHeaderNav(container, { store, actions })` -> `{ update, destroy }`
- `ui/src/views/board-feed.js`: `mountBoardFeed(container, { store, actions })` -> `{ update, destroy }`
- `ui/src/components/board-composer.js`: `mountBoardComposer(container, { store, actions })` -> `{ update, destroy, insertMention(name), focus() }`
- `ui/src/views/workers-view.js`: `mountWorkersView(container, { store, actions })` -> `{ update, destroy }`
- `ui/src/components/worker-drawer.js`: `mountWorkerDrawer(dialogEl, { store, actions })` -> `{ open(memberName), close(), update(state), destroy() }`
- `ui/src/components/spawn-dialog.js`: `mountSpawnDialog(dialogEl, { store, actions })` -> `{ open(mode = 'worker'), close(), update(state), destroy() }` (`mode`: `'worker' | 'swarm'`)
- `ui/src/components/confirm-toast.js`:
  - `mountConfirmDialog(dialogEl)` -> `{ confirm({ title, message, confirmLabel, danger }): Promise<{ confirmed }>, destroy() }`
  - `createToastManager(containerEl)` -> `{ show({ message, kind = 'info', duration = 4000, assertive = false }), dismissAll(), destroy() }`

### 4.6 Shared `actions` Object (`ui/src/main.js`)
```js
actions = {
  refresh(opts),                  // { full?, quiet? }
  togglePoll(),
  switchSwarm(swarmId),
  setTab(tab),                    // 'live' | 'workers'
  openSpawnDialog(mode),          // 'worker' | 'swarm'
  openWorkerDrawer(memberName),
  mentionWorker(memberName),      // focuses board composer & inserts @name
  filterByMember(name),           // '' to clear, or member name
  setSearch(query),
  postMessage(text),
  addWorker(params),              // { name, brief, n?, tasks?, model?, fork?, workspace? }
  createSwarm(params),            // { title, repo_root? }
  switchModel(memberName, model, reason),
  killWorker(memberName, opts),   // { all? }
  loadModels(search),
  openFile(filePath),
  copyText(text, label),
  confirm(opts),
  toast(opts),
}
```
