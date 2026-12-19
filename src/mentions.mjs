/**
 * Mention parsing and worker name validation.
 * Matches native swarm rules: @name / @all at word boundaries, case-insensitive.
 */

export const COORDINATOR = 'coordinator';
export const SYSTEM = 'system';
export const ALL = 'all';

const WORKER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const RESERVED_NAMES = new Set([ALL, COORDINATOR, SYSTEM]);

/**
 * Validate a worker roster name.
 * @param {string} name
 * @returns {{ ok: boolean, normalized?: string, error?: string }}
 */
export function validateWorkerName(name) {
  if (typeof name !== 'string') {
    return { ok: false, error: 'Worker name must be a string.' };
  }
  const normalized = name.trim().toLowerCase();
  if (!WORKER_NAME_RE.test(normalized)) {
    return {
      ok: false,
      error: `Invalid worker name "${name}". Use 1-24 lowercase chars [a-z0-9_-] starting with a letter or digit.`,
    };
  }
  if (RESERVED_NAMES.has(normalized) || normalized.startsWith(`${COORDINATOR}-`)) {
    return {
      ok: false,
      error: `Worker name "${normalized}" is reserved.`,
    };
  }
  return { ok: true, normalized };
}

// Preceded by start-of-string or a non-identifier / non-dot character (avoids user@domain.com).
// Captures @<token> where token uses valid name chars, not followed by another name char.
const MENTION_RE = /(?:^|[^a-zA-Z0-9_.-])@([a-zA-Z0-9][a-zA-Z0-9_-]{0,23})(?![a-zA-Z0-9_-])/g;

/**
 * Replace Markdown fenced code blocks and balanced inline code spans with spaces
 * so code examples like `@all` do not trigger unintended worker wakeups.
 */
export function stripMarkdownCode(src) {
  return src
    .replace(/(`{3,}|~{3,})[\s\S]*?\1/g, ' ')
    .replace(/(`+)(?!`)(?:(?!\1)[^\n])+\1/g, ' ');
}

// Explicit escalation markers only: a line (optionally prefixed by @mentions) that STARTS with
// `[BLOCKED]` or the bare word BLOCKED. This intentionally does NOT match [BLOCKED]/BLOCKED
// appearing mid-sentence (e.g. "Will post DONE or [BLOCKED] once complete", "... or BLOCKED"),
// which are instructional/conditional mentions, not real escalations.
const MENTION_PREFIX_SRC = '(?:@[a-z0-9][a-z0-9_-]{0,23}[,:;]?\\s+)*';
const BLOCKED_LINE_RE = new RegExp(
  `^\\s*${MENTION_PREFIX_SRC}(?:\\[\\s*blocked\\s*\\]|blocked(?:\\s*[:\\-—!]|\\s*$))`,
  'im',
);

/**
 * Return true when a board post explicitly signals a BLOCKED escalation (ignoring Markdown code blocks/spans).
 * Only matches when [BLOCKED]/BLOCKED starts a line (optionally after @mentions) - not mid-sentence
 * instructional/conditional uses like "or [BLOCKED]".
 * @param {string} text
 * @returns {boolean}
 */
export function isBlockedMessage(text) {
  const src = typeof text === 'string' ? stripMarkdownCode(text) : '';
  return BLOCKED_LINE_RE.test(src);
}

/**
 * Parse @mentions and @all from a board post.
 * @param {string} text
 * @param {Iterable<string>} [knownMembers] Optional set of valid roster names to filter against.
 * @returns {{ mentions: string[], all: boolean, raw: string[] }}
 */
export function parseMentions(text, knownMembers = null) {
  const src = typeof text === 'string' ? stripMarkdownCode(text) : '';
  const known = knownMembers ? new Set([...knownMembers].map((m) => String(m).toLowerCase())) : null;
  const seenRaw = new Set();
  const seenMentions = new Set();
  let all = false;

  MENTION_RE.lastIndex = 0;
  let match;
  while ((match = MENTION_RE.exec(src)) !== null) {
    const token = match[1].toLowerCase();
    seenRaw.add(token);
    if (token === ALL) {
      all = true;
      continue;
    }
    if (!known || known.has(token)) {
      seenMentions.add(token);
    }
  }

  return {
    mentions: [...seenMentions],
    all,
    raw: [...seenRaw],
  };
}
