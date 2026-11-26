// Keeps the changes list in sync with git for the Local Changes panel and the Commit Changes dialog,
// serves diffs and runs commit / push / rollback.
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { anyCheck, type CheckOutcome, CommitCheckRunner } from './commitChecks';
import { ConflictsDialog } from './conflicts';
import { filesWithConflictMarkers, Git, isInSequencerState, type OperationState, type PartialFile } from './git';
import { getGitApi, type GitAPI } from './gitApi';
import { DiffWindow } from './diffWindow';
import { FileHistory } from './history';
import { IconResolver } from './icons';
import { GitLog } from './log';
import { LogActions } from './logActions';
import { LogFiles } from './logFiles';
import { StashController } from './stash';
import { modalEditorsEnabled, ModalSize, openModalEditor } from './modal';
import { PushDialog } from './push';
import { FormDialog, MessageDialog, RebaseDialog } from './historyDialogs';
import { BranchesPopup } from './branchesPopup';
import { Patches } from './patches';
import { Remotes } from './remotes';
import { UpdateActions } from './updates';
import { editorText, textHash } from './shared/hash';
import { autosquashMessage } from './shared/messages';
import type {
  CommitChecks, CommitRequest, DialogPrefs, DiffMessage, FileEntry, FixupTarget, FromWebview, PartialContent, StateMessage, SyntaxPalette,
  ToWebview, ViewKind,
} from './shared/protocol';
import { loadSyntaxPalette } from './theme';
import {
  errorText, firstLine, makeDiff, MAX_DIFF_BYTES, messageRulesSetting, minimalEdit, readWorkingFile, realPath, webviewHtml,
} from './util';

const MAX_UNVERSIONED = 2000;
/** Larger files are shown in the diff but not edited there. */
const MAX_EDIT_BYTES = 1024 * 1024;
const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const lf = (s: string) => s.replace(/\r\n/g, '\n');
const MAX_HISTORY = 20;
const REPO_KEY = 'jbCommitPanel.repo';
const DRAFT_KEY = 'jbCommitPanel.draft';
const HISTORY_KEY = 'jbCommitPanel.messageHistory';
const DIALOG_PREFS_KEY = 'jbCommitPanel.dialogPrefs';
export const HEAD_SCHEME = 'jbcp-head';
/** The "file" the Commit Changes custom editor is opened for; its name becomes the dialog title. */
const DIALOG_URI = vscode.Uri.from({ scheme: 'jbcp-commit', path: '/Commit Changes' });
const DIALOG_SIZE_KEY = 'jbCommitPanel.dialogSize';
/** About the JetBrains Commit Changes dialog on a 14" MacBook. VS Code shrinks it to fit the window. */
const DEFAULT_DIALOG_SIZE = { width: 1000, height: 700 };
/** JetBrains' "Use non-modal commit interface": commit form and checkboxes right in the panel. */
export const NON_MODAL_SETTING = 'jbCommitPanel.nonModalCommit';

/** Queued messages of these types are replaced by newer ones instead of piling up. */
const LATEST_ONLY = new Set<ToWebview['type']>(['state', 'palette', 'config', 'busy']);
/** Queued messages that `ready` sends again anyway, in their current form. */
const RESENT_ON_READY = new Set<ToWebview['type']>(['state', 'palette', 'config', 'include']);

/** Context object VS Code passes to webview context-menu commands (from `data-vscode-context`). */
export interface RowContext {
  webviewSection?: 'file' | 'node';
  nodeKind?: 'group' | 'dir';
  path?: string;
  group?: string;
  dir?: string;
  /** Several rows selected: all their files (set by the tree on right-click). */
  paths?: string[];
}

/** A webview that shows the changes: the panel view or the commit dialog. */
interface Client {
  readonly kind: ViewKind;
  readonly webview: vscode.Webview;
  readonly visible: boolean;
  /** Set once the webview script has loaded; messages posted before that wait in `pending`. */
  ready: boolean;
  pending: ToWebview[];
  lastDiff?: { path: string; requestId: number };
  liveDiffTimer?: NodeJS.Timeout;
  /** Working-tree text (LF) each editable diff was sent with: an edit from the webview starts from it. */
  diffText: Map<string, string>;
  /** Edits of working files from its diff, one after another; a commit waits for them. */
  edits: Promise<void>;
}

/** The working text a partial commit was made from is no longer there: the dialog shows that file again. */
class StalePartial extends Error {
  constructor(readonly path: string) {
    super(`${path} changed after its changes were checked. Check them again and commit.`);
  }
}

/** HEAD's side of a partial commit: UTF-8 that decodes back to the same bytes, one kind of line ends, no lone \r. */
function cleanText(bytes: Buffer, text: string): boolean {
  const body = bytes.subarray(0, 3).equals(UTF8_BOM) ? bytes.subarray(3) : bytes;
  if (text.includes('\0') || !Buffer.from(text, 'utf8').equals(body)) return false;
  return text.includes('\r\n') ? !/\r(?!\n)|(?<!\r)\n/.test(text) : !text.includes('\r');
}

async function hasBom(abs: string): Promise<boolean> {
  const fh = await fs.open(abs, 'r').catch(() => null);
  if (!fh) return false;
  try {
    const buf = Buffer.alloc(3);
    const { bytesRead } = await fh.read(buf, 0, 3, 0);
    return bytesRead === 3 && buf.equals(UTF8_BOM);
  } finally {
    await fh.close();
  }
}

/** A working-tree file as text the diff can edit (see LocalChangesView.workingText). */
interface WorkingText {
  /** With LF line ends, like the diff editor has it. */
  text: string;
  eol: '\n' | '\r\n';
  bom: boolean;
  /** An open document with unsaved changes: edits go into it, not to the disk. */
  doc?: vscode.TextDocument;
}

function makeClient(kind: ViewKind, webview: vscode.Webview, isVisible: () => boolean): Client {
  return {
    kind,
    webview,
    get visible() {
      try {
        return isVisible();
      } catch {
        return false; // a disposed panel throws
      }
    },
    ready: false,
    pending: [],
    diffText: new Map(),
    edits: Promise.resolve(),
  };
}

interface Dialog {
  panel: vscode.WebviewPanel;
  client: Client;
  /** A custom editor (normally in the modal editor part) or, as a fallback, a plain webview tab. */
  kind: 'editor' | 'tab';
  /** Shown in the modal editor part (not a tab), so its size is the dialog size worth remembering. */
  modal: boolean;
  /** Files to check when the dialog (re)opens; null means everything in Changes. */
  included: string[] | null;
  /** Opened with "Commit and Push" (⌥⌘K): that becomes the default button. */
  push: boolean;
  /** Fixup… / Squash Into… (Log): the dialog makes a fixup / squash commit for this commit. */
  fixup: FixupTarget | null;
}

/** Commit message typed in the dialog, kept when the dialog is closed without committing. */
interface Draft {
  message: string;
  author: string;
}

