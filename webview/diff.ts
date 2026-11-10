// Read-only diff viewer (side-by-side or unified) built on @codemirror/merge, colored like JetBrains:
// modified lines blue, inserted green, deleted gray.
import {
  Change, type Chunk, diff as rawDiff, getChunks, goToNextChunk, goToPreviousChunk, MergeView, presentableDiff,
  unifiedMergeView,
} from '@codemirror/merge';
import { EditorState, type Extension, RangeSetBuilder } from '@codemirror/state';
import {
  Decoration, type DecorationSet, EditorView, highlightSpecialChars, lineNumbers, ViewPlugin, type ViewUpdate,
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

  /** Renders the diff and returns the number of differences. */
  render(o: DiffOptions): number {
    this.destroy();
    const common: Extension[] = [
      EditorState.readOnly.of(true),
      EditorView.editable.of(false),
      lineNumbers(),
      highlightSpecialChars(),
      EditorState.tabSize.of(4),
      o.highlight,
      o.language ?? [],
      editorTheme(o.dark),
    ];
    const collapse = o.collapse ? { margin: 3, minSize: 4 } : undefined;
    const diffConfig = DIFF_CONFIG;
    let count: number;
    if (o.mode === 'split') {
      this.merge = new MergeView({
        a: { doc: o.original, extensions: [...common, chunkKinds('a')] },
        b: { doc: o.modified, extensions: [...common, chunkKinds('b')] },
        parent: this.host,
        orientation: 'a-b',
        highlightChanges: true,
        gutter: false,
        collapseUnchanged: collapse,
        diffConfig,
      });
      count = getChunks(this.merge.b.state)?.chunks.length ?? 0;
    } else {
      this.unified = new EditorView({
        parent: this.host,
        state: EditorState.create({
          doc: o.modified,
          extensions: [
            ...common,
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
    this.host.textContent = '';
  }
}
