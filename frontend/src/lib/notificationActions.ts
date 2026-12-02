import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Notifications from 'expo-notifications';
import { Share } from 'react-native';

import { api, refreshLateNudgesNow } from './api';
import { getLanguage } from './i18n';
import { lateMessage } from './meetingEnds';
import {
  ACTION_END_MEETING,
  ACTION_MOVE_TASK,
  ACTION_TELL_LATE,
  FREED_CATEGORY,
  LATE_CATEGORY,
} from './notifications';

// What the buttons on a meeting's notifications do.
//
// - "להעביר לעכשיו" (finished early): the task it named starts now, for as long
//   as it takes. The user's own tap on that button is the approval.
// - "לעדכן שאני מאחרת" (running late): opens the share sheet with a ready
//   message — the app keeps no phone numbers, so the user picks who gets it,
//   on WhatsApp, SMS or anything else.
// - "סיימתי" (running late): the meeting is marked ended, as the home screen's
//   button does.
//
// Every button opens the app: a button handled in the background does not
// reach the app's code on every Android phone when the app is closed.

/**
 * Taps already acted on, kept across launches: the app is told about the tap
 * that opened it again on a later launch, and a task must not be moved twice.
 */
const HANDLED_KEY = '@pa/handledNotificationTaps';
const handled = new Set<string>();

async function alreadyHandled(key: string): Promise<boolean> {
  if (handled.has(key)) return true;
  handled.add(key);
  try {
    const raw = await AsyncStorage.getItem(HANDLED_KEY);
    const list = raw ? (JSON.parse(raw) as string[]) : [];
    if (list.includes(key)) return true;
    await AsyncStorage.setItem(HANDLED_KEY, JSON.stringify([...list, key].slice(-50)));
  } catch {
    /* the in-memory set still guards this launch */
  }
  return false;
}

const clock = (ms: number) => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

export async function handleNotificationResponse(response: Notifications.NotificationResponse): Promise<void> {
  const id = response.notification.request.identifier;
  const key = `${id}|${response.actionIdentifier}`;
  if (await alreadyHandled(key)) return;
  try {
    Notifications.clearLastNotificationResponse();
  } catch {
    /* older module: the stored list covers it */
  }
  const data = (response.notification.request.content.data ?? {}) as Record<string, unknown>;
  const action = response.actionIdentifier;

  try {
    if (data.kind === FREED_CATEGORY && action === ACTION_MOVE_TASK && typeof data.taskId === 'string') {
      const minutes = typeof data.minutes === 'number' && data.minutes > 0 ? data.minutes : 15;
      const now = Date.now();
      await api.updateTask(data.taskId, {
        startAt: new Date(now).toISOString(),
        dueAt: new Date(now + minutes * 60_000).toISOString(),
      });
    } else if (data.kind === LATE_CATEGORY && typeof data.eventId === 'string') {
      if (action === ACTION_END_MEETING) {
        await api.endEvent(data.eventId);
      } else if (action === ACTION_TELL_LATE) {
        const nextStartsMs = typeof data.nextStartsAt === 'string' ? Date.parse(data.nextStartsAt) : Date.now();
        // The app has just come to the front; the share sheet needs it there.
        setTimeout(() => {
          void Share.share({
            message: lateMessage({ nowMs: Date.now(), nextStartsMs, language: getLanguage(), clock }),
          }).catch(() => undefined);
        }, 600);
      }
    }
  } catch {
    /* the row may be gone; nothing to do */
  }
  try {
    await Notifications.dismissNotificationAsync(id);
  } catch {
    /* already gone */
  }
}

/** Listens for taps on the buttons, including the one that launched the app. Returns a stop function. */
export function listenToNotificationActions(): () => void {
  const sub = Notifications.addNotificationResponseReceivedListener((r) => {
    void handleNotificationResponse(r);
  });
  void Notifications.getLastNotificationResponseAsync()
    .then((r) => (r ? handleNotificationResponse(r) : undefined))
    .catch(() => undefined);
  // The "still in the meeting?" nudges for the calendar as it stands now.
  void refreshLateNudgesNow();
  return () => sub.remove();
}
