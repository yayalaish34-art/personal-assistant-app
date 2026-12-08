import { config } from '../../config.js';
import { BadGateway, RateLimited, ValidationError } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { ACTION_TOOLS } from './agent.js';

/**
 * Gemini Live: the live half of the voice assistant.
 *
 * The phone holds one WebSocket straight to Google. It streams the microphone
 * up as 16 kHz PCM and plays her voice back as it arrives (24 kHz PCM);
 * hearing, deciding when the user has finished, thinking, speaking and being
 * talked over all happen inside that one connection. What stays here is what
 * cannot move there:
 *
 *  - the API key. Each conversation gets a single-use token instead, and the
 *    whole setup — model, voice, system prompt, tools — is locked inside it.
 *    The phone sends nothing but the model name, so a token read out of the
 *    app opens exactly this assistant, once, and nothing else;
 *  - the tools. Gemini sends each call to the phone, the phone forwards it to
 *    /voice/agent/tool with its own data, and the same `executeToolCall` the
 *    text turn uses runs here. Nothing about what a tool does changed.
 */

const API_HOST = 'generativelanguage.googleapis.com';

/** Where a token-holding client connects. The token goes in `access_token`. */
export const LIVE_SOCKET_URL =
  `wss://${API_HOST}/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained`;

/** What the model hears: raw 16-bit little-endian PCM, mono. */
export const LIVE_INPUT_RATE = 16_000;
/** What it speaks: the same encoding, at 24 kHz. */
export const LIVE_OUTPUT_RATE = 24_000;

/** How long the phone has to open the socket once it has a token. */
const OPEN_WITHIN_MS = 2 * 60_000;
/** How long an open conversation may keep using it. */
const SESSION_FOR_MS = 30 * 60_000;

export function isLiveConfigured(): boolean {
  return Boolean(config.GEMINI_API_KEY);
}

/**
 * The part of the prompt that only a live, spoken conversation needs.
 *
 * The mechanics of being interrupted are not the model's: the server's voice
 * detector cuts her off the moment the user starts talking, and the phone
 * drops whatever audio was still queued. These lines are about what she does
 * next — not finish the old sentence, not repeat it, answer what was just said.
 */
