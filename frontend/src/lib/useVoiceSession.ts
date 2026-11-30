import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import * as Haptics from 'expo-haptics';

import { api, uuid } from './api';
import { formatMoney } from './currency';
import { storage } from './storage';
import { isClearYes } from './deleteGuard';
import { LiveSession } from './geminiLive';
import { t, locale, getVoiceLanguage } from './i18n';
import { requestLocationPermission, startLocationTracking, stopLocationTracking } from './location';
import { isLikelyNoise } from './noiseFilter';
import { requestMicrophone } from './permissions';
import { linesFromSaved, linesToSave } from './savedLines';
import {
  actionsOf,
  answerStep,
  askAboutLine,
  describeChanges,
  extendWalk,
  heldResult,
  itemLabel,
  planApprovalWalk,
  readStepAnswer,
  walkCurrent,
  WRITE_TOOLS,
  type ApprovalWalk,
  type KnownEntry,
  type PendingItem,
  type StepAnswer,
} from './pendingChanges';
import {
  callsForTurn,
  callTitle,
  emptyLedger,
  lastUserText,
  recordCall,
  resultOk,
  userTurnCount,
  type Ledger,
} from './requestLedger';
import {
  agentAgenda,
  applyActions,
  generateImage,
  openLiveSession,
  runAgentTool,
  parseCards,
  parseOffer,
  parseChecklist,
  parseDeletePicker,
  DELETE_TOOL,
  parseConfirmation,
  parseBudget,
  parseTimeline,
  parseActions,
  parseDebt,
  parseWeather,
  parseSummary,
  parsePrep,
  clearConversation,
  loadConversation,
  loadLines,
  logChanges,
  saveConversation,
  saveLines,
  settleChanges,
  VoiceUnavailableError,
  type AppliedChange,
  type BreakdownItem,
  type CardSet,
  type ChecklistData,
  type DeletePickerData,
  type ConfirmationData,
  type BudgetData,
  type TimelineData,
  type QuickActionsData,
  type DebtData,
  type WeatherData,
  type SummaryData,
  type PrepData,
  type TurnMessage,
  type TimeOffer,
  type VoiceAction,
} from './voice';

// The conversation itself, live, with Gemini.
//
// Gemini Live does the spoken loop end to end over one WebSocket (see
// geminiLive.ts): it hears, decides when the user has finished, thinks, and
// talks — and the user can talk over it, which stops her on the spot. What is
// left here is the thread on screen (both sides written down as they are
// spoken), the tools (each one forwarded to our server with this phone's
// data), and the changes and cards those tools bring back.
//
// Callbacks handed to the session live as long as it does, so they read
// everything through refs: one that closed over a render would keep acting on
// a thread the screen has already moved past.

/** How often the orb samples the mic or her voice. */
const LEVEL_MS = 120;

/**
 * What a fresh conversation opens with. The prompt recognises this exact
 * string and greets the user with what is on their plate, in their own
 * language, rather than us shipping a hand-written greeting per language.
 * It is sent as text, so it never shows up as something the user said.
 */
const SESSION_START = '[SESSION START]';

/**
 * How many new entries one request has to add before they are shown sorted
 * by section. One or two she simply says; from three on, a sentence is no
 * longer the easy way to see what went where.
 */
const BREAKDOWN_MIN = 3;

/** Tool results that are shown rather than applied. */
const DISPLAY_TOOLS = new Set([
  'create_image', 'offer_times', 'present_cards',
  'present_checklist', 'present_confirmation', 'present_budget',
  'present_timeline', 'present_actions', 'present_debt',
  'present_weather', 'present_summary', 'present_delete_picker',
  'present_prep',
]);

export type VoiceState =
  | 'starting'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'stopped'
  | 'unavailable';

export type Line = {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  /** A drawing that has been asked for but has not arrived. */
  drawing?: boolean;
  /** `file://` uri of a picture she drew. */
  imageUri?: string;
  /** Times to choose from, when the one asked for will not work. */
  offer?: TimeOffer;
  /** Which of them was taken. The line itself is the record of the choice. */
  chosen?: string;
  /** Structured cards — options, summaries, key points. */
  cards?: CardSet;
  /** Which card was tapped, when the set is selectable. */
  chosenCard?: string;
  /** Interactive checklist (tasks / shopping). */
  checklist?: ChecklistData;
  deletePicker?: DeletePickerData;
  /** Changes she prepared, waiting for the user's approval. */
  approval?: ApprovalData;
  /** Confirmation of a just-completed action. */
  confirmation?: ConfirmationData;
  /** Budget progress bars. */
  budget?: BudgetData;
  /** Day timeline. */
  timeline?: TimelineData;
  /** Follow-up action chips. */
  quickActions?: QuickActionsData;
  /** Debt cards. */
  debtSummary?: DebtData;
  /** Weather forecast. */
  weather?: WeatherData;
  /** Summary with stats and highlights. */
  summary?: SummaryData;
  /** Getting ready for a meeting: when to get ready and leave, and the way there. */
  prep?: PrepData;
  /** What one request added, to be shown sorted by section. */
  breakdown?: BreakdownItem[];
  /**
   * When it was said, for the clock under the bubble.
   *
   * Absent on lines rebuilt from the words of a saved conversation alone
   * (when no saved copy of the lines matches them): only the words are
   * stored there, so the alternative to no timestamp is a wrong one saying
   * every line arrived the moment the screen opened.
   */
  at?: number;
  /**
   * Brought back from an earlier visit. Its cards are shown as they were, but
   * their buttons are off: the tasks, debts or free hours behind them may
   * have changed since.
   */
  restored?: boolean;
};

/**
 * Every change she makes waits here for the user: ticked by default, with
 * Approve and Cancel under it. Nothing is written before Approve, or before a
 * spoken yes that the app itself heard.
 */
export interface ApprovalData {
  items: PendingItem[];
  /** Keys of the rows still ticked. */
  selected: string[];
  status: 'waiting' | 'approved' | 'cancelled';
  /**
   * The row she is asking about right now, when the card is gone through one
   * change at a time (more than one distinct change on it). Highlighted.
   */
  current?: string;
  /** Which question that is, and out of how many: "2 of 3". */
  step?: number;
  total?: number;
}

/** How long a spoken answer has to stop growing before the app reads it. */
const ANSWER_SETTLE_MS = 900;

/** How long after the last tap on the screen the mic listens again. */
const SCREEN_BUSY_MS = 4_000;

/** How long the thread on screen waits to settle before it is written down. */
const LINES_SAVE_MS = 800;

