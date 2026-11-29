import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { __setGoogleForTest } from '../src/modules/maps/google.js';
import { __resetBudgetForTest } from '../src/modules/maps/budget.js';
import { __setPlaceStoreForTest } from '../src/modules/maps/place-store.js';
import { __clearTravelCachesForTest } from '../src/modules/voice/travel.js';
import {
  executeToolCall,
  profileSchema,
  type Snapshot,
  type VoiceAction,
  type VoiceTurnInput,
} from '../src/modules/voice/agent.js';

// "How long to Menora Mivtachim tomorrow at 8, with traffic?" used to be
// answered with the road as it is right now, from where the phone is, because
// the tool had no time and no starting point. These pin down that a trip later
// than now gets Google's forecast for its own hour, that "be there by" comes
// back as a time to leave, and that "from home" starts at home.

interface Sent {
  url: string;
  body: Record<string, unknown> | null;
}
let sent: Sent[] = [];

const HOME = { lat: 32.0, lng: 34.9 };

function useFakeGoogle(routeSeconds = 30 * 60): void {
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

const ZONE = 'Asia/Jerusalem';
const NOW = new Date();
/** Tomorrow at 08:00 Jerusalem time, as the model would pass it. */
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

function snapshot(): Snapshot {
  return {
    tasks: [],
    events: [
      {
        id: 'e1',
        title: 'פגישה במנורה מבטחים',
        startsAt: tomorrowAt('10:00'),
        endsAt: tomorrowAt('11:00'),
        location: 'מגדל מנורה מבטחים, רמת גן',
        locationLat: 32.083,
        locationLng: 34.803,
      },
    ],
    shopping: [],
    money: [],
    debts: [],
    budgets: {},
    currency: 'ILS',
  } as Snapshot;
}

const input = (over: Partial<VoiceTurnInput> = {}): VoiceTurnInput => ({
  text: '',
  language: 'he',
  timezone: ZONE,
  now: NOW,
  history: [],
  snapshot: snapshot(),
  location: { latitude: 32.794, longitude: 35.06 },
  ...over,
});

async function travel(args: Record<string, unknown>, over: Partial<VoiceTurnInput> = {}) {
  const actions: VoiceAction[] = [];
  const { content } = await executeToolCall('check_travel', JSON.stringify(args), input(over), actions);
  return JSON.parse(content);
}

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

describe('a trip later than now', () => {
  it('asks Google for the traffic at that hour, not now', async () => {
    useFakeGoogle();
    const r = await travel({ destination: 'פגישה במנורה מבטחים', departAt: tomorrowAt('08:00') });
    expect(r.ok).toBe(true);
    const req = routes()[0]!.body!;
    expect(req.routingPreference).toBe('TRAFFIC_AWARE');
    expect(Date.parse(String(req.departureTime))).toBe(Date.parse(tomorrowAt('08:00')));
    expect(r.departAt).toBeTruthy();
    expect(r.withTraffic).toBe(true);
    expect(r.instruction).toContain('forecast');
  });

  it('does not answer tomorrow from today\'s cached route, or the other way round', async () => {
    useFakeGoogle();
    await travel({ destination: 'פגישה במנורה מבטחים' });
    await travel({ destination: 'פגישה במנורה מבטחים', departAt: tomorrowAt('08:00') });
    expect(routes()).toHaveLength(2);
  });

  it('answers "be there by 10" with a time to leave', async () => {
    useFakeGoogle(40 * 60);
    const r = await travel({ destination: 'פגישה במנורה מבטחים', arriveBy: tomorrowAt('10:00') });
    expect(r.ok).toBe(true);
    // 40 minutes of road + the fixed door-to-door 5.
    expect(r.estimatedMinutes).toBe(45);
    expect(r.leaveBy).toBeTruthy();
    expect(r.alreadyLate).toBe(false);
    expect(Date.parse(String(routes()[0]!.body!.departureTime))).toBeLessThan(Date.parse(tomorrowAt('10:00')));
    expect(r.instruction).toContain('leave by');
  });

  it('gives no time to leave from a straight-line guess when Google has no answer', async () => {
    const r = await travel({ destination: 'פגישה במנורה מבטחים', arriveBy: tomorrowAt('10:00') });
    expect(r.ok).toBe(true);
    expect(r.withTraffic).toBe(false);
    expect(r.leaveBy).toBeUndefined();
    expect(r.instruction).toContain('Do NOT give a time to leave');
  });
});

describe('where the trip starts', () => {
  const profile = (over: Record<string, unknown> = {}) => profileSchema.parse(over);

  it('asks for the home address when none is saved', async () => {
    useFakeGoogle();
    const r = await travel({ destination: 'פגישה במנורה מבטחים', origin: 'הבית' }, { profile: profile() });
    expect(r.ok).toBe(false);
    expect(r.needsOrigin).toBe(true);
    expect(routes()).toHaveLength(0);
  });

  it('starts "from home" at the saved home address', async () => {
    useFakeGoogle();
    const r = await travel(
      { destination: 'פגישה במנורה מבטחים', origin: 'מהבית' },
      { profile: profile({ homeAddress: 'הרצל 10, חיפה' }) },
    );
    expect(r.ok).toBe(true);
    expect(r.from).toBe('home');
    const origin = (routes()[0]!.body!.origin as { location: { latLng: { latitude: number } } }).location.latLng;
    expect(origin.latitude).toBe(HOME.lat);
  });

  it('works with no GPS when a starting point is named', async () => {
    useFakeGoogle();
    const r = await travel(
      { destination: 'פגישה במנורה מבטחים', origin: 'הבית' },
      { location: undefined, profile: profile({ homeAddress: 'הרצל 10, חיפה' }) },
    );
    expect(r.ok).toBe(true);
  });
});

describe('a way of going named in the request', () => {
  it.each([
    ['car', 'DRIVE', true],
    ['motorbike', 'TWO_WHEELER', true],
    ['transit', 'TRANSIT', false],
    ['bicycle', 'BICYCLE', false],
    ['walk', 'WALK', false],
  ] as const)('%s is asked as %s, with traffic only on the road', async (mode, google, traffic) => {
    useFakeGoogle();
    const r = await travel({ destination: 'פגישה במנורה מבטחים', mode, departAt: tomorrowAt('08:00') });
    expect(r.ok).toBe(true);
    const req = routes()[0]!.body!;
    expect(req.travelMode).toBe(google);
    expect(req.routingPreference === 'TRAFFIC_AWARE').toBe(traffic);
    expect(r.withTraffic).toBe(traffic);
  });

  it('wins over how they usually go', async () => {
    useFakeGoogle();
    await travel(
      { destination: 'פגישה במנורה מבטחים', mode: 'bicycle' },
      { profile: profileSchema.parse({ commute: 'transit' }) },
    );
    expect(routes()[0]!.body!.travelMode).toBe('BICYCLE');
  });

  it('without Google, a walk is not timed at a car\'s pace', async () => {
    const byCar = await travel({ destination: 'פגישה במנורה מבטחים', mode: 'car' });
    const onFoot = await travel({ destination: 'פגישה במנורה מבטחים', mode: 'walk' });
    expect(onFoot.estimatedMinutes).toBeGreaterThan(byCar.estimatedMinutes * 3);
  });
});

describe('how they get around', () => {
  it('asks for public transport when that is how they commute, with no traffic setting', async () => {
    useFakeGoogle();
    const r = await travel(
      { destination: 'פגישה במנורה מבטחים', departAt: tomorrowAt('08:00') },
      { profile: profileSchema.parse({ commute: 'transit' }) },
    );
    expect(r.ok).toBe(true);
    expect(r.mode).toBe('public transport');
    const req = routes()[0]!.body!;
    expect(req.travelMode).toBe('TRANSIT');
    expect(req.routingPreference).toBeUndefined();
    expect(req.departureTime).toBeTruthy();
  });
});
