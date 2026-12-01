import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';

import type { AlarmAction, AlarmPermissionResponse, AlarmScheduleInput, ScheduledAlarm } from 'react-native-alarm-scheduler';

// Real alarms, for reminders the user marked "alarm" (see alertLevel.ts).
//
// iOS 26 has AlarmKit: an alarm that rings on the lock screen, through silent
// mode and a Focus, whether or not the app is running. Android has no such
// framework; the package builds the same out of an alarm-clock alarm and a
// ringing screen. Everything here is best-effort and says so by returning
// null: the caller then rings an important notification instead, so asking
// for an alarm never ends in nothing ringing at all.
//
// "Snooze 5 minutes" opens the app (AlarmKit runs no app code on a tap), and
// the app sets the alarm again five minutes on — `handleAlarmHandoff`, run on
// launch and on every return to the foreground.

type AlarmModule = {
  getPermissionsAsync(): Promise<AlarmPermissionResponse>;
  requestPermissionsAsync(): Promise<AlarmPermissionResponse>;
  scheduleAlarmAsync(alarm: AlarmScheduleInput): Promise<ScheduledAlarm>;
  cancelAlarmAsync(id: string): Promise<boolean>;
  getScheduledAlarmsAsync(): Promise<ScheduledAlarm[]>;
  getPendingNativeAlarmHandoffAsync(): Promise<AlarmAction | null>;
  clearPendingNativeAlarmHandoffAsync(): Promise<void>;
  getPendingAlarmActionsAsync(): Promise<AlarmAction[]>;
  clearPendingAlarmActionsAsync(ids?: string[]): Promise<void>;
};

let loaded: AlarmModule | null | undefined;

/**
 * The native module, or null where it isn't there — the web, Expo Go, or a
 * build made before it was added. Loaded on first use, so a missing module is
 * a quiet "no alarms" rather than a crash at startup.
 */
function native(): AlarmModule | null {
  if (loaded !== undefined) return loaded;
  if (Platform.OS !== 'ios' && Platform.OS !== 'android') return (loaded = null);
  try {
    const mod = require('react-native-alarm-scheduler') as { default?: AlarmModule };
    loaded = mod.default ?? null;
  } catch {
    loaded = null;
  }
  return loaded;
}

/** iOS 26 is where AlarmKit starts; before it the package only says "unavailable". */
function iosMajor(): number {
  return Platform.OS === 'ios' ? parseInt(String(Platform.Version), 10) || 0 : 0;
}

/** Whether this phone can ring a real alarm at all, before any permission. */
export function alarmsSupported(): boolean {
  if (!native()) return false;
  return Platform.OS === 'android' || iosMajor() >= 26;
}

export type AlarmPermission = 'granted' | 'denied' | 'unavailable';

/**
 * Whether alarms may be set. `ask` shows the system prompt when it hasn't been
 * answered yet — done from the form, at the moment someone picks "alarm", so
 * the prompt arrives with its reason in front of them.
 */
export async function alarmPermission(ask: boolean): Promise<AlarmPermission> {
  const m = native();
  if (!m || !alarmsSupported()) return 'unavailable';
  try {
    let p = await m.getPermissionsAsync();
    if (ask && p.status === 'notDetermined') p = await m.requestPermissionsAsync();
    if (p.status === 'unavailable') return 'unavailable';
    return p.status === 'authorized' && p.canScheduleExactAlarms ? 'granted' : 'denied';
  } catch {
    return 'unavailable';
  }
}

/** What an alarm says, kept so a snooze can set the same alarm again. */
type AlarmText = {
  title: string;
  body?: string;
  stopTitle: string;
  snoozeTitle: string;
};

const TEXT_KEY = '@pa/alarmText';
/** How far a snooze pushes the alarm. The button says "5 minutes". */
export const SNOOZE_MINUTES = 5;

async function readTexts(): Promise<Record<string, AlarmText>> {
  try {
    const raw = await AsyncStorage.getItem(TEXT_KEY);
    return raw ? (JSON.parse(raw) as Record<string, AlarmText>) : {};
  } catch {
    return {};
  }
}

async function writeTexts(texts: Record<string, AlarmText>): Promise<void> {
  try {
    await AsyncStorage.setItem(TEXT_KEY, JSON.stringify(texts));
  } catch {
    /* a lost text only means a snooze rings with no wording to repeat */
  }
}

