// Thin wrapper around the git CLI. No `vscode` import here, so it can be tested in plain Node.
import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { AUTOSQUASH_PREFIX } from './shared/messages';
import type {
  CommitDetails, FileEntry, FileKind, GroupId, HistoryCommit, LogCommit, OperationKind, OperationState, RebaseAction, RebaseStep, RefsInfo, StashEntry,
} from './shared/protocol';

export type { OperationKind, OperationState, RebaseAction, RebaseStep } from './shared/protocol';

export class GitError extends Error {
  constructor(message: string, readonly stderr: string, readonly exitCode: number | null) {
    super(message);
  }
}

export interface GitResult {
  stdout: Buffer;
  stderr: string;
}

export interface RunOptions {
  /** Standard input; a Buffer for bytes that aren't UTF-8 text (patches). */
  input?: string | Buffer;
  /** Kill the process and fail once stdout grows beyond this many bytes. */
  maxBytes?: number;
  /** Extra environment variables. */
  env?: Record<string, string>;
}

/** The commits a history edit touches: from a commit up to HEAD (see Git.historyFrom). */
export interface HistoryRange {
  /** Parent of the first commit; null when the first commit is the root. */
  base: string | null;
  /** Oldest first. */
  commits: LogCommit[];
  /** Full messages by hash. */
  messages: Record<string, string>;
  /** Hashes of the commits some remote-tracking branch already has. */
  pushed: string[];
  /** Merge commits in the range: an interactive rebase would flatten them, so it is refused. */
  hasMerges: boolean;
}

export class Git {
  constructor(readonly gitPath: string = 'git') {}

