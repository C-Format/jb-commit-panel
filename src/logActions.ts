// Branch and commit actions of the Log (context menus and the Log toolbar), like JetBrains: checkout,
// new branch, merge, update, push, rename, delete; cherry-pick, checkout revision, reset, revert,
// undo commit, new tag, create patch. Whatever changes the repository in a way that is hard to undo
// asks first. Network operations go through VS Code's git extension so its sign-in works.
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Git } from './git';
import type { Repository } from './gitApi';
import { errorText } from './util';

export type BranchKind = 'head' | 'local' | 'remote';

/** A row of the Branches pane (from its `data-vscode-context`). */
export interface BranchTarget {
  ref?: string;
  branchKind?: BranchKind;
  current?: boolean;
}

/** A commit row of the Log (from its `data-vscode-context`). */
export interface CommitTarget {
  hash?: string;
  head?: boolean;
  merge?: boolean;
}

export interface ActionsHost {
  git(): Git;
  root(): string | undefined;
  /** The repository in VS Code's git extension, for fetch / pull / push with its credentials. */
  repo(): Repository | undefined;
  refresh(): Promise<void>;
  /** Undo Commit puts the message back into the commit message field. */
  setDraftMessage(message: string): Promise<void>;
  /** Shows the Local Changes tab (conflicts to resolve). */
  showLocalChanges(): Promise<void>;
}

const RESET_MODES = [
  { mode: 'soft', label: 'Soft', detail: "Files won't change, differences will be staged for commit." },
  { mode: 'mixed', label: 'Mixed', detail: "Files won't change, differences won't be staged." },
  {
    mode: 'hard', label: 'Hard',
    detail: 'Files will be reverted to the state of the selected commit. Any local changes will be lost.',
  },
  {
    mode: 'keep', label: 'Keep',
    detail: 'Files will be reverted to the state of the selected commit, but local changes will be kept intact.',
  },
] as const;

export class LogActions {
  constructor(private readonly host: ActionsHost) {}

  // ------------------------------------------------------------ branches

  async checkout(t: BranchTarget): Promise<void> {
    const ref = t.ref;
    if (!ref || t.current) return;
    if (t.branchKind !== 'remote') {
      await this.run(`Checking out ${ref}…`, (root, git) => git.checkout(root, ref), `Checked out ${ref}`);
      return;
    }
    // A remote branch: check out the local branch of the same name, or create one that tracks it.
    const local = ref.slice(ref.indexOf('/') + 1);
    const root = this.host.root();
    if (!root) return;
    const exists = (await this.host.git().refs(root)).local.some((b) => b.name === local);
    if (exists) await this.run(`Checking out ${local}…`, (r, git) => git.checkout(r, local), `Checked out ${local}`);
    else await this.run(`Checking out ${ref}…`, (r, git) => git.checkoutTracking(r, ref, local), `Checked out ${local} tracking ${ref}`);
  }

  /** New branch from a branch, HEAD or a commit; checked out, like the JetBrains default. */
  async newBranch(start: string, startLabel = start): Promise<void> {
    const root = this.host.root();
    if (!root) return;
    const git = this.host.git();
    const existing = new Set((await git.refs(root)).local.map((b) => b.name));
    const name = await vscode.window.showInputBox({
      title: `Create New Branch from ${startLabel}`,
      prompt: 'New branch name (it will be checked out)',
      validateInput: async (v) => {
        const n = v.trim();
        if (!n) return undefined;
        if (existing.has(n)) return `Branch ${n} already exists`;
        return (await git.isValidBranchName(root, n)) ? undefined : 'Not a valid branch name';
      },
    });
    const branch = name?.trim();
    if (!branch) return;
    await this.run(`Creating ${branch}…`, (r, g) => g.createBranch(r, branch, start, true), `Created and checked out ${branch}`);
  }

  async merge(t: BranchTarget): Promise<void> {
    const ref = t.ref;
    if (!ref || t.current || t.branchKind === 'head') return;
    await this.run(`Merging ${ref}…`, (root, git) => git.merge(root, ref), `Merged ${ref}`);
  }

