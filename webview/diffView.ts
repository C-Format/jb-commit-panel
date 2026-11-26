// Diff window of a commit (a modal window above VS Code): the commit's files on the left and the
// diff of the selected one on the right, like the diff window JetBrains IDEs open from the Log.
import type { DiffMode, DiffSettings, DiffWindowPrefs, ToWebview } from '../src/shared/protocol';
import { ChangesTree } from './changesTree';
import { DiffPane } from './diffPane';
import { $, dragHandle, post, tb } from './dom';

export function startDiffWindow(): void {
  const ui = {
    groupByDir: true,
    collapsed: [] as string[],
    selected: undefined as string | undefined,
    mode: 'split' as DiffMode,
    collapse: true,
    listWidth: 260,
    settings: undefined as DiffSettings | undefined,
  };
  const prefsOf = (): DiffWindowPrefs => ({
    mode: ui.mode, collapse: ui.collapse, groupByDir: ui.groupByDir, listWidth: ui.listWidth, settings: ui.settings,
  });
  let prefsTimer: number | undefined;
  let lastPrefs = '';

  document.getElementById('app')!.innerHTML = `
<div class="dw" id="dw">
  <div class="dw-files">
    <div class="dw-toolbar">
      ${tb('dwGroup', 'list-tree', 'Group by Directory')}
      <span class="spacer"></span>
      ${tb('dwExpand', 'expand-all', 'Expand All')}
      ${tb('dwCollapse', 'collapse-all', 'Collapse All')}
    </div>
    <div class="tree" id="dwTree" tabindex="0" role="tree" data-vscode-context='{"preventDefaultContextMenuItems":true}'></div>
  </div>
  <div class="splitter" id="dwSplit"></div>
  <div class="dw-diff" id="dwDiff"></div>
</div>
<style id="iconCss"></style>`;

  function savePrefs(): void {
    clearTimeout(prefsTimer);
    prefsTimer = window.setTimeout(() => {
      const prefs = prefsOf();
      const json = JSON.stringify(prefs);
      if (json === lastPrefs) return;
      lastPrefs = json;
      post({ type: 'diffPrefs', prefs });
    }, 300);
  }

  const tree = new ChangesTree($('dwTree'), {
    ui,
    persist: savePrefs,
    checkboxes: () => false,
    showGroups: false,
    contextMenu: false,
    emptyText: '',
    isIncluded: () => false,
    setIncluded: () => {},
    onSelect: (row) => {
      if (row?.kind === 'file') diff.request(row.file.path);
      else diff.showEmpty('Select a file to view changes');
    },
    onOpen: (f) => post({ type: 'open', path: f.path }),
    onRollback: () => {},
    onAddToVcs: () => {},
  });

  const diff = new DiffPane($('dwDiff'), {
    prefs: ui,
    persist: savePrefs,
    enabled: () => true,
    files: () => tree.allFiles(),
    gotoFile: (f) => tree.reveal(f),
  });

  function applyLayout(): void {
    $('dw').style.setProperty('--list-width', `${ui.listWidth}px`);
    $('dwGroup').classList.toggle('on', ui.groupByDir);
  }

  $('dwGroup').addEventListener('click', () => {
    ui.groupByDir = !ui.groupByDir;
    savePrefs();
    applyLayout();
    tree.render();
    diff.updateFilePos();
  });
  $('dwExpand').addEventListener('click', () => tree.expandAll());
  $('dwCollapse').addEventListener('click', () => tree.collapseAll());

  let startWidth = 0;
  dragHandle($('dwSplit'), () => {
    startWidth = ui.listWidth;
  }, (dx) => {
    ui.listWidth = Math.max(160, Math.min(window.innerWidth - 300, startWidth + dx));
    applyLayout();
  }, savePrefs);

  document.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      post({ type: 'cancel' });
    } else if (e.key === 'F7') {
      e.preventDefault();
      if (e.shiftKey) diff.prev();
      else diff.next();
    } else if (e.key === 'F4' && document.activeElement !== tree.el && diff.path) {
      e.preventDefault();
      diff.openSource();
    }
  });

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

  window.addEventListener('message', (e: MessageEvent<ToWebview>) => {
    const m = e.data;
    switch (m.type) {
      case 'diffInit': {
        const p = m.prefs;
        if (p.mode === 'split' || p.mode === 'unified') ui.mode = p.mode;
        if (typeof p.collapse === 'boolean') ui.collapse = p.collapse;
        if (typeof p.groupByDir === 'boolean') ui.groupByDir = p.groupByDir;
        if (typeof p.listWidth === 'number' && p.listWidth >= 160) ui.listWidth = p.listWidth;
        if (p.settings && typeof p.settings === 'object') ui.settings = p.settings;
        lastPrefs = JSON.stringify(prefsOf());
        $('iconCss').textContent = m.iconCss;
        diff.syncButtons();
        applyLayout();
        ui.collapsed = [];
        tree.setData(m.files, m.folderIcon, m.folderOpenIcon, 0);
        const file = m.files.find((f) => f.path === m.selected) ?? tree.allFiles()[0];
        if (file) tree.reveal(file);
        else {
          tree.render();
          diff.showEmpty('No changes');
        }
        tree.focus();
        break;
      }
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
