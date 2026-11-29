/**
 * The two finance cards the handlers draw on their own.
 *
 * Savings goal: the deadline task sat at 10:00 in summer-time months (a fixed
 * +02:00), money dated after today counted towards the user's net, a second
 * goal was judged against the whole net as if the first did not exist, and
 * the card's English "Recent net" read like this goal's own figure.
 *
 * Budget: the card was sent with formatted strings where the app expects
 * numbers, so the app dropped every row and the card never appeared.
 */
import { describe, it, expect } from 'vitest';
import {
  answerBudgetAlert,
  answerCreateSavingsGoal,
  type Snapshot,
  type VoiceAction,
  type VoiceTurnInput,
} from '../src/modules/voice/agent.js';

const ZONE = 'Asia/Jerusalem';
// Sun 2026-11-29 12:00 in Jerusalem (UTC+2 in winter).
const NOW = new Date('2026-11-29T10:00:00Z');

function snapshot(): Snapshot {
  return { tasks: [], events: [], shopping: [], money: [], debts: [], budgets: {}, currency: 'ILS' };
}

function input(overrides: Partial<VoiceTurnInput> = {}): VoiceTurnInput {
  return { text: '', language: 'he', timezone: ZONE, now: NOW, history: [], snapshot: snapshot(), ...overrides };
}

function save(args: Record<string, unknown>, inp: VoiceTurnInput) {
  const actions: VoiceAction[] = [];
  const result = JSON.parse(answerCreateSavingsGoal(args, inp, actions));
  const task = actions.find((a) => a.tool === 'create_task')!;
  const card = actions.find((a) => a.tool === 'present_summary')!;
  return { result, task, card };
}

const GOAL = { title: 'חופשה', targetAmount: 12000, deadline: '2027-04-15' };

describe('create_savings_goal', () => {
  it('puts an April deadline at 09:00 Israel summer time', () => {
    const { task } = save(GOAL, input());
    expect(task.arguments.dueAt).toBe('2027-04-15T09:00:00+03:00');
  });

  it('puts a winter deadline at 09:00 +02:00', () => {
    const { task } = save({ ...GOAL, deadline: '2027-01-15' }, input());
    expect(task.arguments.dueAt).toBe('2027-01-15T09:00:00+02:00');
  });

  it('labels the card in Hebrew and says the net is the overall one', () => {
    const { card } = save(GOAL, input());
    const stats = card.arguments.stats as Array<{ label: string }>;
    expect(stats.map((s) => s.label)).toEqual(['יעד', 'נחסך', 'נותר', 'נדרש בחודש']);
    const highlights = card.arguments.highlights as string[];
    expect(highlights.some((h) => h.includes('הנטו שלך בחודשים האחרונים'))).toBe(true);
  });

  it('keeps English labels for an English turn', () => {
    const { card } = save(GOAL, input({ language: 'en' }));
    const stats = card.arguments.stats as Array<{ label: string }>;
    expect(stats.map((s) => s.label)).toEqual(['Target', 'Saved', 'Remaining', 'Per month']);
  });

  it('leaves money dated after today out of the net', () => {
    const snap = snapshot();
    snap.money.push(
      { id: '1', kind: 'income', description: 'salary', amount: 10000, date: '2026-11-10' },
      { id: '2', kind: 'expense', description: 'rent', amount: 4000, date: '2026-11-01' },
      // Entered ahead of payday: not money the user has had yet.
      { id: '3', kind: 'income', description: 'salary', amount: 10000, date: '2026-12-10' },
    );
    const { result } = save(GOAL, input({ snapshot: snap }));
    expect(result.goal.recentNetPerMonth).toBe(3000);
  });

  it('judges a new goal against what other open goals already take', () => {
    const snap = snapshot();
    snap.money.push({ id: '1', kind: 'income', description: 'salary', amount: 12000, date: '2026-11-10' });
    // Net 6000/mo; this goal needs about 2600/mo, so alone it is realistic.
    expect(save(GOAL, input({ snapshot: snap })).result.goal.realistic).toBe(true);

    snap.tasks.push({
      id: 'g1',
      title: 'רכב — יעד חיסכון',
      notes: 'Savings goal.\nTarget: 40000 ILS\nAlready saved: 0 ILS\nDeadline: 2027-06-01 (184 days)\nNeeded per month: 5000 ILS\nRecent net/month: 6000 ILS',
      dueAt: '2027-06-01T09:00:00+03:00',
      isDone: false,
      postponeCount: 0,
    });
    const { result } = save(GOAL, input({ snapshot: snap }));
    expect(result.goal.committedToOtherGoalsPerMonth).toBe(5000);
    expect(result.goal.realistic).toBe(false);
  });

  it('ignores a savings goal that is already done', () => {
    const snap = snapshot();
    snap.tasks.push({
      id: 'g1',
      title: 'רכב — יעד חיסכון',
      notes: 'Savings goal.\nNeeded per month: 5000 ILS',
      isDone: true,
      postponeCount: 0,
    });
    const { result } = save(GOAL, input({ snapshot: snap }));
    expect(result.goal.committedToOtherGoalsPerMonth).toBe(0);
  });
});

describe('budget_alert card', () => {
  it('sends numeric spent and limit the app can draw', () => {
    const snap = snapshot();
    snap.budgets = { food: 500, fun: 200 };
    snap.money.push(
      { id: '1', kind: 'expense', description: 'market', amount: 320.5, date: '2026-11-20', category: 'food' },
    );
    const actions: VoiceAction[] = [];
    answerBudgetAlert({}, input({ snapshot: snap }), actions);
    const card = actions.find((a) => a.tool === 'present_budget')!;
    expect(card.arguments.title).toBe('תקציב');
    const cats = card.arguments.categories as Array<{ name: string; spent: unknown; limit: unknown }>;
    expect(cats).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'food', spent: 320.5, limit: 500 }),
        expect.objectContaining({ name: 'fun', spent: 0, limit: 200 }),
      ]),
    );
    for (const c of cats) {
      expect(typeof c.spent).toBe('number');
      expect(typeof c.limit).toBe('number');
    }
  });
});
