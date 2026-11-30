// What the user actually SAID, read in code.
//
// The model is trusted to understand speech and not trusted to stay inside it:
// it deleted an entry called "תקלה" when asked to cancel "ארוחת שישי", and it
// put a reminder at a time of its own choosing when the user gave none. Both are
// checkable against the user's words — the phone sends the last thing they said
// with every tool call (`request`) — so the checks live here, pure, and the
// callers refuse the call and hand the model what to ask instead.
//
// Everything is deliberately permissive: when in doubt the call goes through.
// A wrongly refused call costs one question; a wrongly allowed one costs an
// entry.

const HEBREW = /[א-ת]/;
const LETTERS = /[\p{L}\p{N}]+/gu;

/** Words that carry no identity: commands, fillers, pointers, generic nouns, days. */
const STOP = new Set(
  [
    // fillers and pointers
    'את', 'של', 'לי', 'לנו', 'אותה', 'אותו', 'אותם', 'אותן', 'זה', 'זאת', 'הזה', 'הזאת', 'ההוא', 'ההיא', 'גם', 'עוד',
    'כן', 'לא', 'סבבה', 'אוקיי', 'בסדר', 'בטח', 'תודה', 'בבקשה', 'אשר', 'מאשר', 'מאשרת', 'אני', 'אתה', 'את', 'נו',
    'הראשון', 'הראשונה', 'השני', 'השנייה', 'השניה', 'השלישי', 'השלישית', 'האחרון', 'האחרונה', 'ההוא', 'שם', 'פה',
    'על', 'עם', 'מ', 'ל', 'ב', 'ה', 'ו', 'אם', 'או', 'אז', 'רק', 'כל', 'את', 'מה', 'איזה', 'איזו', 'ש',
    // hours, parts of the day and answers about them: not what an entry is called
    'אחת', 'שתיים', 'שתים', 'שלוש', 'ארבע', 'חמש', 'שש', 'שבע', 'שמונה', 'תשע', 'עשר', 'עשרה', 'חצי', 'רבע', 'חצות',
    'צהריים', 'צהרים', 'בוקר', 'ערב', 'לילה', 'שעה', 'שעות', 'זמן', 'משנה', 'לא', 'מתי', 'ביום',
    // generic nouns for an entry
    'פגישה', 'פגישת', 'אירוע', 'משימה', 'תזכורת', 'תור', 'יומן', 'רשימה', 'ביומן', 'מהיומן', 'מהרשימה', 'ברשימה',
    // when
    'היום', 'מחר', 'מחרתיים', 'אתמול', 'הערב', 'הלילה', 'הבוקר', 'שבוע', 'השבוע', 'הבא', 'הבאה', 'יום',
    'ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת',
    // English
    'the', 'a', 'an', 'my', 'me', 'to', 'of', 'it', 'that', 'this', 'one', 'please', 'yes', 'no', 'ok', 'okay',
    'delete', 'cancel', 'remove', 'event', 'meeting', 'task', 'appointment', 'reminder', 'and', 'for', 'on', 'at',
  ].map((w) => w.toLocaleLowerCase()),
);

/** Feminine (or plural) Hebrew imperative: תקבעי, תוסיפי, תזכירי, תבטלי — what starts a clause. */
const COMMAND = /^ו?ת[א-ת]{2,}י$/;

/** One lower-cased word without the one-letter prefixes Hebrew glues on (ה ב ל ו מ ש כ). */
function stem(word: string): string {
  let w = word.toLocaleLowerCase();
  // Up to two prefixes: "ולארוחה", "שבארוחה".
  for (let i = 0; i < 2 && w.length > 3 && /^[הבלומשכ]/.test(w) && HEBREW.test(w); i++) w = w.slice(1);
  return w;
}

/**
 * A stop word, with or without the letters Hebrew glues on the front. Each prefix
 * is peeled one at a time: "לשישי" is "שישי" with an ל, but `stem` would go on
 * and take the ש off as well.
 */
function isStopWord(w: string): boolean {
  if (STOP.has(w) || STOP.has(stem(w))) return true;
  if (!HEBREW.test(w)) return false;
  let rest = w;
  for (let i = 0; i < 2 && rest.length > 3 && /^[הבלומשכ]/.test(rest); i++) {
    rest = rest.slice(1);
    if (STOP.has(rest)) return true;
  }
  return false;
}

