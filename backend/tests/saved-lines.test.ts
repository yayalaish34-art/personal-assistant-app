import { describe, it, expect } from 'vitest';
import { KEEP_LINES, linesFromSaved, linesToSave } from '../../frontend/src/lib/savedLines';
import type { Line } from '../../frontend/src/lib/useVoiceSession';

// The assistant's thread, cards included, kept between visits (QA finding 14).

describe('saved assistant lines', () => {
  it('keeps read-only cards and drops drawings, follow-up chips and lines left empty', () => {
    const lines: Line[] = [
      { id: 'a', role: 'user', text: 'what did I spend?', at: 1 },
      { id: 'b', role: 'assistant', text: '', at: 2, budget: { title: 'Nov', categories: [{ name: 'Food', spent: 50, limit: 100 }] } as Line['budget'] },
      { id: 'c', role: 'assistant', text: '', drawing: true },
      { id: 'd', role: 'assistant', text: '', imageUri: 'file:///x.png' },
      { id: 'e', role: 'assistant', text: 'a cat', imageUri: 'file:///y.png' },
      { id: 'f', role: 'assistant', text: '', quickActions: { actions: [{ label: 'more' }] } as Line['quickActions'] },
    ];
    const saved = linesToSave(lines);
    expect(saved.map((l) => l.id)).toEqual(['a', 'b', 'e']);
    expect(saved[1]!.budget).toEqual(lines[1]!.budget);
    expect(saved[2]).toEqual({ id: 'e', role: 'assistant', text: 'a cat' });
  });

  it('caps the number of lines, keeping the newest', () => {
    const lines: Line[] = Array.from({ length: KEEP_LINES + 10 }, (_, i) => ({ id: String(i), role: 'user', text: `l${i}` }));
    const saved = linesToSave(lines);
    expect(saved).toHaveLength(KEEP_LINES);
    expect(saved[0]!.id).toBe('10');
  });

  it('marks restored lines so their buttons come back switched off', () => {
    const back = linesFromSaved(JSON.parse(JSON.stringify(linesToSave([
      { id: 'o', role: 'assistant', text: '', offer: { title: 'Dentist', durationMinutes: 30, options: ['2026-12-01T10:00:00Z'] } as Line['offer'] },
    ]))));
    expect(back).toHaveLength(1);
    expect(back![0]!.restored).toBe(true);
    expect(back![0]!.offer?.title).toBe('Dentist');
  });

  it('rejects anything that is not a list of lines', () => {
    expect(linesFromSaved(null)).toBeNull();
    expect(linesFromSaved({})).toBeNull();
    expect(linesFromSaved([{ id: 'x', role: 'system', text: 'hi' }])).toBeNull();
    expect(linesFromSaved([{ id: 'x', role: 'user' }])).toBeNull();
    expect(linesFromSaved([{ id: 'x', role: 'user', text: 'hi', at: 'yesterday' }])).toBeNull();
  });
});
