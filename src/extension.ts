import * as vscode from 'vscode';
import { HEAD_SCHEME, LocalChangesView, type RowContext } from './panel';

export function activate(ctx: vscode.ExtensionContext): void {
  const view = new LocalChangesView(ctx);
  const cmd = (id: string, fn: (...args: any[]) => unknown) => vscode.commands.registerCommand(id, fn);

  ctx.subscriptions.push(
    view,
    vscode.window.registerWebviewViewProvider(LocalChangesView.viewId, view, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.workspace.registerTextDocumentContentProvider(HEAD_SCHEME, view.headContentProvider),

    cmd('jbCommitPanel.refresh', () => view.refresh()),
    cmd('jbCommitPanel.focusCommitMessage', () => view.focusCommitMessage()),

    // Context menu of the changes tree (webview/context).
    cmd('jbCommitPanel.ctx.open', (c: RowContext) => {
      const f = view.filesForContext(c)[0];
      if (f) return view.openFile(f.path);
    }),
    cmd('jbCommitPanel.ctx.diffInEditor', (c: RowContext) => {
      const f = view.filesForContext(c)[0];
      if (f) return view.showDiffInEditor(f.path);
    }),
    cmd('jbCommitPanel.ctx.rollback', (c: RowContext) => view.rollback(view.filesForContext(c).map((f) => f.path))),
    cmd('jbCommitPanel.ctx.copyPath', (c: RowContext) => {
      const f = view.filesForContext(c)[0];
      if (f) return vscode.env.clipboard.writeText(f.path);
    }),
    cmd('jbCommitPanel.ctx.copyAbsolutePath', (c: RowContext) => {
      const f = view.filesForContext(c)[0];
      const abs = f && view.absolutePath(f.path);
      if (abs) return vscode.env.clipboard.writeText(abs);
    }),
    cmd('jbCommitPanel.ctx.reveal', (c: RowContext) => {
      const f = view.filesForContext(c)[0];
      const abs = f && view.absolutePath(f.path);
      if (abs) return vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(abs));
    }),
  );
}

export function deactivate(): void {}
