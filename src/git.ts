// Thin wrapper around the git CLI. No `vscode` import here, so it can be tested in plain Node.
import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { FileEntry, FileKind, GroupId } from './shared/protocol';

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
  input?: string;
  /** Kill the process and fail once stdout grows beyond this many bytes. */
  maxBytes?: number;
}

export class Git {
  constructor(readonly gitPath: string = 'git') {}

  run(cwd: string, args: string[], opts: RunOptions = {}): Promise<GitResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.gitPath, args, {
        cwd,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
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
  async showHead(root: string, relPath: string, maxBytes: number): Promise<Buffer | null> {
    try {
      return (await this.run(root, ['cat-file', 'blob', `HEAD:${relPath}`], { maxBytes })).stdout;
    } catch (e) {
      if (e instanceof GitError && e.message === 'Output too large') throw e;
      return null;
    }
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
      // A merge / cherry-pick / revert can't be committed partially: stage the selection, commit the index.
      if (pathspecs.length) {
        await this.run(root, [...literal, 'add', '-A', ...fromStdin], { input: pathspecs.join('\0') });
      }
      await this.run(root, ['commit', '-m', message, ...extra]);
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
