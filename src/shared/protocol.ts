// Messages exchanged between the extension host and its webviews: the Git panel, the Commit Changes
// dialog, the diff window and the Push Commits dialog. All run the same bundle (media/webview.js);
// <body data-view> tells them apart.
import type { MessageRules } from './messages';

export type FileKind = 'modified' | 'added' | 'deleted' | 'renamed' | 'unversioned' | 'conflict';
export type GroupId = 'conflicts' | 'changes' | 'unversioned';

/**
 * Which UI a webview hosts: the Git panel, the Commit Changes dialog, the diff window, Push Commits,
 * Edit Commit Message or Interactive Rebase.
 */
export type ViewKind = 'panel' | 'dialog' | 'diff' | 'push' | 'message' | 'rebase' | 'conflicts' | 'form';

export type DiffMode = 'split' | 'unified';

/** ⚙ of the diff, JB style: which differences don't count. */
export type IgnorePolicy = 'none' | 'trim' | 'whitespace' | 'emptyLines';
/** ⚙ of the diff: the changed words of the changed lines are marked, or the lines as a whole (JB style "Highlight words / lines"). */
export type HighlightPolicy = 'words' | 'lines';

/** The diff's ⚙ settings, kept per place (Local Changes, commit dialog, diff window, …) like JB does. */
export interface DiffSettings {
  ignore?: IgnorePolicy;
  highlight?: HighlightPolicy;
  /** Show Whitespaces. */
  whitespace?: boolean;
  /** Show Line Numbers (on unless false). */
  lineNumbers?: boolean;
  /** Use Soft Wraps. */
  wrap?: boolean;
}

/** How to draw a file icon: an image from the icon theme, or a CSS class generated for font icons. */
export type IconRef = { src: string } | { cls: string };

export interface FileEntry {
  /** Repo-relative path with forward slashes. */
  path: string;
  /** Previous path for renames. */
  origPath?: string;
  kind: FileKind;
  group: GroupId;
  icon?: IconRef;
}

export interface RepoInfo {
  root: string;
  name: string;
}

export interface StateMessage {
  type: 'state';
  repos: RepoInfo[];
  root: string | null;
  branch: string | null;
  headShort: string | null;
  merging: boolean;
  /** A rebase, merge, cherry-pick or revert waiting to be continued or aborted. */
  operation: OperationState | null;
  files: FileEntry[];
  /** Unversioned files left out of the list because there were too many. */
  truncated: number;
  folderIcon?: IconRef;
  folderOpenIcon?: IconRef;
  /** CSS for font-based icon themes (@font-face + per-icon classes). */
  iconCss: string;
  error?: string;
}

export type DiffStatus = 'text' | 'binary' | 'tooLarge' | 'error';

export interface DiffMessage {
  type: 'diff';
  requestId: number;
  path: string;
  status: DiffStatus;
  original: string;
  modified: string;
  origLabel: string;
  modLabel: string;
  message?: string;
  /** Hash of both sides, lets the webview skip re-rendering an unchanged diff. */
  version: string;
  /** Which diff pane of the panel asked: Local Changes (default) or the Stash tab. */
  pane?: 'stash' | 'history';
  /**
   * The right side is the working-tree file and can be edited, with a revert arrow at each change
   * (Local Changes and the commit dialog; not for binary, too large or non-UTF-8 files).
   */
  editable?: boolean;
  /**
   * The changes can be committed one by one: checkboxes at the changes in the commit dialog's diff, as in
   * JetBrains (a modified file, both sides clean UTF-8 text; not during a merge).
   */
  partial?: boolean;
}

/**
 * A file committed in part (some of its changes unchecked in the commit dialog's diff): exactly this text
 * goes into the commit, the working file stays as it is.
 */
export interface PartialContent {
  path: string;
  /** HEAD's version with the checked changes: the working text with the unchecked ones reverted, LF line ends. */
  content: string;
  /** textHash of the two sides it was made from (HEAD's version, the working text, both LF): checked first. */
  base: string;
  working: string;
}

export type SyntaxCategory =
  | 'keyword' | 'string' | 'escape' | 'regexp' | 'number' | 'constant'
  | 'comment' | 'docComment' | 'function' | 'type' | 'property' | 'variable'
  | 'parameter' | 'self' | 'namespace' | 'tag' | 'attribute' | 'annotation'
  | 'macro' | 'heading' | 'link' | 'invalid';

export interface StyleSpec {
  color?: string;
  italic?: boolean;
  bold?: boolean;
}

