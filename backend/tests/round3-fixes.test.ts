import { describe, expect, it } from 'vitest';

import {
  ACTION_TOOLS,
  buildSystemPrompt,
  executeToolCall,
  type Snapshot,
  type VoiceAction,
  type VoiceTurnInput,
} from '../src/modules/voice/agent.js';
import { LIVE_RULES, liveFunctionDeclarations } from '../src/modules/voice/gemini-live.js';
import { saidClock, strongMatch, clauseCount } from '../src/modules/voice/request-words.js';
import { isClearNo, isClearYes } from '../../frontend/src/lib/deleteGuard';
import * as pending from '../../frontend/src/lib/pendingChanges';
import { describeChanges, dropRows, heldResult, rowsDescribedBy, type PendingItem } from '../../frontend/src/lib/pendingChanges';

// Device-testing round 3: a yes approves the whole card (so her question names
// every change on it), a moved entry needs the user's own hour and own pick,
// and an entry that does not exist is "not found" — never another one.

const ZONE = 'Asia/Jerusalem';
const NOW = new Date('2026-11-30T08:00:00+02:00'); // Monday
const THU = '2026-12-03';
const FRI = '2026-12-04';
const at = (day: string, hhmm: string) => `${day}T${hhmm}:00+02:00`;

type Ev = Snapshot['events'][number];
type Task = Snapshot['tasks'][number];

const snap = (events: Ev[] = [], tasks: Task[] = []): Snapshot =>
  ({ tasks, events, shopping: [], money: [], debts: [], budgets: {}, currency: 'ILS' }) as Snapshot;

const turn = (snapshot: Snapshot, over: Partial<VoiceTurnInput> = {}): VoiceTurnInput => ({
  text: '',
  language: 'he',
  timezone: ZONE,
  now: NOW,
  history: [],
  snapshot,
  ...over,
});

async function run(name: string, args: Record<string, unknown>, input: VoiceTurnInput) {
  const actions: VoiceAction[] = [];
  const { content } = await executeToolCall(name, JSON.stringify(args), input, actions);
  return { result: JSON.parse(content) as Record<string, any>, actions };
}

// ─── A. No walk; a yes is for the whole card ────────────────────────────────

const WORDS: Record<string, string> = {
  'pending.deleteEvent': 'מחיקת אירוע',
  'pending.removeShopping': 'הסרה מהקניות',
  'pending.newShopping': 'להוסיף לקניות',
  'pending.newEvent': 'אירוע חדש',
};
const t = (key: string) => WORDS[key] ?? key;

function card(): PendingItem[] {
  let n = 0;
  return describeChanges(
    [
      { tool: 'delete_event', arguments: { id: 'dinner', matchTitle: 'ארוחת שישי' } },
      { tool: 'remove_shopping_item', arguments: { id: 's1', matchTitle: 'יין' } },
      { tool: 'remove_shopping_item', arguments: { id: 's2', matchTitle: 'עוגה' } },
    ],
    () => `k${++n}`,
    t,
    'he-IL',
    { dinner: { title: 'ארוחת שישי', startsAt: at(FRI, '20:00') } },
  );
}

describe('the approval walk is gone', () => {
  it('exports nothing of it', () => {
    for (const name of ['planApprovalWalk', 'answerStep', 'extendWalk', 'readStepAnswer', 'askAboutLine', 'walkCurrent']) {
      expect((pending as Record<string, unknown>)[name], name).toBeUndefined();
    }
  });

  it('a held result never tells her to go one by one', () => {
    const text = heldResult(JSON.stringify({ ok: true }), card());
    expect(text).not.toMatch(/one by one|one at a time/);
  });
});

describe('a card with several changes: her question names every one', () => {
  it('a single change keeps the simple instruction', () => {
    const one = card().slice(0, 1);
    const r = JSON.parse(heldResult(JSON.stringify({ ok: true }), one));
    expect(r.changesOnCard).toBeUndefined();
    expect(r.instruction).toContain('call confirm_changes with approve: true');
  });

  it('several changes: lists them all and tells her to name each one and ask "לאשר הכל?"', () => {
    const items = card();
    const r = JSON.parse(heldResult(JSON.stringify({ ok: true, instruction: 'ALREADY CREATED' }), items));
    expect(r.waitingForApproval).toBe(true);
    expect(r.changesOnCard).toHaveLength(3);
    expect(r.changesOnCard[0]).toContain('ארוחת שישי');
    expect(r.changesOnCard[1]).toContain('יין');
    expect(r.changesOnCard[2]).toContain('עוגה');
    expect(r.instruction).toContain('names EVERY change');
    expect(r.instruction).toContain('לאשר הכל?');
    expect(r.instruction).toContain('drop_pending_changes');
    expect(r.instruction).not.toContain('ALREADY CREATED');
  });

  it('the prompt and the live rules say the same', () => {
    const prompt = buildSystemPrompt({ language: 'he', timezone: ZONE, now: NOW, snapshot: snap() });
    const live = LIVE_RULES.join('\n');
    for (const text of [prompt, live]) {
      expect(text).toContain('לאשר הכל?');
      expect(text).toContain('drop_pending_changes');
    }
  });
});

