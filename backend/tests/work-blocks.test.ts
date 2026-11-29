import { describe, expect, it } from 'vitest';

import {
  ACTION_TOOLS,
  buildSystemPrompt,
  executeToolCall,
  profileSchema,
  type Snapshot,
  type VoiceAction,
  type VoiceTurnInput,
} from '../src/modules/voice/agent.js';
import { blockSizes, blockTitle, placeOpenTasks, buildWeek, lengthLabel } from '../src/modules/voice/planning.js';
import { actionsOf, describeChanges, WRITE_TOOLS } from '../../frontend/src/lib/pendingChanges';
import { en } from '../../frontend/src/lib/i18n/en';
import { he } from '../../frontend/src/lib/i18n/he';

// "I need four hours for the client deck before Thursday" used to get three
// invented slots, one on top of a meeting. The blocks are now found in code
// with the same availability engine as "when am I free?", land on ONE row of
// the approval card, and a week is read the same way.

const ZONE = 'Asia/Jerusalem';
// Sunday 29 Nov 2026, 08:00 in Jerusalem (UTC+2).
const NOW = new Date('2026-11-29T08:00:00+02:00');

const at = (day: string, hhmm: string) => `${day}T${hhmm}:00+02:00`;
const SUN = '2026-11-29';
const MON = '2026-11-30';
const TUE = '2026-12-01';
const WED = '2026-12-02';
const THU = '2026-12-03';

type Ev = Snapshot['events'][number];
type Task = Snapshot['tasks'][number];

const snap = (events: Ev[] = [], tasks: Task[] = []): Snapshot =>
  ({ tasks, events, shopping: [], money: [], debts: [], budgets: {}, currency: 'ILS' }) as Snapshot;

const input = (snapshot: Snapshot, over: Partial<VoiceTurnInput> = {}): VoiceTurnInput => ({
  text: '',
  language: 'en',
  timezone: ZONE,
  now: NOW,
  history: [],
  snapshot,
  profile: profileSchema.parse({ workStartHour: 9, workEndHour: 18, bufferMinutes: 15, sleepStartHour: 23, sleepEndHour: 7 }),
  ...over,
});

async function call(name: string, args: Record<string, unknown>, snapshot: Snapshot, over: Partial<VoiceTurnInput> = {}) {
  const actions: VoiceAction[] = [];
  const { content } = await executeToolCall(name, JSON.stringify(args), input(snapshot, over), actions);
  return { result: JSON.parse(content), actions };
}

const ev = (id: string, title: string, day: string, from: string, to: string): Ev => ({
  id,
  title,
  startsAt: at(day, from),
  endsAt: at(day, to),
});

