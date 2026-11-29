import { describe, expect, it } from 'vitest';

import { hebrewSpokenTime, spokenClock, spokenField, spokenFromClock, SPOKEN_RULES } from '../src/modules/voice/spoken.js';
import {
  buildSystemPrompt,
  executeToolCall,
  profileSchema,
  type Snapshot,
  type VoiceAction,
  type VoiceTurnInput,
} from '../src/modules/voice/agent.js';
import { LIVE_RULES } from '../src/modules/voice/gemini-live.js';

// "18:00" used to be said "שמונה עשרה" — a timetable, not a person. The model is
// told the rule, but the tools also hand it the finished words next to the
// clock. These pin the exact words, and that they appear where times come back.

describe('hebrewSpokenTime', () => {
  const cases: [number, number, string][] = [
    [0, 0, 'חצות'],
    [6, 0, 'שש בבוקר'],
    [8, 30, 'שמונה וחצי בבוקר'],
    [9, 45, 'רבע לעשר בבוקר'],
    [12, 0, 'שתים עשרה בצהריים'],
    [13, 15, 'אחת ורבע בצהריים'],
    [18, 0, 'שש בערב'],
    [23, 59, 'דקה לחצות'],
  ];
  for (const [h, m, words] of cases) {
    it(`${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')} is "${words}"`, () => {
      expect(hebrewSpokenTime(h, m)).toBe(words);
    });
  }

  it('never says the twenty-four-hour number', () => {
    for (let h = 0; h < 24; h++) {
      for (const m of [0, 15, 30, 45]) {
        const said = hebrewSpokenTime(h, m);
        expect(said).not.toMatch(/(?:שמונה|תשע|שבע|שש|חמש|ארבע|שלוש) עשרה/);
        expect(said).not.toMatch(/\d/);
      }
    }
  });

  it('names the hour it counts toward past the half hour, with that hour\'s part of the day', () => {
    expect(hebrewSpokenTime(17, 45)).toBe('רבע לשש בערב');
    expect(hebrewSpokenTime(11, 45)).toBe('רבע לשתים עשרה בצהריים');
    expect(hebrewSpokenTime(6, 50)).toBe('עשר לשבע בבוקר');
    expect(hebrewSpokenTime(9, 35)).toBe('עשרים וחמש לעשר בבוקר');
  });

  it('says minutes the way people do', () => {
    expect(hebrewSpokenTime(20, 5)).toBe('שמונה וחמש בערב');
    expect(hebrewSpokenTime(7, 10)).toBe('שבע ועשר בבוקר');
    expect(hebrewSpokenTime(14, 1)).toBe('שתיים ודקה בצהריים');
    expect(hebrewSpokenTime(14, 2)).toBe('שתיים ושתי דקות בצהריים');
    expect(hebrewSpokenTime(10, 7)).toBe('עשר ושבע דקות בבוקר');
    expect(hebrewSpokenTime(0, 30)).toBe('שתים עשרה וחצי בלילה');
    expect(hebrewSpokenTime(23, 45)).toBe('רבע לחצות');
  });

  it('gives the plain clock back for something that is not a time', () => {
    expect(hebrewSpokenTime(25, 0)).toBe('25:00');
    expect(hebrewSpokenTime(10, 61)).toBe('10:61');
  });
});

describe('where it is attached', () => {
  const ZONE = 'Asia/Jerusalem';
  // 2026-12-01 18:00 Jerusalem is 16:00Z (winter, UTC+2).
  const iso = '2026-12-01T16:00:00.000Z';

  it('is Hebrew only', () => {
    expect(spokenClock('he', ZONE, Date.parse(iso))).toBe('שש בערב');
    expect(spokenClock('en', ZONE, Date.parse(iso))).toBeUndefined();
    expect(spokenField('he', ZONE, iso)).toEqual({ spoken: 'שש בערב' });
    expect(spokenField('en', ZONE, iso)).toEqual({});
    expect(spokenField('he', ZONE, null)).toEqual({});
    expect(spokenFromClock('he', '08:30')).toEqual({ spoken: 'שמונה וחצי בבוקר' });
    expect(spokenFromClock('he', 'late')).toEqual({});
  });

  const snapshot = (): Snapshot =>
    ({ tasks: [], events: [], shopping: [], money: [], debts: [], budgets: {}, currency: 'ILS' }) as Snapshot;
  const input = (language: string): VoiceTurnInput => ({
    text: '',
    language,
    timezone: ZONE,
    now: new Date('2026-11-29T08:00:00+02:00'),
    history: [],
    snapshot: snapshot(),
    profile: profileSchema.parse({}),
  });

  it('create_event: the result carries the start and end as they are said', async () => {
    const actions: VoiceAction[] = [];
    const { content } = await executeToolCall(
      'create_event',
      JSON.stringify({ title: 'ארוחת ערב', startsAt: '2026-12-01T18:00:00+02:00', endsAt: '2026-12-01T19:30:00+02:00' }),
      input('he'),
      actions,
    );
    const result = JSON.parse(content);
    expect(result.ok).toBe(true);
    expect(result.spoken).toEqual({ starts: 'שש בערב', ends: 'שבע וחצי בערב' });
    expect(actions).toHaveLength(1);
  });

  it('update_event: a move is spoken too', async () => {
    const snap = snapshot();
    snap.events.push({ id: 'e1', title: 'פגישה', startsAt: '2026-12-01T10:00:00+02:00', endsAt: '2026-12-01T11:00:00+02:00' });
    const { content } = await executeToolCall(
      'update_event',
      JSON.stringify({ id: 'e1', matchTitle: 'פגישה', startsAt: '2026-12-01T09:45:00+02:00' }),
      { ...input('he'), snapshot: snap },
      [],
    );
    expect(JSON.parse(content).spoken.starts).toBe('רבע לעשר בבוקר');
  });

  it('is left out of an English conversation', async () => {
    const { content } = await executeToolCall(
      'create_event',
      JSON.stringify({ title: 'Dinner', startsAt: '2026-12-01T18:00:00+02:00' }),
      input('en'),
      [],
    );
    expect(JSON.parse(content).spoken).toBeUndefined();
  });
});

describe('the prompt rules', () => {
  const snapshot = { tasks: [], events: [], shopping: [], money: [], debts: [], budgets: {} } as unknown as Snapshot;
  const prompt = buildSystemPrompt({
    language: 'he',
    timezone: 'Asia/Jerusalem',
    now: new Date('2026-11-29T08:00:00+02:00'),
    snapshot,
  });

  it('puts the Israeli way of saying times, amounts and natural phrasing in the system prompt', () => {
    for (const line of SPOKEN_RULES) expect(prompt).toContain(line);
    expect(prompt).toContain('שש בערב');
    expect(prompt).toContain('רבע לעשר');
    expect(prompt).toContain('מאה עשרים שקל');
    expect(prompt).toContain('`spoken`');
  });

  it('repeats the essentials in the live rules', () => {
    const live = LIVE_RULES.join('\n');
    expect(live).toContain('שש בערב');
    expect(live).toContain('spoken');
    expect(live).toContain('שקל');
  });
});
