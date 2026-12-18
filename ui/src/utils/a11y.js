// Pi Swarm Side Panel - accessibility helpers.
//
// Contract: ui/CONTRACT.md section 4.4.
// - announce(): short live-region messages (#sr-announcer, plus a lazy
//   assertive region).
// - setupRovingTabindex(): one tab stop per widget, arrow-key navigation.
// - openAccessibleDialog() / closeAccessibleDialog(): native <dialog>
//   with showModal(), closedby="any" light dismiss, a backdrop-click
//   fallback for engines without `closedBy`, and focus restore.

const ANNOUNCE_DELAY_MS = 40;
const regions = { polite: null, assertive: null };
const announceTimers = { polite: 0, assertive: 0 };
const dialogState = new WeakMap();

function hasDocument() {
  return typeof document !== 'undefined' && document !== null;
}

function getRegion(priority) {
  const existing = regions[priority];
  if (existing && existing.isConnected) return existing;
  let region = priority === 'polite' ? document.getElementById('sr-announcer') : null;
  if (!region) {
    region = document.createElement('div');
    region.className = 'sr-only';
    region.setAttribute('aria-live', priority);
    region.setAttribute('aria-atomic', 'true');
    if (priority === 'assertive') region.setAttribute('role', 'alert');
    (document.body || document.documentElement).appendChild(region);
  }
  regions[priority] = region;
  return region;
}

/** Announce a short message to screen readers. Repeats are announced again. */
export function announce(message, priority = 'polite') {
  if (!hasDocument()) return;
  const text = typeof message === 'string' ? message.trim() : '';
  if (!text) return;
  const level = priority === 'assertive' ? 'assertive' : 'polite';
  const region = getRegion(level);
  clearTimeout(announceTimers[level]);
  region.textContent = '';
  announceTimers[level] = setTimeout(() => {
    region.textContent = text.slice(0, 300);
  }, ANNOUNCE_DELAY_MS);
}

const KEYS = {
  horizontal: { next: ['ArrowRight'], prev: ['ArrowLeft'] },
  vertical: { next: ['ArrowDown'], prev: ['ArrowUp'] },
  both: { next: ['ArrowRight', 'ArrowDown'], prev: ['ArrowLeft', 'ArrowUp'] },
};

function isDisabled(item) {
  return item.disabled === true || item.getAttribute('aria-disabled') === 'true' || item.hidden === true;
}

/**
 * Roving tabindex for a composite widget (tablist, toolbar, list).
 * Arrow keys move focus (wrapping), Home/End jump. `onSelect(item, index)`
 * runs when focus moves by key. Returns a cleanup function; its `refresh()`
 * property re-syncs tabindex after the items re-render.
 */
export function setupRovingTabindex(container, itemSelector, { orientation = 'horizontal', onSelect } = {}) {
  if (!container || typeof itemSelector !== 'string') {
    const noop = () => {};
    noop.refresh = () => {};
    return noop;
  }
  const keys = KEYS[orientation] || KEYS.horizontal;
  const items = () => [...container.querySelectorAll(itemSelector)].filter((item) => !isDisabled(item));

  function setCurrent(target) {
    for (const item of container.querySelectorAll(itemSelector)) {
      item.setAttribute('tabindex', item === target ? '0' : '-1');
    }
  }

  function refresh() {
    const list = items();
    if (!list.length) return;
    const current =
      list.find((item) => item.getAttribute('aria-selected') === 'true') ||
      list.find((item) => item.getAttribute('tabindex') === '0') ||
      list[0];
    setCurrent(current);
  }

  function onKeyDown(event) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
    const list = items();
    const index = list.indexOf(event.target.closest?.(itemSelector));
    if (index === -1) return;
    let nextIndex = -1;
    if (keys.next.includes(event.key)) nextIndex = (index + 1) % list.length;
    else if (keys.prev.includes(event.key)) nextIndex = (index - 1 + list.length) % list.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = list.length - 1;
    if (nextIndex === -1) return;
    event.preventDefault();
    const next = list[nextIndex];
    setCurrent(next);
    next.focus();
    if (typeof onSelect === 'function') onSelect(next, nextIndex);
  }

  function onFocusIn(event) {
    const item = event.target.closest?.(itemSelector);
    if (item && container.contains(item) && !isDisabled(item)) setCurrent(item);
  }

  container.addEventListener('keydown', onKeyDown);
  container.addEventListener('focusin', onFocusIn);
  refresh();

  const cleanup = () => {
    container.removeEventListener('keydown', onKeyDown);
    container.removeEventListener('focusin', onFocusIn);
  };
  cleanup.refresh = refresh;
  return cleanup;
}

function supportsClosedBy() {
  return typeof HTMLDialogElement !== 'undefined' && 'closedBy' in HTMLDialogElement.prototype;
}

function isOutside(dialogEl, event) {
  const rect = dialogEl.getBoundingClientRect();
  return (
    event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom
  );
}

/**
 * Open a native dialog as a modal. Light dismiss uses closedby="any"; on
 * engines without `closedBy` (Safari) a backdrop click closes it. Focus
 * returns to the opener on close, then `onClose(returnValue)` runs.
 * Returns a function that closes the dialog.
 */
export function openAccessibleDialog(dialogEl, { onClose, lightDismiss = true } = {}) {
  if (!dialogEl) return () => {};
  const close = () => closeAccessibleDialog(dialogEl);
  if (dialogState.has(dialogEl) && dialogEl.open) return close;

  const opener = hasDocument() ? document.activeElement : null;
  const ctrl = new AbortController();
  const { signal } = ctrl;
  dialogEl.setAttribute('closedby', lightDismiss ? 'any' : 'closerequest');

  if (lightDismiss && !supportsClosedBy()) {
    let downOutside = false;
    dialogEl.addEventListener(
      'pointerdown',
      (event) => {
        downOutside = event.target === dialogEl && isOutside(dialogEl, event);
      },
      { signal },
    );
    dialogEl.addEventListener(
      'click',
      (event) => {
        const outside = downOutside && event.target === dialogEl && isOutside(dialogEl, event);
        downOutside = false;
        if (outside) closeAccessibleDialog(dialogEl);
      },
      { signal },
    );
  }

  dialogEl.addEventListener(
    'close',
    () => {
      ctrl.abort();
      dialogState.delete(dialogEl);
      if (opener && opener.isConnected && typeof opener.focus === 'function') {
        try {
          opener.focus({ preventScroll: true });
        } catch {
          // The opener cannot take focus. Ignore.
        }
      }
      if (typeof onClose === 'function') {
        try {
          onClose(dialogEl.returnValue);
        } catch (err) {
          console.error('[pi-swarm a11y] Dialog onClose failed.', err);
        }
      }
    },
    { signal },
  );

  dialogState.set(dialogEl, ctrl);
  try {
    if (!dialogEl.open) dialogEl.showModal();
  } catch (err) {
    console.warn('[pi-swarm a11y] showModal failed; opening without modal.', err);
    dialogEl.setAttribute('open', '');
  }
  return close;
}

/** Close a dialog opened with openAccessibleDialog (or any open dialog). */
export function closeAccessibleDialog(dialogEl, returnValue) {
  if (!dialogEl) return;
  if (typeof dialogEl.close === 'function') {
    if (dialogEl.open) dialogEl.close(returnValue === undefined ? undefined : String(returnValue));
    return;
  }
  if (dialogEl.hasAttribute?.('open')) {
    dialogEl.removeAttribute('open');
    dialogEl.dispatchEvent(new Event('close'));
  }
}
