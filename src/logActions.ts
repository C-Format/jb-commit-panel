// Branch and commit actions of the Log (context menus and the Log toolbar), like JetBrains: checkout,
// new branch, merge, update, rename, delete; cherry-pick, checkout revision, reset, revert, undo
// commit, new tag, create patch (Push… is the Push Commits dialog, push.ts). Whatever changes the
// repository in a way that is hard to undo asks first. Network operations go through VS Code's git
// extension so its sign-in works.
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  autosquashSteps, filesWithConflictMarkers, squashSteps, type Git, type HistoryRange, type OperationState, type RebaseStep,
} from './git';
import type { Repository } from './gitApi';
import { squashMessage } from './shared/messages';
import { errorText, firstLine, saveDirtyUnder } from './util';

export type BranchKind = 'head' | 'local' | 'remote' | 'tag';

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
  /** The commit is a merge; with several selected, one of them is. */
  merge?: boolean;
  /** Several selected commits, in the order of the Log (newest first). */
  hashes?: string[];
}

/** The commits an action is for: the selected ones (newest first), or the one clicked. */
export function commitsOf(c: CommitTarget | undefined): string[] {
  if (c?.hashes?.length) return c.hashes;
  return c?.hash ? [c.hash] : [];
}

const short = (hash: string) => hash.slice(0, 8);

export interface ActionsHost {
  git(): Git;
  root(): string | undefined;
  /** The repository in VS Code's git extension, for fetch / pull / push with its credentials. */
  repo(): Repository | undefined;
  refresh(): Promise<void>;
  /** Undo Commit puts the message back into the commit message field. */
  setDraftMessage(message: string): Promise<void>;
  /** Shows the Local Changes tab. */
  showLocalChanges(): Promise<void>;
  /** The Conflicts dialog (Accept Yours / Theirs, Merge…); false when there are none to show. */
  resolveConflicts(): Promise<boolean>;
  /** The Edit Commit Message dialog (or Squash Commits): the new message, or undefined when cancelled. */
  editMessage(hint: string, message: string, title?: string): Promise<string | undefined>;
  /**
   * The Interactive Rebase dialog, starting from `plan` (oldest first; none: pick everything): the
   * todo (oldest first), or undefined when cancelled.
   */
  chooseRebase(title: string, range: HistoryRange, from: string, plan?: RebaseStep[]): Promise<RebaseStep[] | undefined>;
}

