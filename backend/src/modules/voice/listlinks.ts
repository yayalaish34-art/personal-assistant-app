import type { Snapshot, VoiceAction } from './agent.js';

// Lists, events and the links between them.
//
// Two separate guards live here, both about not confusing one kind of entry
// with another:
//
//  1. GROCERIES FOR A CANCELLED EVENT. "Hosting twelve on Friday" makes an event
//     and a shopping list. Cancel the dinner and the groceries stay behind, for
//     a dinner that is not happening. When an event is deleted the result now
//     lists the shopping items that look related — added in the same request
//     (the phone stamps `forEventId` on them) or named after the event — and
//     tells the model to ASK. Nothing is ever removed here.
//
//  2. AN ITEM IS NOT AN EVENT. "Take the milk off the list" was once answered
//     with delete_event on a calendar entry that had "milk" in it. When the
//     request says "from the list" and names a shopping item, a delete_event or
//     delete_task is refused with the right tool to use instead.

type ShoppingRow = Snapshot['shopping'][number];
type EventRow = Snapshot['events'][number];

const norm = (s: string) => s.trim().replace(/\s+/g, ' ').toLocaleLowerCase();

/** Words too common in an event's title to say anything about its groceries. */
const GENERIC = new Set([
  'פגישה',
  'אירוע',
  'תור',
  'עם',
  'אצל',
  'של',
  'את',
  'meeting',
  'event',
  'appointment',
  'with',
  'the',
  'and',
  'for',
  'at',
]);

/** Hebrew attaches one-letter words to the front ("לארוחה", "בערב"); drop one from a long word. */
function stem(word: string): string {
  return word.length >= 5 && /^[הוולבכמש]/.test(word) ? word.slice(1) : word;
}

/** The distinctive words of a title: long enough, not filler, prefix-stripped. */
export function titleWords(title: string): string[] {
  return norm(title)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length >= 3 && !GENERIC.has(w))
    .map(stem)
    .filter((w) => w.length >= 3 && !GENERIC.has(w));
}

export interface RelatedItem {
  id: string;
  name: string;
  reason: 'added in the same request as the event' | 'its name matches the event title';
}

/**
 * The open shopping items that look like they were for this event.
 *
 * Bought items are left out — nothing to take off the list. A link made when
 * the item was created (`forEventId`) is certain; a word match is a guess, and
 * the instruction says so.
 */
export function relatedShopping(event: Pick<EventRow, 'id' | 'title'>, shopping: ShoppingRow[]): RelatedItem[] {
  const words = titleWords(event.title);
  const out: RelatedItem[] = [];
  for (const item of shopping) {
    if (item.isBought) continue;
    if (item.forEventId && item.forEventId === event.id) {
      out.push({ id: item.id, name: item.name, reason: 'added in the same request as the event' });
      continue;
    }
    const hay = norm(`${item.name} ${item.note ?? ''}`);
    const hayWords = hay.split(/[^\p{L}\p{N}]+/u).map(stem);
    const hit = words.some((w) => hayWords.includes(w) || (w.length >= 4 && hay.includes(w)));
    if (hit) out.push({ id: item.id, name: item.name, reason: 'its name matches the event title' });
  }
  return out;
}

/**
 * Adds the "ask about the groceries" facts to a delete_event result.
 *
 * `result` is the JSON string the tool was about to return ({ ok: true });
 * anything that is not an ok result is returned untouched. The event is found
 * by id in the snapshot: a series delete names one occurrence, and its title is
 * the series' title, which is exactly what the words are matched against.
 */
export function withRelatedGroceries(action: VoiceAction, result: string, snapshot: Snapshot): string {
  if (action.tool !== 'delete_event') return result;
  const id = typeof action.arguments.id === 'string' ? action.arguments.id : '';
  const event = snapshot.events.find((e) => e.id === id);
  if (!event) return result;
  const related = relatedShopping(event, snapshot.shopping);
  if (related.length === 0) return result;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(result) as Record<string, unknown>;
  } catch {
    return result;
  }
  if (parsed.ok === false) return result;
  const names = related.map((r) => `"${r.name}"`).join(', ');
  return JSON.stringify({
    ...parsed,
    relatedShopping: related,
    instruction:
      `The shopping list has items that look like they were for "${event.title}": ${names}. ` +
      'After you say the event is prepared for deletion, ASK the user in one short sentence whether to remove those from the list too. ' +
      'Do NOT remove anything on your own. Only if they say yes, call remove_shopping_item for each (id and name exactly as in relatedShopping). ' +
      'Items whose reason is the name matching are a guess: name them so the user can say which to keep.',
  });
}

// ─── An item is not an event ────────────────────────────────────────────────

