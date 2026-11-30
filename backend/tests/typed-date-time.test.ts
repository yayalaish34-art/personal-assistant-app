import { describe, expect, it } from 'vitest';

import {
  commitInput,
  dateInputText,
  dateOrderFor,
  parseDateInput,
  parseTimeInput,
  timeInputText,
} from '../../frontend/src/lib/dateTimeInput';

// Typing a date or a time into the form's fields. What comes out is always the
// stored shape — 'HH:MM', 'YYYY-MM-DD' — or null, which the field shows as an
// inline error.

describe('typed time', () => {
  it('reads the usual shapes', () => {
    expect(parseTimeInput('14:30')).toBe('14:30');
    expect(parseTimeInput('1430')).toBe('14:30');
    expect(parseTimeInput('930')).toBe('09:30');
    expect(parseTimeInput('0930')).toBe('09:30');
    expect(parseTimeInput('9')).toBe('09:00');
    expect(parseTimeInput('14')).toBe('14:00');
    expect(parseTimeInput('14.30')).toBe('14:30');
    expect(parseTimeInput('14,30')).toBe('14:30');
    expect(parseTimeInput(' 7:05 ')).toBe('07:05');
    expect(parseTimeInput('0:00')).toBe('00:00');
    expect(parseTimeInput('23:59')).toBe('23:59');
  });

  it('reads a 12-hour clock', () => {
    expect(parseTimeInput('2pm')).toBe('14:00');
    expect(parseTimeInput('2:30 PM')).toBe('14:30');
    expect(parseTimeInput('12am')).toBe('00:00');
    expect(parseTimeInput('12:15pm')).toBe('12:15');
    expect(parseTimeInput('11:45 a.m.')).toBe('11:45');
    expect(parseTimeInput('13pm')).toBeNull();
    expect(parseTimeInput('0am')).toBeNull();
  });

  it('reads other digit scripts and strips direction marks', () => {
    expect(parseTimeInput('١٤:٣٠')).toBe('14:30');
    expect(parseTimeInput('‎14:30‎')).toBe('14:30');
  });

  it('refuses what is not a time', () => {
    for (const bad of ['', '   ', '24:00', '25', '12:60', '1460', '9:5', 'abc', '14:30:15', '12345', '-1', '2460']) {
      expect(parseTimeInput(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe('typed date', () => {
  const today = '2026-11-30';

  it('reads day.month in this year, or the next once it has gone by', () => {
    expect(parseDateInput('5.12', { today })).toBe('2026-12-05');
    expect(parseDateInput('30.11', { today })).toBe('2026-11-30');
    // 1.1 typed on 30 Nov is next January.
    expect(parseDateInput('1.1', { today })).toBe('2027-01-01');
    expect(parseDateInput('0512', { today })).toBe('2026-12-05');
  });

  it('reads a full date with any separator', () => {
    expect(parseDateInput('05/12/2026', { today })).toBe('2026-12-05');
    expect(parseDateInput('5-12-2026', { today })).toBe('2026-12-05');
    expect(parseDateInput('5.12.26', { today })).toBe('2026-12-05');
    expect(parseDateInput('05122026', { today })).toBe('2026-12-05');
    expect(parseDateInput('051226', { today })).toBe('2026-12-05');
    expect(parseDateInput('2026-12-05', { today })).toBe('2026-12-05');
    // A year typed in full is kept even when it is in the past.
    expect(parseDateInput('1.1.2025', { today })).toBe('2025-01-01');
  });

  it('reads month first when asked', () => {
    expect(parseDateInput('12/5', { today, order: 'mdy' })).toBe('2026-12-05');
    expect(parseDateInput('12/05/2026', { today, order: 'mdy' })).toBe('2026-12-05');
    expect(dateOrderFor('en-US')).toBe('mdy');
    expect(dateOrderFor('he-IL')).toBe('dmy');
  });

  it('refuses days that are not on the calendar', () => {
    for (const bad of ['', '31.2', '32.1', '0.5', '5.0', '5.13', '29.2.2027', 'x', '5', '5.12.202', '1.1.1800']) {
      expect(parseDateInput(bad, { today }), JSON.stringify(bad)).toBeNull();
    }
    expect(parseDateInput('29.2.2028', { today })).toBe('2028-02-29');
  });
});

describe('field text and commit', () => {
  it('shows a stored value in the shape that is typed', () => {
    expect(dateInputText('2026-12-05')).toBe('05/12/2026');
    expect(dateInputText('2026-12-05', 'mdy')).toBe('12/05/2026');
    expect(dateInputText('')).toBe('');
    expect(timeInputText('9:05')).toBe('09:05');
    expect(timeInputText('')).toBe('');
    // What is shown reads back to what was stored.
    expect(parseDateInput(dateInputText('2026-12-05'), { today: '2026-11-30' })).toBe('2026-12-05');
  });

  it('sorts a finished entry into empty, ok or invalid', () => {
    expect(commitInput('time', '  ')).toEqual({ kind: 'empty' });
    expect(commitInput('time', '1430')).toEqual({ kind: 'ok', value: '14:30' });
    expect(commitInput('time', '99')).toEqual({ kind: 'invalid' });
    expect(commitInput('date', '5.12', { today: '2026-11-30' })).toEqual({
      kind: 'ok',
      value: '2026-12-05',
    });
    expect(commitInput('date', '31.2', { today: '2026-11-30' })).toEqual({ kind: 'invalid' });
  });
});
