// Local Changes webview: changes tree + commit form on the left, diff preview on the right.
import '@vscode/codicons/dist/codicon.css';
import './style.css';
import type { Extension } from '@codemirror/state';
import type { DiffMessage, FileEntry, FromWebview, IconRef, StateMessage, SyntaxPalette, ToWebview } from '../src/shared/protocol';
import { DiffViewer, type DiffMode } from './diff';
import { buildHighlight } from './highlight';
import { languageFor } from './languages';
import { ancestorKeys, basename, buildRows, dirname, fileKey, filesInOrder, type Row } from './tree';

const vscode = acquireVsCodeApi();
const post = (m: FromWebview) => vscode.postMessage(m);

interface Persisted {
  leftWidth: number;
  mode: DiffMode;
  collapse: boolean;
  groupByDir: boolean;
  showDiff: boolean;
  message: string;
  amend: boolean;
  /** Explicit include/exclude choices; files without an entry use the default (Changes included). */
  toggles: Record<string, boolean>;
  collapsed: string[];
  selected?: string;
}

const ui: Persisted = {
  leftWidth: 420,
  mode: 'unified',
  collapse: true,
  groupByDir: false,
  showDiff: true,
  message: '',
  amend: false,
  toggles: {},
  collapsed: [],
  ...(vscode.getState<Persisted>() ?? {}),
};

let saveTimer: number | undefined;
function persist(): void {
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => vscode.setState(ui), 150);
}

let state: StateMessage | null = null;
let rows: Row[] = [];
let palette: SyntaxPalette = {};
let highlight: Extension = buildHighlight({}, isDark());
let busy = false;
let requestSeq = 0;
let diffTimer: number | undefined;
let amendFilledWith: string | null = null;
let statusTimer: number | undefined;

/** What is currently requested/shown in the diff pane. */
let diff: { path: string; requestId: number; version?: string; renderKey?: string; msg?: DiffMessage } | null = null;

// ---------------------------------------------------------------- layout

const icon = (name: string) => `<span class="codicon codicon-${name}"></span>`;
const tb = (id: string, codicon: string, title: string) =>
  `<button class="tb" id="${id}" title="${attr(title)}" aria-label="${attr(title)}">${icon(codicon)}</button>`;

document.getElementById('app')!.innerHTML = `
<div class="layout" id="layout">
  <div class="left">
    <div class="vtoolbar">
      ${tb('tbRefresh', 'refresh', 'Refresh')}
      ${tb('tbCommit', 'git-commit', 'Commit… (focus commit message)')}
      ${tb('tbRollback', 'discard', 'Rollback… (⌥⌘Z)')}
      <div class="vsep"></div>
      ${tb('tbDiff', 'diff', 'Show Diff Preview')}
      ${tb('tbGroup', 'list-tree', 'Group by Directory')}
      <div class="vsep"></div>
      ${tb('tbExpand', 'expand-all', 'Expand All')}
      ${tb('tbCollapse', 'collapse-all', 'Collapse All')}
    </div>
    <div class="changes">
      <div class="repo-bar" id="repoBar" hidden><span class="codicon codicon-repo"></span><select id="repo"></select></div>
      <div class="tree" id="tree" tabindex="0" role="tree" data-vscode-context='{"preventDefaultContextMenuItems":true}'></div>
      <div class="commit">
        <div class="commit-options">
          <label class="opt" id="amendLabel" title="Amend the last commit"><span class="check" id="amendCheck"></span>Amend</label>
          <span class="spacer"></span>
          <span class="branch" id="branch"></span>
        </div>
        <textarea id="message" placeholder="Commit Message" spellcheck="true"></textarea>
        <div class="commit-buttons">
          <button class="btn primary" id="commitBtn" title="Commit (⌘⏎)">Commit</button>
          <button class="btn secondary" id="commitPushBtn" title="Commit and Push (⌥⌘K)">Commit and Push…</button>
          <span class="commit-status" id="commitStatus"></span>
        </div>
      </div>
    </div>
  </div>
  <div class="splitter" id="splitter"></div>
  <div class="right">
    <div class="diff-toolbar">
      ${tb('dPrev', 'arrow-up', 'Previous Difference (⇧F7)')}
      ${tb('dNext', 'arrow-down', 'Next Difference (F7)')}
      ${tb('dEdit', 'edit', 'Jump to Source (F4)')}
      <div class="hsep"></div>
      ${tb('dPrevFile', 'arrow-left', 'Previous File')}
      <span class="file-pos" id="filePos"></span>
      ${tb('dNextFile', 'arrow-right', 'Next File')}
      <div class="hsep"></div>
      ${tb('dCollapse', 'fold', 'Collapse Unchanged Fragments')}
      <span class="spacer"></span>
      <span class="diff-count" id="diffCount"></span>
      <span class="seg">
        ${tb('dSplit', 'split-horizontal', 'Side-by-side viewer')}
        ${tb('dUnified', 'screen-normal', 'Unified viewer')}
      </span>
    </div>
    <div class="diff-header" id="diffHeader"></div>
    <div class="diff-body">
      <div class="diff-host" id="diffHost"></div>
      <div class="diff-empty" id="diffEmpty"></div>
    </div>
  </div>
</div>
<style id="iconCss"></style>`;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const treeEl = $('tree');
const messageEl = $<HTMLTextAreaElement>('message');
const viewer = new DiffViewer($('diffHost'));

