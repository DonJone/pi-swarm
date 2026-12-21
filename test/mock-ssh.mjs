#!/usr/bin/env node
/**
 * Deterministic mock OpenSSH binary for local multi-node pi-swarm tests.
 *
 * Supports:
 * - ControlMaster lifecycle: `-M -S <ctrl> ... <target>` / `-O check` / `-O exit`
 * - Dynamic reverse tunnel: `-O forward -R 127.0.0.1:0:127.0.0.1:<port>` (prints <port>)
 * - Simulated endpoint failure: host containing "fail" or "offline" exits 255
 * - Simulated RAM telemetry for probe scripts based on host tokens (e.g. "mem32g", "mem8g", "nopi")
 * - Real remote command execution via `/bin/sh -c` (works with real `git-receive-pack`, `git-upload-pack`, and `mock-pi.mjs`)
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const argv = process.argv.slice(2);

let isMaster = false;
let controlPath = null;
let ctlCmd = null;
let forwardSpec = null;
const positional = [];

for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (arg === '-M') {
    isMaster = true;
  } else if (arg === '-N' || arg === '-T' || arg === '-t' || arg === '-v' || arg === '-q') {
    // Supported boolean flags.
  } else if (arg === '-S' && i + 1 < argv.length) {
    controlPath = argv[++i];
  } else if (arg === '-O' && i + 1 < argv.length) {
    ctlCmd = argv[++i];
  } else if (arg === '-R' && i + 1 < argv.length) {
    forwardSpec = argv[++i];
  } else if ((arg === '-o' || arg === '-p' || arg === '-i' || arg === '-F' || arg === '-l' || arg === '-J') && i + 1 < argv.length) {
    i += 1;
  } else if (arg === '--') {
    positional.push(...argv.slice(i + 1));
    break;
  } else if (arg.startsWith('-') && positional.length === 0) {
    // Ignore unknown short flags before target.
  } else {
    positional.push(arg);
  }
}

const target = positional[0] || '';
const host = target.includes('@') ? target.slice(target.lastIndexOf('@') + 1) : target;
const remoteCmd = positional.slice(1).join(' ');

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readMasterState() {
  if (!controlPath || !existsSync(controlPath)) return null;
  try {
    return JSON.parse(readFileSync(controlPath, 'utf8'));
  } catch {
    return null;
  }
}

// Simulated unreachable host (for offline and LAN -> FRP failover tests).
if (!ctlCmd && /(?:^|[.-])(fail|offline)(?:[.-]|$)/i.test(host)) {
  process.stderr.write(`ssh: connect to host ${host}: Connection refused\n`);
  process.exit(255);
}

// Control commands: check, forward, exit.
if (ctlCmd === 'check') {
  const state = readMasterState();
  if (state && isProcessAlive(state.pid)) {
    process.exit(0);
  }
  process.stderr.write(`Control socket connect(${controlPath}): No such file or directory\n`);
  process.exit(255);
}

if (ctlCmd === 'exit') {
  const state = readMasterState();
  if (state && isProcessAlive(state.pid)) {
    try {
      process.kill(state.pid, 'SIGTERM');
    } catch {
      // Already dead.
    }
  }
  if (controlPath && existsSync(controlPath)) {
    try {
      unlinkSync(controlPath);
    } catch {
      // Ignore.
    }
  }
  process.exit(0);
}

if (ctlCmd === 'forward') {
  const state = readMasterState();
  if (!state || !isProcessAlive(state.pid)) {
    process.stderr.write('Control socket not running\n');
    process.exit(255);
  }
  // Parse -R 127.0.0.1:0:127.0.0.1:<localPort> -> return <localPort> as the tunneled loopback port.
  const match = String(forwardSpec || '').match(/:(\d{2,5})$/);
  if (!match) {
    process.stderr.write(`Unsupported forward spec: ${forwardSpec}\n`);
    process.exit(1);
  }
  process.stdout.write(`${match[1]}\n`);
  process.exit(0);
}

// Master process: create control marker file and stay alive until signaled.
if (isMaster) {
  if (!controlPath) {
    process.stderr.write('Missing -S controlPath for master mode\n');
    process.exit(1);
  }
  mkdirSync(dirname(controlPath), { recursive: true, mode: 0o700 });
  writeFileSync(controlPath, JSON.stringify({ pid: process.pid, host, target }) + '\n', 'utf8');
  const cleanup = () => {
    try {
      if (existsSync(controlPath)) unlinkSync(controlPath);
    } catch {
      // Ignore.
    }
    process.exit(0);
  };
  process.on('SIGTERM', cleanup);
  process.on('SIGINT', cleanup);
  setInterval(() => {}, 60_000);
} else {
  // Normal remote command execution.
  if (!remoteCmd) {
    process.exit(0);
  }

  // Deterministic RAM / load / pi probe output for tests.
  if (remoteCmd.includes('/proc/meminfo') && remoteCmd.includes('PI_OK')) {
    const memMatch = host.match(/mem(\d+)g/i);
    const totalGb = memMatch ? Number(memMatch[1]) : 16;
    const totalMb = totalGb * 1024;
    const availMb = Math.round(totalMb * 0.75);
    const piOk = /nopi/i.test(host) ? 0 : 1;
    process.stdout.write(`MEM ${totalMb} ${availMb}\nLOAD 0.35\nPI_OK ${piOk}\n`);
    process.exit(0);
  }

  const child = spawn('/bin/sh', ['-c', remoteCmd], {
    stdio: 'inherit',
    env: process.env,
  });
  child.on('error', (err) => {
    process.stderr.write(`mock-ssh spawn error: ${err.message}\n`);
    process.exit(127);
  });
  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 0);
  });
}
