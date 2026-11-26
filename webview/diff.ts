// Diff viewer (side-by-side or unified) built on @codemirror/merge, colored like JetBrains: modified
// lines blue, inserted green, deleted gray. Read-only, except a working-tree file: then its side can be
// edited and every change has a revert arrow (» between the sides, ↶ in the unified gutter). In the
// commit dialog every change also has a checkbox: unchecked ones stay out of the commit (partial commit).
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import {
  Change, type Chunk, diff as rawDiff, getChunks, getOriginalDoc, goToNextChunk, goToPreviousChunk, MergeView,
  presentableDiff, rejectChunk, unifiedMergeView,
} from '@codemirror/merge';
import { EditorState, type Extension, Prec, RangeSetBuilder, StateEffect, StateField, Text } from '@codemirror/state';
import {
  type BlockInfo, BlockType, Decoration, type DecorationSet, EditorView, gutter, GutterMarker, highlightSpecialChars,
  highlightWhitespace, keymap, lineNumbers, ViewPlugin, type ViewUpdate,
} from '@codemirror/view';
import { textHash } from '../src/shared/hash';
import type { DiffMode, DiffSettings, HighlightPolicy, IgnorePolicy } from '../src/shared/protocol';

export type { DiffMode };

/**
 * Checkboxes at the changes (partial commit): which start unchecked comes from the host when the diff is
 * drawn, and every change of that goes back to it, with the file as it would be committed.
 */
export interface InclusionHost {
  /** Whether each of these changes (keys from changeKeys, in order) starts unchecked. */
  initial(keys: readonly string[]): boolean[];
  changed(report: InclusionReport): void;
}

export interface InclusionReport {
  keys: string[];
  /** Per change: unchecked, left out of the commit. */
  excluded: boolean[];
  /** The working text with the unchecked changes reverted, what gets committed: when some, not all, are unchecked. */
  content?: string;
  /** textHash of the two sides it is made of (HEAD's version, the working text). */
  base: string;
  working: string;
}

export interface DiffOptions {
  original: string;
  modified: string;
  mode: DiffMode;
  collapse: boolean;
  /** The ⚙ settings: ignored differences, highlighting, whitespace, line numbers, soft wraps. */
  settings?: DiffSettings;
  language: Extension | null;
  highlight: Extension;
  dark: boolean;
  scrollTop?: number;
  /**
   * The right side is the working-tree file: editable, with revert arrows; `onChange` gets its edits.
   * `passKey`: keys of the window around the diff, which the editor leaves alone (⌘⏎ commits in the dialog).
   */
  editable?: { onChange(change: { content?: string; count: number }): void; passKey?(e: KeyboardEvent): boolean };
  /** Checkboxes at the changes (needs `editable`: the right side is the working text). */
  inclusion?: InclusionHost;
}

type Side = 'a' | 'b' | 'u';

const LIMITS = { scanLimit: 5000, timeout: 400 };

