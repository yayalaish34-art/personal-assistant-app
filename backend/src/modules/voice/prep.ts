import { z } from 'zod';

import type { Snapshot, VoiceAction, VoiceTurnInput } from './agent.js';
import { today } from './availability.js';
import { spokenClock } from './spoken.js';
import { distanceKm, drivingMinutes, eventPoint, geocode, travelMinutes, type Point } from './travel.js';
import type { TravelMode as RouteMode } from '../maps/google.js';

// "When should I leave / get ready for the 10:00?"
//
// The model used to answer from memory: "get ready around 07:00", with no
// leave time, no drive, no parking and no margin. Every figure here is worked
// out in code, back from the start of the meeting, and handed to the model as
// facts plus a card to draw. It never does the sums.
//
//   arrive-by = start      − arrival margin     (profile buffer, default 10)
//   leave     = arrive-by  − parking/walking    (10 by car, 5 otherwise)
//                          − travel             (Google at that hour)
//   get ready = leave      − prep time          (profile, default 30)
//
// The tools are defined here, not in agent.ts, so the shared file only has to
// spread them in (the same shape as budget.ts).

/** Margin before the start when the profile has none (a bare test profile). */
export const DEFAULT_MARGIN_MINUTES = 10;
/** Getting ready when the profile has none. */
export const DEFAULT_PREP_MINUTES = 30;
/** Finding a space and walking from the car. */
export const PARK_MINUTES_CAR = 10;
/** From the stop or the pavement to the door. */
export const PARK_MINUTES_OTHER = 5;

const MINUTE = 60_000;
/** A trip starting within this of now is asked about as "now", not as a forecast. */
const LATER_MS = 5 * MINUTE;
/** A second route lookup is only worth it when the first guess missed by this much. */
const REFINE_MS = 10 * MINUTE;
/** A place the map puts further than this from the starting point was probably misheard. */
const FAR_KM = 500;

export type PrepLabel = 'prep' | 'leave' | 'custom';

export type PrepStepKind = 'prep' | 'leave' | 'travel' | 'park' | 'arrive' | 'meeting';

export interface PrepStep {
  kind: PrepStepKind;
  /** ISO instant, for the steps that are a moment (not a duration). */
  at?: string;
  /** Local clock in the user's zone, "07:40". */
  time?: string;
  /** For the steps that take time: travel, park & walk. */
  minutes?: number;
  /** The moment is already behind us. */
  passed?: boolean;
}

export type TravelSource = 'forecast' | 'live' | 'google' | 'estimate';

// ─── Tool definitions and argument schemas ──────────────────────────────────

const MATCH_TITLE_HELP =
  'The exact title of the entry you are acting on, copied from the agenda. It must be the entry the user actually named.';

export const PREP_TOOLS = [
  {
    type: 'function' as const,
    function: {
      name: 'plan_prep',
      description:
        'Work out, in code, WHEN to get ready and WHEN to leave for a calendar event that has a place, and put the timeline on screen: get ready, leave, the drive (with the traffic forecast for that hour), parking and walking, the margin, arrival and the start. Call it for "when should I leave for X", "when do I need to get ready for X", "what time do I need to wake up for X", and whenever the user is planning a meeting at a place. NEVER estimate when to leave or get ready from memory or from the agenda text — this is the only source of those times. The event needs a place; without one you are told to ask where it is.',
      parameters: {
        type: 'object',
        properties: {
          eventId: {
            type: 'string',
            description: 'The id of the event, copied from the agenda you were given.',
          },
          location: {
            type: 'string',
            description:
              'Only when the event has no place on the agenda and the user just told you where it is: that place, as they said it, in their language. Omit otherwise.',
          },
          origin: {
            type: 'string',
            description:
              'Only when you were told the starting point is unknown and the user answered: "home", "work", or a place or address as they said it. Omit otherwise — the app picks the starting point itself.',
          },
        },
        required: ['eventId'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'set_event_reminders',
      description:
        'Give an event extra reminders, each a number of minutes before it starts and a label: "prep" (time to get ready), "leave" (time to go) or "custom". Use the times plan_prep worked out ("minutesBefore" is in its result), never your own. It REPLACES the extra reminders the event had; an empty list removes them. The ordinary reminder is not touched. The change waits for the user\'s approval.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'The id of the event, copied from the agenda.' },
          matchTitle: { type: 'string', description: MATCH_TITLE_HELP },
          reminders: {
            type: 'array',
            maxItems: 5,
            items: {
              type: 'object',
              properties: {
                minutesBefore: {
                  type: 'number',
                  description: 'Whole minutes before the start, 0 to 1440.',
                },
                label: { type: 'string', enum: ['prep', 'leave', 'custom'] },
              },
              required: ['minutesBefore', 'label'],
            },
          },
        },
        required: ['id', 'matchTitle', 'reminders'],
      },
    },
  },
];

