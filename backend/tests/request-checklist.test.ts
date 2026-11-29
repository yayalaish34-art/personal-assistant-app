import { describe, expect, it } from 'vitest';

import {
  ACTION_TOOLS,
  buildSystemPrompt,
  executeToolCall,
  type Snapshot,
  type VoiceAction,
  type VoiceTurnInput,
} from '../src/modules/voice/agent.js';
import { describeCall, estimateParts, isLongRequest, type ToolCallRecord } from '../src/modules/voice/checklist.js';
import { liveFunctionDeclarations, LIVE_RULES } from '../src/modules/voice/gemini-live.js';
import {
  callsForTurn,
  callTitle,
  emptyLedger,
  lastUserText,
  recordCall,
  resultOk,
  userTurnCount,
} from '../../frontend/src/lib/requestLedger';

// A long request ("book the dentist, milk and eggs, remind me to call Dana, move
// Thursday's meeting") reliably loses a part. The model lists the parts it
// handled; CODE compares that list with the tools that actually ran (kept by
// the phone, which also hears the words) and says which parts are not done.

const LONG =
  'תקבעי לי רופא שיניים ביום שלישי בעשר, ותוסיפי חלב וביצים לרשימת הקניות, ותזכירי לי להתקשר לדנה מחר בבוקר, ' +
  'ותעבירי את הפגישה של יום חמישי ליום שישי, וגם תגידי לי כמה נשאר לי בתקציב החודש';

const snapshot = { tasks: [], events: [], shopping: [], money: [], debts: [], budgets: {} } as unknown as Snapshot;

const input = (over: Partial<VoiceTurnInput> = {}): VoiceTurnInput => ({
  text: '',
  language: 'he',
  timezone: 'Asia/Jerusalem',
  now: new Date('2026-11-29T08:00:00+02:00'),
  history: [],
  snapshot,
  ...over,
});

const check = async (parts: { text: string; handledBy?: string }[], over: Partial<VoiceTurnInput> = {}) => {
  const actions: VoiceAction[] = [];
  const { content } = await executeToolCall('request_checklist', JSON.stringify({ parts }), input(over), actions);
  return { result: JSON.parse(content), actions };
};

const ran = (name: string, title?: string, ok = true): ToolCallRecord => ({ name, ...(title ? { title } : {}), ok });

describe('what counts as a long request', () => {
  it('more than 25 words, or several sentences or lines', () => {
    expect(isLongRequest(LONG)).toBe(true);
    expect(isLongRequest(Array(26).fill('מילה').join(' '))).toBe(true);
    expect(isLongRequest(Array(25).fill('מילה').join(' '))).toBe(false);
    expect(isLongRequest('תוסיפי חלב.\nותזכירי לי לקרוא לדנה.\nותקבעי פגישה')).toBe(true);
    expect(isLongRequest('תוסיפי חלב')).toBe(false);
    expect(isLongRequest('')).toBe(false);
    expect(isLongRequest(undefined)).toBe(false);
  });

  it('estimates the number of separate things as a floor', () => {
    expect(estimateParts('Add milk. Call Dana. Book the dentist')).toBe(3);
    expect(estimateParts('add milk and then call Dana')).toBe(2);
    expect(estimateParts('תוסיפי חלב וגם תקבעי פגישה')).toBe(2);
    expect(estimateParts('')).toBe(0);
  });
});

