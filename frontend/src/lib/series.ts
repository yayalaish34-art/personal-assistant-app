// Repeating events: the dates a series falls on, topping one up, and what
// editing or deleting one occurrence means for the rest.
//
// An occurrence is a real event row (so the calendar, reminders, agenda and
// everything else that reads events keep working untouched). What makes a row
// part of a series is `seriesId` + a copy of its `recurrence`. The series
// itself — the thing that knows how far ahead rows have been made — is a
// `SeriesDef`, kept under its own storage key (see api.ts), so deleting one
// occurrence never makes the top-up put it back.
//
// All of it is plain functions over strings and Dates in the device's own
// time zone: no React Native imports, so the backend's tests run this file.

import type { AlertLevel } from './alertLevel';
import type { ExtraReminder } from './prep';

/** How a series repeats. `time` and `durationMinutes` are shared by every occurrence. */
export interface Recurrence {
  freq: 'weekly' | 'monthly';
  /** Weekly: 0 = Sunday … 6 = Saturday. */
  byWeekday?: number[];
  /** Monthly: 1–31. A short month has its last day instead. */
  byMonthDay?: number;
  /** Local "HH:MM". */
  time: string;
  durationMinutes: number;
  /** Local YYYY-MM-DD, inclusive. Absent: it goes on. */
  until?: string;
}

/** A series as the device keeps it. */
export interface SeriesDef {
  id: string;
  title: string;
  note: string | null;
  location: string | null;
  reminderMinutesBefore: number | null;
  /** How hard its reminders ring (alertLevel.ts). Absent is normal. */
  alertLevel?: AlertLevel;
  recurrence: Recurrence;
  /** Local YYYY-MM-DD: occurrences exist for every date up to this one. */
  generatedThrough: string;
}

/** The part of an event row a series needs to know about. */
export interface SeriesRow {
  id: string;
  title?: string;
  note?: string | null;
  location?: string | null;
  reminderMinutesBefore?: number | null;
  alertLevel?: AlertLevel;
  startsAt: string;
  endsAt: string;
  seriesId?: string;
  recurrence?: Recurrence;
  deletedAt?: string | null;
}

/** Weekly series are made 12 weeks ahead, monthly ones 12 months. */
export const WEEKLY_HORIZON_WEEKS = 12;
export const MONTHLY_HORIZON_MONTHS = 12;
/** A series whose last occurrence is nearer than this gets topped up. */
export const TOP_UP_WITHIN_DAYS = 28;

const p2 = (n: number) => String(n).padStart(2, '0');

/** Local YYYY-MM-DD of a Date. */
export const dayKey = (d: Date): string => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;

/** Local midday of a YYYY-MM-DD (midday so a DST shift can never change the date). */
export function parseDay(day: string): Date {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1, 12, 0, 0, 0);
}

export function addDays(day: string, n: number): string {
  const d = parseDay(day);
  d.setDate(d.getDate() + n);
  return dayKey(d);
}

/** Whole days from `a` to `b` (negative when b is earlier). */
export function daysBetween(a: string, b: string): number {
  return Math.round((parseDay(b).getTime() - parseDay(a).getTime()) / 86_400_000);
}

/** The day of a month a monthly series lands on: day 31 in April is the 30th. */
export function monthlyDay(year: number, month0: number, day: number): number {
  const last = new Date(year, month0 + 1, 0).getDate();
  return Math.min(Math.max(1, Math.round(day)), last);
}

/** `day` moved `n` months on, clamping the day of the month (31 Jan + 1 → 28/29 Feb). */
export function addMonths(day: string, n: number): string {
  const d = parseDay(day);
  const month = d.getMonth() + n;
  const y = d.getFullYear() + Math.floor(month / 12);
  const m = ((month % 12) + 12) % 12;
  return `${y}-${p2(m + 1)}-${p2(monthlyDay(y, m, d.getDate()))}`;
}

/** The instant a day + "HH:MM" is, on this device's clock. */
export function startOf(day: string, time: string): Date {
  const [y, m, d] = day.split('-').map(Number);
  const [hh, mm] = time.split(':').map(Number);
  return new Date(y, (m || 1) - 1, d || 1, hh || 0, mm || 0, 0, 0);
}

