import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';

import { cancelAlarm, cancelAllAlarms, scheduleAlarm } from './alarms';
import { leaveLevel, readAlertLevel, type AlertLevel } from './alertLevel';
import { getLanguage, t } from './i18n';
import { forgetAllLeaveMoments, forgetLeaveMoment, noteLeaveMoment } from './leaveActivity';
import {
  FREED_MIN_MINUTES,
  forMeeting,
  pickFreedTasks,
  planLateNudges,
  type EventLike,
  type TaskLike,
} from './meetingEnds';
import { minutesBeforeStart, readExtraReminders, type ExtraReminder } from './prep';
import { REMINDER_CHANNEL, ensureReminderChannel, requestNotifications } from './permissions';
import { storage } from './storage';
import { estimateTravelMinutes, estimateWithTraffic, eventPoint } from './travel';

// Reminders, scheduled on the device.
//
// Nothing is sent from a server: the data lives on this phone, so the alarms
// do too. Each task or event owns at most one scheduled notification, and the
// id of that notification is kept alongside the row's own id so it can be
// cancelled when the row moves, completes or is deleted — otherwise a deleted
// meeting still rings.
//
// A reminder rings at one of three levels (alertLevel.ts). An "alarm" is a
// real alarm (alarms.ts) rather than a notification; its handle is stored as
// `alarm:<id>` in the same map, so every cancel below takes it down the same
// way. An "important" one, or an alarm the phone can't set, is a Time
// Sensitive notification.

const HANDLE_KEY = '@pa/notificationIds';

/** row id → scheduled notification id, or `alarm:<alarm id>`. */
type Handles = Record<string, string>;

const ALARM_PREFIX = 'alarm:';

let configured = false;

/** Foreground notifications are silent unless the app says otherwise. */
export function configureOnce(): void {
  if (configured) return;
  configured = true;
  // Create the Android channel at startup, before anything is scheduled.
  void ensureReminderChannel();
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: true,
      shouldSetBadge: false,
    }),
  });
}

async function readHandles(): Promise<Handles> {
  try {
    const raw = await AsyncStorage.getItem(HANDLE_KEY);
    return raw ? (JSON.parse(raw) as Handles) : {};
  } catch {
    return {};
  }
}

async function writeHandles(handles: Handles): Promise<void> {
  try {
    await AsyncStorage.setItem(HANDLE_KEY, JSON.stringify(handles));
  } catch {
    /* a lost handle only means one stale reminder */
  }
}

/**
 * Whether a reminder may be posted.
 *
 * Onboarding normally asks for this with a sentence of context, so by the time
 * anything is scheduled the answer is usually already known and no prompt
 * appears. Someone who skipped that step is still asked here, at the point of
 * first use. Either way a no is not an error worth interrupting anyone for:
 * scheduling quietly does nothing and the row saves as it always did.
 *
 * The Android channel is created inside `requestNotifications`, including on
 * the already-granted path — see the note there about why that matters.
 */
async function ensurePermission(): Promise<boolean> {
  configureOnce();
  return (await requestNotifications()) === 'granted';
}

/**
 * Whether this language has the newer, human wording that names the meeting
 * in the title ("הגיע הזמן להתארגן לפגישה שלך עם אלירן"). Other languages
 * keep their own sentences, which put the name in the body.
 */
/**
 * Planzi's accent on Android: the app name and the small icon of every
 * reminder take it (the "night and glass" design's blue). iOS draws its own.
 */
const ACCENT = Platform.OS === 'android' ? { color: '#8FC7FF' } : {};

const namesMeeting = () => ['he', 'en'].includes(getLanguage());
/** The meeting's name inside a sentence, for the {{for}} slot. */
const forOf = (title: string) => forMeeting(title, getLanguage());

/** The handle key of an event's n-th extra reminder (see `scheduleEventExtraReminders`). */
const extraKey = (eventId: string, n: number) => `extra-${eventId}-${n}`;

/**
 * Drops the reminder belonging to a row, if it has one — and, for an event,
 * every extra reminder it carries. They share the row's id as a prefix, so
 * deleting, ending or re-timing an event, which all cancel by its id, can
 * never leave a "time to get ready" ringing for a meeting that is gone.
 */
