// Pi Swarm Side Panel - MCP Apps bridge.
//
// Contract: ui/CONTRACT.md section 4.1.
// This module is the only place that talks to the host. It wraps the
// MCP Apps SDK `App` class and gives the rest of the UI a small, safe API.
//
// Rules applied here:
// - Register all host handlers BEFORE `app.connect()` so no notification is lost.
// - Apply host theme and style variables on connect and on every live change.
// - Limit concurrent `tools/call` requests to 16 (Antigravity caps at 24).
// - Gate message, model context, and link calls on host capabilities.
// - Wrap the Antigravity `toggle-aux-pane` extension and handle -32601.
// - No storage APIs, no eval, no DOM HTML sinks.

// The SDK bundle includes zod v4. Each zod object schema reads the global
// `jitless` flag WHEN IT IS CREATED, and then tests `new Function('')`.
// The host CSP blocks that test and logs a violation, and later parses
// compile more functions. The SDK creates its schemas when its module
// runs, so the flag must be set BEFORE the SDK module runs. For this
// reason the SDK loads lazily through `loadSdk()` and not through a
// static import (static imports run before this module body).
// zod reads its config from this shared global object.
function disableZodJit() {
  const config = globalThis.__zod_globalConfig ?? (globalThis.__zod_globalConfig = {});
  config.jitless = true;
}
disableZodJit();

let sdk = null;
let sdkPromise = null;

/** Load the MCP Apps SDK one time. esbuild inlines this module in the bundle. */
function loadSdk() {
  if (sdk) return Promise.resolve(sdk);
  if (!sdkPromise) {
    disableZodJit();
    sdkPromise = import('@modelcontextprotocol/ext-apps/app-with-deps').then(
      (mod) => {
        sdk = mod;
        return mod;
      },
      (err) => {
        sdkPromise = null;
        throw err;
      },
    );
  }
  return sdkPromise;
}

export const MAX_CONCURRENT_CALLS = 16;
export const CONNECT_TIMEOUT_MS = 15_000;
export const DEFAULT_CALL_TIMEOUT_MS = 120_000;
export const JSONRPC_METHOD_NOT_FOUND = -32601;
export const TOGGLE_AUX_PANE_METHOD = 'com.google.antigravity/toggle-aux-pane';

const APP_INFO = Object.freeze({ name: 'Pi Swarm Panel', version: '0.1.0' });
const LOG_PREFIX = '[pi-swarm bridge]';

// Minimal Standard Schema V1 (see standardschema.dev) for the
// toggle-aux-pane result. The SDK validates request results only through
// `~standard.validate`, so a separate zod copy is not necessary.
// Unknown keys stay in the result.
const ToggleAuxPaneResultSchema = Object.freeze({
  '~standard': Object.freeze({
    version: 1,
    vendor: 'pi-swarm',
    validate(value) {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return { issues: [{ message: 'Expected an object result.' }] };
      }
      if (value.isError !== undefined && typeof value.isError !== 'boolean') {
        return { issues: [{ message: 'Expected a boolean.', path: ['isError'] }] };
      }
      return { value };
    },
  }),
});

