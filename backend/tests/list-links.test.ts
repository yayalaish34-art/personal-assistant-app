import { describe, expect, it } from 'vitest';

import {
  ACTION_TOOLS,
  buildSystemPrompt,
  executeToolCall,
  profileSchema,
  snapshotSchema,
  type Snapshot,
  type VoiceAction,
  type VoiceTurnInput,
} from '../src/modules/voice/agent.js';
import { relatedShopping, reviewListVsEvent, titleWords, withRelatedGroceries } from '../src/modules/voice/listlinks.js';
import { eventForGroceries } from '../../frontend/src/lib/eventLink';

// Two guards against confusing one kind of entry with another:
//  - cancel a dinner and the groceries bought for it are ASKED about (never
//    removed on the model's own initiative);
//  - "take milk off the list" can never become delete_event / delete_task.

const ZONE = 'Asia/Jerusalem';
const NOW = new Date('2026-11-29T08:00:00+02:00');
const at = (day: string, hhmm: string) => `${day}T${hhmm}:00+02:00`;
const FRI = '2026-12-04';

type Ev = Snapshot['events'][number];
type Shop = Snapshot['shopping'][number];

const dinner: Ev = { id: 'dinner', title: 'ארוחת שישי אצל סבתא', startsAt: at(FRI, '19:00'), endsAt: at(FRI, '22:00') };
const shop = (over: Partial<Shop> & { id: string; name: string }): Shop => ({ isBought: false, ...over }) as Shop;

const snap = (over: Partial<Snapshot> = {}): Snapshot =>
  ({ tasks: [], events: [], shopping: [], money: [], debts: [], budgets: {}, currency: 'ILS', ...over }) as Snapshot;

const input = (snapshot: Snapshot, over: Partial<VoiceTurnInput> = {}): VoiceTurnInput => ({
  text: '',
  language: 'he',
  timezone: ZONE,
  now: NOW,
  history: [],
  snapshot,
  profile: profileSchema.parse({}),
  ...over,
});

const run = async (name: string, args: Record<string, unknown>, i: VoiceTurnInput) => {
  const actions: VoiceAction[] = [];
  const { content } = await executeToolCall(name, JSON.stringify(args), i, actions);
  return { result: JSON.parse(content), actions };
};

// ─── Groceries for a cancelled event ────────────────────────────────────────

