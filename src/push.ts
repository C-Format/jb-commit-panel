// Push Commits dialog (⇧⌘K), like JetBrains: what a branch would push (its commits on the left, their
// files on the right, a diff preview below), where to (the remote and the branch there, both can be
// changed), Push tags, and Push / Force Push. A modal window above VS Code like the commit dialog.
// The push itself goes through VS Code's git extension so its sign-in works; a rejected push offers
// Merge / Rebase and then pushes again, as JetBrains does. Push All up to Here… (a commit in the Log)
// opens the dialog for the current branch only up to that commit.
import * as path from 'node:path';
import * as vscode from 'vscode';
import { revisionDiff } from './diffWindow';
import type { Git, Outgoing } from './git';
import { FORCE_WITH_LEASE, type Repository } from './gitApi';
import type { IconResolver } from './icons';
import { modalEditorsEnabled, ModalSize, openModalEditor } from './modal';
import type { FileEntry, FromWebview, PushInfo, PushPrefs, PushTags, SyntaxPalette, ToWebview } from './shared/protocol';
import { errorText } from './util';

const PUSH_URI = vscode.Uri.from({ scheme: 'jbcp-push', path: '/Push Commits' });
const PREFS_KEY = 'jbCommitPanel.pushPrefs';
const SIZE_KEY = 'jbCommitPanel.pushDialogSize';
/** The commit list key of the branch row: the changes of all the commits together. */
const ALL = 'all';
const MAX_COMMITS = 1000;

export interface PushHost {
  git(): Git;
  root(): string | undefined;
  /** The repository in VS Code's git extension (push and fetch with its credentials). */
  repo(): Repository | undefined;
  readonly icons: IconResolver;
  palette(): SyntaxPalette;
  readonly globalState: vscode.Memento;
  webviewOptions(): vscode.WebviewOptions;
  html(webview: vscode.Webview): string;
  openFile(relPath: string): Promise<void>;
  refresh(): Promise<void>;
  showLocalChanges(): Promise<void>;
  /** The Conflicts dialog, when Merge / Rebase of a rejected push stops on conflicts. */
  resolveConflicts(): Promise<boolean>;
  /** Closes the other modal windows (commit dialog, diff window): one modal window at a time. */
  closeOtherModals(): void;
}

/** The branch being pushed, where to, and what goes there. */
interface PushState {
  root: string;
  branch: string;
  /** Push All up to Here…: the (current) branch goes only up to this commit. */
  upTo?: string;
  remotes: string[];
  remote: string | null;
  target: string;
  upstream: { remote: string; branch: string } | null;
  remoteBranches: string[];
  out?: Outgoing;
  error?: string;
}

/** Changed files of a row of the commit list, and the revisions to diff them between. */
interface Changes {
  files: FileEntry[];
  base: string | null;
  rev: string;
}

interface PushOptions {
  force: boolean;
  tags: PushTags;
}

type PushMessage = Extract<FromWebview, { type: `push${string}` }>;

export class PushDialog implements vscode.Disposable {
  static readonly viewType = 'jbCommitPanel.pushDialog';

  private panel?: vscode.WebviewPanel;
  private ready = false;
  private modal = false;
  private state?: PushState;
  /** A window being opened by show(), picked up in resolveCustomEditor. */
  private requested = false;
  private changesCache = new Map<string, Promise<Changes | undefined>>();
  private pushing = false;
  private readonly size: ModalSize;

  constructor(private readonly host: PushHost) {
    this.size = new ModalSize(host.globalState, SIZE_KEY, { width: 900, height: 600 });
  }

  readonly provider: vscode.CustomReadonlyEditorProvider = {
    openCustomDocument: (uri) => ({ uri, dispose: () => {} }),
    resolveCustomEditor: (_document, panel) => {
      const requested = this.requested;
      this.requested = false;
      if (!requested || !this.state) {
        panel.dispose(); // restored by VS Code with nothing to show
        return;
      }
      this.attach(panel, modalEditorsEnabled());
    },
  };

