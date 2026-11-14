// The context menu of the files of a commit in the Log (its details pane), like JetBrains: Show Diff,
// Compare with Local, Compare Before with Local, Jump to Source, Open Repository Version, Revert and
// Cherry-Pick Selected Changes (into the working tree, nothing is committed), Create Patch…, Get from
// Revision, History up to Here, Copy Path. With several commits selected the files are their changes
// together, and each file goes between its own revisions.
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { CommitDiff } from './diffWindow';
import type { CombinedRevs, Git } from './git';
import type { FileRevision, GitLog } from './log';
import type { FileEntry, HistoryTarget } from './shared/protocol';
import { errorText, MAX_DIFF_BYTES } from './util';

/** Open Repository Version: a file as a revision has it, read-only. */
export const REVISION_SCHEME = 'jbcp-rev';
/** Files opened at once (Jump to Source, Open Repository Version). */
const MAX_OPEN = 20;

/** `data-vscode-context` of a row of the commit's files (LogView). */
export interface LogFileContext {
  /** The selected commit's hash, or the selected commits' hashes joined with commas. */
  key?: string;
  /** The files of the selected rows (a folder stands for its files). */
  paths?: string[];
}

export interface LogFilesHost {
  git(): Git;
  root(): string | undefined;
  readonly log: GitLog;
  showDiff(diff: CommitDiff): Promise<void>;
  openFile(relPath: string): Promise<void>;
  refresh(): Promise<void>;
  /** The Conflicts dialog, after changes that didn't apply cleanly. */
  resolveConflicts(): Promise<boolean>;
  /** The History tab (History up to Here). */
  showHistory(target: HistoryTarget): Promise<void>;
}

interface Resolved {
  root: string;
  /** "abc12345" or "3 commits". */
  label: string;
  files: FileRevision[];
}

const short = (rev: string) => rev.slice(0, 8);

export class LogFiles {
  constructor(private readonly host: LogFilesHost) {}

  /** Content of Open Repository Version documents. */
  readonly revisionProvider: vscode.TextDocumentContentProvider = {
    provideTextDocumentContent: async (uri) => {
      const q = revisionOf(uri);
      if (!q) return '';
      const buf = await this.host.git().showFile(q.root, q.rev, q.path, MAX_DIFF_BYTES * 4);
      return buf ? new TextDecoder('utf-8').decode(buf) : '';
    },
  };

  /** Show Diff: the diff window of the commit (or commits) at the first of these files. */
  async showDiff(c: LogFileContext | undefined): Promise<void> {
    const hashes = c?.key?.split(',').filter(Boolean) ?? [];
    if (!hashes.length) return;
    await this.host.log.handle({ type: 'logShowDiff', hash: hashes[0], path: c?.paths?.[0], ...(hashes.length > 1 ? { hashes } : {}) });
  }

  /**
   * Compare with Local: the files as the commit left them against the working tree; Compare Before
   * with Local: as they were before it.
   */
  async compareWithLocal(c: LogFileContext | undefined, before: boolean): Promise<void> {
    const r = await this.resolve(c);
    if (!r) return;
    const items = r.files.filter((f) => (before ? f.parent && f.entry.kind !== 'added' : f.entry.kind !== 'deleted'));
    if (!items.length) {
      const one = r.files.length === 1 ? path.basename(r.files[0].entry.path) : 'These files';
      void vscode.window.showInformationMessage(before ? `${one} didn't exist before ${r.label}.` : `${one} ${r.files.length === 1 ? 'is' : 'are'} deleted in ${r.label}.`);
      return;
    }
    const git = this.host.git();
    const files: FileEntry[] = [];
    const revs: Record<string, CombinedRevs> = {};
    for (const it of items) {
      const rev = before ? it.parent! : it.rev;
      const from = before ? it.entry.origPath ?? it.entry.path : it.entry.path;
      for (const e of await git.workingTreeChanges(r.root, rev, from === it.entry.path ? [from] : [from, it.entry.path])) {
        if (revs[e.path]) continue;
        files.push(e);
        revs[e.path] = { rev };
      }
    }
    // One commit: its hash (or its parent's); several: "3 commits" ("Before 3 commits").
    const single = !c?.key?.includes(',');
    const revLabel = single ? short(before ? items[0].parent! : items[0].rev) : before ? `Before ${r.label}` : r.label;
    if (!files.length) {
      void vscode.window.showInformationMessage(items.length === 1
        ? `${path.basename(items[0].entry.path)} is the same in ${revLabel} and the working tree.`
        : `These files are the same in ${revLabel} and the working tree.`);
      return;
    }
    const first = revs[files[0].path].rev;
    await this.host.showDiff({
      hash: first,
      parent: first,
      parentLabel: short(first),
      workingTree: true,
      title: files.length === 1 ? `${path.basename(files[0].path)}: ${revLabel} ↔ Working Tree` : `${revLabel} ↔ Working Tree`,
      files,
      revs,
      selected: files[0].path,
    });
  }