  /**
   * JetBrains Update: the current branch pulls, another local branch fast-forwards to its upstream,
   * a remote branch is fetched.
   */
  async update(t: BranchTarget): Promise<void> {
    const root = this.host.root();
    if (!root) return;
    const git = this.host.git();
    if (t.branchKind === 'remote' && t.ref) {
      const ref = t.ref;
      const slash = ref.indexOf('/');
      const repo = this.host.repo();
      await this.run(`Fetching ${ref}…`, async (r, g) => {
        if (repo) await repo.fetch(ref.slice(0, slash), ref.slice(slash + 1));
        else await g.run(r, ['fetch', ref.slice(0, slash), ref.slice(slash + 1)]);
      }, `Fetched ${ref}`);
      return;
    }
    const current = (await git.refs(root)).head.branch;
    const branch = t.branchKind === 'head' ? current : t.ref;
    if (!branch) {
      void vscode.window.showInformationMessage('HEAD is detached: there is no branch to update.');
      return;
    }
    const upstream = (await git.text(root, ['rev-parse', '--abbrev-ref', `${branch}@{upstream}`]).catch(() => '')).trim();
    if (!upstream) {
      void vscode.window.showInformationMessage(`${branch} has no upstream branch to update from.`);
      return;
    }
    const repo = this.host.repo();
    if (branch === current) {
      await this.run(`Updating ${branch}…`, async (r, g) => {
        if (repo) await repo.pull();
        else await g.run(r, ['pull']);
      }, `Updated ${branch}`);
      return;
    }
    const slash = upstream.indexOf('/');
    const [remote, remoteBranch] = [upstream.slice(0, slash), upstream.slice(slash + 1)];
    await this.run(`Updating ${branch}…`, async (r, g) => {
      if (repo) await repo.fetch(remote, `${remoteBranch}:${branch}`);
      else await g.run(r, ['fetch', remote, `${remoteBranch}:${branch}`]);
    }, `Updated ${branch}`);
  }

  async push(t: BranchTarget): Promise<void> {
    const root = this.host.root();
    if (!root) return;
    const git = this.host.git();
    const branch = t.branchKind === 'head' ? (await git.refs(root)).head.branch : t.ref;
    if (!branch) {
      void vscode.window.showInformationMessage('HEAD is detached: there is no branch to push.');
      return;
    }
    const repo = this.host.repo();
    const ahead = await git.aheadOfUpstream(root, branch);
    let remote: string | undefined;
    if (ahead === null) {
      const remotes = repo?.state.remotes.map((r) => r.name)
        ?? (await git.text(root, ['remote']).catch(() => '')).split('\n').filter(Boolean);
      remote = remotes.includes('origin') ? 'origin' : remotes[0];
      if (!remote) {
        void vscode.window.showErrorMessage('No remote to push to. Add one with "git remote add".');
        return;
      }
    } else if (ahead === 0) {
      void vscode.window.showInformationMessage(`Nothing to push: ${branch} is up to date with its upstream.`);
      return;
    }
    const question = ahead === null
      ? `Push ${branch} to ${remote} as a new branch?`
      : `Push ${ahead} commit${ahead === 1 ? '' : 's'} from ${branch}?`;
    if (await vscode.window.showInformationMessage(question, { modal: true }, 'Push') !== 'Push') return;
    await this.run(`Pushing ${branch}…`, async (r, g) => {
      const upstreamRemote = remote ?? (await g.text(r, ['config', `branch.${branch}.remote`])).trim();
      if (repo) await repo.push(upstreamRemote, branch, ahead === null);
      else await g.run(r, ['push', ...(ahead === null ? ['--set-upstream'] : []), upstreamRemote, branch]);
    }, `Pushed ${branch}`);
  }

  async rename(t: BranchTarget): Promise<void> {
    const old = t.ref;
    const root = this.host.root();
    if (!old || t.branchKind !== 'local' || !root) return;
    const git = this.host.git();
    const existing = new Set((await git.refs(root)).local.map((b) => b.name));
    const name = await vscode.window.showInputBox({
      title: `Rename Branch ${old}`,
      value: old,
      validateInput: async (v) => {
        const n = v.trim();
        if (!n || n === old) return undefined;
        if (existing.has(n)) return `Branch ${n} already exists`;
        return (await git.isValidBranchName(root, n)) ? undefined : 'Not a valid branch name';
      },
    });
    const to = name?.trim();
    if (!to || to === old) return;
    await this.run(`Renaming ${old}…`, (r, g) => g.renameBranch(r, old, to), `Renamed ${old} to ${to}`);
  }