export async function cancelReminder(rowId: string): Promise<void> {
  // The "time to leave" countdown belongs to the leave reminder (or to an
  // event's own extras): when that goes, so does the moment it counts to.
  // Rescheduling notes it again straight after, if the event still has one.
  if (rowId.startsWith('leave-')) void forgetLeaveMoment(rowId.slice('leave-'.length));
  const handles = await readHandles();
  const keys = [rowId, ...Object.keys(handles).filter((k) => k.startsWith(`extra-${rowId}-`))].filter(
    (k) => handles[k],
  );
  if (keys.length === 0) return;
  for (const key of keys) {
    const handle = handles[key];
    try {
      if (handle.startsWith(ALARM_PREFIX)) await cancelAlarm(handle.slice(ALARM_PREFIX.length));
      else await Notifications.cancelScheduledNotificationAsync(handle);
    } catch {
      /* already fired or already gone */
    }
    delete handles[key];
  }
  await writeHandles(handles);
}

/**
 * A snoozed alarm is set again under a new id (alarms.ts); the row that owned
 * the old one owns the new one, so editing or deleting it still cancels it.
 */
export async function followSnoozedAlarm(oldId: string, newId: string): Promise<void> {
  const handles = await readHandles();
  const key = Object.keys(handles).find((k) => handles[k] === `${ALARM_PREFIX}${oldId}`);
  if (!key) return;
  handles[key] = `${ALARM_PREFIX}${newId}`;
  await writeHandles(handles);
}

/** What an alarm-level reminder says on its ringing screen. */
type AlarmWords = { title: string; stopTitle: string };

/**
 * If a notification would fire during the user's sleep window, push it to
 * wake time instead — unless doing so would land it *after* the thing it is
 * reminding about. A 7 AM meeting with a 15-minute lead sits at 06:45, which
 * is in most people's sleep window; shifting it to wake-time silently fires
 * the reminder after the meeting is already underway, which is the exact
 * failure the stakeholder flagged ("notifications never arrive"). So: when
 * the shifted time would pass the actual due moment, hold the original time
 * — the user asked to be reminded, and a quiet buzz at 06:45 is better than
 * a chime at 07:30 for a meeting that started at 07:00.
 */
async function respectSleepHours(at: Date, notAfter?: Date): Promise<Date> {
  try {
    const profile = await storage.getProfile();
    const { sleepStartHour, sleepEndHour } = profile;
    const hour = at.getHours();
    const crossesMidnight = sleepStartHour > sleepEndHour;

    const isSleeping = crossesMidnight
      ? hour >= sleepStartHour || hour < sleepEndHour
      : hour >= sleepStartHour && hour < sleepEndHour;

    if (!isSleeping) return at;

    const wake = new Date(at);
    if (crossesMidnight && hour >= sleepStartHour) {
      wake.setDate(wake.getDate() + 1);
    }
    wake.setHours(sleepEndHour, 0, 0, 0);

    // Would shifting push the reminder past the actual event? Keep the
    // original time — late reminders are worse than quiet ones.
    if (notAfter && wake.getTime() >= notAfter.getTime()) return at;

    return wake;
  } catch {
    return at;
  }
}

/**
 * Schedules one reminder for a row, replacing any it already had.
 *
 * A time in the past schedules nothing — it would fire immediately, which
 * reads as a bug rather than a reminder. `notAfter` is the moment the
 * reminder is for (the task's due time, the event's start): it caps the
 * sleep-hours shift so a lead reminder is never pushed past the thing it is
 * announcing.
 */
