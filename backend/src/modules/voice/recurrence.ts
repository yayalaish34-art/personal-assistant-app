/**
 * The dates of a repeating event, worked out in the user's own time zone.
 *
 * `plan_recurring_goal` used to book two weeks of a weekly plan and had no
 * monthly shape at all: "rent on the 10th" came out as one event, or twelve
 * starting in January. A series is now planned from today up to a horizon —
 * 12 weeks for a weekly one, 12 months for a monthly one — and the device
 * keeps topping it up from there (frontend/src/lib/series.ts, which works the
 * same way on the phone's clock).
 *
 * All the arithmetic is on plain calendar days ("YYYY-MM-DD") so a daylight
 * saving change can never move a date; only turning a day + clock time into an
 * instant goes through the zone.
 */
import { fromLocal, today } from './availability.js';

export const WEEKLY_HORIZON_WEEKS = 12;
export const MONTHLY_HORIZON_MONTHS = 12;

const pad = (n: number) => String(n).padStart(2, '0');

function parts(day: string): [number, number, number] {
  const [y, m, d] = day.split('-').map(Number);
  return [y!, m!, d!];
}

/** `day` moved by `n` days. */
export function addDays(day: string, n: number): string {
  const [y, m, d] = parts(day);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

/** 0 = Sunday … 6 = Saturday. */
export function weekdayOf(day: string): number {
  const [y, m, d] = parts(day);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** The day of a month a monthly series lands on: the 31st of April is the 30th. */
export function clampMonthDay(year: number, month0: number, want: number): number {
  const last = new Date(Date.UTC(year, month0 + 1, 0)).getUTCDate();
  return Math.min(Math.max(1, want), last);
}

/** `day` moved by `n` months, keeping the day of the month where the month has it. */
export function addMonths(day: string, n: number): string {
  const [y, m, d] = parts(day);
  const total = m - 1 + n;
  const year = y + Math.floor(total / 12);
  const month0 = ((total % 12) + 12) % 12;
  return `${year}-${pad(month0 + 1)}-${pad(clampMonthDay(year, month0, d))}`;
}

/** The instant `day` + `hour:minute` is in `zone`. */
export function instantOf(day: string, hour: number, minute: number, zone: string): number {
  const [y, m, d] = parts(day);
  return fromLocal(y, m, d, hour, minute, zone);
}

export interface SeriesPlanInput {
  zone: string;
  nowMs: number;
  hour: number;
  minute: number;
  /** Weekly: 0 = Sunday … 6 = Saturday. */
  weekdays?: number[];
  /** Monthly: 1–31. */
  monthDay?: number;
  /** Nothing before this day. */
  startDay?: string;
  /** Nothing after this day. */
  untilDay?: string;
  /** Weekly only: stop after this many weeks from today (what is made at once). */
  capWeeks?: number;
}

export interface PlannedOccurrence {
  /** Local YYYY-MM-DD. */
  day: string;
  startMs: number;
}

/**
 * Every occurrence from now to the horizon. A day whose time has already
 * gone by today is not one: "every 10th" said on the 10th at noon, for 09:00,
 * starts next month. Monthly: the day is this month's if it is still ahead,
 * else next month's — never a month that is already over.
 */
export function planSeries(input: SeriesPlanInput): PlannedOccurrence[] {
  const { zone, nowMs, hour, minute } = input;
  const todayDay = today(zone, nowMs);
  const from = input.startDay && input.startDay > todayDay ? input.startDay : todayDay;
  const out: PlannedOccurrence[] = [];
  const keep = (day: string) => {
    const startMs = instantOf(day, hour, minute, zone);
    // A time that has already passed today is not an occurrence.
    if (startMs > nowMs) out.push({ day, startMs });
  };

  if (input.monthDay !== undefined) {
    const horizon = addMonths(todayDay, MONTHLY_HORIZON_MONTHS);
    const end = input.untilDay && input.untilDay < horizon ? input.untilDay : horizon;
    const [fy, fm] = parts(from);
    let year = fy;
    let month0 = fm - 1;
    for (let guard = 0; guard < 40; guard++) {
      const day = `${year}-${pad(month0 + 1)}-${pad(clampMonthDay(year, month0, input.monthDay))}`;
      if (day > end) break;
      if (day >= from) keep(day);
      month0 += 1;
      if (month0 > 11) {
        month0 = 0;
        year += 1;
      }
    }
    return out;
  }

  const wanted = new Set(input.weekdays ?? []);
  if (wanted.size === 0) return out;
  const weeks = input.capWeeks && input.capWeeks > 0 ? Math.min(input.capWeeks, WEEKLY_HORIZON_WEEKS) : WEEKLY_HORIZON_WEEKS;
  // Counted from today, not from a later start date: "for the next 4 weeks"
  // and "starting Nov 2" do not move each other.
  const horizon = addDays(todayDay, weeks * 7);
  const end = input.untilDay && input.untilDay < horizon ? input.untilDay : horizon;
  for (let day = from, guard = 0; day <= end && guard < 400; day = addDays(day, 1), guard++) {
    if (wanted.has(weekdayOf(day))) keep(day);
  }
  return out;
}
