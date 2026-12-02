/**
 * leave-activity.test.ts — the "time to leave" card in the chosen design
 * (night and glass): the words it shows, and its two buttons. Real
 * leaveActivity.ts against a fake expo-widgets and a fake phone, in Hebrew.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const fx = vi.hoisted(() => ({
  store: new Map<string, string>(),
  started: [] as any[],
  updates: [] as any[],
  ended: [] as string[],
  running: [] as any[],
  listener: null as null | ((e: { target: string }) => void),
}));

vi.mock('../../frontend/node_modules/@react-native-async-storage/async-storage', () => {
  const api = {
    getItem: async (k: string) => fx.store.get(k) ?? null,
    setItem: async (k: string, v: string) => void fx.store.set(k, v),
    removeItem: async (k: string) => void fx.store.delete(k),
    multiSet: async (pairs: [string, string][]) => pairs.forEach(([k, v]) => fx.store.set(k, v)),
  };
  return { default: api, ...api };
});
vi.mock('../../frontend/node_modules/react-native', () => ({
  Platform: { OS: 'ios', select: (o: any) => o.ios },
  I18nManager: { isRTL: true, allowRTL() {}, forceRTL() {}, swapLeftAndRightInRTL() {} },
  AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
}));
vi.mock('../../frontend/node_modules/expo-localization', () => ({ getLocales: () => [{ languageCode: 'he' }] }));
vi.mock('../../frontend/src/widgets/LeaveActivity', () => ({ leaveActivityLayout: () => null }));
const fakeWidgets = (() => {
  let n = 0;
  const make = (props: any) => {
    const id = `act${++n}`;
    const r = {
      props,
      getId: () => id,
      update: async (p: any) => {
        r.props = p;
        fx.updates.push(p);
      },
      end: async () => {
        fx.ended.push(id);
        fx.running = fx.running.filter((x) => x !== r);
      },
    };
    return r;
  };
  return {
    createLiveActivity: () => ({
      start: (props: any) => {
        const r = make(props);
        fx.started.push(props);
        fx.running.push(r);
        return r;
      },
      getInstances: () => fx.running,
    }),
    addUserInteractionListener: (fn: any) => {
      fx.listener = fn;
      return { remove() {} };
    },
  };
})();

type LA = typeof import('../../frontend/src/lib/leaveActivity.js');
let la: LA;

beforeAll(async () => {
  fx.store.set('@pa/voiceLanguage', 'he');
  const i18n = await import('../../frontend/src/lib/i18n/index.js');
  await i18n.loadLanguage();
  la = await import('../../frontend/src/lib/leaveActivity.js');
  la.__useWidgetsForTest(fakeWidgets as never);
});
beforeEach(async () => {
  fx.started = [];
  fx.updates = [];
  fx.ended = [];
  await la.forgetAllLeaveMoments();
  fx.running = [];
  fx.store.delete('@pa/leaveActivity');
});

const MIN = 60_000;
async function startEliran() {
  const now = Date.now();
  await la.noteLeaveMoment({
    eventId: 'eliran',
    title: 'פגישה עם אלירן',
    place: 'רמת גן',
    leaveAt: now + 9 * MIN,
    startsAt: now + 40 * MIN,
    travelMin: 22,
  });
  await la.syncLeaveActivity();
  return now;
}

describe('the card, in the chosen design', () => {
  it('says it the way a person would, with both buttons', async () => {
    await startEliran();
    expect(fx.started).toHaveLength(1);
    const p = fx.started[0];
    expect(p).toMatchObject({
      rtl: true,
      brand: 'Planzi',
      headline: 'עוד מעט יוצאים',
      detail: 'לפגישה שלך עם אלירן · רמת גן',
      caption: 'עד היציאה · 22 דק׳ נסיעה',
      barStart: 'עכשיו',
      onMyWay: 'אני בדרך',
      snooze: 'עוד 5 דק׳',
      goNow: 'יוצאים עכשיו',
      late: false,
    });
    expect(p.barEnd).toMatch(/^\d\d:\d\d · רמת גן$/);
    for (const v of Object.values(p)) if (typeof v === 'string') expect(v).not.toMatch(/\{\{|live\./);
  });

  it('"עוד 5 דק׳" moves the countdown five minutes on', async () => {
    await startEliran();
    const before = fx.started[0].leaveAt;
    await la.onLeaveButton('leave-snooze');
    expect(fx.updates.at(-1).leaveAt).toBe(before + 5 * MIN);
  });

  it('…but never past a minute before the meeting starts', async () => {
    const now = Date.now();
    await la.noteLeaveMoment({ eventId: 'close', title: 'פגישה עם רון', place: null, leaveAt: now + 2 * MIN, startsAt: now + 4 * MIN, travelMin: null });
    await la.syncLeaveActivity();
    await la.onLeaveButton('leave-snooze');
    const shown = fx.updates.at(-1);
    expect(shown.leaveAt).toBeLessThanOrEqual(now + 3 * MIN + 50);
  });

  it('"אני בדרך" takes the card down and it does not come back for this meeting', async () => {
    await startEliran();
    await la.onLeaveButton('leave-on-my-way');
    expect(fx.ended).toHaveLength(1);
    await la.syncLeaveActivity();
    expect(fx.started).toHaveLength(1); // not started again
  });

  it('the buttons reach the handler through the widget listener', async () => {
    const stop = la.listenToLeaveActivityButtons();
    expect(typeof fx.listener).toBe('function');
    stop();
  });
});
