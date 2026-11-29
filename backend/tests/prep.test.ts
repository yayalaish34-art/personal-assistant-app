import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { __setGoogleForTest } from '../src/modules/maps/google.js';
import { __resetBudgetForTest } from '../src/modules/maps/budget.js';
import { __setPlaceStoreForTest } from '../src/modules/maps/place-store.js';
import { __clearTravelCachesForTest, travelMinutes, distanceKm } from '../src/modules/voice/travel.js';
import { prepTimes } from '../src/modules/voice/prep.js';
import {
  ACTION_TOOLS,
  buildSystemPrompt,
  collectAction,
  executeToolCall,
  profileSchema,
  type Snapshot,
  type VoiceAction,
  type VoiceTurnInput,
} from '../src/modules/voice/agent.js';
import { en } from '../../frontend/src/lib/i18n/en';
import { he } from '../../frontend/src/lib/i18n/he';
import { describeChange, WRITE_TOOLS } from '../../frontend/src/lib/pendingChanges';
import {
  describeReminderSet,
  extraRemindersFrom,
  parsePrep,
  prepRow,
  prepSummary,
  readExtraReminders,
  shiftExtraReminders,
} from '../../frontend/src/lib/prep';

// "When should I leave for the 10:00?" used to be answered from memory — "get
// ready around 07:00" — with no leave time, no drive and no parking. These pin
// down that the timeline is worked out in code, back from the start, from a
// real route at that hour; that a guess is called a guess; and that the
// reminders it leads to go through the approval card.

interface Sent {
  url: string;
  body: Record<string, unknown> | null;
}
let sent: Sent[] = [];

const HOME = { lat: 32.0, lng: 34.9 };
const PHONE = { latitude: 32.794, longitude: 35.06 };
const MENORA = { lat: 32.083, lng: 34.803 };
const EARLIER = { lat: 32.5, lng: 34.95 };

function useFakeGoogle(routeSeconds = 40 * 60): void {
  __setGoogleForTest({
    key: 'test-key',
    fetch: async (url, init) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
      sent.push({ url, body });
      if (url.includes('geocode')) {
        return new Response(
          JSON.stringify({
            status: 'OK',
            results: [{ place_id: 'home', formatted_address: 'Home', geometry: { location: HOME } }],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ routes: [{ duration: `${routeSeconds}s`, distanceMeters: 12_000 }] }),
        { status: 200 },
      );
    },
  });
}

const routes = () => sent.filter((s) => s.url.includes('computeRoutes'));
const originLat = (r: Sent) =>
  (r.body!.origin as { location: { latLng: { latitude: number } } }).location.latLng.latitude;

const ZONE = 'Asia/Jerusalem';
const NOW = new Date();
/** Tomorrow at HH:MM Jerusalem time, as the model would pass it. */
const tomorrowAt = (hh: string) => {
  const d = new Date(NOW.getTime() + 24 * 60 * 60_000);
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: ZONE }).format(d);
  const offset = new Intl.DateTimeFormat('en-US', { timeZone: ZONE, timeZoneName: 'shortOffset' })
    .formatToParts(d)
    .find((p) => p.type === 'timeZoneName')!
    .value.replace('GMT', '');
  const sign = offset.startsWith('-') ? '-' : '+';
  const hours = offset.replace(/^[+-]/, '').split(':')[0]!.padStart(2, '0');
  return `${day}T${hh}:00${sign}${hours}:00`;
};

type Ev = Snapshot['events'][number];
const meeting = (over: Partial<Ev> = {}): Ev => ({
  id: 'e1',
  title: 'פגישה במנורה מבטחים',
  startsAt: tomorrowAt('10:00'),
  endsAt: tomorrowAt('11:00'),
  location: 'מגדל מנורה מבטחים, רמת גן',
  locationLat: MENORA.lat,
  locationLng: MENORA.lng,
  ...over,
});