export class LocalChangesView implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly viewId = 'jbCommitPanel.localChanges';
  static readonly dialogViewType = 'jbCommitPanel.commitDialog';

  private panelClient?: Client;
  private dialog?: Dialog;
  /** What the dialog being opened as a custom editor should check (picked up in resolveCustomEditor). */
  private dialogRequest?: { included: string[] | null; push: boolean; fixup: FixupTarget | null };
  private readonly disposables: vscode.Disposable[] = [];
  private repoDisposables: vscode.Disposable[] = [];
  private git = new Git();
  private api?: GitAPI;
  private repos: string[] = [];
  private root?: string;
  private gitDir?: string;
  private files: FileEntry[] = [];
  private byPath = new Map<string, FileEntry>();
  private truncated = 0;
  private head: { branch: string | null; short: string | null } = { branch: null, short: null };
  private merging = false;
  private operation: OperationState | null = null;
  /** .git/SQUASH_MSG of a squash merge waiting for its commit, without comment lines. */
  private squashMessage = '';
  private error?: string;
  private palette: SyntaxPalette = {};
  private readonly icons = new IconResolver();
  private readonly initialized: Promise<void>;
  private refreshTimer?: NodeJS.Timeout;
  private refreshing = false;
  private refreshQueued = false;
  private stale = true;
  private busy = false;
  private readonly dialogSize: ModalSize;
  /** Log tab of the panel. */
  readonly log: GitLog;
  /** What the Log posts while the smoke test hands it a message (`logMessage`). */
  private logCapture?: ToWebview[];
  /** Modal diff window for the files of a commit. */
  readonly diffWindow: DiffWindow;
  /** Branch and commit actions of the Log. */
  readonly actions: LogActions;
  /** The context menu of the files of a commit in the Log. */
  readonly logFiles: LogFiles;
  /** Show History (the History tab), Compare with Revision… / Branch…. */
  readonly history: FileHistory;
  /** Stash tab of the panel. */
  readonly stash: StashController;
  /** Push Commits dialog (⇧⌘K). */
  readonly pushDialog: PushDialog;
  /** Edit Commit Message and Interactive Rebase dialogs of the Log. */
  readonly messageDialog: MessageDialog;
  readonly rebaseDialog: RebaseDialog;
  /** Conflicts dialog: Accept Yours / Theirs, Merge…. */
  readonly conflicts: ConflictsDialog;
  /** Commit Checks: Reformat code, Optimize imports, Cleanup, Analyze code, Check TODO. */
  readonly checks: CommitCheckRunner;
  /** Small form dialogs: Stash Changes, Unstash Changes, Define / Edit Remote. */
  readonly formDialog: FormDialog;
  /** Create Patch… / Copy as Patch to Clipboard, Apply Patch… / from Clipboard. */
  readonly patches: Patches;
  /** Manage Remotes…, and the menu of a remote in the Branches pane. */
  readonly remotes: Remotes;
  /** Update Project…, Pull…, Merge…. */
  readonly updates: UpdateActions;
  /** The Git Branches popup. */
  readonly branches: BranchesPopup;
  /** The current branch in the status bar, opening the Git Branches popup (jbCommitPanel.branchInStatusBar). */
  private readonly branchItem: vscode.StatusBarItem;

  constructor(private readonly ctx: vscode.ExtensionContext) {
    this.dialogSize = new ModalSize(ctx.globalState, DIALOG_SIZE_KEY, DEFAULT_DIALOG_SIZE);
    this.checks = new CommitCheckRunner(() => this.git, ctx.workspaceState);
    const dialogHost = {
      globalState: ctx.globalState,
      webviewOptions: () => this.webviewOptions(),
      html: (webview: vscode.Webview, kind: ViewKind) => this.html(webview, kind),
    };
    this.messageDialog = new MessageDialog(dialogHost);
    this.rebaseDialog = new RebaseDialog(dialogHost);
    this.formDialog = new FormDialog(dialogHost);
    this.patches = new Patches({
      git: () => this.git,
      root: () => this.root,
      gitDir: async (root) => (root === this.root && this.gitDir) || this.git.gitDir(root),
      refresh: () => this.refresh(),
      resolveConflicts: () => this.conflicts.showAfterOperation(),
    });
    this.remotes = new Remotes({
      git: () => this.git,
      root: () => this.root,
      repo: () => this.apiRepo(),
      refresh: () => this.refresh(),
      showLocalChanges: () => this.showTab('changes'),
      resolveConflicts: () => this.conflicts.showAfterOperation(),
      askForm: (title, q, check) => this.formDialog.ask(title, q, check),
    });
    this.conflicts = new ConflictsDialog({
      git: () => this.git,
      root: () => this.root,
      icons: this.icons,
      globalState: ctx.globalState,
      webviewOptions: () => this.webviewOptions(),
      html: (webview) => this.html(webview, 'conflicts'),
      refresh: () => this.refresh(),
      closeOtherModals: () => {
        if (this.dialog?.modal) this.dialog.panel.dispose();
        this.diffWindow.closeModal();
        this.pushDialog.closeModal();
        this.messageDialog.window.closeModal();
        this.rebaseDialog.window.closeModal();
        this.formDialog.window.closeModal();
      },
      continueOperation: () => this.actions.continueOperation(),
      commitMerge: () => this.commitCommand(),
    });
    this.diffWindow = new DiffWindow({
      git: () => this.git,
      root: () => this.root,
      icons: this.icons,
      palette: () => this.palette,
      globalState: ctx.globalState,
      webviewOptions: () => this.webviewOptions(),
      html: (webview) => this.html(webview, 'diff'),
      openFile: (relPath) => this.openFile(relPath),
    });
    this.log = new GitLog({
      git: () => this.git,
      root: () => this.root,
      icons: this.icons,
      post: (m) => {
        this.logCapture?.push(m);
        if (this.panelClient) this.postTo(this.panelClient, m);
      },
      panelUri: (u) => this.panelClient?.webview.asWebviewUri(u).toString() ?? u.toString(),
      showDiff: (diff) => this.diffWindow.show(diff),
      state: ctx.workspaceState,
      askForm: (title, q, check) => this.formDialog.ask(title, q, check),
    });
    this.actions = new LogActions({
      git: () => this.git,
      root: () => this.root,
      repo: () => this.apiRepo(),
      refresh: () => this.refresh(),
      setDraftMessage: (message) => this.setDraftMessage(message),
      showLocalChanges: () => this.showTab('changes'),
      resolveConflicts: () => this.conflicts.showAfterOperation(),
      editMessage: (hint, message, title = 'Edit Commit Message') => this.messageDialog.ask(title, { hint, message }),
      chooseRebase: (title, range, from, plan) => this.rebaseDialog.ask(title, { commits: RebaseDialog.commits(range), from, steps: plan }),
    });
    this.logFiles = new LogFiles({
      git: () => this.git,
      root: () => this.root,
      log: this.log,
      showDiff: (diff) => this.diffWindow.show(diff),
      openFile: (relPath) => this.openFile(relPath),
      refresh: () => this.refresh(),
      resolveConflicts: () => this.conflicts.showAfterOperation(),
      showHistory: (target) => this.history.open(target),
    });
    this.history = new FileHistory({
      git: () => this.git,
      root: () => this.root,
      locate: (uri) => this.locate(uri),
      logFiles: this.logFiles,
      post: (m) => {
        if (this.panelClient) this.postTo(this.panelClient, m);
      },
      showPanel: async () => {
        await vscode.commands.executeCommand(`${LocalChangesView.viewId}.focus`);
      },
      revealInLog: async (hash) => {
        await this.showTab('log');
        if (this.panelClient) this.postTo(this.panelClient, { type: 'logNavigate', hash, to: 'self' });
      },
      showDiff: (diff) => this.diffWindow.show(diff),
    });
    this.stash = new StashController({
      git: () => this.git,
      root: () => this.root,
      icons: this.icons,
      post: (m) => {
        if (this.panelClient) this.postTo(this.panelClient, m);
      },
      panelUri: (u) => this.panelClient?.webview.asWebviewUri(u).toString() ?? u.toString(),
      files: () => this.files,
      refresh: () => this.refresh(),
      showDiff: (diff) => this.diffWindow.show(diff),
      showLocalChanges: () => this.showTab('changes'),
      resolveConflicts: () => this.conflicts.showAfterOperation(),
      askForm: (title, q, check) => this.formDialog.ask(title, q, check),
    });
    this.pushDialog = new PushDialog({
      git: () => this.git,
      root: () => this.root,
      repo: () => this.apiRepo(),
      icons: this.icons,
      palette: () => this.palette,
      globalState: ctx.globalState,
      webviewOptions: () => this.webviewOptions(),
      html: (webview) => this.html(webview, 'push'),
      openFile: (relPath) => this.openFile(relPath),
      refresh: () => this.refresh(),
      showLocalChanges: () => this.showTab('changes'),
      resolveConflicts: () => this.conflicts.showAfterOperation(),
      closeOtherModals: () => {
        if (this.dialog?.modal) this.dialog.panel.dispose();
        this.diffWindow.closeModal();
        this.messageDialog.window.closeModal();
        this.rebaseDialog.window.closeModal();
        this.conflicts.window.closeModal();
        this.formDialog.window.closeModal();
      },
    });
    this.updates = new UpdateActions({
      git: () => this.git,
      root: () => this.root,
      repo: () => this.apiRepo(),
      refresh: () => this.refresh(),
      showLocalChanges: () => this.showTab('changes'),
      resolveConflicts: () => this.conflicts.showAfterOperation(),
      askForm: (title, q, check) => this.formDialog.ask(title, q, check),
      state: ctx.workspaceState,
      favorites: async () => (this.root ? this.log.favoritesOf(await this.git.refs(this.root)) : []),
    });
    this.branches = new BranchesPopup({
      git: () => this.git,
      root: () => this.root,
      actions: this.actions,
      updates: this.updates,
      favorites: (refs) => this.log.favoritesOf(refs),
      toggleFavorite: (ref) => this.log.toggleFavorite(ref),
      commit: () => this.commitCommand(),
      push: (branch) => this.pushDialog.show(branch),
      compareWithCurrent: (t) => this.compareWithCurrent(t),
      showWorkingTreeDiff: (rev, label) => this.showWorkingTreeDiff(rev, label),
    });
    this.branchItem = vscode.window.createStatusBarItem('jbCommitPanel.branch', vscode.StatusBarAlignment.Left, 1000);
    this.branchItem.name = 'Git Branches (JB style)';
    this.branchItem.command = 'jbCommitPanel.branches';
    this.branchItem.tooltip = 'Git Branches';
    this.initialized = this.init();
  }

  /** The status bar item of the current branch, when the setting asks for it. */
  private updateBranchItem(): void {
    const on = vscode.workspace.getConfiguration('jbCommitPanel').get<boolean>('branchInStatusBar', false);
    const name = this.head.branch ?? this.head.short;
    if (!on || !this.root || !name) {
      this.branchItem.hide();
      return;
    }
    this.branchItem.text = `$(git-branch) ${name}`;
    this.branchItem.show();
  }

  private apiRepo() {
    return this.root ? this.api?.getRepository(vscode.Uri.file(this.root)) ?? undefined : undefined;
  }

  private async init(): Promise<void> {
    this.api = await getGitApi();
    if (this.api?.git.path) this.git = new Git(this.api.git.path);
    if (this.api) {
      this.disposables.push(
        this.api.onDidOpenRepository(() => void this.discover()),
        this.api.onDidCloseRepository(() => void this.discover()),
      );
    }
    this.disposables.push(
      vscode.workspace.onDidChangeWorkspaceFolders(() => void this.discover()),
      vscode.window.onDidChangeActiveColorTheme(() => void this.reloadTheme()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('workbench.iconTheme')) void this.reloadTheme();
        if (e.affectsConfiguration(NON_MODAL_SETTING) && this.panelClient) {
          this.postTo(this.panelClient, { type: 'config', nonModalCommit: this.nonModal });
        }
        if (e.affectsConfiguration('jbCommitPanel.branchInStatusBar')) this.updateBranchItem();
        if (e.affectsConfiguration('jbCommitPanel.commitMessage')) {
          for (const c of this.clients()) this.postTo(c, { type: 'messageRules', rules: messageRulesSetting() });
        }
      }),
      vscode.window.onDidChangeWindowState((s) => {
        if (s.focused) this.scheduleRefresh(100);
      }),
      vscode.workspace.onDidChangeTextDocument((e) => this.onDocumentChanged(e.document)),
    );
    await Promise.all([this.loadTheme(), this.discover(false)]);
  }

  private get nonModal(): boolean {
    return vscode.workspace.getConfiguration().get<boolean>(NON_MODAL_SETTING, false);
  }

  private clients(): Client[] {
    const out: Client[] = [];
    if (this.panelClient) out.push(this.panelClient);
    if (this.dialog) out.push(this.dialog.client);
    return out;
  }

  // ------------------------------------------------------------ webviews

  async resolveWebviewView(view: vscode.WebviewView): Promise<void> {
    const client = makeClient('panel', view.webview, () => view.visible);
    this.panelClient = client;
    await this.initialized;
    view.webview.options = this.webviewOptions();
    view.webview.html = this.html(view.webview, 'panel');
    view.webview.onDidReceiveMessage((m: FromWebview) => void this.onMessage(m, client), null, this.disposables);
    view.onDidChangeVisibility(() => {
      if (view.visible && this.stale) this.scheduleRefresh(0);
    }, null, this.disposables);
    view.onDidDispose(() => {
      if (client.liveDiffTimer) clearTimeout(client.liveDiffTimer);
      if (this.panelClient === client) this.panelClient = undefined;
    }, null, this.disposables);
  }

  private webviewOptions(): vscode.WebviewOptions {
    return {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.ctx.extensionUri, 'media'), ...this.icons.resourceRoots],
    };
  }

  /** After an icon theme change. Only when the roots really changed: new options reload the webview. */
  private applyWebviewOptions(): void {
    const options = this.webviewOptions();
    const roots = (o: vscode.WebviewOptions) => (o.localResourceRoots ?? []).map(String).join('\n');
    for (const c of this.clients()) {
      if (roots(c.webview.options) !== roots(options)) c.webview.options = options;
    }
  }

  private html(webview: vscode.Webview, kind: ViewKind): string {
    // The panel needs the commit mode before its first paint, otherwise the form would flash.
    const bodyAttrs = kind === 'panel' && this.nonModal ? ' data-non-modal' : '';
    return webviewHtml(webview, this.ctx.extensionUri, kind, bodyAttrs);
  }

  private postTo(client: Client, m: ToWebview): void {
    if (client.ready) {
      void client.webview.postMessage(m);
      return;
    }
    if (LATEST_ONLY.has(m.type)) client.pending = client.pending.filter((p) => p.type !== m.type);
    client.pending.push(m);
  }

  private post(m: ToWebview): void {
    for (const c of this.clients()) this.postTo(c, m);
  }

  private async onMessage(m: FromWebview, client: Client): Promise<void> {
    try {
      if (m.type === 'logAction') {
        if (client.kind === 'panel') await this.logAction(m);
        return;
      }
      if (m.type === 'operation') {
        if (m.action === 'continue') await this.actions.continueOperation();
        else if (m.action === 'skip') await this.actions.skipCommit();
        else await this.actions.abortOperation();
        return;
      }
      if (m.type === 'editMessage') {
        if (client.kind === 'panel') await this.actions.editMessage({ hash: m.hash });
        return;
      }
      if (FileHistory.handles(m)) {
        if (client.kind === 'panel') await this.history.handle(m);
        return;
      }
      if (StashController.handles(m)) {
        if (client.kind === 'panel') await this.stash.handle(m);
        return;
      }
      if (GitLog.handles(m)) {
        if (client.kind === 'panel') await this.log.handle(m);
        return;
      }
      switch (m.type) {
        case 'ready': {
          const pending = client.pending;
          client.ready = true;
          client.pending = [];
          if (client.kind === 'dialog') this.postDialogInit(client);
          else this.postTo(client, { type: 'config', nonModalCommit: this.nonModal });
          this.postTo(client, { type: 'palette', palette: this.palette });
          for (const p of pending) if (!RESENT_ON_READY.has(p.type)) this.postTo(client, p);
          // Show what is already known right away; the refresh below brings it up to date.
          if (!this.stale) this.postStateTo(client);
          this.stale = true;
          await this.refresh();
          break;
        }
        case 'refresh':
          await this.refresh();
          break;
        case 'selectRepo':
          await this.setRoot(m.root, true);
          await this.refresh();
          break;
        case 'resolveConflicts':
          await this.conflicts.show(m.paths);
          break;
        case 'commitFiles':
          if (client.kind === 'panel') await this.logFiles.jumpToSource({ key: m.key, paths: m.paths });
          break;
        case 'requestDiff':
          client.lastDiff = { path: m.path, requestId: m.requestId };
          await this.sendDiff(client, m.path, m.requestId);
          break;
        case 'editWorkingFile': {
          // In order; a commit waits for them, it checks files against the texts the dialog saw.
          const edit = client.edits.then(() => this.editWorkingFile(client, m.path, m.content));
          client.edits = edit.catch(() => undefined);
          await edit;
          break;
        }
        case 'open':
          await this.openFile(m.path);
          break;
        case 'commit':
          await this.commit(m, client);
          break;
        case 'rollback':
          await this.rollback(m.paths);
          break;
        case 'addToVcs':
          await this.addToVcs(m.paths);
          break;
        case 'deleteFiles':
          await this.deleteFiles(m.paths.map((p) => this.byPath.get(p)).filter((f): f is FileEntry => !!f));
          break;
        case 'amendToggled':
          if (m.amend && !m.currentMessage.trim() && this.root) {
            this.postTo(client, { type: 'amendMessage', message: await this.git.lastCommitMessage(this.root) });
          }
          break;
        case 'openCommit':
          await this.openCommitDialog(m.paths, m.push);
          break;
        case 'draft':
          // A fixup / squash commit's message isn't a draft: the one typed for a normal commit stays.
          if (client === this.dialog?.client && !this.dialog.fixup) {
            const draft: Draft = { message: m.message, author: m.author };
            await this.ctx.workspaceState.update(DRAFT_KEY, draft);
          }
          break;
        case 'prefs':
          await this.ctx.globalState.update(DIALOG_PREFS_KEY, m.prefs);
          break;
        case 'commitChecks':
          await this.checks.store(m.checks);
          break;
        case 'commitOptions':
          await this.checks.pick();
          break;
        case 'updateProject':
          await this.updates.updateProject();
          break;
        case 'history':
          await this.pickFromHistory(client);
          break;
        case 'cancel':
          if (client === this.dialog?.client) this.dialog.panel.dispose();
          break;
        case 'dialogSize':
          if (this.dialog?.modal && this.dialog.client === client) await this.dialogSize.remember(m.width, m.height);
          break;
      }
    } catch (e) {
      void vscode.window.showErrorMessage(errorText(e));
    }
  }

  // ------------------------------------------------------------ repositories

  private async discover(refresh = true): Promise<void> {
    const roots = new Set<string>();
    for (const r of this.api?.repositories ?? []) roots.add(realPath(r.rootUri.fsPath));
    for (const wf of vscode.workspace.workspaceFolders ?? []) {
      if (wf.uri.scheme !== 'file') continue;
      const top = await this.git.topLevel(wf.uri.fsPath);
      if (top) roots.add(realPath(top));
    }
    this.repos = [...roots].sort();
    const saved = this.ctx.workspaceState.get<string>(REPO_KEY);
    const next = this.root && this.repos.includes(this.root) ? this.root
      : saved && this.repos.includes(saved) ? saved
        : this.repoOfActiveEditor() ?? this.repos[0];
    if (next !== this.root) await this.setRoot(next, false);
    if (refresh) this.scheduleRefresh(0);
  }

  /**
   * The repository a file is in and its path there (Show History of any file of the workspace); that
   * repository becomes the current one when it isn't.
   */
  async locate(uri: vscode.Uri): Promise<{ root: string; rel: string } | undefined> {
    await this.initialized;
    if (uri.scheme !== 'file') return undefined;
    const file = realPath(uri.fsPath);
    const root = this.repos.filter((r) => file.startsWith(r + path.sep)).sort((a, b) => b.length - a.length)[0];
    if (!root) return undefined;
    if (root !== this.root) {
      await this.setRoot(root, true);
      await this.refresh();
    }
    return { root, rel: path.relative(root, file).split(path.sep).join('/') };
  }

  private repoOfActiveEditor(): string | undefined {
    const uri = vscode.window.activeTextEditor?.document.uri;
    if (uri?.scheme !== 'file') return undefined;
    const file = realPath(uri.fsPath);
    return this.repos.filter((r) => file.startsWith(r + path.sep)).sort((a, b) => b.length - a.length)[0];
  }

  private async setRoot(root: string | undefined, remember: boolean): Promise<void> {
    for (const d of this.repoDisposables) d.dispose();
    this.repoDisposables = [];
    this.root = root;
    this.gitDir = undefined;
    this.files = [];
    this.byPath.clear();
    for (const c of this.clients()) c.lastDiff = undefined;
    this.log.reset();
    this.stash.reset();
    if (!root) return;
    if (remember) await this.ctx.workspaceState.update(REPO_KEY, root);
    try {
      this.gitDir = await this.git.gitDir(root);
    } catch {
      /* reported by the next status call */
    }

    const watch = (base: string, glob: string) => {
      const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(base), glob));
      const onEvent = (uri: vscode.Uri) => {
        if (this.isRelevantChange(uri.fsPath)) this.scheduleRefresh();
      };
      this.repoDisposables.push(w, w.onDidChange(onEvent), w.onDidCreate(onEvent), w.onDidDelete(onEvent));
    };
    watch(root, '**');
    if (this.gitDir && !this.gitDir.startsWith(root + path.sep)) {
      watch(this.gitDir, '{index,HEAD,MERGE_HEAD,CHERRY_PICK_HEAD,REVERT_HEAD,REBASE_HEAD,refs/**,logs/refs/stash}');
    }

    const apiRepo = this.api?.getRepository(vscode.Uri.file(root));
    if (apiRepo) this.repoDisposables.push(apiRepo.state.onDidChange(() => this.scheduleRefresh()));
  }

  /** Ignore churn inside .git except the files that mean "status changed". */
  private isRelevantChange(file: string): boolean {
    const marker = `${path.sep}.git${path.sep}`;
    const i = file.indexOf(marker);
    if (i < 0) return true;
    const rest = file.slice(i + marker.length);
    // logs/refs/stash: dropping a stash other than the newest only rewrites the stash reflog.
    return ['index', 'HEAD', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD'].includes(rest)
      || rest.startsWith(`refs${path.sep}`) || rest === ['logs', 'refs', 'stash'].join(path.sep);
  }

  // ------------------------------------------------------------ refresh

  scheduleRefresh(delay = 300): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      void this.refresh();
    }, delay);
  }

  async refresh(): Promise<void> {
    await this.initialized;
    if (!this.clients().some((c) => c.visible)) {
      this.stale = true;
      return;
    }
    if (this.refreshing) {
      this.refreshQueued = true;
      return;
    }
    this.refreshing = true;
    this.stale = false;
    try {
      await this.loadStatus();
      this.postState();
      void this.log.checkRefs();
      void this.stash.checkChanged();
      void this.conflicts.refreshed();
    } finally {
      this.refreshing = false;
      if (this.refreshQueued) {
        this.refreshQueued = false;
        this.scheduleRefresh(50);
      }
    }
  }

  private async loadStatus(): Promise<void> {
    const root = this.root;
    if (!root) {
      this.files = [];
      this.byPath.clear();
      this.operation = null;
      this.error = undefined;
      return;
    }
    try {
      const [files, head] = await Promise.all([this.git.status(root), this.git.head(root)]);
      if (root !== this.root) return;
      let unversioned = 0;
      this.truncated = 0;
      this.files = files.filter((f) => {
        if (f.group !== 'unversioned') return true;
        if (++unversioned <= MAX_UNVERSIONED) return true;
        this.truncated++;
        return false;
      });
      this.byPath = new Map(this.files.map((f) => [f.path, f]));
      this.head = head;
      this.merging = this.gitDir ? await isInSequencerState(this.gitDir) : false;
      this.operation = this.gitDir ? await this.git.operationState(root, this.gitDir) : null;
      // A squash merge (Merge… or Pull… with --squash) leaves its message for the commit, as JetBrains offers it.
      this.squashMessage = this.gitDir
        ? await fs.readFile(path.join(this.gitDir, 'SQUASH_MSG'), 'utf8').then((t) => t.split('\n').filter((l) => !l.startsWith('#')).join('\n').trim(), () => '')
        : '';
      this.error = undefined;
    } catch (e) {
      this.files = [];
      this.byPath.clear();
      this.operation = null;
      this.error = errorText(e);
    }
  }

  private postState(): void {
    for (const c of this.clients()) this.postStateTo(c);
    this.updateBranchItem();
  }

  private postStateTo(client: Client): void {
    const webview = client.webview;
    const toUri = (u: vscode.Uri) => webview.asWebviewUri(u).toString();
    const files = this.files.map((f) => ({ ...f, icon: this.icons.resolve(f.path, toUri) }));
    const folder = this.icons.folderIcons(toUri);
    const msg: StateMessage = {
      type: 'state',
      repos: this.repos.map((r) => ({ root: r, name: path.basename(r) })),
      root: this.root ?? null,
      branch: this.head.branch,
      headShort: this.head.short,
      merging: this.merging,
      operation: this.operation,
      files,
      truncated: this.truncated,
      folderIcon: folder.closed,
      folderOpenIcon: folder.open,
      iconCss: this.icons.css([...files.map((f) => f.icon), folder.closed, folder.open], toUri),
      error: this.error,
    };
    this.postTo(client, msg);
  }

  // ------------------------------------------------------------ theme

  private async loadTheme(): Promise<void> {
    const [palette] = await Promise.all([loadSyntaxPalette(), this.icons.load()]);
    this.palette = palette;
  }

  private async reloadTheme(): Promise<void> {
    await this.loadTheme();
    this.applyWebviewOptions();
    this.diffWindow.applyWebviewOptions();
    this.pushDialog.applyWebviewOptions();
    this.post({ type: 'palette', palette: this.palette });
    this.diffWindow.updatePalette();
    this.pushDialog.updatePalette();
    this.postState();
  }

  // ------------------------------------------------------------ diff

  private async sendDiff(client: Client, relPath: string, requestId: number): Promise<void> {
    const msg = await this.computeDiff(relPath, requestId);
    if (!msg) return;
    if (msg.editable) client.diffText.set(relPath, lf(msg.modified));
    else client.diffText.delete(relPath);
    this.postTo(client, msg);
  }

  private async computeDiff(relPath: string, requestId: number): Promise<DiffMessage | undefined> {
    const root = this.root;
    const entry = this.byPath.get(relPath);
    if (!root || !entry) return undefined;
    const isNew = entry.kind === 'added' || entry.kind === 'unversioned';
    const origPath = entry.origPath ?? entry.path;
    const origLabel = isNew ? 'New file' : `${this.head.short ?? 'HEAD'}  ${origPath}`;
    const modLabel = entry.kind === 'deleted' ? 'Deleted'
      : entry.kind === 'renamed' ? `Current version  ${entry.path}` : 'Current version';
    const loaded: { head?: Buffer | null } = {};
    const msg = await makeDiff({ requestId, path: relPath, origLabel, modLabel }, () => Promise.all([
      isNew ? Buffer.alloc(0) : this.git.showHead(root, origPath, MAX_DIFF_BYTES).then((b) => (loaded.head = b) ?? Buffer.alloc(0)),
      entry.kind === 'deleted' ? Buffer.alloc(0) : readWorkingFile(path.join(root, entry.path)),
    ]));
    // Like JetBrains, the working-tree side of the diff is editable, with a revert arrow at each change.
    if (msg.status === 'text' && entry.kind !== 'deleted') {
      const working = await this.workingText(root, entry.path);
      if (working && working.text === lf(msg.modified)) msg.editable = true;
    }
    // ...and in the commit dialog its changes have checkboxes: a part of the file can be committed. Both
    // sides must be text that the commit can be made of exactly (the working one is, when it is editable).
    const head = loaded.head;
    if (msg.editable && (entry.kind === 'modified' || entry.kind === 'renamed') && !this.merging && head && cleanText(head, msg.original)) {
      msg.partial = true;
    }
    return msg;
  }

  /**
   * The working-tree file as text the diff can edit: an open document with unsaved changes, or a
   * UTF-8 file (BOM or not) with one kind of line ends. Null for anything else (binary, another
   * encoding, mixed line ends, too large), which stays read-only.
   */
  private async workingText(root: string, relPath: string): Promise<WorkingText | null> {
    const abs = path.join(root, relPath);
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.scheme === 'file' && d.uri.fsPath === abs);
    if (doc?.isDirty) return { text: lf(doc.getText()), eol: doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n', bom: false, doc };
    const st = await fs.stat(abs).catch(() => null);
    if (!st?.isFile() || st.size > MAX_EDIT_BYTES) return null;
    const bytes = await fs.readFile(abs);
    const bom = bytes.subarray(0, 3).equals(UTF8_BOM);
    const body = bom ? bytes.subarray(3) : bytes;
    const text = body.toString('utf8');
    if (text.includes('\0') || !Buffer.from(text, 'utf8').equals(body)) return null;
    const crlf = text.includes('\r\n');
    if (crlf ? /\r(?!\n)|(?<!\r)\n/.test(text) : text.includes('\r')) return null;
    return { text: lf(text), eol: crlf ? '\r\n' : '\n', bom };
  }

  /**
   * The editable side of a diff changed (typing, a revert arrow): the new text goes into the file, or
   * into its open document when that has unsaved changes. When the file changed meanwhile, the edit
   * is dropped and the diff shows the file as it is now.
   */
  private async editWorkingFile(client: Client, relPath: string, content: string): Promise<void> {
    const root = this.root;
    const entry = this.byPath.get(relPath);
    if (!root || !entry || entry.kind === 'deleted') return;
    const expected = client.diffText.get(relPath);
    const working = await this.workingText(root, relPath);
    if (expected === undefined || !working || working.text !== expected) {
      vscode.window.setStatusBarMessage(`$(warning) ${path.basename(relPath)} changed meanwhile: the diff shows it as it is now`, 5000);
      if (client.lastDiff?.path === relPath) await this.sendDiff(client, relPath, client.lastDiff.requestId);
      return;
    }
    if (content === working.text) return;
    const next = working.eol === '\n' ? content : content.replace(/\n/g, working.eol);
    if (working.doc) {
      const doc = working.doc;
      const [from, to, insert] = minimalEdit(doc.getText(), next);
      const edit = new vscode.WorkspaceEdit();
      edit.replace(doc.uri, new vscode.Range(doc.positionAt(from), doc.positionAt(to)), insert);
      if (!(await vscode.workspace.applyEdit(edit))) throw new Error(`Could not change ${relPath}`);
    } else {
      const bytes = Buffer.from(next, 'utf8');
      await fs.writeFile(path.join(root, relPath), working.bom ? Buffer.concat([UTF8_BOM, bytes]) : bytes);
    }
    client.diffText.set(relPath, content);
    this.scheduleRefresh();
  }

  /** Live-update the diffs while the shown file is being edited (unsaved changes). */
  private onDocumentChanged(doc: vscode.TextDocument): void {
    const root = this.root;
    if (!root || doc.uri.scheme !== 'file') return;
    for (const c of this.clients()) {
      const last = c.lastDiff;
      if (!last || doc.uri.fsPath !== path.join(root, last.path)) continue;
      if (c.liveDiffTimer) clearTimeout(c.liveDiffTimer);
      c.liveDiffTimer = setTimeout(() => void this.sendDiff(c, last.path, last.requestId), 300);
    }
  }

  // ------------------------------------------------------------ actions

  async openFile(relPath: string): Promise<void> {
    if (!this.root) return;
    if (this.byPath.get(relPath)?.kind === 'deleted') {
      void vscode.window.showInformationMessage(`${relPath} is deleted in the working tree.`);
      return;
    }
    await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(path.join(this.root, relPath)), { preview: false });
  }

  async showDiffInEditor(relPath: string): Promise<void> {
    const root = this.root;
    const entry = this.byPath.get(relPath);
    if (!root || !entry) return;
    const isNew = entry.kind === 'added' || entry.kind === 'unversioned';
    const left = vscode.Uri.from({ scheme: HEAD_SCHEME, path: '/' + (isNew ? '' : entry.origPath ?? entry.path), query: root });
    const right = entry.kind === 'deleted'
      ? vscode.Uri.from({ scheme: HEAD_SCHEME, path: '/', query: root })
      : vscode.Uri.file(path.join(root, entry.path));
    await vscode.commands.executeCommand('vscode.diff', left, right, `${path.basename(entry.path)} (HEAD ↔ Working Tree)`);
  }

  /** Content provider for the left side of "Show Diff in Editor". */
  readonly headContentProvider: vscode.TextDocumentContentProvider = {
    provideTextDocumentContent: async (uri) => {
      const rel = uri.path.replace(/^\//, '');
      if (!rel || !uri.query) return '';
      const buf = await this.git.showHead(uri.query, rel, MAX_DIFF_BYTES * 4);
      return buf ? new TextDecoder('utf-8').decode(buf) : '';
    },
  };

  private setBusy(busy: boolean, label?: string): void {
    this.busy = busy;
    this.post({ type: 'busy', busy, label });
  }

  private async saveDirty(root: string, files: FileEntry[]): Promise<void> {
    const paths = new Set(files.map((f) => path.join(root, f.path)));
    await Promise.all(vscode.workspace.textDocuments
      .filter((d) => d.isDirty && d.uri.scheme === 'file' && paths.has(d.uri.fsPath))
      .map((d) => d.save()));
  }

  private async commit(req: CommitRequest, client: Client): Promise<void> {
    const root = this.root;
    if (!root || this.busy) return;
    const { message, amend } = req;
    if (!message.trim()) {
      this.postTo(client, { type: 'error', message: 'Specify commit message' });
      return;
    }
    const files = req.paths.map((p) => this.byPath.get(p)).filter((f): f is FileEntry => !!f);
    if (!files.length && !amend) {
      this.postTo(client, { type: 'error', message: 'Select files to commit' });
      return;
    }

    // Busy from here on, so a second ⌘⏎ during the awaits below can't start another commit.
    const checks = req.checks ?? this.checks.stored;
    const checking = files.length > 0 && anyCheck(checks);
    this.setBusy(true, checking ? 'Running commit checks…' : amend ? 'Amending…' : 'Committing…');
    let committed = false;
    let failure: unknown;
    let stopped: Extract<CheckOutcome, { proceed: false }> | undefined;
    try {
      // Edits typed into the diff go into the files first: a partial commit is checked against them.
      await client.edits;
      // Commit Checks (JetBrains): they may change the files, or stop the commit to review what they found.
      const outcome = checking
        ? await this.checks.run(root, files, req.partial ?? [], checks, (label) => this.setBusy(true, label))
        : { proceed: true as const };
      if (outcome.proceed) {
        if (checking) this.setBusy(true, amend ? 'Amending…' : 'Committing…');
        committed = await this.runCommit(root, req, files);
      } else {
        stopped = outcome;
      }
    } catch (e) {
      failure = e;
    }
    if (stopped) {
      this.setBusy(false);
      this.postTo(client, { type: 'error', message: stopped.summary });
      await this.refresh();
      if (stopped.review) await this.checks.review(stopped.review);
      return;
    }
    if (failure instanceof StalePartial) {
      this.setBusy(false);
      this.postTo(client, { type: 'partialStale', path: failure.path, message: failure.message });
      await this.refresh();
      return;
    }
    if (failure) {
      this.setBusy(false);
      // After "busy: false", which clears the status line.
      this.postTo(client, { type: 'error', message: `Commit failed: ${firstLine(errorText(failure))}` });
      await this.refresh();
      throw failure; // the full text goes to a notification
    }
    if (!committed) {
      this.setBusy(false);
      return;
    }

    // Close the dialog (or clear the panel form) before "busy: false" lets the Commit button work again.
    const dialog = this.dialog;
    const fromDialog = !!dialog && dialog.client === client;
    const fixup = fromDialog ? dialog.fixup : null;
    if (fromDialog) dialog.panel.dispose();
    else this.postTo(client, { type: 'committed' });
    this.setBusy(false);
    // A fixup / squash commit's message is made up: no history entry, and the draft stays for later.
    if (!fixup) await this.rememberMessage(message);
    if (fromDialog && !fixup) await this.ctx.workspaceState.update(DRAFT_KEY, undefined);
    const parts = req.partial?.length ?? 0;
    vscode.window.setStatusBarMessage(
      amend ? '$(check) Amended the last commit'
        : `$(check) Committed ${files.length} file${files.length === 1 ? '' : 's'}${parts ? ` (${parts === files.length ? '' : `${parts} `}in part)` : ''}`,
      4000,
    );
    await this.refresh();
    // "Commit and Push…": the Push Commits dialog, like JetBrains.
    if (req.push && !fixup) await this.pushDialog.show();
    // "Commit and Rebase…": the interactive rebase with the new commit already in place under its target.
    if (req.rebase && fixup) await this.actions.interactiveRebase({ hash: fixup.hash }, { autosquash: true });
  }

  /** Returns false when the user backs out at the conflict-markers question. */
  private async runCommit(root: string, req: CommitRequest, files: FileEntry[]): Promise<boolean> {
    const conflicted = await filesWithConflictMarkers(root, files.filter((f) => f.kind === 'conflict').map((f) => f.path));
    if (conflicted.length) {
      const answer = await vscode.window.showWarningMessage(
        `${conflicted.length === 1 ? conflicted[0] : `${conflicted.length} files`} still contain${conflicted.length === 1 ? 's' : ''} conflict markers.`,
        { modal: true, detail: conflicted.slice(0, 15).join('\n') },
        'Commit Anyway',
      );
      if (answer !== 'Commit Anyway') return false;
    }
    const partial = await this.partialFiles(root, req.partial ?? [], files);
    // A file committed in part is taken as the diff showed it: an open document stays unsaved.
    const inPart = new Set(partial.map((p) => p.path));
    await this.saveDirty(root, files.filter((f) => !inPart.has(f.path)));
    await this.git.commit(root, this.gitDir ?? await this.git.gitDir(root), {
      message: req.message,
      amend: req.amend,
      files,
      signOff: req.signOff,
      author: req.author?.trim() || undefined,
      partial,
    });
    return true;
  }

  /**
   * The files to commit in part, as bytes of the working tree (its line ends, its BOM). Each must still be
   * what its diff was made from, HEAD's version and the working text alike: otherwise the checked changes
   * would be applied to another text.
   */
  private async partialFiles(root: string, parts: PartialContent[], files: FileEntry[]): Promise<PartialFile[]> {
    const out: PartialFile[] = [];
    for (const p of parts) {
      const f = files.find((x) => x.path === p.path);
      if (!f || (f.kind !== 'modified' && f.kind !== 'renamed')) throw new StalePartial(p.path);
      const working = await this.workingText(root, f.path);
      const head = await this.git.showHead(root, f.origPath ?? f.path, MAX_DIFF_BYTES);
      if (!working || !head || textHash(editorText(working.text)) !== p.working
        || textHash(editorText(new TextDecoder('utf-8').decode(head))) !== p.base) {
        throw new StalePartial(f.path);
      }
      const text = Buffer.from(working.eol === '\n' ? p.content : p.content.replace(/\n/g, working.eol), 'utf8');
      const bom = working.bom || await hasBom(path.join(root, f.path));
      out.push({ path: f.path, content: bom ? Buffer.concat([UTF8_BOM, text]) : text });
    }
    return out;
  }

  async rollback(paths: string[]): Promise<void> {
    const root = this.root;
    if (!root || this.busy) return;
    const files = paths
      .map((p) => this.byPath.get(p))
      .filter((f): f is FileEntry => !!f && f.kind !== 'unversioned' && f.kind !== 'conflict');
    if (!files.length) {
      void vscode.window.showInformationMessage('Nothing to roll back: unversioned and conflicting files are skipped.');
      return;
    }
    const names = files.map((f) => f.path);
    const answer = await vscode.window.showWarningMessage(
      files.length === 1 ? `Rollback changes in ${names[0]}?` : `Rollback changes in ${files.length} files?`,
      {
        modal: true,
        detail: `${names.slice(0, 15).join('\n')}${names.length > 15 ? `\n…and ${names.length - 15} more` : ''}\n\nLocal changes in these files will be lost. Newly added files stay on disk as unversioned.`,
      },
      'Rollback',
    );
    if (answer !== 'Rollback') return;
    // Save open editors first so they reload from disk after the rollback instead of staying dirty.
    await this.saveDirty(root, files);
    this.setBusy(true, 'Rolling back…');
    try {
      await this.git.rollback(root, files);
    } finally {
      this.setBusy(false);
      await this.refresh();
    }
  }

  /** "Add to VCS" (⌥⌘A): unversioned files go under version control and move to Changes. */
  async addToVcs(paths: string[]): Promise<void> {
    const root = this.root;
    if (!root || this.busy) return;
    const files = paths.map((p) => this.byPath.get(p)).filter((f): f is FileEntry => f?.kind === 'unversioned');
    if (!files.length) {
      void vscode.window.showInformationMessage('Nothing to add: only unversioned files can be added to VCS.');
      return;
    }
    this.setBusy(true, 'Adding to VCS…');
    try {
      await this.git.add(root, files.map((f) => f.path));
    } finally {
      this.setBusy(false);
      await this.refresh();
    }
  }

  // ------------------------------------------------------------ commit dialog

  /**
   * Opens the Commit Changes dialog (an editor tab) with the given files checked, or everything in
   * Changes when no files are given. A dialog that is already open is brought forward instead.
   */
  async openCommitDialog(paths: string[] | undefined, push = false, fixup: FixupTarget | null = null): Promise<void> {
    await this.initialized;
    const included = paths?.length ? paths : null;
    const dialog = this.dialog;
    if (dialog) {
      // To or from a fixup / squash commit: its message, or back to the draft of a normal commit.
      const switched = dialog.fixup?.hash !== fixup?.hash || dialog.fixup?.kind !== fixup?.kind;
      dialog.included = included;
      dialog.push = push;
      dialog.fixup = fixup;
      this.postTo(dialog.client, {
        type: 'include', included, push, fixup,
        message: switched ? fixup ? autosquashMessage(fixup.kind, fixup.subject) : this.draft().message : undefined,
      });
      // reveal() would take the editor out of the modal part (and close it); opening it again just shows it.
      if (dialog.kind === 'editor') await this.openDialogEditor(false);
      else dialog.panel.reveal(undefined, false);
      return;
    }
    this.dialogRequest = { included, push, fixup };
    this.pushDialog.closeModal(); // one modal window at a time
    this.conflicts.window.closeModal();
    if (await this.openDialogEditor(true)) return;
    this.dialogRequest = undefined;

    // No internal command (another VS Code version): a plain editor tab.
    const panel = vscode.window.createWebviewPanel(
      LocalChangesView.dialogViewType,
      'Commit Changes',
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
      { ...this.webviewOptions(), retainContextWhenHidden: true },
    );
    panel.iconPath = {
      light: vscode.Uri.joinPath(this.ctx.extensionUri, 'resources', 'commit-light.svg'),
      dark: vscode.Uri.joinPath(this.ctx.extensionUri, 'resources', 'commit-dark.svg'),
    };
    this.attachDialog(panel, 'tab', included, push, fixup);
  }

  /**
   * Opens the dialog as a custom editor in VS Code's modal editor part, an overlay above the whole
   * window (like Settings). A new one gets its own size; bringing back an open dialog passes none,
   * so resizing or maximizing it on the way stays.
   */
  private openDialogEditor(fresh: boolean): Promise<boolean> {
    return openModalEditor(DIALOG_URI, LocalChangesView.dialogViewType, fresh ? this.dialogSize.get() : undefined);
  }

  /** Custom editor behind the modal Commit Changes dialog; the "document" is just DIALOG_URI. */
  readonly dialogEditorProvider: vscode.CustomReadonlyEditorProvider = {
    openCustomDocument: (uri) => ({ uri, dispose: () => {} }),
    resolveCustomEditor: async (_document, panel) => {
      await this.initialized;
      // Without a request it is an editor VS Code restored or reopened from history: default selection.
      const request = this.dialogRequest;
      this.dialogRequest = undefined;
      const modal = !!request && modalEditorsEnabled();
      this.attachDialog(panel, 'editor', request?.included ?? null, request?.push ?? false, request?.fixup ?? null, modal);
    },
  };

  private attachDialog(
    panel: vscode.WebviewPanel, kind: Dialog['kind'], included: string[] | null, push: boolean, fixup: FixupTarget | null,
    modal = false,
  ): void {
    if (this.dialog && this.dialog.panel !== panel) this.dialog.panel.dispose();
    panel.webview.options = this.webviewOptions();
    const client = makeClient('dialog', panel.webview, () => panel.visible);
    const dialog: Dialog = { panel, client, kind, modal, included, push, fixup };
    this.dialog = dialog;
    const subscriptions = [
      panel.webview.onDidReceiveMessage((m: FromWebview) => void this.onMessage(m, client)),
      panel.onDidChangeViewState(() => {
        if (panel.visible && this.stale) this.scheduleRefresh(0);
      }),
    ];
    panel.onDidDispose(() => {
      for (const s of subscriptions) s.dispose();
      if (client.liveDiffTimer) clearTimeout(client.liveDiffTimer);
      if (this.dialog === dialog) this.dialog = undefined;
    });
    panel.webview.html = this.html(panel.webview, 'dialog');
  }

  private postDialogInit(client: Client): void {
    const dialog = this.dialog;
    if (!dialog || dialog.client !== client) return;
    const draft = this.draft();
    const fixup = dialog.fixup;
    this.postTo(client, {
      type: 'dialogInit',
      included: dialog.included,
      push: dialog.push,
      // A merge commit starts from the message git prepared ("Merge branch …"), as in JetBrains.
      message: fixup ? autosquashMessage(fixup.kind, fixup.subject)
        : draft.message || (this.operation?.kind === 'merge' ? this.operation.message ?? '' : this.squashMessage),
      author: draft.author,
      prefs: this.ctx.globalState.get<DialogPrefs>(DIALOG_PREFS_KEY) ?? {},
      fixup,
      checks: this.checks.stored,
    });
  }

  private draft(): Draft {
    const draft = this.ctx.workspaceState.get<Draft>(DRAFT_KEY);
    return { message: draft?.message ?? '', author: draft?.author ?? '' };
  }

  /**
   * Fixup… / Squash Into… (Log): local changes become a "fixup! <subject>" / "squash! <subject>" commit
   * in the commit dialog (every change checked); its Commit and Rebase… squashes it into the commit.
   */
  async fixupInto(c: { hash?: string } | undefined, kind: FixupTarget['kind']): Promise<void> {
    const root = this.root;
    const hash = c?.hash;
    if (!root || !hash) return;
    if (!(await this.git.isInHead(root, hash))) {
      void vscode.window.showInformationMessage(`${hash.slice(0, 8)} is not in the current branch: check out its branch to ${kind === 'fixup' ? 'fix it up' : 'squash into it'}.`);
      return;
    }
    const changes = this.files.filter((f) => f.group === 'changes').map((f) => f.path);
    if (!changes.length) {
      void vscode.window.showInformationMessage(`There are no local changes to ${kind === 'fixup' ? 'fix up' : 'squash into'} ${hash.slice(0, 8)}.`);
      return;
    }
    // The subject as git sees it (%s, the first paragraph), like `git commit --fixup`: autosquash matches it.
    const subject = (await this.git.text(root, ['log', '-1', '--no-color', '--format=%s', hash, '--'])).trim();
    const target: FixupTarget = { kind, hash, subject };
    if (this.nonModal) {
      // The panel's own form: the message, every change checked.
      await this.showTab('changes');
      if (this.panelClient) {
        this.postTo(this.panelClient, { type: 'setMessage', message: autosquashMessage(kind, subject) });
        this.postTo(this.panelClient, { type: 'focusMessage', include: changes });
      }
      return;
    }
    await this.openCommitDialog(undefined, false, target);
  }

  /** The open commit dialog commits as if its button was pressed, without the webview (smoke test). */
  async commitOpenDialog(req: { message: string; paths: string[]; rebase?: boolean; checks?: CommitChecks }): Promise<boolean> {
    const dialog = this.dialog;
    if (!dialog) return false;
    await this.commit({
      type: 'commit', message: req.message, amend: false, paths: req.paths, push: false, rebase: req.rebase, checks: req.checks,
    }, dialog.client);
    return true;
  }

  /** "Commit…" from the command palette. */
  async commitCommand(): Promise<void> {
    if (this.nonModal) await this.focusCommitMessage();
    else await this.openCommitDialog(undefined);
  }

  /** "Commit File…" in the context menu: the dialog, or the panel's own form in the non-modal mode. */
  async commitFiles(files: FileEntry[]): Promise<void> {
    const paths = files.map((f) => f.path);
    if (this.nonModal) await this.focusCommitMessage(paths);
    else await this.openCommitDialog(paths);
  }

  /** Log toolbar buttons and the Delete key in the Branches pane. */
  private async logAction(m: Extract<FromWebview, { type: 'logAction' }>): Promise<void> {
    const target = { ref: m.ref, branchKind: m.branchKind, current: m.current };
    switch (m.action) {
      case 'newBranch':
        if (m.branchKind === 'tag' && m.ref) await this.actions.newBranch(`refs/tags/${m.ref}`, m.ref);
        else await this.actions.newBranch(m.ref ?? 'HEAD', m.ref && m.ref !== 'HEAD' ? m.ref : 'HEAD');
        break;
      case 'favorite':
        if (m.ref && m.branchKind !== 'head' && m.branchKind !== 'tag') await this.log.toggleFavorite(m.ref);
        break;
      case 'update':
        await this.actions.update(target);
        break;
      case 'deleteBranch':
        await this.actions.delete(target);
        break;
      case 'fetch':
        await this.actions.fetch();
        break;
      case 'compare':
        await this.compareWithCurrent(target);
        break;
    }
  }

  /** Compare with Current Branch: the Log shows the commits of the branch that the current one doesn't have. */
  async compareWithCurrent(t: { ref?: string; branchKind?: string; current?: boolean }): Promise<void> {
    const root = this.root;
    if (!root || !t.ref || t.current || t.branchKind === 'head') return;
    const base = (await this.git.head(root)).branch ?? 'HEAD';
    await this.showTab('log');
    if (this.panelClient) this.postTo(this.panelClient, { type: 'logCompare', base, head: t.ref });
  }

  /** Show Diff with Working Tree (a branch) / Compare with Local (a commit): every file that differs. */
  async showWorkingTreeDiff(rev: string, label: string): Promise<void> {
    const root = this.root;
    if (!root) return;
    const files = await this.git.workingTreeChanges(root, rev);
    if (!files.length) {
      void vscode.window.showInformationMessage(`No differences between ${label} and the working tree.`);
      return;
    }
    await this.diffWindow.show({
      hash: rev,
      parent: rev,
      parentLabel: label,
      workingTree: true,
      title: `${label} ↔ Working Tree`,
      files,
      selected: files[0].path,
    });
  }

  /**
   * Compare Versions (two commits selected in the Log, newest first like the Log): what changed from the
   * lower one to the upper one, in the diff window. They don't have to be on the same branch.
   */
  async compareVersions(hashes: string[]): Promise<void> {
    const root = this.root;
    if (!root || hashes.length !== 2) return;
    const [newer, older] = hashes;
    const [a, b] = [older.slice(0, 8), newer.slice(0, 8)];
    const files = await this.git.rangeChanges(root, older, newer);
    if (!files.length) {
      void vscode.window.showInformationMessage(`No differences between ${a} and ${b}.`);
      return;
    }
    await this.diffWindow.show({ hash: newer, parent: older, title: `${a} ↔ ${b}`, files, selected: files[0].path });
  }

  /** Puts a message into the commit message field (Undo Commit), in the dialog draft and the panel form. */
  async setDraftMessage(message: string): Promise<void> {
    const draft: Draft = { message, author: '' };
    await this.ctx.workspaceState.update(DRAFT_KEY, draft);
    if (this.panelClient) this.postTo(this.panelClient, { type: 'setMessage', message });
    if (this.dialog) this.postTo(this.dialog.client, { type: 'setMessage', message });
  }

  /** For the smoke test: a message to the Log as its webview would send it, and what the Log posted back. */
  async logMessage(m: FromWebview): Promise<ToWebview[]> {
    if (!GitLog.handles(m)) return [];
    const posted: ToWebview[] = [];
    this.logCapture = posted;
    try {
      await this.log.handle(m);
    } finally {
      this.logCapture = undefined;
    }
    return posted;
  }

  async showTab(tab: 'changes' | 'stash' | 'log'): Promise<void> {
    await vscode.commands.executeCommand(`${LocalChangesView.viewId}.focus`);
    if (this.panelClient) this.postTo(this.panelClient, { type: 'showTab', tab });
  }

  /** Go to Parent / Child Commit in the Log. */
  navigateLog(hash: string, to: 'parent' | 'child'): void {
    if (this.panelClient) this.postTo(this.panelClient, { type: 'logNavigate', hash, to });
  }

  /** Local Changes → Delete…: files go to the trash, like a safe delete. */
  async deleteFiles(files: FileEntry[]): Promise<void> {
    const root = this.root;
    const existing = files.filter((f) => f.kind !== 'deleted');
    if (!root || !existing.length) return;
    const names = existing.map((f) => f.path);
    const answer = await vscode.window.showWarningMessage(
      existing.length === 1 ? `Delete ${names[0]}?` : `Delete ${existing.length} files?`,
      { modal: true, detail: `${names.slice(0, 15).join('\n')}${names.length > 15 ? `\n…and ${names.length - 15} more` : ''}\n\nThe files go to the trash.` },
      'Delete',
    );
    if (answer !== 'Delete') return;
    try {
      for (const f of existing) {
        await vscode.workspace.fs.delete(vscode.Uri.file(path.join(root, f.path)), { useTrash: true, recursive: false });
      }
    } catch (e) {
      void vscode.window.showErrorMessage(errorText(e));
    } finally {
      await this.refresh();
    }
  }

  /** Local Changes → Add to .gitignore: the paths (or a folder) go into the repository's .gitignore. */
  async addToGitignore(c: RowContext): Promise<void> {
    const root = this.root;
    if (!root) return;
    const files = this.filesForContext(c).filter((f) => f.kind === 'unversioned');
    if (!files.length) return;
    const lines = !c.paths && c.webviewSection === 'node' && c.dir ? [`/${c.dir}/`] : files.map((f) => `/${f.path}`);
    const file = path.join(root, '.gitignore');
    let text = '';
    try {
      text = await fs.readFile(file, 'utf8');
    } catch {
      /* no .gitignore yet */
    }
    const known = new Set(text.split(/\r?\n/));
    // Glob characters, "!", "#" and spaces in names are literal in .gitignore only when escaped.
    const add = lines.map((l) => l.replace(/([*?[\]!#\\ ])/g, '\\$1')).filter((l) => !known.has(l));
    if (!add.length) return;
    const prefix = text && !text.endsWith('\n') ? '\n' : '';
    try {
      await fs.appendFile(file, `${prefix}${add.join('\n')}\n`);
      vscode.window.setStatusBarMessage(`$(check) Added to .gitignore: ${add.join(', ')}`, 4000);
    } catch (e) {
      void vscode.window.showErrorMessage(errorText(e));
    }
    await this.refresh();
  }

  async focusCommitMessage(include?: string[]): Promise<void> {
    await vscode.commands.executeCommand(`${LocalChangesView.viewId}.focus`);
    if (this.panelClient) this.postTo(this.panelClient, { type: 'focusMessage', include });
  }

  private async rememberMessage(message: string): Promise<void> {
    const text = message.trim();
    const list = this.ctx.workspaceState.get<string[]>(HISTORY_KEY, []).filter((m) => m !== text);
    await this.ctx.workspaceState.update(HISTORY_KEY, [text, ...list].slice(0, MAX_HISTORY));
  }

  /** Commit Message History: messages committed from here first, then recent commits of the repository. */
  private async pickFromHistory(client: Client): Promise<void> {
    const own = this.ctx.workspaceState.get<string[]>(HISTORY_KEY, []);
    const fromLog = this.root ? await this.git.recentMessages(this.root, 30) : [];
    const messages = [...new Set([...own, ...fromLog])];
    if (!messages.length) {
      void vscode.window.showInformationMessage('No commit messages yet.');
      return;
    }
    const items = messages.map((message) => {
      const [first, ...rest] = message.split('\n');
      return { label: first, detail: rest.join(' ').trim() || undefined, message };
    });
    const pick = await vscode.window.showQuickPick(items, {
      title: 'Commit Message History',
      placeHolder: 'Choose a message to put into the commit message field',
      matchOnDetail: true,
    });
    if (pick) this.postTo(client, { type: 'setMessage', message: pick.message });
  }

  // ------------------------------------------------------------ context menu

  filesForContext(c: RowContext | undefined): FileEntry[] {
    if (c?.paths?.length) return c.paths.map((p) => this.byPath.get(p)).filter((f): f is FileEntry => !!f);
    if (c?.webviewSection === 'file' && c.path) {
      const f = this.byPath.get(c.path);
      return f ? [f] : [];
    }
    if (c?.webviewSection === 'node') {
      const dir = c.dir ?? '';
      return this.files.filter((f) => f.group === c.group && (!dir || f.path.startsWith(dir + '/')));
    }
    return [];
  }

  absolutePath(relPath: string): string | undefined {
    return this.root ? path.join(this.root, relPath) : undefined;
  }

  dispose(): void {
    this.branchItem.dispose();
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    for (const c of this.clients()) if (c.liveDiffTimer) clearTimeout(c.liveDiffTimer);
    this.dialog?.panel.dispose();
    this.diffWindow.dispose();
    this.pushDialog.dispose();
    this.messageDialog.dispose();
    this.conflicts.dispose();
    this.rebaseDialog.dispose();
    for (const d of [...this.repoDisposables, ...this.disposables]) d.dispose();
  }
}
