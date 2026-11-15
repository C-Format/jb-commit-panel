// Log tab of the Git panel, extension side: pages of `git log`, branches and tags for the Branches
// pane, details of the selected commit, the Branch / User / Date / Paths filter pickers, and a
// signature of the refs so the log reloads when a branch, a tag or HEAD moves.
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { CommitDiff } from './diffWindow';
import type { CombinedRevs, Git, LogQuery } from './git';
import type { IconResolver } from './icons';
import type { CommitDetails, FileEntry, FromWebview, LogFilter, RefsInfo, ToWebview } from './shared/protocol';
import { errorText } from './util';

/** Several selected commits: their changes together are shown for up to this many. */
const MAX_COMBINED = 100;
/** …and the details of up to this many. */
const MAX_DETAILS = 50;
/** Favorite branches (★) of the workspace; until the user picks some, master and main are. */
const FAVORITES_KEY = 'jbCommitPanel.favoriteBranches';

/** A file of the selected commit(s) and the revisions its change goes between (the files menu of the Log). */
export interface FileRevision {
  entry: FileEntry;
  /** Before the change; null: nothing before (a root commit). An added file isn't there yet. */
  parent: string | null;
  /** With the change; a deleted file isn't there any more. */
  rev: string;
}

/** Several selected commits (newest first): details, and their changes together unless there are too many. */
interface Selection {
  key: string;
  commits: CommitDetails[];
  total: number;
  files: FileEntry[];
  revs: Record<string, CombinedRevs>;
  tooMany: boolean;
}

export interface LogHost {
  git(): Git;
  root(): string | undefined;
  readonly icons: IconResolver;
  /** Post to the panel webview. */
  post(m: ToWebview): void;
  /** URI of a local file inside the panel webview. */
  panelUri(u: vscode.Uri): string;
  showDiff(diff: CommitDiff): Promise<void>;
  /** The workspace's memory (favorite branches, kept per project like JetBrains). */
  readonly state: vscode.Memento;
}

type LogMessage = Extract<FromWebview, { type: `log${string}` } | { type: 'copy' }>;

export class GitLog {
  /** The Log tab asked for something, so keep it up to date. */
  private used = false;
  private signature?: string;
  private detailsSeq = 0;
  private lastDetails?: { hash: string; details: CommitDetails; files: FileEntry[] };
  private lastSelection?: Selection;

  constructor(private readonly host: LogHost) {}

  static handles(m: FromWebview): m is LogMessage {
    return m.type.startsWith('log') || m.type === 'copy';
  }

  async handle(m: LogMessage): Promise<void> {
    switch (m.type) {
      case 'logRefsRequest':
        this.used = true;
        await this.sendRefs();
        break;
      case 'logLoad':
        this.used = true;
        await this.load(m.requestId, m.filter, m.skip, m.count);
        break;
      case 'logSelect':
        if (m.hashes && m.hashes.length > 1) await this.selectMany(m.hashes);
        else await this.select(m.hash);
        break;
      case 'logPick':
        await this.pick(m.kind, m.filter);
        break;
      case 'logShowDiff':
        if (m.hashes && m.hashes.length > 1) await this.showDiffMany(m.hashes, m.path);
        else await this.showDiff(m.hash, m.path);
        break;
      case 'copy':
        await vscode.env.clipboard.writeText(m.text);
        vscode.window.setStatusBarMessage('$(copy) Copied', 2000);
        break;
    }
  }

  /** Explicit Refresh: reload the log as well, even if no ref moved. */
  refresh(): void {
    if (this.used) this.host.post({ type: 'logChanged' });
  }

  /** The repository was switched: whatever the log shows is someone else's. */
  reset(): void {
    this.signature = undefined;
    this.lastDetails = undefined;
    this.lastSelection = undefined;
    if (this.used) this.host.post({ type: 'logChanged' });
  }

  /** After a status refresh: tell the webview to reload when a branch, a tag or HEAD moved. */
  async checkRefs(): Promise<void> {
    const root = this.host.root();
    if (!this.used || !root) return;
    const signature = await this.refsSignature(root);
    if (this.signature !== undefined && signature !== this.signature) this.host.post({ type: 'logChanged' });
    this.signature = signature;
  }

  private async refsSignature(root: string): Promise<string> {
    const git = this.host.git();
    const run = (args: string[]) => git.text(root, args).catch(() => '');
    const [refs, head, branch] = await Promise.all([
      run(['for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads', 'refs/remotes', 'refs/tags']),
      run(['rev-parse', '--verify', '--quiet', 'HEAD']),
      run(['symbolic-ref', '--quiet', 'HEAD']),
    ]);
    return `${head.trim()} ${branch.trim()}\n${refs}`;
  }

