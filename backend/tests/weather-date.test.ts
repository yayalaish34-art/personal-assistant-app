/**
 * weather-date.test.ts — QA finding 26: planning Tuesday, the assistant said
 * "rain in the next few hours". check_weather now takes the day, the hour, a
 * place or an agenda event, and a day that is not today never gets the
 * "next few hours" treatment.
 *
 * The forecast HTTP call and the geocoder are faked; nothing here touches the
 * network or the database.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { __setGoogleForTest } from '../src/modules/maps/google.js';
import { __resetBudgetForTest } from '../src/modules/maps/budget.js';
import { __clearTravelCachesForTest } from '../src/modules/voice/travel.js';
import { executeToolCall, type VoiceTurnInput } from '../src/modules/voice/agent.js';

// Saturday 2026-11-28, 17:22 in Jerusalem (UTC+2).
const NOW = new Date('2026-11-28T15:22:00.000Z');
const GANEI_TIKVA = { latitude: 32.0597, longitude: 34.8731, city: 'Ganei Tikva' };
const HAIFA = { lat: 32.794, lng: 34.9896 };
const EILAT = { lat: 29.5577, lng: 34.9519 };

let forecastUrls: string[] = [];

/** A forecast shaped like Open-Meteo's: 24 hours per day, rain likely all day. */
function forecastBody(url: URL) {
  const startDate = url.searchParams.get('start_date');
  const dates: string[] = [];
  if (startDate) dates.push(startDate);
  else {
    const n = Number(url.searchParams.get('forecast_days') ?? 1);
    for (let i = 0; i < n; i++) dates.push(new Date(Date.UTC(2026, 10, 28 + i)).toISOString().slice(0, 10));
  }
  const time: string[] = [];
  for (const d of dates) for (let h = 0; h < 24; h++) time.push(`${d}T${String(h).padStart(2, '0')}:00`);
  return {
    ...(startDate
      ? {}
      : { current: { temperature_2m: 17.4, precipitation: 0.2, weather_code: 61, wind_speed_10m: 12 } }),
    hourly: {
      time,
      temperature_2m: time.map((t) => Number(t.slice(11, 13))),
      precipitation_probability: time.map(() => 80),
      weather_code: time.map(() => 61),
    },
    daily: {
      time: dates,
      weather_code: dates.map(() => 61),
      temperature_2m_max: dates.map(() => 19),
      temperature_2m_min: dates.map(() => 11),
      precipitation_sum: dates.map(() => 6),
      precipitation_probability_max: dates.map(() => 80),
    },
  };
}

