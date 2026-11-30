// What a hand-made event or task starts out as.
//
// Pure on purpose — no React Native imports — so the backend's vitest suite can
// import it directly.

export type NewEntryDefaults = {
  /** Local YYYY-MM-DD. */
  date: string;
  /** Local HH:MM the entry starts (an event) or is due (a task). */
  time: string;
  /** Local HH:MM an event ends: an hour after it starts, never past midnight. */
  endTime: string;
};

const pad = (n: number) => String(n).padStart(2, '0');
const dateStr = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The date and times a new entry opens with.
 *
 * `day` is the day the person was looking at (the calendar's chosen day); with
 * none, it is today. On today the start is the next round hour — 14:20 gives
 * 15:00, and 23:20 gives 00:00 tomorrow, the next round hour literally. On any
 * other day there is no "now" to round up from, so it opens at 09:00.
 */
export function newEntryDefaults(now: Date, day?: string | null): NewEntryDefaults {
  const today = dateStr(now);
  const chosen = day && DAY.test(day) ? day : today;
  if (chosen !== today) return { date: chosen, time: '09:00', endTime: '10:00' };

  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours() + 1, 0, 0, 0);
  const time = `${pad(next.getHours())}:00`;
  // An event that starts at 23:00 ends at 23:59, not at 00:00 — which would be
  // before its own start.
  const endTime = next.getHours() === 23 ? '23:59' : `${pad(next.getHours() + 1)}:00`;
  return { date: dateStr(next), time, endTime };
}
