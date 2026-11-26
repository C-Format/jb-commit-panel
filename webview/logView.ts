// Log tab of the Git panel, like the Log of JetBrains IDEs: branches on the left, the commit graph in
// the middle, the selected commit's changed files and details on the right.
import type {
  CommitDetails, FileEntry, IconRef, LogCommit, LogFilter, LogPickKind, RefsInfo, ToWebview,
} from '../src/shared/protocol';
import { ChangesTree } from './changesTree';
import { $, attr, dateFmt, dateTime, dragHandle, esc, icon, isMac, post, primaryMod, tb, timeFmt } from './dom';
import { DOT_ROW, GraphBuilder, graphSvg, type GraphRow } from './graph';
import { openPopup, type Popup, type PopupItem, togglePopup } from './popup';

const PAGE = 1000;
const ROW_HEIGHT = 24;
/** Several selected commits: the details of up to this many are listed. */
const MAX_INFO = 50;
/** Values of a filter in the Recent group of its drop-down. */
const MAX_RECENT = 5;
/** A filter's value on its button is cut to this many characters (JB style). */
const MAX_LABEL = 20;

type RecentKey = 'branches' | 'users' | 'paths';

/** Date filter presets: the label on the button and git's --since. */
const DATE_PRESETS: Array<[label: string, since: string]> = [
  ['Last 24 hours', '24 hours ago'],
  ['Last 7 days', '7 days ago'],
  ['Last 30 days', '30 days ago'],
  ['Last year', '1 year ago'],
];

export interface LogUiState {
  branchesVisible: boolean;
  branchesWidth: number;
  detailsWidth: number;
  /** Share of the details pane height taken by the changed files. */
  filesShare: number;
  filesGroupByDir: boolean;
  /** Collapsed nodes of the Branches tree. */
  branchesCollapsed: string[];
  /** The Tags group of the Branches pane is open (closed at first: there may be many). */
  tagsExpanded?: boolean;
  filter: LogFilter;
  /** Filter values used lately, newest first: the Recent group of the Branch, User and Paths drop-downs. */
  recent?: Partial<Record<RecentKey, string[][]>>;
}

export const defaultLogUi = (): LogUiState => ({
  branchesVisible: true,
  branchesWidth: 240,
  detailsWidth: 360,
  filesShare: 0.55,
  filesGroupByDir: true,
  branchesCollapsed: [],
  filter: { text: '', regex: false, matchCase: false },
});

interface BranchNode {
  key: string;
  label: string;
  /** Revision a leaf stands for ("HEAD", "master", "origin/master"). */
  ref?: string;
  kind: 'head' | 'group' | 'remote' | 'folder' | 'branch' | 'tag';
  current?: boolean;
  favorite?: boolean;
  remote?: boolean;
  children: BranchNode[];
}

interface BranchRow {
  node: BranchNode;
  depth: number;
  expanded: boolean;
}

export class LogView {
  private refs: RefsInfo | null = null;
  private localNames = new Set<string>();
  private remoteNames = new Set<string>();
  private commits: LogCommit[] = [];
  private rows: GraphRow[] = [];
  private graph = new GraphBuilder();
  private byHash = new Map<string, number>();
  private hasMore = false;
  private loading = false;
  private requestSeq = 0;
  private loadError: string | null = null;
  /** The focused commit: arrows move from it, F2 edits it. */
  private selected: string | null = null;
  /** All selected commits, the focused one too (Shift / ⌘-click, Shift+arrows, ⌘A). */
  private selection = new Set<string>();
  /** Where a Shift range starts. */
  private anchor: string | null = null;
  private selectTimer?: number;
  private textTimer?: number;
  private renderQueued = false;
  private branchRows: BranchRow[] = [];
  private selectedBranch: string | null = 'b:HEAD';
  /** What the details pane shows; `hash` is the selection key (several commits: their hashes joined by commas). */
  private details: {
    hash: string; details?: CommitDetails; commits?: CommitDetails[]; total?: number; notice?: string;
    files: FileEntry[]; error?: string; branches?: string[];
  } | null = null;
  private readonly filesUi = { groupByDir: true, collapsed: [] as string[], selected: undefined as string | undefined };
  private readonly filesTree: ChangesTree;
  private readonly list: HTMLElement;
  private started = false;
  private scrollToTop = false;
  /** The authors for the User filter, asked for the first time it opens. */
  private users: { users: string[]; me?: string } | null = null;
  private usersAsked = false;
  /** The User drop-down while it waits for the authors, and how to fill it. */
  private usersPopup: { popup: Popup; build: () => PopupItem[] } | null = null;
  /**
   * A commit to show (a branch clicked in the Branches pane, Go to Parent, Go To Hash/Branch/Tag) that may not be
   * loaded yet: `asked` is the request for where it is, `index` the answer, then the log loads up to there.
   */
  private target: { hash: string; label: string; asked?: number; index?: number } | null = null;
  private locateSeq = 0;
  private branchTimer?: number;

  constructor(private readonly host: HTMLElement, private readonly ui: LogUiState, private readonly persist: () => void) {
    host.innerHTML = `
<div class="log" id="lgRoot">
  <div class="vtoolbar log-vtoolbar">
    ${tb('lgToggleBranches', 'chevron-left', 'Hide Branches')}
    ${tb('lgNewBranch', 'add', 'New Branch…')}
    ${tb('lgUpdate', 'arrow-down', 'Update Selected')}
    ${tb('lgDelete', 'trash', 'Delete Branch')}
    ${tb('lgCompare', 'git-compare', 'Compare with Current Branch')}
    ${tb('lgFavorite', 'star-empty', 'Mark as Favorite')}
    <div class="vsep"></div>
    ${tb('lgFetch', 'repo-fetch', 'Fetch')}
  </div>
  <div class="log-branches" id="lgBranchesPane">
    <div class="search-box"><span class="codicon codicon-search"></span><input id="lgBranchSearch" placeholder="Branch or tag" spellcheck="false"></div>
    <div class="tree branch-tree" id="lgBranchTree" tabindex="0" role="tree" data-vscode-context='{"preventDefaultContextMenuItems":true}'></div>
  </div>
  <div class="splitter" id="lgSplitBranches"></div>
  <div class="log-main">
    <div class="log-toolbar">
      <div class="search-box text-filter">
        <span class="codicon codicon-search"></span>
        <input id="lgText" placeholder="Text or hash" spellcheck="false">
        <button class="toggle" id="lgRegex" title="Regex">.*</button>
        <button class="toggle" id="lgCase" title="Match Case">Cc</button>
      </div>
      <button class="filter-btn" id="lgf-branch" data-kind="branch"></button>
      <button class="filter-btn" id="lgf-user" data-kind="user"></button>
      <button class="filter-btn" id="lgf-date" data-kind="date"></button>
      <button class="filter-btn" id="lgf-paths" data-kind="paths"></button>
      ${tb('lgGraphOptions', 'sort-precedence', 'Graph Options')}
      <span class="spacer"></span>
      ${tb('lgRefresh', 'refresh', 'Refresh')}
      ${tb('lgGoTo', 'search', 'Go To Hash/Branch/Tag (⌘F)')}
    </div>
    <div class="compare-bar" id="lgCompareBar" hidden>
      <span class="codicon codicon-git-compare"></span><span class="compare-text" id="lgCompareText"></span>
      <button class="link-btn" id="lgCompareSwap" title="Swap the branches">⇄ Swap</button>
      <span class="spacer"></span>
      ${tb('lgCompareClose', 'close', 'Stop Comparing')}
    </div>
    <div class="commit-list" id="lgList" tabindex="0" role="listbox" data-vscode-context='{"preventDefaultContextMenuItems":true}'>
      <div class="commit-spacer" id="lgSpacer"></div>
      <div class="commit-rows" id="lgRows"></div>
      <div class="placeholder commit-empty" id="lgEmpty" hidden></div>
    </div>
  </div>
  <div class="splitter" id="lgSplitDetails"></div>
  <div class="log-details" id="lgDetails">
    <div class="details-toolbar">
      ${tb('lgShowDiff', 'diff', 'Show Diff (⌘D)')}
      <span class="spacer"></span>
      ${tb('lgGroup', 'list-tree', 'Group by Directory')}
      ${tb('lgExpand', 'expand-all', 'Expand All')}
      ${tb('lgCollapse', 'collapse-all', 'Collapse All')}
    </div>
    <div class="details-files">
      <div class="tree commit-files" id="lgFiles" tabindex="0" role="tree" data-vscode-context='{"preventDefaultContextMenuItems":true}'></div>
      <div class="placeholder details-empty" id="lgFilesEmpty">Select commit to view changes</div>
    </div>
    <div class="hsplitter" id="lgSplitInfo"></div>
    <div class="commit-info" id="lgInfo"><div class="placeholder">Commit details</div></div>
  </div>
</div>
<style id="lgIconCss"></style>`;

    this.list = $('lgList');
    this.filesUi.groupByDir = ui.filesGroupByDir;
    this.filesTree = new ChangesTree($('lgFiles'), {
      ui: this.filesUi,
      persist: () => {
        ui.filesGroupByDir = this.filesUi.groupByDir;
        persist();
      },
      checkboxes: () => false,
      showGroups: false,
      contextMenu: false,
      emptyText: '',
      isIncluded: () => false,
      setIncluded: () => {},
      onSelect: () => {},
      onOpen: (f) => this.showDiff(f.path),
      onRollback: () => {},
      onAddToVcs: () => {},
      // The files menu (Compare with Local, Revert Selected Changes, …) works on the commit(s) shown.
      rowContext: (row) => ({
        webviewSection: 'logFile',
        key: this.details?.hash,
        deleted: row.kind === 'file' && row.file.kind === 'deleted',
        added: row.kind === 'file' && row.file.kind === 'added',
        noParent: !!this.details?.details && this.details.details.parents.length === 0,
      }),
      onSource: (files) => {
        const key = this.details?.hash;
        if (key) post({ type: 'commitFiles', action: 'open', key, paths: files.map((f) => f.path) });
      },
    });

    this.bindToolbar();
    this.bindList();
    this.bindBranches();
    this.bindSplitters();
    this.applyLayout();
    this.syncFilterUi();
  }

