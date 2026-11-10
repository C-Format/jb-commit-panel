// Diff viewer (side-by-side or unified) built on @codemirror/merge, colored like JetBrains: modified
// lines blue, inserted green, deleted gray. Read-only, except a working-tree file: then its side can be
// edited and every change has a revert arrow (» between the sides, ↶ in the unified gutter).
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import {
  Change, type Chunk, diff as rawDiff, getChunks, goToNextChunk, goToPreviousChunk, MergeView, presentableDiff,
  rejectChunk, unifiedMergeView,
} from '@codemirror/merge';
import { EditorState, type Extension, Prec, RangeSetBuilder } from '@codemirror/state';
import {
  Decoration, type DecorationSet, EditorView, gutter, GutterMarker, highlightSpecialChars, keymap, lineNumbers,
  ViewPlugin, type ViewUpdate,
} from '@codemirror/view';
import type { DiffMode } from '../src/shared/protocol';

export type { DiffMode };

export interface DiffOptions {
  original: string;
  modified: string;
  mode: DiffMode;
  collapse: boolean;
  language: Extension | null;
  highlight: Extension;
  dark: boolean;
  scrollTop?: number;
  /** The right side is the working-tree file: editable, with revert arrows; `onChange` gets its edits. */
  editable?: { onChange(change: { content?: string; count: number }): void };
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

/**
 * JetBrains-style diff: match whole lines first, then find word-level changes inside modified
 * blocks. Plain character diffs tend to drag neighbouring lines into a change (an inserted line
 * shows up as "previous line deleted and re-added"); diffing lines first keeps blocks clean.
 */
export function lineThenWordDiff(a: string, b: string): readonly Change[] {
  const la = splitLines(a);
  const lb = splitLines(b);
  // Encode every distinct line as one character so the fast string diff works on lines.
  const ids = new Map<string, number>();
  const encode = (lines: string[]) => {
    let out = '';
    for (const line of lines) {
      let id = ids.get(line);
      if (id === undefined) ids.set(line, (id = ids.size));
      out += String.fromCharCode(0x100 + id);
    }
    return out;
  };
  const ea = encode(la);
  const eb = encode(lb);
  if (ids.size > 0xd800 - 0x100) return presentableDiff(a, b, LIMITS); // too many distinct lines to encode

  const offA = lineOffsets(la);
  const offB = lineOffsets(lb);
  const out: Change[] = [];
  for (const c of rawDiff(ea, eb, LIMITS)) {
    const fa = offA[c.fromA], ta = offA[c.toA], fb = offB[c.fromB], tb = offB[c.toB];
    if (fa === ta || fb === tb) {
      out.push(new Change(fa, ta, fb, tb)); // whole lines inserted or deleted
      continue;
    }
    const blockA = a.slice(fa, ta);
    const blockB = b.slice(fb, tb);
    const inner = presentableDiff(blockA, blockB, { scanLimit: 2000, timeout: 100 });
    let changed = 0;
    for (const ch of inner) changed += ch.toA - ch.fromA + ch.toB - ch.fromB;
    if (inner.length > 40 || changed > 0.7 * (blockA.length + blockB.length)) {
      // Lines are too different for word highlighting to help: mark the block as a whole.
      const trim = (s: string, from: number, to: number) => (to > from && s.charCodeAt(to - 1) === 10 ? to - 1 : to);
      out.push(new Change(fa, trim(a, fa, ta), fb, trim(b, fb, tb)));
    } else {
      for (const ch of inner) out.push(new Change(fa + ch.fromA, fa + ch.toA, fb + ch.fromB, fb + ch.toB));
    }
  }
  return out;
}

const DIFF_CONFIG = { ...LIMITS, override: lineThenWordDiff };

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

/** Line decorations that tell inserted / modified / deleted chunks apart (merge itself only marks "changed"). */
function chunkKinds(side: Side): Extension {
  const build = (state: EditorState): DecorationSet => {
    const info = getChunks(state);
    if (!info) return Decoration.none;
    const builder = new RangeSetBuilder<Decoration>();
    for (const ch of info.chunks) {
      const whole = isWhole(ch);
      let from: number;
      let to: number;
      let deco: Decoration;
      if (side === 'a') {
        if (ch.fromA === ch.toA) continue;
        from = ch.fromA;
        to = ch.endA;
        deco = ch.fromB === ch.toB ? lineClass.delWhole : whole ? lineClass.modWhole : lineClass.mod;
      } else {
        if (ch.fromB === ch.toB) continue;
        from = ch.fromB;
        to = ch.endB;
        // In the unified view every new line is "inserted"; the old lines are shown above it as deletions.
        deco = side === 'u' || ch.fromA === ch.toA
          ? (whole ? lineClass.insWhole : lineClass.ins)
          : (whole ? lineClass.modWhole : lineClass.mod);
      }
      for (let pos = from; ;) {
        const line = state.doc.lineAt(pos);
        builder.add(line.from, line.from, deco);
        if (line.to >= to || line.to >= state.doc.length) break;
        pos = line.to + 1;
      }
    }
    return builder.finish();
  };
  return ViewPlugin.fromClass(class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = build(view.state);
    }
    update(u: ViewUpdate) {
      if (u.docChanged || getChunks(u.state)?.chunks !== getChunks(u.startState)?.chunks) this.decorations = build(u.state);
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

function revertGutter(): Extension {
  return gutter({
    class: 'jb-revert-gutter',
    markers: (view) => {
      const builder = new RangeSetBuilder<GutterMarker>();
      let last = -1;
      for (const ch of getChunks(view.state)?.chunks ?? []) {
        const at = chunkLine(view.state, ch);
        if (at <= last) continue;
        builder.add(at, at, revertMarker);
        last = at;
      }
      return builder.finish();
    },
    initialSpacer: () => revertMarker,
    domEventHandlers: {
      mousedown: (view, line, event) => {
        if (!(event.target as HTMLElement).closest('.jb-revert')) return false;
        const ch = getChunks(view.state)?.chunks.find((c) => chunkLine(view.state, c) === line.from);
        if (!ch) return false;
        rejectChunk(view, ch.fromB);
        event.preventDefault();
        return true;
      },
    },
  });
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

function editing(onChange: NonNullable<DiffOptions['editable']>['onChange']): Extension {
  return [
    history(),
    keymap.of([...defaultKeymap, ...historyKeymap]),
    // Before the keymap: once it handles ⌘Z, later handlers don't run.
    Prec.highest(EditorView.domEventHandlers({
      keydown: (e) => {
        if (isUndoRedo(e)) e.stopPropagation();
        return false;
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

  /** Renders the diff and returns the number of differences. */
  render(o: DiffOptions): number {
    this.destroy();
    this.editable = !!o.editable;
    const readOnly: Extension[] = [EditorState.readOnly.of(true), EditorView.editable.of(false)];
    const common: Extension[] = [
      lineNumbers(),
      highlightSpecialChars(),
      EditorState.tabSize.of(4),
      o.highlight,
      o.language ?? [],
      editorTheme(o.dark),
    ];
    const working = o.editable ? editing(o.editable.onChange) : readOnly;
    const collapse = o.collapse ? { margin: 3, minSize: 4 } : undefined;
    const diffConfig = DIFF_CONFIG;
    let count: number;
    if (o.mode === 'split') {
      this.merge = new MergeView({
        a: { doc: o.original, extensions: [...common, ...readOnly, chunkKinds('a')] },
        b: { doc: o.modified, extensions: [...common, working, chunkKinds('b')] },
        parent: this.host,
        orientation: 'a-b',
        highlightChanges: true,
        gutter: false,
        collapseUnchanged: collapse,
        diffConfig,
        ...(o.editable ? { revertControls: 'a-to-b' as const, renderRevertControl: revertButton } : {}),
      });
      count = getChunks(this.merge.b.state)?.chunks.length ?? 0;
    } else {
      this.unified = new EditorView({
        parent: this.host,
        state: EditorState.create({
          doc: o.modified,
          extensions: [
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
            chunkKinds('u'),
          ],
        }),
      });
      count = getChunks(this.unified.state)?.chunks.length ?? 0;
    }
    const scroller = this.scroller();
    if (scroller && o.scrollTop) scroller.scrollTop = o.scrollTop;
    return count;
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
    this.host.textContent = '';
  }
}