messageEl.value = ui.message;

// ---------------------------------------------------------------- helpers

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
function attr(s: string): string {
  return esc(s);
}
function isDark(): boolean {
  const c = document.body.classList;
  return c.contains('vscode-dark') || (c.contains('vscode-high-contrast') && !c.contains('vscode-high-contrast-light'));
}
function included(f: FileEntry): boolean {
  return ui.toggles[f.path] ?? f.group === 'changes';
}
function checkState(files: FileEntry[]): 'on' | 'off' | 'mixed' {
  let on = 0;
  for (const f of files) if (included(f)) on++;
  return on === 0 ? 'off' : on === files.length ? 'on' : 'mixed';
}
function iconHtml(ref: IconRef | undefined, fallback: string): string {
  if (!ref) return `<span class="icon codicon codicon-${fallback}"></span>`;
  if ('src' in ref) return `<img class="icon" src="${attr(ref.src)}" alt="">`;
  return `<span class="icon font-icon ${attr(ref.cls)}"></span>`;
}
function selectedRow(): Row | undefined {
  return rows.find((r) => r.key === ui.selected);
}
function filesOf(row: Row | undefined): FileEntry[] {
  if (!row) return [];
  return row.kind === 'file' ? [row.file] : row.files;
}
function setStatus(text: string, isError = false): void {
  const el = $('commitStatus');
  el.textContent = text;
  el.classList.toggle('error', isError);
  clearTimeout(statusTimer);
  if (text && !busy) statusTimer = window.setTimeout(() => setStatus(''), 6000);
}

// ---------------------------------------------------------------- tree

function rowHtml(r: Row): string {
  const sel = r.key === ui.selected ? ' selected' : '';
  if (r.kind === 'file') {
    const f = r.file;
    const dir = dirname(f.path);
    let hint = ui.groupByDir ? '' : dir;
    if (f.kind === 'renamed' && f.origPath) hint += `${hint ? '  ' : ''}moved from ${f.origPath}`;
    const ctx = JSON.stringify({ webviewSection: 'file', path: f.path, preventDefaultContextMenuItems: true });
    return `<div class="row file kind-${f.kind}${sel}" data-key="${attr(r.key)}" style="--depth:${r.depth}" data-vscode-context="${attr(ctx)}" role="treeitem">`
      + `<span class="twisty"></span><span class="check ${included(f) ? 'on' : 'off'}" data-action="toggle"></span>`
      + `${iconHtml(f.icon, 'file')}<span class="name">${esc(basename(f.path))}</span><span class="hint">${esc(hint)}</span></div>`;
  }
  const count = `${r.files.length} file${r.files.length === 1 ? '' : 's'}`;
  const folder = r.kind === 'dir'
    ? iconHtml(r.expanded ? state?.folderOpenIcon ?? state?.folderIcon : state?.folderIcon, r.expanded ? 'folder-opened' : 'folder')
    : '';
  const ctx = JSON.stringify({ webviewSection: 'node', group: r.group, dir: r.kind === 'dir' ? r.dir : '', preventDefaultContextMenuItems: true });
  return `<div class="row ${r.kind}${sel}" data-key="${attr(r.key)}" style="--depth:${r.depth}" data-vscode-context="${attr(ctx)}" role="treeitem" aria-expanded="${r.expanded}">`
    + `<span class="twisty codicon codicon-chevron-${r.expanded ? 'down' : 'right'}" data-action="twisty"></span>`
    + `<span class="check ${checkState(r.files)}" data-action="toggle"></span>${folder}`
    + `<span class="name">${esc(r.label)}</span><span class="hint">${count}</span></div>`;
}

