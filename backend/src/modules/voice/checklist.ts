import { z } from 'zod';

import type { VoiceTurnInput } from './agent.js';

// Long, complicated requests: did every part get done?
//
// "Book the dentist for Tuesday, put milk and eggs on the list, remind me to
// call Dana, and move the Thursday meeting to Friday" is four things in one
// breath. Left to itself the model reliably does three and says "done" — the
// fourth simply evaporates, and nobody finds out until Thursday.
//
// How this works, and why it is built this way:
//
//  * The server is stateless and cannot hear the live audio. But the PHONE has
//    both halves: the transcript of what the user said (the same text the
//    approval-by-voice check reads) and a note of every tool the model called
//    since the user started speaking. The phone sends them with each tool call
//    (`request`, and `calls` on this tool).
//  * The model is told to split a long request into parts, do each, and then
//    call `request_checklist` listing every part with the tool that handled it.
//  * Code — not the model — compares that claim with the ledger of real calls.
//    A part claimed as handled by a tool that was never called is NOT done; a
//    part with no tool and no reason is NOT done. Whatever is not done comes
//    back as a list the model must say plainly.
//
// It is deliberately forgiving about wording (a part's text is matched to a
// call by shared words, falling back to "the tool was called at least as many
// times as parts claim it") because a false "you missed one" is cheap and a
// missed part is not — but it never invents a success.

/** One tool call the phone saw since the user began this request. */
export interface ToolCallRecord {
  name: string;
  /** The entry it was about — a title, an item, a description — if it had one. */
  title?: string;
  /** False when the server refused it (a clash, a bad id, a past time). */
  ok: boolean;
}

/**
 * The ledger entry for a call that just ran: what it was about (the first of
 * title / name / matchTitle / description / person in its arguments) and
 * whether the server accepted it (`ok` is false only when it said so). The
 * phone builds the same entry from the same fields.
 */
export function describeCall(name: string, argumentsJson: string, resultJson: string): ToolCallRecord {
  let title: string | undefined;
  try {
    const a = JSON.parse(argumentsJson || '{}') as Record<string, unknown>;
    for (const key of ['title', 'name', 'matchTitle', 'description', 'person']) {
      if (typeof a[key] === 'string' && (a[key] as string).trim()) {
        title = (a[key] as string).trim().slice(0, 120);
        break;
      }
    }
  } catch {
    /* no title */
  }
  let ok = true;
  try {
    ok = (JSON.parse(resultJson) as { ok?: unknown }).ok !== false;
  } catch {
    /* not JSON: assume it ran */
  }
  return { name, ...(title ? { title } : {}), ok };
}

/** A request is "long" past this many words, or with several sentences or lines. */
export const LONG_WORDS = 25;
export const LONG_SENTENCES = 3;

