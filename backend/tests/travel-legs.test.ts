/**
 * travel-legs.test.ts — a journey that fits is still worth saying.
 *
 * The travel check only ever spoke up to refuse. A meeting in Haifa booked
 * after one at Azrieli went through in silence, and the person had to work
 * out the drive themselves. A booking that goes ahead now carries the drive
 * in and out of it, with the minutes to spare, and says whether the drive
 * time is Google's or the straight-line estimate.
 *
 * Under vitest Google is never reached, so the defaults give the estimate;
 * a fake `drive` stands in for a real route.
 */
import { describe, it, expect } from 'vitest';

import { findTravelLegs } from '../src/modules/voice/travel.js';
import { reviewSchedule, type KnownEvent } from '../src/modules/voice/schedule.js';
import {
  executeToolCall,
  type Snapshot,
  type VoiceAction,
  type VoiceTurnInput,
} from '../src/modules/voice/agent.js';

const ZONE = 'Asia/Jerusalem'; // UTC+2 in November
const NOW = Date.parse('2026-11-24T06:00:00.000Z'); // 08:00 local

const local = (hhmm: string, day = 24) => {
  const [h, m] = hhmm.split(':').map(Number);
  return new Date(Date.UTC(2026, 10, day, h! - 2, m!)).toISOString();
};

const AZRIELI = { location: 'עזריאלי תל אביב', locationLat: 32.074, locationLng: 34.792 };
const HAIFA = { location: 'חיפה', locationLat: 32.794, locationLng: 34.989 };
const JERUSALEM = { location: 'ירושלים', locationLat: 31.778, locationLng: 35.235 };

const noGeo = async () => null;
const noRoute = async () => null;

const azrieli: KnownEvent = { id: 'e1', title: 'פגישה בעזריאלי', startsAt: local('09:00'), endsAt: local('10:00'), ...AZRIELI };
const jerusalem: KnownEvent = { id: 'e2', title: 'ארוחת ערב', startsAt: local('19:00'), endsAt: local('20:00'), ...JERUSALEM };
const investor = { title: 'משקיע בחיפה', startsAt: local('12:00'), endsAt: local('13:00'), ...HAIFA };

describe('findTravelLegs', () => {
  it('returns the leg in and the leg out, with minutes and basis', async () => {
    const legs = await findTravelLegs(investor, [azrieli, jerusalem], ZONE, noGeo, noRoute);
    expect(legs).toHaveLength(2);
    expect(legs[0]).toMatchObject({ fromPlace: 'עזריאלי תל אביב', toPlace: 'חיפה', availableMinutes: 120, basis: 'floor' });
    expect(legs[1]).toMatchObject({ fromPlace: 'חיפה', toPlace: 'ירושלים', availableMinutes: 360, basis: 'floor' });
    for (const l of legs) expect(l.neededMinutes).toBeGreaterThan(0);
  });

  it('marks a real driving time as a route', async () => {
    const legs = await findTravelLegs(investor, [azrieli], ZONE, noGeo, async () => 80);
    expect(legs).toEqual([expect.objectContaining({ neededMinutes: 80, availableMinutes: 120, basis: 'route' })]);
  });

  it('asks for at most one route per side', async () => {
    let calls = 0;
    const others: KnownEvent[] = [
      { id: 'a', title: 'מוקדם', startsAt: local('07:00'), endsAt: local('08:00'), ...JERUSALEM },
      azrieli,
      jerusalem,
      { id: 'b', title: 'מאוחר', startsAt: local('21:00'), endsAt: local('22:00'), ...AZRIELI },
    ];
    const legs = await findTravelLegs(investor, others, ZONE, noGeo, async () => (calls++, 70));
    expect(calls).toBe(2);
    expect(legs.map((l) => l.fromTitle)).toEqual(['פגישה בעזריאלי', 'משקיע בחיפה']);
  });

  it('says nothing about the same place', async () => {
    const legs = await findTravelLegs({ ...investor, ...AZRIELI }, [azrieli], ZONE, noGeo, noRoute);
    expect(legs).toEqual([]);
  });

  it('ignores events on another day', async () => {
    const tomorrow = { ...jerusalem, startsAt: local('09:00', 25), endsAt: local('10:00', 25) };
    expect(await findTravelLegs(investor, [tomorrow], ZONE, noGeo, noRoute)).toEqual([]);
  });

  it('needs a place on both ends', async () => {
    const { location: _l, locationLat: _a, locationLng: _b, ...bare } = investor;
    expect(await findTravelLegs(bare, [azrieli], ZONE, noGeo, noRoute)).toEqual([]);
    const call = { id: 'z', title: 'זום', startsAt: local('10:00'), endsAt: local('10:30') };
    expect(await findTravelLegs(investor, [call], ZONE, noGeo, noRoute)).toEqual([]);
  });
});

