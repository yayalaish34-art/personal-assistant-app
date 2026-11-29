// Side-by-side columns for the blocks on the calendar's day view.
//
// Pure on purpose — no React Native imports — so the backend's vitest suite can
// import it directly. Times are plain minutes on any one scale (the screen
// passes minutes since midnight); only their order and gaps matter here.

export type DayBlock = {
  /** When the block starts, in minutes. */
  start: number;
  /** When it ends, in minutes. A missing or backwards end is treated as the start. */
  end: number;
};

export type DayColumn = {
  /** Which column the block sits in, counted from 0 at the start edge. */
  column: number;
  /** How many columns its cluster is split into — the same for the whole cluster. */
  columns: number;
};

/**
 * The shortest a block is drawn, in minutes. A block never gets less height than
 * this, so a 15-minute event still takes up this much of the day — and anything
 * starting inside that space has to move over rather than be drawn on top of it.
 */
export function visualMinutes(blockMinHeightPx: number, hourHeightPx: number): number {
  return (blockMinHeightPx / hourHeightPx) * 60;
}

/**
 * Where each block goes so that none hides another.
 *
 * Blocks that overlap — directly, or through a chain (A meets B, B meets C, A
 * never meets C) — form a cluster and share the day's width between them. In a
 * cluster each block takes the first column that is free by the time it starts,
 * so a block that begins after the first has finished slides back into column
 * 0 rather than leaving the cluster a column wider than it needs. A block that
 * overlaps nothing keeps the full width.
 *
 * `minSpan` stretches each block's end to at least that many minutes after its
 * start, for the screen's minimum drawn height. Blocks that only touch (one ends
 * as the next starts) do not overlap.
 *
 * The result is in the same order as the input.
 */
export function layoutDay(blocks: DayBlock[], minSpan = 0): DayColumn[] {
  const spans = blocks.map((b) => {
    const start = Number.isFinite(b.start) ? b.start : 0;
    const end = Number.isFinite(b.end) ? b.end : start;
    return { start, end: Math.max(end, start + minSpan) };
  });

  // Earliest first; for equal starts the longer one first, so it takes the
  // first column and the shorter ones sit beside it.
  const order = spans
    .map((_, i) => i)
    .sort((a, b) => spans[a].start - spans[b].start || spans[b].end - spans[a].end || a - b);

  const out: DayColumn[] = spans.map(() => ({ column: 0, columns: 1 }));

  let cluster: number[] = [];
  let clusterEnd = -Infinity;
  /** When each column of the current cluster is next free. */
  let columnEnds: number[] = [];

  const close = () => {
    for (const i of cluster) out[i].columns = Math.max(columnEnds.length, 1);
    cluster = [];
    columnEnds = [];
    clusterEnd = -Infinity;
  };

  for (const i of order) {
    const { start, end } = spans[i];
    // Starting at or after everything so far has ended: a new cluster.
    if (cluster.length && start >= clusterEnd) close();

    let col = columnEnds.findIndex((freeAt) => freeAt <= start);
    if (col === -1) {
      col = columnEnds.length;
      columnEnds.push(end);
    } else {
      columnEnds[col] = end;
    }
    out[i].column = col;
    cluster.push(i);
    clusterEnd = Math.max(clusterEnd, end);
  }
  close();

  return out;
}
