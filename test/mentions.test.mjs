import test from 'node:test';
import assert from 'node:assert/strict';
import { isBlockedMessage, parseMentions, validateWorkerName } from '../src/mentions.mjs';

test('validateWorkerName accepts valid names and rejects reserved or malformed names', () => {
  assert.deepEqual(validateWorkerName('backend-1'), { ok: true, normalized: 'backend-1' });
  assert.deepEqual(validateWorkerName('API_Worker'), { ok: true, normalized: 'api_worker' });
  assert.equal(validateWorkerName('all').ok, false);
  assert.equal(validateWorkerName('coordinator').ok, false);
  assert.equal(validateWorkerName('coordinator-1').ok, false);
  assert.equal(validateWorkerName('system').ok, false);
  assert.equal(validateWorkerName('-bad').ok, false);
  assert.equal(validateWorkerName('a'.repeat(25)).ok, false);
  assert.equal(validateWorkerName('bad name').ok, false);
});

test('parseMentions extracts @name and @all while ignoring emails and unknown tokens', () => {
  const known = ['coordinator', 'alpha', 'beta-2'];
  const res = parseMentions(
    'Hi @Alpha, please sync with @beta-2 and email dev@alpha.com. Also cc @unknown and @ALL!',
    known,
  );
  assert.deepEqual(res.mentions, ['alpha', 'beta-2']);
  assert.equal(res.all, true);
  assert.ok(res.raw.includes('unknown'));
  assert.ok(!res.raw.includes('alpha.com'));
});

test('parseMentions respects boundary punctuation and deduplicates', () => {
  const res = parseMentions('(@alpha) @alpha: done with @beta_1.', ['alpha', 'beta_1']);
  assert.deepEqual(res.mentions, ['alpha', 'beta_1']);
  assert.equal(res.all, false);
});

test('parseMentions ignores @mentions and @all inside inline code and fenced code blocks', () => {
  const known = ['coordinator', 'alpha', 'beta'];
  const text = [
    '@coordinator Done. Documented `@all` and ``use `@beta` here`` safely.',
    '```js',
    '// @all @alpha inside fenced block',
    'const s = "@all";',
    '```',
    '~~~',
    '@beta inside tilde fence',
    '~~~',
    'Real mention outside code: @alpha.',
  ].join('\n');
  const res = parseMentions(text, known);
  assert.equal(res.all, false);
  assert.deepEqual(res.mentions, ['coordinator', 'alpha']);

  // An unclosed single backtick must not swallow later real mentions.
  const unclosed = parseMentions('Unclosed ` backtick still wakes @alpha', known);
  assert.deepEqual(unclosed.mentions, ['alpha']);
  assert.equal(unclosed.all, false);
});

test('isBlockedMessage detects explicit BLOCKED markers without false positives', () => {
  assert.equal(isBlockedMessage('@coordinator [BLOCKED] need API contract'), true);
  assert.equal(isBlockedMessage('@coordinator BLOCKED: missing test fixture'), true);
  assert.equal(isBlockedMessage('@coordinator, blocked - waiting on decision'), true);
  assert.equal(isBlockedMessage('BLOCKED!\nNeed @coordinator decision'), true);

  // Must NOT false-trigger on routine DONE summaries or code examples.
  assert.equal(isBlockedMessage('@coordinator DONE: fixed blocked queue handling in hub.mjs'), false);
  assert.equal(isBlockedMessage('@coordinator Summary: 0 blocked items, all tests pass'), false);
  assert.equal(isBlockedMessage('@coordinator Use `[BLOCKED]` only when stuck'), false);
  assert.equal(isBlockedMessage('@coordinator\n```\n[BLOCKED] example\n```\nDONE'), false);
});

test('isBlockedMessage: regression - prose mentioning the marker and inline-code mentions stay non-blocking', () => {
  // Prose that merely mentions the marker as a future possibility must not trigger it.
  assert.equal(isBlockedMessage('Will post DONE or [BLOCKED] once complete'), false);
  assert.equal(isBlockedMessage('@coordinator Will post DONE or [BLOCKED] once complete'), false);

  // Inline code fencing the marker itself must not trigger it, standalone or inside a sentence.
  assert.equal(isBlockedMessage('`[BLOCKED]`'), false);
  assert.equal(isBlockedMessage('Use `[BLOCKED]` only when stuck, otherwise post DONE.'), false);

  // Genuine leading markers, with or without a mention prefix, must still trigger it.
  assert.equal(isBlockedMessage('[BLOCKED] need API contract'), true);
  assert.equal(isBlockedMessage('@coordinator [BLOCKED] need API contract'), true);
});
