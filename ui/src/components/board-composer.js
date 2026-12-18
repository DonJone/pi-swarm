/**
 * Board composer: slim auto-growing textarea with @mention autocomplete.
 *
 * Contract: ui/CONTRACT.md 4.6
 *   mountBoardComposer(container, { store, actions })
 *     -> { update(state), destroy(), insertMention(name), focus() }
 *
 * - Cmd/Ctrl+Enter sends; plain Enter inserts a newline.
 * - Typing "@" opens .ps-mention-menu (ArrowUp/Down, Enter/Tab, Esc, mouse).
 * - Disabled cleanly when !state.hasSwarm.
 *
 * Security: DOM is built with createElement/textContent only; no persistence.
 */
import { announce } from '../utils/a11y.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const PLACEHOLDER = 'Message the swarm... (@ to mention)';
const PLACEHOLDER_NO_SWARM = 'Start a swarm to post messages';
const MAX_LENGTH = 20000;
const MAX_HEIGHT_PX = 140;
const MAX_SUGGESTIONS = 8;
const STATUSES = new Set(['working', 'waiting', 'stopped', 'killed']);
const MENTION_TRIGGER = /(^|\s)@([A-Za-z0-9_.-]*)$/;
const MENTION_TAIL = /^[A-Za-z0-9_.-]*/;
const ICON_SEND = 'M2.5 8h10M8.5 3.5 13 8l-4.5 4.5';

let instanceCounter = 0;

function el(tag, className = '', attrs = null) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (attrs) {
    for (const [name, value] of Object.entries(attrs)) {
      if (name === 'text') {
        node.textContent = String(value ?? '');
        continue;
      }
      if (value === false || value === null || value === undefined) continue;
      node.setAttribute(name, value === true ? '' : String(value));
    }
  }
  return node;
}

function sendIcon() {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', 'ps-icon');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', ICON_SEND);
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.6');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.append(path);
  return svg;
}