/** Local "YYYY-MM-DD HH:MM" of an ISO instant. */
const local = (iso: string) => {
  const d = new Date(iso);
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: ZONE }).format(d);
  const time = new Intl.DateTimeFormat('en-GB', { timeZone: ZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
  return { day, time };
};

describe('plan_work_blocks', () => {
  it('splits four hours into four one-hour blocks before the deadline, on separate days', async () => {
    const { result, actions } = await call(
      'plan_work_blocks',
      { title: 'Client presentation', totalMinutes: 240, deadline: THU },
      snap([ev('m1', 'Standup', SUN, '10:00', '10:30')]),
    );
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(result.unplacedMinutes).toBe(0);
    expect(actions).toHaveLength(4);
    expect(actions.every((a) => a.tool === 'create_event')).toBe(true);

    const days = actions.map((a) => local(String(a.arguments.startsAt)).day);
    // The first pass puts one block on each day before it doubles up.
    expect(new Set(days).size).toBe(4);
    for (const a of actions) {
      const s = local(String(a.arguments.startsAt));
      const e = local(String(a.arguments.endsAt));
      expect(s.day <= THU).toBe(true);
      // Inside the working hours from the profile, on the hour or half hour.
      expect(s.time >= '09:00' && e.time <= '18:00').toBe(true);
      expect(['00', '30']).toContain(s.time.slice(3));
      expect(Date.parse(String(a.arguments.endsAt)) - Date.parse(String(a.arguments.startsAt))).toBe(60 * 60_000);
    }
    expect(actions.map((a) => a.arguments.title)).toEqual(
      [1, 2, 3, 4].map((n) => blockTitle('Client presentation', n, 4)),
    );
    // All four share one id so the card can make them one row.
    expect(new Set(actions.map((a) => a.arguments.workBlockId)).size).toBe(1);
    expect(result.instruction).toContain('ONE row');
  });

  it('keeps clear of meetings and the buffer around them', async () => {
    const { actions } = await call(
      'plan_work_blocks',
      { title: 'Report', totalMinutes: 120, blockMinutes: 60, deadline: SUN },
      // Sunday: a meeting 09:00-12:00, so nothing may start before the buffer ends at 12:15 → 12:30.
      snap([ev('m1', 'Workshop', SUN, '09:00', '12:00')]),
    );
    const starts = actions.map((a) => local(String(a.arguments.startsAt)).time).sort();
    expect(starts[0]! >= '12:30').toBe(true);
  });

  it('never goes into sleep, and stays inside the hours it was given', async () => {
    const { result, actions } = await call(
      'plan_work_blocks',
      { title: 'Night owl', totalMinutes: 60, earliestHour: 19, latestHour: 24, deadline: MON },
      snap(),
      { profile: profileSchema.parse({ sleepStartHour: 22, sleepEndHour: 7, bufferMinutes: 0 }) },
    );
    expect(result.ok).toBe(true);
    const s = local(String(actions[0]!.arguments.startsAt));
    const e = local(String(actions[0]!.arguments.endsAt));
    // Sleep starts at 22:00, so the block has to end by then even though 24 was allowed.
    expect(s.time >= '19:00' && e.time <= '22:00').toBe(true);
  });

  it('places what fits and says how much did not', async () => {
    // Only Sunday 12:00-18:00 is free before the deadline (Sunday itself), and it is 6 hours: ask for 8.
    const { result, actions } = await call(
      'plan_work_blocks',
      { title: 'Big job', totalMinutes: 480, blockMinutes: 120, deadline: SUN },
      snap([ev('m1', 'Away', SUN, '09:00', '12:00')]),
    );
    expect(result.ok).toBe(true);
    expect(result.unplacedMinutes).toBeGreaterThan(0);
    expect(result.placedMinutes + result.unplacedMinutes).toBe(480);
    expect(actions.length).toBeLessThan(4);
    expect(result.instruction).toContain('NOT everything fit');
  });

  it('prepares nothing when nothing fits', async () => {
    const { result, actions } = await call(
      'plan_work_blocks',
      { title: 'Impossible', totalMinutes: 60, deadline: SUN },
      snap([ev('m1', 'All day', SUN, '08:00', '23:00')]),
    );
    expect(result.ok).toBe(false);
    expect(actions).toHaveLength(0);
    expect(result.instruction).toContain('later deadline');
  });

  it('refuses a deadline that has passed or is not a date', async () => {
    const past = await call('plan_work_blocks', { title: 'X', totalMinutes: 60, deadline: '2026-11-01' }, snap());
    expect(past.result.ok).toBe(false);
    expect(past.actions).toHaveLength(0);
    const bad = await call('plan_work_blocks', { title: 'X', totalMinutes: 60, deadline: 'soon' }, snap());
    expect(bad.result.ok).toBe(false);
  });

  it('does not plan the same job twice', async () => {
    const { result, actions } = await call(
      'plan_work_blocks',
      { title: 'Client presentation', totalMinutes: 120 },
      snap([ev('b1', 'Client presentation (1/2)', MON, '10:00', '11:00'), ev('b2', 'Client presentation (2/2)', TUE, '10:00', '11:00')]),
    );
    expect(result.ok).toBe(false);
    expect(result.error).toContain('already has 2 work block');
    expect(actions).toHaveLength(0);
  });

  it('rejects arguments that are not sane', async () => {
    const { result } = await call('plan_work_blocks', { title: 'X', totalMinutes: 5 }, snap());
    expect(result.ok).toBe(false);
    expect(result.error).toBe('Invalid arguments');
  });

  it('in Hebrew, hands over the times as they are said', async () => {
    const { result } = await call('plan_work_blocks', { title: 'מצגת', totalMinutes: 60, deadline: SUN }, snap(), { language: 'he' });
    expect(result.ok).toBe(true);
    expect(result.blocks[0].spokenStart).toMatch(/בבוקר|בצהריים|אחר הצהריים|בערב/);
    expect(result.blocks[0].spokenStart).not.toMatch(/\d/);
  });
});

describe('the blocks on the approval card', () => {
  const t = (key: string, vars?: Record<string, string | number>) =>
    (en[key as keyof typeof en] ?? key).replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(vars?.[k] ?? ''));

  it('is ONE row: "Work blocks · Client presentation · 4 × 1h · Sun …"', async () => {
    const { actions } = await call('plan_work_blocks', { title: 'Client presentation', totalMinutes: 240, deadline: THU }, snap());
    let n = 0;
    const items = describeChanges(actions, () => `k${++n}`, t, 'en-GB');
    expect(items).toHaveLength(1);
    const row = items[0]!;
    expect(row.verb).toBe('Work blocks');
    expect(row.title).toBe('Client presentation');
    expect(row.section).toBe('calendar');
    expect(row.detail).toMatch(/^4 × 1h · Sun \d\d:\d\d, Mon \d\d:\d\d, Tue \d\d:\d\d, Wed \d\d:\d\d$/);
    // Approving the row saves every block, and every one is a write held for approval.
    expect(actionsOf(items)).toHaveLength(4);
    for (const a of actionsOf(items)) expect(WRITE_TOOLS.has(a.tool)).toBe(true);
  });

  it('lists the first four and an ellipsis when there are more', () => {
    const blocks = Array.from({ length: 6 }, (_, i) => ({
      tool: 'create_event',
      arguments: {
        title: `Job (${i + 1}/6)`,
        workBlockId: 'w',
        workBlockTitle: 'Job',
        startsAt: at(`2026-12-0${i + 1}`, '10:00'),
        endsAt: at(`2026-12-0${i + 1}`, '10:45'),
      },
    }));
    const [row] = describeChanges(blocks, () => 'k', t, 'en-GB');
    expect(row!.detail?.startsWith('6 × 45 min · ')).toBe(true);
    expect(row!.detail?.endsWith(', …')).toBe(true);
  });

  it('a different event next to the blocks keeps its own row', () => {
    const items = describeChanges(
      [
        { tool: 'create_event', arguments: { title: 'Dentist', startsAt: at(TUE, '08:00'), endsAt: at(TUE, '09:00') } },
        { tool: 'create_event', arguments: { title: 'Job (1/1)', workBlockId: 'w', workBlockTitle: 'Job', startsAt: at(TUE, '10:00'), endsAt: at(TUE, '11:00') } },
      ],
      (() => { let n = 0; return () => `k${++n}`; })(),
      t,
      'en-GB',
    );
    expect(items.map((i) => i.title)).toEqual(['Dentist', 'Job']);
  });

  it('has words in both languages', () => {
    for (const key of ['workblocks.verb', 'workblocks.count', 'workblocks.hours', 'workblocks.min']) {
      expect(en[key as keyof typeof en], key).toBeTruthy();
      expect(he[key as keyof typeof he], key).toBeTruthy();
    }
  });
});

