// Show History, like JetBrains: the History tab of the Git panel with the commits that changed a file
// (following renames) and the diff of the selected one; History up to Here (from a commit back) and Show
// History for Selection (the commits that changed some lines: `git log -L`). The toolbar and the context
// menu of its commits reuse the files menu of the Log (LogFiles). Compare with Revision… and Compare with
// Branch… pick a commit of the file's history or a branch and open the diff window against the file.
import * as path from 'node:path';
import * as vscode from 'vscode';
import { type CommitDiff, revisionDiff } from './diffWindow';
import type { Git } from './git';
import type { LogFiles } from './logFiles';
import type { FileEntry, FromWebview, HistoryAction, HistoryCommit, HistoryTarget, ToWebview } from './shared/protocol';
import { errorText } from './util';

export interface HistoryHost {
  git(): Git;
  root(): string | undefined;
  /** The repository a file is in and its path there; that repository becomes the current one (a workspace with several). */
  locate(file: vscode.Uri): Promise<{ root: string; rel: string } | undefined>;
  readonly logFiles: LogFiles;
  /** Post to the panel webview. */
  post(m: ToWebview): void;
  /** Brings the Git panel up (the History tab opens on `fileHistoryShow`). */
  showPanel(): Promise<void>;
  /** Show All Affected Files: the commit in the Log tab. */
  revealInLog(hash: string): Promise<void>;
  showDiff(diff: CommitDiff): Promise<void>;
}

type HistoryMessage = Extract<FromWebview, { type: `fileHistory${string}` }>;

const short = (rev: string) => rev.slice(0, 8);

export class FileHistory {
  /** The commits the History tab shows, for their diffs. */
  private commits = new Map<string, HistoryCommit>();

  constructor(private readonly host: HistoryHost) {}

  static handles(m: FromWebview): m is HistoryMessage {
    return m.type.startsWith('fileHistory');
  }

  /** Show History of a file (the active editor's when none is given); `lines`: Show History for Selection. */
  async show(file: vscode.Uri | undefined, opts: { lines?: [number, number] } = {}): Promise<void> {
    const t = await this.fileOf(file);
    if (t) await this.open({ path: t.rel, ...opts });
  }

  /**
   * Annotate with Git Blame: VS Code's own Git blame of the file's lines (toggled, as JetBrains' annotations
   * are): the file is shown in an editor first.
   */
  async annotate(file: vscode.Uri | undefined): Promise<void> {
    if (!(await this.showInEditor(file))) return;
    if ((await vscode.commands.getCommands(true)).includes('git.blame.toggleEditorDecoration')) {
      await vscode.commands.executeCommand('git.blame.toggleEditorDecoration');
    } else {
      void vscode.window.showInformationMessage('Git blame in the editor needs a newer VS Code.');
    }
  }

  /**
   * Local History (JetBrains' Local History of a file is VS Code's): Show History focuses the Timeline of the
   * file, Put Label… makes a named entry of it as it is now.
   */
  async localHistory(file: vscode.Uri | undefined, action: 'show' | 'label'): Promise<void> {
    if (!(await this.showInEditor(file))) return;
    await vscode.commands.executeCommand(action === 'show' ? 'timeline.focus' : 'workbench.action.localHistory.create');
  }

  /** The file (or the active editor's) in an editor, active; false when there is no file. */
  private async showInEditor(file: vscode.Uri | undefined): Promise<boolean> {
    const uri = file ?? vscode.window.activeTextEditor?.document.uri;
    if (!uri || uri.scheme !== 'file') {
      void vscode.window.showInformationMessage('Open a file first.');
      return false;
    }
    if (vscode.window.activeTextEditor?.document.uri.toString() !== uri.toString()) {
      await vscode.window.showTextDocument(uri, { preview: false });
    }
    return true;
  }

