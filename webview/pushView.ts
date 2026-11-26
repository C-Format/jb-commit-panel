// Push Commits dialog (a modal window above VS Code), like the JetBrains one: the branch with the
// commits it would push on the left ("feature → origin : feature"; the remote and the target branch
// can be changed), the files of the selected row on the right, an optional diff preview below, and
// Push tags / Cancel / Push ∨ (Force Push) at the bottom. ⇧⌘K, then Enter pushes.
import type { DiffMode, DiffSettings, FileEntry, LogCommit, PushInfo, PushPrefs, ToWebview } from '../src/shared/protocol';
import { ChangesTree } from './changesTree';
import { DiffPane } from './diffPane';
import { $, attr, dateTime, dragHandle, esc, icon, post, primaryMod, tb } from './dom';
import type { Row } from './tree';

/** Key of the branch row: the changes of all the commits together. */
const ALL = 'all';

export function startPushDialog(): void {
  const ui = {
    groupByDir: true,
    collapsed: [] as string[],
    selected: undefined as string | undefined,
    mode: 'split' as DiffMode,
    collapse: true,
    preview: false,
    pushTags: false,
    tagsMode: 'all' as 'all' | 'current',
    listWidth: 340,
    topShare: 0.45,
    settings: undefined as DiffSettings | undefined,
  };
  let info: PushInfo | null = null;
  /** Selected row of the commit list: ALL (the branch) or a commit hash. */
  let key = ALL;
  /** Whose files the tree shows (null while the selected row's files load). */
  let filesKey: string | null = null;
  let editingTarget = false;
  /** Another target was sent; the commits for it are on their way. */
  let waiting = false;
  let prefsTimer: number | undefined;
  let lastPrefs = '';

  document.getElementById('app')!.innerHTML = `
<div class="push" id="push">
  <div class="push-top" id="pTop">
    <div class="push-commits">
      <div class="push-list" id="pList" tabindex="0" role="listbox" aria-label="Commits to push" data-vscode-context='{"preventDefaultContextMenuItems":true}'></div>
    </div>
    <div class="splitter" id="pSplitV"></div>
    <div class="push-files" id="pFiles">
      <div class="details-toolbar">
        ${tb('pShowDiff', 'diff', 'Show Diff (⌘D)')}
        ${tb('pGroup', 'list-tree', 'Group by Directory')}
        ${tb('pEdit', 'go-to-file', 'Jump to Source (F4)')}
        <div class="hsep"></div>
        ${tb('pPreview', 'open-preview', 'Show Diff Preview')}
        <span class="spacer"></span>
        ${tb('pExpand', 'expand-all', 'Expand All')}
        ${tb('pCollapse', 'collapse-all', 'Collapse All')}
      </div>
      <div class="tree" id="pTree" tabindex="0" role="tree" data-vscode-context='{"preventDefaultContextMenuItems":true}'></div>
    </div>
  </div>
  <div class="push-split" id="pSplitH"></div>
  <div class="push-diff" id="pDiff"></div>
  <div class="push-foot">
    <span class="opt" id="tagsOpt" tabindex="0" role="checkbox"><span class="check off" id="tagsCheck"></span>Push tags:</span>
    <select id="tagsMode" aria-label="Which tags to push">
      <option value="all">All</option>
      <option value="current">Current Branch</option>
    </select>
    <span class="commit-status" id="pStatus"></span>
    <span class="spacer"></span>
    <button class="btn secondary" id="pCancel" title="Cancel (Esc)">Cancel</button>
    <span class="split-btn">
      <button class="btn primary" id="pPush" title="Push (⌘⏎)">Push</button><button class="btn primary dd" id="pMore" title="More Push Actions" aria-label="More Push Actions" aria-haspopup="menu">${icon('chevron-down')}</button>
    </span>
  </div>
</div>
<div class="menu" id="pushMenu" role="menu" hidden><button class="item" id="pForce" role="menuitem">Force Push</button></div>
<datalist id="pTargets"></datalist>
<style id="iconCss"></style>`;

  const listEl = $('pList');
  const menuEl = $('pushMenu');

  const tree = new ChangesTree($('pTree'), {
    ui,
    persist: savePrefs,
    checkboxes: () => false,
    rootRow: true,
    contextMenu: false,
    emptyText: '',
    isIncluded: () => false,
    setIncluded: () => {},
    onSelect: (row) => showRow(row),
    onOpen: (f) => showDiff(f),
    onRollback: () => {},
    onAddToVcs: () => {},
  });

  const diff = new DiffPane($('pDiff'), {
    prefs: ui,
    persist: savePrefs,
    enabled: () => ui.preview,
    files: () => tree.allFiles(),
    gotoFile: (f) => tree.reveal(f),
    fetch: (path, requestId) => post({ type: 'pushDiff', key: filesKey ?? key, path, requestId }),
  });

  // ---------------------------------------------------------------- commit list

  const note = (text: string, error = false) => `<div class="prow pnote${error ? ' error' : ''}">${esc(text)}</div>`;

  function branchRowHtml(i: PushInfo): string {
    const remote = `<a class="pb-link" data-act="remote" title="${i.remote ? 'Push to another remote' : 'Add a remote to push to'}">${esc(i.remote ?? 'Define remote')}</a>`;
    let target = '';
    if (i.remote) {
      target = editingTarget
        ? `<span>:</span><input class="pb-input" id="pTargetInput" list="pTargets" spellcheck="false" autocomplete="off" value="${attr(i.target)}" aria-label="Branch to push to">`
        : `<span>:</span><a class="pb-link" data-act="target" title="Push to another branch">${esc(i.target)}</a>${i.isNew ? '<span class="pb-new">New</span>' : ''}`;
    }
    const upTo = i.upTo ? ` title="${attr(`${i.branch} up to ${i.upTo.slice(0, 8)}`)}"` : '';
    return `<div class="prow pbranch${key === ALL ? ' selected' : ''}" data-key="${ALL}" role="option">`
      + `<span class="pb-name"${upTo}>${esc(i.branch)}</span><span>→</span>${remote}${target}</div>`;
  }

  function commitRowHtml(c: LogCommit): string {
    const tip = `${c.hash.slice(0, 8)}  ${c.author}  ${dateTime(c.time)}\n${c.subject}`;
    return `<div class="prow pcommit${key === c.hash ? ' selected' : ''}" data-key="${attr(c.hash)}" role="option" title="${attr(tip)}">`
      + `<span class="pc-subject">${esc(c.subject)}</span></div>`;
  }

  function notesHtml(i: PushInfo): string {
    if (!i.remote) return note('The repository has no remote yet: define one to push to.');
    if (i.error) return note(i.error, true);
    if (!i.commits.length) return note(i.isNew ? `No new commits: ${i.target} is created on ${i.remote}` : 'Nothing to push');
    if (i.more) return note(`Only the first ${i.commits.length} commits are listed`);
    return '';
  }

  function renderList(): void {
    listEl.innerHTML = info ? branchRowHtml(info) + info.commits.map(commitRowHtml).join('') + notesHtml(info) : '';
    if (editingTarget) {
      const input = $<HTMLInputElement>('pTargetInput');
      input.focus();
      input.select();
    }
  }

  function rowKeys(): string[] {
    return [ALL, ...(info?.commits.map((c) => c.hash) ?? [])];
  }

  function selectRow(k: string): void {
    if (!rowKeys().includes(k)) return;
    const changed = k !== key;
    key = k;
    for (const el of listEl.querySelectorAll<HTMLElement>('.prow[data-key]')) el.classList.toggle('selected', el.dataset.key === k);
    listEl.querySelector('.prow.selected')?.scrollIntoView({ block: 'nearest' });
    if (changed) requestFiles();
  }

  function requestFiles(): void {
    filesKey = null;
    post({ type: 'pushSelect', key });
  }

  function startEditTarget(): void {
    if (!info?.remote || waiting) return;
    editingTarget = true;
    renderList();
    syncButtons();
  }

  /** Enter or leaving the field takes the new target; Esc keeps the old one. */
  function finishEditTarget(accept: boolean): void {
    if (!editingTarget) return;
    const value = $<HTMLInputElement>('pTargetInput')?.value.trim() ?? '';
    editingTarget = false;
    if (accept && info && value && value !== info.target) {
      waiting = true;
      setStatus('Loading…');
      post({ type: 'pushTarget', target: value });
    }
    renderList();
    syncButtons();
    listEl.focus();
  }

  listEl.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    if (t.id === 'pTargetInput') return;
    const act = t.closest('[data-act]')?.getAttribute('data-act');
    if (act === 'remote') {
      post({ type: 'pushRemote' });
      return;
    }
    if (act === 'target') {
      selectRow(ALL);
      startEditTarget();
      return;
    }
    const row = t.closest<HTMLElement>('.prow[data-key]');
    if (row) selectRow(row.dataset.key!);
  });
  listEl.addEventListener('dblclick', (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>('.pcommit');
    if (row) showDiff();
  });
  listEl.addEventListener('focusout', (e) => {
    if ((e.target as HTMLElement).id === 'pTargetInput') finishEditTarget(true);
  });
  listEl.addEventListener('keydown', (e) => {
    if ((e.target as HTMLElement).id === 'pTargetInput') {
      if (e.key === 'Enter' || e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        finishEditTarget(e.key === 'Enter');
      }
      return;
    }
    if (primaryMod(e) || e.altKey) return;
    const keys = rowKeys();
    const i = Math.max(0, keys.indexOf(key));
    if (e.key === 'ArrowDown') selectRow(keys[Math.min(keys.length - 1, i + 1)]);
    else if (e.key === 'ArrowUp') selectRow(keys[Math.max(0, i - 1)]);
    else if (e.key === 'Home' || e.key === 'PageUp') selectRow(keys[0]);
    else if (e.key === 'End' || e.key === 'PageDown') selectRow(keys[keys.length - 1]);
    else if (e.key === 'Enter') doPush(false); // the default button, as in JetBrains
    else return;
    e.preventDefault();
  });

  // ---------------------------------------------------------------- files and diff

  function onFiles(m: Extract<ToWebview, { type: 'pushFiles' }>): void {
    if (m.key !== key) return;
    filesKey = m.key;
    $('iconCss').textContent = m.iconCss;
    if (m.error) tree.setPlaceholder(m.error, true);
    else if (!m.files.length) tree.setPlaceholder(info?.commits.length ? 'No changed files' : '');
    else tree.setData(m.files, m.folderIcon, m.folderOpenIcon, 0);
    ui.collapsed = [];
    ui.selected = undefined;
    tree.render();
    showRow(tree.selectedRow());
    diff.updateFilePos();
  }

  function showRow(row: Row | undefined): void {
    if (!ui.preview) return;
    if (row?.kind === 'file') diff.request(row.file.path);
    else diff.showEmpty(tree.allFiles().length ? 'Select a file to view changes' : '');
  }

  /** Show Diff (⌘D, double-click, Enter on a file): the file in the diff preview, turned on if needed. */
  function showDiff(file?: FileEntry): void {
    const row = tree.selectedRow();
    const f = file ?? (row?.kind === 'file' ? row.file : tree.allFiles()[0]);
    if (!f) return;
    if (!ui.preview) {
      ui.preview = true;
      savePrefs();
      applyLayout();
    }
    tree.reveal(f);
  }

  function jumpToSource(): void {
    const row = tree.selectedRow();
    if (row?.kind === 'file' && row.file.kind !== 'deleted') post({ type: 'open', path: row.file.path });
  }

  $('pShowDiff').addEventListener('click', () => showDiff());
  $('pEdit').addEventListener('click', jumpToSource);
  $('pPreview').addEventListener('click', () => {
    ui.preview = !ui.preview;
    savePrefs();
    applyLayout();
    showRow(tree.selectedRow());
  });
  $('pGroup').addEventListener('click', () => {
    ui.groupByDir = !ui.groupByDir;
    savePrefs();
    applyLayout();
    tree.render();
    diff.updateFilePos();
  });
  $('pExpand').addEventListener('click', () => tree.expandAll());
  $('pCollapse').addEventListener('click', () => tree.collapseAll());
  // F4 in the files is Jump to Source; the tree itself would treat it like Enter (Show Diff here).
  $('pFiles').addEventListener('keydown', (e) => {
    if (e.key !== 'F4' || e.target !== tree.el) return;
    e.preventDefault();
    e.stopPropagation();
    jumpToSource();
  }, true);

  // ---------------------------------------------------------------- push

  function canPush(): boolean {
    return !!info?.remote && !info.error && !waiting && !editingTarget
      && (info.commits.length > 0 || info.isNew || ui.pushTags);
  }

  function syncButtons(): void {
    const force = !!info?.remote && !info.error && !waiting && !editingTarget;
    $<HTMLButtonElement>('pPush').disabled = !canPush();
    $<HTMLButtonElement>('pForce').disabled = !force;
  }

  function doPush(force: boolean): void {
    closeMenu();
    if (force ? $<HTMLButtonElement>('pForce').disabled : !canPush()) return;
    post({ type: 'pushRun', force, tags: ui.pushTags ? ui.tagsMode : 'none' });
  }

  function setStatus(text: string): void {
    $('pStatus').textContent = text;
  }

  function toggleTags(): void {
    ui.pushTags = !ui.pushTags;
    savePrefs();
    applyLayout();
  }
  $('tagsOpt').addEventListener('click', toggleTags);
  $('tagsOpt').addEventListener('keydown', (e) => {
    if (e.key === ' ') {
      e.preventDefault();
      toggleTags();
    }
  });
  $('tagsMode').addEventListener('change', () => {
    ui.tagsMode = $<HTMLSelectElement>('tagsMode').value === 'current' ? 'current' : 'all';
    savePrefs();
  });

  $('pPush').addEventListener('click', () => doPush(false));
  $('pCancel').addEventListener('click', () => post({ type: 'cancel' }));

  // "Push ∨" drop-down with Force Push.
  function openMenu(): void {
    const r = $('pMore').getBoundingClientRect();
    menuEl.style.right = `${Math.max(4, window.innerWidth - r.right)}px`;
    menuEl.style.bottom = `${window.innerHeight - r.top + 4}px`;
    menuEl.hidden = false;
    $('pForce').focus();
  }
  function closeMenu(): void {
    menuEl.hidden = true;
  }
  $('pMore').addEventListener('click', () => {
    if (menuEl.hidden) openMenu();
    else closeMenu();
  });
  $('pForce').addEventListener('click', () => doPush(true));
  document.addEventListener('mousedown', (e) => {
    const t = e.target as Node;
    if (!menuEl.hidden && !menuEl.contains(t) && !$('pMore').contains(t)) closeMenu();
  });
  window.addEventListener('blur', closeMenu);

  document.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      if (!menuEl.hidden) {
        closeMenu();
        $('pMore').focus();
      } else {
        post({ type: 'cancel' });
      }
    } else if (primaryMod(e) && e.key === 'Enter') {
      e.preventDefault();
      doPush(false);
    } else if (primaryMod(e) && !e.shiftKey && !e.altKey && e.code === 'KeyD') {
      e.preventDefault();
      e.stopPropagation();
      showDiff();
    } else if (e.key === 'F7' && ui.preview) {
      e.preventDefault();
      if (e.shiftKey) diff.prev();
      else diff.next();
    } else if (e.key === 'F4' && ui.preview && diff.path && document.activeElement !== tree.el) {
      e.preventDefault();
      diff.openSource();
    }
  });

  // ---------------------------------------------------------------- layout and prefs

  function applyLayout(): void {
    const el = $('push');
    el.classList.toggle('no-preview', !ui.preview);
    el.style.setProperty('--list-width', `${ui.listWidth}px`);
    el.style.gridTemplateRows = ui.preview
      ? `minmax(110px, ${ui.topShare}fr) 8px minmax(140px, ${1 - ui.topShare}fr) auto`
      : '';
    $('pPreview').classList.toggle('on', ui.preview);
    $('pGroup').classList.toggle('on', ui.groupByDir);
    $('tagsCheck').className = `check ${ui.pushTags ? 'on' : 'off'}`;
    $('tagsOpt').setAttribute('aria-checked', String(ui.pushTags));
    const select = $<HTMLSelectElement>('tagsMode');
    select.value = ui.tagsMode;
    select.disabled = !ui.pushTags;
    syncButtons();
  }

  const currentPrefs = (): PushPrefs => ({
    pushTags: ui.pushTags,
    tagsMode: ui.tagsMode,
    groupByDir: ui.groupByDir,
    preview: ui.preview,
    mode: ui.mode,
    collapse: ui.collapse,
    listWidth: ui.listWidth,
    topShare: ui.topShare,
    settings: ui.settings,
  });

  function savePrefs(): void {
    clearTimeout(prefsTimer);
    prefsTimer = window.setTimeout(() => {
      const prefs = currentPrefs();
      const json = JSON.stringify(prefs);
      if (json === lastPrefs) return;
      lastPrefs = json;
      post({ type: 'pushPrefs', prefs });
    }, 300);
  }

  function applyPrefs(p: PushPrefs): void {
    if (typeof p.pushTags === 'boolean') ui.pushTags = p.pushTags;
    if (p.tagsMode === 'all' || p.tagsMode === 'current') ui.tagsMode = p.tagsMode;
    if (typeof p.groupByDir === 'boolean') ui.groupByDir = p.groupByDir;
    if (typeof p.preview === 'boolean') ui.preview = p.preview;
    if (p.mode === 'split' || p.mode === 'unified') ui.mode = p.mode;
    if (typeof p.collapse === 'boolean') ui.collapse = p.collapse;
    if (typeof p.listWidth === 'number' && p.listWidth >= 160) ui.listWidth = p.listWidth;
    if (typeof p.topShare === 'number' && p.topShare >= 0.15 && p.topShare <= 0.85) ui.topShare = p.topShare;
    if (p.settings && typeof p.settings === 'object') ui.settings = p.settings;
    lastPrefs = JSON.stringify(currentPrefs());
  }

  let startWidth = 0;
  dragHandle($('pSplitV'), () => {
    startWidth = ui.listWidth;
  }, (dx) => {
    ui.listWidth = Math.max(160, Math.min(window.innerWidth - 260, startWidth + dx));
    applyLayout();
  }, savePrefs);

  let dragFrom = { top: 0, diff: 0 };
  dragHandle($('pSplitH'), () => {
    dragFrom = { top: $('pTop').getBoundingClientRect().height, diff: $('pDiff').getBoundingClientRect().height };
  }, (_dx, dy) => {
    const { top, diff: below } = dragFrom;
    if (top + below <= 0) return;
    ui.topShare = Math.min(0.85, Math.max(0.15, (top + dy) / (top + below)));
    applyLayout();
  }, savePrefs);

  // The extension remembers the size the user resizes the window to (not right after opening).
  const openedAt = Date.now();
  let sizeTimer: number | undefined;
  window.addEventListener('resize', () => {
    if (Date.now() - openedAt < 1500) return;
    clearTimeout(sizeTimer);
    sizeTimer = window.setTimeout(() => {
      const nearlyScreen = innerWidth >= screen.availWidth - 80 && innerHeight >= screen.availHeight - 160;
      if (!nearlyScreen) post({ type: 'dialogSize', width: innerWidth, height: innerHeight });
    }, 500);
  });

  // ---------------------------------------------------------------- messages

  function setInfo(next: PushInfo, fresh: boolean): void {
    info = next;
    waiting = false;
    editingTarget = false;
    setStatus('');
    if (fresh || !rowKeys().includes(key)) key = ALL;
    $('pTargets').innerHTML = next.remoteBranches.map((b) => `<option value="${attr(b)}"></option>`).join('');
    renderList();
    syncButtons();
    requestFiles();
    if (fresh) listEl.focus();
  }

  window.addEventListener('message', (e: MessageEvent<ToWebview>) => {
    const m = e.data;
    switch (m.type) {
      case 'pushInit':
        applyPrefs(m.prefs);
        diff.syncButtons();
        applyLayout();
        setInfo(m.info, true);
        break;
      case 'pushInfo':
        setInfo(m.info, false);
        break;
      case 'pushFiles':
        onFiles(m);
        break;
      case 'diff':
        diff.onDiff(m);
        break;
      case 'palette':
        diff.setPalette(m.palette);
        break;
    }
  });

  applyLayout();
  diff.showEmpty('');
  post({ type: 'ready' });
}