export const PREP_ARG_SCHEMAS = {
  plan_prep: z.object({
    eventId: z.string().min(1).max(200),
    location: z.string().trim().min(1).max(200).optional(),
    origin: z.string().trim().min(1).max(200).optional(),
  }),
  set_event_reminders: z.object({
    id: z.string().min(1),
    matchTitle: z.string().min(1),
    reminders: z
      .array(
        z.object({
          minutesBefore: z.number().int().min(0).max(1440),
          label: z.enum(['prep', 'leave', 'custom']),
        }),
      )
      .max(5),
  }),
} as const;

/** Lines for the system prompt. */
export const PREP_RULES = [
  '- GETTING READY AND LEAVING: "when should I leave for X", "when do I get ready for X", "what time should I wake up for X", or planning a meeting at a place → call plan_prep with the event\'s id. It works out, in code, when to get ready, when to leave, the drive with the traffic forecast, parking and walking, and the margin before the start, and puts the timeline on screen. NEVER estimate any of those times yourself or from memory ("get ready around 7"), and never call present_timeline for it. Say the times it gives you — get ready, leave, how long the drive is and where that number comes from — in two short sentences, then offer reminders: the card has a "Set reminders" button, or you can call set_event_reminders with the minutesBefore values plan_prep returned. If the event has no place, ask where it is.',
];

// ─── The timeline ───────────────────────────────────────────────────────────

/** Local clock "07:40" in `zone`. */
export function clockIn(zone: string, ms: number): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(ms));
}

/** "today 07:40", "tomorrow 07:40" or "Tuesday, Dec 1, 07:40". */
function whenIn(zone: string, ms: number, nowMs: number): string {
  const time = clockIn(zone, ms);
  const day = today(zone, ms);
  if (day === today(zone, nowMs)) return `today ${time}`;
  if (day === today(zone, nowMs + 24 * 60 * MINUTE)) return `tomorrow ${time}`;
  const date = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    weekday: 'long',
    month: 'short',
    day: 'numeric',
  }).format(new Date(ms));
  return `${date}, ${time}`;
}

export interface PrepTimes {
  startMs: number;
  marginMinutes: number;
  parkMinutes: number;
  travelMinutes: number;
  prepMinutes: number;
  arriveMs: number;
  leaveMs: number;
  prepMs: number;
}

/** The sums, and nothing else: back from the start. Exported for the tests. */
export function prepTimes(input: {
  startMs: number;
  marginMinutes: number;
  parkMinutes: number;
  travelMinutes: number;
  prepMinutes: number;
}): PrepTimes {
  const arriveMs = input.startMs - input.marginMinutes * MINUTE;
  const leaveMs = arriveMs - (input.parkMinutes + input.travelMinutes) * MINUTE;
  const prepMs = leaveMs - input.prepMinutes * MINUTE;
  return { ...input, arriveMs, leaveMs, prepMs };
}

type Where =
  | { ok: true; point: Point; kind: 'home' | 'here' | 'previous' | 'named'; label: string }
  | { ok: false };

const startsLocalHour = (zone: string, ms: number) => Number(clockIn(zone, ms).slice(0, 2));

/**
 * Where the trip starts, in the order the person's day would suggest.
 *
 * A morning meeting starts from the bed they got ready in — home, when an
 * address is saved. Otherwise the phone's position. With neither, the place
 * of the meeting before it that day. The answer says which one was used so
 * the model can tell the user: a wrong starting point is a wrong leave time.
 */