describe('deleting an event: the groceries that were for it', () => {
  it('lists items added in the same request, and tells the model to ASK', async () => {
    const snapshot = snap({
      events: [dinner],
      shopping: [
        shop({ id: 's1', name: 'יין', forEventId: 'dinner' }),
        shop({ id: 's2', name: 'עוגה', forEventId: 'dinner' }),
        shop({ id: 's3', name: 'חלב' }),
      ],
    });
    const { result, actions } = await run('delete_event', { id: 'dinner', matchTitle: 'ארוחת שישי אצל סבתא' }, input(snapshot));
    expect(result.ok).toBe(true);
    expect(result.relatedShopping.map((r: { id: string }) => r.id)).toEqual(['s1', 's2']);
    expect(result.relatedShopping[0].reason).toBe('added in the same request as the event');
    expect(result.instruction).toContain('ASK the user');
    expect(result.instruction).toContain('Do NOT remove anything on your own');
    // The only change prepared is the event's deletion; the groceries are untouched.
    expect(actions.map((a) => a.tool)).toEqual(['delete_event']);
  });

  it('finds items whose name or note mentions the event\'s words, as a guess', async () => {
    const snapshot = snap({
      events: [{ id: 'bd', title: 'Dana birthday party', startsAt: at(FRI, '20:00'), endsAt: at(FRI, '23:00') } as Ev],
      shopping: [
        shop({ id: 'a', name: 'Candles', note: 'for the birthday' }),
        shop({ id: 'b', name: 'Birthday cake' }),
        shop({ id: 'c', name: 'Bread' }),
      ],
    });
    const { result } = await run('delete_event', { id: 'bd', matchTitle: 'Dana birthday party' }, input(snapshot, { language: 'en' }));
    expect(result.relatedShopping.map((r: { id: string }) => r.id).sort()).toEqual(['a', 'b']);
    expect(result.relatedShopping.every((r: { reason: string }) => r.reason === 'its name matches the event title')).toBe(true);
    expect(result.instruction).toContain('a guess');
  });

  it('leaves out what is already bought, and says nothing when nothing is related', async () => {
    const snapshot = snap({
      events: [dinner],
      shopping: [shop({ id: 's1', name: 'יין', forEventId: 'dinner', isBought: true }), shop({ id: 's3', name: 'חלב' })],
    });
    const { result } = await run('delete_event', { id: 'dinner', matchTitle: 'ארוחת שישי אצל סבתא' }, input(snapshot));
    expect(result.ok).toBe(true);
    expect(result.relatedShopping).toBeUndefined();
    expect(result.instruction).toBeUndefined();
  });

  it('works the same for a whole series (the title is the series\'s)', async () => {
    const weekly: Ev = { id: 'w1', title: 'Pasta night', startsAt: at(FRI, '19:00'), endsAt: at(FRI, '21:00'), repeats: true };
    const snapshot = snap({ events: [weekly], shopping: [shop({ id: 'p', name: 'Pasta' })] });
    const { result } = await run('delete_event', { id: 'w1', matchTitle: 'Pasta night', wholeSeries: true }, input(snapshot, { language: 'en' }));
    expect(result.relatedShopping[0].id).toBe('p');
  });

  it('does not apply to anything but delete_event', () => {
    const snapshot = snap({ events: [dinner], shopping: [shop({ id: 's1', name: 'יין', forEventId: 'dinner' })] });
    expect(withRelatedGroceries({ tool: 'update_event', arguments: { id: 'dinner' } }, '{"ok":true}', snapshot)).toBe('{"ok":true}');
    expect(withRelatedGroceries({ tool: 'delete_event', arguments: { id: 'nope' } }, '{"ok":true}', snapshot)).toBe('{"ok":true}');
    expect(withRelatedGroceries({ tool: 'delete_event', arguments: { id: 'dinner' } }, '{"ok":false}', snapshot)).toBe('{"ok":false}');
  });

  it('the matching words ignore filler and Hebrew prefixes', () => {
    expect(titleWords('ארוחת שישי אצל סבתא')).toEqual(expect.arrayContaining(['ארוחת', 'שישי', 'סבתא']));
    expect(titleWords('Meeting with the team')).toEqual(['team']);
    expect(relatedShopping({ id: 'x', title: 'meeting' }, [shop({ id: 'm', name: 'meeting snacks' })])).toEqual([]);
  });

  it('the shopping snapshot accepts the link and the note', () => {
    const parsed = snapshotSchema.parse({ shopping: [{ id: 's', name: 'יין', note: 'אדום', forEventId: 'dinner' }] });
    expect(parsed.shopping[0]).toMatchObject({ forEventId: 'dinner', note: 'אדום' });
  });
});

describe('which event a request\'s groceries are for (the phone)', () => {
  const create = (title: string, extra: Record<string, unknown> = {}) => ({
    tool: 'create_event',
    arguments: { title, startsAt: at(FRI, '19:00'), ...extra },
  });
  const item = { tool: 'add_shopping_item', arguments: { name: 'יין' } };

  it('exactly one ordinary event is the one', () => {
    const e = create('ארוחת שישי');
    expect(eventForGroceries([item, e, item])).toBe(e);
  });
  it('two events, a series or a block of work time link nothing', () => {
    expect(eventForGroceries([create('A'), create('B'), item])).toBeNull();
    expect(eventForGroceries([create('A', { seriesId: 's', recurrence: {} }), item])).toBeNull();
    expect(eventForGroceries([create('A (1/1)', { workBlockId: 'w' }), item])).toBeNull();
  });
  it('an event with no time or no title is not one', () => {
    expect(eventForGroceries([{ tool: 'create_event', arguments: { title: 'x' } }, item])).toBeNull();
    expect(eventForGroceries([{ tool: 'create_event', arguments: { startsAt: at(FRI, '19:00') } }, item])).toBeNull();
    expect(eventForGroceries([item])).toBeNull();
  });
});

// ─── An item is not an event ────────────────────────────────────────────────

