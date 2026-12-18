// Pi Swarm Side Panel - formatting helpers and safe Markdown-lite renderer.
//
// Contract: ui/CONTRACT.md section 4.3.
// `renderSafeMessageBody` builds DOM only with createElement, createTextNode,
// textContent, setAttribute and appendChild. It never parses markup, so
// message text cannot inject elements, attributes or script.

const ELLIPSIS = '\u2026';
const MINUTE = 60;
const HOUR = 3600;
const DAY = 86400;
const MAX_RENDER_CHARS = 40000;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function toDate(value) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const date = new Date(typeof value === 'string' ? value.trim() : value);
  return Number.isNaN(date.getTime()) ? null : date;
}

const pad2 = (n) => String(n).padStart(2, '0');

// ---------------------------------------------------------------------------
// Time, model and text helpers
// ---------------------------------------------------------------------------

/** `just now`, `5m ago`, `3h ago`, `2d ago`, then a short date. */
export function formatRelativeTime(isoString, nowMs = Date.now()) {
  const date = toDate(isoString);
  if (!date) return '';
  const seconds = Math.floor((Number(nowMs) - date.getTime()) / 1000);
  if (!Number.isFinite(seconds) || seconds < 45) return 'just now';
  if (seconds < HOUR) return `${Math.max(1, Math.floor(seconds / MINUTE))}m ago`;
  if (seconds < DAY) return `${Math.floor(seconds / HOUR)}h ago`;
  if (seconds < 7 * DAY) return `${Math.floor(seconds / DAY)}d ago`;
  const options = { month: 'short', day: 'numeric' };
  if (date.getFullYear() !== new Date(Number(nowMs)).getFullYear()) options.year = 'numeric';
  return date.toLocaleDateString('en-US', options);
}

/** Local `HH:MM` (24 hour), or `` for an invalid time. */
export function formatShortTime(isoString) {
  const date = toDate(isoString);
  return date ? `${pad2(date.getHours())}:${pad2(date.getMinutes())}` : '';
}

/** `14s`, `2m 10s`, `1h 5m`, `2d 3h`, or `` for no value. */
export function formatIdle(seconds) {
  if (seconds === null || seconds === undefined || seconds === '') return '';
  const value = Number(seconds);
  if (!Number.isFinite(value) || value < 0) return '';
  const t = Math.floor(value);
  if (t < MINUTE) return `${t}s`;
  if (t < HOUR) return `${Math.floor(t / MINUTE)}m ${t % MINUTE}s`;
  if (t < DAY) return `${Math.floor(t / HOUR)}h ${Math.floor((t % HOUR) / MINUTE)}m`;
  return `${Math.floor(t / DAY)}d ${Math.floor((t % DAY) / HOUR)}h`;
}

/** Last path segment of a model spec: `provider/model:high` -> `model:high`. */
export function shortModel(modelSpec) {
  if (typeof modelSpec !== 'string' || !modelSpec.trim()) return 'default';
  const spec = modelSpec.trim();
  const parts = spec.split('/').filter(Boolean);
  return parts.length ? parts[parts.length - 1] : spec;
}

/** Keep the start and end of a long string, with an ellipsis in the middle. */
export function truncateMiddle(str, maxLen = 44) {
  const value = typeof str === 'string' ? str : String(str ?? '');
  const max = Math.max(2, Math.floor(Number(maxLen)) || 44);
  const chars = Array.from(value);
  if (chars.length <= max) return value;
  const keep = max - 1;
  const head = Math.ceil(keep / 2);
  const tail = keep - head;
  return chars.slice(0, head).join('') + ELLIPSIS + (tail ? chars.slice(-tail).join('') : '');
}

// ---------------------------------------------------------------------------
// Model list parsing (`pi --list-models` output)
// ---------------------------------------------------------------------------

