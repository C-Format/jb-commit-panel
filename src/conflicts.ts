// Conflicts dialog, like the JetBrains one: the files a merge, rebase, cherry-pick, revert or stash left
// in conflict and what each side did to them. Accept Yours / Accept Theirs take one side (of several
// files at once); Merge… opens VS Code's three-way merge editor, and the dialog comes back when that
// closes, as JetBrains keeps it open behind its merge window. With nothing left in conflict it closes
// and offers to go on: Continue the rebase (cherry-pick, revert), or Commit… the merge.
import * as path from 'node:path';
import * as vscode from 'vscode';
import { filesWithConflictMarkers, type ConflictFile, type Git } from './git';
import type { IconResolver } from './icons';
import { ModalSize, ModalWindow } from './modal';
import type { ConflictRow, ConflictSide, FromWebview, OperationState } from './shared/protocol';
import { errorText } from './util';

export interface ConflictsHost {
  git(): Git;
  root(): string | undefined;
  readonly icons: IconResolver;
  readonly globalState: vscode.Memento;
  webviewOptions(): vscode.WebviewOptions;
  html(webview: vscode.Webview): string;
  refresh(): Promise<void>;
  /** One modal window at a time: closes the others. */
  closeOtherModals(): void;
  /** Nothing left in conflict: Continue the rebase, cherry-pick or revert. */
  continueOperation(): Promise<void>;
  /** Nothing left in conflict in a merge: the commit dialog that finishes it. */
  commitMerge(): Promise<void>;
}

interface Loaded {
  root: string;
  op: OperationState | null;
  branch: string | null;
  files: ConflictFile[];
}

type Side = 'yours' | 'theirs';

/**
 * How long the dialog waits after an operation before it opens by itself. With VS Code's frosted-glass
 * modal background (workbench.modernUIFrostedGlass, on by default in 1.146) a modal webview opened while
 * VS Code is still redrawing after a merge or rebase often ignored the mouse: Chromium gave the clicks to
 * the iframe element around it. test/clicks/conflicts.mjs: about half of the first clicks lost without
 * the wait (and with the glass off none), none in 12 runs with it.
 */
const SETTLE_MS = 800;

const NAMES: Record<OperationState['kind'], string> = { rebase: 'Rebase', merge: 'Merge', 'cherry-pick': 'Cherry-Pick', revert: 'Revert' };

export class ConflictsDialog implements vscode.Disposable {
  static readonly viewType = 'jbCommitPanel.conflictsDialog';

  readonly window: ModalWindow;
  private state?: Loaded;
  /** Files to select when the window shows them. */
  private select?: string[];
  private busy = false;
  /** Merge… of this file is open in the merge editor: when that closes, the dialog comes back. */
  private merging?: { root: string; path: string };
  private readonly subscription: vscode.Disposable;

  constructor(private readonly host: ConflictsHost) {
    this.window = new ModalWindow({
      viewType: ConflictsDialog.viewType,
      uri: vscode.Uri.from({ scheme: 'jbcp-conflicts', path: '/Conflicts' }),
      size: new ModalSize(host.globalState, 'jbCommitPanel.conflictsDialogSize', { width: 800, height: 460 }),
      webviewOptions: () => host.webviewOptions(),
      html: (webview) => host.html(webview),
      onReady: () => this.send(),
      onMessage: (m) => this.onMessage(m),
      onClose: () => {},
    });
    this.subscription = vscode.window.tabGroups.onDidChangeTabs((e) => this.onTabsChanged(e));
  }

  /** Resolve Conflicts…: the dialog with the repository's conflicts (these files selected); none: says so. */
  async show(select?: string[]): Promise<boolean> {
    const root = this.host.root();
    if (!root) return false;
    const loaded = await this.load(root);
    if (!loaded.files.length) {
      void vscode.window.showInformationMessage('There are no conflicts to resolve.');
      return false;
    }
    await this.open(loaded, select);
    return true;
  }

  /**
   * After a refresh of Local Changes: conflicts resolved some other way (Continue in the palette, git in
   * a terminal) leave the open dialog; with none left it just closes.
   */
  async refreshed(): Promise<void> {
    const s = this.state;
    if (!s || this.busy || !this.window.isOpen) return;
    const loaded = await this.load(s.root).catch(() => undefined);
    if (!loaded || this.state !== s || this.busy) return;
    if (!loaded.files.length) {
      this.state = undefined;
      this.window.close();
    } else if (loaded.files.map((f) => f.path).join('\0') !== s.files.map((f) => f.path).join('\0')) {
      this.state = loaded;
      this.send();
    }
  }

