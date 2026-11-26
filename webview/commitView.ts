// Commit Changes dialog (an editor tab), laid out like the JetBrains one: files with checkboxes and the
// commit message on the left, Git options on the right, the diff below, Cancel / Commit at the bottom.
// When the tab is too short for that, the diff moves to the right of everything else.
import {
  CHECK_DESCRIPTIONS, CHECK_TITLES, NO_COMMIT_CHECKS, type CommitChecks, type DialogPrefs, type DiffMode, type DiffSettings, type FileKind,
  type FixupTarget,
  type PartialContent, type StateMessage, type ToWebview,
} from '../src/shared/protocol';
import { ChangesTree } from './changesTree';
import type { InclusionHost } from './diff';
import { DiffPane } from './diffPane';
import { $, attr, dragHandle, esc, icon, post, primaryMod, tb } from './dom';
import { MessageHints } from './messageHints';
import type { Row } from './tree';

/** Below this height the diff goes beside the form instead of below it... */
const MIN_STACKED_HEIGHT = 560;
/** ...unless the tab is also too narrow for that. */
const MIN_BESIDE_WIDTH = 760;

interface DialogUi {
  groupByDir: boolean;
  collapsed: string[];
  selected?: string;
  mode: DiffMode;
  collapse: boolean;
  showDiff: boolean;
  topShare: number;
  leftShare: number;
  signOff: boolean;
  settings?: DiffSettings;
}

