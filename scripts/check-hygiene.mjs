#!/usr/bin/env node
// Hygiene check for public release readiness.
// Scans tracked files (including dist/panel.html) for:
// - hardcoded private provider/model strings
// - personal or machine-specific file paths
// - accidental secrets, tokens, or private keys
// - Unicode emoji characters
//
// Usage: node scripts/check-hygiene.mjs
// Exit code 0 means clean. Exit code 1 means one or more violations found.

import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..');

const PRIVATE_STRINGS = ['magpie', 'aws-quick', 'amazon-quick', 'zjy3293994697'];
const PRIVATE_PATH_PATTERNS = [
  /\/Users\/[A-Za-z0-9._-]+\b/,
  /\/home\/(?!ci\b)[A-Za-z0-9._-]+\b/,
  /[A-Za-z]:\\Users\\[A-Za-z0-9._-]+\b/,
];
const SECRET_PATTERNS = [
  { label: 'AWS access key', pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: 'GitHub classic token', pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { label: 'GitHub fine-grained token', pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { label: 'PEM private key', pattern: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/ },
];
// Matches common emoji and pictographic symbol ranges, not plain ASCII punctuation.
const EMOJI_PATTERN = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}]/u;

const SKIP_DIRS = new Set(['node_modules', '.git', 'coverage']);
const SKIP_FILES = new Set(['scripts/check-hygiene.mjs', 'package-lock.json']);
const TEXT_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.ts',
  '.json',
  '.md',
  '.yml',
  '.yaml',
  '.html',
  '.css',
  '.svg',
  '.txt',
  '.py',
]);
const EXTENSIONLESS_TEXT_FILES = new Set(['LICENSE', '.gitignore', '.editorconfig']);

function listTrackedFiles() {
  const output = execSync('git ls-files', { cwd: repoRoot, encoding: 'utf8' });
  return output.split('\n').filter(Boolean);
}

function isTextFile(filePath) {
  const ext = path.extname(filePath);
  if (ext) return TEXT_EXTENSIONS.has(ext);
  return EXTENSIONLESS_TEXT_FILES.has(path.basename(filePath));
}

function isSkipped(filePath) {
  if (SKIP_FILES.has(filePath)) return true;
  return filePath.split('/').some((part) => SKIP_DIRS.has(part));
}

function checkFile(filePath) {
  const violations = [];
  const absPath = path.join(repoRoot, filePath);
  let content;
  try {
    content = readFileSync(absPath, 'utf8');
  } catch {
    return violations;
  }

  const lines = content.split('\n');
  lines.forEach((line, index) => {
    const lineNumber = index + 1;
    const lowerLine = line.toLowerCase();

    for (const needle of PRIVATE_STRINGS) {
      if (lowerLine.includes(needle)) {
        violations.push(`${filePath}:${lineNumber}: private string "${needle}"`);
      }
    }

    for (const pattern of PRIVATE_PATH_PATTERNS) {
      if (pattern.test(line)) {
        violations.push(`${filePath}:${lineNumber}: personal path pattern ${pattern}`);
      }
    }

    for (const { label, pattern } of SECRET_PATTERNS) {
      if (pattern.test(line)) {
        violations.push(`${filePath}:${lineNumber}: potential secret (${label})`);
      }
    }

    if (EMOJI_PATTERN.test(line)) {
      violations.push(`${filePath}:${lineNumber}: Unicode emoji character`);
    }
  });

  return violations;
}

function main() {
  const files = listTrackedFiles()
    .filter((filePath) => !isSkipped(filePath))
    .filter(isTextFile);

  let allViolations = [];
  for (const filePath of files) {
    allViolations = allViolations.concat(checkFile(filePath));
  }

  if (allViolations.length > 0) {
    console.error(`[FAIL] Hygiene check found ${allViolations.length} violation(s):`);
    for (const violation of allViolations) {
      console.error(`  ${violation}`);
    }
    process.exit(1);
  }

  console.log(`[DONE] Hygiene check passed: ${files.length} files scanned, 0 violations.`);
  process.exit(0);
}

main();
