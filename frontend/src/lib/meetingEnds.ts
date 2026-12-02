// When a meeting ends — early or late — and how to say a meeting's name.
//
// No React Native imports: the backend's tests import this file directly.
//
// Ended early: the minutes that opened up are worth something only if they
// are spent, so the nudge names a task that fits them ("the calls you planned
// for Wednesday — now?"), not just a minute count.
//
// Running late: a meeting that should have ended at 14:00, still not marked
// done at 14:15, with the next one at 14:30 — the person waiting for that one
// should hear from you. The nudge offers the message.

/** Minutes past the planned end before "still in the meeting?" is asked. */
export const LATE_AFTER_MIN = 15;
/** Only when the next meeting is this close after the planned end: otherwise lateness costs nobody. */
export const LATE_NEXT_WITHIN_MIN = 60;
/** How far ahead late nudges are kept scheduled; refreshed on every change and launch. */
export const LATE_HORIZON_HOURS = 48;
/** Fewer freed minutes than this is a meeting running a touch short, not free time. */
export const FREED_MIN_MINUTES = 10;
/** Kept spare before the next meeting when choosing what fits. */
const FREED_MARGIN_MIN = 5;
/** A task with no length of its own is taken as this long (a call, a short reply). */
const DEFAULT_TASK_MIN = 15;

const HEBREW = /[֐-׿]/;

/**
 * A meeting's title as said inside a sentence, with "for/to" in front:
 * "פגישה עם אלירן" → "לפגישה שלך עם אלירן"; "רופא שיניים" → "לרופא שיניים";
 * "Sprint planning" → "ל-Sprint planning". In English: "for Meeting with Eliran".
 *
 * "הגיע הזמן להתארגן לפגישה שלך עם אלירן" is how a person says it; "הגיע הזמן
 * להתארגן: פגישה עם אלירן" is how a form says it.
 */
export function forMeeting(title: string, language: string): string {
  const name = title.trim().replace(/\s+/g, ' ');
  if (!name) return '';
  if (language !== 'he') return `for ${name}`;
  const personal = name.replace(/^(פגישה|שיחה|ארוחה|ארוחת ערב|ארוחת צהריים|ישיבה)\s+עם\s+/, (_m, kind: string) => `${kind} שלך עם `);
  return HEBREW.test(personal[0] ?? '') ? `ל${personal}` : `ל-${personal}`;
}

export interface EventLike {
  id: string;
  title: string;
  startsAt: string;
  endsAt: string;
  endedAt?: string | null;
  deletedAt?: string | null;
}

export interface TaskLike {
  id: string;
  title: string;
  isDone: boolean;
  deletedAt?: string | null;
  dueAt?: string | null;
  startAt?: string | null;
  durationMinutes?: number;
  priority?: string | null;
  dependsOn?: string[];
}

export interface FreedPick {
  task: TaskLike;
  minutes: number;
}

/**
 * Open tasks that fit the minutes until the next meeting, best first.
 *
 * Fits: its length (or a quarter of an hour, if it has none) is no more than
 * the window less five minutes. Best: overdue, then due soonest in the coming
 * week, high priority ahead of the rest. A task still waiting on another one
 * is not offered, nor one already done.
 */
