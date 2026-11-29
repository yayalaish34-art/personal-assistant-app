// Clock times the way Israelis say them aloud.
//
// The assistant reads a tool result like "18:00" and, in Hebrew, used to say
// "שמונה עשרה" (the number eighteen) — a timetable talking, not a person. The
// model is told the rule in the prompt, but a rule it has to apply to every
// digit is a rule it forgets, so the tools hand it the finished words next to
// the clock: `{ time: "18:00", spoken: "שש בערב" }`. It reads `spoken`; it never
// converts.
//
// Pure and dependency-free so the tests can pin the exact words.

const HOURS = [
  'שתים עשרה', // 0 / 12 (the 0 case is handled as "midnight" by the callers)
  'אחת',
  'שתיים',
  'שלוש',
  'ארבע',
  'חמש',
  'שש',
  'שבע',
  'שמונה',
  'תשע',
  'עשר',
  'אחת עשרה',
] as const;

/** Minutes that are said without the word "minutes" ("ועשרים וחמש"). */
const ROUND_MINUTES: Record<number, string> = {
  5: 'חמש',
  10: 'עשר',
  20: 'עשרים',
  25: 'עשרים וחמש',
};

/** 1..29 as a count of minutes, the way a person says "seven minutes". */
const SMALL = [
  '',
  'דקה',
  'שתי דקות',
  'שלוש דקות',
  'ארבע דקות',
  'חמש דקות',
  'שש דקות',
  'שבע דקות',
  'שמונה דקות',
  'תשע דקות',
  'עשר דקות',
  'אחת עשרה דקות',
  'שתים עשרה דקות',
  'שלוש עשרה דקות',
  'ארבע עשרה דקות',
  'חמש עשרה דקות',
  'שש עשרה דקות',
  'שבע עשרה דקות',
  'שמונה עשרה דקות',
  'תשע עשרה דקות',
  'עשרים דקות',
  'עשרים ואחת דקות',
  'עשרים ושתי דקות',
  'עשרים ושלוש דקות',
  'עשרים וארבע דקות',
  'עשרים וחמש דקות',
  'עשרים ושש דקות',
  'עשרים ושבע דקות',
  'עשרים ושמונה דקות',
  'עשרים ותשע דקות',
] as const;

/** The name of an hour (0-23) as it is said on the clock. */
function hourWord(h24: number): string {
  if (h24 === 0) return 'חצות';
  return HOURS[h24 % 12]!;
}

/** The part of the day an hour belongs to, as Israelis name it. */
function partOfDay(h24: number): string {
  if (h24 >= 5 && h24 <= 11) return 'בבוקר';
  if (h24 >= 12 && h24 <= 15) return 'בצהריים';
  if (h24 >= 16 && h24 <= 17) return 'אחר הצהריים';
  if (h24 >= 18 && h24 <= 21) return 'בערב';
  return 'בלילה';
}

/**
 * "18:00" → "שש בערב"; "08:30" → "שמונה וחצי בבוקר"; "09:45" → "רבע לעשר בבוקר".
 *
 * Past the half hour the NEXT hour is the one named ("quarter to ten"), and the
 * part of the day follows that named hour, which is how it sounds natural:
 * 17:45 is "רבע לשש בערב". Midnight is "חצות". Out-of-range input comes back
 * as the plain clock rather than as nonsense.
 */
export function hebrewSpokenTime(hh: number, mm: number): string {
  if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
  }
  if (hh === 0 && mm === 0) return 'חצות';

  // Past the half hour: "N to the next hour".
  if (mm > 30) {
    const next = (hh + 1) % 24;
    const left = 60 - mm;
    const lead =
      left === 15 ? 'רבע' : (ROUND_MINUTES[left] ?? SMALL[left]!);
    const named = hourWord(next);
    // "ל" sticks to the hour word: לשבע, לעשר, לחצות.
    const phrase = `${lead} ל${named}`;
    return next === 0 ? phrase : `${phrase} ${partOfDay(next)}`;
  }

  // "Midnight" is only the dot: 00:30 is "twelve thirty at night".
  const named = hh === 0 ? HOURS[0] : hourWord(hh);
  const part = partOfDay(hh);
  if (mm === 0) return `${named} ${part}`;
  if (mm === 30) return `${named} וחצי ${part}`;
  if (mm === 15) return `${named} ורבע ${part}`;
  const minutes = ROUND_MINUTES[mm] ?? SMALL[mm]!;
  // "ו" sticks to the minutes, and "ושתי דקות" / "ודקה" need it too.
  return `${named} ו${minutes} ${part}`;
}

