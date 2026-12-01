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

import { DESTRUCTIVE_TOOLS } from './deleteGuard';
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
/**
 * Which entry a row is about, so a later change to the same entry replaces it:
 * a move or delete by the entry's id, a new event or task by its title.
 */
export function entryKey(item: PendingItem): string | null {
  const a = item.action;
  const id = typeof a.arguments?.id === 'string' ? a.arguments.id : '';
  const title = typeof a.arguments?.title === 'string' ? a.arguments.title.trim().toLowerCase().replace(/\s+/g, ' ') : '';
  if (id && /^(update|delete)_event$/.test(a.tool)) return `event:${id}`;
  if (id && /^(update|delete|complete)_task$/.test(a.tool)) return `task:${id}`;
  // A new entry by title and day: a workout on Monday and one on Wednesday are two rows.
  const day = (v: unknown) => (typeof v === 'string' ? v.slice(0, 10) : '');
  if (item.actions && item.actions.length > 1) return null;
  if (title && a.tool === 'create_event') return `new-event:${title}|${day(a.arguments.startsAt)}`;
  if (title && a.tool === 'create_task') return `new-task:${title}|${day(a.arguments.dueAt)}`;
  return null;
}

/**
 * A plan being revised on the card ("Yaron a bit later"): the new rows go on
 * the same card, and a row for an entry that already has one replaces it, in
 * its place. Everything else on the card stays as it was — the new meeting is
 * not lost because only the other one was changed.
 */
export function mergeIntoCard(
  items: PendingItem[],
  selected: string[],
  incoming: PendingItem[],
): { items: PendingItem[]; selected: string[] } {
  const next = items.slice();
  const ticked = new Set(selected);
  for (const row of incoming) {
    const key = entryKey(row);
    const at = key ? next.findIndex((i) => entryKey(i) === key) : -1;
    if (at >= 0) {
      ticked.delete(next[at]!.key);
      next[at] = row;
    } else {
      next.push(row);
    }
    ticked.add(row.key);
  }
  return { items: next, selected: next.filter((i) => ticked.has(i.key)).map((i) => i.key) };
}

export const actionsOf = (items: PendingItem[]): PendingAction[] =>
  items.flatMap((i) => i.actions ?? [i.action]);

/** A row as one line, for what she is told and for what was saved. */
export const itemLabel = (i: PendingItem): string =>
  `${i.verb}: ${i.title}${i.detail ? ` (${i.detail})` : ''}`;

// ── A spoken answer to a card with several changes ──────────────────────────
//
// A yes approves the whole card, a no cancels it. What keeps that safe is the
// question: with more than one change on the card she must name EVERY one in
// her one sentence (see heldResult), so the user knows what a yes covers. A
// partial answer ("רק את הביטול", "בלי הקניות") is not a yes or a no; she
// drops the rows the user left out with drop_pending_changes, which comes
// here, and asks again about what is left.

/** A row that takes something away. */
export const isDestructiveItem = (item: PendingItem): boolean =>
  (item.actions ?? [item.action]).some((a) => DESTRUCTIVE_TOOLS.has(a.tool));

/** Words that point at the rows that take something away. */
// Stemmed like what the user says, so "הביטול" and "ביטול" are one word.
const REMOVAL_WORDS = new Set([
  'ביטול', 'בטל', 'בטלי', 'מחיקה', 'מחק', 'מחקי', 'הסרה', 'הסר', 'הסירי', 'cancel', 'cancellation', 'delete', 'remove', 'removal',
].map((w) => stemWord(w)));
/** Words that point at the shopping rows. */
const SHOPPING_WORDS = new Set(['קניות', 'קנייה', 'סופר', 'shopping', 'groceries', 'grocery'].map((w) => stemWord(w)));
const FILLER = new Set(['את', 'של', 'רק', 'בלי', 'חוץ', 'מ', 'the', 'only', 'without', 'except', 'just', 'עם', 'על']);

/** One lower-cased word without the one-letter prefixes Hebrew glues on. */
function stemWord(raw: string): string {
  let w = raw.toLocaleLowerCase();
  for (let i = 0; i < 2 && w.length > 3 && /^[הבלומשכ]/.test(w) && /[א-ת]/.test(w); i++) w = w.slice(1);
  return w;
}

