// Stash tab of the Git panel, like the Stash tab of JetBrains IDEs: stashes on the left, each opening
// into its files, and the diff of the selected file on the right.
import type {
  DiffMessage, DiffMode, FileEntry, StashAction, StashEntry, SyntaxPalette, ToWebview,
} from '../src/shared/protocol';
import { DiffPane } from './diffPane';
import { $, attr, dateTime, dragHandle, esc, iconHtml, post, tb } from './dom';
import { basename, dirname } from './tree';

export interface StashUiState {
  leftWidth: number;
  mode: DiffMode;
  collapse: boolean;
  /** Hashes of the stashes shown opened. */
  expanded: string[];
}

export const defaultStashUi = (): StashUiState => ({ leftWidth: 420, mode: 'unified', collapse: true, expanded: [] });

type Row =
  | { kind: 'stash'; key: string; stash: StashEntry; expanded: boolean }
  | { kind: 'file'; key: string; stash: StashEntry; file: FileEntry }
  | { kind: 'note'; key: string; text: string };

export class StashView {
  private stashes: StashEntry[] | null = null;
  /** Files of each stash by its hash, once asked for. */
  private files = new Map<string, { files: FileEntry[]; error?: string } | 'loading'>();
  private rows: Row[] = [];
  private selected?: string;
  /** Stash of the file shown in the diff. */
  private diffStash?: string;
  private started = false;
  private readonly tree: HTMLElement;
  private readonly diff: DiffPane;

  constructor(private readonly host: HTMLElement, private readonly ui: StashUiState, private readonly persist: () => void) {
    host.innerHTML = `
<div class="layout stash-layout" id="stLayout">
  <div class="left">
    <div class="vtoolbar">
      ${tb('stRefresh', 'refresh', 'Refresh')}
      ${tb('stCreate', 'git-stash', 'Stash Changes…')}
      ${tb('stApply', 'git-stash-apply', 'Apply Stash')}
      ${tb('stPop', 'git-stash-pop', 'Pop Stash')}
      ${tb('stDrop', 'trash', 'Drop Stash…')}
      <div class="vsep"></div>
      ${tb('stExpand', 'expand-all', 'Expand All')}
      ${tb('stCollapse', 'collapse-all', 'Collapse All')}
      <div class="vsep"></div>
      ${tb('stClear', 'clear-all', 'Clear All Stashes…')}
    </div>
    <div class="changes">
      <div class="tree" id="stTree" tabindex="0" role="tree" data-vscode-context='{"preventDefaultContextMenuItems":true}'></div>
    </div>
  </div>
  <div class="splitter" id="stSplit"></div>
  <div class="right"><div id="stDiff"></div></div>
</div>
<style id="stIconCss"></style>`;
    this.tree = $('stTree');
    this.diff = new DiffPane($('stDiff'), {
      prefs: ui,
      persist,
      enabled: () => true,
      files: () => this.filesOf(this.diffStash),
      gotoFile: (f) => this.diffStash && this.select(`f:${this.diffStash}:${f.path}`, true),
      fetch: (path, requestId) => {
        if (this.diffStash) post({ type: 'stashDiff', hash: this.diffStash, path, requestId });
      },
    });
    this.diff.showEmpty('Select a file to view changes');
    this.bind();
    this.applyLayout();
  }

  /** The tab became visible: load the list the first time. */
  show(): void {
    if (!this.started) {
      this.started = true;
      post({ type: 'stashList' });
    }
  }

  focus(): void {
    this.tree.focus();
  }

  setPalette(palette: SyntaxPalette): void {
    this.diff.setPalette(palette);
  }

  onDiff(m: DiffMessage): void {
    this.diff.onDiff(m);
  }

  /** Handles the Stash tab's messages; false for anything else. */
  onMessage(m: ToWebview): boolean {
    switch (m.type) {
      case 'stashes': {
        this.stashes = m.stashes;
        const hashes = new Set(m.stashes.map((s) => s.hash));
        for (const h of [...this.files.keys()]) if (!hashes.has(h)) this.files.delete(h);
        this.ui.expanded = this.ui.expanded.filter((h) => hashes.has(h));
        for (const h of this.ui.expanded) this.loadFiles(h);
        this.render();
        if (this.diffStash && !hashes.has(this.diffStash)) {
          this.diffStash = undefined;
          this.diff.showEmpty('Select a file to view changes');
        }
        return true;
      }
      case 'stashFiles':
        $('stIconCss').textContent += m.iconCss;
        this.files.set(m.hash, { files: m.files, error: m.error });
        this.render();
        return true;
      case 'stashChanged':
        if (this.started) post({ type: 'stashList' });
        return true;
      default:
        return false;
    }
  }

