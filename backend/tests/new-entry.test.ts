import { describe, it, expect } from 'vitest';
import { newEntryDefaults } from '../../frontend/src/lib/newEntry';

// What the "+" button opens the entry form with. Local times, built with the
// local-time Date constructor so the test does not depend on the machine's zone.
const at = (y: number, mo: number, d: number, h: number, mi = 0) => new Date(y, mo - 1, d, h, mi);

describe('newEntryDefaults', () => {
  it('rounds up to the next hour on today', () => {
    expect(newEntryDefaults(at(2026, 11, 30, 14, 20))).toEqual({
      date: '2026-11-30',
      time: '15:00',
      endTime: '16:00',
    });
  });

  it('moves on a whole hour to the following one', () => {
    expect(newEntryDefaults(at(2026, 11, 30, 9, 0)).time).toBe('10:00');
  });

  it('uses the chosen day, at 09:00, when it is not today', () => {
    expect(newEntryDefaults(at(2026, 11, 30, 14, 20), '2026-12-05')).toEqual({
      date: '2026-12-05',
      time: '09:00',
      endTime: '10:00',
    });
  });

  it('treats a chosen day equal to today as today', () => {
    expect(newEntryDefaults(at(2026, 11, 30, 14, 20), '2026-11-30').time).toBe('15:00');
  });

  it('ignores a malformed day', () => {
    expect(newEntryDefaults(at(2026, 11, 30, 14, 20), 'tomorrow').date).toBe('2026-11-30');
  });

  it('ends an event that starts at 23:00 at 23:59, after its start', () => {
    expect(newEntryDefaults(at(2026, 11, 30, 22, 10))).toEqual({
      date: '2026-11-30',
      time: '23:00',
      endTime: '23:59',
    });
  });

  it('rolls to midnight tomorrow after 23:00', () => {
    expect(newEntryDefaults(at(2026, 11, 30, 23, 30))).toEqual({
      date: '2026-12-01',
      time: '00:00',
      endTime: '01:00',
    });
  });
});
