import { randomUUID } from 'node:crypto';
import { z } from 'zod';

import { fromLocal, today } from './availability.js';
import { findClash, toZonedIso, type SlotEvent } from './slots.js';
import type { Snapshot, VoiceAction, VoiceTurnInput } from './agent.js';

// Projects: a plan with steps that wait on each other.
//
// A seven-task launch plan used to arrive as seven unrelated tasks — no links,
// no steps in between, every one at the same hour — and a week's delay was
// answered with "the plan is updated" and no word on what moved. All of the
// ordering, spacing and cascading is therefore worked out HERE, in code, and
// the model is handed finished results to report. It never does date maths.
//
// Kept out of agent.ts on purpose: that file is large and shared. This one is
// self-contained — tool definitions, argument schemas, the planner, the
// cascade, the status, the prompt block and the snapshot lines.

type SnapTask = Snapshot['tasks'][number];

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** Work blocks are looked for between these local hours. */
const WORK_FROM_HOUR = 9;
const WORK_TO_HOUR = 21;
/** How far ahead a free block is searched for before the date is kept untimed. */
const SEARCH_DAYS = 14;
/** Nothing is placed closer than this to right now. */
const LEAD_MINUTES = 15;
/** Longest single block that is placed on the clock; longer work keeps its date. */
const MAX_BLOCK_MINUTES = 8 * 60;

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

// ─── Argument schemas and tool definitions ──────────────────────────────────

const isoString = z.string().min(4);

export const PROJECT_ARG_SCHEMAS = {
  create_project: z.object({
    title: z.string().min(1).max(120),
    deadline: z.string().min(4).max(40).optional(),
    tasks: z
      .array(
        z.object({
          key: z.string().min(1).max(40),
          title: z.string().min(1).max(200),
          dueAt: isoString.optional(),
          durationMinutes: z.number().int().positive().max(14 * 24 * 60).optional(),
          priority: z.enum(['Low', 'Medium', 'High']).optional(),
          dependsOn: z.array(z.string().min(1).max(40)).max(20).optional(),
        }),
      )
      .min(1)
      .max(30),
  }),
  delay_task: z
    .object({
      id: z.string().min(1),
      matchTitle: z.string().min(1),
      days: z.number().int().positive().max(365).optional(),
      newDueAt: isoString.optional(),
    })
    .refine((a) => (a.days === undefined) !== (a.newDueAt === undefined), {
      message: 'Give exactly one of days or newDueAt.',
    }),
  project_status: z
    .object({
      projectId: z.string().min(1).optional(),
      title: z.string().min(1).max(120).optional(),
    })
    .refine((a) => a.projectId !== undefined || a.title !== undefined, {
      message: 'Give projectId or title.',
    }),
} as const;

/** Same wording as agent.ts's MATCH_TITLE_HELP; kept here so this file stands alone. */
const MATCH_TITLE =
  'The exact title of the entry you are acting on, copied from the agenda. It must be the entry the user actually named.';

export const PROJECT_TOOLS = [
  {
    type: 'function' as const,
    function: {
      name: 'create_project',
      description:
        'Set up a PROJECT: a plan made of several steps, some of which wait on others ("launch the app", "move apartment", "prepare the course"). ONE call for the whole plan — never create_task once per step. Give each task a short unique `key` and list in `dependsOn` the keys of the tasks that must be finished first. The app checks the plan in code: it refuses a loop, orders the steps, and when a task has no date or one earlier than what it waits for (plus its own duration) it moves that task later and tells you in `adjustments`; tasks with a duration are placed in free time rather than all on one hour. Do NOT invent durations or a deadline — ask the user first. Do NOT add steps the user did not mention: propose them as a question, and call this only after they agree. The whole plan waits for the user\'s approval as one card.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'The project\'s name, short.' },
          deadline: {
            type: 'string',
            description: 'When the whole project must be done: YYYY-MM-DD or ISO-8601 with offset. Omit if the user gave none.',
          },
          tasks: {
            type: 'array',
            minItems: 1,
            maxItems: 30,
            items: {
              type: 'object',
              properties: {
                key: { type: 'string', description: 'A short id for this task within the plan, e.g. "fixes".' },
                title: { type: 'string', description: 'Short title, no dates or filler words.' },
                dueAt: {
                  type: 'string',
                  description:
                    'ISO-8601 with offset. When the user named only a DAY, use midnight of that day (T00:00:00) — a date with no hour. Omit if no date was given.',
                },
                durationMinutes: {
                  type: 'number',
                  description: 'How long the work takes, only if the user said or agreed to it. Never guessed.',
                },
                priority: { type: 'string', enum: ['Low', 'Medium', 'High'] },
                dependsOn: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Keys of the tasks that must be done before this one can start.',
                },
              },
              required: ['key', 'title'],
            },
          },
        },
        required: ['title', 'tasks'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'delay_task',
      description:
        'A task in a project slips — "the fixes will take three more days", "push the recruiting to Thursday". Computes IN CODE what the delay does: every task that waits on it (directly or through others) moves by the same amount unless it still fits, and it tells you whether the project deadline is now at risk. Changes wait for the user\'s approval, one row per move. Use it for a task that belongs to a project INSTEAD of update_task, and then tell the user exactly what moved (old → new) from the result. Give `days` OR `newDueAt`. The id must come from the agenda.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          matchTitle: { type: 'string', description: MATCH_TITLE },
          days: { type: 'number', description: 'How many days later. Whole days.' },
          newDueAt: { type: 'string', description: 'The new due, ISO-8601 with offset, instead of days.' },
        },
        required: ['id', 'matchTitle'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'project_status',
      description:
        'Where a project stands: its tasks in order with done or open, due, what each waits for, the critical path (the longest chain still to do), and whether the deadline is at risk. Computed in code and shown on screen as a checklist. Call it for "how is the launch going", "what is left in the project", "what is blocking". Give the project\'s id from the PROJECTS list or its title. NEVER work the chain out yourself.',
      parameters: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          title: { type: 'string', description: 'The project\'s name, if you have no id.' },
        },
        required: [],
      },
    },
  },
];

