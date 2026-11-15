// Patches of local changes, like JetBrains: Create Patch… and Copy as Patch to Clipboard in Local Changes
// (unversioned files go in as new ones), Apply Patch… and Apply Patch from Clipboard… (the panel's "…" menu
// and the command palette). A patch is applied to the working tree only: nothing is staged or committed; one
// that doesn't apply as it is gets a three-way merge, its conflicts go to the Conflicts dialog.
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Git } from './git';
import type { FileEntry } from './shared/protocol';
import { errorText, firstLine, saveDirty } from './util';

export interface PatchHost {
  git(): Git;
  root(): string | undefined;
  gitDir(root: string): Promise<string>;
  refresh(): Promise<void>;
  /** The Conflicts dialog, once the patch stopped on conflicts. */
  resolveConflicts(): Promise<boolean>;
}

const files = (n: number) => `${n} file${n === 1 ? '' : 's'}`;

export class Patches {
  constructor(private readonly host: PatchHost) {}

  /** Create Patch… (a file) or Copy as Patch to Clipboard: the local changes of these files. */
  async create(entries: FileEntry[], to: 'file' | 'clipboard'): Promise<void> {
    const root = this.host.root();
    if (!root || !entries.length) return;
    let patch: Buffer;
    try {
      // Like JetBrains: what the editors show, so unsaved edits are saved first.
      await saveDirty(root, entries.map((f) => f.path));
      patch = await this.host.git().localChangesPatch(root, await this.host.gitDir(root), entries);
    } catch (e) {
      void vscode.window.showErrorMessage(`Create Patch failed: ${errorText(e)}`);
      return;
    }
    if (!patch.length) {
      void vscode.window.showInformationMessage('There are no changes to put into a patch.');
      return;
    }
    if (to === 'clipboard') {
      await vscode.env.clipboard.writeText(patch.toString('utf8'));
      vscode.window.setStatusBarMessage(`$(check) Copied the patch of ${files(entries.length)}`, 4000);
      return;
    }
    const target = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(path.join(root, 'Changes.patch')),
      filters: { Patch: ['patch', 'diff'] },
      title: 'Create Patch',
    });
    if (!target) return;
    try {
      await fs.writeFile(target.fsPath, patch);
      vscode.window.setStatusBarMessage(`$(check) Saved ${path.basename(target.fsPath)}`, 4000);
    } catch (e) {
      void vscode.window.showErrorMessage(errorText(e));
    }
  }

  /** Apply Patch… (a file) or Apply Patch from Clipboard…: after a look at the files it changes. */
  async apply(from: 'file' | 'clipboard'): Promise<void> {
    const root = this.host.root();
    if (!root) {
      void vscode.window.showInformationMessage('No Git repository to apply a patch to.');
      return;
    }
    let patch: Buffer;
    let name: string;
    if (from === 'file') {
      const picked = await vscode.window.showOpenDialog({
        defaultUri: vscode.Uri.file(root),
        canSelectMany: false,
        filters: { Patch: ['patch', 'diff'], 'All Files': ['*'] },
        title: 'Apply Patch',
      });
      if (!picked?.[0]) return;
      patch = await fs.readFile(picked[0].fsPath);
      name = path.basename(picked[0].fsPath);
    } else {
      const text = await vscode.env.clipboard.readText();
      if (!text.trim()) {
        void vscode.window.showInformationMessage('The clipboard is empty.');
        return;
      }
      patch = Buffer.from(text.endsWith('\n') ? text : `${text}\n`, 'utf8');
      name = 'the patch from the clipboard';
    }
    const git = this.host.git();
    let paths: string[];
    try {
      paths = await git.patchFiles(root, patch);
    } catch (e) {
      void vscode.window.showErrorMessage(`${from === 'file' ? name : 'The clipboard'} has no patch git can apply: ${firstLine(errorText(e))}`);
      return;
    }
    if (!paths.length) {
      void vscode.window.showInformationMessage('The patch changes no files.');
      return;
    }
    const list = `${paths.slice(0, 15).join('\n')}${paths.length > 15 ? `\n…and ${paths.length - 15} more` : ''}`;
    const answer = await vscode.window.showInformationMessage(
      `Apply ${name}?`,
      { modal: true, detail: `It changes ${files(paths.length)}:\n${list}\n\nThe changes go to the working tree; nothing is committed.` },
      'Apply',
    );
    if (answer !== 'Apply') return;
    let result: 'applied' | 'conflicts';
    try {
      await saveDirty(root, paths);
      result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Applying patch…' },
        () => git.applyPatch(root, patch, false, paths));
    } catch (e) {
      await this.host.refresh();
      void vscode.window.showErrorMessage(`Apply Patch failed: ${errorText(e)}`);
      return;
    }
    // The Conflicts dialog only once Local Changes shows the result (see runGitAction).
    await this.host.refresh();
    if (result === 'conflicts') await this.host.resolveConflicts();
    else vscode.window.setStatusBarMessage(`$(check) Applied ${name}: ${files(paths.length)}`, 4000);
  }
}