function splitLines(s: string): string[] {
  return s.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function lineOffsets(lines: string[]): number[] {
  const out = [0];
  for (const l of lines) out.push(out[out.length - 1] + l.length);
  return out;
}

/** What the ⚙ of the diff sets: which differences count, how they are marked. */
export interface DiffPolicy {
  ignore: IgnorePolicy;
  highlight: HighlightPolicy;
}

/** The policy of the ⚙ settings (anything unknown, e.g. from an older version's state, is the default). */
export function policyOf(s: DiffSettings | undefined): DiffPolicy {
  const ignore = s?.ignore;
  return {
    ignore: ignore === 'trim' || ignore === 'whitespace' || ignore === 'emptyLines' ? ignore : 'none',
    highlight: s?.highlight === 'lines' ? 'lines' : 'words',
  };
}

/** Whitespace on a line (not line breaks). */
const BLANK = /^[^\S\n]*$/;

/** The key two lines are matched by: whitespace trimmed at the ends or left out entirely when it is ignored. */
function lineKey(ignore: IgnorePolicy): (line: string) => string {
  if (ignore === 'trim') return (line) => line.trim();
  if (ignore === 'whitespace' || ignore === 'emptyLines') return (line) => line.replace(/\s+/g, '');
  return (line) => line;
}

/** True when [from, to) of `text` touches only whitespace at the start or the end of its line. */
function atLineEdge(text: string, from: number, to: number): boolean {
  const start = text.lastIndexOf('\n', from - 1) + 1;
  let end = text.indexOf('\n', to);
  if (end < 0) end = text.length;
  return BLANK.test(text.slice(start, to)) || BLANK.test(text.slice(from, end));
}

/** A word-level change inside a block that the ignore policy doesn't count (whitespace only). */
function ignorable(ch: Change, a: string, b: string, ignore: IgnorePolicy): boolean {
  if (ignore === 'none') return false;
  const da = a.slice(ch.fromA, ch.toA);
  const db = b.slice(ch.fromB, ch.toB);
  if (ignore === 'emptyLines') return !/\S/.test(da) && !/\S/.test(db);
  if (!BLANK.test(da) || !BLANK.test(db)) return false;
  return ignore === 'whitespace' || (atLineEdge(a, ch.fromA, ch.toA) && atLineEdge(b, ch.fromB, ch.toB));
}

/**
 * JetBrains-style diff: match whole lines first, then find word-level changes inside modified
 * blocks. Plain character diffs tend to drag neighbouring lines into a change (an inserted line
 * shows up as "previous line deleted and re-added"); diffing lines first keeps blocks clean.
 *
 * Ignored whitespace (⚙): lines that differ only in whitespace match (trimmed at the ends, or all of it), and
 * changes inside a block that are only whitespace aren't marked; with empty lines ignored too, blocks that
 * only add or remove blank lines or break lines differently don't count. (CodeMirror tidies the result
 * up afterwards, makePresentable: words, changes less than 3 characters apart joined.)
 */
export function lineThenWordDiff(a: string, b: string, ignore: IgnorePolicy = 'none'): readonly Change[] {
  const la = splitLines(a);
  const lb = splitLines(b);
  const key = lineKey(ignore);
  // Encode every distinct line as one character so the fast string diff works on lines.
  const ids = new Map<string, number>();
  const encode = (lines: string[]) => {
    let out = '';
    for (const line of lines) {
      const k = key(line);
      let id = ids.get(k);
      if (id === undefined) ids.set(k, (id = ids.size));
      out += String.fromCharCode(0x100 + id);
    }
    return out;
  };
  const ea = encode(la);
  const eb = encode(lb);
  if (ids.size > 0xd800 - 0x100) return presentableDiff(a, b, LIMITS); // too many distinct lines to encode

  const offA = lineOffsets(la);
  const offB = lineOffsets(lb);
  const trim = (s: string, from: number, to: number) => (to > from && s.charCodeAt(to - 1) === 10 ? to - 1 : to);
  const squash = (s: string) => s.replace(/\s+/g, '');
  const out: Change[] = [];
  for (const c of rawDiff(ea, eb, LIMITS)) {
    const fa = offA[c.fromA], ta = offA[c.toA], fb = offB[c.fromB], tb = offB[c.toB];
    const blockA = a.slice(fa, ta);
    const blockB = b.slice(fb, tb);
    // Blank lines added or removed, a line broken in two or joined: nothing but whitespace differs.
    if (ignore === 'emptyLines' && squash(blockA) === squash(blockB)) continue;
    if (fa === ta || fb === tb) {
      out.push(new Change(fa, ta, fb, tb)); // whole lines inserted or deleted
      continue;
    }
    const inner = presentableDiff(blockA, blockB, { scanLimit: 2000, timeout: 100 }).filter((ch) => !ignorable(ch, blockA, blockB, ignore));
    let changed = 0;
    for (const ch of inner) changed += ch.toA - ch.fromA + ch.toB - ch.fromB;
    if (!inner.length || inner.length > 40 || changed > 0.7 * (blockA.length + blockB.length)) {
      // Lines are too different for word highlighting to help: mark the block as a whole.
      out.push(new Change(fa, trim(a, fa, ta), fb, trim(b, fb, tb)));
    } else {
      for (const ch of inner) out.push(new Change(fa + ch.fromA, fa + ch.toA, fb + ch.fromB, fb + ch.toB));
    }
  }
  return out;
}

const lineClass = {
  ins: Decoration.line({ class: 'jb-ins' }),
  mod: Decoration.line({ class: 'jb-mod' }),
  del: Decoration.line({ class: 'jb-del' }),
  insWhole: Decoration.line({ class: 'jb-ins jb-whole' }),
  modWhole: Decoration.line({ class: 'jb-mod jb-whole' }),
  delWhole: Decoration.line({ class: 'jb-del jb-whole' }),
};

/** True when the chunk is one change covering all of its lines (nothing to highlight word by word). */
function isWhole(ch: Chunk): boolean {
  if (ch.fromA === ch.toA || ch.fromB === ch.toB) return true;
  if (ch.changes.length !== 1) return false;
  const c = ch.changes[0];
  return c.fromA === 0 && c.fromB === 0 && c.toA >= ch.endA - ch.fromA && c.toB >= ch.endB - ch.fromB;
}

const outClasses = new Map<string, Decoration>();
/** A line decoration with extra classes: an unchecked change is drawn as an outline, not filled. */
function withClasses(base: Decoration, extra: string): Decoration {
  if (!extra) return base;
  const cls = `${(base.spec as { class: string }).class} ${extra}`;
  let deco = outClasses.get(cls);
  if (!deco) outClasses.set(cls, (deco = Decoration.line({ class: cls })));
  return deco;
}

/** The unchecked changes, by chunk index, of the view (or of the other side of a merge view). */
type ExcludedOf = (state: EditorState) => readonly boolean[] | undefined;

/**
 * Line decorations that tell inserted / modified / deleted chunks apart (merge itself only marks "changed"),
 * and the unchecked ones (left out of the commit) from the checked.
 */
function chunkKinds(side: Side, excludedOf?: ExcludedOf): Extension {
  const build = (state: EditorState): DecorationSet => {
    const info = getChunks(state);
    if (!info) return Decoration.none;
    const out = excludedOf?.(state);
    const builder = new RangeSetBuilder<Decoration>();
    info.chunks.forEach((ch, i) => {
      const whole = isWhole(ch);
      const excluded = !!out?.[i];
      let from: number;
      let to: number;
      let deco: Decoration;
      if (side === 'a') {
        if (ch.fromA === ch.toA) return;
        from = ch.fromA;
        to = ch.endA;
        deco = ch.fromB === ch.toB ? lineClass.delWhole : whole ? lineClass.modWhole : lineClass.mod;
      } else {
        if (ch.fromB === ch.toB) {
          // Unified: the old lines of a deletion sit above the next line, which outlines them when unchecked.
          if (excluded && side === 'u') {
            const line = state.doc.lineAt(Math.min(ch.fromB, state.doc.length));
            builder.add(line.from, line.from, Decoration.line({ class: 'jb-out-alone' }));
          }
          return;
        }
        from = ch.fromB;
        to = ch.endB;
        // In the unified view every new line is "inserted"; the old lines are shown above it as deletions.
        deco = side === 'u' || ch.fromA === ch.toA
          ? (whole ? lineClass.insWhole : lineClass.ins)
          : (whole ? lineClass.modWhole : lineClass.mod);
      }
      // Unified: a change with old lines starts with them, so its first new line doesn't start the outline.
      const oldAbove = side === 'u' && ch.fromA < ch.toA;
      for (let pos = from; ;) {
        const line = state.doc.lineAt(pos);
        const last = line.to >= to || line.to >= state.doc.length;
        let extra = '';
        if (excluded) {
          extra = 'jb-out';
          if (line.from === from) extra += oldAbove ? ' jb-out-next' : ' jb-out-first';
          if (last) extra += ' jb-out-last';
        }
        builder.add(line.from, line.from, withClasses(deco, extra));
        if (last) break;
        pos = line.to + 1;
      }
    });
    return builder.finish();
  };
  return ViewPlugin.fromClass(class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = build(view.state);
    }
    update(u: ViewUpdate) {
      if (u.docChanged || getChunks(u.state)?.chunks !== getChunks(u.startState)?.chunks
        || (excludedOf && (excludedOf(u.state) !== excludedOf(u.startState) || u.transactions.some((tr) => tr.effects.some((e) => e.is(inclusionShown)))))) {
        this.decorations = build(u.state);
      }
    }
  }, { decorations: (v) => v.decorations });
}

