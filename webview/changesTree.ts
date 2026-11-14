// The changes tree used by the panel, the commit dialog, the Log and the diff window: rows, selection
// (one row, or several with Shift / ⌘-click like JetBrains), keyboard, expand/collapse and, when the
// host wants them, inclusion checkboxes.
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
  /** The group row is a JetBrains root node: a folder and "N files", no group name (Push dialog). */
  rootRow?: boolean;
  /** Shown when there are no files ("No local changes" by default; '' shows nothing). */
  emptyText?: string;
  /** False: rows carry no context for the VS Code context menu (it is for working-tree changes). */
  contextMenu?: boolean;
  isIncluded(f: FileEntry): boolean;
  /** Included with some of its changes left out (unchecked in the diff): the checkbox shows "partly". */
  isPartial?(f: FileEntry): boolean;
  setIncluded(files: FileEntry[], on: boolean): void;
  /** The user selected a row (or the selection moved to another row). */
  onSelect(row: Row | undefined): void;
  onOpen(file: FileEntry): void;
  onRollback(files: FileEntry[]): void;
  /** ⌥⌘A: put the selected unversioned files under version control. */
  onAddToVcs(files: FileEntry[]): void;
  /** Delete key: delete the selected files (asks first). */
  onDelete?(files: FileEntry[]): void;
  /** "Resolve" on the Merge Conflicts group, as in JetBrains: the Conflicts dialog (Local Changes only). */
  onResolve?(): void;
  /**
   * The context of a row for VS Code's context menu, instead of the one of working-tree changes (the
   * files of a commit in the Log); the menu then always gets the files of the whole selection (`paths`).
   */
  rowContext?(row: Row): Record<string, unknown>;
  /** F4 (Jump to Source) when it differs from Enter (the files of a commit: Enter shows the diff). */
  onSource?(files: FileEntry[]): void;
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
  /** Selected rows; the lead one (`ui.selected`) is the one shown in the diff. */
  private selection = new Set<string>();
  /** Where a Shift range starts. */
  private anchor?: string;

  constructor(readonly el: HTMLElement, private readonly host: TreeHost) {
    el.addEventListener('click', (e) => {
      const target = e.target as HTMLElement;
      const row = this.rowOf(target);
      if (!row) return;
      const action = target.closest('[data-action]')?.getAttribute('data-action');
      if (action === 'toggle') this.toggleInclusion(row);
      else if (action === 'twisty') this.toggleExpanded(row);
      else if (action === 'resolve') this.host.onResolve?.();
      else if (e.shiftKey) this.selectRange(row.key, primaryMod(e));
      else if (primaryMod(e)) this.toggleSelected(row.key);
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
      const rowEl = (e.target as HTMLElement).closest<HTMLElement>('.row');
      const row = this.rowOf(e.target as HTMLElement);
      if (!row || !rowEl) return;
      if (!this.isSelected(row.key)) this.select(row.key);
      // VS Code reads data-vscode-context after this handler: let the menu act on the whole selection.
      if (this.host.rowContext) {
        const paths = this.selectedFiles().map((f) => f.path);
        rowEl.dataset.vscodeContext = JSON.stringify({ ...this.host.rowContext(row), paths, multi: paths.length > 1, preventDefaultContextMenuItems: true });
      } else if (this.host.contextMenu !== false && this.selection.size > 1) {
        const paths = this.selectedFiles().map((f) => f.path);
        const ctx = JSON.parse(rowEl.dataset.vscodeContext ?? '{}');
        rowEl.dataset.vscodeContext = JSON.stringify({ ...ctx, paths, multi: paths.length > 1, selection: true });
      }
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

  /** Files of all selected rows (a folder or group row stands for its files), in display order. */
  selectedFiles(): FileEntry[] {
    const rows = this.rows.filter((r) => this.isSelected(r.key));
    if (rows.length <= 1) return filesOf(this.selectedRow());
    const seen = new Set<string>();
    const out: FileEntry[] = [];
    for (const r of rows) {
      for (const f of filesOf(r)) {
        if (!seen.has(f.path)) {
          seen.add(f.path);
          out.push(f);
        }
      }
    }
    return out;
  }

  isSelected(key: string): boolean {
    return key === this.host.ui.selected || this.selection.has(key);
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
    const keys = new Set(this.rows.map((r) => r.key));
    for (const k of [...this.selection]) if (!keys.has(k)) this.selection.delete(k);
    if (!this.selection.has(ui.selected!)) this.selection = new Set([ui.selected!]);
    const more = this.truncated ? `<div class="placeholder small">…and ${this.truncated} more unversioned files</div>` : '';
    this.el.innerHTML = this.rows.map((r) => this.rowHtml(r)).join('') + more;
  }

  /** Selects just this row. */
  select(key: string): void {
    this.selection = new Set([key]);
    this.anchor = key;
    this.setLead(key);
  }

  /** Shift-click / Shift+arrows: the rows from the anchor to this one (added to the selection with ⌘). */
  selectRange(key: string, add = false): void {
    const from = this.rows.findIndex((r) => r.key === (this.anchor ?? this.host.ui.selected));
    const to = this.rows.findIndex((r) => r.key === key);
    if (to < 0) return;
    const range = this.rows.slice(Math.min(from < 0 ? to : from, to), Math.max(from, to) + 1).map((r) => r.key);
    this.selection = new Set(add ? [...this.selection, ...range] : range);
    this.setLead(key);
  }

  /** ⌘-click: adds or removes one row. */
  toggleSelected(key: string): void {
    if (this.isSelected(key) && this.selection.size > 1) {
      this.selection.delete(key);
      const last = this.rows.filter((r) => this.selection.has(r.key)).at(-1);
      this.anchor = key;
      if (key === this.host.ui.selected && last) this.setLead(last.key);
      else this.updateSelectionDom();
      return;
    }
    this.selection.add(key);
    this.anchor = key;
    this.setLead(key);
  }

  selectAll(): void {
    if (!this.rows.length) return;
    this.selection = new Set(this.rows.map((r) => r.key));
    this.anchor = this.rows[0].key;
    this.setLead(this.host.ui.selected ?? this.rows[0].key);
  }

  private setLead(key: string): void {
    this.host.ui.selected = key;
    this.selection.add(key);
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
    let partly = false;
    for (const f of files) {
      if (!this.host.isIncluded(f)) continue;
      on++;
      if (this.host.isPartial?.(f)) partly = true;
    }
    return on === 0 ? 'off' : on === files.length && !partly ? 'on' : 'mixed';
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
    const sel = this.isSelected(r.key) ? ' selected' : '';
    if (r.kind === 'file') {
      const f = r.file;
      let hint = ui.groupByDir ? '' : dirname(f.path);
      if (f.kind === 'renamed' && f.origPath) hint += `${hint ? '  ' : ''}moved from ${f.origPath}`;
      const ctx = this.host.rowContext ? JSON.stringify({ ...this.host.rowContext(r), paths: [f.path], preventDefaultContextMenuItems: true })
        : this.host.contextMenu === false ? NO_MENU
          : JSON.stringify({ webviewSection: 'file', path: f.path, group: f.group, preventDefaultContextMenuItems: true });
      const check = checks ? `<span class="check ${this.checkState([f])}" data-action="toggle"></span>` : '';
      return `<div class="row file kind-${f.kind}${sel}" data-key="${attr(r.key)}" style="--depth:${r.depth}" data-vscode-context="${attr(ctx)}" role="treeitem">`
        + `<span class="twisty"></span>${check}`
        + `${iconHtml(f.icon, 'file')}<span class="name">${esc(basename(f.path))}</span><span class="hint">${esc(hint)}</span></div>`;
    }
    const count = `${r.files.length} file${r.files.length === 1 ? '' : 's'}`;
    const asRoot = r.kind === 'group' && !!this.host.rootRow;
    const folder = r.kind === 'dir' || asRoot
      ? iconHtml(r.expanded ? this.folderOpenIcon ?? this.folderIcon : this.folderIcon, r.expanded ? 'folder-opened' : 'folder')
      : '';
    const name = asRoot ? '' : `<span class="name">${esc(r.label)}</span>`;
    const ctx = this.host.rowContext
      ? JSON.stringify({ ...this.host.rowContext(r), paths: r.files.map((x) => x.path), multi: r.files.length > 1, preventDefaultContextMenuItems: true })
      : this.host.contextMenu === false ? NO_MENU : JSON.stringify({
      webviewSection: 'node',
      nodeKind: r.kind,
      group: r.group,
      dir: r.kind === 'dir' ? r.dir : '',
      multi: r.files.length > 1,
      preventDefaultContextMenuItems: true,
    });
    const check = checks ? `<span class="check ${this.checkState(r.files)}" data-action="toggle"></span>` : '';
    const resolve = r.kind === 'group' && r.group === 'conflicts' && this.host.onResolve
      ? '<a class="group-link" data-action="resolve" title="Resolve Conflicts…">Resolve</a>' : '';
    return `<div class="row ${r.kind}${sel}" data-key="${attr(r.key)}" style="--depth:${r.depth}" data-vscode-context="${attr(ctx)}" role="treeitem" aria-expanded="${r.expanded}">`
      + `<span class="twisty codicon codicon-chevron-${r.expanded ? 'down' : 'right'}" data-action="twisty"></span>`
      + `${check}${folder}${name}<span class="hint">${count}</span>${resolve}</div>`;
  }

  private updateSelectionDom(): void {
    for (const el of this.el.querySelectorAll<HTMLElement>('.row')) {
      el.classList.toggle('selected', this.isSelected(el.dataset.key ?? ''));
    }
    const key = this.host.ui.selected;
    const el = key ? this.el.querySelector<HTMLElement>(`.row[data-key="${CSS.escape(key)}"]`) : null;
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

  /**
   * A checkbox click toggles its row; Space toggles every selected row the same way. Anything not wholly
   * checked (a file committed in part too) becomes checked, as in JetBrains.
   */
  private toggleInclusion(row: Row, wholeSelection = false): void {
    if (!this.host.checkboxes()) return;
    const files = wholeSelection && this.isSelected(row.key) ? this.selectedFiles() : filesOf(row);
    this.host.setIncluded(files, this.checkState(files) !== 'on');
    this.render();
  }

  private moveSelection(delta: number, extend = false): void {
    if (!this.rows.length) return;
    const i = this.rows.findIndex((r) => r.key === this.host.ui.selected);
    const next = this.rows[Math.max(0, Math.min(this.rows.length - 1, (i < 0 ? 0 : i) + delta))].key;
    if (extend) this.selectRange(next);
    else this.select(next);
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
    } else if (primaryMod(e) && !e.altKey && e.code === 'KeyA') this.selectAll();
    else if ((e.key === 'Delete' || (e.key === 'Backspace' && primaryMod(e))) && this.host.onDelete) {
      const files = this.selectedFiles();
      if (files.length) this.host.onDelete(files);
    } else if (e.key === 'ArrowDown') this.moveSelection(1, e.shiftKey);
    else if (e.key === 'ArrowUp') this.moveSelection(-1, e.shiftKey);
    else if (e.key === 'PageDown') this.moveSelection(10, e.shiftKey);
    else if (e.key === 'PageUp') this.moveSelection(-10, e.shiftKey);
    else if (e.key === 'Home') this.moveSelection(-this.rows.length, e.shiftKey);
    else if (e.key === 'End') this.moveSelection(this.rows.length, e.shiftKey);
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
      if (row) this.toggleInclusion(row, true);
    } else if (e.key === 'F4' && this.host.onSource) {
      const files = this.selectedFiles();
      if (files.length) this.host.onSource(files);
    } else if (e.key === 'Enter' || e.key === 'F4') this.openSelected();
    else handled = false;
    if (handled) e.preventDefault();
  }
}