function isMac() {
  if (typeof navigator === 'undefined') return false;
  const platform = navigator.userAgentData?.platform || navigator.platform || '';
  return /mac|iphone|ipad|ipod/i.test(platform);
}

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function mountBoardComposer(container, { store, actions } = {}) {
  if (!container) throw new Error('mountBoardComposer: container is required.');
  const act = actions || {};
  const uid = `ps-composer-${++instanceCounter}`;
  const ids = { input: `${uid}-input`, hint: `${uid}-hint`, menu: `${uid}-menu` };
  const shortcut = isMac() ? 'Cmd+Enter' : 'Ctrl+Enter';

  /* ---------------- DOM ---------------- */
  const form = el('form', 'ps-composer', { 'aria-label': 'Post to board', novalidate: true });
  const label = el('label', 'sr-only', { for: ids.input, text: 'Message to the swarm board' });
  const textarea = el('textarea', 'ps-composer-input', {
    id: ids.input,
    name: 'message',
    rows: '1',
    placeholder: PLACEHOLDER,
    maxlength: String(MAX_LENGTH),
    autocomplete: 'off',
    spellcheck: 'true',
    'aria-autocomplete': 'list',
    'aria-controls': ids.menu,
    'aria-describedby': ids.hint,
    'aria-keyshortcuts': 'Control+Enter Meta+Enter',
  });
  const sendBtn = el('button', 'ps-btn ps-btn--primary ps-composer-send', {
    type: 'submit',
    title: `Send (${shortcut})`,
    'aria-keyshortcuts': 'Control+Enter Meta+Enter',
  });
  sendBtn.append(sendIcon(), el('span', 'ps-composer-send-label', { text: 'Send' }));

  const box = el('div', 'ps-composer-box');
  box.append(label, textarea, sendBtn);

  const menu = el('div', 'ps-mention-menu', { id: ids.menu, role: 'listbox', 'aria-label': 'Mention suggestions' });
  menu.hidden = true;

  const hint = el('p', 'ps-hint ps-composer-hint', { id: ids.hint, text: `${shortcut} to send. @ to mention.` });

  form.append(menu, box, hint);
  container.replaceChildren(form);

  /* ---------------- State ---------------- */
  let state = null;
  let destroyed = false;
  let pending = false;
  let suggestions = [];
  let activeIndex = -1;
  let mentionRange = null;

  const hasSwarm = () => Boolean(state && state.hasSwarm);
  const menuOpen = () => !menu.hidden && suggestions.length > 0;

  function autoGrow() {
    textarea.style.height = 'auto';
    const content = textarea.scrollHeight;
    if (!content) {
      textarea.style.height = '';
      return;
    }
    const border = Math.max(0, textarea.offsetHeight - textarea.clientHeight);
    textarea.style.height = `${Math.min(content + border, MAX_HEIGHT_PX)}px`;
    textarea.style.overflowY = content + border > MAX_HEIGHT_PX ? 'auto' : 'hidden';
  }

  function syncControls() {
    const enabled = hasSwarm() && !destroyed;
    textarea.disabled = !enabled;
    textarea.placeholder = enabled ? PLACEHOLDER : PLACEHOLDER_NO_SWARM;
    const empty = !textarea.value.trim();
    sendBtn.disabled = !enabled;
    sendBtn.setAttribute('aria-disabled', String(!enabled || empty || pending));
    form.classList.toggle('is-disabled', !enabled);
    form.classList.toggle('is-pending', pending);
    form.setAttribute('aria-busy', String(pending));
    hint.hidden = !enabled;
    if (!enabled) closeMenu();
  }

  /* ---------------- Mention menu ---------------- */
  function mentionable() {
    const members = Array.isArray(state?.members) ? state.members : [];
    const items = [{ name: 'all', status: '', note: 'Everyone' }, { name: 'coordinator', status: '', note: 'Coordinator' }];
    for (const m of members) {
      if (!m || typeof m.name !== 'string' || !m.name || m.name === 'coordinator' || m.status === 'killed') continue;
      items.push({ name: m.name, status: STATUSES.has(m.status) ? m.status : '', note: m.status || '' });
    }
    return items;
  }

  function computeSuggestions(query) {
    const q = query.toLowerCase();
    const starts = [];
    const contains = [];
    for (const item of mentionable()) {
      const n = item.name.toLowerCase();
      if (!q || n.startsWith(q)) starts.push(item);
      else if (n.includes(q)) contains.push(item);
    }
    return [...starts, ...contains].slice(0, MAX_SUGGESTIONS);
  }

  function closeMenu() {
    if (menu.hidden && !suggestions.length) return;
    menu.hidden = true;
    menu.replaceChildren();
    suggestions = [];
    activeIndex = -1;
    mentionRange = null;
    textarea.removeAttribute('aria-activedescendant');
    textarea.setAttribute('aria-expanded', 'false');
  }

  function setActive(index) {
    if (!suggestions.length) return;
    activeIndex = (index + suggestions.length) % suggestions.length;
    for (const option of menu.children) {
      option.setAttribute('aria-selected', String(Number(option.dataset.index) === activeIndex));
    }
    const active = menu.children[activeIndex];
    if (active) {
      textarea.setAttribute('aria-activedescendant', active.id);
      active.scrollIntoView?.({ block: 'nearest' });
    }
  }

  function renderMenu() {
    menu.replaceChildren(...suggestions.map((item, i) => {
      const option = el('div', 'ps-mention-item', { id: `${uid}-opt-${i}`, role: 'option', 'aria-selected': 'false', 'data-index': String(i) });
      if (item.status) option.append(el('span', `ps-dot ps-dot--${item.status}`, { 'aria-hidden': 'true' }));
      option.append(el('span', 'ps-mention-name', { text: `@${item.name}` }));
      if (item.note) option.append(el('span', 'ps-mention-note', { text: item.note }));
      return option;
    }));
    menu.hidden = false;
    textarea.setAttribute('aria-expanded', 'true');
    setActive(activeIndex);
  }

  function detectMention() {
    if (!hasSwarm() || pending || textarea.selectionStart !== textarea.selectionEnd) {
      closeMenu();
      return;
    }
    const caret = textarea.selectionStart;
    const match = MENTION_TRIGGER.exec(textarea.value.slice(0, caret));
    if (!match) {
      closeMenu();
      return;
    }
    const query = match[2];
    const next = computeSuggestions(query);
    if (!next.length) {
      closeMenu();
      return;
    }
    const sameList = next.length === suggestions.length && next.every((item, i) => item.name === suggestions[i].name);
    mentionRange = { start: caret - query.length - 1, end: caret };
    suggestions = next;
    if (!sameList || activeIndex < 0) activeIndex = 0;
    renderMenu();
  }

  function applySuggestion(index) {
    const item = suggestions[index];
    if (!item || !mentionRange) return;
    const { start, end } = mentionRange;
    const tail = MENTION_TAIL.exec(textarea.value.slice(end))[0];
    const rest = textarea.value.slice(end + tail.length);
    const insert = `@${item.name}${rest.startsWith(' ') ? '' : ' '}`;
    textarea.setRangeText(insert, start, end + tail.length, 'end');
    if (rest.startsWith(' ')) textarea.setSelectionRange(textarea.selectionEnd + 1, textarea.selectionEnd + 1);
    closeMenu();
    afterValueChange();
  }

  /* ---------------- Editing ---------------- */
  function afterValueChange() {
    autoGrow();
    syncControls();
  }

  async function submit() {
    if (pending || !hasSwarm()) return;
    const raw = textarea.value;
    const text = raw.trim();
    if (!text) {
      textarea.focus();
      announce('Type a message first.');
      return;
    }
    if (typeof act.postMessage !== 'function') return;
    pending = true;
    closeMenu();
    syncControls();
    let ok = false;
    try {
      const result = await act.postMessage(text);
      ok = result !== null && result !== false;
    } catch (err) {
      console.error('[pi-swarm] Cannot post the message.', err);
    }
    if (destroyed) return;
    pending = false;
    // Keep any text the user typed while the post was in flight.
    if (ok && textarea.value === raw) textarea.value = '';
    afterValueChange();
    if (!textarea.disabled) textarea.focus();
  }

  function onKeyDown(event) {
    if (event.isComposing || event.keyCode === 229) return;
    if (menuOpen()) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        setActive(activeIndex + (event.key === 'ArrowDown' ? 1 : -1));
        return;
      }
      const plainEnter = event.key === 'Enter' && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey;
      if (plainEnter || (event.key === 'Tab' && !event.shiftKey)) {
        event.preventDefault();
        applySuggestion(activeIndex);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeMenu();
        return;
      }
    }
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      submit();
    }
  }

  function onKeyUp(event) {
    if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) detectMention();
  }

  const onInput = () => { afterValueChange(); detectMention(); };
  const onClick = () => detectMention();
  const onBlur = () => closeMenu();
  const onSubmit = (event) => { event.preventDefault(); submit(); };
  const onMenuMouseDown = (event) => event.preventDefault(); // keep focus in the textarea
  const onMenuClick = (event) => {
    const option = event.target.closest?.('.ps-mention-item');
    if (option) applySuggestion(Number(option.dataset.index));
  };
  const onMenuPointerMove = (event) => {
    const option = event.target.closest?.('.ps-mention-item');
    if (option && Number(option.dataset.index) !== activeIndex) setActive(Number(option.dataset.index));
  };

  textarea.addEventListener('keydown', onKeyDown);
  textarea.addEventListener('keyup', onKeyUp);
  textarea.addEventListener('input', onInput);
  textarea.addEventListener('click', onClick);
  textarea.addEventListener('blur', onBlur);
  form.addEventListener('submit', onSubmit);
  menu.addEventListener('mousedown', onMenuMouseDown);
  menu.addEventListener('click', onMenuClick);
  menu.addEventListener('pointermove', onMenuPointerMove);

  /* ---------------- Public API ---------------- */
  function insertMention(name) {
    const n = String(name ?? '').trim().replace(/^@+/, '');
    if (!n || destroyed || textarea.disabled) return;
    const token = `@${n}`;
    const value = textarea.value;
    if (new RegExp(`(^|\\s)${escapeRegExp(token)}(\\s|$)`, 'i').test(value)) {
      textarea.focus({ preventScroll: true });
      textarea.setSelectionRange(value.length, value.length);
      return;
    }
    const focused = document.activeElement === textarea;
    const start = focused ? textarea.selectionStart : value.length;
    const end = focused ? textarea.selectionEnd : value.length;
    const before = value.slice(0, start);
    const after = value.slice(end);
    const lead = before && !/\s$/.test(before) ? ' ' : '';
    const trail = after.startsWith(' ') ? '' : ' ';
    textarea.setRangeText(`${lead}${token}${trail}`, start, end, 'end');
    closeMenu();
    afterValueChange();
    textarea.focus({ preventScroll: true });
  }

  function focus() {
    if (destroyed || textarea.disabled) return;
    textarea.focus();
  }

  function update(next) {
    if (destroyed || !next) return;
    state = next;
    syncControls();
    if (textarea.value) autoGrow();
    if (menuOpen() && document.activeElement === textarea) detectMention();
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    textarea.removeEventListener('keydown', onKeyDown);
    textarea.removeEventListener('keyup', onKeyUp);
    textarea.removeEventListener('input', onInput);
    textarea.removeEventListener('click', onClick);
    textarea.removeEventListener('blur', onBlur);
    form.removeEventListener('submit', onSubmit);
    menu.removeEventListener('mousedown', onMenuMouseDown);
    menu.removeEventListener('click', onMenuClick);
    menu.removeEventListener('pointermove', onMenuPointerMove);
    container.replaceChildren();
    state = null;
  }

  textarea.setAttribute('aria-expanded', 'false');
  if (typeof store?.getState === 'function') update(store.getState());
  else syncControls();

  return { update, destroy, insertMention, focus };
}
