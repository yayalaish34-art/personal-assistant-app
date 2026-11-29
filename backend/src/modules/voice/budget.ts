import { z } from 'zod';

import { today } from './availability.js';
import type { Snapshot, VoiceAction, VoiceTurnInput } from './agent.js';

// The monthly budget and the payments that have not happened yet.
//
// Everything the user hears about "how much is left" is worked out HERE, from
// the snapshot, and handed to the model finished. Left to do the sum itself it
// subtracted what had been paid and forgot what was still due, and it said a
// payment "will go down now" about money that had not moved.
//
// Kept out of agent.ts on purpose: that file is large and shared, and all of
// this is one self-contained piece (tool definitions, argument schemas, the
// arithmetic, the prompt block and the card).

type MoneyRow = Snapshot['money'][number];

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Cents-safe: 0.1 + 0.2 must not reach the user as 0.30000000000000004. */
const round2 = (n: number) => Math.round(n * 100) / 100;

/** A row that is due but has not been paid. A row with no status is paid. */
export function isPlanned(row: { status?: string | null }): boolean {
  return row.status === 'planned';
}

/** Money that has actually moved — what every total and trend is made of. */
export function paidRows(snapshot: Pick<Snapshot, 'money'>): MoneyRow[] {
  return snapshot.money.filter((r) => !isPlanned(r));
}

// ─── Arithmetic ─────────────────────────────────────────────────────────────

export interface PlannedItem {
  id: string;
  description: string;
  amount: number;
  /** YYYY-MM-DD it is due. */
  date: string;
  kind: 'income' | 'expense';
  /** Due before today and still not paid. */
  overdue: boolean;
}

export interface BudgetStatus {
  month: string;
  /** Null when no budget was set for the month. */
  budget: number | null;
  /** Expenses already paid in the month. */
  spent: number;
  /** Expenses due in the month and not yet paid. */
  planned: number;
  /** budget − spent − planned; null without a budget. */
  remaining: number | null;
  /** The unpaid expenses due in the month, soonest first. */
  plannedItems: PlannedItem[];
  /** Unpaid expenses due after the month, soonest first. */
  later: PlannedItem[];
  /** Unpaid income due in the month (expected, not counted anywhere). */
  expectedIncome: number;
}

const byDue = (a: PlannedItem, b: PlannedItem) =>
  a.date.localeCompare(b.date) || a.description.localeCompare(b.description);

/** The month's budget against what was paid and what is still due. */
export function computeBudgetStatus(
  snapshot: Pick<Snapshot, 'money'> & { monthBudgets?: Record<string, number> | null },
  month: string,
  todayStr: string,
): BudgetStatus {
  const budgetRaw = snapshot.monthBudgets?.[month];
  const budget = typeof budgetRaw === 'number' && budgetRaw > 0 ? budgetRaw : null;

  let spent = 0;
  let planned = 0;
  let expectedIncome = 0;
  const plannedItems: PlannedItem[] = [];
  const later: PlannedItem[] = [];

  for (const r of snapshot.money) {
    const inMonth = r.date.startsWith(month);
    if (!isPlanned(r)) {
      if (inMonth && r.kind === 'expense') spent += r.amount;
      continue;
    }
    const item: PlannedItem = {
      id: r.id,
      description: r.description,
      amount: r.amount,
      date: r.date,
      kind: r.kind,
      overdue: r.date < todayStr,
    };
    if (r.kind === 'income') {
      if (inMonth) expectedIncome += r.amount;
      continue;
    }
    if (inMonth) {
      planned += r.amount;
      plannedItems.push(item);
    } else if (r.date.slice(0, 7) > month) {
      later.push(item);
    }
  }

  plannedItems.sort(byDue);
  later.sort(byDue);

  return {
    month,
    budget,
    spent: round2(spent),
    planned: round2(planned),
    remaining: budget === null ? null : round2(budget - spent - planned),
    plannedItems,
    later: later.slice(0, 5),
    expectedIncome: round2(expectedIncome),
  };
}