/** ↶ in the unified view's gutter, at the first line of each change. */
class RevertMarker extends GutterMarker {
  toDOM(): Node {
    const el = document.createElement('span');
    el.className = 'jb-revert codicon codicon-discard';
    el.title = 'Revert';
    return el;
  }
}
const revertMarker = new RevertMarker();

const chunkLine = (state: EditorState, ch: Chunk) => state.doc.lineAt(Math.min(ch.fromB, state.doc.length)).from;

const chunksOf = (state: EditorState): readonly Chunk[] => getChunks(state)?.chunks ?? [];

/** Index of the chunk whose block of old lines (unified view) is at this position. */
const oldBlocks = new WeakMap<readonly Chunk[], Map<number, number>>();
function chunkWithOldLinesAt(chunks: readonly Chunk[], pos: number): number {
  let map = oldBlocks.get(chunks);
  if (!map) {
    map = new Map();
    chunks.forEach((ch, i) => {
      if (ch.fromA < ch.toA) map!.set(ch.fromB, i);
    });
    oldBlocks.set(chunks, map);
  }
  return map.get(pos) ?? -1;
}

/**
 * A gutter with a mark per change (revert arrow, checkbox): at the line the change starts at (for a
 * deletion, the line after it), or in the unified view next to its old lines, where the change begins.
 */