export async function scheduleReminder(input: {
  rowId: string;
  title: string;
  body?: string;
  /** When it should fire. */
  at: Date;
  /** The event/task time itself — a sleep-hour shift stops here. */
  notAfter?: Date;
  /**
   * Ring at exactly `at`, sleep hours or not. For a moment the user chose or
   * was told to the minute ("leave at 05:30 for the flight"): moving it to
   * wake time would make it useless.
   */
  exact?: boolean;
  /** How hard it rings (alertLevel.ts). Omitted, an ordinary notification. */
  level?: AlertLevel;
  /** For an alarm: the big line and the stop button. Defaults to the title and "Got it". */
  alarm?: Partial<AlarmWords>;
}): Promise<void> {
  await cancelReminder(input.rowId);

  const level = readAlertLevel(input.level);
  // An alarm was set for an exact minute; sleep hours don't move it.
  const adjusted =
    input.exact || level === 'alarm' ? input.at : await respectSleepHours(input.at, input.notAfter);
  if (Number.isNaN(adjusted.getTime()) || adjusted.getTime() <= Date.now()) return;

  if (level === 'alarm') {
    const alarmId = await scheduleAlarm(adjusted, {
      title: input.alarm?.title ?? input.title,
      ...(input.body ? { body: input.body } : {}),
      stopTitle: input.alarm?.stopTitle ?? t('alarm.stop'),
      snoozeTitle: t('alarm.snooze'),
    });
    if (alarmId) {
      const handles = await readHandles();
      handles[input.rowId] = `${ALARM_PREFIX}${alarmId}`;
      await writeHandles(handles);
      return;
    }
    // No alarm here (an older iPhone, or the permission refused): it rings as
    // an important notification rather than not at all.
  }

  if (!(await ensurePermission())) return;

  try {
    const handle = await Notifications.scheduleNotificationAsync({
      content: {
        title: input.title,
        ...(input.body ? { body: input.body } : {}),
        sound: true,
        ...ACCENT,
        // Through a Focus, and held on the lock screen. Needs the Time
        // Sensitive entitlement (app.json); without it iOS rings it as active.
        ...(level !== 'normal' ? { interruptionLevel: 'timeSensitive' as const } : {}),
      },
      trigger: {
        type: Notifications.SchedulableTriggerInputTypes.DATE,
        date: adjusted,
        ...(Platform.OS === 'android' ? { channelId: REMINDER_CHANNEL } : {}),
      },
    });
    const handles = await readHandles();
    handles[input.rowId] = handle;
    await writeHandles(handles);
  } catch {
    /* scheduling is best-effort; the row is saved either way */
  }
}

/**
 * A task rings ahead of its due time by the user's chosen lead time
 * (`taskReminderMinutes` on the profile; default 15 minutes). Setting the lead
 * to zero preserves the old behaviour of ringing right on the due minute.
 */
export async function scheduleTaskReminder(task: {
  id: string;
  title: string;
  dueAt: string | null;
  isDone?: boolean;
  alertLevel?: AlertLevel;
}): Promise<void> {
  if (!task.dueAt || task.isDone) {
    await cancelReminder(task.id);
    return;
  }

  const due = new Date(task.dueAt).getTime();
  if (Number.isNaN(due)) return;

  let leadMinutes = 15;
  try {
    const profile = await storage.getProfile();
    const n = Number(profile.taskReminderMinutes);
    if (Number.isFinite(n) && n >= 0) leadMinutes = Math.round(n);
  } catch {
    /* fall back to the default lead */
  }

  await scheduleReminder({
    rowId: task.id,
    title: t('notify.taskTitle', { title: task.title }),
    body:
      leadMinutes > 0
        ? t('notify.taskBodyLead', { minutes: leadMinutes })
        : t('notify.taskBody'),
    at: new Date(due - leadMinutes * 60 * 1000),
    notAfter: new Date(due),
    level: readAlertLevel(task.alertLevel),
    alarm: { title: task.title },
  });
}

/** An event rings ahead of its start with contextual, human text. */
export async function scheduleEventReminder(event: {
  id: string;
  title: string;
  startsAt: string;
  location?: string | null;
  locationLat?: number | null;
  locationLng?: number | null;
  reminderMinutesBefore: number | null;
  /** Reminders set on top of the ordinary one (see `scheduleEventExtraReminders`). */
  extraReminders?: ExtraReminder[];
  alertLevel?: AlertLevel;
}): Promise<void> {
  if (event.reminderMinutesBefore === null || event.reminderMinutesBefore === undefined) {
    await cancelReminder(event.id);
    // The "time to leave" buzz only exists alongside an ordinary reminder, so
    // choosing "no reminder" in the form must take that one down too.
    await cancelReminder(`leave-${event.id}`);
    // The extras were asked for by name, so they outlive "no ordinary reminder".
    await scheduleEventExtraReminders(event);
    return;
  }
  const starts = new Date(event.startsAt).getTime();
  if (Number.isNaN(starts)) return;

  const mins = event.reminderMinutesBefore;
  const loc = event.location?.trim();

  // "At start" rings on the minute, so "in 0 min" would read wrong.
  const words = { title: event.title, for: forOf(event.title), location: loc ?? '', minutes: mins };
  const body =
    mins <= 0
      ? loc
        ? t('notify.eventBodyLocationNow', words)
        : t('notify.eventBodyNow', words)
      : loc
        ? t('notify.eventBodyLocation', words)
        : t('notify.eventBody', words);
  const title = !namesMeeting()
    ? t('notify.eventTitle')
    : mins <= 0
      ? t('notify.eventNowTitle')
      : t('notify.eventTitleFor', words);

  await scheduleReminder({
    rowId: event.id,
    title,
    body,
    at: new Date(starts - mins * 60 * 1000),
    notAfter: new Date(starts),
    level: readAlertLevel(event.alertLevel),
    alarm: { title: event.title },
  });

  // A second buzz for events with a place: "time to head out, drive is
  // about N min". Only fires when the device can give an honest travel
  // estimate (recent fix + geocodable name + a non-trivial distance), and
  // only when the leave moment is far enough from the prep reminder to be
  // its own thing — otherwise one notification is enough.
  await scheduleEventLeaveReminder(event);
  await scheduleEventExtraReminders(event);
}

