// Getting ready for a meeting: the card, and the extra reminders behind it.
//
// Pure on purpose — no React Native, no storage — so the backend's tests can
// load it as it is (see backend/tests/prep.test.ts). The card's numbers are
// worked out on the server (backend/src/modules/voice/prep.ts); everything
// here only reads them, draws them, and turns them into reminders.

/** Why a reminder exists: the moment to get ready, the moment to go, or the user's own. */
export type ReminderLabel = 'prep' | 'leave' | 'custom';

/**
 * An extra reminder on an event, kept on the device with the event.
 * `at` is an absolute ISO instant; moving the event moves it by the same
 * amount (`shiftExtraReminders`), so "leave" stays as far ahead as it was.
 */
export interface ExtraReminder {
  at: string;
  label: ReminderLabel;
}

const LABELS: readonly ReminderLabel[] = ['prep', 'leave', 'custom'];
const isLabel = (v: unknown): v is ReminderLabel => typeof v === 'string' && (LABELS as readonly string[]).includes(v);

/** Most extras one event can carry: a phone only keeps a few dozen pending notifications. */
export const MAX_EXTRA_REMINDERS = 5;

/** What was stored, or sent, read defensively. Anything unusable is dropped. */
export function readExtraReminders(raw: unknown): ExtraReminder[] {
  if (!Array.isArray(raw)) return [];
  const out: ExtraReminder[] = [];
  for (const r of raw) {
    if (typeof r !== 'object' || r === null) continue;
    const { at, label } = r as Record<string, unknown>;
    if (typeof at !== 'string' || Number.isNaN(Date.parse(at)) || !isLabel(label)) continue;
    out.push({ at: new Date(at).toISOString(), label });
  }
  return out.slice(0, MAX_EXTRA_REMINDERS);
}

/**
 * "N minutes before the start" as moments on the clock. A reminder that would
 * already have rung is not kept: scheduling it would fire at once, which reads
 * as a bug, and `nowMs` is the one place that is decided.
 */
export function extraRemindersFrom(
  startsAt: string,
  reminders: unknown,
  nowMs: number = Date.now(),
): ExtraReminder[] {
  const start = Date.parse(startsAt);
  if (Number.isNaN(start) || !Array.isArray(reminders)) return [];
  const out: ExtraReminder[] = [];
  for (const r of reminders) {
    if (typeof r !== 'object' || r === null) continue;
    const { minutesBefore, label } = r as Record<string, unknown>;
    if (typeof minutesBefore !== 'number' || !Number.isFinite(minutesBefore) || minutesBefore < 0 || !isLabel(label)) continue;
    const at = start - Math.round(minutesBefore) * 60_000;
    if (at <= nowMs) continue;
    out.push({ at: new Date(at).toISOString(), label });
  }
  // Earliest first, so the card and the notifications read in the order of the morning.
  return out.sort((a, b) => a.at.localeCompare(b.at)).slice(0, MAX_EXTRA_REMINDERS);
}

/** The extras after the event moved by `deltaMs`: each stays as far from the start as it was. */
export function shiftExtraReminders(extras: ExtraReminder[] | undefined, deltaMs: number): ExtraReminder[] | undefined {
  if (!extras || extras.length === 0 || !Number.isFinite(deltaMs) || deltaMs === 0) return extras;
  return extras.map((r) => ({ ...r, at: new Date(Date.parse(r.at) + deltaMs).toISOString() }));
}

/** Minutes between a reminder and the start, for the wording of a custom one. */
export function minutesBeforeStart(at: string, startsAt: string): number {
  return Math.max(0, Math.round((Date.parse(startsAt) - Date.parse(at)) / 60_000));
}

type Words = (key: string, vars?: Record<string, string | number>) => string;