const ANSI_RE = /\u001b\[[0-9;?]*[ -\/]*[@-~]/g;
const MODEL_ID_RE = /^[A-Za-z0-9][\w.:@+\/-]*$/;
const HEADER_WORD_RE = /^(provider|model|id|name|context|model id)$/i;

function isModelId(id) {
  return typeof id === 'string' && id.length <= 200 && MODEL_ID_RE.test(id) && !HEADER_WORD_RE.test(id);
}

function modelIdFromObject(item) {
  if (typeof item === 'string') return item.trim();
  if (!isObject(item)) return '';
  const id = [item.id, item.model, item.name].find((v) => typeof v === 'string' && v.trim());
  if (!id) return '';
  const provider = typeof item.provider === 'string' ? item.provider.trim() : '';
  const trimmed = id.trim();
  return !provider || trimmed.startsWith(`${provider}/`) ? trimmed : `${provider}/${trimmed}`;
}

/**
 * Parse model IDs (`provider/model` when the provider is known) from a column
 * table, a plain list, JSON, or an object such as { models } or { raw }.
 * Returns unique IDs in source order.
 */
export function parseModelsRaw(rawText) {
  const out = new Set();
  const addAll = (items) => {
    for (const item of items) {
      const id = modelIdFromObject(item);
      if (isModelId(id)) out.add(id);
    }
  };

  if (Array.isArray(rawText)) {
    addAll(rawText);
    return [...out];
  }
  if (isObject(rawText)) {
    if (Array.isArray(rawText.models) && rawText.models.length) {
      addAll(rawText.models);
      return [...out];
    }
    return typeof rawText.raw === 'string' ? parseModelsRaw(rawText.raw) : [];
  }
  if (typeof rawText !== 'string') return [];

  const text = rawText.replace(ANSI_RE, '').trim();
  if (!text) return [];

  if (text.startsWith('[') || text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      const list = Array.isArray(parsed) ? parsed : (parsed?.models ?? parsed?.data ?? []);
      if (Array.isArray(list)) {
        addAll(list);
        return [...out];
      }
    } catch {
      // Not JSON: parse as text below.
    }
  }

  let columns = null;
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    if (/^[\s\-=+|_:.]+$/.test(line)) continue; // Table border or separator.
    line = line.replace(/^(?:[-*+]|\d+[.)])\s+/, '');

    const cells = line.includes('|')
      ? line.split('|').map((cell) => cell.trim()).filter(Boolean)
      : line.split(/\s+/).filter(Boolean);
    if (!cells.length) continue;

    const lower = cells.map((cell) => cell.toLowerCase());
    const modelIndex = lower.findIndex((cell) => cell === 'model' || cell === 'id' || cell === 'model id');
    if (modelIndex !== -1 && (lower.includes('provider') || lower.includes('context') || lower.includes('name'))) {
      columns = { model: modelIndex, provider: lower.indexOf('provider') };
      continue;
    }

    if (columns) {
      const model = cells[columns.model];
      const provider = columns.provider >= 0 ? cells[columns.provider] : '';
      if (!model) continue;
      const id = !provider || model.startsWith(`${provider}/`) ? model : `${provider}/${model}`;
      if (isModelId(id)) out.add(id);
      continue;
    }

    if (line.endsWith(':')) continue; // Section title such as `Available models:`.
    const slashCell = cells.find((cell) => cell.includes('/') && isModelId(cell));
    if (slashCell) {
      out.add(slashCell);
      continue;
    }
    // Without a header, accept a single token or a token that looks like an ID.
    const first = cells[0];
    if (isModelId(first) && (cells.length === 1 || /[\d-]/.test(first))) out.add(first);
  }
  return [...out];
}

