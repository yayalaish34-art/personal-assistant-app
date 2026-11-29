import { randomUUID } from 'node:crypto';
import { z } from 'zod';

import type { Snapshot, VoiceAction, VoiceTurnInput } from './agent.js';
import {
  addDays,
  freeWindowsForDay,
  fromLocal,
  today,
  type AvailabilityEvent,
  type AvailabilityPrefs,
} from './availability.js';
import { deadlineEnd } from './projects.js';
import { toZonedIso } from './slots.js';
import { spokenField } from './spoken.js';
import type { Point } from './travel.js';
import { geocode } from './travel.js';

// Planning: split a big job into time blocks, and look at the week as a whole.
//
// Both answer questions the model used to answer by squinting at the agenda
// text — "I need four hours for the client deck before Thursday" got three
// invented slots, one of them on top of a meeting; "plan my week" got a
// paragraph. Here the searching is done in code, with the same availability
// engine "when am I free?" uses (sleep, the buffer between things, and the
// drive to the next meeting all counted), and the model is handed finished
// facts to say.
//
// DESIGN CHOICE — blocks are calendar EVENTS, not tasks with durations. A block
// is a promise of a stretch of time, and events are what the rest of the system
// already respects: a later "when am I free?" sees them, a meeting cannot be
// booked on top of one without a clash being said, and they show in the day
// view with a start and an end. A task with a duration has only a due moment
// (by this app's convention, the END of its block) and is invisible to the clash
// and travel checks. The blocks go onto the approval card as ONE row.

const MINUTE = 60_000;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Work blocks start on the hour or the half hour. */
const ALIGN_MINUTES = 30;
/** Nothing is placed closer than this to right now. */
const LEAD_MINUTES = 15;
/** With no deadline, this many days ahead are searched. */
const DEFAULT_SEARCH_DAYS = 14;
/** With a far deadline, the search still stops here. */
const MAX_SEARCH_DAYS = 31;
/** Default length of one block. */
export const DEFAULT_BLOCK_MINUTES = 60;
/** Minutes kept clear between two blocks on the same day, at least. */
const BLOCK_GAP_MINUTES = 15;
/** A day with this much booked is heavy. */
export const OVERLOAD_BOOKED_MINUTES = 6 * 60;
export const OVERLOAD_EVENTS = 5;
export const OVERLOAD_ITEMS = 8;
/** The week view looks this many days ahead. */
const WEEK_DAYS = 7;
/** How many open tasks the week view offers places for. */
const MAX_SUGGESTIONS = 6;
/** How long an undated task is given when it has no length. */
const DEFAULT_TASK_MINUTES = 30;

// ─── Argument schemas and tool definitions ──────────────────────────────────

export const PLANNING_ARG_SCHEMAS = {
  plan_work_blocks: z.object({
    title: z.string().trim().min(1).max(120),
    totalMinutes: z.number().int().min(15).max(60 * 60),
    blockMinutes: z.number().int().min(15).max(4 * 60).optional(),
    deadline: z.string().min(4).max(40).optional(),
    earliestHour: z.number().int().min(0).max(23).optional(),
    latestHour: z.number().int().min(1).max(24).optional(),
  }),
  plan_week: z.object({
    fromDate: z.string().regex(DAY_RE, 'YYYY-MM-DD').optional(),
  }),
} as const;