  /** After an operation stopped on conflicts: the dialog opens by itself, as in JetBrains, once VS Code settled. */
  async showAfterOperation(): Promise<boolean> {
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
    return this.show();
  }

  /** Accept Yours / Theirs in the open dialog, as its buttons do (used by the smoke test). */
  async acceptOpen(paths: string[], side: Side): Promise<boolean> {
    if (!this.window.isOpen || !this.state) return false;
    await this.accept(paths, side);
    return true;
  }

  /** Merge… in the open dialog (used by the smoke test). */
  async mergeOpen(file: string): Promise<boolean> {
    if (!this.window.isOpen || !this.state) return false;
    await this.merge(file);
    return true;
  }

  dispose(): void {
    this.subscription.dispose();
    this.window.dispose();
  }

  // ------------------------------------------------------------ the window

  private async open(loaded: Loaded, select?: string[]): Promise<void> {
    this.state = loaded;
    this.select = select;
    this.host.closeOtherModals();
    await this.window.open('Conflicts');
  }

  private async load(root: string): Promise<Loaded> {
    const git = this.host.git();
    const [files, op, head] = await Promise.all([
      git.conflictFiles(root),
      git.gitDir(root).then((d) => git.operationState(root, d)).catch(() => null),
      git.head(root).catch(() => ({ branch: null })),
    ]);
    return { root, op, branch: head.branch, files };
  }

  private send(): void {
    const s = this.state;
    if (!s) return;
    const toUri = (u: vscode.Uri) => this.window.webviewUri(u);
    const yours = stageOf(s.op, 'yours');
    const theirs = stageOf(s.op, 'theirs');
    const side = (f: ConflictFile, stage: 'ours' | 'theirs'): ConflictSide => (f[stage] ? (f.base ? 'modified' : 'added') : 'deleted');
    const files: ConflictRow[] = s.files.map((f) => ({
      path: f.path,
      icon: this.host.icons.resolve(f.path, toUri),
      yours: side(f, yours),
      theirs: side(f, theirs),
      noMerge: !f.ours || !f.theirs ? 'Deleted on one side: accept the side you want'
        : f.binary ? 'A binary file: accept the side you want' : undefined,
    }));
    this.window.post({
      type: 'conflictsInit', ...describe(s), files, select: this.select,
      iconCss: this.host.icons.css(files.map((f) => f.icon), toUri),
    });
    this.select = undefined;
  }

  private async onMessage(m: FromWebview): Promise<void> {
    if (m.type === 'conflictsAccept') await this.accept(m.paths, m.side);
    else if (m.type === 'conflictsMerge') await this.merge(m.path);
  }

  // ------------------------------------------------------------ resolving

  private async accept(paths: string[], side: Side): Promise<void> {
    const s = this.state;
    if (!s || this.busy) return;
    const files = s.files.filter((f) => paths.includes(f.path));
    if (!files.length) return;
    this.busy = true;
    try {
      await this.host.git().acceptConflicts(s.root, files, stageOf(s.op, side));
    } catch (e) {
      void vscode.window.showErrorMessage(`Accept ${side === 'yours' ? 'Yours' : 'Theirs'} failed: ${errorText(e)}`);
    } finally {
      this.busy = false;
    }
    await this.host.refresh();
    await this.update(s.root);
  }

  /** After a change: the files still in conflict (the dialog shows them), or the end of them. */
  private async update(root: string): Promise<void> {
    const loaded = await this.load(root);
    if (loaded.files.length) {
      if (this.window.isOpen) {
        this.state = loaded;
        this.send();
      } else {
        await this.open(loaded);
      }
      return;
    }
    this.state = undefined;
    this.window.close();
    void this.finished(loaded.op);
  }

  /** Merge…: VS Code's merge editor (without it, the file with its conflict markers). */
  private async merge(file: string): Promise<void> {
    const s = this.state;
    const f = s?.files.find((x) => x.path === file);
    if (!s || !f || !f.ours || !f.theirs || f.binary) return;
    const uri = vscode.Uri.file(path.join(s.root, file));
    this.merging = { root: s.root, path: file };
    // The merge editor opens in the editor area, which closes a modal window anyway.
    this.window.close();
    try {
      await vscode.commands.executeCommand('git.openMergeEditor', uri);
    } catch {
      // An older VS Code, or its git extension off: the plain file below.
    }
    if (!mergeEditorOpen(uri)) {
      this.merging = undefined;
      await vscode.window.showTextDocument(uri, { preview: false });
    }
  }