  /** Jump to Source (F4): the working files, those that are there. */
  async jumpToSource(c: LogFileContext | undefined): Promise<void> {
    const root = this.host.root();
    const paths = c?.paths ?? [];
    if (!root || !paths.length) return;
    const there: string[] = [];
    for (const p of paths) if (await exists(path.join(root, p))) there.push(p);
    if (!there.length) {
      void vscode.window.showInformationMessage(paths.length === 1 ? `${paths[0]} is not in the working tree.` : 'These files are not in the working tree.');
      return;
    }
    for (const p of there.slice(0, MAX_OPEN)) await this.host.openFile(p);
  }

  /** Open Repository Version: the files as the commit has them, read-only. */
  async openRevision(c: LogFileContext | undefined): Promise<void> {
    const r = await this.resolve(c);
    if (!r) return;
    const items = r.files.filter((f) => f.entry.kind !== 'deleted');
    if (!items.length) {
      void vscode.window.showInformationMessage(`${r.files.length === 1 ? path.basename(r.files[0].entry.path) : 'These files'} ${r.files.length === 1 ? 'is' : 'are'} deleted in ${r.label}.`);
      return;
    }
    const git = this.host.git();
    for (const it of items.slice(0, MAX_OPEN)) {
      const head = await git.showFile(r.root, it.rev, it.entry.path, 8000);
      if (head && head.subarray(0, 8000).includes(0)) {
        void vscode.window.showInformationMessage(`${path.basename(it.entry.path)} is a binary file.`);
        continue;
      }
      await vscode.window.showTextDocument(revisionUri(r.root, it.rev, it.entry.path), { preview: items.length === 1 });
    }
  }

