import { describe, expect, it } from 'vitest';

import {
  ACTION_TOOLS,
  buildSystemPrompt,
  detectForcedTool,
  executeToolCall,
  snapshotSchema,
  type Snapshot,
  type VoiceAction,
  type VoiceTurnInput,
} from '../src/modules/voice/agent.js';
import { LIVE_RULES } from '../src/modules/voice/gemini-live.js';
import {
  CHANGE_LOG_MAX,
  addEntries,
  dropWaiting,
  entriesFromItems,
  readLog,
  settleEntries,
  type ChangeLogEntry,
} from '../../frontend/src/lib/changeLog';

// "Did you save it?" was answered from the sound of the conversation — or by
// preparing the change a second time. Only the phone knows what became of the
// approval cards, so it keeps a short log and sends it; whats_done reads it back.

const NOW = new Date('2026-11-29T14:00:00+02:00');
const entry = (over: Partial<ChangeLogEntry> = {}): ChangeLogEntry => ({
  key: 'k',
  tool: 'create_event',
  verb: 'New event',
  title: 'Dentist',
  at: '2026-11-29T12:30:00+02:00',
  outcome: 'approved',
  ...over,
});

const input = (recentChanges: ChangeLogEntry[] | undefined, over: Partial<VoiceTurnInput> = {}): VoiceTurnInput => ({
  text: '',
  language: 'en',
  timezone: 'Asia/Jerusalem',
  now: NOW,
  history: [],
  snapshot: { tasks: [], events: [], shopping: [], money: [], debts: [], budgets: {}, recentChanges } as unknown as Snapshot,
  ...over,
});

const ask = async (args: Record<string, unknown>, i: VoiceTurnInput) => {
  const actions: VoiceAction[] = [];
  const { content } = await executeToolCall('whats_done', JSON.stringify(args), i, actions);
  return { result: JSON.parse(content), actions };
};

describe('whats_done', () => {
  it('answers from the record: what was saved, what was cancelled, what still waits', async () => {
    const { result, actions } = await ask(
      {},
      input([
        entry({ key: 'a', title: 'Dentist', outcome: 'approved', at: '2026-11-29T12:30:00+02:00' }),
        entry({ key: 'b', tool: 'delete_task', verb: 'Delete task', title: 'Buy milk', outcome: 'cancelled', at: '2026-11-29T12:40:00+02:00' }),
        entry({ key: 'c', tool: 'add_shopping_item', title: 'Eggs', outcome: 'waiting', at: '2026-11-29T13:50:00+02:00' }),
      ]),
    );
    expect(result.ok).toBe(true);
    expect(result).toMatchObject({ saved: 1, cancelled: 1, waiting: 1 });
    // Newest first.
    expect(result.changes.map((c: { title: string }) => c.title)).toEqual(['Eggs', 'Buy milk', 'Dentist']);
    expect(result.changes[0].status).toContain('NOT SAVED YET');
    expect(result.changes[1].status).toContain('NOT SAVED');
    expect(result.changes[2].status).toContain('SAVED');
    expect(result.changes[2].what).toBe('added an event');
    expect(result.changes[0].when).toBe('today');
    expect(result.instruction).toContain('do NOT call any tool that changes something');
    // It is a read tool: it prepares nothing and draws nothing.
    expect(actions).toHaveLength(0);
  });

  it('`since` lists only what came after it, by instant or by day', async () => {
    const log = [
      entry({ key: 'old', title: 'Old', at: '2026-11-27T10:00:00+02:00' }),
      entry({ key: 'mid', title: 'Mid', at: '2026-11-29T09:00:00+02:00' }),
      entry({ key: 'new', title: 'New', at: '2026-11-29T13:00:00+02:00' }),
    ];
    const byInstant = await ask({ since: '2026-11-29T10:00:00+02:00' }, input(log));
    expect(byInstant.result.changes.map((c: { title: string }) => c.title)).toEqual(['New']);
    const byDay = await ask({ since: '2026-11-29' }, input(log));
    expect(byDay.result.changes.map((c: { title: string }) => c.title)).toEqual(['New', 'Mid']);
    const none = await ask({ since: '2026-12-30' }, input(log));
    expect(none.result.changes).toEqual([]);
    expect(none.result.note).toContain('Nothing in the record after that time');
  });

  it('with no record at all it says so and does not offer to redo anything', async () => {
    const { result } = await ask({}, input(undefined));
    expect(result.ok).toBe(true);
    expect(result.changes).toEqual([]);
    expect(result.note).toContain('no record');
    expect(result.instruction).toContain('do NOT prepare anything');
  });

  it('in Hebrew each change carries the spoken time', async () => {
    const { result } = await ask({}, input([entry({ at: '2026-11-29T12:30:00+02:00' })], { language: 'he' }));
    expect(result.changes[0].spoken).toBe('שתים עשרה וחצי בצהריים');
  });

  it('is on offer, and the prompt forbids answering a status question with new changes', () => {
    expect(ACTION_TOOLS.map((t) => t.function.name)).toContain('whats_done');
    const prompt = buildSystemPrompt({ language: 'he', timezone: 'Asia/Jerusalem', now: NOW, snapshot: input([]).snapshot });
    expect(prompt).toContain('STATUS QUESTIONS');
    expect(prompt).toContain('NEVER answered by preparing new changes');
    expect(LIVE_RULES.join('\n')).toContain('whats_done');
  });

  it('a spoken status question is routed to it on the first round', () => {
    for (const said of ['מה עשית?', 'האם זה נשמר', 'מה שמרת לי היום', 'was it saved?', 'what did you do', 'did you save it']) {
      expect(detectForcedTool(said), said).toBe('whats_done');
    }
    // Ordinary requests are not.
    expect(detectForcedTool('תקבעי לי פגישה מחר')).toBeNull();
    expect(detectForcedTool('תשמרי את הפגישה')).toBeNull();
  });

  it('the snapshot accepts the log, and only its three outcomes', () => {
    const ok = snapshotSchema.parse({ recentChanges: [entry({ outcome: 'waiting' })] });
    expect(ok.recentChanges).toHaveLength(1);
    expect(() => snapshotSchema.parse({ recentChanges: [entry({ outcome: 'maybe' as never })] })).toThrow();
    // An older install sends none.
    expect(snapshotSchema.parse({}).recentChanges).toBeUndefined();
  });
});

