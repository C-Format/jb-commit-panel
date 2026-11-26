// Updating the current branch, like JetBrains: Update Project… (merge or rebase the upstream's new commits,
// the choice remembered), Pull… and Merge… with their options (--rebase, --ff-only, --no-ff, --squash,
// --no-commit, …), and Pull into the current branch from a remote branch of the branches popup. The network
// part (fetch) goes through VS Code's git extension for its sign-in; merge and rebase run locally, local
// changes stashed around them (--autostash), conflicts to the Conflicts dialog.
import * as vscode from 'vscode';
import type { Git } from './git';
import type { Repository } from './gitApi';
import { runGitAction } from './logActions';
import type { FormQuestion, FormValues } from './shared/protocol';
import type { AnswerCheck } from './historyDialogs';

export interface UpdatesHost {
  git(): Git;
  root(): string | undefined;
  repo(): Repository | undefined;
  refresh(): Promise<void>;
  showLocalChanges(): Promise<void>;
  resolveConflicts(): Promise<boolean>;
  /** A form dialog; `check` can refuse an answer (the form stays open with the reason). */
  askForm(title: string, q: FormQuestion, check?: AnswerCheck<FormValues>): Promise<FormValues | undefined>;
  /** The workspace's memory: the update method and the options of Pull… and Merge…, per project like JetBrains. */
  readonly state: vscode.Memento;
  /** Favorite branches first in the Merge… list. */
  favorites(): Promise<string[]>;
}

const UPDATE_KEY = 'jbCommitPanel.updateMethod';
const PULL_KEY = 'jbCommitPanel.pullOptions';
const MERGE_KEY = 'jbCommitPanel.mergeOptions';

type Mode = 'merge' | 'rebase';

/** git merge options as JetBrains shows them, and which don't go together. */
const MERGE_OPTIONS = {
  ffOnly: { flag: '--ff-only', label: 'Fast-forward only (--ff-only)', conflicts: ['rebase', 'noFf', 'squash'] },
  noFf: { flag: '--no-ff', label: 'Create a merge commit even if a fast-forward is possible (--no-ff)', conflicts: ['rebase', 'ffOnly', 'squash'] },
  squash: { flag: '--squash', label: 'Create a single commit instead of doing a merge (--squash)', conflicts: ['rebase', 'ffOnly', 'noFf'] },
  noCommit: { flag: '--no-commit', label: 'Do not commit the merge (--no-commit)', conflicts: ['rebase'] },
} as const;
type MergeOption = keyof typeof MERGE_OPTIONS;

