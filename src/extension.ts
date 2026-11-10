import * as vscode from 'vscode';
import { DiffWindow } from './diffWindow';
import { HEAD_SCHEME, LocalChangesView, type RowContext } from './panel';

/** Context of a commit row in the Log (from `data-vscode-context`). */
interface CommitContext {
  hash?: string;
}

export function activate(ctx: vscode.ExtensionContext): void {
  const view = new LocalChangesView(ctx);
  const cmd = (id: string, fn: (...args: any[]) => unknown) => vscode.commands.registerCommand(id, fn);
  const first = (c: RowContext) => view.filesForContext(c)[0];

  ctx.subscriptions.push(
    view,
    vscode.window.registerWebviewViewProvider(LocalChangesView.viewId, view, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.workspace.registerTextDocumentContentProvider(HEAD_SCHEME, view.headContentProvider),
    vscode.window.registerCustomEditorProvider(LocalChangesView.dialogViewType, view.dialogEditorProvider, {
      webviewOptions: { retainContextWhenHidden: true },
      supportsMultipleEditorsPerDocument: false,
    }),
    vscode.window.registerCustomEditorProvider(DiffWindow.viewType, view.diffWindow.provider, {
      webviewOptions: { retainContextWhenHidden: true },
      supportsMultipleEditorsPerDocument: false,
    }),

    // Context menu of a commit in the Log.
    cmd('jbCommitPanel.log.copyHash', (c: CommitContext) => c?.hash && view.log.handle({ type: 'copy', text: c.hash })),
    cmd('jbCommitPanel.log.showDiff', (c: CommitContext) => c?.hash && view.log.handle({ type: 'logShowDiff', hash: c.hash })),

    cmd('jbCommitPanel.refresh', () => {
      view.log.refresh();
      return view.refresh();
    }),
    cmd('jbCommitPanel.commit', () => view.commitCommand()),
    cmd('jbCommitPanel.openSettings', () =>
      vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${ctx.extension.id}`)),

    // Context menu of the changes tree (webview/context). One handler, titles differ like in JetBrains:
    // "Commit File…", "Commit Files…" (a group), "Commit Directory…".
    ...['commitFile', 'commitFiles', 'commitDirectory'].map((id) =>
      cmd(`jbCommitPanel.ctx.${id}`, (c: RowContext) => view.commitFiles(view.filesForContext(c)))),
    cmd('jbCommitPanel.ctx.open', (c: RowContext) => {
      const f = first(c);
      if (f) return view.openFile(f.path);
    }),
    cmd('jbCommitPanel.ctx.diffInEditor', (c: RowContext) => {
      const f = first(c);
      if (f) return view.showDiffInEditor(f.path);
    }),
    cmd('jbCommitPanel.ctx.rollback', (c: RowContext) => view.rollback(view.filesForContext(c).map((f) => f.path))),
    cmd('jbCommitPanel.ctx.addToVcs', (c: RowContext) => view.addToVcs(view.filesForContext(c).map((f) => f.path))),
    cmd('jbCommitPanel.ctx.copyPath', (c: RowContext) => {
      const f = first(c);
      if (f) return vscode.env.clipboard.writeText(f.path);
    }),
    cmd('jbCommitPanel.ctx.copyAbsolutePath', (c: RowContext) => {
      const f = first(c);
      const abs = f && view.absolutePath(f.path);
      if (abs) return vscode.env.clipboard.writeText(abs);
    }),
    cmd('jbCommitPanel.ctx.reveal', (c: RowContext) => {
      const f = first(c);
      const abs = f && view.absolutePath(f.path);
      if (abs) return vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(abs));
    }),
  );
}

export function deactivate(): void {}