export type SyntaxPalette = Partial<Record<SyntaxCategory, StyleSpec>>;

/** Commit dialog layout and options the extension keeps between dialog openings. */
export interface DialogPrefs {
  mode?: DiffMode;
  collapse?: boolean;
  groupByDir?: boolean;
  /** The "Diff" section is expanded. */
  showDiff?: boolean;
  /** Share of the height given to files and message when the diff is below them. */
  topShare?: number;
  /** Share of the width given to files and message when the diff is beside them (short windows). */
  leftShare?: number;
  signOff?: boolean;
  settings?: DiffSettings;
}

// ---------------------------------------------------------------- Log

export interface LogCommit {
  hash: string;
  parents: string[];
  author: string;
  email: string;
  /** Author date, seconds since the epoch. */
  time: number;
  /** Decorations as `git log %D` prints them: "HEAD -> master", "origin/master", "tag: v1.0". */
  refs: string[];
  subject: string;
}

export interface BranchRef {
  name: string;
  hash: string;
  upstream?: string;
  /** Local branch: commits it has that its upstream doesn't (to push), and the other way (to pull). */
  ahead?: number;
  behind?: number;
}

export interface RefsInfo {
  head: { branch: string | null; hash: string | null };
  local: BranchRef[];
  /** "origin/master" etc. */
  remote: BranchRef[];
  tags: BranchRef[];
  /** Favorite branches (★), local names and "origin/master" alike; master and main until the user picks. */
  favorites?: string[];
  /** Remote names, also those without branches yet. */
  remotes?: string[];
}

/** A field of a small modal form (Stash Changes, Unstash Changes, Edit Remote): a line of text or a checkbox. */
export type FormField =
  | {
    kind: 'text'; id: string; label: string; value?: string; placeholder?: string;
    /** Shown when the field is left empty: it can't be. */
    required?: string;
    /** Checkboxes that don't apply while this field has text. */
    disables?: string[];
  }
  | {
    kind: 'check'; id: string; label: string; checked?: boolean; title?: string;
    /** Options that don't go with this one: unchecked and off while it is checked (Pull: --rebase and --no-ff). */
    conflicts?: string[];
  }
  /** One of several options (radio buttons), under its label as a group title. */
  | { kind: 'choice'; id: string; label?: string; value: string; options: Array<{ value: string; label: string }> }
  /** A drop-down list. */
  | { kind: 'select'; id: string; label: string; value?: string; options: Array<{ value: string; label: string }> }
  /** A date, "YYYY-MM-DD" (empty: none), with the browser's date picker. */
  | { kind: 'date'; id: string; label: string; value?: string };

export type FormValues = Record<string, string | boolean>;

/** What a form dialog shows: `error` comes back with the values when the extension didn't take them. */
export interface FormQuestion {
  hint?: string;
  fields: FormField[];
  ok: string;
  error?: string;
}

export interface CommitDetails {
  hash: string;
  parents: string[];
  author: string;
  email: string;
  time: number;
  committer: string;
  committerEmail: string;
  committerTime: number;
  message: string;
}

export type StashAction = 'create' | 'apply' | 'pop' | 'drop' | 'branch' | 'clear' | 'showDiff';

/** An entry of `git stash list`. */
export interface StashEntry {
  /** "stash@{0}" */
  ref: string;
  hash: string;
  /** HEAD when stashed, the index, and (with untracked files) the untracked files' commit. */
  parents: string[];
  time: number;
  /** "On main: message" or "WIP on main: 1a2b3c4 last commit". */
  message: string;
}

export interface LogFilter {
  text: string;
  regex: boolean;
  matchCase: boolean;
  /** Revisions to show (branches, tags, "HEAD"); none means all branches. */
  branches?: string[];
  /** Compare with Current Branch: the commits of `head` that `base` doesn't have (instead of `branches`). */
  compare?: { base: string; head: string };
  /** Author names (any of them). */
  users?: string[];
  since?: string;
  until?: string;
  /** What the Date button shows, e.g. "Last 7 days". */
  dateLabel?: string;
  /** Repo-relative paths. */
  paths?: string[];
  /** Graph Options: by commit date (JB style default, git --date-order) or topologically (--topo-order). */
  order?: LogOrder;
  /** Graph Options: only the first parent of merges (--first-parent). */
  firstParent?: boolean;
  /** Graph Options: no merge commits (--no-merges). */
  noMerges?: boolean;
}

export type LogOrder = 'date' | 'topo';

