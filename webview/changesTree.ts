// The changes tree used by the panel and the commit dialog: rows, selection, keyboard, expand/collapse
// and, when the host wants them, inclusion checkboxes.
import type { FileEntry, IconRef } from '../src/shared/protocol';
import { attr, esc, iconHtml, primaryMod } from './dom';
import { ancestorKeys, basename, buildRows, dirname, fileKey, filesInOrder, type Row } from './tree';

export interface TreeUiState {
  groupByDir: boolean;
  collapsed: string[];
  selected?: string;
}

export interface TreeHost {
  /** Tree state owned by the host; the tree changes it and then calls persist(). */
  readonly ui: TreeUiState;
  persist(): void;
  checkboxes(): boolean;
  /** False: files at the top level without "Changes N files" rows (files of a commit). */
  showGroups?: boolean;
  /** Shown when there are no files ("No local changes" by default; '' shows nothing). */
  emptyText?: string;
  /** False: rows carry no context for the VS Code context menu (it is for working-tree changes). */
  contextMenu?: boolean;
  isIncluded(f: FileEntry): boolean;
  setIncluded(files: FileEntry[], on: boolean): void;
  /** The user selected a row (or the selection moved to another row). */
  onSelect(row: Row | undefined): void;
  onOpen(file: FileEntry): void;
  onRollback(files: FileEntry[]): void;
  /** ⌥⌘A: put the selected unversioned files under version control. */
  onAddToVcs(files: FileEntry[]): void;
}

const NO_MENU = JSON.stringify({ preventDefaultContextMenuItems: true });

export function filesOf(row: Row | undefined): FileEntry[] {
  if (!row) return [];
  return row.kind === 'file' ? [row.file] : row.files;
}

export class ChangesTree {
  rows: Row[] = [];
  private files: FileEntry[] = [];
  private folderIcon?: IconRef;
  private folderOpenIcon?: IconRef;
  private truncated = 0;
  /** Shown instead of the rows (no repository, git error). */
  private placeholder: { text: string; error: boolean } | null = null;

  constructor(readonly el: HTMLElement, private readonly host: TreeHost) {
    el.addEventListener('click', (e) => {
      const target = e.target as HTMLElement;
      const row = this.rowOf(target);
      if (!row) return;
      const action = target.closest('[data-action]')?.getAttribute('data-action');
      if (action === 'toggle') this.toggleInclusion(row);
      else if (action === 'twisty') this.toggleExpanded(row);
      else this.select(row.key);
    });
    el.addEventListener('dblclick', (e) => {
      const target = e.target as HTMLElement;
      if (target.closest('[data-action]')) return;
      const row = this.rowOf(target);
      if (!row) return;
      this.select(row.key);
      this.openSelected();
    });
    el.addEventListener('contextmenu', (e) => {
      const row = this.rowOf(e.target as HTMLElement);
      if (row && row.key !== this.host.ui.selected) this.select(row.key);
    });
    el.addEventListener('keydown', (e) => this.onKeyDown(e));
  }

  setData(files: FileEntry[], folderIcon: IconRef | undefined, folderOpenIcon: IconRef | undefined, truncated: number): void {
    this.files = files;
    this.folderIcon = folderIcon;
    this.folderOpenIcon = folderOpenIcon;
    this.truncated = truncated;
    this.placeholder = null;
  }

  setPlaceholder(text: string, error = false): void {
    this.files = [];
    this.placeholder = { text, error };
  }

  /** All files in display order, collapsed nodes included. */
  allFiles(): FileEntry[] {
    return filesInOrder(this.files, this.host.ui.groupByDir);
  }

  selectedRow(): Row | undefined {
    return this.rows.find((r) => r.key === this.host.ui.selected);
  }

  selectedFiles(): FileEntry[] {
    return filesOf(this.selectedRow());
  }