// ─── Words ──────────────────────────────────────────────────────────────────

function moneyText(snapshot: Pick<Snapshot, 'currency'>) {
  const cur = snapshot.currency ? ` ${snapshot.currency}` : '';
  return (n: number) => `${round2(n)}${cur}`;
}

/** "Thu 3 Dec" for a plain YYYY-MM-DD, whatever zone the server is in. */
function dueLabel(day: string, locale: string): string {
  const [y, m, d] = day.split('-').map(Number);
  if (!y || !m || !d) return day;
  try {
    return new Intl.DateTimeFormat(locale, {
      timeZone: 'UTC',
      weekday: 'short',
      day: 'numeric',
      month: 'short',
    }).format(new Date(Date.UTC(y, m - 1, d, 12)));
  } catch {
    return day;
  }
}

function monthName(month: string, locale: string): string {
  const [y, m] = month.split('-').map(Number);
  try {
    return new Intl.DateTimeFormat(locale, { timeZone: 'UTC', month: 'long' }).format(
      new Date(Date.UTC(y!, m! - 1, 1, 12)),
    );
  } catch {
    return month;
  }
}

function shiftMonthKey(month: string, delta: number): string {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y!, m! - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * The prompt block: the month's budget, what is paid and what is still due,
 * every figure already added up. Empty when there is nothing to say.
 */
export function describeBudgetAndPlanned(
  snapshot: Snapshot,
  timezone: string,
  now: Date,
): string {
  const todayStr = today(timezone, now.getTime());
  const thisMonth = todayStr.slice(0, 7);
  const amt = moneyText(snapshot);
  const lines: string[] = [];

  for (const month of [thisMonth, shiftMonthKey(thisMonth, 1)]) {
    const s = computeBudgetStatus(snapshot, month, todayStr);
    if (s.budget === null && s.plannedItems.length === 0) continue;
    const parts =
      s.budget === null
        ? [`no monthly budget set`, `paid ${amt(s.spent)}`, `planned, NOT paid yet ${amt(s.planned)}`]
        : [
            `budget ${amt(s.budget)}`,
            `paid ${amt(s.spent)}`,
            `planned, NOT paid yet ${amt(s.planned)}`,
            `remaining ${amt(s.remaining ?? 0)}`,
          ];
    lines.push(`- ${month}: ${parts.join(', ')}`);
  }

  const unpaid = snapshot.money.filter(isPlanned).sort((a, b) => a.date.localeCompare(b.date));
  const planned = unpaid
    .slice(0, 30)
    .map(
      (r) =>
        `- [${r.id}] due ${r.date} (${dueLabel(r.date, 'en-US')}${r.date < todayStr ? ', OVERDUE' : ''}) ${r.kind === 'income' ? '+' : '-'}${amt(r.amount)} ${r.description}${r.category ? ` (${r.category})` : ''}`,
    );

  if (lines.length === 0 && planned.length === 0) return '';
  return [
    'MONTHLY BUDGET (already added up — quote these, never compute them yourself):',
    ...(lines.length ? lines : ['- (no monthly budget set)']),
    'PLANNED PAYMENTS — due but NOT paid yet. This money has NOT left the account: never say it was spent or that a balance "went down" because of it. Say "planned" or "due on <date>". Use these ids for mark_paid when the user says they paid one:',
    ...(planned.length ? planned : ['- (none)']),
  ].join('\n');
}

// ─── Tool: budget_status ────────────────────────────────────────────────────

/**
 * Answers "how much is left" from the snapshot, and puts a card on screen.
 *
 * Returns null when there is nothing monthly to report on (no monthly budget,
 * nothing planned) but the user has per-category budgets — the pacing check
 * `budget_alert` is the right answer then, and the caller falls back to it.
 */
export function answerBudgetStatus(
  args: Record<string, unknown>,
  input: VoiceTurnInput,
  actions: VoiceAction[],
): string | null {
  const todayStr = today(input.timezone, input.now.getTime());
  const month =
    typeof args.month === 'string' && MONTH_RE.test(args.month) ? args.month : todayStr.slice(0, 7);
  const s = computeBudgetStatus(input.snapshot, month, todayStr);

  const hasCategoryBudgets = Object.values(input.snapshot.budgets ?? {}).some((v) => v > 0);
  if (s.budget === null && s.plannedItems.length === 0 && s.later.length === 0 && hasCategoryBudgets) {
    return null;
  }

  const he = input.language === 'he';
  const locale = he ? 'he-IL' : 'en-US';
  const amt = moneyText(input.snapshot);
  const label = monthName(month, locale);

  const itemText = (i: PlannedItem) =>
    he
      ? `${i.description} — ${amt(i.amount)} · עד ${dueLabel(i.date, locale)}${i.overdue ? ' (באיחור)' : ''}`
      : `${i.description} — ${amt(i.amount)} · due ${dueLabel(i.date, locale)}${i.overdue ? ' (overdue)' : ''}`;

  if (s.budget !== null || s.plannedItems.length > 0 || s.spent > 0) {
    const stats: Array<{ label: string; value: string; trend?: 'up' | 'down' | 'neutral' }> = [];
    if (s.budget !== null) stats.push({ label: he ? 'תקציב' : 'Budget', value: amt(s.budget) });
    stats.push({ label: he ? 'שולם' : 'Paid', value: amt(s.spent) });
    stats.push({ label: he ? 'מתוכנן (טרם שולם)' : 'Planned (not paid)', value: amt(s.planned) });
    if (s.remaining !== null) {
      stats.push({
        label: he ? 'נשאר' : 'Remaining',
        value: amt(s.remaining),
        trend: s.remaining < 0 ? 'down' : 'neutral',
      });
    }
    const highlights = [
      ...s.plannedItems.slice(0, 6).map(itemText),
      ...(s.plannedItems.length === 0 && s.later.length > 0
        ? s.later.slice(0, 3).map(itemText)
        : []),
    ];
    actions.push({
      tool: 'present_summary',
      arguments: {
        title: he ? `תקציב · ${label}` : `Budget · ${label}`,
        stats,
        ...(highlights.length ? { highlights } : {}),
      },
    });
  }

  const present = (i: PlannedItem) => ({
    id: i.id,
    description: i.description,
    amount: i.amount,
    amountText: amt(i.amount),
    dueDate: i.date,
    dueOn: dueLabel(i.date, 'en-US'),
    overdue: i.overdue,
  });

  return JSON.stringify({
    ok: true,
    month,
    budget: s.budget,
    budgetText: s.budget === null ? null : amt(s.budget),
    paid: s.spent,
    paidText: amt(s.spent),
    planned: s.planned,
    plannedText: amt(s.planned),
    remaining: s.remaining,
    remainingText: s.remaining === null ? null : amt(s.remaining),
    overBudget: s.remaining !== null && s.remaining < 0,
    plannedPayments: s.plannedItems.map(present),
    laterPlannedPayments: s.later.map(present),
    ...(s.budget === null
      ? {
          note: `No monthly budget is set for ${month}. Say what was paid and what is planned, and offer once to set one (set_monthly_budget).`,
        }
      : {}),
    instruction:
      'These figures are final and already on the user\'s screen as a card (do NOT call present_summary or present_budget). ' +
      'Quote them exactly as given — never add, subtract or round anything yourself. ' +
      'remaining = budget − paid − planned. ' +
      'Planned payments have NOT been paid: say "planned" or "due on <date>", and never say the money "went down", "was spent" or "left the account" for them. ' +
      'Lead with the remaining amount, then name the planned payments with their amounts and due dates. ' +
      'If the user says one has now been paid, call mark_paid with its id.',
  });
}

// ─── Gates ──────────────────────────────────────────────────────────────────

/**
 * `mark_paid` on something that is not waiting to be paid is a mistake worth
 * saying out loud: paying it again would put the same money in twice.
 */
export function reviewMarkPaid(snapshot: Snapshot, id: string): string | null {
  const row = snapshot.money.find((r) => r.id === id);
  if (row && !isPlanned(row)) {
    return JSON.stringify({
      ok: false,
      error: `"${row.description}" is already recorded as paid. Tell the user so instead of marking it again.`,
    });
  }
  return null;
}

/**
 * A payment dated in the future has not happened. Recorded as paid it would
 * count as spent today — so the model must say "planned" explicitly, and the
 * entry then waits to be marked paid.
 */
export function reviewMoneyEntryDate(
  action: VoiceAction,
  timezone: string,
  nowMs: number,
): string | null {
  if (action.tool !== 'add_money_entry') return null;
  const a = action.arguments;
  const date = typeof a.date === 'string' ? a.date : null;
  if (a.status === 'planned') {
    return date
      ? null
      : JSON.stringify({
          ok: false,
          error: 'A planned payment needs its due date. Ask the user when it is due, then call add_money_entry again with that date.',
        });
  }
  if (date && date > today(timezone, nowMs)) {
    return JSON.stringify({
      ok: false,
      error: `${date} has not come yet, so this has not been paid. Record it again with status "planned" and that due date (it then waits to be marked paid). Only record it as paid if the user said it already happened.`,
    });
  }
  return null;
}

// ─── Tool definitions and argument schemas ──────────────────────────────────

export const BUDGET_TOOLS = [
  {
    type: 'function' as const,
    function: {
      name: 'set_monthly_budget',
      description:
        'Set the user\'s overall spending budget for one calendar month — "תקציב לדצמבר 8,000", "a budget of 8,000 for December", "I want to spend at most 5,000 in March". This is the ONLY tool for a budget for a month: never a savings goal, never a task. An amount of 0 removes that month\'s budget. The change waits for the user\'s approval.',
      parameters: {
        type: 'object',
        properties: {
          month: {
            type: 'string',
            description:
              'YYYY-MM. Resolve a month name to the NEXT such month counting from today (in November, "December" is this year\'s December; in December, "January" is next year\'s).',
          },
          amount: {
            type: 'number',
            description: 'The budget for the whole month, a positive number. 0 removes it.',
          },
        },
        required: ['month', 'amount'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'mark_paid',
      description:
        'A planned payment has now been paid — "שילמתי לספק", "I paid the supplier". Turns a PLANNED entry into a paid one, dated today unless the user gave another day. The id must come from the PLANNED PAYMENTS list you were given. The change waits for the user\'s approval.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          matchTitle: {
            type: 'string',
            description: 'The description exactly as on the PLANNED PAYMENTS list.',
          },
          date: {
            type: 'string',
            description: 'YYYY-MM-DD it was paid. Omit for today.',
          },
        },
        required: ['id', 'matchTitle'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'budget_status',
      description:
        'How much of the monthly budget is left, and what is still to be paid. Computed in code: the monthly budget, what was already paid, the planned payments (each with its amount and due date) and the remaining amount — and a card goes on the screen. Call it for "כמה נשאר לי", "how much is left", "am I within budget", "what is still to pay this month", "what payments are planned". NEVER work these figures out yourself.',
      parameters: {
        type: 'object',
        properties: {
          month: {
            type: 'string',
            description: 'YYYY-MM. Omit for the current month.',
          },
        },
        required: [],
      },
    },
  },
];

export const BUDGET_ARG_SCHEMAS = {
  set_monthly_budget: z.object({
    month: z.string().regex(MONTH_RE, 'YYYY-MM'),
    amount: z.number().min(0).max(1_000_000_000).finite(),
  }),
  mark_paid: z.object({
    id: z.string().min(1),
    matchTitle: z.string().min(1),
    date: z.string().regex(DAY_RE, 'YYYY-MM-DD').optional(),
  }),
  budget_status: z.object({
    month: z.string().regex(MONTH_RE, 'YYYY-MM').optional(),
  }),
} as const;