export const PLANNING_TOOLS = [
  {
    type: 'function' as const,
    function: {
      name: 'plan_work_blocks',
      description:
        'Split a big job into focused TIME BLOCKS in the calendar — "I need four hours for the client presentation before Thursday", "block time for the report". It finds the free blocks IN CODE (before the deadline, clear of every meeting and its drive, outside sleep, inside the user\'s working hours unless earliestHour/latestHour say otherwise) and prepares them as calendar events on ONE approval row. Call it once; never create_event once per block. Ask first for what is missing — how long in total, and by when — never invent them. `blockMinutes` defaults to 60. If not everything fits you are told how many minutes did not, and you offer a later deadline, shorter blocks or wider hours.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'The job, short: "Client presentation".' },
          totalMinutes: { type: 'number', description: 'Total work needed, in minutes (4 hours = 240).' },
          blockMinutes: { type: 'number', description: 'Length of one block in minutes. Omit for 60.' },
          deadline: {
            type: 'string',
            description: 'When it must be done: YYYY-MM-DD (that whole day counts) or ISO-8601 with offset. Omit if the user gave none.',
          },
          earliestHour: { type: 'number', description: 'Local hour (0-23) blocks may not start before. Omit to use the user\'s working hours.' },
          latestHour: { type: 'number', description: 'Local hour (1-24) blocks must end by. Omit to use the user\'s working hours.' },
        },
        required: ['title', 'totalMinutes'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'plan_week',
      description:
        'Look at the coming 7 days as a whole, computed in code: per day the meetings, the tasks due, the free windows and whether the day is overloaded — and a summary card goes on the screen. Call it for "plan my week", "what does my week look like", "how busy am I this week". It also returns places for the open tasks that have no day (or are overdue) in the free windows of the lighter days. It changes nothing: after it, offer to place them, and on a yes call update_task for each (they wait on the approval card). NEVER work out the week from the agenda yourself.',
      parameters: {
        type: 'object',
        properties: {
          fromDate: { type: 'string', description: 'First day, YYYY-MM-DD. Omit for today.' },
        },
        required: [],
      },
    },
  },
];

export const PLANNING_RULES = [
  '- A BIG JOB IN BLOCKS: "I need four hours for X before Thursday", "block time for the report", "split this over the week" is ONE plan_work_blocks call (title, totalMinutes, and deadline when they gave one). If the total time or the deadline is missing, ask ONE short question first. The blocks wait on the approval card as one row — never create_event once per block. Tell the user the days and times from the result (use `spoken` in Hebrew), and if `unplacedMinutes` is above 0 say how much did not fit and offer a later deadline, shorter blocks or longer days.',
  '- PLAN MY WEEK ("תתכננו לי את השבוע", "what does my week look like"): call plan_week. A summary card is shown for you; say in two short sentences which day is heaviest and which is lightest. Then, if it returned `suggestions` for open tasks, OFFER to place them ("want me to put the invoices on Tuesday at ten?"). Only on a yes call update_task with the dueAt it gave — the change waits on the approval card. Never move anything on your own and never place work on an overloaded day.',
];

// ─── Helpers ────────────────────────────────────────────────────────────────

const norm = (s: string) => s.trim().replace(/\s+/g, ' ').toLocaleLowerCase();

const LANG_TAG: Record<string, string> = { he: 'he-IL', en: 'en-US' };

