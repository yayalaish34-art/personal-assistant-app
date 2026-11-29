import { describe, it, expect } from 'vitest';
import { layoutDay, visualMinutes } from '../../frontend/src/lib/dayLayout';

// The day view's side-by-side columns. Times are minutes since midnight.
const h = (hours: number, mins = 0) => hours * 60 + mins;
const block = (from: number, to: number) => ({ start: from, end: to });

describe('layoutDay', () => {
  it('leaves a lone block at full width', () => {
    expect(layoutDay([block(h(9), h(10))])).toEqual([{ column: 0, columns: 1 }]);
  });

  it('puts two overlapping blocks in two columns', () => {
    const out = layoutDay([block(h(9), h(10)), block(h(9, 30), h(10, 30))]);
    expect(out).toEqual([
      { column: 0, columns: 2 },
      { column: 1, columns: 2 },
    ]);
  });

  it('keeps A-B-C one cluster when A and C never meet, and reuses the column', () => {
    // A 9-10, B 9:30-11, C 10:30-11:30: C starts after A is done, so it goes
    // back under A's column, and the cluster stays two wide.
    const out = layoutDay([block(h(9), h(10)), block(h(9, 30), h(11)), block(h(10, 30), h(11, 30))]);
    expect(out).toEqual([
      { column: 0, columns: 2 },
      { column: 1, columns: 2 },
      { column: 0, columns: 2 },
    ]);
  });

  it('does not split back-to-back blocks', () => {
    const out = layoutDay([block(h(9), h(10)), block(h(10), h(11))]);
    expect(out).toEqual([
      { column: 0, columns: 1 },
      { column: 0, columns: 1 },
    ]);
  });

  it('splits short blocks that overlap only inside the drawn minimum', () => {
    // A 15-minute block is drawn at least ~44.5 minutes tall (46px of a 62px
    // hour), so one starting 30 minutes later would be drawn over it.
    const minSpan = visualMinutes(46, 62);
    const blocks = [block(h(9), h(9, 15)), block(h(9, 30), h(9, 45))];
    expect(layoutDay(blocks)).toEqual([
      { column: 0, columns: 1 },
      { column: 0, columns: 1 },
    ]);
    expect(layoutDay(blocks, minSpan)).toEqual([
      { column: 0, columns: 2 },
      { column: 1, columns: 2 },
    ]);
  });

  it('gives three mutually overlapping blocks three columns, in input order', () => {
    const out = layoutDay([block(h(10), h(12)), block(h(9), h(11)), block(h(9, 30), h(10, 30))]);
    expect(out.map((o) => o.columns)).toEqual([3, 3, 3]);
    expect(out.map((o) => o.column)).toEqual([2, 0, 1]);
  });

  it('keeps separate clusters independent', () => {
    const out = layoutDay([
      block(h(9), h(10)),
      block(h(9), h(10)),
      block(h(13), h(14)),
    ]);
    expect(out.map((o) => o.columns)).toEqual([2, 2, 1]);
  });
});