/**
 * The reminders an event carries on top of its ordinary one — "time to get
 * ready" and "time to leave" from a meeting plan, or the user's own. Each is
 * its own notification, keyed `extra-<event id>-<n>`, so `cancelReminder(<event
 * id>)` takes them all down with the event. They are scheduled afresh every
 * time the event is (any edit, a move included, passes through here), so what
 * rings always matches what is stored. A moment already gone schedules nothing.
 */
export async function scheduleEventExtraReminders(event: {
  id: string;
  title: string;
  startsAt: string;
  location?: string | null;
  extraReminders?: ExtraReminder[];
  alertLevel?: AlertLevel;
}): Promise<void> {
  const extras = readExtraReminders(event.extraReminders);
  if (extras.length === 0) return;
  const starts = new Date(event.startsAt).getTime();
  if (Number.isNaN(starts)) return;
  const place = event.location?.trim() ?? '';
  for (const [n, extra] of extras.entries()) {
    const at = new Date(extra.at);
    if (at.getTime() <= Date.now() || at.getTime() >= starts) continue;
    const minutes = minutesBeforeStart(extra.at, event.startsAt);
    const leaving = extra.label === 'leave';
    const words = { title: event.title, for: forOf(event.title), place, minutes };
    const body =
      extra.label === 'prep'
        ? t('prep.notifyPrep', words)
        : leaving
          ? t(place ? 'prep.notifyLeavePlace' : 'prep.notifyLeave', words)
          : t('notify.eventBody', words);
    await scheduleReminder({
      rowId: extraKey(event.id, n),
      title: leaving
        ? t('alarm.leaveTitle')
        : namesMeeting()
          ? t('notify.eventTitleFor', words)
          : t('notify.eventTitle'),
      body,
      at,
      notAfter: new Date(starts),
      exact: true,
      level: leaving ? leaveLevel(event.alertLevel) : readAlertLevel(event.alertLevel),
      alarm: leaving
        ? { title: t('alarm.leaveTitle'), stopTitle: t('alarm.onMyWay') }
        : { title: event.title },
    });
    // A plan's own "time to leave" is what the lock-screen countdown runs to.
    if (leaving) {
      void noteLeaveMoment({
        eventId: event.id,
        title: event.title,
        place: place || null,
        leaveAt: at.getTime(),
        startsAt: starts,
        travelMin: null,
      });
    }
  }
}

/**
 * The "time to leave" reminder — a travel-aware second buzz for events with
 * a `location`. Separate id from the main reminder so both can co-exist; a
 * null estimate (no permission, no fix, unknown place, nearby) cancels this
 * one silently and leaves the ordinary prep reminder in place.
 *
 * An event that already has a "leave" reminder of its own (from a meeting
 * plan) does not get this one as well: two buzzes for the same moment.
 */
