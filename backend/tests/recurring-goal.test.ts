/**
 * plan_recurring_goal books real events, so it has to book them where the
 * user said. Two ways it did not: days named with no hour fell through to
 * goal mode and landed on other days at 08:00, and goal mode only looked at
 * the hour a free window opened — so "in the evening" found nothing on a free
 * day, and "not before 9" still got 08:00.
 */
import { describe, it, expect } from 'vitest';
import {
  answerPlanRecurringGoal,
  type Snapshot,
  type VoiceAction,
  type VoiceTurnInput,
} from '../src/modules/voice/agent.js';

const ZONE = 'Asia/Jerusalem';
// Wed 2026-07-29 14:00 in Jerusalem (UTC+3 in summer).
const NOW = new Date('2026-07-29T11:00:00Z');

function snapshot(): Snapshot {
  return { tasks: [], events: [], shopping: [], money: [], debts: [], budgets: {}, currency: 'ILS' };
}

const input = (): VoiceTurnInput => ({
  text: '',
  language: 'he',
  timezone: ZONE,
  now: NOW,
  history: [],
  snapshot: snapshot(),
});

/** Local "HH:MM" of an instant. */
const clock = (iso: string) =>
  new Intl.DateTimeFormat('en-GB', { timeZone: ZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(
    new Date(iso),
  );

async function plan(args: Record<string, unknown>) {
  const actions: VoiceAction[] = [];
  const result = JSON.parse(await answerPlanRecurringGoal(args, input(), actions));
  return { result, actions };
}

describe('days named with no time', () => {
  it('asks for the time and creates nothing', async () => {
    const { result, actions } = await plan({ title: 'קריאה', weekdays: ['friday', 'sunday'] });
    expect(actions).toHaveLength(0);
    expect(result.ok).toBe(false);
    expect(result.needsTime).toBe(true);
    expect(result.instruction).toContain('timeOfDay');
  });

  it('still books the named days once the time is given', async () => {
    const { result, actions } = await plan({
      title: 'קריאה',
      weekdays: ['friday', 'sunday'],
      timeOfDay: '20:00',
      weeksAhead: 1,
    });
    expect(result.mode).toBe('specific');
    expect(actions).toHaveLength(2);
    for (const a of actions) expect(clock(String(a.arguments.startsAt))).toBe('20:00');
  });
});

describe('goal mode places the slot inside the window', () => {
  it('books the evening on a free day at 17:00 or later', async () => {
    const { result, actions } = await plan({ title: 'קריאה', timesPerWeek: 3, preferredPeriod: 'evening' });
    expect(result.createdCount).toBe(3);
    for (const a of actions) {
      const start = clock(String(a.arguments.startsAt));
      const end = clock(String(a.arguments.endsAt));
      expect(start >= '17:00').toBe(true);
      expect(end <= '22:00').toBe(true);
    }
  });

  it('books nothing before 09:00 when told "not before 9"', async () => {
    const { result, actions } = await plan({ title: 'אימון', timesPerWeek: 5, earliestHour: 9 });
    expect(result.createdCount).toBe(5);
    for (const a of actions) expect(clock(String(a.arguments.startsAt)) >= '09:00').toBe(true);
  });

  it('ends every slot by latestHour', async () => {
    const { actions } = await plan({ title: 'אימון', timesPerWeek: 3, earliestHour: 9, latestHour: 10 });
    expect(actions.length).toBeGreaterThan(0);
    for (const a of actions) {
      expect(clock(String(a.arguments.startsAt))).toBe('09:00');
      expect(clock(String(a.arguments.endsAt))).toBe('10:00');
    }
  });

  it('starts a morning slot in the morning', async () => {
    const { actions } = await plan({ title: 'ריצה', timesPerWeek: 3, preferredPeriod: 'morning' });
    expect(actions.length).toBeGreaterThan(0);
    for (const a of actions) expect(clock(String(a.arguments.startsAt)) < '12:00').toBe(true);
  });

  it('books nothing when the hours leave no room', async () => {
    const { result, actions } = await plan({ title: 'אימון', timesPerWeek: 2, earliestHour: 20, latestHour: 20 });
    expect(actions).toHaveLength(0);
    expect(result.proposed).toEqual([]);
  });
});

describe('a count of sessions from a named day, with rest between', () => {
  /** Local YYYY-MM-DD of an instant. */
  const day = (iso: string) => new Intl.DateTimeFormat('en-CA', { timeZone: ZONE }).format(new Date(iso));
  const days = (actions: VoiceAction[]) =>
    actions.map((a) => day(String(a.arguments.startsAt))).sort();

  it('starts on the day they said, not today', async () => {
    // Today is Wed 29 Jul; "from Saturday" is 1 Aug.
    const { actions } = await plan({ title: 'אימון', timesPerWeek: 3, startDate: '2026-08-01' });
    expect(actions.length).toBeGreaterThan(0);
    for (const d of days(actions)) expect(d >= '2026-08-01').toBe(true);
  });

  it('leaves a rest day between sessions when the week has room', async () => {
    const { actions } = await plan({ title: 'אימון', timesPerWeek: 3, startDate: '2026-08-01' });
    const list = days(actions);
    expect(list).toHaveLength(3);
    const n = (d: string) => Date.parse(`${d}T12:00:00Z`) / 86_400_000;
    for (let i = 1; i < list.length; i++) expect(n(list[i]!) - n(list[i - 1]!)).toBeGreaterThanOrEqual(2);
  });
});

describe('a repeating series (specific mode)', () => {
  const day = (iso: string) => new Intl.DateTimeFormat('en-CA', { timeZone: ZONE }).format(new Date(iso));
  async function planAt(now: string, args: Record<string, unknown>) {
    const actions: VoiceAction[] = [];
    const result = JSON.parse(
      await answerPlanRecurringGoal(args, { ...input(), now: new Date(now) }, actions),
    );
    return { result, actions };
  }

  it('makes a permanent weekly plan 12 weeks long, every action carrying the series', async () => {
    const { result, actions } = await plan({
      title: 'אימון',
      weekdays: ['tuesday', 'thursday', 'saturday'],
      timeOfDay: '19:00',
    });
    // 12 weeks x 3 days; not 2 weeks.
    expect(actions.length).toBeGreaterThanOrEqual(35);
    expect(actions.length).toBeLessThanOrEqual(37);
    const ids = new Set(actions.map((a) => a.arguments.seriesId));
    expect(ids.size).toBe(1);
    expect(typeof [...ids][0]).toBe('string');
    for (const a of actions) {
      expect(a.tool).toBe('create_event');
      expect(a.arguments.recurrence).toEqual({
        freq: 'weekly',
        byWeekday: [2, 4, 6],
        time: '19:00',
        durationMinutes: 60,
      });
      expect(clock(String(a.arguments.startsAt))).toBe('19:00');
    }
    const days = actions.map((a) => day(String(a.arguments.startsAt)));
    expect(new Set(days).size).toBe(days.length);
    expect(result.series).toBe(true);
    expect(result.ongoing).toBe(true);
    expect(result.repeats).toContain('Tuesday, Thursday and Saturday at 19:00');
    expect(result.repeats).toContain('ongoing');
    expect(result.instruction).toContain('NOT saved yet');
  });

  it('weeksAhead only caps how much is made at once', async () => {
    const { actions } = await plan({ title: 'אימון', weekdays: ['monday'], timeOfDay: '08:00', weeksAhead: 3 });
    expect(actions.length).toBeLessThanOrEqual(3);
    expect(actions.length).toBeGreaterThanOrEqual(2);
    expect(actions[0]!.arguments.recurrence).toMatchObject({ freq: 'weekly' });
  });

  it('stops at an end date when the user gave one', async () => {
    const { result, actions } = await plan({
      title: 'אימון',
      weekdays: ['friday'],
      timeOfDay: '09:00',
      untilDate: '2026-08-14',
    });
    expect(actions.map((a) => day(String(a.arguments.startsAt)))).toEqual(['2026-07-31', '2026-08-07', '2026-08-14']);
    expect((actions[0]!.arguments.recurrence as Record<string, unknown>).until).toBe('2026-08-14');
    expect(result.ongoing).toBe(false);
  });

  it('monthDay 10 on the 29th starts next month, on the 10th', async () => {
    const { result, actions } = await planAt('2026-07-29T11:00:00Z', {
      title: 'שכר דירה',
      monthDay: 10,
      timeOfDay: '09:00',
    });
    const days = actions.map((a) => day(String(a.arguments.startsAt)));
    expect(days[0]).toBe('2026-08-10');
    expect(days).toHaveLength(12);
    expect(days[11]).toBe('2027-07-10');
    expect(new Set(actions.map((a) => a.arguments.seriesId)).size).toBe(1);
    expect(actions[0]!.arguments.recurrence).toEqual({
      freq: 'monthly',
      byMonthDay: 10,
      time: '09:00',
      durationMinutes: 60,
    });
    expect(result.repeats).toBe('every 10th of the month at 09:00, ongoing');
  });

  it('monthDay 30 on the 5th starts this month', async () => {
    const { actions } = await planAt('2026-07-05T11:00:00Z', { title: 'שכר דירה', monthDay: 30, timeOfDay: '09:00' });
    const days = actions.map((a) => day(String(a.arguments.startsAt)));
    expect(days[0]).toBe('2026-07-30');
    // February has no 30th: its last day.
    expect(days).toContain('2027-02-28');
    for (const a of actions) expect(clock(String(a.arguments.startsAt))).toBe('09:00');
  });

  it('a monthly day whose time already passed today starts next month', async () => {
    // 10 Jul 2026, 13:00 Jerusalem; 09:00 on the 10th is gone.
    const { actions } = await planAt('2026-07-10T10:00:00Z', { title: 'שכר דירה', monthDay: 10, timeOfDay: '09:00' });
    expect(day(String(actions[0]!.arguments.startsAt))).toBe('2026-08-10');
  });

  it('asks for the time when only a day of the month is given', async () => {
    const { result, actions } = await plan({ title: 'שכר דירה', monthDay: 10 });
    expect(actions).toHaveLength(0);
    expect(result.needsTime).toBe(true);
    expect(result.instruction).toContain('monthDay');
  });
});
