/**
 * Confirm dialog and toast notifications.
 *
 * Contract: ui/CONTRACT.md sections 2, 3 and 4.5.
 * - mountConfirmDialog(dialogEl) uses a native modal <dialog> and resolves
 *   Promise<{ confirmed }>.
 * - createToastManager(containerEl) uses a popover="manual" region so toasts
 *   stay above open modal dialogs.
 * DOM is built with createElement and textContent only.
 */
import { openAccessibleDialog, closeAccessibleDialog } from '../utils/a11y.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const CIRCLE = 'M8 14.5a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13z';
const ICON_PATHS = {
  info: [CIRCLE, 'M8 7.25v3.75', 'M8 5h.01'],
  success: [CIRCLE, 'M5.5 8.25l1.75 1.75 3.25-3.5'],
  warn: ['M8 2.25l6.25 11H1.75z', 'M8 6.5v3', 'M8 11.25h.01'],
  error: [CIRCLE, 'M6 6l4 4', 'M10 6l-4 4'],
  close: ['M4 4l8 8', 'M12 4l-8 8'],
};
const KINDS = new Set(['info', 'success', 'warn', 'error']);
const MAX_TOASTS = 4;

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children) if (child) node.append(child);
  return node;
}

function svgIcon(name) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 16 16', width: '16', height: '16', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.6', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false' })) {
    svg.setAttribute(k, v);
  }
  for (const d of ICON_PATHS[name] || []) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

/* ------------------------------------------------------------------------ */
/* Confirm dialog                                                            */
/* ------------------------------------------------------------------------ */

export function mountConfirmDialog(dialogEl) {
  let pending = null;
  let dispose = null;

  dialogEl.setAttribute('aria-labelledby', 'confirm-dialog-title');

  function settle(confirmed) {
    const resolve = pending;
    pending = null;
    if (resolve) resolve({ confirmed: Boolean(confirmed) });
  }

  function confirm({ title = 'Are you sure?', message = '', confirmLabel = 'Confirm', cancelLabel = 'Cancel', danger = false } = {}) {
    // Only one confirm at a time. A new request cancels the old one.
    if (pending) {
      settle(false);
      if (dispose) closeAccessibleDialog(dialogEl);
    }

    const cancelBtn = el('button', { type: 'submit', value: 'cancel', class: 'ps-btn ps-btn--ghost', text: cancelLabel, autofocus: danger });
    const okBtn = el('button', {
      type: 'submit',
      value: 'confirm',
      class: `ps-btn ${danger ? 'ps-btn--danger' : 'ps-btn--primary'}`,
      text: confirmLabel,
      autofocus: !danger,
    });
    const form = el('form', { method: 'dialog', class: 'ps-confirm-form' }, [
      el('header', { class: 'ps-dialog-head' }, [el('h2', { id: 'confirm-dialog-title', class: 'ps-dialog-title', text: title })]),
      message ? el('div', { class: 'ps-dialog-body' }, [el('p', { class: 'ps-confirm-message', id: 'confirm-dialog-message', text: message })]) : null,
      el('footer', { class: 'ps-dialog-foot' }, [el('span', { class: 'ps-spacer', 'aria-hidden': 'true' }), cancelBtn, okBtn]),
    ]);
    dialogEl.replaceChildren(form);
    if (message) dialogEl.setAttribute('aria-describedby', 'confirm-dialog-message');
    else dialogEl.removeAttribute('aria-describedby');
    dialogEl.dataset.danger = danger ? 'true' : 'false';

    return new Promise((resolve) => {
      pending = resolve;
      dispose = openAccessibleDialog(dialogEl, {
        onClose: (returnValue) => {
          dispose = null;
          settle(returnValue === 'confirm');
        },
      });
      if (!dialogEl.open) {
        console.warn('[confirm] Dialog could not open. Treating as cancel.');
        dispose = null;
        settle(false);
      }
    });
  }

  function destroy() {
    settle(false);
    if (dispose) dispose();
    dispose = null;
    dialogEl.replaceChildren();
  }

  return { confirm, destroy };
}

/* ------------------------------------------------------------------------ */
/* Toast manager                                                             */
/* ------------------------------------------------------------------------ */

export function createToastManager(containerEl) {
  const toasts = new Map();
  let nextId = 1;

  const usesPopover = () => containerEl.hasAttribute('popover') && typeof containerEl.showPopover === 'function';
  const isOpen = () => {
    try {
      return containerEl.matches(':popover-open');
    } catch {
      return false;
    }
  };

  /** Show the region on top of the top layer (above any open modal). */
  function raise() {
    if (!usesPopover()) {
      containerEl.hidden = false;
      return;
    }
    try {
      if (isOpen()) containerEl.hidePopover();
    } catch {
      /* ignore */
    }
    try {
      containerEl.showPopover();
    } catch {
      /* ignore */
    }
  }

  function hideRegion() {
    if (!usesPopover()) {
      containerEl.hidden = true;
      return;
    }
    try {
      if (isOpen()) containerEl.hidePopover();
    } catch {
      /* ignore */
    }
  }

  function clearTimer(entry) {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
  }

  function startTimer(entry) {
    clearTimer(entry);
    if (entry.duration > 0) entry.timer = setTimeout(() => dismiss(entry.id), entry.duration);
  }

  function dismiss(id) {
    const entry = toasts.get(id);
    if (!entry) return;
    clearTimer(entry);
    toasts.delete(id);
    entry.node.remove();
    if (!toasts.size) hideRegion();
  }

  function show({ message, kind = 'info', duration = 4000, assertive = false } = {}) {
    const text = String(message ?? '').trim();
    if (!text) return null;
    const level = kind === 'warning' ? 'warn' : KINDS.has(kind) ? kind : 'info';
    const life = level === 'error' ? 0 : Math.max(0, Number(duration) || 0);

    // Same message already visible: restart its timer instead of stacking.
    for (const entry of toasts.values()) {
      if (entry.text === text && entry.kind === level) {
        startTimer(entry);
        raise();
        return entry.id;
      }
    }

    const id = nextId++;
    const dismissBtn = el('button', { type: 'button', class: 'ps-icon-btn ps-toast-dismiss', 'aria-label': 'Dismiss notification', title: 'Dismiss' }, [svgIcon('close')]);
    const node = el(
      'div',
      { class: `ps-toast ps-toast--${level}`, 'data-toast-id': id, role: level === 'error' || assertive ? 'alert' : null },
      [el('span', { class: 'ps-toast-icon' }, [svgIcon(level)]), el('p', { class: 'ps-toast-msg', text }), dismissBtn],
    );
    const entry = { id, node, text, kind: level, duration: life, timer: null };
    dismissBtn.addEventListener('click', () => dismiss(id));
    // Pause auto dismiss while the user reads or focuses the toast.
    node.addEventListener('pointerenter', () => clearTimer(entry));
    node.addEventListener('pointerleave', () => startTimer(entry));
    node.addEventListener('focusin', () => clearTimer(entry));
    node.addEventListener('focusout', () => startTimer(entry));

    toasts.set(id, entry);
    containerEl.append(node);
    while (toasts.size > MAX_TOASTS) dismiss(toasts.keys().next().value);
    raise();
    startTimer(entry);
    return id;
  }

  function dismissAll() {
    for (const id of Array.from(toasts.keys())) dismiss(id);
    hideRegion();
  }

  function destroy() {
    dismissAll();
    containerEl.replaceChildren();
  }

  return { show, dismiss, dismissAll, destroy };
}