  /** The tab became visible: load on the first time. */
  show(): void {
    if (!this.started) {
      this.started = true;
      post({ type: 'logRefsRequest' });
      this.reload();
    }
    requestAnimationFrame(() => this.render());
  }

  focus(): void {
    this.list.focus();
  }

  /** Handles the Log's messages; false for anything else. */
  onMessage(m: ToWebview): boolean {
    switch (m.type) {
      case 'logRefs':
        this.refs = m.refs;
        this.localNames = new Set(m.refs.local.map((b) => b.name));
        this.remoteNames = new Set(m.refs.remote.map((b) => b.name));
        this.renderBranches();
        this.render();
        return true;
      case 'logCommits':
        this.onCommits(m);
        return true;
      case 'logChanged':
        this.users = null;
        this.usersAsked = false;
        if (this.started) {
          post({ type: 'logRefsRequest' });
          this.reload();
        }
        return true;
      case 'logDetails':
        if (m.hash !== this.selectionKey()) return true;
        $('lgIconCss').textContent = m.iconCss;
        this.details = {
          hash: m.hash, details: m.details, commits: m.commits, total: m.total, notice: m.notice, files: m.files, error: m.error,
        };
        this.renderDetails(m.folderIcon, m.folderOpenIcon);
        return true;
      case 'logContains':
        if (this.details?.hash === m.hash) {
          this.details.branches = m.branches;
          this.renderInfo();
        }
        return true;
      case 'logNavigate': {
        if (m.to === 'self') {
          // Not loaded yet (Show All Affected Files before the first page, Go To Hash/Branch/Tag): loaded up to it.
          this.revealOrLoad(m.hash, m.label ?? m.hash.slice(0, 8));
          return true;
        }
        const c = this.commits[this.byHash.get(m.hash) ?? -1];
        if (m.to === 'parent') {
          if (c?.parents[0]) this.revealOrLoad(c.parents[0], c.parents[0].slice(0, 8));
        } else {
          // Children come before their parents: a child is loaded if there is one.
          const child = this.commits.find((x) => x.parents.includes(m.hash))?.hash;
          if (child) this.reveal(child);
        }
        return true;
      }
      case 'logLocated': {
        const t = this.target;
        if (t && t.asked === m.requestId && t.hash === m.hash) {
          t.index = m.index;
          this.continueReveal();
        }
        return true;
      }
      case 'logResetFilters': {
        const f = this.ui.filter;
        Object.assign(f, {
          text: '', branches: undefined, compare: undefined, users: undefined, since: undefined, until: undefined,
          dateLabel: undefined, paths: undefined, firstParent: undefined, noMerges: undefined,
        });
        $<HTMLInputElement>('lgText').value = '';
        this.persist();
        this.syncFilterUi();
        this.reload(true);
        this.target = { hash: m.hash, label: m.label };
        return true;
      }
      case 'logUsers':
        this.users = { users: m.users, me: m.me };
        if (this.usersPopup && openPopup() === this.usersPopup.popup) this.usersPopup.popup.update(this.usersPopup.build());
        return true;
      case 'logPicked': {
        // Clear what was picked over first: "All branches" etc. come without the field (JSON drops undefined).
        const f = this.ui.filter;
        if (m.kind === 'branch') {
          f.branches = undefined;
          f.compare = undefined;
        } else if (m.kind === 'user') f.users = undefined;
        else if (m.kind === 'date') {
          f.since = undefined;
          f.until = undefined;
          f.dateLabel = undefined;
        } else f.paths = undefined;
        Object.assign(f, m.filter);
        if (m.kind === 'branch' && f.branches?.length) this.remember('branches', f.branches);
        if (m.kind === 'user' && f.users?.length) this.remember('users', f.users);
        if (m.kind === 'paths' && f.paths?.length) this.remember('paths', f.paths);
        this.persist();
        this.syncFilterUi();
        this.reload(true);
        return true;
      }
      case 'logCompare':
        this.ui.filter.compare = { base: m.base, head: m.head };
        this.ui.filter.branches = undefined;
        this.persist();
        this.syncFilterUi();
        this.reload(true);
        this.list.focus();
        return true;
      default:
        return false;
    }
  }

  // ---------------------------------------------------------------- loading

  /** `fromTop`: the filters changed, so start at the newest commit; otherwise keep the scroll position. */
  private reload(fromTop = false): void {
    this.scrollToTop = fromTop;
    this.target = null;
    this.requestSeq++;
    this.loading = true;
    this.loadError = null;
    post({ type: 'logLoad', requestId: this.requestSeq, filter: this.filterCopy(), skip: 0, count: PAGE });
  }

  private loadMore(): void {
    if (this.loading || !this.hasMore) return;
    this.loading = true;
    post({ type: 'logLoad', requestId: this.requestSeq, filter: this.filterCopy(), skip: this.commits.length, count: PAGE });
  }

  /** A snapshot: the filter object keeps changing while a request is on its way. */
  private filterCopy(): LogFilter {
    const f = this.ui.filter;
    return { ...f, paths: f.paths && [...f.paths] };
  }

  /** Text, user, date and path filters (and No Merges) leave most parents out of the list: no lines then. */
  private filtered(): boolean {
    const f = this.ui.filter;
    return !!(f.text.trim() || f.users?.length || f.since || f.until || f.paths?.length || f.noMerges);
  }

