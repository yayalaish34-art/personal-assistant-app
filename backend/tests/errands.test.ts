import { describe, expect, it } from 'vitest';

import {
  ACTION_TOOLS,
  buildSystemPrompt,
  executeToolCall,
  profileSchema,
  snapshotSchema,
  type Snapshot,
  type VoiceAction,
  type VoiceTurnInput,
} from '../src/modules/voice/agent.js';
import {
  answerFitErrands,
  clashPriorities,
  eventPriorityHint,
  planErrands,
  priorityFacts,
  type ErrandDeps,
} from '../src/modules/voice/errands.js';

// A task with a place and a day with meetings in known places are two halves of
// one plan: the pharmacy is two streets from tomorrow's 14:00. fit_errands works
// the combination out in code (the drive counted) and only PROPOSES; a clash now
// carries both sides' priorities so "which one gives way?" has facts behind it.

const ZONE = 'Asia/Jerusalem';
const NOW = new Date('2026-11-29T08:00:00+02:00'); // Sunday
const MON = '2026-11-30';
const TUE = '2026-12-01';
const at = (day: string, hhmm: string) => `${day}T${hhmm}:00+02:00`;

// Around Ramat Gan: A and the pharmacy are ~300 m apart; Haifa is ~80 km away.
const RAMAT_GAN = { latitude: 32.083, longitude: 34.803 };
const PHARMACY = { latitude: 32.0845, longitude: 34.805 };
const HAIFA = { latitude: 32.794, longitude: 34.99 };
const EILAT = { latitude: 29.557, longitude: 34.951 };

const PLACES: Record<string, { latitude: number; longitude: number }> = {
  'Herzl pharmacy': PHARMACY,
  'Dry cleaner on Bialik': { latitude: 32.0835, longitude: 34.804 },
  'Eilat port': EILAT,
  'Haifa office': HAIFA,
  'Ramat Gan tower': RAMAT_GAN,
};

const deps = (over: Partial<ErrandDeps> = {}): ErrandDeps => ({
  resolve: async (place) => PLACES[place] ?? null,
  nearby: async () => null,
  ...over,
});

type Ev = Snapshot['events'][number];
type Task = Snapshot['tasks'][number];

const tower = (over: Partial<Ev> = {}): Ev => ({
  id: 'a',
  title: 'Meeting at the tower',
  startsAt: at(MON, '10:00'),
  endsAt: at(MON, '11:00'),
  location: 'Ramat Gan tower',
  locationLat: RAMAT_GAN.latitude,
  locationLng: RAMAT_GAN.longitude,
  ...over,
});
const haifa = (over: Partial<Ev> = {}): Ev => ({
  id: 'b',
  title: 'Haifa meeting',
  startsAt: at(MON, '15:00'),
  endsAt: at(MON, '16:00'),
  location: 'Haifa office',
  locationLat: HAIFA.latitude,
  locationLng: HAIFA.longitude,
  ...over,
});
const errand = (over: Partial<Task> = {}): Task => ({
  id: 't1',
  title: 'Pick up the cleaning',
  dueAt: null,
  isDone: false,
  postponeCount: 0,
  locationHint: 'Dry cleaner on Bialik',
  ...over,
});

const snap = (events: Ev[], tasks: Task[]): Snapshot =>
  ({ tasks, events, shopping: [], money: [], debts: [], budgets: {}, currency: 'ILS' }) as Snapshot;

const prefs = { sleepStartHour: 23, sleepEndHour: 7, bufferMinutes: 15 };
const plan = (events: Ev[], tasks: Task[], d = deps(), date = MON) =>
  planErrands({ date, snapshot: snap(events, tasks), zone: ZONE, nowMs: NOW.getTime(), prefs }, d);

const clock = (iso: string) =>
  new Intl.DateTimeFormat('en-GB', { timeZone: ZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso));

