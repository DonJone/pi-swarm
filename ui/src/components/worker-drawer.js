/**
 * Worker drawer: details for one worker in a native modal <dialog>.
 *
 * Contract: ui/CONTRACT.md sections 2, 3 and 4.5.
 * DOM is built with createElement, textContent and renderSafeMessageBody.
 */
import { openAccessibleDialog, closeAccessibleDialog, announce } from '../utils/a11y.js';
import * as fmt from '../utils/format.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const STATUS_LABEL = { working: 'Working', waiting: 'Waiting', stopped: 'Stopped', killed: 'Killed' };
const ICON_PATHS = {
  close: ['M4 4l8 8', 'M12 4l-8 8'],
  copy: ['M5.5 5.5h7v7h-7z', 'M10.5 5.5v-2h-7v7h2'],
};

const shortModel =
  typeof fmt.shortModel === 'function'
    ? fmt.shortModel
    : (spec) => (spec ? String(spec).split('/').pop() || String(spec) : 'default');
const formatIdle = typeof fmt.formatIdle === 'function' ? fmt.formatIdle : (s) => (Number.isFinite(s) ? `${Math.floor(s)}s` : '');
const relTime = (iso) => (iso && typeof fmt.formatRelativeTime === 'function' ? fmt.formatRelativeTime(iso) : '');
const shortTime = (iso) => (iso && typeof fmt.formatShortTime === 'function' ? fmt.formatShortTime(iso) : iso || '');
const truncateMiddle = typeof fmt.truncateMiddle === 'function' ? fmt.truncateMiddle : (s) => String(s);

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

function errorText(err) {
  return (err && err.message) || String(err || '') || 'Something went wrong.';
}

function isConfirmed(answer) {
  return answer === true || Boolean(answer && answer.confirmed);
}

