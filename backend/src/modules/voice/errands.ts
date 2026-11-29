import { z } from 'zod';

import type { Snapshot, VoiceAction, VoiceTurnInput } from './agent.js';
import { freeWindowsForDay, today, type AvailabilityEvent, type FreeWindow } from './availability.js';
import { classifyErrand } from './errand-classifier.js';
import { spokenField } from './spoken.js';
import { toZonedIso } from './slots.js';
import {
  distanceKm,
  eventPoint,
  findNearbySmart,
  geocode,
  travelMinutes,
  type Point,
} from './travel.js';

// Errands in the day's route.
//
// A task like "pick up the dry cleaning" with a place, and a day with meetings
// in known places, are two halves of one plan the user never sees: the cleaner
// is two streets from tomorrow's 14:00. This works the combination out IN CODE —
// which errand sits next to which meeting, and whether there is real room beside
// it once the drive is counted — and hands the model finished proposals. The
// model offers them; the user's yes turns into an ordinary update_task, which
// goes through the approval card like every other change. Nothing is written
// here.
//
// Also here: what the model is told when a new entry clashes with an existing
// one (`clashPriorities`) — so "which one should give way?" is a question with
// facts behind it rather than a coin toss.

/** An errand is "next to" a meeting when its place is within this of the meeting's. */
export const NEAR_EVENT_KM = 3;
/** A shop looked up by kind has to be this close to the meeting to count. */
const NEAR_PLACE_KM = 1.5;
/** How long an errand takes when the task does not say. */
export const DEFAULT_ERRAND_MINUTES = 30;
/** Never more than this many errands are worked on in one call. */
const MAX_ERRANDS = 6;
/** Looking a kind of shop up costs a map call; this caps them per request. */
const MAX_KIND_LOOKUPS = 6;
/** Travel is never shorter than this when the errand is not at the meeting itself. */
const MIN_TRAVEL = 5;

const MINUTE = 60_000;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export const ERRAND_ARG_SCHEMAS = {
  fit_errands: z.object({
    date: z.string().regex(DAY_RE, 'YYYY-MM-DD').optional(),
  }),
} as const;

export const ERRAND_TOOLS = [
  {
    type: 'function' as const,
    function: {
      name: 'fit_errands',
      description:
        'Fit the user\'s errands into a day\'s route. For each open errand task that has a place (or is the kind of errand a nearby shop serves — pharmacy, post office, supermarket) it finds, IN CODE, a free window right next to a meeting that day whose place is close by, with the drive counted, and returns the proposals. Call it for "I have errands, when can I do them", "what can I do on the way", or when a day has meetings in known places and errands are waiting. It changes nothing: you offer ONE or TWO proposals in plain words, and only if the user says yes you call update_task with the dueAt it gives. Never invent a window or a place.',
      parameters: {
        type: 'object',
        properties: {
          date: { type: 'string', description: 'The day, YYYY-MM-DD. Omit for today.' },
        },
        required: [],
      },
    },
  },
];

export const ERRAND_RULES = [
  '- ERRANDS ALONG THE ROUTE: when the user has errand tasks with a place and a day with meetings in known places — or asks "when can I do my errands", "what can I fit in on the way" — call fit_errands for that day and offer the best one or two proposals aloud ("the pharmacy is two minutes from your 14:00 in Ramat Gan — 15:10 fits"). If they agree, call update_task with the dueAt the proposal gives. Never propose an errand window from the agenda yourself.',
  '- A CLASH (a new task or event lands on one that exists): the result lists `priorities` — the priority and notes of both. Recommend, in one sentence, which to keep and which to move, by priority first and then by how flexible each one is (an appointment with other people, a flight or a booked slot is firmer than a personal errand). Do NOT move or delete anything on your own: say your recommendation and let the user decide.',
];

// ─── Small helpers ──────────────────────────────────────────────────────────

type SnapTask = Snapshot['tasks'][number];
type SnapEvent = Snapshot['events'][number];

/** "HH:MM" on the user's clock. */
function clockOf(ms: number, zone: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(ms));
}

/** A due at local midnight or 23:59 is a day with no hour. */
function isDateOnly(ms: number, zone: string): boolean {
  const c = clockOf(ms, zone);
  return c === '00:00' || c === '23:59';
}

const PRIORITY_RANK: Record<string, number> = { High: 0, Medium: 1, Low: 2 };

const roundUp5 = (ms: number) => Math.ceil(ms / (5 * MINUTE)) * 5 * MINUTE;

// ─── The planner ────────────────────────────────────────────────────────────

/** What the planner needs from the outside world — swapped for fakes in tests. */
export interface ErrandDeps {
  resolve: (place: string) => Promise<Point | null>;
  /** The nearest shop of a kind to a point, or null. */
  nearby: (center: Point, category: string) => Promise<{ name: string; point: Point; km: number } | null>;
}

