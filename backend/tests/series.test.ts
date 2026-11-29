import { describe, expect, it } from 'vitest';

import {
  addMonths,
  applyDefPatch,
  dayKey,
  deriveMissingDefs,
  describeRecurrence,
  horizonEnd,
  monthlyDay,
  occurrenceDays,
  occurrenceOn,
  planSeriesDelete,
  planSeriesEdit,
  planTopUp,
  readRecurrence,
  wholeSeriesScope,
  type Recurrence,
  type SeriesDef,
  type SeriesRow,
} from '../../frontend/src/lib/series';
import { actionsOf, describeChanges } from '../../frontend/src/lib/pendingChanges';

// Repeating events are real rows; what makes them a series is the dates it
// falls on, topping it up without duplicating, and what one occurrence's edit
// means for the others. All of it is plain functions over local dates.

const TUE_THU: Recurrence = { freq: 'weekly', byWeekday: [2, 4], time: '19:00', durationMinutes: 60 };
const TENTH: Recurrence = { freq: 'monthly', byMonthDay: 10, time: '09:00', durationMinutes: 30 };

/** The rows a series has for the given days. */
function rowsFor(seriesId: string, rec: Recurrence, days: string[]): SeriesRow[] {
  return days.map((day, i) => {
    const o = occurrenceOn(seriesId, rec, day);
    return {
      id: `${seriesId}-${i}`,
      title: 'אימון',
      startsAt: o.startsAt,
      endsAt: o.endsAt,
      seriesId,
      recurrence: rec,
    };
  });
}

describe('the dates a series falls on', () => {
  it('lists every Tuesday and Thursday in a range, and only those', () => {
    // 1 Dec 2026 is a Tuesday.
    expect(occurrenceDays(TUE_THU, '2026-12-01', '2026-12-14')).toEqual([
      '2026-12-01',
      '2026-12-03',
      '2026-12-08',
      '2026-12-10',
    ]);
  });

  it('puts a monthly series on its day in each month, from the range start', () => {
    expect(occurrenceDays(TENTH, '2026-12-01', '2027-03-31')).toEqual([
      '2026-12-10',
      '2027-01-10',
      '2027-02-10',
      '2027-03-10',
    ]);
    // A range that starts after the 10th does not include this month's.
    expect(occurrenceDays(TENTH, '2026-12-11', '2027-01-31')).toEqual(['2027-01-10']);
  });

  it('puts the 29th-31st on the last day of a shorter month', () => {
    const thirtyFirst: Recurrence = { ...TENTH, byMonthDay: 31 };
    expect(occurrenceDays(thirtyFirst, '2027-01-01', '2027-06-30')).toEqual([
      '2027-01-31',
      '2027-02-28',
      '2027-03-31',
      '2027-04-30',
      '2027-05-31',
      '2027-06-30',
    ]);
    // A leap year has a 29th of February.
    expect(occurrenceDays({ ...TENTH, byMonthDay: 30 }, '2028-02-01', '2028-02-29')).toEqual(['2028-02-29']);
    expect(monthlyDay(2027, 1, 30)).toBe(28);
    expect(monthlyDay(2027, 3, 31)).toBe(30);
    expect(monthlyDay(2027, 0, 31)).toBe(31);
  });

  it('stops at its end date, inclusive', () => {
    expect(occurrenceDays({ ...TUE_THU, until: '2026-12-08' }, '2026-12-01', '2026-12-31')).toEqual([
      '2026-12-01',
      '2026-12-03',
      '2026-12-08',
    ]);
  });

  it('has nothing for a recurrence with no days', () => {
    expect(occurrenceDays({ ...TUE_THU, byWeekday: [] }, '2026-12-01', '2026-12-31')).toEqual([]);
    expect(occurrenceDays({ ...TENTH, byMonthDay: undefined }, '2026-12-01', '2026-12-31')).toEqual([]);
  });

  it('keeps weekly series 12 weeks ahead and monthly ones 12 months', () => {
    expect(horizonEnd(TUE_THU, '2026-11-29')).toBe('2027-02-21');
    expect(horizonEnd(TENTH, '2026-11-29')).toBe('2027-11-29');
    expect(horizonEnd({ ...TENTH, until: '2027-01-15' }, '2026-11-29')).toBe('2027-01-15');
    expect(addMonths('2026-08-31', 6)).toBe('2027-02-28');
  });
});

