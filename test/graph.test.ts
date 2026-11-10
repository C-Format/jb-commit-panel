// Unit test for the Log graph lanes (webview/graph.ts). Run: npm test
import assert from 'node:assert/strict';
import { GraphBuilder, type GraphRow } from '../webview/graph';

type C = [hash: string, parents: string[]];
const build = (commits: C[]): Record<string, GraphRow> => {
  const g = new GraphBuilder();
  return Object.fromEntries(commits.map(([h, p]) => [h, g.add(h, p)]));
};
const edges = (es: Array<{ from: number; to: number }>) => es.map((e) => `${e.from}>${e.to}`).join(' ');

// Linear history: one lane, vertical lines.
let r = build([['c', ['b']], ['b', ['a']], ['a', []]]);
assert.deepEqual([r.c.lane, r.b.lane, r.a.lane], [0, 0, 0]);
assert.equal(edges(r.c.into), '', 'branch tip: nothing comes in');
assert.equal(edges(r.c.out), '0>0');
assert.equal(edges(r.b.into), '0>0');
assert.equal(edges(r.a.out), '', 'root: nothing goes out');
assert.equal(r.b.width, 1);

// Branch and merge: m = merge(x, y); x and y both from b.
r = build([['m', ['x', 'y']], ['x', ['b']], ['y', ['b']], ['b', []]]);
assert.equal(edges(r.m.out), '0>0 0>1', 'merge forks to both parents');
assert.equal(r.x.lane, 0);
assert.deepEqual(r.x.through.map((t) => t.lane), [1], 'y’s lane passes x');
assert.equal(r.y.lane, 1);
assert.equal(edges(r.y.out), '1>0', 'y joins the lane already waiting for b');
assert.equal(r.b.lane, 0);
assert.equal(edges(r.b.into), '0>0', 'only one lane left for b');
assert.equal(r.b.width, 1);
assert.notEqual(r.m.out[1].color, r.m.out[0].color, 'second parent gets its own color');

// Two branches whose tips are separate (feature not merged yet).
r = build([['f2', ['f1']], ['m2', ['m1']], ['f1', ['m1']], ['m1', []]]);
assert.equal(r.f2.lane, 0);
assert.equal(r.m2.lane, 1, 'second tip opens a new lane');
assert.deepEqual(r.m2.through.map((t) => t.lane), [0]);
assert.equal(edges(r.f1.out), '0>1', 'f1 joins main’s lane');
assert.equal(r.m1.lane, 1);
assert.equal(r.m1.width, 2, 'lane 0 is free but lane 1 is still drawn where it is');

// A freed lane is reused by the next new branch.
r = build([['a', ['b']], ['x', []], ['b', []], ['y', []]]);
assert.equal(r.x.lane, 1);
assert.equal(r.y.lane, 0, 'lane 0 freed after the root b');

console.log('graph tests passed');
