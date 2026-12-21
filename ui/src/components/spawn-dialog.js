/**
 * Spawn dialog: add a worker or start a new swarm.
 *
 * Contract: ui/CONTRACT.md sections 2, 3 and 4.5.
 * Worker mode shows only Name and Brief. Other fields sit under "Options".
 * DOM is built with createElement and textContent only.
 */
import { openAccessibleDialog, closeAccessibleDialog } from '../utils/a11y.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const NAME_RE = /^[a-z0-9_-]+$/;
const MAX_COPIES = 8;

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

function closeIcon() {
  const svg = document.createElementNS(SVG_NS, 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 16 16', width: '16', height: '16', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.6', 'stroke-linecap': 'round', 'aria-hidden': 'true', focusable: 'false' })) {
    svg.setAttribute(k, v);
  }
  for (const d of ['M4 4l8 8', 'M12 4l-8 8']) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

function field(id, label, control, hint) {
  const children = [el('label', { class: 'ps-label', for: id, text: label }), control];
  if (hint) {
    control.setAttribute('aria-describedby', `${id}-hint`);
    children.push(el('p', { class: 'ps-hint', id: `${id}-hint`, text: hint }));
  }
  return el('div', { class: 'ps-field' }, children);
}

function errorText(err) {
  return (err && err.message) || String(err || '') || 'Something went wrong.';
}

