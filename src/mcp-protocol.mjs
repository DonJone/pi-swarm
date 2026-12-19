/**
 * Minimal, strict MCP stdio JSON-RPC 2.0 server (zero external dependencies).
 * Speaks newline-delimited JSON on stdin/stdout; diagnostics go only to stderr.
 *
 * Supports:
 * - tools: tools/list, tools/call (plain text results and rich results)
 * - resources: resources/list, resources/read, resources/templates/list
 */
import { EventEmitter } from 'node:events';
import { StringDecoder } from 'node:string_decoder';

const DEFAULT_PROTOCOL_VERSION = '2025-03-26';
const DEFAULT_RESOURCE_MIME_TYPE = 'text/plain';

/** JSON-RPC and MCP error codes used by this server. */
export const MCP_ERROR_CODES = Object.freeze({
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  RESOURCE_NOT_FOUND: -32002,
});

/**
 * Return true when value is a plain object (not null, not an array, not a class instance).
 * @param {unknown} value
 * @returns {boolean}
 */
function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Return true when a tool handler output is a rich MCP result envelope.
 * @param {unknown} output
 * @returns {boolean}
 */
function isRichToolResult(output) {
  return isPlainObject(output) && output.__mcpResult === true;
}

/**
 * Convert a rich tool result envelope into an MCP CallToolResult.
 * @param {{ content?: unknown, structuredContent?: unknown, isError?: unknown }} output
 */
function toRichCallToolResult(output) {
  const { structuredContent, isError } = output;
  let content = Array.isArray(output.content) ? output.content : [];
  if (content.length === 0 && structuredContent !== undefined) {
    // MCP recommends a serialized text block next to structuredContent for older clients.
    content = [{ type: 'text', text: JSON.stringify(structuredContent) }];
  }
  return {
    content,
    ...(structuredContent !== undefined ? { structuredContent } : {}),
    isError: Boolean(isError),
  };
}

export class McpStdioServer extends EventEmitter {
  constructor({ name, version, stdin = process.stdin, stdout = process.stdout }) {
    super();
    this.name = name;
    this.version = version;
    this.stdin = stdin;
    this.stdout = stdout;
    this.tools = new Map();
    this.resources = new Map();
    this.inFlight = new Map();
    this.decoder = new StringDecoder('utf8');
    this.buf = '';
    this.closed = false;
  }

  /**
   * Register a tool. All definition fields (name, title, description, inputSchema,
   * outputSchema, annotations, _meta) are kept and sent as-is in tools/list.
   */
  registerTool(definition, handler) {
    this.tools.set(definition.name, { definition, handler });
  }

  /**
   * Register a resource.
   * @param {{ uri: string, name: string, title?: string, description?: string, mimeType?: string, _meta?: object }} definition
   * @param {(uri: string) => string | { text: string, mimeType?: string, _meta?: object } | Promise<string | { text: string, mimeType?: string, _meta?: object }>} handler
   */
  registerResource(definition, handler) {
    if (!definition || typeof definition.uri !== 'string' || !definition.uri) {
      throw new TypeError('registerResource: definition.uri must be a non-empty string');
    }
    if (typeof handler !== 'function') {
      throw new TypeError(`registerResource: handler for ${definition.uri} must be a function`);
    }
    this.resources.set(definition.uri, { definition, handler });
  }