describe('topping a series up', () => {
  const today = '2026-11-29';

  it('adds what is missing up to the horizon, once', () => {
    const def: SeriesDef = {
      id: 's1',
      title: 'אימון',
      note: null,
      location: null,
      reminderMinutesBefore: 15,
      recurrence: TUE_THU,
      generatedThrough: '2026-12-15', // 16 days away: within 4 weeks
    };
    const first = planTopUp([def], [], today);
    expect(first.create.length).toBeGreaterThan(10);
    expect(first.create.every((o) => o.day > '2026-12-15' && o.day <= '2027-02-21')).toBe(true);
    // Never two on the same date.
    expect(new Set(first.create.map((o) => o.day)).size).toBe(first.create.length);
    expect(first.defs[0]!.generatedThrough).toBe('2027-02-21');

    // Apply it and run again: nothing more to do.
    const rows = first.create.map((o, i) => ({
      id: `n${i}`,
      startsAt: o.startsAt,
      endsAt: o.endsAt,
      seriesId: 's1',
      recurrence: TUE_THU,
    }));
    const second = planTopUp(first.defs, rows, today);
    expect(second.create).toHaveLength(0);
  });

  it('does not duplicate a date the series already has a row on', () => {
    const def: SeriesDef = {
      id: 's1',
      title: 'x',
      note: null,
      location: null,
      reminderMinutesBefore: null,
      recurrence: TUE_THU,
      generatedThrough: '2026-12-10',
    };
    const have = rowsFor('s1', TUE_THU, ['2026-12-15', '2026-12-17']);
    const plan = planTopUp([def], have, today);
    const days = plan.create.map((o) => o.day);
    expect(days).not.toContain('2026-12-15');
    expect(days).not.toContain('2026-12-17');
    expect(days).toContain('2026-12-22');
  });

  it('leaves a series with plenty ahead alone, and one that ended', () => {
    const far: SeriesDef = {
      id: 's1',
      title: 'x',
      note: null,
      location: null,
      reminderMinutesBefore: null,
      recurrence: TUE_THU,
      generatedThrough: '2027-02-01',
    };
    expect(planTopUp([far], [], today).create).toHaveLength(0);
    const ended: SeriesDef = {
      ...far,
      recurrence: { ...TUE_THU, until: '2026-12-31' },
      generatedThrough: '2026-12-31',
    };
    expect(planTopUp([ended], [], today).create).toHaveLength(0);
  });

  it('does not bring back an occurrence the user deleted', () => {
    // Made through 20 Dec; the 8 Dec one was deleted by hand.
    const def: SeriesDef = {
      id: 's1',
      title: 'x',
      note: null,
      location: null,
      reminderMinutesBefore: null,
      recurrence: TUE_THU,
      generatedThrough: '2026-12-20',
    };
    const plan = planTopUp([def], rowsFor('s1', TUE_THU, ['2026-12-01', '2026-12-03']), today);
    expect(plan.create.map((o) => o.day)).not.toContain('2026-12-08');
  });

  it('starts from today when the series was last made long ago', () => {
    const stale: SeriesDef = {
      id: 's1',
      title: 'x',
      note: null,
      location: null,
      reminderMinutesBefore: null,
      recurrence: TENTH,
      generatedThrough: '2026-03-10',
    };
    const days = planTopUp([stale], [], today).create.map((o) => o.day);
    expect(days[0]).toBe('2026-12-10');
    expect(days.every((d) => d >= today)).toBe(true);
  });

  it('carries on a series whose definition was lost, from its newest row', () => {
    const rows = rowsFor('lost', TUE_THU, ['2026-12-01', '2026-12-03']);
    expect(deriveMissingDefs([], rows)).toHaveLength(1);
    const plan = planTopUp([], rows, today);
    expect(plan.create.length).toBeGreaterThan(0);
    expect(plan.create.every((o) => o.def.id === 'lost' && o.day > '2026-12-03')).toBe(true);
  });

  it('writes each occurrence at the series time with its length', () => {
    const o = occurrenceOn('s1', TENTH, '2026-12-10');
    const start = new Date(o.startsAt);
    expect([start.getHours(), start.getMinutes()]).toEqual([9, 0]);
    expect(new Date(o.endsAt).getTime() - start.getTime()).toBe(30 * 60_000);
    expect(dayKey(start)).toBe('2026-12-10');
  });
});