export function mountSpawnDialog(dialogEl, { store, actions }) {
  let mode = 'worker';
  let dispose = null;
  let refs = {};
  let optionsSig = '';
  let modelsRequested = false;

  dialogEl.setAttribute('aria-labelledby', 'spawn-dialog-title');

  function fillModelOptions(list) {
    if (!refs.modelOptions) return;
    const models = Array.isArray(list) ? list.filter((v) => typeof v === 'string' && v) : [];
    const sig = models.join('\n');
    if (sig === optionsSig) return;
    optionsSig = sig;
    refs.modelOptions.replaceChildren(...models.map((value) => el('option', { value })));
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

  function workerFields(state) {
    const taken = new Set((state.members || []).filter((m) => m && m.status !== 'killed').map((m) => m.name));
    const name = el('input', { class: 'ps-input', id: 'spawn-name', name: 'name', required: true, maxlength: '40', autocomplete: 'off', spellcheck: 'false', autocapitalize: 'off', pattern: '[a-z0-9_\\-]+', placeholder: 'e.g. tests', autofocus: true });
    name.addEventListener('input', () => {
      const lower = name.value.toLowerCase().replace(/\s+/g, '-');
      if (lower !== name.value) {
        const pos = name.selectionStart;
        name.value = lower;
        if (pos !== null) name.setSelectionRange(pos, pos);
      }
      if (name.value && !NAME_RE.test(name.value)) name.setCustomValidity('Use only a-z, 0-9, - and _.');
      else if (taken.has(name.value)) name.setCustomValidity('A worker with this name already exists.');
      else name.setCustomValidity('');
    });

    const brief = el('textarea', { class: 'ps-textarea', id: 'spawn-brief', name: 'brief', required: true, rows: '5', placeholder: 'What should this worker do?' });
    brief.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        refs.form.requestSubmit();
      }
    });

    const defaultModel = state.swarm?.default_model;
    const model = el('input', { class: 'ps-input', id: 'spawn-model', name: 'model', list: 'spawn-model-options', autocomplete: 'off', spellcheck: 'false', placeholder: defaultModel ? `Default: ${defaultModel}` : 'Use pi default model' });
    const modelOptions = el('datalist', { id: 'spawn-model-options' });

    const workspace = el('select', { class: 'ps-select', id: 'spawn-workspace', name: 'workspace' }, [
      el('option', { value: 'inherit', text: 'inherit' }),
      el('option', { value: 'share', text: 'share' }),
      el('option', { value: 'branch', text: 'branch' }),
    ]);

    const forkNames = (state.members || []).filter((m) => m && m.status !== 'killed').map((m) => m.name);
    const fork = el('select', { class: 'ps-select', id: 'spawn-fork', name: 'fork' }, [
      el('option', { value: '', text: 'None' }),
      ...forkNames.map((n) => el('option', { value: n, text: n })),
    ]);

    const copies = el('input', { class: 'ps-input', id: 'spawn-copies', name: 'n', type: 'number', min: '1', max: String(MAX_COPIES), step: '1', value: '1', inputmode: 'numeric' });

    const enabledNodes = (state.nodes || []).filter((n) => n && n.enabled && n.max_workers > 0);
    let nodeSelect = null;
    const optionFields = [
      field('spawn-model', 'Model', model, 'Leave blank to use the default model, or enter provider/model.'),
      modelOptions,
      field('spawn-workspace', 'Workspace', workspace, 'inherit: same folder as parent. share: git worktree. branch: isolated git clone.'),
    ];
    if (enabledNodes.length > 0) {
      nodeSelect = el('select', { class: 'ps-select', id: 'spawn-node', name: 'node' }, [
        el('option', { value: '', text: 'Auto (cluster scheduler)' }),
        ...enabledNodes.map((n) => {
          const freeGb = Number.isFinite(n.mem_available_mb) && n.mem_available_mb > 0 ? `, ${(n.mem_available_mb / 1024).toFixed(1)}G free` : '';
          const off = n.status === 'offline' ? ', offline' : '';
          return el('option', { value: n.id, text: `${n.id} (${n.active_workers}/${n.max_workers}${freeGb}${off})` });
        }),
      ]);
      optionFields.push(field('spawn-node', 'Node', nodeSelect, 'Choose a target machine or leave on Auto to balance load.'));
    }
    optionFields.push(
      field('spawn-fork', 'Fork from', fork, 'Start from the context of this worker.'),
      field('spawn-copies', 'Copies', copies, `Start up to ${MAX_COPIES} workers with the same brief.`),
    );

    const advanced = el('details', { class: 'ps-advanced-details' }, [
      el('summary', { text: 'Options' }),
      el('div', { class: 'ps-advanced-body' }, optionFields),
    ]);
    advanced.addEventListener('toggle', () => {
      if (advanced.open) ensureModels();
    });

    refs = { ...refs, name, brief, model, modelOptions, workspace, node: nodeSelect, fork, copies };
    return [
      field('spawn-name', 'Name', name, 'Lowercase letters, digits, - and _.'),
      field('spawn-brief', 'Brief', brief),
      advanced,
    ];
  }

  function swarmFields() {
    const title = el('input', { class: 'ps-input', id: 'spawn-title', name: 'title', required: true, maxlength: '120', autocomplete: 'off', placeholder: 'e.g. Checkout refactor', autofocus: true });
    const repo = el('input', { class: 'ps-input', id: 'spawn-repo', name: 'repo_root', autocomplete: 'off', spellcheck: 'false', placeholder: 'Optional' });
    refs = { ...refs, title, repo };
    return [
      field('spawn-title', 'Title', title),
      field('spawn-repo', 'Repository path', repo, 'Leave empty to use the current folder.'),
    ];
  }

  function build(state) {
    refs = {};
    optionsSig = '';
    const isWorker = mode === 'worker';
    const submitLabel = isWorker ? 'Add worker' : 'Create swarm';

    const closeBtn = el('button', { type: 'button', class: 'ps-icon-btn', 'aria-label': 'Close', title: 'Close' }, [closeIcon()]);
    closeBtn.addEventListener('click', () => close());
    const cancelBtn = el('button', { type: 'button', class: 'ps-btn ps-btn--ghost', text: 'Cancel' });
    cancelBtn.addEventListener('click', () => close());
    const submitBtn = el('button', { type: 'submit', class: 'ps-btn ps-btn--primary', text: submitLabel });
    const error = el('p', { class: 'ps-hint ps-form-error', role: 'alert', hidden: true });

    const form = el('form', { class: 'ps-spawn-form', 'data-mode': mode }, [
      el('header', { class: 'ps-dialog-head' }, [
        el('h2', { id: 'spawn-dialog-title', class: 'ps-dialog-title', text: isWorker ? 'Add worker' : 'New swarm' }),
        closeBtn,
      ]),
      el('div', { class: 'ps-dialog-body' }, isWorker ? workerFields(state) : swarmFields()),
      el('footer', { class: 'ps-dialog-foot' }, [error, el('span', { class: 'ps-spacer', 'aria-hidden': 'true' }), cancelBtn, submitBtn]),
    ]);
    refs = { ...refs, form, submitBtn, error, submitLabel };
    form.addEventListener('submit', onSubmit);
    dialogEl.replaceChildren(form);
  }

  function collectWorker() {
    const params = { name: refs.name.value.trim(), brief: refs.brief.value.trim() };
    const model = refs.model.value.trim();
    if (model) params.model = model;
    if (refs.workspace.value && refs.workspace.value !== 'inherit') params.workspace = refs.workspace.value;
    if (refs.node && refs.node.value) params.node = refs.node.value;
    if (refs.fork.value) params.fork = refs.fork.value;
    const n = Number.parseInt(refs.copies.value, 10);
    if (Number.isFinite(n) && n > 1) params.n = Math.min(n, MAX_COPIES);
    return params;
  }

  function collectSwarm() {
    const params = { title: refs.title.value.trim() };
    const repo = refs.repo.value.trim();
    if (repo) params.repo_root = repo;
    return params;
  }

  async function onSubmit(event) {
    event.preventDefault();
    const { form, submitBtn, error, submitLabel } = refs;
    if (!form || form.getAttribute('aria-busy') === 'true') return;
    if (mode === 'worker' && (!refs.brief.value.trim() || !NAME_RE.test(refs.name.value.trim()))) {
      form.reportValidity();
      return;
    }
    if (mode === 'swarm' && !refs.title.value.trim()) {
      refs.title.focus();
      return;
    }
    error.hidden = true;
    form.setAttribute('aria-busy', 'true');
    submitBtn.disabled = true;
    submitBtn.textContent = mode === 'worker' ? 'Adding...' : 'Creating...';
    try {
      if (mode === 'worker') await actions.addWorker(collectWorker());
      else await actions.createSwarm(collectSwarm());
      if (refs.form === form) close();
    } catch (err) {
      error.textContent = errorText(err);
      error.hidden = false;
    } finally {
      form.removeAttribute('aria-busy');
      submitBtn.disabled = false;
      submitBtn.textContent = submitLabel;
    }
  }

  function open(nextMode = 'worker') {
    mode = nextMode === 'swarm' ? 'swarm' : 'worker';
    if (dispose) closeAccessibleDialog(dialogEl);
    build(store.getState());
    dispose = openAccessibleDialog(dialogEl, {
      onClose: () => {
        dispose = null;
      },
    });
  }

  function close() {
    if (dialogEl.open || dispose) closeAccessibleDialog(dialogEl);
  }

  function update(state = store.getState()) {
    if (!state || !dialogEl.open || mode !== 'worker') return;
    const cache = state.modelsCache;
    if (cache && Array.isArray(cache.models)) fillModelOptions(cache.models);
  }

  function destroy() {
    if (dispose) dispose();
    dispose = null;
    refs = {};
    dialogEl.replaceChildren();
  }

  return { open, close, update, destroy };
}
