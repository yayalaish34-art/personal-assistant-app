/**
 * round6-fixes.test.ts — device test of 07.12.
 *
 *  1. "כמה זמן לקריון" with a starting point she misheard ("רזמד") answered
 *     "I couldn't find רזמד, where are you?" though the phone knew it was in
 *     Kiryat Motzkin. Now: from where the phone is, said so, no question.
 *  2. The end-of-day card read "Today / Done today / Open / Spent / Tomorrow
 *     kicks off" to a Hebrew user. Now in the conversation's language.
 *  3. Her replies were cut after a word ("אל…", "אלמוג,…") by room noise or her
 *     own voice: the voice detector now needs real speech to cut her off.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { __setGoogleForTest } from '../src/modules/maps/google.js';
import { __resetBudgetForTest } from '../src/modules/maps/budget.js';
import { __setPlaceStoreForTest } from '../src/modules/maps/place-store.js';
import { __clearTravelCachesForTest } from '../src/modules/voice/travel.js';
import {
  answerEndOfDay,
  answerWeeklySummary,
  executeToolCall,
  type Snapshot,
  type VoiceAction,
  type VoiceTurnInput,
} from '../src/modules/voice/agent.js';
import { liveSetup } from '../src/modules/voice/gemini-live.js';
import { config } from '../src/config.js';

const KIRYON = { lat: 32.837, lng: 35.088 };

function fakeGoogle(): void {
  __setGoogleForTest({
    key: 'test-key',
    fetch: async (url) => {
      if (url.includes('geocode')) {
        const q = decodeURIComponent(url);
        if (q.includes('רזמד')) return new Response(JSON.stringify({ status: 'ZERO_RESULTS', results: [] }), { status: 200 });
        return new Response(
          JSON.stringify({ status: 'OK', results: [{ place_id: 'k', formatted_address: 'קריון, קריית ביאליק', geometry: { location: KIRYON } }] }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ routes: [{ duration: `${12 * 60}s`, distanceMeters: 4_000 }] }), { status: 200 });
    },
  });
}

afterEach(() => {
  __setGoogleForTest(null as never);
  __resetBudgetForTest();
  __clearTravelCachesForTest();
});

const snap = (over: Partial<Snapshot> = {}): Snapshot =>
  ({ tasks: [], events: [], shopping: [], money: [], debts: [], budgets: {}, currency: 'ILS', ...over }) as Snapshot;

const turn = (over: Partial<VoiceTurnInput> = {}): VoiceTurnInput => ({
  text: '',
  language: 'he',
  timezone: 'Asia/Jerusalem',
  now: new Date(),
  history: [],
  snapshot: snap(),
  location: { latitude: 32.839, longitude: 35.077, city: 'קריית מוצקין' },
  ...over,
});

async function travel(args: Record<string, unknown>, input: VoiceTurnInput) {
  __setPlaceStoreForTest(null as never);
  const actions: VoiceAction[] = [];
  const { content } = await executeToolCall('check_travel', JSON.stringify(args), input, actions);
  return JSON.parse(content) as Record<string, any>;
}

describe('1. a starting point the map cannot place', () => {
  it('starts from where the phone is, says so, and asks nothing', async () => {
    fakeGoogle();
    const r = await travel({ destination: 'קריון', origin: 'רזמד' }, turn({ request: 'כמה זמן ייקח לי להגיע לקריון בקריית ביאליק' }));
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(r.fromCurrentLocation).toBe(true);
    expect(r.originNotFound).toBe('רזמד');
    expect(r.from).toBe('קריית מוצקין');
    expect(r.estimatedMinutes).toBeGreaterThanOrEqual(12);
    expect(r.instruction).toContain('do NOT ask where they are leaving from');
  });
  it('without the phone\'s position it still says it could not find it', async () => {
    fakeGoogle();
    const r = await travel({ destination: 'קריון', origin: 'רזמד' }, turn({ location: undefined }));
    expect(r.ok).toBe(false);
    expect(r.error).toContain('רזמד');
  });
});

describe('2. the summary cards speak the conversation\'s language', () => {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' }).format(new Date());
  const tomorrow = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' }).format(new Date(Date.now() + 86_400_000));
  const data = snap({
    tasks: [{ id: 't1', title: 'להתקשר לרואה חשבון', dueAt: `${today}T23:30:00+02:00`, isDone: false } as never],
    events: [{ id: 'e1', title: 'אימון אגרוף', startsAt: `${tomorrow}T19:00:00+02:00`, endsAt: `${tomorrow}T20:00:00+02:00` } as never],
    money: [{ id: 'm1', kind: 'expense', amount: 120, category: 'food', description: 'קפה', date: today } as never],
  });

  it('end of day, in Hebrew: "היום", "בוצע היום", ₪, "מחר מתחילים ב-19:00"', () => {
    const actions: VoiceAction[] = [];
    answerEndOfDay({}, turn({ snapshot: data }), actions);
    const card = actions.find((a) => a.tool === 'present_summary')!.arguments as any;
    expect(card.title).toBe('היום');
    expect(card.stats.map((s: any) => s.label)).toEqual(['בוצע היום', 'פתוחות', 'הוצאות']);
    expect(card.stats[2].value).toBe('₪120');
    expect(card.highlights).toContain('מחר מתחילים ב-19:00 — אימון אגרוף');
    expect(JSON.stringify(card)).not.toMatch(/Today|Done|Open|Spent|kicks off|ILS/);
  });
  it('end of day, in English, stays English', () => {
    const actions: VoiceAction[] = [];
    answerEndOfDay({}, turn({ snapshot: data, language: 'en' }), actions);
    const card = actions.find((a) => a.tool === 'present_summary')!.arguments as any;
    expect(card.title).toBe('Today');
    expect(card.stats[0].label).toBe('Done today');
  });
  it('the week, in Hebrew', () => {
    const actions: VoiceAction[] = [];
    answerWeeklySummary({}, turn({ snapshot: data }), actions);
    const card = actions.find((a) => a.tool === 'present_summary')!.arguments as any;
    expect(card.title).toBe('השבוע');
    expect(JSON.stringify(card)).not.toMatch(/This week|Done|Open|Spent|ILS/);
  });
});

describe('3. noise does not cut her off', () => {
  it('starting to speak needs low sensitivity and a third of a second of speech', () => {
    const setup = liveSetup({ prompt: 'x', language: 'he' }) as any;
    expect(setup.realtimeInputConfig.automaticActivityDetection).toMatchObject({
      startOfSpeechSensitivity: 'START_SENSITIVITY_LOW',
      prefixPaddingMs: 300,
      endOfSpeechSensitivity: 'END_SENSITIVITY_HIGH',
      silenceDurationMs: 800,
    });
    // The user talking over her still interrupts her.
    expect(setup.realtimeInputConfig.activityHandling).toBe('START_OF_ACTIVITY_INTERRUPTS');
  });
});

describe('4. the voice\'s language (her voice sometimes switched to another)', () => {
  it('unset: nothing new is sent, exactly as before', () => {
    const saved = config.GEMINI_LIVE_SPEECH_LOCALE;
    (config as any).GEMINI_LIVE_SPEECH_LOCALE = undefined;
    const speech = (liveSetup({ prompt: 'x', language: 'he' }) as any).generationConfig.speechConfig;
    expect(speech).toEqual({ voiceConfig: { prebuiltVoiceConfig: { voiceName: config.GEMINI_LIVE_VOICE } } });
    (config as any).GEMINI_LIVE_SPEECH_LOCALE = saved;
  });
  it('set to he-IL: Hebrew goes with the voice, never without it', () => {
    const saved = config.GEMINI_LIVE_SPEECH_LOCALE;
    (config as any).GEMINI_LIVE_SPEECH_LOCALE = 'he-IL';
    const speech = (liveSetup({ prompt: 'x', language: 'he' }) as any).generationConfig.speechConfig;
    expect(speech.languageCode).toBe('he-IL');
    expect(speech.voiceConfig.prebuiltVoiceConfig.voiceName).toBe(config.GEMINI_LIVE_VOICE);
    (config as any).GEMINI_LIVE_SPEECH_LOCALE = saved;
  });
});
