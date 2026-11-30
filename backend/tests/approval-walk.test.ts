import { describe, expect, it } from 'vitest';

import {
  answerStep,
  askAboutLine,
  describeChanges,
  extendWalk,
  heldResult,
  isDestructiveItem,
  planApprovalWalk,
  readStepAnswer,
  walkCurrent,
  type PendingAction,
  type PendingItem,
} from '../../frontend/src/lib/pendingChanges';

// A card with several distinct changes is never approved by one spoken yes:
// the app goes through the rows one at a time. These pin down the pure part —
// which rows are asked, in what order, and what each answer does.

const t = (key: string) => key;
let n = 0;
const rows = (actions: PendingAction[]): PendingItem[] => describeChanges(actions, () => `k${++n}`, t, 'he-IL');

const dinner: PendingAction = { tool: 'delete_event', arguments: { id: 'e1', matchTitle: 'ארוחת שישי אצל סבתא' } };
const wine: PendingAction = { tool: 'remove_shopping_item', arguments: { matchTitle: 'יין' } };
const cake: PendingAction = { tool: 'remove_shopping_item', arguments: { matchTitle: 'עוגה' } };
const milk: PendingAction = { tool: 'add_shopping_item', arguments: { title: 'חלב' } };
const call: PendingAction = {
  tool: 'create_event',
  arguments: { title: 'שיחה', startsAt: '2026-12-01T10:00:00+02:00', endsAt: '2026-12-01T10:30:00+02:00' },
};

const keys = (items: PendingItem[]) => items.map((i) => i.key);

describe('which cards are gone through one by one', () => {
  it('a single change is answered as a whole, as before', () => {
    const items = rows([dinner]);
    expect(planApprovalWalk(items, keys(items))).toBeNull();
  });

  it('one recurring series is one change', () => {
    const series = ['2026-12-01', '2026-12-03', '2026-12-08'].map(
      (d): PendingAction => ({
        tool: 'create_event',
        arguments: {
          title: 'אימון',
          startsAt: `${d}T19:00:00+02:00`,
          endsAt: `${d}T20:00:00+02:00`,
          seriesId: 's1',
          recurrence: { freq: 'weekly', byWeekday: [2, 4], time: '19:00', durationMinutes: 60 },
        },
      }),
    );
    const items = rows(series);
    expect(items).toHaveLength(1);
    expect(planApprovalWalk(items, keys(items))).toBeNull();
  });

  it('one set of work blocks is one change', () => {
    const blocks = ['2026-12-06', '2026-12-07'].map(
      (d): PendingAction => ({
        tool: 'create_event',
        arguments: {
          title: 'מצגת',
          startsAt: `${d}T10:00:00+02:00`,
          endsAt: `${d}T11:00:00+02:00`,
          workBlockId: 'w1',
        },
      }),
    );
    const items = rows(blocks);
    expect(items).toHaveLength(1);
    expect(planApprovalWalk(items, keys(items))).toBeNull();
  });

  it('the dinner and the groceries are two changes', () => {
    const items = rows([dinner, wine]);
    const walk = planApprovalWalk(items, keys(items));
    expect(walk).not.toBeNull();
    expect(walk!.order).toHaveLength(2);
  });

  it('rows unticked on screen are not asked about, and one left is a single change', () => {
    const items = rows([dinner, wine]);
    expect(planApprovalWalk(items, [items[0]!.key])).toBeNull();
  });
});

describe('the order of the questions', () => {
  it('asks what only adds first, and each removal on its own after', () => {
    const items = rows([dinner, milk, wine, call]);
    const walk = planApprovalWalk(items, keys(items))!;
    expect(walk.order.map((s) => s.destructive)).toEqual([false, false, true, true]);
    // Original order is kept within each kind.
    expect(walk.order.map((s) => s.key)).toEqual([items[1]!.key, items[3]!.key, items[0]!.key, items[2]!.key]);
  });

  it('two similar removals are two questions, never one', () => {
    const items = rows([wine, cake]);
    const walk = planApprovalWalk(items, keys(items))!;
    expect(walk.order).toHaveLength(2);
    expect(items.every(isDestructiveItem)).toBe(true);
  });

  it('an event deletion is destructive and a new event is not', () => {
    const [del, add] = rows([dinner, call]);
    expect(isDestructiveItem(del!)).toBe(true);
    expect(isDestructiveItem(add!)).toBe(false);
  });
});