describe('reviewSchedule', () => {
  it('carries the legs on a booking that goes ahead', async () => {
    const v = await reviewSchedule(investor, [azrieli], ZONE, undefined, NOW);
    if (!v.ok) throw new Error(`expected ok, got ${JSON.stringify(v)}`);
    expect(v.legs).toEqual([expect.objectContaining({ fromPlace: 'עזריאלי תל אביב', toPlace: 'חיפה', basis: 'floor' })]);
  });

  it('is a bare ok when nothing has a place', async () => {
    const v = await reviewSchedule(
      { title: 'שיחה', startsAt: local('12:00'), endsAt: local('13:00') },
      [{ id: 'z', title: 'זום', startsAt: local('09:00'), endsAt: local('10:00') }],
      ZONE,
      undefined,
      NOW,
    );
    expect(v).toEqual({ ok: true });
  });

  it('still refuses an impossible leg, as before', async () => {
    const v = await reviewSchedule(
      { ...investor, startsAt: local('10:15'), endsAt: local('11:15') },
      [{ ...azrieli, ...JERUSALEM }],
      ZONE,
      undefined,
      NOW,
    );
    if (v.ok || v.reason !== 'travel') throw new Error(`expected travel, got ${JSON.stringify(v)}`);
    expect(v.travel).toMatchObject({ fromPlace: 'ירושלים', toPlace: 'חיפה', availableMinutes: 15 });
  });
});

describe('what the model is told', () => {
  const snapshotWith = (events: Snapshot['events']): Snapshot => ({
    tasks: [],
    events,
    shopping: [],
    money: [],
    debts: [],
    budgets: {},
    currency: 'ILS',
  });
  const inputWith = (snapshot: Snapshot): VoiceTurnInput => ({
    text: '',
    language: 'he',
    timezone: ZONE,
    now: new Date(NOW),
    history: [],
    snapshot,
  });

  // Moves rather than creates: a moved event keeps the coordinates the
  // device sent, so nothing here reaches a geocoder.
  const later = { id: 'e9', ...investor, startsAt: local('16:00'), endsAt: local('17:00') };

  it('books it and hands over the drive, marked as an estimate', async () => {
    const actions: VoiceAction[] = [];
    const args = { id: 'e9', matchTitle: investor.title, startsAt: investor.startsAt, endsAt: investor.endsAt };
    const { content } = await executeToolCall(
      'update_event',
      JSON.stringify(args),
      inputWith(snapshotWith([{ ...azrieli }, later])),
      actions,
    );
    const result = JSON.parse(content);
    expect(result.ok).toBe(true);
    expect(result.travel).toHaveLength(1);
    const t = result.travel[0];
    expect(t).toMatchObject({ from: 'עזריאלי תל אביב', to: 'חיפה', availableMinutes: 120, basis: 'estimate' });
    expect(t.spareMinutes).toBe(t.availableMinutes - t.neededMinutes);
    expect(t.tight).toBe(t.spareMinutes < 15);
    // A straight-line minimum is not a drive time: she must not say one.
    expect(result.instruction).toContain('give no drive time');
    // The device gets exactly the action it always did.
    expect(actions).toEqual([{ tool: 'update_event', arguments: expect.objectContaining(args) }]);
  });

  it('flags under a quarter of an hour spare as tight', async () => {
    // Azrieli → Herzliya is about half an hour at least; 40 minutes leaves little over.
    const coffee = {
      id: 'e8',
      title: 'קפה',
      startsAt: local('18:00'),
      endsAt: local('18:40'),
      location: 'הרצליה',
      locationLat: 32.166,
      locationLng: 34.844,
    };
    const { content } = await executeToolCall(
      'update_event',
      JSON.stringify({ id: 'e8', matchTitle: 'קפה', startsAt: local('10:40'), endsAt: local('11:20') }),
      inputWith(snapshotWith([{ ...azrieli }, coffee])),
      [],
    );
    const result = JSON.parse(content);
    expect(result.ok, content).toBe(true);
    expect(result.travel[0].tight).toBe(true);
  });

  it('leaves the result exactly as before when nothing has a place', async () => {
    const { content } = await executeToolCall(
      'create_event',
      JSON.stringify({ title: 'שיחה', startsAt: local('12:00'), endsAt: local('13:00') }),
      inputWith(snapshotWith([{ id: 'z', title: 'זום', startsAt: local('09:00'), endsAt: local('10:00') }])),
      [],
    );
    // Nothing about a journey is added. (A Hebrew conversation now also gets
    // the spoken form of the times — see spoken.ts — which is the one change
    // to this result and is pinned in spoken.test.ts.)
    const result = JSON.parse(content);
    expect(result.ok).toBe(true);
    expect(result.travel).toBeUndefined();
    expect(result.instruction).toBeUndefined();
    expect(Object.keys(result).sort()).toEqual(['ok', 'spoken']);
  });
});