function wordsOf(text: string): string[] {
  return (text.match(/[\p{L}\p{N}]+/gu) ?? []).map(stemWord).filter((w) => w.length >= 2);
}

/**
 * The rows a spoken description points at: the ones sharing the most of its
 * words (a title or a day), all the removals for "הביטול", or all the
 * shopping rows for "הקניות". Rows can tie and all are returned — dropping a
 * row only ever approves LESS, so a tie errs on the safe side.
 */
export function rowsDescribedBy(items: PendingItem[], description: string): PendingItem[] {
  const said = wordsOf(description).filter((w) => !FILLER.has(w));
  if (said.length === 0) return [];
  const scored = items.map((item) => {
    const own = wordsOf([item.title, item.detail ?? '', ...(item.lines ?? [])].join(' '));
    let score = said.filter((w) =>
      own.some((o) => o === w || (Math.min(o.length, w.length) >= 4 && (o.startsWith(w) || w.startsWith(o)))),
    ).length;
    if (said.some((w) => REMOVAL_WORDS.has(w)) && isDestructiveItem(item)) score += 1;
    if (said.some((w) => SHOPPING_WORDS.has(w)) && item.section === 'shopping') score += 1;
    return { item, score };
  });
  const top = Math.max(0, ...scored.map((s) => s.score));
  return top > 0 ? scored.filter((s) => s.score === top).map((s) => s.item) : [];
}

export interface DropOutcome {
  /** The rows left ticked. */
  selected: string[];
  /** The rows dropped by this call. */
  dropped: PendingItem[];
  /** Descriptions that matched no row. */
  unmatched: string[];
}

/** Unticks the rows the descriptions point at. Only rows still ticked can be dropped. */
export function dropRows(items: PendingItem[], selected: string[], descriptions: string[]): DropOutcome {
  const ticked = items.filter((i) => selected.includes(i.key));
  const drop = new Set<string>();
  const unmatched: string[] = [];
  for (const d of descriptions) {
    const rows = rowsDescribedBy(ticked, d);
    if (rows.length === 0) unmatched.push(d);
    for (const r of rows) drop.add(r.key);
  }
  return {
    selected: selected.filter((k) => !drop.has(k)),
    dropped: ticked.filter((i) => drop.has(i.key)),
    unmatched,
  };
}

/**
 * What she is told when a change she made is held for approval: that
 * nothing is saved yet, so her sentence cannot be "done".
 *
 * `items` is every change now on the card. With more than one, a yes from the
 * user approves ALL of them, so her question must name each one — otherwise
 * she asked about the groceries, they said yes, and the cancelled dinner went
 * with it.
 */
export function heldResult(original: string, items: PendingItem[] = []): string {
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
  const many = items.length > 1;
  return JSON.stringify({
    ok: false,
    waitingForApproval: true,
    error: 'Nothing is saved yet. The change is on the user\'s screen waiting for their approval.',
    ...(prepared ? { prepared } : {}),
    ...(many ? { changesOnCard: items.map(itemLabel) } : {}),
    instruction: many
      ? `The card now holds ${items.length} changes (changesOnCard). A yes from the user approves ALL of them, so ask ONE short question in Hebrew that names EVERY change on the card — none left out, removals and cancellations said plainly — and ends "לאשר הכל?". ` +
        'Example: "לבטל את ארוחת שישי ולהסיר יין ועוגה מהקניות? לאשר הכל?". Never ask about only some of them. ' +
        'Do NOT say anything is done, booked, added or deleted. If they approve, the app saves it all and tells you. ' +
        'If they approve only part ("רק את הביטול", "בלי הקניות"), call drop_pending_changes with the rows they did NOT want, then ask again about what is left; never call confirm_changes for a partial answer.' +
        ' If they want part of it otherwise ("לא, את ירון יותר מאוחר"), do NOT cancel: call the tool again only for that entry — it replaces its row on the card, the rest stays — then ask once more about the whole card.'
      : 'Say in ONE short sentence what you prepared and ask them to approve it — they can tap Approve or say yes. ' +
        'Do NOT say it is done, booked, added or deleted. ' +
        'If they say yes, call confirm_changes with approve: true. If they want it otherwise ("לא, יותר מאוחר"), call the tool again with their change — it replaces the row on the card — and ask again; call confirm_changes with approve: false only when they drop it altogether.',
  });
}
