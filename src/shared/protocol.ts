// Messages exchanged between the extension host and its two webviews: the Local Changes panel and the
// Commit Changes dialog. Both run the same bundle (media/webview.js); <body data-view> tells them apart.

export type FileKind = 'modified' | 'added' | 'deleted' | 'renamed' | 'unversioned' | 'conflict';
export type GroupId = 'conflicts' | 'changes' | 'unversioned';

/** Which UI a webview hosts: the Git panel, the Commit Changes dialog or the diff window of a commit. */
export type ViewKind = 'panel' | 'dialog' | 'diff';

export type DiffMode = 'split' | 'unified';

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
}

export interface RefsInfo {
  head: { branch: string | null; hash: string | null };
  local: BranchRef[];
  /** "origin/master" etc. */
  remote: BranchRef[];
  tags: BranchRef[];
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

export interface LogFilter {
  text: string;
  regex: boolean;
  matchCase: boolean;
  /** Revision to show (a branch, a tag, "HEAD"); none means all branches. */
  branch?: string;
  user?: string;
  since?: string;
  until?: string;
  /** What the Date button shows, e.g. "Last 7 days". */
  dateLabel?: string;
  /** Repo-relative paths. */
  paths?: string[];
}

export type LogPickKind = 'branch' | 'user' | 'date' | 'paths';

/** Diff window layout the extension keeps between openings. */
export interface DiffWindowPrefs {
  mode?: DiffMode;
  collapse?: boolean;
  groupByDir?: boolean;
  /** Width of the file list, px. */
  listWidth?: number;
}

export interface CommitRequest {
  type: 'commit';
  message: string;
  amend: boolean;
  paths: string[];
  push: boolean;
  signOff?: boolean;
  author?: string;
}

export type ToWebview =
  | StateMessage
  | DiffMessage
  | { type: 'palette'; palette: SyntaxPalette }
  | { type: 'busy'; busy: boolean; label?: string }
  | { type: 'amendMessage'; message: string }
  | { type: 'error'; message: string }
  // Local Changes panel
  | { type: 'config'; nonModalCommit: boolean }
  | { type: 'committed' }
  /** Focus the commit message; with `include`, check exactly these files first (non-modal "Commit File…"). */
  | { type: 'focusMessage'; include?: string[] }
  // Commit dialog. `included: null` means the default: everything in Changes.
  | { type: 'dialogInit'; included: string[] | null; push: boolean; message: string; author: string; prefs: DialogPrefs }
  | { type: 'include'; included: string[] | null; push: boolean }
  | { type: 'setMessage'; message: string }
  // Log tab of the panel
  | { type: 'logRefs'; refs: RefsInfo }
  | { type: 'logCommits'; requestId: number; skip: number; commits: LogCommit[]; hasMore: boolean; error?: string }
  /** Branches, tags or HEAD moved: the log should reload. */
  | { type: 'logChanged' }
  | {
    type: 'logDetails'; hash: string; details?: CommitDetails; files: FileEntry[]; error?: string;
    folderIcon?: IconRef; folderOpenIcon?: IconRef; iconCss: string;
  }
  | { type: 'logContains'; hash: string; branches: string[] }
  | { type: 'logPicked'; kind: LogPickKind; filter: Partial<LogFilter> }
  /** Go to Parent / Child Commit (context menu of a commit). */
  | { type: 'logNavigate'; hash: string; to: 'parent' | 'child' }
  /** Switch the panel to a tab (e.g. Local Changes after a merge stopped on conflicts). */
  | { type: 'showTab'; tab: 'changes' | 'log' }
  // Diff window
  | {
    type: 'diffInit'; title: string; files: FileEntry[]; selected?: string; prefs: DiffWindowPrefs;
    folderIcon?: IconRef; folderOpenIcon?: IconRef; iconCss: string;
  };

export type FromWebview =
  | { type: 'ready' }
  | { type: 'refresh' }
  | { type: 'requestDiff'; requestId: number; path: string }
  | { type: 'open'; path: string }
  | { type: 'rollback'; paths: string[] }
  | { type: 'addToVcs'; paths: string[] }
  /** Delete key in the changes tree (the extension asks first). */
  | { type: 'deleteFiles'; paths: string[] }
  | CommitRequest
  | { type: 'amendToggled'; amend: boolean; currentMessage: string }
  // Local Changes panel
  | { type: 'selectRepo'; root: string }
  | { type: 'openCommit'; paths: string[]; push: boolean }
  // Commit dialog
  | { type: 'draft'; message: string; author: string }
  | { type: 'prefs'; prefs: DialogPrefs }
  | { type: 'history' }
  | { type: 'cancel' }
  /** The modal dialog was resized (webview size, without VS Code's modal title bar and border). */
  | { type: 'dialogSize'; width: number; height: number }
  // Log tab of the panel
  | { type: 'logRefsRequest' }
  | { type: 'logLoad'; requestId: number; filter: LogFilter; skip: number; count: number }
  | { type: 'logSelect'; hash: string }
  | { type: 'logPick'; kind: LogPickKind; filter: LogFilter }
  | { type: 'logShowDiff'; hash: string; path?: string }
  /** Log toolbar buttons and the Delete key in the Branches pane. */
  | {
    type: 'logAction'; action: 'newBranch' | 'update' | 'deleteBranch' | 'fetch';
    ref?: string; branchKind?: 'head' | 'local' | 'remote'; current?: boolean;
  }
  | { type: 'copy'; text: string }
  // Diff window
  | { type: 'diffPrefs'; prefs: DiffWindowPrefs };