/** Words the user used, without the punctuation. */
function words(text: string): string[] {
  return text
    .toLocaleLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** How many sentences or lines the text has. */
function sentenceCount(text: string): number {
  return text
    .split(/[.!?\n;]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0).length;
}

/** True when the request is long enough that parts of it can get lost. */
export function isLongRequest(text: string | undefined | null): boolean {
  if (!text) return false;
  return words(text).length > LONG_WORDS || sentenceCount(text) >= LONG_SENTENCES;
}

/**
 * A rough count of the separate things asked for: sentences and lines, and
 * clauses joined by "and also / then / וגם / ואז / ואחר כך". Only a floor to
 * compare the model's own split against — it never decides anything alone.
 */
export function estimateParts(text: string): number {
  let n = 0;
  for (const sentence of text.split(/[.!?\n;]+/)) {
    const s = sentence.trim();
    if (!s) continue;
    n += 1;
    const joins = s.match(/\s(?:וגם|ואז|ואחר כך|ואחרי זה|ובנוסף|ובנוסף לכך|and then|and also|then|also)\s/gi);
    if (joins) n += joins.length;
  }
  return n;
}

// ─── The tool ───────────────────────────────────────────────────────────────

export const CHECKLIST_ARG_SCHEMAS = {
  request_checklist: z.object({
    parts: z
      .array(
        z.object({
          text: z.string().trim().min(1).max(240),
          handledBy: z.string().trim().max(60).optional(),
        }),
      )
      .min(1)
      .max(25),
  }),
} as const;

export const CHECKLIST_TOOLS = [
  {
    type: 'function' as const,
    function: {
      name: 'request_checklist',
      description:
        'Check a LONG or complicated request (more than about 25 words, several sentences, or several different things in one go) against what was really done. Call it AFTER you have handled every part, listing EVERY part the user asked for, each with `handledBy`: the name of the tool you called for it, "asked" if you are waiting for the user to answer a question about it, or "answered" if it was only a question you answered aloud. The app compares your list with the tools that actually ran and returns which parts are NOT done. Whatever it lists as not done, you tell the user plainly and then do it or ask about it. It changes nothing.',
      parameters: {
        type: 'object',
        properties: {
          parts: {
            type: 'array',
            minItems: 1,
            maxItems: 25,
            items: {
              type: 'object',
              properties: {
                text: {
                  type: 'string',
                  description: 'The part, in a few words, as the user asked for it — "milk and eggs on the list".',
                },
                handledBy: {
                  type: 'string',
                  description:
                    'The tool that handled it (create_event, add_shopping_item, …), or "asked" / "answered". Omit when you did nothing for it.',
                },
              },
              required: ['text'],
            },
          },
        },
        required: ['parts'],
      },
    },
  },
];

/** Prompt lines, spliced into the system prompt. */
export const CHECKLIST_RULES = [
  '- LONG OR COMPLICATED REQUESTS (more than about 25 words, several sentences, or several different things in one breath): split it into its parts in your head, handle EVERY part with its own tool call, and only then call request_checklist with all the parts and the tool that handled each ("asked" for a part you are waiting on, "answered" for a plain question). Say plainly anything it lists as not done ("עוד לא טיפלתי ב-…") and then do it or ask about it. Never say you did everything without calling it first. Never skip a part because another part was hard.',
];

const WORD_MIN = 3;
/** Tool names that merely look something up or show it: they answer a part, they change nothing. */
const ANSWER_KINDS = new Set(['asked', 'answered', 'answer', 'question']);

interface PartResult {
  text: string;
  status: 'done' | 'asked' | 'answered' | 'refused' | 'not_called' | 'no_action';
  handledBy?: string;
  note?: string;
}

/** Do two bits of text share a real word? */
function shareWord(a: string, b: string): boolean {
  const bw = new Set(words(b).filter((w) => w.length >= WORD_MIN));
  return words(a).some((w) => w.length >= WORD_MIN && bw.has(w));
}

export function answerRequestChecklist(args: Record<string, unknown>, input: VoiceTurnInput): string {
  const parsed = CHECKLIST_ARG_SCHEMAS.request_checklist.parse(args);
  const request = (input.request ?? input.text ?? '').trim();
  const calls = input.calls ?? [];
  const long = isLongRequest(request);

  // How many calls of each tool are still unclaimed by an earlier part.
  const unclaimed = new Map<string, ToolCallRecord[]>();
  for (const c of calls) {
    const list = unclaimed.get(c.name) ?? [];
    list.push(c);
    unclaimed.set(c.name, list);
  }

  const results: PartResult[] = parsed.parts.map((part) => {
    const by = part.handledBy?.trim().toLowerCase();
    if (!by) {
      return {
        text: part.text,
        status: 'no_action' as const,
        note: 'No tool was called for this and it was not marked asked or answered.',
      };
    }
    if (ANSWER_KINDS.has(by)) {
      return { text: part.text, status: by === 'asked' ? ('asked' as const) : ('answered' as const), handledBy: by };
    }
    const pool = unclaimed.get(by) ?? [];
    if (pool.length === 0) {
      return {
        text: part.text,
        status: 'not_called' as const,
        handledBy: by,
        note: `${by} was not called for this request (or not as many times as parts you listed for it).`,
      };
    }
    // The call about the same thing, when its words are known; otherwise the
    // first one that has not been claimed yet.
    const at = pool.findIndex((c) => c.title && shareWord(part.text, c.title));
    const [call] = pool.splice(at === -1 ? 0 : at, 1);
    if (call && !call.ok) {
      return {
        text: part.text,
        status: 'refused' as const,
        handledBy: by,
        note: 'The tool was called but refused it (a clash, a past time or a bad id) — it did not happen.',
      };
    }
    return { text: part.text, status: 'done' as const, handledBy: by };
  });

  const notDone = results.filter((r) => ['no_action', 'not_called', 'refused'].includes(r.status));
  const waiting = results.filter((r) => r.status === 'asked');
  const guess = request ? estimateParts(request) : 0;
  const maybeShort = request !== '' && long && guess > results.length;

  const instruction = [
    notDone.length === 0
      ? waiting.length === 0
        ? 'Every part is accounted for. Say so in one short sentence — what you did, in a few words.'
        : 'Everything else is accounted for. Say what you did in one short sentence, then ask the question that is still open.'
      : `These parts are NOT done: ${notDone.map((r) => `"${r.text}"`).join('; ')}. Tell the user plainly which ones, right now ("עוד לא טיפלתי ב-…"), and then do them with the right tool in this same reply or ask the one question that is missing. Do not say everything is done.`,
    maybeShort
      ? `The request sounds like about ${guess} separate things and you listed ${results.length}. Read it again and add anything you skipped before you finish.`
      : '',
    'Changes you prepared are on the approval card and are not saved until the user approves; never call them "done".',
  ]
    .filter(Boolean)
    .join(' ');

  return JSON.stringify({
    ok: true,
    requestWasLong: long,
    ...(request ? {} : { note: 'The app did not send the request text, so only your own list could be checked.' }),
    total: results.length,
    done: results.filter((r) => r.status === 'done' || r.status === 'answered').length,
    waitingOnUser: waiting.map((r) => r.text),
    notDone: notDone.map((r) => ({ part: r.text, why: r.note })),
    parts: results,
    instruction,
  });
}
