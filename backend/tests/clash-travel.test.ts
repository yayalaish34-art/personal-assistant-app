/**
 * A clash and an impossible journey at once. The journey used to be checked
 * only when the hour was free, so she said "that hour is taken", the user
 * picked the next one, and only then heard it could not be reached from
 * Jerusalem anyway. Both reasons now come back together.
 *
 * Every event carries coordinates, so nothing here reaches a geocoder, and
 * the Jerusalem → Haifa floor alone rules the leg out — no route is asked for.
 */
import { describe, it, expect } from 'vitest';

import { reviewSchedule, type KnownEvent } from '../src/modules/voice/schedule.js';
import {
  executeToolCall,
  type Snapshot,
  type VoiceAction,
  type VoiceTurnInput,
} from '../src/modules/voice/agent.js';

const ZONE = 'Asia/Jerusalem'; // UTC+2 in November
const NOW = Date.parse('2026-11-24T06:00:00.000Z'); // 08:00 local

const local = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return new Date(Date.UTC(2026, 10, 24, h! - 2, m!)).toISOString();
};

const JERUSALEM = { location: 'ירושלים', locationLat: 31.778, locationLng: 35.235 };
const HAIFA = { location: 'חיפה', locationLat: 32.794, locationLng: 34.989 };

const meeting: KnownEvent = { id: 'e1', title: 'פגישה בירושלים', startsAt: local('09:00'), endsAt: local('10:00'), ...JERUSALEM };
// No place, so it says nothing about where anyone is — only that the hour is taken.
const call: KnownEvent = { id: 'e2', title: 'שיחת זום', startsAt: local('10:00'), endsAt: local('11:00') };

describe('a clash that is also out of reach', () => {
  it('carries the impossible journey on the clash verdict', async () => {
    const v = await reviewSchedule(
      { title: 'פגישה בחיפה', startsAt: local('10:15'), endsAt: local('11:15'), ...HAIFA },
      [meeting, call],
      ZONE,
      undefined,
      NOW,
    );
    if (v.ok || v.reason !== 'clash') throw new Error(`expected clash, got ${JSON.stringify(v)}`);
    expect(v.clashWith).toBe('שיחת זום');
    expect(v.travel).toMatchObject({ fromPlace: 'ירושלים', toPlace: 'חיפה', availableMinutes: 15 });
    expect(v.travel!.neededMinutes).toBeGreaterThan(15);
  });

  it('leaves travel off a clash that is reachable', async () => {
    const v = await reviewSchedule(
      { title: 'פגישה בירושלים', startsAt: local('10:15'), endsAt: local('11:15'), ...JERUSALEM },
      [meeting, call],
      ZONE,
      undefined,
      NOW,
    );
    if (v.ok || v.reason !== 'clash') throw new Error(`expected clash, got ${JSON.stringify(v)}`);
    expect(v.travel).toBeUndefined();
  });

  it('tells the model both reasons', async () => {
    const snapshot: Snapshot = {
      tasks: [],
      events: [
        { ...meeting },
        { ...call },
        // Moving this one keeps its place and its coordinates.
        { id: 'e3', title: 'פגישה בחיפה', startsAt: local('16:00'), endsAt: local('17:00'), ...HAIFA },
      ],
      shopping: [],
      money: [],
      debts: [],
      budgets: {},
      currency: 'ILS',
    };
    const input: VoiceTurnInput = {
      text: '',
      language: 'he',
      timezone: ZONE,
      now: new Date(NOW),
      history: [],
      snapshot,
    };
    const actions: VoiceAction[] = [];
    const { content } = await executeToolCall(
      'update_event',
      JSON.stringify({ id: 'e3', matchTitle: 'פגישה בחיפה', startsAt: local('10:15'), endsAt: local('11:15') }),
      input,
      actions,
    );
    const result = JSON.parse(content);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('שיחת זום');
    expect(result.error).toContain('could not reach חיפה');
    expect(actions.map((a) => a.tool)).toEqual(['offer_times']);
  });
});