  run(cwd: string, args: string[], opts: RunOptions = {}): Promise<GitResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.gitPath, args, {
        cwd,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...opts.env },
      });
      const out: Buffer[] = [];
      let outLen = 0;
      let err = '';
      let tooBig = false;
      child.stdout.on('data', (b: Buffer) => {
        outLen += b.length;
        if (opts.maxBytes !== undefined && outLen > opts.maxBytes) {
          tooBig = true;
          child.kill();
          return;
        }
        out.push(b);
      });
      child.stderr.on('data', (b: Buffer) => (err += b.toString('utf8')));
      child.on('error', (e) => reject(new GitError(`Failed to run git: ${e.message}`, '', null)));
      child.on('close', (code) => {
        if (tooBig) return reject(new GitError('Output too large', '', code));
        if (code !== 0) {
          const msg = err.trim() || `git ${args.find((a) => !a.startsWith('-')) ?? ''} exited with code ${code}`;
          return reject(new GitError(msg, err, code));
        }
        resolve({ stdout: Buffer.concat(out), stderr: err });
      });
      child.stdin.on('error', () => { /* process may exit before reading stdin */ });
      child.stdin.end(opts.input ?? '');
    });
  }

  async text(cwd: string, args: string[], opts?: RunOptions): Promise<string> {
    return (await this.run(cwd, args, opts)).stdout.toString('utf8');
  }

  async topLevel(dir: string): Promise<string | undefined> {
    try {
      return (await this.text(dir, ['rev-parse', '--show-toplevel'])).trim() || undefined;
    } catch {
      return undefined;
    }
  }

  async gitDir(root: string): Promise<string> {
    const dir = (await this.text(root, ['rev-parse', '--git-dir'])).trim();
    return path.resolve(root, dir);
  }

  /** Branch name (null when detached) and short HEAD hash (null before the first commit). */
  async head(root: string): Promise<{ branch: string | null; short: string | null }> {
    try {
      // %D lists ref names, e.g. "HEAD -> main, origin/main" (just "HEAD" when detached).
      const [short, refs] = (await this.text(root, ['log', '-1', '--format=%h%x00%D'])).trim().split('\0');
      const branch = /(?:^|, )HEAD -> ([^,]+)/.exec(refs ?? '')?.[1] ?? null;
      return { branch, short: short || null };
    } catch {
      // Unborn branch: no commits yet.
      try {
        const branch = (await this.text(root, ['symbolic-ref', '--short', '-q', 'HEAD'])).trim();
        return { branch: branch || null, short: null };
      } catch {
        return { branch: null, short: null };
      }
    }
  }

  async status(root: string): Promise<FileEntry[]> {
    const out = await this.text(root, [
      '--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all',
    ]);
    return parseStatus(out);
  }

  /** File content at HEAD, or null when HEAD or the path doesn't exist there. */
  showHead(root: string, relPath: string, maxBytes: number): Promise<Buffer | null> {
    return this.showFile(root, 'HEAD', relPath, maxBytes);
  }

  /**
   * What the working tree adds or changes in these files against HEAD (`git diff -U0`), by path as it is now.
   * Files with no lines of text added (binary, deleted, renamed only) aren't in the map. Null when there is
   * no HEAD yet, or git fails: then everything counts as new.
   */
  async changedLines(root: string, files: FileEntry[]): Promise<Map<string, ChangedLines> | null> {
    const map = new Map<string, ChangedLines>();
    // A rename is found only with both of its paths in the same call.
    const groups: string[][] = [];
    for (let i = 0; i < files.length; i += 300) {
      groups.push(files.slice(i, i + 300).flatMap((f) => (f.origPath ? [f.origPath, f.path] : [f.path])));
    }
    try {
      for (const paths of groups) {
        const out = await this.text(root, [
          '--literal-pathspecs', 'diff', '-U0', '--no-color', '--no-ext-diff', '--no-textconv', '-M',
          '--src-prefix=a/', '--dst-prefix=b/', 'HEAD', '--', ...paths,
        ], { maxBytes: 64 * 1024 * 1024 });
        for (const [p, lines] of parseZeroContextDiff(out)) map.set(p, lines);
      }
    } catch {
      return null;
    }
    return map;
  }

  /** File content at a revision, or null when the revision or the path doesn't exist there. */
  async showFile(root: string, rev: string, relPath: string, maxBytes: number): Promise<Buffer | null> {
    try {
      return (await this.run(root, ['cat-file', 'blob', `${rev}:${relPath}`], { maxBytes })).stdout;
    } catch (e) {
      if (e instanceof GitError && e.message === 'Output too large') throw e;
      return null;
    }
  }

  // ------------------------------------------------------------ log

  /**
   * One page of the log in topological order (children before parents, as the graph needs).
   * Without `ref` it is everything: local and remote branches, tags and HEAD.
   */
  async log(root: string, q: LogQuery): Promise<{ commits: LogCommit[]; hasMore: boolean }> {
    const args = ['log', '--no-color', `--format=${LOG_FORMAT}`, `--max-count=${q.count + 1}`];
    if (q.skip) args.push(`--skip=${q.skip}`);
    args.push(...logSelection(q));

    let commits: LogCommit[];
    try {
      commits = parseLog(await this.text(root, args));
    } catch (e) {
      if (await this.hasNoCommits(root)) return { commits: [], hasMore: false };
      throw e;
    }
    const hasMore = commits.length > q.count;
    if (hasMore) commits.length = q.count;

    // "Text or hash": a hash (prefix) finds that commit too, like in JetBrains.
    if (q.text && !q.skip && /^[0-9a-f]{4,40}$/i.test(q.text) && !commits.some((c) => c.hash.startsWith(q.text!.toLowerCase()))) {
      try {
        const byHash = parseLog(await this.text(root, ['log', '-1', '--no-color', `--format=${LOG_FORMAT}`, `${q.text}^{commit}`, '--']));
        commits.unshift(...byHash);
      } catch {
        /* not a revision */
      }
    }
    return { commits, hasMore };
  }

  /**
   * Where the commit is in the log of this query (from 0), −1 when the query leaves it out: the Log loads
   * up to it before showing it (a branch clicked in the Branches pane, Go To Hash/Branch/Tag).
   */
  async logIndex(root: string, q: Omit<LogQuery, 'skip' | 'count'>, hash: string): Promise<number> {
    const out = await this.text(root, ['log', '--no-color', '--format=%H', ...logSelection(q)]).catch(() => '');
    return out.split('\n').indexOf(hash);
  }

  private async hasNoCommits(root: string): Promise<boolean> {
    try {
      await this.run(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
      return false;
    } catch {
      return true;
    }
  }

  /** Branches and tags for the Branches pane and the ref labels. */
  async refs(root: string): Promise<RefsInfo> {
    const out = await this.text(root, [
      'for-each-ref', '--format=%(refname)%00%(objectname)%00%(*objectname)%00%(symref)%00%(upstream:short)%00%(upstream:track,nobracket)',
      'refs/heads', 'refs/remotes', 'refs/tags',
    ]);
    const info: RefsInfo = { head: { branch: null, hash: null }, local: [], remote: [], tags: [] };
    for (const line of out.split('\n')) {
      if (!line) continue;
      const [refname, hash, peeled, symref, upstream, track] = line.split('\0');
      if (symref) continue; // origin/HEAD
      if (refname.startsWith('refs/heads/')) {
        // "ahead 2, behind 1": the commits to push and to pull (JetBrains' ↑ and ↓ in the branches popup).
        const ahead = Number(/ahead (\d+)/.exec(track ?? '')?.[1] ?? 0);
        const behind = Number(/behind (\d+)/.exec(track ?? '')?.[1] ?? 0);
        info.local.push({
          name: refname.slice(11), hash, upstream: upstream || undefined, ...(ahead ? { ahead } : {}), ...(behind ? { behind } : {}),
        });
      } else if (refname.startsWith('refs/remotes/')) {
        info.remote.push({ name: refname.slice(13), hash });
      } else if (refname.startsWith('refs/tags/')) {
        info.tags.push({ name: refname.slice(10), hash: peeled || hash });
      }
    }
    try {
      info.head.hash = (await this.text(root, ['rev-parse', '--verify', '--quiet', 'HEAD'])).trim() || null;
    } catch {
      /* no commits yet */
    }
    try {
      info.head.branch = (await this.text(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).trim() || null;
    } catch {
      /* detached */
    }
    return info;
  }

  async commitDetails(root: string, hash: string): Promise<CommitDetails> {
    return parseDetails(await this.text(root, ['show', '-s', '--no-color', `--format=${DETAILS_FORMAT}`, hash, '--']));
  }

  /** Details of several commits with one git call, in the order of `hashes`. */
  async commitsDetails(root: string, hashes: string[]): Promise<CommitDetails[]> {
    const out = await this.text(root, ['log', '--no-walk=unsorted', '--no-color', `--format=%x1e${DETAILS_FORMAT}`, ...hashes, '--']);
    const byHash = new Map<string, CommitDetails>();
    for (const rec of out.split('\x1e')) {
      if (!rec.trim()) continue;
      const d = parseDetails(rec);
      byHash.set(d.hash, d);
    }
    return hashes.map((h) => byHash.get(h) ?? [...byHash.values()].find((d) => d.hash.startsWith(h))).filter((d): d is CommitDetails => !!d);
  }

  /**
   * The changes of several commits together, like JetBrains shows a multiple selection in the Log:
   * every file once, from before the first of the commits that changed it to after the last one.
   * `commits` oldest first.
   */
  async combinedChanges(root: string, commits: Array<{ hash: string; parents: string[] }>): Promise<CombinedChanges> {
    const lists = await mapLimit(commits, 8, (c) => this.commitChanges(root, c.hash, c.parents[0]));
    return combineChanges(commits.map((c, i) => ({ hash: c.hash, parent: c.parents[0], files: lists[i] })));
  }

  /** Files changed by a commit compared to its first parent (everything is added for a root commit). */
  async commitChanges(root: string, hash: string, firstParent: string | undefined): Promise<FileEntry[]> {
    const args = firstParent
      ? ['diff-tree', '-r', '-z', '--no-commit-id', '--name-status', '-M', firstParent, hash]
      : ['diff-tree', '-r', '-z', '--no-commit-id', '--name-status', '-M', '--root', hash];
    return parseNameStatus(await this.text(root, args));
  }

  /**
   * Tracked files that differ between a revision and the working tree (Show Diff with Working Tree),
   * only these paths when given (Compare with Local of files of a commit).
   */
  async workingTreeChanges(root: string, rev: string, paths: string[] = []): Promise<FileEntry[]> {
    return parseNameStatus(await this.text(root, [
      '--literal-pathspecs', 'diff', '--no-color', '--no-ext-diff', '-z', '--name-status', '-M', rev, '--', ...paths,
    ]));
  }

  /**
   * The changes of files between revisions as one patch, binary ones included, to apply to the working
   * tree or to save (the files of a commit in the Log). A null `parent` is the empty tree (a root commit).
   * The prefixes are set explicitly: a user's diff.noPrefix would make the patch unappliable.
   */
  async revisionsPatch(root: string, items: Array<{ path: string; origPath?: string; parent: string | null; rev: string }>): Promise<Buffer> {
    let emptyTree: string | undefined;
    const parts: Buffer[] = [];
    for (const it of items) {
      const from = it.parent ?? (emptyTree ??= (await this.text(root, ['hash-object', '-t', 'tree', '--stdin'])).trim());
      const paths = it.origPath && it.origPath !== it.path ? [it.origPath, it.path] : [it.path];
      parts.push((await this.run(root, [
        '--literal-pathspecs', 'diff', '--no-color', '--no-ext-diff', '--binary', '--full-index', '-M',
        '--src-prefix=a/', '--dst-prefix=b/', from, it.rev, '--', ...paths,
      ])).stdout);
    }
    return Buffer.concat(parts);
  }

  /**
   * Applies a patch to the working tree, reversed to undo it (Revert / Cherry-Pick Selected Changes).
   * When it doesn't apply as it is, a three-way merge leaves the conflicts to resolve; git can only do
   * that for files without unstaged changes, so local changes in the way are an error instead.
   */
  async applyPatch(root: string, patch: Buffer, reverse: boolean, paths: string[]): Promise<'applied' | 'conflicts'> {
    const args = ['apply', ...(reverse ? ['-R'] : []), '--whitespace=nowarn'];
    try {
      await this.run(root, [...args, '-'], { input: patch });
      return 'applied';
    } catch (e) {
      const unstaged = (await this.text(root, ['--literal-pathspecs', 'diff', '--name-only', '-z', '--', ...paths]).catch(() => ''))
        .split('\0').filter(Boolean);
      if (unstaged.length) {
        const which = unstaged.length === 1 ? unstaged[0] : `${unstaged.length} files`;
        throw new GitError(`The changes don't apply: ${which} ${unstaged.length === 1 ? 'has' : 'have'} local changes in the way. `
          + 'Commit, stash or roll them back first.', e instanceof GitError ? e.stderr : '', 1);
      }
      try {
        await this.run(root, [...args, '--3way', '-'], { input: patch });
      } catch (e3) {
        if (!(await this.conflicts(root)).length) throw e3;
      }
      return (await this.conflicts(root)).length ? 'conflicts' : 'applied';
    }
  }

  /**
   * The local changes of these files as one patch (Create Patch… in Local Changes), unversioned files as
   * new ones, binary ones included: what a commit of them would take, staged a second time into a temporary
   * index made from HEAD, so the real index stays as it is.
   */
  async localChangesPatch(root: string, gitDir: string, files: FileEntry[]): Promise<Buffer> {
    const temp = path.join(gitDir, `jbcp-patch-index-${process.pid}-${Date.now()}`);
    const env = { GIT_INDEX_FILE: temp };
    const pathspecs = commitPathspecs(files);
    try {
      const head = await this.text(root, ['rev-parse', '--verify', '--quiet', 'HEAD']).then((s) => s.trim(), () => '');
      if (head) await this.run(root, ['read-tree', 'HEAD'], { env });
      const base = head || (await this.text(root, ['hash-object', '-t', 'tree', '--stdin'])).trim();
      await this.run(root, ['--literal-pathspecs', 'add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], {
        env, input: pathspecs.join('\0'),
      });
      return (await this.run(root, [
        '--literal-pathspecs', 'diff', '--cached', '--no-color', '--no-ext-diff', '--binary', '--full-index', '-M',
        '--src-prefix=a/', '--dst-prefix=b/', base, '--', ...pathspecs,
      ], { env })).stdout;
    } finally {
      await fs.rm(temp, { force: true });
    }
  }

  /** The files a patch changes (both names of a renamed one); fails when git finds no patch in it. */
  async patchFiles(root: string, patch: Buffer): Promise<string[]> {
    const files: string[] = [];
    // git apply --numstat names a renamed file by its new name only...
    for (const part of (await this.text(root, ['apply', '--numstat', '-z', '-'], { input: patch })).split('\0')) {
      const m = /^(?:-|\d+)\t(?:-|\d+)\t(.+)$/s.exec(part);
      if (m) files.push(m[1]);
    }
    // ...the old one is in the patch's own header.
    for (const m of patch.toString('utf8').matchAll(/^(?:rename|copy) from (.+)$/gm)) {
      files.push(m[1].startsWith('"') ? unquoteC(m[1]) : m[1]);
    }
    return [...new Set(files)];
  }

  /** Get from Revision: working-tree files as `rev` has them (gone where it doesn't); the index stays. */
  async restoreFrom(root: string, rev: string, paths: string[]): Promise<void> {
    await this.run(root, ['--literal-pathspecs', 'restore', `--source=${rev}`, '--worktree', '--', ...paths]);
  }

  /**
   * A file's history (Show History): the commits that changed it, newest first, following renames
   * (`--follow`), from `rev` back when given; each with the file as that commit changed it.
   */
  async fileHistory(root: string, relPath: string, opts: { rev?: string; max?: number } = {}): Promise<{ commits: HistoryCommit[]; more: boolean }> {
    const max = opts.max ?? 1000;
    const commits = parseFileHistory(await this.text(root, [
      '--literal-pathspecs', 'log', '--follow', '-M', '--name-status', '-z', '--no-color', `--format=${LOG_FORMAT}`,
      `--max-count=${max + 1}`, ...(opts.rev ? [opts.rev] : []), '--', relPath,
    ]));
    const more = commits.length > max;
    if (more) commits.length = max;
    return { commits, more };
  }

  /**
   * The history of lines of a file (Show History for Selection): `git log -L`, which follows them through
   * renames; each commit with the file as it changed it, from the headers of its patch.
   */
  async lineHistory(root: string, relPath: string, lines: [number, number], opts: { rev?: string; max?: number } = {}): Promise<{ commits: HistoryCommit[]; more: boolean }> {
    const max = opts.max ?? 1000;
    const commits = parseLineHistory(await this.text(root, [
      'log', `-L${lines[0]},${lines[1]}:${relPath}`, '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/',
      `--format=${LOG_FORMAT}%x00`, `--max-count=${max + 1}`, ...(opts.rev ? [opts.rev] : []),
    ], { maxBytes: 64 * 1024 * 1024 }));
    const more = commits.length > max;
    if (more) commits.length = max;
    return { commits, more };
  }

  /** Branches (local and remote) that contain a commit. */
  async branchesContaining(root: string, hash: string): Promise<string[]> {
    const out = await this.text(root, ['branch', '--all', '--contains', hash, '--format=%(refname)']);
    return out.split('\n')
      .filter((r) => r && !r.endsWith('/HEAD'))
      .map((r) => r.replace(/^refs\/(heads|remotes)\//, ''));
  }

  /** Authors of recent commits, most active first (for the User filter). */
  async authors(root: string): Promise<string[]> {
    try {
      const out = await this.text(root, ['log', '--branches', '--remotes', '--max-count=3000', '--format=%an']);
      const counts = new Map<string, number>();
      for (const name of out.split('\n')) if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
      return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([name]) => name);
    } catch {
      return [];
    }
  }

  async userName(root: string): Promise<string | undefined> {
    try {
      return (await this.text(root, ['config', 'user.name'])).trim() || undefined;
    } catch {
      return undefined;
    }
  }

  // ------------------------------------------------------------ branch and commit actions (Log)

  /** True when `name` is a valid new branch name. */
  async isValidBranchName(root: string, name: string): Promise<boolean> {
    try {
      await this.run(root, ['check-ref-format', '--branch', name]);
      return !name.startsWith('-');
    } catch {
      return false;
    }
  }

  async checkout(root: string, ref: string): Promise<void> {
    await this.run(root, ['checkout', ref, '--']);
  }

  /** Detached HEAD at a commit (JetBrains: Checkout Revision). */
  async checkoutDetached(root: string, hash: string): Promise<void> {
    await this.run(root, ['checkout', '--detach', hash, '--']);
  }

  /** A local branch for a remote one ("origin/feature" → "feature" tracking it), checked out. */
  async checkoutTracking(root: string, remoteRef: string, localName: string): Promise<void> {
    await this.run(root, ['checkout', '-b', localName, '--track', remoteRef, '--']);
  }

  async createBranch(root: string, name: string, start: string, checkout: boolean): Promise<void> {
    if (checkout) await this.run(root, ['checkout', '-b', name, start, '--']);
    else await this.run(root, ['branch', name, start]);
  }

  async renameBranch(root: string, from: string, to: string): Promise<void> {
    await this.run(root, ['branch', '-m', from, to]);
  }

  /** `git branch -d`; without `force` git refuses to delete a branch that isn't merged. */
  async deleteBranch(root: string, name: string, force: boolean): Promise<void> {
    await this.run(root, ['branch', force ? '-D' : '-d', name]);
  }

  async merge(root: string, ref: string): Promise<void> {
    await this.run(root, ['merge', '--no-edit', ref]);
  }

  /**
   * Cherry-picks commits in the given order (oldest first, like JetBrains). With a merge among them
   * its changes against the first parent are picked (`-m 1`, which git ≥ 2.21 ignores for the others).
   */
  async cherryPick(root: string, hashes: string[], merge = false): Promise<void> {
    await this.run(root, ['cherry-pick', ...(merge ? ['-m', '1'] : []), ...hashes], { env: NO_EDITOR });
  }

  /**
   * Reverts commits in the given order (newest first), each with its own revert commit; a merge is
   * reverted against its first parent (`-m 1`), like JetBrains.
   */
  async revert(root: string, hashes: string[], merge = false): Promise<void> {
    await this.run(root, ['revert', '--no-edit', ...(merge ? ['-m', '1'] : []), ...hashes], { env: NO_EDITOR });
  }

  async reset(root: string, hash: string, mode: 'soft' | 'mixed' | 'hard' | 'keep'): Promise<void> {
    await this.run(root, ['reset', `--${mode}`, hash, '--']);
  }

  async createTag(root: string, name: string, hash: string): Promise<void> {
    await this.run(root, ['tag', name, hash]);
  }

  /**
   * Commits as one patch file (`git format-patch`, mailbox format with the messages); `git am`
   * applies them in the given order (oldest first).
   */
  async formatPatch(root: string, hashes: string[]): Promise<Buffer> {
    const parts: Buffer[] = [];
    for (const hash of hashes) parts.push((await this.run(root, ['format-patch', '-1', '--stdout', hash])).stdout);
    return Buffer.concat(parts);
  }

  /** Commits of `ref` its upstream doesn't have yet (null without an upstream). */
  async aheadOfUpstream(root: string, ref: string): Promise<number | null> {
    try {
      return Number((await this.text(root, ['rev-list', '--count', `${ref}@{upstream}..${ref}`])).trim());
    } catch {
      return null;
    }
  }

  /** True when some remote-tracking branch already has the commit (it was pushed). */
  async isPushed(root: string, hash: string): Promise<boolean> {
    try {
      return (await this.text(root, ['branch', '--remotes', '--contains', hash])).trim().length > 0;
    } catch {
      return false;
    }
  }

  /** Rebase the current branch (or `branch`, checked out first) onto `onto`. */
  async rebase(root: string, onto: string, branch?: string): Promise<void> {
    // Local changes are stashed and put back afterwards, like the JetBrains update does.
    await this.run(root, ['rebase', '--autostash', onto, ...(branch ? [branch] : [])], { env: NO_EDITOR });
  }

  async rebaseAbort(root: string): Promise<void> {
    await this.run(root, ['rebase', '--abort']);
  }

  // ------------------------------------------------------------ stopped operations and history edits

  /** The rebase, merge, cherry-pick or revert in progress, if any. */
  async operationState(root: string, gitDir: string): Promise<OperationState | null> {
    const read = (p: string) => fs.readFile(path.join(gitDir, p), 'utf8').then((s) => s.trim(), () => null);
    const exists = (p: string) => fs.access(path.join(gitDir, p)).then(() => true, () => false);
    for (const dir of ['rebase-merge', 'rebase-apply']) {
      if (!(await exists(dir))) continue;
      if (await exists(`${dir}/applying`)) return null; // `git am`, not a rebase
      const merge = dir === 'rebase-merge';
      const [headName, onto, step, total] = await Promise.all([
        read(`${dir}/head-name`), read(`${dir}/onto`), read(`${dir}/${merge ? 'msgnum' : 'next'}`), read(`${dir}/${merge ? 'end' : 'last'}`),
      ]);
      // Stopped at an "edit" step: git writes the commit to amend (HEAD at that moment).
      const amend = merge ? await read(`${dir}/amend`) : null;
      let edit: OperationState['edit'];
      if (amend) {
        const [subject, head] = await Promise.all([
          this.text(root, ['log', '-1', '--format=%s', amend, '--']).then((t) => t.trim(), () => ''),
          this.text(root, ['rev-parse', '--verify', '--quiet', 'HEAD']).then((t) => t.trim(), () => ''),
        ]);
        edit = { hash: amend, subject, current: head === amend };
      }
      return {
        kind: 'rebase',
        branch: headName?.startsWith('refs/heads/') ? headName.slice('refs/heads/'.length) : undefined,
        target: onto ? await this.nameOf(root, onto) : undefined,
        step: Number(step) || undefined,
        total: Number(total) || undefined,
        ...(edit ? { edit } : {}),
      };
    }
    const mergeHead = await read('MERGE_HEAD');
    if (mergeHead) {
      const raw = (await read('MERGE_MSG')) ?? '';
      const merged = /^Merge (?:remote-tracking )?(?:branch|branches|tag|commit) '([^']+)'/.exec(raw)?.[1];
      // The merge commit goes with -m, which keeps comment lines ("# Conflicts: …"): leave them out here.
      const message = raw.split('\n').filter((l) => !l.startsWith('#')).join('\n').trim();
      return {
        kind: 'merge', branch: (await this.head(root)).branch ?? undefined, target: merged ?? mergeHead.slice(0, 8),
        message: message || undefined,
      };
    }
    for (const [file, kind] of [['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert']] as const) {
      const hash = await read(file);
      if (!hash) continue;
      const subject = (await this.text(root, ['log', '-1', '--format=%s', hash, '--']).catch(() => '')).trim();
      return { kind, target: hash.slice(0, 8), subject: subject || undefined };
    }
    return null;
  }

  /** A branch pointing at the commit, or its short hash. */
  private async nameOf(root: string, hash: string): Promise<string> {
    const out = await this.text(root, ['for-each-ref', '--points-at', hash, '--format=%(refname:short)', 'refs/heads', 'refs/remotes']).catch(() => '');
    return out.split('\n').find((n) => n && !n.endsWith('/HEAD')) ?? hash.slice(0, 8);
  }

  /** Continue a stopped rebase, cherry-pick or revert (a merge is finished by a commit). */
  async continueOperation(root: string, kind: Exclude<OperationKind, 'merge'>): Promise<void> {
    // The commit keeps the message git prepared, as JetBrains does.
    await this.run(root, [kind, '--continue'], { env: NO_EDITOR });
  }

  async skipRebaseCommit(root: string): Promise<void> {
    await this.run(root, ['rebase', '--skip'], { env: NO_EDITOR });
  }

  async abortOperation(root: string, kind: OperationKind): Promise<void> {
    await this.run(root, [kind, '--abort']);
  }

  /** `rebase.autoSquash` is on: an interactive rebase puts fixup! / squash! commits in place by itself. */
  async autosquashByDefault(root: string): Promise<boolean> {
    return (await this.text(root, ['config', '--bool', '--get', 'rebase.autoSquash']).catch(() => '')).trim() === 'true';
  }

  /** True when the commit is in the history of HEAD. */
  async isInHead(root: string, hash: string): Promise<boolean> {
    return this.run(root, ['merge-base', '--is-ancestor', hash, 'HEAD']).then(() => true, () => false);
  }

  /** A new message for the last commit; what is staged stays staged (`--only`). */
  async rewordHead(root: string, message: string): Promise<void> {
    await this.run(root, ['commit', '--amend', '--only', '--allow-empty', '-F', '-'], { input: message });
  }

  /**
   * The commits a history edit from `from` touches: it and everything after it up to HEAD.
   * Null when `from` isn't in the history of HEAD.
   */
  async historyFrom(root: string, from: string): Promise<HistoryRange | null> {
    const ancestor = await this.run(root, ['merge-base', '--is-ancestor', from, 'HEAD']).then(() => true, () => false);
    if (!ancestor) return null;
    const parents = (await this.text(root, ['rev-list', '--parents', '-n', '1', from])).trim().split(' ').slice(1);
    const base = parents[0] ?? null;
    const range = base ? [`${base}..HEAD`] : ['HEAD'];
    const commits = parseLog(await this.text(root, ['log', '--reverse', '--topo-order', '--no-color', `--format=${LOG_FORMAT}`, ...range, '--']));
    const messages: Record<string, string> = {};
    for (const rec of (await this.text(root, ['log', '--no-color', '--format=%x1e%H%x1f%B', ...range, '--'])).split('\x1e')) {
      const sep = rec.indexOf('\x1f');
      if (sep > 0) messages[rec.slice(0, sep)] = rec.slice(sep + 1).replace(/\s+$/, '');
    }
    const unpushed = new Set((await this.text(root, ['rev-list', ...range, '--not', '--remotes'])).split('\n').filter(Boolean));
    return {
      base,
      commits,
      messages,
      pushed: commits.filter((c) => !unpushed.has(c.hash)).map((c) => c.hash),
      hasMerges: commits.some((c) => c.parents.length > 1),
    };
  }

  /**
   * Interactive rebase from `base` (null: from the root) without an editor: git gets our todo list
   * (GIT_SEQUENCE_EDITOR copies it in) and new messages come from `exec git commit --amend` lines.
   * Local changes are stashed and put back (--autostash).
   */
  async rewriteHistory(root: string, gitDir: string, base: string | null, steps: RebaseStep[]): Promise<void> {
    const dir = path.join(gitDir, 'jbcp-rebase');
    await fs.rm(dir, { recursive: true, force: true });
    await fs.mkdir(dir, { recursive: true });
    const messages: Array<[string, string]> = [];
    const todo = rebaseTodo(steps, (message) => {
      const file = path.join(dir, `message-${messages.length + 1}.txt`);
      messages.push([file, message]);
      return file;
    });
    for (const [file, message] of messages) await fs.writeFile(file, message);
    const todoFile = path.join(dir, 'git-rebase-todo');
    await fs.writeFile(todoFile, `${todo.join('\n')}\n`);
    await this.run(root, ['rebase', '-i', '--autostash', base ?? '--root'], {
      env: { ...NO_EDITOR, GIT_SEQUENCE_EDITOR: `cp ${shellQuote(todoFile)}` },
    });
  }

  // ------------------------------------------------------------ push

  async remotes(root: string): Promise<string[]> {
    try {
      return (await this.text(root, ['remote'])).split('\n').map((r) => r.trim()).filter(Boolean);
    } catch {
      return [];
    }
  }

  async addRemote(root: string, name: string, url: string): Promise<void> {
    await this.run(root, ['remote', 'add', name, url]);
  }

  /** Remotes with their URLs as configured (not rewritten by insteadOf), in the order of the config. */
  async remoteUrls(root: string): Promise<Array<{ name: string; url: string }>> {
    const out = await this.text(root, ['config', '--get-regexp', '^remote\\..*\\.url$']).catch(() => '');
    const urls = new Map<string, string>();
    for (const line of out.split('\n')) {
      const m = /^remote\.(.+)\.url (.*)$/.exec(line);
      if (m && !urls.has(m[1])) urls.set(m[1], m[2]);
    }
    const names = await this.remotes(root);
    return names.map((name) => ({ name, url: urls.get(name) ?? '' }));
  }

  async removeRemote(root: string, name: string): Promise<void> {
    await this.run(root, ['remote', 'remove', name]);
  }

  async renameRemote(root: string, from: string, to: string): Promise<void> {
    await this.run(root, ['remote', 'rename', from, to]);
  }

  async setRemoteUrl(root: string, name: string, url: string): Promise<void> {
    await this.run(root, ['remote', 'set-url', name, url]);
  }

  /** Deletes a tag; returns what it pointed at (the tag object of an annotated one), to restore it exactly. */
  async deleteTag(root: string, name: string): Promise<string> {
    const target = (await this.text(root, ['rev-parse', '--verify', '--quiet', `refs/tags/${name}`])).trim();
    await this.run(root, ['tag', '-d', name]);
    return target;
  }

  /** Puts a deleted tag back (refused when a tag of that name exists again). */
  async restoreTag(root: string, name: string, target: string): Promise<void> {
    await this.run(root, ['update-ref', `refs/tags/${name}`, target, '']);
  }

  /** The branch a local branch tracks: its remote and the branch name there (null without one). */
  async upstreamOf(root: string, branch: string): Promise<{ remote: string; branch: string } | null> {
    const config = async (key: string) => (await this.text(root, ['config', '--get', key]).catch(() => '')).trim();
    const [remote, merge] = await Promise.all([config(`branch.${branch}.remote`), config(`branch.${branch}.merge`)]);
    if (!remote || remote === '.' || !merge.startsWith('refs/heads/')) return null;
    return { remote, branch: merge.slice('refs/heads/'.length) };
  }

  /** Branches of a remote as its remote-tracking branches know them ("main", "feature/x"). */
  async remoteBranches(root: string, remote: string): Promise<string[]> {
    const prefix = `refs/remotes/${remote}/`;
    const out = await this.text(root, ['for-each-ref', '--format=%(refname)', `refs/remotes/${remote}`]).catch(() => '');
    return out.split('\n')
      .filter((r) => r.startsWith(prefix) && r !== `${prefix}HEAD`)
      .map((r) => r.slice(prefix.length));
  }

  /**
   * What pushing a local branch to `remote`/`target` sends: the commits the remote-tracking branch
   * doesn't have, newest first. For a target the remote doesn't have yet (`isNew`) it is the commits
   * none of the remote's branches have. `base` is where the changes of all of them start from
   * (null: an empty tree, the commits go down to the first one). With `upTo` (Push All up to Here…)
   * the branch goes only up to that commit.
   */
  async outgoing(root: string, branch: string, remote: string, target: string, max = 1000, upTo?: string): Promise<Outgoing> {
    const verify = (rev: string) => this.text(root, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`])
      .then((s) => s.trim(), () => '');
    const tip = await verify(upTo ?? `refs/heads/${branch}`);
    if (!tip) throw new Error(upTo ? `${upTo.slice(0, 8)} is not a commit` : `${branch} has no commits to push`);
    const remoteHash = await verify(`refs/remotes/${remote}/${target}`);
    const range = remoteHash ? [`${remoteHash}..${tip}`] : [tip, '--not', `--remotes=${remote}`];
    const commits = parseLog(await this.text(root, [
      'log', '--topo-order', '--no-color', `--format=${LOG_FORMAT}`, `--max-count=${max + 1}`, ...range, '--',
    ]));
    const more = commits.length > max;
    if (more) commits.length = max;
    let base: string | null;
    if (remoteHash) {
      // A remote that went its own way: only what this branch adds since they parted.
      base = (await this.text(root, ['merge-base', remoteHash, tip]).catch(() => '')).trim() || null;
    } else {
      base = commits.length ? commits[commits.length - 1].parents[0] ?? null : tip;
    }
    return { tip, isNew: !remoteHash, commits, more, base };
  }

  /** Files changed from `base` to `tip`; a null base is an empty tree (everything added). */
  async rangeChanges(root: string, base: string | null, tip: string): Promise<FileEntry[]> {
    const from = base ?? (await this.text(root, ['hash-object', '-t', 'tree', '--stdin'])).trim();
    return parseNameStatus(await this.text(root, ['diff-tree', '-r', '-z', '--no-commit-id', '--name-status', '-M', from, tip]));
  }

  /** Annotated tags on these commits: the ones `git push --follow-tags` would take along. */
  async annotatedTagsAt(root: string, commits: Set<string>): Promise<string[]> {
    if (!commits.size) return [];
    const out = await this.text(root, ['for-each-ref', '--format=%(objecttype)%00%(*objectname)%00%(refname)', 'refs/tags']).catch(() => '');
    return out.split('\n')
      .map((line) => line.split('\0'))
      .filter(([type, peeled, ref]) => type === 'tag' && commits.has(peeled) && ref?.startsWith('refs/tags/'))
      .map(([, , ref]) => ref.slice('refs/tags/'.length));
  }

  /**
   * Makes a local branch track `remote`/`target`. `push -u` does it only when the branch is pushed by
   * name, not up to one of its commits (a hash as the source of the refspec).
   */
  async setUpstream(root: string, branch: string, remote: string, target: string): Promise<void> {
    await this.run(root, ['branch', `--set-upstream-to=refs/remotes/${remote}/${target}`, branch]);
  }

  /** `git push` without VS Code's sign-in (when its git extension is not available). */
  async push(root: string, remote: string, refspec: string, opts: { setUpstream?: boolean; forceWithLease?: boolean } = {}): Promise<void> {
    const args = ['push'];
    if (opts.forceWithLease) args.push('--force-with-lease');
    if (opts.setUpstream) args.push('--set-upstream');
    await this.run(root, [...args, remote, refspec]);
  }

  // ------------------------------------------------------------ stash

  async stashList(root: string): Promise<StashEntry[]> {
    let out: string;
    try {
      out = await this.text(root, ['stash', 'list', '--format=%x1e%gd%x1f%H%x1f%P%x1f%at%x1f%gs']);
    } catch {
      return [];
    }
    return out.split('\x1e').map((r) => r.trim()).filter(Boolean).map((r) => {
      const [ref, hash, parents, time, ...message] = r.split('\x1f');
      return { ref, hash, parents: parents ? parents.split(' ') : [], time: Number(time), message: message.join('\x1f') };
    });
  }

  /**
   * Files of a stash compared to the commit it was made on. Untracked files stashed with
   * --include-untracked live in the stash's third parent and come back as unversioned.
   */
  async stashFiles(root: string, stash: StashEntry): Promise<FileEntry[]> {
    const [base, , untracked] = stash.parents;
    const files = parseNameStatus(await this.text(root, ['diff-tree', '-r', '-z', '--no-commit-id', '--name-status', '-M', base, stash.hash]));
    if (untracked) {
      const out = await this.text(root, ['ls-tree', '-r', '-z', '--name-only', untracked]);
      for (const p of out.split('\0').filter(Boolean)) files.push({ path: p, kind: 'unversioned', group: 'changes' });
    }
    return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  /** `git stash push`: everything, or only `paths`; unversioned files only with `includeUntracked`. */
  async stashPush(root: string, opts: { message?: string; paths?: string[]; includeUntracked?: boolean; keepIndex?: boolean }): Promise<void> {
    // Literal pathspecs only for paths of ours: with --keep-index git uses ":/" itself, which they would break.
    const args = [...(opts.paths?.length ? ['--literal-pathspecs'] : []), 'stash', 'push'];
    if (opts.includeUntracked) args.push('--include-untracked');
    if (opts.keepIndex) args.push('--keep-index');
    if (opts.message) args.push('-m', opts.message);
    if (opts.paths?.length) {
      args.push('--pathspec-from-file=-', '--pathspec-file-nul');
      await this.run(root, args, { input: opts.paths.join('\0') });
    } else {
      await this.run(root, args);
    }
  }

  /** Apply (or pop) a stash; `index` also restores what was staged. */
  async stashApply(root: string, ref: string, pop: boolean, index = false): Promise<void> {
    await this.run(root, ['stash', pop ? 'pop' : 'apply', ...(index ? ['--index'] : []), ref]);
  }

  async stashDrop(root: string, ref: string): Promise<void> {
    await this.run(root, ['stash', 'drop', ref]);
  }

  async stashClear(root: string): Promise<void> {
    await this.run(root, ['stash', 'clear']);
  }

  /** A new branch at the stash's commit with the stash applied (and dropped if it applied cleanly). */
  async stashBranch(root: string, name: string, ref: string): Promise<void> {
    await this.run(root, ['stash', 'branch', name, ref]);
  }

  /** Paths with unresolved conflicts (after a merge, cherry-pick or revert stopped). */
  async conflicts(root: string): Promise<string[]> {
    const out = await this.text(root, ['diff', '--name-only', '--diff-filter=U', '-z']);
    return out.split('\0').filter(Boolean);
  }

  /** Unresolved conflicts with what each side has (the index stages of each file), by path. */
  async conflictFiles(root: string): Promise<ConflictFile[]> {
    const out = await this.text(root, ['ls-files', '--unmerged', '-z']);
    const stages = new Map<string, Map<string, string>>();
    for (const record of out.split('\0')) {
      const tab = record.indexOf('\t');
      if (tab < 0) continue;
      const [, object, stage] = record.slice(0, tab).split(' ');
      const file = record.slice(tab + 1);
      if (!stages.has(file)) stages.set(file, new Map());
      stages.get(file)!.set(stage, object);
    }
    const files = [...stages].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([file, s]) => ({
      path: file, base: s.has('1'), ours: s.has('2'), theirs: s.has('3'), binary: false,
    }));
    // git's own check (a NUL byte early on, or attributes) through a diff of the two blobs.
    await mapLimit(files.filter((f) => f.ours && f.theirs), 8, async (f) => {
      const s = stages.get(f.path)!;
      const stat = await this.text(root, ['diff', '--numstat', s.get('2')!, s.get('3')!]).catch(() => '');
      f.binary = stat.startsWith('-\t-\t');
    });
    return files;
  }

  /**
   * Accept one side of conflicted files: git's stage 2 ("ours", HEAD) or 3 ("theirs", what comes in)
   * becomes the file and it is marked resolved; where that side has no file (deleted there), it goes.
   */
  async acceptConflicts(root: string, files: ConflictFile[], stage: 'ours' | 'theirs'): Promise<void> {
    const keep = files.filter((f) => f[stage]).map((f) => f.path);
    const remove = files.filter((f) => !f[stage]).map((f) => f.path);
    if (keep.length) {
      await this.run(root, ['--literal-pathspecs', 'checkout', `--${stage}`, '--', ...keep]);
      await this.add(root, keep);
    }
    if (remove.length) await this.run(root, ['--literal-pathspecs', 'rm', '--quiet', '--', ...remove]);
  }

  async lastCommitMessage(root: string): Promise<string> {
    try {
      return (await this.text(root, ['log', '-1', '--format=%B'])).replace(/\s+$/, '');
    } catch {
      return '';
    }
  }

  /** Messages of the last `count` commits, newest first. */
  async recentMessages(root: string, count: number): Promise<string[]> {
    try {
      const out = await this.text(root, ['log', `-${count}`, '--format=%B%x00']);
      return out.split('\0').map((m) => m.trim()).filter(Boolean);
    } catch {
      return []; // no commits yet
    }
  }

  /**
   * Commit exactly the given files, JetBrains-style: their working-tree content goes into the
   * commit regardless of what is staged, and other staged changes stay staged but uncommitted.
   */
  async commit(root: string, gitDir: string, opts: CommitOptions): Promise<void> {
    const { message, amend, files } = opts;
    const literal = ['--literal-pathspecs'];
    const fromStdin = ['--pathspec-from-file=-', '--pathspec-file-nul'];
    const extra: string[] = [];
    if (opts.signOff) extra.push('--signoff');
    if (opts.author) extra.push(`--author=${opts.author}`);

    await this.add(root, files.filter((f) => f.kind === 'unversioned' || f.kind === 'conflict').map((f) => f.path));

    const pathspecs = commitPathspecs(files);
    if (await isInSequencerState(gitDir)) {
      if (opts.partial?.length) throw new GitError('Parts of files can\'t be committed during a merge, cherry-pick or revert', '', null);
      // A merge / cherry-pick / revert can't be committed partially: stage the selection, commit the index.
      if (pathspecs.length) {
        await this.run(root, [...literal, 'add', '-A', ...fromStdin], { input: pathspecs.join('\0') });
      }
      await this.run(root, ['commit', '-m', message, ...extra]);
      return;
    }
    if (opts.partial?.length) {
      await this.commitWithParts(root, gitDir, { message, amend, pathspecs, partial: opts.partial, extra });
      return;
    }

    const args = [...literal, 'commit', '--only', '-m', message, ...extra];
    if (amend) args.push('--amend');
    if (pathspecs.length) {
      args.push(...fromStdin);
      await this.run(root, args, { input: pathspecs.join('\0') });
    } else {
      await this.run(root, args); // amend message only
    }
  }

  /**
   * A commit with some files in part (changes unchecked in the diff), which `commit --only` can't do: it is
   * made from a temporary index, HEAD plus the checked files, the partial ones with exactly the given
   * content. The working tree doesn't change, and neither does what is staged for other files; then the
   * real index gets the committed version of the committed files, as `--only` does.
   */
  private async commitWithParts(root: string, gitDir: string, c: {
    message: string; amend: boolean; pathspecs: string[]; partial: PartialFile[]; extra: string[];
  }): Promise<void> {
    const literal = ['--literal-pathspecs'];
    const fromStdin = ['--pathspec-from-file=-', '--pathspec-file-nul'];
    const temp = path.join(gitDir, `jbcp-index-${process.pid}-${Date.now()}`);
    const env = { GIT_INDEX_FILE: temp };
    try {
      // A copy of the real index keeps the stat data of the files: otherwise `git commit` reads them all again.
      // With the real one's time (a second earlier, to be safe): git trusts stat data only for files changed
      // before the index was written, and a copy made now would vouch for a file changed in the same second.
      const real = path.join(gitDir, 'index');
      const st = await fs.stat(real).catch(() => null);
      if (st) {
        await fs.copyFile(real, temp);
        await fs.utimes(temp, st.atime, new Date(st.mtimeMs - 1000));
      }
      await this.run(root, ['read-tree', '--reset', 'HEAD'], { env });
      await this.run(root, [...literal, 'add', '-A', ...fromStdin], { env, input: c.pathspecs.join('\0') });
      // The partial files keep the mode `add` found; their content is what was checked.
      const listed = await this.text(root, [...literal, 'ls-files', '-s', '-z', '--', ...c.partial.map((p) => p.path)], { env });
      const modes = new Map<string, string>();
      for (const rec of listed.split('\0')) {
        const m = /^(\d+) [0-9a-f]+ 0\t(.*)$/s.exec(rec);
        if (m) modes.set(m[2], m[1]);
      }
      let info = '';
      for (const p of c.partial) {
        // --path: the attributes of the file apply (line ends, filters), as when `git add` reads it.
        const blob = (await this.text(root, ['hash-object', '-w', '--stdin', `--path=${p.path}`], { input: p.content })).trim();
        info += `${modes.get(p.path) ?? '100644'} ${blob}\t${p.path}\0`;
      }
      await this.run(root, ['update-index', '-z', '--index-info'], { env, input: info });
      await this.run(root, ['commit', '-m', c.message, ...c.extra, ...(c.amend ? ['--amend'] : [])], { env });
    } finally {
      await fs.rm(temp, { force: true });
    }
    // The real index: the committed files as committed (a partial file's unchecked changes stay unstaged).
    for (let attempt = 0; ; attempt++) {
      try {
        await this.run(root, [...literal, 'reset', '-q', 'HEAD', ...fromStdin], { input: c.pathspecs.join('\0') });
        return;
      } catch (e) {
        // Another git (VS Code's own) may hold index.lock for a moment.
        if (attempt >= 4 || !(e instanceof GitError) || !e.message.includes('index.lock')) throw e;
        await new Promise((r) => setTimeout(r, 250));
      }
    }
  }

  /** JetBrains "Add to VCS": `git add` of the given paths (unversioned files become added). */
  async add(root: string, paths: string[]): Promise<void> {
    if (!paths.length) return;
    await this.run(root, ['--literal-pathspecs', 'add', '--pathspec-from-file=-', '--pathspec-file-nul'], {
      input: paths.join('\0'),
    });
  }

  /** JetBrains "Rollback": bring files back to their HEAD state. Unversioned files are left alone. */
  async rollback(root: string, files: FileEntry[]): Promise<void> {
    const literal = ['--literal-pathspecs'];
    const fromStdin = ['--pathspec-from-file=-', '--pathspec-file-nul'];
    const restore: string[] = [];
    const unstage: string[] = [];
    for (const f of files) {
      switch (f.kind) {
        case 'modified':
        case 'deleted':
          restore.push(f.path);
          break;
        case 'renamed':
          if (f.origPath) restore.push(f.origPath);
          unstage.push(f.path);
          break;
        case 'added':
          unstage.push(f.path);
          break;
      }
    }
    if (unstage.length) {
      // Removes newly added files from the index; the files themselves stay on disk as unversioned.
      await this.run(root, [...literal, 'restore', '--staged', ...fromStdin], { input: unstage.join('\0') });
    }
    if (restore.length) {
      await this.run(root, [...literal, 'restore', '--source=HEAD', '--staged', '--worktree', ...fromStdin], {
        input: restore.join('\0'),
      });
    }
  }
}

export interface CommitOptions {
  message: string;
  amend: boolean;
  files: FileEntry[];
  /** Add a Signed-off-by trailer (git commit --signoff). */
  signOff?: boolean;
  /** Override the author: "Name <email>" (git commit --author). */
  author?: string;
  /** Files of `files` committed in part: this content goes in instead of the working file. */
  partial?: PartialFile[];
}

/** What of a file a partial commit takes: the bytes as they would be in the working tree. */
export interface PartialFile {
  path: string;
  content: Buffer;
}

/** A file left in conflict: which of the index stages it has. */
export interface ConflictFile {
  path: string;
  /** Stage 1, the common ancestor: without it the file was added on both sides. */
  base: boolean;
  /** Stage 2, git's "ours" (HEAD); false: deleted on that side. */
  ours: boolean;
  /** Stage 3, git's "theirs" (what is merged, picked or rebased in); false: deleted on that side. */
  theirs: boolean;
  /** Both sides are binary to git: no line merge, only one side or the other. */
  binary: boolean;
}

/** Commits a push would send (Git.outgoing). */
export interface Outgoing {
  /** The local branch's commit. */
  tip: string;
  /** The target branch isn't on the remote yet. */
  isNew: boolean;
  /** Newest first. */
  commits: LogCommit[];
  /** There are more than `commits`. */
  more: boolean;
  /** Where the changes of all the commits start from; null is an empty tree. */
  base: string | null;
}

export interface LogQuery {
  /** Branches, tags or other revisions to show; none means all branches, remotes, tags and HEAD. */
  refs?: string[];
  /** Message text (or a hash) to look for. */
  text?: string;
  regex?: boolean;
  matchCase?: boolean;
  /** Author names: commits of any of them. */
  authors?: string[];
  /** Anything `git log --since/--until` understands, e.g. "2026-11-01" or "7 days ago". */
  since?: string;
  until?: string;
  paths?: string[];
  /** By commit date (the default, like JB's) or topologically: children always come before their parents. */
  order?: 'date' | 'topo';
  firstParent?: boolean;
  noMerges?: boolean;
  skip?: number;
  count: number;
}

const LOG_FORMAT = '%x1e%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%D%x1f%s';

/** The order, filters and revisions of a `git log` of the Log, after its format and paging options. */
function logSelection(q: Omit<LogQuery, 'skip' | 'count'>): string[] {
  const args = [q.order === 'topo' ? '--topo-order' : '--date-order'];
  if (q.firstParent) args.push('--first-parent');
  if (q.noMerges) args.push('--no-merges');
  const authors = q.authors?.filter(Boolean) ?? [];
  const patterns = !!(q.text || authors.length);
  if (patterns) args.push('--extended-regexp');
  if (patterns && !q.matchCase) args.push('--regexp-ignore-case');
  if (q.text) args.push(`--grep=${q.regex ? q.text : escapeRegExp(q.text)}`);
  for (const a of authors) args.push(`--author=${escapeRegExp(a)}`);
  if (q.since) args.push(`--since=${q.since}`);
  if (q.until) args.push(`--until=${q.until}`);
  if (q.refs?.length) args.push(...q.refs);
  else args.push('--branches', '--remotes', '--tags', 'HEAD');
  args.push('--', ...(q.paths ?? []));
  return args;
}
const DETAILS_FORMAT = '%H%x00%P%x00%an%x00%ae%x00%at%x00%cn%x00%ce%x00%ct%x00%B';

function parseDetails(out: string): CommitDetails {
  const [full, parents, author, email, time, committer, committerEmail, committerTime, ...message] = out.split('\0');
  return {
    hash: full.trim(),
    parents: parents ? parents.split(' ') : [],
    author,
    email,
    time: Number(time),
    committer,
    committerEmail,
    committerTime: Number(committerTime),
    message: message.join('\0').replace(/\s+$/, ''),
  };
}

/** `fn` over the items, at most `limit` at a time; results in the order of the items. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** Where a file of combined changes starts (`parent`: none for a new file) and ends (`rev`). */
export interface CombinedRevs {
  parent?: string;
  rev: string;
}

/** The changes of several commits as one list (Git.combinedChanges), with the revisions of each file. */
export interface CombinedChanges {
  files: FileEntry[];
  /** By the file's path in `files`. */
  revs: Record<string, CombinedRevs>;
}

/**
 * Merges the changes of commits (oldest first, each against its first parent) into one change per
 * file, like JetBrains does for several selected commits: a file added and then changed is added,
 * renamed and then changed is renamed, added and then deleted is left out, and so on.
 */
export function combineChanges(commits: Array<{ hash: string; parent?: string; files: FileEntry[] }>): CombinedChanges {
  /** `start`: the path before the commits (none: the file is new); `end`: after them (none: deleted). */
  interface Entry { start?: string; end?: string; parent?: string; rev: string }
  const all: Entry[] = [];
  const live = new Map<string, Entry>(); // files that exist after the commits so far, by path
  const gone = new Map<string, Entry>(); // deleted files, by the path they were deleted at
  const create = (e: Entry) => {
    all.push(e);
    return e;
  };
  const remove = (e: Entry, at: string, rev: string) => {
    e.end = undefined;
    e.rev = rev;
    gone.set(at, e);
  };
  for (const c of commits) {
    for (const f of c.files) {
      if (f.kind === 'added') {
        const e = gone.get(f.path); // deleted before and back now: changed
        gone.delete(f.path);
        const entry = e ?? create({ rev: c.hash });
        entry.end = f.path;
        entry.rev = c.hash;
        live.set(f.path, entry);
      } else if (f.kind === 'deleted') {
        const e = live.get(f.path);
        live.delete(f.path);
        remove(e ?? create({ start: f.path, parent: c.parent, rev: c.hash }), f.path, c.hash);
      } else if (f.kind === 'renamed' && f.origPath) {
        const e = live.get(f.origPath) ?? create({ start: f.origPath, end: f.origPath, parent: c.parent, rev: c.hash });
        live.delete(f.origPath);
        const back = gone.get(f.path);
        if (back) {
          // Moved onto a path deleted before: that file is changed, the moved one's old path is gone.
          gone.delete(f.path);
          back.end = f.path;
          back.rev = c.hash;
          live.set(f.path, back);
          remove(e, f.origPath, c.hash);
        } else {
          e.end = f.path;
          e.rev = c.hash;
          live.set(f.path, e);
        }
      } else {
        const e = live.get(f.path) ?? create({ start: f.path, end: f.path, parent: c.parent, rev: c.hash });
        e.rev = c.hash;
        live.set(f.path, e);
      }
    }
  }
  const byPath = new Map<string, { file: FileEntry; revs: CombinedRevs }>();
  for (const e of all) {
    let file: FileEntry;
    if (e.start === undefined && e.end === undefined) continue; // added and deleted again
    if (e.start === undefined) file = { path: e.end!, kind: 'added', group: 'changes' };
    else if (e.end === undefined) file = { path: e.start, kind: 'deleted', group: 'changes' };
    else if (e.start !== e.end) file = { path: e.end, origPath: e.start, kind: 'renamed', group: 'changes' };
    else file = { path: e.end, kind: 'modified', group: 'changes' };
    byPath.set(file.path, { file, revs: e.start === undefined ? { rev: e.rev } : { parent: e.parent, rev: e.rev } });
  }
  const sorted = [...byPath.values()].sort((a, b) => (a.file.path < b.file.path ? -1 : a.file.path > b.file.path ? 1 : 0));
  return {
    files: sorted.map((x) => x.file),
    revs: Object.fromEntries(sorted.map((x) => [x.file.path, x.revs])),
  };
}

export function parseLog(out: string): LogCommit[] {
  const commits: LogCommit[] = [];
  for (const rec of out.split('\x1e')) {
    const f = rec.replace(/\n$/, '').split('\x1f');
    if (f.length < 7) continue;
    const [hash, parents, author, email, time, refs, ...subject] = f;
    commits.push({
      hash,
      parents: parents ? parents.split(' ') : [],
      author,
      email,
      time: Number(time),
      refs: refs ? refs.split(', ') : [],
      subject: subject.join('\x1f'),
    });
  }
  return commits;
}

/** `git diff-tree -z --name-status` → entries (all in the Changes group). */
/** `git log --name-status -z` of one file (fileHistory): each record is the commit, then the file's status. */
export function parseFileHistory(out: string): HistoryCommit[] {
  const commits: HistoryCommit[] = [];
  for (const rec of out.split('\x1e')) {
    const nul = rec.indexOf('\0');
    if (nul < 0) continue;
    const [commit] = parseLog(`\x1e${rec.slice(0, nul)}`);
    if (!commit) continue;
    const [file] = parseNameStatus(rec.slice(nul + 1).replace(/^\n/, ''));
    commits.push(file ? { ...commit, file } : commit);
  }
  return commits;
}

/** `git log -L` (lineHistory): each record is the commit, a NUL, then its patch; the file comes from "---" / "+++". */
export function parseLineHistory(out: string): HistoryCommit[] {
  const commits: HistoryCommit[] = [];
  for (const rec of out.split('\x1e')) {
    const nul = rec.indexOf('\0');
    if (nul < 0) continue;
    const [commit] = parseLog(`\x1e${rec.slice(0, nul)}`);
    if (!commit) continue;
    let from: string | null | undefined;
    let to: string | null | undefined;
    for (const line of rec.slice(nul + 1).split('\n')) {
      if (from === undefined && line.startsWith('--- ')) from = patchPath(line.slice(4), 'a/');
      else if (to === undefined && line.startsWith('+++ ')) {
        to = patchPath(line.slice(4), 'b/');
        break;
      }
    }
    const path = to ?? from;
    if (!path) {
      commits.push(commit);
      continue;
    }
    const kind: FileEntry['kind'] = !from ? 'added' : !to ? 'deleted' : from !== to ? 'renamed' : 'modified';
    commits.push({ ...commit, file: { path, kind, group: 'changes', ...(kind === 'renamed' ? { origPath: from! } : {}) } });
  }
  return commits;
}

/** The lines of a file a commit adds or changes (from 1, as the file is now). */
export interface ChangedLines {
  /** [first, last] of each changed block, inclusive. */
  ranges: Array<[number, number]>;
  added: Array<{ line: number; text: string }>;
}

/** `git diff -U0` (with a/ b/ prefixes): the added lines of each file, by its new path. */
export function parseZeroContextDiff(out: string): Map<string, ChangedLines> {
  const map = new Map<string, ChangedLines>();
  let cur: ChangedLines | null = null;
  let header = false;
  let line = 0;
  for (const raw of out.split('\n')) {
    // Headers are only before a file's first hunk: in a hunk "+++ x" is an added line "++ x".
    if (raw.startsWith('diff --git ')) {
      header = true;
      cur = null;
      continue;
    }
    if (header && raw.startsWith('+++ ')) {
      const p = patchPath(raw.slice(4), 'b/');
      cur = p ? { ranges: [], added: [] } : null;
      if (p && cur) map.set(p, cur);
      continue;
    }
    if (raw.startsWith('@@')) {
      header = false;
      const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(raw);
      if (m && cur) {
        line = Number(m[1]);
        const count = m[2] === undefined ? 1 : Number(m[2]);
        if (count > 0) cur.ranges.push([line, line + count - 1]);
      }
      continue;
    }
    if (!header && cur && raw.startsWith('+')) cur.added.push({ line: line++, text: raw.slice(1).replace(/\r$/, '') });
  }
  for (const [p, c] of map) if (!c.ranges.length) map.delete(p);
  return map;
}

/** A path of a patch header ("a/x.txt", "/dev/null", or C-quoted as git writes unusual names). */
function patchPath(raw: string, prefix: string): string | null {
  const text = raw.replace(/\t.*$/, '');
  if (text === '/dev/null') return null;
  const name = text.startsWith('"') ? unquoteC(text) : text;
  return name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

/** git's C-style quoting: \" \\ \t \n and octal UTF-8 bytes. */
function unquoteC(quoted: string): string {
  const bytes: number[] = [];
  const s = quoted.slice(1, -1);
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch !== '\\') {
      bytes.push(...Buffer.from(ch, 'utf8'));
      continue;
    }
    const next = s[++i];
    if (/[0-7]/.test(next)) {
      bytes.push(parseInt(s.slice(i, i + 3), 8));
      i += 2;
    } else {
      bytes.push(({ n: 10, t: 9, r: 13, '"': 34, '\\': 92, a: 7, b: 8, f: 12, v: 11 } as Record<string, number>)[next] ?? next.charCodeAt(0));
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

export function parseNameStatus(out: string): FileEntry[] {
  const parts = out.split('\0');
  const files: FileEntry[] = [];
  for (let i = 0; i < parts.length; i++) {
    const status = parts[i];
    if (!status) continue;
    const code = status[0];
    if (code === 'R' || code === 'C') {
      const from = parts[++i];
      const to = parts[++i];
      if (code === 'R') files.push({ path: to, origPath: from, kind: 'renamed', group: 'changes' });
      else files.push({ path: to, kind: 'added', group: 'changes' });
      continue;
    }
    const path = parts[++i];
    if (!path) continue;
    const kind = code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified';
    files.push({ path, kind, group: 'changes' });
  }
  return files;
}

function escapeRegExp(s: string): string {
  return s.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
}

/** Git runs no editor: the message it prepared stays (`true` exits at once without touching the file). */
const NO_EDITOR = { GIT_EDITOR: 'true' };

/** For the shell git runs editors and `exec` lines with (sh, also in Git for Windows). */
function shellQuote(file: string): string {
  return `'${file.replace(/\\/g, '/').replace(/'/g, `'\\''`)}'`;
}