function chunkGutter(o: {
  cls: string;
  unified: boolean;
  marker: (state: EditorState, index: number) => GutterMarker;
  spacer: GutterMarker;
  /** Widget marks only follow `markers` when told to. */
  changed: (u: ViewUpdate) => boolean;
  click: (view: EditorView, index: number) => void;
  target: string;
}): Extension {
  return gutter({
    class: o.cls,
    markers: (view) => {
      const builder = new RangeSetBuilder<GutterMarker>();
      let last = -1;
      chunksOf(view.state).forEach((ch, i) => {
        if (o.unified && ch.fromA < ch.toA) return; // next to the old lines instead
        const at = chunkLine(view.state, ch);
        if (at <= last) return;
        builder.add(at, at, o.marker(view.state, i));
        last = at;
      });
      return builder.finish();
    },
    // Only when wanted: `undefined` would replace the gutter's own default and break it.
    ...(o.unified ? {
      widgetMarker: (view: EditorView, _widget: unknown, block: BlockInfo) => {
        if (block.type !== BlockType.WidgetBefore) return null;
        const i = chunkWithOldLinesAt(chunksOf(view.state), block.from);
        return i < 0 ? null : o.marker(view.state, i);
      },
    } : {}),
    lineMarkerChange: o.changed,
    initialSpacer: () => o.spacer,
    domEventHandlers: {
      mousedown: (view, line, event) => {
        if (!(event.target as HTMLElement).closest(o.target)) return false;
        const i = chunksOf(view.state).findIndex((c) => chunkLine(view.state, c) === line.from);
        if (i < 0) return false;
        o.click(view, i);
        event.preventDefault();
        return true;
      },
    },
  });
}

