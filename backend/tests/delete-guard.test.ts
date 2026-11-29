import { describe, it, expect } from 'vitest';
import { DeleteGuard } from '../../frontend/src/lib/deleteGuard';

// The delete guard runs on the phone, between Gemini Live and the tools. It
// is pure, so it is tested here like the other client modules.

type Call = { name: string; args?: Record<string, unknown> };

const del = (id: string, title = `task ${id}`): Call => ({ name: 'delete_task', args: { id, matchTitle: title } });
const three = () => [del('a', 'חלב'), del('b', 'לחם'), del('c', 'ביצים')];

/** A guard that has already held the three deletions back once. */
function heldThree(): DeleteGuard {
  const guard = new DeleteGuard();
  guard.userTurn();
  expect(guard.screen(three(), 'תמחקי את כל המשימות').allowed).toBe(false);
  return guard;
}

describe('DeleteGuard', () => {
  it('holds three deletions back and lists their titles', () => {
    const guard = new DeleteGuard();
    guard.userTurn();
    const r = guard.screen(three(), 'תמחקי את כל המשימות');
    expect(r.allowed).toBe(false);
    if (r.allowed) return;
    expect(r.titles).toEqual(['חלב', 'לחם', 'ביצים']);
    expect(r.refusal(three()[0]!)).toContain('חלב, לחם, ביצים');
  });

  it('lets two deletions through without a question', () => {
    const guard = new DeleteGuard();
    guard.userTurn();
    expect(guard.screen([del('a'), del('b')], 'תמחקי את שתיהן').allowed).toBe(true);
  });

  it('a "no" does not approve', () => {
    const guard = heldThree();
    guard.userTurn();
    expect(guard.screen(three(), 'לא').allowed).toBe(false);
  });

  it('a status question does not approve', () => {
    const guard = heldThree();
    guard.userTurn();
    expect(guard.screen(three(), 'לא').allowed).toBe(false);
    guard.userTurn();
    expect(guard.screen(three(), 'מה כבר בוצע?').allowed).toBe(false);
  });

  it('a yes after the question lets exactly those deletions through', () => {
    const guard = heldThree();
    guard.userTurn();
    expect(guard.screen(three(), 'לא').allowed).toBe(false);
    guard.userTurn();
    expect(guard.screen(three(), 'מה כבר בוצע?').allowed).toBe(false);
    guard.userTurn();
    expect(guard.screen(three(), 'כן').allowed).toBe(true);
  });

  it('a yes approves only the ids asked about — a new one is held with the whole list', () => {
    const guard = heldThree();
    guard.userTurn();
    const r = guard.screen([...three(), del('d', 'גבינה')], 'כן');
    expect(r.allowed).toBe(false);
    if (r.allowed) return;
    expect(r.titles).toEqual(['חלב', 'לחם', 'ביצים', 'גבינה']);
  });

  it('a yes does not let the model add more deletions later in the same turn', () => {
    const guard = heldThree();
    guard.userTurn();
    expect(guard.screen(three(), 'כן').allowed).toBe(true);
    expect(guard.screen([del('d')], 'כן').allowed).toBe(false);
  });

  it('a yes with a "no" in it does not approve', () => {
    const guard = heldThree();
    guard.userTurn();
    expect(guard.screen(three(), 'כן, אבל לא את הלחם').allowed).toBe(false);
  });

  it('a question with nothing heard yet is never a yes', () => {
    const guard = heldThree();
    guard.userTurn();
    expect(guard.screen(three(), '').allowed).toBe(false);
  });

  it('nothing more is deleted in the turn a batch was held, not even two', () => {
    const guard = heldThree();
    expect(guard.screen([del('a'), del('b')], 'תמחקי את כל המשימות').allowed).toBe(false);
  });

  it('the question stays open through a turn with no deletions', () => {
    const guard = heldThree();
    guard.userTurn(); // "what's been done?" — she answers, calls nothing
    guard.userTurn(); // "כן" to her asking again
    expect(guard.screen([...three(), del('d')], 'כן').allowed).toBe(false);
    expect(guard.screen(three(), 'כן').allowed).toBe(false); // held this turn: wait for the answer
  });

  it('a yes to her own question still holds a bulk deletion once, to show the list', () => {
    const guard = new DeleteGuard();
    guard.userTurn();
    const first = guard.screen(three(), 'כן, תמחקי');
    expect(first.allowed).toBe(false);
    if (first.allowed) return;
    expect(first.titles).toHaveLength(3);
    guard.userTurn();
    expect(guard.screen(three(), 'כן').allowed).toBe(true);
  });

  it('in a held batch, the other calls run and only deletions and cards are held', () => {
    const guard = new DeleteGuard();
    guard.userTurn();
    const create: Call = { name: 'create_task', args: { title: 'לקנות חלב' } };
    const card: Call = { name: 'present_confirmation', args: {} };
    const batch = [create, ...three(), card];
    const r = guard.screen(batch, 'תוסיפי משימה ותמחקי את כל השאר');
    expect(r.allowed).toBe(false);
    if (r.allowed) return;
    expect(r.refuses(create)).toBe(false);
    expect(three().every((c) => r.refuses(c))).toBe(true);
    expect(r.refuses(card)).toBe(true);
  });

  it('a batch with no deletions is never held', () => {
    const guard = heldThree();
    expect(guard.screen([{ name: 'create_task' }], 'לא').allowed).toBe(true);
  });
});