describe('small pieces', () => {
  it('blockSizes: whole blocks, then the remainder', () => {
    expect(blockSizes(240, 60)).toEqual([60, 60, 60, 60]);
    expect(blockSizes(150, 60)).toEqual([60, 60, 30]);
    expect(blockSizes(30, 60)).toEqual([30]);
  });
  it('lengthLabel', () => {
    expect(lengthLabel(60)).toBe('1h');
    expect(lengthLabel(90)).toBe('1h30');
    expect(lengthLabel(45)).toBe('45m');
  });
});

// ─── plan_week ──────────────────────────────────────────────────────────────

describe('plan_week', () => {
  const busyTuesday = [
    ev('a', 'Team sync', TUE, '09:00', '10:30'),
    ev('b', 'Client call', TUE, '10:45', '12:00'),
    ev('c', 'Review', TUE, '12:30', '14:00'),
    ev('d', 'Workshop', TUE, '14:15', '16:00'),
    ev('e', 'One to one', TUE, '16:15', '17:15'),
  ];

  it('reads the week in code: events, tasks due, free windows, and an overloaded day', async () => {
    const tasks: Task[] = [
      { id: 't1', title: 'Pay invoice', dueAt: at(WED, '00:00'), isDone: false, postponeCount: 0 },
      { id: 't2', title: 'Old thing', dueAt: at(WED, '11:00'), isDone: true, postponeCount: 0 },
    ];
    const { result, actions } = await call('plan_week', {}, snap([...busyTuesday, ev('s', 'Standup', MON, '09:00', '09:30')], tasks));
    expect(result.ok).toBe(true);
    expect(result.days).toHaveLength(7);
    const tue = result.days.find((d: { date: string }) => d.date === TUE);
    expect(tue.overloaded).toBe(true);
    expect(tue.events).toHaveLength(5);
    const mon = result.days.find((d: { date: string }) => d.date === MON);
    expect(mon.overloaded).toBe(false);
    expect(mon.events[0].title).toBe('Standup');
    expect(mon.freeWindows.length).toBeGreaterThan(0);
    const wed = result.days.find((d: { date: string }) => d.date === WED);
    // The done task is not "due"; the open one is, with no time on it.
    expect(wed.tasksDue.map((t: { title: string }) => t.title)).toEqual(['Pay invoice']);
    expect(wed.tasksDue[0].time).toBeUndefined();
    expect(result.totals.meetings).toBe(6);

    // A summary card is pushed, and the model is told not to draw another.
    const card = actions.find((a) => a.tool === 'present_summary')!;
    expect(card.arguments.title).toBe('Week ahead');
    expect((card.arguments.highlights as string[]).some((h) => h.includes('heavy day'))).toBe(true);
    expect(result.instruction).toContain('ALREADY on screen');
    // A read tool: nothing for the card of approvals.
    expect(actions.every((a) => !WRITE_TOOLS.has(a.tool))).toBe(true);
  });

  it('offers places for undated and overdue tasks, never on an overloaded day', async () => {
    const tasks: Task[] = [
      { id: 'u1', title: 'Write report', dueAt: null, isDone: false, postponeCount: 0, priority: 'High', durationMinutes: 60 },
      { id: 'u2', title: 'Call the bank', dueAt: null, isDone: false, postponeCount: 0 },
      { id: 'o1', title: 'Overdue form', dueAt: at('2026-11-20', '00:00'), isDone: false, postponeCount: 0 },
      { id: 'p1', title: 'In a project', dueAt: null, isDone: false, postponeCount: 0, projectId: 'proj' },
    ];
    const { result } = await call('plan_week', {}, snap(busyTuesday, tasks));
    const ids = result.suggestions.map((s: { taskId: string }) => s.taskId);
    expect(ids).toContain('u1');
    expect(ids).toContain('u2');
    expect(ids).toContain('o1');
    // A task inside a project is the project's business.
    expect(ids).not.toContain('p1');
    expect(result.suggestions.every((s: { day: string }) => !/Tue/.test(s.day))).toBe(true);
    // Highest priority first.
    expect(ids[0]).toBe('u1');
    // A task with a length is due at the end of its block.
    const u1 = result.suggestions.find((s: { taskId: string }) => s.taskId === 'u1');
    const [from, to] = u1.time.split('–');
    expect(u1.dueAt).toContain(`T${to}:`);
    expect(from < to).toBe(true);
    expect(result.instruction).toContain('update_task');
  });

  it('two suggestions never share minutes', async () => {
    const tasks: Task[] = Array.from({ length: 4 }, (_, i) => ({
      id: `u${i}`,
      title: `Task ${i}`,
      dueAt: null,
      isDone: false,
      postponeCount: 0,
    })) as Task[];
    const { result } = await call('plan_week', {}, snap([], tasks));
    const spans = result.suggestions.map((s: { day: string; time: string }) => `${s.day}|${s.time}`);
    expect(new Set(spans).size).toBe(spans.length);
  });

  it('in Hebrew, the events and suggestions carry their spoken times', async () => {
    const { result } = await call('plan_week', {}, snap([ev('s', 'סטנדאפ', MON, '09:45', '10:15')]), { language: 'he' });
    const mon = result.days.find((d: { date: string }) => d.date === MON);
    expect(mon.events[0].spoken).toBe('רבע לעשר בבוקר');
  });

  it('an empty week is said plainly', async () => {
    const { result } = await call('plan_week', {}, snap());
    expect(result.ok).toBe(true);
    expect(result.totals.meetings).toBe(0);
    expect(result.suggestions).toEqual([]);
  });

  it('placeOpenTasks skips overloaded days even when they have room', async () => {
    const week = await buildWeek({ fromDate: SUN, snapshot: snap(busyTuesday), zone: ZONE, nowMs: NOW.getTime() });
    const placed = placeOpenTasks(
      week,
      Array.from({ length: 6 }, (_, i) => ({ id: `x${i}`, title: `T${i}`, isDone: false, postponeCount: 0 })) as Task[],
      ZONE,
      9,
      21,
    );
    expect(placed.length).toBeGreaterThan(0);
    expect(placed.every((p) => p.date !== TUE)).toBe(true);
  });
});

describe('the tools and the prompt', () => {
  it('both tools are on offer and the prompt says when to use them', () => {
    const names = ACTION_TOOLS.map((t) => t.function.name);
    expect(names).toContain('plan_work_blocks');
    expect(names).toContain('plan_week');
    const prompt = buildSystemPrompt({
      language: 'he',
      timezone: ZONE,
      now: NOW,
      snapshot: snap(),
    });
    expect(prompt).toContain('plan_work_blocks');
    expect(prompt).toContain('plan_week');
    expect(prompt).toContain('never create_event once per block');
  });
});
