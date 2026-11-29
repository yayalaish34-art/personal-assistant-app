// Pure date and time helpers behind the form's date and time picker.
//
// Kept free of React Native (and of the i18n module, which imports it) so the
// backend's test runner can import this file directly. Anything that depends
// on the language takes the BCP-47 tag as an argument instead of reading it.
//
// Everything here speaks the form's own strings — dates as local
// 'YYYY-MM-DD', times as 'HH:MM' — so the picker never changes what the form
// stores or what save() sends.

/** A local 'YYYY-MM-DD' → its parts, or null if it is not a real date. */
export function parseDateStr(s: string): { y: number; m: number; d: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.trim());
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (m < 1 || m > 12 || d < 1 || d > daysInMonth(y, m - 1)) return null;
  return { y, m, d };
}

/** Parts → local 'YYYY-MM-DD'. `month0` is 0-based, like Date's. */
export function dateStr(y: number, month0: number, d: number): string {
  return `${y}-${String(month0 + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** Days in a month, `month0` 0-based. Day 0 of the next month is this one's last. */
export function daysInMonth(y: number, month0: number): number {
  return new Date(y, month0 + 1, 0).getDate();
}

/** The month `delta` months away, wrapping the year. */
export function shiftMonth(y: number, month0: number, delta: number): { y: number; m: number } {
  const total = y * 12 + month0 + delta;
  return { y: Math.floor(total / 12), m: ((total % 12) + 12) % 12 };
}

/** A local 'YYYY-MM-DD' `n` days on (or back). Built from parts, so DST can't skip a day. */
export function addDays(s: string, n: number): string {
  const p = parseDateStr(s);
  if (!p) return s;
  const d = new Date(p.y, p.m - 1, p.d + n);
  return dateStr(d.getFullYear(), d.getMonth(), d.getDate());
}

/** Today as local 'YYYY-MM-DD'. */
export function todayStr(now = new Date()): string {
  return dateStr(now.getFullYear(), now.getMonth(), now.getDate());
}

/**
 * One month as calendar cells, weeks starting on Sunday: the leading blanks
 * before the 1st, every day as 'YYYY-MM-DD', and trailing blanks to finish the
 * last week. Always a whole number of weeks, so the grid can be cut into rows
 * of seven without checking.
 */
export function monthCells(y: number, month0: number): (string | null)[] {
  const lead = new Date(y, month0, 1).getDay(); // 0 = Sunday
  const count = daysInMonth(y, month0);
  const cells: (string | null)[] = Array.from({ length: lead }, () => null);
  for (let d = 1; d <= count; d++) cells.push(dateStr(y, month0, d));
  while (cells.length % 7) cells.push(null);
  return cells;
}

/** 'HH:MM' → hours and minutes, or null if it is not a time on a 24-hour clock. */
export function parseTimeStr(s: string): { h: number; m: number } | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h > 23 || m > 59) return null;
  return { h, m };
}

/** Hours and minutes → 'HH:MM'. */
export function timeStr(h: number, m: number): string {
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/** 0–23, for the hour column. */
export function hourOptions(): number[] {
  return Array.from({ length: 24 }, (_, h) => h);
}

/**
 * The minute column: every five minutes, plus `keep` when it falls between
 * them. A time saved as 09:07 — by the assistant, or typed before the picker
 * existed — must still show as chosen when the picker opens, and survive
 * Confirm untouched, rather than being silently rounded.
 */
export function minuteOptions(keep?: number | null): number[] {
  const steps = Array.from({ length: 12 }, (_, i) => i * 5);
  if (keep == null || !Number.isInteger(keep) || keep < 0 || keep > 59 || keep % 5 === 0) {
    return steps;
  }
  return [...steps, keep].sort((a, b) => a - b);
}

// ── Words ────────────────────────────────────────────────────────────────────
// Intl does the names, so each language gets its own month and weekday words
// and its own order ("Tue, Dec 1" / "יום ג׳, 1 בדצמבר"). Each falls back to
// the bare string if the engine's Intl can't handle the tag, rather than
// throwing in the middle of a render.

function format(tag: string, opts: Intl.DateTimeFormatOptions, d: Date, fallback: string): string {
  try {
    return new Intl.DateTimeFormat(tag, opts).format(d);
  } catch {
    return fallback;
  }
}

/**
 * A stored date the way the field shows it: weekday, day and month, and the
 * year only when it isn't this one — "Tue, Dec 1", "יום ג׳, 1 בדצמבר".
 */
export function formatDateLabel(s: string, tag: string, now = new Date()): string {
  const p = parseDateStr(s);
  if (!p) return s;
  const d = new Date(p.y, p.m - 1, p.d);
  const opts: Intl.DateTimeFormatOptions = { weekday: 'short', day: 'numeric', month: 'long' };
  if (p.y !== now.getFullYear()) opts.year = 'numeric';
  return format(tag, opts, d, s);
}

/** The calendar's heading: "December 2026", "דצמבר 2026". */
export function formatMonthTitle(y: number, month0: number, tag: string): string {
  return format(tag, { month: 'long', year: 'numeric' }, new Date(y, month0, 1), `${y}-${month0 + 1}`);
}

/** The seven column heads, Sunday first: "S M T…", "א׳ ב׳ ג׳…". */
export function weekdayHeads(tag: string): string[] {
  // 2026-11-29 is a Sunday; the six days after it fill the week.
  return Array.from({ length: 7 }, (_, i) =>
    format(tag, { weekday: 'narrow' }, new Date(2026, 10, 29 + i), 'SMTWTFS'[i]),
  );
}
