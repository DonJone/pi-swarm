#!/usr/bin/env node
/**
 * Deterministic mock `pi --mode rpc` binary for fast peer-to-peer swarm integration tests.
 * Speaks pi's RPC JSONL protocol on stdin/stdout and calls Hub's UDS IPC endpoints.
 */
import http from 'node:http';
import { writeFileSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

const argv = process.argv.slice(2);
if (argv.includes('--list-models')) {
  process.stdout.write('provider  model            context  max-out  thinking  images\nacme      coder-pro        1M       64K      yes       yes\nopenai    gpt-5            400K     32K      yes       yes\n');
  process.exit(0);
}

function getArg(flag) {
  const idx = argv.indexOf(flag);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : null;
}

const ipcUrl = process.env.PI_SWARM_IPC_URL;
const socketPath = process.env.PI_SWARM_SOCKET;
const token = process.env.PI_SWARM_TOKEN;
const selfName = process.env.PI_SWARM_MEMBER || 'mock';
const sessionFile = getArg('--session');
const forkFrom = getArg('--fork');
const sessionName = getArg('--name') || '';
if (sessionName.endsWith(':failboot')) {
  process.stderr.write('simulated boot failure\n');
  process.exit(1);
}
const thinkingArg = getArg('--thinking');
let currentModel = getArg('--model') || (thinkingArg ? `default:${thinkingArg}` : 'default');
let currentThinking = thinkingArg || (currentModel.includes(':') ? currentModel.split(':').pop() : 'medium');
let autoRetryEnabled = true;
// Active abortable hang: { interval?, ignoreAbort? }
let activeHang = null;

// Ensure session file exists on disk so fork tests see it.
if (sessionFile) {
  try {
    writeFileSync(sessionFile, JSON.stringify({ member: selfName, forkFrom }) + '\n', { flag: 'a' });
  } catch {
    // Ignore in tests without session dir.
  }
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n', 'utf8');
}

function callHub(endpoint, payload) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload ?? {});
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      'x-pi-swarm-token': token,
    };
    const onResponse = (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!parsed.ok) reject(new Error(parsed.error));
        else resolve(parsed.data);
      });
    };
    const req = ipcUrl
      ? http.request(new URL(endpoint, ipcUrl), { method: 'POST', headers }, onResponse)
      : http.request({ socketPath, path: endpoint, method: 'POST', headers }, onResponse);
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function handlePrompt(message) {
  send({ type: 'agent_start' });

  if (message.includes('MOCK_HANG_SILENTLY')) {
    send({ type: 'turn_start' });
    activeHang = {};
    return;
  }

  if (message.includes('MOCK_HANG_THINKING')) {
    send({ type: 'turn_start' });
    const interval = setInterval(() => {
      send({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '.' } });
    }, 30);
    activeHang = { interval };
    return;
  }

  if (message.includes('MOCK_TRIGGER_AUTO_RETRY')) {
    send({ type: 'turn_start' });
    send({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: 'overloaded', autoRetryEnabled });
    activeHang = {};
    return;
  }

  if (message.includes('MOCK_IGNORE_ABORT')) {
    send({ type: 'turn_start' });
    activeHang = { ignoreAbort: true };
    return;
  }

  if (message.includes('MOCK_LONG_TOOL')) {
    send({ type: 'turn_start' });
    send({ type: 'tool_execution_start', toolCallId: 't-long', toolName: 'bash', args: { command: 'sleep 0.4' } });
    await new Promise((r) => setTimeout(r, 400));
    send({ type: 'tool_execution_end', toolCallId: 't-long', toolName: 'bash' });
    send({ type: 'agent_settled', aborted: false });
    return;
  }

  if (message.includes('HANG_SILENTLY')) {
    activeHang = {};
    return;
  }

  if (message.includes('PARALLEL_TOOLS_HOLD')) {
    send({ type: 'tool_execution_start', toolCallId: 't-fast', toolName: 'read', args: { path: 'src/fast.mjs' } });
    send({ type: 'tool_execution_start', toolCallId: 't-slow', toolName: 'bash', args: { command: 'rg slow_query src' } });
    await new Promise((r) => setTimeout(r, 30));
    send({ type: 'tool_execution_end', toolCallId: 't-fast', toolName: 'read' });
    return;
  }

  if (message.includes('POST_BLOCKED_EARLY')) {
    await new Promise((r) => setTimeout(r, 60));
    await callHub('/post', { text: `@coordinator [BLOCKED] ${selfName} needs contract approval` });
    send({ type: 'agent_settled', aborted: false });
    return;
  }

  if (message.includes('CRASH_NOW')) {
    process.stderr.write('simulated crash\n');
    process.exit(1);
  }

  if (message.includes('SETTLE_AFTER_DELAY')) {
    await new Promise((r) => setTimeout(r, 150));
    await callHub('/post', { text: `@coordinator ${selfName} DELAYED_DONE` });
    send({ type: 'agent_settled', aborted: false });
    return;
  }

  if (message.includes('TRIGGER_ERROR')) {
    send({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [],
        stopReason: 'error',
        errorMessage: 'Simulated model error',
      },
    });
    send({ type: 'agent_settled', aborted: false });
    return;
  }

  if (message.includes('REPORT_ENV')) {
    await callHub('/post', {
      text: `@coordinator ENV name=${selfName} model=${currentModel} thinking=${currentThinking} cwd=${process.cwd()} fork=${forkFrom || 'none'}`,
    });
    send({ type: 'agent_settled', aborted: false });
    return;
  }

  if (message.includes('Your model has been switched to')) {
    await callHub('/post', {
      text: `@coordinator RESUMED_ON_MODEL=${currentModel} thinking=${currentThinking}`,
    });
    send({ type: 'agent_settled', aborted: false });
    return;
  }

  if (message.includes('SELF_SWITCH_MODEL')) {
    await callHub('/swarm', {
      action: 'model',
      model: 'openai/gpt-5:medium',
      reason: 'quota fallback',
    });
    send({ type: 'agent_settled', aborted: false });
    return;
  }

  if (message.includes('ASK_BETA_THEN_REPORT') && selfName === 'alpha') {
    if (message.includes('ANSWER=42')) {
      await callHub('/post', { text: '@coordinator Final combined answer: 42' });
    } else {
      send({ type: 'tool_execution_start', toolCallId: 't-1', toolName: 'swarm_post', args: { text: '@beta NEED_VALUE' } });
      await callHub('/post', { text: '@beta NEED_VALUE please reply with ANSWER=42' });
    }
    send({ type: 'agent_settled', aborted: false });
    return;
  }

  if (message.includes('NEED_VALUE') && selfName === 'beta') {
    await callHub('/post', { text: '@alpha Here you go: ANSWER=42 (ASK_BETA_THEN_REPORT)' });
    send({ type: 'agent_settled', aborted: false });
    return;
  }

  if (message.includes('SPAWN_AND_PERM_TEST') && selfName === 'owner') {
    await callHub('/swarm', { action: 'add', name: 'subhelper', brief: 'IDLE_ONLY wait quietly' });
    let titleDenied = false;
    try {
      await callHub('/swarm', { action: 'title', title: 'illegal' });
    } catch (err) {
      titleDenied = err.message.includes('Only coordinator');
    }
    await callHub('/post', { text: `@outsider TRY_KILL_SUBHELPER titleDenied=${titleDenied}` });
    send({ type: 'agent_settled', aborted: false });
    return;
  }

  if (message.includes('TRY_KILL_SUBHELPER') && selfName === 'outsider') {
    let killDenied = false;
    let modelDenied = false;
    try {
      await callHub('/swarm', { action: 'kill', name: 'subhelper' });
    } catch (err) {
      killDenied = err.message.includes('Permission denied');
    }
    try {
      await callHub('/swarm', { action: 'model', name: 'subhelper', model: 'openai/gpt-5' });
    } catch (err) {
      modelDenied = err.message.includes('Permission denied');
    }
    await callHub('/post', { text: `@owner PERM_DENIED kill=${killDenied} model=${modelDenied}` });
    send({ type: 'agent_settled', aborted: false });
    return;
  }

  if (message.includes('PERM_DENIED kill=true model=true') && selfName === 'owner') {
    await callHub('/swarm', { action: 'kill', name: 'subhelper' });
    await callHub('/post', { text: '@coordinator PERMISSION_CHECK_PASSED' });
    send({ type: 'agent_settled', aborted: false });
    return;
  }

  if (message.includes('SPAWN_HELPER_AND_STAY') && selfName === 'parentw') {
    await callHub('/swarm', { action: 'add', name: 'childw', workspace: 'inherit', brief: 'REPORT_ENV' });
    send({ type: 'agent_settled', aborted: false });
    return;
  }

  if (message.includes('PING_REVIVE')) {
    await callHub('/post', { text: `@coordinator REVIVED ${selfName} model=${currentModel}` });
    send({ type: 'agent_settled', aborted: false });
    return;
  }

  send({ type: 'agent_settled', aborted: false });
}