  /**
   * Push… (⇧⌘K): the dialog for a local branch, the current one by default. Push All up to Here… (`upTo`,
   * a commit in the Log): the current branch only up to that commit, as in JetBrains.
   */
  async show(branch?: string, upTo?: string): Promise<void> {
    const root = this.host.root();
    if (!root) {
      void vscode.window.showInformationMessage('There is no Git repository to push from.');
      return;
    }
    if (this.pushing) {
      void vscode.window.showInformationMessage('A push is still running.');
      return;
    }
    const git = this.host.git();
    const head = await git.head(root);
    const name = branch ?? head.branch;
    if (!name) {
      void vscode.window.showInformationMessage('HEAD is detached: check out a branch to push it.');
      return;
    }
    if (name === head.branch && !head.short) {
      void vscode.window.showInformationMessage(`Nothing to push: ${name} has no commits yet.`);
      return;
    }
    if (upTo && (name !== head.branch || !(await git.isInHead(root, upTo)))) {
      void vscode.window.showInformationMessage(`${upTo.slice(0, 8)} is not in the current branch: check out its branch to push up to it.`);
      return;
    }
    this.state = await this.load(root, name, upTo);
    this.changesCache.clear();
    if (this.panel) {
      this.panel.title = this.title();
      this.sendInit();
      // reveal() would take a modal editor out of the modal part (and close it); opening it again shows it.
      if (this.modal) await openModalEditor(PUSH_URI, PushDialog.viewType);
      else this.panel.reveal(undefined, false);
      return;
    }
    this.host.closeOtherModals();
    this.requested = true;
    if (await openModalEditor(PUSH_URI, PushDialog.viewType, this.size.get())) return;
    this.requested = false;
    const panel = vscode.window.createWebviewPanel(
      PushDialog.viewType,
      this.title(),
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
      { ...this.host.webviewOptions(), retainContextWhenHidden: true },
    );
    this.attach(panel, false);
  }

  /** Pushes what the open dialog shows, as its Push button would (used by the smoke test). */
  async pushOpen(opts: Partial<PushOptions> = {}): Promise<boolean> {
    if (!this.state) return false;
    await this.run({ force: !!opts.force, tags: opts.tags ?? 'none' });
    return true;
  }

  updatePalette(): void {
    this.post({ type: 'palette', palette: this.host.palette() });
  }

  /** After an icon theme change. Only when the roots really changed: new options reload the webview. */
  applyWebviewOptions(): void {
    if (!this.panel) return;
    const options = this.host.webviewOptions();
    const roots = (o: vscode.WebviewOptions) => (o.localResourceRoots ?? []).map(String).join('\n');
    if (roots(this.panel.webview.options) !== roots(options)) this.panel.webview.options = options;
  }

  closeModal(): void {
    if (this.modal) this.panel?.dispose();
  }

  dispose(): void {
    this.panel?.dispose();
  }

  // ------------------------------------------------------------ window

  private title(): string {
    return this.state ? `Push Commits to ${path.basename(this.state.root)}` : 'Push Commits';
  }

  private attach(panel: vscode.WebviewPanel, modal: boolean): void {
    if (this.panel && this.panel !== panel) this.panel.dispose();
    this.panel = panel;
    this.modal = modal;
    this.ready = false;
    panel.title = this.title();
    panel.webview.options = this.host.webviewOptions();
    const subscription = panel.webview.onDidReceiveMessage((m: FromWebview) => void this.onMessage(m, panel));
    panel.onDidDispose(() => {
      subscription.dispose();
      if (this.panel === panel) {
        this.panel = undefined;
        this.ready = false;
        this.state = undefined;
        this.changesCache.clear();
      }
    });
    panel.webview.html = this.host.html(panel.webview);
  }

  private post(m: ToWebview): void {
    if (this.panel && this.ready) void this.panel.webview.postMessage(m);
  }

  private info(): PushInfo | undefined {
    const s = this.state;
    if (!s) return undefined;
    return {
      repoName: path.basename(s.root),
      branch: s.branch,
      upTo: s.upTo,
      remotes: s.remotes,
      remote: s.remote,
      target: s.target,
      isNew: !!s.out?.isNew,
      commits: s.out?.commits ?? [],
      more: !!s.out?.more,
      remoteBranches: s.remoteBranches,
      error: s.error,
    };
  }

  private sendInit(): void {
    const info = this.info();
    if (info) this.post({ type: 'pushInit', info, prefs: this.host.globalState.get<PushPrefs>(PREFS_KEY) ?? {} });
  }

  private sendInfo(): void {
    const info = this.info();
    if (info) this.post({ type: 'pushInfo', info });
  }

  private async onMessage(m: FromWebview, panel: vscode.WebviewPanel): Promise<void> {
    if (panel !== this.panel) return;
    try {
      if (m.type.startsWith('push')) {
        await this.handle(m as PushMessage);
        return;
      }
      switch (m.type) {
        case 'ready':
          this.ready = true;
          this.post({ type: 'palette', palette: this.host.palette() });
          this.sendInit();
          break;
        case 'open':
          await this.host.openFile(m.path);
          break;
        case 'cancel':
          panel.dispose();
          break;
        case 'dialogSize':
          if (this.modal) await this.size.remember(m.width, m.height);
          break;
      }
    } catch (e) {
      void vscode.window.showErrorMessage(errorText(e));
    }
  }

