import type { Priority } from '../theme';
import type { Event, Task } from './api';
import { locale, ltr, t } from './i18n';
import { taskPriority } from './projects';
import { formatItemWhen, taskSchedule } from './timeRange';

// Task helpers shared by the Today / Calendar / Add Task screens.
//
// The backend stores events as UTC instants (`startsAt`/`endsAt`) while the UI
// works in local date + time strings, so the helpers here are the single
// bridge between the two. Priority has no column in the backend schema, so it
// stays encoded as a "[High] " prefix inside the free-text note field.
const PR_RE = /^\[(Low|Medium|High)\]\s*/;

export function parsePriority(notes?: string | null): { priority: Priority | null; text: string } {
  if (!notes) return { priority: null, text: '' };
  const m = notes.match(PR_RE);
  if (!m) return { priority: null, text: notes };
  return { priority: m[1] as Priority, text: notes.replace(PR_RE, '') };
}

export function withPriority(notes: string, priority: Priority | null): string {
  const clean = notes.replace(PR_RE, '').trim();
  return priority ? `[${priority}]${clean ? ` ${clean}` : ''}` : clean;
}

// Legacy name; display times using the selected language's clock convention.
export function to12h(t?: string | null): string {
  if (!t) return '';
  const [hs, ms] = t.split(':');
  const h = Number(hs);
  const m = Number(ms ?? '0');
  if (!Number.isInteger(h) || h < 0 || h > 23 || !Number.isInteger(m) || m < 0 || m > 59) return t;
  return new Intl.DateTimeFormat(locale(), { hour: 'numeric', minute: '2-digit' })
    .format(new Date(2000, 0, 1, h, m));
}

export function plusHour(t: string): string {
  const [h, m] = t.split(':').map((n) => parseInt(n, 10));
  if (Number.isNaN(h)) return t;
  return `${String((h + 1) % 24).padStart(2, '0')}:${String(m || 0).padStart(2, '0')}`;
}

// Local (not UTC) YYYY-MM-DD.
export function toDateStr(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate(),
  ).padStart(2, '0')}`;
}

/** Local HH:MM from a Date. */
export function toTimeStr(d: Date): string {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * Local date + 'HH:MM' → a UTC ISO instant with a `Z` suffix, which is what
 * every write endpoint expects. `new Date(y, m, d, h, min)` builds the instant
 * in the device's zone, so `toISOString()` performs the conversion.
 */
export function toUtcIso(dateStr: string, timeStr?: string | null): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const [hh, mm] = (timeStr || '00:00').split(':').map(Number);
  return new Date(y, (m || 1) - 1, d || 1, hh || 0, mm || 0, 0, 0).toISOString();
}

/** Current instant as an ISO UTC string, for `updatedAt` on writes. */
export function nowIso(): string {
  return new Date().toISOString();
}

// ── View model ───────────────────────────────────────────────────────────────

/**
 * An event or task flattened into the local-time shape the screens render.
 * `kind` keeps the origin so delete/update calls hit the right endpoint —
 * tasks and events are separate resources with separate ids.
 */
export type AgendaItem = {
  id: string;
  kind: 'event' | 'task';
  title: string;
  /** Local YYYY-MM-DD. */
  date: string;
  /** Local HH:MM, or '' for an undated task. */
  time: string;
  /** Free-text note, priority prefix included. */
  notes: string;
  /** Tasks carry explicit completion; events derive it from the clock. */
  isDone?: boolean;
  endsAt?: string;
  /** Tasks only: local HH:MM it is due, which `time` is not when it has a start. */
  dueTime?: string;
  /** Tasks only: when work begins, when that is on an earlier day than the due. */
  startDate?: string;
  startTime?: string;
  /** Events only: how far ahead it rings, or null for no reminder. */
  reminderMinutesBefore?: number | null;
  /** Events only: where, as typed, and where it resolved to — for "Navigate". */
  location?: string | null;
  locationLat?: number | null;
  locationLng?: number | null;
  locationPlaceId?: string | null;
  /** Events only: this is one occurrence of a repeating event. */
  repeats?: boolean;
  /** Tasks only: how much it matters, from its field or the old note prefix. */
  priority?: Priority;
};

/** Wire event → local-time agenda item. */
export function eventToItem(e: Event): AgendaItem {
  const start = new Date(e.startsAt);
  return {
    id: e.id,
    kind: 'event',
    title: e.title,
    date: toDateStr(start),
    time: toTimeStr(start),
    notes: e.note ?? '',
    endsAt: e.endedAt ?? e.endsAt,
    reminderMinutesBefore: e.reminderMinutesBefore,
    location: e.location ?? null,
    locationLat: e.locationLat ?? null,
    locationLng: e.locationLng ?? null,
    locationPlaceId: e.locationPlaceId ?? null,
    ...(e.seriesId ? { repeats: true } : {}),
  };
}

/** Wire task → local-time agenda item. Undated tasks get an empty time. */
export function taskToItem(task: Task): AgendaItem {
  // A task with a start and a due on the same day is a block of time: it sits
  // in the calendar from its start and runs to its due. Placed by the due
  // alone, a workout set to 06:00–07:30 showed at 07:30, and moving its start
  // changed nothing on screen. A start on another day keeps the due as its
  // place and carries the start along, so the range can still be said.
  return {
    id: task.id,
    kind: 'task',
    title: task.title,
    ...taskSchedule(task.startAt, task.dueAt),
    notes: task.notes ?? '',
    isDone: task.isDone,
    ...(taskPriority(task) ? { priority: taskPriority(task)! } : {}),
  };
}

/**
 * What to print for when an item is: "10:00–11:30" for anything with both a
 * start and an end (events and tasks alike), "until 18:00" for a task that only
 * has a due, the start alone for an event with no length, and '' for an item
 * with no time. The one place the lists, the day blocks and Home's cards agree.
 */
export function itemWhenLabel(item: AgendaItem): string {
  return formatItemWhen(item, {
    fmt: to12h,
    until: (time) => t('range.until', { time }),
    day: (d) =>
      new Date(`${d}T00:00:00`).toLocaleDateString(locale(), { day: 'numeric', month: 'numeric' }),
    isolate: ltr,
  });
}

/** Drops soft-deleted rows, which sync endpoints deliberately return. */
export function isLive<T extends { deletedAt: string | null }>(row: T): boolean {
  return !row.deletedAt;
}

export type TaskStatus = 'todo' | 'inprogress' | 'done';

/**
 * A task's status comes from its own `isDone` flag. An event has no such flag,
 * so it is "in progress" for one hour from its start time and done after that.
 */
export function statusOf(item: AgendaItem, now = new Date()): TaskStatus {
  if (item.kind === 'task') {
    if (item.isDone) return 'done';
    if (!item.date) return 'todo';
    // An overdue task still needs doing, so it stays in To Do.
    return 'todo';
  }

  if (!item.time) {
    return item.date && item.date < toDateStr(now) ? 'done' : 'todo';
  }
  const start = new Date(`${item.date}T${item.time.padStart(5, '0')}:00`);
  if (Number.isNaN(start.getTime())) return 'todo';
  const end = item.endsAt
    ? new Date(item.endsAt)
    : new Date(start.getTime() + 60 * 60 * 1000);
  if (now >= end) return 'done';
  if (now >= start) return 'inprogress';
  return 'todo';
}
