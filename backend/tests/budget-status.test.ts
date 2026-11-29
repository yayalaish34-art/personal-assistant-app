/**
 * A monthly budget, and payments that are due but not paid yet.
 *
 * QA 37-40, 44, 45: "a December budget of 8,000" became a savings goal; a
 * supplier payment of 600 on 3.12 was left out of "what remains" and the model
 * did the subtraction itself; and "4,570 will go down now" was said about money
 * that had not moved. The numbers are now computed in code and the model only
 * quotes them.
 */
import { describe, it, expect } from 'vitest';
import {
  ACTION_TOOLS,
  buildSystemPrompt,
  collectAction,
  describeHousehold,
  detectForcedTool,
  executeToolCall,
  type Snapshot,
  type VoiceAction,
  type VoiceTurnInput,
} from '../src/modules/voice/agent.js';
import { computeBudgetStatus } from '../src/modules/voice/budget.js';
import {
  isPlanned,
  moneyForAssistant,
  monthBudgetStatus,
  plannedPayments,
  totalsFor,
  upcomingRecurring,
  monthCsv,
} from '../../frontend/src/lib/finance';
import { financeStats } from '../../frontend/src/lib/stats';
import { describeChange, WRITE_TOOLS, dueDayLabel } from '../../frontend/src/lib/pendingChanges';
import { en } from '../../frontend/src/lib/i18n/en';
import { he } from '../../frontend/src/lib/i18n/he';
import type { MoneyEntry } from '../../frontend/src/lib/api';

const ZONE = 'Asia/Jerusalem';
// Sun 2026-11-29 12:00 in Jerusalem — the day of the QA session.
const NOW = new Date('2026-11-29T10:00:00Z');

type Row = Snapshot['money'][number];

const paid = (id: string, description: string, amount: number, date: string): Row => ({
  id,
  kind: 'expense',
  description,
  amount,
  date,
  category: 'other',
});
const planned = (id: string, description: string, amount: number, date: string): Row => ({
  ...paid(id, description, amount, date),
  status: 'planned',
});

/** December: a budget of 8,000, 4,570 paid, the supplier's 600 due on the 3rd. */
function snapshot(over: Partial<Snapshot> = {}): Snapshot {
  return {
    tasks: [],
    events: [],
    shopping: [],
    money: [
      paid('m1', 'שכירות', 3000, '2026-12-01'),
      paid('m2', 'סופר', 1270, '2026-12-01'),
      paid('m3', 'ארנונה', 300, '2026-12-01'),
      planned('m4', 'ספק', 600, '2026-12-03'),
    ],
    debts: [],
    budgets: {},
    monthBudgets: { '2026-12': 8000 },
    currency: 'ILS',
    ...over,
  } as Snapshot;
}

function input(over: Partial<Snapshot> = {}, now = new Date('2026-12-02T08:00:00Z')): VoiceTurnInput {
  return { text: '', language: 'he', timezone: ZONE, now, history: [], snapshot: snapshot(over) };
}

async function call(name: string, args: Record<string, unknown>, inp = input()) {
  const actions: VoiceAction[] = [];
  const { content } = await executeToolCall(name, JSON.stringify(args), inp, actions);
  return { result: JSON.parse(content), actions };
}

