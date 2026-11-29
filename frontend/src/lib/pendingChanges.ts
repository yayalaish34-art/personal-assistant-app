// What a change she prepared will do, in the app's own words.
//
// Nothing she decides is written until the user approves it (see
// useVoiceSession). The card that asks shows each change as built here from
// the change itself — its title, day and time — never from what she said
// about it, so "I booked the workouts" cannot stand in for what is actually
// about to happen.
//
// No React Native imports: the backend's tests import this file directly.
// Words come in as a function so the screen can pass its translations.

import { describeRecurrence, readRecurrence } from './series';

export interface PendingAction {
  tool: string;
  arguments: Record<string, unknown>;
}

/** Where in the app the change lands, for the chip beside it. */
export type PendingSection = 'calendar' | 'tasks' | 'shopping' | 'money' | 'debts';

export interface PendingItem {
  key: string;
  action: PendingAction;
  /**
   * Every change this row stands for, when it is more than `action`: a series
   * of events is one row on the card and all its occurrences when approved.
   */
  actions?: PendingAction[];
  section: PendingSection;
  /** "New event", "Delete task"… — already translated. */
  verb: string;
  /** The entry's own name. */
  title: string;
  /** Day and time, amount, quantity — whatever says which one it is. */
  detail?: string;
}

/** Tools that change the user's data. Everything else is a card or a lookup. */
export const WRITE_TOOLS = new Set([
  'create_event',
  'update_event',
  'delete_event',
  'create_task',
  'update_task',
  'complete_task',
  'delete_task',
  'add_shopping_item',
  'check_shopping_item',
  'remove_shopping_item',
  'add_money_entry',
  'delete_money_entry',
  'set_monthly_budget',
  'mark_paid',
  'add_debt',
  'settle_debt',
]);