export function startDialog(): void {
  const ui: DialogUi = {
    groupByDir: true,
    collapsed: [],
    mode: 'split',
    collapse: true,
    showDiff: true,
    topShare: 0.5,
    leftShare: 0.42,
    signOff: false,
  };
  let state: StateMessage | null = null;
  let included = new Set<string>();
  /**
   * Checked files with some changes unchecked in the diff: the keys of those changes (to check the diff's
   * boxes when it is drawn again) and what is committed of the file.
   */
  const partial = new Map<string, { excluded: Set<string>; content: PartialContent }>();
  /** Inclusion that waits for the first state (paths null: everything in Changes). */
  let pendingInclusion: { paths: string[] | null } | null = null;
  /** Opened with ⌥⌘K: "Commit and Push…" is the default button. */
  let pushDefault = false;
  /** Fixup… / Squash Into… from the Log: Commit and Rebase… instead of Commit and Push…, no Amend. */
  let fixup: FixupTarget | null = null;
  let amend = false;
  /** Commit Checks (kept per workspace by the extension). */
  let checks: CommitChecks = { ...NO_COMMIT_CHECKS };
  let amendFilledWith: string | null = null;
  let busy = false;
  let stacked = true;
  let diffWasVisible = true;
  let statusTimer: number | undefined;
  let prefsTimer: number | undefined;
  let lastPrefs = '';

  document.getElementById('app')!.innerHTML = `
<div class="dlg stacked" id="dlg">
  <div class="dlg-main">
    <div class="dlg-toolbar">
      ${tb('cRollback', 'discard', 'Rollback… (⌥⌘Z)')}
      ${tb('cRefresh', 'refresh', 'Refresh')}
      <div class="hsep"></div>
      ${tb('cGroup', 'list-tree', 'Group by Directory')}
      <span class="spacer"></span>
      ${tb('cExpand', 'expand-all', 'Expand All')}
      ${tb('cCollapse', 'collapse-all', 'Collapse All')}
    </div>
    <div class="tree dlg-tree" id="ctree" tabindex="0" role="tree" data-vscode-context='{"webviewSection":"tree","preventDefaultContextMenuItems":true}'></div>
    <div class="legend" id="legend"></div>
    <div class="titled"><span>Commit Message</span><span class="rule"></span>${tb('cHistory', 'history', 'Commit Message History')}</div>
    <textarea id="cmsg" class="message" spellcheck="true" aria-label="Commit Message"></textarea>
  </div>
  <div class="dlg-side">
    <div class="titled side-title"><span>Git</span><span class="rule"></span></div>
    <div class="field"><label for="author">Author:</label><input id="author" type="text" spellcheck="false" autocomplete="off"></div>
    <div class="opts">
      <span class="opt" id="amendOpt" tabindex="0" role="checkbox"><span class="check off" id="amendCheck"></span>Amend commit</span>
      <span class="opt" id="signOpt" tabindex="0" role="checkbox"><span class="check off" id="signCheck"></span>Sign-off commit</span>
    </div>
    <div class="titled side-title"><span>Commit Checks</span><span class="rule"></span></div>
    <div class="opts" id="checkOpts">${(Object.keys(CHECK_TITLES) as Array<keyof CommitChecks>).map((k) =>
      `<span class="opt" data-check="${k}" tabindex="0" role="checkbox" aria-checked="false" title="${attr(CHECK_DESCRIPTIONS[k])}"><span class="check off"></span>${CHECK_TITLES[k]}</span>`).join('')}
    </div>
  </div>
  <div class="dlg-split" id="dsplit"></div>
  <div class="dlg-diff">
    <div class="titled diff-title" id="diffTitle"><span class="codicon codicon-chevron-down" id="diffChevron"></span><span>Diff</span><span class="rule"></span></div>
    <div id="cdiff"></div>
  </div>
  <div class="dlg-foot">
    <span class="branch" id="cbranch"></span>
    <span class="commit-status" id="cstatus"></span>
    <span class="spacer"></span>
    <button class="btn secondary" id="cancelBtn" title="Cancel (Esc)">Cancel</button>
    <span class="split-btn">
      <button class="btn primary" id="commitBtn"></button><button class="btn primary dd" id="commitMore" title="More Commit Actions" aria-label="More Commit Actions" aria-haspopup="menu">${icon('chevron-down')}</button>
    </span>
  </div>
</div>
<div class="menu" id="commitMenu" role="menu" hidden><button class="item" id="altCommit" role="menuitem"></button></div>
<style id="iconCss"></style>`;

  const dlg = $('dlg');
  const msgEl = $<HTMLTextAreaElement>('cmsg');
  const authorEl = $<HTMLInputElement>('author');
  const menuEl = $('commitMenu');
  new MessageHints(msgEl);

  const diffVisible = () => !stacked || ui.showDiff;

  const tree = new ChangesTree($('ctree'), {
    ui,
    persist: persistPrefs,
    checkboxes: () => true,
    isIncluded: (f) => included.has(f.path),
    isPartial: (f) => partial.has(f.path),
    setIncluded: (files, on) => {
      for (const f of files) {
        if (on) included.add(f.path);
        else included.delete(f.path);
        partial.delete(f.path);
      }
      updateLegend();
      if (diff.path && files.some((f) => f.path === diff.path)) diff.syncInclusion();
    },
    onSelect: (row) => showRow(row),
    onOpen: (f) => post({ type: 'open', path: f.path }),
    onRollback: (files) => post({ type: 'rollback', paths: files.map((f) => f.path) }),
    onAddToVcs: (files) => post({ type: 'addToVcs', paths: files.map((f) => f.path) }),
  });

  const diff = new DiffPane($('cdiff'), {
    prefs: ui,
    persist: persistPrefs,
    enabled: diffVisible,
    files: () => tree.allFiles(),
    gotoFile: (f) => tree.reveal(f),
    inclusion: (path) => inclusionOf(path),
    // ⌘⏎ commits (and ⌥⌘K pushes) from the diff's editor too, as from anywhere in the dialog.
    passKey: (e) => primaryMod(e) && (e.key === 'Enter' || (e.altKey && e.code === 'KeyK')),
  });

  // ---------------------------------------------------------------- partial commit

  /**
   * The checkboxes at the changes of a file: all unchecked when the file is, else the ones left out; each
   * click (or edit) comes back here and makes the file checked, unchecked or checked in part.
   */
  function inclusionOf(path: string): InclusionHost {
    return {
      initial: (keys) => {
        if (!included.has(path)) return keys.map(() => true);
        const out = partial.get(path)?.excluded;
        return keys.map((k) => !!out?.has(k));
      },
      changed: (r) => {
        if (!r.keys.length) return; // no differences left: nothing to say about the file
        const wasIn = included.has(path);
        const wasPartial = partial.has(path);
        const out = r.keys.filter((_, i) => r.excluded[i]);
        if (out.length === r.keys.length) {
          included.delete(path);
          partial.delete(path);
        } else {
          included.add(path);
          if (out.length && r.content !== undefined) {
            partial.set(path, { excluded: new Set(out), content: { path, content: r.content, base: r.base, working: r.working } });
          } else {
            partial.delete(path);
          }
        }
        if (wasIn !== included.has(path) || wasPartial !== partial.has(path)) {
          tree.render();
          updateLegend();
        }
      },
    };
  }

  // ---------------------------------------------------------------- helpers

  function showRow(row: Row | undefined): void {
    if (row?.kind === 'file') diff.request(row.file.path);
    else diff.showEmpty('Select a file to view changes');
  }

  function setStatus(text: string, isError = false): void {
    const el = $('cstatus');
    el.textContent = text;
    el.title = text;
    el.classList.toggle('error', isError);
    clearTimeout(statusTimer);
    if (text && !busy) statusTimer = window.setTimeout(() => setStatus(''), 8000);
  }

  function focusMessage(): void {
    msgEl.focus();
    msgEl.setSelectionRange(msgEl.value.length, msgEl.value.length);
  }

  function persistPrefs(): void {
    clearTimeout(prefsTimer);
    prefsTimer = window.setTimeout(() => {
      const prefs: DialogPrefs = {
        mode: ui.mode,
        collapse: ui.collapse,
        groupByDir: ui.groupByDir,
        showDiff: ui.showDiff,
        topShare: ui.topShare,
        leftShare: ui.leftShare,
        signOff: ui.signOff,
        settings: ui.settings,
      };
      const json = JSON.stringify(prefs);
      if (json === lastPrefs) return;
      lastPrefs = json;
      post({ type: 'prefs', prefs });
    }, 300);
  }

  function applyPrefs(p: DialogPrefs): void {
    if (p.mode === 'split' || p.mode === 'unified') ui.mode = p.mode;
    if (typeof p.collapse === 'boolean') ui.collapse = p.collapse;
    if (typeof p.groupByDir === 'boolean') ui.groupByDir = p.groupByDir;
    if (typeof p.showDiff === 'boolean') ui.showDiff = p.showDiff;
    const share = (v: unknown) => typeof v === 'number' && v >= 0.15 && v <= 0.85;
    if (share(p.topShare)) ui.topShare = p.topShare!;
    if (share(p.leftShare)) ui.leftShare = p.leftShare!;
    if (typeof p.signOff === 'boolean') ui.signOff = p.signOff;
    if (p.settings && typeof p.settings === 'object') ui.settings = p.settings;
    lastPrefs = '';
  }

  // The message survives closing the dialog; a message only copied from the last commit for Amend doesn't.
  // Sent on every change: the modal also closes on a click outside it, with no chance to send it later.
  function saveDraft(): void {
    const copiedForAmend = amendFilledWith !== null && msgEl.value === amendFilledWith;
    post({ type: 'draft', message: copiedForAmend ? '' : msgEl.value, author: authorEl.value });
  }

  function updateLegend(): void {
    const files = state?.files.filter((f) => included.has(f.path)) ?? [];
    const count = (...kinds: FileKind[]) => files.filter((f) => kinds.includes(f.kind)).length;
    const parts: Array<[number, string]> = [
      [count('added'), 'added'],
      [count('modified', 'renamed', 'conflict'), 'modified'],
      [count('deleted'), 'deleted'],
      [count('unversioned'), 'unversioned'],
    ];
    $('legend').innerHTML = parts
      .filter(([n]) => n > 0)
      .map(([n, kind]) => `<span class="kind-${kind}">${n} ${kind}</span>`)
      .join('<span class="sep">, </span>');
  }

  /** Checks the given files (null: everything in Changes) and shows the first of them. */
  function applyInclusion(paths: string[] | null): void {
    if (!state) {
      pendingInclusion = { paths };
      return;
    }
    const present = new Set(state.files.map((f) => f.path));
    const wanted = paths ?? state.files.filter((f) => f.group === 'changes').map((f) => f.path);
    included = new Set(wanted.filter((p) => present.has(p)));
    partial.clear();
    const all = tree.allFiles();
    const first = all.find((f) => included.has(f.path)) ?? all[0];
    if (first) {
      tree.reveal(first);
      diff.syncInclusion();
    } else {
      tree.render();
      diff.showEmpty(state.root && !state.error ? 'No local changes' : '');
    }
    updateLegend();
  }

  // ---------------------------------------------------------------- layout

  function applyLayout(): void {
    stacked = window.innerHeight >= MIN_STACKED_HEIGHT || window.innerWidth < MIN_BESIDE_WIDTH;
    const visible = diffVisible();
    dlg.classList.toggle('stacked', stacked);
    dlg.classList.toggle('beside', !stacked);
    dlg.classList.toggle('no-diff', !visible);
    if (stacked) {
      dlg.style.gridTemplateColumns = '';
      dlg.style.gridTemplateRows = visible
        ? `minmax(170px, ${ui.topShare}fr) 8px minmax(150px, ${1 - ui.topShare}fr) auto`
        : '';
    } else {
      dlg.style.gridTemplateColumns = `minmax(300px, ${ui.leftShare}fr) 12px minmax(300px, ${1 - ui.leftShare}fr)`;
      dlg.style.gridTemplateRows = '';
    }
    $('diffChevron').className = `codicon codicon-chevron-${visible ? 'down' : 'right'}`;
    $('cGroup').classList.toggle('on', ui.groupByDir);
    $('signCheck').className = `check ${ui.signOff ? 'on' : 'off'}`;
    $('signOpt').setAttribute('aria-checked', String(ui.signOff));
    if (visible && !diffWasVisible) {
      const row = tree.selectedRow();
      if (row) showRow(row);
    }
    diffWasVisible = visible;
  }

  // The extension remembers the size the user resizes the modal dialog to. The first moments after
  // opening are VS Code laying it out, and a dialog maximized to the whole screen isn't worth keeping.
  const openedAt = Date.now();
  let sizeTimer: number | undefined;
  window.addEventListener('resize', () => {
    applyLayout();
    if (Date.now() - openedAt < 1500) return;
    clearTimeout(sizeTimer);
    sizeTimer = window.setTimeout(() => {
      const nearlyScreen = innerWidth >= screen.availWidth - 80 && innerHeight >= screen.availHeight - 160;
      if (!nearlyScreen) post({ type: 'dialogSize', width: innerWidth, height: innerHeight });
    }, 500);
  });

  let dragFrom = { a: 0, b: 0 };
  dragHandle($('dsplit'), () => {
    const main = dlg.querySelector('.dlg-main')!.getBoundingClientRect();
    const box = dlg.querySelector('.dlg-diff')!.getBoundingClientRect();
    dragFrom = stacked ? { a: main.height, b: box.height } : { a: main.width, b: box.width };
  }, (dx, dy) => {
    const { a, b } = dragFrom;
    if (a + b <= 0) return;
    const share = Math.min(0.85, Math.max(0.15, (a + (stacked ? dy : dx)) / (a + b)));
    if (stacked) ui.topShare = share;
    else ui.leftShare = share;
    applyLayout();
  }, persistPrefs);

  $('diffTitle').addEventListener('click', () => {
    if (!stacked) return;
    ui.showDiff = !ui.showDiff;
    persistPrefs();
    applyLayout();
  });

  // ---------------------------------------------------------------- commit

  function syncCommitButtons(): void {
    const push = pushDefault && !fixup;
    // A fixup / squash commit is squashed in right away (⌘⏎); plain Commit in Commit ∨ leaves it for later.
    $('commitBtn').textContent = fixup ? 'Commit and Rebase…' : push ? 'Commit and Push…' : 'Commit';
    $('commitBtn').title = fixup
      ? `Commit, then rebase interactively with it ${fixup.kind === 'fixup' ? 'fixed up' : 'squashed'} into ${fixup.hash.slice(0, 8)} (⌘⏎)`
      : `${push ? 'Commit and Push' : 'Commit'} (⌘⏎)`;
    $('altCommit').innerHTML = fixup || push ? 'Commit' : 'Commit and Push…<span class="kbd">⌥⌘K</span>';
    $('altCommit').title = fixup ? `Commit "${fixup.kind}! …" and leave the rebase for later` : '';
    $('amendOpt').classList.toggle('disabled', !!fixup);
    $('amendOpt').title = fixup ? `Not for a ${fixup.kind} commit` : '';
    if (fixup && amend) setAmend(false);
  }

  /** The main button and ⌘⏎: Commit, Commit and Push… (opened for a push) or Commit and Rebase… (Fixup…). */
  function mainCommit(): void {
    if (fixup) doCommit(false, true);
    else doCommit(pushDefault);
  }

  /** The other action of Commit ∨: Commit and Push…, or plain Commit when the main button pushes or rebases. */
  function altCommit(): void {
    if (fixup) doCommit(false);
    else doCommit(!pushDefault);
  }

  function doCommit(push: boolean, rebase = false): void {
    closeMenu();
    if (busy || !state) return;
    const message = msgEl.value;
    const paths = state.files.filter((f) => included.has(f.path)).map((f) => f.path);
    if (!message.trim()) {
      setStatus('Specify commit message', true);
      focusMessage();
      return;
    }
    if (!paths.length && !amend) {
      setStatus('Select files to commit', true);
      return;
    }
    saveDraft();
    // Text typed into the diff goes to the file first: the parts of files are made of the text with it.
    diff.flushEdit();
    const parts = paths.map((p) => partial.get(p)?.content).filter((c): c is PartialContent => !!c);
    post({
      type: 'commit', message, amend, paths, partial: parts.length ? parts : undefined, push: push && !fixup, rebase: rebase && !!fixup,
      signOff: ui.signOff, author: authorEl.value.trim() || undefined, checks,
    });
  }

  function renderChecks(): void {
    for (const el of $('checkOpts').querySelectorAll<HTMLElement>('.opt')) {
      const on = checks[el.dataset.check as keyof CommitChecks];
      el.querySelector('.check')!.className = `check ${on ? 'on' : 'off'}`;
      el.setAttribute('aria-checked', String(on));
    }
  }

  function cancel(): void {
    saveDraft();
    post({ type: 'cancel' });
  }

  function setAmend(on: boolean): void {
    amend = on;
    $('amendCheck').className = `check ${amend ? 'on' : 'off'}`;
    $('amendOpt').setAttribute('aria-checked', String(amend));
    if (amend) {
      post({ type: 'amendToggled', amend: true, currentMessage: msgEl.value });
    } else if (amendFilledWith !== null && msgEl.value === amendFilledWith) {
      msgEl.value = '';
      amendFilledWith = null;
      saveDraft();
    }
  }

  function onToggle(el: HTMLElement, fn: () => void): void {
    el.addEventListener('click', fn);
    el.addEventListener('keydown', (e) => {
      if (e.key === ' ') {
        e.preventDefault();
        fn();
      }
    });
  }

  onToggle($('amendOpt'), () => {
    if (!fixup) setAmend(!amend);
  });
  onToggle($('signOpt'), () => {
    ui.signOff = !ui.signOff;
    persistPrefs();
    applyLayout();
  });
  for (const el of $('checkOpts').querySelectorAll<HTMLElement>('.opt')) {
    const key = el.dataset.check as keyof CommitChecks;
    onToggle(el, () => {
      checks = { ...checks, [key]: !checks[key] };
      renderChecks();
      post({ type: 'commitChecks', checks });
    });
  }

  msgEl.addEventListener('input', saveDraft);
  authorEl.addEventListener('input', saveDraft);

  $('commitBtn').addEventListener('click', mainCommit);
  $('cancelBtn').addEventListener('click', cancel);

  // "Commit ∨" drop-down with the other action.
  function openMenu(): void {
    const r = $('commitMore').getBoundingClientRect();
    menuEl.style.right = `${Math.max(4, window.innerWidth - r.right)}px`;
    menuEl.style.bottom = `${window.innerHeight - r.top + 4}px`;
    menuEl.hidden = false;
    $('altCommit').focus();
  }
  function closeMenu(): void {
    menuEl.hidden = true;
  }
  $('commitMore').addEventListener('click', () => {
    if (menuEl.hidden) openMenu();
    else closeMenu();
  });
  $('altCommit').addEventListener('click', altCommit);
  document.addEventListener('mousedown', (e) => {
    const t = e.target as Node;
    if (!menuEl.hidden && !menuEl.contains(t) && !$('commitMore').contains(t)) closeMenu();
  });
  window.addEventListener('blur', closeMenu);

  // ---------------------------------------------------------------- toolbar

  $('cRollback').addEventListener('click', () => {
    const files = tree.selectedFiles();
    if (files.length) post({ type: 'rollback', paths: files.map((f) => f.path) });
  });
  $('cRefresh').addEventListener('click', () => post({ type: 'refresh' }));
  $('cGroup').addEventListener('click', () => {
    ui.groupByDir = !ui.groupByDir;
    persistPrefs();
    applyLayout();
    tree.render();
    diff.updateFilePos();
  });
  $('cExpand').addEventListener('click', () => tree.expandAll());
  $('cCollapse').addEventListener('click', () => tree.collapseAll());
  $('cHistory').addEventListener('click', () => post({ type: 'history' }));

  document.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      if (!menuEl.hidden) {
        closeMenu();
        $('commitMore').focus();
      } else {
        cancel();
      }
    } else if (primaryMod(e) && e.key === 'Enter') {
      e.preventDefault();
      mainCommit();
    } else if (primaryMod(e) && e.altKey && e.code === 'KeyK') {
      // Commit and Push…; for a fixup Commit and Rebase… (nothing to push before the rebase).
      e.preventDefault();
      e.stopPropagation();
      if (fixup) doCommit(false, true);
      else doCommit(true);
    } else if (primaryMod(e) && e.shiftKey && e.code === 'KeyK') {
      // ⇧⌘K (Push…) waits until the commit dialog is closed, as over a JetBrains modal dialog.
      e.preventDefault();
      e.stopPropagation();
    } else if (e.key === 'F7') {
      e.preventDefault();
      if (e.shiftKey) diff.prev();
      else diff.next();
    } else if (e.key === 'F4' && document.activeElement !== tree.el && diff.path) {
      e.preventDefault();
      diff.openSource();
    }
  });

  // ---------------------------------------------------------------- messages

  function renderBranch(m: StateMessage): void {
    $('cbranch').innerHTML = m.root
      ? `${icon('git-branch')}<span>${esc(m.branch ?? (m.headShort ? `detached at ${m.headShort}` : 'no commits yet'))}</span>${m.merging ? '<span class="merging">merging</span>' : ''}`
      : '';
  }

  function onState(m: StateMessage): void {
    state = m;
    $('iconCss').textContent = m.iconCss;
    renderBranch(m);
    if (m.error) tree.setPlaceholder(m.error, true);
    else if (!m.root) tree.setPlaceholder('No Git repository in this workspace');
    else tree.setData(m.files, m.folderIcon, m.folderOpenIcon, m.truncated);

    const present = new Set(m.files.map((f) => f.path));
    for (const p of [...included]) if (!present.has(p)) included.delete(p);
    // A file committed in part that is no longer a modified one (deleted meanwhile…): unchecked, to be looked at again.
    const kinds = new Map(m.files.map((f) => [f.path, f.kind]));
    for (const p of [...partial.keys()]) {
      const kind = kinds.get(p);
      if (kind === 'modified' || kind === 'renamed') continue;
      partial.delete(p);
      included.delete(p);
    }

    if (pendingInclusion) {
      const { paths } = pendingInclusion;
      pendingInclusion = null;
      applyInclusion(paths);
    } else {
      tree.render();
      const row = tree.selectedRow();
      if (row?.kind === 'file') diff.request(row.file.path);
      else if (!tree.rows.length) diff.showEmpty(m.root && !m.error ? 'No local changes' : '');
      else if (!diff.path) diff.showEmpty('Select a file to view changes');
      updateLegend();
    }
    diff.updateFilePos();
  }

  window.addEventListener('message', (e: MessageEvent<ToWebview>) => {
    const m = e.data;
    switch (m.type) {
      case 'dialogInit':
        applyPrefs(m.prefs);
        pushDefault = m.push;
        fixup = m.fixup ?? null;
        checks = { ...NO_COMMIT_CHECKS, ...m.checks };
        renderChecks();
        msgEl.value = m.message;
        authorEl.value = m.author;
        syncCommitButtons();
        diff.syncButtons();
        applyLayout();
        applyInclusion(m.included);
        focusMessage();
        break;
      case 'include':
        pushDefault = m.push;
        fixup = m.fixup ?? null;
        if (m.message !== undefined) {
          msgEl.value = m.message;
          amendFilledWith = null;
        }
        syncCommitButtons();
        applyInclusion(m.included);
        focusMessage();
        break;
      case 'state':
        onState(m);
        break;
      case 'diff':
        diff.onDiff(m);
        break;
      case 'palette':
        diff.setPalette(m.palette);
        break;
      case 'busy':
        busy = m.busy;
        document.body.classList.toggle('busy', busy);
        $<HTMLButtonElement>('commitBtn').disabled = busy;
        $<HTMLButtonElement>('commitMore').disabled = busy;
        setStatus(busy ? m.label ?? '' : '');
        break;
      case 'amendMessage':
        if (amend && !msgEl.value.trim()) {
          msgEl.value = m.message;
          amendFilledWith = m.message;
          saveDraft();
        }
        break;
      case 'setMessage':
        msgEl.value = m.message;
        amendFilledWith = null;
        saveDraft();
        focusMessage();
        break;
      case 'error':
        setStatus(m.message, true);
        break;
      case 'partialStale': {
        // Nothing was committed: the file is shown again as it is now, its checkboxes kept where they still fit.
        const f = tree.allFiles().find((x) => x.path === m.path);
        if (f) tree.reveal(f);
        diff.reload();
        setStatus(m.message, true);
        break;
      }
    }
  });

  syncCommitButtons();
  applyLayout();
  diff.showEmpty('');
  post({ type: 'ready' });
}