const snapshot = (events: Ev[]): Snapshot =>
  ({ tasks: [], events, shopping: [], money: [], debts: [], budgets: {}, currency: 'ILS' }) as Snapshot;

const input = (over: Partial<VoiceTurnInput> = {}): VoiceTurnInput => ({
  text: '',
  language: 'he',
  timezone: ZONE,
  now: NOW,
  history: [],
  snapshot: snapshot([meeting()]),
  location: PHONE,
  profile: profileSchema.parse({ bufferMinutes: 10, prepTimeMinutes: 30 }),
  ...over,
});

async function plan(args: Record<string, unknown>, over: Partial<VoiceTurnInput> = {}) {
  const actions: VoiceAction[] = [];
  const { content } = await executeToolCall('plan_prep', JSON.stringify(args), input(over), actions);
  return { result: JSON.parse(content), actions };
}

const card = (actions: VoiceAction[]) => actions.find((a) => a.tool === 'present_prep')?.arguments as Record<string, any>;
const step = (c: Record<string, any>, kind: string) => c.steps.find((s: any) => s.kind === kind);

beforeEach(() => {
  sent = [];
  __resetBudgetForTest();
  __clearTravelCachesForTest();
  __setPlaceStoreForTest(null);
});

afterEach(() => {
  __setGoogleForTest(null);
  __resetBudgetForTest();
});

describe('the timeline, worked back from the start', () => {
  it('is arithmetic: arrive = start - margin, leave = arrive - park - travel, ready = leave - prep', () => {
    const start = Date.parse('2026-12-01T10:00:00Z');
    const t = prepTimes({ startMs: start, marginMinutes: 10, parkMinutes: 10, travelMinutes: 45, prepMinutes: 30 });
    expect(new Date(t.arriveMs).toISOString()).toBe('2026-12-01T09:50:00.000Z');
    expect(new Date(t.leaveMs).toISOString()).toBe('2026-12-01T08:55:00.000Z');
    expect(new Date(t.prepMs).toISOString()).toBe('2026-12-01T08:25:00.000Z');
  });

  it('uses the Google forecast for the hour they would be on the road', async () => {
    useFakeGoogle(40 * 60);
    const { result, actions } = await plan({ eventId: 'e1' });
    expect(result.ok).toBe(true);
    // 40 min of road + the 5 door-to-door that every Google drive carries = 45;
    // 10 to park and walk, 10 to spare; 30 to get ready (the profile's).
    const c = card(actions);
    expect(step(c, 'meeting').time).toBe('10:00');
    expect(step(c, 'arrive').time).toBe('09:50');
    expect(step(c, 'travel').minutes).toBe(45);
    expect(step(c, 'park').minutes).toBe(10);
    expect(step(c, 'leave').time).toBe('08:55');
    expect(step(c, 'prep').time).toBe('08:25');
    expect(c.source).toBe('forecast');
    expect(c.estimate).toBe(false);
    expect(result.reliable).toBe(true);
    expect(result.timeline.leave).toContain('08:55');
    // Asked for traffic at its own hour, not now.
    const req = routes().at(-1)!.body!;
    expect(req.routingPreference).toBe('TRAFFIC_AWARE');
    expect(Math.abs(Date.parse(String(req.departureTime)) - Date.parse(tomorrowAt('08:55')))).toBeLessThanOrEqual(15 * 60_000);
    expect(result.instruction).toContain('ALREADY on screen');
  });

  it('hands the model the minutes for each reminder, from the same sums', async () => {
    useFakeGoogle(40 * 60);
    const { result, actions } = await plan({ eventId: 'e1' });
    expect(result.reminders).toEqual([
      { label: 'prep', minutesBefore: 95 },
      { label: 'leave', minutesBefore: 65 },
    ]);
    expect(card(actions).reminders).toEqual(result.reminders);
  });

  it('defaults: 10 minutes to spare, 30 to get ready, with no profile at all', async () => {
    useFakeGoogle(40 * 60);
    const { result, actions } = await plan({ eventId: 'e1' }, { profile: undefined });
    expect(result.assumptions).toEqual({ marginMinutes: 10, prepMinutes: 30 });
    expect(step(card(actions), 'arrive').time).toBe('09:50');
  });

  it('parks for 10 by car and walks 5 on foot or by transit', async () => {
    useFakeGoogle(40 * 60);
    const byCar = await plan({ eventId: 'e1' }, { profile: profileSchema.parse({ bufferMinutes: 10, commute: 'car' }) });
    const unspecified = await plan({ eventId: 'e1' }, { profile: profileSchema.parse({ bufferMinutes: 10, commute: 'unspecified' }) });
    const bus = await plan({ eventId: 'e1' }, { profile: profileSchema.parse({ bufferMinutes: 10, commute: 'transit' }) });
    expect(step(card(byCar.actions), 'park').minutes).toBe(10);
    expect(step(card(unspecified.actions), 'park').minutes).toBe(10);
    expect(step(card(bus.actions), 'park').minutes).toBe(5);
    expect(card(bus.actions).mode).toBe('public transport');
    expect(routes().at(-1)!.body!.travelMode).toBe('TRANSIT');
  });

  it('says so when the time to leave has already gone', async () => {
    useFakeGoogle(40 * 60);
    const soon = new Date(NOW.getTime() + 20 * 60_000).toISOString();
    const { result, actions } = await plan(
      { eventId: 'e1' },
      { snapshot: snapshot([meeting({ startsAt: soon, endsAt: undefined })]) },
    );
    expect(result.ok).toBe(true);
    expect(result.alreadyPassed.leave).toBe(true);
    expect(result.instruction).toContain('ALREADY PASSED');
    // Nothing offered for a moment that is behind us.
    expect(result.reminders).toEqual([]);
    expect(card(actions).reminders).toEqual([]);
  });

  it('refuses a meeting that has already started', async () => {
    const past = new Date(NOW.getTime() - 60_000).toISOString();
    const { result, actions } = await plan({ eventId: 'e1' }, { snapshot: snapshot([meeting({ startsAt: past })]) });
    expect(result.ok).toBe(false);
    expect(actions).toHaveLength(0);
  });

  it('refuses an id that is not on the agenda', async () => {
    const { result, actions } = await plan({ eventId: 'nope' });
    expect(result.ok).toBe(false);
    expect(actions).toHaveLength(0);
  });
});