export async function scheduleEventLeaveReminder(
  event: {
    id: string;
    title: string;
    startsAt: string;
    location?: string | null;
    locationLat?: number | null;
    locationLng?: number | null;
    extraReminders?: ExtraReminder[];
    alertLevel?: AlertLevel;
  },
  /**
   * A travel time already worked out — the live-traffic one from
   * `refineLeaveReminderWithTraffic`. Omitted, the free local estimate is used.
   */
  knownTravelMin?: number,
): Promise<void> {
  const leaveId = `leave-${event.id}`;
  const loc = event.location?.trim();
  if (!loc || readExtraReminders(event.extraReminders).some((r) => r.label === 'leave')) {
    await cancelReminder(leaveId);
    return;
  }
  const starts = new Date(event.startsAt).getTime();
  if (Number.isNaN(starts)) return;

  const travelMin = knownTravelMin ?? (await estimateTravelMinutes(loc, eventPoint(event)));
  if (travelMin === null) {
    await cancelReminder(leaveId);
    return;
  }

  const leaveAt = new Date(starts - travelMin * 60 * 1000);
  // If the leave moment sits inside the ordinary prep window — i.e. earlier
  // than or very close to the prep reminder — the two would stack. Skip:
  // the regular reminder already covers it.
  if (leaveAt.getTime() <= Date.now()) {
    await cancelReminder(leaveId);
    // Nothing left to ring, but until the meeting starts the lock screen can
    // still say "time to go".
    if (starts > Date.now()) {
      void noteLeaveMoment({
        eventId: event.id,
        title: event.title,
        place: loc,
        leaveAt: leaveAt.getTime(),
        startsAt: starts,
        travelMin,
      });
    }
    return;
  }

  await scheduleReminder({
    rowId: leaveId,
    title: t('alarm.leaveTitle'),
    body: t('notify.eventBodyTravel', { title: event.title, for: forOf(event.title), travel: travelMin }),
    at: leaveAt,
    notAfter: new Date(starts),
    // Missing this one is what makes someone late: never quieter than important.
    level: leaveLevel(event.alertLevel),
    alarm: { title: t('alarm.leaveTitle'), stopTitle: t('alarm.onMyWay') },
  });
  void noteLeaveMoment({
    eventId: event.id,
    title: event.title,
    place: loc,
    leaveAt: leaveAt.getTime(),
    startsAt: starts,
    travelMin,
  });
}

const REFINED_KEY = '@pa/leaveRefined';

/**
 * The one live-traffic check per meeting.
 *
 * Called by the background job. For a placed meeting starting in the next
 * 40–150 minutes, ask the server once for the drive with traffic and move the
 * "time to leave" buzz to match. Once per event and start time, so a meeting
 * that gets moved is checked again but one that does not is never paid for
 * twice. A short drive, no fix or no answer leaves the free estimate alone.
 */
export async function refineLeaveRemindersWithTraffic(
  events: {
    id: string;
    title: string;
    startsAt: string;
    location?: string | null;
    locationLat?: number | null;
    locationLng?: number | null;
    deletedAt?: string | null;
    endedAt?: string | null;
    reminderMinutesBefore?: number | null;
    extraReminders?: ExtraReminder[];
    alertLevel?: AlertLevel;
  }[],
): Promise<void> {
  const now = Date.now();
  const due = events.filter((e) => {
    if (e.deletedAt || e.endedAt || !e.location?.trim() || !eventPoint(e)) return false;
    // The leave buzz only exists alongside an ordinary reminder.
    if (e.reminderMinutesBefore === null || e.reminderMinutesBefore === undefined) return false;
    const lead = new Date(e.startsAt).getTime() - now;
    return lead > 40 * 60_000 && lead < 150 * 60_000;
  });
  if (due.length === 0) return;

  let done: Record<string, string> = {};
  try {
    done = JSON.parse((await AsyncStorage.getItem(REFINED_KEY)) ?? '{}');
  } catch {
    done = {};
  }

  for (const e of due) {
    if (done[e.id] === e.startsAt) continue;
    // Marked before asking: a failed request is not retried every 15 minutes.
    done[e.id] = e.startsAt;
    const minutes = await estimateWithTraffic(e);
    if (minutes !== null) await scheduleEventLeaveReminder(e, minutes);
  }

  // Keep the map from growing forever: only events still ahead matter.
  const ahead = new Set(events.filter((e) => new Date(e.startsAt).getTime() > now).map((e) => e.id));
  for (const id of Object.keys(done)) if (!ahead.has(id)) delete done[id];
  try {
    await AsyncStorage.setItem(REFINED_KEY, JSON.stringify(done));
  } catch {
    /* best effort */
  }
}

/** Notification buttons. Registered before each use: the words follow the app's language. */
export const FREED_CATEGORY = 'freed-time';
export const LATE_CATEGORY = 'running-late';
export const ACTION_MOVE_TASK = 'move-task';
export const ACTION_TELL_LATE = 'tell-late';
export const ACTION_END_MEETING = 'end-meeting';