  private async sendRefs(): Promise<void> {
    const root = this.host.root();
    if (!root) return;
    try {
      const git = this.host.git();
      const [refs, signature, remotes] = await Promise.all([git.refs(root), this.refsSignature(root), git.remotes(root)]);
      this.signature ??= signature;
      this.host.post({ type: 'logRefs', refs: { ...refs, favorites: this.favorites(refs), remotes } });
    } catch (e) {
      console.warn(`[jb-commit-panel] refs: ${errorText(e)}`);
    }
  }

  /** The favorite branches: the ones the user marked, or master and main (and theirs on the remotes). */
  private favorites(refs: RefsInfo): string[] {
    const saved = this.host.state.get<string[]>(FAVORITES_KEY);
    if (saved) return saved;
    return [...refs.local.map((b) => b.name).filter((n) => /^(master|main)$/.test(n)),
      ...refs.remote.map((b) => b.name).filter((n) => /^[^/]+\/(master|main)$/.test(n))];
  }

  /** Mark / Unmark as Favorite (★ of the Branches pane, its context menu). */
  async toggleFavorite(ref: string): Promise<void> {
    const root = this.host.root();
    if (!root || !ref || ref === 'HEAD') return;
    const list = new Set(this.favorites(await this.host.git().refs(root)));
    if (!list.delete(ref)) list.add(ref);
    await this.host.state.update(FAVORITES_KEY, [...list]);
    await this.sendRefs();
  }

  private async load(requestId: number, filter: LogFilter, skip: number, count: number): Promise<void> {
    const root = this.host.root();
    if (!root) {
      this.host.post({ type: 'logCommits', requestId, skip, commits: [], hasMore: false, error: 'No Git repository in this workspace' });
      return;
    }
    const query: LogQuery = {
      ref: filter.compare ? `${filter.compare.base}..${filter.compare.head}` : filter.branch,
      text: filter.text.trim() || undefined,
      regex: filter.regex,
      matchCase: filter.matchCase,
      author: filter.user,
      since: filter.since,
      until: filter.until,
      paths: filter.paths,
      skip,
      count,
    };
    try {
      const { commits, hasMore } = await this.host.git().log(root, query);
      this.host.post({ type: 'logCommits', requestId, skip, commits, hasMore });
    } catch (e) {
      this.host.post({ type: 'logCommits', requestId, skip, commits: [], hasMore: false, error: errorText(e) });
    }
  }

  private async select(hash: string): Promise<void> {
    const root = this.host.root();
    if (!root) return;
    const seq = ++this.detailsSeq;
    const git = this.host.git();
    try {
      const details = await git.commitDetails(root, hash);
      const files = await git.commitChanges(root, details.hash, details.parents[0]);
      if (seq !== this.detailsSeq) return;
      this.lastDetails = { hash, details, files };
      this.host.post({ type: 'logDetails', hash, details, ...this.withIcons(files) });
      const branches = await git.branchesContaining(root, details.hash).catch(() => []);
      if (seq === this.detailsSeq) this.host.post({ type: 'logContains', hash, branches });
    } catch (e) {
      if (seq === this.detailsSeq) this.host.post({ type: 'logDetails', hash, files: [], error: errorText(e), iconCss: '' });
    }
  }

  /** Several selected commits: their details and their changes together, like JetBrains. */
  private async selectMany(hashes: string[]): Promise<void> {
    const root = this.host.root();
    if (!root) return;
    const seq = ++this.detailsSeq;
    const key = hashes.join(',');
    try {
      const s = await this.selection(root, hashes);
      if (seq !== this.detailsSeq) return;
      this.host.post({
        type: 'logDetails',
        hash: key,
        commits: s.commits.slice(0, MAX_DETAILS),
        total: s.total,
        notice: s.tooMany ? `Select at most ${MAX_COMBINED} commits to see their changes` : undefined,
        ...this.withIcons(s.files),
      });
    } catch (e) {
      if (seq === this.detailsSeq) this.host.post({ type: 'logDetails', hash: key, files: [], error: errorText(e), iconCss: '' });
    }
  }