const chunksChanged = (u: ViewUpdate) => getChunks(u.state)?.chunks !== getChunks(u.startState)?.chunks;

function revertGutter(): Extension {
  return chunkGutter({
    cls: 'jb-revert-gutter',
    unified: true,
    marker: () => revertMarker,
    spacer: revertMarker,
    changed: chunksChanged,
    click: (view, i) => rejectChunk(view, chunksOf(view.state)[i].fromB),
    target: '.jb-revert',
  });
}

// ---------------------------------------------------------------- checkboxes at the changes (partial commit)

/** Identifies each change by its text on both sides (and how many equal ones come before it). */
export function changeKeys(a: Text, b: Text, chunks: readonly Chunk[]): string[] {
  const seen = new Map<string, number>();
  return chunks.map((ch) => {
    const key = textHash(`${a.sliceString(ch.fromA, Math.min(ch.toA, a.length))}\0${b.sliceString(ch.fromB, Math.min(ch.toB, b.length))}`);
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    return n ? `${key}.${n}` : key;
  });
}

/** Text B with some changes reverted to A, each the way its revert arrow does it (rejectChunk). */
export function revertChanges(a: Text, b: Text, chunks: readonly Chunk[], revert: readonly boolean[]): string {
  const parts: string[] = [];
  let pos = 0;
  chunks.forEach((ch, i) => {
    if (!revert[i]) return;
    let insert = a.sliceString(ch.fromA, Math.max(ch.fromA, ch.toA - 1));
    if (ch.fromA !== ch.toA && ch.toB <= b.length) insert += '\n';
    parts.push(b.sliceString(pos, ch.fromB), insert);
    pos = Math.min(b.length, ch.toB);
  });
  parts.push(b.sliceString(pos));
  return parts.join('');
}

/** A change on the working side and whether it is unchecked; the positions follow edits. */
interface Mark {
  from: number;
  to: number;
  excluded: boolean;
}

interface Inclusion {
  /** The chunks `marks` belong to; null until the merge view has computed them. */
  chunks: readonly Chunk[] | null;
  marks: readonly Mark[];
  /** Per chunk, for drawing: unchecked. */
  excluded: readonly boolean[];
  /** Every change unchecked (the whole file is): a change typed in apart from the others starts unchecked too. */
  allOut: boolean;
}

const setExcluded = StateEffect.define<readonly boolean[]>();
/** The left side of a merge view redraws its unchecked changes: their state lives in the right side. */
const inclusionShown = StateEffect.define<null>();

function inclusionField(initial: (state: EditorState, chunks: readonly Chunk[]) => boolean[]): StateField<Inclusion> {
  const make = (chunks: readonly Chunk[] | null, marks: readonly Mark[], allOut: boolean): Inclusion => {
    const excluded = marks.map((m) => m.excluded);
    return { chunks, marks, excluded, allOut: marks.length ? excluded.every(Boolean) : allOut };
  };
  const start = (state: EditorState, chunks: readonly Chunk[]): Inclusion => {
    const flags = initial(state, chunks);
    return make(chunks, chunks.map((ch, i) => ({ from: ch.fromB, to: ch.toB, excluded: !!flags[i] })), false);
  };
  return StateField.define<Inclusion>({
    create(state) {
      const chunks = getChunks(state)?.chunks;
      return chunks ? start(state, chunks) : make(null, [], false);
    },
    update(value, tr) {
      let { chunks, marks } = value;
      if (tr.docChanged) {
        marks = marks.map((m) => ({ from: tr.changes.mapPos(m.from, -1), to: tr.changes.mapPos(m.to, 1), excluded: m.excluded }));
      }
      const now = getChunks(tr.state)?.chunks;
      if (now && now !== chunks) {
        if (!chunks) return start(tr.state, now);
        // After an edit a change keeps the checkbox of the old ones it overlaps (unchecked if any of them
        // was); one typed in apart from them is unchecked only when the whole file is.
        const old = marks;
        let j = 0;
        marks = now.map((ch) => {
          while (j < old.length && old[j].to < ch.fromB) j++;
          let over = false;
          let excluded = false;
          for (let k = j; k < old.length && old[k].from <= ch.toB; k++) {
            over = true;
            excluded ||= old[k].excluded;
          }
          return { from: ch.fromB, to: ch.toB, excluded: over ? excluded : value.allOut };
        });
        chunks = now;
      }
      for (const e of tr.effects) {
        if (e.is(setExcluded)) marks = marks.map((m, i) => (i < e.value.length ? { ...m, excluded: e.value[i] } : m));
      }
      if (marks === value.marks && chunks === value.chunks) return value;
      return make(chunks, marks, value.allOut);
    },
  });
}

