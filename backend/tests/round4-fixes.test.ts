import { describe, expect, it } from 'vitest';

import {
  buildSystemPrompt,
  executeToolCall,
  type Snapshot,
  type VoiceAction,
  type VoiceTurnInput,
} from '../src/modules/voice/agent.js';
import { LIVE_RULES } from '../src/modules/voice/gemini-live.js';

// Device-testing round 4: a move names the entry and offers the free windows of
// the new day; a clash is one complete plan on the card (new entry + the other
// one moved), approved once — not a string of questions.

const ZONE = 'Asia/Jerusalem';
const NOW = new Date('2026-11-30T08:00:00+02:00'); // Monday
const TUE = '2026-12-01';
const WED = '2026-12-02';
const THU = '2026-12-03';
const FRI = '2026-12-04';
const at = (day: string, hhmm: string) => `${day}T${hhmm}:00+02:00`;

type Ev = Snapshot['events'][number];

const snap = (events: Ev[] = []): Snapshot =>
  ({ tasks: [], events, shopping: [], money: [], debts: [], budgets: {}, currency: 'ILS' }) as Snapshot;

const turn = (snapshot: Snapshot, over: Partial<VoiceTurnInput> = {}): VoiceTurnInput => ({
  text: '',
  language: 'he',
  timezone: ZONE,
  now: NOW,
  history: [],
  snapshot,
  ...over,
});

async function run(
  name: string,
  args: Record<string, unknown>,
  input: VoiceTurnInput,
  actions: VoiceAction[] = [],
) {
  const { content } = await executeToolCall(name, JSON.stringify(args), input, actions);
  return { result: JSON.parse(content) as Record<string, any>, actions };
}

// ─── 1. Move: name the entry, offer the free windows ────────────────────────

describe('a move without an hour names the entry and offers the free windows', () => {
  const ron: Ev = { id: 'ron', title: 'פגישה עם רון', startsAt: at(THU, '10:00'), endsAt: at(THU, '11:00') };
  const lunch: Ev = { id: 'lunch', title: 'ארוחת צהריים', startsAt: at(FRI, '12:00'), endsAt: at(FRI, '14:00') };
  const toFriday = { id: 'ron', matchTitle: 'פגישה עם רון', startsAt: at(FRI, '10:00'), endsAt: at(FRI, '11:00') };

  it('carries the resolved target, 2-4 spoken windows of the new day, and the whole question', async () => {
    const { result, actions } = await run(
      'update_event',
      toFriday,
      turn(snap([ron, lunch]), { request: 'תעבירי את הפגישה של חמישי לשישי' }),
    );
    expect(result.ok).toBe(false);
    expect(result.needsAnswer).toBe(true);
    expect(actions).toEqual([]);

    expect(result.target).toMatchObject({ id: 'ron', title: 'פגישה עם רון', currentWeekday: 'חמישי' });
    expect(result.target.currentSpoken).toBeTruthy();

    const windows = result.targetDay.freeWindows as Array<{ startsAt: string; endsAt: string; spokenRange: string }>;
    expect(windows.length).toBeGreaterThanOrEqual(2);
    expect(windows.length).toBeLessThanOrEqual(4);
    expect(result.targetDay.weekday).toBe('שישי');
    // Friday 12-14 is taken by lunch: no window may overlap it.
    for (const w of windows) {
      expect(w.spokenRange).toMatch(/^מ.+ עד /);
      const overlapsLunch = Date.parse(w.startsAt) < Date.parse(at(FRI, '14:00')) && Date.parse(w.endsAt) > Date.parse(at(FRI, '12:00'));
      expect(overlapsLunch, w.startsAt).toBe(false);
    }

    const q = result.question as string;
    expect(q).toContain("להזיז את 'פגישה עם רון'");
    expect(q).toContain('מחמישי');
    expect(q).toContain('לשישי');
    expect(q).toContain('בשישי פנוי');
    expect(q).toContain(windows[0]!.spokenRange);
    expect(q.endsWith('לאיזו שעה?')).toBe(true);
    expect(result.instruction).toContain('NAMES the entry');
    expect(result.instruction).toContain('even when it is the only one');
    // The old fields stay.
    expect(result.error).toContain('did not say at what time');
    expect(result.currentTimeSpoken).toBeTruthy();
  });

  it('with a lone meeting the user did not name, she still names it in the question', async () => {
    const { result } = await run(
      'update_event',
      toFriday,
      turn(snap([ron]), { request: 'תזיזי את זה לשישי' }),
    );
    expect(result.needsAnswer).toBe(true);
    expect(result.question).toContain('פגישה עם רון');
  });

  it('several entries and none named: options with times, and the windows of the new day as well', async () => {
    const bank: Ev = { id: 'bank', title: 'שיחה עם הבנק', startsAt: at(THU, '16:00'), endsAt: at(THU, '16:30') };
    const { result, actions } = await run(
      'update_event',
      toFriday,
      turn(snap([ron, bank]), { request: 'תעבירי את הפגישה של חמישי לשישי' }),
    );
    expect(result.needsAnswer).toBe(true);
    expect(result.options.map((o: { id: string }) => o.id).sort()).toEqual(['bank', 'ron']);
    expect(result.targetDay.freeWindows.length).toBeGreaterThan(0);
    expect(result.instruction).toContain('say what is free on the new day');
    expect(actions).toEqual([]);
  });

  it('a day with no window says so instead of inventing one', async () => {
    const full: Ev = { id: 'full', title: 'יום עיון', startsAt: at(FRI, '08:00'), endsAt: at(FRI, '22:00') };
    const { result } = await run(
      'update_event',
      toFriday,
      turn(snap([ron, full]), { request: 'תעבירי את הפגישה של חמישי לשישי' }),
    );
    expect(result.needsAnswer).toBe(true);
    expect(result.targetDay.freeWindows).toEqual([]);
    expect(result.question).toContain('בשישי אין חלון פנוי');
  });

  it('goes through when the user said the hour', async () => {
    const { result, actions } = await run(
      'update_event',
      toFriday,
      turn(snap([ron, lunch]), { request: 'תעבירי את הפגישה של חמישי לשישי בעשר' }),
    );
    expect(result.ok).toBe(true);
    expect(actions.map((a) => a.tool)).toEqual(['update_event']);
  });
});