  async delete(t: BranchTarget): Promise<void> {
    const ref = t.ref;
    if (!ref || t.branchKind === 'head') return;
    if (t.current) {
      void vscode.window.showInformationMessage(`${ref} is the current branch: check out another one before deleting it.`);
      return;
    }
    if (t.branchKind === 'remote') {
      const slash = ref.indexOf('/');
      const [remote, branch] = [ref.slice(0, slash), ref.slice(slash + 1)];
      const answer = await vscode.window.showWarningMessage(
        `Delete remote branch ${ref}?`,
        { modal: true, detail: `The branch ${branch} will be deleted on ${remote} for everyone.` },
        'Delete',
      );
      if (answer !== 'Delete') return;
      await this.run(`Deleting ${ref}…`, (r, g) => g.run(r, ['push', remote, '--delete', branch]).then(() => {}), `Deleted ${ref}`);
      return;
    }
    if (await vscode.window.showWarningMessage(`Delete branch ${ref}?`, { modal: true }, 'Delete') !== 'Delete') return;
    const root = this.host.root();
    if (!root) return;
    try {
      await this.host.git().deleteBranch(root, ref, false);
      vscode.window.setStatusBarMessage(`$(check) Deleted ${ref}`, 4000);
    } catch (e) {
      if (!/not fully merged/i.test(errorText(e))) {
        void vscode.window.showErrorMessage(errorText(e));
        return;
      }
      const force = await vscode.window.showWarningMessage(
        `${ref} is not fully merged.`,
        { modal: true, detail: 'Its commits that are in no other branch will be lost. Delete it anyway?' },
        'Delete Anyway',
      );
      if (force === 'Delete Anyway') {
        await this.run(`Deleting ${ref}…`, (r, g) => g.deleteBranch(r, ref, true), `Deleted ${ref}`);
        return;
      }
    } finally {
      await this.host.refresh();
    }
  }

  async fetch(): Promise<void> {
    const repo = this.host.repo();
    await this.run('Fetching…', async (r, g) => {
      if (repo) await repo.fetch({ all: true, prune: true });
      else await g.run(r, ['fetch', '--all', '--prune']);
    }, 'Fetched');
  }

  // ------------------------------------------------------------ commits

  async cherryPick(c: CommitTarget): Promise<void> {
    const hash = c.hash;
    if (!hash) return;
    await this.run('Cherry-picking…', (r, g) => g.cherryPick(r, hash), `Cherry-picked ${hash.slice(0, 8)}`);
  }

  async checkoutRevision(c: CommitTarget): Promise<void> {
    const hash = c.hash;
    if (!hash) return;
    const answer = await vscode.window.showWarningMessage(
      `Checkout revision ${hash.slice(0, 8)}?`,
      { modal: true, detail: 'HEAD will be detached from any branch. New commits there belong to no branch until you create one.' },
      'Checkout',
    );
    if (answer !== 'Checkout') return;
    await this.run('Checking out…', (r, g) => g.checkoutDetached(r, hash), `Checked out ${hash.slice(0, 8)}`);
  }

  async reset(c: CommitTarget): Promise<void> {
    const hash = c.hash;
    const root = this.host.root();
    if (!hash || !root) return;
    const branch = (await this.host.git().refs(root)).head.branch ?? 'HEAD';
    const pick = await vscode.window.showQuickPick(
      RESET_MODES.map((m) => ({ ...m, picked: m.mode === 'mixed' })),
      { title: `Reset ${branch} to ${hash.slice(0, 8)}`, placeHolder: 'Reset mode' },
    );
    if (!pick) return;
    if (pick.mode === 'hard') {
      const sure = await vscode.window.showWarningMessage(
        `Hard reset ${branch} to ${hash.slice(0, 8)}?`,
        { modal: true, detail: 'All local changes and the commits after it on this branch will be lost.' },
        'Reset',
      );
      if (sure !== 'Reset') return;
    }
    await this.run('Resetting…', (r, g) => g.reset(r, hash, pick.mode), `Reset ${branch} to ${hash.slice(0, 8)}`);
  }