const short = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export class UpdateActions {
  constructor(private readonly host: UpdatesHost) {}

  /** Update Project…: the current branch takes the new commits of its upstream, by merge or rebase (asked, remembered). */
  async updateProject(): Promise<void> {
    const ctx = await this.current();
    if (!ctx) return;
    const { root, branch } = ctx;
    const git = this.host.git();
    const upstream = (await git.text(root, ['rev-parse', '--abbrev-ref', `${branch}@{upstream}`]).catch(() => '')).trim();
    if (!upstream) {
      const answer = await vscode.window.showInformationMessage(`${branch} has no upstream branch to update from.`, 'Pull…', 'Push…');
      if (answer === 'Pull…') await this.pull();
      else if (answer === 'Push…') await vscode.commands.executeCommand('jbCommitPanel.push');
      return;
    }
    const answer = await this.host.askForm('Update Project', {
      hint: `${branch} ← ${upstream}`,
      fields: [{
        kind: 'choice', id: 'mode', label: 'Update Type', value: await this.defaultMode(root),
        options: [
          { value: 'merge', label: 'Merge incoming changes into the current branch' },
          { value: 'rebase', label: 'Rebase the current branch on top of incoming changes' },
        ],
      }],
      ok: 'Update',
    });
    if (!answer) return;
    const mode: Mode = answer.mode === 'rebase' ? 'rebase' : 'merge';
    await this.host.state.update(UPDATE_KEY, mode);
    const slash = upstream.indexOf('/');
    await this.fetchAndApply(root, branch, upstream.slice(0, slash), upstream.slice(slash + 1), mode, []);
  }

  /** Pull…: from a remote branch into the current one, with git pull's options. */
  async pull(): Promise<void> {
    const ctx = await this.current();
    if (!ctx) return;
    const { root, branch } = ctx;
    const git = this.host.git();
    const refs = await git.refs(root);
    const remoteBranches = refs.remote.map((b) => b.name).sort();
    if (!remoteBranches.length) {
      const answer = await vscode.window.showInformationMessage('There are no remote branches to pull from.', 'Fetch', 'Manage Remotes…');
      if (answer === 'Fetch') await vscode.commands.executeCommand('jbCommitPanel.log.fetch');
      else if (answer === 'Manage Remotes…') await vscode.commands.executeCommand('jbCommitPanel.manageRemotes');
      return;
    }
    const upstream = refs.local.find((b) => b.name === branch)?.upstream;
    const from = upstream && remoteBranches.includes(upstream) ? upstream
      : remoteBranches.find((r) => r.slice(r.indexOf('/') + 1) === branch) ?? remoteBranches[0];
    const saved = this.host.state.get<Record<string, boolean>>(PULL_KEY) ?? {};
    const answer = await this.host.askForm(`Pull to ${branch}`, {
      fields: [
        { kind: 'select', id: 'from', label: 'Pull from:', value: from, options: remoteBranches.map((r) => ({ value: r, label: r })) },
        {
          kind: 'check', id: 'rebase', label: 'Rebase incoming changes on top of the current branch (--rebase)', checked: saved.rebase === true,
          conflicts: ['ffOnly', 'noFf', 'squash', 'noCommit'],
        },
        ...(Object.keys(MERGE_OPTIONS) as MergeOption[]).map((k) => ({
          kind: 'check' as const, id: k, label: MERGE_OPTIONS[k].label, checked: saved[k] === true, conflicts: [...MERGE_OPTIONS[k].conflicts],
        })),
      ],
      ok: 'Pull',
    });
    if (!answer) return;
    const options = Object.fromEntries(['rebase', ...Object.keys(MERGE_OPTIONS)].map((k) => [k, answer[k] === true]));
    await this.host.state.update(PULL_KEY, options);
    const ref = String(answer.from);
    const slash = ref.indexOf('/');
    const flags = (Object.keys(MERGE_OPTIONS) as MergeOption[]).filter((k) => options[k]).map((k) => MERGE_OPTIONS[k].flag);
    await this.fetchAndApply(root, branch, ref.slice(0, slash), ref.slice(slash + 1), options.rebase ? 'rebase' : 'merge', flags);
  }

  /** Pull into the current branch Using Merge / Using Rebase (a remote branch of the branches popup). */
  async pullFrom(remoteRef: string, mode: Mode): Promise<void> {
    const ctx = await this.current();
    if (!ctx) return;
    const slash = remoteRef.indexOf('/');
    await this.fetchAndApply(ctx.root, ctx.branch, remoteRef.slice(0, slash), remoteRef.slice(slash + 1), mode, []);
  }

  /** Merge…: a branch into the current one, with git merge's options and an optional message. */
  async merge(): Promise<void> {
    const root = this.host.root();
    if (!root) return;
    const git = this.host.git();
    const refs = await git.refs(root);
    const current = refs.head.branch;
    const favorites = new Set(await this.host.favorites());
    const byFavorite = (a: string, b: string) => Number(favorites.has(b)) - Number(favorites.has(a)) || a.localeCompare(b);
    const branches = [
      ...refs.local.map((b) => b.name).filter((n) => n !== current).sort(byFavorite),
      ...refs.remote.map((b) => b.name).sort(byFavorite),
    ];
    if (!branches.length) {
      void vscode.window.showInformationMessage('There is no other branch to merge.');
      return;
    }
    const saved = this.host.state.get<Record<string, boolean>>(MERGE_KEY) ?? {};
    const answer = await this.host.askForm(`Merge into ${current ?? 'HEAD'}`, {
      fields: [
        { kind: 'select', id: 'branch', label: 'Merge:', value: branches[0], options: branches.map((b) => ({ value: b, label: b })) },
        ...(Object.keys(MERGE_OPTIONS) as MergeOption[]).map((k) => ({
          kind: 'check' as const, id: k, label: MERGE_OPTIONS[k].label, checked: saved[k] === true,
          conflicts: MERGE_OPTIONS[k].conflicts.filter((c) => c !== 'rebase'),
        })),
        { kind: 'check', id: 'unrelated', label: 'Allow merging unrelated histories (--allow-unrelated-histories)', checked: saved.unrelated === true },
        { kind: 'text', id: 'message', label: 'Commit message:', placeholder: 'The one git makes' },
      ],
      ok: 'Merge',
    });
    if (!answer) return;
    const options = Object.fromEntries([...Object.keys(MERGE_OPTIONS), 'unrelated'].map((k) => [k, answer[k] === true]));
    await this.host.state.update(MERGE_KEY, options);
    const branch = String(answer.branch);
    const message = String(answer.message ?? '').trim();
    const args = ['merge', ...(Object.keys(MERGE_OPTIONS) as MergeOption[]).filter((k) => options[k]).map((k) => MERGE_OPTIONS[k].flag)];
    if (options.unrelated) args.push('--allow-unrelated-histories');
    args.push(...(message ? ['-m', message] : ['--no-edit']), branch);
    const before = await this.head(root);
    const ok = await runGitAction(this.host, `Merging ${branch}…`, (r, g) => g.run(r, args).then(() => {}), `Merged ${branch}`);
    if (ok) await this.report(root, current ?? 'HEAD', before, options.squash || options.noCommit ? 'staged' : 'merged');
  }

  /** Fetches the remote branch (VS Code's sign-in), then merges or rebases it into the current branch. */
  private async fetchAndApply(root: string, branch: string, remote: string, remoteBranch: string, mode: Mode, flags: string[]): Promise<void> {
    const ref = `${remote}/${remoteBranch}`;
    const repo = this.host.repo();
    const before = await this.head(root);
    const ok = await runGitAction(this.host, `Updating ${branch}…`, async (r, g) => {
      if (repo) await repo.fetch({ remote, ref: remoteBranch });
      else await g.run(r, ['fetch', remote, remoteBranch]);
      if (mode === 'rebase') await g.run(r, ['rebase', '--autostash', `refs/remotes/${ref}`]);
      else await g.run(r, ['merge', '--autostash', ...flags, '--no-edit', `refs/remotes/${ref}`]);
    }, `Updated ${branch}`);
    if (ok) await this.report(root, branch, before, flags.includes('--squash') || flags.includes('--no-commit') ? 'staged' : 'merged');
  }

  /** What an update did, in the status bar: the commits it brought, or that there were none. */
  private async report(root: string, branch: string, before: string, how: 'merged' | 'staged'): Promise<void> {
    if (how === 'staged') {
      vscode.window.setStatusBarMessage(`$(check) The changes are in Local Changes: commit them to finish`, 6000);
      return;
    }
    const after = await this.head(root);
    if (!before || !after) return;
    const count = Number((await this.host.git().text(root, ['rev-list', '--count', `${before}..${after}`]).catch(() => '0')).trim()) || 0;
    vscode.window.setStatusBarMessage(count ? `$(check) ${branch} updated: ${short(count, 'commit')}` : `$(check) ${branch} is up to date`, 6000);
  }

  /** The current branch (an update needs one: not a detached HEAD). */
  private async current(): Promise<{ root: string; branch: string } | undefined> {
    const root = this.host.root();
    if (!root) return undefined;
    const branch = (await this.host.git().refs(root)).head.branch;
    if (!branch) {
      void vscode.window.showInformationMessage('HEAD is detached: there is no branch to update. Check out a branch first.');
      return undefined;
    }
    return { root, branch };
  }

  /** Update Project's method: the last one chosen, else git's pull.rebase. */
  private async defaultMode(root: string): Promise<Mode> {
    const saved = this.host.state.get<Mode>(UPDATE_KEY);
    if (saved === 'merge' || saved === 'rebase') return saved;
    const pullRebase = (await this.host.git().text(root, ['config', '--get', 'pull.rebase']).catch(() => '')).trim();
    return pullRebase && pullRebase !== 'false' ? 'rebase' : 'merge';
  }

  private head(root: string): Promise<string> {
    return this.host.git().text(root, ['rev-parse', '--verify', '--quiet', 'HEAD']).then((s) => s.trim(), () => '');
  }
}