describe('request_checklist: the model\'s list against what ran', () => {
  const four = [
    { text: 'רופא שיניים ביום שלישי', handledBy: 'create_event' },
    { text: 'חלב וביצים ברשימה', handledBy: 'add_shopping_item' },
    { text: 'להתקשר לדנה', handledBy: 'create_task' },
    { text: 'להעביר את פגישת חמישי', handledBy: 'update_event' },
  ];

  it('everything done: says so, and nothing is listed as missing', async () => {
    const { result, actions } = await check(four, {
      request: LONG,
      calls: [
        ran('create_event', 'רופא שיניים'),
        ran('add_shopping_item', 'חלב'),
        ran('create_task', 'להתקשר לדנה'),
        ran('update_event', 'פגישה'),
      ],
    });
    expect(result.ok).toBe(true);
    expect(result.requestWasLong).toBe(true);
    expect(result.notDone).toEqual([]);
    expect(result.done).toBe(4);
    expect(result.instruction).toContain('Every part is accounted for');
    // A read tool: nothing is changed.
    expect(actions).toHaveLength(0);
  });

  it('a part claimed for a tool that never ran is NOT done', async () => {
    const { result } = await check(four, {
      request: LONG,
      calls: [ran('create_event', 'רופא שיניים'), ran('add_shopping_item', 'חלב'), ran('create_task', 'להתקשר לדנה')],
    });
    expect(result.notDone).toHaveLength(1);
    expect(result.notDone[0].part).toBe('להעביר את פגישת חמישי');
    expect(result.notDone[0].why).toContain('update_event was not called');
    expect(result.instruction).toContain('NOT done');
    expect(result.instruction).toContain('להעביר את פגישת חמישי');
    expect(result.instruction).toContain('Do not say everything is done');
  });

  it('a part with no tool and no reason is not done', async () => {
    const { result } = await check([{ text: 'התקציב' }, { text: 'חלב', handledBy: 'add_shopping_item' }], {
      request: LONG,
      calls: [ran('add_shopping_item', 'חלב')],
    });
    expect(result.notDone.map((n: { part: string }) => n.part)).toEqual(['התקציב']);
  });

  it('a call the server refused does not count as done', async () => {
    const { result } = await check([{ text: 'רופא שיניים', handledBy: 'create_event' }], {
      request: LONG,
      calls: [ran('create_event', 'רופא שיניים', false)],
    });
    expect(result.notDone[0].why).toContain('refused');
  });

  it('two parts for one tool need two calls of it', async () => {
    const parts = [
      { text: 'חלב', handledBy: 'add_shopping_item' },
      { text: 'ביצים', handledBy: 'add_shopping_item' },
    ];
    const one = await check(parts, { request: LONG, calls: [ran('add_shopping_item', 'חלב')] });
    expect(one.result.notDone).toHaveLength(1);
    const two = await check(parts, { request: LONG, calls: [ran('add_shopping_item', 'חלב'), ran('add_shopping_item', 'ביצים')] });
    expect(two.result.notDone).toEqual([]);
  });

  it('"asked" and "answered" are accounted for, and the open question is named', async () => {
    const { result } = await check(
      [
        { text: 'באיזו שעה הרופא?', handledBy: 'asked' },
        { text: 'כמה נשאר בתקציב', handledBy: 'answered' },
      ],
      { request: LONG, calls: [] },
    );
    expect(result.notDone).toEqual([]);
    expect(result.waitingOnUser).toEqual(['באיזו שעה הרופא?']);
    expect(result.instruction).toContain('ask the question that is still open');
  });

  it('notices when the model listed fewer parts than the request seems to hold', async () => {
    const { result } = await check([{ text: 'חלב', handledBy: 'add_shopping_item' }], {
      request: LONG,
      calls: [ran('add_shopping_item', 'חלב')],
    });
    expect(result.instruction).toContain('separate things');
    expect(result.instruction).toContain('you listed 1');
  });

  it('a text turn: the request is its own text', async () => {
    const { result } = await check([{ text: 'x', handledBy: 'create_task' }], { text: LONG, calls: [] });
    expect(result.requestWasLong).toBe(true);
    expect(result.notDone).toHaveLength(1);
  });

  it('without the request text (an older build) it still checks her own list', async () => {
    const { result } = await check([{ text: 'x' }]);
    expect(result.note).toContain('did not send the request text');
    expect(result.notDone).toHaveLength(1);
  });

  it('rejects an empty list', async () => {
    const actions: VoiceAction[] = [];
    const { content } = await executeToolCall('request_checklist', JSON.stringify({ parts: [] }), input(), actions);
    expect(JSON.parse(content).error).toBe('Invalid arguments');
  });
});

