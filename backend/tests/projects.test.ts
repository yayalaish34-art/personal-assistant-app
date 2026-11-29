/**
 * Projects: a plan whose tasks wait on each other. The ordering, the dates and
 * the cascade are worked out in code; the model only reports what came back.
 */
import { describe, it, expect } from 'vitest';
import {
  executeToolCall,
  describeSnapshot,
  type Snapshot,
  type VoiceAction,
  type VoiceTurnInput,
} from '../src/modules/voice/agent.js';
import { topoSort } from '../src/modules/voice/projects.js';
import { actionsOf, describeChanges, WRITE_TOOLS } from '../../frontend/src/lib/pendingChanges';
import { projectContext, taskPriority, waitingFor } from '../../frontend/src/lib/projects';

const ZONE = 'Asia/Jerusalem';
// Sun 2026-11-29 10:00 in Jerusalem (UTC+2 in winter).
const NOW = new Date('2026-11-29T08:00:00Z');

type SnapTask = Snapshot['tasks'][number];
const task = (over: Partial<SnapTask> & { id: string; title: string }): SnapTask =>
  ({ isDone: false, postponeCount: 0, ...over }) as SnapTask;

function snapshot(over: Partial<Snapshot> = {}): Snapshot {
  return {
    tasks: [],
    events: [],
    shopping: [],
    money: [],
    debts: [],
    budgets: {},
    currency: 'ILS',
    ...over,
  } as Snapshot;
}

async function call(name: string, args: Record<string, unknown>, snap: Snapshot = snapshot()) {
  const input: VoiceTurnInput = {
    text: '',
    language: 'en',
    timezone: ZONE,
    now: NOW,
    history: [],
    snapshot: snap,
  };
  const actions: VoiceAction[] = [];
  const { content } = await executeToolCall(name, JSON.stringify(args), input, actions);
  return { result: JSON.parse(content), actions };
}

/** Local hour:minute of an ISO instant, in Jerusalem. */
function clock(iso: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: ZONE, hour: '2-digit', minute: '2-digit', hour12: false }).format(
    new Date(iso),
  );
}
const ms = (iso: string) => Date.parse(iso);
const created = (actions: VoiceAction[]) => actions.filter((a) => a.tool === 'create_task').map((a) => a.arguments);

describe('create_project — order', () => {
  it('puts what a task waits for before it, whatever order they were listed in', async () => {
    const { result, actions } = await call('create_project', {
      title: 'Launch',
      tasks: [
        { key: 'ship', title: 'Ship', dependsOn: ['retest'] },
        { key: 'retest', title: 'Retest', dependsOn: ['fixes'] },
        { key: 'fixes', title: 'Send fixes' },
      ],
    });
    expect(result.ok).toBe(true);
    expect(actions.map((a) => a.tool)).toEqual(['create_project', 'create_task', 'create_task', 'create_task']);
    const tasks = created(actions);
    expect(tasks.map((t) => t.title)).toEqual(['Send fixes', 'Retest', 'Ship']);
    // Each task points at the ids of the ones before it, and all at the project.
    const [fixes, retest, ship] = tasks;
    expect(retest!.dependsOn).toEqual([fixes!.taskId]);
    expect(ship!.dependsOn).toEqual([retest!.taskId]);
    expect(fixes!.dependsOn).toBeUndefined();
    const projectId = actions[0]!.arguments.projectId;
    expect(typeof projectId).toBe('string');
    for (const t of tasks) expect(t.projectId).toBe(projectId);
    expect(new Set(tasks.map((t) => t.taskId)).size).toBe(3);
    expect(actions[0]!.arguments.taskCount).toBe(3);
  });

  it('topoSort keeps the order given when nothing forces another', () => {
    const r = topoSort(
      [{ id: 'a', d: [] as string[] }, { id: 'b', d: ['c'] }, { id: 'c', d: [] }, { id: 'd', d: [] }],
      (x) => x.id,
      (x) => x.d,
    );
    expect(r.ok && r.order.map((x) => x.id)).toEqual(['a', 'c', 'b', 'd']);
  });
});

