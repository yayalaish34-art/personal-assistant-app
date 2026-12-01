import { Router } from 'express';
import { z } from 'zod';

import { asyncHandler, parseBody, parseQuery } from '../../lib/http.js';
import { voiceTurnLimiter, voiceMediaLimiter } from '../../middleware/rateLimit.js';
import { ValidationError } from '../../lib/errors.js';
import { config } from '../../config.js';
import { logger } from '../../lib/logger.js';
import {
  runVoiceTurn,
  snapshotSchema,
  profileSchema,
  didNotCatchThat,
  computeOpportunityNudge,
  buildSystemPrompt,
  describeSnapshot,
  describeHousehold,
  executeToolCall,
  type VoiceAction,
} from './agent.js';
import { synthesizeStream, prewarmSpeech, servePrewarmed, isSpeechConfigured, MAX_SPEECH_CHARS } from './tts.js';
import { AGENT_TOOL_NAMES, conversationToken } from './elevenlabs.js';
import {
  LIVE_INPUT_RATE,
  LIVE_OUTPUT_RATE,
  LIVE_RULES,
  LIVE_SOCKET_URL,
  isLiveConfigured,
  liveSetup,
  mintLiveToken,
} from './gemini-live.js';

/**
 * The voice assistant (stateless).
 *
 * Like /parse, these routes are unauthenticated because they own no data: the
 * device stores the tasks and events, sends what the model needs, and applies
 * whatever comes back. What lives here is the part that cannot ship to a
 * device — the OpenAI, Gemini and ElevenLabs keys. Rate limiting is what protects the
 * budget.
 */
export const voiceRouter = Router();

/**
 * A language, as an ISO-639-1 code.
 *
 * The shape is checked; the particular language is not. This used to be an
 * enum of the seven the app shipped with, which tied a list living in the
 * client to a server deploy: a device updated with a new interface language
 * would send a code the enum had never heard of, get a 400, and lose the whole
 * turn — not just the greeting the code was for. An unknown code now simply
 * greets in English (see `LANGUAGE_NAMES` in agent.ts).
 */
const languageCode = z
  .string()
  .regex(/^[a-z]{2}$/, 'Expected a two-letter ISO-639-1 language code');

const turnBody = z.object({
  /**
   * What the user said, already transcribed.
   *
   * Empty is allowed, and that is the whole point. A transcriber handed one
   * short word, a cough, or a sentence the room drowned out returns an empty
   * string — not an error, just nothing it was willing to swear to. This used
   * to require at least one character, so those turns came back 400, and the
   * client counts three refusals in a row before it stops listening. Saying a
   * single name quietly three times was enough to end the conversation. Now
   * the turn succeeds and she asks for it again, which is what a person would
   * do.
   */
  text: z.string().max(8000),
  /**
   * The language of the opening greeting — the one turn with no user words to
   * mirror. Every real turn is answered in whatever language the user spoke.
   */
  language: languageCode.default('he'),
  timezone: z.string().min(1).max(64).default('UTC'),
  // Accept any ISO-8601 datetime, with or without an explicit numeric offset.
  // zod's `.datetime()` default rejects "+02:00" and only honours `Z`, which
  // broke every client sending the local wall-clock the user typed. `{offset:
  // true}` relaxes it; a bad string still fails parse at `new Date(...)`.
  now: z.string().datetime({ offset: true }).optional(),
  userName: z.string().max(80).optional(),
  /**
   * Earlier turns of this conversation, oldest first. The conversation is one
   * running thread rather than a series of one-shot requests, so this is how
   * "move that one too" reaches the model with something to point at.
   */
  history: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant']),
        content: z.string().min(1).max(8000),
      }),
    )
    .max(40)
    .default([]),
  snapshot: snapshotSchema.default({
    tasks: [],
    events: [],
    shopping: [],
    money: [],
    debts: [],
    budgets: {},
  }),
  /**
   * What the opening questionnaire learned. Optional on purpose: an install
   * from before it existed, or someone who skipped it, still gets a full turn
   * — just one tuned to nobody in particular.
   */
  profile: profileSchema.optional(),
  /** The phone's current GPS position, when the user granted permission. */
  location: z.object({
    latitude: z.number().finite(),
    longitude: z.number().finite(),
    city: z.string().max(120).optional(),
    country: z.string().max(120).optional(),
  }).optional(),
});