  private onCommits(m: Extract<ToWebview, { type: 'logCommits' }>): void {
    if (m.requestId !== this.requestSeq) return;
    this.loading = false;
    this.loadError = m.error ?? null;
    if (m.skip === 0) {
      this.commits = [];
      this.rows = [];
      this.byHash.clear();
      this.graph = new GraphBuilder();
    } else if (m.skip !== this.commits.length) {
      return; // a stale page
    }
    const dots = this.filtered();
    // First Parent: the lines follow the first parents only, the other parents aren't in the list.
    const firstParent = !!this.ui.filter.firstParent;
    for (const c of m.commits) {
      this.byHash.set(c.hash, this.commits.length);
      this.commits.push(c);
      this.rows.push(dots ? DOT_ROW : this.graph.add(c.hash, firstParent ? c.parents.slice(0, 1) : c.parents));
    }
    this.hasMore = m.hasMore;
    $('lgSpacer').style.height = `${this.commits.length * ROW_HEIGHT}px`;
    if (m.skip === 0 && this.scrollToTop) this.list.scrollTop = 0;
    if (m.skip === 0 && this.selected && !this.byHash.has(this.selected)) this.clearSelection();
    else if (m.skip === 0 && this.selected) {
      // The list was reloaded: selected commits that are gone leave the selection, the details refresh.
      for (const h of [...this.selection]) if (!this.byHash.has(h)) this.selection.delete(h);
      const hashes = this.selectedHashes();
      if (hashes.length > 1) post({ type: 'logSelect', hash: this.selected, hashes });
      else post({ type: 'logSelect', hash: this.selected });
      if (this.details?.hash !== hashes.join(',')) {
        this.details = { hash: hashes.join(','), files: [] };
        this.renderDetailsLoading(hashes);
      }
    }
    this.render();
    this.continueReveal();
  }

  // ---------------------------------------------------------------- commit list

  private render(): void {
    const list = this.list;
    const empty = $('lgEmpty');
    if (!this.commits.length) {
      $('lgRows').innerHTML = '';
      empty.hidden = this.loading && !this.loadError;
      empty.classList.toggle('error', !!this.loadError);
      const compare = this.ui.filter.compare;
      empty.textContent = this.loadError
        ?? (compare ? `No commits in ${compare.head} that are not in ${compare.base}`
          : this.filtered() || this.ui.filter.branches?.length ? 'No commits matching the filters' : 'No commits yet');
      return;
    }
    empty.hidden = true;
    const height = list.clientHeight || 400;
    const first = Math.max(0, Math.floor(list.scrollTop / ROW_HEIGHT) - 10);
    const last = Math.min(this.commits.length, Math.ceil((list.scrollTop + height) / ROW_HEIGHT) + 10);
    const rowsEl = $('lgRows');
    rowsEl.style.transform = `translateY(${first * ROW_HEIGHT}px)`;
    const headHash = this.refs?.head.hash;
    const html: string[] = [];
    for (let i = first; i < last; i++) {
      const c = this.commits[i];
      const sel = this.selection.has(c.hash) ? ' selected' : '';
      const ctx = JSON.stringify(this.commitContext(c));
      html.push(`<div class="commit-row${sel}" data-i="${i}" role="option" data-vscode-context="${attr(ctx)}">`
        + `<span class="c-graph">${graphSvg(this.rows[i], ROW_HEIGHT, c.hash === headHash)}</span>`
        + `<span class="c-subject" title="${attr(c.subject)}">${esc(c.subject)}</span>`
        + this.refLabels(c)
        + `<span class="c-author" title="${attr(`${c.author} <${c.email}>`)}">${esc(c.author)}</span>`
        + `<span class="c-date">${dateTime(c.time)}</span></div>`);
    }
    rowsEl.innerHTML = html.join('');
    if (this.hasMore && last > this.commits.length - 200) this.loadMore();
  }

  private queueRender(): void {
    if (this.renderQueued) return;
    this.renderQueued = true;
    requestAnimationFrame(() => {
      this.renderQueued = false;
      this.render();
    });
  }

  /** Branch and tag labels like JetBrains: "origin & master" when both point at the commit. */
  private refLabels(c: LogCommit): string {
    if (!c.refs.length) return '';
    const local: string[] = [];
    const remote: string[] = [];
    const tags: string[] = [];
    let current: string | null = null;
    for (const d of c.refs) {
      if (d.startsWith('HEAD -> ')) {
        current = d.slice(8);
        local.push(current);
      } else if (d.startsWith('tag: ')) tags.push(d.slice(5));
      else if (d === 'HEAD' || d.endsWith('/HEAD')) continue;
      else if (this.remoteNames.has(d) || (!this.localNames.has(d) && d.includes('/'))) remote.push(d);
      else local.push(d);
    }
    const parts: string[] = [];
    const usedRemote = new Set<string>();
    for (const name of local) {
      const tracking = remote.filter((r) => r.slice(r.indexOf('/') + 1) === name);
      tracking.forEach((r) => usedRemote.add(r));
      const remotes = tracking.map((r) => r.slice(0, r.indexOf('/')));
      const icons = `<span class="ref-icon local${name === current ? ' current' : ''}">${icon('tag')}</span>`
        + (remotes.length ? `<span class="ref-icon remote">${icon('tag')}</span>` : '');
      parts.push(`<span class="ref">${icons}<span class="ref-name">${esc([...remotes, name].join(' & '))}</span></span>`);
    }
    for (const r of remote) {
      if (!usedRemote.has(r)) parts.push(`<span class="ref"><span class="ref-icon remote">${icon('tag')}</span><span class="ref-name">${esc(r)}</span></span>`);
    }
    for (const t of tags) parts.push(`<span class="ref"><span class="ref-icon tagged">${icon('tag')}</span><span class="ref-name">${esc(t)}</span></span>`);
    return `<span class="c-refs">${parts.join('')}</span>`;
  }

  private bindList(): void {
    const list = this.list;
    list.addEventListener('scroll', () => this.queueRender());
    new ResizeObserver(() => this.queueRender()).observe(list);
    const rowAt = (target: EventTarget | null) => {
      const el = (target as HTMLElement | null)?.closest<HTMLElement>('.commit-row');
      return el ? Number(el.dataset.i) : -1;
    };
    list.addEventListener('mousedown', (e) => {
      const i = rowAt(e.target);
      if (i < 0 || e.button !== 0) return;
      // Ctrl-click on macOS opens the context menu: like a right click, it keeps the selection.
      if (isMac && e.ctrlKey && !e.metaKey && this.selection.has(this.commits[i].hash)) return;
      if (e.shiftKey) this.selectRange(i, primaryMod(e));
      else if (primaryMod(e)) this.toggleIndex(i);
      else this.selectIndex(i);
    });
    list.addEventListener('contextmenu', (e) => {
      const i = rowAt(e.target);
      if (i < 0) return;
      const c = this.commits[i];
      if (!this.selection.has(c.hash)) this.selectIndex(i);
      // VS Code reads data-vscode-context after this handler: the menu acts on the whole selection.
      const rowEl = (e.target as HTMLElement).closest<HTMLElement>('.commit-row');
      if (rowEl) rowEl.dataset.vscodeContext = JSON.stringify(this.commitContext(c, this.selectedHashes()));
    });
    list.addEventListener('dblclick', (e) => {
      if (rowAt(e.target) >= 0) this.showDiff();
    });
    list.addEventListener('keydown', (e) => {
      const i = this.selected ? this.byHash.get(this.selected) ?? -1 : -1;
      const page = Math.max(1, Math.floor(list.clientHeight / ROW_HEIGHT) - 1);
      let next = -2;
      if (e.key === 'ArrowDown') next = i + 1;
      else if (e.key === 'ArrowUp') next = Math.max(0, i - 1);
      else if (e.key === 'PageDown') next = i + page;
      else if (e.key === 'PageUp') next = Math.max(0, i - page);
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = this.commits.length - 1;
      else if (e.key === 'Enter' || (primaryMod(e) && e.code === 'KeyD')) {
        e.preventDefault();
        e.stopPropagation();
        this.showDiff();
        return;
      } else if (primaryMod(e) && !e.altKey && e.code === 'KeyA') {
        e.preventDefault();
        this.selectAll();
        return;
      } else if (primaryMod(e) && !e.altKey && !e.shiftKey && e.code === 'KeyF') {
        // JB style: Go To Hash/Branch/Tag.
        e.preventDefault();
        e.stopPropagation();
        post({ type: 'logGoTo' });
        return;
      } else if (e.key === 'F2') {
        // JetBrains: Edit Commit Message, for one commit.
        e.preventDefault();
        if (this.selected && this.selection.size === 1) post({ type: 'editMessage', hash: this.selected });
        return;
      }
      if (next === -2 || !this.commits.length) return;
      e.preventDefault();
      const to = Math.min(this.commits.length - 1, Math.max(0, next));
      if (e.shiftKey && this.selected) this.selectRange(to, false, true);
      else this.selectIndex(to, true);
    });
    // ⌘C copies the hashes of the selected commits (JetBrains: Copy Revision Number).
    document.addEventListener('copy', (e) => {
      const hashes = this.selectedHashes();
      if (document.activeElement !== list || !hashes.length) return;
      e.clipboardData?.setData('text/plain', hashes.join(' '));
      e.preventDefault();
    });
  }

