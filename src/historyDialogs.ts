// Dialogs that only collect an answer, modal windows above VS Code like the JetBrains ones: the Log's
// Edit Commit Message (F2) and Interactive Rebase (pick / reword / squash / fixup / drop and the order of
// the commits), and small forms (Stash Changes, Unstash Changes, Edit Remote). Git runs elsewhere.
import * as vscode from 'vscode';
import type { HistoryRange } from './git';
import { ModalSize, ModalWindow, type Size } from './modal';
import type { FormQuestion, FormValues, FromWebview, RebaseCommit, RebaseStep, ToWebview, ViewKind } from './shared/protocol';

export interface DialogHost {
  readonly globalState: vscode.Memento;
  webviewOptions(): vscode.WebviewOptions;
  html(webview: vscode.Webview, kind: ViewKind): string;
}

interface AskOptions<Q, A> {
  viewType: string;
  uri: vscode.Uri;
  kind: ViewKind;
  sizeKey: string;
  /** The size it opens at (and the user's size, kept); or the size for a question, nothing kept. */
  size: Size | ((question: Q) => Size);
  /** What the webview shows for a question. */
  init(question: Q): ToWebview;
  /** The answer in a message from the webview (undefined: the message isn't one). */
  answer(m: FromWebview): A | undefined;
}

/** A modal window that answers one question at a time; a new question replaces the open one. */
class AskWindow<Q, A> implements vscode.Disposable {
  readonly window: ModalWindow;
  private pending?: { question: Q; resolve: (answer: A | undefined) => void };

  constructor(host: DialogHost, o: AskOptions<Q, A>) {
    this.window = new ModalWindow({
      viewType: o.viewType,
      uri: o.uri,
      size: typeof o.size === 'function'
        ? { get: () => (o.size as (q: Q) => Size)(this.pending!.question), remember: async () => {} }
        : new ModalSize(host.globalState, o.sizeKey, o.size),
      webviewOptions: () => host.webviewOptions(),
      html: (webview) => host.html(webview, o.kind),
      onReady: () => {
        if (this.pending) this.window.post(o.init(this.pending.question));
      },
      onMessage: (m) => {
        const answer = o.answer(m);
        if (answer !== undefined) this.answer(answer);
      },
      onClose: () => this.settle(undefined),
    });
  }

  /** Resolves with the answer, or undefined when the window is cancelled or closed. */
  ask(title: string, question: Q): Promise<A | undefined> {
    this.settle(undefined);
    return new Promise((resolve) => {
      this.pending = { question, resolve };
      void this.window.open(title);
    });
  }

  /** OK with this answer: the dialog's own button, or the smoke test. */
  answer(answer: A): boolean {
    if (!this.pending) return false;
    this.settle(answer);
    this.window.close();
    return true;
  }

  dispose(): void {
    this.settle(undefined);
    this.window.dispose();
  }

  private settle(answer: A | undefined): void {
    const pending = this.pending;
    this.pending = undefined;
    pending?.resolve(answer);
  }
}

/** Edit Commit Message: a text area with the message, OK and Cancel. */
export class MessageDialog extends AskWindow<{ hint: string; message: string }, string> {
  static readonly viewType = 'jbCommitPanel.messageDialog';

  constructor(host: DialogHost) {
    super(host, {
      viewType: MessageDialog.viewType,
      uri: vscode.Uri.from({ scheme: 'jbcp-message', path: '/Edit Commit Message' }),
      kind: 'message',
      sizeKey: 'jbCommitPanel.messageDialogSize',
      size: { width: 640, height: 420 },
      init: (q) => ({ type: 'messageInit', hint: q.hint, message: q.message }),
      answer: (m) => (m.type === 'messageOk' ? m.message : undefined),
    });
  }
}

/**
 * Interactive Rebase: the commits from the selected one up to HEAD, what to do with each, their order;
 * `steps` (oldest first) is the plan it starts from (autosquash), otherwise everything is picked.
 */
export class RebaseDialog extends AskWindow<{ commits: RebaseCommit[]; from: string; steps?: RebaseStep[] }, RebaseStep[]> {
  static readonly viewType = 'jbCommitPanel.rebaseDialog';

  constructor(host: DialogHost) {
    super(host, {
      viewType: RebaseDialog.viewType,
      uri: vscode.Uri.from({ scheme: 'jbcp-rebase', path: '/Interactive Rebase' }),
      kind: 'rebase',
      sizeKey: 'jbCommitPanel.rebaseDialogSize',
      size: { width: 900, height: 600 },
      init: (q) => ({ type: 'rebaseInit', commits: q.commits, from: q.from, steps: q.steps }),
      answer: (m) => (m.type === 'rebaseStart' ? m.steps : undefined),
    });
  }

  /** The range as the dialog lists it: newest first, like the Log. */
  static commits(range: HistoryRange): RebaseCommit[] {
    const pushed = new Set(range.pushed);
    return [...range.commits].reverse().map((c) => ({ ...c, message: range.messages[c.hash] ?? c.subject, pushed: pushed.has(c.hash) }));
  }
}

/** A small form: a hint, lines of text and checkboxes, OK and Cancel (Stash Changes, Unstash Changes, Edit Remote). */
export class FormDialog extends AskWindow<FormQuestion, FormValues> {
  static readonly viewType = 'jbCommitPanel.formDialog';

  constructor(host: DialogHost) {
    super(host, {
      viewType: FormDialog.viewType,
      uri: vscode.Uri.from({ scheme: 'jbcp-form', path: '/Form' }),
      kind: 'form',
      sizeKey: 'jbCommitPanel.formDialogSize',
      size: (q) => FormDialog.sizeOf(q),
      init: (q) => ({ type: 'formInit', ...q }),
      answer: (m) => (m.type === 'formOk' ? m.values : undefined),
    });
  }

  /** As big as its fields need (JetBrains' dialogs fit their content): rows of fixed height, the longest label. */
  static sizeOf(q: FormQuestion): Size {
    let height = 12 + (q.hint ? 30 : 0);
    let chars = (q.hint ?? '').length;
    for (const f of q.fields) {
      if (f.kind === 'choice') {
        height += (f.label ? 30 : 0) + f.options.length * 30;
        chars = Math.max(chars, ...f.options.map((o) => o.label.length + 3));
      } else {
        height += f.kind === 'check' ? 30 : 36;
        chars = Math.max(chars, f.label.length + (f.kind === 'check' ? 3 : 24));
      }
    }
    // The buttons, some air, VS Code's title bar of the modal window.
    height += 50 + 24 + 35;
    return { width: Math.round(Math.min(760, Math.max(520, chars * 7.4 + 70))), height: Math.max(200, height) };
  }
}