/** "off the list", "מהרשימה", "from the shopping list". */
const LIST_PHRASE =
  /מהרשימה|מן הרשימה|מרשימת|מרשימה|רשימת הקניות|מהסל|(?:from|off|on|to) (?:the|my) (?:shopping )?list|shopping list|grocery list/i;
/** Words that say the user means a calendar entry. */
const EVENT_NOUN =
  /האירוע|הפגישה|התור|מהיומן|ביומן|אירוע ה|(?:the|that) (?:event|meeting|appointment)|from (?:the|my) calendar/i;

/** How well a title matches a shopping item's name: 1 same, 0.7 one contains the other, 0 not at all. */
function matchScore(title: string, item: string): number {
  const a = norm(title);
  const b = norm(item);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const aw = a.split(/[^\p{L}\p{N}]+/u).map(stem);
  const bw = b.split(/[^\p{L}\p{N}]+/u).map(stem);
  if (bw.length > 0 && bw.every((w) => aw.includes(w))) return 0.7;
  if (aw.length > 0 && aw.every((w) => bw.includes(w))) return 0.7;
  return 0;
}

/**
 * Refuses a delete_event or delete_task that was really "take X off the list".
 *
 * Two signals, either of which refuses:
 *  - the shopping item matches the title better than the entry does (it can
 *    only be better than an exact match if the model mis-copied the title, but
 *    the check is cheap and costs nothing when the match is exact);
 *  - the user's words say "from the list", name an item that is on the list,
 *    and do not say "the event / the meeting / the appointment".
 *
 * `request` is what the user said, sent by the phone. Old builds send nothing,
 * and then only the first signal can fire — a same-named event is never
 * refused on a guess.
 */
export function reviewListVsEvent(
  action: VoiceAction,
  snapshot: Snapshot,
  request: string | undefined,
): string | null {
  if (action.tool !== 'delete_event' && action.tool !== 'delete_task') return null;
  const matchTitle = typeof action.arguments.matchTitle === 'string' ? action.arguments.matchTitle : '';
  const id = typeof action.arguments.id === 'string' ? action.arguments.id : '';
  if (!matchTitle || snapshot.shopping.length === 0) return null;

  const rows: { id: string; title: string }[] = action.tool === 'delete_event' ? snapshot.events : snapshot.tasks;
  const target = rows.find((r) => r.id === id);
  const targetScore = target ? matchScore(matchTitle, target.title) : 0;

  const items = snapshot.shopping
    .map((s) => ({ s, score: matchScore(matchTitle, s.name) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
  const better = items.find((x) => x.score > targetScore);

  // The user's words say "off the list" and name an item — and the entry being
  // deleted shares that item's words. (An unrelated deletion in the same
  // sentence — "cancel the dentist and take milk off the list" — is left alone.)
  let byWords: ShoppingRow | undefined;
  if (request && LIST_PHRASE.test(request) && !EVENT_NOUN.test(request)) {
    const said = norm(request);
    byWords = items.find((x) => {
      const name = norm(x.s.name);
      return name.length >= 2 && said.includes(name);
    })?.s;
  }

  const item = better?.s ?? byWords;
  if (!item) return null;
  const kind = action.tool === 'delete_event' ? 'event' : 'task';
  return JSON.stringify({
    ok: false,
    error: `Not deleted: "${item.name}" is an ITEM ON THE SHOPPING LIST, not a calendar ${kind}. Nothing was changed.`,
    instruction:
      `Use remove_shopping_item with id "${item.id}" and matchTitle "${item.name}" to take it off the list. ` +
      `Only call delete_${kind} if the user clearly asked to cancel the ${kind} itself ("cancel the ${kind}"); if it is unclear which they meant, ask in one short sentence.`,
  });
}

// ─── Prompt ─────────────────────────────────────────────────────────────────

export const LISTS_RULES = [
  '- AN ITEM, A LIST AND AN EVENT ARE DIFFERENT THINGS. "Take X off the list", "we don\'t need X", "תמחקי את X מהרשימה" is remove_shopping_item — never delete_event or delete_task, even when the calendar or the tasks have something with the same word in it. "Cancel the X event / meeting / appointment" is delete_event. "Delete the X list" / "תמחקי את רשימת X": there are no named lists — there is ONE shopping list. Say so in one sentence and offer to clear the items that match X (present_delete_picker with kind "shopping" and the ids of the matching items), never a calendar entry or a task.',
  '- GROCERIES FOR A CANCELLED EVENT: when you delete an event and the result has `relatedShopping`, tell the user the event is prepared for deletion and ASK whether to remove those items too. Never remove them without a yes. Items you add in the same request as an event ("dinner on Friday" plus its groceries) are linked to it automatically.',
];