describe('the log on the phone', () => {
  const rows = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      key: `r${i}`,
      action: { tool: 'create_task' },
      verb: 'New task',
      title: `T${i}`,
      detail: i % 2 ? 'Tue 1 Dec' : undefined,
    }));

  it('a card row becomes an entry with its verb, title and detail', () => {
    const [e] = entriesFromItems(rows(2).slice(1), 'waiting', '2026-11-29T10:00:00Z');
    expect(e).toEqual({
      key: 'r1',
      tool: 'create_task',
      verb: 'New task',
      title: 'T1',
      detail: 'Tue 1 Dec',
      at: '2026-11-29T10:00:00Z',
      outcome: 'waiting',
    });
  });

  it('waiting rows are settled by key; others and unknown keys are left alone', () => {
    let log = addEntries([], entriesFromItems(rows(3), 'waiting', '2026-11-29T10:00:00Z'));
    log = settleEntries(log, ['r0', 'nope'], 'approved', '2026-11-29T10:05:00Z');
    log = settleEntries(log, ['r2'], 'cancelled', '2026-11-29T10:06:00Z');
    const by = Object.fromEntries(log.map((e) => [e.key, e.outcome]));
    expect(by).toEqual({ r0: 'approved', r1: 'waiting', r2: 'cancelled' });
    // The settle moved the time, so it sorts as the newest.
    expect(log[0]!.key).toBe('r2');
  });

  it('keeps the last 20, newest first, one per key', () => {
    let log: ChangeLogEntry[] = [];
    for (let i = 0; i < 30; i++) {
      log = addEntries(log, [entry({ key: `k${i}`, title: `T${i}`, at: new Date(Date.UTC(2026, 10, 29, 10, i)).toISOString() })]);
    }
    expect(log).toHaveLength(CHANGE_LOG_MAX);
    expect(log[0]!.title).toBe('T29');
    expect(log.at(-1)!.title).toBe('T10');
    const again = addEntries(log, [entry({ key: 'k29', title: 'T29 again', at: '2026-11-29T23:00:00Z' })]);
    expect(again.filter((e) => e.key === 'k29')).toHaveLength(1);
  });

  it('after a restart a waiting row was never saved: it is not "waiting" any more', () => {
    const log = dropWaiting([entry({ outcome: 'waiting' }), entry({ key: 'z', outcome: 'approved' })]);
    expect(log.map((e) => e.outcome)).toEqual(['cancelled', 'approved']);
  });

  it('a stored value that is not a log reads as empty, and bad rows are skipped', () => {
    expect(readLog('nope')).toEqual([]);
    expect(readLog(null)).toEqual([]);
    expect(readLog([entry(), { key: 1 }, null, { ...entry(), outcome: 'maybe' }])).toEqual([entry()]);
  });
});