class IncludeMarker extends GutterMarker {
  constructor(readonly on: boolean) {
    super();
  }

  eq(other: GutterMarker): boolean {
    return other instanceof IncludeMarker && other.on === this.on;
  }

  toDOM(): Node {
    const el = document.createElement('span');
    el.className = `check jb-include ${this.on ? 'on' : 'off'}`;
    el.title = this.on ? 'Exclude from Commit' : 'Include into Commit';
    el.setAttribute('role', 'checkbox');
    el.setAttribute('aria-checked', String(this.on));
    return el;
  }
}
const includeOn = new IncludeMarker(true);
const includeOff = new IncludeMarker(false);

const hashes = new WeakMap<Text, string>();
const hashOf = (t: Text) => {
  let h = hashes.get(t);
  if (h === undefined) hashes.set(t, (h = textHash(t.toString())));
  return h;
};

/**
 * Checkboxes on the working side of the diff: a click checks or unchecks its change, edits carry the
 * state over, and the host hears of every change (`other`: the left side of a merge view, to redraw).
 */
function inclusion(host: InclusionHost, unified: boolean, aDoc: (state: EditorState) => Text, other?: () => EditorView | undefined): {
  field: StateField<Inclusion>; extension: Extension;
} {
  const field = inclusionField((state, chunks) => host.initial(changeKeys(aDoc(state), state.doc, chunks)));
  const report = (state: EditorState) => {
    const v = state.field(field);
    if (!v.chunks) return;
    const a = aDoc(state);
    const b = state.doc;
    const some = v.excluded.some(Boolean);
    const all = v.excluded.every(Boolean);
    try {
      host.changed({
        keys: changeKeys(a, b, v.chunks),
        excluded: [...v.excluded],
        content: some && !all ? revertChanges(a, b, v.chunks, v.excluded) : undefined,
        base: hashOf(a),
        working: hashOf(b),
      });
    } catch (e) {
      console.error(e);
    }
  };
  const poke = () => queueMicrotask(() => other?.()?.dispatch({ effects: inclusionShown.of(null) }));
  const reporter = ViewPlugin.fromClass(class {
    constructor(view: EditorView) {
      report(view.state);
      poke();
    }

    update(u: ViewUpdate) {
      if (u.startState.field(field) === u.state.field(field)) return;
      report(u.state);
      poke();
    }
  });
  const checkboxes = chunkGutter({
    cls: 'jb-include-gutter',
    unified,
    marker: (state, i) => (state.field(field).excluded[i] ? includeOff : includeOn),
    spacer: includeOff,
    changed: (u) => u.startState.field(field) !== u.state.field(field),
    click: (view, i) => {
      const flags = [...view.state.field(field).excluded];
      flags[i] = !flags[i];
      view.dispatch({ effects: setExcluded.of(flags) });
    },
    target: '.jb-include',
  });
  return { field, extension: [field, checkboxes, reporter] };
}

/** The host's checkboxes again (the file was checked or unchecked as a whole). */
function resyncInclusion(view: EditorView, field: StateField<Inclusion>, host: InclusionHost, aDoc: Text): void {
  const v = view.state.field(field, false);
  if (!v?.chunks) return;
  const flags = host.initial(changeKeys(aDoc, view.state.doc, v.chunks));
  if (flags.length && flags.some((f, i) => f !== v.excluded[i])) view.dispatch({ effects: setExcluded.of(flags) });
}