const OPERATION_NAMES: Record<OperationState['kind'], string> = {
  rebase: 'rebase', merge: 'merge', 'cherry-pick': 'cherry-pick', revert: 'revert',
};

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
    if (t.branchKind === 'tag') {
      await this.checkoutTag(ref);
      return;
    }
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

  /** Rebase Current Branch onto Selected (JetBrains: Rebase 'current' onto 'selected'). */
  async rebaseOnto(t: BranchTarget): Promise<void> {
    const ref = t.ref;
    if (!ref || t.current || t.branchKind === 'head') return;
    await this.run(`Rebasing onto ${ref}…`, (root, git) => git.rebase(root, ref), `Rebased onto ${ref}`);
  }

  /** Checkout and Rebase onto Current: the selected branch is checked out and rebased onto the current one. */
  async checkoutAndRebase(t: BranchTarget): Promise<void> {
    const ref = t.ref;
    const root = this.host.root();
    if (!ref || !root || t.current || t.branchKind !== 'local') return;
    const current = (await this.host.git().refs(root)).head.branch;
    if (!current) {
      void vscode.window.showInformationMessage('HEAD is detached: there is no current branch to rebase onto.');
      return;
    }
    await this.run(`Rebasing ${ref} onto ${current}…`, (r, g) => g.rebase(r, current, ref), `Checked out ${ref} and rebased it onto ${current}`);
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
    if (t.branchKind === 'tag') {
      await this.deleteTag(ref);
      return;
    }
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

  /** Cherry-Pick: several commits go oldest first, like JetBrains; a conflict stops at that commit. */
  async cherryPick(c: CommitTarget): Promise<void> {
    const hashes = commitsOf(c);
    if (!hashes.length) return;
    const n = hashes.length;
    await this.run('Cherry-picking…', (r, g) => g.cherryPick(r, [...hashes].reverse(), !!c.merge),
      n === 1 ? `Cherry-picked ${short(hashes[0])}` : `Cherry-picked ${n} commits`);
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

  /** Revert Commit(s): several commits are reverted newest first, each by its own commit. */
  async revert(c: CommitTarget): Promise<void> {
    const hashes = commitsOf(c);
    if (!hashes.length) return;
    const n = hashes.length;
    await this.run('Reverting…', (r, g) => g.revert(r, hashes, !!c.merge),
      n === 1 ? `Reverted ${short(hashes[0])}` : `Reverted ${n} commits`);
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

  /** Checkout Tag or Revision… (the branches popup): HEAD detached at it, as JetBrains does without asking. */
  async checkoutDetachedRef(ref: string): Promise<void> {
    await this.run(`Checking out ${ref}…`, (r, g) => g.checkoutDetached(r, ref), `Checked out ${ref}`);
  }

  // ------------------------------------------------------------ tags (the Tags of the Branches pane)

  /** Checkout of a tag: its commit, HEAD detached (asked first, as Checkout Revision). */
  async checkoutTag(name: string): Promise<void> {
    const answer = await vscode.window.showWarningMessage(
      `Checkout tag ${name}?`,
      { modal: true, detail: 'HEAD will be detached from any branch. New commits there belong to no branch until you create one.' },
      'Checkout',
    );
    if (answer !== 'Checkout') return;
    await this.run(`Checking out ${name}…`, (r, g) => g.checkoutDetached(r, `refs/tags/${name}`), `Checked out tag ${name}`);
  }

  /** Push Tag…: the tag to a remote (picked when there are several), with VS Code's sign-in. */
  async pushTag(name: string): Promise<void> {
    const remote = await this.pickRemote(`Push Tag ${name} to`);
    if (!remote) return;
    const repo = this.host.repo();
    const spec = `refs/tags/${name}:refs/tags/${name}`;
    await this.run(`Pushing tag ${name}…`, async (r, g) => {
      if (repo) await repo.push(remote, spec);
      else await g.run(r, ['push', remote, spec]);
    }, `Pushed tag ${name} to ${remote}`);
  }

  /**
   * Delete Tag: here, after asking; then, like JetBrains, an offer to restore it or to delete it on a
   * remote too (a remote keeps its tags until told).
   */
  async deleteTag(name: string): Promise<void> {
    const root = this.host.root();
    if (!root) return;
    if (await vscode.window.showWarningMessage(`Delete tag ${name}?`, { modal: true }, 'Delete') !== 'Delete') return;
    const git = this.host.git();
    let target: string;
    try {
      target = await git.deleteTag(root, name);
    } catch (e) {
      void vscode.window.showErrorMessage(`Delete tag failed: ${errorText(e)}`);
      return;
    } finally {
      await this.host.refresh();
    }
    const remotes = await git.remotes(root);
    const choice = await vscode.window.showInformationMessage(`Deleted tag ${name}`, 'Restore', ...(remotes.length ? ['Delete on Remote…'] : []));
    if (choice === 'Restore') {
      await this.run(`Restoring ${name}…`, (r, g) => g.restoreTag(r, name, target), `Restored tag ${name}`);
    } else if (choice === 'Delete on Remote…') {
      const remote = await this.pickRemote(`Delete Tag ${name} on`);
      if (!remote) return;
      const answer = await vscode.window.showWarningMessage(
        `Delete tag ${name} on ${remote}?`,
        { modal: true, detail: `The tag will be deleted on ${remote} for everyone.` },
        'Delete',
      );
      if (answer !== 'Delete') return;
      const repo = this.host.repo();
      await this.run(`Deleting tag ${name} on ${remote}…`, async (r, g) => {
        if (repo) await repo.push(remote, `:refs/tags/${name}`);
        else await g.run(r, ['push', remote, '--delete', `refs/tags/${name}`]);
      }, `Deleted tag ${name} on ${remote}`);
    }
  }

  /** The remote to push to: the only one, or the one picked; undefined without remotes or when cancelled. */
  private async pickRemote(title: string): Promise<string | undefined> {
    const root = this.host.root();
    if (!root) return undefined;
    const remotes = await this.host.git().remoteUrls(root);
    if (!remotes.length) {
      const answer = await vscode.window.showInformationMessage('There are no remotes in this repository.', 'Manage Remotes…');
      if (answer) await vscode.commands.executeCommand('jbCommitPanel.manageRemotes');
      return undefined;
    }
    if (remotes.length === 1) return remotes[0].name;
    const pick = await vscode.window.showQuickPick(remotes.map((r) => ({ label: r.name, description: r.url })), { title });
    return pick?.label;
  }

  /** Create Patch…: one file with the commits, oldest first (`git am` applies them in that order). */
  async createPatch(c: CommitTarget): Promise<void> {
    const hashes = commitsOf(c);
    const root = this.host.root();
    if (!hashes.length || !root) return;
    const name = hashes.length === 1 ? short(hashes[0]) : `${short(hashes[hashes.length - 1])}-${short(hashes[0])}`;
    const target = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(path.join(root, `${name}.patch`)),
      filters: { Patch: ['patch', 'diff'] },
      title: 'Create Patch',
    });
    if (!target) return;
    try {
      await fs.writeFile(target.fsPath, await this.host.git().formatPatch(root, [...hashes].reverse()));
      vscode.window.setStatusBarMessage(`$(check) Saved ${path.basename(target.fsPath)}`, 4000);
    } catch (e) {
      void vscode.window.showErrorMessage(errorText(e));
    }
  }

  // ------------------------------------------------------------ history edits

  /** Edit Commit Message… (F2): the last commit is amended, an older one reworded by a rebase. */
  async editMessage(c: CommitTarget): Promise<void> {
    const prepared = await this.prepareEdit(c, 'edit its message');
    if (!prepared) return;
    const { hash, range, gitDir, isHead } = prepared;
    // The last commit may be a merge: then the range has the merged commits too, the commit isn't first.
    const commit = range.commits.find((x) => x.hash === hash) ?? range.commits[0];
    const old = range.messages[hash] ?? commit.subject;
    if (range.pushed.includes(hash) && !(await confirmRewrite(1, 'Editing the message'))) return;
    const message = await this.host.editMessage(`${hash.slice(0, 8)}  ${commit.subject}`, old);
    if (message === undefined || !message.trim() || message.trim() === old.trim()) return;
    await this.run('Editing the commit message…', (root, git) => isHead
      ? git.rewordHead(root, message)
      : git.rewriteHistory(root, gitDir, range.base, range.commits.map((x) => ({ hash: x.hash, action: 'pick', message: x.hash === hash ? message : undefined }))),
    'Commit message changed');
  }

  /** Drop Commit: the commit and its changes leave the branch; the commits after it are rebased. */
  async dropCommit(c: CommitTarget): Promise<void> {
    const prepared = await this.prepareEdit(c, 'drop it');
    if (!prepared) return;
    const { hash, range, gitDir } = prepared;
    const after = range.commits.length - 1;
    const answer = await vscode.window.showWarningMessage(
      `Drop commit ${hash.slice(0, 8)}?`,
      {
        modal: true,
        detail: `"${range.commits[0].subject}" and its changes leave the branch history.`
          + (after ? ` The ${after} commit${after === 1 ? '' : 's'} after it ${after === 1 ? 'is' : 'are'} rebased.` : '')
          + (range.pushed.includes(hash) ? ' It has already been pushed: the branch will need a force push.' : ''),
      },
      'Drop',
    );
    if (answer !== 'Drop') return;
    await this.run('Dropping the commit…', (root, git) => git.rewriteHistory(root, gitDir, range.base,
      range.commits.map((x) => ({ hash: x.hash, action: x.hash === hash ? 'drop' : 'pick' }))), `Dropped ${hash.slice(0, 8)}`);
  }

  /**
   * Interactively Rebase from Here…: the dialog, then the rebase it asks for. fixup! / squash! commits
   * start in place with `autosquash` (Commit and Rebase… after Fixup…), or when `rebase.autoSquash`
   * is on, like git does.
   */
  async interactiveRebase(c: CommitTarget, opts: { autosquash?: boolean } = {}): Promise<void> {
    const prepared = await this.prepareEdit(c, 'rebase from it', true);
    if (!prepared) return;
    const { hash, range, gitDir } = prepared;
    const root = this.host.root();
    const autosquash = opts.autosquash ?? (!!root && await this.host.git().autosquashByDefault(root));
    const plan = autosquash ? autosquashSteps(range.commits) : undefined;
    const arranged = plan?.some((s, i) => s.action !== 'pick' || s.hash !== range.commits[i].hash);
    // After Commit and Rebase… the new fixup commit (the last one) is the one to look at.
    const from = opts.autosquash ? range.commits[range.commits.length - 1].hash : hash;
    const steps = await this.host.chooseRebase(`Interactive Rebase from ${hash.slice(0, 8)}`, range, from, arranged ? plan : undefined);
    if (!steps) return;
    const known = range.commits.map((x) => x.hash);
    if (steps.length !== known.length || !known.every((h) => steps.some((s) => s.hash === h))) {
      void vscode.window.showErrorMessage('The commits to rebase changed: open Interactive Rebase again.');
      return;
    }
    if (steps.every((s, i) => s.action === 'pick' && s.message === undefined && s.hash === known[i])) return; // nothing to do
    await this.run('Rebasing…', (root, git) => git.rewriteHistory(root, gitDir, range.base, steps), 'Interactive rebase finished');
  }

  /** Drop Commits (several selected): they and their changes leave the branch; the rest is rebased. */
  async dropCommits(c: CommitTarget): Promise<void> {
    const hashes = commitsOf(c);
    if (hashes.length < 2) return this.dropCommit(c);
    const prepared = await this.prepareMany(hashes, 'drop them');
    if (!prepared) return;
    const { range, gitDir, chosen } = prepared;
    const dropped = range.commits.filter((x) => chosen.has(x.hash));
    const kept = range.commits.length - dropped.length;
    const list = dropped.slice(-10).reverse().map((x) => `${short(x.hash)}  ${x.subject}`).join('\n')
      + (dropped.length > 10 ? `\n…and ${dropped.length - 10} more` : '');
    const answer = await vscode.window.showWarningMessage(
      `Drop ${dropped.length} commits?`,
      {
        modal: true,
        detail: `${list}\n\nThese commits and their changes leave the branch history.`
          + (kept ? ` The ${kept} other commit${kept === 1 ? '' : 's'} after the oldest of them ${kept === 1 ? 'is' : 'are'} rebased.` : '')
          + (range.pushed.length ? ' Some of them have already been pushed: the branch will need a force push.' : ''),
      },
      'Drop',
    );
    if (answer !== 'Drop') return;
    await this.run('Dropping commits…', (root, git) => git.rewriteHistory(root, gitDir, range.base,
      range.commits.map((x) => ({ hash: x.hash, action: chosen.has(x.hash) ? 'drop' : 'pick' }))), `Dropped ${dropped.length} commits`);
  }

  /**
   * Squash Commits… (several selected): one commit with a message from the dialog, at the place of the
   * oldest of them, like JetBrains; commits between them stay, after it.
   */
  async squashCommits(c: CommitTarget): Promise<void> {
    const hashes = commitsOf(c);
    if (hashes.length < 2) return;
    const prepared = await this.prepareMany(hashes, 'squash them');
    if (!prepared) return;
    const { range, gitDir, chosen } = prepared;
    const squashed = range.commits.filter((x) => chosen.has(x.hash)); // oldest first
    if (range.pushed.length && !(await confirmRewrite(range.pushed.length, 'Squashing'))) return;
    const hint = `${squashed.length} commits: ${squashed.slice(0, 6).map((x) => short(x.hash)).join(', ')}${squashed.length > 6 ? ', …' : ''}`;
    const combined = squashMessage(squashed.map((x) => range.messages[x.hash] ?? x.subject));
    const message = await this.host.editMessage(hint, combined, 'Squash Commits');
    if (message === undefined || !message.trim()) return;
    const steps = squashSteps(range.commits.map((x) => x.hash), chosen, message);
    await this.run('Squashing commits…', (root, git) => git.rewriteHistory(root, gitDir, range.base, steps), `Squashed ${squashed.length} commits`);
  }

  /**
   * What a history edit from a commit needs, or undefined after telling why it can't be done: no
   * operation in progress, the commit in the current branch, and no merges to flatten (a new message
   * for the last commit is an amend, so merges don't matter there).
   */
  private async prepareEdit(c: CommitTarget, what: string, wholeRange = false): Promise<
    { hash: string; range: HistoryRange; gitDir: string; isHead: boolean } | undefined
  > {
    const hash = c.hash;
    const root = this.host.root();
    if (!hash || !root) return undefined;
    const git = this.host.git();
    const gitDir = await this.idleGitDir(root);
    if (!gitDir) return undefined;
    const range = await git.historyFrom(root, hash);
    if (!range) {
      void vscode.window.showInformationMessage(`${hash.slice(0, 8)} is not in the current branch: check out its branch to ${what}.`);
      return undefined;
    }
    const isHead = (await git.text(root, ['rev-parse', 'HEAD'])).trim() === hash;
    if (range.hasMerges && (wholeRange || !isHead)) {
      void vscode.window.showInformationMessage(`Can't ${what}: there are merge commits from it up to HEAD, and a rebase would flatten them.`);
      return undefined;
    }
    return { hash, range, gitDir, isHead };
  }

  /**
   * Like prepareEdit, for several commits (newest first, as the Log lists them): all of them in the
   * current branch and no merges from the oldest of them up to HEAD.
   */
  private async prepareMany(hashes: string[], what: string): Promise<
    { range: HistoryRange; gitDir: string; chosen: Set<string> } | undefined
  > {
    const root = this.host.root();
    if (!root) return undefined;
    const gitDir = await this.idleGitDir(root);
    if (!gitDir) return undefined;
    // Without merges the history up to HEAD is a line, and the Log lists it newest first.
    const git = this.host.git();
    const range = await git.historyFrom(root, hashes[hashes.length - 1]);
    const chosen = new Set(hashes);
    const inRange = range ? range.commits.filter((x) => chosen.has(x.hash)).length : 0;
    const merges = `Can't ${what}: there are merge commits among them or after them up to HEAD, and a rebase would flatten them.`;
    if (!range || inRange !== chosen.size) {
      // Commits of the selection that HEAD doesn't have: none means the history isn't a line.
      const outside = Number((await git.text(root, ['rev-list', '--count', ...hashes, '--not', 'HEAD', '--']).catch(() => '1')).trim());
      void vscode.window.showInformationMessage(outside === 0 ? merges
        : `Not all of the selected commits are in the current branch: check out their branch to ${what}.`);
      return undefined;
    }
    if (range.hasMerges) {
      void vscode.window.showInformationMessage(merges);
      return undefined;
    }
    return { range, gitDir, chosen };
  }

  /** The repository's git directory, or undefined after saying that an operation has to be finished first. */
  private async idleGitDir(root: string): Promise<string | undefined> {
    const git = this.host.git();
    const gitDir = await git.gitDir(root);
    const op = await git.operationState(root, gitDir);
    if (op) {
      void vscode.window.showInformationMessage(`Finish or abort the ${OPERATION_NAMES[op.kind]} first: see the bar above Local Changes.`);
      return undefined;
    }
    return gitDir;
  }

  // ------------------------------------------------------------ stopped operations

  /** Continue a stopped rebase, cherry-pick or revert: resolved conflicts are marked resolved (git add) first. */
  async continueOperation(): Promise<void> {
    const found = await this.operation('continue');
    if (!found) return;
    const { root, op } = found;
    if (op.kind === 'merge') {
      void vscode.window.showInformationMessage('A merge is finished by a commit: resolve the conflicts and commit.');
      return;
    }
    const git = this.host.git();
    const conflicts = await git.conflicts(root);
    if (conflicts.length) {
      const marked = await filesWithConflictMarkers(root, conflicts);
      if (marked.length) {
        const answer = await vscode.window.showWarningMessage(
          `${marked.length === 1 ? marked[0] : `${marked.length} files`} still contain${marked.length === 1 ? 's' : ''} conflict markers.`,
          { modal: true, detail: marked.slice(0, 15).join('\n') },
          'Continue Anyway',
        );
        if (answer !== 'Continue Anyway') return;
      }
      await git.add(root, conflicts);
    }
    // Stopped to edit a commit: the changes of tracked files go into it (git does that with staged ones and
    // refuses unstaged ones), after asking. Once the commit was amended or undone they are the user's to commit.
    if (op.kind === 'rebase' && op.edit?.current && !conflicts.length) {
      await saveDirtyUnder(root);
      const changed = (await git.text(root, ['--no-optional-locks', 'diff', '--name-only', '-z', 'HEAD']).catch(() => ''))
        .split('\0').filter(Boolean);
      if (changed.length) {
        const answer = await vscode.window.showInformationMessage(
          `Amend the local changes into ${op.edit.hash.slice(0, 8)} ${op.edit.subject} and continue the rebase?`,
          {
            modal: true,
            detail: `${changed.slice(0, 15).join('\n')}${changed.length > 15 ? `\n…and ${changed.length - 15} more` : ''}`
              + '\n\nUnversioned files stay as they are.',
          },
          'Amend and Continue',
        );
        if (answer !== 'Amend and Continue') return;
        await git.run(root, ['add', '-u']);
      }
    }
    const kind = op.kind;
    await this.run(`Continuing the ${OPERATION_NAMES[kind]}…`, (r, g) => g.continueOperation(r, kind), `Continued the ${OPERATION_NAMES[kind]}`);
  }

  /** Skip Commit: the rebase leaves out the commit it stopped at. */
  async skipCommit(): Promise<void> {
    const found = await this.operation('skip a commit of');
    if (!found) return;
    if (found.op.kind !== 'rebase') {
      void vscode.window.showInformationMessage('Only a rebase can skip a commit.');
      return;
    }
    await this.run('Skipping the commit…', (r, g) => g.skipRebaseCommit(r), 'Skipped the commit');
  }

  async abortOperation(): Promise<void> {
    const found = await this.operation('abort');
    if (!found) return;
    const kind = found.op.kind;
    const name = OPERATION_NAMES[kind];
    const answer = await vscode.window.showWarningMessage(
      `Abort the ${name}?`,
      { modal: true, detail: kind === 'rebase' ? 'The branch goes back to where it was before the rebase.' : `Everything goes back to where it was before the ${name}.` },
      `Abort ${name[0].toUpperCase()}${name.slice(1)}`,
    );
    if (!answer) return;
    await this.run(`Aborting the ${name}…`, (r, g) => g.abortOperation(r, kind), `Aborted the ${name}`);
  }

  private async operation(what: string): Promise<{ root: string; op: OperationState } | undefined> {
    const root = this.host.root();
    if (!root) return undefined;
    const git = this.host.git();
    const op = await git.operationState(root, await git.gitDir(root));
    if (!op) {
      void vscode.window.showInformationMessage(`There is no rebase, merge, cherry-pick or revert to ${what}.`);
      await this.host.refresh();
      return undefined;
    }
    return { root, op };
  }

  private run(title: string, fn: (root: string, git: Git) => Promise<void>, done: string): Promise<boolean> {
    return runGitAction(this.host, title, fn, done);
  }
}