function words(text: string): string[] {
  return text.match(LETTERS) ?? [];
}

/**
 * The words in a text that say WHICH thing is meant: no commands, no fillers,
 * no days. Stemmed, so "לארוחה" and "ארוחה" are one word.
 */
export function contentWords(text: string): string[] {
  const out: string[] = [];
  for (const raw of words(text)) {
    const w = raw.toLocaleLowerCase();
    if (COMMAND.test(w)) continue;
    if (isStopWord(w)) continue;
    const s = stem(w);
    if (s.length < 2 || /^\d+$/.test(s)) continue;
    out.push(s);
  }
  return out;
}

/** The same word, allowing a different ending: "ארוחת" / "ארוחה", "דנה" is not "דני". */
export function sameWord(a: string, b: string): boolean {
  if (a === b) return true;
  const n = Math.min(a.length, b.length);
  if (n < 3) return false;
  let common = 0;
  while (common < n && a[common] === b[common]) common++;
  return common >= Math.max(3, n - 1);
}

/** How many of `title`'s content words appear in `said` (both already content words). */
export function overlap(said: string[], title: string[]): number {
  return title.filter((t) => said.some((s) => sameWord(s, t))).length;
}

/**
 * Is this entry plausibly the one the user named?
 *
 * True when nothing was named (a bare "yes", "that one", "the second"), when the
 * title is in another script than the request (an English title for a Hebrew
 * request — no way to compare), or when at least one of the title's words is in
 * the request.
 */
export function plausiblyNamed(request: string, title: string): boolean {
  const said = contentWords(request);
  if (said.length === 0) return true;
  const own = contentWords(title);
  if (own.length === 0) return true;
  const hebrewRequest = HEBREW.test(request);
  const hebrewTitle = HEBREW.test(title);
  if (hebrewRequest !== hebrewTitle) return true;
  return overlap(said, own) > 0;
}

/** The row whose title shares the most words with the request, if any does. */
export function bestNamed<T extends { title: string }>(request: string, rows: T[]): T | null {
  const said = contentWords(request);
  let best: T | null = null;
  let score = 0;
  for (const r of rows) {
    const n = overlap(said, contentWords(r.title));
    if (n > score) {
      best = r;
      score = n;
    }
  }
  return best;
}

// ─── When ───────────────────────────────────────────────────────────────────

