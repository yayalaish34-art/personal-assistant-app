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