describe('without Google', () => {
  it('is a rough estimate: "at least", and no leave time given as reliable', async () => {
    const { result, actions } = await plan({ eventId: 'e1' });
    expect(result.ok).toBe(true);
    expect(result.reliable).toBe(false);
    expect(result.travelSource).toContain('estimate');
    expect(result.instruction).toContain('AT LEAST');
    expect(result.instruction).toContain('no later than');
    expect(result.instruction).toContain('never present them as a reliable time');
    const c = card(actions);
    expect(c.estimate).toBe(true);
    expect(c.source).toBe('estimate');
    // The straight-line minimum, not a figure from a route.
    const km = distanceKm(PHONE, { latitude: MENORA.lat, longitude: MENORA.lng });
    expect(step(c, 'travel').minutes).toBe(travelMinutes(km));
  });

  it('draws the card as a guess, not a plan', async () => {
    const { actions } = await plan({ eventId: 'e1' });
    const data = parsePrep(card(actions))!;
    const t = (k: string, v?: Record<string, string | number>) =>
      (en as Record<string, string>)[k]!.replace(/\{\{(\w+)\}\}/g, (_, n) => String(v?.[n]));
    const leave = prepRow(data.steps.find((s) => s.kind === 'leave')!, data, t);
    const drive = prepRow(data.steps.find((s) => s.kind === 'travel')!, data, t);
    expect(leave.label).toBe('Leave, at the latest');
    expect(drive.value).toMatch(/^At least \d+ min$/);
    expect(drive.note).toBe('(rough estimate)');
  });
});