/**
 * The todo list of an interactive rebase. Squash and fixup both become `fixup` (no editor); a new
 * message of a commit with its squashes is set by an `exec git commit --amend` after the last of them.
 * `messageFile` saves a message and returns the file it is in.
 */
export function rebaseTodo(steps: RebaseStep[], messageFile: (message: string) => string): string[] {
  const lines: string[] = [];
  let message: string | undefined;
  let hasTarget = false;
  const endGroup = () => {
    if (message !== undefined) lines.push(`exec git commit --amend --only --allow-empty -F ${shellQuote(messageFile(message))}`);
    message = undefined;
  };
  for (const s of steps) {
    if (s.action === 'drop') {
      lines.push(`drop ${s.hash}`);
    } else if (s.action === 'squash' || s.action === 'fixup') {
      if (!hasTarget) throw new Error('The first commit has nothing before it to squash into');
      lines.push(`fixup ${s.hash}`);
    } else {
      endGroup();
      // An edit stops right after its commit; the fixups of its group and the new message come after Continue.
      lines.push(`${s.action === 'edit' ? 'edit' : 'pick'} ${s.hash}`);
      hasTarget = true;
      message = s.message;
    }
  }
  endGroup();
  return lines;
}

/**
 * Squash Commits: the `chosen` commits of `range` (oldest first) become one commit with `message`, at
 * the place of the oldest of them, like JetBrains; the other commits keep their order.
 */
