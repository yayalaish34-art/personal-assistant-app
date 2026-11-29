import { describe, expect, it } from 'vitest';

import { describeChange, heldResult, WRITE_TOOLS } from '../../frontend/src/lib/pendingChanges';
import { isClearNo, isClearYes } from '../../frontend/src/lib/deleteGuard';

// Nothing she decides is written before the user approves it. These pin down
// that the approval card says what will actually happen, from the change
// itself, and that she is told nothing is saved yet — so "I booked it" cannot
// be her answer to a change still waiting.

const t = (key: string) => key;

describe('the approval card', () => {
  it('describes a new event by its own title and time', () => {
    const item = describeChange(
      {
        tool: 'create_event',
        arguments: { title: 'אימון', startsAt: '2026-12-01T08:00:00+02:00', endsAt: '2026-12-01T09:00:00+02:00' },
      },
      'k1',
      t,
      'he-IL',
    )!;
    expect(item.section).toBe('calendar');
    expect(item.verb).toBe('pending.newEvent');
    expect(item.title).toBe('אימון');
    expect(item.detail).toContain('08:00');
    expect(item.detail).toContain('09:00');
  });

  it('shows the day and time of the event a deletion removes', () => {
    const item = describeChange(
      { tool: 'delete_event', arguments: { id: 'e1', matchTitle: 'פגישה' } },
      'k3',
      t,
      'he-IL',
      { e1: { title: 'פגישת צוות', startsAt: '2026-12-01T09:30:00+02:00', endsAt: '2026-12-01T10:30:00+02:00' } },
    )!;
    expect(item.title).toBe('פגישת צוות');
    expect(item.detail).toContain('09:30');
    expect(item.detail).toContain('10:30');
  });

  it('names a deletion by the entry it removes', () => {
    const item = describeChange(
      { tool: 'delete_task', arguments: { id: 't1', matchTitle: 'לקנות חלב' } },
      'k2',
      t,
      'he-IL',
    )!;
    expect(item.verb).toBe('pending.deleteTask');
    expect(item.title).toBe('לקנות חלב');
  });

  it('holds every kind of change, and none of the cards', () => {
    for (const tool of ['create_event', 'update_event', 'delete_event', 'create_task', 'delete_task', 'add_shopping_item', 'add_money_entry', 'settle_debt']) {
      expect(WRITE_TOOLS.has(tool)).toBe(true);
      expect(describeChange({ tool, arguments: { title: 'x', matchTitle: 'x', name: 'x', amount: 1 } }, 'k', t, 'en')).not.toBeNull();
    }
    for (const tool of ['present_checklist', 'offer_times', 'present_delete_picker', 'check_travel']) {
      expect(WRITE_TOOLS.has(tool)).toBe(false);
    }
  });
});

describe('what she is told while it waits', () => {
  it('is not "done", and drops her old "already created" instruction', () => {
    const held = JSON.parse(
      heldResult(JSON.stringify({ ok: true, createdCount: 3, instruction: 'All 3 events were ALREADY CREATED.' })),
    );
    expect(held.ok).toBe(false);
    expect(held.waitingForApproval).toBe(true);
    expect(held.instruction).toContain('Do NOT say it is done');
    expect(held.prepared).toEqual({ ok: true, createdCount: 3 });
    expect(JSON.stringify(held)).not.toContain('ALREADY CREATED');
  });
});

describe('a spoken yes', () => {
  it('counts any words of agreement, not only "yes"', () => {
    for (const said of ['כן', 'כן, תאשרי', 'אני מאשר', 'מאשרת', 'סבבה', 'יאללה תשמרי', 'טוב, קדימה', 'ok go ahead']) {
      expect(isClearYes(said)).toBe(true);
    }
  });

  it('reads a plain no as a no', () => {
    expect(isClearNo('לא')).toBe(true);
    expect(isClearNo('עזבי, בטלי')).toBe(true);
    expect(isClearNo('אני מאשר')).toBe(false);
  });

  it('counts only when there is no "no" in it', () => {
    expect(isClearYes('כן אבל לא את הראשון')).toBe(false);
    expect(isClearYes('מה בוצע?')).toBe(false);
    expect(isClearYes('')).toBe(false);
  });
});