export type LogPickKind = 'branch' | 'user' | 'date' | 'paths';

/** Diff window layout the extension keeps between openings. */
export interface DiffWindowPrefs {
  mode?: DiffMode;
  collapse?: boolean;
  groupByDir?: boolean;
  /** Width of the file list, px. */
  listWidth?: number;
  settings?: DiffSettings;
}

// ---------------------------------------------------------------- stopped operations, history edits

/** A rebase, merge, cherry-pick or revert that stopped (conflicts, a failed step) and waits to be finished. */
export type OperationKind = 'rebase' | 'merge' | 'cherry-pick' | 'revert';

export interface OperationState {
  kind: OperationKind;
  /** Rebase: the branch being rebased; merge: the branch merged into. */
  branch?: string;
  /** Rebase: what it is rebased onto; merge: what is merged in; cherry-pick / revert: the commit (short). */
  target?: string;
  /** Cherry-pick / revert: the commit's subject. */
  subject?: string;
  /** Rebase: step `step` of `total`. */
  step?: number;
  total?: number;
  /** Merge: the message git prepared (MERGE_MSG without its comment lines), for the merge commit. */
  message?: string;
  /**
   * Rebase: stopped at an "edit" step to change this commit (`current`: it is still HEAD, not amended or
   * undone since). Continue amends the local changes into it.
   */
  edit?: { hash: string; subject: string; current: boolean };
}

/** What an interactive rebase does with a commit (git's todo commands; edit stops after it to change it). */
export type RebaseAction = 'pick' | 'edit' | 'reword' | 'squash' | 'fixup' | 'drop';

/**
 * A line of an interactive rebase, oldest commit first. `message` on a pick / reword is the new
 * message of that commit together with the squash / fixup lines that follow it.
 */
export interface RebaseStep {
  hash: string;
  action: RebaseAction;
  message?: string;
}

/** A commit in the Interactive Rebase dialog. */
export interface RebaseCommit extends LogCommit {
  /** Full message. */
  message: string;
  /** Some remote-tracking branch already has it. */
  pushed: boolean;
}

// ---------------------------------------------------------------- Push Commits dialog

/** Push tags: none, all of them (`--tags`) or the annotated ones on the pushed commits (`--follow-tags`). */
export type PushTags = 'none' | 'all' | 'current';

/** What the Push Commits dialog shows: the branch, where it goes and the commits that go there. */
export interface PushInfo {
  /** Repository folder name, for the title. */
  repoName: string;
  branch: string;
  /** Push All up to Here…: the branch goes only up to this commit. */
  upTo?: string;
  remotes: string[];
  /** null: the repository has no remote yet ("Define remote"). */
  remote: string | null;
  /** Branch name on the remote. */
  target: string;
  /** The target branch isn't on the remote yet. */
  isNew: boolean;
  /** Commits to push, newest first. */
  commits: LogCommit[];
  /** More commits than listed. */
  more: boolean;
  /** Branches of the remote, offered while editing the target. */
  remoteBranches: string[];
  error?: string;
}

/** Push dialog options and layout the extension keeps between openings. */
export interface PushPrefs {
  pushTags?: boolean;
  tagsMode?: 'all' | 'current';
  groupByDir?: boolean;
  /** The diff preview below the lists is shown. */
  preview?: boolean;
  mode?: DiffMode;
  collapse?: boolean;
  /** Width of the commit list, px. */
  listWidth?: number;
  /** Share of the height given to the lists when the preview is shown. */
  topShare?: number;
  settings?: DiffSettings;
}

/** Fixup… / Squash Into… from the Log: the commit dialog makes a "fixup! …" / "squash! …" commit for it. */
export interface FixupTarget {
  kind: 'fixup' | 'squash';
  hash: string;
  subject: string;
}

/**
 * Commit Checks of the commit dialog, as in JetBrains, done with what VS Code has: the file's formatter
 * (Reformat code), its source.organizeImports / source.fixAll code actions (Optimize imports, Cleanup), the
 * Problems (Analyze code) and TODO / FIXME in the changed lines (Check TODO). Kept per workspace.
 */
export interface CommitChecks {
  reformat: boolean;
  optimizeImports: boolean;
  cleanup: boolean;
  analyze: boolean;
  todo: boolean;
}

export const NO_COMMIT_CHECKS: CommitChecks = { reformat: false, optimizeImports: false, cleanup: false, analyze: false, todo: false };