export interface VoiceSession {
  state: VoiceState;
  lines: Line[];
  /** 0–1, for the orb. Follows the mic while listening and her voice while she speaks. */
  level: number;
  error: string | null;
  /** Changes from the last turn that can still be taken back. */
  undoable: AppliedChange[];
  /** While she talks: silence the rest of what she is saying. */
  toggle: () => void;
  /** Same conversation, typed instead of spoken. */
  send: (text: string) => void;
  /** Take one of the offered times and put the meeting there. */
  chooseTime: (lineId: string, iso: string) => void;
  /** Pick one of the presented cards. */
  chooseCard: (lineId: string, label: string) => void;
  /** Tap a checklist item to check it off. */
  /** Tick a checklist row, or untick one ticked here (puts it back). */
  checkItem: (lineId: string, itemId: string) => void;
  /** Tick or untick a row on a delete list. Nothing is deleted yet. */
  toggleDeletePick: (lineId: string, itemId: string) => void;
  /** Deletes the ticked rows of a delete list. */
  deletePicked: (lineId: string) => void;
  /** Puts back what a delete list deleted, from the card itself. */
  undoDeleted: (lineId: string) => void;
  /** Approve, cancel, or tick a row of the card of changes waiting for a yes. */
  approveChanges: (lineId: string) => void;
  cancelChanges: (lineId: string) => void;
  toggleApprovalItem: (lineId: string, key: string) => void;
  /** Stops her speaking: any touch on the screen means the user is busy with it. */
  hush: () => void;
  /** Settle a debt from a debt card. */
  settleDebt: (lineId: string, debtId: string) => void;
  /** The "Set reminders" button of a meeting plan: get-ready and leave reminders on the event. */
  setPrepReminders: (lineId: string) => void;
  undoLast: () => void;
  /** Forget the thread and start over from a greeting. */
  startOver: () => void;
  /**
   * Open a new conversation after this one has stopped.
   *
   * Keeps the thread — this is "carry on", not "start over". The new session
   * is handed what was said so far, so she picks up where it left off.
   */
  restart: () => void;
  end: () => void;
  /**
   * The user is typing (the text box has focus or holds a draft): the mic
   * stops sending until they are done, so the room is not taken for them.
   */
  setTyping: (typing: boolean) => void;
}