async function startingPoint(
  event: Snapshot['events'][number],
  startMs: number,
  input: VoiceTurnInput,
  asked: string | undefined,
): Promise<Where> {
  const zone = input.timezone;
  const profile = input.profile;

  if (asked) {
    const plain = asked.replace(/^מ(?=ה)/, '').trim();
    const isHome = /^(home|my home|ה?בית|הבית שלי)$/i.test(plain);
    const isWork = /^(work|the office|office|ה?עבודה|ה?משרד)$/i.test(plain);
    const text = (isHome ? profile?.homeAddress : isWork ? profile?.workAddress : undefined)?.trim() || asked;
    const point = await geocode(text);
    if (point) return { ok: true, point, kind: isHome ? 'home' : 'named', label: isHome ? 'home' : text };
    return { ok: false };
  }

  // A morning meeting starts from home, when we know where that is.
  const home = profile?.homeAddress?.trim();
  if (home && startsLocalHour(zone, startMs) < 12) {
    const point = await geocode(home);
    if (point) return { ok: true, point, kind: 'home', label: 'home' };
  }

  if (input.location) {
    return {
      ok: true,
      point: { latitude: input.location.latitude, longitude: input.location.longitude },
      kind: 'here',
      label: input.location.city ?? 'the current location',
    };
  }

  // The meeting before it, the same day, that ends before this one starts.
  const day = today(zone, startMs);
  const before = input.snapshot.events
    .filter((e) => e.id !== event.id && e.location?.trim() && today(zone, Date.parse(e.startsAt)) === day)
    .map((e) => {
      const s = Date.parse(e.startsAt);
      const rawEnd = e.endsAt ? Date.parse(e.endsAt) : NaN;
      return { e, end: Number.isFinite(rawEnd) && rawEnd > s ? rawEnd : s + 60 * MINUTE };
    })
    .filter((x) => Number.isFinite(x.end) && x.end <= startMs)
    .sort((a, b) => b.end - a.end)[0];
  if (before) {
    const point = eventPoint(before.e) ?? (await geocode(before.e.location!.trim()));
    if (point) return { ok: true, point, kind: 'previous', label: before.e.title };
  }
  return { ok: false };
}

const norm = (s: string) => s.trim().replace(/\s+/g, ' ').toLocaleLowerCase();

