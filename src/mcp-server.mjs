#!/usr/bin/env node
/**
 * pi-swarm MCP Server entry point.
 * Starts the Unix socket IPC server, SwarmHub orchestrator, and MCP stdio server.
 * Exposes native-aligned `swarm` plus board tools (`swarm_post`, `swarm_read`, `swarm_wait`).
 */
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_HELPER_THINKING, DEFAULT_MODEL, DEFAULT_WORKER_THINKING } from './board-store.mjs';
import { DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS, SwarmHub } from './hub.mjs';
import { IpcServer } from './ipc-server.mjs';
import { McpStdioServer } from './mcp-protocol.mjs';
import { registerPanelTools } from './panel-tools.mjs';
import { THINKING_LEVELS_LIST, resolvePiBinary } from './pi-worker.mjs';

function parseDataDir(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--data-dir' && argv[i + 1]) {
      return resolve(argv[i + 1]);
    }
    if (argv[i].startsWith('--data-dir=')) {
      return resolve(argv[i].slice('--data-dir='.length));
    }
  }
  if (process.env.PI_SWARM_DATA_DIR) {
    return resolve(process.env.PI_SWARM_DATA_DIR);
  }
  return join(homedir(), '.gemini', 'antigravity', 'pi-swarm');
}

function parseFlag(argv, flagName) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === flagName && argv[i + 1] !== undefined) {
      return argv[i + 1];
    }
    if (argv[i].startsWith(`${flagName}=`)) {
      return argv[i].slice(flagName.length + 1);
    }
  }
  return null;
}

/**
 * CLI flag --default-model, falling back to PI_SWARM_DEFAULT_MODEL. Returns null when neither
 * is set, meaning: use the swarm or hub default (ultimately the pi CLI's own default model).
 */
function parseDefaultModel(argv) {
  const explicit = parseFlag(argv, '--default-model');
  if (explicit !== null) return explicit;
  return process.env.PI_SWARM_DEFAULT_MODEL || null;
}

/**
 * CLI flag --pi-bin, resolved through the same precedence as PiWorker
 * (explicit value, then PI_SWARM_PI_BIN, then PI_BINARY, then "pi").
 */
function parsePiBin(argv) {
  return resolvePiBinary(parseFlag(argv, '--pi-bin') || undefined);
}

function parseNodesFile(argv) {
  const explicit = parseFlag(argv, '--nodes-file');
  if (explicit !== null) return explicit;
  return process.env.PI_SWARM_NODES_FILE || null;
}

function extractSessionId(args, ctx) {
  if (typeof args?.session_id === 'string' && args.session_id.trim()) {
    return args.session_id.trim();
  }
  const meta = ctx?.meta;
  if (!meta || typeof meta !== 'object') return null;
  for (const key of ['sessionId', 'session_id', 'conversationId', 'conversation_id']) {
    if (typeof meta[key] === 'string' && meta[key].trim()) {
      return meta[key].trim();
    }
  }
  return null;
}