describe('a partial answer takes rows off the card', () => {
  it('"בלי הקניות" drops both shopping rows and keeps the cancellation', () => {
    const items = card();
    const out = dropRows(items, items.map((i) => i.key), ['הקניות']);
    expect(out.dropped.map((i) => i.title).sort()).toEqual(['יין', 'עוגה']);
    expect(out.selected).toEqual([items[0]!.key]);
  });

  it('"רק את הביטול" (drop the shopping by name) leaves the deletion', () => {
    const items = card();
    const out = dropRows(items, items.map((i) => i.key), ['יין', 'עוגה']);
    expect(out.selected).toEqual([items[0]!.key]);
    expect(out.unmatched).toEqual([]);
  });

  it('describes the cancelled meeting by its name or as "the cancellation"', () => {
    const items = card();
    expect(rowsDescribedBy(items, 'ארוחת שישי').map((i) => i.key)).toEqual([items[0]!.key]);
    expect(rowsDescribedBy(items, 'הביטול').map((i) => i.key)).toEqual(items.slice(0, 3).map((i) => i.key));
  });

  it('something that matches no row drops nothing', () => {
    const items = card();
    const out = dropRows(items, items.map((i) => i.key), ['הרופא']);
    expect(out.dropped).toEqual([]);
    expect(out.unmatched).toEqual(['הרופא']);
    expect(out.selected).toHaveLength(3);
  });

  it('only rows still ticked can be dropped', () => {
    const items = card();
    const out = dropRows(items, [items[0]!.key], ['הקניות']);
    expect(out.dropped).toEqual([]);
  });

  it('the tool exists for the live model and the server accepts the call', async () => {
    expect(ACTION_TOOLS.some((x) => x.function.name === 'drop_pending_changes')).toBe(true);
    expect(liveFunctionDeclarations().some((d) => d.name === 'drop_pending_changes')).toBe(true);
    const { result } = await run('drop_pending_changes', { items: ['הקניות'] }, turn(snap()));
    expect(result.ok).toBe(true);
    const bad = await run('drop_pending_changes', { items: [] }, turn(snap()));
    expect(bad.result.ok).toBe(false);
  });

  it('"yes, only X" is not a yes to everything; a plain yes and a plain no still are', () => {
    expect(isClearYes('כן, רק את הביטול')).toBe(false);
    expect(isClearYes('סבבה בלי הקניות')).toBe(false);
    expect(isClearYes('yes only the meeting')).toBe(false);
    expect(isClearYes('כן')).toBe(true);
    expect(isClearYes('אני מאשר')).toBe(true);
    expect(isClearNo('לא')).toBe(true);
  });
});

// ─── B. Moving: which one, and which hour ───────────────────────────────────