  private async handle(m: PushMessage): Promise<void> {
    switch (m.type) {
      case 'pushSelect':
        await this.sendFiles(m.key);
        break;
      case 'pushDiff': {
        const s = this.state;
        const c = await this.changes(m.key);
        const entry = c?.files.find((f) => f.path === m.path);
        if (s && c && entry) this.post(await revisionDiff(this.host.git(), s.root, entry, c.base, c.rev, m.requestId));
        break;
      }
      case 'pushRemote':
        await this.pickRemote();
        break;
      case 'pushTarget':
        await this.setTarget(m.target);
        break;
      case 'pushRun':
        await this.run({ force: m.force, tags: m.tags });
        break;
      case 'pushPrefs':
        await this.host.globalState.update(PREFS_KEY, m.prefs);
        break;
    }
  }

  // ------------------------------------------------------------ what goes where

  /**
   * The push of `branch` (up to the commit `upTo`, or all of it): to `remote`/`target` when given,
   * otherwise to its upstream or a branch of the same name.
   */
  private async load(root: string, branch: string, upTo: string | undefined, remote?: string | null, target?: string): Promise<PushState> {
    const git = this.host.git();
    const [remotes, upstream] = await Promise.all([git.remotes(root), git.upstreamOf(root, branch)]);
    const chosen = remote !== undefined && (remote === null || remotes.includes(remote)) ? remote
      : upstream && remotes.includes(upstream.remote) ? upstream.remote
        : remotes.includes('origin') ? 'origin' : remotes[0] ?? null;
    const state: PushState = {
      root,
      branch,
      upTo,
      remotes,
      remote: chosen,
      target: target ?? (upstream && upstream.remote === chosen ? upstream.branch : branch),
      upstream,
      remoteBranches: [],
    };
    if (!chosen) return state;
    try {
      [state.out, state.remoteBranches] = await Promise.all([
        git.outgoing(root, branch, chosen, state.target, MAX_COMMITS, upTo),
        git.remoteBranches(root, chosen),
      ]);
    } catch (e) {
      state.error = errorText(e);
    }
    return state;
  }

  private async reload(remote: string | null, target: string): Promise<void> {
    const s = this.state;
    if (!s) return;
    this.state = await this.load(s.root, s.branch, s.upTo, remote, target);
    this.changesCache.clear();
    this.sendInfo();
  }

  /** Click on the remote: another remote, or a new one ("Define Remote…" like JetBrains). */
  private async pickRemote(): Promise<void> {
    const s = this.state;
    if (!s) return;
    const define = '$(add) Define Remote…';
    let remote: string | undefined;
    if (s.remotes.length) {
      const pick = await vscode.window.showQuickPick(
        [...s.remotes.map((r) => ({ label: r, description: r === s.remote ? 'current' : undefined })), { label: define }],
        { title: `Push ${s.branch} to`, placeHolder: 'Remote' },
      );
      if (!pick) return;
      remote = pick.label === define ? await this.defineRemote(s) : pick.label;
    } else {
      remote = await this.defineRemote(s);
    }
    if (remote && remote !== s.remote && this.state === s) await this.reload(remote, s.target);
    else this.sendInfo();
  }

  private async defineRemote(s: PushState): Promise<string | undefined> {
    const name = (await vscode.window.showInputBox({
      title: 'Define Remote',
      prompt: 'Name',
      value: s.remotes.includes('origin') ? '' : 'origin',
      validateInput: (v) => {
        const n = v.trim();
        if (!n) return undefined;
        if (s.remotes.includes(n)) return `Remote ${n} already exists`;
        return /^[\w.-]+$/.test(n) && !n.startsWith('-') ? undefined : 'Not a valid remote name';
      },
    }))?.trim();
    if (!name) return undefined;
    const url = (await vscode.window.showInputBox({
      title: 'Define Remote',
      prompt: `URL of ${name}`,
      placeHolder: 'https://github.com/user/repo.git',
    }))?.trim();
    if (!url) return undefined;
    try {
      await this.host.git().addRemote(s.root, name, url);
      return name;
    } catch (e) {
      void vscode.window.showErrorMessage(`Cannot add remote ${name}: ${errorText(e)}`);
      return undefined;
    }
  }

