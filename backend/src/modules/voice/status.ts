import { z } from 'zod';

import type { VoiceTurnInput } from './agent.js';
import { today } from './availability.js';
import { spokenField } from './spoken.js';

// "What did you do?" / "Was it saved?" — answered from facts, not from memory.
//
// Everything the assistant prepares waits on an approval card on the phone, so
// only the phone knows what became of it. Asked "did you save the meeting?" the
// model used to answer from the sound of the conversation — and, worse, by
// preparing the meeting AGAIN. The phone now keeps a short log of every card
// row's outcome (approved, cancelled, or still waiting) and sends it with each
// request as `snapshot.recentChanges`; this tool reads it back, newest first.
//
// It is a read tool: it never changes anything and never pushes a card.

export type RecentChange = NonNullable<VoiceTurnInput['snapshot']['recentChanges']>[number];

export const STATUS_ARG_SCHEMAS = {
  whats_done: z.object({
    since: z.string().min(4).max(40).optional(),
  }),
} as const;

export const STATUS_TOOLS = [
  {
    type: 'function' as const,
    function: {
      name: 'whats_done',
      description:
        'Answer "what did you do?", "what did you change?", "was it saved?", "did you add it?" FROM THE RECORD, not from memory: the last changes you prepared on the user\'s screen and what became of each — approved (saved), cancelled (NOT saved) or still waiting for approval. Call it for any question about the status of earlier changes. It changes nothing and shows no card. NEVER prepare a new change to answer a status question. `since` is optional: an ISO time, or a YYYY-MM-DD day, to list only changes after it.',
      parameters: {
        type: 'object',
        properties: {
          since: {
            type: 'string',
            description: 'ISO-8601 time or YYYY-MM-DD day. Omit for the whole recent record.',
          },
        },
        required: [],
      },
    },
  },
];

export const STATUS_RULES = [
  '- STATUS QUESTIONS ("מה עשית", "מה שמרת", "האם זה נשמר", "did you add it", "what did you change"): call whats_done and answer from its list — what was saved, what was cancelled, what is still waiting for approval. A status question is NEVER answered by preparing new changes, and never from what you remember saying. If it is not in the list, say you have no record of it and offer to prepare it only if they ask.',
];

/** Plain words for what a tool does, for the model to read back. */
const WHAT: Record<string, string> = {
  create_event: 'added an event',
  update_event: 'changed an event',
  delete_event: 'deleted an event',
  set_event_reminders: 'set reminders on an event',
  create_project: 'created a project',
  create_task: 'added a task',
  update_task: 'changed a task',
  complete_task: 'marked a task done',
  delete_task: 'deleted a task',
  add_shopping_item: 'added to the shopping list',
  check_shopping_item: 'ticked off the shopping list',
  remove_shopping_item: 'removed from the shopping list',
  add_money_entry: 'recorded money',
  delete_money_entry: 'deleted a money entry',
  set_monthly_budget: 'set a monthly budget',
  mark_paid: 'marked a payment paid',
  add_debt: 'recorded a debt',
  settle_debt: 'settled a debt',
};

/** The instant `since` names, or null when it is absent or not a time. */
function sinceMs(since: string | undefined, zone: string): number | null {
  if (!since) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(since)) {
    // The start of that local day: the earliest instant whose local date matches.
    const [y, m, d] = since.split('-').map(Number);
    const guess = Date.UTC(y!, m! - 1, d!);
    for (let off = -14 * 3_600_000; off <= 14 * 3_600_000; off += 1_800_000) {
      const t = guess + off;
      if (today(zone, t) === since && today(zone, t - 1_800_000) !== since) return t;
    }
    return guess;
  }
  const t = Date.parse(since);
  return Number.isNaN(t) ? null : t;
}

const OUTCOME_WORDS: Record<RecentChange['outcome'], string> = {
  approved: 'SAVED (the user approved it)',
  cancelled: 'NOT SAVED (the user cancelled it or unticked it)',
  waiting: 'NOT SAVED YET — still waiting for the user to approve on screen',
};

export function answerWhatsDone(args: Record<string, unknown>, input: VoiceTurnInput): string {
  const parsed = STATUS_ARG_SCHEMAS.whats_done.parse(args);
  const zone = input.timezone;
  const nowMs = input.now.getTime();
  const log = input.snapshot.recentChanges ?? [];
  const from = sinceMs(parsed.since, zone);

  const rows = [...log]
    .filter((c) => from === null || Date.parse(c.at) >= from)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));

  if (rows.length === 0) {
    return JSON.stringify({
      ok: true,
      changes: [],
      note: log.length === 0
        ? 'This phone has no record of any change the assistant prepared.'
        : 'Nothing in the record after that time.',
      instruction:
        'Say plainly that you have no record of a change like that, and do NOT prepare anything to make up for it. Offer to do it only if the user asks.',
    });
  }

  const changes = rows.map((c) => {
    const at = Date.parse(c.at);
    const day = Number.isFinite(at) ? today(zone, at) : '';
    const dayWord =
      day === today(zone, nowMs) ? 'today' : day === today(zone, nowMs - 86_400_000) ? 'yesterday' : day;
    return {
      what: WHAT[c.tool] ?? c.tool,
      title: c.title,
      ...(c.detail ? { detail: c.detail } : {}),
      outcome: c.outcome,
      status: OUTCOME_WORDS[c.outcome],
      when: dayWord,
      ...(Number.isFinite(at) ? spokenField(input.language, zone, c.at) : {}),
      at: c.at,
    };
  });

  const saved = changes.filter((c) => c.outcome === 'approved').length;
  const cancelled = changes.filter((c) => c.outcome === 'cancelled').length;
  const waiting = changes.filter((c) => c.outcome === 'waiting').length;

  return JSON.stringify({
    ok: true,
    saved,
    cancelled,
    waiting,
    changes,
    instruction:
      'Answer ONLY from this list, in one or two short sentences: what was saved, then what was cancelled (not saved), then what is still waiting for approval on the screen. ' +
      'Name the entries by their title. Anything not in the list: say you have no record of it. ' +
      'This was a question, not a request — do NOT call any tool that changes something to answer it.',
  });
}