describe('"take it off the list" is never a deletion of an event or a task', () => {
  const milkEvent: Ev = { id: 'ev', title: 'חלב', startsAt: at(FRI, '10:00'), endsAt: at(FRI, '10:30') };
  const withMilk = () =>
    snap({
      events: [milkEvent, dinner],
      tasks: [{ id: 'tk', title: 'לקנות חלב', isDone: false, postponeCount: 0 } as Snapshot['tasks'][number]],
      shopping: [shop({ id: 'milk', name: 'חלב' })],
    });

  it('refuses delete_event when the user said "from the list", and points at remove_shopping_item', async () => {
    const { result, actions } = await run(
      'delete_event',
      { id: 'ev', matchTitle: 'חלב' },
      input(withMilk(), { request: 'תמחקי את חלב מהרשימה' }),
    );
    expect(result.ok).toBe(false);
    expect(result.error).toContain('ITEM ON THE SHOPPING LIST');
    expect(result.instruction).toContain('remove_shopping_item');
    expect(result.instruction).toContain('"milk"');
    expect(actions).toHaveLength(0);
  });

  it('refuses delete_task the same way', async () => {
    const { result, actions } = await run(
      'delete_task',
      { id: 'tk', matchTitle: 'לקנות חלב' },
      input(withMilk(), { request: 'תוריד חלב מרשימת הקניות' }),
    );
    expect(result.ok).toBe(false);
    expect(result.instruction).toContain('remove_shopping_item');
    expect(actions).toHaveLength(0);
  });

  it('works in English, from the text of a typed turn', async () => {
    const snapshot = snap({ events: [{ ...milkEvent, title: 'Milk' }], shopping: [shop({ id: 'milk', name: 'Milk' })] });
    const { result } = await run('delete_event', { id: 'ev', matchTitle: 'Milk' }, input(snapshot, { language: 'en', text: 'take milk off the list' }));
    expect(result.ok).toBe(false);
  });

  it('lets "cancel the event" through, even with an item of the same name', async () => {
    const { result, actions } = await run(
      'delete_event',
      { id: 'ev', matchTitle: 'חלב' },
      input(withMilk(), { request: 'תבטלי את האירוע חלב מהיומן' }),
    );
    expect(result.ok).toBe(true);
    expect(actions.map((a) => a.tool)).toEqual(['delete_event']);
  });

  it('lets an unrelated deletion through even when the same sentence takes something off the list', async () => {
    const { result } = await run(
      'delete_event',
      { id: 'dinner', matchTitle: 'ארוחת שישי אצל סבתא' },
      input(withMilk(), { request: 'תבטלי את ארוחת שישי ותוריד חלב מהרשימה' }),
    );
    expect(result.ok).toBe(true);
  });

  it('with no request text (an older build) a same-named event is not refused on a guess', async () => {
    const { result } = await run('delete_event', { id: 'ev', matchTitle: 'חלב' }, input(withMilk()));
    expect(result.ok).toBe(true);
  });

  it('a shopping item that matches better than the entry itself is refused outright', () => {
    // Only reachable with a mis-copied title, which the id check normally stops: pinned here directly.
    const verdict = reviewListVsEvent(
      { tool: 'delete_task', arguments: { id: 'tk', matchTitle: 'חלב' } },
      withMilk(),
      undefined,
    );
    expect(JSON.parse(verdict!).ok).toBe(false);
  });

  it('other tools are not looked at', () => {
    expect(reviewListVsEvent({ tool: 'remove_shopping_item', arguments: { id: 'milk', matchTitle: 'חלב' } }, withMilk(), 'x מהרשימה חלב')).toBeNull();
  });
});

describe('the prompt', () => {
  it('says what a list, an item and an event are', () => {
    const prompt = buildSystemPrompt({ language: 'he', timezone: ZONE, now: NOW, snapshot: snap() });
    expect(prompt).toContain('remove_shopping_item — never delete_event or delete_task');
    expect(prompt).toContain('there are no named lists');
    expect(prompt).toContain('present_delete_picker');
    expect(prompt).toContain('relatedShopping');
    expect(ACTION_TOOLS.map((t) => t.function.name)).toContain('remove_shopping_item');
  });
});