  /** The target branch name edited in place. */
  private async setTarget(value: string): Promise<void> {
    const s = this.state;
    const target = value.trim();
    if (!s || !target || target === s.target || !s.remote) {
      this.sendInfo();
      return;
    }
    if (!(await this.host.git().isValidBranchName(s.root, target))) {
      void vscode.window.showErrorMessage(`${target} is not a valid branch name.`);
      this.sendInfo();
      return;
    }
    await this.reload(s.remote, target);
  }

  /** Files of a row of the commit list: one commit, or all of them together (the branch row). */
  private changes(key: string): Promise<Changes | undefined> {
    let cached = this.changesCache.get(key);
    if (!cached) {
      cached = this.computeChanges(key);
      this.changesCache.set(key, cached);
    }
    return cached;
  }

  private async computeChanges(key: string): Promise<Changes | undefined> {
    const s = this.state;
    const out = s?.out;
    if (!s || !out) return undefined;
    const git = this.host.git();
    if (key === ALL) {
      const files = out.commits.length ? await git.rangeChanges(s.root, out.base, out.tip) : [];
      return { files, base: out.base, rev: out.tip };
    }
    const commit = out.commits.find((c) => c.hash === key);
    if (!commit) return undefined;
    return { files: await git.commitChanges(s.root, commit.hash, commit.parents[0]), base: commit.parents[0] ?? null, rev: commit.hash };
  }

  private async sendFiles(key: string): Promise<void> {
    const panel = this.panel;
    if (!panel) return;
    try {
      const files = (await this.changes(key))?.files ?? [];
      const toUri = (u: vscode.Uri) => panel.webview.asWebviewUri(u).toString();
      const withIcons = files.map((f) => ({ ...f, icon: this.host.icons.resolve(f.path, toUri) }));
      const folder = this.host.icons.folderIcons(toUri);
      this.post({
        type: 'pushFiles',
        key,
        files: withIcons,
        folderIcon: folder.closed,
        folderOpenIcon: folder.open,
        iconCss: this.host.icons.css([...withIcons.map((f) => f.icon), folder.closed, folder.open], toUri),
      });
    } catch (e) {
      this.post({ type: 'pushFiles', key, files: [], error: errorText(e), iconCss: '' });
    }
  }

  // ------------------------------------------------------------ push

  /** Push / Force Push: like JetBrains the dialog closes and the push runs in the background. */
  private async run(opts: PushOptions): Promise<void> {
    const s = this.state;
    if (!s?.remote || !s.out || this.pushing) return;
    if (opts.force) {
      const what = s.upTo ? `${s.branch} up to ${s.upTo.slice(0, 8)}` : s.branch;
      const answer = await vscode.window.showWarningMessage(
        `Force push ${what} to ${s.remote}/${s.target}?`,
        {
          modal: true,
          detail: `Commits on ${s.remote}/${s.target} that ${what} doesn't have will be lost for everyone. `
            + 'The push is refused if the remote branch changed since the last fetch (--force-with-lease).',
        },
        'Force Push',
      );
      if (answer !== 'Force Push') return;
    }
    this.panel?.dispose();
    await this.push(s, opts);
  }