/** In the order of the dialog. */
export const CHECK_TITLES: Record<keyof CommitChecks, string> = {
  reformat: 'Reformat code',
  optimizeImports: 'Optimize imports',
  cleanup: 'Cleanup',
  analyze: 'Analyze code',
  todo: 'Check TODO',
};

export const CHECK_DESCRIPTIONS: Record<keyof CommitChecks, string> = {
  reformat: 'Format the changed lines with the formatter VS Code uses for the file (the whole file when it can only format all of it)',
  optimizeImports: 'Organize Imports (source.organizeImports)',
  cleanup: 'Fix All (source.fixAll): the fixes linters and language servers can make by themselves',
  analyze: 'Stop on errors in the files and on warnings in the changed lines (the Problems)',
  todo: 'Stop on TODO and FIXME in the changed lines',
};

export interface CommitRequest {
  type: 'commit';
  message: string;
  amend: boolean;
  paths: string[];
  /** Files of `paths` with some changes left out (unchecked in the diff): their content to commit. */
  partial?: PartialContent[];
  push: boolean;
  /** Commit and Rebase… (a fixup / squash commit): then the interactive rebase that squashes it in. */
  rebase?: boolean;
  signOff?: boolean;
  author?: string;
  /** The dialog's Commit Checks; without them (the panel's form) the ones kept for the workspace. */
  checks?: CommitChecks;
}

export type ToWebview =
  | StateMessage
  | DiffMessage
  | { type: 'palette'; palette: SyntaxPalette }
  | { type: 'busy'; busy: boolean; label?: string }
  | { type: 'amendMessage'; message: string }
  | { type: 'error'; message: string }
  /** The commit message hint settings changed (messageHints.ts listens itself). */
  | { type: 'messageRules'; rules: MessageRules }
  // Local Changes panel
  | { type: 'config'; nonModalCommit: boolean }
  | { type: 'committed' }
  /** Focus the commit message; with `include`, check exactly these files first (non-modal "Commit File…"). */
  | { type: 'focusMessage'; include?: string[] }
  // Commit dialog. `included: null` means the default: everything in Changes. With `fixup` it makes a
  // fixup / squash commit (Commit and Rebase… instead of Commit and Push…, no Amend, no draft).
  | {
    type: 'dialogInit'; included: string[] | null; push: boolean; message: string; author: string; prefs: DialogPrefs;
    fixup: FixupTarget | null; checks: CommitChecks;
  }
  /** The open dialog gets other files to check; `message` comes when it switches to or from a fixup. */
  | { type: 'include'; included: string[] | null; push: boolean; fixup: FixupTarget | null; message?: string }
  | { type: 'setMessage'; message: string }
  /** A file to commit in part changed after its changes were checked: nothing was committed, show it again. */
  | { type: 'partialStale'; path: string; message: string }
  // Log tab of the panel
  | { type: 'logRefs'; refs: RefsInfo }
  | { type: 'logCommits'; requestId: number; skip: number; commits: LogCommit[]; hasMore: boolean; error?: string }
  /** Branches, tags or HEAD moved: the log should reload. */
  | { type: 'logChanged' }
  /**
   * The changed files and details of the selected commit. Several selected commits: `hash` is their
   * hashes joined by commas, `commits` the details of the first of them (`total` in all), `files`
   * their changes together; `notice` stands instead of the files when there are too many commits.
   */
  | {
    type: 'logDetails'; hash: string; details?: CommitDetails; files: FileEntry[]; error?: string;
    commits?: CommitDetails[]; total?: number; notice?: string;
    folderIcon?: IconRef; folderOpenIcon?: IconRef; iconCss: string;
  }
  | { type: 'logContains'; hash: string; branches: string[] }
  | { type: 'logPicked'; kind: LogPickKind; filter: Partial<LogFilter> }
  /**
   * Go to Parent / Child Commit, or to this commit itself (Show All Affected Files of a file's history, Go To
   * Hash/Branch/Tag); not loaded yet, the log loads up to it. `label`: what to call it if it isn't in the log.
   */
  | { type: 'logNavigate'; hash: string; to: 'parent' | 'child' | 'self'; label?: string }
  /** Where a commit is in the log as filtered now (−1: not there); `requestId` of the logLocate. */
  | { type: 'logLocated'; requestId: number; hash: string; index: number }
  /** The commit wasn't in the log because of the filters, and the user chose Reset Filters: show it without them. */
  | { type: 'logResetFilters'; hash: string; label: string }
  /** The authors for the User filter, and the user's own name ("me"). */
  | { type: 'logUsers'; users: string[]; me?: string }
  /** Compare with Current Branch: show the commits of `head` that `base` doesn't have. */
  | { type: 'logCompare'; base: string; head: string }
  /** Switch the panel to a tab (e.g. Local Changes after a merge stopped on conflicts). */
  | { type: 'showTab'; tab: 'changes' | 'stash' | 'log' }
  // Stash tab of the panel
  | { type: 'stashes'; stashes: StashEntry[] }
  | {
    type: 'stashFiles'; hash: string; files: FileEntry[]; error?: string;
    folderIcon?: IconRef; folderOpenIcon?: IconRef; iconCss: string;
  }
  /** The stash list changed (stashed, applied, dropped elsewhere): ask again. */
  | { type: 'stashChanged' }
  // Diff window
  | {
    type: 'diffInit'; title: string; files: FileEntry[]; selected?: string; prefs: DiffWindowPrefs;
    folderIcon?: IconRef; folderOpenIcon?: IconRef; iconCss: string;
  }
  // Push Commits dialog: `pushInit` when it opens, `pushInfo` after another remote or target.
  | { type: 'pushInit'; info: PushInfo; prefs: PushPrefs }
  | { type: 'pushInfo'; info: PushInfo }
  /** Files of a row of the commit list: `key` is "all" (the branch row) or a commit hash. */
  | {
    type: 'pushFiles'; key: string; files: FileEntry[]; error?: string;
    folderIcon?: IconRef; folderOpenIcon?: IconRef; iconCss: string;
  }
  // Edit Commit Message dialog
  | { type: 'messageInit'; hint: string; message: string }
  // A small form dialog (Stash Changes, Unstash Changes, Edit Remote)
  | ({ type: 'formInit' } & FormQuestion)
  // Interactive Rebase dialog: commits newest first (like the Log), `from` selected at first; `steps`
  // (oldest first) is the plan to start from instead of picking everything, e.g. after autosquash.
  | { type: 'rebaseInit'; commits: RebaseCommit[]; from: string; steps?: RebaseStep[] }
  // History tab: `fileHistoryShow` opens it for a file (Show History, History up to Here, … for Selection),
  // `fileHistory` is the commits for it, `fileHistoryDetails` the message of the selected one.
  | { type: 'fileHistoryShow'; target: HistoryTarget }
  | { type: 'fileHistory'; target: HistoryTarget; commits: HistoryCommit[]; more: boolean; error?: string }
  | { type: 'fileHistoryDetails'; hash: string; details: CommitDetails; branches?: string[] }
  // Conflicts dialog: what stopped ("Merging feature into main"), the column titles ("Yours (main)"),
  // the files left in conflict; `select` asks to select these files.
  | { type: 'conflictsInit'; description: string; yours: string; theirs: string; files: ConflictRow[]; iconCss: string; select?: string[] };

