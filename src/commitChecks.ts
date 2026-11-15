// Commit Checks of the commit dialog, as in JetBrains, done with what VS Code has. Before a commit, on the
// files to commit: Optimize imports (source.organizeImports), Cleanup (source.fixAll) and Reformat code (the
// file's formatter, on the changed lines when it can format a part) change and save them; then Analyze code
// (errors in the files, warnings in the changed lines, as the Problems have them) and Check TODO (TODO and
// FIXME in the changed lines) may stop the commit to review what they found.
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { findTodos, formatBlocks, guessIndentation, linesNotIn, type NumberedLine } from './checkText';
import type { ChangedLines, Git } from './git';
import { editorText } from './shared/hash';
import {
  CHECK_DESCRIPTIONS, CHECK_TITLES, NO_COMMIT_CHECKS, type CommitChecks, type FileEntry, type PartialContent,
} from './shared/protocol';
import { errorText } from './util';

const CHECKS_KEY = 'jbCommitPanel.commitChecks';
/** Larger (and binary) files are left out of the checks. */
const MAX_CHECK_BYTES = 2 * 1024 * 1024;
/** More files than this: only the ones already open are analyzed (opening them all would load the language servers). */
const MAX_OPENED_FOR_ANALYSIS = 200;
/** Diagnostics of a file just opened or changed: waited for up to this long... */
const DIAGNOSTICS_WAIT_MS = 5000;
/** ...or until none came for this long. */
const DIAGNOSTICS_QUIET_MS = 1500;
/** A formatter or code action that doesn't answer in this time is left out (the commit goes on). */
const CALL_TIMEOUT_MS = 20000;

export const anyCheck = (c: CommitChecks) => Object.values(c).some(Boolean);

/** Something a check found: an error or warning of the Problems, or a TODO item. */
export interface CheckFinding {
  kind: 'error' | 'warning' | 'todo';
  /** Repo-relative. */
  path: string;
  uri: vscode.Uri;
  range: vscode.Range;
  message: string;
}

export type CheckOutcome =
  | { proceed: true }
  /** Not committed: `summary` for the dialog's status line; `review` when the user wants to see the findings. */
  | { proceed: false; summary: string; review?: CheckFinding[] };

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const fullRange = (doc: vscode.TextDocument) => doc.validateRange(new vscode.Range(0, 0, doc.lineCount, 0));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** What the formatter is told about indentation: the editor's, else the settings (detected from the text, as VS Code does). */
function formattingOptions(doc: vscode.TextDocument): vscode.FormattingOptions {
  const editor = vscode.window.visibleTextEditors.find((e) => e.document === doc);
  const { tabSize, insertSpaces } = editor?.options ?? {};
  if (typeof tabSize === 'number' && typeof insertSpaces === 'boolean') return { tabSize, insertSpaces };
  const c = vscode.workspace.getConfiguration('editor', doc);
  const size = c.get<number>('tabSize', 4);
  const spaces = c.get<boolean>('insertSpaces', true);
  return c.get<boolean>('detectIndentation', true) ? guessIndentation(doc.getText(), size, spaces) : { tabSize: size, insertSpaces: spaces };
}

/** Languages whose extensions were brought up (see languageReady). */
const readyLanguages = new Set<string>();

/**
 * Brings up the extensions of a language that aren't running yet: VS Code starts them when a file of the
 * language opens, and their formatters and code actions register after that. Right after VS Code starts
 * (no file of the language opened yet) the checks would find nothing to do without this.
 */
async function languageReady(languageId: string): Promise<void> {
  if (readyLanguages.has(languageId)) return;
  readyLanguages.add(languageId);
  const pending = vscode.extensions.all.filter((e) => !e.isActive
    && ((e.packageJSON as { activationEvents?: string[] } | undefined)?.activationEvents ?? []).some((a) => a === `onLanguage:${languageId}` || a === 'onLanguage'));
  if (!pending.length) return;
  await Promise.race([Promise.all(pending.map((e) => Promise.resolve(e.activate()).then(undefined, () => undefined))), sleep(15000)]);
  await sleep(1500);
}