// ── POST /voice/turn ────────────────────────────────────────────────────────

voiceRouter.post(
  '/voice/turn',
  voiceTurnLimiter,
  asyncHandler(async (req, res) => {
    const body = parseBody(turnBody, req);

    // Nothing was made out. Answered here rather than by the model: there is
    // no sentence to reason about, the reply is the same every time, and
    // spending a round trip and a model call to be told so would add seconds
    // to the one turn that most needs to be quick.
    if (!body.text.trim()) {
      res.json({
        reply: didNotCatchThat(body.language),
        actions: [],
        heard: false,
        canSpeak: isSpeechConfigured(),
      });
      return;
    }

    if (!config.OPENAI_API_KEY) {
      throw new ValidationError('The assistant is not configured on this server');
    }

    const { reply, actions, consultedFreeTime } = await runVoiceTurn({
      text: body.text,
      language: body.language,
      timezone: body.timezone,
      now: body.now ? new Date(body.now) : new Date(),
      userName: body.userName,
      history: body.history,
      snapshot: body.snapshot,
      profile: body.profile,
      location: body.location,
    });

    // One structured line per completed turn. The HTTP logger only sees
    // headers, which is useless when the question is "the user said X, what
    // did she do?" — a confirmation that gets ignored looks identical to a
    // confirmation that fired three create_event tools. Every piece here is
    // what a human would need to answer that: the words that came in, the
    // last thing the user heard before them, the words going back out, and
    // the exact action list the device will execute.
    const lastAssistant = [...body.history]
      .reverse()
      .find((m) => m.role === 'assistant')?.content ?? null;
    logger.info(
      {
        userText: body.text,
        lastAssistant,
        historyLen: body.history.length,
        reply,
        replyPreview: reply.slice(0, 400),
        actionCount: actions.length,
        actions: actions.map((a) => ({ tool: a.tool, arguments: a.arguments })),
      },
      'voice turn completed',
    );

    // Start TTS immediately so audio is mid-stream by the time the client
    // receives this JSON and opens /voice/speak with the token.
    const speakToken = reply && isSpeechConfigured() ? prewarmSpeech(reply) : null;

    res.json({
      reply,
      actions,
      consultedFreeTime,
      heard: true,
      canSpeak: isSpeechConfigured(),
      ...(speakToken ? { speakToken } : {}),
    });
  }),
);

// ── The live agent ──────────────────────────────────────────────────────────
//
// The live conversation runs between the phone and Gemini Live (ElevenLabs on
// builds 19 and earlier). These routes are what it needs from us: a token and
// a system prompt to open with, a place to run each tool call, and a fresh
// agenda after the phone changes something. /voice/turn above stays for
// builds that predate the agent.

/** What the phone sends about itself: the turn body without a sentence in it. */
const contextBody = turnBody.omit({ text: true, history: true });

function turnInput(body: z.infer<typeof contextBody>) {
  return {
    text: '',
    language: body.language,
    timezone: body.timezone,
    now: body.now ? new Date(body.now) : new Date(),
    userName: body.userName,
    history: [],
    snapshot: body.snapshot,
    profile: body.profile,
    location: body.location,
  };
}

/** The agenda and household she is told about, in the system prompt's words. */
function describeData(input: ReturnType<typeof turnInput>): string {
  return [
    describeSnapshot(input.snapshot, input.timezone, input.now),
    '',
    describeHousehold(input.snapshot, input.timezone, input.now),
  ].join('\n');
}

const sessionBody = contextBody.extend({
  /** The thread so far, when the phone is picking one back up. */
  history: turnBody.shape.history,
});

/**
 * The system prompt for one live conversation, built from the phone's data
 * exactly as a text turn builds it.
 *
 * A live session starts with no memory of the one before it, so a resumed
 * thread rides along at the end — otherwise "move that one too" would point
 * at nothing.
 */