  /** The `data-vscode-context` of a commit row; with several selected (the context menu), all of them. */
  private commitContext(c: LogCommit, selected: string[] = []): Record<string, unknown> {
    const ctx: Record<string, unknown> = {
      webviewSection: 'commit', hash: c.hash, head: c.hash === this.refs?.head.hash, merge: c.parents.length > 1,
      preventDefaultContextMenuItems: true,
    };
    if (selected.length < 2) return ctx;
    const isMerge = (h: string) => (this.commits[this.byHash.get(h) ?? -1]?.parents.length ?? 0) > 1;
    // `pair`: exactly two, for Compare Versions.
    return { ...ctx, merge: selected.some(isMerge), multi: true, pair: selected.length === 2, hashes: selected };
  }

  /** Selected commits in the order of the list (newest first). */
  private selectedHashes(): string[] {
    return [...this.selection]
      .map((h) => [h, this.byHash.get(h) ?? -1] as const)
      .filter(([, i]) => i >= 0)
      .sort((a, b) => a[1] - b[1])
      .map(([h]) => h);
  }

  /** What the details are for: the commit, or the selected commits' hashes joined by commas. */
  private selectionKey(): string {
    return this.selectedHashes().join(',');
  }

  /** Selects just this commit. */
  private selectIndex(i: number, reveal = false): void {
    const c = this.commits[i];
    if (!c) return;
    this.selection = new Set([c.hash]);
    this.anchor = c.hash;
    this.setLead(i, reveal);
  }

  /** Shift-click / Shift+arrows: the commits from the anchor to this one (added to the selection with ⌘). */
  private selectRange(i: number, add = false, reveal = false): void {
    const c = this.commits[i];
    if (!c) return;
    if (!this.anchor || !this.byHash.has(this.anchor)) {
      this.anchor = this.selected && this.byHash.has(this.selected) ? this.selected : c.hash;
    }
    const from = this.byHash.get(this.anchor)!;
    const range = this.commits.slice(Math.min(from, i), Math.max(from, i) + 1).map((x) => x.hash);
    this.selection = new Set(add ? [...this.selection, ...range] : range);
    this.setLead(i, reveal);
  }

  /** ⌘-click: adds or removes one commit. */
  private toggleIndex(i: number): void {
    const c = this.commits[i];
    if (!c) return;
    this.anchor = c.hash;
    if (this.selection.has(c.hash) && this.selection.size > 1) {
      this.selection.delete(c.hash);
      if (this.selected === c.hash) this.selected = this.selectedHashes().at(-1) ?? null;
      this.selectionChanged();
      return;
    }
    this.selection.add(c.hash);
    this.setLead(i);
  }

  /** ⌘A: every loaded commit. */
  private selectAll(): void {
    if (!this.commits.length) return;
    this.selection = new Set(this.commits.map((c) => c.hash));
    if (!this.selected) this.selected = this.commits[0].hash;
    this.anchor = this.commits[0].hash;
    this.selectionChanged();
  }

  private setLead(i: number, reveal = false): void {
    this.selected = this.commits[i].hash;
    this.selection.add(this.selected);
    if (reveal) {
      const top = i * ROW_HEIGHT;
      if (top < this.list.scrollTop) this.list.scrollTop = top;
      else if (top + ROW_HEIGHT > this.list.scrollTop + this.list.clientHeight) this.list.scrollTop = top + ROW_HEIGHT - this.list.clientHeight;
    }
    this.selectionChanged();
  }

  /** Marks the selected rows and asks for the details of what is selected now. */
  private selectionChanged(): void {
    this.list.querySelectorAll<HTMLElement>('.commit-row').forEach((el) => {
      const c = this.commits[Number(el.dataset.i)];
      el.classList.toggle('selected', !!c && this.selection.has(c.hash));
    });
    const hashes = this.selectedHashes();
    const lead = this.selected;
    if (!lead || !hashes.length) return;
    const key = hashes.join(',');
    if (this.details?.hash === key) return;
    this.details = { hash: key, files: [] };
    this.renderDetailsLoading(hashes);
    clearTimeout(this.selectTimer);
    // Several commits: wait a little longer, Shift+arrows may still be extending the range.
    this.selectTimer = window.setTimeout(() => post(hashes.length > 1
      ? { type: 'logSelect', hash: lead, hashes }
      : { type: 'logSelect', hash: lead }), hashes.length > 1 ? 150 : 60);
  }

  private clearSelection(): void {
    this.selected = null;
    this.selection.clear();
    this.anchor = null;
    this.details = null;
    this.filesTree.setData([], undefined, undefined, 0);
    this.filesTree.render();
    $('lgFilesEmpty').hidden = false;
    $('lgFilesEmpty').textContent = 'Select commit to view changes';
    $('lgInfo').innerHTML = '<div class="placeholder">Commit details</div>';
  }

  /** Scrolls to a commit and selects it, if it is loaded. */
  private reveal(hash: string): boolean {
    const i = this.byHash.get(hash);
    if (i === undefined) return false;
    this.list.scrollTop = Math.max(0, i * ROW_HEIGHT - this.list.clientHeight / 3);
    this.selectIndex(i);
    this.render();
    return true;
  }

  /** Shows a commit, loading the log up to it first when it isn't loaded yet (JB style: navigate to a branch head). */
  private revealOrLoad(hash: string, label: string): void {
    this.target = { hash, label };
    this.continueReveal();
  }

  /** The next step towards the commit to show: select it, wait for the page on its way, ask where it is, load up to it. */
  private continueReveal(): void {
    const t = this.target;
    if (!t) return;
    if (this.reveal(t.hash)) {
      this.target = null;
      return;
    }
    if (this.loading) return; // again when the page is here
    if (t.index === undefined) {
      if (t.asked === undefined) {
        t.asked = ++this.locateSeq;
        post({ type: 'logLocate', requestId: t.asked, filter: this.filterCopy(), hash: t.hash, label: t.label });
      }
      return;
    }
    // Not in the log as filtered (the extension says so), or nothing more to load.
    if (t.index < this.commits.length || !this.hasMore) {
      this.target = null;
      return;
    }
    this.loading = true;
    post({
      type: 'logLoad', requestId: this.requestSeq, filter: this.filterCopy(), skip: this.commits.length,
      count: t.index - this.commits.length + 1 + 100,
    });
  }

  /**
   * The diff window for the selected commit, at the given file or the one selected in its files;
   * several selected commits: their changes together.
   */
  private showDiff(path?: string): void {
    const hash = this.selected;
    if (!hash) return;
    const row = this.filesTree.selectedRow();
    const hashes = this.selectedHashes();
    post({
      type: 'logShowDiff', hash, path: path ?? (row?.kind === 'file' ? row.file.path : undefined),
      ...(hashes.length > 1 ? { hashes } : {}),
    });
  }