export function squashSteps(range: string[], chosen: Set<string>, message: string): RebaseStep[] {
  const squashed = range.filter((h) => chosen.has(h));
  const steps: RebaseStep[] = [];
  for (const h of range) {
    if (h === squashed[0]) {
      steps.push({ hash: h, action: 'pick', message });
      for (const s of squashed.slice(1)) steps.push({ hash: s, action: 'fixup' });
    } else if (!chosen.has(h)) {
      steps.push({ hash: h, action: 'pick' });
    }
  }
  return steps;
}

/**
 * The plan `git rebase --autosquash` starts from: a "fixup! <subject>" / "squash! <subject>" commit
 * (`commits` oldest first) goes right after the commit with that subject (or that hash), after the
 * earlier fixups of it, as fixup / squash. Repeated prefixes ("fixup! fixup! x") point at x; a
 * subject that matches no commit exactly may be the start of one.
 */
export function autosquashSteps(commits: Array<{ hash: string; subject: string }>): RebaseStep[] {
  const strip = (s: string) => {
    let rest = s;
    while (AUTOSQUASH_PREFIX.test(rest)) rest = rest.replace(AUTOSQUASH_PREFIX, '');
    return rest;
  };
  const bySubject = new Map<string, number>();
  const moved = new Map<number, RebaseAction>();
  const after = new Map<number, number[]>();
  commits.forEach((c, i) => {
    const kind = AUTOSQUASH_PREFIX.exec(c.subject)?.[1] as 'fixup' | 'squash' | undefined;
    let target = -1;
    if (kind) {
      const rest = strip(c.subject);
      target = bySubject.get(rest) ?? -1;
      if (target < 0 && /^[0-9a-f]{4,40}$/i.test(rest)) target = commits.findIndex((x, j) => j < i && x.hash.startsWith(rest.toLowerCase()));
      if (target < 0 && rest) target = commits.findIndex((x, j) => j < i && x.subject.startsWith(rest));
    }
    if (kind && target >= 0) {
      moved.set(i, kind);
      after.set(target, [...(after.get(target) ?? []), i]);
    } else if (!bySubject.has(c.subject)) {
      bySubject.set(c.subject, i);
    }
  });
  const steps: RebaseStep[] = [];
  const add = (i: number) => {
    steps.push({ hash: commits[i].hash, action: moved.get(i) ?? 'pick' });
    for (const j of after.get(i) ?? []) add(j);
  };
  commits.forEach((_, i) => {
    if (!moved.has(i)) add(i);
  });
  return steps;
}