function sessionPrompt(body: z.infer<typeof sessionBody>, extra: string[] = []): string {
  const earlier = body.history
    .slice(-24)
    .map((m) => `${m.role === 'user' ? 'User' : 'You'}: ${m.content}`);
  return [
    buildSystemPrompt(turnInput(body)),
    ...(extra.length > 0 ? ['', ...extra] : []),
    ...(earlier.length > 0
      ? [
          '',
          'EARLIER IN THIS CONVERSATION (already said — carry on from here,',
          'do not greet again or repeat it):',
          ...earlier,
        ]
      : []),
  ].join('\n');
}

// The ElevenLabs session, for builds from before Gemini Live (build 19 and
// earlier). Remove once those are off TestFlight.
voiceRouter.post(
  '/voice/agent/session',
  voiceTurnLimiter,
  asyncHandler(async (req, res) => {
    const body = parseBody(sessionBody, req);
    const prompt = sessionPrompt(body);
    const token = await conversationToken();
    logger.info(
      { historyLen: body.history.length, promptChars: prompt.length },
      'voice agent session opened',
    );
    res.json({ conversationToken: token, prompt, tools: AGENT_TOOL_NAMES });
  }),
);

// ── Gemini Live ─────────────────────────────────────────────────────────────
//
// One token per connection, with the whole setup locked inside it. The phone
// opens `url?access_token=token`, sends `{ setup: { model } }`, and from then
// on talks to Google directly. Tool calls come back through /voice/agent/tool
// and agenda refreshes through /voice/agent/context, below — the same two
// routes the ElevenLabs session used.

const liveSessionBody = sessionBody.extend({
  /**
   * The handle from the last `sessionResumptionUpdate`, when Google retired
   * the connection mid-conversation. The new connection then carries on the
   * same session instead of starting a fresh one.
   */
  resumeHandle: z.string().min(1).max(512).optional(),
});

voiceRouter.post(
  '/voice/live/session',
  voiceTurnLimiter,
  asyncHandler(async (req, res) => {
    if (!isLiveConfigured()) {
      throw new ValidationError('The voice agent is not configured on this server');
    }
    const body = parseBody(liveSessionBody, req);
    const prompt = sessionPrompt(body, LIVE_RULES);
    const setup = liveSetup({ prompt, language: body.language, resumeHandle: body.resumeHandle });
    const { token, expiresAt } = await mintLiveToken(setup);
    logger.info(
      {
        historyLen: body.history.length,
        promptChars: prompt.length,
        resumed: Boolean(body.resumeHandle),
        model: config.GEMINI_LIVE_MODEL,
      },
      'voice live session opened',
    );
    res.json({
      url: LIVE_SOCKET_URL,
      token,
      expiresAt,
      model: setup.model,
      inputRate: LIVE_INPUT_RATE,
      outputRate: LIVE_OUTPUT_RATE,
    });
  }),
);

const toolBody = contextBody.extend({
  name: z.string().min(1).max(64),
  arguments: z.record(z.string(), z.unknown()).default({}),
  /**
   * What the user just said, as the phone heard it. The server cannot hear the
   * live audio, so this is how it learns how long and how complicated the
   * request was (request_checklist) and whether "from the list" was said
   * (the item-versus-event guard). Optional: an older build sends nothing.
   */
  request: z.string().max(8000).optional(),
  /**
   * The tools called since that request began, kept by the phone. Only sent
   * with request_checklist, which compares the model's list with them.
   */
  calls: z
    .array(
      z.object({
        name: z.string().max(64),
        title: z.string().max(200).optional(),
        ok: z.boolean(),
      }),
    )
    .max(60)
    .optional(),
  /**
   * The changes waiting on the approval card right now, not yet saved. A plan
   * she is revising ("Yaron a bit later") is checked against what the card is
   * about to do, not against the calendar as it was before the card.
   */
  pending: z
    .array(z.object({ tool: z.string().max(64), arguments: z.record(z.string(), z.unknown()).default({}) }))
    .max(60)
    .optional(),
});

