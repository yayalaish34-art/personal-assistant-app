/**
 * notification-actions.test.ts — what the buttons on a meeting's notifications
 * do: move the task to now (once, even if the app is told about the tap again
 * on the next launch), mark the meeting ended, open the share sheet with the
 * "running late" message. Real handler, fake phone.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fx = vi.hoisted(() => ({
  store: new Map<string, string>(),
  updates: [] as Array<{ id: string; patch: any }>,
  ended: [] as string[],
  shared: [] as string[],
  dismissed: [] as string[],
}));

vi.mock('../../frontend/node_modules/@react-native-async-storage/async-storage', () => {
  const api = {
    getItem: async (k: string) => fx.store.get(k) ?? null,
    setItem: async (k: string, v: string) => void fx.store.set(k, v),
  };
  return { default: api, ...api };
});
vi.mock('../../frontend/node_modules/expo-notifications', () => ({
  addNotificationResponseReceivedListener: () => ({ remove() {} }),
  getLastNotificationResponseAsync: async () => null,
  clearLastNotificationResponse: () => undefined,
  dismissNotificationAsync: async (id: string) => void fx.dismissed.push(id),
}));
vi.mock('../../frontend/node_modules/react-native', () => ({
  Share: { share: async ({ message }: { message: string }) => void fx.shared.push(message) },
}));
vi.mock('../../frontend/src/lib/api', () => ({
  api: {
    updateTask: async (id: string, patch: any) => void fx.updates.push({ id, patch }),
    endEvent: async (id: string) => void fx.ended.push(id),
  },
  refreshLateNudgesNow: async () => undefined,
}));
vi.mock('../../frontend/src/lib/i18n', () => ({ getLanguage: () => 'he' }));
vi.mock('../../frontend/src/lib/notifications', () => ({
  ACTION_END_MEETING: 'end-meeting',
  ACTION_MOVE_TASK: 'move-task',
  ACTION_TELL_LATE: 'tell-late',
  FREED_CATEGORY: 'freed-time',
  LATE_CATEGORY: 'running-late',
}));

import { handleNotificationResponse } from '../../frontend/src/lib/notificationActions.js';

const tap = (id: string, action: string, data: Record<string, unknown>) =>
  ({ actionIdentifier: action, notification: { request: { identifier: id, content: { data } } } }) as never;

beforeEach(() => {
  fx.updates = [];
  fx.ended = [];
  fx.shared = [];
});

describe('the buttons', () => {
  it('"להעביר לעכשיו" starts the task now, for its own length — and only once', async () => {
    const before = Date.now();
    await handleNotificationResponse(tap('n1', 'move-task', { kind: 'freed-time', taskId: 'calls', minutes: 15 }));
    expect(fx.updates).toHaveLength(1);
    const { id, patch } = fx.updates[0]!;
    expect(id).toBe('calls');
    const start = Date.parse(patch.startAt);
    expect(start).toBeGreaterThanOrEqual(before);
    expect(Date.parse(patch.dueAt) - start).toBe(15 * 60_000);
    // The app is told about the same tap again (next launch): nothing moves twice.
    await handleNotificationResponse(tap('n1', 'move-task', { kind: 'freed-time', taskId: 'calls', minutes: 15 }));
    expect(fx.updates).toHaveLength(1);
    expect(fx.dismissed).toContain('n1');
  });

  it('a plain tap on the notification changes nothing', async () => {
    await handleNotificationResponse(tap('n2', 'expo.modules.notifications.actions.DEFAULT', { kind: 'freed-time', taskId: 'calls' }));
    await handleNotificationResponse(tap('n3', 'expo.modules.notifications.actions.DEFAULT', { kind: 'running-late', eventId: 'y' }));
    expect(fx.updates).toEqual([]);
    expect(fx.ended).toEqual([]);
  });

  it('"סיימתי" marks the meeting ended', async () => {
    await handleNotificationResponse(tap('n4', 'end-meeting', { kind: 'running-late', eventId: 'yaron' }));
    expect(fx.ended).toEqual(['yaron']);
  });

  it('"לעדכן על עיכוב" opens the share sheet with the message', async () => {
    vi.useFakeTimers();
    const next = new Date(Date.now() + 15 * 60_000).toISOString();
    await handleNotificationResponse(tap('n5', 'tell-late', { kind: 'running-late', eventId: 'yaron', nextStartsAt: next }));
    await vi.advanceTimersByTimeAsync(700);
    vi.useRealTimers();
    expect(fx.shared).toHaveLength(1);
    expect(fx.shared[0]).toMatch(/^היי, הפגישה הקודמת שלי התארכה קצת\. אגיע בערך ב-\d\d:\d\d, סליחה על העיכוב!$/);
  });
});