export function mountWorkerDrawer(dialogEl, { store, actions }) {
  let currentName = null;
  let dispose = null;
  let postsSig = '';
  let optionsSig = '';
  let modelsRequested = false;

  dialogEl.setAttribute('aria-labelledby', 'worker-drawer-title');

  /* Head */
  const badge = el('span', { class: 'ps-badge' });
  const title = el('h2', { id: 'worker-drawer-title', class: 'ps-dialog-title', tabindex: '-1' });
  const closeBtn = el('button', { type: 'button', class: 'ps-icon-btn', 'aria-label': 'Close', title: 'Close', autofocus: true }, [svgIcon('close')]);
  closeBtn.addEventListener('click', () => close());
  const head = el('header', { class: 'ps-dialog-head' }, [el('div', { class: 'ps-drawer-heading' }, [badge, title]), closeBtn]);

  /* Definition list */
  const dl = el('dl', { class: 'ps-dl' });
  const row = (label) => {
    const dd = el('dd');
    const wrap = el('div', { class: 'ps-dl-row' }, [el('dt', { text: label }), dd]);
    dl.append(wrap);
    return { wrap, dd };
  };
  const activityRow = row('Activity');
  const nodeRow = row('Node');
  const modelRow = row('Model');
  const workspaceRow = row('Workspace');
  const dirRow = row('Directory');
  const parentRow = row('Parent');
  const postsRow = row('Posts');

  /* Model value + change form */
  const modelValue = el('span', { class: 'ps-model-value' });
  const changeBtn = el('button', { type: 'button', class: 'ps-btn ps-btn--ghost ps-btn--sm', 'aria-expanded': 'false', 'aria-controls': 'worker-model-form', text: 'Change' });
  const modelInput = el('input', { class: 'ps-input', id: 'worker-model-input', name: 'model', list: 'worker-model-options', autocomplete: 'off', spellcheck: 'false', required: true });
  const modelOptions = el('datalist', { id: 'worker-model-options' });
  const reasonInput = el('input', { class: 'ps-input', id: 'worker-model-reason', name: 'reason', autocomplete: 'off', placeholder: 'Optional' });
  const modelError = el('p', { class: 'ps-hint ps-form-error', role: 'alert', hidden: true });
  const applyBtn = el('button', { type: 'submit', class: 'ps-btn ps-btn--primary ps-btn--sm', text: 'Apply' });
  const cancelModelBtn = el('button', { type: 'button', class: 'ps-btn ps-btn--ghost ps-btn--sm', text: 'Cancel' });
  const form = el('form', { class: 'ps-model-form', id: 'worker-model-form', hidden: true }, [
    el('div', { class: 'ps-field' }, [el('label', { class: 'ps-label', for: 'worker-model-input', text: 'New model' }), modelInput, modelOptions]),
    el('div', { class: 'ps-field' }, [el('label', { class: 'ps-label', for: 'worker-model-reason', text: 'Reason' }), reasonInput]),
    modelError,
    el('div', { class: 'ps-model-form-actions' }, [cancelModelBtn, applyBtn]),
  ]);
  modelRow.dd.append(el('div', { class: 'ps-model-line' }, [modelValue, changeBtn]), form);

  /* Recent posts */
  const postsList = el('ul', { class: 'ps-drawer-posts', role: 'list' });
  const postsEmpty = el('p', { class: 'ps-hint', text: 'No posts yet.' });
  const filterLink = el('button', { type: 'button', class: 'ps-btn ps-btn--ghost ps-btn--sm ps-link-btn', text: 'Filter on board' });
  const postsSection = el('section', { class: 'ps-drawer-section', 'aria-labelledby': 'worker-drawer-posts-title' }, [
    el('div', { class: 'ps-drawer-section-head' }, [el('h3', { id: 'worker-drawer-posts-title', class: 'ps-drawer-section-title', text: 'Recent posts' }), filterLink]),
    postsList,
    postsEmpty,
  ]);
  const missing = el('p', { class: 'ps-hint', hidden: true, text: 'This worker is no longer in the swarm.' });
  const body = el('div', { class: 'ps-dialog-body' }, [missing, dl, postsSection]);

  /* Footer */
  const mentionBtn = el('button', { type: 'button', class: 'ps-btn ps-btn--ghost', text: '@Mention' });
  const filterBtn = el('button', { type: 'button', class: 'ps-btn ps-btn--ghost', text: 'Filter board' });
  const killBtn = el('button', { type: 'button', class: 'ps-btn ps-btn--danger', text: 'Kill' });
  const foot = el('footer', { class: 'ps-dialog-foot' }, [mentionBtn, filterBtn, el('span', { class: 'ps-spacer', 'aria-hidden': 'true' }), killBtn]);

  dialogEl.replaceChildren(head, body, foot);

  const findMember = (state, name) => (state.members || []).find((m) => m && m.name === name) || null;

  function fillModelOptions(list) {
    const models = Array.isArray(list) ? list.filter((v) => typeof v === 'string' && v) : [];
    const sig = models.join('\n');
    if (sig === optionsSig) return;
    optionsSig = sig;
    modelOptions.replaceChildren(...models.map((value) => el('option', { value })));
  }

  function ensureModels() {
    const cache = store.getState().modelsCache;
    if (cache && Array.isArray(cache.models)) {
      fillModelOptions(cache.models);
      return;
    }
    if (modelsRequested) return;
    modelsRequested = true;
    Promise.resolve()
      .then(() => actions.loadModels())
      .then((result) => fillModelOptions(result?.models || store.getState().modelsCache?.models))
      .catch(() => {
        modelsRequested = false;
      });
  }

  function setModelFormOpen(open) {
    form.hidden = !open;
    changeBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    changeBtn.textContent = open ? 'Cancel' : 'Change';
    modelError.hidden = true;
    if (!open) return;
    const member = findMember(store.getState(), currentName);
    modelInput.value = member?.model || '';
    reasonInput.value = '';
    ensureModels();
    modelInput.focus();
    modelInput.select();
  }

  changeBtn.addEventListener('click', () => setModelFormOpen(form.hidden));
  cancelModelBtn.addEventListener('click', () => {
    setModelFormOpen(false);
    changeBtn.focus();
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const name = currentName;
    const model = modelInput.value.trim();
    if (!name || !model) return;
    applyBtn.disabled = true;
    form.setAttribute('aria-busy', 'true');
    try {
      await actions.switchModel(name, model, reasonInput.value.trim() || undefined);
      announce(`${name} model changed to ${shortModel(model)}.`);
      setModelFormOpen(false);
      changeBtn.focus();
    } catch (err) {
      const msg = errorText(err);
      modelError.textContent = msg;
      modelError.hidden = false;
      announce(`Failed to change model for ${name}: ${msg}`, 'assertive');
    } finally {
      applyBtn.disabled = false;
      form.removeAttribute('aria-busy');
    }
  });

  function renderPosts(state, name) {
    const posts = (state.messages || []).filter((msg) => msg && msg.agent === name).slice(-5).reverse();
    const sig = posts.map((p) => p.seq).join(',');
    if (sig === postsSig) return;
    postsSig = sig;
    postsEmpty.hidden = posts.length > 0;
    const known = (state.members || []).map((m) => m.name);
    postsList.replaceChildren(
      ...posts.map((post) => {
        const time = el('time', { class: 'ps-msg-time', datetime: post.time || null, title: shortTime(post.time), text: relTime(post.time) });
        const content = el('div', { class: 'ps-msg-body' });
        content.append(
          fmt.renderSafeMessageBody(String(post.text || ''), {
            knownMembers: known,
            onMentionClick: (who) => {
              if (who && who !== currentName && findMember(store.getState(), who)) open(who);
            },
            onFileClick: (filePath) => actions.openFile(filePath),
            onCopyCode: (code) => actions.copyText(code, 'Code'),
          }),
        );
        return el('li', { class: 'ps-drawer-post' }, [
          el('div', { class: 'ps-msg-head' }, [time, el('span', { class: 'ps-msg-seq', text: `#${post.seq}` })]),
          content,
        ]);
      }),
    );
  }

  function render(state) {
    const name = currentName;
    const m = findMember(state, name);
    title.textContent = name || '';
    missing.hidden = Boolean(m);
    dl.hidden = !m;
    badge.hidden = !m;
    killBtn.hidden = !m || m.status === 'killed';
    mentionBtn.hidden = !m || m.status === 'killed';
    mentionBtn.setAttribute('aria-label', `Mention ${name}`);
    killBtn.setAttribute('aria-label', `Kill ${name}`);
    if (m) {
      const status = STATUS_LABEL[m.status] ? m.status : 'stopped';
      badge.className = `ps-badge ps-badge--${status}`;
      badge.textContent = STATUS_LABEL[status];

      const showActivity = status === 'working' && m.activity;
      activityRow.wrap.hidden = !showActivity;
      if (showActivity) {
        const idle = formatIdle(m.idle_seconds);
        activityRow.dd.textContent = idle ? `${m.activity} (${idle})` : m.activity;
      }

      const showNode = Boolean(m.node && (m.node !== 'local' || (Array.isArray(state.nodes) && state.nodes.length > 1)));
      nodeRow.wrap.hidden = !showNode;
      if (showNode) {
        const nodeInfo = (state.nodes || []).find((n) => n && n.id === m.node);
        const endpoint = nodeInfo?.active_endpoint || nodeInfo?.host;
        nodeRow.dd.textContent = endpoint && m.node !== 'local' ? `${m.node} (${endpoint})` : m.node;
      }

      modelValue.textContent = shortModel(m.model);
      modelValue.title = m.model || 'Default model';
      changeBtn.hidden = status === 'killed';
      if (status === 'killed' && !form.hidden) setModelFormOpen(false);

      const ws = m.workspace || 'inherit';
      workspaceRow.dd.textContent = m.branch ? `${ws} (${m.branch})` : ws;

      dirRow.dd.replaceChildren();
      if (m.cwd) {
        const openBtn = el('button', { type: 'button', class: 'ps-file-link', title: `Open ${m.cwd}`, text: truncateMiddle(m.cwd, 44) });
        openBtn.addEventListener('click', () => actions.openFile(m.cwd));
        const copyBtn = el('button', { type: 'button', class: 'ps-icon-btn ps-btn--sm', 'aria-label': 'Copy path', title: 'Copy path' }, [svgIcon('copy')]);
        copyBtn.addEventListener('click', () => actions.copyText(m.cwd, 'Path'));
        dirRow.dd.append(el('span', { class: 'ps-dir-line' }, [openBtn, copyBtn]));
      } else {
        dirRow.dd.textContent = 'Not set';
      }

      parentRow.dd.replaceChildren();
      if (m.parent && m.parent !== name && findMember(state, m.parent) && m.parent !== 'coordinator') {
        const parentBtn = el('button', { type: 'button', class: 'ps-link-btn', text: m.parent });
        parentBtn.addEventListener('click', () => open(m.parent));
        parentRow.dd.append(parentBtn);
      } else {
        parentRow.dd.textContent = m.parent || 'None';
      }

      const count = Number(m.post_count) || 0;
      const last = relTime(m.last_post_at);
      postsRow.dd.textContent = count && last ? `${count}, last ${last}` : String(count);
    }
    renderPosts(state, name);
  }

  function closeThen(fn) {
    const name = currentName;
    close();
    if (name) fn(name);
  }
  mentionBtn.addEventListener('click', () => closeThen((name) => actions.mentionWorker(name)));
  const filterOnBoard = () =>
    closeThen((name) => {
      actions.filterByMember(name);
      actions.setTab('live');
    });
  filterBtn.addEventListener('click', filterOnBoard);
  filterLink.addEventListener('click', filterOnBoard);

  killBtn.addEventListener('click', async () => {
    const name = currentName;
    if (!name) return;
    const answer = await actions.confirm({
      title: `Kill ${name}?`,
      message: 'This stops the worker now. Its posts stay on the board.',
      confirmLabel: 'Kill worker',
      danger: true,
    });
    if (!isConfirmed(answer)) return;
    killBtn.disabled = true;
    try {
      await actions.killWorker(name);
      announce(`${name} killed.`);
    } catch (err) {
      /* main.js also reports the error with a toast */
      announce(`Failed to kill ${name}: ${errorText(err)}`, 'assertive');
    } finally {
      killBtn.disabled = false;
    }
  });

  function handleClosed() {
    dispose = null;
    setModelFormOpen(false);
    const name = currentName;
    currentName = null;
    postsSig = '';
    if (name && store.getState().selectedWorker === name) store.setState({ selectedWorker: null });
  }

  function open(memberName) {
    if (!memberName) return;
    const name = String(memberName);
    const switchingWhileOpen = dialogEl.open && name !== currentName;
    if (name !== currentName) {
      setModelFormOpen(false);
      postsSig = '';
    }
    currentName = name;
    render(store.getState());
    body.scrollTop = 0;
    if (!dispose || !dialogEl.open) {
      dispose = openAccessibleDialog(dialogEl, { onClose: handleClosed });
    } else if (switchingWhileOpen) {
      // Switching target while the dialog stays open (e.g. clicking another
      // @mention) must not leave focus on the now-hidden post link.
      title.focus({ preventScroll: true });
    }
  }

  function close() {
    if (dialogEl.open || dispose) closeAccessibleDialog(dialogEl);
  }

  function update(state = store.getState()) {
    if (!state || !currentName || !dialogEl.open) return;
    if (!form.hidden) {
      const cache = state.modelsCache;
      if (cache && Array.isArray(cache.models)) fillModelOptions(cache.models);
    }
    render(state);
  }

  function destroy() {
    if (dispose) dispose();
    dispose = null;
    currentName = null;
    dialogEl.replaceChildren();
  }

  return { open, close, update, destroy };
}
