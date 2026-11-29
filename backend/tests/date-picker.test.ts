import { describe, expect, it } from 'vitest';

import {
  addDays,
  daysInMonth,
  minuteOptions,
  monthCells,
  parseDateStr,
  parseTimeStr,
  shiftMonth,
} from '../../frontend/src/lib/datePicker';

// The form's date and time picker: the month grid and the minute column are
// what the user taps, so a wrong first weekday or a lost minute would show.

describe('the month grid', () => {
  it('starts on Sunday and leaves blanks before the 1st', () => {
    // December 2026 starts on a Tuesday: two blanks, then the 1st.
    const cells = monthCells(2026, 11);
    expect(cells.slice(0, 3)).toEqual([null, null, '2026-12-01']);
    expect(cells.length % 7).toBe(0);
    expect(cells.filter(Boolean)).toHaveLength(31);
  });

  it('knows a leap February', () => {
    expect(daysInMonth(2028, 1)).toBe(29);
    expect(daysInMonth(2027, 1)).toBe(28);
    expect(monthCells(2028, 1).filter(Boolean)).toHaveLength(29);
  });

  it('wraps the year when paging months', () => {
    expect(shiftMonth(2026, 11, 1)).toEqual({ y: 2027, m: 0 });
    expect(shiftMonth(2026, 0, -1)).toEqual({ y: 2025, m: 11 });
  });

  it('adds days across a month end', () => {
    expect(addDays('2026-11-30', 1)).toBe('2026-12-01');
  });
});

describe('parsing what the form stores', () => {
  it('rejects dates and times that do not exist', () => {
    expect(parseDateStr('2026-02-30')).toBeNull();
    expect(parseTimeStr('24:00')).toBeNull();
    expect(parseTimeStr('09:07')).toEqual({ h: 9, m: 7 });
  });
});

describe('the minute column', () => {
  it('is every five minutes', () => {
    expect(minuteOptions()).toHaveLength(12);
  });

  it('keeps a saved minute between the steps, so it is not rounded away', () => {
    expect(minuteOptions(7)).toContain(7);
    expect(minuteOptions(7)).toHaveLength(13);
  });
});