/** "07:40" in the given language; '' for anything that is not a time. */
function clock(iso: string, tag: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  try {
    return new Intl.DateTimeFormat(tag, { hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
  } catch {
    return '';
  }
}

const LABEL_KEY: Record<ReminderLabel, string> = {
  prep: 'prep.labelPrep',
  leave: 'prep.labelLeave',
  custom: 'prep.labelCustom',
};

/**
 * "07:40 get ready, 08:30 leave" for the approval card. Times come from the
 * event's own start and the minutes asked for — never from what she said.
 * Without the start (an event the card cannot find), "140 min before".
 */
export function describeReminderSet(
  startsAt: string | null | undefined,
  reminders: unknown,
  t: Words,
  tag: string,
): string {
  if (!Array.isArray(reminders) || reminders.length === 0) return t('prep.remindersCleared');
  const start = startsAt ? Date.parse(startsAt) : NaN;
  const parts: { ms: number; text: string }[] = [];
  for (const r of reminders) {
    if (typeof r !== 'object' || r === null) continue;
    const { minutesBefore, label } = r as Record<string, unknown>;
    if (typeof minutesBefore !== 'number' || !Number.isFinite(minutesBefore) || !isLabel(label)) continue;
    const name = t(LABEL_KEY[label]);
    const mins = Math.round(minutesBefore);
    if (Number.isNaN(start)) {
      parts.push({ ms: -mins, text: `${t('prep.minBefore', { minutes: mins })} ${name}` });
    } else {
      const at = new Date(start - mins * 60_000).toISOString();
      parts.push({ ms: start - mins * 60_000, text: `${clock(at, tag)} ${name}` });
    }
  }
  return parts.sort((a, b) => a.ms - b.ms).map((p) => p.text).join(', ');
}

// ── The card ────────────────────────────────────────────────────────────────

export type PrepStepKind = 'prep' | 'leave' | 'travel' | 'park' | 'arrive' | 'meeting';
const KINDS: readonly PrepStepKind[] = ['prep', 'leave', 'travel', 'park', 'arrive', 'meeting'];

export type PrepSource = 'forecast' | 'live' | 'google' | 'estimate';
const SOURCES: readonly PrepSource[] = ['forecast', 'live', 'google', 'estimate'];

export interface PrepStepData {
  kind: PrepStepKind;
  /** Local clock, for the steps that are a moment. */
  time?: string;
  /** Minutes, for the steps that take time. */
  minutes?: number;
  /** Already behind us when the card was made. */
  passed?: boolean;
}

export interface PrepData {
  title: string;
  eventId?: string;
  place?: string;
  startsAt?: string;
  /** "driving", "public transport", "walking"… as the server names the way of going. */
  mode: string;
  source: PrepSource;
  /** Travel is a straight-line minimum: the leave time is "at the latest". */
  estimate: boolean;
  /** Where the trip starts. */
  from?: { kind: string; label: string };
  steps: PrepStepData[];
  /** What the button would set, as minutes before the start. */
  reminders: Array<{ label: ReminderLabel; minutesBefore: number }>;
  /** Set on this phone once the button was tapped. */
  remindersSet?: boolean;
}

export function parsePrep(args: Record<string, unknown>): PrepData | null {
  const raw = Array.isArray(args.steps) ? args.steps : [];
  const steps: PrepStepData[] = [];
  for (const s of raw) {
    if (typeof s !== 'object' || s === null) continue;
    const r = s as Record<string, unknown>;
    if (!KINDS.includes(r.kind as PrepStepKind)) continue;
    const time = typeof r.time === 'string' ? r.time : undefined;
    const minutes = typeof r.minutes === 'number' && Number.isFinite(r.minutes) ? Math.round(r.minutes) : undefined;
    // A row with neither a time nor a length has nothing to say.
    if (time === undefined && minutes === undefined) continue;
    steps.push({
      kind: r.kind as PrepStepKind,
      ...(time !== undefined ? { time } : {}),
      ...(minutes !== undefined ? { minutes } : {}),
      ...(r.passed === true ? { passed: true } : {}),
    });
  }
  if (steps.length < 2) return null;
  const reminders = (Array.isArray(args.reminders) ? args.reminders : []).flatMap((r) => {
    if (typeof r !== 'object' || r === null) return [];
    const { label, minutesBefore } = r as Record<string, unknown>;
    if (!isLabel(label) || typeof minutesBefore !== 'number' || !Number.isFinite(minutesBefore) || minutesBefore < 0) return [];
    return [{ label, minutesBefore: Math.round(minutesBefore) }];
  });
  const from = args.from && typeof args.from === 'object' ? (args.from as Record<string, unknown>) : null;
  return {
    title: typeof args.title === 'string' ? args.title : '',
    ...(typeof args.eventId === 'string' ? { eventId: args.eventId } : {}),
    ...(typeof args.place === 'string' ? { place: args.place } : {}),
    ...(typeof args.startsAt === 'string' ? { startsAt: args.startsAt } : {}),
    mode: typeof args.mode === 'string' ? args.mode : 'driving',
    source: SOURCES.includes(args.source as PrepSource) ? (args.source as PrepSource) : 'estimate',
    estimate: args.estimate === true || args.source === 'estimate',
    ...(from && typeof from.label === 'string'
      ? { from: { kind: typeof from.kind === 'string' ? from.kind : 'here', label: from.label } }
      : {}),
    steps,
    reminders,
  };
}

const TRAVEL_KEY: Record<string, string> = {
  driving: 'prep.stepDrive',
  motorbike: 'prep.stepDrive',
  'public transport': 'prep.stepTransit',
  walking: 'prep.stepWalk',
  cycling: 'prep.stepBike',
};

/** One row of the card: what it says on the left (time or length) and what it is. */
export function prepRow(
  step: PrepStepData,
  data: Pick<PrepData, 'estimate' | 'mode' | 'source'>,
  t: Words,
): { value: string; label: string; note?: string } {
  const driving = data.mode === 'driving';
  switch (step.kind) {
    case 'prep':
      return { value: step.time ?? '', label: t(data.estimate ? 'prep.stepPrepLatest' : 'prep.stepPrep') };
    case 'leave':
      return { value: step.time ?? '', label: t(data.estimate ? 'prep.stepLeaveLatest' : 'prep.stepLeave') };
    case 'travel': {
      const minutes = step.minutes ?? 0;
      const label = t(TRAVEL_KEY[data.mode] ?? 'prep.stepDrive');
      if (data.estimate) {
        return { value: t('prep.atLeast', { minutes }), label, note: t('prep.noteEstimate') };
      }
      const note =
        data.source === 'forecast' ? t('prep.noteForecast') : data.source === 'live' ? t('prep.noteLive') : t('prep.noteGoogle');
      return { value: t('prep.minutes', { minutes }), label, note };
    }
    case 'park':
      return { value: t('prep.minutes', { minutes: step.minutes ?? 0 }), label: t(driving ? 'prep.stepPark' : 'prep.stepWalkToDoor') };
    case 'arrive':
      return { value: step.time ?? '', label: t('prep.stepArrive') };
    case 'meeting':
      return { value: step.time ?? '', label: t('prep.stepMeeting') };
  }
}

/** The card as one line, "Get ready 07:40 · Leave 08:30 · Drive 45 min …", for the screen reader. */
export function prepSummary(data: PrepData, t: Words): string {
  return data.steps
    .map((s) => {
      const row = prepRow(s, data, t);
      return `${row.label} ${row.value}`.trim();
    })
    .join(' · ');
}