async function registerMeetingCategories(): Promise<void> {
  try {
    await Notifications.setNotificationCategoryAsync(FREED_CATEGORY, [
      { identifier: ACTION_MOVE_TASK, buttonTitle: t('notify.freedMoveNow'), options: { opensAppToForeground: true } },
      { identifier: 'not-now', buttonTitle: t('notify.freedNotNow'), options: { opensAppToForeground: false } },
    ]);
    await Notifications.setNotificationCategoryAsync(LATE_CATEGORY, [
      // Opens the app: the message goes out through the share sheet, to
      // whoever the user picks — the app keeps no phone numbers.
      { identifier: ACTION_TELL_LATE, buttonTitle: t('notify.lateTell'), options: { opensAppToForeground: true } },
      { identifier: ACTION_END_MEETING, buttonTitle: t('notify.lateDone'), options: { opensAppToForeground: true } },
    ]);
  } catch {
    /* no buttons, then: tapping the notification still opens the app */
  }
}

/** "תכננת ליום רביעי" — when the task was meant for, said the way a person would. */
function whenWords(dueAt: string | null | undefined, nowMs: number): string {
  if (!dueAt) return t('notify.freedWhenOpen');
  const due = new Date(dueAt);
  if (Number.isNaN(due.getTime())) return t('notify.freedWhenOpen');
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((day(due) - day(new Date(nowMs))) / 86_400_000);
  if (days < 0) return t('notify.freedWhenOverdue');
  if (days === 0) return t('notify.freedWhenToday');
  if (days === 1) return t('notify.freedWhenTomorrow');
  const weekday = new Intl.DateTimeFormat(getLanguage() === 'he' ? 'he-IL' : 'en-US', { weekday: 'long' })
    .format(due)
    .replace(/^יום\s*/, '');
  return t('notify.freedWhenDay', { day: weekday });
}

/**
 * Fired right after the user marks a meeting as finished early.
 *
 * Minutes that opened up are worth something only if they are used, so it
 * names a task that fits them — the calls planned for Wednesday, a short one
 * that is overdue — with a button that moves it to now. With nothing that
 * fits, it says how long is free and leaves it at that. Nothing when the
 * meeting ended only a few minutes early.
 */
export async function fireFreedTimeNotice(input: {
  endedAtMs: number;
  scheduledEndMs: number;
  nextStartsAt?: Date | null;
  nextTitle?: string | null;
  /** Open tasks to choose from. */
  tasks?: TaskLike[];
}): Promise<void> {
  const freedMin = Math.round((input.scheduledEndMs - input.endedAtMs) / 60_000);
  if (freedMin < FREED_MIN_MINUTES) return;

  if (!(await ensurePermission())) return;

  const untilMs = input.nextStartsAt ? input.nextStartsAt.getTime() : null;
  const { windowMin, picks } = pickFreedTasks({ nowMs: input.endedAtMs, untilMs, tasks: input.tasks ?? [] });
  const gapMin = untilMs === null ? null : Math.max(0, Math.round((untilMs - input.endedAtMs) / 60_000));
  const nextLabel =
    input.nextStartsAt && input.nextTitle ? `${formatTimeShort(input.nextStartsAt)} ${input.nextTitle}` : null;
  if (untilMs !== null && windowMin < FREED_MIN_MINUTES && gapMin !== null && gapMin < FREED_MIN_MINUTES) return;

  const pick = picks[0];
  let body: string;
  if (pick) {
    const words = { minutes: gapMin ?? freedMin, next: nextLabel ?? '', task: pick.task.title, when: whenWords(pick.task.dueAt, input.endedAtMs) };
    body = nextLabel ? t('notify.freedTaskBody', words) : t('notify.freedTaskBodyOpen', words);
  } else if (nextLabel) {
    body = t('notify.endedEarlyBody', { minutes: gapMin ?? freedMin, next: nextLabel });
  } else {
    body = t('notify.endedEarlyNoNext');
  }

  if (pick) await registerMeetingCategories();
  try {
    await Notifications.scheduleNotificationAsync({
      content: {
        title: t('notify.endedEarly'),
        body,
        sound: true,
        ...ACCENT,
        ...(pick
          ? {
              categoryIdentifier: FREED_CATEGORY,
              data: { kind: FREED_CATEGORY, taskId: pick.task.id, minutes: pick.minutes },
            }
          : {}),
      },
      trigger: {
        type: Notifications.SchedulableTriggerInputTypes.DATE,
        date: new Date(Date.now() + 1500),
        ...(Platform.OS === 'android' ? { channelId: REMINDER_CHANNEL } : {}),
      },
    });
  } catch {
    /* best effort; the schedule-wipe path below cleans up */
  }
}