  // ---------------------------------------------------------------- details

  /** Until the details come: the subjects from the list. */
  private renderDetailsLoading(hashes: string[]): void {
    this.filesTree.setData([], undefined, undefined, 0);
    this.filesTree.render();
    $('lgFilesEmpty').hidden = false;
    $('lgFilesEmpty').textContent = 'Loading…';
    const commits = hashes.slice(0, MAX_INFO).map((h) => this.commits[this.byHash.get(h) ?? -1]).filter((c): c is LogCommit => !!c);
    $('lgInfo').innerHTML = commits.map((c) => this.infoHtml(c.subject, c.hash, c.author, c.email, c.time)).join('')
      + this.moreHtml(hashes.length - commits.length);
  }

  private renderDetails(folderIcon: IconRef | undefined, folderOpenIcon: IconRef | undefined): void {
    const d = this.details;
    if (!d) return;
    if (d.error) {
      $('lgFilesEmpty').hidden = false;
      $('lgFilesEmpty').textContent = d.error;
      return;
    }
    this.filesUi.selected = undefined;
    this.filesUi.collapsed = [];
    this.filesTree.setData(d.files, folderIcon, folderOpenIcon, 0);
    this.filesTree.render();
    $('lgFilesEmpty').hidden = d.files.length > 0;
    $('lgFilesEmpty').textContent = d.notice ?? (d.files.length ? '' : 'No changes');
    this.renderInfo();
  }

  private renderInfo(): void {
    const d = this.details;
    if (d?.commits) {
      // Several commits: each one's details, like JetBrains lists them.
      $('lgInfo').innerHTML = d.commits.map((c) => this.infoHtml(c.message, c.hash, c.author, c.email, c.time, c)).join('')
        + this.moreHtml((d.total ?? d.commits.length) - d.commits.length);
    } else if (d?.details) {
      const c = d.details;
      $('lgInfo').innerHTML = this.infoHtml(c.message, c.hash, c.author, c.email, c.time, c, d.branches);
    }
  }

  private infoHtml(message: string, hash: string, author: string, email: string, time: number, d?: CommitDetails, branches?: string[]): string {
    const when = (t: number) => `${dateFmt.format(t * 1000)} at ${timeFmt.format(t * 1000)}`;
    const [subject, ...rest] = message.split('\n');
    const body = rest.join('\n').replace(/^\n+/, '');
    let html = `<div class="ci-subject">${esc(subject)}</div>`;
    if (body) html += `<div class="ci-body">${esc(body)}</div>`;
    html += `<div class="ci-meta"><span class="ci-hash" title="${attr(hash)}">${esc(hash.slice(0, 8))}</span> ${esc(author)} <span class="ci-email">&lt;${esc(email)}&gt;</span> on ${when(time)}</div>`;
    if (d && (d.committer !== d.author || d.committerTime !== d.time)) {
      html += `<div class="ci-meta">committed by ${esc(d.committer)} <span class="ci-email">&lt;${esc(d.committerEmail)}&gt;</span> on ${when(d.committerTime)}</div>`;
    }
    if (branches) {
      const n = branches.length;
      html += `<div class="ci-branches">${n ? `In ${n} branch${n === 1 ? '' : 'es'}: ${esc(branches.join(', '))}` : 'Not in any branch'}</div>`;
    }
    return `<div class="ci-commit">${html}</div>`;
  }

  private moreHtml(more: number): string {
    return more > 0 ? `<div class="ci-more">…and ${more} more commit${more === 1 ? '' : 's'}</div>` : '';
  }

  // ---------------------------------------------------------------- toolbar and filters