/** "Sun 29 Nov" in the user's language, for a plain local day. */
export function dayLabel(date: string, language: string): string {
  const tag = LANG_TAG[language] ?? language;
  const noon = Date.parse(`${date}T12:00:00Z`);
  try {
    return new Intl.DateTimeFormat(tag, { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' }).format(noon);
  } catch {
    return date;
  }
}

/** "HH:MM" on the user's clock. */
function clockOf(ms: number, zone: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(ms));
}

/** "Sun 10:00" — the weekday and the clock, as the approval row shows it. */
function stamp(ms: number, zone: string, language: string): string {
  const tag = LANG_TAG[language] ?? language;
  let day: string;
  try {
    day = new Intl.DateTimeFormat(tag, { timeZone: zone, weekday: 'short' }).format(ms);
  } catch {
    day = '';
  }
  return `${day} ${clockOf(ms, zone)}`.trim();
}

/** "1h", "1h30", "45m" */
export function lengthLabel(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m}m`;
  return m === 0 ? `${h}h` : `${h}h${String(m).padStart(2, '0')}`;
}

function prefsOf(input: Pick<VoiceTurnInput, 'profile'>): AvailabilityPrefs | undefined {
  const p = input.profile;
  return p
    ? { sleepStartHour: p.sleepStartHour, sleepEndHour: p.sleepEndHour, bufferMinutes: p.bufferMinutes }
    : undefined;
}

/** A date-only due is local midnight or 23:59. */
function isDateOnly(ms: number, zone: string): boolean {
  const c = clockOf(ms, zone);
  return c === '00:00' || c === '23:59';
}

/** Everything already holding time: events, and timed tasks that have a length. */
function busyOf(snapshot: Snapshot, zone: string): AvailabilityEvent[] {
  const out: AvailabilityEvent[] = snapshot.events.map((e) => ({
    title: e.title,
    startsAt: e.startsAt,
    endsAt: e.endsAt ?? null,
    location: e.location ?? null,
  }));
  for (const t of snapshot.tasks) {
    const due = t.dueAt ? Date.parse(t.dueAt) : NaN;
    if (t.isDone || !Number.isFinite(due) || !t.durationMinutes || isDateOnly(due, zone)) continue;
    // By this app's convention a task with a length is due at the END of its block.
    out.push({
      title: t.title,
      startsAt: new Date(due - t.durationMinutes * MINUTE).toISOString(),
      endsAt: new Date(due).toISOString(),
    });
  }
  return out;
}

const hourParts = (day: string) => day.split('-').map(Number) as [number, number, number];

/** The instant `hour:00` local on a day. Hour 24 is the next midnight. */
function atHour(day: string, hour: number, zone: string): number {
  const [y, m, d] = hourParts(day);
  return fromLocal(y, m, d, hour, 0, zone);
}

const alignUp = (ms: number) => Math.ceil(ms / (ALIGN_MINUTES * MINUTE)) * ALIGN_MINUTES * MINUTE;

// ─── Work blocks ────────────────────────────────────────────────────────────

export interface WorkBlock {
  startMs: number;
  endMs: number;
  minutes: number;
}

export interface WorkBlockPlan {
  blocks: WorkBlock[];
  requestedBlocks: number;
  placedMinutes: number;
  unplacedMinutes: number;
}

/** The block sizes: whole blocks, then whatever is left. */
export function blockSizes(totalMinutes: number, blockMinutes: number): number[] {
  const sizes: number[] = [];
  let left = totalMinutes;
  while (left > 0) {
    const size = Math.min(blockMinutes, left);
    sizes.push(size);
    left -= size;
  }
  return sizes;
}

/**
 * Finds a free block for each size, spread across days.
 *
 * One block per day first, then a second on the days that still have room, and
 * so on: four hours of deck work is better as four mornings than as one long
 * afternoon, and the first pass leaves the days between the blocks free. Each
 * block starts on the hour or half hour, inside [earliestHour, latestHour] and
 * before the deadline, in a window the availability engine says is free.
 */
export async function planWorkBlocks(input: {
  totalMinutes: number;
  blockMinutes: number;
  deadlineMs: number | null;
  earliestHour: number;
  latestHour: number;
  snapshot: Snapshot;
  zone: string;
  nowMs: number;
  prefs?: AvailabilityPrefs;
  resolve?: (place: string) => Promise<Point | null>;
}): Promise<WorkBlockPlan> {
  const { zone, nowMs, deadlineMs, snapshot, prefs } = input;
  const resolve = input.resolve ?? geocode;
  const sizes = blockSizes(input.totalMinutes, input.blockMinutes);
  const start = nowMs + LEAD_MINUTES * MINUTE;
  const firstDay = today(zone, nowMs);
  const lastDay = deadlineMs !== null ? today(zone, deadlineMs - 1) : addDays(firstDay, DEFAULT_SEARCH_DAYS - 1);
  const busy = busyOf(snapshot, zone);

  // The free windows of each day, clipped to the hours and the deadline.
  const days: { date: string; windows: { s: number; e: number }[]; placed: number }[] = [];
  for (let i = 0; i < MAX_SEARCH_DAYS; i++) {
    const date = addDays(firstDay, i);
    if (date > lastDay) break;
    const day = await freeWindowsForDay(date, busy, zone, nowMs, prefs, resolve);
    const opens = Math.max(atHour(date, input.earliestHour, zone), start);
    const closes = Math.min(atHour(date, input.latestHour, zone), deadlineMs ?? Number.POSITIVE_INFINITY);
    const windows = day.windows
      .map((w) => ({ s: Math.max(Date.parse(w.startsAt), opens), e: Math.min(Date.parse(w.endsAt), closes) }))
      .filter((w) => w.e - alignUp(w.s) >= 15 * MINUTE);
    days.push({ date, windows, placed: 0 });
  }

  const blocks: WorkBlock[] = [];
  const remaining = [...sizes];
  const maxPass = sizes.length;
  for (let pass = 1; pass <= maxPass && remaining.length > 0; pass++) {
    let progressed = false;
    for (const day of days) {
      while (day.placed < pass && remaining.length > 0) {
        const size = remaining[0]!;
        const w = day.windows.find((x) => alignUp(x.s) + size * MINUTE <= x.e);
        if (!w) break;
        const s = alignUp(w.s);
        const e = s + size * MINUTE;
        blocks.push({ startMs: s, endMs: e, minutes: size });
        // What is left of the window starts after a gap, so two blocks never touch.
        w.s = e + Math.max(BLOCK_GAP_MINUTES, prefs?.bufferMinutes ?? 0) * MINUTE;
        day.placed += 1;
        remaining.shift();
        progressed = true;
      }
    }
    if (!progressed && pass > 1) break;
  }
  blocks.sort((a, b) => a.startMs - b.startMs);
  const placedMinutes = blocks.reduce((s, b) => s + b.minutes, 0);
  return {
    blocks,
    requestedBlocks: sizes.length,
    placedMinutes,
    unplacedMinutes: input.totalMinutes - placedMinutes,
  };
}

/** The title of block `n` of `of`: "Client presentation (2/4)". */
export const blockTitle = (title: string, n: number, of: number) => `${title} (${n}/${of})`;

export async function answerPlanWorkBlocks(
  args: Record<string, unknown>,
  input: VoiceTurnInput,
  actions: VoiceAction[],
  resolve?: (place: string) => Promise<Point | null>,
): Promise<string> {
  const parsed = PLANNING_ARG_SCHEMAS.plan_work_blocks.parse(args);
  const zone = input.timezone;
  const nowMs = input.now.getTime();
  const lang = input.language;

  const deadlineMs = parsed.deadline ? deadlineEnd(parsed.deadline, zone) : null;
  if (parsed.deadline && deadlineMs === null) {
    return JSON.stringify({ ok: false, error: 'The deadline is not a date. Use YYYY-MM-DD, or ask the user which day they mean.' });
  }
  if (deadlineMs !== null && deadlineMs <= nowMs + LEAD_MINUTES * MINUTE) {
    return JSON.stringify({
      ok: false,
      error: 'The deadline has already passed.',
      instruction: 'Tell the user in one sentence the deadline is already past and ask for a later one.',
    });
  }

  // The same job planned twice would double the blocks.
  const existing = input.snapshot.events
    .filter((e) => {
      const s = Date.parse(e.startsAt);
      if (!Number.isFinite(s) || s < nowMs) return false;
      const m = /^(.*) \((\d+)\/(\d+)\)$/.exec(e.title);
      return m !== null && norm(m[1]!) === norm(parsed.title);
    })
    .sort((a, b) => a.startsAt.localeCompare(b.startsAt));
  if (existing.length > 0) {
    return JSON.stringify({
      ok: false,
      error: `"${parsed.title}" already has ${existing.length} work block(s) coming up in the calendar.`,
      existing: existing.map((e) => ({ title: e.title, startsAt: e.startsAt, ...spokenField(lang, zone, e.startsAt) })),
      instruction:
        'Say they already exist and ask whether to keep them, or to replace them (then delete the old ones with delete_event and plan again). Do not plan a second set on your own.',
    });
  }

  const profile = input.profile;
  const earliest = parsed.earliestHour ?? profile?.workStartHour ?? 9;
  const latest = parsed.latestHour ?? profile?.workEndHour ?? 18;
  if (latest <= earliest) {
    return JSON.stringify({ ok: false, error: 'The latest hour has to be after the earliest hour.' });
  }
  const blockMinutes = Math.min(parsed.blockMinutes ?? DEFAULT_BLOCK_MINUTES, parsed.totalMinutes);

  const plan = await planWorkBlocks({
    totalMinutes: parsed.totalMinutes,
    blockMinutes,
    deadlineMs,
    earliestHour: earliest,
    latestHour: latest,
    snapshot: input.snapshot,
    zone,
    nowMs,
    prefs: prefsOf(input),
    resolve,
  });

  if (plan.blocks.length === 0) {
    return JSON.stringify({
      ok: false,
      error: `No free block of ${lengthLabel(blockMinutes)} was found${deadlineMs ? ' before the deadline' : ' in the next two weeks'}, between ${earliest}:00 and ${latest}:00.`,
      instruction:
        'Nothing was prepared. Say so in one sentence and offer: a later deadline, shorter blocks, or wider hours (earlier start or later finish) — then call plan_work_blocks again with what they choose.',
    });
  }

  const groupId = randomUUID();
  const total = plan.blocks.length;
  plan.blocks.forEach((b, i) => {
    actions.push({
      tool: 'create_event',
      arguments: {
        title: blockTitle(parsed.title, i + 1, total),
        startsAt: toZonedIso(b.startMs, zone),
        endsAt: toZonedIso(b.endMs, zone),
        // The card folds every block with the same id into one row.
        workBlockId: groupId,
        workBlockTitle: parsed.title,
      },
    });
  });

  const lengths = new Set(plan.blocks.map((b) => b.minutes));
  const summary =
    (lengths.size === 1 ? `${total} × ${lengthLabel(plan.blocks[0]!.minutes)}` : `${total} blocks`) +
    ` · ${plan.blocks.map((b) => stamp(b.startMs, zone, lang)).join(', ')}`;

  return JSON.stringify({
    ok: true,
    title: parsed.title,
    requestedMinutes: parsed.totalMinutes,
    placedMinutes: plan.placedMinutes,
    unplacedMinutes: plan.unplacedMinutes,
    ...(parsed.deadline ? { deadline: parsed.deadline } : {}),
    hours: `${earliest}:00–${latest}:00`,
    summary,
    blocks: plan.blocks.map((b, i) => ({
      n: i + 1,
      day: dayLabel(today(zone, b.startMs), lang),
      time: `${clockOf(b.startMs, zone)}–${clockOf(b.endMs, zone)}`,
      minutes: b.minutes,
      startsAt: toZonedIso(b.startMs, zone),
      ...(lang === 'he' ? { spokenStart: spokenField(lang, zone, toZonedIso(b.startMs, zone)).spoken } : {}),
    })),
    instruction:
      'The work blocks are ALREADY prepared as calendar events on ONE row of the approval card (do NOT call create_event for them) and nothing is saved until the user approves. ' +
      `Say in one or two sentences: how many blocks and how long, and on which days and at what times (read them from "blocks"${lang === 'he' ? ', saying the times as in spokenStart' : ''}). Then ask them to approve. ` +
      (plan.unplacedMinutes > 0
        ? `NOT everything fit: ${plan.unplacedMinutes} minutes (${lengthLabel(plan.unplacedMinutes)}) could not be placed${deadlineMs ? ' before the deadline' : ''}. Say so plainly and offer a later deadline, shorter blocks or longer days. `
        : '') +
      'Never give a day or a time that is not in "blocks".',
  });
}

// ─── The week ───────────────────────────────────────────────────────────────

type SnapTask = Snapshot['tasks'][number];

const PRIORITY_RANK: Record<string, number> = { High: 0, Medium: 1, Low: 2 };

export interface WeekDay {
  date: string;
  events: { title: string; startMs: number; endMs: number; location?: string }[];
  tasksDue: { id: string; title: string; timeMs: number | null; priority?: string }[];
  windows: { s: number; e: number; minutes: number }[];
  bookedMinutes: number;
  overloaded: boolean;
  eveningClosedBy?: string;
}

/** The week's days with their meetings, tasks, free windows and load. */
export async function buildWeek(input: {
  fromDate: string;
  snapshot: Snapshot;
  zone: string;
  nowMs: number;
  prefs?: AvailabilityPrefs;
  resolve?: (place: string) => Promise<Point | null>;
}): Promise<WeekDay[]> {
  const { snapshot, zone, nowMs, prefs } = input;
  const resolve = input.resolve ?? geocode;
  const busy = busyOf(snapshot, zone);
  const out: WeekDay[] = [];
  for (let i = 0; i < WEEK_DAYS; i++) {
    const date = addDays(input.fromDate, i);
    const events = snapshot.events
      .map((e) => {
        const s = Date.parse(e.startsAt);
        const rawEnd = e.endsAt ? Date.parse(e.endsAt) : NaN;
        return {
          title: e.title,
          startMs: s,
          endMs: Number.isFinite(rawEnd) && rawEnd > s ? rawEnd : s + 60 * MINUTE,
          ...(e.location?.trim() ? { location: e.location.trim() } : {}),
        };
      })
      .filter((e) => Number.isFinite(e.startMs) && today(zone, e.startMs) === date)
      .sort((a, b) => a.startMs - b.startMs);
    const tasksDue = snapshot.tasks
      .filter((t) => !t.isDone && t.dueAt && Number.isFinite(Date.parse(t.dueAt)) && today(zone, Date.parse(t.dueAt)) === date)
      .map((t) => {
        const due = Date.parse(t.dueAt!);
        return {
          id: t.id,
          title: t.title,
          timeMs: isDateOnly(due, zone) ? null : due,
          ...(t.priority ? { priority: t.priority } : {}),
        };
      });
    const free = await freeWindowsForDay(date, busy, zone, nowMs, prefs, resolve);
    const bookedMinutes = events.reduce((s, e) => s + Math.round((e.endMs - e.startMs) / MINUTE), 0);
    const overloaded =
      bookedMinutes >= OVERLOAD_BOOKED_MINUTES ||
      events.length >= OVERLOAD_EVENTS ||
      events.length + tasksDue.length >= OVERLOAD_ITEMS;
    out.push({
      date,
      events,
      tasksDue,
      windows: free.windows.map((w) => ({ s: Date.parse(w.startsAt), e: Date.parse(w.endsAt), minutes: w.minutes })),
      bookedMinutes,
      overloaded,
      ...(free.eveningClosedBy ? { eveningClosedBy: free.eveningClosedBy } : {}),
    });
  }
  return out;
}

export interface TaskPlacement {
  taskId: string;
  title: string;
  priority?: string;
  date: string;
  startMs: number;
  endMs: number;
  dueAt: string;
}

/**
 * Places open tasks that have no day (or are overdue) into the free windows of
 * days that are not overloaded, highest priority first, earliest day first.
 * Windows are used up as they are filled, so two tasks never share minutes.
 */
export function placeOpenTasks(
  week: WeekDay[],
  tasks: SnapTask[],
  zone: string,
  fromHour: number,
  toHour: number,
): TaskPlacement[] {
  const windows = week.map((d) => ({
    day: d,
    free: d.windows
      .map((w) => ({
        s: Math.max(w.s, atHour(d.date, fromHour, zone)),
        e: Math.min(w.e, atHour(d.date, toHour, zone)),
      }))
      .filter((w) => w.e - alignUp(w.s) >= 15 * MINUTE),
  }));
  const ordered = [...tasks].sort(
    (a, b) =>
      (PRIORITY_RANK[a.priority ?? 'Medium'] ?? 1) - (PRIORITY_RANK[b.priority ?? 'Medium'] ?? 1) ||
      a.title.localeCompare(b.title),
  );
  const out: TaskPlacement[] = [];
  for (const t of ordered) {
    if (out.length >= MAX_SUGGESTIONS) break;
    const minutes = t.durationMinutes && t.durationMinutes > 0 ? Math.round(t.durationMinutes) : DEFAULT_TASK_MINUTES;
    for (const { day, free } of windows) {
      if (day.overloaded) continue;
      const w = free.find((x) => alignUp(x.s) + minutes * MINUTE <= x.e);
      if (!w) continue;
      const s = alignUp(w.s);
      const e = s + minutes * MINUTE;
      w.s = e + BLOCK_GAP_MINUTES * MINUTE;
      out.push({
        taskId: t.id,
        title: t.title,
        ...(t.priority ? { priority: t.priority } : {}),
        date: day.date,
        startMs: s,
        endMs: e,
        // A task with a length is due at the end of its block; one without, at its start.
        dueAt: toZonedIso(t.durationMinutes ? e : s, zone),
      });
      break;
    }
  }
  return out;
}

const LABELS: Record<string, Record<string, string>> = {
  en: {
    title: 'Week ahead',
    meetings: 'Meetings',
    due: 'Tasks due',
    free: 'Free time',
    busiest: 'Busiest',
    heavy: 'heavy day',
    open: 'open tasks have no day',
    clearDay: 'wide open',
    booked: 'booked',
  },
  he: {
    title: 'השבוע הקרוב',
    meetings: 'פגישות',
    due: 'משימות ליעד',
    free: 'זמן פנוי',
    busiest: 'היום העמוס',
    heavy: 'יום עמוס',
    open: 'משימות פתוחות בלי יום',
    clearDay: 'פנוי לגמרי',
    booked: 'תפוס',
  },
};

export async function answerPlanWeek(
  args: Record<string, unknown>,
  input: VoiceTurnInput,
  actions: VoiceAction[],
  resolve?: (place: string) => Promise<Point | null>,
): Promise<string> {
  const parsed = PLANNING_ARG_SCHEMAS.plan_week.parse(args);
  const zone = input.timezone;
  const nowMs = input.now.getTime();
  const lang = input.language;
  const L = LABELS[lang] ?? LABELS.en!;
  const fromDate = parsed.fromDate ?? today(zone, nowMs);

  const week = await buildWeek({ fromDate, snapshot: input.snapshot, zone, nowMs, prefs: prefsOf(input), resolve });

  // Open tasks that have no day, or whose day has gone, and are free to place.
  const todayMs = atHour(fromDate, 0, zone);
  const loose = input.snapshot.tasks.filter((t) => {
    if (t.isDone || t.projectId) return false;
    if (!t.dueAt) return true;
    const due = Date.parse(t.dueAt);
    return Number.isFinite(due) && due < todayMs;
  });
  const profile = input.profile;
  const suggestions = placeOpenTasks(week, loose, zone, profile?.workStartHour ?? 9, 21);

  const totalEvents = week.reduce((s, d) => s + d.events.length, 0);
  const totalDue = week.reduce((s, d) => s + d.tasksDue.length, 0);
  const freeMinutes = week.reduce((s, d) => s + d.windows.reduce((a, w) => a + w.minutes, 0), 0);
  const busiest = [...week].sort((a, b) => b.bookedMinutes - a.bookedMinutes || b.events.length - a.events.length)[0]!;
  const lightest = [...week].sort((a, b) => a.bookedMinutes - b.bookedMinutes || a.events.length - b.events.length)[0]!;

  // The card: a few numbers and at most five lines worth reading.
  const highlights: string[] = [];
  for (const d of week.filter((x) => x.overloaded).slice(0, 3)) {
    highlights.push(
      `${dayLabel(d.date, lang)} — ${L.heavy}: ${d.events.length} ${L.meetings}, ${lengthLabel(d.bookedMinutes)} ${L.booked}${d.tasksDue.length ? `, ${d.tasksDue.length} ${L.due}` : ''}`,
    );
  }
  if (lightest.events.length === 0 && highlights.length < 5) {
    highlights.push(`${dayLabel(lightest.date, lang)} — ${L.clearDay}`);
  }
  if (loose.length > 0 && highlights.length < 5) highlights.push(`${loose.length} ${L.open}`);

  actions.push({
    tool: 'present_summary',
    arguments: {
      title: L.title,
      stats: [
        { label: L.meetings, value: String(totalEvents) },
        { label: L.due, value: String(totalDue) },
        { label: L.free, value: lengthLabel(week.reduce((s, d) => s + d.windows.reduce((a, w) => a + w.minutes, 0), 0)) },
        ...(busiest.events.length > 0
          ? [{ label: L.busiest, value: `${dayLabel(busiest.date, lang)} (${busiest.events.length})` }]
          : []),
      ],
      highlights: highlights.slice(0, 5),
    },
  });

  return JSON.stringify({
    ok: true,
    from: fromDate,
    totals: { meetings: totalEvents, tasksDue: totalDue, freeMinutes },
    busiestDay: dayLabel(busiest.date, lang),
    lightestDay: dayLabel(lightest.date, lang),
    days: week.map((d) => ({
      date: d.date,
      day: dayLabel(d.date, lang),
      overloaded: d.overloaded,
      bookedMinutes: d.bookedMinutes,
      ...(d.eveningClosedBy ? { eveningTakenBy: d.eveningClosedBy } : {}),
      events: d.events.map((e) => ({
        title: e.title,
        time: `${clockOf(e.startMs, zone)}–${clockOf(e.endMs, zone)}`,
        ...(lang === 'he' ? { spoken: spokenField(lang, zone, new Date(e.startMs).toISOString()).spoken } : {}),
        ...(e.location ? { location: e.location } : {}),
      })),
      tasksDue: d.tasksDue.map((t) => ({
        title: t.title,
        ...(t.timeMs !== null ? { time: clockOf(t.timeMs, zone) } : {}),
        ...(t.priority ? { priority: t.priority } : {}),
      })),
      freeWindows: d.windows.map((w) => ({
        from: clockOf(w.s, zone),
        to: clockOf(w.e, zone),
        minutes: w.minutes,
      })),
    })),
    overdueOrUndated: loose.map((t) => ({ id: t.id, title: t.title, ...(t.priority ? { priority: t.priority } : {}) })),
    suggestions: suggestions.map((s) => ({
      taskId: s.taskId,
      title: s.title,
      day: dayLabel(s.date, lang),
      time: `${clockOf(s.startMs, zone)}–${clockOf(s.endMs, zone)}`,
      ...(lang === 'he' ? { spoken: spokenField(lang, zone, new Date(s.startMs).toISOString()).spoken } : {}),
      dueAt: s.dueAt,
    })),
    instruction:
      'The week summary card is ALREADY on screen (do NOT call present_summary or present_timeline). ' +
      'Say in two short sentences how the week looks: the heaviest day (busiestDay, and which days are overloaded) and the lightest. Do not read every day out. ' +
      (suggestions.length > 0
        ? 'Then offer to place the open tasks in the free windows, naming one or two from "suggestions" with their day and time. Only if the user agrees call update_task with the task id, its exact title as matchTitle and the dueAt given — the change waits on the approval card. Never place anything on an overloaded day.'
        : loose.length > 0
          ? 'There are open tasks with no day but no free window fits them this week; say so and offer a longer horizon.'
          : 'There are no open tasks waiting for a day.'),
  });
}