/** » between the sides: the chunk of the right side gets the left side's text back. */
function revertButton(): HTMLElement {
  const b = document.createElement('button');
  b.className = 'jb-revert';
  b.title = 'Revert';
  b.setAttribute('aria-label', 'Revert');
  b.textContent = '»';
  return b;
}

/** Undo and redo stay in the diff: the webview would hand them to VS Code otherwise. */
const isUndoRedo = (e: KeyboardEvent) => (e.metaKey || e.ctrlKey) && !e.altKey && (e.code === 'KeyZ' || e.code === 'KeyY');

function editing({ onChange, passKey }: NonNullable<DiffOptions['editable']>): Extension {
  return [
    history(),
    keymap.of([...defaultKeymap, ...historyKeymap]),
    // Before the keymap: once it handles ⌘Z, later handlers don't run.
    Prec.highest(EditorView.domEventHandlers({
      keydown: (e) => {
        if (isUndoRedo(e)) e.stopPropagation();
        // "Handled" keeps the keymap off it (⌘⏎ would insert a line); it still goes on to the window.
        return !!passKey?.(e);
      },
    })),
    EditorView.updateListener.of((u) => {
      const chunksChanged = getChunks(u.state)?.chunks !== getChunks(u.startState)?.chunks;
      if (!u.docChanged && !chunksChanged) return;
      onChange({ content: u.docChanged ? u.state.doc.toString() : undefined, count: getChunks(u.state)?.chunks.length ?? 0 });
    }),
  ];
}

function editorTheme(dark: boolean): Extension {
  return EditorView.theme({
    '&': {
      color: 'var(--vscode-editor-foreground)',
      backgroundColor: 'var(--vscode-editor-background)',
      fontSize: 'var(--vscode-editor-font-size)',
    },
    '.cm-scroller': {
      fontFamily: 'var(--vscode-editor-font-family)',
      lineHeight: '1.5',
    },
    '.cm-content': { fontWeight: 'var(--vscode-editor-font-weight)', padding: '0' },
    '.cm-gutters': {
      backgroundColor: 'var(--vscode-editorGutter-background, var(--vscode-editor-background))',
      color: 'var(--vscode-editorLineNumber-foreground)',
      border: 'none',
    },
    '.cm-lineNumbers .cm-gutterElement': { padding: '0 10px 0 14px', minWidth: '28px' },
    '&.cm-focused': { outline: 'none' },
  }, { dark });
}

export class DiffViewer {
  private merge?: MergeView;
  private unified?: EditorView;

  constructor(private readonly host: HTMLElement) {}

  get scrollTop(): number {
    return this.scroller()?.scrollTop ?? 0;
  }

  private scroller(): HTMLElement | undefined {
    return this.merge?.dom ?? this.unified?.scrollDOM;
  }

  /** Text of the editable side (what the working-tree file is to become); undefined when read-only. */
  editedText(): string | undefined {
    if (!this.editable) return undefined;
    return (this.merge?.b ?? this.unified)?.state.doc.toString();
  }

  private editable = false;
  /** Checkboxes at the changes, when the diff has them. */
  private checks?: { field: StateField<Inclusion>; host: InclusionHost; aDoc: () => Text };

