// Stash tab of the Git panel, extension side: the stash list, files and diffs of a stash, and the
// actions (Stash Changes…, Apply, Pop, Drop, Unstash as Branch…, Clear, Show Diff), like JetBrains.
import * as vscode from 'vscode';
import type { CommitDiff } from './diffWindow';
import { commitPathspecs, type Git } from './git';
import type { IconResolver } from './icons';
import { runGitAction } from './logActions';
import type { FileEntry, FromWebview, StashAction, StashEntry, ToWebview } from './shared/protocol';
import { errorText, makeDiff, MAX_DIFF_BYTES } from './util';

export interface StashHost {
  git(): Git;
  root(): string | undefined;
  readonly icons: IconResolver;
  /** Post to the panel webview. */
  post(m: ToWebview): void;
  panelUri(u: vscode.Uri): string;
  /** Local changes now (what "Stash Changes…" stashes when nothing is selected). */
  files(): FileEntry[];
  refresh(): Promise<void>;
  showDiff(diff: CommitDiff): Promise<void>;
  showLocalChanges(): Promise<void>;
  /** The Conflicts dialog after an apply / pop that stopped on conflicts. */
  resolveConflicts(): Promise<boolean>;
}

type StashMessage = Extract<FromWebview, { type: `stash${string}` }>;

export class StashController {
  /** The Stash tab asked for something, so keep it up to date. */
  private used = false;
  private signature?: string;

  constructor(private readonly host: StashHost) {}

  static handles(m: FromWebview): m is StashMessage {
    return m.type.startsWith('stash');
  }

  async handle(m: StashMessage): Promise<void> {
    switch (m.type) {
      case 'stashList':
        this.used = true;
        await this.sendList();
        break;
      case 'stashFilesRequest':
        await this.sendFiles(m.hash);
        break;
      case 'stashDiff':
        await this.sendDiff(m.hash, m.path, m.requestId);
        break;
      case 'stashAction':
        await this.action(m.action, m.hash, m.path);
        break;
    }
  }

  async action(action: StashAction, hash?: string, path?: string): Promise<void> {
    if (action === 'create') return this.stashChanges();
    if (action === 'clear') return this.clear();
    const stash = hash ? await this.find(hash) : undefined;
    if (!stash) return;
    switch (action) {
      case 'apply':
        await this.apply(stash, false);
        break;
      case 'pop':
        await this.apply(stash, true);
        break;
      case 'drop':
        await this.drop(stash);
        break;
      case 'branch':
        await this.branch(stash);
        break;
      case 'showDiff':
        await this.showDiff(stash, path);
        break;
    }
  }

  /** The repository was switched. */
  reset(): void {
    this.signature = undefined;
    if (this.used) this.host.post({ type: 'stashChanged' });
  }

  /** After a status refresh: tell the webview when the stash list changed. */
  async checkChanged(): Promise<void> {
    const root = this.host.root();
    if (!this.used || !root) return;
    const signature = await this.listSignature(root);
    if (this.signature !== undefined && signature !== this.signature) this.host.post({ type: 'stashChanged' });
    this.signature = signature;
  }

  /** Local Changes → Stash Changes…: the given files (or all changes) with a message. */
  async stashChanges(selected?: FileEntry[]): Promise<void> {
    const all = this.host.files();
    const files = selected?.length ? selected : all;
    if (!files.length) {
      void vscode.window.showInformationMessage('No local changes to stash.');
      return;
    }
    if (files.some((f) => f.kind === 'conflict')) {
      void vscode.window.showWarningMessage('Files with merge conflicts can’t be stashed: resolve them first.');
      return;
    }
    const message = await vscode.window.showInputBox({
      title: 'Stash Changes',
      prompt: files === all ? `All local changes (${files.length} file${files.length === 1 ? '' : 's'})`
        : `${files.length} selected file${files.length === 1 ? '' : 's'}`,
      placeHolder: 'Message (optional)',
    });
    if (message === undefined) return;
    const includeUntracked = files.some((f) => f.kind === 'unversioned');
    const everything = files.length === all.length;
    await runGitAction(this.host, 'Stashing…', (root, git) => git.stashPush(root, {
      message: message.trim() || undefined,
      paths: everything ? undefined : commitPathspecs(files),
      includeUntracked,
    }), 'Changes stashed');
    await this.checkChanged();
  }

  // ------------------------------------------------------------ list, files, diff

  private async listSignature(root: string): Promise<string> {
    return (await this.host.git().stashList(root)).map((s) => s.hash).join(' ');
  }

  private async find(hash: string): Promise<StashEntry | undefined> {
    const root = this.host.root();
    const stash = root ? (await this.host.git().stashList(root)).find((s) => s.hash === hash) : undefined;
    if (!stash) void vscode.window.showInformationMessage('This stash is gone. The list is refreshed.');
    if (!stash) await this.sendList();
    return stash;
  }

  private async sendList(): Promise<void> {
    const root = this.host.root();
    const stashes = root ? await this.host.git().stashList(root) : [];
    this.signature = stashes.map((s) => s.hash).join(' ');
    this.host.post({ type: 'stashes', stashes });
  }