/** A VS Code command of the language features, given up on when it doesn't answer in time. */
async function call<T>(id: string, ...args: unknown[]): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      Promise.resolve(vscode.commands.executeCommand<T>(id, ...args)),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer in ${CALL_TIMEOUT_MS / 1000} s`)), CALL_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function applyEdits(doc: vscode.TextDocument, edits: vscode.TextEdit[]): Promise<void> {
  const edit = new vscode.WorkspaceEdit();
  edit.set(doc.uri, edits);
  if (!(await vscode.workspace.applyEdit(edit))) throw new Error('VS Code did not apply the changes');
}

export class CommitCheckRunner {
  constructor(private readonly git: () => Git, private readonly state: vscode.Memento) {}

  /** The checks kept for the workspace (JetBrains keeps them per project). */
  get stored(): CommitChecks {
    const saved = this.state.get<Partial<CommitChecks>>(CHECKS_KEY) ?? {};
    const out = { ...NO_COMMIT_CHECKS };
    for (const k of Object.keys(out) as Array<keyof CommitChecks>) out[k] = saved[k] === true;
    return out;
  }

  async store(checks: CommitChecks): Promise<void> {
    await this.state.update(CHECKS_KEY, checks);
  }

  /** The ⚙ of the panel's commit form: the checks to pick, like JetBrains' Commit Options. */
  async pick(): Promise<void> {
    const current = this.stored;
    const keys = Object.keys(CHECK_TITLES) as Array<keyof CommitChecks>;
    const picked = await vscode.window.showQuickPick(
      keys.map((k) => ({ label: CHECK_TITLES[k], detail: CHECK_DESCRIPTIONS[k], picked: current[k], key: k })),
      { canPickMany: true, title: 'Commit Checks', placeHolder: 'Run before each commit' },
    );
    if (!picked) return;
    const next = { ...NO_COMMIT_CHECKS };
    for (const p of picked) next[p.key] = true;
    await this.store(next);
  }

  /**
   * Runs the checks on the files to commit. Files committed in part are only looked at: changing them
   * would change what the user checked. `progress` gets what is being done now.
   */
  async run(root: string, files: FileEntry[], partial: PartialContent[], checks: CommitChecks, progress: (label: string) => void): Promise<CheckOutcome> {
    const parts = new Map(partial.map((p) => [p.path, p]));
    const targets = await this.textFiles(root, files);
    if (!targets.length) return { proceed: true };
    const whole = targets.filter((f) => !parts.has(f.path));
    // Like JetBrains: the documents are saved before the checks (a file committed in part stays as it is).
    await this.save(root, whole);
    const touched = new Set<string>();

    if (checks.optimizeImports || checks.cleanup || checks.reformat) {
      const editable = whole.filter((f) => f.kind !== 'conflict');
      const changed = checks.reformat ? await this.git().changedLines(root, editable.filter((f) => !isNew(f))) : null;
      for (const f of editable) {
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root, f.path))).then((d) => d, () => null);
        if (!doc) continue;
        const version = doc.version;
        try {
          await languageReady(doc.languageId);
          if (checks.optimizeImports) {
            progress('Optimizing imports…');
            await this.codeActions(doc, vscode.CodeActionKind.SourceOrganizeImports, true);
          }
          if (checks.cleanup) {
            progress('Cleaning up code…');
            await this.codeActions(doc, vscode.CodeActionKind.SourceFixAll, false);
          }
          if (checks.reformat) {
            progress('Reformatting code…');
            let lines: ChangedLines | 'whole' | undefined = isNew(f) || !changed ? 'whole' : changed.get(f.path);
            // The imports or fixes moved lines: the changed ones are found again.
            if (lines !== 'whole' && doc.version !== version) {
              await doc.save();
              lines = (await this.git().changedLines(root, [f]))?.get(f.path) ?? lines;
            }
            await this.reformat(doc, lines);
          }
        } catch (e) {
          vscode.window.setStatusBarMessage(`$(warning) Commit checks: ${f.path}: ${errorText(e)}`, 8000);
        }
        if (doc.version !== version) {
          touched.add(doc.uri.toString());
          if (doc.isDirty) await doc.save();
        }
      }
    }

    if (!checks.analyze && !checks.todo) return { proceed: true };
    progress(checks.analyze ? 'Analyzing code…' : 'Checking TODO…');
    const changed = await this.git().changedLines(root, targets.filter((f) => !isNew(f)));
    /** The added lines of a file, or 'all' for a new one (or everything, without a HEAD). */
    const addedOf = (f: FileEntry): ChangedLines | 'all' | undefined => (isNew(f) || !changed ? 'all' : changed.get(f.path));
    const findings: CheckFinding[] = [];

    if (checks.analyze) {
      const uris = targets.map((f) => vscode.Uri.file(path.join(root, f.path)));
      const diagnostics = await this.diagnostics(uris, touched);
      targets.forEach((f, i) => {
        const added = addedOf(f);
        const inChange = (line: number) => added === 'all' || !!added?.ranges.some(([a, b]) => line >= a && line <= b);
        for (const d of diagnostics.get(uris[i].toString()) ?? []) {
          const kind = d.severity === vscode.DiagnosticSeverity.Error ? 'error'
            : d.severity === vscode.DiagnosticSeverity.Warning && inChange(d.range.start.line + 1) ? 'warning' : null;
          if (!kind) continue;
          const message = `${d.message.split('\n')[0]}${d.source ? ` (${d.source})` : ''}`;
          findings.push({ kind, path: f.path, uri: uris[i], range: d.range, message });
        }
      });
    }

    if (checks.todo) {
      for (const f of targets) {
        const uri = vscode.Uri.file(path.join(root, f.path));
        let lines: NumberedLine[];
        const part = parts.get(f.path);
        if (part) {
          // What the commit takes of the file: the lines of its content that HEAD doesn't have.
          const head = await this.git().showHead(root, f.origPath ?? f.path, MAX_CHECK_BYTES).catch(() => null);
          lines = linesNotIn(head ? editorText(new TextDecoder('utf-8').decode(head)) : '', part.content);
        } else {
          const added = addedOf(f);
          if (added === 'all') {
            const text = editorText((await fs.readFile(uri.fsPath)).toString('utf8'));
            lines = text.split('\n').map((t, i) => ({ line: i + 1, text: t }));
          } else {
            lines = added?.added ?? [];
          }
        }
        for (const t of findTodos(f.path, lines)) {
          findings.push({ kind: 'todo', path: f.path, uri, range: new vscode.Range(t.line - 1, 0, t.line - 1, 0), message: t.text });
        }
      }
    }

    if (!findings.length) return { proceed: true };
    const order = { error: 0, warning: 1, todo: 2 };
    findings.sort((a, b) => order[a.kind] - order[b.kind] || a.path.localeCompare(b.path) || a.range.start.line - b.range.start.line);
    return this.ask(findings);
  }

  /** "Code analysis found …" with Review / Commit Anyway, as JetBrains asks after its checks. */
  private async ask(findings: CheckFinding[]): Promise<CheckOutcome> {
    const count = (kind: CheckFinding['kind']) => findings.filter((f) => f.kind === kind).length;
    const [errors, warnings, todos] = [count('error'), count('warning'), count('todo')];
    const analysis = [errors && plural(errors, 'error'), warnings && plural(warnings, 'warning')].filter(Boolean).join(' and ');
    const todo = todos ? `${plural(todos, 'TODO item')} in the changed lines` : '';
    const message = analysis && todo ? `Code analysis found ${analysis}, and there ${todos === 1 ? 'is' : 'are'} ${todo}.`
      : analysis ? `Code analysis found ${analysis} in the files to commit.`
        : `Found ${todo}.`;
    const label = { error: 'error', warning: 'warning', todo: 'TODO' };
    const shown = findings.slice(0, 10).map((f) => `${f.path}:${f.range.start.line + 1}  ${label[f.kind]}: ${f.message}`);
    if (findings.length > shown.length) shown.push(`…and ${findings.length - shown.length} more`);
    const answer = await vscode.window.showWarningMessage(message, { modal: true, detail: shown.join('\n') }, 'Review', 'Commit Anyway');
    if (answer === 'Commit Anyway') return { proceed: true };
    const summary = `Not committed: ${[analysis, todos ? plural(todos, 'TODO item') : ''].filter(Boolean).join(', ')}`;
    return { proceed: false, summary, review: answer === 'Review' ? findings : undefined };
  }

  /** Review: the findings to go to, one at a time (the commit dialog closes when a file opens). */
  async review(findings: CheckFinding[]): Promise<void> {
    const icons = { error: '$(error)', warning: '$(warning)', todo: '$(checklist)' };
    const pick = await vscode.window.showQuickPick(
      findings.map((f) => ({ label: `${icons[f.kind]} ${f.message}`, description: `${f.path}:${f.range.start.line + 1}`, finding: f })),
      { title: 'Commit Checks', placeHolder: 'Go to the problem; commit again when it is fixed', matchOnDescription: true },
    );
    if (pick) await vscode.window.showTextDocument(pick.finding.uri, { selection: pick.finding.range, preview: false });
  }

  /** The files there are to check: not deleted, not too large, not binary. */
  private async textFiles(root: string, files: FileEntry[]): Promise<FileEntry[]> {
    const out: FileEntry[] = [];
    for (const f of files) {
      if (f.kind === 'deleted') continue;
      const abs = path.join(root, f.path);
      const st = await fs.stat(abs).catch(() => null);
      if (!st?.isFile() || st.size > MAX_CHECK_BYTES) continue;
      const fh = await fs.open(abs, 'r').catch(() => null);
      if (!fh) continue;
      try {
        const buf = Buffer.alloc(Math.min(8000, st.size));
        await fh.read(buf, 0, buf.length, 0);
        if (!buf.includes(0)) out.push(f);
      } finally {
        await fh.close();
      }
    }
    return out;
  }

  private async save(root: string, files: FileEntry[]): Promise<void> {
    const paths = new Set(files.map((f) => path.join(root, f.path)));
    await Promise.all(vscode.workspace.textDocuments
      .filter((d) => d.isDirty && d.uri.scheme === 'file' && paths.has(d.uri.fsPath))
      .map((d) => d.save()));
  }

  /**
   * Applies the code actions of this kind the language features have for the whole file: the first one
   * (`first`: one Organize Imports is enough), or one of each (Fix All of every linter), asking again after
   * each since an action's edit is made for the text as it was.
   */
  private async codeActions(doc: vscode.TextDocument, kind: vscode.CodeActionKind, first: boolean): Promise<void> {
    const done = new Set<string>();
    const key = (a: vscode.CodeAction) => `${a.kind?.value}\0${a.title}`;
    for (let round = 0; round < 5; round++) {
      const actions = await call<Array<vscode.CodeAction | vscode.Command>>(
        'vscode.executeCodeActionProvider', doc.uri, fullRange(doc), kind.value, 5,
      ) ?? [];
      const next = actions
        .filter((a): a is vscode.CodeAction => typeof a.command !== 'string')
        .find((a) => !!a.kind && kind.contains(a.kind) && !a.disabled && !done.has(key(a)));
      if (!next) return;
      done.add(key(next));
      if (next.edit) await vscode.workspace.applyEdit(next.edit);
      // An action without an edit does its work in its command.
      else if (next.command) await call(next.command.command, ...(next.command.arguments ?? []));
      if (first) return;
    }
  }

  /**
   * Formats the changed lines (bottom up, so that an edit doesn't move the blocks above it). A formatter
   * that can't format a part of a file formats it all, as VS Code's format on save "modificationsIfAvailable".
   */
  private async reformat(doc: vscode.TextDocument, lines: ChangedLines | 'whole' | undefined): Promise<void> {
    if (!lines) return;
    const options = formattingOptions(doc);
    const blocks = lines === 'whole' ? [[1, doc.lineCount] as [number, number]] : formatBlocks(lines.ranges);
    let formatted = false;
    for (const [a, b] of [...blocks].reverse()) {
      const range = doc.validateRange(new vscode.Range(a - 1, 0, b - 1, Number.MAX_SAFE_INTEGER));
      const edits = await call<vscode.TextEdit[]>('vscode.executeFormatRangeProvider', doc.uri, range, options);
      if (edits?.length) {
        await applyEdits(doc, edits);
        formatted = true;
      }
    }
    if (formatted) return;
    // Nothing to do in the changed lines, or no formatter of parts: one that has something to do elsewhere
    // in the file tells the first case.
    if (lines !== 'whole') {
      const elsewhere = await call<vscode.TextEdit[]>('vscode.executeFormatRangeProvider', doc.uri, fullRange(doc), options);
      if (elsewhere?.length) return;
    }
    const edits = await call<vscode.TextEdit[]>('vscode.executeFormatDocumentProvider', doc.uri, options);
    if (edits?.length) await applyEdits(doc, edits);
  }

  /**
   * The diagnostics of these files once they are up to date: files that weren't open are opened (language
   * servers analyze open documents), and those and the `changed` ones are waited for a while.
   */
  private async diagnostics(uris: vscode.Uri[], changed: Set<string>): Promise<Map<string, readonly vscode.Diagnostic[]>> {
    const keys = new Set(uris.map(String));
    const waiting = new Set([...changed].filter((k) => keys.has(k)));
    let last = Date.now();
    const sub = vscode.languages.onDidChangeDiagnostics((e) => {
      for (const u of e.uris) {
        const k = u.toString();
        if (!keys.has(k)) continue;
        waiting.delete(k);
        last = Date.now();
      }
    });
    try {
      const open = new Set(vscode.workspace.textDocuments.map((d) => d.uri.toString()));
      if (uris.length <= MAX_OPENED_FOR_ANALYSIS) {
        const languages = new Set<string>();
        for (const uri of uris) {
          if (open.has(uri.toString())) continue;
          waiting.add(uri.toString());
          const doc = await vscode.workspace.openTextDocument(uri).then((d) => d, () => null);
          if (doc) languages.add(doc.languageId);
          else waiting.delete(uri.toString());
        }
        for (const id of languages) await languageReady(id);
      }
      last = Date.now();
      const start = Date.now();
      while (waiting.size && Date.now() - start < DIAGNOSTICS_WAIT_MS && Date.now() - last < DIAGNOSTICS_QUIET_MS) await sleep(100);
      // A second linter may follow the first one's diagnostics.
      if (Date.now() - last < 300) await sleep(300);
    } finally {
      sub.dispose();
    }
    return new Map(uris.map((u) => [u.toString(), vscode.languages.getDiagnostics(u)]));
  }
}

function isNew(f: FileEntry): boolean {
  return f.kind === 'added' || f.kind === 'unversioned';
}