/** Files that still contain conflict markers ("<<<<<<< " … ">>>>>>> "). */
export async function filesWithConflictMarkers(root: string, paths: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const p of paths) {
    try {
      const text = await fs.readFile(path.join(root, p), 'utf8');
      if (/^<{7}( |$)/m.test(text) && /^>{7}( |$)/m.test(text)) out.push(p);
    } catch {
      /* deleted on one side: nothing to check */
    }
  }
  return out;
}

export function commitPathspecs(files: FileEntry[]): string[] {
  const out = new Set<string>();
  for (const f of files) {
    out.add(f.path);
    if (f.kind === 'renamed' && f.origPath) out.add(f.origPath);
  }
  return [...out];
}

export async function isInSequencerState(gitDir: string): Promise<boolean> {
  for (const name of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD']) {
    try {
      await fs.access(path.join(gitDir, name));
      return true;
    } catch {
      /* not present */
    }
  }
  return false;
}

/** Parse `git status --porcelain=v1 -z` into entries relative to HEAD (index + working tree combined). */
export function parseStatus(out: string): FileEntry[] {
  const parts = out.split('\0');
  const entries: FileEntry[] = [];
  for (let i = 0; i < parts.length; i++) {
    const rec = parts[i];
    if (!rec || rec.length < 4) continue;
    const x = rec[0];
    const y = rec[1];
    const p = rec.slice(3);
    let origPath: string | undefined;
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') origPath = parts[++i];

    const kind = classify(x, y);
    if (!kind) continue;
    const group: GroupId = kind === 'unversioned' ? 'unversioned' : kind === 'conflict' ? 'conflicts' : 'changes';
    const entry: FileEntry = { path: p, kind, group };
    if (origPath && kind === 'renamed') entry.origPath = origPath;
    entries.push(entry);
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return entries;
}

function classify(x: string, y: string): FileKind | null {
  if (x === '?' && y === '?') return 'unversioned';
  if (x === '!') return null;
  if (x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')) return 'conflict';
  if (x === 'R' || y === 'R') return 'renamed';
  if (x === 'A' || y === 'A' || x === 'C' || y === 'C') {
    // Added to the index and then deleted from disk: nothing changed relative to HEAD.
    return y === 'D' ? null : 'added';
  }
  if (x === 'D' || y === 'D') return 'deleted';
  return 'modified';
}
