// Commit graph of the Log: lanes like `git log --graph`, computed row by row so each row of the
// list can draw its own piece. Commits must come children-first (git log --topo-order).

export interface GraphEdge {
  from: number;
  to: number;
  color: number;
}

export interface GraphRow {
  /** Lane of this row's commit. */
  lane: number;
  color: number;
  /** Lanes of other branches passing through the row. */
  through: Array<{ lane: number; color: number }>;
  /** Top half: lines from the children's lanes down into the commit. */
  into: GraphEdge[];
  /** Bottom half: lines from the commit down to its parents' lanes. */
  out: GraphEdge[];
  /** Lanes the row draws (max lane + 1). */
  width: number;
}

/** Colors cycle through --vscode-scmGraph-foreground1..5. */
export const GRAPH_COLORS = 5;

/** A row without lines, for filtered logs where parents are mostly not in the list. */
export const DOT_ROW: GraphRow = { lane: 0, color: 0, through: [], into: [], out: [], width: 1 };

export class GraphBuilder {
  /** Commit each lane is waiting for (the next one to appear in it), or a free slot. */
  private lanes: Array<{ hash: string; color: number } | null> = [];
  private nextColor = 0;

  add(hash: string, parents: string[]): GraphRow {
    const lanes = this.lanes;
    const waiting: number[] = [];
    lanes.forEach((l, i) => {
      if (l?.hash === hash) waiting.push(i);
    });

    let lane: number;
    let color: number;
    if (waiting.length) {
      lane = waiting[0];
      color = lanes[lane]!.color;
    } else {
      // A branch tip nobody pointed at yet: a new lane.
      lane = firstFree(lanes);
      color = this.takeColor();
    }
    const into = waiting.map((i) => ({ from: i, to: lane, color: lanes[i]!.color }));
    const through: GraphRow['through'] = [];
    lanes.forEach((l, i) => {
      if (l && l.hash !== hash) through.push({ lane: i, color: l.color });
    });

    for (const i of waiting) lanes[i] = null;
    const out: GraphEdge[] = [];
    parents.forEach((parent, n) => {
      const existing = lanes.findIndex((l) => l?.hash === parent);
      if (existing >= 0) {
        // Another branch already leads to this parent: join it.
        out.push({ from: lane, to: existing, color: lanes[existing]!.color });
        return;
      }
      const target = n === 0 && lanes[lane] === null ? lane : firstFree(lanes);
      if (target === lanes.length) lanes.push(null);
      lanes[target] = { hash: parent, color: n === 0 ? color : this.takeColor() };
      out.push({ from: lane, to: target, color: lanes[target]!.color });
    });
    while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();

    let width = lane + 1;
    for (const t of through) width = Math.max(width, t.lane + 1);
    for (const e of into) width = Math.max(width, e.from + 1);
    for (const e of out) width = Math.max(width, e.to + 1);
    return { lane, color, through, into, out, width };
  }

  private takeColor(): number {
    const c = this.nextColor % GRAPH_COLORS;
    this.nextColor++;
    return c;
  }
}

function firstFree(lanes: Array<unknown | null>): number {
  const i = lanes.indexOf(null);
  return i < 0 ? lanes.length : i;
}

export const LANE_WIDTH = 12;
const PAD = 4;

/** Width in px of a row's graph. */
export function graphWidth(row: GraphRow): number {
  return PAD + row.width * LANE_WIDTH;
}

/** SVG for one row: lines in the lane colors and the commit dot (a ring for HEAD). */
export function graphSvg(row: GraphRow, height: number, head: boolean): string {
  const x = (lane: number) => PAD / 2 + LANE_WIDTH / 2 + lane * LANE_WIDTH;
  const mid = height / 2;
  const w = graphWidth(row);
  const parts: string[] = [];
  for (const t of row.through) parts.push(`<path class="gl c${t.color}" d="M${x(t.lane)} 0V${height}"/>`);
  for (const e of row.into) parts.push(`<path class="gl c${e.color}" d="M${x(e.from)} 0L${x(e.to)} ${mid}"/>`);
  for (const e of row.out) parts.push(`<path class="gl c${e.color}" d="M${x(e.from)} ${mid}L${x(e.to)} ${height}"/>`);
  const cx = x(row.lane);
  parts.push(head
    ? `<circle class="gh c${row.color}" cx="${cx}" cy="${mid}" r="4.5"/><circle class="gd c${row.color}" cx="${cx}" cy="${mid}" r="2"/>`
    : `<circle class="gd c${row.color}" cx="${cx}" cy="${mid}" r="3.5"/>`);
  return `<svg class="graph" width="${w}" height="${height}" viewBox="0 0 ${w} ${height}" aria-hidden="true">${parts.join('')}</svg>`;
}
