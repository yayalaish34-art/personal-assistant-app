/**
 * meeting-ends.test.ts — the client's two requests of 02.12:
 *
 *  1. Human wording: "הגיע הזמן להתארגן לפגישה שלך עם אלירן", never "כדאי
 *     להתחיל לסגור", never a gender clash like "פגישה … מתחיל".
 *  2. "סיימתי" both ways: ended early → a task that fits the freed minutes
 *     ("the calls planned for Wednesday — now?"); not ended a quarter of an hour
 *     after the planned end with another meeting right after → offer to tell
 *     the next one you'll be late.
 *
 * The phone's notification module runs for real here, against fakes of
 * expo-notifications, storage and the device, in Hebrew; the words checked
 * are exactly what would appear on the lock screen.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  forMeeting,
  lateMessage,
  pickFreedTasks,
  planLateNudges,
  type EventLike,
  type TaskLike,
} from '../../frontend/src/lib/meetingEnds.js';
import { he } from '../../frontend/src/lib/i18n/he.js';
import { en } from '../../frontend/src/lib/i18n/en.js';

// ── Fakes for the phone ─────────────────────────────────────────────────────

const fx = vi.hoisted(() => ({
  store: new Map<string, string>(),
  scheduled: [] as Array<{ id: string; content: any; trigger: any }>,
  cancelled: [] as string[],
  categories: new Map<string, any[]>(),
  n: 0,
}));

vi.mock('../../frontend/node_modules/@react-native-async-storage/async-storage', () => {
  const api = {
    getItem: async (k: string) => fx.store.get(k) ?? null,
    setItem: async (k: string, v: string) => void fx.store.set(k, v),
    removeItem: async (k: string) => void fx.store.delete(k),
    multiSet: async (pairs: [string, string][]) => pairs.forEach(([k, v]) => fx.store.set(k, v)),
    multiRemove: async (keys: string[]) => keys.forEach((k) => fx.store.delete(k)),
    getAllKeys: async () => [...fx.store.keys()],
  };
  return { default: api, ...api };
});
vi.mock('../../frontend/node_modules/expo-notifications', () => ({
  SchedulableTriggerInputTypes: { DATE: 'date' },
  setNotificationHandler: () => undefined,
  setNotificationCategoryAsync: async (id: string, actions: any[]) => void fx.categories.set(id, actions),
  scheduleNotificationAsync: async (req: { content: any; trigger: any }) => {
    const id = `n${++fx.n}`;
    fx.scheduled.push({ id, ...req });
    return id;
  },
  cancelScheduledNotificationAsync: async (id: string) => {
    fx.cancelled.push(id);
    fx.scheduled = fx.scheduled.filter((s) => s.id !== id);
  },
  cancelAllScheduledNotificationsAsync: async () => void (fx.scheduled = []),
}));
vi.mock('../../frontend/node_modules/react-native', () => ({
  Platform: { OS: 'ios', select: (o: any) => o.ios },
  I18nManager: { isRTL: true, allowRTL() {}, forceRTL() {}, swapLeftAndRightInRTL() {} },
  AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
  Share: { share: async () => ({}) },
}));
vi.mock('../../frontend/node_modules/expo-localization', () => ({ getLocales: () => [{ languageCode: 'he' }] }));
vi.mock('../../frontend/src/lib/alarms', () => ({
  scheduleAlarm: async () => null,
  cancelAlarm: async () => undefined,
  cancelAllAlarms: async () => undefined,
}));
vi.mock('../../frontend/src/lib/leaveActivity', () => ({
  noteLeaveMoment: async () => undefined,
  forgetLeaveMoment: async () => undefined,
  forgetAllLeaveMoments: async () => undefined,
}));
vi.mock('../../frontend/src/lib/permissions', () => ({
  REMINDER_CHANNEL: 'reminders-v2',
  ensureReminderChannel: async () => undefined,
  requestNotifications: async () => 'granted',
}));
vi.mock('../../frontend/src/lib/travel', () => ({
  estimateTravelMinutes: async () => 20,
  estimateWithTraffic: async () => null,
  eventPoint: () => ({ latitude: 32.08, longitude: 34.78 }),
}));
vi.mock('../../frontend/src/lib/storage', () => ({
  storage: { getProfile: async () => ({ sleepStartHour: 23, sleepEndHour: 7, taskReminderMinutes: 15, prepTimeMinutes: 30 }) },
}));

type N = typeof import('../../frontend/src/lib/notifications.js');
let notif: N;

beforeAll(async () => {
  fx.store.set('@pa/voiceLanguage', 'he');
  const i18n = await import('../../frontend/src/lib/i18n/index.js');
  await i18n.loadLanguage();
  expect(i18n.getLanguage()).toBe('he');
  notif = await import('../../frontend/src/lib/notifications.js');
});
beforeEach(() => {
  fx.scheduled = [];
  fx.cancelled = [];
});

const H = 3_600_000;
const inMin = (m: number) => new Date(Date.now() + m * 60_000).toISOString();
const all = () => fx.scheduled.map((s) => `${s.content.title} | ${s.content.body}`).join('\n');
const noRawKeys = () => {
  for (const s of fx.scheduled) {
    expect(`${s.content.title} ${s.content.body}`, 'an unfilled {{slot}}').not.toMatch(/\{\{|\}\}|notify\.|prep\./);
  }
};

// ─── 1. The words ───────────────────────────────────────────────────────────

describe('a meeting named the way a person says it', () => {
  it.each([
    ['פגישה עם אלירן', 'לפגישה שלך עם אלירן'],
    ['שיחה עם הבנק', 'לשיחה שלך עם הבנק'],
    ['ארוחת ערב עם רון', 'לארוחת ערב שלך עם רון'],
    ['רופא שיניים', 'לרופא שיניים'],
    ['Sprint planning', 'ל-Sprint planning'],
    ['  פגישה   עם  דנה ', 'לפגישה שלך עם דנה'],
  ])('%s → %s', (title, phrase) => {
    expect(forMeeting(title, 'he')).toBe(phrase);
  });
  it('English: "for …"', () => {
    expect(forMeeting('Meeting with Eliran', 'en')).toBe('for Meeting with Eliran');
  });
});

describe('every reminder before a meeting reads like a person wrote it', () => {
  const eliran = {
    id: 'e1',
    title: 'פגישה עם אלירן',
    startsAt: inMin(120),
    endsAt: inMin(180),
    location: null,
    reminderMinutesBefore: 15,
  };

  it('15 minutes before: "הגיע הזמן להתארגן לפגישה שלך עם אלירן", and no "לסגור"', async () => {
    await notif.scheduleEventReminder(eliran);
    const r = fx.scheduled.find((s) => s.content.title.includes('להתארגן'))!;
    expect(r.content.title).toBe('הגיע הזמן להתארגן לפגישה שלך עם אלירן');
    expect(r.content.body).toBe('זה בעוד 15 דקות — זמן טוב לסיים את מה שעל השולחן ולהתכונן.');
    expect(all()).not.toContain('לסגור');
    noRawKeys();
  });

  it('with a place: names the place and says to leave in time', async () => {
    await notif.scheduleEventReminder({ ...eliran, location: 'רמת גן' });
    const r = fx.scheduled.find((s) => s.content.title.includes('להתארגן'))!;
    expect(r.content.title).toBe('הגיע הזמן להתארגן לפגישה שלך עם אלירן');
    expect(r.content.body).toBe('זה בעוד 15 דקות ברמת גן. כדאי להתחיל להתארגן כדי לצאת בזמן.');
    noRawKeys();
  });

  it('at the start: "מתחילים עכשיו" — no "פגישה … מתחיל" gender clash', async () => {
    await notif.scheduleEventReminder({ ...eliran, reminderMinutesBefore: 0 });
    const r = fx.scheduled[0]!;
    expect(r.content.title).toBe('מתחילים עכשיו');
    expect(r.content.body).toBe('פגישה עם אלירן. בהצלחה!');
    expect(all()).not.toMatch(/מתחיל עכשיו/);
  });

  it('a meeting plan: get ready and leave, both named', async () => {
    await notif.scheduleEventExtraReminders({
      ...eliran,
      location: 'רמת גן',
      extraReminders: [
        { at: inMin(60), label: 'prep' },
        { at: inMin(90), label: 'leave' },
      ] as never,
    });
    const text = all();
    expect(text).toContain('הגיע הזמן להתארגן לפגישה שלך עם אלירן | הגיע הזמן להתחיל להתארגן לפגישה שלך עם אלירן. זה בעוד 60 דקות.');
    expect(text).toContain('הגיע הזמן לצאת | הגיע הזמן לצאת לפגישה שלך עם אלירן ברמת גן.');
    noRawKeys();
  });
});

describe('the Hebrew dictionary itself', () => {
  const notifyKeys = Object.entries(he).filter(([k]) => /^(notify|prep\.notify|alarm)\./.test(k));
  it('no notification says "לסגור"', () => {
    for (const [k, v] of notifyKeys) expect(v, k).not.toContain('לסגור');
  });
  it('no "{{title}} מתחיל" (a feminine title with a masculine verb)', () => {
    for (const [k, v] of notifyKeys) expect(v, k).not.toMatch(/\{\{title\}\}[^.]*מתחיל/);
  });
  it('the new lines exist in English too, with the same slots', () => {
    const slots = (s: string) => [...s.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort().join(',');
    for (const k of ['notify.eventTitleFor', 'notify.freedTaskBody', 'notify.lateTitle', 'notify.lateBody', 'prep.notifyPrep', 'notify.eventBodyTravel'] as const) {
      expect((en as Record<string, string>)[k], k).toBeTruthy();
      expect(slots((en as Record<string, string>)[k]!), k).toBe(slots((he as Record<string, string>)[k]!));
    }
  });
});

// ─── 2a. Finished early ─────────────────────────────────────────────────────

describe('finished early: a task that fits the freed minutes', () => {
  const now = Date.parse('2026-12-01T13:35:00+02:00'); // Tuesday
  const t = (over: Partial<TaskLike>): TaskLike => ({ id: 'x', title: 'x', isDone: false, ...over });
  const calls = t({ id: 'calls', title: 'שיחות טלפון', dueAt: '2026-12-02T10:00:00+02:00', durationMinutes: 15 }); // Wednesday
  const report = t({ id: 'report', title: 'לכתוב דוח רבעוני', dueAt: '2026-12-02T12:00:00+02:00', durationMinutes: 120 });

  it("the client's example: 25 minutes until the next meeting → the calls planned for Wednesday", () => {
    const { picks } = pickFreedTasks({ nowMs: now, untilMs: now + 25 * 60_000, tasks: [report, calls] });
    expect(picks.map((p) => p.task.id)).toEqual(['calls']); // the 2-hour report does not fit
  });
  it('overdue first, then soonest, high priority ahead', () => {
    const old = t({ id: 'old', title: 'ישן', dueAt: '2026-11-30T10:00:00+02:00' });
    const high = t({ id: 'high', title: 'דחוף', dueAt: '2026-12-04T10:00:00+02:00', priority: 'High' });
    const low = t({ id: 'low', title: 'רגיל', dueAt: '2026-12-04T09:00:00+02:00' });
    const { picks } = pickFreedTasks({ nowMs: now, untilMs: now + 60 * 60_000, tasks: [low, high, old] });
    expect(picks.map((p) => p.task.id)).toEqual(['old', 'high']);
  });
  it('never a done task, a deleted one, or one still waiting on another', () => {
    const tasks = [
      t({ id: 'done', isDone: true }),
      t({ id: 'gone', deletedAt: '2026-11-01T00:00:00Z' }),
      t({ id: 'waits', dependsOn: ['open'] }),
      t({ id: 'open', title: 'פתוח' }),
    ];
    expect(pickFreedTasks({ nowMs: now, untilMs: now + 60 * 60_000, tasks }).picks.map((p) => p.task.id)).toEqual(['open']);
  });
  it('under ten usable minutes: nothing is suggested', () => {
    expect(pickFreedTasks({ nowMs: now, untilMs: now + 12 * 60_000, tasks: [calls] }).picks).toEqual([]);
  });

  it('the notification: names the task and its day, with a "move to now" button', async () => {
    const ended = Date.now();
    await notif.fireFreedTimeNotice({
      endedAtMs: ended,
      scheduledEndMs: ended + 30 * 60_000,
      nextStartsAt: new Date(ended + 40 * 60_000),
      nextTitle: 'פגישה עם רון',
      tasks: [{ ...calls, dueAt: new Date(ended + 2 * 86_400_000).toISOString() }],
    });
    const n = fx.scheduled.at(-1)!;
    expect(n.content.title).toBe('יפה, סיימת מוקדם');
    expect(n.content.body).toMatch(/^נפתחו לך 40 דקות עד \d\d:\d\d פגישה עם רון\. אפשר להספיק עכשיו את "שיחות טלפון" \(תכננת ליום .+\)\. להעביר לעכשיו\?$/);
    expect(n.content.categoryIdentifier).toBe('freed-time');
    expect(n.content.data).toMatchObject({ kind: 'freed-time', taskId: 'calls', minutes: 15 });
    expect(fx.categories.get('freed-time')!.map((a) => a.buttonTitle)).toEqual(['להעביר לעכשיו', 'לא עכשיו']);
    noRawKeys();
  });
  it('nothing fits: says how long is free, no button', async () => {
    const ended = Date.now();
    await notif.fireFreedTimeNotice({
      endedAtMs: ended,
      scheduledEndMs: ended + 30 * 60_000,
      nextStartsAt: new Date(ended + 40 * 60_000),
      nextTitle: 'פגישה עם רון',
      tasks: [report],
    });
    const n = fx.scheduled.at(-1)!;
    expect(n.content.body).toMatch(/^נפתחו לך 40 דקות עד \d\d:\d\d פגישה עם רון\. אפשר לנשום רגע — מגיע לך\.$/);
    expect(n.content.categoryIdentifier).toBeUndefined();
  });
  it('ended only five minutes early: no notification at all', async () => {
    const ended = Date.now();
    await notif.fireFreedTimeNotice({ endedAtMs: ended, scheduledEndMs: ended + 5 * 60_000, tasks: [calls] });
    expect(fx.scheduled).toHaveLength(0);
  });
});

// ─── 2b. Running late ───────────────────────────────────────────────────────

describe('running late: still not ended a quarter of an hour after the planned end', () => {
  const base = Date.parse('2026-12-01T12:00:00+02:00');
  const ev = (id: string, title: string, startH: number, endH: number, over: Partial<EventLike> = {}): EventLike => ({
    id,
    title,
    startsAt: new Date(base + startH * H).toISOString(),
    endsAt: new Date(base + endH * H).toISOString(),
    ...over,
  });
  const yaron = ev('yaron', 'פגישה עם ירון', 1, 2); // 13:00–14:00
  const dana = ev('dana', 'פגישה עם דנה', 2.5, 3.5); // 14:30

  it("the client's example: ends 14:00, next 14:30 → asked at 14:15", () => {
    const plan = planLateNudges([yaron, dana], base);
    expect(plan).toHaveLength(1);
    expect(plan[0]!.event.id).toBe('yaron');
    expect(plan[0]!.next.id).toBe('dana');
    expect(new Date(plan[0]!.atMs).toISOString()).toBe(new Date(base + 2.25 * H).toISOString());
  });
  it('no nudge when: next is over an hour later, the meeting was ended, it was deleted, or the next starts before 14:15', () => {
    expect(planLateNudges([yaron, ev('far', 'x', 3.5, 4)], base)).toEqual([]);
    expect(planLateNudges([{ ...yaron, endedAt: new Date(base + 1.9 * H).toISOString() }, dana], base)).toEqual([]);
    expect(planLateNudges([{ ...yaron, deletedAt: 'x' }, dana], base)).toEqual([]);
    expect(planLateNudges([yaron, ev('soon', 'x', 2.1, 3)], base)).toEqual([]);
    expect(planLateNudges([yaron, dana], base + 2.3 * H)).toEqual([]); // already past 14:15
  });
  it('a meeting overlapping this one is not its "next"', () => {
    const overlap = ev('o', 'חפיפה', 1.5, 2.5);
    const plan = planLateNudges([yaron, overlap, dana], base);
    expect(plan.find((p) => p.event.id === 'yaron')!.next.id).toBe('dana');
  });

  it('the notification on the phone: "עדיין בפגישה עם ירון?", with the two buttons', async () => {
    const start = Date.now() + H;
    const y = { id: 'y', title: 'פגישה עם ירון', startsAt: new Date(start).toISOString(), endsAt: new Date(start + H).toISOString() };
    const d = { id: 'd', title: 'פגישה עם דנה', startsAt: new Date(start + 1.5 * H).toISOString(), endsAt: new Date(start + 2.5 * H).toISOString() };
    await notif.refreshLateNudges([y, d]);
    const n = fx.scheduled.find((s) => s.content.categoryIdentifier === 'running-late')!;
    expect(n.content.title).toBe('עדיין בפגישה עם ירון?');
    expect(n.content.body).toMatch(/^זה היה אמור להסתיים ב-\d\d:\d\d, וב-\d\d:\d\d מחכה לך פגישה עם דנה\. לשלוח הודעה שיש עיכוב קטן\?$/);
    expect(n.trigger.date.getTime()).toBe(start + H + 15 * 60_000);
    expect(n.content.data).toMatchObject({ kind: 'running-late', eventId: 'y', nextTitle: 'פגישה עם דנה' });
    expect(fx.categories.get('running-late')!.map((a) => a.buttonTitle)).toEqual(['לעדכן על עיכוב', 'סיימתי']);
    noRawKeys();

    // "סיימתי" pressed on the home screen: the meeting is ended, the nudge goes.
    await notif.refreshLateNudges([{ ...y, endedAt: new Date().toISOString() }, d]);
    expect(fx.scheduled.find((s) => s.content.categoryIdentifier === 'running-late')).toBeUndefined();
    expect(fx.cancelled).toContain(n.id);
  });
  it('refreshing with nothing changed does not schedule it twice', async () => {
    const start = Date.now() + 3 * H;
    const y = { id: 'y2', title: 'פגישה עם ירון', startsAt: new Date(start).toISOString(), endsAt: new Date(start + H).toISOString() };
    const d = { id: 'd2', title: 'פגישה עם דנה', startsAt: new Date(start + 1.5 * H).toISOString(), endsAt: new Date(start + 2 * H).toISOString() };
    await notif.refreshLateNudges([y, d]);
    await notif.refreshLateNudges([y, d]);
    expect(fx.scheduled.filter((s) => s.content.data?.eventId === 'y2')).toHaveLength(1);
  });
  it('a moved meeting moves its nudge', async () => {
    const start = Date.now() + 5 * H;
    const y = { id: 'y3', title: 'פגישה עם ירון', startsAt: new Date(start).toISOString(), endsAt: new Date(start + H).toISOString() };
    const d = { id: 'd3', title: 'פגישה עם דנה', startsAt: new Date(start + 1.5 * H).toISOString(), endsAt: new Date(start + 2 * H).toISOString() };
    await notif.refreshLateNudges([y, d]);
    const later = { ...y, endsAt: new Date(start + 1.1 * H).toISOString() };
    await notif.refreshLateNudges([later, d]);
    const mine = fx.scheduled.filter((s) => s.content.data?.eventId === 'y3');
    expect(mine).toHaveLength(1);
    expect(mine[0]!.trigger.date.getTime()).toBe(start + 1.1 * H + 15 * 60_000);
  });

  it('the message to the next meeting: neutral in gender, with a real time', () => {
    const msg = lateMessage({
      nowMs: Date.parse('2026-12-01T14:15:00+02:00'),
      nextStartsMs: Date.parse('2026-12-01T14:30:00+02:00'),
      language: 'he',
      clock: (ms) => new Date(ms).toISOString().slice(11, 16),
    });
    expect(msg).toBe('היי, הפגישה הקודמת שלי התארכה קצת. אגיע בערך ב-12:30, סליחה על העיכוב!');
    expect(msg).not.toMatch(/מאחרת|מאחר |מתעכבת/);
  });
});