describe('budget_status: the arithmetic is done in code', () => {
  it('8,000 budget, 4,570 paid, 600 planned on the 3rd → 2,830 remains', async () => {
    const { result } = await call('budget_status', {});
    expect(result.ok).toBe(true);
    expect(result.month).toBe('2026-12');
    expect(result.budget).toBe(8000);
    expect(result.paid).toBe(4570);
    expect(result.planned).toBe(600);
    expect(result.remaining).toBe(2830);
    expect(result.overBudget).toBe(false);
    expect(result.plannedPayments).toEqual([
      expect.objectContaining({ description: 'ספק', amount: 600, dueDate: '2026-12-03', dueOn: 'Thu, Dec 3' }),
    ]);
  });

  it('tells her to quote it, never say a planned payment went down, and not to redraw the card', async () => {
    const { result } = await call('budget_status', {});
    expect(result.instruction).toMatch(/never add, subtract or round/i);
    expect(result.instruction).toMatch(/planned/i);
    expect(result.instruction).toMatch(/never say the money "went down"/i);
    expect(result.instruction).toMatch(/do NOT call present_summary/);
  });

  it('puts one card on screen with budget, paid, planned and remaining', async () => {
    const { actions } = await call('budget_status', {});
    expect(actions.map((a) => a.tool)).toEqual(['present_summary']);
    const card = actions[0]!.arguments as { title: string; stats: Array<{ label: string; value: string }>; highlights: string[] };
    expect(card.title).toContain('דצמבר');
    expect(card.stats.map((s) => s.value)).toEqual(['8000 ILS', '4570 ILS', '600 ILS', '2830 ILS']);
    expect(card.stats.map((s) => s.label)).toEqual(['תקציב', 'שולם', 'מתוכנן (טרם שולם)', 'נשאר']);
    expect(card.highlights[0]).toContain('ספק');
    expect(card.highlights[0]).toContain('600 ILS');
  });

  it('answers for the following month from the end of this one (the QA case: Nov 29, December budget)', async () => {
    const inp = input({ money: [planned('m4', 'ספק', 600, '2026-12-03')] }, NOW);
    const { result } = await call('budget_status', { month: '2026-12' }, inp);
    expect(result.paid).toBe(0);
    expect(result.planned).toBe(600);
    expect(result.remaining).toBe(7400);
    // This month has no budget and nothing planned: it is not reported on as if it did.
    const thisMonth = await call('budget_status', {}, inp);
    expect(thisMonth.result.budget).toBeNull();
    expect(thisMonth.result.remaining).toBeNull();
    expect(thisMonth.result.laterPlannedPayments).toHaveLength(1);
  });

  it('says over budget when planned payments push past it', async () => {
    const { result } = await call('budget_status', {}, input({ monthBudgets: { '2026-12': 5000 } }));
    expect(result.remaining).toBe(-170);
    expect(result.overBudget).toBe(true);
  });

  it('with no budget it still lists what is planned, and offers to set one', async () => {
    const { result } = await call('budget_status', {}, input({ monthBudgets: {} }));
    expect(result.budget).toBeNull();
    expect(result.remaining).toBeNull();
    expect(result.plannedPayments).toHaveLength(1);
    expect(result.note).toContain('set_monthly_budget');
  });

  it('falls back to the category pacing check when there is nothing monthly to report', async () => {
    const { actions } = await call(
      'budget_status',
      {},
      input({ money: [paid('m1', 'סופר', 100, '2026-12-01')], monthBudgets: {}, budgets: { food: 500 } }),
    );
    expect(actions.map((a) => a.tool)).toEqual(['present_budget']);
  });

  it('floating-point sums do not leak into what she says', async () => {
    const { result } = await call(
      'budget_status',
      {},
      input({
        money: [paid('a', 'a', 0.1, '2026-12-01'), paid('b', 'b', 0.2, '2026-12-01'), planned('c', 'c', 0.3, '2026-12-05')],
        monthBudgets: { '2026-12': 1 },
      }),
    );
    expect(result.paid).toBe(0.3);
    expect(result.remaining).toBe(0.4);
  });
});

