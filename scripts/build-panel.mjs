#!/usr/bin/env node
// Build dist/panel.html: one self-contained HTML file for the Pi Swarm MCP App panel.
//
// The host runs the panel in a sandboxed iframe with a strict CSP
// (default-src 'none', inline script and style only). This script inlines
// all CSS and JavaScript into the template so the panel needs no network.
//
// Usage:
//   node scripts/build-panel.mjs            Production build (minified).
//   node scripts/build-panel.mjs --dev      Development build (no minify, inline source map).
//   node scripts/build-panel.mjs --watch    Rebuild when files in ui/ change.
//   node scripts/build-panel.mjs --check    Verify dist/panel.html is up to date. Writes nothing.
//
// esbuild is a build-time devDependency. It is not a runtime dependency.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync, watch } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UI_DIR = path.join(REPO_ROOT, 'ui');
const TEMPLATE_PATH = path.join(UI_DIR, 'index.template.html');
const STYLES_DIR = path.join(UI_DIR, 'styles');
const ENTRY_POINT = 'ui/src/main.js';
const OUT_PATH = path.join(REPO_ROOT, 'dist', 'panel.html');
const MAX_BYTES = 10 * 1024 * 1024;
const STYLE_MARKER = '<!-- INLINE_STYLES -->';
const SCRIPT_MARKER = '<!-- INLINE_SCRIPT -->';
const CSP_MARKER = '<!-- INLINE_CSP -->';
const LOG_PREFIX = '[build-panel]';

const KNOWN_FLAGS = new Set(['--dev', '--watch', '--check', '--help', '-h']);
const HELP_TEXT = `Usage: node scripts/build-panel.mjs [--dev] [--watch] [--check]

Build dist/panel.html from ui/index.template.html, ui/styles/*.css and ui/src/main.js.

  --dev    Do not minify. Add an inline source map.
  --watch  Build, then rebuild when a file in ui/ changes. Press Ctrl+C to stop.
  --check  Verify dist/panel.html matches a fresh production build. Writes nothing.
           Exits with an error if dist/panel.html is missing or stale.
           Cannot be combined with --dev or --watch.
  --help   Show this help.
`;

const args = process.argv.slice(2);
const unknownFlags = args.filter((arg) => !KNOWN_FLAGS.has(arg));
if (args.includes('--help') || args.includes('-h')) {
  process.stdout.write(HELP_TEXT);
  process.exit(0);
}
if (unknownFlags.length > 0) {
  process.stderr.write(`${LOG_PREFIX} Unknown option: ${unknownFlags.join(' ')}\n\n${HELP_TEXT}`);
  process.exit(2);
}

const isDev = args.includes('--dev');
const isWatch = args.includes('--watch');
const isCheck = args.includes('--check');
if (isCheck && (isDev || isWatch)) {
  process.stderr.write(`${LOG_PREFIX} --check cannot be combined with --dev or --watch.\n\n${HELP_TEXT}`);
  process.exit(2);
}

// ---------------------------------------------------------------------------
// Module resolution
// ---------------------------------------------------------------------------

// In a git worktree, ".git" is a file: "gitdir: <main>/.git/worktrees/<name>".
// Return <main> so we can use the node_modules folder of the main checkout.
function findMainWorktreeRoot(root) {
  const gitPath = path.join(root, '.git');
  try {
    if (!statSync(gitPath).isFile()) return null;
    const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(gitPath, 'utf8'));
    if (!match) return null;
    const gitDir = path.resolve(root, match[1].trim());
    const marker = `${path.sep}.git${path.sep}worktrees${path.sep}`;
    const index = gitDir.lastIndexOf(marker);
    return index === -1 ? null : gitDir.slice(0, index);
  } catch {
    return null;
  }
}