/** Rewriting pushed commits needs a force push later: ask first. */
async function confirmRewrite(pushed: number, doing: string): Promise<boolean> {
  const answer = await vscode.window.showWarningMessage(
    pushed === 1 ? 'This commit has already been pushed.' : `${pushed} of these commits have already been pushed.`,
    { modal: true, detail: `${doing} rewrites history others may already have: the branch will need a force push.` },
    'Continue',
  );
  return answer === 'Continue';
}

/**
 * Runs a git operation with progress in the status bar. Conflicts open the Conflicts dialog, as in
 * JetBrains; a rebase that stopped otherwise says how to go on; other errors show git's text. The
 * changes list refreshes either way.
 */
export async function runGitAction(
  host: Pick<ActionsHost, 'git' | 'root' | 'refresh' | 'showLocalChanges' | 'resolveConflicts'>,
  title: string,
  fn: (root: string, git: Git) => Promise<void>,
  done: string,
): Promise<boolean> {
  const root = host.root();
  if (!root) return false;
  const git = host.git();
  const what = title.replace(/…$/, '');
  /** Stopped on conflicts: what to say if the Conflicts dialog can't show them. */
  let conflicted: string | undefined;
  /** A rebase that stopped at an "edit" step (its command ends without an error). */
  let editing: OperationState['edit'];
  try {
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title }, () => fn(root, git));
    const op = await git.gitDir(root).then((d) => git.operationState(root, d)).catch(() => null);
    if (op?.kind === 'rebase' && op.edit) editing = op.edit;
    else vscode.window.setStatusBarMessage(`$(check) ${done}`, 4000);
    return true;
  } catch (e) {
    const conflicts = await git.conflicts(root).catch(() => []);
    const op = await git.gitDir(root).then((d) => git.operationState(root, d)).catch(() => null);
    if (conflicts.length) {
      const files = `${conflicts.length} file${conflicts.length === 1 ? '' : 's'}`;
      conflicted = !op || op.kind === 'merge'
        ? `${what} stopped: conflicts in ${files}. Resolve them in Local Changes (Merge Conflicts) and commit.`
        : `${what} stopped: conflicts in ${files}. Resolve them in Local Changes, then Continue in the bar above the changes.`;
    } else if (op?.kind === 'rebase') {
      // Stopped without conflicts: a commit became empty, a message hook refused, …
      const answer = await vscode.window.showWarningMessage(
        `${what} stopped: ${firstLine(errorText(e))} Continue, skip the commit or abort in the bar above Local Changes.`, 'Show Local Changes');
      if (answer === 'Show Local Changes') await host.showLocalChanges();
    } else {
      void vscode.window.showErrorMessage(`${what} failed: ${errorText(e)}`);
    }
    return false;
  } finally {
    await host.refresh();
    // Like JetBrains: the Conflicts dialog right away. Only once the refresh after the operation is
    // done: a modal webview opened while VS Code is still busy with it sometimes ignores the mouse.
    if (conflicted && !(await host.resolveConflicts().catch(() => false))) {
      const answer = await vscode.window.showWarningMessage(conflicted, 'Show Local Changes');
      if (answer === 'Show Local Changes') await host.showLocalChanges();
    }
    // Like JetBrains' "Rebase Stopped for Editing": Local Changes, where the bar has Continue.
    if (editing) {
      await host.showLocalChanges();
      void vscode.window.showInformationMessage(`Rebase stopped to edit ${editing.hash.slice(0, 8)} ${editing.subject}. `
        + 'Change the files, then Continue in the bar above Local Changes: the changes go into this commit.');
    }
  }
}