  // ---------------------------------------------------------------- rows

  private filesOf(hash: string | undefined): FileEntry[] {
    const entry = hash ? this.files.get(hash) : undefined;
    return entry && entry !== 'loading' ? entry.files : [];
  }

  private loadFiles(hash: string): void {
    if (this.files.has(hash)) return;
    this.files.set(hash, 'loading');
    post({ type: 'stashFilesRequest', hash });
  }

  private buildRows(): Row[] {
    const rows: Row[] = [];
    const expanded = new Set(this.ui.expanded);
    for (const s of this.stashes ?? []) {
      const open = expanded.has(s.hash);
      rows.push({ kind: 'stash', key: `s:${s.hash}`, stash: s, expanded: open });
      if (!open) continue;
      const entry = this.files.get(s.hash);
      if (!entry || entry === 'loading') rows.push({ kind: 'note', key: `n:${s.hash}`, text: 'Loading…' });
      else if (entry.error) rows.push({ kind: 'note', key: `n:${s.hash}`, text: entry.error });
      else for (const f of entry.files) rows.push({ kind: 'file', key: `f:${s.hash}:${f.path}`, stash: s, file: f });
    }
    return rows;
  }

  private render(): void {
    this.rows = this.buildRows();
    if (!this.stashes) {
      this.tree.innerHTML = '';
      return;
    }
    if (!this.rows.length) {
      this.tree.innerHTML = '<div class="placeholder">No stashes</div>';
      return;
    }
    if (!this.rows.some((r) => r.key === this.selected)) this.selected = this.rows[0].key;
    this.tree.innerHTML = this.rows.map((r) => this.rowHtml(r)).join('');
  }

  private rowHtml(r: Row): string {
    const sel = r.key === this.selected ? ' selected' : '';
    if (r.kind === 'note') {
      return `<div class="row note" data-key="${attr(r.key)}" style="--depth:1"><span class="twisty"></span><span class="hint">${esc(r.text)}</span></div>`;
    }
    if (r.kind === 'stash') {
      const s = r.stash;
      const when = dateTime(s.time);
      const ctx = JSON.stringify({ webviewSection: 'stash', hash: s.hash, preventDefaultContextMenuItems: true });
      return `<div class="row stash-row${sel}" data-key="${attr(r.key)}" style="--depth:0" role="treeitem" aria-expanded="${r.expanded}" data-vscode-context="${attr(ctx)}">`
        + `<span class="twisty codicon codicon-chevron-${r.expanded ? 'down' : 'right'}" data-action="twisty"></span>`
        + `<span class="icon codicon codicon-git-stash"></span>`
        + `<span class="name" title="${attr(s.message)}">${esc(s.message)}</span>`
        + `<span class="hint">${esc(s.ref)}  ${when}</span></div>`;
    }
    const f = r.file;
    let hint = dirname(f.path);
    if (f.kind === 'renamed' && f.origPath) hint += `${hint ? '  ' : ''}moved from ${f.origPath}`;
    const ctx = JSON.stringify({ webviewSection: 'stashFile', hash: r.stash.hash, path: f.path, preventDefaultContextMenuItems: true });
    return `<div class="row file kind-${f.kind}${sel}" data-key="${attr(r.key)}" style="--depth:1" role="treeitem" data-vscode-context="${attr(ctx)}">`
      + `<span class="twisty"></span>${iconHtml(f.icon, 'file')}<span class="name">${esc(basename(f.path))}</span>`
      + `<span class="hint">${esc(hint)}</span></div>`;
  }

  private rowOf(target: EventTarget | null): Row | undefined {
    const el = (target as HTMLElement | null)?.closest<HTMLElement>('.row');
    return el ? this.rows.find((r) => r.key === el.dataset.key) : undefined;
  }

  private select(key: string, reveal = false): void {
    if (reveal && key.startsWith('f:')) {
      const hash = key.split(':')[1];
      if (!this.ui.expanded.includes(hash)) this.toggle(hash, true);
    }
    this.selected = key;
    for (const el of this.tree.querySelectorAll<HTMLElement>('.row')) el.classList.toggle('selected', el.dataset.key === key);
    this.tree.querySelector('.row.selected')?.scrollIntoView({ block: 'nearest' });
    const row = this.rows.find((r) => r.key === key);
    if (row?.kind === 'file') {
      this.diffStash = row.stash.hash;
      this.diff.request(row.file.path);
    } else if (row?.kind === 'stash') {
      this.loadFiles(row.stash.hash);
    }
  }