  private async sendFiles(hash: string): Promise<void> {
    const root = this.host.root();
    if (!root) return;
    try {
      const stash = (await this.host.git().stashList(root)).find((s) => s.hash === hash);
      if (!stash) throw new Error('This stash is gone');
      const files = await this.host.git().stashFiles(root, stash);
      const toUri = (u: vscode.Uri) => this.host.panelUri(u);
      const withIcons = files.map((f) => ({ ...f, icon: this.host.icons.resolve(f.path, toUri) }));
      const folder = this.host.icons.folderIcons(toUri);
      this.host.post({
        type: 'stashFiles',
        hash,
        files: withIcons,
        folderIcon: folder.closed,
        folderOpenIcon: folder.open,
        iconCss: this.host.icons.css([...withIcons.map((f) => f.icon), folder.closed, folder.open], toUri),
      });
    } catch (e) {
      this.host.post({ type: 'stashFiles', hash, files: [], error: errorText(e), iconCss: '' });
    }
  }

  private async sendDiff(hash: string, relPath: string, requestId: number): Promise<void> {
    const root = this.host.root();
    if (!root) return;
    const git = this.host.git();
    const stash = (await git.stashList(root)).find((s) => s.hash === hash);
    if (!stash) return;
    const entry = (await git.stashFiles(root, stash)).find((f) => f.path === relPath);
    if (!entry) return;
    const [base, , untracked] = stash.parents;
    const origPath = entry.origPath ?? entry.path;
    const isNew = entry.kind === 'added' || entry.kind === 'unversioned';
    const load = (rev: string, p: string) => git.showFile(root, rev, p, MAX_DIFF_BYTES).then((b) => b ?? Buffer.alloc(0));
    const msg = await makeDiff({
      requestId,
      path: relPath,
      origLabel: isNew ? 'New file' : `${base.slice(0, 8)}  ${origPath}`,
      modLabel: entry.kind === 'deleted' ? 'Deleted' : `${stash.ref}  ${entry.path}`,
    }, () => Promise.all([
      isNew ? Promise.resolve(Buffer.alloc(0)) : load(base, origPath),
      entry.kind === 'deleted' ? Promise.resolve(Buffer.alloc(0))
        : load(entry.kind === 'unversioned' && untracked ? untracked : stash.hash, entry.path),
    ]));
    this.host.post({ ...msg, pane: 'stash' });
  }

  // ------------------------------------------------------------ actions

  private async apply(stash: StashEntry, pop: boolean): Promise<void> {
    await runGitAction(this.host, pop ? 'Popping stash…' : 'Applying stash…',
      (root, git) => git.stashApply(root, stash.ref, pop), pop ? `Popped ${stash.ref}` : `Applied ${stash.ref}`);
    await this.checkChanged();
  }

  private async drop(stash: StashEntry): Promise<void> {
    const answer = await vscode.window.showWarningMessage(
      `Drop ${stash.ref}?`,
      { modal: true, detail: `${stash.message}\n\nThe stashed changes will be lost.` },
      'Drop',
    );
    if (answer !== 'Drop') return;
    await runGitAction(this.host, 'Dropping stash…', (root, git) => git.stashDrop(root, stash.ref), `Dropped ${stash.ref}`);
    await this.checkChanged();
  }

  private async clear(): Promise<void> {
    const root = this.host.root();
    if (!root) return;
    const count = (await this.host.git().stashList(root)).length;
    if (!count) return;
    const answer = await vscode.window.showWarningMessage(
      `Clear all ${count} stash${count === 1 ? '' : 'es'}?`,
      { modal: true, detail: 'All stashed changes will be lost.' },
      'Clear',
    );
    if (answer !== 'Clear') return;
    await runGitAction(this.host, 'Clearing stashes…', (r, git) => git.stashClear(r), 'Stashes cleared');
    await this.checkChanged();
  }

  /** Unstash as Branch…: a new branch at the stash's commit, with the stash applied and dropped. */
  private async branch(stash: StashEntry): Promise<void> {
    const root = this.host.root();
    if (!root) return;
    const git = this.host.git();
    const existing = new Set((await git.refs(root)).local.map((b) => b.name));
    const name = await vscode.window.showInputBox({
      title: `Unstash ${stash.ref} as a New Branch`,
      prompt: 'The branch starts at the commit the changes were stashed on.',
      validateInput: async (v) => {
        const n = v.trim();
        if (!n) return undefined;
        if (existing.has(n)) return `Branch ${n} already exists`;
        return (await git.isValidBranchName(root, n)) ? undefined : 'Not a valid branch name';
      },
    });
    const branch = name?.trim();
    if (!branch) return;
    await runGitAction(this.host, 'Unstashing…', (r, g) => g.stashBranch(r, branch, stash.ref), `Unstashed ${stash.ref} to ${branch}`);
    await this.checkChanged();
  }

  private async showDiff(stash: StashEntry, selected?: string): Promise<void> {
    const root = this.host.root();
    if (!root) return;
    const files = await this.host.git().stashFiles(root, stash);
    if (!files.length) {
      void vscode.window.showInformationMessage('This stash has no changes.');
      return;
    }
    await this.host.showDiff({
      hash: stash.hash,
      parent: stash.parents[0],
      untrackedRev: stash.parents[2],
      title: `${stash.ref}  ${stash.message}`,
      files,
      selected: selected ?? files[0].path,
    });
  }
}
