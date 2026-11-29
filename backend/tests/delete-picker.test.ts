import { describe, expect, it } from 'vitest';

import {
  executeToolCall,
  type Snapshot,
  type VoiceAction,
  type VoiceTurnInput,
} from '../src/modules/voice/agent.js';

// "I want to delete tasks" took four tries to get a list to delete from: she
// asked "which ones?" in words, or showed the to-do checklist. The list now
// comes from the user's own rows, so its titles are real and a made-up id is
// simply not on it.

const NOW = new Date('2026-11-29T10:00:00Z');

function snapshot(): Snapshot {
  return {
    tasks: [
      { id: 't1', title: 'אימון כושר', dueAt: '2026-11-30T07:30:00+02:00', isDone: false },
      { id: 't2', title: 'לקנות מתנה לאמא', dueAt: '2026-11-29T18:00:00+02:00', isDone: false },
      { id: 't3', title: 'משימה שבוצעה', dueAt: null, isDone: true },
    ],
    events: [
      { id: 'e1', title: 'פגישה שעברה', startsAt: '2026-11-28T09:00:00+02:00', endsAt: '2026-11-28T10:00:00+02:00' },
      { id: 'e2', title: 'פגישה מחר', startsAt: '2026-11-30T09:00:00+02:00', endsAt: '2026-11-30T10:00:00+02:00' },
    ],
    shopping: [],
    money: [],
    debts: [],
    budgets: {},
    currency: 'ILS',
  } as Snapshot;
}

const input = (): VoiceTurnInput => ({
  text: '',
  language: 'he',
  timezone: 'Asia/Jerusalem',
  now: NOW,
  history: [],
  snapshot: snapshot(),
});

async function call(args: Record<string, unknown>) {
  const actions: VoiceAction[] = [];
  const { content } = await executeToolCall('present_delete_picker', JSON.stringify(args), input(), actions);
  return { result: JSON.parse(content), actions };
}

type Item = { id: string; label: string };
const items = (actions: VoiceAction[]) =>
  (actions.find((a) => a.tool === 'present_delete_picker')?.arguments.items ?? []) as Item[];

describe('the delete list', () => {
  it('lists every open task, by due date, with their real titles', async () => {
    const { result, actions } = await call({ kind: 'tasks' });
    expect(result.ok).toBe(true);
    expect(items(actions).map((i) => i.id)).toEqual(['t2', 't1']);
    expect(items(actions)[0]!.label).toBe('לקנות מתנה לאמא');
  });

  it('narrows to the ids she passed, and ignores ones that are not there', async () => {
    expect(items((await call({ kind: 'tasks', ids: ['t1'] })).actions).map((i) => i.id)).toEqual(['t1']);
    // A made-up id matches nothing: the whole list rather than an empty one.
    expect(items((await call({ kind: 'tasks', ids: ['nope'] })).actions)).toHaveLength(2);
  });

  it('offers only meetings still ahead', async () => {
    expect(items((await call({ kind: 'events' })).actions).map((i) => i.id)).toEqual(['e2']);
  });

  it('tells her the user picks on screen, and never to delete herself', async () => {
    const { result } = await call({ kind: 'tasks' });
    expect(result.instruction).toContain('do NOT call any delete tool');
  });

  it('asks one question first when there are many, and lists them all when asked', async () => {
    const many = snapshot();
    many.tasks = Array.from({ length: 20 }, (_, i) => ({
      id: `m${i}`,
      title: `משימה ${i}`,
      dueAt: null,
      isDone: false,
    })) as Snapshot['tasks'];
    const run = async (args: Record<string, unknown>) => {
      const actions: VoiceAction[] = [];
      const { content } = await executeToolCall(
        'present_delete_picker',
        JSON.stringify(args),
        { ...input(), snapshot: many },
        actions,
      );
      return { result: JSON.parse(content), actions };
    };
    const first = await run({ kind: 'tasks' });
    expect(first.result.needsNarrowing).toBe(true);
    expect(first.actions).toHaveLength(0);
    expect(items((await run({ kind: 'tasks', all: true })).actions)).toHaveLength(20);
    expect(items((await run({ kind: 'tasks', ids: ['m1', 'm2'] })).actions)).toHaveLength(2);
  });

  it('says so when there is nothing to delete', async () => {
    const { result, actions } = await call({ kind: 'shopping' });
    expect(result.empty).toBe(true);
    expect(actions).toHaveLength(0);
  });
});
