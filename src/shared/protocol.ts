// Messages exchanged between the extension host and its two webviews: the Local Changes panel and the
// Commit Changes dialog. Both run the same bundle (media/webview.js); <body data-view> tells them apart.

export type FileKind = 'modified' | 'added' | 'deleted' | 'renamed' | 'unversioned' | 'conflict';
export type GroupId = 'conflicts' | 'changes' | 'unversioned';

/** Which UI a webview hosts. */
export type ViewKind = 'panel' | 'dialog';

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
  | { type: 'setMessage'; message: string };

export type FromWebview =
  | { type: 'ready' }
  | { type: 'refresh' }
  | { type: 'requestDiff'; requestId: number; path: string }
  | { type: 'open'; path: string }
  | { type: 'rollback'; paths: string[] }
  | { type: 'addToVcs'; paths: string[] }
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
  | { type: 'dialogSize'; width: number; height: number };
