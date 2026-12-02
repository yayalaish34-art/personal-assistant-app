import { describe, expect, it } from 'vitest';

import { leaveLevel, readAlertLevel, storedAlertLevel } from '../../frontend/src/lib/alertLevel';
import {
  nextLeaveMoment,
  pruneLeaveMoments,
  sameMoment,
  SHOW_BEFORE_MS,
  type LeaveMoment,
} from '../../frontend/src/lib/leaveMoments';
import { planSeriesEdit, type SeriesRow } from '../../frontend/src/lib/series';
import {
  ACTION_TOOLS,
  executeToolCall,
  type Snapshot,
  type VoiceAction,
  type VoiceTurnInput,
} from '../src/modules/voice/agent.js';

// Three alert levels for a reminder — normal, important (Time Sensitive), and
// a real alarm — and the "time to leave" countdown on the lock screen.

describe('alert levels', () => {
  it('reads anything unknown as normal', () => {
    expect(readAlertLevel(undefined)).toBe('normal');
    expect(readAlertLevel('loud')).toBe('normal');
    expect(readAlertLevel('important')).toBe('important');
    expect(readAlertLevel('alarm')).toBe('alarm');
  });

  it('never rings "time to leave" quieter than important', () => {
    expect(leaveLevel(undefined)).toBe('important');
    expect(leaveLevel('normal')).toBe('important');
    expect(leaveLevel('important')).toBe('important');
    // An alarm-level meeting keeps its alarm for leaving too.
    expect(leaveLevel('alarm')).toBe('alarm');
  });

  it('stores nothing for normal, so old rows and new ones read the same', () => {
    expect(storedAlertLevel('normal')).toEqual({});
    expect(storedAlertLevel(undefined)).toEqual({});
    expect(storedAlertLevel('alarm')).toEqual({ alertLevel: 'alarm' });
  });
});

describe('the next "time to leave" moment', () => {
  const now = Date.parse('2026-12-01T08:00:00+02:00');
  const min = 60_000;
  const moment = (id: string, leaveIn: number, startsIn: number): LeaveMoment => ({
    eventId: id,
    title: id,
    place: 'קרית אונו',
    leaveAt: now + leaveIn * min,
    startsAt: now + startsIn * min,
    travelMin: startsIn - leaveIn,
  });

  it('is the earliest leave among meetings whose countdown has begun', () => {
    const a = moment('a', 50, 70);
    const b = moment('b', 20, 40);
    expect(nextLeaveMoment([a, b], now)?.eventId).toBe('b');
  });

  it('waits until two hours before leaving', () => {
    const far = moment('far', SHOW_BEFORE_MS / min + 1, 200);
    expect(nextLeaveMoment([far], now)).toBeNull();
    const near = moment('near', SHOW_BEFORE_MS / min - 1, 200);
    expect(nextLeaveMoment([near], now)?.eventId).toBe('near');
  });

  it('keeps showing "time to go" after the leave moment, until the meeting starts', () => {
    const late = moment('late', -5, 10);
    expect(nextLeaveMoment([late], now)?.eventId).toBe('late');
    const started = moment('started', -30, -1);
    expect(nextLeaveMoment([started], now)).toBeNull();
  });

  it('drops the meetings that have started, and keeps the rest', () => {
    const kept = pruneLeaveMoments(
      { old: moment('old', -40, -5), soon: moment('soon', 10, 30) },
      now,
    );
    expect(Object.keys(kept)).toEqual(['soon']);
  });

  it('sees a new drive time or place as a change, and the same moment as none', () => {
    const m = moment('m', 10, 30);
    expect(sameMoment(m, { ...m })).toBe(true);
    expect(sameMoment(m, { ...m, leaveAt: m.leaveAt - 5 * min })).toBe(false);
    expect(sameMoment(m, { ...m, place: 'חיפה' })).toBe(false);
    expect(sameMoment(null, null)).toBe(true);
    expect(sameMoment(m, null)).toBe(false);
  });
});

