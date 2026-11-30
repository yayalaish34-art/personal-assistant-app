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
    if (STOP.has(w) || STOP.has(stem(w))) continue;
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