  private async selection(root: string, hashes: string[]): Promise<Selection> {
    const key = hashes.join(',');
    if (this.lastSelection?.key === key) return this.lastSelection;
    const git = this.host.git();
    const tooMany = hashes.length > MAX_COMBINED;
    const commits = await git.commitsDetails(root, tooMany ? hashes.slice(0, MAX_DETAILS) : hashes);
    // The Log lists children before parents, so the other way round parents come first.
    const { files, revs } = tooMany ? { files: [], revs: {} } : await git.combinedChanges(root, [...commits].reverse());
    this.lastSelection = { key, commits, total: hashes.length, files, revs, tooMany };
    return this.lastSelection;
  }

  /**
   * The files at these paths among the changes of the selected commit (`key`: its hash) or commits (their
   * hashes joined with commas, as the details have them), each with the revisions it changed between.
   */
  async revisionsOf(key: string, paths: string[]): Promise<{ root: string; label: string; files: FileRevision[] } | undefined> {
    const root = this.host.root();
    if (!root || !key || !paths.length) return undefined;
    const wanted = new Set(paths);
    const hashes = key.split(',');
    if (hashes.length > 1) {
      const s = await this.selection(root, hashes);
      return {
        root,
        label: `${s.total} commits`,
        files: s.files.filter((f) => wanted.has(f.path))
          .map((entry) => ({ entry, parent: s.revs[entry.path]?.parent ?? null, rev: s.revs[entry.path]?.rev ?? s.commits[0].hash })),
      };
    }
    const d = await this.detailsOf(root, hashes[0]);
    return {
      root,
      label: d.details.hash.slice(0, 8),
      files: d.files.filter((f) => wanted.has(f.path)).map((entry) => ({ entry, parent: d.details.parents[0] ?? null, rev: d.details.hash })),
    };
  }

  private async detailsOf(root: string, hash: string): Promise<{ hash: string; details: CommitDetails; files: FileEntry[] }> {
    if (this.lastDetails?.hash === hash) return this.lastDetails;
    const git = this.host.git();
    const details = await git.commitDetails(root, hash);
    return { hash, details, files: await git.commitChanges(root, details.hash, details.parents[0]) };
  }

  /** Files with their icons for the panel webview. */
  private withIcons(files: FileEntry[]): Pick<Extract<ToWebview, { type: 'logDetails' }>, 'files' | 'folderIcon' | 'folderOpenIcon' | 'iconCss'> {
    const toUri = (u: vscode.Uri) => this.host.panelUri(u);
    const withIcons = files.map((f) => ({ ...f, icon: this.host.icons.resolve(f.path, toUri) }));
    const folder = this.host.icons.folderIcons(toUri);
    return {
      files: withIcons,
      folderIcon: folder.closed,
      folderOpenIcon: folder.open,
      iconCss: this.host.icons.css([...withIcons.map((f) => f.icon), folder.closed, folder.open], toUri),
    };
  }

  /** The diff window with the changes of several commits together. */
  private async showDiffMany(hashes: string[], selected: string | undefined): Promise<void> {
    const root = this.host.root();
    if (!root) return;
    const s = await this.selection(root, hashes);
    if (s.tooMany) {
      void vscode.window.showInformationMessage(`Select at most ${MAX_COMBINED} commits to see their changes.`);
      return;
    }
    if (!s.files.length) {
      void vscode.window.showInformationMessage('No changes in these commits.');
      return;
    }
    await this.host.showDiff({
      hash: s.commits[0].hash,
      title: `Changes in ${s.total} commits`,
      files: s.files,
      revs: s.revs,
      selected: selected && s.revs[selected] ? selected : s.files[0].path,
    });
  }

  private async showDiff(hash: string, selected: string | undefined): Promise<void> {
    const root = this.host.root();
    if (!root) return;
    const { details, files } = await this.detailsOf(root, hash);
    if (!files.length) {
      void vscode.window.showInformationMessage('No changes in this commit.');
      return;
    }
    const subject = details.message.split('\n')[0];
    await this.host.showDiff({
      hash: details.hash,
      parent: details.parents[0],
      title: `${details.hash.slice(0, 8)}  ${subject}`,
      files,
      selected: selected ?? files[0].path,
    });
  }

  // ------------------------------------------------------------ filter pickers

  private async pick(kind: 'branch' | 'user' | 'date' | 'paths', filter: LogFilter): Promise<void> {
    const root = this.host.root();
    if (!root) return;
    let picked: Partial<LogFilter> | undefined;
    if (kind === 'branch') picked = await this.pickBranch(root, filter);
    else if (kind === 'user') picked = await this.pickUser(root, filter);
    else if (kind === 'date') picked = await pickDate(filter);
    else picked = await pickPaths(root, filter);
    if (picked) this.host.post({ type: 'logPicked', kind, filter: picked });
  }