describe('editing one occurrence of a series', () => {
  const rows = rowsFor('s1', TUE_THU, ['2026-12-01', '2026-12-03', '2026-12-08', '2026-12-10']);
  const anchor = rows[1]!; // Thu 3 Dec, 19:00–20:00
  const moveTo = (day: string, time: string, minutes = 60) => {
    const start = new Date(`${day}T${time}:00`);
    return { startsAt: start.toISOString(), endsAt: new Date(start.getTime() + minutes * 60_000).toISOString() };
  };

  it('moves only this one when the scope is "only this"', () => {
    const { updates } = planSeriesEdit(rows, anchor, moveTo('2026-12-03', '20:00'), 'one');
    expect(updates.map((u) => u.id)).toEqual([anchor.id]);
  });

  it('moves this and the later ones to the new time, each on its own date', () => {
    const { updates, defPatch } = planSeriesEdit(rows, anchor, moveTo('2026-12-03', '20:30', 45), 'following');
    expect(updates.map((u) => u.id)).toEqual([rows[1]!.id, rows[2]!.id, rows[3]!.id]);
    for (const u of updates) {
      const row = rows.find((r) => r.id === u.id)!;
      const start = new Date(u.patch.startsAt!);
      expect(dayKey(start)).toBe(dayKey(new Date(row.startsAt)));
      expect([start.getHours(), start.getMinutes()]).toEqual([20, 30]);
      expect(new Date(u.patch.endsAt!).getTime() - start.getTime()).toBe(45 * 60_000);
    }
    expect(defPatch.time).toBe('20:30');
    expect(defPatch.durationMinutes).toBe(45);
  });

  it('moves all of them, earlier ones too, when the scope is "all"', () => {
    const { updates } = planSeriesEdit(rows, anchor, moveTo('2026-12-03', '18:00'), 'all');
    expect(updates).toHaveLength(4);
  });

  it('carries a new title to the rest but leaves times alone when only the title changed', () => {
    const edit = { title: 'ריצה', ...moveTo('2026-12-03', '19:00') };
    const { updates, defPatch } = planSeriesEdit(rows, anchor, edit, 'all');
    expect(updates).toHaveLength(4);
    for (const u of updates) {
      expect(u.patch.title).toBe('ריצה');
      if (u.id !== anchor.id) expect(u.patch.startsAt).toBeUndefined();
    }
    expect(defPatch.title).toBe('ריצה');
    expect(defPatch.time).toBeUndefined();
  });

  it('does not undo a time moved by hand when something else is edited', () => {
    // The 8 Dec one was moved to 17:00 on its own.
    const moved: SeriesRow[] = rows.map((r, i) =>
      i === 2 ? { ...r, ...moveTo('2026-12-08', '17:00') } : r,
    );
    const { updates } = planSeriesEdit(moved, moved[1]!, { title: 'ריצה', startsAt: moved[1]!.startsAt, endsAt: moved[1]!.endsAt }, 'all');
    expect(updates.find((u) => u.id === moved[2]!.id)!.patch.startsAt).toBeUndefined();
  });

  it('puts the new time into the series itself', () => {
    const def: SeriesDef = {
      id: 's1',
      title: 'אימון',
      note: null,
      location: null,
      reminderMinutesBefore: 15,
      recurrence: TUE_THU,
      generatedThrough: '2027-02-21',
    };
    const next = applyDefPatch(def, { time: '20:30', durationMinutes: 45, title: 'ריצה' });
    expect(next.recurrence).toMatchObject({ time: '20:30', durationMinutes: 45, byWeekday: [2, 4] });
    expect(next.title).toBe('ריצה');
  });
});