  private async push(s: PushState, opts: PushOptions): Promise<void> {
    const remote = s.remote!;
    const out = s.out!;
    const git = this.host.git();
    const repo = this.host.repo();
    const where = `${remote}/${s.target}`;
    const send = async (refspec: string, setUpstream: boolean, force: boolean) => {
      if (repo) await repo.push(remote, refspec, setUpstream, force ? FORCE_WITH_LEASE : undefined);
      else await git.push(s.root, remote, refspec, { setUpstream, forceWithLease: force });
    };
    this.pushing = true;
    try {
      const tags = opts.tags === 'all' ? ['refs/tags/*:refs/tags/*']
        : opts.tags === 'current'
          ? (await git.annotatedTagsAt(s.root, new Set(out.commits.map((c) => c.hash)))).map((t) => `refs/tags/${t}:refs/tags/${t}`)
          : [];
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `Pushing ${s.branch}…` }, async () => {
        // A branch without an upstream starts tracking what it is pushed to, as in JetBrains. Up to a
        // commit the source is its hash, and -u does nothing for that: the upstream is set afterwards.
        await send(`${s.upTo ?? `refs/heads/${s.branch}`}:refs/heads/${s.target}`, !s.upstream && !s.upTo, opts.force);
        if (s.upTo && !s.upstream) await git.setUpstream(s.root, s.branch, remote, s.target).catch(() => undefined);
        for (const refspec of tags) await send(refspec, false, false);
      });
      const n = out.commits.length;
      vscode.window.setStatusBarMessage(n
        ? `$(check) Pushed ${n}${out.more ? '+' : ''} commit${n === 1 ? '' : 's'} to ${where}`
        : `$(check) Pushed ${s.branch} to ${where}`, 5000);
    } catch (e) {
      await this.failed(s, opts, e);
    } finally {
      this.pushing = false;
      await this.host.refresh();
    }
  }

  private async failed(s: PushState, opts: PushOptions, e: unknown): Promise<void> {
    const code = (e as { gitErrorCode?: string } | undefined)?.gitErrorCode;
    const text = errorText(e);
    const where = `${s.remote}/${s.target}`;
    if (code === 'ForcePushWithLeaseRejected' || code === 'ForcePushWithLeaseIfIncludesRejected' || /\(stale info\)/.test(text)) {
      void vscode.window.showErrorMessage(`Force push rejected: ${where} changed since the last fetch. Fetch to see its new commits first.`);
      return;
    }
    // Only "the remote has commits you don't" can be fixed by merging them in. VS Code's git calls any
    // refused push PushRejected, a server hook declining it ("[remote rejected]") too.
    const rejected = /\[rejected\][^\n]*\((?:fetch first|non-fast-forward)\)/.test(text);
    if (!rejected || opts.force) {
      void vscode.window.showErrorMessage(`Push failed: ${text}`);
      return;
    }
    if (s.upTo) {
      // Merging the remote commits in would not put them under that commit: no Merge / Rebase and push again.
      void vscode.window.showErrorMessage(`Push of ${s.branch} up to ${s.upTo.slice(0, 8)} was rejected: ${where} has commits that it doesn't have. Update ${s.branch} first, then push again.`);
      return;
    }
    if ((await this.host.git().head(s.root)).branch !== s.branch) {
      void vscode.window.showErrorMessage(`Push of ${s.branch} was rejected: ${where} has commits that ${s.branch} doesn't have. Check out ${s.branch}, update it and push again.`);
      return;
    }
    // JetBrains' "Push Rejected": bring the remote commits in, then push again.
    const answer = await vscode.window.showWarningMessage(
      'Push Rejected',
      { modal: true, detail: `${where} has commits that ${s.branch} doesn't have. Merge or rebase them into ${s.branch}, then the push runs again.` },
      'Merge', 'Rebase',
    );
    if (!answer || !(await this.update(s, answer === 'Rebase'))) return;
    const again = await this.load(s.root, s.branch, undefined, s.remote, s.target);
    if (again.error || !again.out) {
      void vscode.window.showErrorMessage(`Push failed: ${again.error ?? 'nothing to push'}`);
      return;
    }
    await this.push(again, opts);
  }

  /** Fetches the target branch and merges or rebases it into the current branch. */
  private async update(s: PushState, rebase: boolean): Promise<boolean> {
    const remote = s.remote!;
    const git = this.host.git();
    const repo = this.host.repo();
    const onto = `refs/remotes/${remote}/${s.target}`;
    try {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `Updating ${s.branch}…` }, async () => {
        if (repo) await repo.fetch(remote, s.target);
        else await git.run(s.root, ['fetch', remote, s.target]);
        if (rebase) await git.rebase(s.root, onto);
        else await git.merge(s.root, onto);
      });
      await this.host.refresh();
      return true;
    } catch (e) {
      const conflicts = await git.conflicts(s.root).catch(() => []);
      if (!conflicts.length) {
        void vscode.window.showErrorMessage(`${rebase ? 'Rebase' : 'Merge'} failed: ${errorText(e)}`);
        await this.host.refresh();
        return false;
      }
      // The Conflicts dialog once Local Changes shows them (see runGitAction); then Continue (or commit
      // the merge) and push again.
      await this.host.refresh();
      if (await this.host.resolveConflicts().catch(() => false)) return false;
      const files = `${conflicts.length} file${conflicts.length === 1 ? '' : 's'}`;
      if (rebase) {
        const answer = await vscode.window.showWarningMessage(
          `Rebase stopped: conflicts in ${files}. Resolve them in Local Changes, Continue in the bar above the changes, then push again.`,
          'Show Local Changes', 'Abort Rebase',
        );
        if (answer === 'Show Local Changes') await this.host.showLocalChanges();
        else if (answer === 'Abort Rebase') {
          await git.rebaseAbort(s.root).catch((err) => vscode.window.showErrorMessage(errorText(err)));
          await this.host.refresh();
        }
      } else {
        const answer = await vscode.window.showWarningMessage(
          `Merge stopped: conflicts in ${files}. Resolve them in Local Changes (Merge Conflicts), commit and push again.`,
          'Show Local Changes',
        );
        if (answer === 'Show Local Changes') await this.host.showLocalChanges();
      }
      return false;
    }
  }
}
