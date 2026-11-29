import { describe, it, expect } from 'vitest';
import { isLikelyNoise, mayRunOnNoise } from '../../frontend/src/lib/noiseFilter';

// Phantom turns: background sound that Gemini Live transcribed as a word or
// two of another language, and then acted on.

describe('isLikelyNoise', () => {
  it('a couple of foreign words in a Hebrew conversation are noise', () => {
    expect(isLikelyNoise('Chiche.', 'he')).toBe(true);
    expect(isLikelyNoise('le chat.', 'he')).toBe(true);
  });

  it('Hebrew is never noise for being short', () => {
    expect(isLikelyNoise('מחר בעשר', 'he')).toBe(false);
    expect(isLikelyNoise('כן', 'he')).toBe(false);
  });

  it('"ok" is a real answer, even in Hebrew', () => {
    // Israelis say it as-is, and it is a yes to "should I delete?".
    expect(isLikelyNoise('ok', 'he')).toBe(false);
    expect(isLikelyNoise('OK.', 'he')).toBe(false);
  });

  it('a longer line with no Hebrew is kept', () => {
    expect(isLikelyNoise('set a meeting with Dana tomorrow', 'he')).toBe(false);
  });

  it('English in an English conversation is not noise', () => {
    expect(isLikelyNoise('Move it to five.', 'en')).toBe(false);
    expect(isLikelyNoise('Hi', 'en')).toBe(false);
  });

  it('empty or a single letter is noise', () => {
    expect(isLikelyNoise('', 'he')).toBe(true);
    expect(isLikelyNoise('  ', 'en')).toBe(true);
    expect(isLikelyNoise('a', 'en')).toBe(true);
    expect(isLikelyNoise('ש.', 'he')).toBe(true);
    expect(isLikelyNoise('...', 'he')).toBe(true);
  });

  it('a number on its own is an answer, not noise', () => {
    expect(isLikelyNoise('17:00', 'he')).toBe(false);
    expect(isLikelyNoise('5', 'he')).toBe(false);
  });
});

describe('mayRunOnNoise', () => {
  it('reading and showing run, changing does not', () => {
    expect(mayRunOnNoise('present_cards')).toBe(true);
    expect(mayRunOnNoise('find_free_time')).toBe(true);
    expect(mayRunOnNoise('create_task')).toBe(false);
    expect(mayRunOnNoise('delete_event')).toBe(false);
    expect(mayRunOnNoise('some_new_tool')).toBe(false);
  });
});