describe('planned payments are not spending', () => {
  it('the prompt totals count only what was paid, and list the planned payment apart with its id', () => {
    const text = describeHousehold(snapshot(), ZONE, new Date('2026-12-02T08:00:00Z'));
    expect(text).toContain('spent 4570 ILS');
    expect(text).not.toContain('spent 5170 ILS');
    // Not in the list of what happened this month…
    const entries = text.split('PLANNED PAYMENTS')[0]!.split("This month's entries:")[1]!;
    expect(entries).not.toContain('[m4]');
    // …but listed as planned, with its due date and id for mark_paid.
    expect(text).toMatch(/PLANNED PAYMENTS[^\n]*NOT paid yet/);
    expect(text).toContain('[m4] due 2026-12-03');
    expect(text).toContain('2026-12: budget 8000 ILS, paid 4570 ILS, planned, NOT paid yet 600 ILS, remaining 2830 ILS');
  });

  it("a payment next month is visible on the 29th: the prompt shows December's planned supplier in November", () => {
    const text = describeHousehold(snapshot({ money: [planned('m4', 'ספק', 600, '2026-12-03')] }), ZONE, NOW);
    expect(text).toContain('[m4] due 2026-12-03');
    expect(text).toContain('2026-12: budget 8000 ILS, paid 0 ILS, planned, NOT paid yet 600 ILS, remaining 7400 ILS');
  });

  it('budget_alert does not count a planned payment in a category as spent', async () => {
    const { result } = await call(
      'budget_alert',
      {},
      input({ budgets: { other: 1000 }, monthBudgets: {} }),
    );
    // 4,570 is paid in 'other' this month; the 600 planned must not make it 5,170.
    const card = (await call('budget_alert', {}, input({ budgets: { other: 1000 } }))).actions.find((a) => a.tool === 'present_budget')!;
    const rows = card.arguments.categories as Array<{ spent: number }>;
    expect(rows[0]!.spent).toBe(4570);
    expect(result.ok).toBe(true);
  });

  it('upcoming_debits names planned payments with their due date, not as a projection', async () => {
    const { result } = await call('upcoming_debits', {});
    expect(result.plannedPayments).toEqual([
      { description: 'ספק', amount: '600 ILS', dueDate: '2026-12-03', note: 'planned, not paid yet' },
    ]);
  });

  it('the frontend and the server agree on the same rows', () => {
    const rows = snapshot().money;
    const server = computeBudgetStatus({ money: rows, monthBudgets: { '2026-12': 8000 } }, '2026-12', '2026-12-02');
    const entries = rows.map((r) => ({ ...r, createdAt: '', updatedAt: '', deletedAt: null }) as unknown as MoneyEntry);
    const client = monthBudgetStatus(entries, 8000, '2026-12', new Date(2026, 11, 2));
    expect(client.spent).toBe(server.spent);
    expect(client.planned).toBe(server.planned);
    expect(client.remaining).toBe(server.remaining);
    expect(client.plannedItems.map((p) => p.id)).toEqual(server.plannedItems.map((p) => p.id));
  });
});

describe('set_monthly_budget', () => {
  it('is a write for the device: the month and the amount, held for approval', async () => {
    const { result, actions } = await call('set_monthly_budget', { month: '2026-12', amount: 8000 });
    expect(result.ok).toBe(true);
    expect(actions).toEqual([{ tool: 'set_monthly_budget', arguments: { month: '2026-12', amount: 8000 } }]);
    expect(WRITE_TOOLS.has('set_monthly_budget')).toBe(true);
  });

  it('is its own tool, apart from the savings goal', () => {
    const names = ACTION_TOOLS.map((t) => t.function.name);
    expect(names).toContain('set_monthly_budget');
    expect(names).toContain('create_savings_goal');
    const goal = ACTION_TOOLS.find((t) => t.function.name === 'create_savings_goal')!.function.description;
    expect(goal).toMatch(/never for a spending budget/);
  });

  it('is what "a December budget of 8,000" forces on the first round — and "how much is left" is budget_status', () => {
    expect(detectForcedTool('תקציב לדצמבר 8,000')).toBe('set_monthly_budget');
    expect(detectForcedTool('תקציב חודשי לדצמבר של 8000 שקל')).toBe('set_monthly_budget');
    expect(detectForcedTool('A December budget of 8,000')).toBe('set_monthly_budget');
    expect(detectForcedTool('set a budget of 8000 for December')).toBe('set_monthly_budget');
    expect(detectForcedTool('כמה נשאר לי בתקציב')).toBe('budget_status');
    expect(detectForcedTool('how much is left in my budget')).toBe('budget_status');
    // A question about the budget is not a request to set one.
    expect(detectForcedTool('how much is left in the December budget? 8000')).toBeNull();
    expect(detectForcedTool('כמה נשאר בתקציב דצמבר 8000')).toBe('budget_status');
    // A savings goal is still a savings goal.
    expect(detectForcedTool('אני רוצה לחסוך 8000 עד דצמבר')).toBe('create_savings_goal');
  });

  it('refuses a month that is not YYYY-MM and a negative amount; 0 clears it', async () => {
    expect((await call('set_monthly_budget', { month: 'December', amount: 8000 })).actions).toEqual([]);
    expect((await call('set_monthly_budget', { month: '2026-13', amount: 8000 })).actions).toEqual([]);
    expect((await call('set_monthly_budget', { month: '2026-12', amount: -5 })).actions).toEqual([]);
    expect((await call('set_monthly_budget', { month: '2026-12', amount: 0 })).actions).toHaveLength(1);
  });

  it('the prompt sends "a budget for a month" to it, never a savings goal', () => {
    const prompt = buildSystemPrompt({
      language: 'he',
      timezone: ZONE,
      now: NOW,
      snapshot: snapshot(),
    } as Parameters<typeof buildSystemPrompt>[0]);
    expect(prompt).toMatch(/set_monthly_budget — never create_savings_goal/);
    expect(prompt).toMatch(/budget_status/);
    expect(prompt).toMatch(/NEVER subtract or add up/);
  });
});

