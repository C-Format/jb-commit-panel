// Messages exchanged between the extension host and the Local Changes webview.

export type FileKind = 'modified' | 'added' | 'deleted' | 'renamed' | 'unversioned' | 'conflict';
export type GroupId = 'conflicts' | 'changes' | 'unversioned';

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

export type ToWebview =
  | StateMessage
  | DiffMessage
  | { type: 'palette'; palette: SyntaxPalette }
  | { type: 'busy'; busy: boolean; label?: string }
  | { type: 'committed' }
  | { type: 'amendMessage'; message: string }
  | { type: 'focusMessage' }
  | { type: 'error'; message: string };

export type FromWebview =
  | { type: 'ready' }
  | { type: 'selectRepo'; root: string }
  | { type: 'requestDiff'; requestId: number; path: string }
  | { type: 'open'; path: string }
  | { type: 'commit'; message: string; amend: boolean; paths: string[]; push: boolean }
  | { type: 'rollback'; paths: string[] }
  | { type: 'refresh' }
  | { type: 'amendToggled'; amend: boolean; currentMessage: string };
