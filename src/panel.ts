// The "Local Changes" webview view: keeps the changes list in sync with git and serves diffs.
import * as crypto from 'node:crypto';
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { Git, GitError, isInSequencerState } from './git';
import { getGitApi, type GitAPI } from './gitApi';
import { IconResolver } from './icons';
import type { DiffMessage, FileEntry, FromWebview, StateMessage, SyntaxPalette, ToWebview } from './shared/protocol';
import { loadSyntaxPalette } from './theme';

const MAX_DIFF_BYTES = 2 * 1024 * 1024;
const MAX_UNVERSIONED = 2000;
const REPO_KEY = 'jbCommitPanel.repo';
export const HEAD_SCHEME = 'jbcp-head';

class TooLarge extends Error {}

export function errorText(e: unknown): string {
  const err = e as { stderr?: unknown; message?: unknown } | undefined;
  const stderr = typeof err?.stderr === 'string' ? err.stderr.trim() : '';
  if (stderr) return stderr;
  return typeof err?.message === 'string' ? err.message : String(e);
}

/** Context object VS Code passes to webview context-menu commands (from `data-vscode-context`). */
export interface RowContext {
  webviewSection?: 'file' | 'node';
  path?: string;
  group?: string;
  dir?: string;
}

export class LocalChangesView implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly viewId = 'jbCommitPanel.localChanges';

  private view?: vscode.WebviewView;
  private readonly disposables: vscode.Disposable[] = [];
  private repoDisposables: vscode.Disposable[] = [];
  private git = new Git();
  private api?: GitAPI;
  private repos: string[] = [];
  private root?: string;
  private gitDir?: string;
  private files: FileEntry[] = [];
  private byPath = new Map<string, FileEntry>();
  private truncated = 0;
  private head: { branch: string | null; short: string | null } = { branch: null, short: null };
  private merging = false;
  private error?: string;
  private palette: SyntaxPalette = {};
  private readonly icons = new IconResolver();
  private readonly initialized: Promise<void>;
  private refreshTimer?: NodeJS.Timeout;
  private refreshing = false;
  private refreshQueued = false;
  private stale = true;
  private busy = false;
  private lastDiff?: { path: string; requestId: number };
  private liveDiffTimer?: NodeJS.Timeout;

  constructor(private readonly ctx: vscode.ExtensionContext) {
    this.initialized = this.init();
  }

  private async init(): Promise<void> {
    this.api = await getGitApi();
    if (this.api?.git.path) this.git = new Git(this.api.git.path);
    if (this.api) {
      this.disposables.push(
        this.api.onDidOpenRepository(() => void this.discover()),
        this.api.onDidCloseRepository(() => void this.discover()),
      );
    }
    this.disposables.push(
      vscode.workspace.onDidChangeWorkspaceFolders(() => void this.discover()),
      vscode.window.onDidChangeActiveColorTheme(() => void this.reloadTheme()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('workbench.iconTheme')) void this.reloadTheme();
      }),
      vscode.window.onDidChangeWindowState((s) => {
        if (s.focused) this.scheduleRefresh(100);
      }),
      vscode.workspace.onDidChangeTextDocument((e) => this.onDocumentChanged(e.document)),
    );
    await Promise.all([this.loadTheme(), this.discover(false)]);
  }

  // ------------------------------------------------------------ webview

  async resolveWebviewView(view: vscode.WebviewView): Promise<void> {
    this.view = view;
    await this.initialized;
    this.applyWebviewOptions();
    view.webview.html = this.html(view.webview);
    view.webview.onDidReceiveMessage((m: FromWebview) => void this.onMessage(m), null, this.disposables);
    view.onDidChangeVisibility(() => {
      if (view.visible && this.stale) this.scheduleRefresh(0);
    }, null, this.disposables);
    view.onDidDispose(() => {
      if (this.view === view) this.view = undefined;
    }, null, this.disposables);
  }

  private applyWebviewOptions(): void {
    if (!this.view) return;
    this.view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.ctx.extensionUri, 'media'), ...this.icons.resourceRoots],
    };
  }

  private html(webview: vscode.Webview): string {
    const media = vscode.Uri.joinPath(this.ctx.extensionUri, 'media');
    const js = webview.asWebviewUri(vscode.Uri.joinPath(media, 'webview.js'));
    const css = webview.asWebviewUri(vscode.Uri.joinPath(media, 'webview.css'));
    const nonce = crypto.randomBytes(16).toString('base64');
    const csp = [
      `default-src 'none'`,
      `img-src ${webview.cspSource} data:`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `font-src ${webview.cspSource}`,
      `script-src 'nonce-${nonce}'`,
    ].join('; ');
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
</head>
<body><div id="app"></div><script nonce="${nonce}" src="${js}"></script></body>
</html>`;
  }

  private post(m: ToWebview): void {
    void this.view?.webview.postMessage(m);
  }

  private async onMessage(m: FromWebview): Promise<void> {
    try {
      switch (m.type) {
        case 'ready':
          this.post({ type: 'palette', palette: this.palette });
          this.stale = true;
          await this.refresh();
          break;
        case 'refresh':
          await this.refresh();
          break;
        case 'selectRepo':
          await this.setRoot(m.root, true);
          await this.refresh();
          break;
        case 'requestDiff':
          this.lastDiff = { path: m.path, requestId: m.requestId };
          await this.sendDiff(m.path, m.requestId);
          break;
        case 'open':
          await this.openFile(m.path);
          break;
        case 'commit':
          await this.commit(m.message, m.amend, m.paths, m.push);
          break;
        case 'rollback':
          await this.rollback(m.paths);
          break;
        case 'amendToggled':
          if (m.amend && !m.currentMessage.trim() && this.root) {
            this.post({ type: 'amendMessage', message: await this.git.lastCommitMessage(this.root) });
          }
          break;
      }
    } catch (e) {
      void vscode.window.showErrorMessage(errorText(e));
    }
  }

  // ------------------------------------------------------------ repositories

  private async discover(refresh = true): Promise<void> {
    const roots = new Set<string>();
    for (const r of this.api?.repositories ?? []) roots.add(realPath(r.rootUri.fsPath));
    for (const wf of vscode.workspace.workspaceFolders ?? []) {
      if (wf.uri.scheme !== 'file') continue;
      const top = await this.git.topLevel(wf.uri.fsPath);
      if (top) roots.add(realPath(top));
    }
    this.repos = [...roots].sort();
    const saved = this.ctx.workspaceState.get<string>(REPO_KEY);
    const next = this.root && this.repos.includes(this.root) ? this.root
      : saved && this.repos.includes(saved) ? saved
        : this.repoOfActiveEditor() ?? this.repos[0];
    if (next !== this.root) await this.setRoot(next, false);
    if (refresh) this.scheduleRefresh(0);
  }

  private repoOfActiveEditor(): string | undefined {
    const uri = vscode.window.activeTextEditor?.document.uri;
    if (uri?.scheme !== 'file') return undefined;
    const file = realPath(uri.fsPath);
    return this.repos.filter((r) => file.startsWith(r + path.sep)).sort((a, b) => b.length - a.length)[0];
  }

  private async setRoot(root: string | undefined, remember: boolean): Promise<void> {
    for (const d of this.repoDisposables) d.dispose();
    this.repoDisposables = [];
    this.root = root;
    this.gitDir = undefined;
    this.files = [];
    this.byPath.clear();
    this.lastDiff = undefined;
    if (!root) return;
    if (remember) await this.ctx.workspaceState.update(REPO_KEY, root);
    try {
      this.gitDir = await this.git.gitDir(root);
    } catch {
      /* reported by the next status call */
    }

    const watch = (base: string, glob: string) => {
      const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(base), glob));
      const onEvent = (uri: vscode.Uri) => {
        if (this.isRelevantChange(uri.fsPath)) this.scheduleRefresh();
      };
      this.repoDisposables.push(w, w.onDidChange(onEvent), w.onDidCreate(onEvent), w.onDidDelete(onEvent));
    };
    watch(root, '**');
    if (this.gitDir && !this.gitDir.startsWith(root + path.sep)) watch(this.gitDir, '{index,HEAD,MERGE_HEAD,refs/**}');

    const apiRepo = this.api?.getRepository(vscode.Uri.file(root));
    if (apiRepo) this.repoDisposables.push(apiRepo.state.onDidChange(() => this.scheduleRefresh()));
  }

  /** Ignore churn inside .git except the files that mean "status changed". */
  private isRelevantChange(file: string): boolean {
    const marker = `${path.sep}.git${path.sep}`;
    const i = file.indexOf(marker);
    if (i < 0) return true;
    const rest = file.slice(i + marker.length);
    return rest === 'index' || rest === 'HEAD' || rest === 'MERGE_HEAD' || rest.startsWith(`refs${path.sep}`);
  }

  // ------------------------------------------------------------ refresh

  scheduleRefresh(delay = 300): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      void this.refresh();
    }, delay);
  }

  async refresh(): Promise<void> {
    await this.initialized;
    if (!this.view?.visible) {
      this.stale = true;
      return;
    }
    if (this.refreshing) {
      this.refreshQueued = true;
      return;
    }
    this.refreshing = true;
    this.stale = false;
    try {
      await this.loadStatus();
      this.postState();
    } finally {
      this.refreshing = false;
      if (this.refreshQueued) {
        this.refreshQueued = false;
        this.scheduleRefresh(50);
      }
    }
  }

  private async loadStatus(): Promise<void> {
    const root = this.root;
    if (!root) {
      this.files = [];
      this.byPath.clear();
      this.error = undefined;
      return;
    }
    try {
      const [files, head] = await Promise.all([this.git.status(root), this.git.head(root)]);
      if (root !== this.root) return;
      let unversioned = 0;
      this.truncated = 0;
      this.files = files.filter((f) => {
        if (f.group !== 'unversioned') return true;
        if (++unversioned <= MAX_UNVERSIONED) return true;
        this.truncated++;
        return false;
      });
      this.byPath = new Map(this.files.map((f) => [f.path, f]));
      this.head = head;
      this.merging = this.gitDir ? await isInSequencerState(this.gitDir) : false;
      this.error = undefined;
    } catch (e) {
      this.files = [];
      this.byPath.clear();
      this.error = errorText(e);
    }
  }

  private postState(): void {
    const webview = this.view?.webview;
    if (!webview) return;
    const toUri = (u: vscode.Uri) => webview.asWebviewUri(u).toString();
    const files = this.files.map((f) => ({ ...f, icon: this.icons.resolve(f.path, toUri) }));
    const folder = this.icons.folderIcons(toUri);
    const msg: StateMessage = {
      type: 'state',
      repos: this.repos.map((r) => ({ root: r, name: path.basename(r) })),
      root: this.root ?? null,
      branch: this.head.branch,
      headShort: this.head.short,
      merging: this.merging,
      files,
      truncated: this.truncated,
      folderIcon: folder.closed,
      folderOpenIcon: folder.open,
      iconCss: this.icons.css([...files.map((f) => f.icon), folder.closed, folder.open], toUri),
      error: this.error,
    };
    this.post(msg);
  }

  // ------------------------------------------------------------ theme

  private async loadTheme(): Promise<void> {
    const [palette] = await Promise.all([loadSyntaxPalette(), this.icons.load()]);
    this.palette = palette;
  }

  private async reloadTheme(): Promise<void> {
    await this.loadTheme();
    this.applyWebviewOptions();
    this.post({ type: 'palette', palette: this.palette });
    this.postState();
  }

  // ------------------------------------------------------------ diff

  private async sendDiff(relPath: string, requestId: number): Promise<void> {
    const msg = await this.computeDiff(relPath, requestId);
    if (msg) this.post(msg);
  }

  private async computeDiff(relPath: string, requestId: number): Promise<DiffMessage | undefined> {
    const root = this.root;
    const entry = this.byPath.get(relPath);
    if (!root || !entry) return undefined;
    const isNew = entry.kind === 'added' || entry.kind === 'unversioned';
    const origPath = entry.origPath ?? entry.path;
    const origLabel = isNew ? 'New file' : `${this.head.short ?? 'HEAD'}  ${origPath}`;
    const modLabel = entry.kind === 'deleted' ? 'Deleted'
      : entry.kind === 'renamed' ? `Current version  ${entry.path}` : 'Current version';
    const base = { type: 'diff' as const, requestId, path: relPath, origLabel, modLabel, original: '', modified: '' };
    try {
      const [orig, mod] = await Promise.all([
        isNew ? Buffer.alloc(0) : this.git.showHead(root, origPath, MAX_DIFF_BYTES).then((b) => b ?? Buffer.alloc(0)),
        entry.kind === 'deleted' ? Buffer.alloc(0) : this.readWorkingFile(root, entry.path),
      ]);
      const version = crypto.createHash('sha1').update(origLabel).update(modLabel).update(orig).update('\0').update(mod).digest('hex');
      if (isBinary(orig) || isBinary(mod)) return { ...base, status: 'binary', version };
      const decoder = new TextDecoder('utf-8');
      return { ...base, status: 'text', original: decoder.decode(orig), modified: decoder.decode(mod), version };
    } catch (e) {
      if (e instanceof TooLarge || (e instanceof GitError && e.message === 'Output too large')) {
        return { ...base, status: 'tooLarge', version: 'tooLarge' };
      }
      return { ...base, status: 'error', message: errorText(e), version: `error:${errorText(e)}` };
    }
  }

  private async readWorkingFile(root: string, relPath: string): Promise<Buffer> {
    const abs = path.join(root, relPath);
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.scheme === 'file' && d.uri.fsPath === abs);
    if (doc?.isDirty) return Buffer.from(doc.getText(), 'utf8');
    const st = await fs.stat(abs);
    if (st.isDirectory()) throw new Error('This is a directory (submodule?)');
    if (st.size > MAX_DIFF_BYTES) throw new TooLarge();
    return fs.readFile(abs);
  }

  /** Live-update the diff while the selected file is being edited (unsaved changes). */
  private onDocumentChanged(doc: vscode.TextDocument): void {
    const last = this.lastDiff;
    if (!last || !this.root || doc.uri.scheme !== 'file' || doc.uri.fsPath !== path.join(this.root, last.path)) return;
    if (this.liveDiffTimer) clearTimeout(this.liveDiffTimer);
    this.liveDiffTimer = setTimeout(() => void this.sendDiff(last.path, last.requestId), 300);
  }

  // ------------------------------------------------------------ actions

  async openFile(relPath: string): Promise<void> {
    if (!this.root) return;
    if (this.byPath.get(relPath)?.kind === 'deleted') {
      void vscode.window.showInformationMessage(`${relPath} is deleted in the working tree.`);
      return;
    }
    await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(path.join(this.root, relPath)), { preview: false });
  }

  async showDiffInEditor(relPath: string): Promise<void> {
    const root = this.root;
    const entry = this.byPath.get(relPath);
    if (!root || !entry) return;
    const isNew = entry.kind === 'added' || entry.kind === 'unversioned';
    const left = vscode.Uri.from({ scheme: HEAD_SCHEME, path: '/' + (isNew ? '' : entry.origPath ?? entry.path), query: root });
    const right = entry.kind === 'deleted'
      ? vscode.Uri.from({ scheme: HEAD_SCHEME, path: '/', query: root })
      : vscode.Uri.file(path.join(root, entry.path));
    await vscode.commands.executeCommand('vscode.diff', left, right, `${path.basename(entry.path)} (HEAD ↔ Working Tree)`);
  }

  /** Content provider for the left side of "Show Diff in Editor". */
  readonly headContentProvider: vscode.TextDocumentContentProvider = {
    provideTextDocumentContent: async (uri) => {
      const rel = uri.path.replace(/^\//, '');
      if (!rel || !uri.query) return '';
      const buf = await this.git.showHead(uri.query, rel, MAX_DIFF_BYTES * 4);
      return buf ? new TextDecoder('utf-8').decode(buf) : '';
    },
  };

  private setBusy(busy: boolean, label?: string): void {
    this.busy = busy;
    this.post({ type: 'busy', busy, label });
  }

  private async saveDirty(root: string, files: FileEntry[]): Promise<void> {
    const paths = new Set(files.map((f) => path.join(root, f.path)));
    await Promise.all(vscode.workspace.textDocuments
      .filter((d) => d.isDirty && d.uri.scheme === 'file' && paths.has(d.uri.fsPath))
      .map((d) => d.save()));
  }

  private async commit(message: string, amend: boolean, paths: string[], push: boolean): Promise<void> {
    const root = this.root;
    if (!root || this.busy) return;
    if (!message.trim()) {
      this.post({ type: 'error', message: 'Specify commit message' });
      return;
    }
    const files = paths.map((p) => this.byPath.get(p)).filter((f): f is FileEntry => !!f);
    if (!files.length && !amend) {
      this.post({ type: 'error', message: 'Select files to commit' });
      return;
    }
    const conflicted = await this.filesWithConflictMarkers(root, files.filter((f) => f.kind === 'conflict'));
    if (conflicted.length) {
      const answer = await vscode.window.showWarningMessage(
        `${conflicted.length === 1 ? conflicted[0] : `${conflicted.length} files`} still contain${conflicted.length === 1 ? 's' : ''} conflict markers.`,
        { modal: true, detail: conflicted.slice(0, 15).join('\n') },
        'Commit Anyway',
      );
      if (answer !== 'Commit Anyway') return;
    }

    await this.saveDirty(root, files);
    this.setBusy(true, amend ? 'Amending…' : 'Committing…');
    try {
      await this.git.commit(root, this.gitDir ?? await this.git.gitDir(root), { message, amend, files });
      this.post({ type: 'committed' });
      vscode.window.setStatusBarMessage(
        amend ? '$(check) Amended the last commit' : `$(check) Committed ${files.length} file${files.length === 1 ? '' : 's'}`,
        4000,
      );
    } finally {
      this.setBusy(false);
      await this.refresh();
    }
    if (push) await this.push(root);
  }

  private async filesWithConflictMarkers(root: string, files: FileEntry[]): Promise<string[]> {
    const out: string[] = [];
    for (const f of files) {
      try {
        const text = await fs.readFile(path.join(root, f.path), 'utf8');
        if (/^<{7}( |$)/m.test(text) && /^>{7}( |$)/m.test(text)) out.push(f.path);
      } catch {
        /* deleted on one side: nothing to check */
      }
    }
    return out;
  }

  private async push(root: string): Promise<void> {
    this.setBusy(true, 'Pushing…');
    try {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Pushing…' }, async () => {
        const repo = this.api?.getRepository(vscode.Uri.file(root));
        if (repo) {
          const head = repo.state.HEAD;
          if (head?.upstream) {
            await repo.push();
          } else {
            const remote = repo.state.remotes.find((r) => r.name === 'origin') ?? repo.state.remotes[0];
            if (!remote) throw new Error('No remote to push to. Add one with "git remote add".');
            await repo.push(remote.name, head?.name, true);
          }
        } else {
          await this.git.run(root, ['push']);
        }
      });
      vscode.window.setStatusBarMessage('$(check) Pushed', 4000);
    } finally {
      this.setBusy(false);
      await this.refresh();
    }
  }

  async rollback(paths: string[]): Promise<void> {
    const root = this.root;
    if (!root || this.busy) return;
    const files = paths
      .map((p) => this.byPath.get(p))
      .filter((f): f is FileEntry => !!f && f.kind !== 'unversioned' && f.kind !== 'conflict');
    if (!files.length) {
      void vscode.window.showInformationMessage('Nothing to roll back: unversioned and conflicting files are skipped.');
      return;
    }
    const names = files.map((f) => f.path);
    const answer = await vscode.window.showWarningMessage(
      files.length === 1 ? `Rollback changes in ${names[0]}?` : `Rollback changes in ${files.length} files?`,
      {
        modal: true,
        detail: `${names.slice(0, 15).join('\n')}${names.length > 15 ? `\n…and ${names.length - 15} more` : ''}\n\nLocal changes in these files will be lost. Newly added files stay on disk as unversioned.`,
      },
      'Rollback',
    );
    if (answer !== 'Rollback') return;
    // Save open editors first so they reload from disk after the rollback instead of staying dirty.
    await this.saveDirty(root, files);
    this.setBusy(true, 'Rolling back…');
    try {
      await this.git.rollback(root, files);
    } finally {
      this.setBusy(false);
      await this.refresh();
    }
  }

  // ------------------------------------------------------------ context menu

  filesForContext(c: RowContext | undefined): FileEntry[] {
    if (c?.webviewSection === 'file' && c.path) {
      const f = this.byPath.get(c.path);
      return f ? [f] : [];
    }
    if (c?.webviewSection === 'node') {
      const dir = c.dir ?? '';
      return this.files.filter((f) => f.group === c.group && (!dir || f.path.startsWith(dir + '/')));
    }
    return [];
  }

  absolutePath(relPath: string): string | undefined {
    return this.root ? path.join(this.root, relPath) : undefined;
  }

  async focusCommitMessage(): Promise<void> {
    await vscode.commands.executeCommand(`${LocalChangesView.viewId}.focus`);
    this.post({ type: 'focusMessage' });
  }

  dispose(): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    if (this.liveDiffTimer) clearTimeout(this.liveDiffTimer);
    for (const d of [...this.repoDisposables, ...this.disposables]) d.dispose();
  }
}

function realPath(p: string): string {
  try {
    return fsSync.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

function isBinary(buf: Buffer): boolean {
  return buf.subarray(0, 8000).includes(0);
}