export const realErrandDeps: ErrandDeps = {
  resolve: geocode,
  nearby: async (center, category) => {
    const found = await findNearbySmart(center, category, { radiusMeters: 1500, limit: 3 });
    const best = found.places[0];
    return best
      ? { name: best.name, point: { latitude: best.latitude, longitude: best.longitude }, km: best.distanceKm }
      : null;
  },
};

export interface ErrandProposal {
  taskId: string;
  title: string;
  place: string;
  nextTo: string;
  /** Whether it goes after the meeting or before it. */
  position: 'after' | 'before';
  startsAt: string;
  endsAt: string;
  travelMinutes: number;
  distanceKm: number;
  /** The `dueAt` to give update_task: a task with a length is due at the END of its block. */
  dueAt: string;
}

export interface ErrandMiss {
  taskId: string;
  title: string;
  why: 'place not found' | 'no meeting with a place near it' | 'no room next to the meeting' | 'no nearby shop of that kind';
  detail?: string;
}

export interface ErrandPlan {
  date: string;
  locatedEvents: { title: string; startsAt: string; location: string }[];
  proposals: ErrandProposal[];
  misses: ErrandMiss[];
  /** Errands that were looked at and skipped because they already have a time or are part of a project. */
  skipped: number;
}

interface Located {
  event: SnapEvent;
  point: Point;
  place: string;
}

/** Open errands that are free to move: no clock time, not part of a project. */
function movableErrands(snapshot: Snapshot, day: string, zone: string): { open: SnapTask[]; skipped: number } {
  let skipped = 0;
  const open: SnapTask[] = [];
  for (const t of snapshot.tasks) {
    if (t.isDone) continue;
    const wantsPlace = Boolean(t.locationHint?.trim()) || classifyErrand(t.title) !== null;
    if (!wantsPlace) continue;
    const due = t.dueAt ? Date.parse(t.dueAt) : NaN;
    const hasClock = Number.isFinite(due) && !isDateOnly(due, zone);
    // Another day's date-only task is not this day's errand; an earlier one is overdue and is.
    const otherDay = Number.isFinite(due) && isDateOnly(due, zone) && today(zone, due) > day;
    if (t.projectId || hasClock || otherDay) {
      skipped += 1;
      continue;
    }
    open.push(t);
  }
  open.sort(
    (a, b) =>
      (PRIORITY_RANK[a.priority ?? 'Medium'] ?? 1) - (PRIORITY_RANK[b.priority ?? 'Medium'] ?? 1) ||
      a.title.localeCompare(b.title),
  );
  return { open: open.slice(0, MAX_ERRANDS), skipped };
}

