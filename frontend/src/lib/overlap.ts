// What already sits in the time a manually saved event would take.
//
// Pure on purpose — no React Native imports — so the backend's vitest suite can
// import it directly, the same way it imports the other client helpers. The
// shapes below are the few fields read off the wire Event and Task types, so
// both the screen and the tests can pass those rows straight in.

export type OverlapEvent = { id: string; title: string; startsAt: string; endsAt: string };
export type OverlapTask = { id: string; title: string; dueAt: string | null; isDone?: boolean };

/**
 * A task due at 00:00 or 23:59 local time carries a date, not a moment: that is
 * how a date-only due is stored. It does not take up any time on the day, so it
 * can never clash with an event.
 */
function isDateOnly(due: Date): boolean {
  const h = due.getHours();
  const m = due.getMinutes();
  return (h === 0 && m === 0) || (h === 23 && m === 59);
}

/** One thing found in the way: enough to name it and to open it. */
export type OverlapHit = { id: string; kind: 'event' | 'task'; title: string };

/**
 * What falls inside [startIso, endIso), as ids and kinds as well as titles — the
 * form uses the id to offer opening the one event that is in the way.
 *
 * The interval is half-open, so an event that ends exactly when the new one
 * starts (or starts exactly when it ends) is back-to-back, not a clash.
 * `ignoreId` is the event being edited: it would otherwise clash with itself.
 * A task counts only if it has a real time inside the window and is not done
 * yet — a finished task no longer needs that time.
 */
export function findOverlapHits(
  startIso: string,
  endIso: string,
  events: OverlapEvent[],
  ignoreId?: string | null,
  tasks: OverlapTask[] = [],
): OverlapHit[] {
  const start = new Date(startIso).getTime();
  const end = new Date(endIso).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return [];

  const hits: OverlapHit[] = [];
  for (const e of events) {
    if (ignoreId && e.id === ignoreId) continue;
    const s = new Date(e.startsAt).getTime();
    const f = new Date(e.endsAt).getTime();
    if (!Number.isFinite(s) || !Number.isFinite(f)) continue;
    if (s < end && f > start) hits.push({ id: e.id, kind: 'event', title: e.title });
  }
  for (const t of tasks) {
    if (ignoreId && t.id === ignoreId) continue;
    if (t.isDone || !t.dueAt) continue;
    const due = new Date(t.dueAt);
    const d = due.getTime();
    if (!Number.isFinite(d) || isDateOnly(due)) continue;
    if (d >= start && d < end) hits.push({ id: t.id, kind: 'task', title: t.title });
  }
  return hits;
}

/** The same check, as just the titles. */
export function findOverlap(
  startIso: string,
  endIso: string,
  events: OverlapEvent[],
  ignoreId?: string | null,
  tasks: OverlapTask[] = [],
): string[] {
  return findOverlapHits(startIso, endIso, events, ignoreId, tasks).map((h) => h.title);
}