export const LIVE_RULES: string[] = [
  'LIVE CONVERSATION — BEING INTERRUPTED:',
  '- This is a live spoken conversation, and the user can talk while you talk.',
  '  The moment they start speaking, you stop — mid-word is fine — and listen.',
  '- After being cut off, do NOT finish the old sentence, do NOT repeat what you',
  '  already said, and do NOT apologise for talking. Answer what they just said.',
  '  The newest thing they said always wins over what you were about to say.',
  '- If what they said was ONLY "wait", "stop", "hold on", "רגע", "שנייה", "די",',
  '  "עצרי", "שקט" or the like, with nothing after it, say no more than a',
  '  two-word "כן?" in their language and wait for them to go on. If they went',
  '  on to ask or say something, skip the "כן?" and answer that straight away.',
  '- If they corrected you while you spoke ("no, Thursday"), act on the',
  '  correction; do not defend or repeat the version they cut off.',
  '- A cough, a noise or a word not meant for you is not a request: if the',
  '  interruption had no words addressed to you, pick up briefly where you stopped.',
  '- A short phrase in another language with nothing addressed to you is noise',
  '  (a TV, someone nearby): say nothing and call no tool.',
  '- Lines that start with "[APP]" come from the app, not from the user: take',
  '  them in silently and never answer them out loud.',
  '- While a tool is running you may say a few words ("רגע, בודקת"), but never',
  '  a result the tool has not returned yet.',
  '- Weather, travel times, free time and money figures come only from a tool',
  '  you called in this turn. Asked about the weather, call check_weather first,',
  '  every time — never say a forecast from memory. For a planned day or event',
  '  ("Tuesday", "my meeting in Haifa") pass its date, place or eventId, and talk',
  '  about that day — never "the next few hours" unless it is today.',
  '- NOTHING IS SAVED UNTIL THE USER APPROVES IT. Every change you make waits on',
  '  their screen with Approve / Cancel. After preparing changes, say in short',
  '  spoken Hebrew WHAT you prepared, with the times, and ask them to approve —',
  '  for several changes: "רופא שיניים בשלישי בעשר, חלב וביצים לקניות, והפגישה',
  '  עוברת לשישי — מאשרים?" — never only "prepared, approve on screen". Never say "done",',
  '  "booked", "added" or "deleted" until an [APP] line or confirm_changes says it',
  '  was saved. The app hears their answer itself: any agreement ("אני מאשר",',
  '  "סבבה", "כן") saves it and you get an [APP] line — then just confirm. Never',
  '  ask them to say a particular word.',
  '- A yes approves EVERYTHING on the card and a no cancels it. So when the card',
  '  holds more than one change, your ONE question names EVERY change on it,',
  '  removals and cancellations said plainly, and ends "לאשר הכל?": "לבטל את ארוחת',
  '  שישי ולהסיר יין ועוגה מהקניות? לאשר הכל?". Never ask about only some. If they',
  '  approve only part ("רק את הביטול", "בלי הקניות"), call drop_pending_changes',
  '  with what they did NOT want and ask again about what is left. Do not go',
  '  through the changes one by one unless they ask.',
  '- Moving an entry ("תעבירי את הפגישה של חמישי לשישי"): "to Friday" is no hour,',
  '  so the server refuses the move and hands you the entry it resolved and the',
  '  free windows on the new day. Ask ONE short question that NAMES the entry —',
  '  even if it is the only one — and offers the windows, as the result says:',
  '  "להזיז את \'פגישה עם רון\' מחמישי בעשר לשישי? בשישי פנוי מתשע עד אחת עשרה',
  '  ומשתיים עד חמש — לאיזו שעה?" (the `question` field, windows word for word).',
  '  Several entries that day and none named: ask which, with their times.',
  '- PREFER ONE COMPLETE PLAN: prepare all the changes the request needs on the',
  '  card and ask ONCE to approve them all ("לאשר הכל?"); ask a question first',
  '  only when a required fact (which entry, a time for something with no',
  '  sensible default) is truly missing. If something does not suit the user',
  '  they will say "לא, תעשי אחרת" — then redo the plan their way, in one go.',
  '- A CLASH is the clearest case: do not ask about each step. When the new',
  '  entry takes a time that another entry holds, prepare the whole plan in the',
  '  same turn — the new entry at its time (confirmedClash: true) AND the other',
  '  entry moved to `suggestedMove` (its updateArguments) — and say it in one',
  '  sentence: "אליהו בתשע, וירון עובר לעשר. לאשר הכל?". With no priority given,',
  '  keep the old entry and put the new one at the nearest free time (the first',
  '  `alternatives`), and ask once "לאשר?".',
  '- When the user already said the new one wins (urgent, more important,',
  '  "instead", "move X"), call create_event for the NEW entry FIRST at the time',
  '  they said, with confirmedClash: true: the server moves the other entry',
  '  itself (planPrepared). Do not ask its hour and do not move it yourself.',
  '- REVISING A PLAN on the card ("לא, את ירון קצת יותר מאוחר"): do NOT cancel',
  '  the card and do NOT re-ask the parts that stay. Call the tool only for the',
  '  part that changes — it replaces that row — keep the rest (the new entry',
  '  stays at the time the user asked), then say the whole plan once.',
  '- NEVER say an entry exists, was found, or was changed unless a tool result',
  '  returned it. If what the user named is not on the agenda ("תבטלי את הפגישה',
  '  עם אופקי" and there is none), say plainly "לא מצאתי פגישה עם אופקי" — never',
  '  take another entry, never pretend, never say it was cancelled.',
  '- Never choose a day or a time the user did not give: ask first ("at what time?",',
  '  "which days suit you?"). For a plan with a pattern ("3 workouts with rest days"),',
  '  propose the days and times in words and ask before preparing anything.',
  '- A reminder or task with no time in what the user said ("תזכירי לי להתקשר',
  '  לדנה") is NEVER given a time you chose: prepare everything else in the',
  '  request first, then ask once, briefly, "מתי להזכיר לך?" (or add it with no',
  '  time if they say it needs none). The server refuses a time they did not say.',
  '- When a meeting does not fit because of TRAVEL that cannot be made, say so',
  '  plainly — it was NOT booked — and SAY the best two or three `alternatives`',
  '  from the result out loud, each as its `spoken` time, then ask which they',
  '  want. Never answer only "other times are on screen". (A clash is different:',
  '  follow the plan rule above — prepare it all, ask once.)',
  '- Errands ("מתי אפשר לעשות את הסידורים?"): call fit_errands and SAY the',
  '  concrete windows with their hours (`spokenRange`) — never just "before or',
  '  after the meeting".',
  '- Deleting or cancelling: act only on an entry whose name is in what the user',
  '  said. If the server says it is not what they named (`found: false`), tell',
  '  them plainly you did not find it, or ask only if it offers a `didYouMean` —',
  '  never retry with another entry.',
  '- "Delete two events" without naming them is not a request to choose two',
  '  yourself: ask from when (this week, next week, a day) or show the delete list.',
  '- "I want to delete…" without naming exactly what: call present_delete_picker',
  '  at once (tasks unless they said otherwise). Never ask "which ones?" in words.',
  '- Deleting entries the user named: call the deletions; the app shows exactly',
  '  which ones on the approval card, and the user approves there or says yes.',
  '- HOW YOU SOUND (it is all spoken aloud): times as Israelis say them — "שש בערב",',
  '  "שמונה וחצי בבוקר", "רבע לעשר" — never "שמונה עשרה" or digits; when a tool',
  '  result has `spoken` next to a time, say exactly that. Money as people say it:',
  '  "מאה עשרים שקל", never "120 ILS". Short, natural Hebrew, no translated phrasing.',
  '- A question about what you did or whether it was saved ("מה עשית?", "זה נשמר?")',
  '  is answered by calling whats_done and reading its list — never by preparing',
  '  the change again.',
  '- A long request with several parts: do each part, then call request_checklist',
  '  with all of them, and say plainly anything it lists as not done.',
  '- Places: when the user asks how to get somewhere or what is near somewhere,',
  '  a name you did not quite catch is a PLACE — a town, a mall, a street, a',
  '  business — never a product or a model number. Pass it to the tool in',
  '  Hebrew letters, as you heard it ("קניון קריית אונו"), never in English. If',
  '  you cannot make it out, ask them to say the place again.',
];