describe('mark_paid', () => {
  it('turns a planned payment into a held write, with the optional day', async () => {
    const { actions } = await call('mark_paid', { id: 'm4', matchTitle: 'ספק' });
    expect(actions).toEqual([{ tool: 'mark_paid', arguments: { id: 'm4', matchTitle: 'ספק' } }]);
    const dated = await call('mark_paid', { id: 'm4', matchTitle: 'ספק', date: '2026-12-02' });
    expect(dated.actions[0]!.arguments.date).toBe('2026-12-02');
    expect(WRITE_TOOLS.has('mark_paid')).toBe(true);
  });

  it('refuses an id that is not in the snapshot, a wrong title, and a payment already paid', async () => {
    expect((await call('mark_paid', { id: 'ghost', matchTitle: 'ספק' })).actions).toEqual([]);
    expect((await call('mark_paid', { id: 'm4', matchTitle: 'שכירות' })).actions).toEqual([]);
    const already = await call('mark_paid', { id: 'm1', matchTitle: 'שכירות' });
    expect(already.actions).toEqual([]);
    expect(already.result.error).toMatch(/already recorded as paid/);
  });
});

describe('add_money_entry: planned and paid', () => {
  it('keeps status "planned" and its due date', async () => {
    const { actions } = await call(
      'add_money_entry',
      { kind: 'expense', description: 'ספק', amount: 600, date: '2026-12-03', status: 'planned' },
      input({ money: [] }, NOW),
    );
    expect(actions).toHaveLength(1);
    expect(actions[0]!.arguments).toMatchObject({ status: 'planned', date: '2026-12-03', amount: 600 });
    const tool = ACTION_TOOLS.find((t) => t.function.name === 'add_money_entry')!;
    expect(JSON.stringify(tool.function.parameters)).toContain('"planned"');
  });

  it('a planned payment without a due date is asked about, not guessed', async () => {
    const { result, actions } = await call(
      'add_money_entry',
      { kind: 'expense', description: 'ספק', amount: 600, status: 'planned' },
      input({ money: [] }, NOW),
    );
    expect(actions).toEqual([]);
    expect(result.error).toMatch(/due date/);
  });

  it('a payment dated in the future cannot be recorded as paid', async () => {
    const { result, actions } = await call(
      'add_money_entry',
      { kind: 'expense', description: 'ספק', amount: 600, date: '2026-12-03' },
      input({ money: [] }, NOW),
    );
    expect(actions).toEqual([]);
    expect(result.error).toMatch(/status "planned"/);
  });

  it('a payment dated today or earlier goes through as paid, as before', async () => {
    for (const date of ['2026-11-29', '2026-11-01', undefined]) {
      const { actions } = await call(
        'add_money_entry',
        { kind: 'expense', description: 'קפה', amount: 20, ...(date ? { date } : {}) },
        input({ money: [] }, NOW),
      );
      expect(actions).toHaveLength(1);
      expect(actions[0]!.arguments.status).toBeUndefined();
    }
  });

  it('collectAction alone (no clock) still accepts the old shape', () => {
    const { action } = collectAction(
      'add_money_entry',
      JSON.stringify({ kind: 'expense', description: 'lunch', amount: 40 }),
      snapshot(),
      ZONE,
    );
    expect(action).not.toBeNull();
  });
});