/** Local "HH:MM" of an ISO instant. */
export function clockOf(iso: string): string {
  const d = new Date(iso);
  return `${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

/** The dates (YYYY-MM-DD) a series falls on within [from, through], honouring `until`. */
export function occurrenceDays(rec: Recurrence, from: string, through: string): string[] {
  const last = rec.until && rec.until < through ? rec.until : through;
  if (from > last) return [];
  const out: string[] = [];
  if (rec.freq === 'weekly') {
    const days = new Set((rec.byWeekday ?? []).filter((n) => n >= 0 && n <= 6));
    if (days.size === 0) return [];
    for (let day = from, guard = 0; day <= last && guard < 1500; day = addDays(day, 1), guard++) {
      if (days.has(parseDay(day).getDay())) out.push(day);
    }
    return out;
  }
  const want = rec.byMonthDay ?? 0;
  if (want < 1 || want > 31) return [];
  const a = parseDay(from);
  const b = parseDay(last);
  let y = a.getFullYear();
  let m = a.getMonth();
  for (let guard = 0; guard < 400 && (y < b.getFullYear() || (y === b.getFullYear() && m <= b.getMonth())); guard++) {
    const key = `${y}-${p2(m + 1)}-${p2(monthlyDay(y, m, want))}`;
    if (key >= from && key <= last) out.push(key);
    m += 1;
    if (m > 11) {
      m = 0;
      y += 1;
    }
  }
  return out;
}

/** How far ahead a series is kept, counted from `today`. */
export function horizonEnd(rec: Recurrence, today: string): string {
  const end =
    rec.freq === 'weekly' ? addDays(today, WEEKLY_HORIZON_WEEKS * 7) : addMonths(today, MONTHLY_HORIZON_MONTHS);
  return rec.until && rec.until < end ? rec.until : end;
}

/** One occurrence ready to be written as an event row. */
export interface Occurrence {
  seriesId: string;
  day: string;
  startsAt: string;
  endsAt: string;
}

export function occurrenceOn(seriesId: string, rec: Recurrence, day: string): Occurrence {
  const start = startOf(day, rec.time);
  return {
    seriesId,
    day,
    startsAt: start.toISOString(),
    endsAt: new Date(start.getTime() + rec.durationMinutes * 60_000).toISOString(),
  };
}

/**
 * The series the rows say exist but the store has lost track of — made from
 * the newest row each one has, so a lost series store costs nothing.
 */
export function deriveMissingDefs(defs: SeriesDef[], rows: SeriesRow[]): SeriesDef[] {
  const known = new Set(defs.map((d) => d.id));
  const newest = new Map<string, SeriesRow>();
  for (const r of rows) {
    if (!r.seriesId || !r.recurrence || r.deletedAt || known.has(r.seriesId)) continue;
    const have = newest.get(r.seriesId);
    if (!have || r.startsAt > have.startsAt) newest.set(r.seriesId, r);
  }
  return [...newest.entries()].map(([id, r]) => ({
    id,
    title: r.title ?? '',
    note: r.note ?? null,
    location: r.location ?? null,
    reminderMinutesBefore: r.reminderMinutesBefore ?? null,
    ...(r.alertLevel && r.alertLevel !== 'normal' ? { alertLevel: r.alertLevel } : {}),
    recurrence: r.recurrence!,
    generatedThrough: dayKey(new Date(r.startsAt)),
  }));
}

/**
 * Which occurrences to add now. Idempotent: a date the series already has a
 * row on is never planned again, and running it twice in a row plans nothing
 * the second time. Only dates after what was generated before are considered,
 * so an occurrence the user deleted stays deleted.
 */
export function planTopUp(
  defsIn: SeriesDef[],
  rows: SeriesRow[],
  today: string,
): { create: Array<Occurrence & { def: SeriesDef }>; defs: SeriesDef[] } {
  const defs = [...defsIn, ...deriveMissingDefs(defsIn, rows)];
  const create: Array<Occurrence & { def: SeriesDef }> = [];
  const next: SeriesDef[] = [];

  for (const def of defs) {
    const rec = def.recurrence;
    const finished = rec.until !== undefined && def.generatedThrough >= rec.until;
    if (finished || daysBetween(today, def.generatedThrough) >= TOP_UP_WITHIN_DAYS) {
      next.push(def);
      continue;
    }
    const have = new Set(
      rows.filter((r) => r.seriesId === def.id && !r.deletedAt).map((r) => dayKey(new Date(r.startsAt))),
    );
    const from = addDays(def.generatedThrough, 1) > today ? addDays(def.generatedThrough, 1) : today;
    const to = horizonEnd(rec, today);
    for (const day of occurrenceDays(rec, from, to)) {
      if (have.has(day)) continue;
      create.push({ ...occurrenceOn(def.id, rec, day), def });
    }
    next.push(to > def.generatedThrough ? { ...def, generatedThrough: to } : def);
  }
  return { create, defs: next };
}

// ── Saying it in words ───────────────────────────────────────────────────────

type Words = (key: string, vars?: Record<string, string | number>) => string;

function ordinal(n: number): string {
  const rest = n % 100;
  if (rest >= 11 && rest <= 13) return `${n}th`;
  return `${n}${({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th'}`;
}

/** "Tue" for 2, in the language of `tag`. */
export function weekdayName(dow: number, tag: string): string {
  try {
    // 1 Jan 2023 was a Sunday.
    return new Intl.DateTimeFormat(tag, { weekday: 'short' }).format(new Date(2023, 0, 1 + dow, 12));
  } catch {
    return String(dow);
  }
}

/** "every Tue/Thu 19:00" or "every 10th of the month, 09:00". */
export function describeRecurrence(rec: Recurrence, t: Words, tag: string): string {
  if (rec.freq === 'weekly') {
    const days = [...new Set(rec.byWeekday ?? [])].sort((a, b) => a - b).map((d) => weekdayName(d, tag));
    return t('series.everyWeekly', { days: days.join('/'), time: rec.time });
  }
  const n = rec.byMonthDay ?? 1;
  return t('series.everyMonthly', { day: tag.toLowerCase().startsWith('en') ? ordinal(n) : n, time: rec.time });
}

// ── Editing and deleting one occurrence of a series ──────────────────────────

/** Which occurrences a change reaches. */
export type SeriesScope = 'one' | 'following' | 'all';

/** The rows of the anchor's series that `scope` reaches, oldest first. */
export function scopeRows<T extends SeriesRow>(rows: T[], anchor: SeriesRow, scope: SeriesScope): T[] {
  if (scope === 'one' || !anchor.seriesId) return rows.filter((r) => r.id === anchor.id);
  return rows
    .filter(
      (r) =>
        r.seriesId === anchor.seriesId &&
        !r.deletedAt &&
        (scope === 'all' || r.startsAt >= anchor.startsAt || r.id === anchor.id),
    )
    .sort((a, b) => a.startsAt.localeCompare(b.startsAt));
}

/** What the form can change on an event. */
export interface EventEdit {
  title?: string;
  note?: string | null;
  location?: string | null;
  startsAt?: string;
  endsAt?: string;
  reminderMinutesBefore?: number | null;
  /** How hard its reminders ring (alertLevel.ts). */
  alertLevel?: AlertLevel;
  /** Set by the assistant's reminders tool, not by the form. */
  extraReminders?: ExtraReminder[];
}

export interface RowUpdate {
  id: string;
  patch: EventEdit;
}

/**
 * The updates a form save makes to a series.
 *
 * Only what the person actually changed travels to the other occurrences: a
 * new title does not undo the one Thursday that was moved by hand, and moving
 * this one to 20:00 moves the others to 20:00 *on their own dates*. The
 * occurrence being edited takes the edit exactly as typed.
 */
export function planSeriesEdit(
  rows: SeriesRow[],
  before: SeriesRow,
  edit: EventEdit,
  scope: SeriesScope,
): { updates: RowUpdate[]; defPatch: Partial<SeriesDef> & { time?: string; durationMinutes?: number } } {
  const sameText = (a: unknown, b: unknown) => (a ?? null) === (b ?? null);
  const carried: EventEdit = {};
  if (edit.title !== undefined && edit.title !== before.title) carried.title = edit.title;
  if (edit.note !== undefined && !sameText(edit.note, before.note)) carried.note = edit.note;
  if (edit.location !== undefined && !sameText(edit.location, before.location)) carried.location = edit.location;
  if (edit.reminderMinutesBefore !== undefined && !sameText(edit.reminderMinutesBefore, before.reminderMinutesBefore)) {
    carried.reminderMinutesBefore = edit.reminderMinutesBefore;
  }
  // Absent and "normal" are the same level: opening the form and saving must
  // not count as a change to every occurrence.
  if (edit.alertLevel !== undefined && (edit.alertLevel ?? 'normal') !== (before.alertLevel ?? 'normal')) {
    carried.alertLevel = edit.alertLevel;
  }

  let newTime: string | undefined;
  let newDuration: number | undefined;
  if (edit.startsAt && edit.endsAt) {
    const oldDuration = Math.round((Date.parse(before.endsAt) - Date.parse(before.startsAt)) / 60_000);
    const duration = Math.round((Date.parse(edit.endsAt) - Date.parse(edit.startsAt)) / 60_000);
    if (clockOf(edit.startsAt) !== clockOf(before.startsAt)) newTime = clockOf(edit.startsAt);
    if (duration !== oldDuration && duration > 0) newDuration = duration;
  }

  const updates: RowUpdate[] = [];
  for (const row of scopeRows(rows, before, scope)) {
    const patch: EventEdit = { ...carried };
    if (row.id === before.id) {
      // This one: exactly what was typed.
      if (edit.startsAt) patch.startsAt = edit.startsAt;
      if (edit.endsAt) patch.endsAt = edit.endsAt;
    } else if (newTime !== undefined || newDuration !== undefined) {
      const day = dayKey(new Date(row.startsAt));
      const rowDuration = Math.round((Date.parse(row.endsAt) - Date.parse(row.startsAt)) / 60_000);
      const start = startOf(day, newTime ?? clockOf(row.startsAt));
      patch.startsAt = start.toISOString();
      patch.endsAt = new Date(start.getTime() + (newDuration ?? rowDuration) * 60_000).toISOString();
    }
    if (Object.keys(patch).length > 0) updates.push({ id: row.id, patch });
  }

  const defPatch: Partial<SeriesDef> & { time?: string; durationMinutes?: number } = { ...carried };
  if (newTime !== undefined) defPatch.time = newTime;
  if (newDuration !== undefined) defPatch.durationMinutes = newDuration;
  return { updates, defPatch };
}

/** The series after a form save: later top-ups follow what was changed. */
export function applyDefPatch(
  def: SeriesDef,
  defPatch: Partial<SeriesDef> & { time?: string; durationMinutes?: number },
): SeriesDef {
  const { time, durationMinutes, ...rest } = defPatch;
  return {
    ...def,
    ...rest,
    recurrence: {
      ...def.recurrence,
      ...(time !== undefined ? { time } : {}),
      ...(durationMinutes !== undefined ? { durationMinutes } : {}),
    },
  };
}

/**
 * What deleting an occurrence removes, and what becomes of the series.
 * "Only this" leaves the series alone; "this and following" ends it the day
 * before; "all" removes it (and when nothing before this one is left, the
 * same for "this and following").
 */
export function planSeriesDelete(
  rows: SeriesRow[],
  anchor: SeriesRow,
  scope: SeriesScope,
): { ids: string[]; series: 'keep' | 'drop' | { until: string } } {
  const hit = scopeRows(rows, anchor, scope);
  const ids = hit.map((r) => r.id);
  if (scope === 'one' || !anchor.seriesId) return { ids, series: 'keep' };
  if (scope === 'all') return { ids, series: 'drop' };
  const gone = new Set(ids);
  const earlier = rows.filter(
    (r) => r.seriesId === anchor.seriesId && !r.deletedAt && !gone.has(r.id) && r.startsAt < anchor.startsAt,
  );
  if (earlier.length === 0) return { ids, series: 'drop' };
  return { ids, series: { until: addDays(dayKey(new Date(anchor.startsAt)), -1) } };
}

/**
 * A voice change to one occurrence that the model said covers the whole
 * series: this occurrence and every later one (earlier ones are history).
 */
export const wholeSeriesScope = (flag: unknown): SeriesScope => (flag === true ? 'following' : 'one');

// ── Applying what the assistant prepared ─────────────────────────────────────

/** The recurrence the assistant sent with an event, if it is a usable one. */
export function readRecurrence(v: unknown): Recurrence | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const r = v as Record<string, unknown>;
  const time = typeof r.time === 'string' && /^\d{1,2}:\d{2}$/.test(r.time) ? r.time.padStart(5, '0') : null;
  const durationMinutes = typeof r.durationMinutes === 'number' && r.durationMinutes > 0 ? Math.round(r.durationMinutes) : 60;
  if (!time) return undefined;
  const until = typeof r.until === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.until) ? r.until : undefined;
  if (r.freq === 'weekly') {
    const days = Array.isArray(r.byWeekday)
      ? [...new Set((r.byWeekday as unknown[]).filter((n): n is number => Number.isInteger(n) && (n as number) >= 0 && (n as number) <= 6))]
      : [];
    if (days.length === 0) return undefined;
    return { freq: 'weekly', byWeekday: days, time, durationMinutes, ...(until ? { until } : {}) };
  }
  if (r.freq === 'monthly') {
    const day = r.byMonthDay;
    if (typeof day !== 'number' || !Number.isInteger(day) || day < 1 || day > 31) return undefined;
    return { freq: 'monthly', byMonthDay: day, time, durationMinutes, ...(until ? { until } : {}) };
  }
  return undefined;
}