describe('deleting from a series', () => {
  const rows = rowsFor('s1', TUE_THU, ['2026-12-01', '2026-12-03', '2026-12-08', '2026-12-10']);

  it('takes only this one and leaves the series', () => {
    expect(planSeriesDelete(rows, rows[1]!, 'one')).toEqual({ ids: [rows[1]!.id], series: 'keep' });
  });

  it('takes this and the later ones and ends the series the day before', () => {
    const plan = planSeriesDelete(rows, rows[2]!, 'following');
    expect(plan.ids).toEqual([rows[2]!.id, rows[3]!.id]);
    expect(plan.series).toEqual({ until: '2026-12-07' });
  });

  it('takes the whole series when "this and following" starts at the first', () => {
    const plan = planSeriesDelete(rows, rows[0]!, 'following');
    expect(plan.ids).toHaveLength(4);
    expect(plan.series).toBe('drop');
  });

  it('takes all of it', () => {
    const plan = planSeriesDelete(rows, rows[2]!, 'all');
    expect(plan.ids).toHaveLength(4);
    expect(plan.series).toBe('drop');
  });

  it('never reaches an event that is not in the series', () => {
    const other: SeriesRow = { id: 'x', startsAt: rows[3]!.startsAt, endsAt: rows[3]!.endsAt };
    const plan = planSeriesDelete([...rows, other], rows[0]!, 'all');
    expect(plan.ids).not.toContain('x');
    // A plain event has no series: "all" is just itself.
    expect(planSeriesDelete([...rows, other], other, 'all').ids).toEqual(['x']);
  });

  it('reads the voice flag as this-and-later, and nothing else as one', () => {
    expect(wholeSeriesScope(true)).toBe('following');
    expect(wholeSeriesScope(undefined)).toBe('one');
    expect(wholeSeriesScope('true')).toBe('one');
  });
});

describe('what the assistant sends', () => {
  it('accepts a weekly and a monthly recurrence and nothing half-made', () => {
    expect(readRecurrence({ freq: 'weekly', byWeekday: [2, 4, 4], time: '9:00', durationMinutes: 60 })).toEqual({
      freq: 'weekly',
      byWeekday: [2, 4],
      time: '09:00',
      durationMinutes: 60,
    });
    expect(readRecurrence({ freq: 'monthly', byMonthDay: 10, time: '09:00', durationMinutes: 30, until: '2027-06-01' })).toMatchObject({
      freq: 'monthly',
      byMonthDay: 10,
      until: '2027-06-01',
    });
    expect(readRecurrence({ freq: 'weekly', byWeekday: [], time: '09:00' })).toBeUndefined();
    expect(readRecurrence({ freq: 'monthly', byMonthDay: 32, time: '09:00' })).toBeUndefined();
    expect(readRecurrence({ freq: 'weekly', byWeekday: [1], time: 'nine' })).toBeUndefined();
    expect(readRecurrence('weekly')).toBeUndefined();
  });
});

// ── The approval card ────────────────────────────────────────────────────────