export function registerSwarmTools(mcp, hub) {
  mcp.registerTool(
    {
      name: 'swarm',
      description:
        `Manage the pi-swarm of local and remote SSH pi workers (base model "${hub.defaultModel || DEFAULT_MODEL || 'pi CLI default'}"; default thinking tiers when omitted: direct workers=${DEFAULT_WORKER_THINKING}, nested helpers=${DEFAULT_HELPER_THINKING}; override freely via thinking/model) aligned with Antigravity native swarm. ` +
        'Actions: "title" names or starts a fresh swarm; "add" spawns one worker, n copies, or a parallel batch via tasks[] (strings or heterogeneous {name, brief, thinking, model, workspace, node, fork} objects) and can inline title/repo_root; ' +
        '"status" lists every member, node, model, activity, and state (waiting, working, stopped, killed) — or pass all=true to list all concurrent swarms in this hub; ' +
        '"nodes" probes configured cluster nodes (online/offline, available RAM, active/max worker capacity, active SSH endpoint); ' +
        '"models" lists available pi models (optionally on a specific node); ' +
        '"model" switches a waiting/stopped worker to another model and/or thinking level keeping its conversation and resumes it; ' +
        '"sync" fetches committed Git branches from one or all remote workers back into the local repository for diff/merge; ' +
        '"kill" permanently ends a worker (or all=true in parallel), auto-fetches remote branches best-effort, and deletes its share/branch workspace (does not kill its helpers). ' +
        'For concurrent main sessions, pass session_id (your Conversation ID) and/or explicit swarm_id so swarms stay isolated. ' +
        'Each worker model request is a single attempt with a 300s per-request timeout (paused while tools run; override via PI_SWARM_REQUEST_TIMEOUT_MS) and zero retries: on timeout or a provider auto-retry the turn is aborted (force-killed if abort is ignored), the worker returns to waiting (or stopped), and exactly one [SYSTEM] "cancelled" notice is posted to its parent — re-@mention it to try again.',
      inputSchema: {
        type: 'object',
        required: ['action'],
        properties: {
          action: {
            type: 'string',
            enum: ['status', 'nodes', 'models', 'add', 'model', 'sync', 'kill', 'title'],
            description: 'What to do: status, nodes, models, add, model, sync, kill, or title.',
          },
          swarm_id: {
            type: 'string',
            description: 'Optional existing swarm_id to target/attach. Required when multiple active swarms exist unless session_id is passed.',
          },
          session_id: {
            type: 'string',
            description: 'Optional caller session identifier (for example, Antigravity Conversation ID) to isolate this session\'s swarm from other concurrent main sessions.',
          },
          repo_root: {
            type: 'string',
            description: 'Optional repository path used when auto-creating a new swarm (defaults to cwd).',
          },
          fresh: {
            type: 'boolean',
            description: 'For title or add (without swarm_id): force creating a brand-new swarm instead of reusing the active swarm.',
          },
          name: {
            type: 'string',
            description: 'Worker roster name for add, model, and kill (base name when n > 1 or unnamed tasks[] are used; optional when every tasks[] object sets its own name). Lowercase [a-z0-9_-], max 24 chars.',
          },
          brief: {
            type: 'string',
            description: 'For add: worker assignment (or shared prefix when tasks[] objects provide per-worker briefs). Posted publicly on the board.',
          },
          n: {
            type: 'number',
            description: 'For add: number of homogeneous copies to spawn (<name>-1..<name>-n).',
          },
          tasks: {
            type: 'array',
            items: {
              anyOf: [
                { type: 'string' },
                {
                  type: 'object',
                  properties: {
                    name: { type: 'string', description: 'Explicit worker name (lowercase [a-z0-9_-], max 24 chars).' },
                    brief: { type: 'string', description: 'Per-worker assignment (combined with top-level brief if both are set).' },
                    task: { type: 'string', description: 'Alias for brief.' },
                    thinking: {
                      type: 'string',
                      enum: [...THINKING_LEVELS_LIST],
                      description: 'Per-worker thinking level override.',
                    },
                    model: { type: 'string', description: 'Per-worker pi model spec override.' },
                    workspace: { type: 'string', enum: ['inherit', 'share', 'branch'] },
                    node: { type: 'string', description: 'Per-worker target node ID or "@tag" override (omit for automatic scheduling).' },
                    fork: { type: 'string', description: 'Existing pi worker name whose session to fork.' },
                  },
                },
              ],
            },
            description: 'For add: parallel batch of string slices (<name>-1..k) or heterogeneous task objects ({ name?, brief, thinking?, model?, workspace?, node?, fork? }).',
          },
          model: {
            type: 'string',
            description: `For add and model: pi model spec (e.g. "provider/model" or "provider/model:thinking"). If omitted on add, uses swarm default_model with thinking (or depth default: ${DEFAULT_WORKER_THINKING}/${DEFAULT_HELPER_THINKING}).`,
          },
          thinking: {
            type: 'string',
            enum: [...THINKING_LEVELS_LIST],
            description: 'Shortcut thinking level for add or model. On add, applies to model or swarm default_model; on model, switches thinking level in-place keeping the current base model.',
          },
          fork: {
            type: 'string',
            description: 'For add: existing pi worker name whose session history to fork.',
          },
          workspace: {
            type: 'string',
            enum: ['inherit', 'share', 'branch'],
            description: 'For add: "inherit" (default, shared directory), "share" (git worktree), or "branch" (isolated git clone).',
          },
          node: {
            type: 'string',
            description: 'For add or models: optional target node ID or "@tag" (omit or pass "auto" for automatic cluster scheduling).',
          },
          title: {
            type: 'string',
            description: 'For title (or inline on add when creating a new swarm): short title for the swarm.',
          },
          all: {
            type: 'boolean',
            description: 'For status: list all swarms in this hub. For models: list all available models. For sync: sync all active branch-bearing workers. For kill: kill all active workers in parallel.',
          },
          reason: {
            type: 'string',
            description: 'For model: why the worker is being switched to another model or thinking level.',
          },
        },
      },
    },
    async (args, ctx) =>
      hub.handleAction({
        swarmId: args.swarm_id,
        sessionId: extractSessionId(args, ctx),
        requester: 'coordinator',
        action: args.action,
        name: args.name,
        brief: args.brief,
        n: args.n,
        tasks: args.tasks,
        model: args.model,
        thinking: args.thinking,
        fork: args.fork,
        workspace: args.workspace,
        node: args.node,
        title: args.title,
        repoRoot: args.repo_root,
        fresh: Boolean(args.fresh),
        all: Boolean(args.all),
        reason: args.reason,
      }),
  );

  mcp.registerTool(
    {
      name: 'swarm_post',
      description:
        'Post a message on the shared swarm board as coordinator. Mention @<worker> or @all to wake waiting workers or revive stopped workers.',
      inputSchema: {
        type: 'object',
        required: ['text'],
        properties: {
          swarm_id: { type: 'string', description: 'Optional swarm_id (required when multiple active swarms exist unless session_id is set).' },
          session_id: { type: 'string', description: 'Optional caller session identifier (Conversation ID) to route to this session\'s swarm.' },
          text: { type: 'string', description: 'Message content with @mentions.' },
        },
      },
    },
    async (args, ctx) =>
      hub.postMessage({
        swarmId: args.swarm_id,
        sessionId: extractSessionId(args, ctx),
        agent: 'coordinator',
        text: args.text,
      }),
  );

  mcp.registerTool(
    {
      name: 'swarm_read',
      description: 'Read board posts from the shared swarm board and advance coordinator read cursor.',
      inputSchema: {
        type: 'object',
        properties: {
          swarm_id: { type: 'string', description: 'Optional swarm_id (required when multiple active swarms exist unless session_id is set).' },
          session_id: { type: 'string', description: 'Optional caller session identifier (Conversation ID) to route to this session\'s swarm.' },
          since_seq: { type: 'number', description: 'Return posts with seq > since_seq. Omit to read unread posts.' },
          limit: { type: 'number', description: 'Max number of posts to return (default 50).' },
        },
      },
    },
    async (args, ctx) =>
      hub.readBoard({
        swarmId: args.swarm_id,
        sessionId: extractSessionId(args, ctx),
        reader: 'coordinator',
        sinceSeq: args.since_seq,
        limit: args.limit,
      }),
  );

  mcp.registerTool(
    {
      name: 'swarm_wait',
      description:
        `Wait for swarm progress without tight polling. Modes: "auto" (default) wakes on @coordinator/@all/[SYSTEM] or all_idle; ` +
        `"all_idle" ignores routine @coordinator posts and wakes when all active workers (or wait_for targets) settle, or immediately on [SYSTEM] errors or @coordinator [BLOCKED] escalations; ` +
        `"any" wakes on any new post or worker settlement. Timeout defaults to ${DEFAULT_WAIT_SECONDS}s (capped at ${MAX_WAIT_SECONDS}s).`,
      inputSchema: {
        type: 'object',
        properties: {
          swarm_id: { type: 'string', description: 'Optional swarm_id (required when multiple active swarms exist unless session_id is set).' },
          session_id: { type: 'string', description: 'Optional caller session identifier (Conversation ID) to route to this session\'s swarm.' },
          mode: {
            type: 'string',
            enum: ['auto', 'all_idle', 'any'],
            description:
              '"auto" (default) wakes on @coordinator/@all/[SYSTEM] or all_idle; "all_idle" waits until all active (or wait_for) workers settle, waking early on [SYSTEM] or @coordinator [BLOCKED]; "any" wakes on any post or worker settlement.',
          },
          wait_for: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional list of existing worker names to wait on for all_idle settlement.',
          },
          timeout_seconds: {
            type: 'number',
            description: `Max seconds to wait (capped at ${MAX_WAIT_SECONDS}s, default ${DEFAULT_WAIT_SECONDS}s).`,
          },
          since_seq: { type: 'number', description: 'Optional baseline sequence number (defaults to coordinator read cursor).' },
        },
      },
    },
    async (args, ctx) =>
      hub.waitForEvent({
        swarmId: args.swarm_id,
        sessionId: extractSessionId(args, ctx),
        mode: args.mode || 'auto',
        waitFor: args.wait_for,
        timeoutSeconds: args.timeout_seconds ?? DEFAULT_WAIT_SECONDS,
        sinceSeq: args.since_seq,
        signal: ctx?.signal || null,
      }),
  );
}

