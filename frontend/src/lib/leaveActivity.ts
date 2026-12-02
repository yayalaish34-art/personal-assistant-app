import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState, Platform } from 'react-native';

import { getLanguage, isRTL, t } from './i18n';
import { forMeeting } from './meetingEnds';
import {
  nextLeaveMoment,
  pruneLeaveMoments,
  sameMoment,
  type LeaveMoment,
} from './leaveMoments';
import type { LeaveActivityProps } from '../widgets/LeaveActivity';

// The "time to leave" Live Activity, from the app's side.
//
// Apple lets an app *start* a Live Activity only while it is open on screen
// (or from a server push, and this app has no server holding the calendar —
// everything lives on the phone). So it starts when the app is opened in the
// two hours before leaving, or when the meeting is saved inside that window.
// Once running it needs nothing from the app: the countdown and the bar run by
// themselves. Updating and ending are allowed from the background, so the
// background job takes it down once the meeting has started.
//
// iOS only. Everywhere else, and on a build without the widget extension,
// every function here quietly does nothing.

const MOMENTS_KEY = '@pa/leaveMoments';
const RUNNING_KEY = '@pa/leaveActivity';

type Factory = {
  start(props: LeaveActivityProps, url?: string, staleDate?: Date): Running;
  getInstances(): Running[];
};
type Running = {
  getId(): string;
  update(props: LeaveActivityProps, staleDate?: Date): Promise<void>;
  end(policy?: 'default' | 'immediate'): Promise<void>;
};

let factory: Factory | null | undefined;

type WidgetsModule = {
  createLiveActivity: (name: string, layout: unknown) => Factory;
  addUserInteractionListener?: (fn: (e: { target: string }) => void) => { remove(): void };
};
let widgetsOverride: WidgetsModule | null = null;

/** Tests only: stands in for expo-widgets, which is loaded with require and so out of a mock's reach. */
export function __useWidgetsForTest(w: WidgetsModule): void {
  widgetsOverride = w;
  factory = undefined;
}

function widgetsModule(): WidgetsModule {
  return widgetsOverride ?? (require('expo-widgets') as WidgetsModule);
}

function liveActivities(): Factory | null {
  if (factory !== undefined) return factory;
  if (Platform.OS !== 'ios') return (factory = null);
  try {
    const widgets = widgetsModule();
    // The layout runs in the widget extension, not here; a test's stand-in needs none.
    const leaveActivityLayout = widgetsOverride
      ? null
      : (require('../widgets/LeaveActivity') as { leaveActivityLayout: unknown }).leaveActivityLayout;
    factory = widgets.createLiveActivity('LeaveActivity', leaveActivityLayout);
  } catch {
    // Expo Go, or a build from before the extension: no Live Activities.
    factory = null;
  }
  return factory;
}

async function readMoments(): Promise<Record<string, LeaveMoment>> {
  try {
    const raw = await AsyncStorage.getItem(MOMENTS_KEY);
    return raw ? (JSON.parse(raw) as Record<string, LeaveMoment>) : {};
  } catch {
    return {};
  }
}

async function writeMoments(moments: Record<string, LeaveMoment>): Promise<void> {
  try {
    await AsyncStorage.setItem(MOMENTS_KEY, JSON.stringify(moments));
  } catch {
    /* the activity just won't know about this one */
  }
}

/**
 * Which moment the running activity shows, its id, and where its bar started —
 * kept so an update (a new drive time, say) doesn't send the bar back to empty.
 */
type Shown = { activityId: string; moment: LeaveMoment; late: boolean; from: number };

async function readShown(): Promise<Shown | null> {
  try {
    const raw = await AsyncStorage.getItem(RUNNING_KEY);
    return raw ? (JSON.parse(raw) as Shown) : null;
  } catch {
    return null;
  }
}

async function writeShown(shown: Shown | null): Promise<void> {
  try {
    if (shown) await AsyncStorage.setItem(RUNNING_KEY, JSON.stringify(shown));
    else await AsyncStorage.removeItem(RUNNING_KEY);
  } catch {
    /* best effort */
  }
}

/**
 * Moment writes take turns, in the order they were asked for. Rescheduling an
 * event forgets its moment and notes it again a moment later; run side by side
 * the forget could land last and lose the note.
 */
let momentChain: Promise<unknown> = Promise.resolve();
function inTurn(fn: () => Promise<void>): Promise<void> {
  const run = momentChain.then(fn);
  momentChain = run.catch(() => undefined);
  return run;
}

/** Notes when to leave for a meeting (from its leave reminder), and refreshes the activity. */
export function noteLeaveMoment(moment: LeaveMoment): Promise<void> {
  if (Platform.OS !== 'ios') return Promise.resolve();
  return inTurn(async () => {
    const moments = await readMoments();
    if (sameMoment(moments[moment.eventId], moment)) return;
    moments[moment.eventId] = moment;
    await writeMoments(moments);
    void syncLeaveActivity();
  });
}

/** The meeting no longer has a leave moment — deleted, moved off its place, no reminder. */
export function forgetLeaveMoment(eventId: string): Promise<void> {
  if (Platform.OS !== 'ios') return Promise.resolve();
  return inTurn(async () => {
    const moments = await readMoments();
    if (!moments[eventId]) return;
    delete moments[eventId];
    await writeMoments(moments);
    void syncLeaveActivity();
  });
}

/** Every moment gone — all data wiped. */
export function forgetAllLeaveMoments(): Promise<void> {
  if (Platform.OS !== 'ios') return Promise.resolve();
  return inTurn(async () => {
    await writeMoments({});
    void syncLeaveActivity();
  });
}

