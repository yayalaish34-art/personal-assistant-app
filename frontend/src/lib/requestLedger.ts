// What she did during the user's current request, kept on the phone.
//
// For a long request ("book the dentist, add milk and eggs, remind me to call
// Dana, and move Thursday's meeting") the server cannot see the live audio and
// holds no state between tool calls. The phone has both: the transcript, and
// every tool call as it goes by. This is the ledger of the latter. When she
// calls `request_checklist`, the phone sends the ledger and the request's words
// along, and the server compares her list of parts with what really ran.
//
// A ledger belongs to ONE user turn — the count of things the user has said.
// When they speak again it starts empty. Pure, no React Native imports: the
// backend's tests import this file.

export interface LedgerCall {
  name: string;
  /** The entry the call was about: its title, name, description or person. */
  title?: string;
  /** False when the server refused the call. */
  ok: boolean;
}

export interface Ledger {
  /** Which user turn these calls belong to. */
  turn: number;
  calls: LedgerCall[];
}

/** More than a request could ever make; the oldest are dropped. */
const MAX_CALLS = 40;

export const emptyLedger = (): Ledger => ({ turn: -1, calls: [] });

/** How many times the user has spoken in this conversation. */
export function userTurnCount(history: { role: string }[]): number {
  return history.filter((m) => m.role === 'user').length;
}

/** The user's latest words, or ''. */
export function lastUserText(history: { role: string; content: string }[]): string {
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i]!.role === 'user') return history[i]!.content;
  }
  return '';
}

/** What a call was about, from its arguments. */
export function callTitle(args: Record<string, unknown>): string | undefined {
  for (const key of ['title', 'name', 'matchTitle', 'description', 'person']) {
    const v = args[key];
    if (typeof v === 'string' && v.trim()) return v.trim().slice(0, 120);
  }
  return undefined;
}

/** Whether the server's answer says the call was accepted (only an explicit `ok: false` is a refusal). */
export function resultOk(result: string): boolean {
  try {
    return (JSON.parse(result) as { ok?: unknown }).ok !== false;
  } catch {
    return true;
  }
}

/** The ledger with one more call. A new user turn starts a fresh one. */
export function recordCall(ledger: Ledger, turn: number, call: LedgerCall): Ledger {
  const calls = ledger.turn === turn ? ledger.calls : [];
  return { turn, calls: [...calls, call].slice(-MAX_CALLS) };
}

/** The calls of this turn, for sending. */
export function callsForTurn(ledger: Ledger, turn: number): LedgerCall[] {
  return ledger.turn === turn ? ledger.calls : [];
}
