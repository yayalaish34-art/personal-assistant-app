// When to leave for the next placed meeting — the moment the "time to leave"
// Live Activity counts down to (leaveActivity.ts).
//
// Every time an event's leave reminder is worked out (notifications.ts), the
// moment is noted here; when the reminder is dropped, so is the moment. The
// Live Activity then only has to ask which moment is next. Pure, so the choice
// can be tested without a phone.

export type LeaveMoment = {
  eventId: string;
  title: string;
  /** Where it is, as typed. */
  place: string | null;
  /** Epoch ms: when to walk out of the door. */
  leaveAt: number;
  /** Epoch ms: when the meeting starts. */
  startsAt: number;
  /** The drive the leave moment was worked out from, when known. */
  travelMin: number | null;
};

/**
 * How long before leaving the countdown appears. Two hours: long enough to be
 * on the lock screen while getting ready, short enough not to sit there all
 * morning for an afternoon meeting.
 */
export const SHOW_BEFORE_MS = 2 * 60 * 60_000;

/** Once the meeting has started there is nothing left to count down to. */
export function isOver(m: LeaveMoment, now: number): boolean {
  return now >= m.startsAt;
}

/**
 * The moment the Live Activity should show now, or null for none: the earliest
 * leave among meetings not yet started whose countdown has begun. A leave
 * moment already passed still shows (as "time to go") until the meeting starts.
 */
export function nextLeaveMoment(moments: LeaveMoment[], now: number): LeaveMoment | null {
  let best: LeaveMoment | null = null;
  for (const m of moments) {
    if (isOver(m, now)) continue;
    if (m.leaveAt - now > SHOW_BEFORE_MS) continue;
    if (!best || m.leaveAt < best.leaveAt) best = m;
  }
  return best;
}

/** The moments still worth keeping: anything whose meeting has not started. */
export function pruneLeaveMoments(
  moments: Record<string, LeaveMoment>,
  now: number,
): Record<string, LeaveMoment> {
  const kept: Record<string, LeaveMoment> = {};
  for (const [id, m] of Object.entries(moments)) if (!isOver(m, now)) kept[id] = m;
  return kept;
}

/** Whether what the Live Activity shows has to change for this moment. */
export function sameMoment(a: LeaveMoment | null | undefined, b: LeaveMoment | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  return (
    a.eventId === b.eventId &&
    a.leaveAt === b.leaveAt &&
    a.startsAt === b.startsAt &&
    a.title === b.title &&
    (a.place ?? null) === (b.place ?? null) &&
    (a.travelMin ?? null) === (b.travelMin ?? null)
  );
}