describe('planErrands: errands beside a meeting', () => {
  it('puts the errand right after the nearby meeting, with the drive counted', async () => {
    const p = await plan([tower(), haifa()], [errand()]);
    expect(p.proposals).toHaveLength(1);
    const prop = p.proposals[0]!;
    expect(prop.nextTo).toBe('Meeting at the tower');
    expect(prop.position).toBe('after');
    // The meeting ends 11:00 and the buffer keeps 15 minutes: the window opens at
    // 11:15, and the 5 minutes of travel (at least) push it to 11:20.
    expect(clock(prop.startsAt) >= '11:20').toBe(true);
    expect(clock(prop.startsAt) < '12:00').toBe(true);
    expect(Date.parse(prop.endsAt) - Date.parse(prop.startsAt)).toBe(30 * 60_000);
    expect(prop.travelMinutes).toBeGreaterThanOrEqual(5);
    expect(prop.distanceKm).toBeLessThan(1);
    // No length on the task: it is due when the errand starts.
    expect(prop.dueAt).toBe(prop.startsAt);
  });

  it('a task with a length is due at the END of its block', async () => {
    const p = await plan([tower(), haifa()], [errand({ durationMinutes: 45 })]);
    const prop = p.proposals[0]!;
    expect(Date.parse(prop.endsAt) - Date.parse(prop.startsAt)).toBe(45 * 60_000);
    expect(prop.dueAt).toBe(prop.endsAt);
  });

  it('never lands on a meeting', async () => {
    const p = await plan([tower(), haifa()], [errand(), errand({ id: 't2', title: 'Second errand', locationHint: 'Herzl pharmacy' })]);
    const busy = [
      [Date.parse(at(MON, '10:00')), Date.parse(at(MON, '11:00'))],
      [Date.parse(at(MON, '15:00')), Date.parse(at(MON, '16:00'))],
    ];
    expect(p.proposals.length).toBeGreaterThan(0);
    for (const prop of p.proposals) {
      const s = Date.parse(prop.startsAt);
      const e = Date.parse(prop.endsAt);
      for (const [bs, be] of busy) expect(e <= bs || s >= be).toBe(true);
    }
  });

  it('two errands do not share minutes', async () => {
    const p = await plan([tower(), haifa()], [
      errand(),
      errand({ id: 't2', title: 'Second errand', locationHint: 'Herzl pharmacy' }),
    ]);
    expect(p.proposals).toHaveLength(2);
    const [a, b] = p.proposals.map((x) => [Date.parse(x.startsAt), Date.parse(x.endsAt)] as const);
    expect(a![1] <= b![0] || b![1] <= a![0]).toBe(true);
  });

  it('says so when no meeting is near the errand, naming the nearest', async () => {
    const p = await plan([tower()], [errand({ locationHint: 'Eilat port' })]);
    expect(p.proposals).toHaveLength(0);
    expect(p.misses[0]).toMatchObject({ taskId: 't1', why: 'no meeting with a place near it' });
    expect(p.misses[0]!.detail).toContain('Meeting at the tower');
  });

  it('says so when the place is not on the map', async () => {
    const p = await plan([tower()], [errand({ locationHint: 'somewhere unknown' })]);
    expect(p.misses[0]).toMatchObject({ why: 'place not found', detail: 'somewhere unknown' });
  });

  it('says so when there is no room beside the meeting', async () => {
    // Back to back: the next meeting starts the minute the first ends.
    const packed = [
      tower({ endsAt: at(MON, '11:00') }),
      { id: 'c', title: 'Next door', startsAt: at(MON, '11:00'), endsAt: at(MON, '22:30'), location: 'Ramat Gan tower', locationLat: RAMAT_GAN.latitude, locationLng: RAMAT_GAN.longitude } as Ev,
      { id: 'd', title: 'Early', startsAt: at(MON, '07:00'), endsAt: at(MON, '10:00'), location: 'Ramat Gan tower', locationLat: RAMAT_GAN.latitude, locationLng: RAMAT_GAN.longitude } as Ev,
    ];
    const p = await plan(packed, [errand()]);
    expect(p.proposals).toHaveLength(0);
    expect(p.misses[0]!.why).toBe('no room next to the meeting');
  });

  it('leaves alone what is not a free errand: timed, done, in a project, due another day', async () => {
    const p = await plan([tower()], [
      errand({ id: 'timed', dueAt: at(MON, '12:30') }),
      errand({ id: 'done', isDone: true }),
      errand({ id: 'proj', projectId: 'p1' }),
      errand({ id: 'later', dueAt: at(TUE, '00:00') }),
      errand({ id: 'free', title: 'Free one' }),
    ]);
    expect(p.proposals.map((x) => x.taskId)).toEqual(['free']);
    expect(p.skipped).toBe(3);
  });

  it('a task with no place of its own is looked up by kind beside the meeting', async () => {
    const asked: string[] = [];
    const p = await plan(
      [tower(), haifa()],
      [errand({ id: 'rx', title: 'לקנות תרופות', locationHint: undefined })],
      deps({
        nearby: async (_center, category) => {
          asked.push(category);
          return { name: 'Super-Pharm Ramat Gan', point: PHARMACY, km: 0.2 };
        },
      }),
    );
    expect(asked[0]).toBe('pharmacy');
    expect(p.proposals[0]).toMatchObject({ taskId: 'rx', place: 'Super-Pharm Ramat Gan', nextTo: 'Meeting at the tower' });
  });

  it('a shop of that kind that is far from the meeting does not count', async () => {
    const p = await plan(
      [tower()],
      [errand({ id: 'rx', title: 'לקנות תרופות', locationHint: undefined })],
      deps({ nearby: async () => ({ name: 'Far pharmacy', point: PHARMACY, km: 4 }) }),
    );
    expect(p.proposals).toHaveLength(0);
    expect(p.misses[0]!.why).toBe('no nearby shop of that kind');
  });

  it('a day with no located meeting has nothing to fit beside', async () => {
    const p = await plan([tower({ location: null, locationLat: null, locationLng: null })], [errand()]);
    expect(p.locatedEvents).toHaveLength(0);
    expect(p.proposals).toHaveLength(0);
  });
});