function findNodeModulesDirs() {
  const dirs = [];
  const add = (dir) => {
    if (dir && !dirs.includes(dir) && existsSync(dir)) dirs.push(dir);
  };
  for (let dir = REPO_ROOT; ; dir = path.dirname(dir)) {
    add(path.join(dir, 'node_modules'));
    if (path.dirname(dir) === dir) break;
  }
  const mainRoot = findMainWorktreeRoot(REPO_ROOT);
  if (mainRoot) add(path.join(mainRoot, 'node_modules'));
  for (const entry of (process.env.NODE_PATH ?? '').split(path.delimiter)) {
    if (entry) add(path.resolve(entry));
  }
  return dirs;
}

async function loadEsbuild(nodeModulesDirs) {
  for (const dir of nodeModulesDirs) {
    let resolved;
    try {
      resolved = createRequire(path.join(dir, 'build-panel-resolve.js')).resolve('esbuild');
    } catch {
      continue;
    }
    const mod = await import(pathToFileURL(resolved).href);
    return mod.default ?? mod;
  }
  throw new Error(
    'Cannot find "esbuild". Run "npm install" in the repository root, ' +
      'or set NODE_PATH to a node_modules folder that contains esbuild.',
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function compareCodeUnits(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function relative(file) {
  return path.relative(REPO_ROOT, file).split(path.sep).join('/');
}

function sha256Source(text) {
  return `'sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}'`;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function printWarnings(label, warnings) {
  for (const warning of warnings ?? []) {
    const loc = warning.location
      ? ` (${warning.location.file}:${warning.location.line}:${warning.location.column})`
      : '';
    process.stderr.write(`${LOG_PREFIX} ${label} warning: ${warning.text}${loc}\n`);
  }
}

// Put a value in place of a marker that must occur exactly once.
// Use split/join, not String.replace, so "$&" and "$1" in the bundle stay literal.
function injectAtMarker(html, marker, value) {
  const parts = html.split(marker);
  if (parts.length !== 2) {
    throw new Error(
      `${relative(TEMPLATE_PATH)} must contain "${marker}" exactly once (found ${parts.length - 1}).`,
    );
  }
  return parts[0] + value + parts[1];
}

// Make bundled JavaScript safe inside an inline <script> element.
// - "</script" would end the element early. "<\/script" is the same text in
//   JS strings, template literals and regular expressions.
// - "<!--" and "<script" can put the HTML parser in the "script data double
//   escaped" state, which hides the real closing tag. "\x3C" is "<" in
//   strings, template literals and regular expressions (also with the u flag).
function escapeInlineScript(code) {
  return code
    .replace(/<\/(script)/gi, '<\\/$1')
    .replace(/<!--/g, '\\x3C!--')
    .replace(/<(script)/gi, '\\x3C$1');
}

// Make CSS safe inside an inline <style> element.
// "<\/style" is the same text in CSS strings and identifiers.
function escapeInlineStyle(css) {
  return css.replace(/<\/(style)/gi, '<\\/$1');
}

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

// ---------------------------------------------------------------------------
// Build steps
// ---------------------------------------------------------------------------

async function buildCss(esbuild) {
  let names;
  try {
    names = await readdir(STYLES_DIR);
  } catch (error) {
    throw new Error(`Cannot read ${relative(STYLES_DIR)}: ${error.message}`);
  }
  const cssFiles = names.filter((name) => name.endsWith('.css')).sort(compareCodeUnits);
  if (cssFiles.length === 0) {
    throw new Error(`No .css files found in ${relative(STYLES_DIR)}.`);
  }

  const parts = [];
  for (const name of cssFiles) {
    const file = path.join(STYLES_DIR, name);
    const text = await readFile(file, 'utf8');
    // The host CSP blocks external stylesheets, and @import also makes a
    // sequential request chain. All CSS must be inline.
    if (/@import\b/i.test(stripCssComments(text))) {
      throw new Error(`${relative(file)} uses @import. Put the rules in ui/styles/*.css instead.`);
    }
    parts.push(`/* ${name} */\n${text.trimEnd()}\n`);
  }

  const result = await esbuild.transform(parts.join('\n'), {
    loader: 'css',
    minify: !isDev,
    // Default "ascii" charset: escape non-ASCII so dist/panel.html is pure ASCII.
    sourcefile: 'ui/styles/panel.css',
    logLevel: 'silent',
  });
  printWarnings('CSS', result.warnings);
  return { css: result.code.trim(), files: cssFiles };
}

function createJsOptions(nodeModulesDirs) {
  return {
    absWorkingDir: REPO_ROOT,
    entryPoints: [ENTRY_POINT],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    write: false,
    minify: !isDev,
    sourcemap: isDev ? 'inline' : false,
    // Default "ascii" charset: dependency strings (for example zod locales)
    // become \uXXXX escapes, so the output is pure ASCII.
    charset: 'ascii',
    legalComments: isDev ? 'inline' : 'eof',
    define: {
      'process.env.NODE_ENV': JSON.stringify(isDev ? 'development' : 'production'),
    },
    nodePaths: nodeModulesDirs,
    logLevel: 'silent',
  };
}

async function buildJs(esbuild, jsOptions, context) {
  const result = context ? await context.rebuild() : await esbuild.build(jsOptions);
  printWarnings('JS', result.warnings);
  const output = result.outputFiles?.find((file) => !file.path.endsWith('.map')) ?? result.outputFiles?.[0];
  if (!output) throw new Error('esbuild returned no JavaScript output.');
  const code = output.text.trim();
  if (code.length === 0) throw new Error(`${ENTRY_POINT} produced an empty bundle.`);
  return code;
}

// The sandbox CSP blocks eval and new Function. This is a static text scan:
// a guarded probe that never runs (for example zod with jitless set) still
// matches. Warn so the author can check the code path.
function warnOnDynamicCode(code) {
  const patterns = [
    [/\beval\s*\(/, 'eval('],
    [/\bnew\s+Function\s*\(/, 'new Function('],
  ];
  for (const [pattern, label] of patterns) {
    if (pattern.test(code)) {
      process.stderr.write(
        `${LOG_PREFIX} JS note: bundle text contains "${label}". If this code runs, the host CSP blocks it. ` +
          'Make sure it is guarded or disabled.\n',
      );
    }
  }
}

async function writeAtomic(file, content) {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}`;
  try {
    await writeFile(temp, content, 'utf8');
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

async function buildOnce(esbuild, jsOptions, context, { write = true } = {}) {
  const started = performance.now();

  const template = await readFile(TEMPLATE_PATH, 'utf8').catch((error) => {
    throw new Error(`Cannot read ${relative(TEMPLATE_PATH)}: ${error.message}`);
  });

  const [{ css, files: cssFiles }, rawJs] = await Promise.all([
    buildCss(esbuild),
    buildJs(esbuild, jsOptions, context),
  ]);

  const style = escapeInlineStyle(css);
  const script = escapeInlineScript(rawJs);

  // Make sure the escape step kept the bundle valid JavaScript.
  await esbuild.transform(script, { loader: 'js', target: 'es2022', logLevel: 'silent' }).catch(() => {
    throw new Error('Escaped bundle is not valid JavaScript. Check "</script" or "<!--" in ui/src.');
  });
  if (/<\/script/i.test(script) || /<\/style/i.test(style)) {
    throw new Error('Inline content still contains a closing tag after escaping.');
  }
  warnOnDynamicCode(rawJs);

  let html = injectAtMarker(template, STYLE_MARKER, `<style>${style}</style>`);
  html = injectAtMarker(html, SCRIPT_MARKER, `<script>${script}</script>`);

  const cspContent = [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    `script-src ${sha256Source(script)}`,
    'img-src data:',
    'font-src data:',
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
  html = injectAtMarker(html, CSP_MARKER, `<meta http-equiv="Content-Security-Policy" content="${cspContent}">`);

  const bytes = Buffer.byteLength(html, 'utf8');
  if (bytes === 0) throw new Error('Output HTML is empty.');
  if (bytes >= MAX_BYTES) {
    throw new Error(`Output is ${formatBytes(bytes)}. The limit is ${formatBytes(MAX_BYTES)}.`);
  }

  if (write) {
    await writeAtomic(OUT_PATH, html);

    const elapsed = Math.round(performance.now() - started);
    const mode = isDev ? 'dev' : 'production';
    process.stdout.write(
      `${LOG_PREFIX} Wrote ${relative(OUT_PATH)}: ${bytes} bytes (${formatBytes(bytes)}), ` +
        `css ${Buffer.byteLength(style, 'utf8')} bytes from ${cssFiles.length} files, ` +
        `js ${Buffer.byteLength(script, 'utf8')} bytes, ${mode}, ${elapsed} ms.\n`,
    );
    // Hashes of the inline elements, for hosts that use a hash-based CSP.
    process.stdout.write(`${LOG_PREFIX} style-src hash: ${sha256Source(style)}\n`);
    process.stdout.write(`${LOG_PREFIX} script-src hash: ${sha256Source(script)}\n`);
  }
  return { bytes, html };
}

// Rebuild in memory (production settings) and compare against the committed
// dist/panel.html. Writes nothing. Used by `npm run check:ui` in CI so a
// contributor who edits ui/ without rebuilding fails fast with a clear error.
async function runCheck(esbuild, jsOptions) {
  if (!existsSync(OUT_PATH)) {
    throw new Error(`${relative(OUT_PATH)} does not exist. Run "npm run build:ui" to generate it.`);
  }
  const existing = await readFile(OUT_PATH, 'utf8');
  const { html } = await buildOnce(esbuild, jsOptions, null, { write: false });
  if (html !== existing) {
    throw new Error(
      `${relative(OUT_PATH)} is stale (does not match a fresh build). ` +
        'Run "npm run build:ui" and commit the result.',
    );
  }
  process.stdout.write(`${LOG_PREFIX} ${relative(OUT_PATH)} is up to date.\n`);
}

function reportError(error) {
  const errors = Array.isArray(error?.errors) ? error.errors : [];
  if (errors.length > 0) {
    for (const item of errors) {
      const loc = item.location
        ? ` (${item.location.file}:${item.location.line}:${item.location.column})`
        : '';
      process.stderr.write(`${LOG_PREFIX} Error: ${item.text}${loc}\n`);
    }
  } else {
    process.stderr.write(`${LOG_PREFIX} Error: ${error?.message ?? String(error)}\n`);
  }
}

// ---------------------------------------------------------------------------
// Watch mode
// ---------------------------------------------------------------------------

async function runWatch(esbuild, jsOptions) {
  // An esbuild context keeps the module graph between rebuilds.
  const context = await esbuild.context(jsOptions);
  let running = false;
  let queued = false;
  let timer = null;

  const run = async () => {
    if (running) {
      queued = true;
      return;
    }
    running = true;
    try {
      await buildOnce(esbuild, jsOptions, context);
    } catch (error) {
      reportError(error);
    } finally {
      running = false;
      if (queued) {
        queued = false;
        void run();
      }
    }
  };

  await run();

  const watcher = watch(UI_DIR, { recursive: true }, (_event, filename) => {
    const name = filename ? String(filename) : '';
    if (name.endsWith('.md') || name.includes('.tmp-')) return;
    clearTimeout(timer);
    timer = setTimeout(() => void run(), 80);
  });
  watcher.on('error', (error) => reportError(error));
  process.stdout.write(`${LOG_PREFIX} Watching ${relative(UI_DIR)}/ for changes. Press Ctrl+C to stop.\n`);

  const stop = async () => {
    clearTimeout(timer);
    watcher.close();
    await context.dispose();
    process.exit(0);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const nodeModulesDirs = findNodeModulesDirs();
  const esbuild = await loadEsbuild(nodeModulesDirs);
  const jsOptions = createJsOptions(nodeModulesDirs);
  if (isWatch) {
    await runWatch(esbuild, jsOptions);
    return;
  }
  if (isCheck) {
    await runCheck(esbuild, jsOptions);
    return;
  }
  await buildOnce(esbuild, jsOptions, null);
}

main().catch((error) => {
  reportError(error);
  process.exitCode = 1;
});