  /** Rebuilds the rows. A selection that no longer exists moves to the first file. */
  render(): void {
    const ui = this.host.ui;
    if (this.placeholder) {
      this.rows = [];
      this.el.innerHTML = `<div class="placeholder${this.placeholder.error ? ' error' : ''}">${esc(this.placeholder.text)}</div>`;
      return;
    }
    this.rows = buildRows(this.files, ui.groupByDir, new Set(ui.collapsed), false, this.host.showGroups !== false);
    if (!this.rows.length) {
      const text = this.host.emptyText ?? 'No local changes';
      this.el.innerHTML = text ? `<div class="placeholder">${esc(text)}</div>` : '';
      return;
    }
    if (!this.selectedRow()) ui.selected = this.rows.find((r) => r.kind === 'file')?.key ?? this.rows[0].key;
    const more = this.truncated ? `<div class="placeholder small">…and ${this.truncated} more unversioned files</div>` : '';
    this.el.innerHTML = this.rows.map((r) => this.rowHtml(r)).join('') + more;
  }

  select(key: string): void {
    this.host.ui.selected = key;
    this.host.persist();
    this.updateSelectionDom();
    this.host.onSelect(this.selectedRow());
  }

  /** Expands the nodes above a file and selects it. */
  reveal(file: FileEntry): void {
    const ui = this.host.ui;
    const collapsed = new Set(ui.collapsed);
    for (const k of ancestorKeys(file, ui.groupByDir)) collapsed.delete(k);
    ui.collapsed = [...collapsed];
    this.render();
    this.select(fileKey(file.path));
  }

  expandAll(): void {
    this.host.ui.collapsed = [];
    this.host.persist();
    this.render();
  }

  collapseAll(): void {
    const ui = this.host.ui;
    const showGroups = this.host.showGroups !== false;
    ui.collapsed = buildRows(this.files, ui.groupByDir, new Set(), true, showGroups)
      .filter((r) => r.kind !== 'file').map((r) => r.key);
    const sel = this.selectedRow();
    if (sel?.kind === 'file' && showGroups) ui.selected = `g:${sel.file.group}`;
    this.host.persist();
    this.render();
  }

  checkState(files: FileEntry[]): 'on' | 'off' | 'mixed' {
    let on = 0;
    for (const f of files) if (this.host.isIncluded(f)) on++;
    return on === 0 ? 'off' : on === files.length ? 'on' : 'mixed';
  }

  focus(): void {
    this.el.focus();
  }

  // ---------------------------------------------------------------- internals

  private rowOf(target: HTMLElement): Row | undefined {
    const rowEl = target.closest<HTMLElement>('.row');
    return rowEl ? this.rows.find((r) => r.key === rowEl.dataset.key) : undefined;
  }

  private rowHtml(r: Row): string {
    const ui = this.host.ui;
    const checks = this.host.checkboxes();
    const sel = r.key === ui.selected ? ' selected' : '';
    if (r.kind === 'file') {
      const f = r.file;
      let hint = ui.groupByDir ? '' : dirname(f.path);
      if (f.kind === 'renamed' && f.origPath) hint += `${hint ? '  ' : ''}moved from ${f.origPath}`;
      const ctx = this.host.contextMenu === false ? NO_MENU
        : JSON.stringify({ webviewSection: 'file', path: f.path, group: f.group, preventDefaultContextMenuItems: true });
      const check = checks ? `<span class="check ${this.host.isIncluded(f) ? 'on' : 'off'}" data-action="toggle"></span>` : '';
      return `<div class="row file kind-${f.kind}${sel}" data-key="${attr(r.key)}" style="--depth:${r.depth}" data-vscode-context="${attr(ctx)}" role="treeitem">`
        + `<span class="twisty"></span>${check}`
        + `${iconHtml(f.icon, 'file')}<span class="name">${esc(basename(f.path))}</span><span class="hint">${esc(hint)}</span></div>`;
    }
    const count = `${r.files.length} file${r.files.length === 1 ? '' : 's'}`;
    const folder = r.kind === 'dir'
      ? iconHtml(r.expanded ? this.folderOpenIcon ?? this.folderIcon : this.folderIcon, r.expanded ? 'folder-opened' : 'folder')
      : '';
    const ctx = this.host.contextMenu === false ? NO_MENU : JSON.stringify({
      webviewSection: 'node',
      nodeKind: r.kind,
      group: r.group,
      dir: r.kind === 'dir' ? r.dir : '',
      multi: r.files.length > 1,
      preventDefaultContextMenuItems: true,
    });
    const check = checks ? `<span class="check ${this.checkState(r.files)}" data-action="toggle"></span>` : '';
    return `<div class="row ${r.kind}${sel}" data-key="${attr(r.key)}" style="--depth:${r.depth}" data-vscode-context="${attr(ctx)}" role="treeitem" aria-expanded="${r.expanded}">`
      + `<span class="twisty codicon codicon-chevron-${r.expanded ? 'down' : 'right'}" data-action="twisty"></span>`
      + `${check}${folder}<span class="name">${esc(r.label)}</span><span class="hint">${count}</span></div>`;
  }