describe('the ledger the server builds for a text turn', () => {
  it('describeCall reads the entry a call was about, and whether it was accepted', () => {
    expect(describeCall('add_shopping_item', '{"name":"חלב"}', '{"ok":true}')).toEqual({ name: 'add_shopping_item', title: 'חלב', ok: true });
    expect(describeCall('create_event', '{"title":"x"}', '{"ok":false,"error":"clash"}').ok).toBe(false);
    expect(describeCall('delete_task', '{"id":"1","matchTitle":"לקנות חלב"}', 'not json')).toEqual({
      name: 'delete_task',
      title: 'לקנות חלב',
      ok: true,
    });
    expect(describeCall('end_of_day', '{}', '{"ok":true}')).toEqual({ name: 'end_of_day', ok: true });
  });
});

describe('the ledger the phone keeps for a live conversation', () => {
  const history = [
    { role: 'user', content: 'שלום' },
    { role: 'assistant', content: 'היי' },
    { role: 'user', content: 'בקשה ארוכה' },
  ];

  it('counts what the user has said and finds the last of it', () => {
    expect(userTurnCount(history)).toBe(2);
    expect(lastUserText(history)).toBe('בקשה ארוכה');
    expect(lastUserText([])).toBe('');
  });

  it('keeps the calls of one turn and starts afresh on the next', () => {
    let l = emptyLedger();
    l = recordCall(l, 2, { name: 'create_event', title: 'x', ok: true });
    l = recordCall(l, 2, { name: 'add_shopping_item', ok: true });
    expect(callsForTurn(l, 2).map((c) => c.name)).toEqual(['create_event', 'add_shopping_item']);
    // The user spoke again: the old calls are not part of this request.
    expect(callsForTurn(l, 3)).toEqual([]);
    l = recordCall(l, 3, { name: 'plan_week', ok: true });
    expect(callsForTurn(l, 3).map((c) => c.name)).toEqual(['plan_week']);
    expect(callsForTurn(l, 2)).toEqual([]);
  });

  it('never grows without bound', () => {
    let l = emptyLedger();
    for (let i = 0; i < 100; i++) l = recordCall(l, 1, { name: `t${i}`, ok: true });
    expect(l.calls).toHaveLength(40);
    expect(l.calls.at(-1)!.name).toBe('t99');
  });

  it('reads the title from the arguments the same way the server does', () => {
    expect(callTitle({ title: ' a ' })).toBe('a');
    expect(callTitle({ name: 'חלב', quantity: '2' })).toBe('חלב');
    expect(callTitle({ matchTitle: 'm' })).toBe('m');
    expect(callTitle({ amount: 5 })).toBeUndefined();
  });

  it('only an explicit ok:false is a refusal', () => {
    expect(resultOk('{"ok":false}')).toBe(false);
    expect(resultOk('{"ok":true}')).toBe(true);
    expect(resultOk('{"waitingForApproval":true}')).toBe(true);
    expect(resultOk('garbage')).toBe(true);
  });
});

describe('the tool and the rule', () => {
  it('is offered to the live model with its schema, and the prompt says when to call it', () => {
    expect(ACTION_TOOLS.map((t) => t.function.name)).toContain('request_checklist');
    const decl = liveFunctionDeclarations().find((d) => d.name === 'request_checklist') as { parametersJsonSchema: { required: string[] } };
    expect(decl.parametersJsonSchema.required).toEqual(['parts']);
    const prompt = buildSystemPrompt({ language: 'he', timezone: 'Asia/Jerusalem', now: new Date(), snapshot });
    expect(prompt).toContain('LONG OR COMPLICATED REQUESTS');
    expect(prompt).toContain('request_checklist');
    expect(LIVE_RULES.join('\n')).toContain('request_checklist');
  });
});