describe('fit_errands, the tool', () => {
  const input = (snapshot: Snapshot, language = 'en'): VoiceTurnInput => ({
    text: '',
    language,
    timezone: ZONE,
    now: NOW,
    history: [],
    snapshot,
    profile: profileSchema.parse({ bufferMinutes: 15 }),
  });

  it('returns proposals, changes nothing and tells the model to ask first', async () => {
    const actions: VoiceAction[] = [];
    const out = JSON.parse(await answerFitErrands({ date: MON }, input(snap([tower(), haifa()], [errand()])), actions, deps()));
    expect(out.ok).toBe(true);
    expect(out.proposals).toHaveLength(1);
    expect(out.proposals[0].time).toMatch(/^\d\d:\d\d$/);
    expect(out.proposals[0].taskId).toBe('t1');
    expect(out.instruction).toContain('Nothing is written yet');
    expect(out.instruction).toContain('update_task');
    // A read tool: it pushes no action at all.
    expect(actions).toHaveLength(0);
  });

  it('in Hebrew the proposal carries its spoken time', async () => {
    const out = JSON.parse(await answerFitErrands({ date: MON }, input(snap([tower(), haifa()], [errand()]), 'he'), [], deps()));
    expect(out.proposals[0].spoken).toMatch(/בבוקר|בצהריים/);
    expect(out.proposals[0].spoken).not.toMatch(/\d/);
  });

  it('says there is nothing to fit when the day has no meeting with a place', async () => {
    const out = JSON.parse(await answerFitErrands({ date: MON }, input(snap([], [errand()])), [], deps()));
    expect(out.proposals).toEqual([]);
    expect(out.instruction).toContain('nothing to fit errands beside');
  });

  it('is routed by executeToolCall like any other tool', async () => {
    const actions: VoiceAction[] = [];
    // No places anywhere, so no map is needed.
    const { content } = await executeToolCall('fit_errands', JSON.stringify({ date: MON }), input(snap([], [])), actions);
    expect(JSON.parse(content).ok).toBe(true);
    expect(actions).toHaveLength(0);
    const bad = await executeToolCall('fit_errands', JSON.stringify({ date: 'monday' }), input(snap([], [])), []);
    expect(JSON.parse(bad.content).error).toBe('Invalid arguments');
  });

  it('the tool and its prompt line exist; the snapshot accepts a task\'s place', () => {
    expect(ACTION_TOOLS.map((t) => t.function.name)).toContain('fit_errands');
    const prompt = buildSystemPrompt({ language: 'en', timezone: ZONE, now: NOW, snapshot: snap([], [errand()]) });
    expect(prompt).toContain('fit_errands');
    // The task line shows its place, so she can see which errands have one.
    expect(prompt).toContain('place "Dry cleaner on Bialik"');
    const parsed = snapshotSchema.parse({ tasks: [{ id: 't', title: 'x', locationHint: 'Bialik' }] });
    expect(parsed.tasks[0]!.locationHint).toBe('Bialik');
  });
});