type Words = (key: string, vars?: Record<string, string | number>) => string;

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/** "10:00" in the given language; '' for anything that is not a time. */
export function timeLabel(iso: unknown, tag: string): string {
  if (typeof iso !== 'string' || !iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  try {
    return new Intl.DateTimeFormat(tag, { hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
  } catch {
    return '';
  }
}

/** "Tue 1 Dec, 10:00" in the given language; '' for anything that is not a time. */
export function whenLabel(iso: unknown, tag: string): string {
  if (typeof iso !== 'string' || !iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  try {
    const day = new Intl.DateTimeFormat(tag, { weekday: 'short', day: 'numeric', month: 'short' }).format(d);
    return `${day}, ${timeLabel(iso, tag)}`;
  } catch {
    return iso;
  }
}

/** An existing entry as the device holds it, for showing which one a change touches. */
export interface KnownEntry {
  title: string;
  /** Events: when it starts and ends. Tasks: when it is due. */
  startsAt?: string | null;
  endsAt?: string | null;
  /** Money entries: what it is for, so "Mark paid" can say how much. */
  amount?: number;
}

/** "Thu 3 Dec" for a plain YYYY-MM-DD; '' for anything that is not one. */
export function dueDayLabel(day: unknown, tag: string): string {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return '';
  const [y, m, d] = day.split('-').map(Number);
  try {
    return new Intl.DateTimeFormat(tag, { weekday: 'short', day: 'numeric', month: 'short' }).format(
      new Date(y, m - 1, d),
    );
  } catch {
    return day;
  }
}

/** "December" (with the year when it is not this one) for a YYYY-MM. */
export function monthName(month: unknown, tag: string): string {
  if (typeof month !== 'string' || !/^\d{4}-\d{2}$/.test(month)) return '';
  const [y, m] = month.split('-').map(Number);
  try {
    const sameYear = y === new Date().getFullYear();
    return new Intl.DateTimeFormat(tag, sameYear ? { month: 'long' } : { month: 'long', year: 'numeric' }).format(
      new Date(y, m - 1, 1),
    );
  } catch {
    return month;
  }
}

/** "Tue 1 Dec, 10:00–11:00" for an existing entry, or '' when it has no time. */
function knownWhen(k: KnownEntry | undefined, tag: string): string {
  if (!k?.startsAt) return '';
  const start = whenLabel(k.startsAt, tag);
  const end = timeLabel(k.endsAt, tag);
  return end ? `${start}–${end}` : start;
}

/** One change as the card shows it, or null for a tool that changes nothing. */
export function describeChange(
  action: PendingAction,
  key: string,
  t: Words,
  tag: string,
  /** The entries it may touch, by id: a deletion shows the day and time of what goes. */
  known: Record<string, KnownEntry> = {},
  /** An amount in the user's currency, e.g. "8,000 ₪". Plain digits when not given. */
  money: (n: number) => string = (n) => {
    try {
      return new Intl.NumberFormat(tag, { maximumFractionDigits: 2 }).format(n);
    } catch {
      return String(n);
    }
  },
): PendingItem | null {
  const a = action.arguments ?? {};
  const existing = typeof a.id === 'string' ? known[a.id] : undefined;
  const was = knownWhen(existing, tag);
  const name = str(a.title) || str(a.matchTitle) || str(a.name) || str(a.description) || str(a.person);
  const base = { key, action, title: name || '—' };
  switch (action.tool) {
    case 'create_event': {
      const start = whenLabel(a.startsAt, tag);
      // The end's time alone: the day is the start's. Not cut out of the
      // full label — a Hebrew date has a comma of its own in it.
      const end = timeLabel(a.endsAt, tag);
      return { ...base, section: 'calendar', verb: t('pending.newEvent'), detail: end ? `${start}–${end}` : start };
    }
    case 'update_event': {
      const moved = whenLabel(a.startsAt, tag);
      const renamed = str(a.title) && str(a.title) !== str(a.matchTitle) ? str(a.title) : '';
      return {
        ...base,
        title: existing?.title || str(a.matchTitle) || name,
        section: 'calendar',
        verb: a.wholeSeries === true ? t('series.changeSeries') : t('pending.changeEvent'),
        // From what it is now to what it becomes.
        detail:
          [
            was,
            renamed && `→ ${renamed}`,
            moved && `→ ${moved}`,
            a.wholeSeries === true && `· ${t('series.fromHereOn')}`,
          ]
            .filter(Boolean)
            .join(' ') || undefined,
      };
    }
    case 'delete_event':
      return {
        ...base,
        title: existing?.title || str(a.matchTitle) || name,
        section: 'calendar',
        verb: a.wholeSeries === true ? t('series.deleteSeries') : t('pending.deleteEvent'),
        detail: [was, a.wholeSeries === true && `· ${t('series.fromHereOn')}`].filter(Boolean).join(' ') || undefined,
      };
    case 'create_task':
      return { ...base, section: 'tasks', verb: t('pending.newTask'), detail: whenLabel(a.dueAt, tag) || undefined };
    case 'update_task': {
      const moved = a.dueAt === null ? t('pending.noDate') : whenLabel(a.dueAt, tag);
      return {
        ...base,
        title: existing?.title || str(a.matchTitle) || name,
        section: 'tasks',
        verb: t('pending.changeTask'),
        detail: [was, moved && `→ ${moved}`].filter(Boolean).join(' ') || undefined,
      };
    }
    case 'complete_task':
      return {
        ...base,
        title: existing?.title || str(a.matchTitle) || name,
        section: 'tasks',
        verb: t('pending.completeTask'),
        detail: was || undefined,
      };
    case 'delete_task':
      return {
        ...base,
        title: existing?.title || str(a.matchTitle) || name,
        section: 'tasks',
        verb: t('pending.deleteTask'),
        detail: was || undefined,
      };
    case 'add_shopping_item':
      return { ...base, section: 'shopping', verb: t('pending.addShopping'), detail: str(a.quantity) || undefined };
    case 'check_shopping_item':
      return { ...base, title: str(a.matchTitle) || name, section: 'shopping', verb: t('pending.boughtShopping') };
    case 'remove_shopping_item':
      return { ...base, title: str(a.matchTitle) || name, section: 'shopping', verb: t('pending.removeShopping') };
    case 'add_money_entry': {
      const amount = typeof a.amount === 'number' ? a.amount : 0;
      // Not paid yet: "Planned payment · Supplier · 600 ₪ · due Thu 3 Dec".
      if (a.status === 'planned') {
        const due = dueDayLabel(a.date, tag);
        return {
          ...base,
          section: 'money',
          verb: t('pending.plannedPayment'),
          detail: [money(amount), due && t('pending.dueOn', { date: due })].filter(Boolean).join(' · '),
        };
      }
      return {
        ...base,
        section: 'money',
        verb: a.kind === 'income' ? t('pending.income') : t('pending.expense'),
        detail: `${amount}${typeof a.date === 'string' ? ` · ${a.date}` : ''}`,
      };
    }
    case 'delete_money_entry':
      return { ...base, title: str(a.matchTitle) || name, section: 'money', verb: t('pending.deleteMoney') };
    case 'set_monthly_budget': {
      // "Monthly budget · December · 8,000 ₪"; an amount of 0 takes it away.
      const amount = typeof a.amount === 'number' ? a.amount : 0;
      return {
        ...base,
        title: monthName(a.month, tag) || str(a.month) || '—',
        section: 'money',
        verb: t('pending.monthlyBudget'),
        detail: amount > 0 ? money(amount) : t('pending.budgetRemoved'),
      };
    }
    case 'mark_paid': {
      // "Mark paid · Supplier · 600 ₪"
      const amount = existing?.amount;
      return {
        ...base,
        title: existing?.title || str(a.matchTitle) || name,
        section: 'money',
        verb: t('pending.markPaid'),
        detail: typeof amount === 'number' ? money(amount) : undefined,
      };
    }
    case 'add_debt': {
      const amount = typeof a.amount === 'number' ? a.amount : 0;
      return {
        ...base,
        section: 'debts',
        verb: a.direction === 'owed' ? t('pending.owedToYou') : t('pending.youOwe'),
        detail: String(amount),
      };
    }
    case 'settle_debt':
      return { ...base, title: str(a.matchTitle) || name, section: 'debts', verb: t('pending.settleDebt') };
    default:
      return null;
  }
}

/** The first date of a series as the card says it: "Tue 1 Dec". */
function dayLabel(iso: unknown, tag: string): string {
  if (typeof iso !== 'string' || !iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  try {
    return new Intl.DateTimeFormat(tag, { weekday: 'short', day: 'numeric', month: 'short' }).format(d);
  } catch {
    return '';
  }
}

/**
 * The card's rows for a batch of changes. Events that belong to one series
 * (same `seriesId`) become ONE row — "New series · Workout · every Tue/Thu
 * 19:00 · from Tue 1 Dec" — that stands for all of its occurrences: approving
 * the row saves every one of them, unticking it saves none.
 */
export function describeChanges(
  actions: PendingAction[],
  newKey: () => string,
  t: Words,
  tag: string,
  known: Record<string, KnownEntry> = {},
  /** Amounts in the user's currency (money rows on the card). */
  money?: (n: number) => string,
): PendingItem[] {
  const items: PendingItem[] = [];
  const seriesRows = new Map<string, PendingItem>();
  for (const action of actions) {
    const a = action.arguments ?? {};
    const seriesId = action.tool === 'create_event' && typeof a.seriesId === 'string' ? a.seriesId : '';
    const rec = seriesId ? readRecurrence(a.recurrence) : undefined;
    if (seriesId && rec) {
      const row = seriesRows.get(seriesId);
      if (row) {
        row.actions!.push(action);
        // The row's first date is the earliest of its occurrences.
        const first = row.action.arguments.startsAt;
        if (typeof a.startsAt === 'string' && (typeof first !== 'string' || a.startsAt < first)) {
          row.action = action;
          row.detail = `${describeRecurrence(rec, t, tag)} · ${t('series.startsOn', { date: dayLabel(a.startsAt, tag) })}`;
        }
        continue;
      }
      const item: PendingItem = {
        key: newKey(),
        action,
        actions: [action],
        section: 'calendar',
        verb: t('series.newSeries'),
        title: str(a.title) || '—',
        detail: `${describeRecurrence(rec, t, tag)} · ${t('series.startsOn', { date: dayLabel(a.startsAt, tag) })}`,
      };
      seriesRows.set(seriesId, item);
      items.push(item);
      continue;
    }
    const item = describeChange(action, newKey(), t, tag, known, money);
    if (item) items.push(item);
  }
  return items;
}

/** Every change the ticked rows stand for, in order. */
export const actionsOf = (items: PendingItem[]): PendingAction[] =>
  items.flatMap((i) => i.actions ?? [i.action]);

/**
 * What she is told when a change she made is held for approval: that
 * nothing is saved yet, so her sentence cannot be "done".
 */
export function heldResult(original: string): string {
  let prepared: unknown = undefined;
  try {
    const parsed = JSON.parse(original) as Record<string, unknown>;
    // Her own instruction ("ALREADY CREATED, confirm what landed") is the
    // opposite of the truth now, so it does not travel with it.
    const { instruction: _instruction, ...rest } = parsed;
    prepared = rest;
  } catch {
    /* not JSON: nothing to carry over */
  }
  return JSON.stringify({
    ok: false,
    waitingForApproval: true,
    error: 'Nothing is saved yet. The change is on the user\'s screen waiting for their approval.',
    ...(prepared ? { prepared } : {}),
    instruction:
      'Say in ONE short sentence what you prepared and ask them to approve it — they can tap Approve or say yes. ' +
      'Do NOT say it is done, booked, added or deleted. ' +
      'If they say yes, call confirm_changes with approve: true; if no, call it with approve: false and ask what to change.',
  });
}