/** Error for a tool call that the server marked with `isError: true`. */
export class McpToolError extends Error {
  constructor(message, { toolName, result, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'McpToolError';
    this.toolName = toolName;
    this.result = result;
  }
}

/** Error for a host feature that is not available on this surface. */
export class HostCapabilityError extends Error {
  constructor(capability, message) {
    super(message || `The host does not support "${capability}" here.`);
    this.name = 'HostCapabilityError';
    this.capability = capability;
  }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** `Promise.withResolvers()` with a small fallback for older engines. */
function createDeferred() {
  if (typeof Promise.withResolvers === 'function') return Promise.withResolvers();
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function abortReason(signal) {
  return signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Call a consumer callback. Never let a consumer error break the SDK. */
function safeInvoke(label, fn, ...args) {
  if (typeof fn !== 'function') return;
  try {
    const out = fn(...args);
    if (out && typeof out.then === 'function') {
      out.then(undefined, (err) => console.error(`${LOG_PREFIX} ${label} handler failed:`, err));
    }
  } catch (err) {
    console.error(`${LOG_PREFIX} ${label} handler failed:`, err);
  }
}

function errorCode(err) {
  if (!err || typeof err !== 'object') return undefined;
  if (typeof err.code === 'number') return err.code;
  if (typeof err.cause?.code === 'number') return err.cause.code;
  return undefined;
}

function isMethodNotFound(err) {
  if (errorCode(err) === JSONRPC_METHOD_NOT_FOUND) return true;
  const message = typeof err?.message === 'string' ? err.message : '';
  return /-32601|method not found/i.test(message);
}

/** Return the text of the first `text` content block, or ''. */
function firstText(result) {
  const content = Array.isArray(result?.content) ? result.content : [];
  const block = content.find((item) => item && item.type === 'text' && typeof item.text === 'string');
  return block ? block.text : '';
}

function tryParseJson(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, value: undefined };
  }
}

/** Get a short error message from an `isError` tool result. */
function describeToolError(result) {
  const sc = result?.structuredContent;
  if (isPlainObject(sc)) {
    if (typeof sc.error === 'string' && sc.error) return sc.error;
    if (typeof sc.error?.message === 'string' && sc.error.message) return sc.error.message;
    if (typeof sc.message === 'string' && sc.message) return sc.message;
  }
  const text = firstText(result).trim();
  if (text) {
    const parsed = tryParseJson(text);
    if (parsed.ok && isPlainObject(parsed.value)) {
      const v = parsed.value;
      if (typeof v.error === 'string' && v.error) return v.error;
      if (typeof v.error?.message === 'string' && v.error.message) return v.error.message;
      if (typeof v.message === 'string' && v.message) return v.message;
    }
    return text;
  }
  return 'The tool returned an error with no detail.';
}

/**
 * Get the data from a CallToolResult.
 * Order: `structuredContent`, then JSON in `content[0].text`, then raw text.
 * Returns `null` when the result has no data.
 */
export function extractToolData(result) {
  if (!result || typeof result !== 'object') return null;
  if (result.structuredContent !== undefined && result.structuredContent !== null) {
    return result.structuredContent;
  }
  const text = firstText(result);
  if (!text) return null;
  const parsed = tryParseJson(text);
  return parsed.ok ? parsed.value : text;
}

/**
 * Parse a CallToolResult from `tools/call`.
 * Throws `McpToolError` when `isError` is true or the result is missing.
 */
export function parseToolResult(toolName, result) {
  if (!result || typeof result !== 'object') {
    throw new McpToolError(`Tool "${toolName}" returned no result.`, { toolName, result });
  }
  if (result.isError) {
    throw new McpToolError(`Tool "${toolName}" failed: ${describeToolError(result)}`, { toolName, result });
  }
  return extractToolData(result);
}

/**
 * Convert a file path to a `file://` URI.
 * Accepts POSIX absolute paths, Windows drive paths, UNC paths, and
 * existing `file://` URIs. A relative path needs `baseDir`.
 * Strips a trailing `:line` or `:line:col` suffix.
 * Returns `null` when the path cannot become a valid URI.
 */
/** Resolve `.`/`..` segments of an absolute, slash-normalized path into {prefix, segments}. Does not go above the root. */
function resolveAbsoluteSegments(absPath) {
  let prefix = '';
  let rest = absPath;
  const drive = /^([a-z]):\//i.exec(absPath);
  if (drive) {
    prefix = `/${drive[1].toUpperCase()}:`;
    rest = absPath.slice(2);
  } else if (absPath.startsWith('//')) {
    // UNC path: //server/share/dir -> file://server/share/dir
    const parts = absPath.slice(2).split('/');
    const host = parts.shift();
    if (!host) return null;
    prefix = `//${encodeURIComponent(host)}`;
    rest = `/${parts.join('/')}`;
  }

  const out = [];
  for (const seg of rest.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      out.pop();
      continue;
    }
    out.push(seg);
  }
  return { prefix, segments: out };
}

export function toFileUri(filePath, baseDir = '') {
  if (typeof filePath !== 'string') return null;
  let p = filePath.trim();
  if (!p) return null;

  if (/^file:/i.test(p)) {
    try {
      const url = new URL(p);
      return url.protocol === 'file:' ? url.href : null;
    } catch {
      return null;
    }
  }
  // Reject other schemes (http:, ui:, data:, and similar). Keep drive letters.
  if (/^[a-z][a-z0-9+.-]+:/i.test(p) && !/^[a-z]:[\\/]/i.test(p)) return null;

  p = p.replace(/\\/g, '/').replace(/:(\d+)(?::\d+)?$/, '');
  if (p.startsWith('~')) return null;

  const isAbsolute = (value) => value.startsWith('/') || /^[a-z]:\//i.test(value);
  let baseResolved = null;
  if (!isAbsolute(p)) {
    if (typeof baseDir !== 'string' || !baseDir.trim()) return null;
    const base = baseDir.trim().replace(/\\/g, '/').replace(/\/+$/, '');
    if (!isAbsolute(base)) return null;
    baseResolved = resolveAbsoluteSegments(base);
    p = `${base}/${p}`;
  } else if (typeof baseDir === 'string' && baseDir.trim()) {
    const base = baseDir.trim().replace(/\\/g, '/').replace(/\/+$/, '');
    if (isAbsolute(base)) baseResolved = resolveAbsoluteSegments(base);
  }

  const resolved = resolveAbsoluteSegments(p);
  if (!resolved) return null;
  const { prefix, segments: out } = resolved;
  if (out.length === 0) return null;

  // Explicit post-normalization containment check: when a baseDir was supplied
  // and resolves to an absolute path, the final resolved path must stay within
  // it (same drive/host prefix, and baseDir's segments are a literal prefix).
  if (baseResolved) {
    const sameDrive = prefix.toLowerCase() === baseResolved.prefix.toLowerCase();
    const withinBase =
      sameDrive &&
      baseResolved.segments.length <= out.length &&
      baseResolved.segments.every((seg, i) => seg === out[i]);
    if (!withinBase) return null;
  }

  const pathPart = `${prefix}/${out.map((seg) => encodeURIComponent(seg)).join('/')}`;
  const uri = prefix.startsWith('//') ? `file:${pathPart}` : `file://${pathPart}`;
  try {
    return new URL(uri).protocol === 'file:' ? uri : null;
  } catch {
    return null;
  }
}

function isHttpUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    const url = new URL(value.trim());
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Apply host theme, style variables, and nothing else. */
function applyHostTheme(ctx) {
  if (!ctx || typeof ctx !== 'object') return;
  try {
    if (ctx.theme === 'light' || ctx.theme === 'dark') sdk?.applyDocumentTheme(ctx.theme);
  } catch (err) {
    console.warn(`${LOG_PREFIX} cannot apply theme:`, err);
  }
  try {
    const vars = ctx.styles?.variables;
    if (isPlainObject(vars)) sdk?.applyHostStyleVariables(vars);
  } catch (err) {
    console.warn(`${LOG_PREFIX} cannot apply style variables:`, err);
  }
}

// ---------------------------------------------------------------------------
// Concurrency limiter for tools/call
// ---------------------------------------------------------------------------

/**
 * FIFO limiter. At most `maxActive` tasks run at one time.
 * A queued task with an aborted signal leaves the queue and rejects.
 */
function createCallLimiter(maxActive) {
  let active = 0;
  const pending = [];

  function pump() {
    while (active < maxActive && pending.length > 0) {
      const job = pending.shift();
      if (job.signal) job.signal.removeEventListener('abort', job.onAbort);
      if (job.signal?.aborted) {
        job.reject(abortReason(job.signal));
        continue;
      }
      active += 1;
      let run;
      try {
        run = Promise.resolve(job.task());
      } catch (err) {
        run = Promise.reject(err);
      }
      run.then(job.resolve, job.reject).finally(() => {
        active -= 1;
        pump();
      });
    }
  }

  function schedule(task, signal) {
    const { promise, resolve, reject } = createDeferred();
    if (signal?.aborted) {
      reject(abortReason(signal));
      return promise;
    }
    const job = { task, resolve, reject, signal, onAbort: null };
    if (signal) {
      job.onAbort = () => {
        const index = pending.indexOf(job);
        if (index !== -1) {
          pending.splice(index, 1);
          reject(abortReason(signal));
        }
      };
      signal.addEventListener('abort', job.onAbort, { once: true });
    }
    pending.push(job);
    pump();
    return promise;
  }

  return {
    schedule,
    stats: () => ({ active, pending: pending.length, max: maxActive }),
  };
}

// ---------------------------------------------------------------------------
// Bridge
// ---------------------------------------------------------------------------

/**
 * Create the MCP Apps bridge.
 *
 * Callbacks (all optional):
 * - `onToolInput(args, params)`: tool arguments from the host.
 * - `onToolResult(data, result)`: `data` is the parsed result data
 *   (`structuredContent` or JSON text), or `null` if the result has an error
 *   or no data. `result` is the full CallToolResult (check `result.isError`).
 * - `onHostContext(context, changes)`: merged host context and the partial
 *   changes. Theme and style variables are already applied.
 * - `onToolCancelled(params)`: the host cancelled the tool call.
 */
export function createMcpBridge({
  onToolInput,
  onToolResult,
  onHostContext,
  onToolCancelled,
} = {}) {
  const limiter = createCallLimiter(MAX_CONCURRENT_CALLS);

  let app = null;
  let appPromise = null;
  let connected = false;
  let connectPromise = null;
  let lastError = null;

  /**
   * Create the SDK App one time (it is not connected yet).
   * All handlers are registered here, BEFORE connect().
   */
  function getApp() {
    if (app) return Promise.resolve(app);
    if (!appPromise) {
      appPromise = loadSdk().then(
        (mod) => {
          app = new mod.App(APP_INFO, {});
          registerHandlers(app);
          return app;
        },
        (err) => {
          appPromise = null;
          throw err;
        },
      );
    }
    return appPromise;
  }

  function registerHandlers(app) {
    app.ontoolinput = (params) => {
      const args = isPlainObject(params?.arguments) ? params.arguments : {};
      safeInvoke('tool input', onToolInput, args, params);
    };

    app.ontoolresult = (result) => {
      const data = result && !result.isError ? extractToolData(result) : null;
      safeInvoke('tool result', onToolResult, data, result);
    };

    app.ontoolcancelled = (params) => {
      safeInvoke('tool cancelled', onToolCancelled, params ?? {});
    };

    app.onhostcontextchanged = (changes) => {
      // The SDK merges partial changes. Use the merged context when available.
      const merged = app.getHostContext() ?? changes ?? null;
      applyHostTheme(changes);
      safeInvoke('host context', onHostContext, merged, changes ?? {});
    };

    // Antigravity does not send teardown. Answer it for other hosts.
    app.onteardown = async () => {
      connected = false;
      return {};
    };
  }

  function getCapabilities() {
    const caps = connected ? app.getHostCapabilities() : undefined;
    return {
      serverTools: Boolean(caps?.serverTools),
      message: Boolean(caps?.message),
      updateModelContext: Boolean(caps?.updateModelContext),
      openLinks: Boolean(caps?.openLinks),
    };
  }

  function getHostContext() {
    return connected ? (app.getHostContext() ?? null) : null;
  }

  function connect() {
    if (connectPromise) return connectPromise;
    connectPromise = (async () => {
      try {
        await getApp();
        await app.connect(undefined, { timeout: CONNECT_TIMEOUT_MS });
        connected = true;
        lastError = null;
        const hostContext = getHostContext();
        applyHostTheme(hostContext);
        if (hostContext) safeInvoke('host context', onHostContext, hostContext, hostContext);
        return { connected: true, capabilities: getCapabilities(), hostContext };
      } catch (err) {
        connected = false;
        lastError = new Error(`Cannot connect to the host: ${err?.message || err}`, { cause: err });
        console.error(`${LOG_PREFIX} connect failed:`, err);
        // Let a later connect() call try again.
        connectPromise = null;
        return { connected: false, capabilities: getCapabilities(), hostContext: null, error: lastError };
      }
    })();
    return connectPromise;
  }

  async function ensureConnected() {
    if (connected) return;
    if (connectPromise) await connectPromise;
    if (!connected) {
      throw new Error('The panel is not connected to the host.', lastError ? { cause: lastError } : undefined);
    }
  }

  function requireCapability(name) {
    if (!getCapabilities()[name]) throw new HostCapabilityError(name);
  }

  /**
   * Call a server tool. Waits in a queue when 16 calls are in flight.
   * Options: `{ signal, timeoutMs }`.
   */
  async function callTool(name, args = {}, { signal, timeoutMs = DEFAULT_CALL_TIMEOUT_MS } = {}) {
    if (typeof name !== 'string' || !name) throw new TypeError('callTool needs a tool name.');
    const toolArgs = isPlainObject(args) ? args : {};
    await ensureConnected();
    const result = await limiter.schedule(async () => {
      try {
        return await app.callServerTool(
          { name, arguments: toolArgs },
          { timeout: timeoutMs, ...(signal ? { signal } : {}) },
        );
      } catch (err) {
        if (err?.name === 'AbortError' || err?.name === 'TimeoutError') throw err;
        throw new McpToolError(`Tool "${name}" call failed: ${err?.message || err}`, { toolName: name, cause: err });
      }
    }, signal);
    return parseToolResult(name, result);
  }

  /** Send a user message to the conversation, or start a new one. */
  async function sendMessage(text, { newConversation = false } = {}) {
    const body = typeof text === 'string' ? text.trim() : '';
    if (!body) throw new TypeError('The message is empty.');
    await ensureConnected();
    requireCapability('message');
    const params = {
      role: 'user',
      content: [{ type: 'text', text: body }],
      ...(newConversation ? { _meta: { 'com.google.antigravity/message': { target: 'new' } } } : {}),
    };
    const result = await app.sendMessage(params);
    if (result?.isError) throw new Error('The host did not accept the message.');
    return {
      ...result,
      conversationId: result?._meta?.['com.google.antigravity/message']?.conversationId ?? null,
    };
  }

  /** Replace the pending model context. Empty `text` clears it. */
  async function updateModelContext(label, text) {
    await ensureConnected();
    requireCapability('updateModelContext');
    const body = typeof text === 'string' ? text : '';
    const pillLabel = typeof label === 'string' && label.trim() ? label.trim() : 'Pi Swarm';
    const content = body
      ? [{ type: 'text', text: body, _meta: { 'com.google.antigravity/ui': { label: pillLabel } } }]
      : [];
    await app.updateModelContext({ content });
  }

  /**
   * Open a workspace file in its own side pane tab (Antigravity extension).
   * Returns false when the host does not support it or nothing opened.
   * Options: `{ baseDir }` to resolve a relative path.
   */
  async function openFileInAuxPane(filePath, { baseDir = '' } = {}) {
    const uri = toFileUri(filePath, baseDir);
    if (!uri) return false;
    try {
      await ensureConnected();
    } catch {
      return false;
    }
    try {
      const result = await app.request(
        { method: TOGGLE_AUX_PANE_METHOD, params: { tabType: 'fileView', uri } },
        ToggleAuxPaneResultSchema,
      );
      return !result?.isError;
    } catch (err) {
      if (!isMethodNotFound(err)) console.warn(`${LOG_PREFIX} cannot open file in side pane:`, err);
      return false;
    }
  }

  /** Open an http or https link outside the panel. */
  async function openLink(url) {
    if (!isHttpUrl(url)) throw new TypeError('Only http and https links can open.');
    await ensureConnected();
    requireCapability('openLinks');
    const result = await app.openLink({ url: new URL(url.trim()).href });
    if (result?.isError) throw new Error('The host did not open the link.');
  }

  return {
    /** The SDK App, or null before the first `getApp()` or `connect()`. */
    get app() {
      return app;
    },
    getApp,
    connect,
    getCapabilities,
    getHostContext,
    callTool,
    sendMessage,
    updateModelContext,
    openFileInAuxPane,
    openLink,
    isConnected: () => connected,
    getQueueStats: () => limiter.stats(),
  };
}

export default createMcpBridge;
