// Keeps the changes list in sync with git for the Local Changes panel and the Commit Changes dialog,
// serves diffs and runs commit / push / rollback.
import * as crypto from 'node:crypto';
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { Git, GitError, isInSequencerState } from './git';
import { getGitApi, type GitAPI } from './gitApi';
import { IconResolver } from './icons';
import type {
  CommitRequest, DialogPrefs, DiffMessage, FileEntry, FromWebview, StateMessage, SyntaxPalette, ToWebview, ViewKind,
} from './shared/protocol';
import { loadSyntaxPalette } from './theme';

const MAX_DIFF_BYTES = 2 * 1024 * 1024;
const MAX_UNVERSIONED = 2000;
const MAX_HISTORY = 20;
const REPO_KEY = 'jbCommitPanel.repo';
const DRAFT_KEY = 'jbCommitPanel.draft';
const HISTORY_KEY = 'jbCommitPanel.messageHistory';
const DIALOG_PREFS_KEY = 'jbCommitPanel.dialogPrefs';
export const HEAD_SCHEME = 'jbcp-head';
/** The "file" the Commit Changes custom editor is opened for; its name becomes the dialog title. */
const DIALOG_URI = vscode.Uri.from({ scheme: 'jbcp-commit', path: '/Commit Changes' });
/** VS Code's MODAL_GROUP editor group id (src/vs/workbench/services/editor/common/editorService.ts). */
const MODAL_GROUP = -4;
const DIALOG_SIZE_KEY = 'jbCommitPanel.dialogSize';
/** About the JetBrains Commit Changes dialog on a 14" MacBook. VS Code shrinks it to fit the window. */
const DEFAULT_DIALOG_SIZE = { width: 1000, height: 700 };
/** VS Code's modal frame around the webview: 1px border on each side and the 33px title bar. */
const MODAL_CHROME = { width: 2, height: 35 };
/** JetBrains' "Use non-modal commit interface": commit form and checkboxes right in the panel. */
export const NON_MODAL_SETTING = 'jbCommitPanel.nonModalCommit';

/** Queued messages of these types are replaced by newer ones instead of piling up. */
const LATEST_ONLY = new Set<ToWebview['type']>(['state', 'palette', 'config', 'busy']);
/** Queued messages that `ready` sends again anyway, in their current form. */
const RESENT_ON_READY = new Set<ToWebview['type']>(['state', 'palette', 'config', 'include']);

class TooLarge extends Error {}

export function errorText(e: unknown): string {
  const err = e as { stderr?: unknown; message?: unknown } | undefined;
  const stderr = typeof err?.stderr === 'string' ? err.stderr.trim() : '';
  if (stderr) return stderr;
  return typeof err?.message === 'string' ? err.message : String(e);
}

function firstLine(s: string): string {
  return s.split('\n').find((l) => l.trim())?.trim() ?? s;
}

/** Context object VS Code passes to webview context-menu commands (from `data-vscode-context`). */
export interface RowContext {
  webviewSection?: 'file' | 'node';
  nodeKind?: 'group' | 'dir';
  path?: string;
  group?: string;
  dir?: string;
}

/** A webview that shows the changes: the panel view or the commit dialog. */
interface Client {
  readonly kind: ViewKind;
  readonly webview: vscode.Webview;
  readonly visible: boolean;
  /** Set once the webview script has loaded; messages posted before that wait in `pending`. */
  ready: boolean;
  pending: ToWebview[];
  lastDiff?: { path: string; requestId: number };
  liveDiffTimer?: NodeJS.Timeout;
}

function makeClient(kind: ViewKind, webview: vscode.Webview, isVisible: () => boolean): Client {
  return {
    kind,
    webview,
    get visible() {
      try {
        return isVisible();
      } catch {
        return false; // a disposed panel throws
      }
    },
    ready: false,
    pending: [],
  };
}

interface Dialog {
  panel: vscode.WebviewPanel;
  client: Client;
  /** A custom editor (normally in the modal editor part) or, as a fallback, a plain webview tab. */
  kind: 'editor' | 'tab';
  /** Shown in the modal editor part (not a tab), so its size is the dialog size worth remembering. */
  modal: boolean;
  /** Files to check when the dialog (re)opens; null means everything in Changes. */
  included: string[] | null;
  /** Opened with "Commit and Push" (⌥⌘K): that becomes the default button. */
  push: boolean;
}

/** Commit message typed in the dialog, kept when the dialog is closed without committing. */
interface Draft {
  message: string;
  author: string;
}

