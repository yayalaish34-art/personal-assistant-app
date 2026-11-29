import { describe, it, expect } from 'vitest';
import { findOverlap, type OverlapEvent, type OverlapTask } from '../../frontend/src/lib/overlap';

// The manual-save overlap check in the event form. Times are built in the
// machine's local zone, the same way the form builds them, so the date-only
// rule (00:00 / 23:59 local) is tested as the app sees it.
const at = (h: number, m = 0) => new Date(2026, 11, 3, h, m, 0, 0).toISOString();
const ev = (id: string, title: string, from: number, to: number): OverlapEvent => ({
  id,
  title,
  startsAt: at(from),
  endsAt: at(to),
});
const task = (id: string, title: string, dueAt: string | null, isDone = false): OverlapTask => ({
  id,
  title,
  dueAt,
  isDone,
});

describe('findOverlap', () => {
  it('finds an event that overlaps the new one', () => {
    const events = [ev('a', 'Dentist', 10, 11), ev('b', 'Gym', 18, 19)];
    expect(findOverlap(at(10, 30), at(11, 30), events)).toEqual(['Dentist']);
  });

  it('does not count back-to-back events', () => {
    const events = [ev('a', 'Before', 9, 10), ev('b', 'After', 11, 12)];
    expect(findOverlap(at(10), at(11), events)).toEqual([]);
  });

  it('ignores the event being edited', () => {
    const events = [ev('self', 'Standup', 10, 11), ev('other', 'Review', 10, 11)];
    expect(findOverlap(at(10), at(11), events, 'self')).toEqual(['Review']);
  });

  it('counts a timed task due inside the window', () => {
    const tasks = [task('t1', 'Call bank', at(10, 15)), task('t2', 'Later', at(11))];
    expect(findOverlap(at(10), at(11), [], null, tasks)).toEqual(['Call bank']);
  });

  it('ignores date-only, undated and done tasks', () => {
    const tasks = [
      task('t1', 'Midnight', at(0)),
      task('t2', 'End of day', at(23, 59)),
      task('t3', 'Undated', null),
      task('t4', 'Done already', at(10, 30), true),
    ];
    // The window spans the whole day, so only the rules can keep these out.
    expect(findOverlap(at(0), at(23, 59), [], null, tasks)).toEqual([]);
  });
});