/** Works out the timeline, puts the card on screen and tells the model what to say. */
export async function answerPlanPrep(
  args: Record<string, unknown>,
  input: VoiceTurnInput,
  actions: VoiceAction[],
): Promise<string> {
  const zone = input.timezone;
  const nowMs = input.now.getTime();
  const wanted = typeof args.eventId === 'string' ? args.eventId.trim() : '';
  const events = input.snapshot.events;
  // She sometimes passes the title instead of the id; the next one coming up wins.
  const event =
    events.find((e) => e.id === wanted) ??
    events
      .filter((e) => norm(e.title) === norm(wanted) || (wanted && norm(e.title).includes(norm(wanted))))
      .sort((a, b) => {
        const ahead = (iso: string) => (Date.parse(iso) >= nowMs ? 0 : 1);
        return ahead(a.startsAt) - ahead(b.startsAt) || a.startsAt.localeCompare(b.startsAt);
      })[0];
  if (!event) {
    return JSON.stringify({
      ok: false,
      error: 'No event with that id. Use an id from the agenda, or ask the user which event they mean.',
    });
  }

  const startMs = Date.parse(event.startsAt);
  if (!Number.isFinite(startMs)) {
    return JSON.stringify({ ok: false, error: 'That event has no usable start time.' });
  }
  if (startMs <= nowMs) {
    return JSON.stringify({
      ok: false,
      error: `"${event.title}" has already started or is over, so there is nothing to get ready for.`,
    });
  }

  // ── Where ──
  const told = typeof args.location === 'string' ? args.location.trim() : '';
  const place = event.location?.trim() || told;
  if (!place) {
    return JSON.stringify({
      ok: false,
      needsLocation: true,
      eventId: event.id,
      error: `"${event.title}" has no place, so the drive cannot be worked out.`,
      instruction:
        'Ask once, in one short sentence, where the meeting is. When they answer, call plan_prep again with the same eventId and location set to what they said, and offer to save it on the event with update_event.',
    });
  }
  const saved = event.location?.trim() ? eventPoint(event) : null;
  const to = saved ?? (await geocode(place));
  if (!to) {
    return JSON.stringify({
      ok: false,
      error: `Could not find "${place}" on the map.`,
      instruction: 'Ask the user for a fuller address or the town, then call plan_prep again with location.',
    });
  }

  const origin = await startingPoint(
    event,
    startMs,
    input,
    typeof args.origin === 'string' ? args.origin.trim() : undefined,
  );
  if (!origin.ok) {
    return JSON.stringify({
      ok: false,
      needsOrigin: true,
      eventId: event.id,
      error: 'No starting point: no saved home address for a morning meeting, no location from the phone, and no earlier meeting that day with a place.',
      instruction:
        'Ask once, in one short sentence, where they will be leaving from (or to switch on location). Then call plan_prep again with origin set to their answer.',
    });
  }
  const from = origin.point;

  const km = distanceKm(from, to);
  if (!saved && km > FAR_KM) {
    return JSON.stringify({
      ok: false,
      error: `"${place}" came out ${Math.round(km)} km from the starting point, which is far likelier a misheard or ambiguous name than the real place.`,
      instruction: 'Tell the user where the map put it and ask for a fuller address or the town; then call plan_prep again with location.',
    });
  }

  // ── How they go ──
  const commute = input.profile?.commute;
  // Same reading of the profile as check_travel: transit and walking are
  // their own, everything else (car, mix, unspecified) is a drive.
  const mode = (commute === 'transit' ? 'TRANSIT' : commute === 'walk' ? 'WALK' : 'DRIVE') as RouteMode;
  const road = mode === 'DRIVE' || mode === 'TWO_WHEELER';
  const MODE_WORD: Record<RouteMode, string> = {
    DRIVE: 'driving',
    TWO_WHEELER: 'motorbike',
    TRANSIT: 'public transport',
    BICYCLE: 'cycling',
    WALK: 'walking',
  };
  const parkMinutes = mode === 'DRIVE' ? PARK_MINUTES_CAR : PARK_MINUTES_OTHER;
  const marginMinutes = input.profile?.bufferMinutes ?? DEFAULT_MARGIN_MINUTES;
  const prepMinutes = input.profile?.prepTimeMinutes ?? DEFAULT_PREP_MINUTES;

  // What the straight line alone guarantees, when Google has nothing: a
  // minimum, never a promise.
  const roadKm = km * 1.25;
  const floor = travelMinutes(km);
  const minimum =
    mode === 'WALK'
      ? Math.round((roadKm / 5) * 60)
      : mode === 'TRANSIT'
        ? floor + 15
        : floor;

  // ── When: the route at the hour they would be on the road ──
  // The departure depends on the drive and the drive on the departure, so ask
  // at a first guess and again if the answer moves it by a good deal.
  const fixed = marginMinutes + parkMinutes;
  const ask = (leaveAtMs: number) =>
    drivingMinutes(from, to, {
      traffic: true,
      mode,
      ...(leaveAtMs > nowMs + LATER_MS ? { departAt: new Date(leaveAtMs) } : {}),
    });
  const guessMs = startMs - (fixed + Math.round(minimum * 1.3) + 10) * MINUTE;
  let live = await ask(guessMs);
  if (live !== null) {
    const leave1 = startMs - (fixed + live) * MINUTE;
    if (Math.abs(leave1 - guessMs) > REFINE_MS) live = (await ask(leave1)) ?? live;
  }
  const estimate = live === null;
  const travel = live ?? minimum;
  const times = prepTimes({ startMs, marginMinutes, parkMinutes, travelMinutes: travel, prepMinutes });
  const planned = times.leaveMs > nowMs + LATER_MS;
  const source: TravelSource = estimate ? 'estimate' : !road ? 'google' : planned ? 'forecast' : 'live';

  // ── The steps, in the order of the morning ──
  const moment = (kind: PrepStepKind, ms: number): PrepStep => ({
    kind,
    at: new Date(ms).toISOString(),
    time: clockIn(zone, ms),
    ...(ms <= nowMs ? { passed: true } : {}),
  });
  const steps: PrepStep[] = [
    moment('prep', times.prepMs),
    moment('leave', times.leaveMs),
    { kind: 'travel', minutes: travel },
    { kind: 'park', minutes: parkMinutes },
    moment('arrive', times.arriveMs),
    moment('meeting', startMs),
  ];
  const reminders = (['prep', 'leave'] as const)
    .map((label) => ({ label, ms: label === 'prep' ? times.prepMs : times.leaveMs }))
    .filter((r) => r.ms > nowMs)
    .map((r) => ({ label: r.label, minutesBefore: Math.round((startMs - r.ms) / MINUTE) }));

  actions.push({
    tool: 'present_prep',
    arguments: {
      title: event.title,
      eventId: event.id,
      place,
      startsAt: new Date(startMs).toISOString(),
      mode: MODE_WORD[mode],
      source,
      estimate,
      from: { kind: origin.kind, label: origin.label },
      steps,
      reminders,
    },
  });

  const t = (ms: number) => whenIn(zone, ms, nowMs);
  const late = times.leaveMs <= nowMs;
  const sourceWords = estimate
    ? 'a rough estimate from the distance (Google Maps did not answer)'
    : source === 'forecast'
      ? "Google Maps' traffic forecast for that hour"
      : source === 'live'
        ? 'Google Maps with live traffic'
        : 'Google Maps';
  const fromWords =
    origin.kind === 'home'
      ? 'from home'
      : origin.kind === 'here'
        ? `from where the phone is now (${origin.label})`
        : origin.kind === 'previous'
          ? `from the earlier meeting that day, "${origin.label}"`
          : `from ${origin.label}`;

  const instruction = [
    'The timeline card is ALREADY on screen (do NOT call present_timeline or present_prep). Do not read all six lines out.',
    estimate
      ? `The drive is only a straight-line MINIMUM, not a forecast. Say the trip takes AT LEAST ${travel} min and that the real time depends on traffic. The leave and get-ready times are the LATEST possible: say "no later than", never present them as a reliable time, and suggest asking again closer to the day. Do not promise they will make it.`
      : `Say, in two short sentences: get ready at ${clockIn(zone, times.prepMs)}, leave at ${clockIn(zone, times.leaveMs)}, with a ${travel}-minute ${road ? 'drive' : MODE_WORD[mode]} (${sourceWords}), ${parkMinutes} minutes ${mode === 'DRIVE' ? 'to park and walk' : 'to get to the door'} and ${marginMinutes} minutes to spare, arriving ${clockIn(zone, times.arriveMs)} for ${clockIn(zone, startMs)}.`,
    `The trip starts ${fromWords}. Say so in a few words — it changes the answer.`,
    late
      ? 'The time to leave has ALREADY PASSED. Say so plainly and that they should go now.'
      : times.prepMs <= nowMs
        ? 'The time to start getting ready has already passed; the leave time has not. Say so.'
        : '',
    reminders.length > 0
      ? 'Offer reminders: the card has a "Set reminders" button, or you can call set_event_reminders with the minutesBefore values in "reminders" (those only).'
      : '',
  ]
    .filter(Boolean)
    .join(' ');

  return JSON.stringify({
    ok: true,
    event: event.title,
    place,
    meeting: t(startMs),
    from: { kind: origin.kind, description: fromWords },
    mode: MODE_WORD[mode],
    timeline: {
      getReady: t(times.prepMs),
      leave: t(times.leaveMs),
      travelMinutes: travel,
      parkAndWalkMinutes: parkMinutes,
      arrive: t(times.arriveMs),
      meetingStarts: t(startMs),
    },
    // The same moments as Israelis say them ("שבע וחצי בבוקר"), Hebrew only.
    // The model reads these aloud instead of turning "07:40" into words.
    ...(input.language === 'he'
      ? {
          spoken: {
            getReady: spokenClock('he', zone, times.prepMs),
            leave: spokenClock('he', zone, times.leaveMs),
            arrive: spokenClock('he', zone, times.arriveMs),
            meetingStarts: spokenClock('he', zone, startMs),
          },
        }
      : {}),
    assumptions: { marginMinutes, prepMinutes },
    travelSource: estimate ? 'rough estimate (at least)' : sourceWords,
    reliable: !estimate,
    alreadyPassed: { getReady: times.prepMs <= nowMs, leave: late },
    reminders,
    instruction,
  });
}