function renderTree(): void {
  if (!state) return;
  if (state.error) {
    rows = [];
    treeEl.innerHTML = `<div class="placeholder error">${esc(state.error)}</div>`;
    return;
  }
  if (!state.root) {
    rows = [];
    treeEl.innerHTML = '<div class="placeholder">No Git repository in this workspace</div>';
    return;
  }
  rows = buildRows(state.files, ui.groupByDir, new Set(ui.collapsed));
  if (!rows.length) {
    treeEl.innerHTML = '<div class="placeholder">No local changes</div>';
    return;
  }
  if (!selectedRow()) ui.selected = rows.find((r) => r.kind === 'file')?.key ?? rows[0].key;
  const more = state.truncated ? `<div class="placeholder small">…and ${state.truncated} more unversioned files</div>` : '';
  treeEl.innerHTML = rows.map(rowHtml).join('') + more;
}

function updateSelectionDom(): void {
  treeEl.querySelectorAll('.row.selected').forEach((el) => el.classList.remove('selected'));
  const el = ui.selected ? treeEl.querySelector<HTMLElement>(`.row[data-key="${CSS.escape(ui.selected)}"]`) : null;
  el?.classList.add('selected');
  el?.scrollIntoView({ block: 'nearest' });
}

function select(key: string): void {
  ui.selected = key;
  persist();
  updateSelectionDom();
  const row = selectedRow();
  if (row?.kind === 'file') requestDiff(row.file.path);
  else showDiffEmpty('Select a file to view changes');
}

function toggleExpanded(row: Row, expand?: boolean): void {
  if (row.kind === 'file') return;
  const set = new Set(ui.collapsed);
  const willExpand = expand ?? !row.expanded;
  if (willExpand) set.delete(row.key);
  else set.add(row.key);
  ui.collapsed = [...set];
  persist();
  renderTree();
}

function toggleInclusion(row: Row): void {
  const files = filesOf(row);
  const turnOn = row.kind === 'file' ? !included(row.file) : checkState(files) !== 'on';
  for (const f of files) ui.toggles[f.path] = turnOn;
  persist();
  renderTree();
}

function moveSelection(delta: number): void {
  if (!rows.length) return;
  const i = rows.findIndex((r) => r.key === ui.selected);
  const next = Math.max(0, Math.min(rows.length - 1, (i < 0 ? 0 : i) + delta));
  select(rows[next].key);
}

function openSelected(): void {
  const row = selectedRow();
  if (row?.kind === 'file') post({ type: 'open', path: row.file.path });
  else if (row) toggleExpanded(row);
}

function rollbackSelected(): void {
  const files = filesOf(selectedRow());
  if (files.length) post({ type: 'rollback', paths: files.map((f) => f.path) });
}

treeEl.addEventListener('click', (e) => {
  const target = e.target as HTMLElement;
  const rowEl = target.closest<HTMLElement>('.row');
  const row = rowEl ? rows.find((r) => r.key === rowEl.dataset.key) : undefined;
  if (!row) return;
  const action = target.closest('[data-action]')?.getAttribute('data-action');
  if (action === 'toggle') toggleInclusion(row);
  else if (action === 'twisty') toggleExpanded(row);
  else select(row.key);
});

treeEl.addEventListener('dblclick', (e) => {
  const target = e.target as HTMLElement;
  if (target.closest('[data-action]')) return;
  const rowEl = target.closest<HTMLElement>('.row');
  if (!rowEl) return;
  select(rowEl.dataset.key!);
  openSelected();
});

treeEl.addEventListener('contextmenu', (e) => {
  const rowEl = (e.target as HTMLElement).closest<HTMLElement>('.row');
  if (rowEl && rowEl.dataset.key !== ui.selected) select(rowEl.dataset.key!);
});