const WORDS: Record<string, string> = {
  'series.newSeries': 'New series',
  'series.everyWeekly': 'every {{days}} {{time}}',
  'series.everyMonthly': 'every {{day}} of the month, {{time}}',
  'series.startsOn': 'from {{date}}',
  'series.changeSeries': 'Change series',
  'series.deleteSeries': 'Delete series',
  'series.fromHereOn': 'this and all later ones',
  'pending.newEvent': 'New event',
  'pending.newTask': 'New task',
  'pending.deleteEvent': 'Delete event',
};
const t = (key: string, vars?: Record<string, string | number>) =>
  (WORDS[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(vars?.[k] ?? ''));
const keys = () => {
  let n = 0;
  return () => `k${n++}`;
};

function seriesActions(seriesId: string, rec: Recurrence, days: string[], title = 'Workout') {
  return days.map((day) => {
    const o = occurrenceOn(seriesId, rec, day);
    return {
      tool: 'create_event',
      arguments: { title, startsAt: o.startsAt, endsAt: o.endsAt, seriesId, recurrence: rec },
    };
  });
}

describe('a series on the approval card', () => {
  const days = occurrenceDays(TUE_THU, '2026-12-01', '2027-02-21');

  it('is one row, however many occurrences it has', () => {
    const items = describeChanges(seriesActions('s1', TUE_THU, days), keys(), t, 'en-GB');
    expect(days.length).toBeGreaterThan(20);
    expect(items).toHaveLength(1);
    const [row] = items;
    expect(row!.verb).toBe('New series');
    expect(row!.title).toBe('Workout');
    expect(row!.detail).toContain('every Tue/Thu 19:00');
    expect(row!.detail).toContain('from');
    expect(row!.section).toBe('calendar');
  });

  it('saves every occurrence when the row is approved', () => {
    const [row] = describeChanges(seriesActions('s1', TUE_THU, days), keys(), t, 'en-GB');
    const written = actionsOf([row!]);
    expect(written).toHaveLength(days.length);
    expect(new Set(written.map((a) => a.arguments.seriesId))).toEqual(new Set(['s1']));
  });

  it('names the first date, even when the occurrences arrive out of order', () => {
    const shuffled = [...seriesActions('s1', TUE_THU, days)].reverse();
    const [row] = describeChanges(shuffled, keys(), t, 'en-GB');
    const first = new Date(seriesActions('s1', TUE_THU, [days[0]!])[0]!.arguments.startsAt as string);
    expect(row!.detail).toContain(new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }).format(first));
  });

  it('says a monthly series by its day of the month', () => {
    const rentDays = occurrenceDays(TENTH, '2026-12-01', '2027-11-30');
    const [row] = describeChanges(seriesActions('rent', TENTH, rentDays, 'Rent'), keys(), t, 'en-GB');
    expect(row!.detail).toContain('every 10th of the month, 09:00');
    expect(describeRecurrence({ ...TENTH, byMonthDay: 22 }, t, 'en-GB')).toBe('every 22nd of the month, 09:00');
  });

  it('keeps other changes as their own rows beside it, in order', () => {
    const plain = { tool: 'create_event', arguments: { title: 'Dentist', startsAt: '2026-12-02T10:00:00Z' } };
    const task = { tool: 'create_task', arguments: { title: 'Call mum' } };
    const actions = [plain, ...seriesActions('s1', TUE_THU, days), task, ...seriesActions('s2', TENTH, ['2026-12-10'], 'Rent')];
    const items = describeChanges(actions, keys(), t, 'en-GB');
    expect(items.map((i) => i.title)).toEqual(['Dentist', 'Workout', 'Call mum', 'Rent']);
    expect(items.map((i) => i.verb)).toEqual(['New event', 'New series', 'New task', 'New series']);
    expect(actionsOf(items)).toHaveLength(actions.length);
  });

  it('does not collapse events that merely share a title', () => {
    const a = { tool: 'create_event', arguments: { title: 'Workout', startsAt: '2026-12-01T17:00:00Z' } };
    const b = { tool: 'create_event', arguments: { title: 'Workout', startsAt: '2026-12-03T17:00:00Z' } };
    expect(describeChanges([a, b], keys(), t, 'en-GB')).toHaveLength(2);
  });

  it('falls back to one row per event when the recurrence is not usable', () => {
    const bad = seriesActions('s1', TUE_THU, days.slice(0, 3)).map((a) => ({
      ...a,
      arguments: { ...a.arguments, recurrence: { freq: 'weekly', byWeekday: [] } },
    }));
    expect(describeChanges(bad, keys(), t, 'en-GB')).toHaveLength(3);
  });

  it('shows a whole-series delete and change as such', () => {
    const del = describeChanges(
      [{ tool: 'delete_event', arguments: { id: 'e1', matchTitle: 'Workout', wholeSeries: true } }],
      keys(),
      t,
      'en-GB',
    )[0]!;
    expect(del.verb).toBe('Delete series');
    expect(del.detail).toContain('this and all later ones');
    const one = describeChanges([{ tool: 'delete_event', arguments: { id: 'e1', matchTitle: 'Workout' } }], keys(), t, 'en-GB')[0]!;
    expect(one.verb).toBe('Delete event');
  });
});