const hhmm = (ms: number) => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

/** The words and times the activity shows for one moment. Translated here: the widget can't. */
function propsFor(m: LeaveMoment, now: number, from: number): LeaveActivityProps {
  const late = now >= m.leaveAt;
  const place = m.place?.trim();
  return {
    rtl: isRTL(),
    brand: 'Planzi',
    headline: late ? t('live.leaveNow') : t('live.leaveSoon'),
    // "לפגישה שלך עם אלירן · רמת גן" — the meeting as a person says it.
    detail: place
      ? t('live.detailPlace', { title: m.title, for: forMeeting(m.title, getLanguage()), place })
      : t('live.detail', { title: m.title, for: forMeeting(m.title, getLanguage()) }),
    caption: late
      ? t('live.startsAt', { time: hhmm(m.startsAt) })
      : m.travelMin
        ? t('live.untilLeaveTravel', { minutes: m.travelMin })
        : t('live.untilLeave'),
    corner: late ? t('live.now') : t('live.leaveAt', { time: hhmm(m.leaveAt) }),
    from,
    leaveAt: m.leaveAt,
    late,
    goNow: t('live.goNow'),
    barStart: t('live.barNow'),
    barEnd: place ? t('live.meetingAt', { time: hhmm(m.startsAt), place }) : t('live.startsAt', { time: hhmm(m.startsAt) }),
    onMyWay: t('live.onMyWay'),
    snooze: t('live.snooze'),
  };
}

/** What "עוד 5 דק׳" adds to the leave moment. */
const SNOOZE_MS = 5 * 60_000;

/**
 * The card's two buttons. "אני בדרך": the countdown has done its job — it
 * goes, and does not come back for this meeting. "עוד 5 דק׳": the leave
 * moment moves on five minutes (never past the meeting's start) and the
 * countdown follows. Returns a stop function; a build without the widget
 * extension gets a no-op.
 */
export function listenToLeaveActivityButtons(): () => void {
  if (Platform.OS !== 'ios') return () => undefined;
  let sub: { remove(): void } | null = null;
  try {
    const widgets = widgetsModule();
    sub =
      widgets.addUserInteractionListener?.((e) => {
        void onLeaveButton(e.target);
      }) ?? null;
  } catch {
    /* no extension in this build */
  }
  return () => sub?.remove();
}

/** Exported for tests: what a press on the card's button does. */
export async function onLeaveButton(target: string): Promise<void> {
  const shown = await readShown();
  if (!shown) return;
  const eventId = shown.moment.eventId;
  if (target === 'leave-on-my-way') {
    await forgetLeaveMoment(eventId);
    await syncLeaveActivity();
    return;
  }
  if (target === 'leave-snooze') {
    await inTurn(async () => {
      const all = await readMoments();
      const m = all[eventId];
      if (!m) return;
      const later = Math.min(Math.max(m.leaveAt, Date.now()) + SNOOZE_MS, m.startsAt - 60_000);
      if (later <= m.leaveAt) return;
      all[eventId] = { ...m, leaveAt: later };
      await writeMoments(all);
    });
    await syncLeaveActivity();
  }
}

let syncing: Promise<void> | null = null;

/**
 * Brings the activity in line with the next leave moment: starts it, moves it
 * to another meeting, switches it to "time to go", or ends it. Starting only
 * happens with the app on screen (Apple's rule); the rest works from the
 * background job too. Safe to call often: it changes nothing when nothing
 * changed.
 */
export function syncLeaveActivity(): Promise<void> {
  if (syncing) return syncing;
  syncing = syncNow()
    .catch(() => undefined)
    .finally(() => {
      syncing = null;
    });
  return syncing;
}

async function syncNow(): Promise<void> {
  const f = liveActivities();
  if (!f) return;
  const now = Date.now();
  // In turn with the notes and forgets, so dropping a finished meeting can't
  // write over one that was noted meanwhile.
  let moments: Record<string, LeaveMoment> = {};
  await inTurn(async () => {
    const all = await readMoments();
    moments = pruneLeaveMoments(all, now);
    if (Object.keys(moments).length !== Object.keys(all).length) await writeMoments(moments);
  });

  const next = nextLeaveMoment(Object.values(moments), now);
  const shown = await readShown();
  const running = f.getInstances();
  const current = shown ? running.find((r) => r.getId() === shown.activityId) : undefined;

  // Anything running that isn't the one this app is tracking is left over
  // (a crash, a wipe): it goes.
  for (const r of running) if (r !== current) await r.end('immediate');

  if (!next) {
    if (current) await current.end('immediate');
    if (shown) await writeShown(null);
    return;
  }

  const late = now >= next.leaveAt;
  // The meeting's start is when it stops being true; the system greys it after.
  const stale = new Date(next.startsAt);
  if (current && shown && shown.moment.eventId === next.eventId) {
    if (sameMoment(shown.moment, next) && shown.late === late) return;
    // Same meeting, new time or wording: keep the bar's start where it was.
    const from = typeof shown.from === 'number' ? shown.from : now;
    await current.update(propsFor(next, now, from), stale);
    await writeShown({ activityId: shown.activityId, moment: next, late, from });
    return;
  }

  if (current) await current.end('immediate');
  // Starting needs the app in front of the user. Otherwise the next time it is.
  if (AppState.currentState !== 'active') {
    await writeShown(null);
    return;
  }
  const started = f.start(propsFor(next, now, now), 'personalassistant://', stale);
  await writeShown({ activityId: started.getId(), moment: next, late, from: now });
}