treeEl.addEventListener('keydown', (e) => {
  const row = selectedRow();
  let handled = true;
  if ((e.metaKey || e.ctrlKey) && e.altKey && e.code === 'KeyZ') rollbackSelected();
  else if (e.key === 'ArrowDown') moveSelection(1);
  else if (e.key === 'ArrowUp') moveSelection(-1);
  else if (e.key === 'PageDown') moveSelection(10);
  else if (e.key === 'PageUp') moveSelection(-10);
  else if (e.key === 'Home') moveSelection(-rows.length);
  else if (e.key === 'End') moveSelection(rows.length);
  else if (e.key === 'ArrowRight') {
    if (row && row.kind !== 'file' && !row.expanded) toggleExpanded(row, true);
    else moveSelection(1);
  } else if (e.key === 'ArrowLeft') {
    if (row && row.kind !== 'file' && row.expanded) toggleExpanded(row, false);
    else if (row) {
      const i = rows.indexOf(row);
      for (let j = i - 1; j >= 0; j--) if (rows[j].depth < row.depth) { select(rows[j].key); break; }
    }
  } else if (e.key === ' ') {
    if (row) toggleInclusion(row);
  } else if (e.key === 'Enter' || e.key === 'F4') openSelected();
  else handled = false;
  if (handled) e.preventDefault();
});

// ---------------------------------------------------------------- diff

function requestDiff(path: string): void {
  if (!ui.showDiff) return;
  if (diff?.path !== path) diff = { path, requestId: 0 };
  clearTimeout(diffTimer);
  diffTimer = window.setTimeout(() => {
    const requestId = ++requestSeq;
    if (diff && diff.path === path) diff.requestId = requestId;
    post({ type: 'requestDiff', requestId, path });
  }, 30);
}

function showDiffEmpty(text: string): void {
  viewer.destroy();
  diff = null;
  $('diffEmpty').textContent = text;
  $('diffEmpty').hidden = false;
  $('diffHeader').innerHTML = '';
  $('diffCount').textContent = '';
  updateFilePos();
}

function onDiff(m: DiffMessage): void {
  if (!diff || m.path !== diff.path || m.requestId < diff.requestId) return;
  const renderKey = `${m.version}|${ui.mode}|${ui.collapse}`;
  const samePath = diff.msg?.path === m.path;
  diff.msg = m;
  diff.version = m.version;
  if (diff.renderKey === renderKey) return;
  diff.renderKey = renderKey;
  renderDiff(m, samePath);
}

function renderDiff(m: DiffMessage, keepScroll: boolean): void {
  const header = $('diffHeader');
  header.className = `diff-header ${ui.mode}`;
  header.innerHTML = ui.mode === 'split'
    ? `<div class="side">${esc(m.origLabel)}</div><div class="side">${esc(m.modLabel)}</div>`
    : `<div class="line">${esc(m.origLabel)}</div><div class="line">${esc(m.modLabel)}</div>`;
  updateFilePos();

  if (m.status !== 'text') {
    viewer.destroy();
    $('diffCount').textContent = '';
    $('diffEmpty').hidden = false;
    $('diffEmpty').textContent =
      m.status === 'binary' ? 'Binary files differ'
        : m.status === 'tooLarge' ? 'File is too large to show the difference'
          : m.message ?? 'Cannot show the difference';
    return;
  }
  $('diffEmpty').hidden = true;
  const count = viewer.render({
    original: m.original,
    modified: m.modified,
    mode: ui.mode,
    collapse: ui.collapse,
    language: languageFor(m.path),
    highlight,
    dark: isDark(),
    scrollTop: keepScroll ? viewer.scrollTop : 0,
  });
  $('diffCount').textContent = count === 0 ? 'No differences' : `${count} difference${count === 1 ? '' : 's'}`;
}

function rerenderDiff(): void {
  if (diff?.msg) {
    diff.renderKey = `${diff.msg.version}|${ui.mode}|${ui.collapse}`;
    renderDiff(diff.msg, true);
  }
}

function updateFilePos(): void {
  const all = state ? filesInOrder(state.files, ui.groupByDir) : [];
  const i = diff ? all.findIndex((f) => f.path === diff!.path) : -1;
  $('filePos').textContent = i >= 0 ? `${i + 1}/${all.length} files` : all.length ? `${all.length} files` : '';
}