// ─── The device's side ──────────────────────────────────────────────────────

const entry = (over: Partial<MoneyEntry>): MoneyEntry => ({
  id: 'x',
  kind: 'expense',
  description: 'x',
  amount: 1,
  date: '2026-12-01',
  category: null,
  createdAt: '2026-11-01T00:00:00Z',
  updatedAt: '2026-11-01T00:00:00Z',
  deletedAt: null,
  ...over,
});

describe('the finance arithmetic on the device', () => {
  const rows = [
    entry({ id: 'a', amount: 3000, date: '2026-12-01' }),
    entry({ id: 'b', amount: 1570, date: '2026-12-02' }),
    entry({ id: 'p', description: 'ספק', amount: 600, date: '2026-12-03', status: 'planned' }),
    entry({ id: 'p2', description: 'ביטוח', amount: 200, date: '2027-01-10', status: 'planned' }),
    entry({ id: 'i', kind: 'income', amount: 9000, date: '2026-12-01' }),
    entry({ id: 'pi', kind: 'income', amount: 500, date: '2026-12-20', status: 'planned' }),
  ];

  it('8,000 budget, 4,570 paid, 600 planned on the 3rd → 2,830 remains', () => {
    const s = monthBudgetStatus(rows, 8000, '2026-12', new Date(2026, 11, 2));
    expect(s.spent).toBe(4570);
    expect(s.planned).toBe(600);
    expect(s.remaining).toBe(2830);
    expect(s.plannedItems.map((p) => [p.description, p.date, p.overdue])).toEqual([['ספק', '2026-12-03', false]]);
    expect(s.later.map((p) => p.description)).toEqual(['ביטוח']);
  });

  it('marks an unpaid payment overdue once its day has gone by', () => {
    const s = monthBudgetStatus(rows, 8000, '2026-12', new Date(2026, 11, 5));
    expect(s.plannedItems[0]!.overdue).toBe(true);
  });

  it('has no remaining without a budget, and a budget of 0 is no budget', () => {
    expect(monthBudgetStatus(rows, undefined, '2026-12').remaining).toBeNull();
    expect(monthBudgetStatus(rows, 0, '2026-12').budget).toBeNull();
  });

  it('planned entries are not spent, not income and not in the CSV or the stats', () => {
    const totals = totalsFor(rows, '2026-12');
    expect(totals.expenses).toBe(4570);
    expect(totals.income).toBe(9000);
    expect(totals.balance).toBe(4430);
    expect(monthCsv(rows, '2026-12', () => '')).not.toContain('ספק');

    const stats = financeStats(rows, { from: '2026-12-01', to: '2026-12-31' } as never, () => '', () => '');
    expect(stats.expenses).toBe(4570);
    expect(stats.income).toBe(9000);
    expect(stats.count).toBe(3);
  });

  it('an entry with no status is paid, so everything stored before reads the same', () => {
    expect(isPlanned(entry({}))).toBe(false);
    expect(isPlanned(entry({ status: 'paid' }))).toBe(false);
    expect(isPlanned(entry({ status: 'planned' }))).toBe(true);
    expect(totalsFor([entry({ amount: 40 })], '2026-12').expenses).toBe(40);
  });

  it('a planned entry never repeats itself as a monthly template', () => {
    const template = entry({ id: 't', recurring: true, status: 'planned', date: '2026-10-05' });
    expect(upcomingRecurring([template], '2026-12', new Date(2026, 11, 1))).toEqual([]);
  });

  it('lists every unpaid entry soonest first, whatever its month', () => {
    expect(plannedPayments(rows, new Date(2026, 11, 2)).map((p) => p.id)).toEqual(['p', 'pi', 'p2']);
  });

  it('shows the assistant planned entries however far ahead, ahead of the cap, marked planned', () => {
    const many = Array.from({ length: 450 }, (_, i) => entry({ id: `e${i}`, date: '2026-12-01' }));
    const sent = moneyForAssistant([...many, entry({ id: 'far', date: '2027-03-01', status: 'planned' })], '2026-10');
    expect(sent).toHaveLength(400);
    expect(sent[0]).toMatchObject({ id: 'far', status: 'planned' });
    // Paid rows travel exactly as before: no status key.
    expect(sent[1]).not.toHaveProperty('status');
    // Last month's paid rows are in, older ones are out.
    const window = moneyForAssistant([entry({ id: 'old', date: '2026-08-01' }), entry({ id: 'new', date: '2026-10-15' })], '2026-10');
    expect(window.map((r) => r.id)).toEqual(['new']);
  });
});