beforeEach(() => {
  forecastUrls = [];
  __resetBudgetForTest();
  __clearTravelCachesForTest();
  vi.stubGlobal('fetch', async (u: string | URL) => {
    const url = new URL(String(u));
    if (url.hostname === 'api.open-meteo.com') {
      forecastUrls.push(url.toString());
      return new Response(JSON.stringify(forecastBody(url)), { status: 200 });
    }
    // Every other geocoder: nothing found.
    return new Response(JSON.stringify({ results: [] }), { status: 200 });
  });
  __setGoogleForTest({
    key: 'test-key',
    fetch: async (url) => {
      const address = new URL(url).searchParams.get('address') ?? '';
      const known: Record<string, { lat: number; lng: number }> = {
        Haifa: HAIFA,
        חיפה: HAIFA,
        אילת: EILAT,
      };
      const hit = known[address];
      return new Response(
        JSON.stringify(
          hit
            ? {
                status: 'OK',
                results: [{ place_id: 'p', formatted_address: address, geometry: { location: hit } }],
              }
            : { status: 'ZERO_RESULTS', results: [] },
        ),
        { status: 200 },
      );
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  __setGoogleForTest(null);
});

function turn(overrides: Partial<VoiceTurnInput> = {}, events: unknown[] = []): VoiceTurnInput {
  return {
    text: '',
    language: 'en',
    timezone: 'Asia/Jerusalem',
    now: NOW,
    history: [],
    location: GANEI_TIKVA,
    snapshot: { tasks: [], events, shopping: [], money: [], debts: [], budgets: {} },
    ...overrides,
  } as unknown as VoiceTurnInput;
}

interface WeatherResult {
  ok: boolean;
  error?: string;
  instruction?: string;
  date?: string;
  dayLabel?: string;
  place?: string;
  atHour?: string;
  aroundHour?: { hour: string; tempC: number; rainPct: number }[];
  now?: unknown;
  next12h?: unknown;
  rainWindow?: { instruction: string };
  days?: { date: string; high: number; low: number }[];
}

async function weather(args: Record<string, unknown>, input = turn()): Promise<WeatherResult> {
  const r = await executeToolCall('check_weather', JSON.stringify(args), input, []);
  return JSON.parse(r.content) as WeatherResult;
}

describe('check_weather for a day that is not today', () => {
  it('tomorrow at 14:00: that day only, the hours around 14, no rainWindow, names the day', async () => {
    const r = await weather({ date: '2026-11-29', hour: 14 });

    expect(r.ok).toBe(true);
    expect(forecastUrls).toHaveLength(1);
    expect(forecastUrls[0]).toContain('start_date=2026-11-29');
    expect(forecastUrls[0]).toContain('end_date=2026-11-29');
    expect(forecastUrls[0]).not.toContain('current=');

    expect(r.rainWindow).toBeUndefined();
    expect(r.next12h).toBeUndefined();
    expect(r.now).toBeUndefined();

    // Two hours before to three after.
    expect(r.atHour).toBe('14:00');
    expect(r.aroundHour?.map((h) => h.hour)).toEqual([
      '12:00', '13:00', '14:00', '15:00', '16:00', '17:00',
    ]);
    expect(r.aroundHour?.find((h) => h.hour === '14:00')?.tempC).toBe(14);
    expect(r.days).toEqual([expect.objectContaining({ date: '2026-11-29', high: 19, low: 11 })]);

    expect(r.dayLabel).toMatch(/tomorrow.*Sunday/);
    expect(r.instruction).toContain('tomorrow (Sunday 2026-11-29)');
    expect(r.instruction).toContain('NOT for right now');
    expect(r.instruction).not.toContain('Rain is likely in the next few hours');
  });

  it('without an hour there is a daily summary and no hourly list', async () => {
    const r = await weather({ date: '2026-12-01' });
    expect(r.ok).toBe(true);
    expect(r.aroundHour).toBeUndefined();
    expect(r.atHour).toBeUndefined();
    expect(r.days).toHaveLength(1);
    expect(r.instruction).toContain('Tuesday 2026-12-01');
  });

  it('place: the name is geocoded, the forecast is for there, and the instruction names day and place', async () => {
    const r = await weather({ date: '2026-12-01', hour: 10, place: 'Haifa' });

    expect(r.ok).toBe(true);
    expect(forecastUrls[0]).toContain('latitude=32.7940');
    expect(forecastUrls[0]).toContain('longitude=34.9896');
    expect(r.place).toBe('Haifa');
    expect(r.instruction).toContain('Tuesday 2026-12-01 in Haifa');
    expect(r.instruction).toContain('location "Haifa"');
    expect(r.rainWindow).toBeUndefined();
  });

  it('an English place name in a Hebrew conversation is refused before any lookup', async () => {
    const r = await weather({ date: '2026-12-01', place: 'Haifa' }, turn({ language: 'he' }));
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/English letters/);
    expect(forecastUrls).toHaveLength(0);

    const ok = await weather({ date: '2026-12-01', place: 'חיפה' }, turn({ language: 'he' }));
    expect(ok.ok).toBe(true);
    expect(forecastUrls[0]).toContain('latitude=32.7940');
  });

  it('a place the map does not know is an error, never the phone location in disguise', async () => {
    const r = await weather({ date: '2026-12-01', place: 'Nowhereville' });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/could not find/);
    expect(forecastUrls).toHaveLength(0);
  });

  it('eventId: uses the event coordinates, its day and its start hour, over every other argument', async () => {
    const events = [
      {
        id: 'ev-haifa',
        title: 'Client meeting',
        location: 'Haifa port',
        locationLat: HAIFA.lat,
        locationLng: HAIFA.lng,
        // 08:00Z = 10:00 in Jerusalem, on Tuesday 2026-12-01.
        startsAt: '2026-12-01T08:00:00.000Z',
        endsAt: '2026-12-01T09:00:00.000Z',
      },
    ];
    const r = await weather(
      { eventId: 'ev-haifa', date: '2026-12-05', hour: 3, place: 'אילת' },
      turn({}, events),
    );

    expect(r.ok).toBe(true);
    expect(forecastUrls[0]).toContain('latitude=32.7940');
    expect(forecastUrls[0]).toContain('start_date=2026-12-01');
    expect(r.date).toBe('2026-12-01');
    expect(r.atHour).toBe('10:00');
    expect(r.aroundHour?.map((h) => h.hour)).toEqual([
      '08:00', '09:00', '10:00', '11:00', '12:00', '13:00',
    ]);
    expect(r.instruction).toContain('Tuesday 2026-12-01 in Haifa port');
    expect(r.rainWindow).toBeUndefined();
  });

  it('eventId with only place text geocodes the text; an unknown id is refused', async () => {
    const events = [
      { id: 'ev-text', title: 'Lunch', location: 'Haifa', startsAt: '2026-12-02T10:00:00.000Z' },
    ];
    const viaText = await weather({ eventId: 'ev-text' }, turn({}, events));
    expect(viaText.ok).toBe(true);
    expect(forecastUrls[0]).toContain('latitude=32.7940');
    expect(viaText.atHour).toBe('12:00');

    const unknown = await weather({ eventId: 'nope', date: '2026-12-02' }, turn({}, events));
    expect(unknown.ok).toBe(false);
    expect(unknown.error).toMatch(/No agenda event/);
    expect(forecastUrls).toHaveLength(1);
  });

  it('beyond the forecast horizon: ok:false, say it is not available that far ahead, no fetch', async () => {
    const r = await weather({ date: '2026-12-20', place: 'Haifa' });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/beyond/);
    expect(r.instruction).toContain('not available that far ahead');
    expect(r.instruction).toContain('in Haifa');
    expect(forecastUrls).toHaveLength(0);
  });

  it('a day that has passed is refused', async () => {
    const r = await weather({ date: '2026-11-20' });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/past/);
    expect(forecastUrls).toHaveLength(0);
  });

  it('a future day with neither a place nor GPS asks for a location', async () => {
    const r = await weather({ date: '2026-12-01' }, turn({ location: undefined }));
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/location/i);
  });
});

describe('check_weather with no date, place or event', () => {
  it('behaves as before: current reading, next 12 hours, rainWindow, the phone location', async () => {
    const r = await weather({});

    expect(r.ok).toBe(true);
    expect(forecastUrls[0]).toContain('latitude=32.0597');
    expect(forecastUrls[0]).toContain('current=');
    expect(forecastUrls[0]).toContain('forecast_days=2');
    expect(forecastUrls[0]).not.toContain('start_date');

    expect(r.now).toBeTruthy();
    expect(r.next12h).toBeTruthy();
    expect(r.rainWindow?.instruction).toContain('Rain is likely in the next few hours');
    expect(r.days).toHaveLength(2);
    expect(r.place).toBeUndefined();
    expect(r.atHour).toBeUndefined();
    expect(r.instruction).toMatch(/^Use present_weather/);
  });

  it('today passed explicitly with a place keeps the live reading and names the place', async () => {
    const r = await weather({ date: '2026-11-28', place: 'Haifa' });
    expect(r.ok).toBe(true);
    expect(forecastUrls[0]).toContain('latitude=32.7940');
    expect(forecastUrls[0]).toContain('current=');
    expect(r.place).toBe('Haifa');
    expect(r.instruction).toContain('in Haifa');
  });
});