  private onTabsChanged(e: vscode.TabChangeEvent): void {
    const m = this.merging;
    if (!m) return;
    const uri = vscode.Uri.file(path.join(m.root, m.path));
    const closed = e.closed.some((t) => mergeResult(t) === uri.fsPath);
    if (!closed || mergeEditorOpen(uri)) return;
    this.merging = undefined;
    // Complete Merge stages the file just before its editor closes: give the index a moment.
    setTimeout(() => void this.afterMerge(m.root, m.path), 300);
  }

  /** The merge editor closed: a file saved without conflict markers counts as resolved; then the dialog again. */
  private async afterMerge(root: string, file: string): Promise<void> {
    try {
      const git = this.host.git();
      const abs = path.join(root, file);
      const still = (await git.conflictFiles(root)).some((f) => f.path === file);
      const dirty = vscode.workspace.textDocuments.some((d) => d.uri.fsPath === abs && d.isDirty);
      if (still && !dirty && !(await filesWithConflictMarkers(root, [file])).length) await git.add(root, [file]);
      await this.host.refresh();
      if (this.host.root() === root) await this.update(root);
    } catch (e) {
      void vscode.window.showErrorMessage(errorText(e));
    }
  }

  /** Nothing left in conflict: go on with what stopped. */
  private async finished(op: OperationState | null): Promise<void> {
    if (!op) {
      void vscode.window.showInformationMessage('All conflicts are resolved.');
      return;
    }
    if (op.kind === 'merge') {
      const answer = await vscode.window.showInformationMessage('All conflicts are resolved: commit the merge to finish it.', 'Commit…');
      if (answer) await this.host.commitMerge();
      return;
    }
    const name = NAMES[op.kind];
    const answer = await vscode.window.showInformationMessage(`All conflicts are resolved. Continue the ${name.toLowerCase()}?`, `Continue ${name}`);
    if (answer) await this.host.continueOperation();
  }
}

/**
 * The index stage a side is. Yours is your branch, as in JetBrains: in a merge, cherry-pick or revert
 * that is git's "ours" (HEAD), but a rebase replays your commits onto the other branch, so there git's
 * "theirs" is yours.
 */
function stageOf(op: OperationState | null, side: Side): 'ours' | 'theirs' {
  return (side === 'yours') !== (op?.kind === 'rebase') ? 'ours' : 'theirs';
}

/** The line above the files and the column titles, like JetBrains ("Yours (main)", "Theirs (feature)"). */
function describe(s: Loaded): { description: string; yours: string; theirs: string } {
  const op = s.op;
  const branch = s.branch ?? 'HEAD';
  switch (op?.kind) {
    case 'merge':
      return {
        description: `Merging ${op.target ?? 'a branch'} into ${op.branch ?? branch}`,
        yours: `Yours (${op.branch ?? branch})`, theirs: `Theirs (${op.target ?? 'merged'})`,
      };
    case 'rebase':
      return {
        description: `Rebasing ${op.branch ?? 'HEAD'} onto ${op.target ?? '…'}${op.step && op.total ? ` (${op.step}/${op.total})` : ''}`,
        yours: `Yours (${op.branch ?? 'rebased commit'})`, theirs: `Theirs (${op.target ?? 'upstream'})`,
      };
    case 'cherry-pick':
    case 'revert':
      return {
        description: `${op.kind === 'cherry-pick' ? 'Cherry-picking' : 'Reverting'} ${op.target ?? ''}${op.subject ? ` ${op.subject}` : ''}`,
        yours: `Yours (${branch})`, theirs: `Theirs (${op.kind === 'revert' ? 'revert of ' : ''}${op.target ?? ''})`,
      };
    default:
      return { description: 'Files left in conflict', yours: s.branch ? `Yours (${s.branch})` : 'Yours', theirs: 'Theirs' };
  }
}

/**
 * The result file of a merge editor tab. Its input class (TabInputTextMerge) is a proposed API, not
 * there for us to test with instanceof: it is told by its shape (input1, input2, result).
 */
function mergeResult(tab: vscode.Tab): string | undefined {
  const input = tab.input as { input1?: unknown; input2?: unknown; result?: { fsPath?: unknown } } | null | undefined;
  if (!input || typeof input !== 'object' || !input.input1 || !input.input2) return undefined;
  return typeof input.result?.fsPath === 'string' ? input.result.fsPath : undefined;
}

function mergeEditorOpen(uri: vscode.Uri): boolean {
  return vscode.window.tabGroups.all.some((g) => g.tabs.some((t) => mergeResult(t) === uri.fsPath));
}
