// Phantom turns: what Google's transcriber makes of a cough, a TV, or someone
// across the room.
//
// Gemini Live's voice detector sometimes takes background sound for the user,
// and the transcript that comes with it is a word or two in some other
// language — "Chiche.", "le chat." in a Hebrew conversation. She then acted on
// it as if it were a request. Nobody says a real Hebrew request in two French
// words, so a short line with no Hebrew in it, in a Hebrew conversation, is
// treated as noise: not shown, not saved, and not allowed to change anything.
//
// The detector's own sensitivity is left alone on purpose: making it harder
// to trigger would clip the start of real sentences.
//
// No React Native imports: the backend's tests run this same file in Node.

/**
 * Tools that only read or show, and so may still run on a turn that looks
 * like noise. A list of the safe ones rather than of the risky ones, so a tool
 * added later is held back until someone decides it is harmless.
 */
const READ_ONLY_TOOLS = new Set([
  'check_weather',
  'check_travel',
  'find_nearby',
  'find_free_time',
  'weekly_summary',
  'spending_trends',
  'upcoming_debits',
  'budget_alert',
]);

/** Whether a tool may run when what the user "said" looks like noise. */
/** @see mayRunOnNoise — a spoken approval is a change, so noise never approves. */
export function mayRunOnNoise(tool: string): boolean {
  return tool.startsWith('present_') || READ_ONLY_TOOLS.has(tool);
}

/** Longest line, in words, that can be thrown out for having no Hebrew in it. */
const SHORT_WORDS = 3;

/**
 * Latin words Israelis really say on their own, and that the transcriber
 * writes in Latin letters. "OK" is a yes to "should I delete?", so throwing it
 * out would turn a real answer into "say that again".
 */
const LOANWORDS = new Set(['ok', 'okay', 'yes', 'no', 'stop', 'bye']);

// Plain ranges rather than Unicode property escapes (\p{L}): not every
// JavaScript engine the app has shipped on understands those.
const HEBREW = /[א-תיִ-ﭏ]/;
const DIGIT = /[0-9٠-٩۰-۹]/;
/** Scripts with no upper and lower case, which the case test below misses. */
const UNCASED = /[א-תיִ-ﭏؠ-يٱ-ۓऀ-෿฀-໿ᄀ-ᇿ぀-ヿ㐀-鿿가-힯]/;

/** A letter in any script the app is likely to hear. */
function isLetter(ch: string): boolean {
  return ch.toLowerCase() !== ch.toUpperCase() || UNCASED.test(ch);
}

/**
 * True when a transcript is most likely not the user talking.
 *
 * - Fewer than two letters, and no digit: an empty line, a lone "a", a dot.
 *   A number on its own is kept — "17:00" or "5" is a real answer to "at what
 *   time?".
 * - In a Hebrew conversation: no Hebrew letter at all, three words or fewer,
 *   and not one of the few Latin words Israelis say as-is (see LOANWORDS).
 *
 * Any other language is only held to the first rule: there is no script to
 * tell its words from a stray English or French one.
 */
export function isLikelyNoise(text: string, language: string): boolean {
  const trimmed = text.trim();
  const letters = Array.from(trimmed).filter(isLetter).length;
  if (letters < 2) return !DIGIT.test(trimmed);

  if (language === 'he' && !HEBREW.test(trimmed)) {
    const words = trimmed
      .toLowerCase()
      .split(/\s+/)
      .map((w) => Array.from(w).filter((ch) => isLetter(ch) || DIGIT.test(ch)).join(''))
      .filter(Boolean);
    if (words.length === 0) return true;
    if (words.length > SHORT_WORDS) return false;
    return !words.every((w) => LOANWORDS.has(w));
  }
  return false;
}
