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

import { DESTRUCTIVE_TOOLS, isClearNo, isClearYes } from './deleteGuard';
import { describeReminderSet } from './prep';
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
  /** Listed under the row: a project's tasks, each with its day and what it waits for. */
  lines?: string[];
}

/** Tools that change the user's data. Everything else is a card or a lookup. */
export const WRITE_TOOLS = new Set([
  'create_event',
  'update_event',
  'delete_event',
  'set_event_reminders',
  'create_project',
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
  /** A task: a due at local midnight is a day with no hour, and is shown as one. */
  isTask?: boolean;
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

/**
 * A task's due as the card says it. Local midnight is how the app stores "that
 * day, no time" — so it reads "Thu 3 Dec", not "Thu 3 Dec, 00:00".
 */
export function dueLabel(iso: unknown, tag: string): string {
  if (typeof iso !== 'string' || !iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  if (d.getHours() === 0 && d.getMinutes() === 0) return dayLabel(iso, tag);
  return whenLabel(iso, tag);
}

/** "Tue 1 Dec, 10:00–11:00" for an existing entry, or '' when it has no time. */
function knownWhen(k: KnownEntry | undefined, tag: string): string {
  if (!k?.startsAt) return '';
  if (k.isTask) return dueLabel(k.startsAt, tag);
  const start = whenLabel(k.startsAt, tag);
  const end = timeLabel(k.endsAt, tag);
  return end ? `${start}–${end}` : start;
}

/** "7 tasks · by Thu 3 Dec" for a project row. */
function projectDetail(a: Record<string, unknown>, tag: string, t: Words, count?: number): string {
  const n = count ?? (typeof a.taskCount === 'number' ? a.taskCount : 0);
  const by = dueDayLabel(typeof a.deadline === 'string' ? a.deadline.slice(0, 10) : '', tag);
  return [
    n === 1 ? t('project.oneTask') : n > 0 ? t('project.tasks', { count: n }) : '',
    by && t('project.by', { date: by }),
  ]
    .filter(Boolean)
    .join(' · ');
}

/** One task of a project, as a line under the project's row. */
function projectTaskLine(a: Record<string, unknown>, titles: Map<string, string>, tag: string, t: Words): string {
  const waits = (Array.isArray(a.dependsOn) ? a.dependsOn : [])
    .map((id) => (typeof id === 'string' ? titles.get(id) : undefined))
    .filter((x): x is string => !!x);
  return [
    str(a.title) || '—',
    dueLabel(a.dueAt, tag),
    waits.length > 0 && t('project.waitsFor', { names: waits.join(', ') }),
  ]
    .filter(Boolean)
    .join(' · ');
}

/** "Sun 10:00": the weekday and the clock, short, for a row that lists several times. */
function stampLabel(iso: unknown, tag: string): string {
  if (typeof iso !== 'string' || !iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  try {
    const day = new Intl.DateTimeFormat(tag, { weekday: 'short' }).format(d);
    return `${day} ${timeLabel(iso, tag)}`;
  } catch {
    return timeLabel(iso, tag);
  }
}

/** One block's length: "1h" for 60, "45 min" for 45, "90 min" for 90. */
function blockLength(minutes: number, t: Words): string {
  if (minutes >= 60 && minutes % 60 === 0) return t('workblocks.hours', { count: minutes / 60 });
  return t('workblocks.min', { count: minutes });
}

/**
 * What a "Work blocks" row says: "4 × 1h · Sun 10:00, Mon 14:00, Tue 10:00, …".
 * The blocks are the create_event changes that share a `workBlockId`; the row
 * stands for all of them (approve it and every block is saved).
 */
export function workBlocksDetail(blocks: PendingAction[], tag: string, t: Words): string {
  const rows = blocks
    .map((b) => {
      const start = typeof b.arguments?.startsAt === 'string' ? b.arguments.startsAt : '';
      const end = typeof b.arguments?.endsAt === 'string' ? b.arguments.endsAt : '';
      const minutes = Math.round((Date.parse(end) - Date.parse(start)) / 60_000);
      return { start, minutes: Number.isFinite(minutes) && minutes > 0 ? minutes : 0 };
    })
    .filter((b) => b.start)
    .sort((a, b) => a.start.localeCompare(b.start));
  const lengths = new Set(rows.map((r) => r.minutes));
  const count =
    lengths.size === 1 && rows[0]!.minutes > 0
      ? `${rows.length} × ${blockLength(rows[0]!.minutes, t)}`
      : t('workblocks.count', { count: rows.length });
  const SHOWN = 4;
  const times = rows.slice(0, SHOWN).map((r) => stampLabel(r.start, tag)).filter(Boolean);
  return [count, times.join(', ') + (rows.length > SHOWN ? ', …' : '')].filter(Boolean).join(' · ');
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
    case 'set_event_reminders':
      // "Reminders · Meeting at Azrieli · 07:40 get ready, 08:30 leave" — the
      // times are the event's own start less the minutes asked for.
      return {
        ...base,
        title: existing?.title || str(a.matchTitle) || name,
        section: 'calendar',
        verb: t('prep.remindersVerb'),
        detail: describeReminderSet(existing?.startsAt, a.reminders, t, tag),
      };
    case 'create_project':
      // "New project · Launch · 7 tasks" — describeChanges lists the tasks under it.
      return {
        ...base,
        section: 'tasks',
        verb: t('project.newProject'),
        detail: projectDetail(a, tag, t),
      };
    case 'create_task':
      return { ...base, section: 'tasks', verb: t('pending.newTask'), detail: dueLabel(a.dueAt, tag) || undefined };
    case 'update_task': {
      const moved = a.dueAt === null ? t('pending.noDate') : dueLabel(a.dueAt, tag);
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
  // A new project is ONE row — "New project · Launch · 7 tasks" — with its
  // tasks listed under it. Its tasks are the create_task changes that carry its
  // projectId; approving the row saves the project and all of them.
  const projectRows = new Map<string, PendingItem>();
  const projectTitles = new Map<string, string>();
  // Time blocks for one big job ("Client presentation (1/4)" … "(4/4)") are ONE
  // row — "Work blocks · Client presentation · 4 × 1h · Sun 10:00, Mon 14:00, …".
  const blockRows = new Map<string, PendingItem>();
  for (const action of actions) {
    const a = action.arguments ?? {};
    const blockId = action.tool === 'create_event' && typeof a.workBlockId === 'string' ? a.workBlockId : '';
    if (blockId) {
      const row = blockRows.get(blockId);
      if (row) {
        row.actions!.push(action);
        row.detail = workBlocksDetail(row.actions!, tag, t);
        continue;
      }
      const item: PendingItem = {
        key: newKey(),
        action,
        actions: [action],
        section: 'calendar',
        verb: t('workblocks.verb'),
        title: str(a.workBlockTitle) || str(a.title) || '—',
        detail: workBlocksDetail([action], tag, t),
      };
      blockRows.set(blockId, item);
      items.push(item);
      continue;
    }
    if (action.tool === 'create_project' && typeof a.projectId === 'string') {
      const item = describeChange(action, newKey(), t, tag, known, money);
      if (item) {
        const row: PendingItem = { ...item, actions: [action], lines: [] };
        projectRows.set(a.projectId, row);
        items.push(row);
        continue;
      }
    }
    const projectRow =
      action.tool === 'create_task' && typeof a.projectId === 'string' ? projectRows.get(a.projectId) : undefined;
    if (projectRow) {
      projectRow.actions!.push(action);
      if (typeof a.taskId === 'string') projectTitles.set(a.taskId, str(a.title));
      projectRow.lines!.push(projectTaskLine(a, projectTitles, tag, t));
      projectRow.detail = projectDetail(projectRow.action.arguments, tag, t, projectRow.lines!.length);
      continue;
    }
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

// ── One change at a time ────────────────────────────────────────────────────
//
// A spoken "yes" to a card that holds several unrelated changes used to
// approve all of them: she asked about the dinner, the user said yes, and the
// groceries went with it. So when a card holds more than one distinct change
// (a row is one change: a whole series, one set of work blocks or one project
// is a single row), a spoken answer never approves the card. The app walks the
// rows instead — marks one, has her ask about exactly that one, takes the yes
// or no for that one alone, and moves on. This is the pure part of that walk;
// useVoiceSession drives it.

/** A row that takes something away: asked about on its own, and said so. */
export const isDestructiveItem = (item: PendingItem): boolean =>
  (item.actions ?? [item.action]).some((a) => DESTRUCTIVE_TOOLS.has(a.tool));

export interface ApprovalStep {
  /** The row's key. */
  key: string;
  destructive: boolean;
}

export interface ApprovalWalk {
  /** The rows to ask about, in the order they are asked. */
  order: ApprovalStep[];
  /** The one being asked now. */
  index: number;
}

export type StepAnswer = 'yes' | 'no' | 'unclear';

/**
 * What a spoken answer to ONE question says. Any agreement is a yes ("כן",
 * "סבבה", "יאללה", "מאשר"…); a refusal with no agreement is a no; a mix
 * ("yes, but not that one") or anything else is unclear and decides nothing.
 */
export function readStepAnswer(words: string): StepAnswer {
  if (isClearYes(words)) return 'yes';
  if (isClearNo(words)) return 'no';
  return 'unclear';
}

/**
 * The order the ticked rows are asked in: the ones that only add or change
 * first, then the ones that remove — each destructive row on its own, after,
 * so a "yes" to "add the wine" can never be taken for "remove the wine". The
 * original order is kept within each kind.
 */
function stepsFor(items: PendingItem[], selected: string[]): ApprovalStep[] {
  const steps = items
    .filter((i) => selected.includes(i.key))
    .map((i) => ({ key: i.key, destructive: isDestructiveItem(i) }));
  return [...steps.filter((s) => !s.destructive), ...steps.filter((s) => s.destructive)];
}

/**
 * The walk for a card, or null when it holds no more than one distinct change
 * (then a spoken yes or no works on the card as it always did).
 */
export function planApprovalWalk(items: PendingItem[], selected: string[]): ApprovalWalk | null {
  const order = stepsFor(items, selected);
  return order.length > 1 ? { order, index: 0 } : null;
}

/** The row being asked about, if the walk is not past its end. */
export const walkCurrent = (walk: ApprovalWalk): ApprovalStep | undefined => walk.order[walk.index];

/** Moves to the first step at or after `from` whose row is still ticked. */
function nextTicked(walk: ApprovalWalk, from: number, selected: string[]): ApprovalWalk {
  let i = from;
  while (i < walk.order.length && !selected.includes(walk.order[i]!.key)) i++;
  return { ...walk, index: i };
}

export interface WalkStep {
  walk: ApprovalWalk;
  /** The rows ticked after this answer: a no unticks the row it was about. */
  selected: string[];
  /** Nothing is left to ask: apply `selected`. */
  finished: boolean;
}

/**
 * Takes one answer. A yes leaves the row ticked, a no unticks it; anything
 * unclear changes nothing and the same row stays the one being asked. Rows
 * the user unticked on screen in the meantime are not asked about.
 */
export function answerStep(walk: ApprovalWalk, answer: StepAnswer, selected: string[]): WalkStep {
  const here = nextTicked(walk, walk.index, selected);
  const current = walkCurrent(here);
  if (!current) return { walk: here, selected, finished: true };
  if (answer === 'unclear') return { walk: here, selected, finished: false };
  const after = answer === 'no' ? selected.filter((k) => k !== current.key) : selected;
  const next = nextTicked(here, here.index + 1, after);
  return { walk: next, selected: after, finished: walkCurrent(next) === undefined };
}

/**
 * Rows added to the card while it is being walked are asked after the ones
 * already answered; still-unasked rows are re-ordered with them so removals
 * stay last.
 */
export function extendWalk(walk: ApprovalWalk, added: PendingItem[]): ApprovalWalk {
  const asked = walk.order.slice(0, walk.index);
  const rest = [
    ...walk.order.slice(walk.index),
    ...added.map((i) => ({ key: i.key, destructive: isDestructiveItem(i) })),
  ];
  return {
    order: [...asked, ...rest.filter((s) => !s.destructive), ...rest.filter((s) => s.destructive)],
    index: walk.index,
  };
}

/** A row as one line, for the card's accessibility label and for what she is told. */
export const itemLabel = (i: PendingItem): string =>
  `${i.verb}: ${i.title}${i.detail ? ` (${i.detail})` : ''}`;

/**
 * What she is told to ask: exactly this one change, in one short Hebrew
 * sentence. `lead` says what just happened (the walk starts, or the previous
 * row was answered).
 */
export function askAboutLine(
  item: PendingItem,
  n: number,
  total: number,
  destructive: boolean,
  lead: string,
): string {
  return (
    `[APP] ${lead} Ask the user about EXACTLY this one change (${n} of ${total}), in one short sentence in Hebrew: ` +
    `"${itemLabel(item)}".` +
    (destructive
      ? ' It takes something away, so say plainly what will be removed or cancelled (for example "למחוק/להסיר/לבטל את ...?").'
      : '') +
    ' Do not mention or ask about the other changes, and do not ask for a yes for all of them. ' +
    'Wait for the answer: the app reads it and tells you the next step. If the answer is neither yes nor no, ask the same question again briefly. ' +
    'Do not call confirm_changes.'
  );
}

/**
 * What she is told when a change she made is held for approval: that
 * nothing is saved yet, so her sentence cannot be "done".
 *
 * `rows` is how many distinct changes the card now holds. With more than one
 * the app goes through them one at a time, so she must not ask for one yes.
 */
export function heldResult(original: string, rows = 1): string {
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
      rows > 1
        ? `${rows} separate changes are on the user's screen, nothing is saved. Say in ONE short sentence that you prepared ${rows} changes ` +
          'and ask if you should go through them one by one. Do NOT ask for one yes for all of them and do NOT say anything is done, booked, added or deleted. ' +
          'After their answer the app marks each change on screen and tells you which one to ask about, one at a time. Do not call confirm_changes.'
        : 'Say in ONE short sentence what you prepared and ask them to approve it — they can tap Approve or say yes. ' +
          'Do NOT say it is done, booked, added or deleted. ' +
          'If they say yes, call confirm_changes with approve: true; if no, call it with approve: false and ask what to change.',
  });
}