/**
 * Sets one alarm. Returns its id, or null when no alarm could be set — not
 * supported here, not permitted, the phone's alarm limit reached — so the
 * caller can fall back to a notification.
 *
 * Asks for permission if it was never asked: a reminder made by voice reaches
 * here without passing through the form.
 */
export async function scheduleAlarm(at: Date, text: AlarmText): Promise<string | null> {
  const m = native();
  if (!m || Number.isNaN(at.getTime()) || at.getTime() <= Date.now()) return null;
  if ((await alarmPermission(true)) !== 'granted') return null;
  try {
    const alarm = await m.scheduleAlarmAsync({
      hour: at.getHours(),
      minute: at.getMinutes(),
      // A single moment, not a daily alarm: with no weekdays the package
      // schedules exactly this instant.
      timestamp: at.getTime(),
      title: text.title,
      ios: {
        alertTitle: text.title,
        stopButtonTitle: text.stopTitle,
        secondaryButtonTitle: text.snoozeTitle,
        // Snoozing needs the app (it sets the next alarm); stopping doesn't.
        secondaryButtonBehavior: 'openApp',
        stopIntentBehavior: 'recordOnly',
      },
      android: {
        alertTitle: text.title,
        ...(text.body ? { alertBody: text.body } : {}),
        stopButtonTitle: text.stopTitle,
        secondaryButtonTitle: text.snoozeTitle,
        secondaryButtonBehavior: 'openApp',
        // Two minutes of ringing is an alarm; five is a siren nobody is near.
        maxRingDurationSeconds: 120,
      },
    });
    const texts = await readTexts();
    texts[alarm.id] = text;
    await writeTexts(texts);
    return alarm.id;
  } catch {
    return null;
  }
}

export async function cancelAlarm(id: string): Promise<void> {
  const m = native();
  if (!m) return;
  try {
    await m.cancelAlarmAsync(id);
  } catch {
    /* already rung or already gone */
  }
  const texts = await readTexts();
  if (texts[id]) {
    delete texts[id];
    await writeTexts(texts);
  }
}

/** Every alarm this app set — used when all data is wiped. */
export async function cancelAllAlarms(): Promise<void> {
  const m = native();
  if (!m) return;
  try {
    for (const a of await m.getScheduledAlarmsAsync()) await m.cancelAlarmAsync(a.id);
  } catch {
    /* nothing set */
  }
  await writeTexts({});
}

/**
 * Called on launch and whenever the app comes back to the foreground: if it was
 * opened by "snooze" on a ringing alarm, set the same alarm again
 * `SNOOZE_MINUTES` on. `onSnoozed` receives the new id and the old one, so the
 * reminder store can follow the alarm to its new id.
 */
export async function handleAlarmHandoff(
  onSnoozed?: (oldId: string, newId: string) => void | Promise<void>,
): Promise<void> {
  const m = native();
  if (!m) return;
  try {
    const handoff = await m.getPendingNativeAlarmHandoffAsync();
    const actions = await m.getPendingAlarmActionsAsync();
    const snoozes = [
      ...(handoff && handoff.action === 'secondaryOpen' ? [handoff] : []),
      ...actions.filter((a) => a.action === 'secondaryOpen' || a.action === 'snooze'),
    ];
    // One snooze per alarm, however many records point at it.
    const seen = new Set<string>();
    const texts = await readTexts();
    for (const s of snoozes) {
      if (seen.has(s.alarmId)) continue;
      seen.add(s.alarmId);
      const text = texts[s.alarmId];
      if (!text) continue;
      // `scheduleAlarm` files the wording under the new id; the old one goes.
      const next = await scheduleAlarm(new Date(Date.now() + SNOOZE_MINUTES * 60_000), text);
      if (next) {
        const current = await readTexts();
        delete current[s.alarmId];
        await writeTexts(current);
        await onSnoozed?.(s.alarmId, next);
      }
    }
    if (handoff) await m.clearPendingNativeAlarmHandoffAsync();
    if (actions.length > 0) await m.clearPendingAlarmActionsAsync(actions.map((a) => a.id));
  } catch {
    /* a lost snooze is one alarm that doesn't come back — the reminder already rang */
  }
}
