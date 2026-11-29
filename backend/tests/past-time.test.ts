/**
 * A time that has already passed is asked about, not written. "Thursday at
 * nine" said on Thursday afternoon came back as this morning, and the dentist
 * was booked hours in the past without a word. The model is told the time is
 * over; it writes it only after the user says to keep it (`confirmedPast`).
 */
import { describe, it, expect } from 'vitest';
import {
  executeToolCall,
  type Snapshot,
  type VoiceAction,
  type VoiceTurnInput,
} from '../src/modules/voice/agent.js';

const ZONE = 'Asia/Jerusalem';
// Wed 2026-07-29 14:00 in Jerusalem (UTC+3 in summer).
const NOW = new Date('2026-07-29T11:00:00Z');

function snapshot(): Snapshot {
  return {
    tasks: [{ id: 't1', title: 'לשלם ארנונה', dueAt: '2026-07-28T10:00:00+03:00', isDone: false, postponeCount: 0 }],
    events: [],
    shopping: [],
    money: [],
    debts: [],
    budgets: {},
    currency: 'ILS',
  };
}

const input = (): VoiceTurnInput => ({
  text: '',
  language: 'he',
  timezone: ZONE,
  now: NOW,
  history: [],
  snapshot: snapshot(),
});

async function call(name: string, args: Record<string, unknown>) {
  const actions: VoiceAction[] = [];
  const { content } = await executeToolCall(name, JSON.stringify(args), input(), actions);
  return { result: JSON.parse(content), actions };
}

describe('an event at a time that has passed', () => {
  it('is not scheduled yesterday', async () => {
    const { result, actions } = await call('create_event', {
      title: 'רופא שיניים',
      startsAt: '2026-07-28T09:00:00+03:00',
    });
    expect(actions).toHaveLength(0);
    expect(result.ok).toBe(false);
    expect(result.needsConfirmation).toBe(true);
    expect(result.instruction).toContain('confirmedPast');
  });

  it('is not scheduled earlier today', async () => {
    const { result, actions } = await call('create_event', {
      title: 'רופא שיניים',
      startsAt: '2026-07-29T09:00:00+03:00',
    });
    expect(actions).toHaveLength(0);
    expect(result.error).toContain('today 09:00');
  });

  it('is scheduled once the user said to keep the past time', async () => {
    const { actions } = await call('create_event', {
      title: 'רופא שיניים',
      startsAt: '2026-07-29T09:00:00+03:00',
      confirmedPast: true,
    });
    expect(actions.map((a) => a.tool)).toEqual(['create_event']);
  });

  it('is scheduled later today', async () => {
    const { actions } = await call('create_event', {
      title: 'רופא שיניים',
      startsAt: '2026-07-29T18:00:00+03:00',
    });
    expect(actions.map((a) => a.tool)).toEqual(['create_event']);
  });

  it('lets "now" through even when the model rounds a minute back', async () => {
    const { actions } = await call('create_event', {
      title: 'שיחה',
      startsAt: '2026-07-29T13:58:00+03:00',
    });
    expect(actions.map((a) => a.tool)).toEqual(['create_event']);
  });
});

describe('a task at a time that has passed', () => {
  it('is not added earlier today', async () => {
    const { result, actions } = await call('create_task', {
      title: 'להתקשר לאמא',
      dueAt: '2026-07-29T10:00:00+03:00',
    });
    expect(actions).toHaveLength(0);
    expect(result.needsConfirmation).toBe(true);
    expect(result.instruction).toContain('confirmedPast');
  });

  it('is added with only today as its date', async () => {
    const { actions } = await call('create_task', { title: 'לשלם חשבון', dueAt: '2026-07-29T00:00:00+03:00' });
    expect(actions.map((a) => a.tool)).toEqual(['create_task']);
  });

  it('is added for the end of today', async () => {
    const { actions } = await call('create_task', { title: 'לשלם חשבון', dueAt: '2026-07-29T23:59:00+03:00' });
    expect(actions.map((a) => a.tool)).toEqual(['create_task']);
  });

  it('is not added with only yesterday as its date', async () => {
    const { actions, result } = await call('create_task', {
      title: 'לשלם חשבון',
      dueAt: '2026-07-28T00:00:00+03:00',
    });
    expect(actions).toHaveLength(0);
    expect(result.error).toContain('2026-07-28');
  });

  it('is not moved into the past, but can be with confirmedPast', async () => {
    const moved = await call('update_task', {
      id: 't1',
      matchTitle: 'לשלם ארנונה',
      dueAt: '2026-07-29T08:00:00+03:00',
    });
    expect(moved.actions).toHaveLength(0);

    const kept = await call('update_task', {
      id: 't1',
      matchTitle: 'לשלם ארנונה',
      dueAt: '2026-07-29T08:00:00+03:00',
      confirmedPast: true,
    });
    expect(kept.actions.map((a) => a.tool)).toEqual(['update_task']);
  });

  it('does not stop a rename of a task whose time is already past', async () => {
    const { actions } = await call('update_task', { id: 't1', matchTitle: 'לשלם ארנונה', title: 'ארנונה' });
    expect(actions.map((a) => a.tool)).toEqual(['update_task']);
  });
});