describe('moving an entry needs the user\'s hour and pick', () => {
  const meeting: Ev = { id: 'm1', title: 'פגישת צוות', startsAt: at(THU, '10:00'), endsAt: at(THU, '11:00') };
  const other: Ev = { id: 'm2', title: 'שיחה עם הבנק', startsAt: at(THU, '16:00'), endsAt: at(THU, '16:30') };
  const toFriday = (hhmm: string) => ({
    id: 'm1',
    matchTitle: 'פגישת צוות',
    startsAt: at(FRI, hhmm),
    endsAt: at(FRI, hhmm === '10:00' ? '11:00' : '12:00'),
  });

  it('"move Thursday\'s meeting to Friday" with no hour is not prepared: she asks', async () => {
    const { result, actions } = await run(
      'update_event',
      toFriday('10:00'),
      turn(snap([meeting]), { request: 'תעבירי את הפגישה של חמישי לשישי' }),
    );
    expect(result.ok).toBe(false);
    expect(result, JSON.stringify(result)).toMatchObject({ needsAnswer: true });
    expect(result.error).toContain('did not say at what time');
    expect(result.instruction).toContain('באותה שעה');
    expect(result.currentTimeSpoken).toBeTruthy();
    expect(actions).toEqual([]);
  });

  it('a task moved to a day with no hour is asked about too', async () => {
    const task: Task = { id: 'k1', title: 'להתקשר לדנה', dueAt: at(THU, '09:00'), isDone: false, postponeCount: 0 };
    const { result, actions } = await run(
      'update_task',
      { id: 'k1', matchTitle: 'להתקשר לדנה', dueAt: at(FRI, '09:00') },
      turn(snap([], [task]), { request: 'תעבירי את ההתקשרות לדנה לשישי' }),
    );
    expect(result.needsAnswer).toBe(true);
    expect(actions).toEqual([]);
  });

  it('goes through when the user said the hour', async () => {
    for (const request of ['תעבירי את הפגישה של חמישי לשישי בעשר', 'תעבירי את הפגישה לשישי ב-14:00', 'תזיזי את הפגישה של חמישי לשישי באותה שעה']) {
      const { result, actions } = await run('update_event', toFriday('10:00'), turn(snap([meeting]), { request }));
      expect(result.ok, request).toBe(true);
      expect(actions.map((a) => a.tool)).toEqual(['update_event']);
    }
  });

  it('goes through after she asked and the user answered: confirmedTime, or a bare yes to "same time?"', async () => {
    const withFlag = await run(
      'update_event',
      { ...toFriday('10:00'), confirmedTime: true },
      turn(snap([meeting]), { request: 'לא משנה' }),
    );
    expect(withFlag.result.ok).toBe(true);
    const yes = await run('update_event', toFriday('10:00'), turn(snap([meeting]), { request: 'כן' }));
    expect(yes.result.ok).toBe(true);
  });

  it('a rename that moves nothing is not a move', async () => {
    const { result } = await run(
      'update_event',
      { id: 'm1', matchTitle: 'פגישת צוות', title: 'סיכום צוות' },
      turn(snap([meeting]), { request: 'תשני את השם' }),
    );
    expect(result.ok).toBe(true);
  });

  it('with two meetings that day and none named, she asks which, with their times', async () => {
    const { result, actions } = await run(
      'update_event',
      toFriday('10:00'),
      turn(snap([meeting, other]), { request: 'תעבירי את הפגישה של חמישי לשישי בעשר' }),
    );
    expect(result.ok).toBe(false);
    expect(result.needsAnswer).toBe(true);
    expect(result.options.map((o: any) => o.id).sort()).toEqual(['m1', 'm2']);
    expect(result.instruction).toContain('confirmedTarget');
    expect(actions).toEqual([]);
  });

  it('naming the meeting settles which; so does confirmedTarget', async () => {
    const named = await run(
      'update_event',
      toFriday('10:00'),
      turn(snap([meeting, other]), { request: 'תעבירי את פגישת הצוות לשישי בעשר' }),
    );
    expect(named.result.ok).toBe(true);
    const confirmed = await run(
      'update_event',
      { ...toFriday('10:00'), confirmedTarget: true },
      turn(snap([meeting, other]), { request: 'הראשונה בעשר' }),
    );
    expect(confirmed.result.ok).toBe(true);
  });

  it('an older build that sends no request is not checked', async () => {
    const { result } = await run('update_event', toFriday('10:00'), turn(snap([meeting, other])));
    expect(result.ok).toBe(true);
  });

  it('hours versus days in the user\'s words', () => {
    expect(saidClock('לשישי')).toBe(false);
    expect(saidClock('לשישי בבוקר')).toBe(false);
    for (const text of ['בעשר', 'לשתיים', '14:30', 'באותה שעה', 'at 5pm', 'same time', 'בחצות']) {
      expect(saidClock(text), text).toBe(true);
    }
    expect(clauseCount('תעבירי את הפגישה לשישי')).toBe(1);
    expect(clauseCount('תקבעי רופא, תעבירי את הפגישה')).toBe(2);
    expect(clauseCount('תקבעי רופא ותעבירי את הפגישה')).toBe(2);
  });

  it('the prompt, the live rules and the tool say to ask first', () => {
    const prompt = buildSystemPrompt({ language: 'he', timezone: ZONE, now: NOW, snapshot: snap() });
    // Round 4: the question also names the entry and offers the free windows.
    expect(prompt).toContain('לאיזו שעה?');
    expect(LIVE_RULES.join('\n')).toContain('לאיזו שעה?');
    const tool = ACTION_TOOLS.find((x) => x.function.name === 'update_event')!;
    expect(tool.function.description).toContain('free windows');
  });
});

// ─── C. An entry that does not exist is not found ───────────────────────────

