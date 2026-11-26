import * as vscode from 'vscode';
import { ConflictsDialog } from './conflicts';
import { DiffWindow } from './diffWindow';
import { FormDialog, MessageDialog, RebaseDialog } from './historyDialogs';
import { commitsOf, type BranchTarget, type CommitTarget } from './logActions';
import { type LogFileContext, REVISION_SCHEME } from './logFiles';
import { HEAD_SCHEME, LocalChangesView, type RowContext } from './panel';
import { PushDialog } from './push';
import type { FormValues, FromWebview, PushTags, RebaseStep, StashAction } from './shared/protocol';

/** A stash or a file of a stash in the Stash tab (from `data-vscode-context`). */
interface StashContext {
  hash?: string;
  path?: string;
}

/** A remote in the Branches pane of the Log (from `data-vscode-context`). */
interface RemoteContext {
  remote?: string;
}

export function activate(ctx: vscode.ExtensionContext): void {
  const view = new LocalChangesView(ctx);
  const cmd = (id: string, fn: (...args: any[]) => unknown) => vscode.commands.registerCommand(id, fn);
  const first = (c: RowContext) => view.filesForContext(c)[0];
  /** The file of an editor / Explorer menu (a Uri) or of a row of Local Changes (its context). */
  const fileArg = (arg: unknown): vscode.Uri | undefined => {
    if (arg instanceof vscode.Uri) return arg;
    const f = arg && typeof arg === 'object' && 'webviewSection' in arg ? first(arg as RowContext) : undefined;
    const abs = f && view.absolutePath(f.path);
    return abs ? vscode.Uri.file(abs) : undefined;
  };

  ctx.subscriptions.push(
    view,
    vscode.window.registerWebviewViewProvider(LocalChangesView.viewId, view, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.workspace.registerTextDocumentContentProvider(HEAD_SCHEME, view.headContentProvider),
    vscode.workspace.registerTextDocumentContentProvider(REVISION_SCHEME, view.logFiles.revisionProvider),
    vscode.window.registerCustomEditorProvider(LocalChangesView.dialogViewType, view.dialogEditorProvider, {
      webviewOptions: { retainContextWhenHidden: true },
      supportsMultipleEditorsPerDocument: false,
    }),
    vscode.window.registerCustomEditorProvider(DiffWindow.viewType, view.diffWindow.provider, {
      webviewOptions: { retainContextWhenHidden: true },
      supportsMultipleEditorsPerDocument: false,
    }),
    vscode.window.registerCustomEditorProvider(PushDialog.viewType, view.pushDialog.provider, {
      webviewOptions: { retainContextWhenHidden: true },
      supportsMultipleEditorsPerDocument: false,
    }),

    vscode.window.registerCustomEditorProvider(MessageDialog.viewType, view.messageDialog.window.provider, {
      webviewOptions: { retainContextWhenHidden: true },
      supportsMultipleEditorsPerDocument: false,
    }),
    vscode.window.registerCustomEditorProvider(RebaseDialog.viewType, view.rebaseDialog.window.provider, {
      webviewOptions: { retainContextWhenHidden: true },
      supportsMultipleEditorsPerDocument: false,
    }),
    vscode.window.registerCustomEditorProvider(ConflictsDialog.viewType, view.conflicts.window.provider, {
      webviewOptions: { retainContextWhenHidden: true },
      supportsMultipleEditorsPerDocument: false,
    }),
    vscode.window.registerCustomEditorProvider(FormDialog.viewType, view.formDialog.window.provider, {
      webviewOptions: { retainContextWhenHidden: true },
      supportsMultipleEditorsPerDocument: false,
    }),

    // Push… (⇧⌘K): the Push Commits dialog of the current branch.
    cmd('jbCommitPanel.push', () => view.pushDialog.show()),
    // OK / Start / Push of the open dialogs, without their webviews (smoke test); not in package.json.
    cmd('jbCommitPanel.pushDialog.push', (o?: { force?: boolean; tags?: PushTags }) => view.pushDialog.pushOpen(o)),
    cmd('jbCommitPanel.messageDialog.ok', (message: string) => view.messageDialog.answer(message)),
    cmd('jbCommitPanel.commitDialog.commit', (req: Parameters<typeof view.commitOpenDialog>[0]) => view.commitOpenDialog(req)),
    cmd('jbCommitPanel.rebaseDialog.start', (steps: RebaseStep[]) => view.rebaseDialog.answer(steps)),
    cmd('jbCommitPanel.conflictsDialog.accept', (paths: string[], side: 'yours' | 'theirs') => view.conflicts.acceptOpen(paths, side)),
    cmd('jbCommitPanel.conflictsDialog.merge', (file: string) => view.conflicts.mergeOpen(file)),
    cmd('jbCommitPanel.formDialog.ok', (values: FormValues) => view.formDialog.answer(values)),
    // For the smoke test: a message to the Log as from its webview; returns what it posted back.
    cmd('jbCommitPanel.log.message', (m: FromWebview) => view.logMessage(m)),

    // A rebase, merge, cherry-pick or revert that stopped: the bar above Local Changes and the palette.
    cmd('jbCommitPanel.continueOperation', () => view.actions.continueOperation()),
    cmd('jbCommitPanel.skipCommit', () => view.actions.skipCommit()),
    cmd('jbCommitPanel.abortOperation', () => view.actions.abortOperation()),
    // Show History (the History tab of the Git panel) and comparing a file: editor, explorer, palette.
    cmd('jbCommitPanel.showHistory', (uri?: unknown) => view.history.show(uri instanceof vscode.Uri ? uri : undefined)),
    cmd('jbCommitPanel.showHistoryForSelection', (uri?: unknown) => view.history.showForSelection(uri instanceof vscode.Uri ? uri : undefined)),
    cmd('jbCommitPanel.compareWithRevision', (uri?: unknown) => view.history.compareWithRevision(uri instanceof vscode.Uri ? uri : undefined)),
    cmd('jbCommitPanel.compareWithBranch', (uri?: unknown) => view.history.compareWithBranch(uri instanceof vscode.Uri ? uri : undefined)),
    cmd('jbCommitPanel.ctx.showHistory', (c: RowContext) => {
      const abs = first(c) && view.absolutePath(first(c)!.path);
      if (abs) return view.history.show(vscode.Uri.file(abs));
    }),
    cmd('jbCommitPanel.history.affected', (c: LogFileContext) => c?.key && view.history.action('affected', c.key, c.paths?.[0] ?? '')),
    cmd('jbCommitPanel.history.copyHash', (c: LogFileContext) => c?.key && view.history.action('copy', c.key, c.paths?.[0] ?? '')),
    // Conflicts dialog: the palette, and the Merge Conflicts files of Local Changes.
    cmd('jbCommitPanel.resolveConflicts', () => view.conflicts.show()),
    cmd('jbCommitPanel.ctx.resolveConflicts', (c: RowContext) => view.conflicts.show(view.filesForContext(c).map((f) => f.path))),

    // Context menu of a commit in the Log; with several commits selected, `hashes` has all of them.
    cmd('jbCommitPanel.log.copyHash', (c: CommitTarget) => c?.hash && view.log.handle({ type: 'copy', text: c.hash })),
    cmd('jbCommitPanel.log.copyHashes', (c: CommitTarget) => commitsOf(c).length
      && view.log.handle({ type: 'copy', text: commitsOf(c).join(' ') })),
    cmd('jbCommitPanel.log.showDiff', (c: CommitTarget) => c?.hash
      && view.log.handle({ type: 'logShowDiff', hash: c.hash, hashes: c.hashes })),
    cmd('jbCommitPanel.log.compareLocal', (c: CommitTarget) => c?.hash && view.showWorkingTreeDiff(c.hash, c.hash.slice(0, 8))),
    cmd('jbCommitPanel.log.compareVersions', (c: CommitTarget) => view.compareVersions(commitsOf(c))),
    cmd('jbCommitPanel.log.createPatch', (c: CommitTarget) => view.actions.createPatch(c)),
    cmd('jbCommitPanel.log.cherryPick', (c: CommitTarget) => view.actions.cherryPick(c)),
    cmd('jbCommitPanel.log.checkoutRevision', (c: CommitTarget) => view.actions.checkoutRevision(c)),
    cmd('jbCommitPanel.log.reset', (c: CommitTarget) => view.actions.reset(c)),
    cmd('jbCommitPanel.log.revert', (c: CommitTarget) => view.actions.revert(c)),
    cmd('jbCommitPanel.log.revertCommits', (c: CommitTarget) => view.actions.revert(c)),
    cmd('jbCommitPanel.log.undoCommit', (c: CommitTarget) => view.actions.undoCommit(c)),
    cmd('jbCommitPanel.log.editMessage', (c: CommitTarget) => view.actions.editMessage(c)),
    cmd('jbCommitPanel.log.fixup', (c: CommitTarget) => view.fixupInto(c, 'fixup')),
    cmd('jbCommitPanel.log.squashInto', (c: CommitTarget) => view.fixupInto(c, 'squash')),
    cmd('jbCommitPanel.log.dropCommit', (c: CommitTarget) => view.actions.dropCommit(c)),
    cmd('jbCommitPanel.log.dropCommits', (c: CommitTarget) => view.actions.dropCommits(c)),
    cmd('jbCommitPanel.log.squashCommits', (c: CommitTarget) => view.actions.squashCommits(c)),
    cmd('jbCommitPanel.log.interactiveRebase', (c: CommitTarget) => view.actions.interactiveRebase(c)),
    cmd('jbCommitPanel.log.pushUpTo', (c: CommitTarget) => c?.hash && view.pushDialog.show(undefined, c.hash)),
    cmd('jbCommitPanel.log.newBranch', (c: CommitTarget) => c?.hash && view.actions.newBranch(c.hash, c.hash.slice(0, 8))),
    cmd('jbCommitPanel.log.newTag', (c: CommitTarget) => view.actions.newTag(c)),
    cmd('jbCommitPanel.log.goParent', (c: CommitTarget) => c?.hash && view.navigateLog(c.hash, 'parent')),
    cmd('jbCommitPanel.log.goChild', (c: CommitTarget) => c?.hash && view.navigateLog(c.hash, 'child')),

    // Context menu of the files of a commit (or of several commits together) in the Log's details.
    cmd('jbCommitPanel.logFile.showDiff', (c: LogFileContext) => view.logFiles.showDiff(c)),
    cmd('jbCommitPanel.logFile.compareLocal', (c: LogFileContext) => view.logFiles.compareWithLocal(c, false)),
    cmd('jbCommitPanel.logFile.compareBeforeLocal', (c: LogFileContext) => view.logFiles.compareWithLocal(c, true)),
    cmd('jbCommitPanel.logFile.open', (c: LogFileContext) => view.logFiles.jumpToSource(c)),
    cmd('jbCommitPanel.logFile.openRevision', (c: LogFileContext) => view.logFiles.openRevision(c)),
    cmd('jbCommitPanel.logFile.revert', (c: LogFileContext) => view.logFiles.apply(c, true)),
    cmd('jbCommitPanel.logFile.cherryPick', (c: LogFileContext) => view.logFiles.apply(c, false)),
    cmd('jbCommitPanel.logFile.createPatch', (c: LogFileContext) => view.logFiles.createPatch(c)),
    cmd('jbCommitPanel.logFile.getRevision', (c: LogFileContext) => view.logFiles.getFromRevision(c)),
    cmd('jbCommitPanel.logFile.history', (c: LogFileContext) => view.logFiles.historyUpToHere(c)),
    cmd('jbCommitPanel.logFile.copyPath', (c: LogFileContext) => view.logFiles.copyPaths(c, false)),
    cmd('jbCommitPanel.logFile.copyAbsolutePath', (c: LogFileContext) => view.logFiles.copyPaths(c, true)),

    // Context menu of a branch in the Log's Branches pane.
    cmd('jbCommitPanel.branch.checkout', (b: BranchTarget) => view.actions.checkout(b)),
    cmd('jbCommitPanel.branch.newBranch', (b: BranchTarget) => b?.ref
      && view.actions.newBranch(b.branchKind === 'tag' ? `refs/tags/${b.ref}` : b.ref, b.ref)),
    cmd('jbCommitPanel.branch.merge', (b: BranchTarget) => view.actions.merge(b)),
    cmd('jbCommitPanel.branch.compare', (b: BranchTarget) => b && view.compareWithCurrent(b)),
    cmd('jbCommitPanel.branch.diffWorkingTree', (b: BranchTarget) => b?.ref && view.showWorkingTreeDiff(b.ref, b.ref)),
    cmd('jbCommitPanel.branch.rebaseOnto', (b: BranchTarget) => view.actions.rebaseOnto(b)),
    cmd('jbCommitPanel.branch.checkoutRebase', (b: BranchTarget) => view.actions.checkoutAndRebase(b)),
    cmd('jbCommitPanel.branch.update', (b: BranchTarget) => view.actions.update(b)),
    cmd('jbCommitPanel.branch.push', (b: BranchTarget) => b?.branchKind !== 'remote'
      && view.pushDialog.show(b?.branchKind === 'head' || !b?.ref ? undefined : b.ref)),
    cmd('jbCommitPanel.branch.rename', (b: BranchTarget) => view.actions.rename(b)),
    cmd('jbCommitPanel.branch.delete', (b: BranchTarget) => view.actions.delete(b)),
    cmd('jbCommitPanel.log.fetch', () => view.actions.fetch()),
    // Favorite branches (★): one handler, the title says which way.
    ...['favorite', 'unfavorite'].map((id) => cmd(`jbCommitPanel.branch.${id}`, (b: BranchTarget) => b?.ref && view.log.toggleFavorite(b.ref))),
    // Tags of the Branches pane.
    cmd('jbCommitPanel.tag.checkout', (b: BranchTarget) => b?.ref && view.actions.checkoutTag(b.ref)),
    cmd('jbCommitPanel.tag.push', (b: BranchTarget) => b?.ref && view.actions.pushTag(b.ref)),
    cmd('jbCommitPanel.tag.delete', (b: BranchTarget) => b?.ref && view.actions.deleteTag(b.ref)),
    // The Git Branches popup; Update Project…, Pull…, Merge… (panel menu, palette).
    cmd('jbCommitPanel.branches', () => view.branches.show()),
    cmd('jbCommitPanel.updateProject', () => view.updates.updateProject()),
    cmd('jbCommitPanel.pull', () => view.updates.pull()),
    cmd('jbCommitPanel.merge', () => view.updates.merge()),
    // Remotes: Manage Remotes… (panel menu, palette) and the menu of a remote in the Branches pane.
    cmd('jbCommitPanel.manageRemotes', () => view.remotes.manage()),
    cmd('jbCommitPanel.remote.fetch', (r: RemoteContext) => r?.remote && view.remotes.fetch(r.remote)),
    cmd('jbCommitPanel.remote.edit', (r: RemoteContext) => r?.remote && view.remotes.edit(r.remote)),
    cmd('jbCommitPanel.remote.remove', (r: RemoteContext) => r?.remote && view.remotes.remove(r.remote)),
    // Patches: Create Patch… / Copy as Patch to Clipboard of local changes, Apply Patch… (panel menu, palette).
    cmd('jbCommitPanel.ctx.createPatch', (c: RowContext) => view.patches.create(view.filesForContext(c), 'file')),
    cmd('jbCommitPanel.ctx.copyPatch', (c: RowContext) => view.patches.create(view.filesForContext(c), 'clipboard')),
    cmd('jbCommitPanel.applyPatch', () => view.patches.apply('file')),
    cmd('jbCommitPanel.applyPatchFromClipboard', () => view.patches.apply('clipboard')),
    // Annotate with Git Blame and Local History: VS Code's own, from the editor, the Explorer and Local Changes.
    cmd('jbCommitPanel.annotate', (arg?: unknown) => view.history.annotate(fileArg(arg))),
    cmd('jbCommitPanel.localHistory.show', (arg?: unknown) => view.history.localHistory(fileArg(arg), 'show')),
    cmd('jbCommitPanel.localHistory.label', (arg?: unknown) => view.history.localHistory(fileArg(arg), 'label')),

    // Stash: Local Changes → Stash Changes…, and the context menu of the Stash tab.
    cmd('jbCommitPanel.stashChanges', () => view.stash.stashChanges()),
    cmd('jbCommitPanel.ctx.stash', (c: RowContext) => view.stash.stashChanges(view.filesForContext(c))),
    ...(['apply', 'pop', 'drop', 'branch', 'showDiff'] as StashAction[]).map((action) =>
      cmd(`jbCommitPanel.stash.${action}`, (c: StashContext) => c?.hash && view.stash.action(action, c.hash, c.path))),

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
    cmd('jbCommitPanel.ctx.open', async (c: RowContext) => {
      // Several selected files open together, like Jump to Source in JetBrains (up to 20).
      for (const f of view.filesForContext(c).slice(0, 20)) await view.openFile(f.path);
    }),
    cmd('jbCommitPanel.ctx.diffInEditor', (c: RowContext) => {
      const f = first(c);
      if (f) return view.showDiffInEditor(f.path);
    }),
    cmd('jbCommitPanel.ctx.rollback', (c: RowContext) => view.rollback(view.filesForContext(c).map((f) => f.path))),
    cmd('jbCommitPanel.ctx.addToVcs', (c: RowContext) => view.addToVcs(view.filesForContext(c).map((f) => f.path))),
    cmd('jbCommitPanel.ctx.addToGitignore', (c: RowContext) => view.addToGitignore(c)),
    cmd('jbCommitPanel.ctx.delete', (c: RowContext) => view.deleteFiles(view.filesForContext(c))),
    cmd('jbCommitPanel.ctx.copyPath', (c: RowContext) => {
      const paths = view.filesForContext(c).map((f) => f.path);
      if (paths.length) return vscode.env.clipboard.writeText(paths.join('\n'));
    }),
    cmd('jbCommitPanel.ctx.copyAbsolutePath', (c: RowContext) => {
      const paths = view.filesForContext(c).map((f) => view.absolutePath(f.path)).filter((p): p is string => !!p);
      if (paths.length) return vscode.env.clipboard.writeText(paths.join('\n'));
    }),
    cmd('jbCommitPanel.ctx.reveal', (c: RowContext) => {
      const f = first(c);
      const abs = f && view.absolutePath(f.path);
      if (abs) return vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(abs));
    }),
  );
}

export function deactivate(): void {}