describe('an event with no place', () => {
  it('asks where it is, and works nothing out', async () => {
    useFakeGoogle();
    const { result, actions } = await plan(
      { eventId: 'e1' },
      { snapshot: snapshot([meeting({ location: null, locationLat: null, locationLng: null })]) },
    );
    expect(result.ok).toBe(false);
    expect(result.needsLocation).toBe(true);
    expect(result.instruction).toContain('where the meeting is');
    expect(actions).toHaveLength(0);
    expect(routes()).toHaveLength(0);
  });

  it('plans with the place the user just said', async () => {
    useFakeGoogle();
    const { result, actions } = await plan(
      { eventId: 'e1', location: 'עזריאלי, תל אביב' },
      { snapshot: snapshot([meeting({ location: null, locationLat: null, locationLng: null })]) },
    );
    expect(result.ok).toBe(true);
    expect(card(actions).place).toBe('עזריאלי, תל אביב');
  });
});

describe('where the trip starts', () => {
  const withHome = () =>
    profileSchema.parse({ bufferMinutes: 10, prepTimeMinutes: 30, homeAddress: 'הרצל 10, חיפה' });

  it('a morning meeting starts from home when an address is saved', async () => {
    useFakeGoogle();
    const { result, actions } = await plan({ eventId: 'e1' }, { profile: withHome() });
    expect(result.from.kind).toBe('home');
    expect(result.instruction).toContain('from home');
    expect(card(actions).from).toEqual({ kind: 'home', label: 'home' });
    expect(originLat(routes().at(-1)!)).toBe(HOME.lat);
  });

  it('a morning meeting with no saved home starts from where the phone is', async () => {
    useFakeGoogle();
    const { result } = await plan({ eventId: 'e1' });
    expect(result.from.kind).toBe('here');
    expect(originLat(routes().at(-1)!)).toBe(PHONE.latitude);
  });

  it('an afternoon meeting does not start from home, whatever is saved', async () => {
    useFakeGoogle();
    const afternoon = snapshot([meeting({ startsAt: tomorrowAt('15:00'), endsAt: tomorrowAt('16:00') })]);
    const { result } = await plan({ eventId: 'e1' }, { profile: withHome(), snapshot: afternoon });
    expect(result.from.kind).toBe('here');
    expect(originLat(routes().at(-1)!)).toBe(PHONE.latitude);
  });

  it('with no phone position, starts from the meeting before it that day', async () => {
    useFakeGoogle();
    const earlier = meeting({
      id: 'e0',
      title: 'קפה בנתניה',
      startsAt: tomorrowAt('08:00'),
      endsAt: tomorrowAt('09:00'),
      location: 'נתניה',
      locationLat: EARLIER.lat,
      locationLng: EARLIER.lng,
    });
    const { result, actions } = await plan(
      { eventId: 'e1' },
      { location: undefined, snapshot: snapshot([earlier, meeting()]) },
    );
    expect(result.ok).toBe(true);
    expect(result.from.kind).toBe('previous');
    expect(result.instruction).toContain('קפה בנתניה');
    expect(card(actions).from).toEqual({ kind: 'previous', label: 'קפה בנתניה' });
    expect(originLat(routes().at(-1)!)).toBe(EARLIER.lat);
  });

  it('asks where from when there is nothing to go on', async () => {
    useFakeGoogle();
    const { result, actions } = await plan({ eventId: 'e1' }, { location: undefined });
    expect(result.ok).toBe(false);
    expect(result.needsOrigin).toBe(true);
    expect(actions).toHaveLength(0);
    expect(routes()).toHaveLength(0);
  });
});