  async revert(c: CommitTarget): Promise<void> {
    const hash = c.hash;
    if (!hash) return;
    await this.run('Reverting…', (r, g) => g.revert(r, hash, !!c.merge), `Reverted ${hash.slice(0, 8)}`);
  }

  /** The last commit back into local changes, its message into the commit message (JetBrains Undo Commit). */
  async undoCommit(c: CommitTarget): Promise<void> {
    const hash = c.hash;
    const root = this.host.root();
    if (!hash || !root || !c.head) return;
    const git = this.host.git();
    const details = await git.commitDetails(root, hash);
    if (!details.parents.length) {
      void vscode.window.showInformationMessage('This is the first commit of the repository: there is nothing to undo it to.');
      return;
    }
    if (await git.isPushed(root, hash)) {
      const answer = await vscode.window.showWarningMessage(
        'This commit has already been pushed.',
        { modal: true, detail: 'Undoing it rewrites history others may already have. Undo anyway?' },
        'Undo Commit',
      );
      if (answer !== 'Undo Commit') return;
    }
    const ok = await this.run('Undoing commit…', (r, g) => g.reset(r, 'HEAD~1', 'soft'), 'Commit undone: its changes are back in Local Changes');
    if (ok) await this.host.setDraftMessage(details.message);
  }

  async newTag(c: CommitTarget): Promise<void> {
    const hash = c.hash;
    const root = this.host.root();
    if (!hash || !root) return;
    const git = this.host.git();
    const tags = new Set((await git.refs(root)).tags.map((t) => t.name));
    const name = await vscode.window.showInputBox({
      title: `New Tag on ${hash.slice(0, 8)}`,
      prompt: 'Tag name',
      validateInput: async (v) => {
        const n = v.trim();
        if (!n) return undefined;
        if (tags.has(n)) return `Tag ${n} already exists`;
        const ok = await git.run(root, ['check-ref-format', `refs/tags/${n}`]).then(() => true, () => false);
        return ok && !n.startsWith('-') ? undefined : 'Not a valid tag name';
      },
    });
    const tag = name?.trim();
    if (!tag) return;
    await this.run(`Tagging ${tag}…`, (r, g) => g.createTag(r, tag, hash), `Created tag ${tag}`);
  }

  async createPatch(c: CommitTarget): Promise<void> {
    const hash = c.hash;
    const root = this.host.root();
    if (!hash || !root) return;
    const target = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(path.join(root, `${hash.slice(0, 8)}.patch`)),
      filters: { Patch: ['patch', 'diff'] },
      title: 'Create Patch',
    });
    if (!target) return;
    try {
      await fs.writeFile(target.fsPath, await this.host.git().formatPatch(root, hash));
      vscode.window.setStatusBarMessage(`$(check) Saved ${path.basename(target.fsPath)}`, 4000);
    } catch (e) {
      void vscode.window.showErrorMessage(errorText(e));
    }
  }

  // ------------------------------------------------------------ running

  /** Runs a git operation with progress; conflicts point to Local Changes, other errors are shown. */
  private async run(title: string, fn: (root: string, git: Git) => Promise<void>, done: string): Promise<boolean> {
    const root = this.host.root();
    if (!root) return false;
    const git = this.host.git();
    try {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title }, () => fn(root, git));
      vscode.window.setStatusBarMessage(`$(check) ${done}`, 4000);
      return true;
    } catch (e) {
      const conflicts = await git.conflicts(root).catch(() => []);
      if (conflicts.length) {
        const answer = await vscode.window.showWarningMessage(
          `${title.replace(/…$/, '')} stopped: conflicts in ${conflicts.length} file${conflicts.length === 1 ? '' : 's'}. `
            + 'Resolve them in Local Changes (Merge Conflicts) and commit.',
          'Show Local Changes',
        );
        if (answer === 'Show Local Changes') await this.host.showLocalChanges();
      } else {
        void vscode.window.showErrorMessage(`${title.replace(/…$/, '')} failed: ${errorText(e)}`);
      }
      return false;
    } finally {
      await this.host.refresh();
    }
  }
}