  /** Renders the diff and returns the number of differences. */
  render(o: DiffOptions): number {
    this.destroy();
    this.editable = !!o.editable;
    const s = o.settings ?? {};
    const readOnly: Extension[] = [EditorState.readOnly.of(true), EditorView.editable.of(false)];
    const common: Extension[] = [
      s.lineNumbers === false ? [] : lineNumbers(),
      highlightSpecialChars(),
      s.whitespace ? highlightWhitespace() : [],
      s.wrap ? EditorView.lineWrapping : [],
      EditorState.tabSize.of(4),
      o.highlight,
      o.language ?? [],
      editorTheme(o.dark),
    ];
    const working = o.editable ? editing(o.editable) : readOnly;
    const collapse = o.collapse ? { margin: 3, minSize: 4 } : undefined;
    const policy = policyOf(s);
    const diffConfig = { ...LIMITS, override: (a: string, b: string) => lineThenWordDiff(a, b, policy.ignore) };
    // Highlight Lines only draws the blocks without their changed words: the blocks (and the checkboxes) stay.
    if (policy.highlight === 'lines') common.push(EditorView.editorAttributes.of({ class: 'jb-hl-lines' }));
    // Ignored whitespace makes other blocks than the ones the checkboxes were set on: none then.
    const host = o.editable && policy.ignore === 'none' ? o.inclusion : undefined;
    let count: number;
    if (o.mode === 'split') {
      // The left side's text as MergeView splits it; the checkboxes need it before the view exists.
      const aDoc = Text.of(o.original.split(/\r\n?|\n/));
      const inc = host && inclusion(host, false, () => aDoc, () => this.merge?.a);
      const excludedOf: ExcludedOf | undefined = inc && ((state) => state.field(inc.field, false)?.excluded);
      const leftExcluded: ExcludedOf | undefined = inc && (() => this.merge?.b.state.field(inc.field, false)?.excluded);
      this.merge = new MergeView({
        a: { doc: o.original, extensions: [...common, ...readOnly, chunkKinds('a', leftExcluded)] },
        b: { doc: o.modified, extensions: [inc?.extension ?? [], ...common, working, chunkKinds('b', excludedOf)] },
        parent: this.host,
        orientation: 'a-b',
        highlightChanges: true,
        gutter: false,
        collapseUnchanged: collapse,
        diffConfig,
        ...(o.editable ? { revertControls: 'a-to-b' as const, renderRevertControl: revertButton } : {}),
      });
      if (inc && host) this.checks = { field: inc.field, host, aDoc: () => aDoc };
      count = getChunks(this.merge.b.state)?.chunks.length ?? 0;
    } else {
      const inc = host && inclusion(host, true, (state) => getOriginalDoc(state));
      this.unified = new EditorView({
        parent: this.host,
        state: EditorState.create({
          doc: o.modified,
          extensions: [
            inc?.extension ?? [],
            ...common,
            working,
            o.editable ? revertGutter() : [],
            unifiedMergeView({
              original: o.original,
              highlightChanges: true,
              gutter: false,
              mergeControls: false,
              syntaxHighlightDeletions: true,
              collapseUnchanged: collapse,
              diffConfig,
            }),
            chunkKinds('u', inc && ((state) => state.field(inc.field, false)?.excluded)),
          ],
        }),
      });
      if (inc && host) {
        const view = this.unified;
        this.checks = { field: inc.field, host, aDoc: () => getOriginalDoc(view.state) };
      }
      count = getChunks(this.unified.state)?.chunks.length ?? 0;
    }
    const scroller = this.scroller();
    if (scroller && o.scrollTop) scroller.scrollTop = o.scrollTop;
    return count;
  }

  /** The checkboxes at the changes as the host has them now (after the whole file was checked or unchecked). */
  syncInclusion(): void {
    const view = this.merge?.b ?? this.unified;
    if (view && this.checks) resyncInclusion(view, this.checks.field, this.checks.host, this.checks.aDoc());
  }

  next(): void {
    const view = this.merge?.b ?? this.unified;
    if (view) goToNextChunk(view);
  }

  prev(): void {
    const view = this.merge?.b ?? this.unified;
    if (view) goToPreviousChunk(view);
  }

  destroy(): void {
    this.merge?.destroy();
    this.unified?.destroy();
    this.merge = undefined;
    this.unified = undefined;
    this.editable = false;
    this.checks = undefined;
    this.host.textContent = '';
  }
}