export function useVoiceSession(options: {
  userName?: string;
  /** Called after changes land, so the screen behind can refresh. */
  onChanged?: () => void;
}): VoiceSession {
  const { userName, onChanged } = options;

  const [state, setState] = useState<VoiceState>('starting');
  const [lines, setLines] = useState<Line[]>([]);
  const [level, setLevel] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [undoable, setUndoable] = useState<AppliedChange[]>([]);
  /**
   * Bumped to open a new conversation. The session lives in an effect keyed
   * on this, so raising it tears the old one down and opens a fresh one in
   * place — which is what `restart` does instead of remounting the screen.
   */
  const [runId, setRunId] = useState(0);

  const historyRef = useRef<TurnMessage[]>([]);
  /**
   * The tools she has called during the user's current request — what the
   * server checks her list of parts against when she calls request_checklist.
   */
  const ledgerRef = useRef<Ledger>(emptyLedger());
  /** The tap handlers need the current lines, not a render's. */
  const linesRef = useRef<Line[]>([]);
  linesRef.current = lines;
  const sessionRef = useRef<LiveSession | null>(null);
  /** Set once the screen is going away or the session was ended on purpose. */
  const doneRef = useRef(false);
  const stateRef = useRef<VoiceState>('starting');
  /**
   * The lines being written down as they are spoken: utterance or reply
   * number → the line on screen and its place in the saved history. A spoken
   * line grows word by word, so it is updated in place rather than appended.
   */
  const liveLinesRef = useRef(new Map<string, { lineId: string; index: number }>());
  /** A line typed before the conversation was open, sent once it is. */
  const pendingRef = useRef<string | null>(null);
  /**
   * What the user's latest request has added so far, and the breakdown line
   * showing it once there is one. Her calls for a single request arrive one
   * after another, so the card opens on the third entry and grows in place.
   */
  const breakdownRef = useRef<{ turn: string; lineId: string | null; items: BreakdownItem[] }>({
    turn: '',
    lineId: null,
    items: [],
  });
  const userNameRef = useRef(userName);
  userNameRef.current = userName;
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;
  /** The text box is in use; a session opened meanwhile starts muted. */
  const typingRef = useRef(false);
  /**
   * The session was closed because the app left the screen, not by the user:
   * coming back opens it again.
   */
  const backgroundedRef = useRef(false);
  /** `historyRef` holds a line still being spoken, not yet saved. */
  const unsavedRef = useRef(false);
  /** Permission requests in flight: their dialogs are not the app leaving. */
  const promptingRef = useRef(0);
  /** `hush`, for the handlers above where it is declared. */
  const hushRef = useRef<() => void>(() => undefined);
  /** Puts changes on the approval card; set further down, used by `runTool`. */
  /** Resolves to how many distinct changes the card now holds. */
  const holdRef = useRef<(writes: VoiceAction[]) => Promise<number>>(async () => 0);
  /** When each spoken utterance was first heard, to tell an answer from what came before the card. */
  const heardAtRef = useRef(new Map<string, number>());
  const answerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** The last card approved or cancelled by voice, so her own confirm_changes after it is not "nothing waiting". */
  const lastVoiceAnswerRef = useRef<{ at: number; result: string } | null>(null);
  /** Reads a spoken answer to the waiting card; set further down. */
  const voiceAnswerRef = useRef<(key: string, text: string) => void>(() => undefined);
  /** A spoken yes or no to the waiting card; set further down. */
  const confirmByVoiceRef = useRef<(approve: boolean) => Promise<string>>(async () =>
    JSON.stringify({ ok: false, error: 'Nothing is waiting for approval.' }),
  );
  /** The approval card of the request being answered, while it waits. */
  const approvalRef = useRef<{ lineId: string; turn: string } | null>(null);
  /**
   * A card with several distinct changes is answered one change at a time.
   * `askedAt` is when the current question was handed to her; `spoke` turns
   * true once she has started talking after that, so a yes the user said
   * before she asked is never taken for the answer.
   */
  const walkRef = useRef<{ lineId: string; walk: ApprovalWalk; askedAt: number; spoke: boolean } | null>(null);
  /** Spoken utterances already used as an answer; a transcript that grows later is not a second one. */
  const usedAnswersRef = useRef(new Set<string>());
  /** Moves the walk one answer on; set further down, used by the tick handler. */
  const stepWalkRef = useRef<(lineId: string, answer: StepAnswer) => void>(() => undefined);
  /**
   * The user is working the screen — ticking, tapping a button. She may
   * finish what she was saying, but the mic stops listening, so the room
   * (or the user muttering at the list) is not taken for a request. It
   * listens again a few seconds after the last tap; while the text box is
   * in use it stays off until that is done too.
   */
  const busyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const screenBusyRef = useRef<() => void>(() => undefined);
  screenBusyRef.current = () => {
    sessionRef.current?.setMuted(true);
    if (busyTimerRef.current) clearTimeout(busyTimerRef.current);
    busyTimerRef.current = setTimeout(() => {
      busyTimerRef.current = null;
      sessionRef.current?.setMuted(typingRef.current);
    }, SCREEN_BUSY_MS);
  };
  /** The lines last written to storage, so an unchanged thread is not written again. */
  const savedLinesRef = useRef<Line[]>([]);

  const setPhase = useCallback((next: VoiceState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  /** Into the thread on screen and into the saved history alike. */
  const say = useCallback((role: Line['role'], text: string) => {
    setLines((prev) => [...prev, { id: uuid(), role, text, at: Date.now() }]);
    historyRef.current = [...historyRef.current, { role, content: text }];
    // Saved after every line, so closing the screen mid-thought and coming
    // back does not lose what was already said.
    unsavedRef.current = false;
    void saveConversation(historyRef.current);
  }, []);

  /**
   * A spoken line, as far as it has been heard. The first words open it, the
   * rest rewrite it; `final` saves the thread.
   */
  const spoken = useCallback((role: Line['role'], key: string, text: string, final: boolean) => {
    if (!text) return;
    const live = liveLinesRef.current.get(key);
    if (!live) {
      const lineId = uuid();
      liveLinesRef.current.set(key, { lineId, index: historyRef.current.length });
      setLines((prev) => [...prev, { id: lineId, role, text, at: Date.now() }]);
      historyRef.current = [...historyRef.current, { role, content: text }];
    } else {
      setLines((prev) => prev.map((l) => (l.id === live.lineId ? { ...l, text } : l)));
      const h = historyRef.current;
      if (h[live.index]?.role === role) {
        historyRef.current = [...h.slice(0, live.index), { role, content: text }, ...h.slice(live.index + 1)];
      }
    }
    unsavedRef.current = !final;
    if (final) void saveConversation(historyRef.current);
  }, []);

  /**
   * Saves a line still being spoken. Only when there is one: a save stamps
   * the thread as fresh, and merely opening and closing the screen should not
   * keep an old conversation from going cold.
   */
  const saveUnsaved = useCallback(() => {
    if (!unsavedRef.current) return;
    unsavedRef.current = false;
    void saveConversation(historyRef.current);
  }, []);

  /**
   * Writes the thread on screen down, cards and all, next to the words.
   *
   * Not while a line is still being spoken: the words saved so far are a turn
   * behind the screen then, and lines stored against them would be thrown
   * out as out of step. The end of the line comes with a save of its own.
   */
  const saveShown = useCallback(() => {
    if (unsavedRef.current) return;
    const shown = linesRef.current;
    if (shown === savedLinesRef.current) return;
    savedLinesRef.current = shown;
    void saveLines(linesToSave(shown), historyRef.current);
  }, []);

  // Once the thread has been still for a moment, rather than on every word
  // of a reply as it streams in.
  useEffect(() => {
    const timer = setTimeout(saveShown, LINES_SAVE_MS);
    return () => clearTimeout(timer);
  }, [lines, saveShown]);

  /** The user has asked for something new: its additions start a fresh count. */
  const newRequest = useCallback((turn: string) => {
    if (breakdownRef.current.turn === turn) return;
    breakdownRef.current = { turn, lineId: null, items: [] };
  }, []);

  /** Counts what a tool just put in, and shows or grows the breakdown. */
  const tally = useCallback((applied: AppliedChange[]) => {
    const added = applied.flatMap((a) => (a.added ? [a.added] : []));
    if (added.length === 0) return;
    const b = breakdownRef.current;
    b.items = [...b.items, ...added];
    if (b.items.length < BREAKDOWN_MIN) return;
    const items = b.items;
    if (b.lineId) {
      const lineId = b.lineId;
      setLines((prev) => prev.map((l) => (l.id === lineId ? { ...l, breakdown: items } : l)));
      return;
    }
    const lineId = uuid();
    b.lineId = lineId;
    setLines((prev) => [...prev, { id: lineId, role: 'assistant', text: '', at: Date.now(), breakdown: items }]);
  }, []);

  /** A line for the screen only — a notice, not part of what was said. */
  const notice = useCallback((text: string) => {
    setLines((prev) => [...prev, { id: uuid(), role: 'assistant', text, at: Date.now() }]);
  }, []);

  /**
   * Tells her the agenda moved under her.
   *
   * Her prompt was written when the conversation opened. After she adds a task
   * the new one has an id she has never seen, so "move it to five" would have
   * nothing to point at; this hands her the current list, ids and all.
   */
  const refreshAgenda = useCallback(() => {
    void (async () => {
      try {
        const agenda = await agentAgenda(userNameRef.current);
        sessionRef.current?.sendContext(
          `The user's data has just changed. This is the current agenda — use these ids from now on:\n${agenda}`,
        );
      } catch {
        /* she still has the tool results; the next call sends fresh data anyway */
      }
    })();
  }, []);

  const changed = useCallback(
    (applied: AppliedChange[]) => {
      if (applied.length === 0) return;
      setUndoable(applied);
      onChangedRef.current?.();
      refreshAgenda();
    },
    [refreshAgenda],
  );

  // ── What a tool brings back ───────────────────────────────────────────────

  /**
   * Shows the cards a tool returned and applies its changes.
   *
   * Drawing is pulled out and run on its own. It takes ten to twenty seconds —
   * awaited here it would hold up the tool result, and she would sit silent
   * waiting for it. The placeholder goes in now and fills itself later.
   */
  const present = useCallback(
    async (actions: VoiceAction[]) => {
      const pick = <T,>(tool: string, parse: (a: Record<string, unknown>) => T | null) =>
        actions
          .filter((a) => a.tool === tool)
          .map((a) => parse(a.arguments ?? {}))
          .find((v): v is T => v !== null);

      for (const draw of actions.filter((a) => a.tool === 'create_image')) {
        const prompt = typeof draw.arguments?.prompt === 'string' ? draw.arguments.prompt : '';
        if (!prompt) continue;
        const shape = typeof draw.arguments?.shape === 'string' ? draw.arguments.shape : undefined;
        const id = uuid();
        setLines((prev) => [...prev, { id, role: 'assistant', text: '', drawing: true, at: Date.now() }]);
        void generateImage(prompt, shape)
          .then((imageUri) => {
            if (doneRef.current) return;
            setLines((prev) => prev.map((l) => (l.id === id ? { ...l, drawing: false, imageUri } : l)));
          })
          .catch((e: unknown) => {
            console.warn('[voice] drawing failed:', (e as Error)?.message ?? e);
            if (doneRef.current) return;
            setLines((prev) =>
              prev.map((l) => (l.id === id ? { ...l, drawing: false, text: t('voice.drawFailed') } : l)),
            );
          });
      }

      const visuals = {
        offer: pick('offer_times', parseOffer),
        cards: pick('present_cards', parseCards),
        checklist: pick('present_checklist', parseChecklist),
        deletePicker: pick('present_delete_picker', parseDeletePicker),
        confirmation: pick('present_confirmation', parseConfirmation),
        budget: pick('present_budget', parseBudget),
        timeline: pick('present_timeline', parseTimeline),
        quickActions: pick('present_actions', parseActions),
        debtSummary: pick('present_debt', parseDebt),
        weather: pick('present_weather', parseWeather),
        summary: pick('present_summary', parseSummary),
        prep: pick('present_prep', parsePrep),
      };
      // Once the breakdown is up for this request it already lists what
      // landed; a checklist, confirmation or summary of the same entries
      // would show them twice. She is told not to draw one, and once in a
      // while does anyway.
      const sorted = breakdownRef.current.lineId !== null;
      const shown = Object.fromEntries(
        Object.entries(visuals).filter(
          ([key, v]) => v && !(sorted && (key === 'checklist' || key === 'confirmation' || key === 'summary')),
        ),
      );
      // Its own line, under whatever she is saying about it: the words arrive
      // separately, as she speaks them.
      if (Object.keys(shown).length > 0) {
        setLines((prev) => [...prev, { id: uuid(), role: 'assistant', text: '', at: Date.now(), ...shown }]);
      }

      const rest = actions.filter((a) => !DISPLAY_TOOLS.has(a.tool));
      if (rest.length > 0) {
        const applied = await applyActions(rest);
        if (!doneRef.current) tally(applied);
        changed(applied);
      }
    },
    [changed, tally],
  );

  /** One tool call from her: run it on the server, apply what it decided, answer. */
  const runTool = useCallback(
    async (name: string, params: unknown): Promise<string> => {
      if (stateRef.current !== 'speaking') setPhase('thinking');
      const args = params && typeof params === 'object' ? (params as Record<string, unknown>) : {};
      // Her answer to the approval card, from a spoken yes or no. The session
      // has already checked the yes was the user's own words.
      if (name === 'confirm_changes') return confirmByVoiceRef.current(args.approve === true);
      // What the user said and what she has done about it so far. The server
      // cannot hear the live audio, so a long request's length and the "from
      // the list" in "take X off the list" reach it this way. The tools run
      // so far go only with request_checklist, which compares them with her
      // own list of the request's parts.
      const turn = userTurnCount(historyRef.current);
      const request = lastUserText(historyRef.current);
      const { result, actions } = await runAgentTool(name, args, userNameRef.current, {
        request,
        ...(name === 'request_checklist' ? { calls: callsForTurn(ledgerRef.current, turn) } : {}),
      });
      ledgerRef.current = recordCall(ledgerRef.current, turn, {
        name,
        ...(callTitle(args) ? { title: callTitle(args) } : {}),
        ok: resultOk(result),
      });
      if (doneRef.current) return result;
      // Cards and lookups show at once; anything that would change the
      // user's data waits on the approval card instead of being written.
      const writes = actions.filter((a) => WRITE_TOOLS.has(a.tool));
      await present(actions.filter((a) => !WRITE_TOOLS.has(a.tool)));
      if (writes.length === 0) return result;
      const rows = await holdRef.current(writes);
      return heldResult(result, rows);
    },
    [present, setPhase],
  );
  const runToolRef = useRef(runTool);
  runToolRef.current = runTool;

  // ── Failures ──────────────────────────────────────────────────────────────

  /**
   * Some failures are not bad luck: an exhausted quota or a server without the
   * agent set up will fail again on the next try, so the session stops and
   * says what is actually wrong instead of "sorry, I lost that one".
   */
  const fail = useCallback(
    (e: unknown) => {
      if (doneRef.current) return;
      const message = (e as Error)?.message ?? String(e);
      // A rate limit is kept apart from the quota: "too many requests a
      // minute" clears by itself, and calling it "out of credits" sent people
      // looking for a billing problem that was not there. Only the words of a
      // real quota or billing error count as one.
      const quota = /quota|credit|exhausted|billing/i.test(message);
      const reason =
        e instanceof VoiceUnavailableError
          ? e.reason
          : quota
            ? 'quota'
            : /^busy:|rate limit/i.test(message)
              ? 'busy'
              : null;
      console.warn('[voice] session failed:', reason ?? '', message);
      setError(reason ?? message);
      notice(
        reason === 'quota'
          ? t('voice.noCredits')
          : reason === 'busy'
            ? t('voice.busy')
            : reason === 'unconfigured'
            ? t('voice.notConfigured')
            : `${t('voice.hiccup')}\n⚠️ ${message}`,
      );
      setPhase('stopped');
    },
    [notice, setPhase],
  );

  // ── The session ───────────────────────────────────────────────────────────

  useEffect(() => {
    let cancelled = false;
    doneRef.current = false;
    liveLinesRef.current = new Map();

    // A permission dialog takes the app out of `active` (Android reports
    // `background`, iOS `inactive`) without the user leaving. Counted here so
    // the app-state listener below does not take it for leaving: it used to
    // close the session, reopen it when the dialog went, ask again, and so
    // round — the screen kept jumping.
    // When the last request is answered, a user who really did leave in the
    // meantime is caught up with: the listener stayed quiet while it waited.
    const promptDone = () => {
      promptingRef.current -= 1;
      if (promptingRef.current === 0 && !cancelled && AppState.currentState === 'background') {
        onAppState('background');
      }
    };
    // Only the question counts as a dialog, not the position fix after it.
    promptingRef.current += 1;
    void requestLocationPermission()
      .finally(promptDone)
      .then((granted) => {
        if (granted && !cancelled) {
          void startLocationTracking({ requireExistingPermission: true }).catch(() => undefined);
        }
      });

    (async () => {
      promptingRef.current += 1;
      const mic = await requestMicrophone().finally(promptDone);
      if (cancelled) return;
      if (mic !== 'granted') {
        setPhase('unavailable');
        // No error for a build without the native module: the screen says
        // that case on its own. A refusal is the user's to undo.
        setError(mic === 'unavailable' ? null : 'microphone');
        return;
      }

      // Pick the thread back up if there is a recent one. Only a conversation
      // that has gone cold gets a greeting — otherwise she would say hello
      // again in the middle of it.
      const earlier = await loadConversation();
      if (cancelled) return;
      historyRef.current = earlier;
      if (earlier.length === 0) {
        setLines([]);
      } else if (linesRef.current.length === 0) {
        // The thread as it was left, cards included, when the copy saved with
        // it matches these words; otherwise the words alone, as lines. A
        // `restart` on the same screen keeps what it already shows instead.
        const kept = linesFromSaved(await loadLines(earlier));
        if (cancelled) return;
        const shown: Line[] =
          kept && kept.length > 0 ? kept : earlier.map((m) => ({ id: uuid(), role: m.role, text: m.content }));
        savedLinesRef.current = shown;
        setLines(shown);
      }

      setPhase('starting');
      try {
        const session = await LiveSession.start(
          // Each connection gets a fresh ticket. A reconnect after Google
          // retires one carries the session on by its handle; failing that, the
          // thread so far goes into the new prompt.
          (resumeHandle) => openLiveSession(historyRef.current, userNameRef.current, resumeHandle),
          {
            onUserText: (n, text) => {
              if (doneRef.current) return;
              // A phantom turn ("Chiche." in a Hebrew conversation) is not
              // shown or saved. The transcript grows word by word, so a line
              // already on screen is left as it is rather than torn out.
              if (!liveLinesRef.current.has(`u${runId}:${n}`) && isLikelyNoise(text, getVoiceLanguage())) return;
              newRequest(`u${runId}:${n}`);
              spoken('user', `u${runId}:${n}`, text, false);
              voiceAnswerRef.current(`u${runId}:${n}`, text);
            },
            onAgentText: (n, text, phase) => {
              if (!doneRef.current) spoken('assistant', `a${runId}:${n}`, text, phase !== 'open');
            },
            onPhase: (phase) => {
              if (doneRef.current) return;
              if (phase === 'speaking' && walkRef.current) walkRef.current.spoke = true;
              setPhase(phase);
            },
            onToolCall: (name, args) => runToolRef.current(name, args),
            onDeleteHeld: (titles) => {
              if (doneRef.current || titles.length === 0) return;
              // Written by the app, not by her: the user sees exactly what
              // their yes would delete, whatever she says out loud. The same
              // list held twice in a row is shown once.
              const text = t('voice.confirmDelete', { items: titles.join(', ') });
              if (linesRef.current[linesRef.current.length - 1]?.text === text) return;
              notice(text);
            },
            onEnded: (error) => {
              sessionRef.current = null;
              if (doneRef.current) return;
              if (error) {
                fail(error);
                return;
              }
              setPhase('stopped');
            },
          },
          getVoiceLanguage(),
        );

        // `doneRef` too: the app may have gone to the background while the
        // session was opening, and a mic left open there is the bug this
        // guards against.
        if (cancelled || doneRef.current) {
          void session.close();
          return;
        }
        sessionRef.current = session;
        session.setMuted(typingRef.current);
        setPhase('listening');

        const typed = pendingRef.current;
        pendingRef.current = null;
        if (typed) {
          session.sendText(typed);
        } else if (earlier.length === 0) {
          session.sendText(SESSION_START);
        }
      } catch (e) {
        if (!cancelled) fail(e);
      }
    })();

    // Leaving the app closes the conversation. Nothing in the app is meant to
    // listen in the background, and an open session there kept the mic live
    // (with the system's recording indicator on) until the OS stopped it.
    // iOS passes through `inactive` on the way out; Android goes straight to
    // `background`. Coming back opens a new session on the same thread, with
    // no greeting, the way `restart` does.
    const appState = AppState.addEventListener('change', onAppState);

    function onAppState(next: string) {
      // A permission dialog on top of the app, not the user leaving it.
      if (promptingRef.current > 0) return;
      if (next === 'active') {
        if (!backgroundedRef.current) return;
        backgroundedRef.current = false;
        restartRef.current();
        return;
      }
      // Ended by the user, failed, or never allowed the mic: nothing to stop,
      // and nothing to reopen on the way back.
      if (doneRef.current || stateRef.current === 'stopped' || stateRef.current === 'unavailable') return;
      backgroundedRef.current = true;
      // Whatever was said so far, a reply cut off half way included, and the
      // cards beside it.
      saveUnsaved();
      saveShown();
      doneRef.current = true;
      const session = sessionRef.current;
      sessionRef.current = null;
      void session?.close().catch(() => undefined);
      setPhase('stopped');
    }

    return () => {
      cancelled = true;
      doneRef.current = true;
      appState.remove();
      // The reply being spoken is only saved once it is finished. Leaving in
      // the middle of it would lose it, so what was heard so far is kept —
      // and the thread on screen with it, which may still be waiting to save.
      saveUnsaved();
      saveShown();
      const session = sessionRef.current;
      sessionRef.current = null;
      void session?.close().catch(() => undefined);
      stopLocationTracking();
    };
    // Keyed on `runId` and nothing else: the session owns its own lifecycle,
    // and the only thing allowed to replace it is an explicit `restart()`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runId]);

  // The orb follows whoever is talking.
  useEffect(() => {
    const timer = setInterval(() => {
      const session = sessionRef.current;
      if (!session) return;
      setLevel(session.level(stateRef.current === 'speaking'));
    }, LEVEL_MS);
    return () => clearInterval(timer);
  }, []);

  // ── Controls ──────────────────────────────────────────────────────────────

  /** Silences the rest of her reply. Talking over her interrupts her outright. */
  const hush = useCallback(() => {
    if (stateRef.current !== 'speaking') return;
    sessionRef.current?.hush();
  }, []);
  hushRef.current = hush;

  const toggle = useCallback(() => {
    if (stateRef.current === 'speaking') hush();
  }, [hush]);

  const undoLast = useCallback(() => {
    const changes = undoable;
    setUndoable([]);
    void (async () => {
      // Newest first, so an update layered on a create unwinds cleanly.
      for (const change of [...changes].reverse()) {
        try {
          await change.undo();
        } catch {
          /* nothing better to do than carry on */
        }
      }
      onChangedRef.current?.();
      refreshAgenda();
    })();
  }, [refreshAgenda, undoable]);

  const end = useCallback(() => {
    doneRef.current = true;
    const session = sessionRef.current;
    sessionRef.current = null;
    void session?.close().catch(() => undefined);
    setPhase('stopped');
  }, [setPhase]);

  /**
   * Picks the conversation back up where it stopped.
   *
   * `doneRef` is lowered here as well as at the top of the effect: the
   * effect's own cleanup raises it, and a `restart` arriving in the same
   * commit would otherwise open a session that reads it as already finished.
   */
  const restart = useCallback(() => {
    doneRef.current = false;
    setError(null);
    setPhase('starting');
    setRunId((n) => n + 1);
  }, [setPhase]);
  /** For the app-state listener, which outlives the render that made it. */
  const restartRef = useRef(restart);
  restartRef.current = restart;

  const setTyping = useCallback((typing: boolean) => {
    typingRef.current = typing;
    // Closing the keyboard does not cut short a pause from a tap.
    sessionRef.current?.setMuted(typing || busyTimerRef.current !== null);
  }, []);

  /**
   * A typed turn. It joins the same conversation as a spoken one, so the two
   * can be mixed freely; her answer is spoken as well as shown.
   */
  const send = useCallback(
    (text: string) => {
      const said = text.trim();
      if (!said) return;
      // Typing while she talks means the user is done listening.
      hush();
      newRequest(`typed:${uuid()}`);
      say('user', said);
      const session = sessionRef.current;
      if (session) {
        session.sendText(said);
        setPhase('thinking');
        return;
      }
      // No conversation open: open one, and this line is what it starts with.
      pendingRef.current = said;
      if (stateRef.current === 'stopped') restart();
    },
    [hush, newRequest, restart, say, setPhase],
  );

  /**
   * Puts the meeting at one of the offered times.
   *
   * The choice is written onto the line rather than into component state, so
   * scrolling away and back does not forget it, and so an older offer further
   * up the thread keeps its own answer. She is told as well: otherwise she
   * would go on believing that hour is still free.
   */
  const chooseTime = useCallback(
    (lineId: string, iso: string) => {
      const line = linesRef.current.find((l) => l.id === lineId);
      const offer = line?.offer;
      if (!offer || line?.chosen || line?.restored) return;
      if (new Date(iso).getTime() <= Date.now()) return;

      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setLines((prev) => prev.map((l) => (l.id === lineId ? { ...l, chosen: iso } : l)));

      void (async () => {
        const endsAt = new Date(new Date(iso).getTime() + offer.durationMinutes * 60_000).toISOString();
        const applied = await applyActions([
          {
            tool: 'create_event',
            arguments: {
              title: offer.title,
              startsAt: iso,
              endsAt,
              ...(offer.location ? { location: offer.location } : {}),
            },
          },
        ]);

        if (applied.length === 0) {
          // `applyActions` swallows its own failures, so an empty result is
          // the only signal that nothing was written.
          setLines((prev) => prev.map((l) => (l.id === lineId ? { ...l, chosen: undefined } : l)));
          notice(t('voice.offerFailed'));
          return;
        }

        const when = new Date(iso).toLocaleString(locale(), {
          weekday: 'long',
          hour: '2-digit',
          minute: '2-digit',
        });
        historyRef.current = [
          ...historyRef.current,
          { role: 'user', content: t('voice.offerPicked', { time: when }) },
        ];
        say('assistant', t('voice.offerDone', { time: when }));
        sessionRef.current?.sendContext(
          `The user picked ${iso} from the times you offered; "${offer.title}" is now booked then.`,
        );
        changed(applied);
      })();
    },
    [changed, notice, say],
  );

  const chooseCard = useCallback(
    (lineId: string, label: string) => {
      const line = linesRef.current.find((l) => l.id === lineId);
      if (!line?.cards?.selectable || line.chosenCard || line.restored) return;
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setLines((prev) => prev.map((l) => (l.id === lineId ? { ...l, chosenCard: label } : l)));
      send(label);
    },
    [send],
  );

  /**
   * A tick made on this screen can be taken back: a second tap puts the task
   * back to open, or the item back on the list. It used to be one-way — tick
   * the wrong row and there was no undoing it from here.
   */
  const ticksRef = useRef(new Map<string, AppliedChange[]>());
  /** What each delete card deleted, for its own undo button. */
  const deleteUndoRef = useRef(new Map<string, AppliedChange[]>());
  const checkItem = useCallback(
    (lineId: string, itemId: string) => {
      screenBusyRef.current();
      const line = linesRef.current.find((l) => l.id === lineId);
      if (!line?.checklist || line.restored) return;
      const item = line.checklist.items.find((i) => i.id === itemId);
      if (!item) return;
      const key = `${lineId}:${itemId}`;
      const setChecked = (checked: boolean) =>
        setLines((prev) =>
          prev.map((l) =>
            l.id === lineId && l.checklist
              ? {
                  ...l,
                  checklist: {
                    ...l.checklist,
                    items: l.checklist.items.map((i) => (i.id === itemId ? { ...i, checked } : i)),
                  },
                }
              : l,
          ),
        );

      if (item.checked) {
        // Only a tick made here: one that came already done has nothing to undo.
        const made = ticksRef.current.get(key);
        if (!made) return;
        ticksRef.current.delete(key);
        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        setChecked(false);
        void Promise.all(made.map((c) => c.undo().catch(() => undefined))).then(() => {
          onChangedRef.current?.();
        });
        return;
      }

      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setChecked(true);
      const tool = line.checklist.kind === 'tasks' ? 'complete_task' : 'check_shopping_item';
      void applyActions([{ tool, arguments: { id: itemId, matchTitle: item.label } }]).then((applied) => {
        ticksRef.current.set(key, applied);
        changed(applied);
      });
    },
    [changed],
  );

  const setPicker = useCallback(
    (lineId: string, next: (p: DeletePickerData) => DeletePickerData) =>
      setLines((prev) =>
        prev.map((l) => (l.id === lineId && l.deletePicker ? { ...l, deletePicker: next(l.deletePicker) } : l)),
      ),
    [],
  );

  const toggleDeletePick = useCallback(
    (lineId: string, itemId: string) => {
      screenBusyRef.current();
      const line = linesRef.current.find((l) => l.id === lineId);
      const picker = line?.deletePicker;
      if (!picker || line.restored || picker.deleted) return;
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      setPicker(lineId, (p) => ({
        ...p,
        selected: p.selected.includes(itemId)
          ? p.selected.filter((id) => id !== itemId)
          : [...p.selected, itemId],
      }));
    },
    [setPicker],
  );

  /**
   * The user's own tap on Delete, with the rows they ticked in front of them:
   * that is the yes, so this deletes straight away rather than going back to
   * her to be asked again. Undo stays on offer, as for any deletion.
   */
  const deletePicked = useCallback(
    (lineId: string) => {
      screenBusyRef.current();
      const line = linesRef.current.find((l) => l.id === lineId);
      const picker = line?.deletePicker;
      if (!picker || line.restored || picker.deleted || picker.selected.length === 0) return;
      const chosen = picker.items.filter((i) => picker.selected.includes(i.id));
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setPicker(lineId, (p) => ({ ...p, deleted: chosen.map((i) => i.id), selected: [] }));
      const tool = DELETE_TOOL[picker.kind];
      void applyActions(
        chosen.map((i) => ({ tool, arguments: { id: i.id, matchTitle: i.label } })),
      ).then((applied) => {
        // Undo lives on this card, under its button — not in the bar at the
        // foot, which then followed the user through the rest of the talk.
        deleteUndoRef.current.set(lineId, applied);
        onChangedRef.current?.();
        refreshAgenda();
        // She is told in the app's words, so her next sentence matches what happened.
        sessionRef.current?.sendContext(
          `[APP] The user deleted on screen: ${chosen.map((i) => i.label).join(', ')}. Confirm in a few words; do not delete anything yourself.`,
        );
      });
    },
    [refreshAgenda, setPicker],
  );

  // ── Approval: nothing she decides is written until the user says so ──────

  const setApproval = useCallback(
    (lineId: string, next: (a: ApprovalData) => ApprovalData) =>
      setLines((prev) =>
        prev.map((l) => (l.id === lineId && l.approval ? { ...l, approval: next(l.approval) } : l)),
      ),
    [],
  );

  /** Changes from one request gather on one card, ticked, waiting. */
  holdRef.current = async (writes: VoiceAction[]): Promise<number> => {
    const tag = locale();
    // The entries these changes touch, as the phone holds them, so a deletion
    // or a move shows the day and time of what it is about to change — not
    // only the name she gave it.
    const known: Record<string, KnownEntry> = {};
    if (writes.some((w) => typeof w.arguments?.id === 'string')) {
      try {
        const [{ events }, { tasks }] = await Promise.all([api.listEvents(), api.listTasks()]);
        for (const e of events) known[e.id] = { title: e.title, startsAt: e.startsAt, endsAt: e.endsAt };
        for (const k of tasks) known[k.id] = { title: k.title, startsAt: k.dueAt, isTask: true };
      } catch {
        /* the names alone, then */
      }
    }
    // Money rows say their amount in the user's own currency, and a payment
    // being marked paid shows how much it is.
    let money: ((n: number) => string) | undefined;
    if (writes.some((w) => ['mark_paid', 'set_monthly_budget', 'add_money_entry'].includes(w.tool))) {
      try {
        const markingPaid = writes.some((w) => w.tool === 'mark_paid');
        const [prof, { entries }] = await Promise.all([
          storage.getProfile(),
          markingPaid ? api.listMoney() : Promise.resolve({ entries: [] }),
        ]);
        money = (n) => formatMoney(n, prof.currency, tag);
        for (const e of entries) known[e.id] = { title: e.description, amount: e.amount };
      } catch {
        /* plain figures, then */
      }
    }
    // A series of events is one row, however many occurrences it has.
    const items = describeChanges(writes, uuid, t, tag, known, money);
    if (items.length === 0) return 0;
    // On the record as "waiting", so "was it saved?" has a true answer while
    // the card is still open.
    void logChanges(items, 'waiting');
    const turn = breakdownRef.current.turn;
    const open = approvalRef.current;
    const openLine = open ? linesRef.current.find((l) => l.id === open.lineId) : undefined;
    if (open && open.turn === turn && openLine?.approval?.status === 'waiting') {
      // A card already being gone through takes the new rows into the walk.
      const walking = walkRef.current?.lineId === open.lineId ? walkRef.current : null;
      if (walking) {
        walking.walk = extendWalk(walking.walk, items);
        const total = walking.walk.order.length;
        setApproval(open.lineId, (a) => ({ ...a, total }));
      }
      setApproval(open.lineId, (a) => ({
        ...a,
        items: [...a.items, ...items],
        selected: [...a.selected, ...items.map((i) => i.key)],
      }));
      return (openLine?.approval?.items.length ?? 0) + items.length;
    }
    const lineId = uuid();
    approvalRef.current = { lineId, turn };
    setLines((prev) => [
      ...prev,
      {
        id: lineId,
        role: 'assistant',
        text: '',
        at: Date.now(),
        approval: { items, selected: items.map((i) => i.key), status: 'waiting' },
      },
    ]);
    return items.length;
  };

  /** Writes the ticked rows. Returns what was saved and what was left out. */
  const approveLine = useCallback(
    async (lineId: string, only?: string[]): Promise<{ saved: string[]; skipped: string[] } | null> => {
      const line = linesRef.current.find((l) => l.id === lineId);
      const approval = line?.approval;
      if (!approval || approval.status !== 'waiting' || line.restored) return null;
      // `only`: the rows the one-by-one answers left ticked, not yet drawn on screen.
      const keep = only ?? approval.selected;
      const chosen = approval.items.filter((i) => keep.includes(i.key));
      const skipped = approval.items.filter((i) => !keep.includes(i.key));
      setApproval(lineId, (a) => ({
        ...a,
        selected: keep,
        status: chosen.length > 0 ? 'approved' : 'cancelled',
        current: undefined,
      }));
      if (approvalRef.current?.lineId === lineId) approvalRef.current = null;
      if (walkRef.current?.lineId === lineId) walkRef.current = null;
      // The record: ticked rows are saved, unticked rows are not.
      if (chosen.length > 0) void settleChanges(chosen.map((i) => i.key), 'approved');
      if (skipped.length > 0) void settleChanges(skipped.map((i) => i.key), 'cancelled');
      if (chosen.length > 0) {
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        const applied = await applyActions(actionsOf(chosen));
        if (!doneRef.current) tally(applied);
        onChangedRef.current?.();
        refreshAgenda();
      }
      return { saved: chosen.map(itemLabel), skipped: skipped.map(itemLabel) };
    },
    [refreshAgenda, setApproval, tally],
  );

  const cancelLine = useCallback(
    (lineId: string) => {
      const line = linesRef.current.find((l) => l.id === lineId);
      if (!line?.approval || line.approval.status !== 'waiting' || line.restored) return false;
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      setApproval(lineId, (a) => ({ ...a, status: 'cancelled', current: undefined }));
      if (approvalRef.current?.lineId === lineId) approvalRef.current = null;
      if (walkRef.current?.lineId === lineId) walkRef.current = null;
      void settleChanges(line.approval.items.map((i) => i.key), 'cancelled');
      return true;
    },
    [setApproval],
  );

  /** The Approve button. */
  const approveChanges = useCallback(
    (lineId: string) => {
      screenBusyRef.current();
      void approveLine(lineId).then((done) => {
        if (!done) return;
        sessionRef.current?.sendContext(
          done.saved.length > 0
            ? `[APP] The user approved on screen. Saved: ${done.saved.join('; ')}.` +
                (done.skipped.length > 0 ? ` Left out (unticked): ${done.skipped.join('; ')}.` : '') +
                ' Confirm in a few words.'
            : '[APP] The user unticked everything; nothing was saved. Ask briefly what to change.',
        );
      });
    },
    [approveLine],
  );

  /** The Cancel button. */
  const cancelChanges = useCallback(
    (lineId: string) => {
      screenBusyRef.current();
      if (cancelLine(lineId)) {
        sessionRef.current?.sendContext(
          '[APP] The user cancelled on screen; nothing was saved. Ask briefly what to change.',
        );
      }
    },
    [cancelLine],
  );

  /** Ticks or unticks one row of the approval card. */
  const toggleApprovalItem = useCallback(
    (lineId: string, key: string) => {
      screenBusyRef.current();
      const line = linesRef.current.find((l) => l.id === lineId);
      if (!line?.approval || line.approval.status !== 'waiting' || line.restored) return;
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      // Unticking the row being asked about is a no to it: on to the next one.
      const walking = walkRef.current?.lineId === lineId ? walkRef.current : null;
      if (walking && walkCurrent(walking.walk)?.key === key && line.approval.selected.includes(key)) {
        stepWalkRef.current(lineId, 'no');
        return;
      }
      setApproval(lineId, (a) => ({
        ...a,
        selected: a.selected.includes(key) ? a.selected.filter((k) => k !== key) : [...a.selected, key],
      }));
    },
    [setApproval],
  );

  /** The newest card still waiting, whichever request it came from. */
  const waitingCard = () =>
    [...linesRef.current].reverse().find((l) => l.approval?.status === 'waiting' && !l.restored);

  /** What the user said last, as far as it has been heard. */
  const lastUserWords = () => {
    const h = historyRef.current;
    for (let i = h.length - 1; i >= 0; i--) if (h[i]!.role === 'user') return h[i]!.content;
    return '';
  };

  const answerText = (done: { saved: string[]; skipped: string[] } | null, approved: boolean) =>
    approved
      ? JSON.stringify({
          ok: true,
          saved: done?.saved ?? [],
          ...(done && done.skipped.length > 0 ? { leftOut: done.skipped } : {}),
          instruction: 'It is saved now. Confirm in a few words what was saved.',
        })
      : JSON.stringify({
          ok: true,
          cancelled: true,
          instruction: 'Nothing was saved. Ask briefly what to change.',
        });

  /** Starts going through a card one change at a time: marks the first and has her ask about it. */
  const beginWalk = (card: Line, walk: ApprovalWalk) => {
    const approval = card.approval;
    const first = walkCurrent(walk);
    const item = approval?.items.find((i) => i.key === first?.key);
    if (!approval || !first || !item) return;
    walkRef.current = { lineId: card.id, walk, askedAt: Date.now(), spoke: false };
    setApproval(card.id, (a) => ({ ...a, current: first.key, step: 1, total: walk.order.length }));
    sessionRef.current?.sendContext(
      askAboutLine(
        item,
        1,
        walk.order.length,
        first.destructive,
        "Several separate changes are waiting on the user's screen and nothing is saved. The app now goes through them one at a time; the user's last words were NOT an answer to any particular change.",
      ),
    );
  };

  /**
   * One answer to the change being asked about: yes keeps it, no drops it, and
   * on to the next. When none is left the ticked ones are saved — the same path
   * as the Approve button — and she is told what was and was not saved.
   */
  stepWalkRef.current = (lineId: string, answer: StepAnswer) => {
    const w = walkRef.current;
    const approval = linesRef.current.find((l) => l.id === lineId)?.approval;
    if (!w || w.lineId !== lineId || !approval || approval.status !== 'waiting') return;
    const sel = approval.selected;
    const here = walkCurrent(answerStep(w.walk, 'unclear', sel).walk);
    const r = answerStep(w.walk, answer, sel);
    if (answer === 'unclear' && here) return;
    const said = here ? approval.items.find((i) => i.key === here.key) : undefined;

    if (r.finished) {
      // Not walked again, and no second answer can reach it while it saves.
      walkRef.current = null;
      void (async () => {
        const done = await approveLine(lineId, r.selected);
        if (!done) return;
        const result = answerText(done, done.saved.length > 0);
        lastVoiceAnswerRef.current = { at: Date.now(), result };
        sessionRef.current?.sendContext(
          done.saved.length > 0
            ? `[APP] The user went through the changes one by one. The app saved: ${done.saved.join('; ')}.` +
                (done.skipped.length > 0 ? ` NOT saved (the user said no or unticked): ${done.skipped.join('; ')}.` : '') +
                ' Confirm in a few words what was saved and what was not. Do not call confirm_changes.'
            : '[APP] The user said no to every change; nothing was saved. Ask briefly what to change. Do not call confirm_changes.',
        );
      })();
      return;
    }

    const next = walkCurrent(r.walk);
    const nextItem = next ? approval.items.find((i) => i.key === next.key) : undefined;
    if (!next || !nextItem) return;
    w.walk = r.walk;
    w.askedAt = Date.now();
    w.spoke = false;
    setApproval(lineId, (a) => ({
      ...a,
      selected: r.selected,
      current: next.key,
      step: r.walk.index + 1,
      total: r.walk.order.length,
    }));
    sessionRef.current?.sendContext(
      askAboutLine(
        nextItem,
        r.walk.index + 1,
        r.walk.order.length,
        next.destructive,
        said ? `The user ${answer === 'yes' ? 'approved' : 'dropped'} "${itemLabel(said)}".` : 'The previous change is settled.',
      ),
    );
  };

  /**
   * The user's spoken answer to the card, read by the app itself.
   *
   * Leaving it to her meant her confirm_changes often arrived before the
   * words had been written down, and "I approve" was refused until the user
   * fought with her. So while a card waits, any short answer that agrees —
   * "כן", "אני מאשר", "סבבה", "תשמרי" — saves it, and a plain no cancels it,
   * once the transcript has settled. Only an answer begun after the card
   * appeared counts, and a long sentence with a yes inside ("yes, but move
   * the second one") is a new request, not an answer.
   */
  voiceAnswerRef.current = (key: string, text: string) => {
    if (!heardAtRef.current.has(key)) heardAtRef.current.set(key, Date.now());
    if (answerTimerRef.current) clearTimeout(answerTimerRef.current);
    answerTimerRef.current = setTimeout(() => {
      answerTimerRef.current = null;
      if (doneRef.current) return;
      const card = waitingCard();
      const startedAt = heardAtRef.current.get(key) ?? Date.now();
      if (!card || (card.at ?? 0) > startedAt) return;
      if (text.trim().split(/\s+/).length > 6) return;
      const answer = readStepAnswer(text);
      const yes = answer === 'yes';
      const no = answer === 'no';
      if (!yes && !no) return;
      if (usedAnswersRef.current.has(key)) return;

      // More than one distinct change on the card: a spoken answer never
      // approves the card. The first one starts the walk (and decides nothing);
      // after that each answer is for the one change being asked about.
      const approval = card.approval!;
      const walking = walkRef.current?.lineId === card.id ? walkRef.current : null;
      if (walking) {
        // Only words said after she asked, and after she began to ask.
        if (!walking.spoke || startedAt < walking.askedAt) return;
        usedAnswersRef.current.add(key);
        stepWalkRef.current(card.id, yes ? 'yes' : 'no');
        return;
      }
      const plan = planApprovalWalk(approval.items, approval.selected);
      if (plan) {
        usedAnswersRef.current.add(key);
        beginWalk(card, plan);
        return;
      }

      void (async () => {
        const done = yes ? await approveLine(card.id) : cancelLine(card.id) ? null : undefined;
        if (done === undefined || (yes && !done)) return;
        const result = answerText(done ?? null, yes);
        lastVoiceAnswerRef.current = { at: Date.now(), result };
        sessionRef.current?.sendContext(
          yes
            ? `[APP] The user agreed out loud and the app saved it: ${(done?.saved ?? []).join('; ')}. Confirm in a few words. Do not call confirm_changes.`
            : '[APP] The user said no out loud; nothing was saved. Ask briefly what to change. Do not call confirm_changes.',
        );
      })();
    }, ANSWER_SETTLE_MS);
  };

  confirmByVoiceRef.current = async (approve: boolean) => {
    // Her call can come before the user's words have been heard in full:
    // give the app's own reading of them a moment to land first.
    await new Promise((r) => setTimeout(r, ANSWER_SETTLE_MS + 300));
    const recent = lastVoiceAnswerRef.current;
    if (recent && Date.now() - recent.at < 20_000) return recent.result;
    const card = waitingCard();
    if (!card) return JSON.stringify({ ok: false, error: 'Nothing is waiting for approval.' });
    // Several distinct changes: her yes or no is never for the whole card.
    // The app asks about them one at a time and saves what was approved.
    if (walkRef.current?.lineId === card.id || planApprovalWalk(card.approval!.items, card.approval!.selected)) {
      return JSON.stringify({
        ok: false,
        error: 'Not saved: several changes are waiting and each one needs its own answer.',
        instruction:
          'Do not call confirm_changes. The app goes through the changes one at a time and tells you which one to ask about. ' +
          'Until it does, say briefly that you will go through them one by one, or that they can tap Approve.',
      });
    }
    if (!approve) {
      cancelLine(card.id);
      return answerText(null, false);
    }
    // She may only approve on the user's behalf when what the user said agrees.
    if (!isClearYes(lastUserWords())) {
      return JSON.stringify({
        ok: false,
        error: 'Not saved: what the user said was not an agreement.',
        instruction: 'Wait for their answer, or tell them they can tap Approve. Never ask them to say a particular word.',
      });
    }
    return answerText(await approveLine(card.id), true);
  };

  /** Puts back what this card deleted, and the card back to before. */
  const undoDeleted = useCallback(
    (lineId: string) => {
      screenBusyRef.current();
      const applied = deleteUndoRef.current.get(lineId);
      const line = linesRef.current.find((l) => l.id === lineId);
      if (!applied || !line?.deletePicker?.deleted) return;
      deleteUndoRef.current.delete(lineId);
      const back = line.deletePicker.items
        .filter((i) => line.deletePicker!.deleted!.includes(i.id))
        .map((i) => i.label);
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      setPicker(lineId, (p) => ({ ...p, deleted: undefined, selected: [] }));
      void Promise.all(applied.map((c) => c.undo().catch(() => undefined))).then(() => {
        onChangedRef.current?.();
        refreshAgenda();
        sessionRef.current?.sendContext(
          `[APP] The user undid that deletion; these are back: ${back.join(', ')}. Acknowledge in a few words.`,
        );
      });
    },
    [refreshAgenda, setPicker],
  );

  const settleDebt = useCallback(
    (lineId: string, debtId: string) => {
      const line = linesRef.current.find((l) => l.id === lineId);
      if (!line?.debtSummary || line.restored) return;
      const debt = line.debtSummary.debts.find((d) => d.id === debtId);
      if (!debt) return;
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setLines((prev) =>
        prev.map((l) =>
          l.id === lineId
            ? {
                ...l,
                debtSummary: {
                  ...l.debtSummary!,
                  debts: l.debtSummary!.debts.filter((d) => d.id !== debtId),
                },
              }
            : l,
        ),
      );
      void applyActions([
        { tool: 'settle_debt', arguments: { id: debtId, matchTitle: debt.person } },
      ]).then(changed);
    },
    [changed],
  );

  /**
   * The user's own tap on "Set reminders", with the card's times in front of
   * them: that is the yes, so this applies straight away — the same footing
   * as Delete on a delete list or tapping an offered time — rather than
   * raising a second approval card that repeats the same two lines. (When
   * SHE proposes reminders, `set_event_reminders` is held on the approval
   * card like any other change.) Undo is the usual one; the button turns into
   * "Reminders set".
   */
  const setPrepReminders = useCallback(
    (lineId: string) => {
      screenBusyRef.current();
      const line = linesRef.current.find((l) => l.id === lineId);
      const prep = line?.prep;
      if (!prep || line.restored || prep.remindersSet || !prep.eventId || prep.reminders.length === 0) return;
      const mark = (remindersSet: boolean) =>
        setLines((prev) =>
          prev.map((l) => (l.id === lineId && l.prep ? { ...l, prep: { ...l.prep, remindersSet } } : l)),
        );
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      mark(true);
      void applyActions([
        {
          tool: 'set_event_reminders',
          arguments: { id: prep.eventId, matchTitle: prep.title, reminders: prep.reminders },
        },
      ]).then((applied) => {
        if (applied.length === 0) {
          // `applyActions` swallows its own failures: empty means nothing was
          // written (the event is gone, or those moments have passed).
          mark(false);
          notice(t('prep.setFailed'));
          return;
        }
        changed(applied);
        sessionRef.current?.sendContext(
          `[APP] The user tapped "Set reminders" on the plan for "${prep.title}": reminders are now set. Confirm in a few words; do not call set_event_reminders yourself.`,
        );
      });
    },
    [changed, notice],
  );

  const startOver = useCallback(() => {
    historyRef.current = [];
    ledgerRef.current = emptyLedger();
    liveLinesRef.current = new Map();
    breakdownRef.current = { turn: '', lineId: null, items: [] };
    walkRef.current = null;
    usedAnswersRef.current = new Set();
    setLines([]);
    setUndoable([]);
    void clearConversation();
  }, []);

  return {
    state,
    lines,
    level,
    error,
    undoable,
    toggle,
    send,
    chooseTime,
    chooseCard,
    checkItem,
    toggleDeletePick,
    deletePicked,
    undoDeleted,
    approveChanges,
    cancelChanges,
    toggleApprovalItem,
    hush,
    settleDebt,
    setPrepReminders,
    undoLast,
    startOver,
    restart,
    end,
    setTyping,
  };
}