  private toggle(hash: string, open?: boolean): void {
    const set = new Set(this.ui.expanded);
    const willOpen = open ?? !set.has(hash);
    if (willOpen) set.add(hash);
    else set.delete(hash);
    this.ui.expanded = [...set];
    this.persist();
    if (willOpen) this.loadFiles(hash);
    this.render();
  }

  /** The stash of the selected row (a stash or one of its files). */
  private selectedStash(): StashEntry | undefined {
    const row = this.rows.find((r) => r.key === this.selected);
    return row && row.kind !== 'note' ? row.stash : undefined;
  }

  private act(action: StashAction): void {
    const stash = this.selectedStash();
    if (stash) post({ type: 'stashAction', action, hash: stash.hash });
  }

  // ---------------------------------------------------------------- events

  private bind(): void {
    const tree = this.tree;
    tree.addEventListener('click', (e) => {
      const row = this.rowOf(e.target);
      if (!row || row.kind === 'note') return;
      if (row.kind === 'stash' && (e.target as HTMLElement).closest('[data-action="twisty"]')) this.toggle(row.stash.hash);
      else this.select(row.key);
    });
    tree.addEventListener('dblclick', (e) => {
      const row = this.rowOf(e.target);
      if (row?.kind === 'stash') this.toggle(row.stash.hash);
      else if (row?.kind === 'file') post({ type: 'stashAction', action: 'showDiff', hash: row.stash.hash, path: row.file.path });
    });
    tree.addEventListener('contextmenu', (e) => {
      const row = this.rowOf(e.target);
      if (row && row.kind !== 'note' && row.key !== this.selected) this.select(row.key);
    });
    tree.addEventListener('keydown', (e) => {
      const i = this.rows.findIndex((r) => r.key === this.selected);
      const row = this.rows[i];
      const move = (d: number) => {
        for (let j = i + d; j >= 0 && j < this.rows.length; j += d) {
          if (this.rows[j].kind !== 'note') return this.select(this.rows[j].key);
        }
      };
      let handled = true;
      if (e.key === 'ArrowDown') move(1);
      else if (e.key === 'ArrowUp') move(-1);
      else if (e.key === 'ArrowRight' && row?.kind === 'stash' && !row.expanded) this.toggle(row.stash.hash, true);
      else if (e.key === 'ArrowLeft' && row?.kind === 'stash' && row.expanded) this.toggle(row.stash.hash, false);
      else if (e.key === 'ArrowLeft' && row?.kind === 'file') this.select(`s:${row.stash.hash}`);
      else if (e.key === 'Enter' && row?.kind === 'stash') this.toggle(row.stash.hash);
      else if (e.key === 'Enter' && row?.kind === 'file') post({ type: 'stashAction', action: 'showDiff', hash: row.stash.hash, path: row.file.path });
      else if (e.key === 'Delete' && row?.kind === 'stash') this.act('drop');
      else handled = false;
      if (handled) e.preventDefault();
    });

    $('stRefresh').addEventListener('click', () => post({ type: 'stashList' }));
    $('stCreate').addEventListener('click', () => post({ type: 'stashAction', action: 'create' }));
    $('stApply').addEventListener('click', () => this.act('apply'));
    $('stPop').addEventListener('click', () => this.act('pop'));
    $('stDrop').addEventListener('click', () => this.act('drop'));
    $('stClear').addEventListener('click', () => post({ type: 'stashAction', action: 'clear' }));
    $('stExpand').addEventListener('click', () => {
      this.ui.expanded = (this.stashes ?? []).map((s) => s.hash);
      this.persist();
      for (const h of this.ui.expanded) this.loadFiles(h);
      this.render();
    });
    $('stCollapse').addEventListener('click', () => {
      this.ui.expanded = [];
      this.persist();
      this.render();
    });

    let start = 0;
    dragHandle($('stSplit'), () => {
      start = this.ui.leftWidth;
    }, (dx) => {
      this.ui.leftWidth = Math.max(240, Math.min(window.innerWidth - 260, start + dx));
      this.applyLayout();
    }, this.persist);
  }

  private applyLayout(): void {
    $('stLayout').style.setProperty('--left-width', `${this.ui.leftWidth}px`);
  }
}

