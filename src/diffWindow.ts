// Diff window of a commit (Log → double-click a changed file): the commit's files on the left and our
// JetBrains-style diff on the right, in a modal window above VS Code. There is one window; showing
// another commit replaces its content.
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { CombinedRevs, Git } from './git';
import type { IconResolver } from './icons';
import { modalEditorsEnabled, ModalSize, openModalEditor } from './modal';
import type { DiffMessage, DiffWindowPrefs, FileEntry, FromWebview, SyntaxPalette, ToWebview } from './shared/protocol';
import { errorText, makeDiff, MAX_DIFF_BYTES, readWorkingFile } from './util';

const DIFF_URI = vscode.Uri.from({ scheme: 'jbcp-diff', path: '/Diff' });
const PREFS_KEY = 'jbCommitPanel.diffWindowPrefs';
const SIZE_KEY = 'jbCommitPanel.diffWindowSize';

export interface DiffWindowHost {
  git(): Git;
  root(): string | undefined;
  readonly icons: IconResolver;
  palette(): SyntaxPalette;
  readonly globalState: vscode.Memento;
  webviewOptions(): vscode.WebviewOptions;
  html(webview: vscode.Webview): string;
  openFile(relPath: string): Promise<void>;
}

/** One commit compared to its first parent (a root commit: everything added); also a stash. */
export interface CommitDiff {
  hash: string;
  parent?: string;
  title: string;
  files: FileEntry[];
  selected?: string;
  /** Stash with untracked files: where their content is (the stash's third parent). */
  untrackedRev?: string;
  /** Show Diff with Working Tree / Compare with Local: `parent` (named `parentLabel`) against the files on disk. */
  workingTree?: boolean;
  parentLabel?: string;
  /**
   * Changes of several commits together: each file from its own `parent` to its own `rev`; with
   * `workingTree`, each file from its own `rev` to the working tree.
   */
  revs?: Record<string, CombinedRevs>;
}

export class DiffWindow implements vscode.Disposable {
  static readonly viewType = 'jbCommitPanel.diffWindow';

  private panel?: vscode.WebviewPanel;
  private ready = false;
  private modal = false;
  private content?: CommitDiff;
  /** Content of a window being opened, picked up in resolveCustomEditor. */
  private requested?: CommitDiff;
  private readonly size: ModalSize;

  constructor(private readonly host: DiffWindowHost) {
    this.size = new ModalSize(host.globalState, SIZE_KEY, { width: 1200, height: 800 });
  }

  readonly provider: vscode.CustomReadonlyEditorProvider = {
    openCustomDocument: (uri) => ({ uri, dispose: () => {} }),
    resolveCustomEditor: (_document, panel) => {
      const content = this.requested ?? this.content;
      const requested = !!this.requested;
      this.requested = undefined;
      if (!content) {
        panel.dispose(); // restored by VS Code with nothing to show
        return;
      }
      this.attach(panel, content, requested && modalEditorsEnabled());
    },
  };

  async show(content: CommitDiff): Promise<void> {
    if (this.panel) {
      this.content = content;
      this.panel.title = content.title;
      this.sendInit();
      // reveal() would take a modal editor out of the modal part (and close it); opening it again shows it.
      if (this.modal) await openModalEditor(DIFF_URI, DiffWindow.viewType);
      else this.panel.reveal(undefined, false);
      return;
    }
    this.requested = content;
    if (await openModalEditor(DIFF_URI, DiffWindow.viewType, this.size.get())) return;
    this.requested = undefined;
    const panel = vscode.window.createWebviewPanel(
      DiffWindow.viewType,
      content.title,
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
      { ...this.host.webviewOptions(), retainContextWhenHidden: true },
    );
    this.attach(panel, content, false);
  }

  /** Theme colors changed. */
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

  private attach(panel: vscode.WebviewPanel, content: CommitDiff, modal: boolean): void {
    if (this.panel && this.panel !== panel) this.panel.dispose();
    this.panel = panel;
    this.modal = modal;
    this.ready = false;
    this.content = content;
    panel.title = content.title;
    panel.webview.options = this.host.webviewOptions();
    const subscription = panel.webview.onDidReceiveMessage((m: FromWebview) => void this.onMessage(m, panel));
    panel.onDidDispose(() => {
      subscription.dispose();
      if (this.panel === panel) {
        this.panel = undefined;
        this.ready = false;
      }
    });
    panel.webview.html = this.host.html(panel.webview);
  }

  private post(m: ToWebview): void {
    if (this.panel && this.ready) void this.panel.webview.postMessage(m);
  }