// ─── Priorities when two things collide ─────────────────────────────────────

describe('a clash carries both sides\' priorities', () => {
  const input = (snapshot: Snapshot): VoiceTurnInput => ({
    text: '',
    language: 'en',
    timezone: ZONE,
    now: NOW,
    history: [],
    snapshot,
    profile: profileSchema.parse({ bufferMinutes: 0 }),
  });

  it('a task on a task: both priorities, and a recommendation, nothing moved', async () => {
    const snapshot = snap([], [
      { id: 'x', title: 'Send the tender', dueAt: at(TUE, '10:00'), isDone: false, postponeCount: 0, priority: 'High' } as Task,
    ]);
    const actions: VoiceAction[] = [];
    const { content } = await executeToolCall(
      'create_task',
      JSON.stringify({ title: 'Buy a gift', dueAt: at(TUE, '10:10'), priority: 'Low' }),
      input(snapshot),
      actions,
    );
    const r = JSON.parse(content);
    expect(r.ok).toBe(false);
    expect(r.needsConfirmation).toBe(true);
    expect(r.priorities.existing).toMatchObject({ kind: 'task', title: 'Send the tender', priority: 'High' });
    expect(r.priorities.new).toMatchObject({ kind: 'task', title: 'Buy a gift', priority: 'Low' });
    expect(r.recommendation).toContain('higher priority wins');
    expect(r.instruction).toContain('which of the two you would keep');
    // Nothing was prepared or moved.
    expect(actions).toHaveLength(0);
  });

  it('a task in the middle of an event: the event\'s note is read for its importance', async () => {
    const snapshot = snap(
      [{ id: 'e', title: 'Parent meeting', startsAt: at(TUE, '10:00'), endsAt: at(TUE, '11:00'), note: 'חשוב מאוד' } as Ev],
      [],
    );
    const { content } = await executeToolCall(
      'create_task',
      JSON.stringify({ title: 'Print forms', dueAt: at(TUE, '10:30') }),
      input(snapshot),
      [],
    );
    const r = JSON.parse(content);
    expect(r.priorities.existing).toMatchObject({ kind: 'event', title: 'Parent meeting', priority: 'High', note: 'חשוב מאוד' });
    expect(r.priorities.new.priority).toBeUndefined();
  });

  it('an event on an event: offered times, the recommendation, and no change', async () => {
    const snapshot = snap(
      [{ id: 'e', title: 'Dentist', startsAt: at(TUE, '10:00'), endsAt: at(TUE, '11:00'), note: 'urgent' } as Ev],
      [],
    );
    const actions: VoiceAction[] = [];
    const { content } = await executeToolCall(
      'create_event',
      JSON.stringify({ title: 'Lunch with Dana', startsAt: at(TUE, '10:30'), endsAt: at(TUE, '11:30'), note: 'just coffee' }),
      input(snapshot),
      actions,
    );
    const r = JSON.parse(content);
    expect(r.ok).toBe(false);
    expect(r.error).toContain('Dentist');
    expect(r.priorities.existing).toMatchObject({ title: 'Dentist', priority: 'High' });
    expect(r.priorities.existing.firmness).toContain('hard to move');
    expect(r.priorities.new).toMatchObject({ title: 'Lunch with Dana', note: 'just coffee' });
    expect(r.instruction).toContain('which of the two you would keep');
    // Only the on-screen offer of other times; nothing is created, moved or deleted.
    expect(actions.map((a) => a.tool)).toEqual(['offer_times']);
  });

  it('a clash with nothing known about either side still says so honestly', () => {
    const facts = clashPriorities(priorityFacts({ title: 'A' }, 'event'), priorityFacts({ title: 'B' }, 'task'));
    expect(facts.priorities.existing.priority).toBeUndefined();
    expect(facts.recommendation).toContain('Say that you do not know the priority');
  });

  it('eventPriorityHint reads English and Hebrew', () => {
    expect(eventPriorityHint('חשוב', 'x')).toBe('High');
    expect(eventPriorityHint('[High] bring papers', 'x')).toBe('High');
    expect(eventPriorityHint(null, 'Urgent call')).toBe('High');
    expect(eventPriorityHint('coffee', 'Lunch')).toBeUndefined();
  });
});