/** Rules for the system prompt, spliced into agent.ts's list. */
export const PROJECT_PROMPT_LINES = [
  '- PROJECTS (a plan whose steps wait on each other). A request for a plan with',
  '  steps — "launch the app next month: fix, retest, recruit testers, ship" —',
  '  is ONE create_project call, never several create_task calls. Give each',
  '  task a key and its dependsOn. Before calling it:',
  '  * a missing DURATION or a missing DEADLINE is asked about, in one short',
  '    question, never invented. A step with no duration is fine if the user',
  '    does not know — it simply keeps its date.',
  '  * a MISSING STEP between two the user named is proposed as a question,',
  '    not added: "after the fixes you will want to retest before recruiting —',
  '    should I add \'fixes done → retest\'?" Add it only on a yes.',
  '  The app moves a step later when it would start before what it waits for;',
  '  every entry of `adjustments` in the result is told to the user in plain',
  '  words ("I moved the retest to Wednesday because it waits for the fixes").',
  '  If deadlineAtRisk is true, say so.',
  '- A DELAY INSIDE A PROJECT ("the fixes slip by a week", "push X to Thursday")',
  '  is delay_task — not update_task. It works out what else moves. After it',
  '  returns, say what moved, old → new, from its `moved` list, and whether the',
  '  deadline is at risk. NEVER say "the plan is updated" without naming the',
  '  moves. "How is the project going / what is blocking" is project_status;',
  '  quote its critical path and at-risk answer, never work them out yourself.',
];

// ─── Time helpers ───────────────────────────────────────────────────────────

function parts(ms: number, zone: string) {
  const f: Record<string, string> = {};
  for (const p of new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(ms)) {
    f[p.type] = p.value;
  }
  return {
    year: Number(f.year),
    month: Number(f.month),
    day: Number(f.day),
    hour: Number(f.hour) % 24,
    minute: Number(f.minute),
  };
}

/** The local YYYY-MM-DD an instant falls on. */
function dayOf(ms: number, zone: string): string {
  return today(zone, ms);
}

/** Midnight at the start of a local day — the instant a "date with no hour" names. */
function startOfDay(day: string, zone: string): number {
  const [y, m, d] = day.split('-').map(Number);
  return fromLocal(y!, m!, d!, 0, 0, zone);
}

/** A local day plus `n` days. */
function addDay(day: string, n: number): string {
  const [y, m, d] = day.split('-').map(Number);
  const r = new Date(Date.UTC(y!, m! - 1, d! + n));
  return `${r.getUTCFullYear()}-${String(r.getUTCMonth() + 1).padStart(2, '0')}-${String(r.getUTCDate()).padStart(2, '0')}`;
}

/** Whole days from one local day to another. */
function daysBetween(from: string, to: string): number {
  const a = from.split('-').map(Number);
  const b = to.split('-').map(Number);
  return Math.round((Date.UTC(b[0]!, b[1]! - 1, b[2]!) - Date.UTC(a[0]!, a[1]! - 1, a[2]!)) / DAY);
}

/** A time with no hour: local midnight. The app's way of saying "that day, no time". */
function isDateOnly(ms: number, zone: string): boolean {
  const p = parts(ms, zone);
  return p.hour === 0 && p.minute === 0;
}

/** Same wall-clock time, `n` days later (right across a clock change). */
function shiftDays(ms: number, n: number, zone: string): number {
  const p = parts(ms, zone);
  return fromLocal(p.year, p.month, p.day + n, p.hour, p.minute, zone);
}

/** The instant for ISO text, or null. */
function msOf(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}

/** The deadline as the instant it ends: a bare date ends with that day. */
export function deadlineEnd(deadline: string | null | undefined, zone: string): number | null {
  if (!deadline) return null;
  if (DAY_RE.test(deadline)) return startOfDay(addDay(deadline, 1), zone);
  const t = Date.parse(deadline);
  if (Number.isNaN(t)) return null;
  return isDateOnly(t, zone) ? startOfDay(addDay(dayOf(t, zone), 1), zone) : t;
}

const ISO_LANG: Record<string, string> = { he: 'he-IL', en: 'en-US' };