voiceRouter.post(
  '/voice/agent/tool',
  // Several calls can land in one spoken turn, so this shares the roomier
  // media budget rather than the one-per-turn limit.
  voiceMediaLimiter,
  asyncHandler(async (req, res) => {
    const body = parseBody(toolBody, req);
    const actions: VoiceAction[] = [];
    const { content } = await executeToolCall(
      body.name,
      JSON.stringify(body.arguments),
      {
        ...turnInput(body),
        ...(body.request ? { request: body.request } : {}),
        ...(body.calls ? { calls: body.calls } : {}),
        ...(body.pending?.length ? { pending: body.pending } : {}),
      },
      actions,
    );
    // The same line /voice/turn writes, per call: what she asked for, what she
    // was told, and what the phone is about to change.
    logger.info(
      {
        tool: body.name,
        arguments: body.arguments,
        result: content.slice(0, 400),
        actions: actions.map((a) => ({ tool: a.tool, arguments: a.arguments })),
      },
      'voice agent tool call',
    );
    res.json({ result: content, actions });
  }),
);

voiceRouter.post(
  '/voice/agent/context',
  voiceMediaLimiter,
  asyncHandler(async (req, res) => {
    const body = parseBody(contextBody, req);
    res.json({ agenda: describeData(turnInput(body)) });
  }),
);

// ── POST /voice/opportunity-nudge ───────────────────────────────────────────
//
// The push-notification half of "stop at the mall on the way". The device's
// background job polls every so often; when a free window ≥ 45 min opens up,
// it posts the current snapshot here. We cross-reference GPS + agenda + tasks
// + the local places index and either return a pre-rendered body for the
// push (`shouldNudge: true`) or signal the client to fall back to its plain
// "N minutes free" message.
//
// Shares the same rate limiter as /voice/turn: the device fires at most once
// an hour, so we treat it as part of the voice budget.
const opportunityBody = z.object({
  language: languageCode.default('he'),
  timezone: z.string().min(1).max(64).default('UTC'),
  now: z.string().datetime({ offset: true }).optional(),
  snapshot: snapshotSchema.default({
    tasks: [],
    events: [],
    shopping: [],
    money: [],
    debts: [],
    budgets: {},
  }),
  profile: profileSchema.optional(),
  // Optional since the calendar can stand in for GPS: a window that opens
  // after a meeting with coordinates is measured from that meeting.
  location: z
    .object({
      latitude: z.number().finite(),
      longitude: z.number().finite(),
      city: z.string().max(120).optional(),
      country: z.string().max(120).optional(),
    })
    .optional(),
});

voiceRouter.post(
  '/voice/opportunity-nudge',
  voiceTurnLimiter,
  asyncHandler(async (req, res) => {
    const body = parseBody(opportunityBody, req);
    const nudge = await computeOpportunityNudge({
      text: '',
      language: body.language,
      timezone: body.timezone,
      now: body.now ? new Date(body.now) : new Date(),
      history: [],
      snapshot: body.snapshot,
      profile: body.profile,
      location: body.location,
    });
    res.json(nudge);
  }),
);

// ── GET /voice/speak ────────────────────────────────────────────────────────
//
// A GET returning the audio itself, because that is what a media player can
// take: the device hands this URL straight to the player instead of buffering
// a response body it has nowhere to put.

// No `language` here on purpose. The reply's language follows the user's
// speech, so the device cannot know it, and the voice model is read off the
// text itself (see tts.ts). Zod ignores query keys a schema does not mention,
// so a client still sending `language=` is neither rejected nor listened to.
const speakQuery = z.object({
  text: z.string().min(1).max(MAX_SPEECH_CHARS),
});

voiceRouter.get(
  '/voice/speak',
  voiceMediaLimiter,
  asyncHandler(async (req, res) => {
    const token = typeof req.query.token === 'string' ? req.query.token : undefined;
    if (token && servePrewarmed(token, res)) return;
    const { text } = parseQuery(speakQuery, req);
    await synthesizeStream(text, res);
  }),
);
