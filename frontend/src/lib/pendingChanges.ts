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

export interface PendingAction {
  tool: string;
  arguments: Record<string, unknown>;
}

/** Where in the app the change lands, for the chip beside it. */
export type PendingSection = 'calendar' | 'tasks' | 'shopping' | 'money' | 'debts';

export interface PendingItem {
  key: string;
  action: PendingAction;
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
        verb: t('pending.changeEvent'),
        // From what it is now to what it becomes.
        detail:
          [was, renamed && `→ ${renamed}`, moved && `→ ${moved}`].filter(Boolean).join(' ') || undefined,
      };
    }
    case 'delete_event':
      return {
        ...base,
        title: existing?.title || str(a.matchTitle) || name,
        section: 'calendar',
        verb: t('pending.deleteEvent'),
        detail: was || undefined,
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
      return {
        ...base,
        section: 'money',
        verb: a.kind === 'income' ? t('pending.income') : t('pending.expense'),
        detail: `${amount}${typeof a.date === 'string' ? ` · ${a.date}` : ''}`,
      };
    }
    case 'delete_money_entry':
      return { ...base, title: str(a.matchTitle) || name, section: 'money', verb: t('pending.deleteMoney') };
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