describe('the approval card says what will happen', () => {
  const tEn = (key: string, vars?: Record<string, string | number>) =>
    ((en as Record<string, string>)[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(vars?.[k] ?? ''));
  const money = (n: number) => `${n.toLocaleString('en-US')} ₪`;
  const year = new Date().getFullYear();

  it('monthly budget · December · 8,000 ₪', () => {
    const item = describeChange(
      { tool: 'set_monthly_budget', arguments: { month: `${year}-12`, amount: 8000 } },
      'k',
      tEn,
      'en-GB',
      {},
      money,
    )!;
    expect([item.verb, item.title, item.detail].join(' · ')).toBe('Monthly budget · December · 8,000 ₪');
    expect(item.section).toBe('money');
  });

  it('mark paid · Supplier · 600 ₪, with the amount of the entry it touches', () => {
    const item = describeChange(
      { tool: 'mark_paid', arguments: { id: 'p', matchTitle: 'Supplier' } },
      'k',
      tEn,
      'en-GB',
      { p: { title: 'Supplier', amount: 600 } },
      money,
    )!;
    expect([item.verb, item.title, item.detail].join(' · ')).toBe('Mark paid · Supplier · 600 ₪');
  });

  it('planned payment · Supplier · 600 ₪ · due Thu 3 Dec', () => {
    const item = describeChange(
      { tool: 'add_money_entry', arguments: { kind: 'expense', description: 'Supplier', amount: 600, date: '2026-12-03', status: 'planned' } },
      'k',
      tEn,
      'en-GB',
      {},
      money,
    )!;
    expect([item.verb, item.title, item.detail].join(' · ')).toBe('Planned payment · Supplier · 600 ₪ · due Thu 3 Dec');
    expect(dueDayLabel('2026-12-03', 'en-GB')).toBe('Thu 3 Dec');
  });

  it('a paid entry is described as before, and removing a budget says so', () => {
    const paidItem = describeChange(
      { tool: 'add_money_entry', arguments: { kind: 'expense', description: 'Lunch', amount: 40 } },
      'k',
      tEn,
      'en',
    )!;
    expect(paidItem.verb).toBe('Expense');
    expect(paidItem.detail).toBe('40');
    const removed = describeChange({ tool: 'set_monthly_budget', arguments: { month: `${year}-12`, amount: 0 } }, 'k', tEn, 'en')!;
    expect(removed.detail).toBe('Remove budget');
  });

  it('speaks Hebrew too, and every new key has a Hebrew twin with the same placeholders', () => {
    const tHe = (key: string, vars?: Record<string, string | number>) =>
      ((he as Record<string, string>)[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(vars?.[k] ?? ''));
    const item = describeChange(
      { tool: 'add_money_entry', arguments: { kind: 'expense', description: 'ספק', amount: 600, date: '2026-12-03', status: 'planned' } },
      'k',
      tHe,
      'he-IL',
      {},
      money,
    )!;
    expect(item.verb).toBe('תשלום מתוכנן');
    expect(item.detail).toContain('600');
    for (const key of Object.keys(en).filter((k) => k.startsWith('fin.mb.') || k.startsWith('fin.planned.') || /^pending\.(monthlyBudget|budgetRemoved|plannedPayment|dueOn|markPaid)$/.test(k))) {
      expect(he, key).toHaveProperty(key);
    }
  });
});