export async function planErrands(
  input: {
    date: string;
    snapshot: Snapshot;
    zone: string;
    nowMs: number;
    prefs?: { sleepStartHour: number; sleepEndHour: number; bufferMinutes: number };
  },
  deps: ErrandDeps,
): Promise<ErrandPlan> {
  const { date, snapshot, zone, nowMs, prefs } = input;
  const plan: ErrandPlan = { date, locatedEvents: [], proposals: [], misses: [], skipped: 0 };

  // The day's meetings that have a known place, with a point on the map.
  const located: Located[] = [];
  for (const e of snapshot.events) {
    const start = Date.parse(e.startsAt);
    if (!Number.isFinite(start) || today(zone, start) !== date) continue;
    const place = e.location?.trim();
    if (!place) continue;
    const point = eventPoint(e) ?? (await deps.resolve(place));
    if (!point) continue;
    located.push({ event: e, point, place });
  }
  located.sort((a, b) => a.event.startsAt.localeCompare(b.event.startsAt));
  plan.locatedEvents = located.map((l) => ({ title: l.event.title, startsAt: l.event.startsAt, location: l.place }));

  const { open, skipped } = movableErrands(snapshot, date, zone);
  plan.skipped = skipped;
  if (located.length === 0 || open.length === 0) return plan;

  // What is already booked, growing as errands are placed so two of them never
  // land on the same minutes.
  const busy: AvailabilityEvent[] = snapshot.events.map((e) => ({
    title: e.title,
    startsAt: e.startsAt,
    endsAt: e.endsAt ?? null,
    location: e.location ?? null,
  }));
  for (const t of snapshot.tasks) {
    const due = t.dueAt ? Date.parse(t.dueAt) : NaN;
    if (t.isDone || !Number.isFinite(due) || !t.durationMinutes || isDateOnly(due, zone)) continue;
    busy.push({
      title: t.title,
      startsAt: new Date(due - t.durationMinutes * MINUTE).toISOString(),
      endsAt: new Date(due).toISOString(),
    });
  }

  let lookups = 0;
  for (const task of open) {
    const minutes = task.durationMinutes && task.durationMinutes > 0 ? Math.round(task.durationMinutes) : DEFAULT_ERRAND_MINUTES;

    // Candidates: (meeting, the errand's place, the point of it), nearest first.
    const hint = task.locationHint?.trim();
    const candidates: { at: Located; place: string; point: Point; km: number }[] = [];
    if (hint) {
      const point = await deps.resolve(hint);
      if (!point) {
        plan.misses.push({ taskId: task.id, title: task.title, why: 'place not found', detail: hint });
        continue;
      }
      for (const l of located) {
        const km = distanceKm(l.point, point);
        if (km <= NEAR_EVENT_KM) candidates.push({ at: l, place: hint, point, km });
      }
      if (candidates.length === 0) {
        const nearest = located
          .map((l) => ({ l, km: distanceKm(l.point, point) }))
          .sort((a, b) => a.km - b.km)[0]!;
        plan.misses.push({
          taskId: task.id,
          title: task.title,
          why: 'no meeting with a place near it',
          detail: `nearest is "${nearest.l.event.title}", ${Math.round(nearest.km * 10) / 10} km away`,
        });
        continue;
      }
    } else {
      // No place on the task: the kind of shop it needs, looked for beside each meeting.
      const kind = classifyErrand(task.title)!;
      for (const l of located) {
        if (lookups >= MAX_KIND_LOOKUPS) break;
        lookups += 1;
        const found = await deps.nearby(l.point, kind.category);
        if (found && found.km <= NEAR_PLACE_KM) {
          candidates.push({ at: l, place: found.name, point: found.point, km: found.km });
        }
      }
      if (candidates.length === 0) {
        plan.misses.push({ taskId: task.id, title: task.title, why: 'no nearby shop of that kind', detail: kind.category });
        continue;
      }
    }
    candidates.sort((a, b) => a.km - b.km);

    // The first candidate with real room beside it, the drive counted.
    let placed = false;
    // The day's free windows as they stand now, errands already placed included.
    const day = await freeWindowsForDay(date, busy, zone, nowMs, prefs, deps.resolve);
    for (const c of candidates) {
      const drive = Math.max(MIN_TRAVEL, travelMinutes(c.km));
      const evStart = Date.parse(c.at.event.startsAt);
      const after = day.windows.find((w) => w.previousTitle === c.at.event.title && Date.parse(w.startsAt) >= evStart);
      const before = day.windows.find((w) => w.nextTitle === c.at.event.title);

      const fit = (w: FreeWindow | undefined, position: 'after' | 'before') => {
        if (!w) return null;
        const wStart = Date.parse(w.startsAt);
        const wEnd = Date.parse(w.endsAt);
        // The errand is beside the meeting; the other side of the window is
        // another stop, so the drive on to it is counted as well.
        if (position === 'after') {
          const start = roundUp5(wStart + drive * MINUTE);
          const end = start + minutes * MINUTE;
          return end + (w.nextTitle ? drive * MINUTE : 0) <= wEnd ? { start, end } : null;
        }
        const end = Math.floor((wEnd - drive * MINUTE) / (5 * MINUTE)) * 5 * MINUTE;
        const start = end - minutes * MINUTE;
        return start - (w.previousTitle ? drive * MINUTE : 0) >= wStart ? { start, end } : null;
      };

      const slot = fit(after, 'after');
      const slotBefore = slot ? null : fit(before, 'before');
      const chosen = slot ?? slotBefore;
      if (!chosen) continue;

      const position = slot ? 'after' : 'before';
      const startsAt = toZonedIso(chosen.start, zone);
      const endsAt = toZonedIso(chosen.end, zone);
      plan.proposals.push({
        taskId: task.id,
        title: task.title,
        place: c.place,
        nextTo: c.at.event.title,
        position,
        startsAt,
        endsAt,
        travelMinutes: drive,
        distanceKm: Math.round(c.km * 10) / 10,
        dueAt: task.durationMinutes ? endsAt : startsAt,
      });
      busy.push({ title: task.title, startsAt, endsAt });
      placed = true;
      break;
    }
    if (!placed) {
      plan.misses.push({
        taskId: task.id,
        title: task.title,
        why: 'no room next to the meeting',
        detail: `checked ${candidates.map((c) => `"${c.at.event.title}"`).join(', ')}`,
      });
    }
  }
  return plan;
}

// ─── The tool ───────────────────────────────────────────────────────────────

