import { describe, expect, it } from 'vitest';

import { formatItemWhen, itemWhen, taskSchedule } from '../../frontend/src/lib/timeRange';

// "10:00–11:30": anything with a start and an end says both, tasks included.
// Times are built from local parts so the test holds in any time zone.

const iso = (y: number, mo: number, d: number, h: number, mi: number) =>
  new Date(y, mo - 1, d, h, mi).toISOString();

const opts = {
  fmt: (s: string) => s,
  until: (time: string) => `until ${time}`,
  day: (d: string) => d.slice(5),
};

describe('a task with a start and a due', () => {
  it('on the same day sits at its start and runs to its due', () => {
    const s = taskSchedule(iso(2026, 12, 1, 10, 0), iso(2026, 12, 1, 11, 30));
    expect(s.date).toBe('2026-12-01');
    expect(s.time).toBe('10:00');
    expect(s.dueTime).toBe('11:30');
    expect(s.endsAt).toBeDefined();
    expect(formatItemWhen({ kind: 'task', ...s }, opts)).toBe('10:00–11:30');
  });

  it('on an earlier day keeps its due as the place and still says both', () => {
    const s = taskSchedule(iso(2026, 11, 30, 18, 0), iso(2026, 12, 2, 9, 0));
    expect(s.date).toBe('2026-12-02');
    expect(s.time).toBe('09:00');
    expect(s.startDate).toBe('2026-11-30');
    expect(s.startTime).toBe('18:00');
    expect(formatItemWhen({ kind: 'task', ...s }, opts)).toBe('11-30 18:00 – 12-02 09:00');
  });

  it('ignores a start that is not before the due', () => {
    const s = taskSchedule(iso(2026, 12, 1, 12, 0), iso(2026, 12, 1, 9, 0));
    expect(s.time).toBe('09:00');
    expect(s.endsAt).toBeUndefined();
    expect(itemWhen({ kind: 'task', ...s })).toEqual({ kind: 'due', end: '09:00' });
  });
});

describe('what an item says about when', () => {
  it('a task with only a due says "until"', () => {
    const s = taskSchedule(null, iso(2026, 12, 1, 18, 0));
    expect(formatItemWhen({ kind: 'task', ...s }, opts)).toBe('until 18:00');
  });

  it('an undated task says nothing', () => {
    const s = taskSchedule(null, null);
    expect(s).toMatchObject({ date: '', time: '' });
    expect(formatItemWhen({ kind: 'task', ...s }, opts)).toBe('');
  });

  it('an event shows its range, or its start alone when it has no length', () => {
    const range = { kind: 'event' as const, date: '2026-12-01', time: '09:00', endsAt: iso(2026, 12, 1, 10, 15) };
    expect(formatItemWhen(range, opts)).toBe('09:00–10:15');
    const flat = { kind: 'event' as const, date: '2026-12-01', time: '09:00', endsAt: iso(2026, 12, 1, 9, 0) };
    expect(formatItemWhen(flat, opts)).toBe('09:00');
    expect(formatItemWhen({ kind: 'event', date: '2026-12-01', time: '09:00' }, opts)).toBe('09:00');
  });

  it('an event that runs past midnight names the days', () => {
    const e = { kind: 'event' as const, date: '2026-12-01', time: '23:00', endsAt: iso(2026, 12, 2, 1, 0) };
    expect(formatItemWhen(e, opts)).toBe('12-01 23:00 – 12-02 01:00');
  });

  it('wraps the digits so a right-to-left line cannot reorder them', () => {
    const e = { kind: 'event' as const, date: '2026-12-01', time: '09:00', endsAt: iso(2026, 12, 1, 10, 0) };
    expect(formatItemWhen(e, { ...opts, isolate: (s) => `<${s}>` })).toBe('<09:00–10:00>');
    const due = { kind: 'task' as const, date: '2026-12-01', time: '18:00' };
    expect(formatItemWhen(due, { ...opts, isolate: (s) => `<${s}>` })).toBe('until <18:00>');
  });

  it('says nothing with no time', () => {
    expect(formatItemWhen({ kind: 'event', date: '2026-12-01', time: '' }, opts)).toBe('');
  });
});