export function pickFreedTasks(input: {
  nowMs: number;
  /** When the next thing starts; null when the rest of the day is open. */
  untilMs: number | null;
  tasks: TaskLike[];
  /** Upper bound on the window when nothing follows (minutes). */
  openWindowMin?: number;
}): { windowMin: number; picks: FreedPick[] } {
  const windowMin =
    input.untilMs === null
      ? input.openWindowMin ?? 60
      : Math.floor((input.untilMs - input.nowMs) / 60_000) - FREED_MARGIN_MIN;
  if (windowMin < FREED_MIN_MINUTES) return { windowMin: Math.max(0, windowMin), picks: [] };
  const done = new Set(input.tasks.filter((t) => t.isDone).map((t) => t.id));
  const weekAhead = input.nowMs + 7 * 24 * 3_600_000;
  const scored = input.tasks
    .filter((t) => !t.isDone && !t.deletedAt)
    .filter((t) => (t.dependsOn ?? []).every((d) => done.has(d)))
    .map((t) => {
      const minutes = t.durationMinutes && t.durationMinutes > 0 ? Math.round(t.durationMinutes) : DEFAULT_TASK_MIN;
      const due = t.dueAt ? Date.parse(t.dueAt) : Number.NaN;
      return { t, minutes, due };
    })
    .filter((x) => x.minutes <= windowMin)
    // A task far off, or undated, is still a candidate, behind the near ones.
    .map((x) => {
      const overdue = Number.isFinite(x.due) && x.due < input.nowMs;
      const soon = Number.isFinite(x.due) && x.due >= input.nowMs && x.due <= weekAhead;
      const high = x.t.priority === 'High';
      const rank =
        (overdue ? 0 : soon ? 1 : 2) * 1e15 + (high ? 0 : 1e14) + (Number.isFinite(x.due) ? Math.abs(x.due - input.nowMs) : 9e13);
      return { ...x, rank };
    })
    .sort((a, b) => a.rank - b.rank);
  return { windowMin, picks: scored.slice(0, 2).map((x) => ({ task: x.t, minutes: x.minutes })) };
}

/** The first meeting starting after `afterMs` that is not deleted or ended. */
export function nextEventAfter(events: EventLike[], afterMs: number, exceptId?: string): EventLike | null {
  return (
    events
      .filter((e) => !e.deletedAt && !e.endedAt && e.id !== exceptId && Date.parse(e.startsAt) > afterMs)
      .sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt))[0] ?? null
  );
}

export interface LateNudge {
  event: EventLike;
  next: EventLike;
  /** When to ask: the planned end plus a quarter of an hour. */
  atMs: number;
}

/**
 * The "still in the meeting? tell the next one you'll be late" nudges to keep
 * scheduled: one per meeting not yet over or ended, whose next meeting starts
 * within an hour of its planned end, asked a quarter of an hour after that end
 * — and only while that is still before the next one starts (after it, being
 * late is no longer news) and within the next two days.
 */
export function planLateNudges(events: EventLike[], nowMs: number): LateNudge[] {
  const out: LateNudge[] = [];
  for (const e of events) {
    if (e.deletedAt || e.endedAt) continue;
    const end = Date.parse(e.endsAt);
    const start = Date.parse(e.startsAt);
    if (!Number.isFinite(end) || !Number.isFinite(start) || end <= start) continue;
    const atMs = end + LATE_AFTER_MIN * 60_000;
    if (atMs <= nowMs || atMs > nowMs + LATE_HORIZON_HOURS * 3_600_000) continue;
    // The next meeting after this one ends (one that started during it is not "next").
    const next = nextEventAfter(events, end - 1, e.id);
    if (!next) continue;
    const nextStart = Date.parse(next.startsAt);
    if (nextStart - end > LATE_NEXT_WITHIN_MIN * 60_000) continue;
    if (atMs >= nextStart) continue;
    out.push({ event: e, next, atMs });
  }
  return out;
}

/**
 * The message for the person waiting at the next meeting. Neutral in gender,
 * with the time they can expect you: the later of their meeting's start and
 * now plus a quarter of an hour, rounded up to five minutes.
 */
export function lateMessage(input: { nowMs: number; nextStartsMs: number; language: string; clock: (ms: number) => string }): string {
  const eta = Math.max(input.nextStartsMs, input.nowMs + 15 * 60_000);
  const rounded = Math.ceil(eta / 300_000) * 300_000;
  const at = input.clock(rounded);
  return input.language === 'he'
    ? `היי, הפגישה הקודמת שלי התארכה קצת. אגיע בערך ב-${at}, סליחה על העיכוב!`
    : `Hi, my previous meeting is running over. I'll be there at about ${at}, sorry for the delay!`;
}
