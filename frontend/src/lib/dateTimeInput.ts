// Typing a date or a time instead of picking it.
//
// The form's fields store 'YYYY-MM-DD' and 'HH:MM'. What a person types is
// looser — "1430", "9", "14.30", "5.12", "05/12/2026" — so these turn whatever
// was typed into the stored shape, or say that it can't be. Pure, and free of
// React Native and the i18n module, so the backend's test runner imports it.

import { daysInMonth, dateStr, parseDateStr, parseTimeStr, timeStr, todayStr } from './datePicker';

/** Arabic-Indic and Persian digits, and the full-width ones, as plain 0-9. */
function plainDigits(s: string): string {
  return s
    .replace(/[٠-٩]/g, (c) => String(c.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 0x06f0))
    .replace(/[０-９]/g, (c) => String(c.charCodeAt(0) - 0xff10));
}

/** Drops the invisible direction marks a right-to-left keyboard adds. */
function clean(s: string): string {
  return plainDigits(s).replace(/[‎‏‪-‮⁦-⁩]/g, '').trim();
}

/**
 * A typed time → 'HH:MM', or null if it isn't one.
 *
 * Accepts "14:30", "14.30", "14,30", "1430", "930" (09:30), "9" and "14"
 * (the hour on the dot), and a 12-hour clock with am/pm — "2:30pm", "2pm",
 * "12am". A blank is null too: the caller decides what an empty field means.
 */
export function parseTimeInput(text: string): string | null {
  const s = clean(text).toLowerCase();
  if (!s) return null;

  let meridiem: 'am' | 'pm' | null = null;
  let body = s;
  const mm = /^(.*?)\s*(a|p)\.?m?\.?$/.exec(s);
  if (mm && mm[1]) {
    meridiem = mm[2] === 'a' ? 'am' : 'pm';
    body = mm[1];
  }

  let h: number;
  let m: number;
  const sep = /^(\d{1,2})[:.,\s](\d{1,2})$/.exec(body);
  if (sep) {
    h = Number(sep[1]);
    // "9:5" is a half-typed 9:05 or 9:50 — not a time yet.
    if (sep[2].length < 2) return null;
    m = Number(sep[2]);
  } else if (/^\d{1,2}$/.test(body)) {
    h = Number(body);
    m = 0;
  } else if (/^\d{3,4}$/.test(body)) {
    h = Number(body.slice(0, body.length - 2));
    m = Number(body.slice(-2));
  } else {
    return null;
  }

  if (meridiem) {
    if (h < 1 || h > 12) return null;
    if (meridiem === 'am') h = h === 12 ? 0 : h;
    else h = h === 12 ? 12 : h + 12;
  }
  if (h > 23 || m > 59) return null;
  return timeStr(h, m);
}

/** Which way round a two-part date is typed. */
export type DateOrder = 'dmy' | 'mdy';

/** Day-first almost everywhere, including Hebrew; month-first for US English. */
export function dateOrderFor(tag: string): DateOrder {
  return /^en-US$/i.test(tag) ? 'mdy' : 'dmy';
}

export type DateInputOptions = {
  /** Local today as YYYY-MM-DD; defaults to the real one. */
  today?: string;
  order?: DateOrder;
};

/**
 * A typed date → 'YYYY-MM-DD', or null if it isn't a real one.
 *
 * Accepts "5.12", "5/12", "05/12/2026", "5-12-26", "2026-12-05", and digits
 * alone — "0512", "051226", "05122026" — in the order of `order` (day first by
 * default). With no year it is this year, or next if that day has already gone:
 * typing "1.1" in December means January. Two-digit years are 20xx. A day that
 * is not on the calendar (31.2) is null.
 */
export function parseDateInput(text: string, opts: DateInputOptions = {}): string | null {
  const s = clean(text);
  if (!s) return null;
  const today = opts.today ?? todayStr();
  const order = opts.order ?? 'dmy';
  const now = parseDateStr(today);
  if (!now) return null;

  // Year first: the ISO shape, which is also how the field stores it.
  const iso = /^(\d{4})[-./](\d{1,2})[-./](\d{1,2})$/.exec(s);
  if (iso) return build(Number(iso[1]), Number(iso[2]), Number(iso[3]));

  let a: number;
  let b: number;
  let yearText: string | undefined;
  const sep = /^(\d{1,2})[-./\s,](\d{1,2})(?:[-./\s,](\d{2}|\d{4}))?$/.exec(s);
  if (sep) {
    a = Number(sep[1]);
    b = Number(sep[2]);
    yearText = sep[3];
  } else if (/^\d{4}$/.test(s)) {
    a = Number(s.slice(0, 2));
    b = Number(s.slice(2));
  } else if (/^\d{6}$/.test(s)) {
    a = Number(s.slice(0, 2));
    b = Number(s.slice(2, 4));
    yearText = s.slice(4);
  } else if (/^\d{8}$/.test(s)) {
    a = Number(s.slice(0, 2));
    b = Number(s.slice(2, 4));
    yearText = s.slice(4);
  } else {
    return null;
  }

  const day = order === 'dmy' ? a : b;
  const month = order === 'dmy' ? b : a;

  if (yearText) {
    const y = Number(yearText);
    return build(yearText.length === 2 ? 2000 + y : y, month, day);
  }
  const thisYear = build(now.y, month, day);
  if (!thisYear) return null;
  if (thisYear >= today) return thisYear;
  // Gone already this year: the next one — unless that is not a date (29.2).
  return build(now.y + 1, month, day) ?? thisYear;
}

function build(y: number, month: number, d: number): string | null {
  if (!Number.isInteger(y) || y < 1970 || y > 2100) return null;
  if (month < 1 || month > 12 || d < 1 || d > daysInMonth(y, month - 1)) return null;
  return dateStr(y, month - 1, d);
}

/**
 * A stored date as it is shown to be edited: "05/12/2026" (day first) or
 * "12/05/2026". The typed form of the thing the parser reads back.
 */
export function dateInputText(value: string, order: DateOrder = 'dmy'): string {
  const p = parseDateStr(value);
  if (!p) return '';
  const dd = String(p.d).padStart(2, '0');
  const mm = String(p.m).padStart(2, '0');
  return order === 'dmy' ? `${dd}/${mm}/${p.y}` : `${mm}/${dd}/${p.y}`;
}

/** A stored time as it is shown to be edited: "14:30". */
export function timeInputText(value: string): string {
  const p = parseTimeStr(value);
  return p ? timeStr(p.h, p.m) : '';
}

/**
 * What to do with a field's text once the person is done with it.
 * - `empty`: nothing typed.
 * - `ok`: a valid value, already in its stored shape.
 * - `invalid`: typed, but not a date or time.
 */
export type Committed = { kind: 'empty' } | { kind: 'ok'; value: string } | { kind: 'invalid' };

export function commitInput(
  mode: 'date' | 'time',
  text: string,
  opts: DateInputOptions = {},
): Committed {
  if (!clean(text)) return { kind: 'empty' };
  const value = mode === 'time' ? parseTimeInput(text) : parseDateInput(text, opts);
  return value ? { kind: 'ok', value } : { kind: 'invalid' };
}