  start() {
    this.stdin.on('data', (chunk) => {
      this.buf += this.decoder.write(chunk);
      this.#drain(false);
    });
    this.stdin.on('end', () => {
      const rem = this.decoder.end();
      if (rem) {
        this.buf += rem;
        this.#drain(true);
      }
      this.#emitClose();
    });
    this.stdin.on('close', () => this.#emitClose());
    this.stdin.on('error', () => this.#emitClose());
  }

  #emitClose() {
    if (this.closed) return;
    this.closed = true;
    for (const controller of this.inFlight.values()) {
      controller.abort();
    }
    this.inFlight.clear();
    this.emit('close');
  }

  #drain(flushTail) {
    while (true) {
      const nl = this.buf.indexOf('\n');
      if (nl === -1) break;
      let line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line.trim()) {
        void this.#handleLine(line);
      }
    }
    if (flushTail && this.buf.trim()) {
      const line = this.buf.replace(/\r$/, '');
      this.buf = '';
      void this.#handleLine(line);
    }
  }

  #send(msg) {
    if (this.stdout.destroyed || this.stdout.writableEnded) return;
    this.stdout.write(JSON.stringify(msg) + '\n', 'utf8');
  }

  #sendResult(id, result) {
    this.#send({ jsonrpc: '2.0', id, result });
  }

  #sendError(id, code, message, data = undefined) {
    this.#send({
      jsonrpc: '2.0',
      id,
      error: { code, message, ...(data !== undefined ? { data } : {}) },
    });
  }

  async #readResource(entry, uri) {
    const { definition, handler } = entry;
    const output = await handler(uri);
    let text;
    let mimeType = definition.mimeType || DEFAULT_RESOURCE_MIME_TYPE;
    let meta = definition._meta;
    if (typeof output === 'string') {
      text = output;
    } else if (output && typeof output === 'object' && typeof output.text === 'string') {
      text = output.text;
      if (typeof output.mimeType === 'string' && output.mimeType) mimeType = output.mimeType;
      if (output._meta !== undefined) meta = output._meta;
    } else {
      throw new Error(`Resource handler for ${uri} must return a string or { text }`);
    }
    return {
      contents: [{ uri, mimeType, text, ...(meta ? { _meta: meta } : {}) }],
    };
  }

  async #handleLine(line) {
    let req;
    try {
      req = JSON.parse(line);
    } catch (err) {
      this.#sendError(null, MCP_ERROR_CODES.PARSE_ERROR, `Parse error: ${err.message}`);
      return;
    }

    if (!req || typeof req !== 'object' || typeof req.method !== 'string') {
      if (req && req.id !== undefined) {
        this.#sendError(req.id, MCP_ERROR_CODES.INVALID_REQUEST, 'Invalid JSON-RPC request');
      }
      return;
    }

    const isNotification = req.id === undefined || req.id === null;

    try {
      switch (req.method) {
        case 'initialize': {
          const clientVer = req.params?.protocolVersion;
          const protocolVersion = typeof clientVer === 'string' && clientVer ? clientVer : DEFAULT_PROTOCOL_VERSION;
          this.#sendResult(req.id, {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
            },
            serverInfo: {
              name: this.name,
              version: this.version,
            },
          });
          return;
        }
        case 'notifications/initialized':
          return;
        case 'notifications/cancelled': {
          const cancelId = req.params?.requestId;
          if (cancelId !== undefined && cancelId !== null) {
            const controller = this.inFlight.get(cancelId);
            if (controller) {
              this.inFlight.delete(cancelId);
              controller.abort();
            }
          }
          return;
        }
        case 'ping':
          if (!isNotification) this.#sendResult(req.id, {});
          return;
        case 'tools/list':
          if (!isNotification) {
            this.#sendResult(req.id, {
              // Shallow copy keeps every field (title, _meta, annotations, ...).
              tools: [...this.tools.values()].map((entry) => ({ ...entry.definition })),
            });
          }
          return;
        case 'tools/call': {
          const toolName = req.params?.name;
          const argsProvided = req.params?.arguments;
          const entry = this.tools.get(toolName);
          if (!entry) {
            if (!isNotification) {
              this.#sendError(req.id, MCP_ERROR_CODES.INVALID_PARAMS, `Unknown tool: ${toolName}`);
            }
            return;
          }
          // Tool-level argument problems are reported as a normal tools/call result with
          // isError:true (matching how handlers themselves report validation failures),
          // not as a top-level JSON-RPC error - tools/call always returns a result here.
          if (argsProvided !== undefined && !isPlainObject(argsProvided)) {
            if (!isNotification) {
              this.#sendResult(req.id, {
                content: [{ type: 'text', text: 'Error: Invalid params: arguments must be an object' }],
                isError: true,
              });
            }
            return;
          }
          const args = argsProvided ?? {};
          const requiredArgs = entry.definition?.inputSchema?.required;
          if (Array.isArray(requiredArgs)) {
            const missing = requiredArgs.filter(
              (key) => !(typeof key === 'string' && Object.prototype.hasOwnProperty.call(args, key)),
            );
            if (missing.length > 0) {
              if (!isNotification) {
                this.#sendResult(req.id, {
                  content: [
                    { type: 'text', text: `Error: Invalid params: missing required argument(s): ${missing.join(', ')}` },
                  ],
                  isError: true,
                });
              }
              return;
            }
          }
          const controller = new AbortController();
          if (!isNotification) {
            this.inFlight.set(req.id, controller);
          }
          try {
            const output = await entry.handler(args, {
              signal: controller.signal,
              meta: req.params?._meta && typeof req.params._meta === 'object' ? req.params._meta : null,
            });
            if (isNotification || controller.signal.aborted) return;
            if (isRichToolResult(output)) {
              this.#sendResult(req.id, toRichCallToolResult(output));
              return;
            }
            const text = typeof output === 'string' ? output : JSON.stringify(output, null, 2);
            this.#sendResult(req.id, {
              content: [{ type: 'text', text }],
              isError: false,
            });
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            if (!isNotification && !controller.signal.aborted) {
              this.#sendResult(req.id, {
                content: [{ type: 'text', text: `Error: ${message}` }],
                isError: true,
              });
            }
          } finally {
            if (!isNotification && this.inFlight.get(req.id) === controller) {
              this.inFlight.delete(req.id);
            }
          }
          return;
        }
        case 'resources/list':
          if (!isNotification) {
            this.#sendResult(req.id, {
              resources: [...this.resources.values()].map((entry) => ({ ...entry.definition })),
            });
          }
          return;
        case 'resources/templates/list':
          if (!isNotification) {
            this.#sendResult(req.id, { resourceTemplates: [] });
          }
          return;
        case 'resources/read': {
          if (isNotification) return;
          const uri = req.params?.uri;
          if (typeof uri !== 'string' || !uri) {
            this.#sendError(req.id, MCP_ERROR_CODES.INVALID_PARAMS, 'Invalid params: uri must be a non-empty string');
            return;
          }
          const entry = this.resources.get(uri);
          if (!entry) {
            this.#sendError(req.id, MCP_ERROR_CODES.RESOURCE_NOT_FOUND, `Resource not found: ${uri}`, { uri });
            return;
          }
          this.#sendResult(req.id, await this.#readResource(entry, uri));
          return;
        }
        default:
          if (!isNotification) {
            this.#sendError(req.id, MCP_ERROR_CODES.METHOD_NOT_FOUND, `Method not found: ${req.method}`);
          }
      }
    } catch (err) {
      if (!isNotification) {
        this.#sendError(req.id, MCP_ERROR_CODES.INTERNAL_ERROR, err instanceof Error ? err.message : String(err));
      }
    }
  }
}