const decoder = new StringDecoder('utf8');
let buf = '';

process.stdin.on('data', (chunk) => {
  buf += decoder.write(chunk);
  while (true) {
    const nl = buf.indexOf('\n');
    if (nl === -1) break;
    let line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (!line.trim()) continue;
    const cmd = JSON.parse(line);
    if (cmd.type === 'get_state') {
      send({
        id: cmd.id,
        type: 'response',
        command: 'get_state',
        success: true,
        data: { isStreaming: false, sessionId: `sess-${selfName}`, sessionFile },
      });
    } else if (cmd.type === 'get_available_models') {
      send({
        id: cmd.id,
        type: 'response',
        command: 'get_available_models',
        success: true,
        data: {
          models: [
            { provider: 'acme', id: 'coder-pro', name: 'coder-pro' },
            { provider: 'openai', id: 'gpt-5', name: 'GPT-5' },
          ],
        },
      });
    } else if (cmd.type === 'set_model') {
      currentModel = `${cmd.provider}/${cmd.modelId}`;
      send({ id: cmd.id, type: 'response', command: 'set_model', success: true, data: { provider: cmd.provider, id: cmd.modelId } });
    } else if (cmd.type === 'set_thinking_level') {
      currentThinking = cmd.level;
      send({ id: cmd.id, type: 'response', command: 'set_thinking_level', success: true });
    } else if (cmd.type === 'prompt') {
      send({ id: cmd.id, type: 'response', command: 'prompt', success: true, data: { disposition: 'started' } });
      void handlePrompt(cmd.message);
    } else if (cmd.type === 'set_auto_retry') {
      autoRetryEnabled = Boolean(cmd.enabled);
      send({ id: cmd.id, type: 'response', command: 'set_auto_retry', success: true });
    } else if (cmd.type === 'abort') {
      send({ id: cmd.id, type: 'response', command: 'abort', success: true });
      if (activeHang && !activeHang.ignoreAbort) {
        if (activeHang.interval) clearInterval(activeHang.interval);
        activeHang = null;
        send({ type: 'agent_settled', aborted: true });
      }
    }
  }
});

process.stdin.on('end', () => {
  process.exit(0);
});
