// Conflicts dialog (a modal window above VS Code), like the JetBrains one: what stopped (merging,
// rebasing, cherry-picking…), the files left in conflict with what each side did to them, and Accept
// Yours / Accept Theirs / Merge… on the right. Several files can be accepted at once; Merge… (also Enter
// and a double-click) takes the focused file to VS Code's three-way merge editor.
import type { ConflictRow, ConflictSide, ToWebview } from '../src/shared/protocol';
import { $, attr, esc, iconHtml, post, primaryMod } from './dom';

const SIDE_TEXT: Record<ConflictSide, string> = { modified: 'Modified', added: 'Added', deleted: 'Deleted' };

export function startConflictsDialog(): void {
  let files: ConflictRow[] = [];
  let selection = new Set<string>();
  let lead: string | undefined;
  let anchor: string | undefined;
  /** An Accept or Merge… went to the extension: wait for the new list. */
  let busy = false;

  document.getElementById('app')!.innerHTML = `
<div class="cf">
  <div class="cf-desc" id="cfDesc"></div>
  <div class="cf-main">
    <div class="cf-table">
      <div class="cf-row cf-head"><span class="cf-name">Name</span><span class="cf-side" id="cfYoursHead">Yours</span><span class="cf-side" id="cfTheirsHead">Theirs</span></div>
      <div class="cf-list" id="cfList" tabindex="0" role="listbox" aria-multiselectable="true" aria-label="Files in conflict" data-vscode-context='{"preventDefaultContextMenuItems":true}'></div>
    </div>
    <div class="cf-buttons">
      <button class="btn secondary" id="cfYours">Accept Yours</button>
      <button class="btn secondary" id="cfTheirs">Accept Theirs</button>
      <button class="btn primary" id="cfMerge">Merge…</button>
    </div>
  </div>
  <div class="push-foot">
    <span class="commit-status" id="cfStatus"></span>
    <span class="spacer"></span>
    <button class="btn secondary" id="cfClose" title="Close (Esc)">Close</button>
  </div>
</div>
<style id="iconCss"></style>`;

  const listEl = $('cfList');

  // ---------------------------------------------------------------- rendering

  function rowHtml(f: ConflictRow): string {
    const sel = selection.has(f.path) ? ' selected' : '';
    const slash = f.path.lastIndexOf('/');
    return `<div class="cf-row${sel}${f.path === lead ? ' lead' : ''}" data-path="${attr(f.path)}" role="option" aria-selected="${!!sel}" title="${attr(f.path)}">`
      + `<span class="cf-name">${iconHtml(f.icon, 'file')}<span class="name">${esc(f.path.slice(slash + 1))}</span>`
      + `<span class="hint">${esc(slash > 0 ? f.path.slice(0, slash) : '')}</span></span>`
      + `<span class="cf-side s-${f.yours}">${SIDE_TEXT[f.yours]}</span>`
      + `<span class="cf-side s-${f.theirs}">${SIDE_TEXT[f.theirs]}</span></div>`;
  }

  function render(): void {
    listEl.innerHTML = files.map(rowHtml).join('');
    listEl.querySelector('.cf-row.lead')?.scrollIntoView({ block: 'nearest' });
    syncButtons();
  }

  const leadFile = () => files.find((f) => f.path === lead);

  function syncButtons(): void {
    const f = leadFile();
    const several = selection.size > 1;
    $<HTMLButtonElement>('cfYours').disabled = busy || !selection.size;
    $<HTMLButtonElement>('cfTheirs').disabled = busy || !selection.size;
    const merge = $<HTMLButtonElement>('cfMerge');
    merge.disabled = busy || !f || !!f.noMerge || several;
    merge.title = several ? 'Merge one file at a time' : f?.noMerge ?? 'Merge in the three-way merge editor (Enter)';
    $('cfStatus').textContent = !several && f?.noMerge ? f.noMerge : '';
  }

  // ---------------------------------------------------------------- selection

  function select(p: string, mode: 'only' | 'range' | 'toggle' = 'only'): void {
    const a = anchor ? files.findIndex((f) => f.path === anchor) : -1;
    if (mode === 'range' && a >= 0) {
      const b = files.findIndex((f) => f.path === p);
      selection = new Set(files.slice(Math.min(a, b), Math.max(a, b) + 1).map((f) => f.path));
    } else if (mode === 'toggle') {
      if (selection.has(p) && selection.size > 1) selection.delete(p);
      else selection.add(p);
      anchor = p;
    } else {
      selection = new Set([p]);
      anchor = p;
    }
    lead = selection.has(p) ? p : [...selection][0];
    render();
  }

  function moveLead(delta: number, extend: boolean): void {
    if (!files.length) return;
    const i = Math.max(0, files.findIndex((f) => f.path === lead));
    select(files[Math.max(0, Math.min(files.length - 1, i + delta))].path, extend ? 'range' : 'only');
  }

  // ---------------------------------------------------------------- actions

  function accept(side: 'yours' | 'theirs'): void {
    if (busy || !selection.size) return;
    busy = true;
    syncButtons();
    post({ type: 'conflictsAccept', paths: files.filter((f) => selection.has(f.path)).map((f) => f.path), side });
  }

  function merge(): void {
    const f = leadFile();
    if (busy || !f || f.noMerge || selection.size > 1) return;
    busy = true;
    syncButtons();
    post({ type: 'conflictsMerge', path: f.path });
  }

  $('cfYours').addEventListener('click', () => accept('yours'));
  $('cfTheirs').addEventListener('click', () => accept('theirs'));
  $('cfMerge').addEventListener('click', merge);
  $('cfClose').addEventListener('click', () => post({ type: 'cancel' }));

  listEl.addEventListener('mousedown', (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>('.cf-row');
    if (!row || e.button !== 0) return;
    select(row.dataset.path!, e.shiftKey ? 'range' : primaryMod(e) ? 'toggle' : 'only');
  });
  listEl.addEventListener('dblclick', (e) => {
    if ((e.target as HTMLElement).closest('.cf-row')) merge();
  });
  listEl.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') moveLead(e.key === 'ArrowUp' ? -1 : 1, e.shiftKey);
    else if (e.key === 'Home' || e.key === 'End') moveLead(e.key === 'Home' ? -files.length : files.length, e.shiftKey);
    else if (primaryMod(e) && e.code === 'KeyA') {
      selection = new Set(files.map((f) => f.path));
      render();
    } else if (e.key === 'Enter' && !primaryMod(e)) merge();
    else return;
    e.preventDefault();
  });
  document.addEventListener('keydown', (e) => {
    if (e.isComposing || e.key !== 'Escape') return;
    e.preventDefault();
    post({ type: 'cancel' });
  });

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
    if (m.type !== 'conflictsInit') return;
    // Where the focused file was: after it is resolved, the one taking its place gets selected.
    const at = Math.max(0, files.findIndex((f) => f.path === lead));
    files = m.files;
    busy = false;
    $('cfDesc').textContent = m.description;
    $('cfYoursHead').textContent = m.yours;
    $('cfTheirsHead').textContent = m.theirs;
    $('iconCss').textContent = m.iconCss;
    const present = new Set(files.map((f) => f.path));
    const wanted = (m.select ?? []).filter((p) => present.has(p));
    selection = new Set(wanted.length ? wanted : [...selection].filter((p) => present.has(p)));
    if (!selection.size && files.length) selection.add(files[Math.min(at, files.length - 1)].path);
    lead = wanted[0] ?? (lead && selection.has(lead) ? lead : [...selection][0]);
    anchor = lead;
    render();
    listEl.focus();
  });

  post({ type: 'ready' });
}