function gotoFile(delta: number): void {
  if (!state) return;
  const all = filesInOrder(state.files, ui.groupByDir);
  if (!all.length) return;
  const i = diff ? all.findIndex((f) => f.path === diff!.path) : -1;
  const next = all[(i + delta + all.length) % all.length];
  const collapsed = new Set(ui.collapsed);
  for (const k of ancestorKeys(next, ui.groupByDir)) collapsed.delete(k);
  ui.collapsed = [...collapsed];
  renderTree();
  select(fileKey(next.path));
}

// ---------------------------------------------------------------- commit

function doCommit(push: boolean): void {
  if (busy || !state) return;
  const message = messageEl.value;
  const paths = state.files.filter(included).map((f) => f.path);
  if (!message.trim()) {
    setStatus('Specify commit message', true);
    messageEl.focus();
    return;
  }
  if (!paths.length && !ui.amend) {
    setStatus('Select files to commit', true);
    return;
  }
  post({ type: 'commit', message, amend: ui.amend, paths, push });
}

function renderAmend(): void {
  $('amendCheck').className = `check ${ui.amend ? 'on' : 'off'}`;
}

$('amendLabel').addEventListener('click', () => {
  ui.amend = !ui.amend;
  renderAmend();
  persist();
  if (ui.amend) {
    post({ type: 'amendToggled', amend: true, currentMessage: messageEl.value });
  } else if (amendFilledWith !== null && messageEl.value === amendFilledWith) {
    messageEl.value = '';
    ui.message = '';
    amendFilledWith = null;
  }
});

messageEl.addEventListener('input', () => {
  ui.message = messageEl.value;
  persist();
});
messageEl.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
    e.preventDefault();
    doCommit(false);
  }
});
$('commitBtn').addEventListener('click', () => doCommit(false));
$('commitPushBtn').addEventListener('click', () => doCommit(true));

// ---------------------------------------------------------------- toolbars

function applyLayout(): void {
  document.documentElement.style.setProperty('--left-width', `${ui.leftWidth}px`);
  $('layout').classList.toggle('no-diff', !ui.showDiff);
  $('tbDiff').classList.toggle('on', ui.showDiff);
  $('tbGroup').classList.toggle('on', ui.groupByDir);
  $('dCollapse').classList.toggle('on', ui.collapse);
  $('dSplit').classList.toggle('on', ui.mode === 'split');
  $('dUnified').classList.toggle('on', ui.mode === 'unified');
}

$('tbRefresh').addEventListener('click', () => post({ type: 'refresh' }));
$('tbCommit').addEventListener('click', () => messageEl.focus());
$('tbRollback').addEventListener('click', rollbackSelected);
$('tbDiff').addEventListener('click', () => {
  ui.showDiff = !ui.showDiff;
  persist();
  applyLayout();
  const row = selectedRow();
  if (ui.showDiff && row?.kind === 'file') requestDiff(row.file.path);
});
$('tbGroup').addEventListener('click', () => {
  ui.groupByDir = !ui.groupByDir;
  persist();
  applyLayout();
  renderTree();
  updateFilePos();
});
$('tbExpand').addEventListener('click', () => {
  ui.collapsed = [];
  persist();
  renderTree();
});
$('tbCollapse').addEventListener('click', () => {
  ui.collapsed = buildRows(state?.files ?? [], ui.groupByDir, new Set(), true).filter((r) => r.kind !== 'file').map((r) => r.key);
  const sel = selectedRow();
  if (sel?.kind === 'file') ui.selected = `g:${sel.file.group}`;
  persist();
  renderTree();
});

$('dPrev').addEventListener('click', () => viewer.prev());
$('dNext').addEventListener('click', () => viewer.next());
$('dEdit').addEventListener('click', () => diff && post({ type: 'open', path: diff.path }));
$('dPrevFile').addEventListener('click', () => gotoFile(-1));
$('dNextFile').addEventListener('click', () => gotoFile(1));
$('dCollapse').addEventListener('click', () => {
  ui.collapse = !ui.collapse;
  persist();
  applyLayout();
  rerenderDiff();
});
for (const [id, mode] of [['dSplit', 'split'], ['dUnified', 'unified']] as const) {
  $(id).addEventListener('click', () => {
    if (ui.mode === mode) return;
    ui.mode = mode;
    persist();
    applyLayout();
    rerenderDiff();
  });
}