/** The handle key of a meeting's "still in it?" nudge. */
const lateKey = (eventId: string) => `late-${eventId}`;

/**
 * Keeps one "still in the meeting? tell the next one you'll be late" nudge per
 * meeting that has another right after it (see planLateNudges), and none for
 * any other. Called after every change to the calendar and at launch, so a
 * meeting ended, moved or deleted, or a next meeting added or cancelled, is
 * always reflected. Ending a meeting ("סיימתי") cancels its nudge.
 */
export async function refreshLateNudges(events: EventLike[]): Promise<void> {
  const plan = planLateNudges(events, Date.now());
  const wanted = new Set(plan.map((n) => lateKey(n.event.id)));
  const handles = await readHandles();
  for (const key of Object.keys(handles)) {
    if (key.startsWith('late-') && !wanted.has(key)) await cancelReminder(key);
  }
  if (plan.length === 0) return;
  if (!(await ensurePermission())) return;
  await registerMeetingCategories();
  for (const n of plan) {
    const key = lateKey(n.event.id);
    const at = new Date(n.atMs);
    const nextStarts = new Date(n.next.startsAt);
    const content = {
      title: t('notify.lateTitle', { in: inMeeting(n.event.title), title: n.event.title }),
      body: t('notify.lateBody', {
        end: formatTimeShort(new Date(n.event.endsAt)),
        next: formatTimeShort(nextStarts),
        nextTitle: n.next.title,
      }),
      sound: true,
      ...ACCENT,
      categoryIdentifier: LATE_CATEGORY,
      data: {
        kind: LATE_CATEGORY,
        eventId: n.event.id,
        nextTitle: n.next.title,
        nextStartsAt: n.next.startsAt,
      },
    };
    // Already scheduled for the same moment and the same words: leave it.
    const signature = `${n.atMs}|${content.title}|${content.body}`;
    const sigs = await readLateSignatures();
    if (handles[key] && sigs[key] === signature) continue;
    try {
      await cancelReminder(key);
      const handle = await Notifications.scheduleNotificationAsync({
        content,
        trigger: {
          type: Notifications.SchedulableTriggerInputTypes.DATE,
          date: at,
          ...(Platform.OS === 'android' ? { channelId: REMINDER_CHANNEL } : {}),
        },
      });
      const fresh = await readHandles();
      fresh[key] = handle;
      await writeHandles(fresh);
      sigs[key] = signature;
      await writeLateSignatures(sigs);
    } catch {
      /* best effort */
    }
  }
}

/** "בפגישה עם רון" — where the user still is, for "עדיין בפגישה עם רון?". */
function inMeeting(title: string): string {
  const phrase = forMeeting(title, getLanguage());
  if (getLanguage() !== 'he') return phrase.replace(/^for /, 'in ');
  return phrase.replace(/^ל-?/, (m) => (m === 'ל-' ? 'ב-' : 'ב')).replace(' שלך עם ', ' עם ');
}

const LATE_SIG_KEY = '@pa/lateNudgeSignatures';
async function readLateSignatures(): Promise<Record<string, string>> {
  try {
    const raw = await AsyncStorage.getItem(LATE_SIG_KEY);
    return raw ? (JSON.parse(raw) as Record<string, string>) : {};
  } catch {
    return {};
  }
}
async function writeLateSignatures(sigs: Record<string, string>): Promise<void> {
  try {
    await AsyncStorage.setItem(LATE_SIG_KEY, JSON.stringify(sigs));
  } catch {
    /* only means one extra reschedule */
  }
}

function formatTimeShort(d: Date): string {
  const h = String(d.getHours()).padStart(2, '0');
  const m = String(d.getMinutes()).padStart(2, '0');
  return `${h}:${m}`;
}

/** Clears every scheduled reminder — used when all data is wiped. */
export async function cancelAllReminders(): Promise<void> {
  try {
    await Notifications.cancelAllScheduledNotificationsAsync();
  } catch {
    /* nothing scheduled */
  }
  await cancelAllAlarms();
  await forgetAllLeaveMoments();
  await writeHandles({});
}