describe('what each answer does', () => {
  it('a yes approves only the row asked about, a no drops only that row', () => {
    const items = rows([milk, call, wine]);
    const all = keys(items);
    const walk = planApprovalWalk(items, all)!;
    expect(walkCurrent(walk)!.key).toBe(items[0]!.key);

    const a = answerStep(walk, 'yes', all);
    expect(a.selected).toEqual(all);
    expect(a.finished).toBe(false);
    expect(walkCurrent(a.walk)!.key).toBe(items[1]!.key);

    const b = answerStep(a.walk, 'no', a.selected);
    expect(b.selected).toEqual([items[0]!.key, items[2]!.key]);
    expect(b.finished).toBe(false);
    expect(walkCurrent(b.walk)!.key).toBe(items[2]!.key);

    const c = answerStep(b.walk, 'yes', b.selected);
    expect(c.finished).toBe(true);
    expect(c.selected).toEqual([items[0]!.key, items[2]!.key]);
  });

  it('the bug: yes to the dinner does not approve the groceries', () => {
    const items = rows([dinner, wine, cake]);
    const all = keys(items);
    let walk = planApprovalWalk(items, all)!;
    let selected = all;
    // Order: dinner (event), then wine, then cake — all removals, card order.
    const approved = new Set<string>();
    const first = walkCurrent(walk)!;
    expect(first.key).toBe(items[0]!.key);
    approved.add(first.key);
    let step = answerStep(walk, 'yes', selected);
    walk = step.walk;
    selected = step.selected;
    expect(step.finished).toBe(false);
    // The groceries are still waiting for their own answers.
    step = answerStep(walk, 'no', selected);
    walk = step.walk;
    selected = step.selected;
    step = answerStep(walk, 'no', selected);
    expect(step.finished).toBe(true);
    expect(step.selected).toEqual([items[0]!.key]);
  });

  it('anything unclear stays on the same row and approves nothing', () => {
    const items = rows([milk, wine]);
    const all = keys(items);
    const walk = planApprovalWalk(items, all)!;
    const s = answerStep(walk, 'unclear', all);
    expect(s.finished).toBe(false);
    expect(s.selected).toEqual(all);
    expect(walkCurrent(s.walk)!.key).toBe(items[0]!.key);
    expect(s.walk.index).toBe(0);
  });

  it('skips a row the user unticked on screen in the meantime', () => {
    const items = rows([milk, call, wine]);
    const walk = planApprovalWalk(items, keys(items))!;
    const withoutCall = [items[0]!.key, items[2]!.key];
    const s = answerStep(walk, 'yes', withoutCall);
    expect(walkCurrent(s.walk)!.key).toBe(items[2]!.key);
  });

  it('finishes at once when everything left was unticked', () => {
    const items = rows([milk, wine]);
    const walk = planApprovalWalk(items, keys(items))!;
    const s = answerStep(walk, 'yes', [items[0]!.key]);
    // Only the first remains ticked and it was just answered.
    expect(s.finished).toBe(true);
    expect(s.selected).toEqual([items[0]!.key]);
  });

  it('rows added mid-walk are asked after the answered ones, removals last', () => {
    const items = rows([milk, wine]);
    const walk = planApprovalWalk(items, keys(items))!;
    const step = answerStep(walk, 'yes', keys(items));
    const more = rows([call, cake]);
    const extended = extendWalk(step.walk, more);
    expect(extended.order.slice(0, extended.index).map((s) => s.key)).toEqual([items[0]!.key]);
    expect(extended.order.slice(extended.index).map((s) => s.key)).toEqual([more[0]!.key, items[1]!.key, more[1]!.key]);
    expect(walkCurrent(extended)!.key).toBe(more[0]!.key);
  });
});

describe('reading a spoken answer', () => {
  it.each(['כן', 'סבבה', 'יאללה', 'בטח', 'מאשר', 'אני מאשר', 'yes'])('%s is a yes', (w) => {
    expect(readStepAnswer(w)).toBe('yes');
  });

  it.each(['לא', 'עזבי', 'no', 'בטלי'])('%s is a no', (w) => {
    expect(readStepAnswer(w)).toBe('no');
  });

  it.each(['כן אבל לא את הראשונה', 'מה?', 'אולי', ''])('"%s" is unclear', (w) => {
    expect(readStepAnswer(w)).toBe('unclear');
  });
});

describe('what she is told', () => {
  it('names exactly the one change, and says when it removes something', () => {
    const [del] = rows([dinner]);
    const line = askAboutLine(del!, 2, 3, true, 'The user approved "x".');
    expect(line).toContain('[APP]');
    expect(line).toContain('2 of 3');
    expect(line).toContain('ארוחת שישי אצל סבתא');
    expect(line).toContain('pending.deleteEvent');
    expect(line).toContain('takes something away');
    expect(line).toContain('Do not call confirm_changes');
  });

  it('a non-destructive question does not claim to remove anything', () => {
    const [add] = rows([milk]);
    expect(askAboutLine(add!, 1, 2, false, 'x')).not.toContain('takes something away');
  });

  it('with several changes held she is told not to ask for one yes', () => {
    const one = JSON.parse(heldResult('{}', 1)).instruction as string;
    const many = JSON.parse(heldResult('{}', 3)).instruction as string;
    expect(one).toContain('confirm_changes with approve: true');
    expect(many).toContain('one by one');
    expect(many).not.toContain('approve: true');
  });
});