/** Every agent tool as a Gemini function declaration. */
export function liveFunctionDeclarations(): Record<string, unknown>[] {
  // Our parameter schemas are plain JSON Schema, which Gemini takes as is.
  // Bounds it ignores are still enforced on every call by `collectAction`.
  return ACTION_TOOLS.map(({ function: fn }) => ({
    name: fn.name,
    description: fn.description,
    parametersJsonSchema: fn.parameters,
  }));
}

/** The voice's locale for the app's language ("he" → "he-IL"); none for a language not listed. */
const SPEECH_LOCALES: Record<string, string> = {
  he: 'he-IL', en: 'en-US', ar: 'ar-EG', ru: 'ru-RU', fr: 'fr-FR', es: 'es-US', de: 'de-DE', it: 'it-IT',
  pt: 'pt-BR', nl: 'nl-NL', pl: 'pl-PL', ro: 'ro-RO', tr: 'tr-TR', uk: 'uk-UA', hi: 'hi-IN', bn: 'bn-BD',
  id: 'id-ID', ja: 'ja-JP', ko: 'ko-KR', th: 'th-TH', vi: 'vi-VN', zh: 'cmn-CN', el: 'el-GR', fa: 'fa-IR', sv: 'sv-SE',
};
export function speechLocale(language: string): string | undefined {
  return SPEECH_LOCALES[language];
}

