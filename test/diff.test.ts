// Unit test for the diff's ⚙ "Ignore" policies (webview/diff.ts): what still counts as a difference with
// whitespace trimmed or ignored, or empty lines ignored too. Run: npm test
import assert from 'node:assert/strict';
import { Chunk } from '@codemirror/merge';
import { Text } from '@codemirror/state';
import { lineThenWordDiff } from '../webview/diff';
import type { IgnorePolicy } from '../src/shared/protocol';

const doc = (s: string) => Text.of(s.split('\n'));
const chunks = (a: string, b: string, ignore: IgnorePolicy = 'none') =>
  Chunk.build(doc(a), doc(b), { override: (x, y) => lineThenWordDiff(x, y, ignore) });
const count = (a: string, b: string, ignore: IgnorePolicy = 'none') => chunks(a, b, ignore).length;
/** The marked parts of each side. */
const marked = (a: string, b: string, ignore: IgnorePolicy = 'none') => chunks(a, b, ignore).flatMap((ch) => ch.changes
  .map((c) => `${a.slice(ch.fromA + c.fromA, ch.fromA + c.toA)}>${b.slice(ch.fromB + c.fromB, ch.fromB + c.toB)}`));

// Indentation: a difference unless whitespace is trimmed or ignored.
const indentA = 'if (x) {\n  y();\n}\n';
const indentB = 'if (x) {\n    y();\n}\n';
assert.equal(count(indentA, indentB), 1);
assert.equal(count(indentA, indentB, 'trim'), 0, 'trim: leading whitespace');
assert.equal(count(indentA, indentB, 'whitespace'), 0);
assert.equal(count('foo  \nbar\n', 'foo\nbar\n', 'trim'), 0, 'trim: trailing whitespace');

// Whitespace inside a line counts when only trimming.
assert.equal(count('a b\n', 'a  b\n', 'trim'), 1);
assert.equal(count('a b\n', 'a  b\n', 'whitespace'), 0);

// Blank lines and lines broken differently count unless empty lines are ignored too.
assert.equal(count('a\nb\n', 'a\n\nb\n', 'whitespace'), 1);
assert.equal(count('a\nb\n', 'a\n\nb\n', 'emptyLines'), 0);
assert.equal(count('a b\nc\n', 'a\nb\nc\n', 'whitespace'), 1);
assert.equal(count('a b\nc\n', 'a\nb\nc\n', 'emptyLines'), 0);
assert.equal(count('a\nb\n', 'a\nB\n', 'emptyLines'), 1, 'a real change still counts');

// A real change next to a whitespace one: only the real one is marked.
assert.deepEqual(marked('foo(a,b);\n', 'bar(a, b);\n'), ['foo>bar', '> ']);
assert.deepEqual(marked('foo(a,b);\n', 'bar(a, b);\n', 'whitespace'), ['foo>bar']);
assert.deepEqual(marked('  foo = 1;\n', '    foo = 2;\n', 'trim'), ['1>2']);
assert.deepEqual(marked('  foo = 1;\n', '    foo = 2;\n'), ['>  ', '1>2']);

// Without a policy the lines diff as before: an inserted line stays an insertion.
assert.deepEqual(marked('a\nc\n', 'a\nb\nc\n'), ['>b\n']);

console.log('diff tests passed');