  private async pickBranch(root: string, filter: LogFilter): Promise<Partial<LogFilter> | undefined> {
    const refs = await this.host.git().refs(root);
    type Item = vscode.QuickPickItem & { ref?: string };
    const sep = (label: string): Item => ({ label, kind: vscode.QuickPickItemKind.Separator });
    const item = (label: string, ref: string | undefined, description?: string): Item => ({
      label, ref, description, picked: filter.branch === ref,
    });
    const items: Item[] = [
      item('All branches', undefined),
      item('HEAD (Current Branch)', 'HEAD', refs.head.branch ?? undefined),
      sep('Local'),
      ...refs.local.map((b) => item(b.name, b.name, b.name === refs.head.branch ? 'current' : undefined)),
      sep('Remote'),
      ...refs.remote.map((b) => item(b.name, b.name)),
    ];
    if (refs.tags.length) items.push(sep('Tags'), ...refs.tags.map((t) => item(t.name, t.name)));
    const pick = await vscode.window.showQuickPick(items, { title: 'Filter by Branch', placeHolder: 'Branch or tag' });
    return pick && { branch: pick.ref, compare: undefined };
  }

  private async pickUser(root: string, filter: LogFilter): Promise<Partial<LogFilter> | undefined> {
    const git = this.host.git();
    const [authors, me] = await Promise.all([git.authors(root), git.userName(root)]);
    type Item = vscode.QuickPickItem & { user?: string };
    const items: Item[] = [{ label: 'All users', user: undefined }];
    if (me) items.push({ label: 'me', description: me, user: me });
    for (const a of authors) if (a !== me) items.push({ label: a, user: a });
    for (const i of items) i.picked = i.user === filter.user;
    const pick = await vscode.window.showQuickPick(items, { title: 'Filter by User', placeHolder: 'User name', matchOnDescription: true });
    return pick && { user: pick.user };
  }
}

async function pickDate(filter: LogFilter): Promise<Partial<LogFilter> | undefined> {
  type Item = vscode.QuickPickItem & { since?: string };
  const items: Item[] = [
    { label: 'All dates' },
    { label: 'Last 24 hours', since: '24 hours ago' },
    { label: 'Last 7 days', since: '7 days ago' },
    { label: 'Last 30 days', since: '30 days ago' },
    { label: 'Last year', since: '1 year ago' },
    { label: 'Select…', description: 'commits since a date' },
  ];
  for (const i of items) i.picked = i.since !== undefined && i.since === filter.since;
  const pick = await vscode.window.showQuickPick(items, { title: 'Filter by Date' });
  if (!pick) return undefined;
  if (pick.label === 'All dates') return { since: undefined, until: undefined, dateLabel: undefined };
  if (pick.since) return { since: pick.since, until: undefined, dateLabel: pick.label };
  const value = await vscode.window.showInputBox({
    title: 'Commits Since',
    prompt: 'Date as YYYY-MM-DD',
    value: /^\d{4}-\d{2}-\d{2}$/.test(filter.since ?? '') ? filter.since : new Date().toISOString().slice(0, 10),
    validateInput: (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v.trim()) && !Number.isNaN(Date.parse(v.trim())) ? undefined : 'YYYY-MM-DD'),
  });
  return value ? { since: value.trim(), until: undefined, dateLabel: `Since ${value.trim()}` } : undefined;
}

async function pickPaths(root: string, filter: LogFilter): Promise<Partial<LogFilter> | undefined> {
  if (filter.paths?.length) {
    const action = await vscode.window.showQuickPick(
      [{ label: 'All paths' }, { label: 'Select files or folders…' }],
      { title: 'Filter by Paths', placeHolder: filter.paths.join(', ') },
    );
    if (!action) return undefined;
    if (action.label === 'All paths') return { paths: undefined };
  }
  const uris = await vscode.window.showOpenDialog({
    defaultUri: vscode.Uri.file(root),
    canSelectFiles: true,
    canSelectFolders: true,
    canSelectMany: true,
    openLabel: 'Filter',
    title: 'Show commits that change these files or folders',
  });
  if (!uris?.length) return undefined;
  const paths = uris
    .map((u) => path.relative(root, u.fsPath).split(path.sep).join('/'))
    .filter((p) => p && !p.startsWith('..'));
  if (!paths.length) {
    void vscode.window.showWarningMessage('Choose files or folders inside the repository.');
    return undefined;
  }
  return { paths };
}