/** What the History tab shows: a file's history (from `rev` back: History up to Here), or of its `lines`. */
export interface HistoryTarget {
  /** Repo-relative path, as the file is called now (or at `rev`). */
  path: string;
  rev?: string;
  /** Show History for Selection: first and last line, from 1. */
  lines?: [number, number];
}

/** A commit of a file's history, with the file as that commit changed it (its path then). */
export interface HistoryCommit extends LogCommit {
  file?: FileEntry;
}

export type HistoryAction = 'showDiff' | 'compareLocal' | 'openRevision' | 'getRevision' | 'affected' | 'copy';

/** What one side of a conflict did to the file. */
export type ConflictSide = 'modified' | 'added' | 'deleted';

/** A file of the Conflicts dialog. Yours / theirs as JetBrains has them: yours is your branch (in a rebase, git's "theirs"). */
export interface ConflictRow {
  path: string;
  icon?: IconRef;
  yours: ConflictSide;
  theirs: ConflictSide;
  /** Why Merge… can't take it (deleted on one side, binary); undefined: it can. */
  noMerge?: string;
}

export type FromWebview =
  | { type: 'ready' }
  | { type: 'refresh' }
  | { type: 'requestDiff'; requestId: number; path: string }
  /** The editable right side of a working-tree diff changed (typing, a revert arrow): its whole new text. */
  | { type: 'editWorkingFile'; path: string; content: string }
  | { type: 'open'; path: string }
  | { type: 'rollback'; paths: string[] }
  | { type: 'addToVcs'; paths: string[] }
  /** Delete key in the changes tree (the extension asks first). */
  | { type: 'deleteFiles'; paths: string[] }
  // Stash tab of the panel
  | { type: 'stashList' }
  | { type: 'stashFilesRequest'; hash: string }
  | { type: 'stashDiff'; hash: string; path: string; requestId: number }
  | { type: 'stashAction'; action: StashAction; hash?: string; path?: string }
  | CommitRequest
  | { type: 'amendToggled'; amend: boolean; currentMessage: string }
  // Local Changes panel
  | { type: 'selectRepo'; root: string }
  | { type: 'openCommit'; paths: string[]; push: boolean }
  /** The ⚙ of the panel's commit form: Commit Checks to pick. */
  | { type: 'commitOptions' }
  /** ⌘T in the Git panel: Update Project…, as in JetBrains. */
  | { type: 'updateProject' }
  // Commit dialog
  | { type: 'draft'; message: string; author: string }
  | { type: 'prefs'; prefs: DialogPrefs }
  | { type: 'commitChecks'; checks: CommitChecks }
  | { type: 'history' }
  | { type: 'cancel' }
  /** The modal dialog was resized (webview size, without VS Code's modal title bar and border). */
  | { type: 'dialogSize'; width: number; height: number }
  // Log tab of the panel
  | { type: 'logRefsRequest' }
  | { type: 'logLoad'; requestId: number; filter: LogFilter; skip: number; count: number }
  /** `hashes`: several selected commits, in the order of the Log (newest first); `hash` is the focused one. */
  | { type: 'logSelect'; hash: string; hashes?: string[] }
  /** "Select…" of a filter drop-down: several branches or users, a period, files and folders. */
  | { type: 'logPick'; kind: LogPickKind; filter: LogFilter }
  /** Where a commit not loaded yet is in the log (a branch clicked in the Branches pane, Go to Parent, …). */
  | { type: 'logLocate'; requestId: number; filter: LogFilter; hash: string; label: string }
  | { type: 'logUsersRequest' }
  /** ⌘F in the Log: Go To Hash/Branch/Tag. */
  | { type: 'logGoTo' }
  | { type: 'logShowDiff'; hash: string; path?: string; hashes?: string[] }
  /** Log toolbar buttons and the Delete key in the Branches pane. */
  | {
    type: 'logAction'; action: 'newBranch' | 'update' | 'deleteBranch' | 'fetch' | 'compare' | 'favorite';
    ref?: string; branchKind?: 'head' | 'local' | 'remote' | 'tag'; current?: boolean;
  }
  | { type: 'copy'; text: string }
  // Diff window
  | { type: 'diffPrefs'; prefs: DiffWindowPrefs }
  // Push Commits dialog
  | { type: 'pushSelect'; key: string }
  | { type: 'pushDiff'; key: string; path: string; requestId: number }
  /** Click on the remote: pick another one or define one. */
  | { type: 'pushRemote' }
  /** The target branch name was edited. */
  | { type: 'pushTarget'; target: string }
  | { type: 'pushRun'; force: boolean; tags: PushTags }
  | { type: 'pushPrefs'; prefs: PushPrefs }
  /** The bar of a stopped rebase / merge / cherry-pick / revert in Local Changes. */
  | { type: 'operation'; action: 'continue' | 'skip' | 'abort' }
  /** F2 on a commit in the Log. */
  | { type: 'editMessage'; hash: string }
  // Edit Commit Message dialog
  | { type: 'messageOk'; message: string }
  // A form dialog: OK with the values of its fields.
  | { type: 'formOk'; values: FormValues }
  // Interactive Rebase dialog: the todo, oldest commit first.
  | { type: 'rebaseStart'; steps: RebaseStep[] }
  // History tab
  | { type: 'fileHistoryLoad'; target: HistoryTarget }
  | { type: 'fileHistorySelect'; hash: string }
  | { type: 'fileHistoryDiff'; hash: string; path: string; requestId: number }
  /** Its toolbar and keys; `path` is the file as that commit has it. */
  | { type: 'fileHistoryAction'; action: HistoryAction; hash: string; path: string }
  /** F4 on the files of a commit in the Log: Jump to Source (`key`: the commit, or commits joined with commas). */
  | { type: 'commitFiles'; action: 'open'; key: string; paths: string[] }
  /** "Resolve" of the Merge Conflicts group and the bar in Local Changes: the Conflicts dialog. */
  | { type: 'resolveConflicts'; paths?: string[] }
  // Conflicts dialog
  | { type: 'conflictsAccept'; paths: string[]; side: 'yours' | 'theirs' }
  | { type: 'conflictsMerge'; path: string };