  private sendInit(): void {
    const panel = this.panel;
    const c = this.content;
    if (!panel || !c || !this.ready) return;
    const toUri = (u: vscode.Uri) => panel.webview.asWebviewUri(u).toString();
    const files = c.files.map((f) => ({ ...f, icon: this.host.icons.resolve(f.path, toUri) }));
    const folder = this.host.icons.folderIcons(toUri);
    this.post({
      type: 'diffInit',
      title: c.title,
      files,
      selected: c.selected,
      prefs: this.host.globalState.get<DiffWindowPrefs>(PREFS_KEY) ?? {},
      folderIcon: folder.closed,
      folderOpenIcon: folder.open,
      iconCss: this.host.icons.css([...files.map((f) => f.icon), folder.closed, folder.open], toUri),
    });
  }

  private async onMessage(m: FromWebview, panel: vscode.WebviewPanel): Promise<void> {
    if (panel !== this.panel) return;
    try {
      switch (m.type) {
        case 'ready':
          this.ready = true;
          this.post({ type: 'palette', palette: this.host.palette() });
          this.sendInit();
          break;
        case 'requestDiff': {
          const msg = await this.computeDiff(m.path, m.requestId);
          if (msg) this.post(msg);
          break;
        }
        case 'open':
          await this.host.openFile(m.path);
          break;
        case 'cancel':
          panel.dispose();
          break;
        case 'diffPrefs':
          await this.host.globalState.update(PREFS_KEY, m.prefs);
          break;
        case 'dialogSize':
          if (this.modal) await this.size.remember(m.width, m.height);
          break;
      }
    } catch (e) {
      void vscode.window.showErrorMessage(errorText(e));
    }
  }

  private async computeDiff(relPath: string, requestId: number): Promise<DiffMessage | undefined> {
    const c = this.content;
    const root = this.host.root();
    const entry = c?.files.find((f) => f.path === relPath);
    if (!c || !root || !entry) return undefined;
    const revs = c.revs?.[entry.path];
    if (c.workingTree) {
      // Compare with Local of files of several commits: each file from its own revision.
      const rev = revs?.rev ?? c.parent;
      if (rev) return workingTreeDiff(this.host.git(), root, entry, rev, revs ? rev.slice(0, 8) : c.parentLabel ?? rev.slice(0, 8), requestId);
    }
    if (revs) return revisionDiff(this.host.git(), root, entry, revs.parent, revs.rev, requestId);
    return revisionDiff(this.host.git(), root, entry, c.parent, c.hash, requestId, c.untrackedRev);
  }

  /** Closes the window when it is a modal one (another modal window is about to open). */
  closeModal(): void {
    if (this.modal) this.panel?.dispose();
  }

  dispose(): void {
    this.panel?.dispose();
  }
}

/** Diff of a file between a revision (`revLabel`, a branch name or a short hash) and the working tree. */
export function workingTreeDiff(git: Git, root: string, entry: FileEntry, rev: string, revLabel: string, requestId: number): Promise<DiffMessage> {
  const origPath = entry.origPath ?? entry.path;
  const isNew = entry.kind === 'added';
  return makeDiff({
    requestId,
    path: entry.path,
    origLabel: isNew ? 'New file' : `${revLabel}  ${origPath}`,
    modLabel: entry.kind === 'deleted' ? 'Deleted' : `Working tree  ${entry.path}`,
  }, () => Promise.all([
    isNew ? Promise.resolve(Buffer.alloc(0)) : git.showFile(root, rev, origPath, MAX_DIFF_BYTES).then((b) => b ?? Buffer.alloc(0)),
    entry.kind === 'deleted' ? Promise.resolve(Buffer.alloc(0)) : readWorkingFile(path.join(root, entry.path)),
  ]));
}

/**
 * Diff of a file changed between two revisions: `parent` (none: the file is new) and `rev`.
 * `untrackedRev` holds the content of unversioned files (the third parent of a stash).
 */
export function revisionDiff(
  git: Git, root: string, entry: FileEntry, parent: string | null | undefined, rev: string, requestId: number,
  untrackedRev?: string,
): Promise<DiffMessage> {
  const short = (h: string) => h.slice(0, 8);
  const origPath = entry.origPath ?? entry.path;
  const untracked = entry.kind === 'unversioned' && untrackedRev;
  const from = entry.kind === 'added' || untracked ? undefined : parent ?? undefined;
  const modRev = untracked ? untrackedRev : rev;
  const origLabel = from ? `${short(from)}  ${origPath}` : 'New file';
  const modLabel = entry.kind === 'deleted' ? 'Deleted' : `${short(rev)}  ${entry.path}`;
  const load = (r: string, p: string) => git.showFile(root, r, p, MAX_DIFF_BYTES).then((b) => b ?? Buffer.alloc(0));
  return makeDiff({ requestId, path: entry.path, origLabel, modLabel }, () => Promise.all([
    from ? load(from, origPath) : Promise.resolve(Buffer.alloc(0)),
    entry.kind === 'deleted' ? Promise.resolve(Buffer.alloc(0)) : load(modRev, entry.path),
  ]));
}