describe('the tools the model is given', () => {
  it('offers plan_prep and set_event_reminders, but never the card itself', () => {
    const names = ACTION_TOOLS.map((t) => t.function.name);
    expect(names).toContain('plan_prep');
    expect(names).toContain('set_event_reminders');
    expect(names).not.toContain('present_prep');
  });

  it('is told never to work these times out itself', () => {
    const prompt = buildSystemPrompt(input());
    expect(prompt).toContain('call plan_prep');
    expect(prompt).toContain('NEVER estimate');
    expect(prompt).not.toContain('subtract both this prep time');
  });

  it('refuses reminders for an event that is not on the agenda, or named wrongly', () => {
    const args = (over: Record<string, unknown>) =>
      JSON.stringify({ id: 'e1', matchTitle: 'פגישה במנורה מבטחים', reminders: [{ minutesBefore: 95, label: 'prep' }], ...over });
    const snap = snapshot([meeting()]);
    expect(collectAction('set_event_reminders', args({}), snap, ZONE).action).not.toBeNull();
    expect(collectAction('set_event_reminders', args({ id: 'ghost' }), snap, ZONE).action).toBeNull();
    expect(collectAction('set_event_reminders', args({ matchTitle: 'משהו אחר' }), snap, ZONE).action).toBeNull();
    expect(
      collectAction('set_event_reminders', args({ reminders: [{ minutesBefore: 99999, label: 'prep' }] }), snap, ZONE).action,
    ).toBeNull();
    expect(
      collectAction('set_event_reminders', args({ reminders: [{ minutesBefore: 5, label: 'bogus' }] }), snap, ZONE).action,
    ).toBeNull();
  });

  it('sends the reminders to the device as a change, not as a card', async () => {
    const actions: VoiceAction[] = [];
    await executeToolCall(
      'set_event_reminders',
      JSON.stringify({ id: 'e1', matchTitle: 'פגישה במנורה מבטחים', reminders: [{ minutesBefore: 95, label: 'prep' }] }),
      input(),
      actions,
    );
    expect(actions.map((a) => a.tool)).toEqual(['set_event_reminders']);
  });
});

// ── The phone's side: pure helpers ──────────────────────────────────────────

const words = (dict: Record<string, string | undefined>) => (key: string, vars?: Record<string, string | number>) =>
  (dict[key] ?? (en as Record<string, string>)[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_, n) => String(vars?.[n]));
const tr = words({});
const trHe = words(he as Record<string, string>);
const clockOf = (iso: string, tag: string) =>
  new Intl.DateTimeFormat(tag, { hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso));

describe('the card on the phone', () => {
  it('reads what the server sent, in the order of the morning', async () => {
    useFakeGoogle(40 * 60);
    const { actions } = await plan({ eventId: 'e1' });
    const data = parsePrep(card(actions))!;
    expect(data.steps.map((s) => s.kind)).toEqual(['prep', 'leave', 'travel', 'park', 'arrive', 'meeting']);
    expect(data.eventId).toBe('e1');
    expect(data.reminders).toHaveLength(2);
    const en_ = (k: string, v?: Record<string, string | number>) =>
      (en as Record<string, string>)[k]!.replace(/\{\{(\w+)\}\}/g, (_, n) => String(v?.[n]));
    expect(prepSummary(data, en_)).toBe(
      'Get ready 08:25 · Leave 08:55 · Drive 45 min · Park & walk 10 min · Arrive 09:50 · Meeting 10:00',
    );
    expect(prepRow(data.steps[2]!, data, en_).note).toBe('(traffic forecast)');
  });

  it('draws nothing for a card with nothing in it', () => {
    expect(parsePrep({})).toBeNull();
    expect(parsePrep({ title: 'x', steps: [{ kind: 'prep' }] })).toBeNull();
    expect(parsePrep({ title: 'x', steps: [{ kind: 'nonsense', time: '07:00' }, { kind: 'leave', time: '08:00' }] })).toBeNull();
  });

  it('has a Hebrew and an English word for everything it can say', () => {
    const keys = Object.keys(en).filter((k) => k.startsWith('prep.'));
    expect(keys.length).toBeGreaterThan(20);
    for (const k of keys) expect((he as Record<string, string>)[k], k).toBeTruthy();
    for (const kind of ['home', 'here', 'previous', 'named']) expect(en).toHaveProperty(`prep.from.${kind}`);
  });
});

