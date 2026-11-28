/**
 * far-place.test.ts — a misheard place name the map puts half a world away.
 *
 * From the production logs (build 21): the user in Ganei Tikva said "קניון
 * קריית אונו". She passed it on as "Crea Tono", the map found that in Japan,
 * and check_travel answered 9,057 km / 6,401 minutes while find_nearby read out
 * Japanese shops at "a 2-minute walk". A place that far is now asked about.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { __setGoogleForTest } from '../src/modules/maps/google.js';
import { __resetBudgetForTest } from '../src/modules/maps/budget.js';
import { __clearTravelCachesForTest } from '../src/modules/voice/travel.js';
import { distanceKm } from '../src/modules/voice/travel-geo.js';
import { __setPlaceStoreForTest } from '../src/modules/maps/place-store.js';
import { __setPlacesForTest, type IndexedPlace } from '../src/modules/voice/places-index.js';
import { executeToolCall, type VoiceTurnInput } from '../src/modules/voice/agent.js';

const GANEI_TIKVA = { latitude: 32.0597, longitude: 34.8731 };
const KNOWN: Record<string, { lat: number; lng: number; address: string }> = {
  // Tono, Iwate — where the map put the misheard name, in either spelling.
  'Crea Tono': { lat: 39.3275, lng: 141.5338, address: 'Tono, Iwate, Japan' },
  'קריא טונו': { lat: 39.3275, lng: 141.5338, address: 'Tono, Iwate, Japan' },
  'קרית אונו': { lat: 32.0636, lng: 34.8553, address: 'קרית אונו, ישראל' },
  'אילת': { lat: 29.5577, lng: 34.9519, address: 'אילת, ישראל' },
};
const PLACES: IndexedPlace[] = [
  { n: 'Kikuko Store', lat: 39.3280, lon: 141.5340, t: 'shop=gift' },
  { n: 'קניון קריית אונו', lat: 32.0627, lon: 34.8562, t: 'shop=mall' },
];

beforeEach(() => {
  __resetBudgetForTest();
  __clearTravelCachesForTest();
  __setPlaceStoreForTest(null);
  __setPlacesForTest(PLACES);
  // Open-Meteo and Nominatim are not under test here: they find nothing.
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ results: [] }), { status: 200 }));
  __setGoogleForTest({
    key: 'test-key',
    fetch: async (url, init) => {
      if (url.includes('routes.googleapis')) {
        const req = JSON.parse(String(init?.body ?? '{}'));
        const km = distanceKm(req.origin.location.latLng, req.destination.location.latLng) * 1.3;
        return new Response(
          JSON.stringify({ routes: [{ duration: `${Math.round(km * 60)}s`, distanceMeters: Math.round(km * 1000) }] }),
          { status: 200 },
        );
      }
      if (!url.includes('/geocode/')) {
        const req = JSON.parse(String(init?.body ?? '{}'));
        const c = req.locationRestriction.circle;
        const within = PLACES.filter(
          (p) => distanceKm(c.center, { latitude: p.lat, longitude: p.lon }) * 1000 <= c.radius,
        ).map((p, i) => ({ id: `g${i}`, displayName: { text: p.n }, location: { latitude: p.lat, longitude: p.lon } }));
        return new Response(JSON.stringify({ places: within }), { status: 200 });
      }
      const address = new URL(url).searchParams.get('address') ?? '';
      const hit = KNOWN[address];
      const body = hit
        ? {
            status: 'OK',
            results: [{ place_id: 'p1', formatted_address: hit.address, geometry: { location: { lat: hit.lat, lng: hit.lng } } }],
          }
        : { status: 'ZERO_RESULTS', results: [] };
      return new Response(JSON.stringify(body), { status: 200 });
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  __setGoogleForTest(null);
  __setPlacesForTest(null);
});

const input = (language = 'he', events: unknown[] = []) =>
  ({
    now: new Date('2026-11-28T15:22:00.000Z'),
    timezone: 'Asia/Jerusalem',
    language,
    location: { ...GANEI_TIKVA, city: 'גני תקווה' },
    snapshot: { tasks: [], events, shopping: [], money: [], debts: [], budgets: {} },
  }) as unknown as VoiceTurnInput;

async function call(name: string, args: Record<string, unknown>, i = input()) {
  const r = await executeToolCall(name, JSON.stringify(args), i, []);
  return JSON.parse(r.content) as {
    ok: boolean;
    needsConfirmation?: boolean;
    error?: string;
    instruction?: string;
    distanceKm?: number;
    places?: { name: string }[];
  };
}

describe('a place the map puts half a world away', () => {
  it('check_travel gives no time for it and asks the user to say it again', async () => {
    const r = await call('check_travel', { destination: 'קריא טונו' });
    expect(r.ok).toBe(false);
    expect(r.needsConfirmation).toBe(true);
    expect(r.error).toMatch(/9,\d{3} km/);
    expect(r.distanceKm).toBeUndefined();
    expect(r.instruction).toContain('confirmedFar');
  });

  it('find_nearby reads out no places there', async () => {
    const r = await call('find_nearby', { category: 'shopping', near: 'קריא טונו' });
    expect(r.ok).toBe(false);
    expect(r.places).toBeUndefined();
    expect(r.error).toContain('misheard');
  });

  it('goes ahead once the user confirmed they mean that place', async () => {
    const r = await call('check_travel', { destination: 'קריא טונו', confirmedFar: true });
    expect(r).toMatchObject({ ok: true });
    expect(r.distanceKm).toBeGreaterThan(9000);
  });

  it('answers the right town as before', async () => {
    const r = await call('check_travel', { destination: 'קרית אונו' });
    expect(r.ok).toBe(true);
    expect(r.distanceKm).toBe(2);
  });

  it('still finds the mall near it', async () => {
    const r = await call('find_nearby', { category: 'mall', near: 'קרית אונו' });
    expect(r.ok).toBe(true);
    expect(r.places!.map((p) => p.name)).toContain('קניון קריית אונו');
  });

  it('does not stop a long trip inside Israel', async () => {
    const r = await call('check_travel', { destination: 'אילת' });
    expect(r.ok).toBe(true);
    expect(r.distanceKm).toBeGreaterThan(250);
  });
});

describe('a place name in English letters in a Hebrew conversation', () => {
  it('check_travel sends it back to be written in Hebrew, without looking it up', async () => {
    const r = await call('check_travel', { destination: 'Crea Tono' });
    expect(r.ok).toBe(false);
    expect(r.distanceKm).toBeUndefined();
    expect(r.error).toContain('English letters');
    expect(r.instruction).toContain('קריית אונו');
  });

  it('find_nearby too — a product name is no place to search around', async () => {
    const r = await call('find_nearby', { category: 'mall', near: 'Canon CR-N300' });
    expect(r.ok).toBe(false);
    expect(r.places).toBeUndefined();
    expect(r.instruction).toMatch(/never a product/);
  });

  it('lets a name with Hebrew in it through', async () => {
    const r = await call('find_nearby', { category: 'mall', near: 'קרית אונו' });
    expect(r.ok).toBe(true);
  });

  it('lets a calendar entry the user wrote in English through', async () => {
    const events = [
      { id: 'e1', title: 'Dentist', startsAt: '2026-11-29T08:00:00.000Z', location: 'קרית אונו' },
    ];
    const r = await call('check_travel', { destination: 'Dentist' }, input('he', events));
    expect(r.ok).toBe(true);
    expect(r.distanceKm).toBe(2);
  });

  it('leaves an English conversation alone', async () => {
    const r = await call('check_travel', { destination: 'Crea Tono' }, input('en'));
    expect(r.error ?? '').not.toContain('English letters');
  });
});

describe('the place arguments ask for the words as the user said them', () => {
  it('both tools carry the rule and the confirmation flag', async () => {
    const { ACTION_TOOLS } = await import('../src/modules/voice/agent.js');
    const tools = ACTION_TOOLS as unknown as {
      function: { name: string; parameters: { properties: Record<string, { description?: string }> } };
    }[];
    for (const [tool, arg] of [['find_nearby', 'near'], ['check_travel', 'destination']] as const) {
      const props = tools.find((t) => t.function.name === tool)!.function.parameters.properties;
      expect(props[arg]!.description).toContain('Crea Tono');
      expect(props[arg]!.description).toContain('Canon CR-N300');
      expect(props.confirmedFar).toBeDefined();
    }
  });
});