/** "Tue, Dec 1, 10:00" — or "Tue, Dec 1" for a date with no hour. */
export function fmtWhen(ms: number | null, zone: string, language = 'en'): string {
  if (ms === null) return 'no date';
  const tag = ISO_LANG[language] ?? language;
  let day: string;
  try {
    day = new Intl.DateTimeFormat(tag, { timeZone: zone, weekday: 'short', day: 'numeric', month: 'short' }).format(ms);
  } catch {
    day = new Intl.DateTimeFormat('en-US', { timeZone: zone, weekday: 'short', day: 'numeric', month: 'short' }).format(ms);
  }
  if (isDateOnly(ms, zone)) return day;
  const p = parts(ms, zone);
  return `${day}, ${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
}

// ─── Graph ──────────────────────────────────────────────────────────────────

export type TopoResult<T> = { ok: true; order: T[] } | { ok: false; cycle: string[] };

/**
 * Dependencies first. Ties keep the order given, so the plan reads the way the
 * user said it. A loop returns the ids that form it, not just "failed".
 */
export function topoSort<T>(
  items: T[],
  idOf: (t: T) => string,
  depsOf: (t: T) => string[],
): TopoResult<T> {
  const ids = new Set(items.map(idOf));
  const placed = new Set<string>();
  const order: T[] = [];
  let left = items.slice();
  while (left.length > 0) {
    const i = left.findIndex((t) => depsOf(t).every((d) => placed.has(d) || !ids.has(d)));
    if (i === -1) {
      // Everything left waits on something left: follow the waits until one repeats.
      const byId = new Map(left.map((t) => [idOf(t), t]));
      const trail: string[] = [];
      let at = idOf(left[0]!);
      while (!trail.includes(at)) {
        trail.push(at);
        const next = depsOf(byId.get(at)!).find((d) => byId.has(d));
        if (!next) break;
        at = next;
      }
      return { ok: false, cycle: [...trail.slice(trail.indexOf(at)), at] };
    }
    const [t] = left.splice(i, 1);
    placed.add(idOf(t!));
    order.push(t!);
  }
  return { ok: true, order };
}

// ─── Planning a new project ─────────────────────────────────────────────────

interface PlanTaskIn {
  key: string;
  title: string;
  dueAt?: string;
  durationMinutes?: number;
  priority?: 'Low' | 'Medium' | 'High';
  dependsOn?: string[];
}

export interface PlannedTask {
  key: string;
  id: string;
  title: string;
  /** ISO with the zone's offset, or null for a task with no date. */
  dueAt: string | null;
  /** The due is a day, not a time. */
  dateOnly: boolean;
  durationMinutes?: number;
  priority?: 'Low' | 'Medium' | 'High';
  /** Ids of the tasks it waits for. */
  dependsOn: string[];
}

export interface ProjectPlan {
  ok: true;
  tasks: PlannedTask[];
  /** What the code changed from what was asked, one plain sentence each. */
  adjustments: string[];
  /** Tasks due after the deadline. */
  lateTitles: string[];
  deadlineAtRisk: boolean;
}

/** The earliest a task may fall, given what it waits for. */
function floorOf(deps: { ms: number | null; dateOnly: boolean }[], zone: string) {
  // A dependency with only a day frees the dependent from the start of that
  // day (midnight); one with an hour frees it from that hour.
  const times = deps.map((d) => d.ms).filter((m): m is number => m !== null);
  const days = times.map((m) => dayOf(m, zone)).sort();
  return {
    floorMs: times.length > 0 ? Math.max(...times) : null,
    floorDay: days.length > 0 ? days[days.length - 1]! : null,
  };
}

/**
 * First half-hour slot at or after `from` where `minutes` of work fit between
 * the working hours without touching anything already booked.
 */
/** Does `minutes` of work from `start` sit inside the working hours, clear of everything booked? */
function blockFits(start: number, minutes: number, busy: SlotEvent[], zone: string): boolean {
  const p = parts(start, zone);
  const opens = fromLocal(p.year, p.month, p.day, WORK_FROM_HOUR, 0, zone);
  const closes = fromLocal(p.year, p.month, p.day, WORK_TO_HOUR, 0, zone);
  return start >= opens && start + minutes * MINUTE <= closes && !findClash(toZonedIso(start, zone), minutes, busy);
}

export function findWorkBlock(
  from: number,
  minutes: number,
  busy: SlotEvent[],
  zone: string,
  opts: { onlyDay?: string; searchDays?: number } = {},
): number | null {
  if (minutes <= 0 || minutes > MAX_BLOCK_MINUTES) return null;
  const first = opts.onlyDay ?? dayOf(from, zone);
  const days = opts.onlyDay ? 1 : (opts.searchDays ?? SEARCH_DAYS);
  for (let i = 0; i < days; i++) {
    const day = addDay(first, i);
    const [y, m, d] = day.split('-').map(Number);
    for (let h = WORK_FROM_HOUR; h < WORK_TO_HOUR; h++) {
      for (const min of [0, 30]) {
        const start = fromLocal(y!, m!, d!, h, min, zone);
        if (start < from) continue;
        if (!blockFits(start, minutes, busy, zone)) continue;
        return start;
      }
    }
  }
  return null;
}

/**
 * Orders a new project's tasks and gives each a date that respects what it
 * waits for. Pure apart from the ids it mints; the caller supplies the clock
 * and what is already booked.
 */
export function planProject(
  input: { deadline?: string; tasks: PlanTaskIn[] },
  ctx: { zone: string; nowMs: number; busy: SlotEvent[]; language?: string; newId?: () => string },
): ProjectPlan | { ok: false; error: string } {
  const { zone, nowMs } = ctx;
  const newId = ctx.newId ?? randomUUID;
  const lang = ctx.language ?? 'en';

  const keys = new Set<string>();
  for (const t of input.tasks) {
    if (keys.has(t.key)) return { ok: false, error: `Two tasks share the key "${t.key}". Every key must be unique.` };
    keys.add(t.key);
  }
  for (const t of input.tasks) {
    for (const d of t.dependsOn ?? []) {
      if (d === t.key) return { ok: false, error: `Task "${t.title}" cannot wait for itself.` };
      if (!keys.has(d)) return { ok: false, error: `Task "${t.title}" waits for "${d}", which is not a task key in this plan.` };
    }
  }

  const sorted = topoSort(input.tasks, (t) => t.key, (t) => t.dependsOn ?? []);
  if (!sorted.ok) {
    const names = sorted.cycle.map((k) => `"${input.tasks.find((t) => t.key === k)?.title ?? k}"`);
    return {
      ok: false,
      error: `These tasks wait on each other in a loop, so none could ever start: ${names.join(' → ')}. Ask the user which one really comes first.`,
    };
  }

  const busy: SlotEvent[] = ctx.busy.slice();
  const adjustments: string[] = [];
  const done = new Map<string, PlannedTask & { ms: number | null }>();
  const earliest = nowMs + LEAD_MINUTES * MINUTE;

  for (const t of sorted.order) {
    const deps = (t.dependsOn ?? []).map((k) => done.get(k)!);
    const { floorMs, floorDay } = floorOf(deps, zone);
    const dur = t.durationMinutes ?? 0;
    const asked = msOf(t.dueAt);
    const askedDateOnly = asked !== null && isDateOnly(asked, zone);
    const waitsFor = deps.map((d) => `"${d.title}"`).join(', ');

    let ms: number | null = null;
    let dateOnly = false;

    const place = (start: number) => {
      const end = start + dur * MINUTE;
      busy.push({ startsAt: new Date(start).toISOString(), endsAt: new Date(end).toISOString() });
      ms = end;
      dateOnly = false;
    };

    if (dur > 0) {
      // Work with a length: the due is the END of a free block.
      if (asked !== null && !askedDateOnly) {
        const want = asked - dur * MINUTE;
        const lowest = Math.max(floorMs ?? -Infinity, earliest);
        if (want >= lowest && dur <= MAX_BLOCK_MINUTES && blockFits(want, dur, busy, zone)) {
          place(want);
        } else {
          const at = findWorkBlock(Math.max(want, lowest), dur, busy, zone);
          if (at === null) {
            ms = startOfDay(dayOf(Math.max(asked, lowest), zone), zone);
            dateOnly = true;
            adjustments.push(`"${t.title}": no free ${dur}-minute block in the next ${SEARCH_DAYS} days, so it keeps ${fmtWhen(ms, zone, lang)} with no time.`);
          } else {
            place(at);
            const why = floorMs !== null && want < floorMs ? `it waits for ${waitsFor}` : 'that time is taken';
            adjustments.push(`"${t.title}" was asked for ${fmtWhen(asked, zone, lang)} but ${why}: moved to ${fmtWhen(ms, zone, lang)}.`);
          }
        }
      } else {
        // A day, or nothing: a block on that day if there is room, else the day alone.
        let startDay: string | null = null;
        if (asked !== null) startDay = dayOf(asked, zone);
        if (floorDay !== null && (startDay === null || startDay < floorDay)) {
          if (startDay !== null) {
            adjustments.push(`"${t.title}" was asked for ${fmtWhen(asked, zone, lang)} but it waits for ${waitsFor}: moved to ${fmtWhen(startOfDay(floorDay, zone), zone, lang)}.`);
          }
          startDay = floorDay;
        }
        const lowest = Math.max(floorMs ?? -Infinity, earliest);
        if (startDay !== null) {
          const at = findWorkBlock(Math.max(lowest, startOfDay(startDay, zone)), dur, busy, zone, { onlyDay: startDay });
          if (at !== null) {
            place(at);
          } else {
            ms = startOfDay(startDay, zone);
            dateOnly = true;
          }
        } else {
          // No date at all, but it has a length: the first free block from now.
          const at = findWorkBlock(lowest, dur, busy, zone);
          if (at !== null) {
            place(at);
            adjustments.push(`"${t.title}" had no date: placed at ${fmtWhen(ms, zone, lang)}.`);
          }
        }
      }
    } else if (asked !== null) {
      // No length: the date is kept unless it falls before what it waits for.
      if (askedDateOnly) {
        if (floorDay !== null && dayOf(asked, zone) < floorDay) {
          ms = startOfDay(floorDay, zone);
          adjustments.push(`"${t.title}" was asked for ${fmtWhen(asked, zone, lang)} but it waits for ${waitsFor}: moved to ${fmtWhen(ms, zone, lang)}.`);
        } else {
          ms = asked;
        }
        dateOnly = true;
      } else if (floorMs !== null && asked < floorMs) {
        ms = floorMs;
        dateOnly = isDateOnly(ms, zone);
        adjustments.push(`"${t.title}" was asked for ${fmtWhen(asked, zone, lang)} but it waits for ${waitsFor}: moved to ${fmtWhen(ms, zone, lang)}.`);
      } else {
        ms = asked;
      }
    } else if (floorDay !== null) {
      // No date, but it waits for something dated: that day, no time.
      ms = startOfDay(floorDay, zone);
      dateOnly = true;
      adjustments.push(`"${t.title}" had no date: set to ${fmtWhen(ms, zone, lang)}, the day of ${waitsFor}.`);
    }

    done.set(t.key, {
      key: t.key,
      id: newId(),
      title: t.title,
      dueAt: ms === null ? null : toZonedIso(ms, zone),
      dateOnly,
      ...(t.durationMinutes ? { durationMinutes: t.durationMinutes } : {}),
      ...(t.priority ? { priority: t.priority } : {}),
      dependsOn: deps.map((d) => d.id),
      ms,
    });
  }

  const tasks = sorted.order.map((t) => {
    const { ms: _ms, ...row } = done.get(t.key)!;
    return row;
  });

  const end = deadlineEnd(input.deadline, zone);
  // A date-only due is late only when its DAY is after the deadline's day.
  const lateTitles = (end === null
    ? []
    : tasks.filter((t) => {
        const due = msOf(t.dueAt);
        if (due === null) return false;
        return t.dateOnly ? due >= end : due > end;
      })
  ).map((t) => t.title);

  return { ok: true, tasks, adjustments, lateTitles, deadlineAtRisk: lateTitles.length > 0 };
}

// ─── The cascade ────────────────────────────────────────────────────────────

export interface Move {
  id: string;
  title: string;
  from: string | null;
  to: string;
  fromMs: number | null;
  toMs: number;
}

export interface DelayPlan {
  ok: true;
  task: Move;
  moved: Move[];
  /** Dependents that already fit after the move, so they stay. */
  stayed: string[];
  deadline: { date: string; atRisk: boolean; lateTitles: string[] } | null;
}

function openDependentsOf(snapshot: Snapshot, rootId: string): SnapTask[] {
  const out: SnapTask[] = [];
  const seen = new Set<string>([rootId]);
  const queue = [rootId];
  while (queue.length > 0) {
    const at = queue.shift()!;
    for (const t of snapshot.tasks) {
      if (seen.has(t.id) || t.isDone || !(t.dependsOn ?? []).includes(at)) continue;
      seen.add(t.id);
      out.push(t);
      queue.push(t.id);
    }
  }
  return out;
}

/**
 * Moves one task later and carries everything that waits on it, so the
 * chain stays in order. A dependent that still fits where it is stays.
 */
export function planDelay(
  snapshot: Snapshot,
  args: { id: string; days?: number; newDueAt?: string },
  zone: string,
  nowMs: number,
  language = 'en',
): DelayPlan | { ok: false; error: string } {
  const task = snapshot.tasks.find((t) => t.id === args.id);
  if (!task) return { ok: false, error: 'No task with that id.' };
  if (task.isDone) return { ok: false, error: `"${task.title}" is already done; there is nothing to delay.` };
  const oldMs = msOf(task.dueAt);

  let newMs: number;
  /** Moves by whole days when the user said days (or a date): wall-clock times stay. */
  let wholeDays: number | null = null;
  if (args.days !== undefined) {
    if (oldMs === null) {
      return { ok: false, error: `"${task.title}" has no date to push back. Ask which day it should be on, then call again with newDueAt.` };
    }
    wholeDays = args.days;
    newMs = shiftDays(oldMs, args.days, zone);
  } else {
    const asked = msOf(args.newDueAt);
    if (asked === null) return { ok: false, error: 'newDueAt is not a date.' };
    newMs = asked;
    if (oldMs !== null) {
      if (newMs <= oldMs) {
        return { ok: false, error: `That is not later than the current due (${fmtWhen(oldMs, zone, language)}). Use update_task to move it earlier.` };
      }
      const dayShift = daysBetween(dayOf(oldMs, zone), dayOf(newMs, zone));
      if (shiftDays(oldMs, dayShift, zone) === newMs) wholeDays = dayShift;
    }
  }
  if (newMs < nowMs - DAY) {
    return { ok: false, error: `${fmtWhen(newMs, zone, language)} is in the past. Ask the user which date they mean.` };
  }

  const move = (t: SnapTask, from: number | null, to: number): Move => ({
    id: t.id,
    title: t.title,
    from: from === null ? null : toZonedIso(from, zone),
    to: toZonedIso(to, zone),
    fromMs: from,
    toMs: to,
  });
  const root = move(task, oldMs, newMs);

  // The delay in the two forms a dependent can follow: an exact span for a
  // timed task, whole days for a task that has only a day.
  const spanMs = oldMs === null ? 0 : newMs - oldMs;
  const dayDelta = oldMs === null ? 0 : daysBetween(dayOf(oldMs, zone), dayOf(newMs, zone));

  const dependents = openDependentsOf(snapshot, task.id);
  const sorted = topoSort(dependents, (t) => t.id, (t) => t.dependsOn ?? []);
  const order = sorted.ok ? sorted.order : dependents;

  // Where each task stands after the move; dependents are judged against these.
  const dueNow = new Map<string, number | null>(snapshot.tasks.map((t) => [t.id, msOf(t.dueAt)]));
  dueNow.set(task.id, newMs);

  const moved: Move[] = [];
  const stayed: string[] = [];
  for (const dep of order) {
    const cur = dueNow.get(dep.id) ?? null;
    if (cur === null) continue;
    const dateOnly = isDateOnly(cur, zone);
    const dur = dep.durationMinutes ?? 0;
    const { floorMs, floorDay } = floorOf(
      (dep.dependsOn ?? []).map((id) => {
        const ms = dueNow.get(id) ?? null;
        return { ms, dateOnly: ms !== null && isDateOnly(ms, zone) };
      }),
      zone,
    );
    const fits = dateOnly
      ? floorDay === null || dayOf(cur, zone) >= floorDay
      : floorMs === null || cur - dur * MINUTE >= floorMs;
    if (fits) {
      stayed.push(dep.title);
      continue;
    }
    // Same amount as the delay; and never less than what it now has to wait for.
    let to = dateOnly
      ? startOfDay(addDay(dayOf(cur, zone), dayDelta), zone)
      : wholeDays !== null
        ? shiftDays(cur, wholeDays, zone)
        : cur + spanMs;
    if (dateOnly) {
      if (floorDay !== null && dayOf(to, zone) < floorDay) to = startOfDay(floorDay, zone);
    } else if (floorMs !== null && to - dur * MINUTE < floorMs) {
      to = floorMs + dur * MINUTE;
    }
    dueNow.set(dep.id, to);
    moved.push(move(dep, cur, to));
  }

  let deadline: DelayPlan['deadline'] = null;
  const project = task.projectId ? (snapshot.projects ?? []).find((p) => p.id === task.projectId) : undefined;
  if (project?.deadline) {
    const end = deadlineEnd(project.deadline, zone);
    if (end !== null) {
      const lateTitles = snapshot.tasks
        .filter((t) => t.projectId === project.id && !t.isDone)
        .filter((t) => {
          const due = dueNow.get(t.id) ?? null;
          if (due === null) return false;
          return isDateOnly(due, zone) ? due >= end : due > end;
        })
        .map((t) => t.title);
      deadline = { date: project.deadline, atRisk: lateTitles.length > 0, lateTitles };
    }
  }

  return { ok: true, task: root, moved, stayed, deadline };
}

// ─── Status ─────────────────────────────────────────────────────────────────

export interface ProjectStatus {
  project: { id: string; title: string; deadline?: string | null };
  /** In dependency order. */
  tasks: SnapTask[];
  done: number;
  open: number;
  /** The longest chain of open tasks, first to last. */
  critical: SnapTask[];
  criticalMinutes: number;
  /** Open tasks nothing is holding up. */
  ready: SnapTask[];
  /** Open tasks past their due. */
  overdue: SnapTask[];
  atRisk: boolean;
  reasons: string[];
}

export function findProject(
  snapshot: Snapshot,
  ref: { projectId?: string; title?: string },
): { ok: true; project: NonNullable<Snapshot['projects']>[number] } | { ok: false; error: string } {
  const projects = snapshot.projects ?? [];
  if (ref.projectId) {
    const p = projects.find((x) => x.id === ref.projectId);
    if (p) return { ok: true, project: p };
  }
  const norm = (s: string) => s.trim().replace(/\s+/g, ' ').toLocaleLowerCase();
  const wanted = norm(ref.title ?? '');
  if (wanted) {
    const exact = projects.filter((p) => norm(p.title) === wanted);
    const hits = exact.length > 0 ? exact : projects.filter((p) => norm(p.title).includes(wanted) || wanted.includes(norm(p.title)));
    if (hits.length === 1) return { ok: true, project: hits[0]! };
    if (hits.length > 1) {
      return { ok: false, error: `More than one project fits: ${hits.map((p) => `"${p.title}"`).join(', ')}. Ask which.` };
    }
  }
  return {
    ok: false,
    error: projects.length === 0
      ? 'There are no projects yet.'
      : `No project matches that. The projects are: ${projects.map((p) => `"${p.title}"`).join(', ')}.`,
  };
}

export function projectStatus(snapshot: Snapshot, projectId: string, zone: string, nowMs: number): ProjectStatus | null {
  const project = (snapshot.projects ?? []).find((p) => p.id === projectId);
  if (!project) return null;
  const all = snapshot.tasks.filter((t) => t.projectId === projectId);
  const sorted = topoSort(all, (t) => t.id, (t) => t.dependsOn ?? []);
  const tasks = sorted.ok ? sorted.order : all;
  const open = tasks.filter((t) => !t.isDone);
  const openIds = new Set(open.map((t) => t.id));

  // Longest chain among what is still to do: most tasks, then most minutes.
  const best = new Map<string, { len: number; minutes: number; prev: string | null }>();
  for (const t of open) {
    let top: { len: number; minutes: number; prev: string | null } = { len: 0, minutes: 0, prev: null };
    for (const d of t.dependsOn ?? []) {
      const b = best.get(d);
      if (!b || !openIds.has(d)) continue;
      if (b.len > top.len || (b.len === top.len && b.minutes > top.minutes)) top = { ...b, prev: d };
    }
    best.set(t.id, { len: top.len + 1, minutes: top.minutes + (t.durationMinutes ?? 0), prev: top.prev });
  }
  let tail: string | null = null;
  for (const t of open) {
    const b = best.get(t.id)!;
    const cur = tail === null ? null : best.get(tail)!;
    if (cur === null || b.len > cur.len || (b.len === cur.len && b.minutes > cur.minutes)) tail = t.id;
  }
  const critical: SnapTask[] = [];
  for (let at = tail; at !== null; at = best.get(at)!.prev) critical.unshift(open.find((t) => t.id === at)!);

  const ready = open.filter((t) => (t.dependsOn ?? []).every((d) => !openIds.has(d)));
  const overdue = open.filter((t) => {
    const due = msOf(t.dueAt);
    return due !== null && (isDateOnly(due, zone) ? due < startOfDay(dayOf(nowMs, zone), zone) : due < nowMs);
  });

  const reasons: string[] = [];
  const end = deadlineEnd(project.deadline, zone);
  if (end !== null) {
    const late = open.filter((t) => {
      const due = msOf(t.dueAt);
      return due !== null && (isDateOnly(due, zone) ? due >= end : due > end);
    });
    if (late.length > 0) reasons.push(`due after the deadline: ${late.map((t) => `"${t.title}"`).join(', ')}`);
  }
  // A late task that others wait for drags them with it.
  const blockers = overdue.filter((t) => open.some((o) => (o.dependsOn ?? []).includes(t.id)));
  if (blockers.length > 0) reasons.push(`overdue and holding others up: ${blockers.map((t) => `"${t.title}"`).join(', ')}`);

  return {
    project,
    tasks,
    done: tasks.length - open.length,
    open: open.length,
    critical,
    criticalMinutes: critical.reduce((s, t) => s + (t.durationMinutes ?? 0), 0),
    ready,
    overdue,
    atRisk: reasons.length > 0,
    reasons,
  };
}

// ─── Answers (what the model reads, and the actions for the device) ─────────

const LABELS: Record<string, { after: string; critical: string; overdue: string; done: string }> = {
  en: { after: 'after', critical: 'critical path', overdue: 'overdue', done: 'done' },
  he: { after: 'אחרי', critical: 'נתיב קריטי', overdue: 'באיחור', done: 'בוצע' },
};

/** Busy time the plan must keep clear of: the calendar and open tasks with a length. */
function busyFrom(snapshot: Snapshot): SlotEvent[] {
  const out: SlotEvent[] = snapshot.events.map((e) => ({ startsAt: e.startsAt, endsAt: e.endsAt ?? null }));
  for (const t of snapshot.tasks) {
    const due = msOf(t.dueAt);
    if (t.isDone || due === null || !t.durationMinutes) continue;
    out.push({ startsAt: new Date(due - t.durationMinutes * MINUTE).toISOString(), endsAt: new Date(due).toISOString() });
  }
  return out;
}

export function answerCreateProject(
  args: Record<string, unknown>,
  input: VoiceTurnInput,
  actions: VoiceAction[],
): string {
  const parsed = PROJECT_ARG_SCHEMAS.create_project.parse(args);
  const zone = input.timezone;
  const norm = (s: string) => s.trim().replace(/\s+/g, ' ').toLocaleLowerCase();
  const twin = (input.snapshot.projects ?? []).find((p) => norm(p.title) === norm(parsed.title));
  if (twin) {
    return JSON.stringify({
      ok: false,
      error: `A project called "${twin.title}" already exists. Say so; offer project_status to see it, or a different name for the new one.`,
    });
  }
  if (parsed.deadline && deadlineEnd(parsed.deadline, zone) === null) {
    return JSON.stringify({ ok: false, error: 'The deadline is not a date. Use YYYY-MM-DD.' });
  }

  const plan = planProject(parsed, {
    zone,
    nowMs: input.now.getTime(),
    busy: busyFrom(input.snapshot),
    language: input.language,
  });
  if (!plan.ok) return JSON.stringify({ ok: false, error: plan.error });

  const projectId = randomUUID();
  actions.push({
    tool: 'create_project',
    arguments: {
      projectId,
      title: parsed.title,
      ...(parsed.deadline ? { deadline: parsed.deadline } : {}),
      taskCount: plan.tasks.length,
    },
  });
  for (const t of plan.tasks) {
    actions.push({
      tool: 'create_task',
      arguments: {
        taskId: t.id,
        title: t.title,
        projectId,
        ...(t.dueAt ? { dueAt: t.dueAt } : {}),
        ...(t.durationMinutes ? { durationMinutes: t.durationMinutes } : {}),
        ...(t.priority ? { priority: t.priority } : {}),
        ...(t.dependsOn.length > 0 ? { dependsOn: t.dependsOn } : {}),
      },
    });
  }

  const byId = new Map(plan.tasks.map((t) => [t.id, t.title]));
  return JSON.stringify({
    ok: true,
    project: parsed.title,
    ...(parsed.deadline ? { deadline: parsed.deadline } : {}),
    tasks: plan.tasks.map((t) => ({
      title: t.title,
      due: t.dueAt ? fmtWhen(msOf(t.dueAt), zone, input.language) : 'no date',
      ...(t.durationMinutes ? { minutes: t.durationMinutes } : {}),
      ...(t.dependsOn.length > 0 ? { waitsFor: t.dependsOn.map((id) => byId.get(id)) } : {}),
    })),
    adjustments: plan.adjustments,
    deadlineAtRisk: plan.deadlineAtRisk,
    ...(plan.lateTitles.length > 0 ? { dueAfterDeadline: plan.lateTitles } : {}),
    instruction:
      'The project and its tasks are ALREADY on screen as one card waiting for approval (do NOT call create_task for them). ' +
      'Say in one or two sentences what you prepared — the project name and how many tasks. ' +
      'Then tell the user EVERY entry of `adjustments` in plain words (what moved and why). ' +
      (plan.deadlineAtRisk ? 'The deadline is AT RISK: say which tasks fall after it. ' : '') +
      'Never give times you did not read from `tasks`.',
  });
}

export function answerDelayTask(
  args: Record<string, unknown>,
  input: VoiceTurnInput,
  actions: VoiceAction[],
): string {
  const parsed = PROJECT_ARG_SCHEMAS.delay_task.safeParse(args);
  if (!parsed.success) {
    return JSON.stringify({ ok: false, error: 'Invalid arguments', issues: parsed.error.issues });
  }
  const zone = input.timezone;
  const plan = planDelay(input.snapshot, parsed.data, zone, input.now.getTime(), input.language);
  if (!plan.ok) return JSON.stringify({ ok: false, error: plan.error });

  actions.push({
    tool: 'update_task',
    arguments: { id: plan.task.id, matchTitle: plan.task.title, dueAt: plan.task.to },
  });
  for (const m of plan.moved) {
    actions.push({
      tool: 'update_task',
      // `cascade`: moved because of another task, not slipped by the user.
      arguments: { id: m.id, matchTitle: m.title, dueAt: m.to, cascade: true },
    });
  }

  const say = (m: Move) => ({
    title: m.title,
    from: fmtWhen(m.fromMs, zone, input.language),
    to: fmtWhen(m.toMs, zone, input.language),
  });
  return JSON.stringify({
    ok: true,
    delayed: say(plan.task),
    moved: plan.moved.map(say),
    stillFit: plan.stayed,
    ...(plan.deadline
      ? {
          deadline: {
            date: plan.deadline.date,
            atRisk: plan.deadline.atRisk,
            ...(plan.deadline.lateTitles.length > 0 ? { dueAfterDeadline: plan.deadline.lateTitles } : {}),
          },
        }
      : {}),
    instruction:
      'The moves are ALREADY on screen as rows waiting for approval (do NOT call update_task for them). ' +
      'Say what is delayed and EVERY task in `moved`, old → new, then that the ones in `stillFit` stay. ' +
      (plan.deadline
        ? plan.deadline.atRisk
          ? 'The project deadline is now AT RISK: say so and which tasks fall after it. '
          : 'The project deadline is still safe: say so. '
        : '') +
      'Never say "the plan is updated" without naming what moved.',
  });
}

export function answerProjectStatus(
  args: Record<string, unknown>,
  input: VoiceTurnInput,
  actions: VoiceAction[],
): string {
  const parsed = PROJECT_ARG_SCHEMAS.project_status.safeParse(args);
  if (!parsed.success) return JSON.stringify({ ok: false, error: 'Invalid arguments', issues: parsed.error.issues });
  const found = findProject(input.snapshot, parsed.data);
  if (!found.ok) return JSON.stringify({ ok: false, error: found.error });
  const zone = input.timezone;
  const status = projectStatus(input.snapshot, found.project.id, zone, input.now.getTime());
  if (!status) return JSON.stringify({ ok: false, error: 'No such project.' });

  const L = LABELS[input.language] ?? LABELS.en!;
  const titleOf = new Map(input.snapshot.tasks.map((t) => [t.id, t.title]));
  const criticalIds = new Set(status.critical.map((t) => t.id));
  const overdueIds = new Set(status.overdue.map((t) => t.id));

  actions.push({
    tool: 'present_checklist',
    arguments: {
      kind: 'tasks',
      title: status.project.title,
      items: status.tasks.slice(0, 20).map((t) => ({
        id: t.id,
        label: t.title,
        checked: t.isDone,
        detail: [
          fmtWhen(msOf(t.dueAt), zone, input.language),
          (t.dependsOn ?? []).length > 0
            ? `${L.after}: ${(t.dependsOn ?? []).map((d) => titleOf.get(d)).filter(Boolean).join(', ')}`
            : '',
          overdueIds.has(t.id) ? L.overdue : '',
          criticalIds.has(t.id) ? L.critical : '',
        ]
          .filter(Boolean)
          .join(' · '),
      })),
    },
  });

  const row = (t: SnapTask) => ({
    title: t.title,
    done: t.isDone,
    due: fmtWhen(msOf(t.dueAt), zone, input.language),
    ...(t.durationMinutes ? { minutes: t.durationMinutes } : {}),
    ...((t.dependsOn ?? []).length > 0
      ? { waitsFor: (t.dependsOn ?? []).map((d) => titleOf.get(d)).filter(Boolean) }
      : {}),
  });
  return JSON.stringify({
    ok: true,
    project: status.project.title,
    ...(status.project.deadline ? { deadline: status.project.deadline } : {}),
    done: status.done,
    open: status.open,
    tasks: status.tasks.map(row),
    criticalPath: status.critical.map((t) => t.title),
    criticalPathMinutes: status.criticalMinutes,
    readyToStart: status.ready.map((t) => t.title),
    overdue: status.overdue.map((t) => t.title),
    atRisk: status.atRisk,
    ...(status.reasons.length > 0 ? { atRiskBecause: status.reasons } : {}),
    instruction:
      'The tasks are ALREADY on screen as a checklist (do NOT call present_checklist). ' +
      'Say in two or three sentences: how many are done of how many, what can start now, the critical path, and whether the deadline is at risk and why. ' +
      'Quote these; never work the chain out yourself.',
  });
}

// ─── What she is told about the data ────────────────────────────────────────

/** The projects list, for the agenda block. Empty when there are none. */
export function describeProjects(snapshot: Snapshot, timezone: string): string {
  const projects = snapshot.projects ?? [];
  if (projects.length === 0) return '';
  const rows = projects.map((p) => {
    const mine = snapshot.tasks.filter((t) => t.projectId === p.id);
    const done = mine.filter((t) => t.isDone).length;
    const end = deadlineEnd(p.deadline, timezone);
    return `- [${p.id}] ${p.title} — ${mine.length} tasks, ${done} done${
      p.deadline ? `, deadline ${fmtWhen(end === null ? null : end - 1, timezone)}` : ''
    }`;
  });
  return `PROJECTS (a task in one carries its project, what it waits for and its length; moving one later is delay_task):\n${rows.join('\n')}`;
}

/** What one task line says beyond its title and due: priority, length, project, waits. */
export function describeTaskExtras(t: SnapTask, snapshot: Snapshot): string {
  const bits: string[] = [];
  if (t.priority) bits.push(`priority ${t.priority}`);
  if (t.durationMinutes) bits.push(`${t.durationMinutes} min`);
  // An errand tied to a place: fit_errands uses it to find a meeting nearby.
  if (t.locationHint) bits.push(`place "${t.locationHint}"`);
  if (t.projectId) {
    const p = (snapshot.projects ?? []).find((x) => x.id === t.projectId);
    if (p) bits.push(`project "${p.title}"`);
  }
  if ((t.dependsOn ?? []).length > 0) {
    const names = (t.dependsOn ?? [])
      .map((id) => snapshot.tasks.find((x) => x.id === id))
      .filter((x): x is SnapTask => !!x && !x.isDone)
      .map((x) => `"${x.title}"`);
    if (names.length > 0) bits.push(`waits for ${names.join(', ')}`);
  }
  return bits.length > 0 ? ` — ${bits.join(', ')}` : '';
}