const H = '(?<![\\u05d0-\\u05ea])[הבלומשכ]{0,2}';
const HEND = '(?![\\u05d0-\\u05ea])';
const hebrewWhen = new RegExp(
  `${H}(?:היום|הערב|הלילה|הבוקר|מחר|מחרתיים|שלשום|ראשון|שני|שלישי|רביעי|חמישי|שישי|שבת|בוקר|צהריים|צהרים|ערב|לילה|שעה|שעתיים|דקות|דקה|שבוע|חודש|סוף|תחילת|אמצע|אחה"צ|חצות|רבע|חצי)${HEND}|` +
    `${H}(?:אחת|שתיים|שתים|שלוש|ארבע|חמש|שש|שבע|שמונה|תשע|עשר|עשרה)${HEND}|` +
    `${H}יום\\s+[אבגדהו]['׳]?${HEND}|` +
    `(?<![\\u05d0-\\u05ea])בעוד(?![\\u05d0-\\u05ea])|(?<![\\u05d0-\\u05ea])עוד\\s+(?:\\S+\\s+)?(?:דקות|שעה|שעות|יום|ימים|שבוע)`,
  'u',
);
const englishWhen =
  /\b(?:today|tonight|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday|morning|afternoon|evening|noon|midnight|night|weekend|next|week|month|hour|minute|o'clock|a\.?m\.?|p\.?m\.?|in an? \w+|in \d+|at \w+)\b/i;

/** Did these words give a day or a time? Any digit counts: "ב-5", "18:30", "12/12". */
export function saidWhen(text: string): boolean {
  return /\d/.test(text) || hebrewWhen.test(text) || englishWhen.test(text);
}

/**
 * The part of a long request that is about one entry.
 *
 * "Dentist on Tuesday at ten, add milk, remind me to call Dana, and move
 * Thursday's meeting" is four requests, and the time in the first is not the
 * time of the third. Clauses start at a comma or a Hebrew command ("תזכירי");
 * the one that shares most words with the title is the entry's own. With no
 * clause in common the whole request stands in, which is the permissive side.
 */
export function clauseAbout(request: string, title: string): string {
  const tokens = request.split(/\s+/).filter(Boolean);
  const clauses: string[][] = [[]];
  for (const t of tokens) {
    const bare = t.replace(/[^\p{L}\p{N}]/gu, '');
    if (COMMAND.test(bare) && clauses[clauses.length - 1]!.length > 0) clauses.push([]);
    clauses[clauses.length - 1]!.push(t);
    if (/[,.;!?،]$/.test(t)) clauses.push([]);
  }
  const wanted = contentWords(title);
  let best = '';
  let score = 0;
  for (const c of clauses) {
    const text = c.join(' ');
    const n = overlap(contentWords(text), wanted);
    if (n > score) {
      best = text;
      score = n;
    }
  }
  return score > 0 ? best : request;
}

// ─── Which entry, and which hour ────────────────────────────────────────────

/**
 * The one row the user's words point at, or null.
 *
 * Strong on purpose: EVERY content word of the request has to be in the row's
 * name (or place), and no other row may match as well. "Cancel the meeting with
 * Ofaki" shares nothing with "Meeting with Dana", and "business lunch with
 * Ofaki" must not turn into "lunch with the team" because both say "lunch" —
 * a generic word shared is not a match. When this returns null she says she did
 * not find it; she does not guess.
 */
export function strongMatch<T extends { title: string }>(request: string, rows: T[]): T | null {
  const said = contentWords(request);
  if (said.length === 0) return null;
  const hits = rows.filter((r) => {
    const own = contentWords(r.title);
    return said.every((s) => own.some((o) => sameWord(s, o)));
  });
  return hits.length === 1 ? hits[0]! : null;
}

/** How many clauses a request has (a comma, a full stop or a Hebrew command starts one). */
export function clauseCount(request: string): number {
  let n = 1;
  let started = false;
  for (const t of request.split(/\s+/).filter(Boolean)) {
    const bare = t.replace(/[^\p{L}\p{N}]/gu, '');
    if (COMMAND.test(bare) && started) n++;
    started = true;
    if (/[,.;!?،]$/.test(t)) {
      n++;
      started = false;
    }
  }
  return n;
}

const HOUR_WORDS =
  '(?:אחת|שתיים|שתים|שלוש|ארבע|חמש|שש|שבע|שמונה|תשע|עשר|עשרה|אחת עשרה|שתים עשרה|שתיים עשרה)';
const NOT_AFTER = '(?<![א-ת])';
const NOT_BEFORE = '(?![א-ת])';
const SPACE = '\\s+';
const hebrewClock = new RegExp(
  [
    `${NOT_AFTER}[בלמ]${HOUR_WORDS}${NOT_BEFORE}`,
    `${NOT_AFTER}(?:אחרי|עד|שעה|בשעה|לקראת)${SPACE}${HOUR_WORDS}${NOT_BEFORE}`,
    `${NOT_AFTER}[בלמ]?חצות${NOT_BEFORE}`,
    `${NOT_AFTER}(?:באותה|אותה)${SPACE}שעה`,
    `${NOT_AFTER}באותו${SPACE}זמן`,
    `${NOT_AFTER}[בלמ]?(?:חצי|רבע)${SPACE}(?:ל|ב|אחרי)`,
  ].join('|'),
  'u',
);
const englishClock =
  /\b(?:\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?|o'clock)|noon|midnight|same time|at (?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve))\b/i;

/**
 * Did these words give an HOUR, not only a day? "To Friday" is a day;
 * "to Friday at ten", "אותה שעה" (the same time) and "בשתיים" are hours.
 * A part of the day ("בבוקר", "in the evening") is not an hour either.
 */
export function saidClock(text: string): boolean {
  return /\d/.test(text) || hebrewClock.test(text) || englishClock.test(text);
}