export class LocalChangesView implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly viewId = 'jbCommitPanel.localChanges';
  static readonly dialogViewType = 'jbCommitPanel.commitDialog';

  private panelClient?: Client;
  private dialog?: Dialog;
  /** What the dialog being opened as a custom editor should check (picked up in resolveCustomEditor). */
  private dialogRequest?: { included: string[] | null; push: boolean };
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
        if (e.affectsConfiguration(NON_MODAL_SETTING) && this.panelClient) {
          this.postTo(this.panelClient, { type: 'config', nonModalCommit: this.nonModal });
        }
      }),
      vscode.window.onDidChangeWindowState((s) => {
        if (s.focused) this.scheduleRefresh(100);
      }),
      vscode.workspace.onDidChangeTextDocument((e) => this.onDocumentChanged(e.document)),
    );
    await Promise.all([this.loadTheme(), this.discover(false)]);
  }

  private get nonModal(): boolean {
    return vscode.workspace.getConfiguration().get<boolean>(NON_MODAL_SETTING, false);
  }

  private clients(): Client[] {
    const out: Client[] = [];
    if (this.panelClient) out.push(this.panelClient);
    if (this.dialog) out.push(this.dialog.client);
    return out;
  }

  // ------------------------------------------------------------ webviews

  async resolveWebviewView(view: vscode.WebviewView): Promise<void> {
    const client = makeClient('panel', view.webview, () => view.visible);
    this.panelClient = client;
    await this.initialized;
    view.webview.options = this.webviewOptions();
    view.webview.html = this.html(view.webview, 'panel');
    view.webview.onDidReceiveMessage((m: FromWebview) => void this.onMessage(m, client), null, this.disposables);
    view.onDidChangeVisibility(() => {
      if (view.visible && this.stale) this.scheduleRefresh(0);
    }, null, this.disposables);
    view.onDidDispose(() => {
      if (client.liveDiffTimer) clearTimeout(client.liveDiffTimer);
      if (this.panelClient === client) this.panelClient = undefined;
    }, null, this.disposables);
  }

  private webviewOptions(): vscode.WebviewOptions {
    return {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.ctx.extensionUri, 'media'), ...this.icons.resourceRoots],
    };
  }

  /** After an icon theme change. Only when the roots really changed: new options reload the webview. */
  private applyWebviewOptions(): void {
    const options = this.webviewOptions();
    const roots = (o: vscode.WebviewOptions) => (o.localResourceRoots ?? []).map(String).join('\n');
    for (const c of this.clients()) {
      if (roots(c.webview.options) !== roots(options)) c.webview.options = options;
    }
  }

  private html(webview: vscode.Webview, kind: ViewKind): string {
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
    // The panel needs the commit mode before its first paint, otherwise the form would flash.
    const bodyAttrs = kind === 'panel' && this.nonModal ? ' data-non-modal' : '';
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
</head>
<body data-view="${kind}"${bodyAttrs}><div id="app"></div><script nonce="${nonce}" src="${js}"></script></body>
</html>`;
  }

  private postTo(client: Client, m: ToWebview): void {
    if (client.ready) {
      void client.webview.postMessage(m);
      return;
    }
    if (LATEST_ONLY.has(m.type)) client.pending = client.pending.filter((p) => p.type !== m.type);
    client.pending.push(m);
  }

  private post(m: ToWebview): void {
    for (const c of this.clients()) this.postTo(c, m);
  }

  private async onMessage(m: FromWebview, client: Client): Promise<void> {
    try {
      switch (m.type) {
        case 'ready': {
          const pending = client.pending;
          client.ready = true;
          client.pending = [];
          if (client.kind === 'dialog') this.postDialogInit(client);
          else this.postTo(client, { type: 'config', nonModalCommit: this.nonModal });
          this.postTo(client, { type: 'palette', palette: this.palette });
          for (const p of pending) if (!RESENT_ON_READY.has(p.type)) this.postTo(client, p);
          // Show what is already known right away; the refresh below brings it up to date.
          if (!this.stale) this.postStateTo(client);
          this.stale = true;
          await this.refresh();
          break;
        }
        case 'refresh':
          await this.refresh();
          break;
        case 'selectRepo':
          await this.setRoot(m.root, true);
          await this.refresh();
          break;
        case 'requestDiff':
          client.lastDiff = { path: m.path, requestId: m.requestId };
          await this.sendDiff(client, m.path, m.requestId);
          break;
        case 'open':
          await this.openFile(m.path);
          break;
        case 'commit':
          await this.commit(m, client);
          break;
        case 'rollback':
          await this.rollback(m.paths);
          break;
        case 'addToVcs':
          await this.addToVcs(m.paths);
          break;
        case 'amendToggled':
          if (m.amend && !m.currentMessage.trim() && this.root) {
            this.postTo(client, { type: 'amendMessage', message: await this.git.lastCommitMessage(this.root) });
          }
          break;
        case 'openCommit':
          await this.openCommitDialog(m.paths, m.push);
          break;
        case 'draft':
          if (client === this.dialog?.client) {
            const draft: Draft = { message: m.message, author: m.author };
            await this.ctx.workspaceState.update(DRAFT_KEY, draft);
          }
          break;
        case 'prefs':
          await this.ctx.globalState.update(DIALOG_PREFS_KEY, m.prefs);
          break;
        case 'history':
          await this.pickFromHistory(client);
          break;
        case 'cancel':
          if (client === this.dialog?.client) this.dialog.panel.dispose();
          break;
        case 'dialogSize':
          await this.rememberDialogSize(client, m.width, m.height);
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
    for (const c of this.clients()) c.lastDiff = undefined;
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
    if (!this.clients().some((c) => c.visible)) {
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
    for (const c of this.clients()) this.postStateTo(c);
  }

  private postStateTo(client: Client): void {
    const webview = client.webview;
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
    this.postTo(client, msg);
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

  private async sendDiff(client: Client, relPath: string, requestId: number): Promise<void> {
    const msg = await this.computeDiff(relPath, requestId);
    if (msg) this.postTo(client, msg);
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

  /** Live-update the diffs while the shown file is being edited (unsaved changes). */
  private onDocumentChanged(doc: vscode.TextDocument): void {
    const root = this.root;
    if (!root || doc.uri.scheme !== 'file') return;
    for (const c of this.clients()) {
      const last = c.lastDiff;
      if (!last || doc.uri.fsPath !== path.join(root, last.path)) continue;
      if (c.liveDiffTimer) clearTimeout(c.liveDiffTimer);
      c.liveDiffTimer = setTimeout(() => void this.sendDiff(c, last.path, last.requestId), 300);
    }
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

  private async commit(req: CommitRequest, client: Client): Promise<void> {
    const root = this.root;
    if (!root || this.busy) return;
    const { message, amend } = req;
    if (!message.trim()) {
      this.postTo(client, { type: 'error', message: 'Specify commit message' });
      return;
    }
    const files = req.paths.map((p) => this.byPath.get(p)).filter((f): f is FileEntry => !!f);
    if (!files.length && !amend) {
      this.postTo(client, { type: 'error', message: 'Select files to commit' });
      return;
    }

    // Busy from here on, so a second ⌘⏎ during the awaits below can't start another commit.
    this.setBusy(true, amend ? 'Amending…' : 'Committing…');
    let committed = false;
    let failure: unknown;
    try {
      committed = await this.runCommit(root, req, files);
    } catch (e) {
      failure = e;
    }
    if (failure) {
      this.setBusy(false);
      // After "busy: false", which clears the status line.
      this.postTo(client, { type: 'error', message: `Commit failed: ${firstLine(errorText(failure))}` });
      await this.refresh();
      throw failure; // the full text goes to a notification
    }
    if (!committed) {
      this.setBusy(false);
      return;
    }

    // Close the dialog (or clear the panel form) before "busy: false" lets the Commit button work again.
    const dialog = this.dialog;
    const fromDialog = !!dialog && dialog.client === client;
    if (fromDialog) dialog.panel.dispose();
    else this.postTo(client, { type: 'committed' });
    this.setBusy(false);
    await this.rememberMessage(message);
    if (fromDialog) await this.ctx.workspaceState.update(DRAFT_KEY, undefined);
    vscode.window.setStatusBarMessage(
      amend ? '$(check) Amended the last commit' : `$(check) Committed ${files.length} file${files.length === 1 ? '' : 's'}`,
      4000,
    );
    await this.refresh();
    if (req.push) await this.push(root);
  }

  /** Returns false when the user backs out at the conflict-markers question. */
  private async runCommit(root: string, req: CommitRequest, files: FileEntry[]): Promise<boolean> {
    const conflicted = await this.filesWithConflictMarkers(root, files.filter((f) => f.kind === 'conflict'));
    if (conflicted.length) {
      const answer = await vscode.window.showWarningMessage(
        `${conflicted.length === 1 ? conflicted[0] : `${conflicted.length} files`} still contain${conflicted.length === 1 ? 's' : ''} conflict markers.`,
        { modal: true, detail: conflicted.slice(0, 15).join('\n') },
        'Commit Anyway',
      );
      if (answer !== 'Commit Anyway') return false;
    }
    await this.saveDirty(root, files);
    await this.git.commit(root, this.gitDir ?? await this.git.gitDir(root), {
      message: req.message,
      amend: req.amend,
      files,
      signOff: req.signOff,
      author: req.author?.trim() || undefined,
    });
    return true;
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

  /** "Add to VCS" (⌥⌘A): unversioned files go under version control and move to Changes. */
  async addToVcs(paths: string[]): Promise<void> {
    const root = this.root;
    if (!root || this.busy) return;
    const files = paths.map((p) => this.byPath.get(p)).filter((f): f is FileEntry => f?.kind === 'unversioned');
    if (!files.length) {
      void vscode.window.showInformationMessage('Nothing to add: only unversioned files can be added to VCS.');
      return;
    }
    this.setBusy(true, 'Adding to VCS…');
    try {
      await this.git.add(root, files.map((f) => f.path));
    } finally {
      this.setBusy(false);
      await this.refresh();
    }
  }

  // ------------------------------------------------------------ commit dialog

  /**
   * Opens the Commit Changes dialog (an editor tab) with the given files checked, or everything in
   * Changes when no files are given. A dialog that is already open is brought forward instead.
   */
  async openCommitDialog(paths: string[] | undefined, push = false): Promise<void> {
    await this.initialized;
    const included = paths?.length ? paths : null;
    const dialog = this.dialog;
    if (dialog) {
      dialog.included = included;
      dialog.push = push;
      this.postTo(dialog.client, { type: 'include', included, push });
      // reveal() would take the editor out of the modal part (and close it); opening it again just shows it.
      if (dialog.kind === 'editor') await this.openDialogEditor(false);
      else dialog.panel.reveal(undefined, false);
      return;
    }
    this.dialogRequest = { included, push };
    if (await this.openDialogEditor(true)) return;
    this.dialogRequest = undefined;

    // No internal command (another VS Code version): a plain editor tab.
    const panel = vscode.window.createWebviewPanel(
      LocalChangesView.dialogViewType,
      'Commit Changes',
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
      { ...this.webviewOptions(), retainContextWhenHidden: true },
    );
    panel.iconPath = {
      light: vscode.Uri.joinPath(this.ctx.extensionUri, 'resources', 'commit-light.svg'),
      dark: vscode.Uri.joinPath(this.ctx.extensionUri, 'resources', 'commit-dark.svg'),
    };
    this.attachDialog(panel, 'tab', included, push);
  }

  /**
   * Opens the dialog as a custom editor in VS Code's modal editor part, an overlay above the whole
   * window (like Settings). ViewColumn can't express MODAL_GROUP, but the internal "_workbench.openWith"
   * passes the group through as is. With workbench.editor.useModal = "off" it becomes a normal tab.
   *
   * A new modal gets its own size and is never maximized: otherwise VS Code reuses whatever the last
   * modal editor (Settings included) had, often "maximized" (almost the whole window). Bringing back
   * an open dialog passes no size, so the user's resizing or maximizing stays.
   */
  private async openDialogEditor(fresh: boolean): Promise<boolean> {
    const options: Record<string, unknown> = { preserveFocus: false };
    if (fresh) options.modal = { maximized: false, size: this.dialogSize() };
    try {
      await vscode.commands.executeCommand(
        '_workbench.openWith', DIALOG_URI, LocalChangesView.dialogViewType, [MODAL_GROUP, options],
      );
      return true;
    } catch (e) {
      console.warn(`[jb-commit-panel] commit dialog as a modal editor failed, using a tab: ${errorText(e)}`);
      return false;
    }
  }

  /** Size for a new modal dialog: the last one the user left it at, or the default. */
  private dialogSize(): { width: number; height: number } {
    const saved = this.ctx.globalState.get<{ width: number; height: number }>(DIALOG_SIZE_KEY);
    return saved && saved.width >= 400 && saved.height >= 300 ? saved : DEFAULT_DIALOG_SIZE;
  }

  /** Remembers the size the user gave the modal dialog (the webview reports its own size). */
  private async rememberDialogSize(client: Client, webviewWidth: number, webviewHeight: number): Promise<void> {
    if (!this.dialog?.modal || this.dialog.client !== client) return;
    const size = {
      width: Math.round(webviewWidth + MODAL_CHROME.width),
      height: Math.round(webviewHeight + MODAL_CHROME.height),
    };
    const known = this.dialogSize();
    // A pixel or two off is rounding, not the user resizing.
    if (Math.abs(size.width - known.width) <= 4 && Math.abs(size.height - known.height) <= 4) return;
    if (size.width < 400 || size.height < 300) return;
    await this.ctx.globalState.update(DIALOG_SIZE_KEY, size);
  }

  /** Custom editor behind the modal Commit Changes dialog; the "document" is just DIALOG_URI. */
  readonly dialogEditorProvider: vscode.CustomReadonlyEditorProvider = {
    openCustomDocument: (uri) => ({ uri, dispose: () => {} }),
    resolveCustomEditor: async (_document, panel) => {
      await this.initialized;
      // Without a request it is an editor VS Code restored or reopened from history: default selection.
      const request = this.dialogRequest;
      this.dialogRequest = undefined;
      const modal = !!request && vscode.workspace.getConfiguration().get<string>('workbench.editor.useModal') !== 'off';
      this.attachDialog(panel, 'editor', request?.included ?? null, request?.push ?? false, modal);
    },
  };

  private attachDialog(
    panel: vscode.WebviewPanel, kind: Dialog['kind'], included: string[] | null, push: boolean, modal = false,
  ): void {
    if (this.dialog && this.dialog.panel !== panel) this.dialog.panel.dispose();
    panel.webview.options = this.webviewOptions();
    const client = makeClient('dialog', panel.webview, () => panel.visible);
    const dialog: Dialog = { panel, client, kind, modal, included, push };
    this.dialog = dialog;
    const subscriptions = [
      panel.webview.onDidReceiveMessage((m: FromWebview) => void this.onMessage(m, client)),
      panel.onDidChangeViewState(() => {
        if (panel.visible && this.stale) this.scheduleRefresh(0);
      }),
    ];
    panel.onDidDispose(() => {
      for (const s of subscriptions) s.dispose();
      if (client.liveDiffTimer) clearTimeout(client.liveDiffTimer);
      if (this.dialog === dialog) this.dialog = undefined;
    });
    panel.webview.html = this.html(panel.webview, 'dialog');
  }

  private postDialogInit(client: Client): void {
    const dialog = this.dialog;
    if (!dialog || dialog.client !== client) return;
    const draft = this.ctx.workspaceState.get<Draft>(DRAFT_KEY);
    this.postTo(client, {
      type: 'dialogInit',
      included: dialog.included,
      push: dialog.push,
      message: draft?.message ?? '',
      author: draft?.author ?? '',
      prefs: this.ctx.globalState.get<DialogPrefs>(DIALOG_PREFS_KEY) ?? {},
    });
  }

  /** "Commit…" from the command palette. */
  async commitCommand(): Promise<void> {
    if (this.nonModal) await this.focusCommitMessage();
    else await this.openCommitDialog(undefined);
  }

  /** "Commit File…" in the context menu: the dialog, or the panel's own form in the non-modal mode. */
  async commitFiles(files: FileEntry[]): Promise<void> {
    const paths = files.map((f) => f.path);
    if (this.nonModal) await this.focusCommitMessage(paths);
    else await this.openCommitDialog(paths);
  }

  async focusCommitMessage(include?: string[]): Promise<void> {
    await vscode.commands.executeCommand(`${LocalChangesView.viewId}.focus`);
    if (this.panelClient) this.postTo(this.panelClient, { type: 'focusMessage', include });
  }

  private async rememberMessage(message: string): Promise<void> {
    const text = message.trim();
    const list = this.ctx.workspaceState.get<string[]>(HISTORY_KEY, []).filter((m) => m !== text);
    await this.ctx.workspaceState.update(HISTORY_KEY, [text, ...list].slice(0, MAX_HISTORY));
  }

  /** Commit Message History: messages committed from here first, then recent commits of the repository. */
  private async pickFromHistory(client: Client): Promise<void> {
    const own = this.ctx.workspaceState.get<string[]>(HISTORY_KEY, []);
    const fromLog = this.root ? await this.git.recentMessages(this.root, 30) : [];
    const messages = [...new Set([...own, ...fromLog])];
    if (!messages.length) {
      void vscode.window.showInformationMessage('No commit messages yet.');
      return;
    }
    const items = messages.map((message) => {
      const [first, ...rest] = message.split('\n');
      return { label: first, detail: rest.join(' ').trim() || undefined, message };
    });
    const pick = await vscode.window.showQuickPick(items, {
      title: 'Commit Message History',
      placeHolder: 'Choose a message to put into the commit message field',
      matchOnDetail: true,
    });
    if (pick) this.postTo(client, { type: 'setMessage', message: pick.message });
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

  dispose(): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    for (const c of this.clients()) if (c.liveDiffTimer) clearTimeout(c.liveDiffTimer);
    this.dialog?.panel.dispose();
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