  /**
   * Revert Selected Changes (undo them in the working tree) and Cherry-Pick Selected Changes (make them
   * there): nothing is committed. What doesn't apply cleanly goes to the Conflicts dialog.
   */
  async apply(c: LogFileContext | undefined, reverse: boolean): Promise<void> {
    const r = await this.resolve(c);
    if (!r) return;
    const what = reverse ? 'Revert Selected Changes' : 'Cherry-Pick Selected Changes';
    const git = this.host.git();
    const paths = [...new Set(r.files.flatMap((f) => (f.entry.origPath ? [f.entry.origPath, f.entry.path] : [f.entry.path])))];
    let result: 'applied' | 'conflicts';
    try {
      await saveDirty(r.root, paths);
      const patch = await git.revisionsPatch(r.root, r.files.map((f) => ({ path: f.entry.path, origPath: f.entry.origPath, parent: f.parent, rev: f.rev })));
      if (!patch.length) {
        void vscode.window.showInformationMessage(`No changes to ${reverse ? 'revert' : 'apply'}.`);
        return;
      }
      result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `${what}…` },
        () => git.applyPatch(r.root, patch, reverse, paths));
    } catch (e) {
      await this.host.refresh();
      void vscode.window.showErrorMessage(`${what} failed: ${errorText(e)}`);
      return;
    }
    // The Conflicts dialog only once Local Changes shows the result (see runGitAction).
    await this.host.refresh();
    const files = r.files.length === 1 ? path.basename(r.files[0].entry.path) : `${r.files.length} files`;
    if (result === 'conflicts') await this.host.resolveConflicts();
    else vscode.window.setStatusBarMessage(`$(check) ${reverse ? 'Reverted' : 'Applied'} the changes of ${files} from ${r.label}`, 4000);
  }

  /** Create Patch…: the changes of these files as one patch file. */
  async createPatch(c: LogFileContext | undefined): Promise<void> {
    const r = await this.resolve(c);
    if (!r) return;
    const name = r.files.length === 1 ? path.basename(r.files[0].entry.path) : r.label.replace(/ /g, '-');
    const target = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(path.join(r.root, `${name}.patch`)),
      filters: { Patch: ['patch', 'diff'] },
      title: 'Create Patch',
    });
    if (!target) return;
    try {
      const patch = await this.host.git().revisionsPatch(r.root, r.files.map((f) => ({ path: f.entry.path, origPath: f.entry.origPath, parent: f.parent, rev: f.rev })));
      await fs.writeFile(target.fsPath, patch);
      vscode.window.setStatusBarMessage(`$(check) Saved ${path.basename(target.fsPath)}`, 4000);
    } catch (e) {
      void vscode.window.showErrorMessage(errorText(e));
    }
  }

  /** Get from Revision: the working files become what the commit has (deleted where it deleted them). */
  async getFromRevision(c: LogFileContext | undefined): Promise<void> {
    const r = await this.resolve(c);
    if (!r) return;
    const name = r.files.length === 1 ? path.basename(r.files[0].entry.path) : `${r.files.length} files`;
    const answer = await vscode.window.showWarningMessage(`Get ${name} from ${r.label}?`, {
      modal: true,
      detail: `Local changes to ${r.files.length === 1 ? 'it' : 'them'} are replaced with the version from ${r.label}; a file deleted there is deleted.`,
    }, 'Get');
    if (answer !== 'Get') return;
    const byRev = new Map<string, string[]>();
    for (const f of r.files) byRev.set(f.rev, [...(byRev.get(f.rev) ?? []), f.entry.path]);
    try {
      await saveDirty(r.root, r.files.map((f) => f.entry.path));
      for (const [rev, paths] of byRev) await this.host.git().restoreFrom(r.root, rev, paths);
      vscode.window.setStatusBarMessage(`$(check) Got ${name} from ${r.label}`, 4000);
    } catch (e) {
      void vscode.window.showErrorMessage(`Get from Revision failed: ${errorText(e)}`);
    } finally {
      await this.host.refresh();
    }
  }

  /** History up to Here: the History tab of this file from this commit back. */
  async historyUpToHere(c: LogFileContext | undefined): Promise<void> {
    const r = await this.resolve(c);
    const f = r?.files[0];
    if (f) await this.host.showHistory({ path: f.entry.path, rev: f.rev });
  }

  async copyPaths(c: LogFileContext | undefined, absolute: boolean): Promise<void> {
    const root = this.host.root();
    const paths = c?.paths ?? [];
    if (!root || !paths.length) return;
    await vscode.env.clipboard.writeText(paths.map((p) => (absolute ? path.join(root, p) : p)).join('\n'));
    vscode.window.setStatusBarMessage('$(copy) Copied', 2000);
  }

  private async resolve(c: LogFileContext | undefined): Promise<Resolved | undefined> {
    if (!c?.key || !c.paths?.length) return undefined;
    try {
      const r = await this.host.log.revisionsOf(c.key, c.paths);
      return r?.files.length ? r : undefined;
    } catch (e) {
      void vscode.window.showErrorMessage(errorText(e));
      return undefined;
    }
  }
}

/**
 * A file as a revision has it: shown as "cameras (abc12345).py", so the tab says which revision it is
 * and the extension still picks the language.
 */
export function revisionUri(root: string, rev: string, relPath: string): vscode.Uri {
  const ext = path.posix.extname(relPath);
  const dir = path.posix.dirname(relPath);
  const shown = `${path.posix.basename(relPath, ext)} (${short(rev)})${ext}`;
  return vscode.Uri.from({
    scheme: REVISION_SCHEME,
    path: `/${dir === '.' ? shown : `${dir}/${shown}`}`,
    query: JSON.stringify({ root, rev, path: relPath }),
  });
}

function revisionOf(uri: vscode.Uri): { root: string; rev: string; path: string } | undefined {
  try {
    const q = JSON.parse(uri.query) as { root?: unknown; rev?: unknown; path?: unknown };
    return typeof q.root === 'string' && typeof q.rev === 'string' && typeof q.path === 'string' ? { root: q.root, rev: q.rev, path: q.path } : undefined;
  } catch {
    return undefined;
  }
}

/** Open documents with unsaved edits are saved first, so they reload what git writes to disk. */
async function saveDirty(root: string, paths: string[]): Promise<void> {
  const wanted = new Set(paths.map((p) => path.join(root, p)));
  await Promise.all(vscode.workspace.textDocuments
    .filter((d) => d.isDirty && d.uri.scheme === 'file' && wanted.has(d.uri.fsPath))
    .map((d) => d.save()));
}

function exists(file: string): Promise<boolean> {
  return fs.access(file).then(() => true, () => false);
}