  private updateSelectionDom(): void {
    this.el.querySelectorAll('.row.selected').forEach((el) => el.classList.remove('selected'));
    const key = this.host.ui.selected;
    const el = key ? this.el.querySelector<HTMLElement>(`.row[data-key="${CSS.escape(key)}"]`) : null;
    el?.classList.add('selected');
    el?.scrollIntoView({ block: 'nearest' });
  }

  private toggleExpanded(row: Row, expand?: boolean): void {
    if (row.kind === 'file') return;
    const ui = this.host.ui;
    const set = new Set(ui.collapsed);
    if (expand ?? !row.expanded) set.delete(row.key);
    else set.add(row.key);
    ui.collapsed = [...set];
    this.host.persist();
    this.render();
  }

  private toggleInclusion(row: Row): void {
    if (!this.host.checkboxes()) return;
    const files = filesOf(row);
    const turnOn = row.kind === 'file' ? !this.host.isIncluded(row.file) : this.checkState(files) !== 'on';
    this.host.setIncluded(files, turnOn);
    this.render();
  }

  private moveSelection(delta: number): void {
    if (!this.rows.length) return;
    const i = this.rows.findIndex((r) => r.key === this.host.ui.selected);
    const next = Math.max(0, Math.min(this.rows.length - 1, (i < 0 ? 0 : i) + delta));
    this.select(this.rows[next].key);
  }

  private openSelected(): void {
    const row = this.selectedRow();
    if (row?.kind === 'file') this.host.onOpen(row.file);
    else if (row) this.toggleExpanded(row);
  }

  private onKeyDown(e: KeyboardEvent): void {
    const row = this.selectedRow();
    let handled = true;
    if (primaryMod(e) && e.altKey && e.code === 'KeyZ') {
      const files = this.selectedFiles();
      if (files.length) this.host.onRollback(files);
    } else if (primaryMod(e) && e.altKey && e.code === 'KeyA') {
      const files = this.selectedFiles().filter((f) => f.kind === 'unversioned');
      if (files.length) this.host.onAddToVcs(files);
    } else if (e.key === 'ArrowDown') this.moveSelection(1);
    else if (e.key === 'ArrowUp') this.moveSelection(-1);
    else if (e.key === 'PageDown') this.moveSelection(10);
    else if (e.key === 'PageUp') this.moveSelection(-10);
    else if (e.key === 'Home') this.moveSelection(-this.rows.length);
    else if (e.key === 'End') this.moveSelection(this.rows.length);
    else if (e.key === 'ArrowRight') {
      if (row && row.kind !== 'file' && !row.expanded) this.toggleExpanded(row, true);
      else this.moveSelection(1);
    } else if (e.key === 'ArrowLeft') {
      if (row && row.kind !== 'file' && row.expanded) this.toggleExpanded(row, false);
      else if (row) {
        const i = this.rows.indexOf(row);
        for (let j = i - 1; j >= 0; j--) {
          if (this.rows[j].depth < row.depth) {
            this.select(this.rows[j].key);
            break;
          }
        }
      }
    } else if (e.key === ' ' && this.host.checkboxes()) {
      if (row) this.toggleInclusion(row);
    } else if (e.key === 'Enter' || e.key === 'F4') this.openSelected();
    else handled = false;
    if (handled) e.preventDefault();
  }
}
