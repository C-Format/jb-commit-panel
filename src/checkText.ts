// Text helpers of the Commit Checks (commitChecks.ts). No `vscode` import here, so they are tested in plain Node.

/** A line of a file, from 1. */
export interface NumberedLine {
  line: number;
  text: string;
}

/** JetBrains' default TODO patterns: \btodo\b and \bfixme\b, in any case. */
const TODO = /\b(?:todo|fixme)\b/i;
/**
 * Where a comment starts: //, #, /*, <!--, -- (SQL, Lua, Haskell), or a line that starts with * (inside a
 * block comment), ; (Lisp, INI) or % (TeX, Erlang). JetBrains looks for TODO in comments only.
 */
const COMMENT = /\/\/|#|\/\*|<!--|(?:^|\s)--|^\s*[*;%]/;
/** Files that are all text: a TODO counts anywhere in them. */
const PLAIN_TEXT = /\.(?:md|markdown|mdx|txt|text|rst|adoc|asciidoc|org)$/i;

/** TODO and FIXME items in these lines of a file: from the word to the end of the line. */
export function findTodos(path: string, lines: NumberedLine[]): NumberedLine[] {
  const plain = PLAIN_TEXT.test(path);
  const out: NumberedLine[] = [];
  for (const { line, text } of lines) {
    const start = plain ? 0 : COMMENT.exec(text)?.index ?? -1;
    if (start < 0) continue;
    const m = TODO.exec(text.slice(start));
    if (!m) continue;
    out.push({ line, text: text.slice(start + m.index).replace(/\s*(?:\*\/|-->)\s*$/, '').trim() });
  }
  return out;
}

/**
 * The lines of `next` that `base` doesn't have (each line of `base` matches once): what a commit made of
 * `next` adds, near enough for TODO items (a moved line isn't new). Both with LF line ends.
 */
export function linesNotIn(base: string, next: string): NumberedLine[] {
  const left = new Map<string, number>();
  for (const l of base.split('\n')) left.set(l, (left.get(l) ?? 0) + 1);
  const out: NumberedLine[] = [];
  next.split('\n').forEach((text, i) => {
    const n = left.get(text) ?? 0;
    if (n > 0) left.set(text, n - 1);
    else out.push({ line: i + 1, text });
  });
  return out;
}

/** The changed lines in a few blocks to format: touching ones joined, and one block when there are very many. */
export function formatBlocks(ranges: Array<[number, number]>, max = 50): Array<[number, number]> {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const out: Array<[number, number]> = [];
  for (const [a, b] of sorted) {
    const last = out[out.length - 1];
    if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out.length > max ? [[out[0][0], out[out.length - 1][1]]] : out;
}

/**
 * Indentation of a text, as VS Code guesses it for an editor (editor.detectIndentation): tabs when more lines
 * start with a tab, else spaces by the most common step between a line and a more indented one after it.
 */
export function guessIndentation(text: string, tabSize: number, insertSpaces: boolean): { tabSize: number; insertSpaces: boolean } {
  let tabs = 0;
  let spaces = 0;
  const steps = new Map<number, number>();
  let prev = 0;
  for (const line of text.split('\n', 10000)) {
    if (!line.trim()) continue;
    const indent = /^[ \t]*/.exec(line)![0];
    if (indent.startsWith('\t')) {
      tabs++;
      prev = -1;
      continue;
    }
    // One space is the inside of a block comment (JSDoc), not indentation: VS Code doesn't count it either.
    if (indent.length > 1) spaces++;
    const step = indent.length - prev;
    if (prev >= 0 && step >= 2 && step <= 8) steps.set(step, (steps.get(step) ?? 0) + 1);
    prev = indent.length;
  }
  if (tabs > spaces) return { tabSize, insertSpaces: false };
  if (!spaces) return { tabSize, insertSpaces };
  let best = 0;
  let most = 0;
  for (const [step, n] of steps) {
    if (n > most || (n === most && step < best)) {
      best = step;
      most = n;
    }
  }
  return { tabSize: best || tabSize, insertSpaces: true };
}
