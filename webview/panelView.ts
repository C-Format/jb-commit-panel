// Local Changes panel: changes tree on the left, diff preview on the right. By default commits go
// through the Commit Changes dialog; with jbCommitPanel.nonModalCommit the tree gets checkboxes and
// the commit form sits under it.
import type { DiffMode, FileEntry, LogFilter, StateMessage, SyntaxPalette, ToWebview } from '../src/shared/protocol';
import { ChangesTree } from './changesTree';
import { DiffPane } from './diffPane';
import { $, attr, dragHandle, esc, icon, post, primaryMod, tb, vscodeApi } from './dom';
import { defaultHistoryUi, type HistoryUiState, historyTitle, HistoryView } from './historyView';
import { defaultLogUi, type LogUiState, LogView } from './logView';
import { MessageHints } from './messageHints';
import { defaultStashUi, type StashUiState, StashView } from './stashView';
import type { Row } from './tree';

type Tab = 'changes' | 'stash' | 'log' | 'history';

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
  /** Local Changes or Log, like the tabs of the JetBrains Git tool window. */
  tab: Tab;
  log: LogUiState;
  stash: StashUiState;
  /** The History tab (Show History); open while it has a target. */
  history: HistoryUiState;
}

export function startPanel(): void {
  const saved = vscodeApi.getState<Partial<Persisted>>() ?? {};
  const logDefaults = defaultLogUi();
  // Before 0.24 the Branch and User filters had one value each.
  const oldFilter = saved.log?.filter as (LogFilter & { branch?: string; user?: string }) | undefined;
  if (oldFilter?.branch && !oldFilter.branches) oldFilter.branches = [oldFilter.branch];
  if (oldFilter?.user && !oldFilter.users) oldFilter.users = [oldFilter.user];
  delete oldFilter?.branch;
  delete oldFilter?.user;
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
    ...saved,
    tab: saved.tab === 'log' || saved.tab === 'stash' || (saved.tab === 'history' && saved.history?.target) ? saved.tab : 'changes',
    stash: { ...defaultStashUi(), ...saved.stash },
    history: { ...defaultHistoryUi(), ...saved.history },
    log: { ...logDefaults, ...saved.log, filter: { ...logDefaults.filter, ...saved.log?.filter } },
  };

  let saveTimer: number | undefined;
  const persist = () => {
    clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => vscodeApi.setState(ui), 150);
  };

  /** Commit form and checkboxes in the panel (JetBrains' "Use non-modal commit interface"). */
  let nonModal = document.body.hasAttribute('data-non-modal');
  let state: StateMessage | null = null;
  let busy = false;
  let amendFilledWith: string | null = null;
  let statusTimer: number | undefined;
  /** Non-modal "Commit File…" that came before the first state. */
  let pendingInclude: string[] | null = null;

  document.getElementById('app')!.innerHTML = `
<div class="panel-root">
<div class="tabs" role="tablist">
  <button class="tab" id="tabChanges" data-tab="changes" role="tab">Local Changes</button>
  <button class="tab" id="tabStash" data-tab="stash" role="tab">Stash</button>
  <button class="tab" id="tabLog" data-tab="log" role="tab">Log</button>
  <button class="tab" id="tabHistory" data-tab="history" role="tab" hidden><span id="tabHistoryLabel"></span><span class="tab-close codicon codicon-close" id="tabHistoryClose" title="Close"></span></button>
</div>
<div class="tab-body">
<div class="layout" id="layout">
  <div class="left">
    <div class="vtoolbar">
      ${tb('tbRefresh', 'refresh', 'Refresh')}
      ${tb('tbCommit', 'git-commit', 'Commit… (⌘K)')}
      ${tb('tbRollback', 'discard', 'Rollback… (⌥⌘Z)')}
      ${tb('tbStash', 'git-stash', 'Stash Changes…')}
      <div class="vsep"></div>
      ${tb('tbDiff', 'diff', 'Show Diff Preview')}
      ${tb('tbGroup', 'list-tree', 'Group by Directory')}
      <div class="vsep"></div>
      ${tb('tbExpand', 'expand-all', 'Expand All')}
      ${tb('tbCollapse', 'collapse-all', 'Collapse All')}
    </div>
    <div class="changes">
      <div class="repo-bar" id="repoBar" hidden><span class="codicon codicon-repo"></span><select id="repo"></select></div>
      <div class="op-bar" id="opBar" hidden>
        <span class="codicon codicon-warning op-icon"></span><span class="op-text" id="opText"></span>
        <span class="op-buttons">
          <button class="btn primary" data-op="resolve" title="Resolve Conflicts…: Accept Yours, Accept Theirs or Merge…">Resolve…</button>
          <button class="btn primary" data-op="continue" title="Continue (resolved conflicts are marked resolved)">Continue</button>
          <button class="btn secondary" data-op="skip" title="Skip Commit: leave out the commit the rebase stopped at">Skip</button>
          <button class="btn secondary" data-op="abort" title="Abort: back to where it was before">Abort</button>
        </span>
      </div>
      <div class="tree" id="tree" tabindex="0" role="tree" data-vscode-context='{"webviewSection":"tree","preventDefaultContextMenuItems":true}'></div>
      <div class="commit" id="commitForm"${nonModal ? '' : ' hidden'}>
        <div class="commit-options">
          <label class="opt" id="amendLabel" title="Amend the last commit"><span class="check" id="amendCheck"></span>Amend</label>
          ${tb('commitOptions', 'settings-gear', 'Commit Checks…')}
          <span class="spacer"></span>
          <span class="branch" id="branch"></span>
        </div>
        <textarea id="message" class="message" placeholder="Commit Message" spellcheck="true"></textarea>
        <div class="commit-buttons">
          <button class="btn primary" id="commitBtn" title="Commit (⌘⏎)">Commit</button>
          <button class="btn secondary" id="commitPushBtn" title="Commit and Push (⌥⌘K)">Commit and Push…</button>
          <span class="commit-status" id="commitStatus"></span>
        </div>
      </div>
    </div>
  </div>
  <div class="splitter" id="splitter"></div>
  <div class="right"><div id="diffPane"></div></div>
</div>
<div class="log-host" id="stashHost" hidden></div>
<div class="log-host" id="logHost" hidden></div>
<div class="log-host" id="historyHost" hidden></div>
</div>
</div>
<style id="iconCss"></style>`;

  const messageEl = $<HTMLTextAreaElement>('message');
  messageEl.value = ui.message;
  new MessageHints(messageEl);
  $('commitOptions').addEventListener('click', () => post({ type: 'commitOptions' }));

  const included = (f: FileEntry) => ui.toggles[f.path] ?? f.group === 'changes';

  const tree = new ChangesTree($('tree'), {
    ui,
    persist,
    checkboxes: () => nonModal,
    isIncluded: included,
    setIncluded: (files, on) => {
      for (const f of files) ui.toggles[f.path] = on;
      persist();
    },
    onSelect: (row) => showRow(row),
    onOpen: (f) => post({ type: 'open', path: f.path }),
    onRollback: (files) => post({ type: 'rollback', paths: files.map((f) => f.path) }),
    onAddToVcs: (files) => post({ type: 'addToVcs', paths: files.map((f) => f.path) }),
    onDelete: (files) => post({ type: 'deleteFiles', paths: files.map((f) => f.path) }),
    onResolve: () => post({ type: 'resolveConflicts' }),
  });

  const diff = new DiffPane($('diffPane'), {
    prefs: ui,
    persist,
    enabled: () => ui.showDiff,
    files: () => tree.allFiles(),
    gotoFile: (f) => tree.reveal(f),
  });

  // ---------------------------------------------------------------- helpers

  function showRow(row: Row | undefined): void {
    if (row?.kind === 'file') diff.request(row.file.path);
    else diff.showEmpty('Select a file to view changes');
  }

  function setStatus(text: string, isError = false): void {
    const el = $('commitStatus');
    el.textContent = text;
    el.classList.toggle('error', isError);
    clearTimeout(statusTimer);
    if (text && !busy) statusTimer = window.setTimeout(() => setStatus(''), 6000);
  }

  /** Checks exactly these files (non-modal "Commit File…"). */
  function includeOnly(paths: string[]): void {
    if (!state) {
      pendingInclude = paths;
      return;
    }
    const set = new Set(paths);
    ui.toggles = Object.fromEntries(state.files.map((f) => [f.path, set.has(f.path)]));
    persist();
  }

  function applyMode(): void {
    $('commitForm').hidden = !nonModal;
    const title = nonModal ? 'Commit… (focus commit message, ⌘K)' : 'Commit… (⌘K)';
    $('tbCommit').title = title;
    $('tbCommit').setAttribute('aria-label', title);
    if (state) tree.render();
  }

  /** Toolbar Commit button, ⌘K and ⌥⌘K. */
  function commitAction(push: boolean): void {
    if (nonModal) {
      if (push) doCommit(true);
      else messageEl.focus();
      return;
    }
    post({ type: 'openCommit', paths: tree.selectedFiles().map((f) => f.path), push });
  }

  // ---------------------------------------------------------------- commit form (non-modal mode)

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
    if (primaryMod(e) && e.key === 'Enter') {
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
  }

  $('tbRefresh').addEventListener('click', () => post({ type: 'refresh' }));
  $('tbCommit').addEventListener('click', () => commitAction(false));
  $('tbStash').addEventListener('click', () => post({ type: 'stashAction', action: 'create' }));
  $('tbRollback').addEventListener('click', () => {
    const files = tree.selectedFiles();
    if (files.length) post({ type: 'rollback', paths: files.map((f) => f.path) });
  });
  $('tbDiff').addEventListener('click', () => {
    ui.showDiff = !ui.showDiff;
    persist();
    applyLayout();
    const row = tree.selectedRow();
    if (ui.showDiff && row?.kind === 'file') diff.request(row.file.path);
  });
  $('tbGroup').addEventListener('click', () => {
    ui.groupByDir = !ui.groupByDir;
    persist();
    applyLayout();
    tree.render();
    diff.updateFilePos();
  });
  $('tbExpand').addEventListener('click', () => tree.expandAll());
  $('tbCollapse').addEventListener('click', () => tree.collapseAll());

  $('opBar').addEventListener('click', (e) => {
    const action = (e.target as HTMLElement).closest<HTMLElement>('[data-op]')?.dataset.op;
    if (action === 'continue' || action === 'skip' || action === 'abort') post({ type: 'operation', action });
    else if (action === 'resolve') post({ type: 'resolveConflicts' });
  });

  $<HTMLSelectElement>('repo').addEventListener('change', (e) => {
    post({ type: 'selectRepo', root: (e.target as HTMLSelectElement).value });
  });

  // Splitter between the changes list and the diff.
  let startWidth = 0;
  dragHandle($('splitter'), () => {
    startWidth = ui.leftWidth;
  }, (dx) => {
    ui.leftWidth = Math.max(240, Math.min(window.innerWidth - 260, startWidth + dx));
    applyLayout();
  }, persist);

  // ---------------------------------------------------------------- tabs

  let logView: LogView | null = null;
  let stashView: StashView | null = null;
  let historyView: HistoryView | null = null;
  let palette: SyntaxPalette | null = null;

  /** The History tab is there while it shows a file: "History: cameras.py ×". */
  function syncHistoryTab(): void {
    const target = ui.history.target;
    $('tabHistory').hidden = !target;
    $('tabHistoryLabel').textContent = target ? historyTitle(target) : '';
    $('tabHistory').title = target?.path ?? '';
  }

  function showTab(tab: Tab, focus = false): void {
    if (tab === 'history' && !ui.history.target) tab = 'log';
    ui.tab = tab;
    persist();
    const tabs: Array<[Tab, string, string]> = [
      ['changes', 'tabChanges', 'layout'], ['stash', 'tabStash', 'stashHost'], ['log', 'tabLog', 'logHost'], ['history', 'tabHistory', 'historyHost'],
    ];
    for (const [t, tabId, bodyId] of tabs) {
      $(bodyId).hidden = t !== tab;
      $(tabId).classList.toggle('on', t === tab);
      $(tabId).setAttribute('aria-selected', String(t === tab));
    }
    if (tab === 'log') {
      logView ??= new LogView($('logHost'), ui.log, persist);
      logView.show();
      if (focus) logView.focus();
    } else if (tab === 'stash') {
      if (!stashView) {
        stashView = new StashView($('stashHost'), ui.stash, persist);
        if (palette) stashView.setPalette(palette);
      }
      stashView.show();
      if (focus) stashView.focus();
    } else if (tab === 'history') {
      if (!historyView) {
        historyView = new HistoryView($('historyHost'), ui.history, persist);
        if (palette) historyView.setPalette(palette);
      }
      historyView.open(ui.history.target!);
      if (focus) historyView.focus();
    } else if (focus) {
      tree.focus();
    }
  }

  $('tabHistory').addEventListener('click', (e) => {
    if ((e.target as HTMLElement).closest('#tabHistoryClose')) {
      // × closes the History tab, as in JetBrains; the Log takes its place.
      ui.history.target = undefined;
      syncHistoryTab();
      if (ui.tab === 'history') showTab('log', true);
      else persist();
      return;
    }
    showTab('history', true);
  });

  $('tabChanges').addEventListener('click', () => showTab('changes', true));
  $('tabLog').addEventListener('click', () => showTab('log', true));
  $('tabStash').addEventListener('click', () => showTab('stash', true));

  document.addEventListener('keydown', (e) => {
    if (ui.tab !== 'changes' && (e.key === 'F7' || e.key === 'F4')) return;
    if (e.key === 'F7') {
      e.preventDefault();
      if (e.shiftKey) diff.prev();
      else diff.next();
    } else if (primaryMod(e) && !e.shiftKey && e.code === 'KeyK') {
      // ⌘K starts VS Code's key chords: keep it from reaching the workbench while the panel has focus.
      e.preventDefault();
      e.stopPropagation();
      commitAction(e.altKey);
    } else if (primaryMod(e) && !e.shiftKey && !e.altKey && e.code === 'KeyT') {
      // ⌘T: Update Project…, as in JetBrains (VS Code's Go to Symbol stays everywhere else).
      e.preventDefault();
      e.stopPropagation();
      post({ type: 'updateProject' });
    } else if (e.key === 'F4' && document.activeElement !== tree.el && diff.path) {
      e.preventDefault();
      diff.openSource();
    }
  });

  // ---------------------------------------------------------------- messages

  /** The bar of a rebase, merge, cherry-pick or revert that stopped and waits to be finished. */
  function renderOperation(m: StateMessage): void {
    const op = m.operation;
    $('opBar').hidden = !op;
    if (!op) return;
    const conflicts = m.files.some((f) => f.kind === 'conflict');
    const editing = op.kind === 'rebase' && op.edit && !conflicts ? op.edit : undefined;
    const what = op.kind === 'rebase'
      ? `Rebasing ${op.branch ?? 'HEAD'} onto ${op.target ?? '…'}${op.step && op.total ? ` (${op.step}/${op.total})` : ''}`
        + (editing ? `: stopped to edit ${editing.hash.slice(0, 8)} ${editing.subject}` : '')
      : op.kind === 'merge'
        ? `Merging ${op.target ?? '…'} into ${op.branch ?? 'HEAD'}`
        : `${op.kind === 'cherry-pick' ? 'Cherry-picking' : 'Reverting'} ${op.target ?? ''}${op.subject ? ` ${op.subject}` : ''}`;
    const hint = op.kind === 'merge'
      ? conflicts ? 'resolve the conflicts and commit' : 'commit to finish it'
      : conflicts ? 'resolve the conflicts, then Continue'
        : editing?.current ? 'change the files, then Continue: the changes go into this commit' : 'Continue when ready';
    $('opText').innerHTML = `<span class="op-what">${esc(what)}</span><span class="op-hint">${esc(hint)}</span>`;
    $('opText').title = `${what}: ${hint}`;
    for (const b of $('opBar').querySelectorAll<HTMLButtonElement>('[data-op]')) {
      const action = b.dataset.op;
      b.hidden = action === 'skip' ? op.kind !== 'rebase' : action === 'continue' ? op.kind === 'merge'
        : action === 'resolve' ? !conflicts : false;
      // While there are conflicts, Resolve… is the main button; then Continue.
      if (action === 'continue') b.className = `btn ${conflicts ? 'secondary' : 'primary'}`;
    }
  }

  function onState(m: StateMessage): void {
    state = m;
    $('iconCss').textContent = m.iconCss;

    // Forget include/exclude choices for files that are no longer changed.
    const present = new Set(m.files.map((f) => f.path));
    for (const p of Object.keys(ui.toggles)) if (!present.has(p)) delete ui.toggles[p];
    if (pendingInclude) {
      const paths = pendingInclude;
      pendingInclude = null;
      includeOnly(paths);
    }

    $('repoBar').hidden = m.repos.length < 2;
    renderOperation(m);
    $<HTMLSelectElement>('repo').innerHTML = m.repos
      .map((r) => `<option value="${attr(r.root)}"${r.root === m.root ? ' selected' : ''}>${esc(r.name)}</option>`).join('');
    $('branch').innerHTML = m.root
      ? `${icon('git-branch')}<span>${esc(m.branch ?? (m.headShort ? `detached at ${m.headShort}` : 'no commits yet'))}</span>${m.merging ? '<span class="merging">merging</span>' : ''}`
      : '';

    if (m.error) tree.setPlaceholder(m.error, true);
    else if (!m.root) tree.setPlaceholder('No Git repository in this workspace');
    else tree.setData(m.files, m.folderIcon, m.folderOpenIcon, m.truncated);
    tree.render();
    persist();
    const row = tree.selectedRow();
    if (row?.kind === 'file') diff.request(row.file.path);
    else if (!tree.rows.length) diff.showEmpty(m.root && !m.error ? 'No local changes' : '');
    else if (!diff.path) diff.showEmpty('Select a file to view changes');
    diff.updateFilePos();
  }

  window.addEventListener('message', (e: MessageEvent<ToWebview>) => {
    const m = e.data;
    if (m.type.startsWith('log')) {
      logView?.onMessage(m);
      return;
    }
    if (m.type.startsWith('stash')) {
      stashView?.onMessage(m);
      return;
    }
    if (m.type === 'fileHistoryShow') {
      ui.history.target = m.target;
      syncHistoryTab();
      showTab('history', true);
      return;
    }
    if (m.type.startsWith('fileHistory')) {
      historyView?.onMessage(m);
      return;
    }
    switch (m.type) {
      case 'state':
        onState(m);
        break;
      case 'diff':
        if (m.pane === 'stash') stashView?.onDiff(m);
        else if (m.pane === 'history') historyView?.onDiff(m);
        else diff.onDiff(m);
        break;
      case 'palette':
        palette = m.palette;
        diff.setPalette(m.palette);
        stashView?.setPalette(m.palette);
        historyView?.setPalette(m.palette);
        break;
      case 'config':
        if (m.nonModalCommit !== nonModal) {
          nonModal = m.nonModalCommit;
          applyMode();
        }
        break;
      case 'busy':
        busy = m.busy;
        document.body.classList.toggle('busy', busy);
        $<HTMLButtonElement>('commitBtn').disabled = busy;
        $<HTMLButtonElement>('commitPushBtn').disabled = busy;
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
        if (state) tree.render();
        break;
      case 'amendMessage':
        if (ui.amend && !messageEl.value.trim()) {
          messageEl.value = m.message;
          ui.message = m.message;
          amendFilledWith = m.message;
          persist();
        }
        break;
      case 'showTab':
        showTab(m.tab, true);
        break;
      case 'setMessage':
        // Undo Commit: the message comes back for the next commit (non-modal form).
        messageEl.value = m.message;
        ui.message = m.message;
        amendFilledWith = null;
        persist();
        break;
      case 'focusMessage':
        showTab('changes');
        if (m.include) {
          includeOnly(m.include);
          if (state) tree.render();
        }
        messageEl.focus();
        break;
      case 'error':
        setStatus(m.message, true);
        break;
    }
  });

  applyLayout();
  applyMode();
  renderAmend();
  diff.showEmpty('');
  post({ type: 'ready' });
  syncHistoryTab();
  showTab(ui.tab);
}