  /** Show History for Selection: the lines selected in the active editor (or the line of the cursor). */
  async showForSelection(file: vscode.Uri | undefined): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || (file && editor.document.uri.toString() !== file.toString())) {
      void vscode.window.showInformationMessage('Select lines in the editor to see their history.');
      return;
    }
    const sel = editor.selection;
    // A selection that ends at the start of a line doesn't take that line.
    const end = sel.end.line > sel.start.line && sel.end.character === 0 ? sel.end.line - 1 : sel.end.line;
    await this.show(editor.document.uri, { lines: [sel.start.line + 1, end + 1] });
  }

  /** The History tab for a target: History up to Here comes with a repo-relative path already. */
  async open(target: HistoryTarget): Promise<void> {
    await this.host.showPanel();
    this.host.post({ type: 'fileHistoryShow', target });
  }

  async handle(m: HistoryMessage): Promise<void> {
    switch (m.type) {
      case 'fileHistoryLoad':
        await this.load(m.target);
        break;
      case 'fileHistorySelect':
        await this.select(m.hash);
        break;
      case 'fileHistoryDiff':
        await this.diff(m.hash, m.path, m.requestId);
        break;
      case 'fileHistoryAction':
        await this.action(m.action, m.hash, m.path);
        break;
    }
  }

  /** Compare with Revision…: a commit of the file's history, then the diff window against the file. */
  async compareWithRevision(file: vscode.Uri | undefined): Promise<void> {
    const t = await this.fileOf(file);
    if (!t) return;
    let commits: HistoryCommit[];
    try {
      commits = (await this.host.git().fileHistory(t.root, t.rel, { max: 300 })).commits.filter((c) => c.file && c.file.kind !== 'deleted');
    } catch (e) {
      void vscode.window.showErrorMessage(errorText(e));
      return;
    }
    if (!commits.length) {
      void vscode.window.showInformationMessage(`${path.basename(t.rel)} has no history yet.`);
      return;
    }
    const pick = await vscode.window.showQuickPick(commits.map((c) => ({
      label: c.subject,
      description: `${short(c.hash)}  ${c.author}  ${new Date(c.time * 1000).toLocaleString()}`,
      commit: c,
    })), { title: `Compare ${path.basename(t.rel)} with Revision`, placeHolder: 'Revision', matchOnDescription: true });
    if (!pick) return;
    await this.compare(t.rel, pick.commit.hash, short(pick.commit.hash), pick.commit.file!.path);
  }

  /** Compare with Branch…: the file as a branch has it against the working file. */
  async compareWithBranch(file: vscode.Uri | undefined): Promise<void> {
    const t = await this.fileOf(file);
    if (!t) return;
    const git = this.host.git();
    const refs = await git.refs(t.root);
    const items = [
      ...refs.local.filter((b) => b.name !== refs.head.branch).map((b) => ({ label: b.name, description: 'local' })),
      ...refs.remote.map((b) => ({ label: b.name, description: 'remote' })),
    ];
    if (!items.length) {
      void vscode.window.showInformationMessage('There are no other branches to compare with.');
      return;
    }
    const pick = await vscode.window.showQuickPick(items, { title: `Compare ${path.basename(t.rel)} with Branch`, placeHolder: 'Branch' });
    if (!pick) return;
    const there = await git.run(t.root, ['cat-file', '-e', `${pick.label}:${t.rel}`]).then(() => true, () => false);
    if (!there) {
      void vscode.window.showInformationMessage(`${t.rel} doesn't exist in ${pick.label}.`);
      return;
    }
    await this.compare(t.rel, pick.label, pick.label, t.rel);
  }

  // ------------------------------------------------------------ internals

  /** The diff window: the file at `rev` (where it was `atRev`) against the working file. */
  private async compare(rel: string, rev: string, label: string, atRev: string): Promise<void> {
    const entry: FileEntry = atRev === rel
      ? { path: rel, kind: 'modified', group: 'changes' }
      : { path: rel, origPath: atRev, kind: 'renamed', group: 'changes' };
    await this.host.showDiff({
      hash: rev, parent: rev, parentLabel: label, workingTree: true,
      title: `${path.basename(rel)}: ${label} ↔ Working Tree`, files: [entry], selected: rel,
    });
  }

  private async fileOf(file: vscode.Uri | undefined): Promise<{ root: string; rel: string } | undefined> {
    const uri = file ?? vscode.window.activeTextEditor?.document.uri;
    if (!uri || uri.scheme !== 'file') {
      void vscode.window.showInformationMessage('Open a file to see its history.');
      return undefined;
    }
    const found = await this.host.locate(uri);
    if (!found) void vscode.window.showInformationMessage(`${path.basename(uri.fsPath)} is not in a Git repository of this workspace.`);
    return found;
  }

  private async load(target: HistoryTarget): Promise<void> {
    const root = this.host.root();
    if (!root) {
      this.host.post({ type: 'fileHistory', target, commits: [], more: false, error: 'No Git repository in this workspace' });
      return;
    }
    const git = this.host.git();
    try {
      const { commits, more } = target.lines
        ? await git.lineHistory(root, target.path, target.lines, { rev: target.rev })
        : await git.fileHistory(root, target.path, { rev: target.rev });
      this.commits = new Map(commits.map((c) => [c.hash, c]));
      this.host.post({ type: 'fileHistory', target, commits, more });
    } catch (e) {
      this.commits.clear();
      this.host.post({ type: 'fileHistory', target, commits: [], more: false, error: errorText(e) });
    }
  }

  private async select(hash: string): Promise<void> {
    const root = this.host.root();
    if (!root) return;
    try {
      this.host.post({ type: 'fileHistoryDetails', hash, details: await this.host.git().commitDetails(root, hash) });
    } catch {
      // The list still shows the subject, author and date.
    }
  }

  private async diff(hash: string, file: string, requestId: number): Promise<void> {
    const root = this.host.root();
    const c = this.commits.get(hash);
    if (!root || !c?.file) return;
    const msg = await revisionDiff(this.host.git(), root, c.file, c.parents[0] ?? null, c.hash, requestId);
    this.host.post({ ...msg, path: file, pane: 'history' });
  }

  /** The History tab's toolbar and the context menu of its commits. */
  async action(action: HistoryAction, hash: string, file: string): Promise<void> {
    const ctx = { key: hash, paths: [file] };
    const files = this.host.logFiles;
    switch (action) {
      case 'showDiff':
        await files.showDiff(ctx);
        break;
      case 'compareLocal':
        await files.compareWithLocal(ctx, false);
        break;
      case 'openRevision':
        await files.openRevision(ctx);
        break;
      case 'getRevision':
        await files.getFromRevision(ctx);
        break;
      case 'affected':
        await this.host.revealInLog(hash);
        break;
      case 'copy':
        await vscode.env.clipboard.writeText(hash);
        vscode.window.setStatusBarMessage('$(copy) Copied', 2000);
        break;
    }
  }
}