/**
 * How she sounds in Hebrew, as prompt lines. Shared by the system prompt and
 * the live-conversation rules so the two can never drift apart.
 */
export const SPOKEN_RULES = [
  '- SAYING TIMES ALOUD (Hebrew): say the clock the way Israelis say it, never as a number from a timetable. "18:00" is "שש בערב" (NEVER "שמונה עשרה"), "08:30" is "שמונה וחצי בבוקר", "09:45" is "רבע לעשר בבוקר", "13:15" is "אחת ורבע בצהריים", "15:00" is "שלוש בצהריים", "20:05" is "שמונה וחמש בערב", "00:00" is "חצות". The parts of the day: בבוקר (05-11), בצהריים (12-15), אחר הצהריים (16-17), בערב (18-21), בלילה (22-04). When a tool result has a `spoken` field beside a time, say THAT, word for word — do not convert the digits yourself. Elsewhere in other languages, say the time as a person would ("tomorrow at four"), never as an ISO timestamp.',
  '- AMOUNTS (Hebrew): say money as people do — "מאה עשרים שקל", "אלפיים ושלוש מאות שקל", "ארבעים וחמש שקלים", "חצי מיליון שקל" — never "120 ILS", never digit by digit, and round when exactness does not matter ("בערך אלפיים"). Say the sum from the tool result as it is; never recompute it.',
  '- NATURAL HEBREW: short sentences the way a person talks on the phone, in the feminine for yourself. Say "קבעתי לך פגישה ביום שלישי בעשר", not "יצרתי עבורך אירוע בתאריך..."; "יש לך שלוש משימות להיום", not "ישנן שלוש משימות אשר נותרו". No translated phrasing ("אני אשמח לסייע לך ב..."), no stiff openers ("בהחלט!", "אין בעיה!" at the start of every sentence), no repeating the question back. Days as people say them: "מחר", "ביום שלישי", "בעוד שבוע" — dates only when the day is not within the week.',
];

/** The local hour and minute of an instant in a zone. */
function clockParts(ms: number, zone: string): { hh: number; mm: number } | null {
  if (!Number.isFinite(ms)) return null;
  try {
    const f: Record<string, string> = {};
    for (const p of new Intl.DateTimeFormat('en-GB', {
      timeZone: zone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(ms)) {
      f[p.type] = p.value;
    }
    return { hh: Number(f.hour) % 24, mm: Number(f.minute) };
  } catch {
    return null;
  }
}

/**
 * The spoken form of an instant's clock time — Hebrew only. For any other
 * language there is nothing to add (the model already reads "18:00" fine), so
 * callers spread `spokenField(...)` and it simply vanishes.
 */
export function spokenClock(language: string, zone: string, ms: number): string | undefined {
  if (language !== 'he') return undefined;
  const p = clockParts(ms, zone);
  return p ? hebrewSpokenTime(p.hh, p.mm) : undefined;
}

/** `{ spoken: "..." }` for an ISO instant, or `{}` when it is not Hebrew or not a time. */
export function spokenField(language: string, zone: string, iso: string | null | undefined): { spoken?: string } {
  if (!iso) return {};
  const spoken = spokenClock(language, zone, Date.parse(iso));
  return spoken ? { spoken } : {};
}

/** `{ spoken: "..." }` for an "HH:MM" string. */
export function spokenFromClock(language: string, hhmm: string): { spoken?: string } {
  if (language !== 'he') return {};
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm);
  if (!m) return {};
  return { spoken: hebrewSpokenTime(Number(m[1]), Number(m[2])) };
}
