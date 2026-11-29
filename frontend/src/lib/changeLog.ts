// A short record of what became of every change the assistant prepared.
//
// Every change she makes waits on an approval card on THIS phone, so only the
// phone knows whether "I moved the meeting" was approved, cancelled or is still
// waiting. Asked "did you save it?" she used to answer from the sound of the
// conversation — or prepare the change a second time. The last 20 outcomes are
// kept here and sent with each request (`snapshot.recentChanges`); her
// `whats_done` tool reads them back.
//
// Pure, no React Native imports: the backend's tests import this file. The
// storage itself is in voice.ts.

export type ChangeOutcome = 'approved' | 'cancelled' | 'waiting';

export interface ChangeLogEntry {
  /** The approval row's key, so a waiting entry can be settled later. */
  key: string;
  /** The tool behind the row — create_event, delete_task… */
  tool: string;
  /** The card's own word for it ("New event"), already translated. */
  verb?: string;
  title: string;
  /** Day and time, amount… whatever the card showed under the title. */
  detail?: string;
  /** When it was prepared, then when it was settled. ISO-8601. */
  at: string;
  outcome: ChangeOutcome;
}

export const CHANGE_LOG_MAX = 20;

/** The row of the approval card, as far as the log needs to know it. */
export interface LoggableItem {
  key: string;
  action: { tool: string };
  verb: string;
  title: string;
  detail?: string;
}

/** Log entries for card rows. */
export function entriesFromItems(items: LoggableItem[], outcome: ChangeOutcome, at: string): ChangeLogEntry[] {
  return items.map((i) => ({
    key: i.key,
    tool: i.action.tool,
    ...(i.verb ? { verb: i.verb } : {}),
    title: i.title,
    ...(i.detail ? { detail: i.detail } : {}),
    at,
    outcome,
  }));
}

/** Newest first, one entry per key (a settled row replaces its waiting one), at most 20. */
export function addEntries(log: ChangeLogEntry[], entries: ChangeLogEntry[]): ChangeLogEntry[] {
  const keys = new Set(entries.map((e) => e.key));
  const rest = log.filter((e) => !keys.has(e.key));
  return [...entries.slice().reverse(), ...rest]
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, CHANGE_LOG_MAX);
}

/** Moves entries from waiting to approved or cancelled, stamping when. Unknown keys are ignored. */
export function settleEntries(
  log: ChangeLogEntry[],
  keys: string[],
  outcome: 'approved' | 'cancelled',
  at: string,
): ChangeLogEntry[] {
  const wanted = new Set(keys);
  return addEntries(
    [],
    log.map((e) => (wanted.has(e.key) ? { ...e, outcome, at } : e)),
  );
}

/**
 * What a restart leaves behind: a row that was waiting when the app closed can
 * no longer be approved (the card is gone), so it is not "waiting" any more —
 * it was never saved.
 */
export function dropWaiting(log: ChangeLogEntry[]): ChangeLogEntry[] {
  return log.map((e) => (e.outcome === 'waiting' ? { ...e, outcome: 'cancelled' as const } : e));
}

/** A stored value read back, or [] if it is not a log. Bad rows are dropped one by one. */
export function readLog(raw: unknown): ChangeLogEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: ChangeLogEntry[] = [];
  for (const r of raw) {
    if (!r || typeof r !== 'object') continue;
    const e = r as Record<string, unknown>;
    if (
      typeof e.key !== 'string' ||
      typeof e.tool !== 'string' ||
      typeof e.title !== 'string' ||
      typeof e.at !== 'string' ||
      (e.outcome !== 'approved' && e.outcome !== 'cancelled' && e.outcome !== 'waiting')
    ) {
      continue;
    }
    out.push({
      key: e.key,
      tool: e.tool,
      ...(typeof e.verb === 'string' ? { verb: e.verb } : {}),
      title: e.title,
      ...(typeof e.detail === 'string' ? { detail: e.detail } : {}),
      at: e.at,
      outcome: e.outcome,
    });
  }
  return out.slice(0, CHANGE_LOG_MAX);
}