describe('an entry the user named that does not exist', () => {
  const events: Ev[] = [
    { id: 'dana', title: 'פגישה עם דנה', startsAt: at(THU, '10:00'), endsAt: at(THU, '11:00') },
    { id: 'lunch', title: 'ארוחת צהריים עם הצוות', startsAt: at(THU, '13:00'), endsAt: at(THU, '14:00') },
  ];
  const ofaki = 'תבטלי את הפגישה עם אופקי';

  it('"cancel the meeting with Ofaki" picks nothing else: found:false and a plain "לא מצאתי"', async () => {
    const { result, actions } = await run('delete_event', { id: 'dana', matchTitle: 'פגישה עם דנה' }, turn(snap(events), { request: ofaki }));
    expect(result.ok).toBe(false);
    expect(result.found).toBe(false);
    expect(result.didYouMean).toBeUndefined();
    expect(result.instruction).toContain('לא מצאתי פגישה');
    expect(result.instruction).toMatch(/NOT on the agenda/);
    expect(result.instruction).toMatch(/do NOT take another entry/i);
    expect(actions).toEqual([]);
  });

  it('the same for moving or updating it', async () => {
    const move = await run(
      'update_event',
      { id: 'dana', matchTitle: 'פגישה עם דנה', startsAt: at(FRI, '10:00') },
      turn(snap(events), { request: 'תעבירי את הפגישה עם אופקי לשישי בעשר' }),
    );
    expect(move.result.found).toBe(false);
    expect(move.actions).toEqual([]);
  });

  it('a made-up id is found:false with the same instruction', async () => {
    const { result, actions } = await run('delete_event', { id: 'nope', matchTitle: 'פגישה עם אופקי' }, turn(snap(events), { request: ofaki }));
    expect(result.found).toBe(false);
    expect(result.instruction).toContain('לא מצאתי');
    expect(actions).toEqual([]);
  });

  it('a title that does not match what the model copied is found:false too', async () => {
    const { result } = await run('delete_event', { id: 'dana', matchTitle: 'פגישה עם אופקי' }, turn(snap(events), { request: ofaki }));
    expect(result.found).toBe(false);
    expect(result.instruction).toContain('לא מצאתי');
  });

  it('a generic shared word is never offered as "did you mean"', async () => {
    // Both say "ארוחה/פגישה"-type words; the distinctive word (אופקי) is on neither.
    const { result } = await run(
      'delete_event',
      { id: 'dana', matchTitle: 'פגישה עם דנה' },
      turn(snap(events), { request: 'תבטלי את ארוחת הצהריים עם אופקי' }),
    );
    expect(result.found).toBe(false);
    expect(result.didYouMean).toBeUndefined();
  });

  it('a strong match is offered as a question, once', async () => {
    const { result } = await run(
      'delete_event',
      { id: 'dana', matchTitle: 'פגישה עם דנה' },
      turn(snap(events), { request: 'תבטלי את ארוחת הצהריים' }),
    );
    expect(result.didYouMean).toEqual({ id: 'lunch', title: 'ארוחת צהריים עם הצוות' });
    expect(result.instruction).toContain('did not find');
  });

  it('two entries matching equally are not guessed between', () => {
    const rows = [{ title: 'ישיבת צוות' }, { title: 'ישיבת הנהלה' }];
    expect(strongMatch('תבטלי את הישיבה', rows)).toBeNull();
    expect(strongMatch('תבטלי את ישיבת הנהלה', rows)).toEqual(rows[1]);
    expect(strongMatch('תבטלי את ארוחת עסקים עם אופקי', [{ title: 'ארוחת צהריים' }])).toBeNull();
  });

  it('the entry that exists is still deleted when named', async () => {
    const { result, actions } = await run(
      'delete_event',
      { id: 'dana', matchTitle: 'פגישה עם דנה' },
      turn(snap(events), { request: 'תבטלי את הפגישה עם דנה' }),
    );
    expect(result.ok).toBe(true);
    expect(actions.map((a) => a.tool)).toEqual(['delete_event']);
  });

  it('a long request naming the entry in another clause is not second-guessed on updates', async () => {
    const { result } = await run(
      'update_event',
      { id: 'dana', matchTitle: 'פגישה עם דנה', startsAt: at(FRI, '10:00') },
      turn(snap(events), { request: 'תקבעי רופא שיניים בשלישי בעשר, תעבירי את הפגישה לשישי בעשר' }),
    );
    expect(result.found).toBeUndefined();
  });

  it('the prompt, the live rules and the tools forbid inventing entries', () => {
    const prompt = buildSystemPrompt({ language: 'he', timezone: ZONE, now: NOW, snapshot: snap() });
    expect(prompt).toContain('לא מצאתי פגישה עם אופקי');
    expect(prompt).toContain('NEVER claim an entry exists');
    expect(LIVE_RULES.join('\n')).toContain('לא מצאתי פגישה עם אופקי');
    expect(LIVE_RULES.join('\n')).toContain('NEVER say an entry exists');
  });
});
