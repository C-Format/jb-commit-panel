// Turns the flat list of changed files into the visible rows of the changes tree.
import type { FileEntry, GroupId } from '../src/shared/protocol';

export const GROUP_ORDER: GroupId[] = ['conflicts', 'changes', 'unversioned'];
export const GROUP_LABELS: Record<GroupId, string> = {
  conflicts: 'Merge Conflicts',
  changes: 'Changes',
  unversioned: 'Unversioned Files',
};

export interface GroupRow {
  kind: 'group';
  key: string;
  group: GroupId;
  label: string;
  depth: number;
  expanded: boolean;
  files: FileEntry[];
}

export interface DirRow {
  kind: 'dir';
  key: string;
  group: GroupId;
  dir: string;
  label: string;
  depth: number;
  expanded: boolean;
  files: FileEntry[];
}

export interface FileRow {
  kind: 'file';
  key: string;
  file: FileEntry;
  depth: number;
}

export type Row = GroupRow | DirRow | FileRow;

export const fileKey = (path: string) => `f:${path}`;
export const basename = (p: string) => p.slice(p.lastIndexOf('/') + 1);
export const dirname = (p: string) => {
  const i = p.lastIndexOf('/');
  return i < 0 ? '' : p.slice(0, i);
};

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const byName = (a: FileEntry, b: FileEntry) =>
  cmp(basename(a.path).toLowerCase(), basename(b.path).toLowerCase()) || cmp(a.path, b.path);

interface DirNode {
  name: string;
  path: string;
  dirs: Map<string, DirNode>;
  files: FileEntry[];
  all: FileEntry[];
}

/** `showGroups: false` puts the files at the top level, without "Changes N files" rows (commit files). */
export function buildRows(
  files: FileEntry[], groupByDir: boolean, collapsed: Set<string>, ignoreCollapsed = false, showGroups = true,
): Row[] {
  const rows: Row[] = [];
  const top = showGroups ? 1 : 0;
  for (const group of GROUP_ORDER) {
    const groupFiles = files.filter((f) => f.group === group);
    if (!groupFiles.length) continue;
    const key = `g:${group}`;
    const expanded = ignoreCollapsed || !showGroups || !collapsed.has(key);
    if (showGroups) rows.push({ kind: 'group', key, group, label: GROUP_LABELS[group], depth: 0, expanded, files: groupFiles });
    if (!expanded) continue;
    if (groupByDir) {
      emitDir(buildTree(groupFiles), group, top, rows, collapsed, ignoreCollapsed);
    } else {
      for (const f of [...groupFiles].sort(byName)) rows.push({ kind: 'file', key: fileKey(f.path), file: f, depth: top });
    }
  }
  return rows;
}

/** All files in display order, ignoring collapsed nodes (used for ←/→ file navigation). */
export function filesInOrder(files: FileEntry[], groupByDir: boolean): FileEntry[] {
  return buildRows(files, groupByDir, new Set(), true, true)
    .filter((r): r is FileRow => r.kind === 'file')
    .map((r) => r.file);
}

/** Keys of the group/dir rows that contain a file, so they can be expanded to reveal it. */
export function ancestorKeys(file: FileEntry, groupByDir: boolean): string[] {
  const keys = [`g:${file.group}`];
  if (groupByDir) {
    const parts = file.path.split('/');
    for (let i = 1; i < parts.length; i++) keys.push(`d:${file.group}:${parts.slice(0, i).join('/')}`);
  }
  return keys;
}

function buildTree(files: FileEntry[]): DirNode {
  const root: DirNode = { name: '', path: '', dirs: new Map(), files: [], all: [] };
  for (const f of files) {
    let node = root;
    node.all.push(f);
    const parts = f.path.split('/');
    for (let i = 0; i < parts.length - 1; i++) {
      let child = node.dirs.get(parts[i]);
      if (!child) {
        child = { name: parts[i], path: node.path ? `${node.path}/${parts[i]}` : parts[i], dirs: new Map(), files: [], all: [] };
        node.dirs.set(parts[i], child);
      }
      child.all.push(f);
      node = child;
    }
    node.files.push(f);
  }
  return root;
}

function emitDir(node: DirNode, group: GroupId, depth: number, rows: Row[], collapsed: Set<string>, ignore: boolean): void {
  const dirs = [...node.dirs.values()].sort((a, b) => cmp(a.name.toLowerCase(), b.name.toLowerCase()));
  for (let d of dirs) {
    let label = d.name;
    // Compact single-child chains like JetBrains does: "src/main/java".
    while (d.files.length === 0 && d.dirs.size === 1) {
      const only: DirNode = d.dirs.values().next().value!;
      label += `/${only.name}`;
      d = only;
    }
    const key = `d:${group}:${d.path}`;
    const expanded = ignore || !collapsed.has(key);
    rows.push({ kind: 'dir', key, group, dir: d.path, label, depth, expanded, files: d.all });
    if (expanded) emitDir(d, group, depth + 1, rows, collapsed, ignore);
  }
  for (const f of [...node.files].sort(byName)) rows.push({ kind: 'file', key: fileKey(f.path), file: f, depth });
}