// ---------------------------------------------------------------------------
// Safe Markdown-lite renderer
// ---------------------------------------------------------------------------

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*([\w+#.-]*)[^`]*$/;
const HEADING_RE = /^ {0,3}(#{1,3})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;
const BULLET_RE = /^ {0,3}[-*+][ \t]+(.*)$/;
const ORDERED_RE = /^ {0,3}(\d{1,4})[.)][ \t]+(.*)$/;
const RULE_RE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const CODE_SPAN_RE = /`([^`\n]+)`/g;
const BOLD_RE = /\*\*(?=\S)([^\n]*?\S)\*\*/g;
// Group 1: boundary. Group 2: mention name. Group 3: file path (+ optional :line:col).
const TOKEN_RE =
  /(^|[^\w@\/.:~-])(?:@([A-Za-z0-9][\w-]*)|((?:\/[\w@+.-]+(?:\/[\w@+.-]+)+\/?|(?:\.\/)?(?:src|ui|test|scripts)\/[\w@+.-]+(?:\/[\w@+.-]+)*\/?)(?::\d+(?::\d+)?)?))/g;

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function el(tag, className) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  return node;
}

function textNode(value) {
  if (typeof document.createTextNode === 'function') return document.createTextNode(value);
  const span = document.createElement('span');
  span.textContent = value;
  return span;
}

function invoke(handler, ...args) {
  if (typeof handler !== 'function') return;
  try {
    const out = handler(...args);
    if (out && typeof out.then === 'function') out.then(undefined, (err) => console.error('[pi-swarm format]', err));
  } catch (err) {
    console.error('[pi-swarm format] Handler failed.', err);
  }
}

function actionButton(className, onClick) {
  const button = el('button', className);
  button.setAttribute('type', 'button');
  if (typeof button.addEventListener === 'function') {
    button.addEventListener('click', (event) => {
      event?.preventDefault?.();
      event?.stopPropagation?.();
      onClick(event);
    });
  }
  return button;
}

function isIterable(value) {
  return value !== null && typeof value === 'object' && typeof value[Symbol.iterator] === 'function';
}

function createContext({ knownMembers = [], searchQuery = '', onMentionClick, onFileClick, onCopyCode } = {}) {
  const members = new Set(['all']);
  for (const member of isIterable(knownMembers) ? knownMembers : []) {
    const name = typeof member === 'string' ? member : member?.name;
    if (typeof name === 'string' && name) members.add(name.toLowerCase());
  }
  const query = typeof searchQuery === 'string' ? searchQuery.trim().slice(0, 200) : '';
  return {
    members,
    searchRe: query ? new RegExp(escapeRegExp(query), 'gi') : null,
    onMentionClick,
    onFileClick,
    onCopyCode,
  };
}

/** Run `onText` for plain runs and `onMatch` for each match of a global regex. */
function splitApply(text, re, onText, onMatch) {
  re.lastIndex = 0;
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    if (!m[0]) {
      re.lastIndex += 1;
      continue;
    }
    if (m.index > last) onText(text.slice(last, m.index));
    last = m.index + m[0].length;
    onMatch(m);
  }
  if (last < text.length) onText(text.slice(last));
}

/** Append text, wrapping search hits in <mark class="ps-search-mark">. */
function appendText(parent, value, ctx) {
  if (!value) return;
  if (!ctx.searchRe) {
    parent.appendChild(textNode(value));
    return;
  }
  splitApply(
    value,
    ctx.searchRe,
    (run) => parent.appendChild(textNode(run)),
    (m) => {
      const mark = el('mark', 'ps-search-mark');
      mark.textContent = m[0];
      parent.appendChild(mark);
    },
  );
}

function renderTokens(parent, text, ctx) {
  splitApply(
    text,
    TOKEN_RE,
    (run) => appendText(parent, run, ctx),
    (m) => {
      appendText(parent, m[1], ctx);
      if (m[2]) {
        const name = m[2].replace(/-+$/, '');
        if (ctx.members.has(name.toLowerCase())) {
          const button = actionButton('ps-mention', () => invoke(ctx.onMentionClick, name));
          button.setAttribute('data-mention', name);
          button.setAttribute('title', `Mention ${name}`);
          appendText(button, `@${name}`, ctx);
          parent.appendChild(button);
        } else {
          appendText(parent, `@${name}`, ctx);
        }
        appendText(parent, m[2].slice(name.length), ctx);
        return;
      }
      const path = m[3].replace(/[.,;:]+$/, '');
      const button = actionButton('ps-file-link', () => invoke(ctx.onFileClick, path));
      button.setAttribute('data-path', path);
      button.setAttribute('title', `Open ${path}`);
      appendText(button, path, ctx);
      parent.appendChild(button);
      appendText(parent, m[3].slice(path.length), ctx);
    },
  );
}

function renderRich(parent, text, ctx) {
  splitApply(
    text,
    BOLD_RE,
    (run) => renderTokens(parent, run, ctx),
    (m) => {
      const strong = el('strong');
      renderTokens(strong, m[1], ctx);
      parent.appendChild(strong);
    },
  );
}

/** Inline Markdown: `code`, **bold**, @mentions, file paths, search marks. */
function renderInline(parent, text, ctx) {
  splitApply(
    text,
    CODE_SPAN_RE,
    (run) => renderRich(parent, run, ctx),
    (m) => {
      const code = el('code', 'ps-md-inline-code');
      appendText(code, m[1], ctx);
      parent.appendChild(code);
    },
  );
}

function isFenceClose(line, mark) {
  const t = line.trim();
  return t.length >= mark.length && t === mark[0].repeat(t.length);
}

/** Split text into code, heading, rule, list and paragraph blocks. */
function parseBlocks(text) {
  const lines = text.split('\n');
  const blocks = [];
  let para = null;
  let list = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const fence = FENCE_RE.exec(line);
    if (fence) {
      para = null;
      list = null;
      const body = [];
      for (i += 1; i < lines.length && !isFenceClose(lines[i], fence[1]); i += 1) body.push(lines[i]);
      blocks.push({ type: 'code', lang: fence[2].slice(0, 24), code: body.join('\n') });
      continue;
    }
    if (!line.trim()) {
      para = null;
      list = null;
      continue;
    }
    const heading = HEADING_RE.exec(line);
    if (heading || RULE_RE.test(line)) {
      para = null;
      list = null;
      blocks.push(heading ? { type: 'heading', level: heading[1].length, text: heading[2] } : { type: 'rule' });
      continue;
    }
    const bullet = BULLET_RE.exec(line);
    const ordered = bullet ? null : ORDERED_RE.exec(line);
    if (bullet || ordered) {
      para = null;
      const kind = bullet ? 'ul' : 'ol';
      if (!list || list.kind !== kind) {
        list = { type: 'list', kind, start: ordered ? Number(ordered[1]) : 1, items: [] };
        blocks.push(list);
      }
      list.items.push(bullet ? bullet[1] : ordered[2]);
      continue;
    }
    if (list) {
      list.items[list.items.length - 1] += ` ${line.trim()}`;
      continue;
    }
    if (!para) {
      para = { type: 'para', lines: [] };
      blocks.push(para);
    }
    para.lines.push(line);
  }
  return blocks;
}

function copyCode(ctx, code) {
  if (typeof ctx.onCopyCode === 'function') {
    invoke(ctx.onCopyCode, code);
    return;
  }
  const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : null;
  if (clipboard && typeof clipboard.writeText === 'function') invoke(() => clipboard.writeText(code));
}

function renderCodeBlock(block, ctx) {
  const wrap = el('div', 'ps-md-codeblock');
  const head = el('div', 'ps-md-code-head');
  const lang = el('span', 'ps-md-code-lang');
  lang.textContent = block.lang || 'text';
  const copy = actionButton('ps-md-code-copy', () => copyCode(ctx, block.code));
  copy.textContent = 'Copy';
  copy.setAttribute('aria-label', `Copy ${block.lang || 'code'} block`);
  head.appendChild(lang);
  head.appendChild(copy);
  const pre = el('pre', 'ps-md-code');
  const code = el('code');
  if (block.lang) code.setAttribute('data-lang', block.lang);
  appendText(code, block.code, ctx);
  pre.appendChild(code);
  wrap.appendChild(head);
  wrap.appendChild(pre);
  return wrap;
}

function renderBlock(block, ctx) {
  switch (block.type) {
    case 'code':
      return renderCodeBlock(block, ctx);
    case 'heading': {
      const node = el(`h${block.level + 2}`, `ps-md-heading ps-md-h${block.level}`);
      renderInline(node, block.text, ctx);
      return node;
    }
    case 'rule':
      return el('hr', 'ps-md-rule');
    case 'list': {
      const node = el(block.kind, 'ps-md-list');
      if (block.kind === 'ol' && block.start !== 1) node.setAttribute('start', String(block.start));
      for (const item of block.items) {
        const li = el('li');
        renderInline(li, item, ctx);
        node.appendChild(li);
      }
      return node;
    }
    default: {
      const node = el('p', 'ps-md-p');
      block.lines.forEach((line, index) => {
        if (index > 0) node.appendChild(el('br'));
        renderInline(node, line, ctx);
      });
      return node;
    }
  }
}

/**
 * Render a board message as safe DOM. Supports headings (#, ##, ###),
 * bullet and numbered lists, fenced code with a language label and Copy
 * button, inline code, bold, @mentions (known members or `all`), file
 * paths, and search highlights. Returns a DocumentFragment.
 */
export function renderSafeMessageBody(text, options = {}) {
  if (typeof document === 'undefined' || !document) return null;
  const fragment =
    typeof document.createDocumentFragment === 'function' ? document.createDocumentFragment() : el('div');
  const ctx = createContext(isObject(options) ? options : {});
  let source = typeof text === 'string' ? text : String(text ?? '');
  source = source.replace(/\r\n?/g, '\n');
  const truncated = source.length > MAX_RENDER_CHARS;
  if (truncated) source = source.slice(0, MAX_RENDER_CHARS);

  for (const block of parseBlocks(source)) {
    try {
      fragment.appendChild(renderBlock(block, ctx));
    } catch (err) {
      console.error('[pi-swarm format] Cannot render a block.', err);
      const fallback = el('p', 'ps-md-p');
      fallback.textContent = block.code ?? block.text ?? (block.lines || block.items || []).join('\n');
      fragment.appendChild(fallback);
    }
  }
  if (truncated) {
    const note = el('p', 'ps-md-p ps-md-truncated');
    note.textContent = 'Message truncated.';
    fragment.appendChild(note);
  }
  return fragment;
}