  private bindToolbar(): void {
    const text = $<HTMLInputElement>('lgText');
    text.value = this.ui.filter.text;
    text.addEventListener('input', () => {
      this.ui.filter.text = text.value;
      this.persist();
      clearTimeout(this.textTimer);
      this.textTimer = window.setTimeout(() => this.reload(true), 350);
    });
    text.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        clearTimeout(this.textTimer);
        this.reload(true);
      } else if (e.key === 'Escape' && text.value) {
        e.preventDefault();
        text.value = '';
        this.ui.filter.text = '';
        this.persist();
        this.reload(true);
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        this.list.focus();
      }
    });
    for (const [id, key] of [['lgRegex', 'regex'], ['lgCase', 'matchCase']] as const) {
      $(id).addEventListener('click', () => {
        this.ui.filter[key] = !this.ui.filter[key];
        this.persist();
        this.syncFilterUi();
        if (this.ui.filter.text.trim()) this.reload(true);
      });
    }
    for (const kind of ['branch', 'user', 'date', 'paths'] as const) {
      const button = $(`lgf-${kind}`);
      button.setAttribute('aria-haspopup', 'menu');
      button.addEventListener('click', (e) => {
        if ((e.target as HTMLElement).closest('[data-clear]')) {
          if (openPopup()?.anchor === button) openPopup()?.close(false);
          this.clearFilter(kind);
          return;
        }
        this.openFilter(kind, button);
      });
    }
    $('lgGraphOptions').setAttribute('aria-haspopup', 'menu');
    $('lgGraphOptions').addEventListener('click', () => this.openGraphOptions($('lgGraphOptions')));
    $('lgRefresh').addEventListener('click', () => {
      post({ type: 'logRefsRequest' });
      this.reload();
    });
    $('lgGoTo').addEventListener('click', () => post({ type: 'logGoTo' }));
    $('lgNewBranch').addEventListener('click', () => {
      const t = this.selectedBranchTarget();
      post({ type: 'logAction', action: 'newBranch', ref: t?.ref ?? 'HEAD', branchKind: t?.branchKind });
    });
    $('lgUpdate').addEventListener('click', () => {
      const selected = this.selectedBranchTarget();
      const t = selected && selected.branchKind !== 'tag' ? selected : { ref: 'HEAD', branchKind: 'head' as const, current: true };
      post({ type: 'logAction', action: 'update', ...t });
    });
    $('lgFavorite').addEventListener('click', () => {
      const t = this.selectedBranchTarget();
      if (t && (t.branchKind === 'local' || t.branchKind === 'remote')) post({ type: 'logAction', action: 'favorite', ...t });
    });
    $('lgDelete').addEventListener('click', () => {
      const t = this.selectedBranchTarget();
      if (t && t.branchKind !== 'head') post({ type: 'logAction', action: 'deleteBranch', ...t });
    });
    $('lgFetch').addEventListener('click', () => post({ type: 'logAction', action: 'fetch' }));
    $('lgCompare').addEventListener('click', () => {
      const t = this.selectedBranchTarget();
      if (t && !t.current && t.branchKind !== 'head') post({ type: 'logAction', action: 'compare', ...t });
    });
    $('lgCompareSwap').addEventListener('click', () => {
      const c = this.ui.filter.compare;
      if (!c) return;
      this.ui.filter.compare = { base: c.head, head: c.base };
      this.persist();
      this.syncFilterUi();
      this.reload(true);
    });
    $('lgCompareClose').addEventListener('click', () => {
      this.ui.filter.compare = undefined;
      this.persist();
      this.syncFilterUi();
      this.reload(true);
    });
    $('lgToggleBranches').addEventListener('click', () => {
      this.ui.branchesVisible = !this.ui.branchesVisible;
      this.persist();
      this.applyLayout();
    });
    $('lgShowDiff').addEventListener('click', () => this.showDiff());
    $('lgGroup').addEventListener('click', () => {
      this.filesUi.groupByDir = !this.filesUi.groupByDir;
      this.ui.filesGroupByDir = this.filesUi.groupByDir;
      this.persist();
      this.applyLayout();
      this.filesTree.render();
    });
    $('lgExpand').addEventListener('click', () => this.filesTree.expandAll());
    $('lgCollapse').addEventListener('click', () => this.filesTree.collapseAll());
    $('lgFiles').addEventListener('keydown', (e) => {
      if (primaryMod(e) && e.code === 'KeyD') {
        e.preventDefault();
        e.stopPropagation();
        this.showDiff();
      }
    });
  }

  /** A filter value chosen in a drop-down (or by a double click on a branch): the log shows it from the top. */
  private setFilter(change: Partial<LogFilter>, recent?: [RecentKey, string[] | undefined]): void {
    Object.assign(this.ui.filter, change);
    if (recent?.[1]?.length) this.remember(recent[0], recent[1]);
    this.persist();
    this.syncFilterUi();
    this.reload(true);
  }

  /** Keeps a value for the Recent group of its drop-down. */
  private remember(key: RecentKey, values: string[]): void {
    const recent = (this.ui.recent ??= {});
    const same = (v: string[]) => v.join('\0') === values.join('\0');
    recent[key] = [[...values], ...(recent[key] ?? []).filter((v) => !same(v))].slice(0, MAX_RECENT);
  }

  /** The Recent group of a drop-down: the values used lately, the one in use checked. */
  private recentItems(key: RecentKey, current: string[] | undefined, apply: (values: string[]) => void): PopupItem[] {
    const list = (this.ui.recent?.[key] ?? []).filter((v) => v.length);
    if (!list.length) return [];
    const now = (current ?? []).join('\0');
    return [
      { kind: 'header', label: 'Recent' },
      ...list.map((v): PopupItem => ({
        label: key === 'paths' && v.length > 1 ? `${v[0]} + ${v.length - 1}` : v.join('|'),
        title: v.join(', '),
        search: v.join(' '),
        checked: v.join('\0') === now,
        run: () => apply(v),
      })),
    ];
  }

  /** A filter's drop-down, JB style: All, Select… (several values, a period, files), Recent and the values to pick. */
  private openFilter(kind: LogPickKind, button: HTMLElement): void {
    const f = this.ui.filter;
    const select = (): PopupItem => ({
      label: 'Select…', checked: false, run: () => post({ type: 'logPick', kind, filter: this.filterCopy() }),
      title: kind === 'branch' ? 'Several branches and tags' : kind === 'user' ? 'Several users' : kind === 'date' ? 'A period of time' : 'Files and folders',
    });
    if (kind === 'branch') {
      const refs = this.refs;
      const chosen = new Set(f.branches ?? []);
      const set = (branches: string[] | undefined) => this.setFilter({ branches, compare: undefined }, ['branches', branches]);
      const item = (ref: string, label = ref, hint?: string): PopupItem => ({ label, hint, checked: chosen.has(ref), run: () => set([ref]) });
      const favorites = new Set(refs?.favorites ?? []);
      const group = (label: string, list: PopupItem[]): PopupItem[] => (list.length ? [{ kind: 'header', label }, ...list] : []);
      const byName = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });
      const locals = (refs?.local ?? []).map((b) => b.name).sort(byName);
      const current = refs?.head.branch;
      togglePopup(button, [
        { label: 'All', checked: !chosen.size && !f.compare, title: 'All local and remote branches and tags', run: () => set(undefined) },
        select(),
        item('HEAD', 'HEAD (Current Branch)', current ?? undefined),
        ...this.recentItems('branches', f.branches, (v) => set(v)),
        ...group('Favorites', [...favorites].filter((r) => locals.includes(r) || refs?.remote.some((b) => b.name === r)).sort(byName)
          .map((r) => ({ ...item(r), icon: 'star-full' }))),
        ...group('Local', (current ? [current, ...locals.filter((n) => n !== current)] : locals)
          .map((n) => item(n, n, n === current ? 'current' : undefined))),
        ...group('Remote', (refs?.remote ?? []).map((b) => b.name).sort(byName).map((n) => item(n))),
        ...group('Tags', (refs?.tags ?? []).map((t) => t.name).sort((a, b) => byName(b, a)).map((n) => item(n))),
      ], { id: 'lgPopup', search: 'Branch or tag', empty: 'No branches' });
    } else if (kind === 'user') {
      const chosen = new Set(f.users ?? []);
      const set = (users: string[] | undefined) => this.setFilter({ users }, ['users', users]);
      const build = (): PopupItem[] => {
        const u = this.users;
        const items: PopupItem[] = [
          { label: 'All', checked: !chosen.size, title: 'Commits of everyone', run: () => set(undefined) },
          select(),
        ];
        if (u?.me) items.push({ label: 'me', hint: u.me, search: `me ${u.me}`, checked: chosen.size === 1 && chosen.has(u.me), run: () => set([u.me!]) });
        items.push(...this.recentItems('users', f.users, (v) => set(v)));
        if (!u) items.push({ label: 'Loading…', disabled: true });
        else if (u.users.length) {
          items.push({ kind: 'header', label: 'Users' }, ...u.users.map((name): PopupItem => ({ label: name, checked: chosen.has(name), run: () => set([name]) })));
        }
        return items;
      };
      const popup = togglePopup(button, build(), { id: 'lgPopup', search: 'User', empty: 'No users' });
      this.usersPopup = popup ? { popup, build } : null;
      if (popup && !this.users && !this.usersAsked) {
        this.usersAsked = true;
        post({ type: 'logUsersRequest' });
      }
    } else if (kind === 'date') {
      const preset = DATE_PRESETS.find(([, since]) => since === f.since && !f.until);
      const set = (since: string | undefined, label: string | undefined) => this.setFilter({ since, until: undefined, dateLabel: label });
      // Select…: checked while a period of its own is set.
      const period = { ...select(), checked: !!(f.since || f.until) && !preset };
      togglePopup(button, [
        { label: 'All', checked: !f.since && !f.until, title: 'Commits of any date', run: () => set(undefined, undefined) },
        period,
        ...DATE_PRESETS.map(([label, since]): PopupItem => ({ label, checked: preset?.[1] === since, run: () => set(since, label) })),
      ], { id: 'lgPopup' });
    } else {
      const set = (paths: string[] | undefined) => this.setFilter({ paths }, ['paths', paths]);
      togglePopup(button, [
        { label: 'All', checked: !f.paths?.length, title: 'Commits changing any file', run: () => set(undefined) },
        select(),
        ...this.recentItems('paths', f.paths, (v) => set(v)),
      ], { id: 'lgPopup' });
    }
  }

  /** Graph Options (JB style): the order of the commits, first parents only, no merges. */
  private openGraphOptions(button: HTMLElement): void {
    const f = this.ui.filter;
    const topo = f.order === 'topo';
    const set = (change: Partial<LogFilter>) => this.setFilter(change);
    togglePopup(button, [
      { kind: 'header', label: 'Sort' },
      { label: 'By Commit Date', checked: !topo, title: 'Sort commits topologically and by commit date', run: () => set({ order: undefined }) },
      {
        label: 'Topologically', checked: topo, title: 'In case of merge, show incoming commits first, directly below the merge commit',
        run: () => set({ order: 'topo' }),
      },
      { kind: 'header', label: 'Options' },
      {
        label: 'First Parent', checked: !!f.firstParent, title: 'Follow only the first parent commit upon seeing a merge commit',
        run: () => set({ firstParent: !f.firstParent || undefined }),
      },
      { label: 'No Merges', checked: !!f.noMerges, title: 'Hide merge commits', run: () => set({ noMerges: !f.noMerges || undefined }) },
    ], { id: 'lgPopup' });
  }

  private clearFilter(kind: LogPickKind): void {
    const f = this.ui.filter;
    if (kind === 'branch') {
      f.branches = undefined;
      f.compare = undefined;
    } else if (kind === 'user') f.users = undefined;
    else if (kind === 'date') {
      f.since = undefined;
      f.until = undefined;
      f.dateLabel = undefined;
    } else f.paths = undefined;
    this.persist();
    this.syncFilterUi();
    this.reload(true);
  }

  private syncFilterUi(): void {
    const f = this.ui.filter;
    $('lgRegex').classList.toggle('on', f.regex);
    $('lgCase').classList.toggle('on', f.matchCase);
    // JB style: the values on the button joined with "|", cut to a few characters; all of them in the tooltip.
    const label = (kind: LogPickKind, name: string, shown: string | undefined, full = shown) => {
      const el = $(`lgf-${kind}`);
      el.classList.toggle('set', !!shown);
      el.title = full ? `${name}: ${full}` : `Filter by ${name}`;
      el.innerHTML = shown
        ? `${esc(name)}: <span class="value">${esc(shown)}</span><span class="clear" data-clear title="Clear">${icon('close')}</span>`
        : `${esc(name)}${icon('chevron-down')}`;
    };
    const cut = (v: string | undefined) => (v && v.length > MAX_LABEL ? `${v.slice(0, MAX_LABEL - 1)}…` : v);
    label('branch', 'Branch', cut(f.branches?.join('|') || undefined), f.branches?.join(', '));
    label('user', 'User', cut(f.users?.join('|') || undefined), f.users?.join(', '));
    label('date', 'Date', f.dateLabel ?? f.since);
    // Paths: the end of the first one (the file's name), "+ N" for the others.
    const paths = f.paths ?? [];
    const first = paths[0] && paths[0].length > MAX_LABEL ? `…${paths[0].slice(-(MAX_LABEL - 1))}` : paths[0];
    label('paths', 'Paths', paths.length > 1 ? `${first} + ${paths.length - 1}` : first, paths.join(', '));
    // Graph Options other than the default (by commit date, every parent, merges too) show on its button.
    const options = $('lgGraphOptions');
    const changed = f.order === 'topo' || !!f.firstParent || !!f.noMerges;
    options.classList.toggle('on', changed);
    options.title = changed
      ? `Graph Options: ${[f.order === 'topo' ? 'topologically' : '', f.firstParent ? 'first parent' : '', f.noMerges ? 'no merges' : ''].filter(Boolean).join(', ')}`
      : 'Graph Options';
    // JetBrains: "Commits in feature that are not in main", with Swap.
    $('lgCompareBar').hidden = !f.compare;
    if (f.compare) {
      $('lgCompareText').innerHTML = `Commits in <b>${esc(f.compare.head)}</b> that are not in <b>${esc(f.compare.base)}</b>`;
    }
    this.markBranchFilter();
  }

  // ---------------------------------------------------------------- branches pane

  private buildBranchTree(): BranchNode[] {
    const refs = this.refs;
    if (!refs) return [];
    const favorites = new Set(refs.favorites ?? []);
    const favorite = (ref: string) => favorites.has(ref);
    const folderize = (prefix: string, names: Array<{ name: string; ref: string }>, current?: string | null, remote = false) => {
      const root: BranchNode[] = [];
      for (const { name, ref } of names) {
        const parts = name.split('/');
        let level = root;
        let path = prefix;
        for (const part of parts.slice(0, -1)) {
          path += `/${part}`;
          let folder = level.find((n) => n.kind === 'folder' && n.label === part);
          if (!folder) {
            folder = { key: path, label: part, kind: 'folder', children: [] };
            level.push(folder);
          }
          level = folder.children;
        }
        level.push({
          key: `b:${ref}`, label: parts[parts.length - 1], ref, kind: 'branch',
          current: ref === current, favorite: favorite(ref), remote, children: [],
        });
      }
      const sort = (nodes: BranchNode[]) => {
        nodes.sort((a, b) => Number(b.kind === 'folder') - Number(a.kind === 'folder')
          || Number(!!b.favorite) - Number(!!a.favorite) || a.label.localeCompare(b.label));
        nodes.forEach((n) => sort(n.children));
      };
      sort(root);
      return root;
    };
    const remotes = new Map<string, Array<{ name: string; ref: string }>>((refs.remotes ?? []).map((r) => [r, []]));
    for (const b of refs.remote) {
      const slash = b.name.indexOf('/');
      const remote = b.name.slice(0, slash);
      if (!remotes.has(remote)) remotes.set(remote, []);
      remotes.get(remote)!.push({ name: b.name.slice(slash + 1), ref: b.name });
    }
    const nodes: BranchNode[] = [
      { key: 'b:HEAD', label: 'HEAD (Current Branch)', ref: 'HEAD', kind: 'head', children: [] },
      {
        key: 'local', label: 'Local', kind: 'group',
        children: folderize('local', refs.local.map((b) => ({ name: b.name, ref: b.name })), refs.head.branch),
      },
    ];
    if (remotes.size) {
      nodes.push({
        key: 'remote', label: 'Remote', kind: 'group',
        children: [...remotes.keys()].sort().map((r) => ({
          key: `remote/${r}`, label: r, kind: 'remote' as const, children: folderize(`remote/${r}`, remotes.get(r)!, null, true),
        })),
      });
    }
    if (refs.tags.length) {
      nodes.push({
        key: 'tags', label: 'Tags', kind: 'group',
        children: [...refs.tags].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
          .map((t) => ({ key: `t:${t.name}`, label: t.name, ref: t.name, kind: 'tag' as const, children: [] })),
      });
    }
    return nodes;
  }

  private renderBranches(): void {
    const query = $<HTMLInputElement>('lgBranchSearch').value.trim().toLowerCase();
    const collapsed = new Set(this.ui.branchesCollapsed);
    const rows: BranchRow[] = [];
    const matches = (n: BranchNode): boolean =>
      !query || (!!n.ref && n.kind !== 'head' && n.ref.toLowerCase().includes(query)) || n.children.some(matches);
    const walk = (nodes: BranchNode[], depth: number) => {
      for (const n of nodes) {
        if (!matches(n)) continue;
        const expanded = !!query || (n.key === 'tags' ? !!this.ui.tagsExpanded : !collapsed.has(n.key));
        rows.push({ node: n, depth, expanded });
        if (n.children.length && expanded) walk(n.children, depth + 1);
      }
    };
    walk(this.buildBranchTree(), 0);
    this.branchRows = rows;
    const html = rows.map(({ node: n, depth, expanded }) => {
      const sel = n.key === this.selectedBranch ? ' selected' : '';
      const filtered = n.ref && this.ui.filter.branches?.includes(n.ref) ? ' filtered' : '';
      const twisty = n.children.length
        ? `<span class="twisty codicon codicon-chevron-${expanded ? 'down' : 'right'}" data-action="twisty"></span>`
        : '<span class="twisty"></span>';
      let mark = '';
      if (n.kind === 'remote' || n.kind === 'folder') mark = `<span class="icon codicon codicon-folder"></span>`;
      else if (n.kind === 'tag') mark = `<span class="icon ref-icon tagged">${icon('tag')}</span>`;
      else if (n.current) mark = `<span class="icon ref-icon local current">${icon('tag')}</span>`;
      else if (n.favorite) mark = `<span class="icon ref-icon favorite">${icon('star-full')}</span>`;
      else if (n.kind === 'branch') mark = '<span class="icon"></span>';
      const ctx = JSON.stringify(n.kind === 'tag' ? { webviewSection: 'tag', ...this.branchTarget(n), preventDefaultContextMenuItems: true }
        : n.ref ? { webviewSection: 'branch', ...this.branchTarget(n), favorite: !!n.favorite, preventDefaultContextMenuItems: true }
          : n.kind === 'remote' ? { webviewSection: 'remote', remote: n.label, preventDefaultContextMenuItems: true }
            : { preventDefaultContextMenuItems: true });
      return `<div class="row branch-row kind-${n.kind}${sel}${filtered}" data-key="${attr(n.key)}" style="--depth:${depth}" role="treeitem" data-vscode-context="${attr(ctx)}">`
        + `${twisty}${mark}<span class="name">${esc(n.label)}</span></div>`;
    });
    $('lgBranchTree').innerHTML = html.join('') || '<div class="placeholder small">No branches</div>';
    this.syncBranchButtons();
  }

  /** ★ marks or unmarks the selected branch; the trash deletes a branch or a tag. */
  private syncBranchButtons(): void {
    const node = this.branchRows.find((r) => r.node.key === this.selectedBranch)?.node;
    const isBranch = node?.kind === 'branch';
    const fav = $<HTMLButtonElement>('lgFavorite');
    const favTitle = isBranch && node.favorite ? 'Unmark as Favorite' : 'Mark as Favorite';
    fav.disabled = !isBranch;
    fav.title = favTitle;
    fav.setAttribute('aria-label', favTitle);
    fav.querySelector('.codicon')!.className = `codicon codicon-${isBranch && node.favorite ? 'star-full' : 'star-empty'}`;
    const delTitle = node?.kind === 'tag' ? 'Delete Tag' : 'Delete Branch';
    $('lgDelete').title = delTitle;
    $('lgDelete').setAttribute('aria-label', delTitle);
  }

  /** What branch actions need to know about a row. */
  private branchTarget(n: BranchNode): { ref: string; branchKind: 'head' | 'local' | 'remote' | 'tag'; current: boolean } {
    if (n.kind === 'head') return { ref: 'HEAD', branchKind: 'head', current: true };
    if (n.kind === 'tag') return { ref: n.ref!, branchKind: 'tag', current: false };
    return { ref: n.ref!, branchKind: n.remote ? 'remote' : 'local', current: !!n.current };
  }

  private selectedBranchTarget(): ReturnType<LogView['branchTarget']> | undefined {
    const node = this.branchRows.find((r) => r.node.key === this.selectedBranch)?.node;
    return node?.ref ? this.branchTarget(node) : undefined;
  }

  private markBranchFilter(): void {
    if (this.refs) this.renderBranches();
  }

  private bindBranches(): void {
    const tree = $('lgBranchTree');
    const search = $<HTMLInputElement>('lgBranchSearch');
    search.addEventListener('input', () => this.renderBranches());
    search.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        tree.focus();
        const first = this.branchRows.find((r) => r.node.ref);
        if (first) this.selectBranch(first.node.key);
      } else if (e.key === 'Escape' && search.value) {
        e.preventDefault();
        search.value = '';
        this.renderBranches();
      }
    });
    const rowOf = (target: EventTarget | null) => {
      const el = (target as HTMLElement | null)?.closest<HTMLElement>('.branch-row');
      return el ? this.branchRows.find((r) => r.node.key === el.dataset.key) : undefined;
    };
    tree.addEventListener('click', (e) => {
      const row = rowOf(e.target);
      if (!row) return;
      if ((e.target as HTMLElement).closest('[data-action="twisty"]')) this.toggleBranchNode(row);
      else this.selectBranch(row.node.key);
    });
    tree.addEventListener('dblclick', (e) => {
      const row = rowOf(e.target);
      if (!row) return;
      if (row.node.ref) this.filterByBranch(row.node.ref);
      else this.toggleBranchNode(row);
    });
    tree.addEventListener('contextmenu', (e) => {
      const row = rowOf(e.target);
      if (row && row.node.key !== this.selectedBranch) this.selectBranch(row.node.key);
    });
    tree.addEventListener('keydown', (e) => {
      const i = this.branchRows.findIndex((r) => r.node.key === this.selectedBranch);
      const row = this.branchRows[i];
      let handled = true;
      if (e.key === 'ArrowDown') this.selectBranch(this.branchRows[Math.min(this.branchRows.length - 1, i + 1)]?.node.key);
      else if (e.key === 'ArrowUp') this.selectBranch(this.branchRows[Math.max(0, i - 1)]?.node.key);
      else if (e.key === 'ArrowRight' && row && row.node.children.length && !row.expanded) this.toggleBranchNode(row);
      else if (e.key === 'ArrowLeft' && row && row.node.children.length && row.expanded) this.toggleBranchNode(row);
      else if (e.key === 'Enter' && row?.node.ref) this.filterByBranch(row.node.ref);
      else if ((e.key === 'Delete' || (e.key === 'Backspace' && primaryMod(e))) && row?.node.ref && row.node.kind !== 'head') {
        post({ type: 'logAction', action: 'deleteBranch', ...this.branchTarget(row.node) });
      } else handled = false;
      if (handled) e.preventDefault();
    });
  }

  private toggleBranchNode(row: BranchRow): void {
    if (row.node.key === 'tags') {
      this.ui.tagsExpanded = !row.expanded;
      this.persist();
      this.renderBranches();
      return;
    }
    const set = new Set(this.ui.branchesCollapsed);
    if (row.expanded) set.add(row.node.key);
    else set.delete(row.node.key);
    this.ui.branchesCollapsed = [...set];
    this.persist();
    this.renderBranches();
  }

  /** Selecting a branch shows where it is in the log (JetBrains: navigate to the branch head). */
  private selectBranch(key: string | undefined): void {
    if (!key) return;
    this.selectedBranch = key;
    this.renderBranches();
    $('lgBranchTree').querySelector('.branch-row.selected')?.scrollIntoView({ block: 'nearest' });
    const node = this.branchRows.find((r) => r.node.key === key)?.node;
    const refs = this.refs;
    clearTimeout(this.branchTimer);
    if (!node?.ref || !refs) return;
    const hash = node.ref === 'HEAD' ? refs.head.hash
      : (node.kind === 'tag' ? refs.tags : [...refs.local, ...refs.remote]).find((b) => b.name === node.ref)?.hash;
    if (!hash) return;
    if (this.reveal(hash)) {
      this.target = null;
      return;
    }
    // Further down than loaded: load up to it, unless the arrows are only passing over this branch.
    const ref = node.ref;
    this.branchTimer = window.setTimeout(() => this.revealOrLoad(hash, ref), 250);
  }

  /** Double-click or Enter on a branch: show only its history (the Branch filter). */
  private filterByBranch(ref: string): void {
    clearTimeout(this.branchTimer);
    this.setFilter({ branches: [ref], compare: undefined }, ['branches', [ref]]);
  }

  // ---------------------------------------------------------------- layout

  private applyLayout(): void {
    const root = $('lgRoot');
    root.style.setProperty('--branches-width', `${this.ui.branchesWidth}px`);
    root.style.setProperty('--details-width', `${this.ui.detailsWidth}px`);
    root.style.setProperty('--files-share', String(this.ui.filesShare));
    root.classList.toggle('no-branches', !this.ui.branchesVisible);
    const toggle = $('lgToggleBranches');
    toggle.innerHTML = icon(this.ui.branchesVisible ? 'chevron-left' : 'chevron-right');
    toggle.title = this.ui.branchesVisible ? 'Hide Branches' : 'Show Branches';
    $('lgGroup').classList.toggle('on', this.filesUi.groupByDir);
  }

  private bindSplitters(): void {
    let start = 0;
    dragHandle($('lgSplitBranches'), () => {
      start = this.ui.branchesWidth;
    }, (dx) => {
      this.ui.branchesWidth = Math.max(140, Math.min(window.innerWidth * 0.45, start + dx));
      this.applyLayout();
    }, this.persist);
    dragHandle($('lgSplitDetails'), () => {
      start = this.ui.detailsWidth;
    }, (dx) => {
      this.ui.detailsWidth = Math.max(200, Math.min(window.innerWidth * 0.6, start - dx));
      this.applyLayout();
    }, this.persist);
    let height = 1;
    dragHandle($('lgSplitInfo'), () => {
      start = this.ui.filesShare;
      height = $('lgDetails').clientHeight || 1;
    }, (_dx, dy) => {
      this.ui.filesShare = Math.max(0.15, Math.min(0.85, start + dy / height));
      this.applyLayout();
    }, this.persist);
  }
}