function printHelp() {
  process.stdout.write(
    [
      'Usage: node src/mcp-server.mjs [options]',
      '',
      'Start the Pi Swarm MCP stdio server and local worker IPC hub.',
      '',
      'Options:',
      '  --data-dir <path>       Persistent state directory (fallback: PI_SWARM_DATA_DIR)',
      '  --nodes-file <path>     Cluster nodes JSON config (fallback: PI_SWARM_NODES_FILE, PI_SWARM_NODES, <data-dir>/nodes.json)',
      '  --default-model <spec>  Default worker model spec (fallback: PI_SWARM_DEFAULT_MODEL, or pi CLI default)',
      '  --pi-bin <path>         Path to pi CLI executable (fallback: PI_SWARM_PI_BIN, PI_BINARY, "pi")',
      '  -h, --help              Show this help message and exit',
      '',
    ].join('\n'),
  );
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    printHelp();
    return;
  }
  const dataDir = parseDataDir(argv);
  const defaultModel = parseDefaultModel(argv);
  const piBinary = parsePiBin(argv);
  const nodesFile = parseNodesFile(argv);
  const hub = new SwarmHub({ dataDir, defaultModel, piBinary, nodesFile });
  const ipc = new IpcServer(dataDir, hub, {
    tcpHost: hub.nodes.ipcConfig.host,
    tcpPort: hub.nodes.ipcConfig.port,
    advertiseHost: hub.nodes.ipcConfig.advertise_host,
  });
  await ipc.start();
  hub.setIpcServer(ipc);

  const mcp = new McpStdioServer({ name: 'pi-swarm', version: '0.2.0' });
  registerSwarmTools(mcp, hub);
  registerPanelTools(mcp, hub);

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await hub.shutdown().catch(() => {});
    await ipc.close().catch(() => {});
    process.exit(0);
  };

  mcp.on('close', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());

  mcp.start();
}

function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
  }
}

if (isEntryPoint()) {
  main().catch((err) => {
    process.stderr.write(`[pi-swarm] Fatal startup error: ${err?.stack || err}\n`);
    process.exit(1);
  });
}