describe('create_project — refusals', () => {
  it('refuses a loop and names the tasks in it', async () => {
    const { result, actions } = await call('create_project', {
      title: 'Loop',
      tasks: [
        { key: 'a', title: 'Alpha', dependsOn: ['b'] },
        { key: 'b', title: 'Beta', dependsOn: ['a'] },
      ],
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('Alpha');
    expect(result.error).toContain('Beta');
    expect(result.error).toContain('loop');
    expect(actions).toHaveLength(0);
  });

  it('refuses a task that waits for itself, for a key that is not there, and a repeated key', async () => {
    for (const tasks of [
      [{ key: 'a', title: 'A', dependsOn: ['a'] }],
      [{ key: 'a', title: 'A', dependsOn: ['zzz'] }],
      [{ key: 'a', title: 'A' }, { key: 'a', title: 'B' }],
    ]) {
      const { result, actions } = await call('create_project', { title: 'P', tasks });
      expect(result.ok).toBe(false);
      expect(actions).toHaveLength(0);
    }
  });

  it('refuses a second project with the same name', async () => {
    const snap = snapshot({ projects: [{ id: 'p1', title: 'Launch' }] });
    const { result, actions } = await call('create_project', { title: ' launch ', tasks: [{ key: 'a', title: 'A' }] }, snap);
    expect(result.ok).toBe(false);
    expect(actions).toHaveLength(0);
  });
});

describe('create_project — dates', () => {
  it('moves a task later when it was asked for before what it waits for', async () => {
    const { result, actions } = await call('create_project', {
      title: 'Launch',
      tasks: [
        { key: 'fixes', title: 'Send fixes', dueAt: '2026-12-03T10:00:00+02:00' },
        { key: 'retest', title: 'Retest', dueAt: '2026-12-01T10:00:00+02:00', dependsOn: ['fixes'] },
      ],
    });
    const [fixes, retest] = created(actions);
    expect(fixes!.dueAt).toBe('2026-12-03T10:00:00+02:00');
    expect(ms(retest!.dueAt as string)).toBeGreaterThanOrEqual(ms(fixes!.dueAt as string));
    expect(result.adjustments).toHaveLength(1);
    expect(result.adjustments[0]).toContain('Retest');
    expect(result.adjustments[0]).toContain('Send fixes');
  });

  it('leaves a task that already fits alone, and says nothing about it', async () => {
    const { result, actions } = await call('create_project', {
      title: 'Launch',
      tasks: [
        { key: 'fixes', title: 'Send fixes', dueAt: '2026-12-03T10:00:00+02:00' },
        { key: 'retest', title: 'Retest', dueAt: '2026-12-05T10:00:00+02:00', dependsOn: ['fixes'] },
      ],
    });
    expect(created(actions)[1]!.dueAt).toBe('2026-12-05T10:00:00+02:00');
    expect(result.adjustments).toEqual([]);
  });

  it('puts a task after what it waits for PLUS its own length', async () => {
    const { actions } = await call('create_project', {
      title: 'Launch',
      tasks: [
        // 10:00–12:00, so due at 12:00.
        { key: 'fixes', title: 'Fixes', dueAt: '2026-12-03T12:00:00+02:00', durationMinutes: 120 },
        // Asked for 11:00 (a block 10:00–11:00, on top of the fixes).
        { key: 'retest', title: 'Retest', dueAt: '2026-12-03T11:00:00+02:00', durationMinutes: 60, dependsOn: ['fixes'] },
      ],
    });
    const [fixes, retest] = created(actions);
    expect(ms(retest!.dueAt as string)).toBeGreaterThanOrEqual(ms(fixes!.dueAt as string) + 60 * 60_000);
    expect(retest!.durationMinutes).toBe(60);
  });

  it('moves a task that has only a day to the day of what it waits for', async () => {
    const { actions } = await call('create_project', {
      title: 'Launch',
      tasks: [
        { key: 'a', title: 'A', dueAt: '2026-12-03T00:00:00+02:00' },
        { key: 'b', title: 'B', dueAt: '2026-12-01T00:00:00+02:00', dependsOn: ['a'] },
      ],
    });
    expect(created(actions)[1]!.dueAt).toBe('2026-12-03T00:00:00+02:00');
  });

  it('gives a task with no date the day of what it waits for, and says so', async () => {
    const { result, actions } = await call('create_project', {
      title: 'Launch',
      tasks: [
        { key: 'a', title: 'A', dueAt: '2026-12-03T00:00:00+02:00' },
        { key: 'b', title: 'B', dependsOn: ['a'] },
      ],
    });
    expect(created(actions)[1]!.dueAt).toBe('2026-12-03T00:00:00+02:00');
    expect(result.adjustments[0]).toContain('no date');
  });

  it('leaves a task with no date, no length and nothing to wait for undated', async () => {
    const { actions } = await call('create_project', { title: 'P', tasks: [{ key: 'a', title: 'A' }] });
    expect(created(actions)[0]!.dueAt).toBeUndefined();
  });

  it('never gives every task the same time: tasks with a length get different free blocks', async () => {
    const { actions } = await call('create_project', {
      title: 'Launch',
      tasks: ['a', 'b', 'c', 'd', 'e'].map((k) => ({ key: k, title: `Task ${k}`, durationMinutes: 60 })),
    });
    const dues = created(actions).map((t) => t.dueAt as string);
    expect(dues.every(Boolean)).toBe(true);
    expect(new Set(dues).size).toBe(5);
    for (const d of dues) {
      const [h] = clock(d).split(':').map(Number);
      expect(h).toBeGreaterThanOrEqual(10); // a 60-minute block ends after it opens at 09:00
      expect(h).toBeLessThanOrEqual(21);
    }
    // The blocks do not overlap one another.
    const ends = dues.map(ms).sort((x, y) => x - y);
    for (let i = 1; i < ends.length; i++) expect(ends[i]! - ends[i - 1]!).toBeGreaterThanOrEqual(60 * 60_000);
  });

  it('places a block round a meeting rather than on it', async () => {
    const snap = snapshot({
      events: [
        { id: 'e1', title: 'Standup', startsAt: '2026-12-01T09:00:00+02:00', endsAt: '2026-12-01T12:00:00+02:00' },
      ],
    });
    const { actions } = await call(
      'create_project',
      { title: 'P', tasks: [{ key: 'a', title: 'A', durationMinutes: 60, dueAt: '2026-12-01T10:00:00+02:00' }] },
      snap,
    );
    const due = created(actions)[0]!.dueAt as string;
    // Block start = due − 60 min: not inside 09:00–12:00.
    const start = ms(due) - 60 * 60_000;
    expect(start >= ms('2026-12-01T12:00:00+02:00') || ms(due) <= ms('2026-12-01T09:00:00+02:00')).toBe(true);
  });

  it('flags a deadline that the plan falls after', async () => {
    const { result } = await call('create_project', {
      title: 'Launch',
      deadline: '2026-12-02',
      tasks: [
        { key: 'a', title: 'Fixes', dueAt: '2026-12-01T10:00:00+02:00' },
        { key: 'b', title: 'Ship', dueAt: '2026-12-05T10:00:00+02:00', dependsOn: ['a'] },
      ],
    });
    expect(result.deadlineAtRisk).toBe(true);
    expect(result.dueAfterDeadline).toEqual(['Ship']);
  });
});

// A launch plan: fixes → retest → recruit (a day, no hour) → ship.
function plan(over: Partial<Record<string, Partial<SnapTask>>> = {}): Snapshot {
  const t = (id: string, title: string, dueAt: string, extra: Partial<SnapTask> = {}) =>
    task({ id, title, dueAt, projectId: 'p1', ...extra, ...(over[id] ?? {}) });
  return snapshot({
    projects: [{ id: 'p1', title: 'Launch', deadline: '2026-12-20' }],
    tasks: [
      t('fixes', 'Send fixes', '2026-12-03T10:00:00+02:00'),
      t('retest', 'Retest', '2026-12-04T10:00:00+02:00', { dependsOn: ['fixes'] }),
      t('recruit', 'Recruit testers', '2026-12-05T00:00:00+02:00', { dependsOn: ['retest'] }),
      t('ship', 'Ship', '2026-12-19T10:00:00+02:00', { dependsOn: ['recruit'] }),
    ],
  });
}

describe('delay_task — the cascade', () => {
  it('moves every task that waits on it by the same amount, and lists each move', async () => {
    const { result, actions } = await call('delay_task', { id: 'fixes', matchTitle: 'Send fixes', days: 3 }, plan());
    expect(result.ok).toBe(true);
    expect(result.delayed.title).toBe('Send fixes');
    expect(result.moved.map((m: { title: string }) => m.title)).toEqual(['Retest', 'Recruit testers']);
    // The one far enough away still fits and stays.
    expect(result.stillFit).toEqual(['Ship']);
    expect(actions.map((a) => a.tool)).toEqual(['update_task', 'update_task', 'update_task']);
    expect(actions.map((a) => a.arguments.id)).toEqual(['fixes', 'retest', 'recruit']);
    expect(actions[0]!.arguments.dueAt).toBe('2026-12-06T10:00:00+02:00');
    expect(actions[1]!.arguments.dueAt).toBe('2026-12-07T10:00:00+02:00');
    // A task with only a day moves by days and stays a day.
    expect(actions[2]!.arguments.dueAt).toBe('2026-12-08T00:00:00+02:00');
    // Dependents are marked as carried along, the task itself is not.
    expect(actions[0]!.arguments.cascade).toBeUndefined();
    expect(actions[1]!.arguments.cascade).toBe(true);
    // Each row names the entry it moves.
    expect(actions[1]!.arguments.matchTitle).toBe('Retest');
    expect(result.deadline).toEqual({ date: '2026-12-20', atRisk: false });
    expect(result.moved[0]).toMatchObject({ from: expect.stringContaining('Dec'), to: expect.stringContaining('Dec') });
  });

  it('leaves a dependent that still fits where it is', async () => {
    const { result, actions } = await call('delay_task', { id: 'fixes', matchTitle: 'Send fixes', days: 1 }, plan());
    // Fixes now 4 Dec 10:00, which is exactly when Retest is due: still fits.
    expect(result.moved).toEqual([]);
    expect(result.stillFit).toEqual(['Retest', 'Recruit testers', 'Ship']);
    expect(actions).toHaveLength(1);
    expect(actions[0]!.arguments.id).toBe('fixes');
  });

  it('flags the deadline when the chain now runs past it', async () => {
    const { result } = await call('delay_task', { id: 'fixes', matchTitle: 'Send fixes', days: 20 }, plan());
    expect(result.deadline.atRisk).toBe(true);
    expect(result.deadline.dueAfterDeadline).toEqual(
      expect.arrayContaining(['Send fixes', 'Retest', 'Recruit testers', 'Ship']),
    );
    expect(result.moved.map((m: { title: string }) => m.title)).toEqual(['Retest', 'Recruit testers', 'Ship']);
  });

  it('accepts an exact new time and moves dependents by the same span', async () => {
    const { result, actions } = await call(
      'delay_task',
      { id: 'fixes', matchTitle: 'Send fixes', newDueAt: '2026-12-04T16:00:00+02:00' },
      plan(),
    );
    // +30 hours: Retest (4 Dec 10:00) must come after 16:00 on the 4th.
    expect(ms(actions[1]!.arguments.dueAt as string)).toBeGreaterThanOrEqual(ms('2026-12-04T16:00:00+02:00'));
    expect(result.moved[0].title).toBe('Retest');
  });

  it('does not touch a dependent that is already done', async () => {
    const { result, actions } = await call(
      'delay_task',
      { id: 'fixes', matchTitle: 'Send fixes', days: 3 },
      plan({ retest: { isDone: true } }),
    );
    expect(actions.map((a) => a.arguments.id)).not.toContain('retest');
    expect(result.moved.map((m: { title: string }) => m.title)).not.toContain('Retest');
  });

  it('refuses without a date to push, a hallucinated id, a wrong title, and a "delay" that is earlier', async () => {
    const noDate = plan({ fixes: { dueAt: null } });
    expect((await call('delay_task', { id: 'fixes', matchTitle: 'Send fixes', days: 2 }, noDate)).result.ok).toBe(false);
    const ghost = await call('delay_task', { id: 'nope', matchTitle: 'Send fixes', days: 2 }, plan());
    expect(ghost.result.ok).toBe(false);
    expect(ghost.actions).toHaveLength(0);
    const wrong = await call('delay_task', { id: 'fixes', matchTitle: 'Something else', days: 2 }, plan());
    expect(wrong.result.ok).toBe(false);
    expect(wrong.actions).toHaveLength(0);
    const earlier = await call(
      'delay_task',
      { id: 'fixes', matchTitle: 'Send fixes', newDueAt: '2026-12-02T10:00:00+02:00' },
      plan(),
    );
    expect(earlier.result.ok).toBe(false);
    expect(earlier.actions).toHaveLength(0);
    // Exactly one of days / newDueAt.
    const both = await call('delay_task', { id: 'fixes', matchTitle: 'Send fixes' }, plan());
    expect(both.result.ok).toBe(false);
  });
});

describe('project_status', () => {
  function status(): Snapshot {
    return snapshot({
      projects: [{ id: 'p1', title: 'Launch', deadline: '2026-12-20' }],
      tasks: [
        task({ id: 'a', title: 'Design', projectId: 'p1', isDone: true, dueAt: '2026-11-25T10:00:00+02:00' }),
        task({ id: 'b', title: 'Build', projectId: 'p1', dependsOn: ['a'], dueAt: '2026-12-05T10:00:00+02:00', durationMinutes: 240 }),
        task({ id: 'c', title: 'Test', projectId: 'p1', dependsOn: ['b'], dueAt: '2026-12-08T10:00:00+02:00', durationMinutes: 120 }),
        task({ id: 'd', title: 'Write docs', projectId: 'p1', dependsOn: ['a'], dueAt: '2026-12-06T10:00:00+02:00' }),
        task({ id: 'x', title: 'Unrelated', dueAt: '2026-12-06T10:00:00+02:00' }),
      ],
    });
  }

  it('finds the critical path among what is still to do, and what can start now', async () => {
    const { result } = await call('project_status', { projectId: 'p1' }, status());
    expect(result.ok).toBe(true);
    expect(result.done).toBe(1);
    expect(result.open).toBe(3);
    expect(result.criticalPath).toEqual(['Build', 'Test']);
    expect(result.criticalPathMinutes).toBe(360);
    expect(result.readyToStart).toEqual(['Build', 'Write docs']);
    expect(result.tasks.map((t: { title: string }) => t.title)).toEqual(['Design', 'Build', 'Test', 'Write docs']);
    expect(result.atRisk).toBe(false);
  });

  it('shows the tasks on screen as a checklist in order, marking the critical ones', async () => {
    const { actions } = await call('project_status', { title: 'launch' }, status());
    const card = actions.find((a) => a.tool === 'present_checklist')!;
    const items = card.arguments.items as { id: string; checked: boolean; detail: string }[];
    expect(items.map((i) => i.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(items[0]!.checked).toBe(true);
    expect(items.find((i) => i.id === 'c')!.detail).toContain('critical path');
    expect(items.find((i) => i.id === 'c')!.detail).toContain('Build');
    expect(items.find((i) => i.id === 'd')!.detail).not.toContain('critical');
  });

  it('is at risk when a task falls after the deadline, or an overdue one holds others up', async () => {
    const late = status();
    late.projects = [{ id: 'p1', title: 'Launch', deadline: '2026-12-07' }];
    const r1 = (await call('project_status', { projectId: 'p1' }, late)).result;
    expect(r1.atRisk).toBe(true);
    expect(r1.atRiskBecause[0]).toContain('Test');

    const overdue = status();
    overdue.tasks[1] = task({ ...overdue.tasks[1]!, dueAt: '2026-11-27T10:00:00+02:00' });
    const r2 = (await call('project_status', { projectId: 'p1' }, overdue)).result;
    expect(r2.atRisk).toBe(true);
    expect(r2.overdue).toEqual(['Build']);
  });

  it('says so when there is no such project', async () => {
    const { result, actions } = await call('project_status', { title: 'Wedding' }, status());
    expect(result.ok).toBe(false);
    expect(actions).toHaveLength(0);
  });
});

describe('what she is told about projects', () => {
  it('shows a task its project, its length, its priority and what it waits for', () => {
    const text = describeSnapshot(plan({ retest: { priority: 'High', durationMinutes: 90 } }), ZONE, NOW);
    expect(text).toContain('PROJECTS');
    expect(text).toContain('Launch');
    const line = text.split('\n').find((l) => l.includes('[retest]'))!;
    expect(line).toContain('priority High');
    expect(line).toContain('90 min');
    expect(line).toContain('project "Launch"');
    expect(line).toContain('waits for "Send fixes"');
  });

  it('does not list a finished task as something still waited for', () => {
    const text = describeSnapshot(plan({ fixes: { isDone: true } }), ZONE, NOW);
    const line = text.split('\n').find((l) => l.includes('[retest]'))!;
    expect(line).not.toContain('waits for');
  });
});

// ─── The phone's side ───────────────────────────────────────────────────────

const t = (key: string, vars?: Record<string, string | number>) => (vars ? `${key}:${JSON.stringify(vars)}` : key);

describe('the approval card for a project', () => {
  it('collapses a project and its tasks into one row with the tasks listed under it', async () => {
    const { actions } = await call('create_project', {
      title: 'Launch',
      deadline: '2026-12-20',
      tasks: [
        { key: 'fixes', title: 'Send fixes', dueAt: '2026-12-03T10:00:00+02:00' },
        { key: 'retest', title: 'Retest', dependsOn: ['fixes'] },
        { key: 'ship', title: 'Ship', dependsOn: ['retest'] },
      ],
    });
    let n = 0;
    const items = describeChanges(actions, () => `k${++n}`, t, 'en-GB');
    expect(items).toHaveLength(1);
    const row = items[0]!;
    expect(row.verb).toBe('project.newProject');
    expect(row.title).toBe('Launch');
    expect(row.detail).toContain('project.tasks');
    expect(row.detail).toContain('"count":3');
    expect(row.detail).toContain('project.by');
    expect(row.section).toBe('tasks');
    expect(row.lines).toHaveLength(3);
    expect(row.lines![0]).toContain('Send fixes');
    expect(row.lines![1]).toContain('project.waitsFor');
    expect(row.lines![1]).toContain('Send fixes');
    // Approving the row saves the project and every task; the writes are all held.
    expect(actionsOf(items)).toHaveLength(4);
    for (const a of actions) expect(WRITE_TOOLS.has(a.tool)).toBe(true);
  });

  it('keeps a lone task of another project as its own row', () => {
    const items = describeChanges(
      [{ tool: 'create_task', arguments: { title: 'Loose', projectId: 'unknown' } }],
      () => 'k',
      t,
      'en-GB',
    );
    expect(items).toHaveLength(1);
    expect(items[0]!.verb).toBe('pending.newTask');
  });

  it('lists each move of a delay as its own row', async () => {
    const { actions } = await call('delay_task', { id: 'fixes', matchTitle: 'Send fixes', days: 3 }, plan());
    let n = 0;
    const items = describeChanges(
      actions,
      () => `k${++n}`,
      t,
      'en-GB',
      { fixes: { title: 'Send fixes', startsAt: '2026-12-03T10:00:00+02:00', isTask: true } },
    );
    expect(items.map((i) => i.title)).toEqual(['Send fixes', 'Retest', 'Recruit testers']);
    expect(items.every((i) => i.verb === 'pending.changeTask')).toBe(true);
    expect(items[0]!.detail).toContain('→');
  });
});

describe('priority and links on the phone', () => {
  it('reads priority from the field, and from the old note prefix when there is no field', () => {
    expect(taskPriority({ priority: 'High', notes: null })).toBe('High');
    expect(taskPriority({ notes: '[Medium] call the bank' })).toBe('Medium');
    expect(taskPriority({ priority: 'Low', notes: '[High] stale prefix' })).toBe('Low');
    expect(taskPriority({ notes: 'no prefix [High]' })).toBeNull();
    expect(taskPriority({})).toBeNull();
  });

  it('says what a task waits for, leaving out what is already done', () => {
    const all = [
      { id: 'a', title: 'Fixes', isDone: true },
      { id: 'b', title: 'Retest', isDone: false },
      { id: 'c', title: 'Ship', dependsOn: ['a', 'b'], projectId: 'p1' },
    ];
    expect(waitingFor(all[2]!, all).map((x) => x.title)).toEqual(['Retest']);
    expect(projectContext(all[2]!, all, [{ id: 'p1', title: 'Launch', createdAt: '' }])).toEqual({
      project: 'Launch',
      waitsFor: ['Retest'],
    });
    expect(projectContext({ id: 'z', title: 'Z' }, all, [])).toEqual({ project: null, waitsFor: [] });
  });
});