describe('extra reminders on an event', () => {
  const start = '2026-12-01T10:00:00.000Z';
  const long = Date.parse('2026-12-01T00:00:00.000Z');

  it('become moments before the start, earliest first, labelled', () => {
    const r = extraRemindersFrom(
      start,
      [
        { minutesBefore: 65, label: 'leave' },
        { minutesBefore: 95, label: 'prep' },
      ],
      long,
    );
    expect(r).toEqual([
      { at: '2026-12-01T08:25:00.000Z', label: 'prep' },
      { at: '2026-12-01T08:55:00.000Z', label: 'leave' },
    ]);
  });

  it('leave out a moment that has already gone, and anything malformed', () => {
    const now = Date.parse('2026-12-01T08:40:00.000Z');
    const r = extraRemindersFrom(
      start,
      [{ minutesBefore: 95, label: 'prep' }, { minutesBefore: 65, label: 'leave' }, { minutesBefore: -5, label: 'leave' }, { label: 'leave' }, null],
      now,
    );
    expect(r).toEqual([{ at: '2026-12-01T08:55:00.000Z', label: 'leave' }]);
    expect(readExtraReminders([{ at: 'nonsense', label: 'prep' }, { at: start, label: 'weird' }, 7])).toEqual([]);
  });

  it('move with the event, each staying as far from the start as it was', () => {
    const extras = [{ at: '2026-12-01T08:25:00.000Z', label: 'prep' as const }];
    const moved = shiftExtraReminders(extras, 2 * 60 * 60_000);
    expect(moved).toEqual([{ at: '2026-12-01T10:25:00.000Z', label: 'prep' }]);
    expect(shiftExtraReminders(extras, 0)).toBe(extras);
    expect(shiftExtraReminders(undefined, 5)).toBeUndefined();
    expect(shiftExtraReminders(extras, Number.NaN)).toBe(extras);
  });
});

describe('the approval card for reminders', () => {
  const startsAt = '2026-12-01T08:00:00.000Z';
  const action = {
    tool: 'set_event_reminders',
    arguments: {
      id: 'e1',
      matchTitle: 'Meeting at Azrieli',
      reminders: [
        { minutesBefore: 30, label: 'leave' },
        { minutesBefore: 80, label: 'prep' },
      ],
    },
  };

  it('is held like any other change', () => {
    expect(WRITE_TOOLS.has('set_event_reminders')).toBe(true);
    expect(WRITE_TOOLS.has('present_prep')).toBe(false);
    expect(WRITE_TOOLS.has('plan_prep')).toBe(false);
  });

  it('says which meeting and at what times, from the event itself', () => {
    const item = describeChange(action, 'k', tr, 'en', { e1: { title: 'Meeting at Azrieli', startsAt } })!;
    expect(item.verb).toBe('Reminders');
    expect(item.title).toBe('Meeting at Azrieli');
    expect(item.section).toBe('calendar');
    expect(item.detail).toBe(`${clockOf('2026-12-01T06:40:00.000Z', 'en')} get ready, ${clockOf('2026-12-01T07:30:00.000Z', 'en')} leave`);
  });

  it('is worded in Hebrew for a Hebrew phone', () => {
    const item = describeChange(action, 'k', trHe, 'he-IL', { e1: { title: 'פגישה בעזריאלי', startsAt } })!;
    expect(item.verb).toBe('תזכורות');
    expect(item.detail).toContain('התארגנות');
    expect(item.detail).toContain('יציאה');
  });

  it('falls back to minutes when the event cannot be found, and says when it clears them', () => {
    expect(describeReminderSet(null, action.arguments.reminders, tr, 'en')).toBe('80 min before get ready, 30 min before leave');
    expect(describeReminderSet(startsAt, [], tr, 'en')).toBe('No extra reminders');
  });
});