describe('a repeating event carries its alert level', () => {
  const rows: SeriesRow[] = [1, 2, 3].map((n) => ({
    id: `r${n}`,
    title: 'יוגה',
    startsAt: `2026-12-0${n}T07:00:00.000Z`,
    endsAt: `2026-12-0${n}T08:00:00.000Z`,
    seriesId: 's',
    recurrence: { freq: 'weekly', weekdays: [1], time: '09:00', durationMinutes: 60 } as unknown as SeriesRow['recurrence'],
  }));

  it('to every occurrence and to the series, when it changed', () => {
    const { updates, defPatch } = planSeriesEdit(rows, rows[0], { alertLevel: 'alarm' }, 'all');
    expect(updates.map((u) => u.patch.alertLevel)).toEqual(['alarm', 'alarm', 'alarm']);
    expect(defPatch.alertLevel).toBe('alarm');
  });

  it('not at all when the form saved "normal" over a row that had none', () => {
    const { updates, defPatch } = planSeriesEdit(rows, rows[0], { alertLevel: 'normal' }, 'all');
    expect(updates).toEqual([]);
    expect(defPatch.alertLevel).toBeUndefined();
  });
});

describe('the assistant sets a level only when asked, and the app gets it', () => {
  const NOW = new Date('2026-11-30T08:00:00+02:00'); // Monday
  const snap = { tasks: [], events: [], shopping: [], money: [], debts: [], budgets: {}, currency: 'ILS' } as unknown as Snapshot;
  const turn = (request: string): VoiceTurnInput => ({
    text: request,
    request,
    language: 'he',
    timezone: 'Asia/Jerusalem',
    now: NOW,
    history: [],
    snapshot: snap,
  }) as VoiceTurnInput;

  it('every create and update tool offers the three levels', () => {
    const tools = ACTION_TOOLS as unknown as {
      function: { name: string; parameters: { properties: Record<string, { enum?: string[]; description?: string }> } };
    }[];
    for (const name of ['create_task', 'update_task', 'create_event', 'update_event']) {
      const prop = tools.find((t) => t.function.name === name)!.function.parameters.properties.alertLevel;
      expect(prop?.enum, name).toEqual(['normal', 'important', 'alarm']);
      expect(prop?.description, name).toMatch(/ONLY when the user asked/);
    }
  });

  it('an event asked to ring like an alarm clock carries alertLevel to the app', async () => {
    const actions: VoiceAction[] = [];
    const { content } = await executeToolCall(
      'create_event',
      JSON.stringify({
        title: 'רופא שיניים',
        startsAt: '2026-12-01T10:00:00+02:00',
        alertLevel: 'alarm',
      }),
      turn('תקבעי לי רופא שיניים מחר בעשר, ושיצלצל כמו שעון מעורר'),
      actions,
    );
    expect(JSON.parse(content).ok, content).toBe(true);
    expect(actions).toHaveLength(1);
    expect(actions[0]!.arguments.alertLevel).toBe('alarm');
  });

  it('a task with no level asked for carries none', async () => {
    const actions: VoiceAction[] = [];
    await executeToolCall(
      'create_task',
      JSON.stringify({ title: 'לקנות חלב' }),
      turn('תזכירי לי לקנות חלב'),
      actions,
    );
    expect(actions).toHaveLength(1);
    expect(actions[0]!.arguments.alertLevel).toBeUndefined();
  });

  it('a made-up level is refused rather than passed on', async () => {
    const actions: VoiceAction[] = [];
    const { content } = await executeToolCall(
      'create_task',
      JSON.stringify({ title: 'לקנות חלב', alertLevel: 'siren' }),
      turn('תזכירי לי לקנות חלב'),
      actions,
    );
    expect(JSON.parse(content).ok).toBe(false);
    expect(actions).toEqual([]);
  });
});
