// What an agenda item says about when it is: one pure place for the "10:00–11:30".
//
// An event has a start and an end; a task has an optional start and a due. The
// screens used to show a single time for either — and for a task that was its
// due, so a job set to run 10:00–11:30 read as "11:30". Everything that has both
// ends now says both, and a task with only a due says so ("until 18:00").
//
// Kept free of React Native and of the i18n module so the backend's test runner
// can import it. The words and the clock format come in as arguments.

const pad = (n: number) => String(n).padStart(2, '0');

/** Local YYYY-MM-DD of a Date. */
function ds(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Local HH:MM of a Date. */
function ts(d: Date): string {
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * How a task's start and due land on the agenda.
 *
 * A start and a due on the same day make a block of time: it sits in the diary
 * from its start (`time`) and runs to its due (`endsAt`). A start on an earlier
 * day keeps the due as its place, and carries the start separately so the
 * range can still be said. A start that is not before the due is ignored.
 */
export function taskSchedule(
  startAt: string | null | undefined,
  dueAt: string | null | undefined,
): {
  date: string;
  time: string;
  dueTime: string;
  endsAt?: string;
  startDate?: string;
  startTime?: string;
} {
  const due = dueAt ? new Date(dueAt) : null;
  const start = startAt ? new Date(startAt) : null;
  const dueOk = due && !Number.isNaN(due.getTime()) ? due : null;
  const startOk =
    start && !Number.isNaN(start.getTime()) && dueOk && start.getTime() < dueOk.getTime()
      ? start
      : null;
  const block = Boolean(startOk && dueOk && ds(startOk) === ds(dueOk));
  return {
    date: dueOk ? ds(dueOk) : '',
    time: block ? ts(startOk!) : dueOk ? ts(dueOk) : '',
    dueTime: dueOk ? ts(dueOk) : '',
    ...(block ? { endsAt: dueAt as string } : {}),
    ...(startOk && !block ? { startDate: ds(startOk), startTime: ts(startOk) } : {}),
  };
}

/** The slice of an agenda item the range is read from. */
export type RangeItem = {
  kind: 'event' | 'task';
  /** Local YYYY-MM-DD it sits on. */
  date: string;
  /** Local HH:MM it sits at, or ''. */
  time: string;
  /** ISO instant it ends (events), or the due of a task that is a block. */
  endsAt?: string;
  /** Tasks whose start is on an earlier day than their due. */
  startDate?: string;
  startTime?: string;
};

export type ItemWhen =
  | { kind: 'range'; start: string; end: string; startDate: string; endDate: string }
  | { kind: 'start'; start: string }
  | { kind: 'due'; end: string }
  | { kind: 'none' };

/** Reads which of start, end and due an item has. */
export function itemWhen(item: RangeItem): ItemWhen {
  if (!item.time || !item.date) return { kind: 'none' };

  // A task that starts on an earlier day than it is due.
  if (item.kind === 'task' && item.startDate && item.startTime) {
    return {
      kind: 'range',
      start: item.startTime,
      end: item.time,
      startDate: item.startDate,
      endDate: item.date,
    };
  }

  // An event, or a task that is a block: the item's own time is the start.
  if (item.endsAt) {
    const end = new Date(item.endsAt);
    const start = new Date(`${item.date}T${item.time.padStart(5, '0')}:00`);
    if (!Number.isNaN(end.getTime()) && !Number.isNaN(start.getTime()) && end > start) {
      return {
        kind: 'range',
        start: item.time,
        end: ts(end),
        startDate: item.date,
        endDate: ds(end),
      };
    }
  }

  return item.kind === 'task' ? { kind: 'due', end: item.time } : { kind: 'start', start: item.time };
}

export type WhenOptions = {
  /** A stored HH:MM as the person reads a time: the language's clock. */
  fmt: (hhmm: string) => string;
  /** "until 18:00" — the words around a task's lone due time. */
  until: (time: string) => string;
  /** A short day, said when a range crosses midnight: "1.12". */
  day: (yyyyMmDd: string) => string;
  /** Wraps a run of digits so a right-to-left line cannot reorder it. */
  isolate?: (s: string) => string;
};

/**
 * What to print for an item's time: "10:00–11:30" when it has both ends, the
 * start alone for an event with no length, "until 18:00" for a task with only a
 * due, and '' for something with no time at all.
 */
export function formatItemWhen(item: RangeItem, opts: WhenOptions): string {
  const iso = opts.isolate ?? ((s: string) => s);
  const w = itemWhen(item);
  switch (w.kind) {
    case 'range': {
      const crosses = w.startDate !== w.endDate;
      const a = crosses ? `${opts.day(w.startDate)} ${opts.fmt(w.start)}` : opts.fmt(w.start);
      const b = crosses ? `${opts.day(w.endDate)} ${opts.fmt(w.end)}` : opts.fmt(w.end);
      return iso(`${a}${crosses ? ' – ' : '–'}${b}`);
    }
    case 'start':
      return iso(opts.fmt(w.start));
    case 'due':
      return opts.until(iso(opts.fmt(w.end)));
    default:
      return '';
  }
}