// ─── 2. A clash is one plan ──────────────────────────────────────────────────

describe('a clash comes back as a whole plan, not a question', () => {
  const yaron: Ev = { id: 'yaron', title: 'פגישה עם ירון', startsAt: at(TUE, '09:00'), endsAt: at(TUE, '10:00') };
  const lunch: Ev = { id: 'lunch', title: 'ארוחת צהריים', startsAt: at(TUE, '12:00'), endsAt: at(TUE, '13:00') };
  const eliyahu = { title: 'פגישה עם אליהו', startsAt: at(TUE, '09:00'), endsAt: at(TUE, '10:00') };

  it('computes where the clashing entry can go (nearest free slot, same day, same length)', async () => {
    const { result, actions } = await run('create_event', eliyahu, turn(snap([yaron, lunch])));
    expect(result.ok).toBe(false);
    // Nothing is written yet: only the screen offer.
    expect(actions.map((a) => a.tool)).toEqual(['offer_times']);

    const move = result.suggestedMove;
    expect(move).toMatchObject({ id: 'yaron', title: 'פגישה עם ירון', sameDay: true });
    // Half an hour of air after the new entry: touching it would only be refused as tight.
    expect(move.startsAt).toBe(at(TUE, '10:30'));
    expect(Date.parse(move.endsAt) - Date.parse(move.startsAt)).toBe(60 * 60_000);
    expect(move.spoken).toBeTruthy();
    expect(move.currentSpoken).toBeTruthy();
    expect(move.updateArguments).toMatchObject({
      id: 'yaron',
      matchTitle: 'פגישה עם ירון',
      startsAt: move.startsAt,
      endsAt: move.endsAt,
      confirmedTime: true,
    });
    // The new entry is busy too: the suggestion never lands on it.
    expect(Date.parse(move.startsAt)).toBeGreaterThanOrEqual(Date.parse(eliyahu.endsAt));
  });

  it('the instruction says: prepare everything now, one sentence, approve all — no step-by-step questions', async () => {
    const { result } = await run('create_event', eliyahu, turn(snap([yaron, lunch])));
    const ins = result.instruction as string;
    expect(ins).toContain('DO NOT ASK QUESTIONS ABOUT THIS ONE STEP AT A TIME');
    expect(ins).toContain('confirmedClash: true');
    expect(ins).toContain('suggestedMove.updateArguments');
    expect(ins).toContain('לאשר הכל?');
    expect(ins).toContain('PLAN B');
    expect(ins).not.toContain('or at another time');
    expect(result.alternatives.length).toBeGreaterThan(0);
  });

  it('with the day full the move goes to the next day, with its weekday', async () => {
    const early: Ev = { id: 'early', title: 'ריצה', startsAt: at(TUE, '08:00'), endsAt: at(TUE, '09:00') };
    const rest: Ev = { id: 'rest', title: 'יום עיון', startsAt: at(TUE, '10:00'), endsAt: at(TUE, '22:00') };
    const { result } = await run('create_event', eliyahu, turn(snap([early, yaron, rest])));
    expect(result.suggestedMove.sameDay).toBe(false);
    expect(result.suggestedMove.startsAt.startsWith(WED)).toBe(true);
    expect(result.suggestedMove.weekday).toBe('רביעי');
    expect(result.instruction).toContain('רביעי');
  });

  it('a clash with no room anywhere offers only plan B and names no move', async () => {
    const days = [WED, THU, FRI, '2026-12-05', '2026-12-06', '2026-12-07', '2026-12-08'];
    const wall: Ev[] = [
      { id: 'a', title: 'ריצה', startsAt: at(TUE, '08:00'), endsAt: at(TUE, '09:00') },
      { id: 'b', title: 'יום עיון', startsAt: at(TUE, '10:00'), endsAt: at(TUE, '22:00') },
      ...days.map((d, i) => ({ id: `w${i}`, title: `חסום ${i}`, startsAt: at(d, '08:00'), endsAt: at(d, '22:00') })),
    ];
    const { result } = await run('create_event', eliyahu, turn(snap([yaron, ...wall])));
    expect(result.ok).toBe(false);
    expect(result.suggestedMove).toBeUndefined();
    expect(result.instruction).toContain('use PLAN B only');
  });

  it('the plan goes through in one turn: new entry with confirmedClash, then the move, no questions', async () => {
    const input = turn(snap([yaron, lunch]), { request: 'אליהו יותר דחוף, תקבעי אותו בתשע' });
    const first = await run('create_event', eliyahu, turn(snap([yaron, lunch])));
    const move = first.result.suggestedMove;
    const actions: VoiceAction[] = [];

    // The server prepares both halves itself.
    const create = await run('create_event', { ...eliyahu, confirmedClash: true }, input, actions);
    expect(create.result.ok).toBe(true);
    expect(create.result.planPrepared).toBe(true);
    expect(actions.map((a) => a.tool)).toEqual(['create_event', 'update_event']);

    // If she moves it herself as well (the older instruction), it replaces the
    // same row rather than adding a second move.
    const { confirmedTime: _drop, ...bare } = move.updateArguments as Record<string, unknown>;
    const moved = await run('update_event', bare, input, actions);
    expect(moved.result.ok, JSON.stringify(moved.result)).toBe(true);
    expect(actions.map((a) => a.tool)).toEqual(['create_event', 'update_event']);
    expect(actions[1]!.arguments.startsAt).toBe(move.startsAt);
  });

  it('the same move on its own, with no plan prepared, is still stopped', async () => {
    const input = turn(snap([yaron, lunch]), { request: 'תעבירי את ירון' });
    const { result, actions } = await run(
      'update_event',
      { id: 'yaron', matchTitle: 'פגישה עם ירון', startsAt: at(TUE, '10:00'), endsAt: at(TUE, '11:00') },
      input,
    );
    expect(result.needsAnswer).toBe(true);
    expect(actions).toEqual([]);
  });

  it('confirmedClash on its own does not excuse a different entry that is not in the way', async () => {
    const other: Ev = { id: 'other', title: 'רופא שיניים', startsAt: at(TUE, '15:00'), endsAt: at(TUE, '16:00') };
    const input = turn(snap([yaron, other]), { request: 'אליהו יותר דחוף' });
    const actions: VoiceAction[] = [];
    await run('create_event', { ...eliyahu, confirmedClash: true }, input, actions);
    const { result } = await run(
      'update_event',
      { id: 'other', matchTitle: 'רופא שיניים', startsAt: at(TUE, '17:00'), endsAt: at(TUE, '18:00') },
      input,
      actions,
    );
    expect(result.ok).toBe(false);
    // Only the plan: the new entry and Yaron (who was in the way) — never the dentist.
    expect(actions.map((a) => a.arguments.id ?? a.tool)).toEqual(['create_event', 'yaron']);
  });

  it('a clash without confirmedClash is still not written', async () => {
    const { actions } = await run('create_event', eliyahu, turn(snap([yaron])));
    expect(actions.map((a) => a.tool)).not.toContain('create_event');
  });
});

// ─── 3. The prompt says it ──────────────────────────────────────────────────

describe('the rules', () => {
  it('both prompts prefer one complete plan, asked once', () => {
    const prompt = buildSystemPrompt({ language: 'he', timezone: ZONE, now: NOW, snapshot: snap() });
    const live = LIVE_RULES.join('\n');
    for (const text of [prompt, live]) {
      expect(text).toContain('PREFER ONE COMPLETE PLAN');
      expect(text).toContain('לאשר הכל?');
      expect(text).toContain('truly missing');
      expect(text).toContain('suggestedMove');
      expect(text).toContain('confirmedClash: true');
    }
  });
});