$<HTMLSelectElement>('repo').addEventListener('change', (e) => {
  post({ type: 'selectRepo', root: (e.target as HTMLSelectElement).value });
});

// Splitter between the changes list and the diff.
const splitter = $('splitter');
splitter.addEventListener('pointerdown', (e) => {
  splitter.setPointerCapture(e.pointerId);
  const startX = e.clientX;
  const startWidth = ui.leftWidth;
  const move = (ev: PointerEvent) => {
    ui.leftWidth = Math.max(240, Math.min(window.innerWidth - 260, startWidth + ev.clientX - startX));
    applyLayout();
  };
  const up = () => {
    splitter.removeEventListener('pointermove', move);
    splitter.removeEventListener('pointerup', up);
    persist();
  };
  splitter.addEventListener('pointermove', move);
  splitter.addEventListener('pointerup', up);
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'F7') {
    e.preventDefault();
    if (e.shiftKey) viewer.prev();
    else viewer.next();
  } else if ((e.metaKey || e.ctrlKey) && e.altKey && e.code === 'KeyK') {
    e.preventDefault();
    doCommit(true);
  } else if (e.key === 'F4' && document.activeElement !== treeEl && diff) {
    e.preventDefault();
    post({ type: 'open', path: diff.path });
  }
});

// Theme switches (light/dark) change body classes; rebuild colors.
new MutationObserver(() => {
  highlight = buildHighlight(palette, isDark());
  rerenderDiff();
}).observe(document.body, { attributes: true, attributeFilter: ['class'] });

// ---------------------------------------------------------------- messages

function onState(m: StateMessage): void {
  state = m;
  $('iconCss').textContent = m.iconCss;

  // Forget include/exclude choices for files that are no longer changed.
  const present = new Set(m.files.map((f) => f.path));
  for (const p of Object.keys(ui.toggles)) if (!present.has(p)) delete ui.toggles[p];

  const repoBar = $('repoBar');
  repoBar.hidden = m.repos.length < 2;
  $<HTMLSelectElement>('repo').innerHTML = m.repos
    .map((r) => `<option value="${attr(r.root)}"${r.root === m.root ? ' selected' : ''}>${esc(r.name)}</option>`).join('');
  $('branch').innerHTML = m.root
    ? `${icon('git-branch')}<span>${esc(m.branch ?? (m.headShort ? `detached at ${m.headShort}` : 'no commits yet'))}</span>${m.merging ? '<span class="merging">merging</span>' : ''}`
    : '';

  renderTree();
  persist();
  const row = selectedRow();
  if (row?.kind === 'file') requestDiff(row.file.path);
  else if (!rows.length) showDiffEmpty(m.root && !m.error ? 'No local changes' : '');
  else if (!diff) showDiffEmpty('Select a file to view changes');
  updateFilePos();
}

window.addEventListener('message', (e: MessageEvent<ToWebview>) => {
  const m = e.data;
  switch (m.type) {
    case 'state':
      onState(m);
      break;
    case 'diff':
      onDiff(m);
      break;
    case 'palette':
      palette = m.palette;
      highlight = buildHighlight(palette, isDark());
      rerenderDiff();
      break;
    case 'busy':
      busy = m.busy;
      document.body.classList.toggle('busy', busy);
      ($('commitBtn') as HTMLButtonElement).disabled = busy;
      ($('commitPushBtn') as HTMLButtonElement).disabled = busy;
      setStatus(busy ? m.label ?? '' : '');
      break;
    case 'committed':
      messageEl.value = '';
      ui.message = '';
      ui.amend = false;
      ui.toggles = {};
      amendFilledWith = null;
      renderAmend();
      persist();
      break;
    case 'amendMessage':
      if (ui.amend && !messageEl.value.trim()) {
        messageEl.value = m.message;
        ui.message = m.message;
        amendFilledWith = m.message;
        persist();
      }
      break;
    case 'focusMessage':
      messageEl.focus();
      break;
    case 'error':
      setStatus(m.message, true);
      break;
  }
});

applyLayout();
renderAmend();
showDiffEmpty('');
post({ type: 'ready' });