export async function answerFitErrands(
  args: Record<string, unknown>,
  input: VoiceTurnInput,
  _actions: VoiceAction[],
  deps: ErrandDeps = realErrandDeps,
): Promise<string> {
  const parsed = ERRAND_ARG_SCHEMAS.fit_errands.parse(args);
  const zone = input.timezone;
  const nowMs = input.now.getTime();
  const date = parsed.date ?? today(zone, nowMs);
  const plan = await planErrands(
    {
      date,
      snapshot: input.snapshot,
      zone,
      nowMs,
      prefs: input.profile
        ? {
            sleepStartHour: input.profile.sleepStartHour,
            sleepEndHour: input.profile.sleepEndHour,
            bufferMinutes: input.profile.bufferMinutes,
          }
        : undefined,
    },
    deps,
  );

  const lang = input.language;
  const proposals = plan.proposals.map((p) => ({
    ...p,
    time: clockOf(Date.parse(p.startsAt), zone),
    ...spokenField(lang, zone, p.startsAt),
  }));

  let instruction: string;
  if (plan.locatedEvents.length === 0) {
    instruction = `No meeting on ${date} has a known place, so there is nothing to fit errands beside. Say so in one sentence; suggest adding a place to the meetings, or ask where the user will be.`;
  } else if (proposals.length === 0 && plan.misses.length === 0) {
    instruction = 'There are no open errands with a place (or of a kind a nearby shop serves) to fit. Say so in one sentence and do not invent any.';
  } else if (proposals.length === 0) {
    instruction = 'Nothing fits beside a meeting. Say so briefly, name the main reason from `misses`, and offer another day.';
  } else {
    instruction =
      'Offer the best ONE or TWO proposals in plain words: the errand, the meeting it sits next to, the time (use `spoken` when speaking Hebrew) and the drive. Nothing is written yet. ' +
      'If the user agrees, call update_task with the task id, its exact title as matchTitle and dueAt from the proposal — the change then waits on the approval card. ' +
      'Mention `misses` only if the user asks about those errands.';
  }

  return JSON.stringify({
    ok: true,
    date,
    meetingsWithAPlace: plan.locatedEvents.map((e) => ({
      title: e.title,
      location: e.location,
      time: clockOf(Date.parse(e.startsAt), zone),
    })),
    proposals,
    misses: plan.misses,
    ...(plan.skipped > 0 ? { skippedAlreadyTimed: plan.skipped } : {}),
    instruction,
  });
}

// ─── Priorities on a clash ──────────────────────────────────────────────────

export interface PriorityFacts {
  kind: 'task' | 'event';
  title: string;
  /** Set for a task, or an event whose note says it is important. */
  priority?: 'Low' | 'Medium' | 'High';
  note?: string;
  /** Said as the user would: other people involved, booked place, and so on. */
  firmness?: string;
}

/** An event has no priority field, so its note and title are read for the word. */
export function eventPriorityHint(note: string | null | undefined, title: string): 'High' | undefined {
  const text = `${title} ${note ?? ''}`;
  return /\[high\]|חשוב|דחוף|\burgent\b|\bimportant\b|must/i.test(text) ? 'High' : undefined;
}

/** What makes an entry hard to move, from what is known of it. */
function firmnessOf(kind: 'task' | 'event', hasPlace: boolean, title: string): string {
  if (kind === 'event') {
    return /(רופא|שיניים|טיסה|חתונה|ראיון|דוקטור|doctor|dentist|flight|wedding|interview|court|בית משפט)/i.test(title)
      ? 'a booked appointment with someone else — hard to move'
      : hasPlace
        ? 'a calendar event with a place — usually fixed'
        : 'a calendar event — usually fixed';
  }
  return 'a task — usually movable';
}

export function priorityFacts(
  entry: { title: string; note?: string | null; priority?: string | null; location?: string | null },
  kind: 'task' | 'event',
): PriorityFacts {
  const priority =
    entry.priority === 'High' || entry.priority === 'Medium' || entry.priority === 'Low'
      ? entry.priority
      : kind === 'event'
        ? eventPriorityHint(entry.note, entry.title)
        : undefined;
  return {
    kind,
    title: entry.title,
    ...(priority ? { priority } : {}),
    ...(entry.note?.trim() ? { note: entry.note.trim().slice(0, 200) } : {}),
    firmness: firmnessOf(kind, Boolean(entry.location?.trim()), entry.title),
  };
}

/** The extra fields a clash refusal carries, so the model can recommend rather than guess. */
export function clashPriorities(existing: PriorityFacts, incoming: PriorityFacts) {
  return {
    priorities: { existing, new: incoming },
    recommendation:
      'Recommend which to keep and which to move, in one sentence: higher priority wins; with equal or unknown priority, keep the less flexible one (an appointment with other people, a flight, a booked slot) and move the one that can move. Say that you do not know the priority when it is not given. Do NOT move, change or delete anything yourself — the user decides, and any change then waits on the approval card.',
  };
}