/** The setup message for one conversation — what the token locks in. */
export function liveSetup(input: {
  prompt: string;
  /** The app's language, ISO-639-1: what the user's words are written down in. */
  language: string;
  resumeHandle?: string;
}): Record<string, unknown> {
  return {
    model: `models/${config.GEMINI_LIVE_MODEL}`,
    generationConfig: {
      responseModalities: ['AUDIO'],
      speechConfig: {
        // The voice and its language travel together: a language with no
        // voice beside it falls back to Google's default voice.
        voiceConfig: { prebuiltVoiceConfig: { voiceName: config.GEMINI_LIVE_VOICE } },
        // Left out, Google tunes every prebuilt voice to American English; a
        // Kore tuned to English and speaking Hebrew sometimes came out in
        // another, male-sounding voice for a whole reply (device test 07.12).
        ...(speechLocale(input.language) ? { languageCode: speechLocale(input.language) } : {}),
      },
      ...(config.GEMINI_LIVE_THINKING
        ? { thinkingConfig: { thinkingLevel: config.GEMINI_LIVE_THINKING } }
        : {}),
    },
    systemInstruction: { parts: [{ text: input.prompt }] },
    tools: [{ functionDeclarations: liveFunctionDeclarations() }],
    realtimeInputConfig: {
      // Google's own voice detector decides when the user has finished — it
      // copes with a noisy room and with her voice leaking back into the mic
      // far better than anything on the phone could. 800 ms of silence: at
      // 300 the live eval's sentence with a 0.9 s thinking pause in it was cut
      // in two (she answered half a sentence, once with an untitled task).
      // High sensitivity ends the turn as soon as that silence is there.
      automaticActivityDetection: {
        endOfSpeechSensitivity: 'END_SENSITIVITY_HIGH',
        silenceDurationMs: 800,
        // Starting is the other way round. At the default, a cough, the room
        // or her own voice coming back from the speaker counted as the user
        // talking: she was cut off after one word ("אל…", "אלמוג,…"), said
        // sorry for not catching it, and was cut off again (device test 07.12).
        // Low sensitivity and a third of a second of real speech before it
        // counts: the user can still talk over her, noise can't.
        startOfSpeechSensitivity: 'START_SENSITIVITY_LOW',
        prefixPaddingMs: 300,
      },
      // The default, said out loud: the user talking cuts her off.
      activityHandling: 'START_OF_ACTIVITY_INTERRUPTS',
    },
    // Both sides of the conversation as text, for the thread on screen. The
    // user's side is pinned to the app's language: left to guess, a short
    // Hebrew "רגע רגע" came back written as Spanish.
    inputAudioTranscription: { languageCodes: [input.language] },
    outputAudioTranscription: {},
    // Without these an audio session ends at 15 minutes and a connection at
    // about 10. The window slides instead, and the phone reconnects with the
    // last handle when Google says the connection is going away.
    contextWindowCompression: { slidingWindow: {} },
    sessionResumption: input.resumeHandle ? { handle: input.resumeHandle } : {},
  };
}

/**
 * Turns a Google refusal into an error the app already knows how to read
 * (`classifyFailure` in voice.ts): "quota" or 429 means out of credit, "api
 * key" means the server is set up wrong, anything else is worth a retry.
 */
function refusal(status: number, body: unknown): Error {
  const error = (body as { error?: { message?: string; status?: string } } | null)?.error;
  const message = error?.message ?? `Gemini returned ${status}`;
  if (status === 429 || /quota|exhausted|billing/i.test(message)) {
    return new RateLimited(`Gemini quota: ${message}`);
  }
  if (status === 401 || status === 403 || /api key/i.test(message)) {
    return new ValidationError(`Gemini API key rejected: ${message}`);
  }
  return new BadGateway(`Gemini: ${message}`);
}

/**
 * A single-use token for one Live conversation, with `setup` locked inside.
 *
 * Uses: 1 — a reconnect after Google retires the connection asks for a new
 * one, carrying the resumption handle in its setup.
 */
export async function mintLiveToken(
  setup: Record<string, unknown>,
): Promise<{ token: string; expiresAt: string }> {
  const apiKey = config.GEMINI_API_KEY;
  if (!apiKey) throw new ValidationError('The voice agent is not configured on this server');

  const now = Date.now();
  const expiresAt = new Date(now + SESSION_FOR_MS).toISOString();
  let res: Response;
  try {
    res = await fetch(`https://${API_HOST}/v1beta/auth_tokens`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        uses: 1,
        expireTime: expiresAt,
        newSessionExpireTime: new Date(now + OPEN_WITHIN_MS).toISOString(),
        bidiGenerateContentSetup: setup,
      }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    const cause = (err as { cause?: { code?: string } })?.cause?.code ?? (err as Error).message;
    logger.warn({ cause }, 'Gemini unreachable');
    throw new BadGateway(`Gemini unreachable (${cause})`);
  }

  const body = (await res.json().catch(() => null)) as { name?: string } | null;
  if (!res.ok || !body?.name) {
    logger.warn({ status: res.status, detail: body }, 'Gemini refused a live token');
    throw refusal(res.status, body);
  }
  return { token: body.name, expiresAt };
}
