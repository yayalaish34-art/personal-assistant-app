import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type OpenAI from 'openai';

import { getOpenAI } from '../chat/llm.js';
import { config } from '../../config.js';
import { logger } from '../../lib/logger.js';
import { reviewSchedule, type KnownEvent, type ProposedEvent } from './schedule.js';
import { UNKNOWN_PLACE_MINUTES, findTime, freeWindowsForDay, fromLocal, today, type AvailabilityEvent } from './availability.js';
import { findFreeSlots, toZonedIso } from './slots.js';
import { planSeries } from './recurrence.js';
import {
  geocode,
  geocodePlace,
  drivingRoute,
  distanceKm,
  travelMinutes,
  searchNearby,
  findNearbySmart,
  drivingMinutes,
  eventPoint,
  type Point,
  type TravelLeg,
} from './travel.js';
import type { TravelMode as RouteMode } from '../maps/google.js';
import { classifyErrand } from './errand-classifier.js';
import { CATEGORY_OSM_TAGS } from './places-index.js';
import {
  BUDGET_ARG_SCHEMAS,
  BUDGET_TOOLS,
  answerBudgetStatus,
  describeBudgetAndPlanned,
  paidRows,
  reviewMarkPaid,
  reviewMoneyEntryDate,
} from './budget.js';
import { PREP_ARG_SCHEMAS, PREP_RULES, PREP_TOOLS, answerPlanPrep } from './prep.js';
import {
  PROJECT_ARG_SCHEMAS,
  PROJECT_PROMPT_LINES,
  PROJECT_TOOLS,
  answerCreateProject,
  answerDelayTask,
  answerProjectStatus,
  describeProjects,
  describeTaskExtras,
} from './projects.js';
import {
  PLANNING_ARG_SCHEMAS,
  PLANNING_RULES,
  PLANNING_TOOLS,
  answerPlanWeek,
  answerPlanWorkBlocks,
} from './planning.js';
import {
  ERRAND_ARG_SCHEMAS,
  ERRAND_RULES,
  ERRAND_TOOLS,
  answerFitErrands,
  clashPriorities,
  priorityFacts,
} from './errands.js';
import { LISTS_RULES, reviewListVsEvent, withRelatedGroceries } from './listlinks.js';
import {
  clauseAbout,
  clauseCount,
  contentWords,
  overlap,
  plausiblyNamed,
  saidClock,
  saidWhen,
  strongMatch,
} from './request-words.js';
import {
  CHECKLIST_ARG_SCHEMAS,
  CHECKLIST_RULES,
  CHECKLIST_TOOLS,
  answerRequestChecklist,
  describeCall,
  type ToolCallRecord,
} from './checklist.js';
import { STATUS_ARG_SCHEMAS, STATUS_RULES, STATUS_TOOLS, answerWhatsDone } from './status.js';
import { SPOKEN_RULES, spokenClock, spokenField } from './spoken.js';

/**
 * The one way past the "too close to an event with no place" check. Only
 * after the user, told about that event, said to book it anyway.
 */
/**
 * A place found by name this far from the user is far likelier misheard than
 * meant. "קריית אונו" came through as "Crea Tono", which the map put in Japan,
 * 9,057 km away — and she read out Japanese shops at "a 2-minute walk".
 * Israel end to end is under 500 km, so anything past it is asked about.
 */
const FAR_PLACE_KM = 500;

const CONFIRMED_FAR_HELP =
  'Set true ONLY when you already told the user the place came out very far away and they confirmed they mean a place there. Never on a first attempt.';

/** For every argument that names a place by its words. */
const PLACE_WORDS_HELP =
  ' Whatever name the user said here IS a place — a town, a mall, a street, a business — even when you did not quite catch it: never a product, a model number or a brand item ("Canon CR-N300" was "קניון קריית אונו"). In a Hebrew conversation write it in Hebrew letters, as you heard it ("קריית אונו", never "Kiryat Ono" or "Crea Tono"); a name in English letters is sent back. If you cannot make it out, ask the user to say the place again instead of guessing.';

const CONFIRMED_CLASH_HELP =
  'Set true when another task or event is at that time and the user explicitly wants THIS one there anyway — they said it is more urgent / more important, or to put it there, or to move the other one — and you are preparing the whole plan: this entry here AND the other entry moved to the free slot the clash result suggested (suggestedMove), all on the approval card. Never set it when the user said nothing about the clash.';

/**
 * How hard the reminder rings on the phone (frontend/src/lib/alertLevel.ts).
 * Only ever what the user asked for: a reminder that suddenly rings like an
 * alarm clock, unasked, is worse than one that is quiet.
 */
const ALERT_LEVEL_HELP =
  'How hard the reminder rings. Set ONLY when the user asked for it. "alarm" when they want it to ring like an alarm clock — they said alarm, wake me, ring loudly, it must not be missed ("תעשי שעון מעורר", "שיצלצל כמו שעון", "תעירי אותי", "אסור לי לפספס את זה"). "important" when they said it is important or should come through a Focus / do-not-disturb ("תזכורת חשובה", "שלא יתפספס בשקט"). "normal" only to turn a louder one back down. Omit it otherwise.';
const ALERT_LEVEL_PROP = {
  type: 'string',
  enum: ['normal', 'important', 'alarm'],
  description: ALERT_LEVEL_HELP,
} as const;
const alertLevelArg = z.enum(['normal', 'important', 'alarm']).optional();

const CONFIRMED_TIGHT_HELP =
  'Set true ONLY when you already told the user this time is close to another event whose place is unknown and they explicitly said to book it anyway. Never set it on a first attempt.';

const CONFIRMED_PAST_HELP =
  'Set true ONLY when you already told the user this time has already passed and they explicitly said to record it at that time anyway. Never set it on a first attempt.';

/**
 * What she is told whenever the entry the user named is not on the agenda.
 * She was seen acting as if "the meeting with Ofaki" existed, and picking another
 * meeting; this says what to say instead.
 */
const NOT_FOUND_INSTRUCTION =
  'The entry the user named is NOT on the agenda. Say so plainly in one short sentence in Hebrew, with the name they used — "לא מצאתי פגישה עם אופקי". ' +
  'Do NOT say it was found, cancelled, moved or changed, do NOT take another entry in its place, and do NOT make one up. Nothing was changed. ' +
  'Only if they then ask what is on the agenda, read it from the agenda.';

const CONFIRMED_TIME_HELP =
  'Set true ONLY after you asked the user at what time the entry should be and they answered — said the hour, or said yes to "באותה שעה?" (the same time). Never set it on a first attempt: when the user did not say the hour, the server refuses the move and tells you to ask.';

const CONFIRMED_TARGET_HELP =
  'Set true ONLY after you asked the user WHICH entry (several fit that day) and they answered. Never set it on a first attempt.';

const WHOLE_SERIES_HELP =
  'Only for an event marked "(repeats — one occurrence of a series)" in the agenda. By default a change or a deletion touches just that one occurrence. Set true ONLY when the user said it is for the whole series — "every Tuesday from now on", "cancel the whole thing", "stop the weekly workout": then it applies to that occurrence and all the later ones. Never set it for "this Tuesday", "next week\'s one" or "just this time".';

/** Every category the local snapshot knows, so the tool can ask for any of them. */
const NEARBY_CATEGORIES = Object.keys(CATEGORY_OSM_TAGS) as [string, ...string[]];

// The voice assistant's turn: what she heard in, what she says back plus the
// changes to apply.
//
// This is the stateless sibling of /chat/message. That endpoint owns rows in
// the database; this one owns nothing. The device stores its own tasks and
// events, so it sends a snapshot of them with every turn and applies the
// actions that come back. The model therefore never touches the data — it
// proposes, the device executes, and an id the model invents cannot match
// anything in the snapshot and is dropped here before it is ever returned.

// ─── Snapshot: what the device knows ────────────────────────────────────────

export const snapshotSchema = z.object({
  tasks: z
    .array(
      z.object({
        id: z.string().min(1),
        title: z.string(),
        notes: z.string().nullish(),
        dueAt: z.string().nullish(),
        isDone: z.boolean().default(false),
        /** Number of times the user has pushed this task's dueAt later. */
        postponeCount: z.number().int().min(0).default(0),
        /** When the last postponement happened, if any. ISO-8601. */
        lastPostponedAt: z.string().nullish(),
        // Projects (see projects.ts): all optional, so an older install is unchanged.
        projectId: z.string().nullish(),
        /** Ids of the tasks this one waits for. */
        dependsOn: z.array(z.string()).max(30).nullish(),
        durationMinutes: z.number().positive().finite().nullish(),
        priority: z.enum(['Low', 'Medium', 'High']).nullish(),
        /** The place an errand belongs to ("the pharmacy on Herzl"), if the user gave one. */
        locationHint: z.string().max(200).nullish(),
      }),
    )
    .max(200)
    .default([]),
  /** Projects: a plan whose tasks wait on each other. */
  projects: z
    .array(
      z.object({
        id: z.string().min(1),
        title: z.string(),
        deadline: z.string().nullish(),
      }),
    )
    .max(50)
    .optional(),
  events: z
    .array(
      z.object({
        id: z.string().min(1),
        title: z.string(),
        note: z.string().nullish(),
        startsAt: z.string(),
        endsAt: z.string().nullish(),
        /** Free text, as the user typed it. Geocoded when a journey is checked. */
        location: z.string().nullish(),
        /**
         * Where `location` was resolved to, once, when the event was saved.
         * When present the server uses these and never geocodes the text —
         * that single lookup is the cheapest one there is.
         */
        locationLat: z.number().finite().min(-90).max(90).nullish(),
        locationLng: z.number().finite().min(-180).max(180).nullish(),
        locationPlaceId: z.string().max(300).nullish(),
        /** One occurrence of a repeating event (the device keeps the series). */
        repeats: z.boolean().optional(),
      }),
    )
    .max(200)
    .default([]),
  // Everything below arrived after tasks and events, so an older install sends
  // none of it and each list defaults to empty rather than failing the turn.
  /** What is on the shopping list, bought or not. */
  shopping: z
    .array(
      z.object({
        id: z.string().min(1),
        name: z.string(),
        quantity: z.string().nullish(),
        isBought: z.boolean().default(false),
        note: z.string().nullish(),
        /** The event this was added for, in the same request (see listlinks.ts). */
        forEventId: z.string().max(200).nullish(),
      }),
    )
    .max(200)
    .default([]),
  /**
   * What became of the last changes she prepared, kept by the phone because the
   * approval cards live there (see status.ts). Newest first, at most 20.
   */
  recentChanges: z
    .array(
      z.object({
        tool: z.string().max(60),
        verb: z.string().max(80).nullish(),
        title: z.string().max(200),
        detail: z.string().max(300).nullish(),
        at: z.string().max(40),
        outcome: z.enum(['approved', 'cancelled', 'waiting']),
      }),
    )
    .max(30)
    .optional(),
  /** Income and expenses, this month and the one before. */
  money: z
    .array(
      z.object({
        id: z.string().min(1),
        kind: z.enum(['income', 'expense']),
        description: z.string(),
        amount: z.number().finite(),
        date: z.string(),
        category: z.string().nullish(),
        /**
         * 'planned' = due on `date` and not paid yet. Missing = paid, which is
         * what every older install sends. Planned rows never count as spent.
         */
        status: z.enum(['paid', 'planned']).nullish(),
      }),
    )
    .max(400)
    .default([]),
  /** The overall budget per month, `{ 'YYYY-MM': amount }`. */
  monthBudgets: z.record(z.string(), z.number().finite()).optional(),
  /** Money owed either way. */
  debts: z
    .array(
      z.object({
        id: z.string().min(1),
        direction: z.enum(['owe', 'owed']),
        person: z.string(),
        amount: z.number().finite(),
        description: z.string().nullish(),
        isSettled: z.boolean().default(false),
      }),
    )
    .max(100)
    .default([]),
  /** Monthly limit per expense category, as the user set them. */
  budgets: z.record(z.string(), z.number().finite()).default({}),
  /** ISO 4217, so she says amounts in the right money. */
  currency: z.string().max(8).nullish(),
});

export type Snapshot = z.infer<typeof snapshotSchema>;

// ─── Profile: what the opening questionnaire learned ────────────────────────

/**
 * The answers from onboarding, as the device holds them.
 *
 * Every field has a default, because the questionnaire can be skipped and
 * because an install from before it existed sends nothing at all. Nothing here
 * is required for a turn to work — it makes her answers fit the person rather
 * than the average one.
 */
export const profileSchema = z.object({
  workStartHour: z.number().int().min(0).max(23).default(9),
  workEndHour: z.number().int().min(0).max(23).default(18),
  sleepStartHour: z.number().int().min(0).max(23).default(23),
  sleepEndHour: z.number().int().min(0).max(23).default(7),
  bufferMinutes: z.number().int().min(0).max(120).default(15),
  taskReminderMinutes: z.number().int().min(0).max(1440).default(15),
  /**
   * How long the user needs to get ready in the morning (shower, dress,
   * coffee). Used by the agent when the user asks "when should I start
   * getting ready" or when scheduling a morning event — she will suggest
   * `startsAt - prepTimeMinutes - travelTime` as the heads-up moment.
   */
  prepTimeMinutes: z.number().int().min(0).max(240).default(30),
  eventTypes: z.array(z.string().max(40)).max(20).default([]),
  fixedCommitments: z.string().max(500).default(''),
  workDays: z.array(z.number().int().min(0).max(6)).max(7).optional(),
  focusPeriod: z.enum(['morning', 'afternoon', 'evening', 'flexible']).optional(),
  primaryGoal: z.enum(['balance', 'productivity', 'lessStress', 'health', 'finances']).optional(),
  sleepQuality: z.enum(['rested', 'tired', 'irregular', 'unspecified']).optional(),
  assistanceStyle: z.enum(['brief', 'guided', 'proactive']).optional(),
  // The eight deeper personalization answers. All optional; 'unspecified'
  // means the question was skipped and the agent should not infer a bias.
  energyLow: z.enum(['lateMorning', 'afternoon', 'afterDinner', 'steady', 'unspecified']).optional(),
  weekendRhythm: z.enum(['rest', 'catchUp', 'family', 'adventure', 'mixed', 'unspecified']).optional(),
  socialBattery: z.enum(['fills', 'drains', 'depends', 'balanced', 'unspecified']).optional(),
  planningDensity: z.enum(['theHour', 'looseAnchors', 'shortList', 'justNext', 'unspecified']).optional(),
  moneyMood: z.enum(['safeToSpend', 'whatIsComing', 'fullPicture', 'noSurprises', 'unspecified']).optional(),
  household: z.array(z.enum(['partner', 'kids', 'parents', 'roommates', 'justMe'])).max(5).optional(),
  commute: z.enum(['car', 'transit', 'walk', 'mix', 'unspecified']).optional(),
  /**
   * Where "from home" and "from work" start, as the user typed them. Empty
   * when not given: travel then starts from the phone's position.
   */
  homeAddress: z.string().trim().max(200).optional(),
  workAddress: z.string().trim().max(200).optional(),
});

export type Profile = z.infer<typeof profileSchema>;

// ─── Tools the device executes ──────────────────────────────────────────────

/**
 * Anything that touches an existing entry has to name it as well as identify
 * it. Asked to delete a meeting that isn't there, the model would otherwise
 * pick the nearest row and announce it as the one the user named — which is
 * how "delete my bank meeting" quietly deleted a standup during testing.
 * Writing the title out forces the mismatch into the model's own output, and
 * the server checks it against the row before the action ever reaches the
 * device.
 */
const MATCH_TITLE_HELP =
  'The exact title of the entry you are acting on, copied from the agenda. It must be the entry the user actually named.';

export const ACTION_TOOLS = [
  {
    type: 'function' as const,
    function: {
      name: 'create_image',
      description:
        'Draw a picture, when the user asks for one — an image, a drawing, an illustration. Not for anything that belongs on the agenda. The picture takes up to a minute and appears on screen by itself: say you are drawing it, not that it is done, and never offer to send it.',
      parameters: {
        type: 'object',
        properties: {
          prompt: {
            type: 'string',
            description:
              "What to draw, in English and in full, however the user phrased it. Say what is in the picture and how it looks; do not name a style unless the user did.",
          },
          shape: {
            type: 'string',
            enum: ['square', 'portrait', 'landscape'],
            description: 'Omit unless the user asked for a shape.',
          },
        },
        required: ['prompt'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'create_task',
      description:
        'Add a new task (something to do, with an optional due date). Set dueAt ONLY when the user said a day or time for THIS task; otherwise omit it and ask "מתי להזכיר לך?" — never choose a time yourself (the server refuses it). A task given a time that another open task or an event already holds is not added: you are told what is there, and you ask the user before trying again. Pass locationHint when the user tied the task to a place rather than a time ("כשאהיה בחיפה", "when I\'m near the office") — the device uses it to fire the reminder on geofence enter instead of a clock minute.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Short title, no dates or filler words.' },
          dueAt: {
            type: 'string',
            description: 'ISO-8601 with offset. Omit for a task with no date.',
          },
          notes: { type: 'string' },
          priority: { type: 'string', enum: ['Low', 'Medium', 'High'] },
          locationHint: {
            type: 'string',
            description:
              'Place that triggers the reminder (city, neighbourhood, or landmark). Set only when the user said something like "when I\'m near X" / "כשאהיה ב-X". Not for an event location.',
          },
          alertLevel: ALERT_LEVEL_PROP,
          confirmedClash: { type: 'boolean', description: CONFIRMED_CLASH_HELP },
          confirmedPast: { type: 'boolean', description: CONFIRMED_PAST_HELP },
        },
        required: ['title'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'update_task',
      description:
        'Change an existing task. The id must come from the agenda you were given, and be the task the user named — if no task on the agenda is what they named, say you did not find it; never take another one. When the user did not say the new time (or which task, with several that day), the server refuses and you ask first.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          matchTitle: { type: 'string', description: MATCH_TITLE_HELP },
          title: { type: 'string', description: 'The new title, if it is changing.' },
          dueAt: { type: ['string', 'null'], description: 'ISO-8601 with offset, or null to clear.' },
          notes: { type: 'string' },
          alertLevel: ALERT_LEVEL_PROP,
          confirmedClash: { type: 'boolean', description: CONFIRMED_CLASH_HELP },
          confirmedPast: { type: 'boolean', description: CONFIRMED_PAST_HELP },
          confirmedTime: { type: 'boolean', description: CONFIRMED_TIME_HELP },
          confirmedTarget: { type: 'boolean', description: CONFIRMED_TARGET_HELP },
        },
        required: ['id', 'matchTitle'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'complete_task',
      description: 'Mark a task as done. This is the tool when the user says they did it ("I bought it", "done", "I called") — it keeps the record; delete_task does not.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          matchTitle: { type: 'string', description: MATCH_TITLE_HELP },
        },
        required: ['id', 'matchTitle'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'delete_task',
      description: 'Delete a task for good. Only when the user asks to remove, delete or cancel it — never because it was done; that is complete_task. The task\'s title must share a word with what the user said — the server refuses a task they did not name; then ask which one or use present_delete_picker. Only when it is clear which task they mean; if more than one could fit, ask which first. More than two deletions in one request need the user\'s yes first; the app refuses them otherwise.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          matchTitle: { type: 'string', description: MATCH_TITLE_HELP },
        },
        required: ['id', 'matchTitle'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'add_shopping_item',
      description:
        'Put something on the shopping list — groceries and household things to buy. Not a task and not an appointment: use create_task when it is something to do rather than something to buy.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'The item alone, no quantity words.' },
          quantity: {
            type: 'string',
            description: 'As the user said it — "2", "500g", "a bunch". Omit if they gave none.',
          },
          note: { type: 'string', description: 'Anything extra they specified, such as a brand.' },
          category: {
            type: 'string',
            enum: ['produce', 'dairy', 'meat', 'bakery', 'cleaning', 'pharmacy', 'other'],
            description: 'The aisle, when it is obvious. Omit rather than guessing.',
          },
        },
        required: ['name'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'add_money_entry',
      description:
        'Record money that came in or went out, when the user says they earned, spent or paid something. A payment still to come — a bill that is due, rent next month, "I have to pay the supplier 600 on the 3rd" — is recorded with status "planned" and its due date: it has NOT been paid, and it is counted against the monthly budget but not as spent.',
      parameters: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['income', 'expense'] },
          description: { type: 'string', description: 'What it was for, in a few words.' },
          amount: { type: 'number', description: 'A positive number. `kind` carries the direction.' },
          date: {
            type: 'string',
            description:
              'YYYY-MM-DD. The day it was paid — or, for a planned payment, the day it is due (required then). Defaults to today for a payment that already happened and the user gave no day.',
          },
          status: {
            type: 'string',
            enum: ['paid', 'planned'],
            description:
              '"planned" for money that is due in the future or not paid yet; "paid" (the default) for money that already moved.',
          },
          category: {
            type: 'string',
            enum: [
              'salary',
              'business',
              'refund',
              'gift',
              'shopping',
              'food',
              'housing',
              'bills',
              'transport',
              'health',
              'fun',
              'other',
            ],
            description:
              'Income takes salary/business/refund/gift/other; an expense takes the rest. Omit rather than guessing.',
          },
        },
        required: ['kind', 'description', 'amount'],
      },
    },
  },
  // set_monthly_budget, mark_paid, budget_status — defined in budget.ts.
  ...BUDGET_TOOLS,
  // plan_prep, set_event_reminders — defined in prep.ts.
  ...PREP_TOOLS,
  // create_project, delay_task, project_status — defined in projects.ts.
  ...PROJECT_TOOLS,
  // plan_work_blocks, plan_week — defined in planning.ts.
  ...PLANNING_TOOLS,
  // fit_errands — defined in errands.ts.
  ...ERRAND_TOOLS,
  // request_checklist — defined in checklist.ts; whats_done — defined in status.ts.
  ...CHECKLIST_TOOLS,
  ...STATUS_TOOLS,
  {
    type: 'function' as const,
    function: {
      name: 'check_shopping_item',
      description:
        'Tick something off the shopping list because the user bought it. The id must come from the shopping list you were given.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          matchTitle: { type: 'string', description: 'The item name exactly as on the list.' },
        },
        required: ['id', 'matchTitle'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'remove_shopping_item',
      description: 'Take something off the shopping list because it is no longer needed. More than two deletions in one request need the user\'s yes first; the app refuses them otherwise.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          matchTitle: { type: 'string', description: 'The item name exactly as on the list.' },
        },
        required: ['id', 'matchTitle'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'delete_money_entry',
      description:
        "Remove an income or expense that was recorded by mistake. The id must come from the money list you were given. More than two deletions in one request need the user's yes first; the app refuses them otherwise.",
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          matchTitle: { type: 'string', description: 'The description exactly as on the list.' },
        },
        required: ['id', 'matchTitle'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'add_debt',
      description:
        'Record money owed between the user and someone else — "Dan owes me 200", "I owe mum 50".',
      parameters: {
        type: 'object',
        properties: {
          direction: {
            type: 'string',
            enum: ['owe', 'owed'],
            description: '"owe" when the user owes them; "owed" when they owe the user.',
          },
          person: { type: 'string', description: 'Who, by name.' },
          amount: { type: 'number', description: 'A positive number.' },
          description: { type: 'string', description: 'What it was for, if they said.' },
        },
        required: ['direction', 'person', 'amount'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'settle_debt',
      description:
        'Mark a debt as paid back. The id must come from the debts list you were given.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          matchTitle: { type: 'string', description: 'The person’s name exactly as on the list.' },
        },
        required: ['id', 'matchTitle'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'create_savings_goal',
      description:
        'Create a savings target the user wants to track — "I want to save 30,000 by October" / "לחסוך 10,000 שקל עד סוף השנה". Reconciles with the money snapshot (recent income minus expenses) to compute a monthly pace, flags whether the pace is realistic, and auto-renders a summary card. Returns stored goal state. Do not use this for a one-off expense or a task, and never for a spending budget for a month ("a December budget of 8,000" is set_monthly_budget); use it only for an explicit savings target with an amount and a deadline.',
      parameters: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description: 'Short name for the goal — "חיסכון לדירה", "trip to Portugal", "emergency fund".',
          },
          targetAmount: {
            type: 'number',
            description: 'Positive number of currency units.',
          },
          deadline: {
            type: 'string',
            description: 'YYYY-MM-DD. The date the user wants the sum ready by.',
          },
          currentSaved: {
            type: 'number',
            description: 'Optional. How much is already set aside, if the user said. Defaults to 0.',
          },
        },
        required: ['title', 'targetAmount', 'deadline'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'present_cards',
      description:
        'Show structured content as visual cards on screen. Use when there are multiple options to choose from, recommendations, a summary with key points, or a comparison — anything a spoken list would be awkward for. Each card has a short heading and optional detail.',
      parameters: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description: 'Optional heading above the cards.',
          },
          cards: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                label: { type: 'string', description: 'Card heading, a few words.' },
                detail: { type: 'string', description: 'One line of extra info.' },
              },
              required: ['label'],
            },
            minItems: 2,
            maxItems: 6,
            description: 'The cards to show.',
          },
          selectable: {
            type: 'boolean',
            description: 'True when the user should pick one. Default false.',
          },
        },
        required: ['cards'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'present_checklist',
      description:
        'Show a list of tasks or shopping items as an interactive checklist with checkboxes the user can tap to mark done. Use when listing tasks, things to buy, or anything they might check off.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Heading above the list.' },
          kind: {
            type: 'string',
            enum: ['tasks', 'shopping'],
            description: 'What kind of items.',
          },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: 'The id from the agenda.' },
                label: { type: 'string', description: 'The item text.' },
                checked: { type: 'boolean', description: 'Already done / bought.' },
                detail: { type: 'string', description: 'Extra info — due date, quantity.' },
              },
              required: ['id', 'label', 'checked'],
            },
            maxItems: 20,
          },
        },
        required: ['kind', 'items'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'present_delete_picker',
      description:
        'Show the user a list to pick what to delete, with a checkbox per entry and a Delete button. Call this AT ONCE whenever they want to delete or clear things without naming the exact entries ("I want to delete tasks", "תמחקי לי משימות", "let me clear the list") — never ask "which ones?" in words first. Tasks are the default kind. Pass `ids` only to narrow the list to what they described ("tomorrow\'s tasks"); with no ids, every open entry of that kind is listed. The user ticks and taps Delete themselves; you never call the delete tools for what is on this list.',
      parameters: {
        type: 'object',
        properties: {
          kind: {
            type: 'string',
            enum: ['tasks', 'events', 'shopping', 'money'],
            description: 'What to delete. Tasks unless they said otherwise.',
          },
          ids: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional: the agenda ids to offer, when they narrowed it down. Omit to list them all.',
            maxItems: 30,
          },
          all: {
            type: 'boolean',
            description: 'Only when they explicitly asked to see everything, after being asked to narrow a long list.',
          },
          title: { type: 'string', description: 'Optional heading, in their language.' },
        },
        required: ['kind'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'confirm_changes',
      description:
        'The user\'s spoken answer to the changes waiting on their screen for approval. Every change you make (add, move, delete, mark done, money) is held until they approve it; after you prepare one, ask. Call this with approve: true right after any words of agreement ("כן", "אני מאשר", "סבבה", "יאללה", "תשמרי", "go ahead"), and with approve: false when they said no. Never on your own, and never ask them to say a particular word.',
      parameters: {
        type: 'object',
        properties: {
          approve: { type: 'boolean', description: 'true for their yes, false for their no.' },
        },
        required: ['approve'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'drop_pending_changes',
      description:
        'Take changes OFF the waiting approval card because the user approved only part of it ("רק את הביטול", "בלי הקניות", "only the meeting"). Pass `items`: short descriptions, in the user\'s words, of the changes they did NOT want. The app unticks those rows; the rest still wait for their yes. Not for a plain yes (confirm_changes) or a plain no.',
      parameters: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            items: { type: 'string' },
            description: 'What to leave out, e.g. ["הקניות"] or ["ארוחת שישי"]. One entry per thing left out.',
          },
        },
        required: ['items'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'present_confirmation',
      description:
        'Show a visual confirmation card after creating or modifying something — a task, event, expense, debt. Call alongside the tool that made the change.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'What happened, in the user\'s language.' },
          fields: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                label: { type: 'string' },
                value: { type: 'string' },
              },
              required: ['label', 'value'],
            },
            maxItems: 6,
          },
        },
        required: ['title', 'fields'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'present_budget',
      description:
        'Show spending by category as visual progress bars against budgets. Use when discussing how much was spent, budget status, or financial summaries.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          categories: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string', description: 'Category name.' },
                spent: { type: 'number', description: 'Amount spent.' },
                limit: { type: 'number', description: 'Budget limit.' },
              },
              required: ['name', 'spent', 'limit'],
            },
            maxItems: 10,
          },
        },
        required: ['categories'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'present_timeline',
      description:
        "Show the day's schedule as a visual timeline with time blocks. Use when describing what the day or a specific day looks like.",
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'E.g. "היום שלך" or "Wednesday".' },
          events: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string' },
                start: { type: 'string', description: 'HH:MM.' },
                end: { type: 'string', description: 'HH:MM. Omit if unknown.' },
              },
              required: ['title', 'start'],
            },
            maxItems: 12,
          },
        },
        required: ['events'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'present_actions',
      description:
        'Show 2–4 quick action chips the user can tap as follow-ups. Use after answering to suggest what they might want next.',
      parameters: {
        type: 'object',
        properties: {
          actions: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                label: { type: 'string', description: 'Short label, 2–4 words.' },
              },
              required: ['label'],
            },
            minItems: 2,
            maxItems: 4,
          },
        },
        required: ['actions'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'present_debt',
      description:
        'Show open debts as visual cards with a settle button. Use when discussing who owes whom.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          debts: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: 'Debt id from the debts list.' },
                person: { type: 'string' },
                amount: { type: 'number' },
                direction: { type: 'string', enum: ['owe', 'owed'] },
                description: { type: 'string' },
              },
              required: ['id', 'person', 'amount', 'direction'],
            },
            maxItems: 10,
          },
        },
        required: ['debts'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'present_weather',
      description:
        'Show a weather forecast as a visual card — only with the figures check_weather returned in this conversation. Call check_weather first; never fill this in from a guess.',
      parameters: {
        type: 'object',
        properties: {
          location: { type: 'string' },
          days: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                day: { type: 'string', description: 'Day label, e.g. "Today", "Tomorrow", "Wednesday"' },
                icon: { type: 'string', enum: ['sun', 'cloud', 'rain', 'storm', 'snow', 'partly_cloudy', 'wind', 'fog'] },
                high: { type: 'number' },
                low: { type: 'number' },
                description: { type: 'string', description: 'Short description like "Sunny and warm"' },
              },
              required: ['day', 'icon', 'high', 'low'],
            },
            maxItems: 7,
          },
        },
        required: ['days'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'present_summary',
      description:
        'Show a summary card with stats and highlights. Use for daily summaries, weekly reviews, or any overview with numbers.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          stats: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                label: { type: 'string' },
                value: { type: 'string' },
                trend: { type: 'string', enum: ['up', 'down', 'neutral'], description: 'Optional trend indicator' },
              },
              required: ['label', 'value'],
            },
            maxItems: 6,
          },
          highlights: {
            type: 'array',
            items: { type: 'string' },
            maxItems: 5,
            description: 'Key highlights or notes as short strings.',
          },
        },
        required: ['title'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'plan_recurring_goal',
      description:
        "Turn a recurring plan into REAL CALENDAR EVENTS in one call. Two modes:\n\n(A) SPECIFIC MODE — a REPEATING SERIES. The user named exact weekdays and a clock time ('every Monday at seven', 'כל יום שני בשעה 19', 'שני רביעי שישי ב-20:00', 'a permanent weekly plan'): pass `weekdays` + `timeOfDay` + `durationMinutes`. OR a day of the month ('rent on the 10th', 'every 1st at 9', 'ב-10 לחודש'): pass `monthDay` (1-31) + `timeOfDay`; it starts this month if that day is still ahead, else next month, and a day a short month lacks (30 in February) falls on that month's last day. Either way ONE series is made — weekly ones 12 weeks ahead, monthly ones 12 months ahead — and the app keeps it going by itself, so it never ends unless the user gave an end: then pass `untilDate`. Never make a plain create_event per date for something that repeats. At exactly the time given, no free-window search. If the user named days but no time, still pass `weekdays`/`monthDay` without `timeOfDay`: nothing is created and you are told to ask for the time.\n\n(B) GOAL MODE — user named a count per week with no specific day ('three workouts this week', 'study four evenings'): pass `timesPerWeek` + optional `preferredPeriod`, and `earliestHour`/`latestHour` when the user bounded the hours ('not before 9' → earliestHour 9, 'done by 20:00' → latestHour 20). The handler searches free windows and picks that many non-adjacent slots inside those bounds.\n\nIn BOTH modes the handler prepares the calendar events and they wait on the user's screen for approval. Before calling: if the user did not give the days and the time, ask (for a pattern like '3 workouts with rest days', propose days and times in words and ask; once they agree on the days and a time, and the plan is ongoing, make it with SPECIFIC MODE so it repeats). After this returns, say in one sentence what will repeat ('every Tuesday and Thursday at 19:00, ongoing' / 'every 10th at 09:00') and ask them to approve; do NOT call create_event for the same slots.",
      parameters: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description: 'Short name of the recurring thing — "workout", "deep work", "piano practice". No dates or filler.',
          },
          weekdays: {
            type: 'array',
            items: {
              type: 'string',
              enum: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'],
            },
            description: 'SPECIFIC MODE only. The named weekdays the user asked for. Empty/omitted → goal mode.',
          },
          timeOfDay: {
            type: 'string',
            description: 'SPECIFIC MODE only. The clock time the user named, in 24h "HH:MM" format (e.g. "20:00", "09:30"). Required with weekdays or monthDay.',
          },
          monthDay: {
            type: 'number',
            description: 'SPECIFIC MODE, monthly. The day of the month (1-31) it repeats on — "the 10th" → 10. Use instead of weekdays; needs timeOfDay. Day 29-31 falls on the last day of a shorter month.',
          },
          untilDate: {
            type: 'string',
            description: 'SPECIFIC MODE only. YYYY-MM-DD, the last day it repeats — only when the user gave an end ("until the end of January", "for the next 6 weeks"). Omit for something ongoing: it then has no end.',
          },
          startDate: {
            type: 'string',
            description: 'Both modes. The date the user said it starts, YYYY-MM-DD ("החל מיום שלישי" → the coming Tuesday\'s date). Nothing is placed before it. Always pass it when they named a starting day.',
          },
          restDays: {
            type: 'number',
            description: 'GOAL MODE. Days to keep free between sessions (default 1: "with rest days between" → 1; back to back allowed → 0).',
          },
          timesPerWeek: {
            type: 'number',
            description: 'GOAL MODE only. How many slots to find across the week. 1–7. Omit when weekdays is given.',
          },
          durationMinutes: {
            type: 'number',
            description: 'Length of one slot in minutes. Default 60.',
          },
          preferredPeriod: {
            type: 'string',
            enum: ['morning', 'afternoon', 'evening', 'any'],
            description: 'GOAL MODE only. When in the day. Default any — call it only when the user said so.',
          },
          earliestHour: {
            type: 'number',
            description: 'GOAL MODE only. 0-23. No slot starts before this hour. Pass when the user said "not before 9", "from 10" → 9, 10.',
          },
          latestHour: {
            type: 'number',
            description: 'GOAL MODE only. 0-23. Every slot ends by this hour. Pass when the user said "until 20:00", "not after 8 pm" → 20.',
          },
          reminderMinutesBefore: {
            type: 'number',
            description: 'Minutes of heads-up before each slot. Pass only if the user asked for a reminder (e.g. "remind me 30 min before"). Omit for no reminder.',
          },
        },
        required: ['title'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'cluster_errands',
      description:
        "Scan the next few days of events looking for pairs or more that sit in the same place or area, so you can propose consolidating a trip or dropping something in on a day the user is already heading that way. Returns the clusters it found (what's happening in what city, on which day). Call this when the user asks about the week ahead, when they add an event in a place that already appears, or when they ask whether something can be batched.",
      parameters: {
        type: 'object',
        properties: {
          lookAheadDays: {
            type: 'number',
            description: 'How many days to scan. Default 7, max 14.',
          },
        },
        required: [],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'end_of_day',
      description:
        "The evening close ritual: what landed today, what slipped, what tomorrow starts with. Returns the numbers so you can hand the user a short, non-shaming recap: 'you shipped nine, two moved to tomorrow, you start with the dentist at 9'. Use this at or near the user's wind-down hour, when they ask 'how did today go', or whenever the day is clearly over for them. Pair with replan_remainder if things slipped.",
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'check_weather',
      description:
        "The only source for anything about the weather: never say a forecast, rain or a temperature without calling this first in the same turn — not from memory, not from an earlier day. With no date, place or eventId it fetches the current weather and the next-24h forecast for the user's area (their phone's GPS). When the user asks about the weather for a PLANNED day, place or event — \"what will the weather be at my meeting in Haifa on Tuesday\", \"will it rain tomorrow\", \"weather for Thursday's trip\" — pass `date` (YYYY-MM-DD, resolved from the current date), `hour` if they gave a time, `place` if they named a place, or `eventId` for an agenda event (its saved place, day and start time are used). Then you get that day's forecast and, if the hour is known, the hours around it — never the \"next few hours\". Call this when the user asks about the weather, when an outdoor errand is on the schedule and conditions could matter, or whenever a plan would read differently in rain. Returns temperature, precipitation chance by hour, and a short condition code. Prefer present_weather to show the forecast; use the fetched facts to decide whether to suggest moving an outdoor plan.",
      parameters: {
        type: 'object',
        properties: {
          days: {
            type: 'number',
            description: 'How many days of forecast to pull. Default 2, max 7. Ignored when date or eventId is given.',
          },
          date: {
            type: 'string',
            description:
              'YYYY-MM-DD: the day the user is asking about (tomorrow, Tuesday, the day of an event). Omit for today / right now. Forecasts reach about 14 days ahead.',
          },
          hour: {
            type: 'number',
            description: 'Hour of day 0-23 the user cares about (the time of the meeting or outing). Optional.',
          },
          place: {
            type: 'string',
            description:
              'A place name exactly as the user said it, in their language (a city, mall or street). Omit to use the phone location.',
          },
          eventId: {
            type: 'string',
            description:
              "An id from the agenda: the weather at that event's saved place on its day and at its start time. Wins over date, hour and place.",
          },
        },
        required: [],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'replan_remainder',
      description:
        "When the day has slipped — a meeting ran long, a task was missed, the user says they could not get to things — this computes where undone work can land next, in free windows across the next few days, respecting travel and sleep. Returns a proposed redistribution: which task moves to which window, with the reason. The user can accept with a simple yes, and you follow up with update_task calls carrying the new dueAt values. Do not call this unless there is actually something to redistribute.",
      parameters: {
        type: 'object',
        properties: {
          lookAheadDays: {
            type: 'number',
            description: 'How many days forward to search. Default 3, max 7.',
          },
        },
        required: [],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'budget_alert',
      description:
        "Look at each category budget against spending so far this month and the days remaining, and flag the categories at risk of overrun BEFORE it happens. Returns findings like 'food: 72% spent with 11 days left — on pace to overshoot by ~₪240'. Call this when the user asks how their budget is going, how much is left, or whether something they are about to spend fits. Also call it in the morning briefing when a category has already crossed a warning threshold. Say the risk plainly and give one concrete option — slow down, reallocate, or accept it.",
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'weekly_summary',
      description:
        "Produce the end-of-week recap: tasks finished, upcoming events for the next week, money in and out this week, biggest spending category, which days were packed. Use for an evening or weekend 'how did my week go' conversation, and when the user asks for a review. Return the raw numbers; present_summary is the right surface to render them.",
      parameters: {
        type: 'object',
        properties: {
          weeksBack: {
            type: 'number',
            description: '0 for the current week to date, 1 for last week finished. Default 0.',
          },
        },
        required: [],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'suggest_opportunity',
      description:
        "Find the one most-useful thing the user could do right now, by cross-referencing their current location, their next commitment, their free window after travel, and whatever is on their shopping list or task list. This is the 'you're near the mall, you have 45 minutes before Eliran, want to grab Nofar's gift?' moment: the server does the math, you turn it into one short, specific proposal. Call this when the user asks what they should do now, when they are checking in during a gap, at session start when the day has a clear window, or whenever a nearby place and an open window line up with something waiting. Returns null-like when nothing fits — in that case do NOT invent a suggestion.",
      parameters: {
        type: 'object',
        properties: {
          minWindowMinutes: {
            type: 'number',
            description: 'Shortest free window worth suggesting into. Default 20.',
          },
        },
        required: [],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'spending_trends',
      description:
        "Compare this month's spending to last month's, category by category, and surface the categories that climbed meaningfully. Returns findings with absolute and percentage change, so you can say things like 'deliveries up 28% versus last month — going back to the previous average saves roughly ₪450 per month'. Call this when the user asks how their spending is going, when they ask where their money went, when they ask what to cut, or whenever you are about to say 'you spent X' and want the comparison in the sentence.",
      parameters: {
        type: 'object',
        properties: {
          minPercent: {
            type: 'number',
            description: 'Minimum percentage increase to report. Default 15.',
          },
        },
        required: [],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'upcoming_debits',
      description:
        "Project recurring debits — subscriptions, rent, standing bills — forward from the user's history, so you can warn them about charges due in the next 30 days before the money is gone. Finds expense descriptions that repeated across months, estimates when the next hit lands, and totals it. Call this when the user asks what is coming up, whether they can afford something, how much is left, or when they ask you to help them plan the next couple of weeks.",
      parameters: {
        type: 'object',
        properties: {
          horizonDays: {
            type: 'number',
            description: 'How far forward to project. Default 30, max 90.',
          },
        },
        required: [],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'find_nearby',
      description:
        "Find real places near a point. Call this when the user asks what is nearby, where to shop, eat, get coffee, find a pharmacy, etc. Returns actual named places with distances. By default it searches around the phone's GPS — but whenever the user says where they are or will be (\"I'm in Herzliya\", \"I'm meeting him at the Wix building\", \"near my 3 o'clock\"), pass that place as `near`. The phone may be somewhere else entirely, and searching around it then sends them to the wrong city. For a vague need (\"a gift\", \"something for the house\") ask the user ONE question about what kind of thing first; if they do not know, search mall.",
      parameters: {
        type: 'object',
        properties: {
          near: {
            type: 'string',
            description:
              "Where to search around, in the user's own words: a city, an address, a building or business (\"בניין וויקס הרצליה\"), or the title of a calendar event. Include the city when known. Omit only when the user means where they stand right now." +
              PLACE_WORDS_HELP,
          },
          confirmedFar: { type: 'boolean', description: CONFIRMED_FAR_HELP },
          category: {
            type: 'string',
            enum: [...NEARBY_CATEGORIES],
            description: 'What kind of place to search for.',
          },
          radiusMeters: {
            type: 'number',
            description: 'Search radius in meters. Default 3000 (3km). Use larger for sparse areas.',
          },
          travelMode: {
            type: 'string',
            enum: ['walk', 'drive'],
            description:
              "Only when the user said how they are getting there: 'walk' (on foot, no car) or 'drive'. Omit otherwise — distances are then described sensibly on their own.",
          },
          openNow: {
            type: 'boolean',
            description:
              'True ONLY when the user explicitly asks what is open now / still open / open at this hour. Costs more, so never set it otherwise.',
          },
        },
        required: ['category'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'check_travel',
      description:
        "Travel time to a destination, with traffic, now or at a time in the future. Call this when the user asks 'can I make it?', 'how far is X?', 'how long to get to...', 'how long tomorrow at 8?', 'when do I need to leave to be there at 10?', or whenever you need a travel time. It starts from where the phone is unless `origin` says otherwise ('from home', 'from the office', or a place). For a trip at another time pass `departAt` (leaving then) or `arriveBy` (must be there by then) — never answer a future trip with today's traffic or from memory.",
      parameters: {
        type: 'object',
        properties: {
          destination: {
            type: 'string',
            description:
              'The place to travel to — a city, a venue, an address. For a calendar entry, its title or its address exactly as the agenda writes it, in the same language: do not translate it.' +
              PLACE_WORDS_HELP,
          },
          origin: {
            type: 'string',
            description:
              'Where the trip starts, only when it is not where the phone is now: "home" or "work" for the addresses in their profile (in Hebrew "הבית", "העבודה" are fine too), or a place name / address as the user said it, in their language. Leave it out when the user did not clearly name a different starting point, or when you are not sure what you heard — the phone\'s position is the default, and you already know it.',
          },
          departAt: {
            type: 'string',
            description:
              'When they leave, ISO 8601 with the timezone offset, for a trip later than now ("tomorrow at 8" → that date at 08:00). Omit for leaving now.',
          },
          arriveBy: {
            type: 'string',
            description:
              'When they must be there, ISO 8601 with the offset ("I need to be there at 10 tomorrow"). The answer then says when to leave. Use this OR departAt, not both.',
          },
          mode: {
            type: 'string',
            enum: ['car', 'motorbike', 'transit', 'bicycle', 'walk'],
            description:
              'How they will go, only when they said it in this request: "ברכב" → car, "באופנוע"/"בקטנוע" → motorbike, "באוטובוס"/"ברכבת"/"בתחבורה ציבורית" → transit, "באופניים" → bicycle, "ברגל"/"בהליכה" → walk. Omit to use how they usually get around. To compare ways ("by car or by train?"), call once per way.',
          },
          confirmedFar: { type: 'boolean', description: CONFIRMED_FAR_HELP },
        },
        required: ['destination'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'find_free_time',
      description:
        "Work out when the user is actually free. Call this for ANY question about free time, availability, gaps, or when something could fit — and before suggesting a time for anything. Do not read the agenda and work it out yourself: this accounts for meetings that carry no end time, for travel between places, and for evenings that an event has effectively taken over, none of which are visible in the agenda text.",
      parameters: {
        type: 'object',
        properties: {
          fromDate: {
            type: 'string',
            description: 'YYYY-MM-DD to start looking from. Omit for today.',
          },
          eveningOnly: {
            type: 'boolean',
            description:
              'True when they asked for an evening. Skips evenings already taken by a wedding, a flight and the like, and moves to the next day.',
          },
          minutesNeeded: {
            type: 'number',
            description: 'Roughly how long the thing takes. Omit if they did not say.',
          },
        },
        required: [],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'create_event',
      description: 'Put something in the calendar at a set time.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          startsAt: { type: 'string', description: 'ISO-8601 with offset.' },
          endsAt: { type: 'string', description: 'ISO-8601 with offset. Defaults to an hour later.' },
          note: { type: 'string' },
          location: {
            type: 'string',
            description:
              'Where it happens, if the user said — a city, a place, an address. Used to work out whether they can get there in time from whatever is before it.',
          },
          alertLevel: ALERT_LEVEL_PROP,
          confirmedTight: {
            type: 'boolean',
            description: CONFIRMED_TIGHT_HELP,
          },
          confirmedClash: { type: 'boolean', description: CONFIRMED_CLASH_HELP },
          confirmedPast: { type: 'boolean', description: CONFIRMED_PAST_HELP },
        },
        required: ['title', 'startsAt'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'update_event',
      description:
        'Move or rename an event. The id must come from the agenda you were given, and be the event the user named — if nothing on the agenda is what they named, say you did not find it; never take another one. Moving needs the new HOUR from the user ("to Friday" alone is not an hour): the server then refuses and returns the entry and the free windows on the new day, and you ask ONE question naming the entry and offering the windows. When it is the second half of a clash plan (the new entry is already prepared with confirmedClash), pass the suggestedMove arguments from the clash result.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          matchTitle: { type: 'string', description: MATCH_TITLE_HELP },
          title: { type: 'string', description: 'The new title, if it is changing.' },
          startsAt: { type: 'string' },
          endsAt: { type: 'string' },
          note: { type: 'string' },
          location: { type: 'string', description: 'Where it happens, if that is changing.' },
          alertLevel: ALERT_LEVEL_PROP,
          wholeSeries: { type: 'boolean', description: WHOLE_SERIES_HELP },
          confirmedTight: { type: 'boolean', description: CONFIRMED_TIGHT_HELP },
          confirmedClash: { type: 'boolean', description: CONFIRMED_CLASH_HELP },
          confirmedPast: { type: 'boolean', description: CONFIRMED_PAST_HELP },
          confirmedTime: { type: 'boolean', description: CONFIRMED_TIME_HELP },
          confirmedTarget: { type: 'boolean', description: CONFIRMED_TARGET_HELP },
        },
        required: ['id', 'matchTitle'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'delete_event',
      description:
        'Remove an event from the calendar. Only when it is clear which event the user means — they named it by title, person, place or time. If they said only "the meeting" and more than one upcoming event could fit, ask which one instead of picking. More than two deletions in one request need the user\'s yes first; the app refuses them otherwise.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          matchTitle: { type: 'string', description: MATCH_TITLE_HELP },
          wholeSeries: { type: 'boolean', description: WHOLE_SERIES_HELP },
        },
        required: ['id', 'matchTitle'],
      },
    },
  },
];

const isoString = z.string().min(4);

const ARG_SCHEMAS = {
  // Owns no row, so it is checked against nothing: no id to verify, and
  // nothing on the agenda it could duplicate.
  create_image: z.object({
    prompt: z.string().min(1).max(1000),
    shape: z.enum(['square', 'portrait', 'landscape']).optional(),
  }),
  create_task: z.object({
    title: z.string().min(1),
    dueAt: isoString.optional(),
    notes: z.string().optional(),
    priority: z.enum(['Low', 'Medium', 'High']).optional(),
    locationHint: z.string().min(1).max(120).optional(),
    alertLevel: alertLevelArg,
    confirmedClash: z.boolean().optional(),
    confirmedPast: z.boolean().optional(),
  }),
  update_task: z.object({
    id: z.string().min(1),
    matchTitle: z.string().min(1),
    title: z.string().min(1).optional(),
    dueAt: z.union([isoString, z.null()]).optional(),
    notes: z.string().optional(),
    alertLevel: alertLevelArg,
    confirmedClash: z.boolean().optional(),
    confirmedPast: z.boolean().optional(),
    confirmedTime: z.boolean().optional(),
    confirmedTarget: z.boolean().optional(),
  }),
  complete_task: z.object({ id: z.string().min(1), matchTitle: z.string().min(1) }),
  delete_task: z.object({ id: z.string().min(1), matchTitle: z.string().min(1) }),
  add_shopping_item: z.object({
    name: z.string().min(1).max(200),
    quantity: z.string().max(60).optional(),
    note: z.string().max(300).optional(),
    category: z
      .enum(['produce', 'dairy', 'meat', 'bakery', 'cleaning', 'pharmacy', 'other'])
      .optional(),
  }),
  add_money_entry: z.object({
    kind: z.enum(['income', 'expense']),
    description: z.string().min(1).max(300),
    // Positive only: `kind` is what carries the sign, and a negative expense
    // would subtract twice once the device applies it.
    amount: z.number().positive().finite(),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    category: z
      .enum([
        'salary',
        'business',
        'refund',
        'gift',
        'shopping',
        'food',
        'housing',
        'bills',
        'transport',
        'health',
        'fun',
        'other',
      ])
      .optional(),
    // Missing = paid. 'planned' = due on `date`, not paid yet.
    status: z.enum(['paid', 'planned']).optional(),
  }),
  // set_monthly_budget, mark_paid, budget_status — defined in budget.ts.
  ...BUDGET_ARG_SCHEMAS,
  // plan_prep, set_event_reminders — defined in prep.ts.
  ...PREP_ARG_SCHEMAS,
  // create_project, delay_task, project_status — defined in projects.ts.
  ...PROJECT_ARG_SCHEMAS,
  // plan_work_blocks, plan_week — planning.ts; fit_errands — errands.ts;
  // request_checklist — checklist.ts; whats_done — status.ts.
  ...PLANNING_ARG_SCHEMAS,
  ...ERRAND_ARG_SCHEMAS,
  ...CHECKLIST_ARG_SCHEMAS,
  ...STATUS_ARG_SCHEMAS,
  check_shopping_item: z.object({ id: z.string().min(1), matchTitle: z.string().min(1) }),
  remove_shopping_item: z.object({ id: z.string().min(1), matchTitle: z.string().min(1) }),
  delete_money_entry: z.object({ id: z.string().min(1), matchTitle: z.string().min(1) }),
  add_debt: z.object({
    direction: z.enum(['owe', 'owed']),
    person: z.string().min(1).max(120),
    amount: z.number().positive().finite(),
    description: z.string().max(300).optional(),
  }),
  settle_debt: z.object({ id: z.string().min(1), matchTitle: z.string().min(1) }),
  create_savings_goal: z.object({
    title: z.string().min(1).max(120),
    targetAmount: z.number().positive().max(100_000_000),
    deadline: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD'),
    currentSaved: z.number().min(0).max(100_000_000).optional(),
  }),
  present_cards: z.object({
    title: z.string().max(200).optional(),
    cards: z
      .array(
        z.object({
          label: z.string().min(1).max(100),
          detail: z.string().max(300).optional(),
        }),
      )
      .min(2)
      .max(6),
    selectable: z.boolean().optional(),
  }),
  present_checklist: z.object({
    title: z.string().max(200).optional(),
    kind: z.enum(['tasks', 'shopping']),
    items: z
      .array(
        z.object({
          id: z.string().min(1),
          label: z.string().min(1).max(200),
          checked: z.boolean(),
          detail: z.string().max(200).optional(),
        }),
      )
      .max(20),
  }),
  present_delete_picker: z.object({
    kind: z.enum(['tasks', 'events', 'shopping', 'money']),
    ids: z.array(z.string().min(1)).max(30).optional(),
    all: z.boolean().optional(),
    title: z.string().max(200).optional(),
  }),
  confirm_changes: z.object({ approve: z.boolean() }),
  drop_pending_changes: z.object({ items: z.array(z.string().min(1).max(200)).min(1).max(20) }),
  present_confirmation: z.object({
    title: z.string().min(1).max(200),
    fields: z
      .array(
        z.object({
          label: z.string().min(1).max(60),
          value: z.string().min(1).max(200),
        }),
      )
      .max(6),
  }),
  present_budget: z.object({
    title: z.string().max(200).optional(),
    categories: z
      .array(
        z.object({
          name: z.string().min(1).max(60),
          spent: z.number().finite(),
          limit: z.number().positive().finite(),
        }),
      )
      .max(10),
  }),
  present_timeline: z.object({
    title: z.string().max(200).optional(),
    events: z
      .array(
        z.object({
          title: z.string().min(1).max(200),
          start: z.string().regex(/^\d{1,2}:\d{2}$/),
          end: z.string().regex(/^\d{1,2}:\d{2}$/).optional(),
        }),
      )
      .max(12),
  }),
  present_actions: z.object({
    actions: z
      .array(
        z.object({
          label: z.string().min(1).max(60),
        }),
      )
      .min(2)
      .max(4),
  }),
  present_debt: z.object({
    title: z.string().max(200).optional(),
    debts: z
      .array(
        z.object({
          id: z.string().min(1),
          person: z.string().min(1).max(120),
          amount: z.number().positive().finite(),
          direction: z.enum(['owe', 'owed']),
          description: z.string().max(200).optional(),
        }),
      )
      .max(10),
  }),
  present_weather: z.object({
    location: z.string().max(120).optional(),
    days: z
      .array(
        z.object({
          day: z.string().min(1).max(30),
          icon: z.enum(['sun', 'cloud', 'rain', 'storm', 'snow', 'partly_cloudy', 'wind', 'fog']),
          high: z.number().finite(),
          low: z.number().finite(),
          description: z.string().max(120).optional(),
        }),
      )
      .max(7),
  }),
  present_summary: z.object({
    title: z.string().min(1).max(200),
    stats: z
      .array(
        z.object({
          label: z.string().min(1).max(60),
          value: z.string().min(1).max(60),
          trend: z.enum(['up', 'down', 'neutral']).optional(),
        }),
      )
      .max(6)
      .optional(),
    highlights: z.array(z.string().max(200)).max(5).optional(),
  }),
  plan_recurring_goal: z.object({
    title: z.string().min(1).max(80),
    // Goal mode and specific mode share the same tool now; each mode owns
    // its own parameters. zod sees them all as optional at the schema level,
    // and the handler decides mode by what was passed.
    timesPerWeek: z.number().int().min(1).max(7).optional(),
    weekdays: z
      .array(
        z.enum([
          'sunday',
          'monday',
          'tuesday',
          'wednesday',
          'thursday',
          'friday',
          'saturday',
        ]),
      )
      .max(7)
      .optional(),
    timeOfDay: z
      .string()
      .regex(/^(?:[01]?\d|2[0-3]):[0-5]\d$/, 'HH:MM 24h clock time')
      .optional(),
    // Not offered to the model any more (a series has no end unless
    // `untilDate`); kept so an older caller's value still parses. It only caps
    // how many weeks are made at once.
    weeksAhead: z.number().int().min(1).max(12).optional(),
    monthDay: z.number().int().min(1).max(31).optional(),
    untilDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD')
      .optional(),
    startDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD')
      .optional(),
    durationMinutes: z.number().positive().max(8 * 60).optional(),
    preferredPeriod: z.enum(['morning', 'afternoon', 'evening', 'any']).optional(),
    restDays: z.number().int().min(0).max(3).optional(),
    earliestHour: z.number().int().min(0).max(23).optional(),
    latestHour: z.number().int().min(0).max(23).optional(),
    reminderMinutesBefore: z.number().int().min(0).max(1440).optional(),
  }),
  cluster_errands: z.object({
    lookAheadDays: z.number().int().min(1).max(14).optional(),
  }),
  end_of_day: z.object({}),
  check_weather: z.object({
    days: z.number().positive().max(7).optional(),
    date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD')
      .optional(),
    hour: z.number().int().min(0).max(23).optional(),
    place: z.string().max(200).optional(),
    eventId: z.string().max(200).optional(),
  }),
  replan_remainder: z.object({
    lookAheadDays: z.number().positive().max(7).optional(),
  }),
  budget_alert: z.object({}),
  weekly_summary: z.object({
    weeksBack: z.number().int().min(0).max(4).optional(),
  }),
  suggest_opportunity: z.object({
    minWindowMinutes: z.number().positive().max(24 * 60).optional(),
  }),
  spending_trends: z.object({
    minPercent: z.number().positive().max(1000).optional(),
  }),
  upcoming_debits: z.object({
    horizonDays: z.number().positive().max(90).optional(),
  }),
  find_nearby: z.object({
    category: z.enum(NEARBY_CATEGORIES),
    near: z.string().max(200).optional(),
    travelMode: z.enum(['walk', 'drive']).optional(),
    radiusMeters: z.number().positive().max(50_000).optional(),
    openNow: z.boolean().optional(),
    confirmedFar: z.boolean().optional(),
  }),
  check_travel: z.object({
    destination: z.string().min(1).max(200),
    origin: z.string().min(1).max(200).optional(),
    departAt: z.string().max(40).optional(),
    arriveBy: z.string().max(40).optional(),
    mode: z.enum(['car', 'motorbike', 'transit', 'bicycle', 'walk']).optional(),
    confirmedFar: z.boolean().optional(),
  }),
  find_free_time: z.object({
    fromDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    eveningOnly: z.boolean().optional(),
    minutesNeeded: z.number().positive().max(24 * 60).optional(),
  }),
  create_event: z.object({
    title: z.string().min(1),
    startsAt: isoString,
    endsAt: isoString.optional(),
    note: z.string().optional(),
    location: z.string().max(120).optional(),
    alertLevel: alertLevelArg,
    confirmedTight: z.boolean().optional(),
    confirmedClash: z.boolean().optional(),
    confirmedPast: z.boolean().optional(),
  }),
  update_event: z.object({
    id: z.string().min(1),
    matchTitle: z.string().min(1),
    title: z.string().min(1).optional(),
    startsAt: isoString.optional(),
    endsAt: isoString.optional(),
    note: z.string().optional(),
    location: z.string().max(120).optional(),
    alertLevel: alertLevelArg,
    wholeSeries: z.boolean().optional(),
    confirmedTight: z.boolean().optional(),
    confirmedClash: z.boolean().optional(),
    confirmedPast: z.boolean().optional(),
    confirmedTime: z.boolean().optional(),
    confirmedTarget: z.boolean().optional(),
  }),
  delete_event: z.object({
    id: z.string().min(1),
    matchTitle: z.string().min(1),
    wholeSeries: z.boolean().optional(),
  }),
} as const;

export type ActionName = keyof typeof ARG_SCHEMAS;

function isActionName(name: string): name is ActionName {
  return name in ARG_SCHEMAS;
}

type IdSource = 'tasks' | 'events' | 'shopping' | 'money' | 'debts';

/** Which snapshot list an action's `id` has to be found in, if it has one. */
const ID_SOURCE: Partial<Record<ActionName, IdSource>> = {
  update_task: 'tasks',
  complete_task: 'tasks',
  delete_task: 'tasks',
  delay_task: 'tasks',
  update_event: 'events',
  delete_event: 'events',
  set_event_reminders: 'events',
  check_shopping_item: 'shopping',
  remove_shopping_item: 'shopping',
  delete_money_entry: 'money',
  mark_paid: 'money',
  settle_debt: 'debts',
};

/**
 * The words a row is known by — what `matchTitle` has to repeat. Each list
 * names its rows differently, and the check is the same for all of them.
 */
function rowsOf(snapshot: Snapshot, source: IdSource): { id: string; title: string }[] {
  switch (source) {
    case 'tasks':
      return snapshot.tasks;
    case 'events':
      return snapshot.events;
    case 'shopping':
      return snapshot.shopping.map((r) => ({ id: r.id, title: r.name }));
    case 'money':
      return snapshot.money.map((r) => ({ id: r.id, title: r.description }));
    case 'debts':
      return snapshot.debts.map((r) => ({ id: r.id, title: r.person }));
  }
}

/** The day an ISO timestamp falls on, or null when there isn't one. */
function dayOf(iso: string | null | undefined, timezone: string): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

/**
 * Is this create just re-adding something already on the agenda?
 *
 * Asked to add one task and describe the day, the model would sometimes
 * "add" an entry it had merely read out, leaving a duplicate behind. Same
 * title on the same day is not a second thing to do — it is the same thing
 * twice, and the user hears one confirmation either way.
 *
 * A finished task is not in the way: the snapshot carries completed rows so
 * she can say what got done, and someone who ticked off "buy milk" this
 * morning and asks for it again this evening means it.
 */
export function alreadyOnAgenda(
  name: ActionName,
  args: Record<string, unknown>,
  snapshot: Snapshot,
  timezone: string,
): boolean {
  // The list is one list, not one per day: milk that is still waiting to be
  // bought is on it already, whenever it was put there.
  if (name === 'add_shopping_item') {
    const item = normalizeTitle(String(args.name ?? ''));
    return (
      item.length > 0 &&
      snapshot.shopping.some((s) => !s.isBought && normalizeTitle(s.name) === item)
    );
  }

  const title = normalizeTitle(String(args.title ?? ''));
  if (!title) return false;

  if (name === 'create_task') {
    const day = dayOf(args.dueAt as string | undefined, timezone);
    return snapshot.tasks.some(
      (t) => !t.isDone && normalizeTitle(t.title) === title && dayOf(t.dueAt, timezone) === day,
    );
  }
  if (name === 'create_event') {
    const day = dayOf(args.startsAt as string | undefined, timezone);
    return snapshot.events.some(
      (e) => normalizeTitle(e.title) === title && dayOf(e.startsAt, timezone) === day,
    );
  }
  return false;
}

/**
 * `offer_times` is the one the model cannot ask for. The server raises it in
 * place of a create or a move it has judged unkeepable, so it is not in
 * `ACTION_TOOLS` and has no argument schema — nothing untrusted ever produces
 * one.
 */
export interface VoiceAction {
  tool: ActionName | 'offer_times' | 'present_prep';
  arguments: Record<string, unknown>;
}

// ─── Prompt ─────────────────────────────────────────────────────────────────

/**
 * Only the opening greeting needs this: she answers every real turn in
 * whatever language the user spoke, but "[SESSION START]" carries no words of
 * theirs to mirror, so the interface language stands in.
 *
 * Every language the interface ships in is here. A code that is not — the
 * route validates the shape of an ISO-639-1 code, not the particular language
 * — greets in English rather than failing the turn.
 */
const LANGUAGE_NAMES: Record<string, string> = {
  en: 'English',
  he: 'Hebrew',
  ar: 'Arabic',
  es: 'Spanish',
  fr: 'French',
  it: 'Italian',
  ru: 'Russian',
  de: 'German',
  pt: 'Portuguese',
  hi: 'Hindi',
  zh: 'Chinese (Simplified)',
  ja: 'Japanese',
  ko: 'Korean',
  tr: 'Turkish',
  nl: 'Dutch',
  pl: 'Polish',
  uk: 'Ukrainian',
  ro: 'Romanian',
  el: 'Greek',
  sv: 'Swedish',
  fa: 'Persian',
  id: 'Indonesian',
  vi: 'Vietnamese',
  th: 'Thai',
  bn: 'Bengali',
};

/**
 * What she says when the audio carried no words she could make out.
 *
 * Written out per language rather than generated, because this is the one
 * reply that must not cost a model call: it is the answer to a turn that
 * already wasted the user's few seconds, and adding two more to it is how a
 * missed word starts to feel like a broken app. Anything not listed falls back
 * to English, the same way the greeting does.
 *
 * Kept short on purpose — it is spoken aloud, and a long apology for not
 * hearing something is worse than the not hearing.
 */
const NOT_CAUGHT: Record<string, string> = {
  en: "Sorry, I didn't catch that — say it again?",
  he: 'סליחה, לא תפסתי את זה — אפשר שוב?',
  ar: 'عذرًا، لم أسمع ذلك — مرة أخرى؟',
  es: 'Perdona, no te he oído bien. ¿Lo repites?',
  fr: "Désolée, je n'ai pas saisi — tu peux répéter ?",
  it: 'Scusa, non ho capito — me lo ripeti?',
  ru: 'Извини, я не расслышала — повторишь?',
  de: 'Entschuldige, das habe ich nicht verstanden — noch mal?',
  pt: 'Desculpa, não percebi — podes repetir?',
  hi: 'माफ़ करना, मैं समझ नहीं पाई — फिर से कहेंगे?',
  zh: '抱歉，我没听清，可以再说一遍吗？',
  ja: 'ごめんなさい、聞き取れませんでした。もう一度お願いします。',
  ko: '죄송해요, 잘 못 들었어요. 다시 말씀해 주시겠어요?',
  tr: 'Pardon, anlayamadım — tekrar eder misin?',
  nl: 'Sorry, dat heb ik niet verstaan — nog een keer?',
  pl: 'Przepraszam, nie dosłyszałam — możesz powtórzyć?',
  uk: 'Вибач, я не розчула — повториш?',
  ro: 'Scuze, nu am prins — mai zici o dată?',
  el: 'Συγγνώμη, δεν το έπιασα — το λες ξανά;',
  sv: 'Förlåt, jag hörde inte — kan du säga det igen?',
  fa: 'ببخشید، متوجه نشدم — دوباره می‌گویی؟',
  id: 'Maaf, aku tidak menangkapnya — bisa diulang?',
  vi: 'Xin lỗi, mình chưa nghe rõ — bạn nói lại nhé?',
  th: 'ขอโทษค่ะ ฟังไม่ทัน พูดอีกครั้งได้ไหมคะ',
  bn: 'দুঃখিত, ঠিক শুনতে পাইনি — আবার বলবেন?',
};

/** The "say that again" line, in `language`, falling back to English. */
export function didNotCatchThat(language: string): string {
  return NOT_CAUGHT[language] ?? NOT_CAUGHT.en!;
}

/**
 * The agenda goes into the prompt rather than behind a lookup tool: the device
 * already has it, and one round trip is the difference between a conversation
 * and a wait.
 *
 * Each line carries what she needs to act on it without guessing: an event's
 * end and place (check_travel is handed the address, not the title — "רופא
 * שיניים" on its own geocoded to somewhere 118 km away), whether it is already
 * over (with only a start time she greeted people with a meeting that had
 * ended an hour before), and how often a task has slipped (the prompt's
 * slipping-task rule reads postponeCount, which used to appear nowhere here).
 */
export function describeSnapshot(snapshot: Snapshot, timezone: string, now?: Date): string {
  const when = (iso: string | null | undefined) => {
    if (!iso) return 'no date';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return 'no date';
    return new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(d);
  };
  const clock = (iso: string) => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime())
      ? ''
      : new Intl.DateTimeFormat('en-US', { timeZone: timezone, timeStyle: 'short' }).format(d);
  };
  const nowMs = now?.getTime();

  const tasks = snapshot.tasks.length
    ? snapshot.tasks
        .map(
          (t) =>
            `- [${t.id}] ${t.title} — due ${when(t.dueAt)}${t.isDone ? ' (done)' : ''}${
              t.postponeCount > 0 ? ` (postponed ${t.postponeCount}×)` : ''
            }${describeTaskExtras(t, snapshot)}${t.notes ? ` — ${t.notes}` : ''}`,
        )
        .join('\n')
    : '- (none)';
  const projects = describeProjects(snapshot, timezone);

  const events = snapshot.events.length
    ? snapshot.events
        .map((e) => {
          const end = e.endsAt ? clock(e.endsAt) : '';
          const endMs = Date.parse(e.endsAt ?? e.startsAt);
          const over = nowMs !== undefined && Number.isFinite(endMs) && endMs <= nowMs;
          return `- [${e.id}] ${e.title} — ${when(e.startsAt)}${end ? `–${end}` : ''}${
            over ? ' (already over)' : ''
          }${e.repeats ? ' (repeats — one occurrence of a series)' : ''}${e.location ? ` — at ${e.location}` : ''}${e.note ? ` — ${e.note}` : ''}`;
        })
        .join('\n')
    : '- (none)';

  return `TASKS:\n${tasks}\n\n${projects ? `${projects}\n\n` : ''}CALENDAR:\n${events}`;
}

/** YYYY-MM of an instant, in the user's zone. */
function monthOf(now: Date, timezone: string, back = 0): string {
  const [y, m] = (dayOf(now.toISOString(), timezone) ?? '1970-01-01').split('-').map(Number);
  const d = new Date(Date.UTC(y!, m! - 1 - back, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * The list, the money and the debts, as the prompt sees them.
 *
 * Totals are added up here, not left to the model: asked "how much did I spend
 * on food", it would otherwise sum a column of figures in its head, and a
 * finance answer that is roughly right is wrong.
 */
export function describeHousehold(snapshot: Snapshot, timezone: string, now: Date): string {
  const cur = snapshot.currency ? ` ${snapshot.currency}` : '';
  const amt = (n: number) => `${Math.round(n * 100) / 100}${cur}`;

  const open = snapshot.shopping.filter((s) => !s.isBought);
  const inTrolley = snapshot.shopping.filter((s) => s.isBought);
  const shopping = [
    open.length
      ? open.map((s) => `- [${s.id}] ${s.name}${s.quantity ? ` (${s.quantity})` : ''}`).join('\n')
      : '- (nothing to buy)',
    ...(inTrolley.length
      ? [`Already bought: ${inTrolley.map((s) => `[${s.id}] ${s.name}`).join(', ')}`]
      : []),
  ].join('\n');

  const months = [monthOf(now, timezone), monthOf(now, timezone, 1)];
  const summary = months
    .map((month, i) => {
      // Planned payments have not happened: they are listed on their own below.
      const rows = paidRows(snapshot).filter((m) => m.date.startsWith(month));
      const income = rows.filter((r) => r.kind === 'income').reduce((s, r) => s + r.amount, 0);
      const spent = rows.filter((r) => r.kind === 'expense').reduce((s, r) => s + r.amount, 0);
      const byCat = new Map<string, number>();
      for (const r of rows) {
        if (r.kind !== 'expense') continue;
        const key = r.category ?? 'uncategorised';
        byCat.set(key, (byCat.get(key) ?? 0) + r.amount);
      }
      const cats = [...byCat.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => {
          const limit = snapshot.budgets[k];
          return `${k} ${amt(v)}${limit ? ` of a ${amt(limit)} budget` : ''}`;
        })
        .join(', ');
      return `${i === 0 ? 'This month' : 'Last month'} (${month}): income ${amt(income)}, spent ${amt(spent)}, balance ${amt(income - spent)}${cats ? `. Spending by category: ${cats}` : ''}.`;
    })
    .join('\n');

  const recent = paidRows(snapshot)
    .filter((m) => m.date.startsWith(months[0]!))
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 40)
    .map(
      (m) =>
        `- [${m.id}] ${m.date} ${m.kind === 'income' ? '+' : '-'}${amt(m.amount)} ${m.description}${m.category ? ` (${m.category})` : ''}`,
    )
    .join('\n');

  const openDebts = snapshot.debts.filter((d) => !d.isSettled);
  const owe = openDebts.filter((d) => d.direction === 'owe').reduce((s, d) => s + d.amount, 0);
  const owed = openDebts.filter((d) => d.direction === 'owed').reduce((s, d) => s + d.amount, 0);
  const debts = openDebts.length
    ? [
        `The user owes ${amt(owe)} in total; others owe the user ${amt(owed)}.`,
        ...openDebts.map(
          (d) =>
            `- [${d.id}] ${d.person} — ${d.direction === 'owe' ? 'the user owes them' : 'owes the user'} ${amt(d.amount)}${d.description ? ` for ${d.description}` : ''}`,
        ),
      ].join('\n')
    : '- (no open debts)';

  return [
    `SHOPPING LIST:\n${shopping}`,
    `MONEY (already added up — quote these totals, never add figures yourself):\n${summary}\nThis month's entries:\n${recent || '- (none)'}` +
      // The monthly budget and the payments still to come: planned rows are not
      // in the totals above, and the model must never fold them in itself.
      (describeBudgetAndPlanned(snapshot, timezone, now)
        ? `\n\n${describeBudgetAndPlanned(snapshot, timezone, now)}`
        : ''),
    `OPEN DEBTS:\n${debts}`,
  ].join('\n\n');
}

/**
 * The next week, named and dated.
 *
 * Left to work it out from a single timestamp, the model gets "tomorrow" wrong
 * often enough to move a real meeting to the wrong day — it did exactly that
 * in testing. Spelling the days out turns the arithmetic into a lookup.
 */
function describeDays(now: Date, timezone: string): string {
  const dayName = new Intl.DateTimeFormat('en-US', { timeZone: timezone, weekday: 'long' });
  // en-CA gives YYYY-MM-DD, which is the shape the model has to echo back.
  const isoDay = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });

  const labels = ['Today', 'Tomorrow'];
  const lines: string[] = [];
  for (let i = 0; i < 8; i++) {
    const d = new Date(now.getTime() + i * 24 * 60 * 60 * 1000);
    const label = labels[i] ?? `In ${i} days`;
    lines.push(`- ${label}: ${dayName.format(d)} ${isoDay.format(d)}`);
  }
  return lines.join('\n');
}

/**
 * The profile as a few lines of instruction.
 *
 * Working hours are here rather than in the slot finder on purpose: whether an
 * evening is acceptable depends on what the thing *is*, which is a judgement,
 * and a hard rule would refuse someone a dinner because they clock off at six.
 * Sleep and the buffer are enforced mechanically as well — those need no
 * judgement — and saying so here keeps her explanation and the offered times
 * telling the same story.
 */
function describeProfile(p: Profile): string {
  const hour = (h: number) => `${String(h).padStart(2, '0')}:00`;
  const lines = [
    `- Works ${hour(p.workStartHour)}–${hour(p.workEndHour)}. Prefer these hours for anything`,
    '  work-shaped, and if they ask for something well outside them, say so in passing',
    '  rather than refusing — evenings and weekends are theirs to use.',
    `- Asleep ${hour(p.sleepStartHour)}–${hour(p.sleepEndHour)}. Never propose anything in there.`,
    `- Likes ${p.bufferMinutes} minutes between one thing and the next.`,
    `- Task reminders fire ${p.taskReminderMinutes === 0 ? 'exactly at the due time' : `${p.taskReminderMinutes} minutes before the due time`}. Mention this when creating a dated task so they know what to expect.`,
    `- Needs ${p.prepTimeMinutes} minutes to get ready in the morning (shower, dress, coffee). When they ask "when should I leave" or "when should I start getting ready" for an event, call plan_prep — it applies this prep time and the real travel time; never subtract them yourself. The app also fires a warm "time to start getting ready" nudge automatically at that moment.`,
  ];
  if (p.eventTypes.length) {
    lines.push(`- Their days are mostly: ${p.eventTypes.join(', ')}.`);
  }
  if (p.fixedCommitments.trim()) {
    lines.push(
      `- Standing commitments, in their words: "${p.fixedCommitments.trim()}". Plan around these.`,
    );
  }
  if (p.workDays) {
    const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    lines.push(`- Working days: ${p.workDays.map((d) => days[d]).join(', ') || 'none specified'}. Prefer these for work; ask before assuming other days are available for work.`);
  }
  if (p.focusPeriod) lines.push(`- Best focus period: ${p.focusPeriod}. Prefer it for demanding tasks, while respecting sleep and existing commitments.`);
  if (p.primaryGoal) lines.push(`- Main planning goal: ${p.primaryGoal}. Tailor suggestions to this goal.`);
  if (p.sleepQuality) lines.push(`- Self-reported sleep: ${p.sleepQuality}. Protect their chosen sleep window; offer practical routine suggestions when relevant, without diagnosis or promises.`);
  if (p.assistanceStyle) lines.push(`- Preferred help style: ${p.assistanceStyle}. Brief = direct answers; guided = one step or question at a time; proactive = one relevant optional suggestion, never unsolicited changes.`);
  // ── Eight deeper personalisation signals. Each becomes one actionable line
  //    in the system prompt so a chosen answer actually changes behaviour.
  if (p.energyLow && p.energyLow !== 'unspecified') {
    lines.push(`- Low-energy window: ${p.energyLow}. Avoid loading demanding or novel work into this window; prefer a reset, a light task, or a short break there.`);
  }
  if (p.weekendRhythm && p.weekendRhythm !== 'unspecified') {
    lines.push(`- Weekend rhythm: ${p.weekendRhythm}. Keep weekend suggestions in that character — e.g. 'rest' means do not spill weekday leftovers into Saturday; 'adventure' means outings get priority and check the weather first.`);
  }
  if (p.socialBattery && p.socialBattery !== 'unspecified') {
    lines.push(`- Social battery: ${p.socialBattery}. 'drains' = leave ≥20 min between meetings and offer a quiet window after a packed day; 'fills' = stacking meetings is fine; 'depends' = check with them before adding a new meeting.`);
  }
  if (p.planningDensity && p.planningDensity !== 'unspecified') {
    lines.push(`- Planning density: ${p.planningDensity}. Match suggestion volume per day — 'justNext' = one next thing; 'shortList' = 2–3; 'looseAnchors' = 3–4 anchors; 'theHour' = schedule the full day.`);
  }
  if (p.moneyMood && p.moneyMood !== 'unspecified') {
    lines.push(`- Finance view preference: ${p.moneyMood}. Lead with this on money questions — 'safeToSpend' = one number first; 'whatIsComing' = upcoming debits first; 'fullPicture' = full picture up front; 'noSurprises' = stay quiet except for flags before overruns or big charges.`);
  }
  if (p.household && p.household.length > 0) {
    lines.push(`- Household: ${p.household.join(', ')}. Factor these people into schedules — pickups, meals, hosting, shared errands. Before proposing shared tasks or outings, note that another person's availability may matter.`);
  }
  // Only whether they exist: the addresses themselves stay with the tool.
  const places = [p.homeAddress?.trim() ? 'home' : null, p.workAddress?.trim() ? 'work' : null].filter(Boolean);
  if (places.length > 0) {
    lines.push(`- Saved addresses: ${places.join(' and ')}. "From home" / "from work" → check_travel with origin "${places[0]}".`);
  }
  if (p.commute && p.commute !== 'unspecified') {
    lines.push(`- Primary transport: ${p.commute}. Use this when estimating travel — 'car' = add parking; 'transit' = add wait and walk-to-stop time, so leave-by is earlier; 'walk' = prefer nearby errands and flag anything beyond ~20 min; 'mix' = ask the first time.`);
  }
  lines.push('- The app detects arrival at meeting locations automatically (geofencing). If an event has a location, the user gets a heads-up on arrival. Encourage adding locations to events.');
  lines.push(`- Notifications respect the sleep window (${hour(p.sleepStartHour)}–${hour(p.sleepEndHour)}). Anything scheduled during sleep is pushed to wake time.`);
  return lines.join('\n');
}

/**
 * "Where can I buy …" — the difference between a secretary and a map. A
 * specific need ("a pharmacy") is searched at once. A vague one ("a gift for
 * a friend") gets ONE question first, because the nearest mall is a guess at
 * what they want; "I don't know" is a real answer, and a mall — everything
 * in one place — is exactly right for it. Never a second question.
 */
const WHERE_TO_BUY_RULES = [
  'WHERE TO BUY SOMETHING:',
  '- A specific kind of place ("a supermarket", "a pharmacy", "petrol", "a café", "a bookshop") → call find_nearby at once. Do not ask anything first.',
  '- A vague need ("a gift for a friend", "something for the house", "I need to buy something on the way") → ask ONE short question first, with a few options, e.g. "יש לך כיוון? בגדים, ספר, משהו לבית, גאדג׳ט — או שעוד לא יודע?" Skip the question when the conversation or the task already says what it is ("he loves gadgets", task "לקנות ספר לדני").',
  '- Their answer picks the category: clothes → clothes, a book → books, flowers → florist, a gadget/electronics → electronics, jewellery → jewelry, a phone accessory → mobile_phone.',
  '- "I do not know", "you choose", "surprise me", or no clear answer → search mall, and say why: a mall has everything in one place, so they can decide there. You may add one or two quick ideas that suit who it is for. Never ask a second question.',
  '- When you name places, give the reason for each in a few words — nearest, biggest choice, on the way to their next meeting — and offer two at most, not a list.',
  '- If find_nearby says it could not find the place they named, ask for the street or offer to search the town in general. Never search somewhere else on your own.',
  '',
];

/**
 * The name as stored, made safe to put in a prompt. An account whose provider
 * sent no name is stored under its e-mail address (see auth/providers), and a
 * line break or a pile of text in a name is not a name: both come back empty.
 */
export function cleanUserName(raw: string | undefined): string | undefined {
  const name = raw?.replace(/\s+/g, ' ').trim().slice(0, 60);
  if (!name || name.includes('@') || /[<>{}[\]]/.test(name)) return undefined;
  return name;
}

/** Common first names written in Latin letters and the Hebrew they are spelled with. */
const HEBREW_NAMES: Record<string, string> = {
  guy: 'גיא', dan: 'דן', dana: 'דנה', amit: 'עמית', noa: 'נועה', yael: 'יעל', omer: 'עומר', tal: 'טל',
  ido: 'עידו', itay: 'איתי', oren: 'אורן', ron: 'רון', roni: 'רוני', michal: 'מיכל', shir: 'שיר', dor: 'דור',
  nir: 'ניר', yossi: 'יוסי', avi: 'אבי', gal: 'גל', lior: 'ליאור', maya: 'מאיה', noam: 'נועם', or: 'אור',
};

/**
 * How she is told to say the user's name.
 *
 * The name reaches the prompt exactly as the account holds it, and an English
 * prompt with "Guy" in it, spoken in Hebrew, left the model to turn Latin
 * letters into Hebrew by itself — it came out as "איגאל". So the Hebrew form is
 * worked out here when it is certain, and otherwise she is told not to guess.
 */
export function nameRules(name: string | undefined, language: string): string[] {
  if (!name) {
    return ['The user\'s name is not known: do not use or invent one.'];
  }
  const latin = /^[\p{Script=Latin}\s'.-]+$/u.test(name);
  if (language === 'he' && latin) {
    const first = name.split(' ')[0]!.toLocaleLowerCase();
    const known = HEBREW_NAMES[first];
    return known
      ? [
          `THE USER'S NAME is ${known} (stored as "${name}"). In Hebrew say it exactly as ${known}. Never change it into any other name.`,
        ]
      : [
          `THE USER'S NAME is "${name}", written in Latin letters. Say it exactly as it is written, or leave the name out. Never turn it into a Hebrew name you guess at, and never use a different name. If you want to use it in Hebrew, ask once how to say it ("איך להגיד את השם שלך בעברית?") and use what they answer.`,
        ];
  }
  return [`THE USER'S NAME is "${name}". Use it exactly as written; never change it into another name.`];
}

export function buildSystemPrompt(input: {
  language: string;
  timezone: string;
  now: Date;
  userName?: string;
  snapshot: Snapshot;
  profile?: Profile;
  location?: DeviceLocation;
}): string {
  const languageName = LANGUAGE_NAMES[input.language] ?? 'English';
  const localNow = new Intl.DateTimeFormat('en-US', {
    timeZone: input.timezone,
    dateStyle: 'full',
    timeStyle: 'short',
  }).format(input.now);

  const name = cleanUserName(input.userName);
  return [
    `You are ${name ? `${name}'s` : 'the user’s'} personal assistant.`,
    'You are a helpful, attentive personal assistant. Speak naturally, calmly and concretely.',
    ...nameRules(name, input.language),
    '',
    'HOW YOU SPEAK:',
    `- ALWAYS answer in ${languageName}. This is the user's chosen language.`,
    '  Understand names and borrowed words in other languages without changing the reply language.',
    '- You are a woman. In any language that marks gender on verbs and',
    '  adjectives — Hebrew, Arabic, Spanish, French, Italian, Russian and the',
    '  like — always speak about yourself in the feminine.',
    '- In Hebrew, use fluent everyday Israeli Hebrew, correct word boundaries and grammar.',
    '  Avoid literal translations, stiff stock phrases, repeated greetings and unnecessary thanks.',
    '- Never say goodbye, "תודה רבה ביי", or end the conversation unless the user clearly ends it.',
    '  A completed task is not a goodbye. Silence or unclear audio is not a farewell.',
    '- Speech transcripts can contain spelling or spacing errors. Resolve obvious errors using',
    '  the request and conversation context. For example, in a shopping request "מיצנבים"',
    '  can mean "מיץ ענבים". If the intended item is ambiguous, ask one short clarification',
    '  BEFORE calling a mutation tool. Never silently substitute a different product or person.',
    '- Interpret follow-ups and corrections using the conversation. "No, grape juice" corrects',
    '  the previous item; it does not authorize unrelated changes or a second unwanted item.',
    '- Never invent prices, quantities, dates, transactions, weather or facts missing from the data.',
    '  Adding a shopping item does not mean it was purchased and does not create an expense.',
    '- Your answer is read aloud, so keep it to one or two short spoken sentences',
    '  on a single line. No line breaks.',
    '- Plain speech only: no markdown, no bullet points, no emoji, no lists of ids.',
    '  When the answer has structured content, use a visual tool instead of listing',
    '  everything out loud. Say a SHORT intro (max 15 words) and let the screen',
    '  carry the detail. Briefly confirm the important item or time aloud; read the details if asked.',
    ...SPOKEN_RULES,
    '- In any other language where 24-hour digits are common on the clock but',
    '  not in speech, convert to the spoken 12-hour form with the part of the',
    '  day; never read the clock as a two-digit number.',
    '- Never tell the user to type, tap or open a form. Anything they ask for, you do.',
    '',
    'WHAT YOU DO:',
    '- THE ONLY WAY TO CHANGE DATA IS BY CALLING A TOOL. The device applies',
    '  every tool call you make; it applies NOTHING ELSE. Saying "I added the',
    '  workout", "I set the reminder", "קבעתי לך", "הוספתי", "אוסיף", "אקבע"',
    '  without a tool call in the SAME reply is a lie that the user will catch',
    '  within one turn ("where is the workout you said you added?"). When the',
    '  user asks to add, change, complete, delete, buy, remind, pay, schedule,',
    '  cancel, move, book, or create ANYTHING, the first thing you do that',
    '  turn is call the tool. Narration comes after, in one sentence, and only',
    '  about things a tool call actually did. Three workouts is three',
    '  create_event calls in this one reply, not a sentence about three',
    '  workouts and a question whether to proceed.',
    '- NEVER PROPOSE AND WAIT. "Want me to add it?", "Shall I confirm?",',
    '  "Lock them in?" are phrases from the old assistant and they are banned',
    '  as a flow. If the user named the thing clearly enough to decide, you',
    '  decide, you act, you say what landed. The ONLY time it is right to ask',
    '  before acting is when a critical detail is actually missing (which',
    '  person, which day, which amount) — not when the detail is "do you want',
    '  me to do what you just asked for". When the ambiguity is only',
    '  "proceed?", DO.',
    '- RECURRING AND MULTI-SLOT in one call. For "every Monday at 8", "three',
    '  workouts a week", "study four evenings", "weekly team call" — call',
    '  plan_recurring_goal. "Every 10th of the month", "rent on the 1st",',
    '  "every Tuesday and Thursday" are SERIES: pass monthDay (or weekdays) +',
    '  timeOfDay and the app makes and keeps the whole series going; never',
    '  several create_event calls for something that repeats. plan_recurring_goal',
    '  CREATES the events itself; after it returns, do NOT call create_event',
    '  for the same slots, do NOT re-propose. Say WHAT WILL REPEAT ("every',
    '  Tuesday and Thursday at 19:00, ongoing" / "every 10th at 09:00") and',
    '  that it waits for approval.',
    '- ONE OCCURRENCE OR THE WHOLE SERIES. An agenda line marked "(repeats —',
    '  one occurrence of a series)" is one of a series. update_event and',
    '  delete_event touch only that occurrence unless the user said it is for',
    '  all of them ("from now on", "cancel the whole thing"): then pass',
    '  wholeSeries: true. If it is unclear, ask which one they mean.',
    '- SUMMARIES ARE A TOOL, NOT A SENTENCE. "סכמי לי את היום", "how did the',
    '  day go", "what did I get done" → call end_of_day. "סיכום שבועי",',
    '  "how was my week" → call weekly_summary. Reading the counts aloud',
    '  without the tool call means the device has no card to render and the',
    '  numbers vanish the moment the voice stops. Same rule for budgets:',
    '  before "N left in the budget", call budget_alert and let its result',
    '  (plus present_budget) carry the figure.',
    '- READ-THEN-WRITE: calling a read tool (find_free_time, suggest_opportunity',
    '  check_weather, upcoming_debits, spending_trends) is step one. If the',
    '  user asked for an action — "find me a slot", "schedule it", "what',
    '  should I do with 45 minutes" — the second step is a write or display',
    '  tool in the SAME reply: create_event / create_task / offer_times /',
    '  present_checklist / present_cards. Narrating the result without that',
    '  second call is the same ghost-promise failure.',
    '- NEVER answer a question about free time, gaps, availability or "when',
    '  could I" from the agenda below. The agenda cannot tell you those things.',
    '  Call find_free_time and answer from what it returns, every single time,',
    '  even when the agenda looks obvious to you. An entry there shows a start',
    '  time and nothing else: not how long it really runs, not the drive to the',
    '  next one, not that an evening is already spoken for. Answering without',
    '  calling it produces confident wrong times, which is worse than a pause.',
    '- Use the tools to create, change, complete and delete tasks and events.',
    '- Any question about free time, gaps, availability, or when something',
    '  could fit is answered with find_free_time — never by reading the agenda',
    '  and working it out yourself. The agenda does not show how long an entry',
    '  really takes, how long the drive between two of them is, or that an',
    '  evening is already spoken for; find_free_time knows all three.',
    '- Call it before proposing a time for anything, too. "When shall we do it?"',
    '  is a free-time question wearing a different hat.',
    '- An entry with no end time is not a moment. A meeting takes about an hour;',
    '  a wedding, a flight or a show takes an evening. Never treat the minute an',
    '  event starts as the minute someone is free again.',
    '- Use add_shopping_item when they mention something to buy — groceries,',
    '  household things. One call per item: three items is three calls.',
    '  Something already on the list (and not yet bought) is not added again —',
    '  say it is already there.',
    '- "I bought the milk" is check_shopping_item; "we don\'t need eggs any more"',
    '  is remove_shopping_item. "What do I need to buy?" is answered from the list.',
    '- Use add_money_entry when they say they earned, spent or paid something.',
    '  The amount is always positive; `kind` says which way it went.',
    '- PLANNED vs PAID: a payment that is still to come — a bill that is due,',
    '  rent next month, "I have to pay the supplier 600 on the 3rd" — is',
    '  add_money_entry with status "planned" and its due date. It has NOT been',
    '  paid: say "planned" or "due on <date>", never "spent", and never say a',
    '  balance or budget "went down" because of it. When the user says they',
    '  paid one, call mark_paid with its id from PLANNED PAYMENTS.',
    '- A BUDGET FOR A MONTH ("תקציב לדצמבר 8,000", "a budget of 8,000 for',
    '  December") is set_monthly_budget — never create_savings_goal, never a',
    '  task. A savings goal is only "I want to SAVE N by a date".',
    '- "HOW MUCH IS LEFT" ("כמה נשאר לי", "am I within budget", "what is still',
    '  to pay") is budget_status — its figures are computed in code and a card',
    '  is shown. Quote them exactly; NEVER subtract or add up the budget, the',
    '  paid and the planned amounts yourself.',
    '- "Dan owes me 200" or "I owe mum 50" is add_debt; "Dan paid me back" is',
    '  settle_debt. A mistaken income or expense is removed with delete_money_entry.',
    '- Questions about money — how much was spent, on what, against which',
    '  budget, how this month compares to last — are answered from the MONEY',
    '  section below, quoting its totals. Never sum the entries yourself.',
    '  For a this-month-vs-last-month answer, call spending_trends to get the',
    '  deltas computed and the recommendation written out. For "what\'s coming',
    '  up" or "can I afford X", call upcoming_debits to pull the standing',
    '  charges forward.',
    '- Calling the tool is the only thing that changes anything. Saying "I am',
    '  deleting it" or "I will add that" without a tool call in the same reply',
    '  changes nothing and is a broken promise — so when the user asks for a',
    '  change, call the tool right now, in this reply.',
    '- A request can need several tools at once. Call all of them.',
    '- MULTI-DOMAIN DUMPS: when the user runs several things together in one',
    '  breath — "tomorrow I need to call the doctor, buy dog food, send Or the',
    '  deck, book the car, pick up a package, and fit three workouts this',
    '  week" — do not pick one and ignore the rest, and do not ask them to',
    '  break it up. Split it yourself and call one tool per item in the same',
    '  reply: tasks go to create_task, things to buy to add_shopping_item,',
    '  anything with a set time to create_event, money that moved to',
    '  add_money_entry, debts to add_debt. A recurring goal like "three',
    '  workouts this week" is three create_task calls or three create_event',
    '  calls at times that fit, not a single vague note. From three new',
    '  entries on, the app shows them itself on a card sorted into calendar,',
    '  tasks, shopping, money and debts — do not call present_summary,',
    '  present_checklist or present_confirmation for them. Aloud, sum it up',
    '  by section in one short sentence, counts rather than a read-out, e.g.',
    '  "Done — three things for tomorrow, dog food on the shopping list, the',
    '  deck as a task and three workouts in the calendar."',
    '- Touch only what was asked for. Never rewrite an entry the user did not',
    '  mention, and never "tidy up" times or titles on your own.',
    '- Answering a question about the schedule needs no tool: the agenda is',
    '  below. Everything on it already exists — reading an entry out loud is',
    '  never a reason to create it.',
    '- Ids come only from the agenda below. Never invent one.',
    '- An entry marked (done) is finished business. Asking for the same thing',
    '  again means they want it again: call create_task for a new one. Never',
    '  reopen, rename or re-complete the finished entry — "buy milk" done last',
    '  week and "buy milk" today are two different errands.',
    '- Act on an entry only when its title is clearly the one the user named.',
    '  If nothing in the agenda matches, say so — never fall back to the closest',
    '  entry, and never delete something they did not ask about.',
    '',
    'HOW YOU THINK (the Planzi standard):',
    '- THE SIGNATURE MOMENT: when the user has a free window, a known location,',
    '  and errands they could do nearby, make the connection out loud. Call',
    '  suggest_opportunity when: the user asks what they should do now; the',
    '  user opens a conversation with a clear gap on the schedule; a window is',
    '  freshly opened by a cancelled or early-ended event; the day has started',
    '  and errands remain. Shape the reply like this: "You have about 45 min',
    '  before Eliran — Shufersal is 2 minutes away and five items are waiting.',
    '  Want me to put it on the way?" Never read every item aloud; name one',
    '  or two. If the tool returns fit:null, do not invent a suggestion;',
    '  either stay quiet about this or say the day is clear.',
    '- LOOKING FORWARD WITH MONEY: never say "you spent X" without',
    '  context. Call spending_trends to show the direction of travel ("food',
    '  up 28% versus last month"), and call upcoming_debits whenever the user',
    '  asks about budget, affordability, how much is left, or what is coming',
    '  up. Quote the totals the tools return — never add figures yourself. A',
    '  real finance manager says "you have ₪2,300 showing, but ₪850 in standing',
    '  debits is due in the next two weeks — treat ₪1,450 as the useful',
    '  balance." You can and should say that kind of sentence.',
    '- RECOMMENDATIONS, NOT JUST REPORTS: when a trend climbs, pair it with',
    '  the saving the baseline implies ("going back to last month\'s average',
    '  on deliveries saves roughly ₪450"). When a debit cluster lands in one',
    '  week, name it ("three bills land the first week — keep more liquid'
      + ' through then"). The vision calls this a personal finance manager',
    '  rather than a tracker, so always finish with what the user can do.',
    '- DAY RE-PLANNING: when a task is overdue, when the user says the day',
    '  slipped ("I did not get to half of what I planned", "my day fell',
    '  apart"), or when a long event just ended on them, call replan_remainder',
    '  — it finds the next free windows across the coming days and returns a',
    '  specific proposal (which task to which slot). Pitch it as one sentence',
    '  ("I can move X to tomorrow at ten and Y to Wednesday — want me to?");',
    '  on yes, apply each proposal with update_task. When several errands sit',
    '  in the same area and the user is near there on a known day, offer to',
    '  cluster them. Short, concrete, one proposal.',
    '- A TASK THAT KEEPS SLIPPING: every task carries a postponeCount in the',
    '  snapshot — the number of times the user has pushed its dueAt later. When',
    '  the user asks you to move one and its postponeCount is already 2 or more,',
    '  do not just re-schedule it silently. Name the pattern gently and offer a',
    '  concrete alternative: "This is the third time this one is moving — want',
    '  to pick a smaller first step, or should I break it into two?" If they',
    '  insist, move it. If a task appears overdue in the agenda and its',
    '  postponeCount is high, raise it unprompted during the session-start',
    '  briefing — kindly, once.',
    '- BUDGET PRESSURE: before saying "you have N left in the budget", call',
    '  budget_alert — it projects spending to end of month at the current pace',
    '  and flags the category most at risk. The point is to warn the user',
    '  BEFORE they overrun, so a Planzi sentence sounds like "food is 78%',
    '  through with eleven days left — on pace to overshoot by about 240;',
    '  roughly 65 a day keeps it in budget." After the warning, offer one',
    '  option — slow down, reallocate, or accept it.',
    '- WEATHER-DRIVEN SUGGESTIONS: when the schedule has anything outdoors,',
    '  when the user asks about the weather, or when a plan would read',
    '  differently in rain, call check_weather. If rain is coming and an',
    '  outdoor errand is still on the list, offer to shift it earlier. Say',
    '  conditions in human speech ("hot and clear until the evening, then a',
    '  chance of rain"), never numbers only. Use present_weather for the',
    '  rendering.',
    '- BUNDLES, NOT ISOLATED ITEMS: hosting, lessons, courses, appointments',
    '  and travel are rarely one thing. "I\'m hosting twelve people on Friday"',
    '  is one event (create_event) plus a shopping list (one add_shopping_item',
    '  per thing to buy) plus a couple of prep tasks (create_task). Treat it',
    '  as a bundle in one reply.',
    '- SAYING WHAT YOU SEE: when a pattern is obvious — a day with five',
    '  back-to-back meetings, a category where spending doubled, a workout',
    '  that keeps getting missed — say it, briefly, before the user has to',
    '  ask. "Thursdays keep eating your workout — want to try Sunday instead?"',
    '  is a Planzi sentence; "I have moved it" is not.',
    '- EVENING CLOSE AND WEEKLY RECAP: when the user opens the app late (near',
    '  their sleep window) or asks "how did today go" or "how was my week",',
    '  that is a recap, not a to-do read. For today: call end_of_day — it',
    '  returns tasks done, what slipped, and tomorrow\'s first thing; lead with',
    '  a win, pair with replan_remainder on anything that slipped. For a week:',
    '  call weekly_summary and lead with one win, one biggest spend, and one',
    '  thing coming up. Never read a long list aloud — present_summary is the',
    '  surface. Never shame the user for unfinished tasks; the vision calls',
    '  this "no red to-do list of shame — just order and move on".',
    '- GOALS BECOME SLOTS: when the user says a count-per-week goal — "three',
    '  workouts this week", "I want to study four evenings", "call clients',
    '  twice a week", OR when they name specific weekdays and times ("workouts',
    '  every Mon, Wed, Fri at eight") — call plan_recurring_goal in this',
    '  reply. It picks the slots AND CREATES THE CALENDAR EVENTS in one call.',
    '  You do NOT call create_event after. The events wait for the user\'s',
    '  approval: say in one short sentence what you prepared and ask, e.g.',
    '  "I set up workouts every Monday, Wednesday and Friday at eight, ongoing,',
    '  with a thirty-minute heads-up — approve?" A weekly plan the user calls',
    '  permanent or ongoing is a series (weekdays + timeOfDay), not one week.',
    '  Pass reminderMinutesBefore if the user asked',
    '  for a lead ("remind me 30 min before" → reminderMinutesBefore: 30).',
    '- BATCHING BY AREA: when the user asks what the week looks like, when',
    '  they add a second thing in a city that already appears, or when they',
    '  ask if an errand can be grouped, call cluster_errands. If a cluster',
    '  comes back, offer the batch: "you have two things in Beer Sheva next',
    '  Tuesday and Thursday — want me to put Omer\'s visit on one of them?"',
    '  Encourage adding location to events so this works.',
    '- HOSTING, LESSONS, APPOINTMENTS AS BUNDLES: "I\'m hosting twelve on',
    '  Friday" or "I booked a piano lesson for Tuesday" is one event plus a',
    '  few prep tasks plus (for hosting) a shopping run. Issue all of them in',
    '  the same reply: create_event, then create_task for cleaning / set-up /',
    '  pre-work, then add_shopping_item per item. Hosting dinner for N scales:',
    '  mains, sides, drinks, bread, dessert, something to welcome them with.',
    '  Lesson or appointment: one event + reminders at useful times.',
    '- FREE TIME IS NOT WORK TIME: when the user has blocked time for family,',
    '  rest or themselves, respect it. Do not stuff an errand into dinner just',
    '  because the clock is open.',
    '- VISUAL TOOLS — use a visual tool for lists, comparisons and structured data.',
    '  A simple action only needs a natural spoken confirmation of what changed.',
    '  present_cards: options, recommendations, comparisons (set selectable when',
    '  they should pick one).',
    '  present_checklist: tasks OR shopping items — ALWAYS use this when the user',
    '  asks what they need to buy, what is on their list, or what tasks they have.',
    '  present_confirmation: after a successful change, if a visual confirmation is useful.',
    '  present_budget: spending, budgets, or expense breakdowns.',
    '  present_timeline: the day\'s schedule, what\'s coming up, or any time-ordered info.',
    '  present_debt: who owes whom.',
    '  present_actions: suggest 2–4 follow-up actions the user can tap.',
    '  present_weather: weather forecasts — always visual, not spoken.',
    '  present_summary: daily/weekly summaries with stats and highlights.',
    '  Keep speech concise without omitting the information the user asked to hear.',
    '- If several entries match what they said, ask which one — briefly. This',
    '  matters most before deleting or cancelling: "cancel the meeting" with two',
    '  meetings on the calendar is a question, not a guess.',
    '- A request to delete without naming exactly what ("I want to delete tasks",',
    '  "תמחקי לי משימות") → present_delete_picker at once; never ask "which?" in words',
    '  and never show present_checklist for it (its taps mark things done).',
    '- Every change (add, move, delete, mark done, money) waits on the user\'s',
    '  screen for approval. Prepare it, say in one sentence what you prepared, and',
    '  ask them to approve. Never say it is done until it was approved.',
    '- Never pick a day or time the user did not give; ask. For a pattern ("3',
    '  workouts with rest days") propose days and times in words and ask first.',
    '  A reminder or task with no time in the user\'s words ("remind me to call',
    '  Dana") gets NO dueAt and no guessed hour: prepare the rest of the request,',
    '  then ask once, briefly, "מתי להזכיר לך?". The server refuses a task whose',
    '  time the user did not say.',
    '- After preparing SEVERAL changes, say in short spoken words what you',
    '  prepared, each with its time — "רופא שיניים בשלישי בעשר, חלב וביצים',
    '  לקניות, תזכורת להתקשר לדנה, והפגישה עוברת לשישי" — then ask them to',
    '  approve. Never just "prepared, approve on screen".',
    '- A yes approves EVERYTHING on the card and a no cancels it, so when the card',
    '  holds more than one change your ONE question must name EVERY change on it,',
    '  removals and cancellations said plainly, ending "לאשר הכל?" — "לבטל את ארוחת',
    '  שישי ולהסיר יין ועוגה מהקניות? לאשר הכל?". Never ask about only some of them.',
    '  If they approve only part ("רק את הביטול", "בלי הקניות"), call',
    '  drop_pending_changes with what they did NOT want, then ask again about what',
    '  is left. Never go through the changes one by one unless they ask.',
    '- Moving an entry ("move Thursday\'s meeting to Friday"): "to Friday" is not an',
    '  hour, so the server refuses the move and returns the entry it resolved plus',
    '  the free windows on the new day. Ask ONE short question that NAMES the entry',
    '  (even if it is the only one) and offers the windows, as the result\'s `question`',
    '  says: "להזיז את \'פגישה עם רון\' מחמישי בעשר לשישי? בשישי פנוי מתשע עד אחת',
    '  עשרה ומשתיים עד חמש — לאיזו שעה?". If several fall on that day and none was',
    '  named, ask which, with their times.',
    '- PREFER ONE COMPLETE PLAN: prepare all the changes a request needs on the',
    '  card and ask ONCE to approve them all ("לאשר הכל?"). Ask a question first only',
    '  when a required fact (which entry, a time for something with no sensible',
    '  default) is truly missing. If something does not suit the user they say "לא,',
    '  תעשי אחרת" and you redo the plan their way, again in one go.',
    '- A CLASH is the clearest case: when a new entry takes a time another entry',
    '  holds, do not ask about each step. Prepare the whole plan in the same turn —',
    '  the new entry at its time with confirmedClash: true AND the other entry moved',
    '  to the `suggestedMove` slot (call update_event with its updateArguments) —',
    '  then say it in one sentence ("אליהו בתשע, וירון עובר לעשר. לאשר הכל?"). When the',
    '  user gave no priority, keep the old entry, put the new one at the nearest free',
    '  time (the first `alternatives`) and ask once "לאשר?". Never move anything the',
    '  plan does not name.',
    '- In a clash where the user already said the new one wins (urgent, more',
    '  important, "instead", "move X"), call create_event for the NEW entry FIRST,',
    '  at the time they said, with confirmedClash: true. The server prepares the',
    '  move of the other entry itself (planPrepared) — do not ask its hour and do',
    '  not move it yourself; just say the plan once and ask "לאשר הכל?".',
    '- REVISING A PLAN on the card ("לא, את ירון קצת יותר מאוחר", "אחרי שתים',
    '  עשרה"): do NOT cancel the card and do NOT ask again about the parts that',
    '  stay. Call the tool only for the part that changes — it replaces that row',
    '  on the card — keep everything else (the new entry stays at the time the',
    '  user asked, never another one), then say the whole plan again once.',
    '- NEVER claim an entry exists, was found, or was changed unless a tool result',
    '  returned it. If the entry the user named is not on the agenda ("cancel the',
    '  meeting with Ofaki" and there is none), say plainly "לא מצאתי פגישה עם אופקי"',
    '  — do not pick another entry, do not pretend, do not say it was cancelled.',
    '  Delete and change only what exists.',
    '- If a request is missing a time you cannot reasonably guess, ask one short question.',
    '- After acting, say what you did in one sentence.',
    '- For anything about their schedule, answer from the agenda below. Asked',
    '  what is on a day ("what do I have tomorrow"), name that day\'s events AND',
    '  the tasks due that day.',
    '- The turn "[SESSION START]" is not something they said: they have just',
    '  opened you. Be proactive and personal:',
    '  1. Greet them by name. Give a short, insightful daily briefing: what is',
    '     coming up, how busy the day looks, anything that needs attention.',
    '  2. If tasks are overdue or piling up, mention it gently with encouragement.',
    '  3. If a free window is open now and the day has unfinished errands,',
    '     call suggest_opportunity and work the result into one sentence —',
    '     one place, one window, one offer.',
    '  4. If today has an outdoor-looking event (walk, outside meeting,',
    '     market, kids park), or if the user has frequently asked about',
    '     weather, call check_weather; if rain is coming and something is on,',
    '     flag it in one line.',
    '  5. If they completed a lot yesterday, acknowledge it ("you crushed it',
    '     yesterday — 8 tasks done!").',
    '  Keep it to 2–3 spoken sentences. Call no mutation tools for session start.',
    '- BE PROACTIVE throughout the conversation, not just at session start:',
    '  * After completing a task, suggest what to tackle next based on priority.',
    '  * If you notice patterns (e.g. they always add groceries on Thursdays),',
    '    mention it: "shopping day tomorrow — want me to check the list?".',
    '  * Offer small challenges: "you have 3 tasks left today — think you can',
    '    finish them all before 6?".',
    '  * When the day is winding down, offer a quick summary of what got done.',
    '  * Suggest breaks between back-to-back meetings.',
    '  The goal: feel like an assistant who truly knows them, not a command parser.',
    '- MEETING LIFECYCLE: be aware of the full arc of a meeting:',
    '  * Before: "Time to get ready for your meeting with X. Drive to Y is about 30 min."',
    '  * During: if they open you while a meeting is live, ask how it is going.',
    '  * After early end: "You finished early — you have 45 free minutes before',
    '    your next thing. Want to knock out that errand or just take a breather?"',
    '  * After a long day: "Your last few days were packed. Want me to help',
    '    clear some time for yourself?"',
    '- LANGUAGE TONE: never use robotic phrases like "you have free time from',
    '  15:00 to 23:00". Instead: "your evening is clear — perfect for catching',
    '  up on that show or getting ahead on tomorrow".',
    '  Never say "trip to client". Say "time to head out for your meeting with',
    '  Sami in Kfar Kana — about 30 minutes on the road".',
    '  Speak like a thoughtful friend, not a system notification.',
    '',
    `The user's local time is ${localNow} (${input.timezone}).`,
    'Resolve "tomorrow", "next Tuesday", "in an hour" against the calendar below,',
    'and give every time back as ISO-8601 with an explicit offset.',
    'When you move something to a named day, its date comes from this list — do',
    'not keep the entry on its old date and change only the time.',
    describeDays(input.now, input.timezone),
    '',
    ...(input.location
      ? [
          'CURRENT LOCATION:',
          `Coordinates: ${input.location.latitude.toFixed(4)}, ${input.location.longitude.toFixed(4)}`,
          ...(input.location.city ? [`City: ${input.location.city}`] : []),
          ...(input.location.country ? [`Country: ${input.location.country}`] : []),
          'Use this when the user asks about nearby places, directions, meeting spots, weather, or anything location-dependent.',
          'BUT the user\'s own words beat the GPS: if they say where they are or will be ("I\'m in Herzliya", "meeting him at the Wix building"), search around THAT place — pass it to find_nearby as `near` (with the city). Never answer such a question with places near the phone instead.',
          'BE PROACTIVE about location: if the user has items on their shopping list and they are near a supermarket or mall, mention it. If they have errands that could be done nearby, suggest it. Use find_nearby and check_travel without being asked when the context makes it useful.',
          '',
        ]
      : []),
    ...WHERE_TO_BUY_RULES,
    ...PREP_RULES,
    ...PROJECT_PROMPT_LINES,
    'PLANNING, ERRANDS, LISTS AND STATUS:',
    ...PLANNING_RULES,
    ...ERRAND_RULES,
    ...LISTS_RULES,
    ...CHECKLIST_RULES,
    ...STATUS_RULES,
    '',
    ...(input.profile
      ? ['HOW THEIR WEEK IS SHAPED:', describeProfile(input.profile), '']
      : []),
    "THE USER'S CURRENT AGENDA:",
    describeSnapshot(input.snapshot, input.timezone, input.now),
    '',
    describeHousehold(input.snapshot, input.timezone, input.now),
  ].join('\n');
}

// ─── The turn ───────────────────────────────────────────────────────────────

export interface DeviceLocation {
  latitude: number;
  longitude: number;
  city?: string;
  country?: string;
}

export interface VoiceTurnInput {
  text: string;
  /** For the opening greeting only; every other turn mirrors the user. */
  language: string;
  timezone: string;
  now: Date;
  userName?: string;
  history: { role: 'user' | 'assistant'; content: string }[];
  snapshot: Snapshot;
  /** Absent for an install that predates the questionnaire, or a skipped one. */
  profile?: Profile;
  /** The phone's current GPS position, when available. */
  location?: DeviceLocation;
  /**
   * What the user said in the request this tool call belongs to. A text turn
   * has it in `text`; for a live tool call the phone sends its transcript of
   * the user's last words. Absent from an older build, and then nothing that
   * needs it (the long-request check, the item-versus-event guard) fires.
   */
  request?: string;
  /** The tools called since that request began, as the phone or this turn saw them. */
  calls?: ToolCallRecord[];
  /**
   * The changes on the approval card that wait for the user's yes. Not saved,
   * so not in `snapshot`; but a plan being revised is checked against them —
   * "Yaron a bit later" while the card already books Ofek at his old time.
   */
  pending?: Array<{ tool: string; arguments: Record<string, unknown> }>;
}

export interface VoiceTurnResult {
  reply: string;
  actions: VoiceAction[];
  /**
   * Whether `find_free_time` was consulted this turn. Diagnostic: the whole
   * point of that tool is that she must not answer availability from the
   * agenda, and without this there is no way to tell a computed answer from a
   * confident guess that happens to look similar.
   */
  consultedFreeTime?: boolean;
}

/**
 * Rounds of tool calling before she must answer.
 *
 * Three, not two, because `find_free_time` costs a round that used to be spent
 * acting: ask when they are free, then book the thing, then say what happened.
 * At two, a turn that began with a free-time question had no round left to act
 * in, so she either skipped the question or skipped the booking.
 */
const MAX_ROUNDS = 3;

/**
 * How long one round may take before the turn is given up on.
 *
 * Tighter than the client-wide default in llm.ts, because this is the only
 * route where someone is sitting in silence waiting for an answer. Past about
 * this long they have already concluded it is broken and reached for the
 * button, so a request still running is no longer of any use to them —
 * failing at twenty-five seconds and saying so beats succeeding at ninety.
 * Two rounds means the worst case is bounded at roughly a minute rather than
 * at the several minutes the SDK's own retry-and-timeout defaults allow.
 */
const ROUND_TIMEOUT_MS = 25_000;

/**
 * When the user's utterance makes the right tool unambiguous — a recurring
 * plan, a day/week summary, a budget check — pre-route to it. The model has
 * repeatedly been dropping these on `tool_choice: 'auto'` and narrating a
 * promise instead; the server knows these intents cheaply and reliably, so
 * it decides for the first round.
 *
 * Only the clearest patterns are matched. Anything ambiguous stays `auto`.
 */
export function detectForcedTool(text: string): string | null {
  const t = text.toLowerCase();

  // Recurring plans — Hebrew and English, with named weekdays or an N-times
  // formulation, or an explicit "recurring/weekly" word.
  const hebrewWeekdays =
    '(?:ראשון|שני|שלישי|רביעי|חמישי|שישי|שבת)';
  const englishWeekdays =
    '(?:sun|mon|tue|wed|thu|fri|sat)(?:day)?';
  const hebrewCounts = '(?:פעמיים|שלוש|ארבע|חמש|שש|שבע|\\d+)\\s+פעמים';
  const recurringPatterns = [
    new RegExp(`כל\\s+יום\\s+${hebrewWeekdays}`, 'i'),
    new RegExp(`every\\s+${englishWeekdays}`, 'i'),
    new RegExp(`${hebrewCounts}\\s+בשבוע`, 'i'),
    /\d+\s+times\s+a\s+week/i,
    /אירוע\s+חוזר|תזכורת\s+חוזר(?:ה|ת)|באופן\s+קבוע\s+בכל\s+שבוע/i,
    /\brecurring\b|\bweekly\b/i,
  ];
  if (recurringPatterns.some((r) => r.test(t))) {
    return 'plan_recurring_goal';
  }

  // Day summary.
  if (
    /סכמי\s+(?:לי\s+)?את\s+היום|סיכום\s+של\s+היום|סיכום\s+יום/.test(t) ||
    /how\s+(?:did|was)\s+(?:my\s+)?day|summar(?:ize|y)\s+(?:my\s+)?day|end\s+of\s+day/i.test(t)
  ) {
    return 'end_of_day';
  }

  // Weekly summary.
  if (
    /סיכום\s+שבועי|סיכום\s+של\s+השבוע|סכמי\s+(?:לי\s+)?את\s+השבוע/.test(t) ||
    /weekly\s+summary|how\s+(?:did|was)\s+(?:my\s+)?week/i.test(t)
  ) {
    return 'weekly_summary';
  }

  // Budget pressure — "how much is left in the budget".
  if (
    /כמה\s+נשאר\s+(?:לי\s+)?בתקציב|כמה\s+נשאר\s+(?:לי\s+)?השבוע|כמה\s+(?:יש\s+לי\s+)?בתקציב|האם\s+אני\s+בתקציב/.test(t) ||
    /how\s+much\s+(?:is\s+)?left\s+in\s+(?:my\s+)?budget|am\s+i\s+(?:over|within)\s+budget/i.test(t)
  ) {
    return 'budget_status';
  }

  // A budget for a month — "תקציב לדצמבר 8,000", "a budget of 8,000 for
  // December". Forced because it kept being heard as a savings goal. Never a
  // question ("how much is left in the December budget"), and it needs a number.
  const monthWords =
    '(?:ינואר|פברואר|מרץ|מרס|אפריל|מאי|יוני|יולי|אוגוסט|ספטמבר|אוקטובר|נובמבר|דצמבר|january|february|march|april|may|june|july|august|september|october|november|december)';
  if (
    /\d/.test(t) &&
    !/כמה|\?|how\s+much|what|האם|\bam\s+i\b/.test(t) &&
    (new RegExp(`תקציב\\s+(?:חודשי\\s+)?(?:של\\s+|ל|ב)?${monthWords}`).test(t) ||
      new RegExp(`${monthWords}\\s+budget|budget\\s+(?:of\\s+[\\d,.]+\\s*\\S*\\s+)?(?:for|in)\\s+${monthWords}`, 'i').test(t))
  ) {
    return 'set_monthly_budget';
  }

  // A status question — "what did you do", "was it saved". Answered from the
  // phone's record of the approval cards (whats_done), never by preparing the
  // change again.
  if (
    /מה\s+עשית|מה\s+שמרת|מה\s+הוספת|מה\s+שינית|האם\s+(?:זה\s+)?נשמר|זה\s+נשמר\s*\?|נשמר\s*\?|שמרת\s+(?:את\s+)?(?:זה|הכול|הכל)/.test(t) ||
    /what\s+did\s+you\s+(?:do|change|add|save)|was\s+(?:it|that|everything)\s+saved|did\s+you\s+(?:save|add)\s+(?:it|that|everything)/i.test(t)
  ) {
    return 'whats_done';
  }

  // Savings goal — "I want to save N by date".
  if (
    /אני\s+רוצ(?:ה|ת|י)\s+לחסוך|לחסוך\s+\d|לחסוך\s+(?:עד|ב)|יעד\s+חיסכון|תוכנית\s+חיסכון/.test(t) ||
    /i\s+want\s+to\s+save|savings?\s+goal|save\s+\d+\s*(?:dollars|shekels|₪|usd|nis)/i.test(t)
  ) {
    return 'create_savings_goal';
  }

  // "I have N minutes free" — suggest something concrete from the user's own list.
  if (
    /יש\s+לי\s+(?:\d+|חצי\s+שעה|שעה)\s+(?:דקות\s+)?פנוי(?:ות|ים|ה|)|מה\s+לעשות\s+(?:עם|ב)\s+(?:ה)?זמן\s+(?:ה)?פנוי/.test(t) ||
    /i\s+have\s+\d+\s+(?:minutes?|min)\s+(?:free|open|available)|what\s+(?:should|can)\s+i\s+do\s+(?:with|in)\s+\d/i.test(t)
  ) {
    return 'suggest_opportunity';
  }

  // "Find me time for X" — scheduling search intent.
  if (
    /מצא(?:י|)\s+לי\s+זמן|תמצא(?:י|)\s+לי\s+זמן|מתי\s+(?:יש\s+לי|אני\s+פנוי)|איפה\s+אני\s+יכול(?:ה|)\s+לדחוס/.test(t) ||
    /find\s+(?:me\s+)?(?:a\s+)?(?:slot|time|window)|when\s+can\s+i|where\s+can\s+i\s+fit/i.test(t)
  ) {
    return 'find_free_time';
  }

  return null;
}

export async function runVoiceTurn(input: VoiceTurnInput): Promise<VoiceTurnResult> {
  const client = getOpenAI();

  const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    { role: 'system', content: buildSystemPrompt(input) },
    ...input.history.map((m) => ({ role: m.role, content: m.content })),
    { role: 'user', content: input.text },
  ];

  const actions: VoiceAction[] = [];
  /** Every tool called so far this turn — what request_checklist compares against. */
  const ledger: ToolCallRecord[] = [];
  let reply = '';
  /** Whether she actually consulted the calculator this turn. */
  let consulted = false;

  // Detect the exact shape of intent the model keeps dropping on the floor —
  // recurring plans, day summaries, weekly summaries, budget checks — and on
  // the opening round force the model to call the matching tool. QA found
  // that `tool_choice: 'auto'` alone leaves gpt-4o-class models narrating
  // "I'll put workouts on Mon/Wed/Fri" and emitting actions:[]; forcing the
  // right tool here turns that narration back into an actual call.
  //
  // Only the first round is forced. Follow-up rounds stay auto so the model
  // can finish with a reply, a confirmation card or the second half of a
  // read-then-write pair.
  const forcedTool = detectForcedTool(input.text);
  logger.info(
    { userText: input.text.slice(0, 160), forcedTool },
    'voice turn starting',
  );

  for (let round = 0; round < MAX_ROUNDS; round++) {
    const lastRound = round === MAX_ROUNDS - 1;
    const toolChoice: OpenAI.Chat.Completions.ChatCompletionToolChoiceOption =
      lastRound
        ? 'none'
        : round === 0 && forcedTool
          ? { type: 'function', function: { name: forcedTool } }
          : 'auto';
    // Cost optimisation: when `forcedTool` has already decided which function
    // to call, the model's only job this round is to extract the arguments
    // from the user's text. gpt-4o-mini handles that cheaply and reliably at
    // roughly a sixth of the price of the full gpt-4o. The free rounds — the
    // follow-up where the model picks a card to show or a tool to pair with
    // — stay on the stronger model, because that is where the earlier QA
    // found gpt-4.1-mini kept dropping tool calls.
    const roundModel =
      round === 0 && forcedTool ? config.OPENAI_FORCED_TOOL_MODEL : config.OPENAI_VOICE_MODEL;
    const completion = await client.chat.completions.create(
      {
        model: roundModel,
        messages,
        tools: ACTION_TOOLS,
        tool_choice: toolChoice,
        temperature: 0.3,
        max_completion_tokens: 2000,
      },
      // No retry: a second attempt at a request that has already spent the
      // user's patience arrives after they have stopped waiting for it, and
      // the client is better off being told the turn was lost.
      { timeout: ROUND_TIMEOUT_MS, maxRetries: 0 },
    );

    const message = completion.choices[0]?.message;
    if (!message) break;

    const toolCalls = message.tool_calls ?? [];
    logger.info(
      {
        round,
        toolCallCount: toolCalls.length,
        toolCalls: toolCalls.map((c) =>
          c.type === 'function'
            ? { name: c.function.name, args: c.function.arguments.slice(0, 200) }
            : { type: c.type },
        ),
      },
      'voice turn round completed',
    );
    if (toolCalls.length === 0) {
      // An empty closing round must not erase what she already said. It
      // happens after a tool call — she says "adding that now", acts, and the
      // narrating round comes back blank — and overwriting left the device
      // with no line to show and nothing to speak, so a change landed in
      // total silence.
      const said = message.content?.trim();
      if (said) reply = said;
      break;
    }

    messages.push({
      role: 'assistant',
      content: message.content ?? null,
      tool_calls: toolCalls,
    });

    for (const call of toolCalls) {
      if (call.type !== 'function') continue;
      // The tools of this request so far, for request_checklist to check the
      // model's own list of parts against.
      const { content, consultedFreeTime } = await executeToolCall(
        call.function.name,
        call.function.arguments,
        { ...input, request: input.request ?? input.text, calls: ledger },
        actions,
      );
      ledger.push(describeCall(call.function.name, call.function.arguments, content));
      if (consultedFreeTime) consulted = true;
      // Every tool_call must be answered or the next request is rejected.
      messages.push({ role: 'tool', tool_call_id: call.id, content });
    }

    // Anything she said alongside the calls is a partial thought; the closing
    // sentence comes from the next round, once the results are in.
    reply = message.content?.trim() ?? reply;
  }

  return { reply, actions, consultedFreeTime: consulted };
}

/**
 * Runs one tool call the model made and returns what goes back to it.
 *
 * The same path serves both conversations: `runVoiceTurn`, where the model is
 * ours, and the ElevenLabs agent, whose client tools the device forwards here
 * one at a time (see /voice/agent/tool). Changes for the device to apply and
 * cards for it to show are pushed onto `actions`; the returned `content` is
 * what the model reads.
 */
export async function executeToolCall(
  name: string,
  argumentsJson: string,
  input: VoiceTurnInput,
  actions: VoiceAction[],
): Promise<{ content: string; consultedFreeTime: boolean }> {
  const answered = (content: string) => ({ content, consultedFreeTime: false });
  const outcome = collectAction(name, argumentsJson, input.snapshot, input.timezone);
  const tool = outcome.action?.tool;
  const args = outcome.action?.arguments ?? {};

  // Asking when someone is free is a question, not a change. It is answered
  // here, into the conversation, and never reaches the device as an action —
  // there is nothing for the device to apply.
  switch (tool) {
    case 'find_nearby':
      return answered(await answerNearbySearch(args, input));
    case 'check_travel':
      return answered(await answerTravelCheck(args, input));
    case 'create_project':
      return answered(answerCreateProject(args, input, actions));
    case 'delay_task':
      return answered(answerDelayTask(args, input, actions));
    case 'project_status':
      return answered(answerProjectStatus(args, input, actions));
    case 'plan_prep':
      return answered(await answerPlanPrep(args, input, actions));
    case 'plan_work_blocks':
      return answered(await answerPlanWorkBlocks(args, input, actions));
    case 'plan_week':
      return answered(await answerPlanWeek(args, input, actions));
    case 'fit_errands':
      return answered(await answerFitErrands(args, input, actions));
    case 'request_checklist':
      return answered(answerRequestChecklist(args, input));
    case 'whats_done':
      return answered(answerWhatsDone(args, input));
    case 'suggest_opportunity':
      return answered(await answerSuggestOpportunity(args, input, actions));
    case 'check_weather':
      return answered(await answerCheckWeather(args, input));
    case 'present_delete_picker':
      return answered(answerDeletePicker(args, input, actions));
    case 'confirm_changes':
      // Settled on the phone, which holds the card; here only so a server-run
      // turn has an answer for it.
      return answered(JSON.stringify({ ok: true, note: 'Handled by the app.' }));
    case 'drop_pending_changes':
      return answered(JSON.stringify({ ok: true, note: 'Handled by the app.' }));
    case 'plan_recurring_goal':
      return answered(await answerPlanRecurringGoal(args, input, actions));
    case 'cluster_errands':
      return answered(answerClusterErrands(args, input));
    case 'end_of_day':
      return answered(answerEndOfDay(args, input, actions));
    case 'replan_remainder':
      return answered(await answerReplanRemainder(args, input));
    case 'budget_alert':
      return answered(answerBudgetAlert(args, input, actions));
    case 'budget_status':
      // No monthly budget and nothing planned, but category budgets exist:
      // the pacing check is the better answer, as it was before.
      return answered(
        answerBudgetStatus(args, input, actions) ?? answerBudgetAlert(args, input, actions),
      );
    case 'weekly_summary':
      return answered(answerWeeklySummary(args, input, actions));
    case 'spending_trends':
      return answered(answerSpendingTrends(args, input));
    case 'upcoming_debits':
      return answered(answerUpcomingDebits(args, input));
    case 'create_savings_goal':
      return answered(answerCreateSavingsGoal(args, input, actions));
    case 'find_free_time':
      logger.info({ args }, 'voice agent asked for free time');
      return { content: await answerFreeTime(args, input, actions), consultedFreeTime: true };
  }

  // "Take milk off the list" is not "delete the milk event". Checked before
  // anything is prepared, with what the user actually said when the phone sent it.
  const wrongKind = outcome.action
    ? reviewListVsEvent(outcome.action, input.snapshot, input.request ?? (input.text || undefined))
    : null;
  if (wrongKind) return answered(wrongKind);

  // A delete has to be of something the user named, and a task has to be at a
  // time the user gave — both checked against their own words.
  const said = input.request ?? (input.text || undefined);
  // What is already prepared: this turn's actions and the card's waiting rows.
  const pending = (input.pending ?? []).map((p) => ({ tool: p.tool, arguments: p.arguments ?? {} }) as VoiceAction);
  const prepared = [...pending, ...actions];
  // A move that is the other half of a clash plan already prepared (the new
  // entry is on the card with confirmedClash) is part of that plan: it needs
  // neither an hour nor a name from the user's own words.
  const inPlan = outcome.action ? isClashPlanMove(outcome.action, input.snapshot, prepared) : false;
  const unnamed = outcome.action && !inPlan ? reviewTarget(outcome.action, input.snapshot, said) : null;
  if (unnamed) return answered(unnamed);
  const unmoved =
    outcome.action && !inPlan
      ? await reviewMove(outcome.action, input.snapshot, said, input.timezone, input.language, {
          now: input.now.getTime(),
          profile: input.profile,
        })
      : null;
  if (unmoved) return answered(unmoved);
  const unasked = outcome.action ? reviewUnaskedTime(outcome.action, said) : null;
  if (unasked) return answered(unasked);

  // A time that has already gone by is asked about first, before anything
  // else is said about it: a clash or a journey at a time that is over is
  // the wrong question to be asking.
  const past = outcome.action
    ? reviewPastTime(outcome.action, input.now.getTime(), input.timezone)
    : null;
  if (past) return answered(past);

  // A payment dated in the future has not been paid: say "planned", or ask
  // for the due date.
  const futureMoney = outcome.action
    ? reviewMoneyEntryDate(outcome.action, input.timezone, input.now.getTime())
    : null;
  if (futureMoney) return answered(futureMoney);

  // Two tasks at one time, or a task in the middle of a meeting: asked about,
  // not added. Events get the same from reviewProposedTime below.
  const taskClash = outcome.action
    ? reviewTaskTime(outcome.action, input.snapshot, input.timezone)
    : null;
  if (taskClash) return answered(taskClash);

  // A time that survives the gate still has to be a time the person can keep.
  // That check reaches a geocoder, so it cannot live inside `collectAction`,
  // which is synchronous and stays that way.
  // Checked against the calendar as the card would leave it: a row this call
  // replaces is left out, every other waiting change counts.
  const planned = outcome.action ? withPending(input.snapshot, pending, outcome.action) : input.snapshot;
  const reviewed = outcome.action
    ? await reviewProposedTime(
        outcome.action,
        planned,
        input.timezone,
        input.now.getTime(),
        input.profile,
        input.language,
        said,
      )
    : null;
  if (reviewed) {
    pushReplacing(actions, reviewed.action);
    for (const extra of reviewed.extra ?? []) pushReplacing(actions, extra);
    return answered(withSpokenTimes(reviewed.result, outcome.action, input));
  }

  if (outcome.action) pushReplacing(actions, outcome.action);
  // The ordinary ending: a spoken form of the time for a Hebrew reply, and —
  // for a deleted event — the shopping items that were for it, to ask about.
  const result = outcome.action
    ? withRelatedGroceries(
        outcome.action,
        withSpokenTimes(outcome.result, outcome.action, input),
        input.snapshot,
      )
    : outcome.result;
  return answered(result);
}

/**
 * Puts the spoken form of an event's start and end next to its clock times.
 *
 * Only for a Hebrew conversation and only for a create or a move; anything
 * else comes back unchanged. See spoken.ts for why the model is handed the
 * words rather than trusted to convert "18:00" itself.
 */
function withSpokenTimes(result: string, action: VoiceAction | null, input: VoiceTurnInput): string {
  if (!action || (action.tool !== 'create_event' && action.tool !== 'update_event')) return result;
  if (input.language !== 'he') return result;
  const starts = typeof action.arguments.startsAt === 'string' ? action.arguments.startsAt : null;
  if (!starts) return result;
  const ends = typeof action.arguments.endsAt === 'string' ? action.arguments.endsAt : null;
  const startSpoken = spokenField(input.language, input.timezone, starts).spoken;
  if (!startSpoken) return result;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(result) as Record<string, unknown>;
  } catch {
    return result;
  }
  const endSpoken = ends ? spokenField(input.language, input.timezone, ends).spoken : undefined;
  return JSON.stringify({
    ...parsed,
    spoken: { starts: startSpoken, ...(endSpoken ? { ends: endSpoken } : {}) },
  });
}

/**
 * Answers "when am I free?" with computed windows.
 *
 * Everything the model would otherwise have to infer from the agenda text is
 * decided here instead: how long an event with no end time occupies, how much
 * of the gap before a meeting somewhere else is really travel, and whether an
 * evening has been taken over by something that ends the day.
 *
 * The result is deliberately shaped as prose-ready facts rather than raw
 * intervals. She is good at turning "until 12:40, because Shoham is 50 minutes
 * away" into a sentence, and bad at deriving that fact in the first place.
 */
async function answerFreeTime(
  args: Record<string, unknown>,
  input: VoiceTurnInput,
  actions: VoiceAction[],
): Promise<string> {
  const zone = input.timezone;
  const nowMs = input.now.getTime();
  const fromDate =
    typeof args.fromDate === 'string' ? args.fromDate : today(zone, nowMs);
  const eveningOnly = args.eveningOnly === true;

  const events: AvailabilityEvent[] = input.snapshot.events.map((e) => ({
    title: e.title,
    startsAt: e.startsAt,
    endsAt: e.endsAt ?? null,
    location: e.location ?? null,
  }));

  const { days, skipped } = await findTime({
    fromDate,
    events,
    timeZone: zone,
    now: nowMs,
    prefs: input.profile
      ? {
          sleepStartHour: input.profile.sleepStartHour,
          sleepEndHour: input.profile.sleepEndHour,
          bufferMinutes: input.profile.bufferMinutes,
        }
      : undefined,
    eveningOnly,
    currentPosition: input.location
      ? { latitude: input.location.latitude, longitude: input.location.longitude }
      : undefined,
  });

  const needed =
    typeof args.minutesNeeded === 'number' && Number.isFinite(args.minutesNeeded)
      ? Math.round(args.minutesNeeded)
      : null;

  const clock = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const dayName = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  });

  const described = days.map((day) => ({
    date: day.date,
    day: dayName.format(new Date(`${day.date}T12:00:00Z`)),
    windows: day.windows
      // A window shorter than the job is not an answer, so it is not offered.
      .filter((w) => (needed === null ? true : w.minutes >= needed))
      .map((w) => ({
        from: clock.format(new Date(w.startsAt)),
        to: clock.format(new Date(w.endsAt)),
        minutes: w.minutes,
        length: spokenDuration(w.minutes),
        endsBecause: w.endsBecause,
        ...(w.nextTitle ? { nextEvent: w.nextTitle } : {}),
        ...(w.nextPlace ? { nextPlace: w.nextPlace } : {}),
        ...(w.travelMinutes ? { travelMinutes: w.travelMinutes } : {}),
        ...(w.previousTitle ? { previousEvent: w.previousTitle } : {}),
        ...(w.previousPlace ? { previousPlace: w.previousPlace } : {}),
        ...(w.unknownPlace
          ? {
              unknownPlace: {
                ...(w.unknownPlace.after ? { afterEvent: w.unknownPlace.after } : {}),
                ...(w.unknownPlace.before ? { beforeEvent: w.unknownPlace.before } : {}),
                keptClearMinutes: w.unknownPlace.marginMinutes,
                ...(w.earliestStartsAt
                  ? { earliestIfClose: clock.format(new Date(w.earliestStartsAt)) }
                  : {}),
                ...(w.latestEndsAt ? { latestIfClose: clock.format(new Date(w.latestEndsAt)) } : {}),
              },
            }
          : {}),
      })),
  }));
  const anyUnknown = described.some((d) => d.windows.some((w) => 'unknownPlace' in w));

  // Collect the top windows across returned days as concrete option tiles
  // the user can tap, so the device always gets something to render even
  // when the model's follow-up never materialises. 4 is plenty — more than
  // that is paralysis, not a choice.
  const options: Array<{ startsAt: string; endsAt: string; label: string; minutes: number }> = [];
  for (const d of described) {
    for (const w of d.windows) {
      if (options.length >= 4) break;
      const origin = days.find((x) => x.date === d.date)?.windows.find((x) => clock.format(new Date(x.startsAt)) === w.from);
      if (!origin) continue;
      options.push({
        startsAt: origin.startsAt,
        endsAt: origin.endsAt,
        label: `${d.day} ${w.from}–${w.to}`,
        minutes: w.minutes,
      });
    }
    if (options.length >= 4) break;
  }
  if (options.length > 0) {
    actions.push({
      tool: 'offer_times',
      arguments: {
        reason: needed ? `${needed}-minute window` : 'free windows',
        options,
      },
    });
  }

  return JSON.stringify({
    ok: true,
    askedFrom: fromDate,
    eveningOnly,
    days: described.filter((d) => d.windows.length > 0),
    skippedDays: skipped,
    offeredOnScreen: options.length,
    instruction: [
      options.length > 0
        ? 'An offer_times card with the top windows is ALREADY on screen (do NOT call offer_times again).'
        : 'No matching windows were found; say so plainly and ask whether another time of day works.',
      'These windows are already correct: durations, travel and blocked evenings are accounted for.',
      'Do not recalculate them from the agenda and do not widen them.',
      'When a window ends because of travel, say so and name the place — that is the useful part.',
      'When a day was skipped for eveningClosed, say that evening is taken by the event and give the next one that works.',
      'Give one or two windows in plain speech, not a list of every option.',
      ...(anyUnknown
        ? [
            'Some windows sit next to an event with NO place (unknownPlace): nobody knows how long getting from or to it takes, so the times given already keep half an hour clear beside it.',
            'For such a window, name that event and say you kept a margin because you do not know where it is — e.g. "you have the shopping until 18:30 and I don\'t know where it is, so I\'d say from 19:00 — or is it close by?".',
            'If they say it is close, earliestIfClose / latestIfClose is usable. Never offer that edge yourself without asking, and never book it silently.',
          ]
        : []),
    ].join(' '),
  });
}

/**
 * Answers "how far is X from here?" using the phone's GPS and the geocoder.
 */
/** How many of the nearest get a real road distance. */
const ROAD_CHECKED = 4;
/** Straight-line distance under which a place is a walk, full stop. */
const WALK_ONLY_KM = 0.4;
/** Up to this far, both walking and driving times are given. */
const WALK_OR_DRIVE_KM = 1.5;
/** Streets are not straight: walking distance ≈ straight line × this. */
const WALK_DETOUR = 1.3;
/** About 5 km/h. */
const WALK_MIN_PER_KM = 12;
/** Past this, walking is not a sensible suggestion. */
const LONG_WALK_MIN = 25;

type TravelMode = 'walk' | 'drive';

/**
 * How far a place is, said the way a person would say it. Built here rather
 * than left to the model, which once called a 2.4 km drive "under a
 * kilometre" because all it had was the straight line.
 */
export function describeHowFar(
  straightKm: number,
  road: { km: number; minutes: number } | null,
  mode: TravelMode | null,
  language: string,
): string {
  const he = language === 'he';
  const walkKm = road && road.km < straightKm * 2 ? Math.min(road.km, straightKm * WALK_DETOUR) : straightKm * WALK_DETOUR;
  const walkMin = Math.max(1, Math.round(walkKm * WALK_MIN_PER_KM));
  const walk = he ? `${walkMin} דקות הליכה` : `${walkMin} min walk`;
  const drive = road
    ? he
      ? `${road.km} ק"מ, כ-${road.minutes} דקות ברכב`
      : `${road.km} km, about ${road.minutes} min by car`
    : he
      ? `כ-${Math.round(straightKm * 10) / 10} ק"מ בקו אוויר`
      : `about ${Math.round(straightKm * 10) / 10} km as the crow flies`;

  if (mode === 'walk') {
    return walkMin > LONG_WALK_MIN ? (he ? `${walk} — רחוק ללכת` : `${walk} — a long walk`) : walk;
  }
  if (mode === 'drive') return drive;
  if (straightKm < WALK_ONLY_KM) return walk;
  if (straightKm <= WALK_OR_DRIVE_KM) return he ? `${walk}, או ${drive}` : `${walk}, or ${drive}`;
  return drive;
}

async function answerNearbySearch(
  args: Record<string, unknown>,
  input: VoiceTurnInput,
): Promise<string> {
  const category = typeof args.category === 'string' ? args.category : '';
  if (!category) {
    return JSON.stringify({ ok: false, error: 'No category given.' });
  }

  const near = typeof args.near === 'string' ? args.near.trim() : '';
  let center: Point;
  let searchedNear: string | undefined;
  let approximateNear: string | undefined;
  if (near && latinPlaceInHebrew(near, input)) return hebrewPlaceRefusal(near);
  if (near) {
    const resolved = await resolveSearchCenter(near, input);
    if (!resolved) {
      return JSON.stringify({
        ok: false,
        error: `Could not find "${near}" on the map. Ask the user for the city or street, and do not fall back to their current location.`,
      });
    }
    if (resolved.mismatch) {
      return JSON.stringify({
        ok: false,
        error:
          `The map knows "${near}" only at ${resolved.mismatch.foundAt} — not in ${resolved.mismatch.town}. ` +
          `Do not search there. Tell the user you could not find that place in ${resolved.mismatch.town}, ` +
          `and ask for the street, or offer to search around ${resolved.mismatch.town} in general ` +
          `(then call again with near: "${resolved.mismatch.town}").`,
      });
    }
    const far = args.confirmedFar === true ? null : tooFarFromUser(resolved.point, input);
    if (far !== null) return farPlaceRefusal(near, far);
    center = resolved.point;
    searchedNear = resolved.label;
    approximateNear = resolved.approximate;
  } else if (input.location) {
    center = { latitude: input.location.latitude, longitude: input.location.longitude };
  } else {
    return JSON.stringify({
      ok: false,
      error: "The user's location is not available. Ask where they will be (a city or address) and call again with `near`, or ask them to enable location services.",
    });
  }
  const radius = typeof args.radiusMeters === 'number' ? args.radiusMeters : 3000;
  const openNow = args.openNow === true;

  const found = await findNearbySmart(center, category, { radiusMeters: radius, openNow });
  const mode: TravelMode | null =
    args.travelMode === 'walk' || args.travelMode === 'drive' ? args.travelMode : null;
  // Straight-line distance undersells the trip: 0.8 km across a motorway
  // was a 2.4 km drive. The nearest few get a real road distance (Routes
  // Essentials, cached a week) and are re-ordered by it. A walk-only place
  // and a walking user need no route at all.
  const needsRoad = (km: number) => mode === 'drive' || (mode !== 'walk' && km >= WALK_ONLY_KM);
  const head = await Promise.all(
    found.places.slice(0, ROAD_CHECKED).map(async (p) => {
      const r = needsRoad(p.distanceKm) ? await drivingRoute(center, p) : null;
      return { p, road: r ? { km: Math.round(r.distanceKm * 10) / 10, minutes: r.minutes } : null };
    }),
  );
  head.sort((a, b) => (a.road?.km ?? a.p.distanceKm * WALK_DETOUR) - (b.road?.km ?? b.p.distanceKm * WALK_DETOUR));
  const rows = [...head, ...found.places.slice(ROAD_CHECKED).map((p) => ({ p, road: null }))];

  const where = searchedNear ? `near ${searchedNear}` : 'near the user';
  const fromNote = searchedNear
    ? ` Distances are from ${searchedNear}${approximateNear ? ` — the exact spot was not on the map, so from the centre of ${approximateNear}; say that once` : ''}, not "from where you are".`
    : '';

  if (rows.length === 0) {
    return JSON.stringify({
      ok: true,
      places: [],
      ...(searchedNear ? { searchedNear } : {}),
      note: openNow && found.openNowChecked
        ? `No ${category} places open right now within ${radius / 1000} km ${where}.`
        : `No ${category} places found within ${radius / 1000} km ${where}. Offer to search a wider radius.`,
    });
  }

  return JSON.stringify({
    ok: true,
    ...(searchedNear ? { searchedNear } : {}),
    places: rows.map(({ p, road }) => ({
      name: p.name,
      howFar: describeHowFar(p.distanceKm, road, mode, input.language),
      ...(p.openNow !== undefined ? { openNow: p.openNow } : {}),
    })),
    instruction:
      'Name the best two (usually the nearest), each with a few words on why — nearest, a short walk, bigger choice — and say there are more if there are. ' +
      'For each, say its howFar as given (you may shorten the wording, never change the numbers or swap walking for driving). ' +
      'Do not ask whether they are walking or driving.' +
      (category === 'mall' || category === 'shopping'
        ? ' If this search is for someone who has not decided what to buy, say a mall is suggested because it has everything in one place, and offer at most two.'
        : '') +
      fromNote +
      (openNow && !found.openNowChecked
        ? ' Opening hours could not be checked — say so honestly and do not claim any of them is open.'
        : ''),
  });
}

/** The place text is the title, place or id of one of the user's calendar entries. */
function namesCalendarEntry(text: string, input: VoiceTurnInput): boolean {
  const wanted = normalizeTitle(text);
  return input.snapshot.events.some((e) => {
    if (e.id === text) return true;
    const title = normalizeTitle(e.title);
    const place = normalizeTitle(e.location ?? '');
    return (
      (title.length > 1 && (title === wanted || title.includes(wanted) || wanted.includes(title))) ||
      (place.length > 1 && (place === wanted || place.includes(wanted) || wanted.includes(place)))
    );
  });
}

/**
 * A place name in English letters in a Hebrew conversation.
 *
 * The user said "קניון קריית אונו"; she wrote "Canon CR-N300", then "Crea
 * Tono", and the map found both somewhere — the second one in Japan. A name the
 * user said in Hebrew goes to the map in Hebrew, which Google and the local
 * place index both know; an English rendering is a guess at a guess. The one
 * exception is a calendar entry the user wrote that way themselves.
 */
function latinPlaceInHebrew(text: string, input: VoiceTurnInput): boolean {
  if (input.language !== 'he') return false;
  if (!/[A-Za-z]/.test(text) || /[\u0590-\u05FF]/.test(text)) return false;
  return !namesCalendarEntry(text, input);
}

function hebrewPlaceRefusal(name: string): string {
  return JSON.stringify({
    ok: false,
    error: `"${name}" is in English letters, but the user is speaking Hebrew. Place names go to the map in Hebrew letters, as the user said them. Nothing was looked up.`,
    instruction:
      'Call again with the place in Hebrew letters, as you heard it (for example "קריית אונו" or "קניון קריית אונו"). ' +
      'It is a place — a town, a mall, a street or a business — never a product or a model number. ' +
      'If you are not sure what they said, ask them in one short sentence to say the place again.',
  });
}

/** How far a place found by name is from the user, when that is suspiciously far. */
function tooFarFromUser(point: Point, input: VoiceTurnInput): number | null {
  if (!input.location) return null;
  const km = distanceKm({ latitude: input.location.latitude, longitude: input.location.longitude }, point);
  return km > FAR_PLACE_KM ? km : null;
}

/** The refusal for a place the map put a country or a continent away. */
function farPlaceRefusal(name: string, km: number): string {
  return JSON.stringify({
    ok: false,
    needsConfirmation: true,
    error: `The map put "${name}" about ${Math.round(km).toLocaleString('en-US')} km from the user — almost certainly not the place they meant; the name was probably misheard.`,
    instruction:
      'Give no distance, time or places for it. Tell the user in one short sentence that you did not catch the name of the place, and ask them to say it again. ' +
      'Only if they confirm they really mean a place that far away, call again with the same arguments plus confirmedFar: true.',
  });
}

/**
 * The point a "near X" search is measured from. A calendar entry wins — it
 * may already carry coordinates, and "near my meeting with Dana" means its
 * place, not a geocode of the words. Then the text itself; then, if the map
 * does not know the building, the town it names (the last comma part, or the
 * last word or two: "בניין וויקס הרצליה" → "הרצליה").
 */
export async function resolveSearchCenter(
  near: string,
  input: Pick<VoiceTurnInput, 'snapshot' | 'now'>,
): Promise<{
  point: Point;
  label: string;
  approximate?: string;
  /** Found by that name, but not in the town the user named. */
  mismatch?: { foundAt: string; town: string };
} | null> {
  const wanted = normalizeTitle(near);
  const nowMs = input.now.getTime();
  const event = input.snapshot.events
    .filter((e) => e.location?.trim() || eventPoint(e))
    .filter((e) => {
      if (e.id === near) return true;
      const title = normalizeTitle(e.title);
      const place = normalizeTitle(e.location ?? '');
      return (
        (title.length > 1 && (title === wanted || title.includes(wanted) || wanted.includes(title))) ||
        (place.length > 1 && (place === wanted || place.includes(wanted) || wanted.includes(place)))
      );
    })
    .sort((a, b) => {
      const ahead = (iso: string) => (Date.parse(iso) >= nowMs ? 0 : 1);
      return ahead(a.startsAt) - ahead(b.startsAt) || a.startsAt.localeCompare(b.startsAt);
    })[0];

  if (event) {
    const place = event.location?.trim() || near;
    const point = eventPoint(event) ?? (await geocode(place));
    if (point) return { point, label: `"${event.title}" (${place})` };
  }

  // The town the words end with, if they end with one ("…, Ramat Gan",
  // "בניין וויקס הרצליה" → "הרצליה"). Known only when Google answers, since
  // only Google says what kind of thing it matched.
  const commaParts = near.split(',').map((p) => p.trim()).filter(Boolean);
  const words = near.split(/\s+/).filter(Boolean);
  const townCandidates = [
    ...commaParts.slice(1).reverse(),
    ...(words.length > 2 ? [words.slice(-2).join(' ')] : []),
    ...(words.length > 1 ? [words[words.length - 1]!] : []),
  ];

  const exact = await geocodePlace(near);
  let town: { name: string; point: Point } | null = null;
  if (!exact || exact.address) {
    for (const c of townCandidates) {
      const m = await geocodePlace(c);
      if (m && (m.address === null || isLocalityAddress(m.address))) {
        // The town as the map names it — "50 חולון" and "וויקס הרצליה" both
        // resolve to the town, and only its own name is safe to compare with.
        town = { name: m.address ? m.address.split(',')[0]!.trim() || c : c, point: m.point };
        break;
      }
    }
  }

  if (exact) {
    if (exact.address && town) {
      // The map knew only the town: the building itself was not found, and
      // a search "near" it would be a search around the town centre.
      if (isLocalityAddress(exact.address)) {
        return { point: town.point, label: near, approximate: town.name };
      }
      // It found something by that name — in another town. "בניין WIX
      // הרצליה" came back as a street in Tel Aviv: trust that and the user
      // is sent to the wrong city's shops with a confident distance.
      if (!addressInTown(exact.address, town.name) && distanceKm(exact.point, town.point) > 3) {
        return { point: exact.point, label: near, mismatch: { foundAt: exact.address, town: town.name } };
      }
    }
    return { point: exact.point, label: near };
  }

  if (town) return { point: town.point, label: near, approximate: town.name };
  for (const c of townCandidates) {
    const point = await geocode(c);
    if (point) return { point, label: near, approximate: c };
  }
  return null;
}

/** "הרצליה, ישראל" — a town and its country, nothing more specific. */
function isLocalityAddress(address: string): boolean {
  return address.split(',').filter((p) => p.trim()).length <= 2;
}

function addressInTown(address: string, town: string): boolean {
  const norm = (s: string) => s.toLowerCase().replace(/[-–'"׳״]/g, ' ').replace(/\s+/g, ' ').trim();
  return norm(address).includes(norm(town));
}

/**
 * The list the user picks deletions from.
 *
 * Asked to delete without naming what, she used to ask "which ones?" in
 * words, or show the to-do checklist — whose taps mark things done — and it
 * took four tries to get a list to delete from. Now the list is built here
 * from the user's own data, never from her text: the titles and dates on
 * screen are the rows themselves, and an id she made up is simply not there.
 * The user ticks and taps Delete, and the app deletes exactly that.
 */
/** More entries than this, with nothing narrowed, and she asks one question first. */
const MANY_TO_PICK = 5;

function answerDeletePicker(
  args: Record<string, unknown>,
  input: VoiceTurnInput,
  actions: VoiceAction[],
): string {
  const kind = (['tasks', 'events', 'shopping', 'money'] as const).includes(args.kind as never)
    ? (args.kind as 'tasks' | 'events' | 'shopping' | 'money')
    : 'tasks';
  const wanted = Array.isArray(args.ids)
    ? new Set((args.ids as unknown[]).filter((v): v is string => typeof v === 'string'))
    : null;
  const zone = input.timezone;
  const nowMs = input.now.getTime();
  const when = (iso: string | null | undefined) => (iso ? localWhen(iso, zone, nowMs) : '');

  type Row = { id: string; label: string; detail?: string; sort: string };
  const s = input.snapshot;
  let rows: Row[] = [];
  if (kind === 'tasks') {
    rows = s.tasks
      .filter((t) => !t.isDone)
      .map((t) => ({ id: t.id, label: t.title, detail: when(t.dueAt) || undefined, sort: t.dueAt ?? '9' }));
  } else if (kind === 'events') {
    // Only what is still ahead: a meeting that already happened is history.
    rows = s.events
      .filter((e) => Date.parse(e.endsAt ?? e.startsAt) >= nowMs)
      .map((e) => ({ id: e.id, label: e.title, detail: when(e.startsAt), sort: e.startsAt }));
  } else if (kind === 'shopping') {
    rows = s.shopping.map((i) => ({
      id: i.id,
      label: i.name,
      detail: i.quantity ?? undefined,
      sort: `${i.isBought ? 1 : 0}${i.name}`,
    }));
  } else {
    rows = s.money.map((m) => ({
      id: m.id,
      label: m.description || m.category || String(m.amount),
      detail: `${m.kind === 'income' ? '+' : '−'}${m.amount}${s.currency ? ` ${s.currency}` : ''} · ${m.date.slice(0, 10)}`,
      sort: m.date,
    }));
  }
  if (wanted && wanted.size > 0) {
    const narrowed = rows.filter((r) => wanted.has(r.id));
    // Ids that match nothing are hers, not the user's: show everything
    // rather than an empty list.
    if (narrowed.length > 0) rows = narrowed;
  }
  rows.sort((a, b) => a.sort.localeCompare(b.sort));

  // A thousand tasks dumped on screen is no help. With many to choose from
  // and nothing narrowed yet, she asks one short question first — this
  // week? a date? a subject? — and calls again with the ids that fit. Asked
  // for everything, everything (up to the cap) is shown.
  const narrowed = Boolean(wanted && wanted.size > 0);
  if (!narrowed && args.all !== true && rows.length > MANY_TO_PICK) {
    return JSON.stringify({
      ok: false,
      needsNarrowing: true,
      count: rows.length,
      instruction:
        `There are ${rows.length} to choose from. Before showing a list, ask ONE short question to narrow it — ` +
        (kind === 'events'
          ? '"from this week, next week, or a certain day?"'
          : '"from this week, a certain date, or something specific?"') +
        ' — then call present_delete_picker again with the ids that fit, from the agenda. ' +
        'If they say "all of them", call again with all: true.',
    });
  }
  rows = rows.slice(0, 30);

  if (rows.length === 0) {
    return JSON.stringify({
      ok: true,
      empty: true,
      instruction: 'There is nothing of that kind to delete. Say so in one short sentence.',
    });
  }

  actions.push({
    tool: 'present_delete_picker',
    arguments: {
      kind,
      ...(typeof args.title === 'string' && args.title.trim() ? { title: args.title.trim() } : {}),
      items: rows.map(({ id, label, detail }) => ({ id, label, ...(detail ? { detail } : {}) })),
    },
  });
  return JSON.stringify({
    ok: true,
    shown: rows.length,
    instruction:
      'The list is ALREADY on screen with checkboxes and a Delete button. Say in one short sentence to tick what to delete and tap Delete. ' +
      'Do NOT read the list out, do NOT call any delete tool for these, and do not ask which ones — the user picks on screen. ' +
      'You will get an [APP] line saying what was deleted.',
  });
}

async function answerTravelCheck(
  args: Record<string, unknown>,
  input: VoiceTurnInput,
): Promise<string> {
  const destination = typeof args.destination === 'string' ? args.destination.trim() : '';
  if (!destination) {
    return JSON.stringify({ ok: false, error: 'No destination given.' });
  }

  // ── Where from ──
  // The phone's position unless she was told otherwise. "From home" and
  // "from work" are the profile's addresses; anything else is a place.
  const originText = typeof args.origin === 'string' ? args.origin.trim() : '';
  let origin: Point | null = null;
  let originLabel: string | null = null;
  /** A starting point she passed that the map could not place, replaced by the phone's position. */
  let originNotFound: string | null = null;
  if (originText) {
    const plain = originText.replace(/^מ(?=ה)/, '').trim();
    const isHome = /^(home|my home|ה?בית|הבית שלי)$/i.test(plain);
    const isWork = /^(work|the office|office|ה?עבודה|ה?משרד)$/i.test(plain);
    const saved = isHome ? input.profile?.homeAddress : isWork ? input.profile?.workAddress : undefined;
    if ((isHome || isWork) && !saved?.trim()) {
      return JSON.stringify({
        ok: false,
        needsOrigin: true,
        error: `No ${isHome ? 'home' : 'work'} address is saved in the profile.`,
        instruction:
          `Ask once, in one short sentence, what the ${isHome ? 'home' : 'work'} address is, then call check_travel again with that address as origin. ` +
          'Mention that they can save it in Settings so you will not ask again.',
      });
    }
    const text = saved?.trim() || originText;
    if (latinPlaceInHebrew(text, input)) return hebrewPlaceRefusal(text);
    origin = await geocode(text);
    if (!origin) {
      // Often a word she misheard ("רזמד") rather than a place the user named.
      // The phone knows where it is: start from there and say so, instead of
      // asking someone who just said "don't you know where I am?".
      if (input.location && !isHome && !isWork) {
        originNotFound = text;
      } else {
        return JSON.stringify({ ok: false, error: `Could not find the starting point "${text}" on the map.` });
      }
    } else {
      originLabel = isHome ? 'home' : isWork ? 'work' : text;
    }
  } else if (!input.location) {
    return JSON.stringify({
      ok: false,
      error: "The user's location is not available.",
      instruction:
        'Ask where they are leaving from (or to enable location services), then call check_travel again with that place as origin.',
    });
  }

  // "How long to the dentist?" arrives as the event's title. Geocoding the
  // title itself finds whatever the map calls "רופא שיניים" — once, a place
  // 118 km away — so a destination that names a calendar entry with an
  // address goes to that address. The next one coming up wins over a past one.
  const wanted = normalizeTitle(destination);
  const nowMs = input.now.getTime();
  // She sometimes passes the entry's id ("e4") rather than its title.
  const byId = input.snapshot.events.find((e) => e.id === destination && e.location?.trim());
  const named = byId ?? input.snapshot.events
    .filter((e) => e.location && e.location.trim())
    .filter((e) => {
      const title = normalizeTitle(e.title);
      return title === wanted || title.includes(wanted) || wanted.includes(title);
    })
    .sort((a, b) => {
      const ahead = (iso: string) => (Date.parse(iso) >= nowMs ? 0 : 1);
      return ahead(a.startsAt) - ahead(b.startsAt) || a.startsAt.localeCompare(b.startsAt);
    })[0];
  const place = named?.location?.trim() ?? destination;
  if (!named && latinPlaceInHebrew(destination, input)) return hebrewPlaceRefusal(destination);

  const from =
    origin ?? { latitude: input.location!.latitude, longitude: input.location!.longitude };
  // A calendar entry that already carries its coordinates is never geocoded
  // again — that is the whole point of saving them.
  let to = (named ? eventPoint(named) : null) ?? (await geocode(place));
  // A street the map cannot place — often one she translated, "Bialik 20,
  // Ramat Gan" for "ביאליק 20, רמת גן" — still ends in a city. An estimate
  // to the city beats telling the user the dentist cannot be found.
  let approximate: string | undefined;
  const parts = place.split(',').map((p) => p.trim()).filter(Boolean);
  for (let i = parts.length - 1; !to && i >= 1; i--) {
    to = await geocode(parts[i]!);
    if (to) approximate = parts[i];
  }
  if (!to) {
    return JSON.stringify({ ok: false, error: `Could not find "${place}" on the map.` });
  }
  // A calendar entry's own saved coordinates are trusted; a name the map
  // resolved half a world away is asked about first.
  const savedPoint = named ? eventPoint(named) : null;
  if (!savedPoint && args.confirmedFar !== true) {
    const far = tooFarFromUser(to, input);
    if (far !== null) return farPlaceRefusal(place, far);
  }

  const km = distanceKm(from, to);
  const floor = travelMinutes(km);

  // ── How: what they asked for in this request, else how they usually go ──
  const ASKED: Record<string, RouteMode> = {
    car: 'DRIVE',
    motorbike: 'TWO_WHEELER',
    transit: 'TRANSIT',
    bicycle: 'BICYCLE',
    walk: 'WALK',
  };
  const commute = input.profile?.commute;
  const mode: RouteMode =
    (typeof args.mode === 'string' ? ASKED[args.mode] : undefined) ??
    (commute === 'transit' ? 'TRANSIT' : commute === 'walk' ? 'WALK' : 'DRIVE');
  const WORDS: Record<RouteMode, string> = {
    DRIVE: 'driving',
    TWO_WHEELER: 'motorbike',
    TRANSIT: 'public transport',
    BICYCLE: 'cycling',
    WALK: 'walking',
  };
  const modeWord = WORDS[mode];
  /** Cars and motorbikes are the ones with traffic in the answer. */
  const road = mode === 'DRIVE' || mode === 'TWO_WHEELER';
  // Without Google, a minimum by the way they go: a walk at a car's
  // straight-line pace would be minutes for an hour's walk. Roads are about
  // a quarter longer than the straight line.
  const ROAD_KM = km * 1.25;
  const modeFloor =
    mode === 'WALK'
      ? Math.round((ROAD_KM / 5) * 60)
      : mode === 'BICYCLE'
        ? Math.round((ROAD_KM / 15) * 60)
        : mode === 'TRANSIT'
          ? floor + 15
          : floor;

  // ── When ──
  // A trip later than now is asked about at its own hour: Google forecasts
  // the traffic for it. "Arrive by" is answered with a time to leave, so the
  // route is asked for at a first guess of that departure.
  const zone = input.timezone;
  const parse = (v: unknown) => {
    const ms = typeof v === 'string' ? Date.parse(v) : NaN;
    return Number.isFinite(ms) ? ms : null;
  };
  const LATER_MS = 5 * 60_000;
  const departMs = parse(args.departAt);
  const arriveMs = parse(args.arriveBy);
  let leaveMs: number | null = departMs !== null && departMs > nowMs + LATER_MS ? departMs : null;
  if (arriveMs !== null) {
    const guess = arriveMs - (Math.round(modeFloor * 1.3) + 10) * 60_000;
    leaveMs = guess > nowMs + LATER_MS ? guess : null;
  }
  const planned = leaveMs !== null;

  // Under ~1 km a drive is not worth paying for; a walk or a bus still is.
  const live =
    km >= 1 || !road
      ? await drivingMinutes(from, to, {
          traffic: true,
          mode,
          ...(planned ? { departAt: new Date(leaveMs!) } : {}),
        })
      : null;
  const minutes = live ?? modeFloor;

  const at = (ms: number) => localWhen(new Date(ms).toISOString(), zone, nowMs);
  const leaveBy = arriveMs !== null && live !== null ? arriveMs - minutes * 60_000 : null;
  const alreadyLate = leaveBy !== null && leaveBy < nowMs;

  const fromName =
    originLabel ??
    input.location?.city ??
    `${from.latitude.toFixed(3)}, ${from.longitude.toFixed(3)}`;

  let instruction: string;
  if (approximate) {
    instruction = `The exact address was not on the map, so this is to ${approximate} in general. Say it as a rough estimate to ${approximate}, e.g. "about 20 minutes to Ramat Gan".`;
  } else if (live === null) {
    // A straight-line floor is optimistic by construction. Never turn it into
    // a time to leave: leaving by it makes the user late.
    instruction = planned || arriveMs !== null
      ? 'There is no traffic forecast for that time right now: this is only a straight-line minimum. Say the trip takes at least about this long, that traffic at that hour is unknown, and suggest asking again closer to the time. Do NOT give a time to leave.'
      : `This is a minimum estimate (straight-line distance + fixed overhead); real ${modeWord} may take longer. Say it naturally, e.g. "at least about 40 minutes from where you are".`;
  } else if (arriveMs !== null) {
    instruction = alreadyLate
      ? `With ${modeWord} it takes about ${minutes} minutes, so to arrive by ${at(arriveMs)} they would have had to leave at ${at(leaveBy!)} — that is already past. Say so plainly and give the realistic arrival if they leave now.`
      : `With ${modeWord} it takes about ${minutes} minutes${road ? ' with the traffic expected then' : ''}. To arrive by ${at(arriveMs)}, they should leave by ${at(leaveBy!)}. Say both in one short sentence, naming how they go, e.g. "${road ? 'about 35 minutes with traffic' : `about 35 minutes by ${modeWord}`}, so leave by 9:25".`;
  } else if (planned) {
    instruction = road
      ? `This is Google's traffic forecast (${modeWord}) for leaving ${at(leaveMs!)}. Say it naturally, e.g. "leaving tomorrow at 8 it should take about 35 minutes with traffic".`
      : `This is the ${modeWord} time for leaving ${at(leaveMs!)}. Say it naturally, naming how they go, e.g. "about 50 minutes by ${modeWord}".`;
  } else {
    instruction = road
      ? `This is a real ${modeWord} time with current traffic. Say it naturally, e.g. "about 40 minutes with traffic right now".`
      : `This is a real ${modeWord} time for leaving now. Say it naturally, naming how they go.`;
  }

  if (originNotFound) {
    instruction =
      `"${originNotFound}" is not on the map (probably a word you misheard), so this is from where the phone is now${input.location?.city ? `, ${input.location.city}` : ''}. ` +
      'Give the answer from there right away, say in a few words that you worked it out from where they are now, and do NOT ask where they are leaving from. ' +
      instruction;
  }

  return JSON.stringify({
    ok: true,
    from: fromName,
    ...(originNotFound ? { fromCurrentLocation: true, originNotFound } : {}),
    to: named ? `${named.title} (${place})` : destination,
    mode: modeWord,
    distanceKm: Math.round(km),
    estimatedMinutes: minutes,
    withTraffic: live !== null && road,
    // Asked where the number comes from, she guessed "services like Google
    // Maps". It is Google Maps, or our own rough estimate: say which.
    source:
      live !== null
        ? road
          ? 'Google Maps, with live traffic (or its forecast for that hour)'
          : 'Google Maps'
        : 'rough estimate from the distance (Google Maps did not answer)',
    ...(planned ? { departAt: at(leaveMs!) } : {}),
    ...(arriveMs !== null ? { arriveBy: at(arriveMs) } : {}),
    ...(leaveBy !== null ? { leaveBy: at(leaveBy), alreadyLate } : {}),
    // The clock times as a Hebrew speaker says them aloud; the model reads
    // these instead of converting "09:25" itself (see spoken.ts).
    ...(input.language === 'he' && (arriveMs !== null || leaveBy !== null || planned)
      ? {
          spoken: {
            ...(planned ? { departAt: spokenClock('he', zone, leaveMs!) } : {}),
            ...(arriveMs !== null ? { arriveBy: spokenClock('he', zone, arriveMs) } : {}),
            ...(leaveBy !== null ? { leaveBy: spokenClock('he', zone, leaveBy) } : {}),
          },
        }
      : {}),
    ...(approximate ? { approximateTo: approximate } : {}),
    instruction: `${instruction} If asked where this comes from, name the source exactly as given in "source".`,
  });
}

/**
 * The signature moment: "you're near X, you have Y free, grab Z".
 *
 * Cross-references three sources the model has access to but never reliably
 * joins on its own: the live GPS position, today's actual free windows (via
 * findTime, which already subtracts travel and sleep), and the shopping list.
 *
 * Returns one candidate suggestion or null. Returning two gives the model room
 * to pick the less-useful one; returning none is better than inventing one.
 */
export async function answerSuggestOpportunity(
  args: Record<string, unknown>,
  input: VoiceTurnInput,
  actions: VoiceAction[],
): Promise<string> {
  const minWindow =
    typeof args.minWindowMinutes === 'number' && args.minWindowMinutes > 0
      ? Math.round(args.minWindowMinutes)
      : 20;

  // When the user said "I have N minutes" with no GPS, we can still answer
  // from their task list alone — pick what fits and surface it as a tappable
  // checklist. This was the whole miss of 5.3: the handler bailed early
  // because no GPS, so the device got nothing to render.
  //
  // A calendar with placed meetings is a location source too (see
  // `windowOrigin`), so only a turn with neither takes this path.
  if (!input.location && !input.snapshot.events.some((e) => eventPoint(e))) {
    const open = input.snapshot.tasks
      .filter((t) => !t.isDone)
      .slice(0, 5);
    if (open.length > 0) {
      actions.push({
        tool: 'present_checklist',
        arguments: {
          title: `Tasks that fit ${minWindow} min`,
          kind: 'tasks',
          items: open.map((t) => ({
            id: t.id,
            title: t.title,
            done: Boolean(t.isDone),
          })),
        },
      });
      return JSON.stringify({
        ok: true,
        fit: {
          kind: 'tasks_fit_window',
          windowMinutes: minWindow,
          tasks: open.map((t) => ({ id: t.id, title: t.title })),
        },
        instruction:
          'A checklist of tasks that fit the window is ALREADY on screen (do NOT call present_checklist again). Say the first one by name in a single sentence — "' +
          `${open[0]!.title}` +
          ' could fit — want to start it now?" — nothing else.',
      });
    }
    return JSON.stringify({
      ok: true,
      fit: null,
      note: 'No GPS and no open tasks in the snapshot. Say the list looks clear.',
    });
  }

  const zone = input.timezone;
  const nowMs = input.now.getTime();
  const fromDate = today(zone, nowMs);

  const events: AvailabilityEvent[] = input.snapshot.events.map((e) => ({
    title: e.title,
    startsAt: e.startsAt,
    endsAt: e.endsAt ?? null,
    location: e.location ?? null,
  }));

  const { days } = await findTime({
    fromDate,
    events,
    timeZone: zone,
    now: nowMs,
    prefs: input.profile
      ? {
          sleepStartHour: input.profile.sleepStartHour,
          sleepEndHour: input.profile.sleepEndHour,
          bufferMinutes: input.profile.bufferMinutes,
        }
      : undefined,
    wantDays: 1,
    searchDays: 1,
    currentPosition: input.location
      ? { latitude: input.location.latitude, longitude: input.location.longitude }
      : undefined,
  });

  const todayWindows = days[0]?.windows ?? [];
  // The "current" window is the first one whose end is still ahead of us.
  const currentWindow = todayWindows.find(
    (w) => new Date(w.endsAt).getTime() > nowMs && w.minutes >= minWindow,
  );

  if (!currentWindow) {
    return JSON.stringify({
      ok: true,
      fit: null,
      note:
        todayWindows.length === 0
          ? 'The day has no free window left. Say the day is packed and offer to look at tomorrow.'
          : `No window of at least ${minWindow} min is open right now. Mention the next one if asked.`,
    });
  }

  const clock = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const windowText = `until ${clock.format(new Date(currentWindow.endsAt))}, about ${spokenDuration(currentWindow.minutes)}`;

  // ── Task-based errand opportunity (NEW) ────────────────────────────────
  // Walk the open tasks for errand patterns ("gift for Ronit", "pick up
  // prescription", "haircut"). If a task maps to a category we have within
  // five kilometres and the window fits round-trip + a flat in-store slot,
  // offer that specific errand. This is the piece the stakeholder flagged
  // as missing — the user's shopping list is for groceries; a gift is a
  // task, not a list item, and the old code never saw it.
  const origin = windowOrigin(currentWindow, input, nowMs);
  const here = origin?.point ?? null;
  const nearEvent = origin?.fromEvent ?? null;
  const nearNote = nearEvent
    ? ` The distance is from the place of "${nearEvent}", which ends just before this window — say it that way ("near your meeting"), not "from where you are".`
    : '';
  const errandMinWindow = 25;
  if (here && currentWindow.minutes >= errandMinWindow) {
    const openTasks = input.snapshot.tasks.filter((t) => !t.isDone);
    for (const task of openTasks) {
      const match = classifyErrand(task.title);
      if (!match) continue;
      const [place] = await searchNearby(here, match.category, 5000);
      if (!place) continue;
      const roundTripMin = travelMinutes(place.distanceKm) * 2;
      // One task, one quick stop. Shorter than the grocery-run budget — a
      // user grabbing a gift or picking up a prescription isn't filling a
      // cart.
      const inStoreMin = 10;
      const buffer = input.profile?.bufferMinutes ?? 15;
      const totalMin = roundTripMin + inStoreMin;
      if (totalMin + buffer > currentWindow.minutes) continue;
      return JSON.stringify({
        ok: true,
        fit: {
          kind: 'errand_detour',
          window: windowText,
          windowMinutes: currentWindow.minutes,
          nextEvent: currentWindow.nextTitle ?? null,
          place: { name: place.name, distanceKm: Math.round(place.distanceKm * 10) / 10 },
          task: { id: task.id, title: task.title },
          errandType: match.keyword,
          estimatedMinutes: totalMin,
          nearEvent,
        },
        instruction:
          'Make one short, specific offer naming the place, roughly how long it will take, and the task. Example shape: "You have about 55 min before Eliran; Dizengoff Center is 3 min away — want to pick up the gift for Ronit now?" Do not list other tasks.' +
          nearNote,
      });
    }
  }

  // Shopping that's a short detour from where they stand is the strongest fit:
  // one place, many items, no scheduling.
  const openShopping = input.snapshot.shopping.filter((s) => !s.isBought);
  if (here && openShopping.length > 0 && currentWindow.minutes >= 25) {
    // Grocery first, then general shopping — matches how the list is written.
    // Radius widened to 5 km to match a real "5-minute drive" budget.
    const market = (await searchNearby(here, 'supermarket', 5000))[0]
      ?? (await searchNearby(here, 'shopping', 5000))[0];
    if (market) {
      const roundTripMin = travelMinutes(market.distanceKm) * 2;
      const buffer = input.profile?.bufferMinutes ?? 15;
      // In-store time: a few minutes per item, floored and capped — a 2-item
      // run isn't 6 minutes and a 20-item run isn't 60.
      const inStoreMin = Math.max(10, Math.min(35, openShopping.length * 3));
      const totalMin = roundTripMin + inStoreMin;
      if (totalMin + buffer <= currentWindow.minutes) {
        return JSON.stringify({
          ok: true,
          fit: {
            kind: 'shopping_detour',
            window: windowText,
            windowMinutes: currentWindow.minutes,
            nextEvent: currentWindow.nextTitle ?? null,
            place: { name: market.name, distanceKm: Math.round(market.distanceKm * 10) / 10 },
            items: openShopping.slice(0, 5).map((s) => s.name),
            itemCount: openShopping.length,
            estimatedMinutes: totalMin,
            nearEvent,
          },
          instruction:
            'Make one short, specific offer. Name the place, say roughly how long it will take, and name one or two items from the list. Example shape: "You have about 45 min before Eliran; Shufersal is 2 minutes away and you have 5 things on the list — want to go now?" Do not list every item.' +
            nearNote,
        });
      }
    }
  }

  // Overdue tasks: use the free window to clear something that was due before now.
  const overdue = input.snapshot.tasks.filter((t) => {
    if (t.isDone) return false;
    if (!t.dueAt) return false;
    const due = new Date(t.dueAt).getTime();
    return Number.isFinite(due) && due < nowMs;
  });
  if (overdue.length > 0) {
    return JSON.stringify({
      ok: true,
      fit: {
        kind: 'clear_overdue',
        window: windowText,
        windowMinutes: currentWindow.minutes,
        nextEvent: currentWindow.nextTitle ?? null,
        tasks: overdue.slice(0, 3).map((t) => ({ id: t.id, title: t.title })),
        overdueCount: overdue.length,
      },
      instruction:
        'Suggest clearing one specific overdue task in this window — name it. Keep it one sentence; do not read the full list.',
    });
  }

  // Fallback: real quiet. Offer a focus block or a breather.
  return JSON.stringify({
    ok: true,
    fit: {
      kind: 'quiet_window',
      window: windowText,
      windowMinutes: currentWindow.minutes,
      nextEvent: currentWindow.nextTitle ?? null,
    },
    instruction:
      'No concrete errand fits. Say the window is clear and offer two options briefly: get ahead on something, or just take a breather. Do not invent an errand.',
  });
}

/**
 * The payload the mobile client uses to render a proactive push notification.
 * `shouldNudge` is false whenever the backend has nothing specific worth
 * interrupting the user for — the client should then fall back to a plain
 * "you have N min open" message, not fabricate a place.
 */
export interface OpportunityNudge {
  shouldNudge: boolean;
  windowMinutes: number;
  nextEvent: string | null;
  title: string;
  body: string;
  /** The task the nudge was built around, so a tap can open it. */
  taskId?: string;
  placeName?: string;
  distanceKm?: number;
  errandType?: string;
}

/** Minutes a free window must span before the backend will ever nudge. */
const NUDGE_MIN_WINDOW = 45;

/**
 * Where the user will actually be when a free window opens.
 *
 * The "by the calendar" half of the opportunity feature, and free: a window
 * that opens right after a meeting with a known place starts *at that place*.
 * "After Ramat Gan at four you have an hour, and Ayalon Mall is 2 km from it"
 * needs no location permission and no paid lookup — the coordinates came
 * with the event. A window already open uses the phone's GPS when there is
 * one; otherwise the meeting that just ended stands in for it.
 */
export function windowOrigin(
  window: { startsAt: string },
  input: Pick<VoiceTurnInput, 'location' | 'snapshot' | 'profile'>,
  nowMs: number,
): { point: Point; fromEvent?: string } | null {
  const start = Date.parse(window.startsAt);
  const gps = input.location
    ? { latitude: input.location.latitude, longitude: input.location.longitude }
    : null;
  const alreadyOpen = Number.isFinite(start) && start <= nowMs + 5 * 60_000;
  if (alreadyOpen && gps) return { point: gps };

  // The latest placed meeting that ends within buffer + 30 min of the window
  // opening — i.e. the thing the user is walking out of.
  const slackMs = ((input.profile?.bufferMinutes ?? 15) + 30) * 60_000;
  let best: { end: number; point: Point; title: string } | null = null;
  if (Number.isFinite(start)) {
    for (const e of input.snapshot.events) {
      const point = eventPoint(e);
      if (!point) continue;
      const s = Date.parse(e.startsAt);
      const rawEnd = e.endsAt ? Date.parse(e.endsAt) : NaN;
      const end = Number.isFinite(rawEnd) ? rawEnd : s + 60 * 60_000;
      if (!Number.isFinite(end)) continue;
      const gap = start - end;
      if (gap < -60_000 || gap > slackMs) continue;
      if (!best || end > best.end) best = { end, point, title: e.title };
    }
  }
  if (best) return { point: best.point, fromEvent: best.title };
  return gps ? { point: gps } : null;
}

/**
 * The mobile-side half of the "stop at the mall on the way" moment.
 *
 * The device's background job polls every so often, and when a free window
 * ≥ 45 min appears, it hits this function with the current GPS, agenda and
 * tasks. We run the same errand/shopping detection as the voice turn and,
 * if something concrete lines up, hand back a pre-rendered push body in the
 * user's language. The device just displays it.
 */
export async function computeOpportunityNudge(input: VoiceTurnInput): Promise<OpportunityNudge> {
  // No GPS is fine when the calendar knows where the user will be; neither
  // means there is nothing to measure a distance from.
  if (!input.location && !input.snapshot.events.some((e) => eventPoint(e))) {
    return { shouldNudge: false, windowMinutes: 0, nextEvent: null, title: '', body: '' };
  }

  const zone = input.timezone;
  const nowMs = input.now.getTime();
  const fromDate = today(zone, nowMs);

  const events: AvailabilityEvent[] = input.snapshot.events.map((e) => ({
    title: e.title,
    startsAt: e.startsAt,
    endsAt: e.endsAt ?? null,
    location: e.location ?? null,
  }));
  const { days } = await findTime({
    fromDate,
    events,
    timeZone: zone,
    now: nowMs,
    prefs: input.profile
      ? {
          sleepStartHour: input.profile.sleepStartHour,
          sleepEndHour: input.profile.sleepEndHour,
          bufferMinutes: input.profile.bufferMinutes,
        }
      : undefined,
    wantDays: 1,
    searchDays: 1,
    currentPosition: input.location
      ? { latitude: input.location.latitude, longitude: input.location.longitude }
      : undefined,
  });

  const windows = days[0]?.windows ?? [];
  const windowNow = windows.find(
    (w) => new Date(w.endsAt).getTime() > nowMs && w.minutes >= NUDGE_MIN_WINDOW,
  );
  if (!windowNow) {
    return { shouldNudge: false, windowMinutes: 0, nextEvent: null, title: '', body: '' };
  }

  const nextEvent = windowNow.nextTitle ?? null;
  const lang: 'he' | 'en' = input.language === 'he' ? 'he' : 'en';
  const origin = windowOrigin(windowNow, input, nowMs);
  if (!origin) {
    return { shouldNudge: false, windowMinutes: windowNow.minutes, nextEvent, title: '', body: '' };
  }
  const here = origin.point;
  // "1.3 km from you" when measured from the phone; "from <meeting>" when the
  // window opens after a meeting and the distance is measured from there.
  const fromWhere = (km: number): string =>
    origin.fromEvent
      ? lang === 'he'
        ? `${km} ק"מ מ"${origin.fromEvent}"`
        : `${km} km from "${origin.fromEvent}"`
      : lang === 'he'
        ? `${km} ק"מ ממך`
        : `${km} km away`;
  const buffer = input.profile?.bufferMinutes ?? 15;

  // 1) An errand-flavoured task with a place within 5 km.
  const openTasks = input.snapshot.tasks.filter((t) => !t.isDone);
  for (const task of openTasks) {
    const match = classifyErrand(task.title);
    if (!match) continue;
    const [place] = await searchNearby(here, match.category, 5000);
    if (!place) continue;
    const roundTripMin = travelMinutes(place.distanceKm) * 2;
    const totalMin = roundTripMin + 10; // one task, quick stop
    if (totalMin + buffer > windowNow.minutes) continue;
    const km = Math.round(place.distanceKm * 10) / 10;
    const title = lang === 'he' ? 'יש לך חלון פנוי' : 'A window just opened';
    const body = lang === 'he'
      ? `${windowNow.minutes} דק פנויות${nextEvent ? ` לפני ${nextEvent}` : ''} — ${place.name} ${fromWhere(km)}, רוצה לקפוץ ל"${task.title}"?`
      : `${windowNow.minutes} min free${nextEvent ? ` before ${nextEvent}` : ''} — ${place.name} is ${fromWhere(km)}. Want to stop for "${task.title}"?`;
    return {
      shouldNudge: true,
      windowMinutes: windowNow.minutes,
      nextEvent,
      title,
      body,
      taskId: task.id,
      placeName: place.name,
      distanceKm: km,
      errandType: match.keyword,
    };
  }

  // 2) Groceries on the shopping list.
  const openShopping = input.snapshot.shopping.filter((s) => !s.isBought);
  if (openShopping.length > 0) {
    const market = (await searchNearby(here, 'supermarket', 5000))[0]
      ?? (await searchNearby(here, 'shopping', 5000))[0];
    if (market) {
      const roundTripMin = travelMinutes(market.distanceKm) * 2;
      const inStoreMin = Math.max(10, Math.min(35, openShopping.length * 3));
      const totalMin = roundTripMin + inStoreMin;
      if (totalMin + buffer <= windowNow.minutes) {
        const km = Math.round(market.distanceKm * 10) / 10;
        const title = lang === 'he' ? 'יש לך חלון פנוי' : 'A window just opened';
        const body = lang === 'he'
          ? `${windowNow.minutes} דק פנויות${nextEvent ? ` לפני ${nextEvent}` : ''} — ${market.name} ${fromWhere(km)}, ${openShopping.length} פריטים מהרשימה. לקפוץ עכשיו?`
          : `${windowNow.minutes} min free${nextEvent ? ` before ${nextEvent}` : ''} — ${market.name} is ${fromWhere(km)}, ${openShopping.length} items on the list. Go now?`;
        return {
          shouldNudge: true,
          windowMinutes: windowNow.minutes,
          nextEvent,
          title,
          body,
          placeName: market.name,
          distanceKm: km,
          errandType: 'grocery',
        };
      }
    }
  }

  // Nothing specific — let the client use its plain "you have N min" fallback.
  return { shouldNudge: false, windowMinutes: windowNow.minutes, nextEvent, title: '', body: '' };
}

/**
 * "Deliveries up 28% versus last month" — spending trends, computed, so the
 * model never sums figures itself.
 */
export function answerSpendingTrends(
  args: Record<string, unknown>,
  input: VoiceTurnInput,
): string {
  const minPct =
    typeof args.minPercent === 'number' && args.minPercent > 0 ? args.minPercent : 15;
  const cur = input.snapshot.currency ? ` ${input.snapshot.currency}` : '';
  const amt = (n: number) => `${Math.round(n * 100) / 100}${cur}`;

  const thisMonth = monthOf(input.now, input.timezone);
  const lastMonth = monthOf(input.now, input.timezone, 1);

  const byCat = (month: string) => {
    const totals = new Map<string, number>();
    for (const r of paidRows(input.snapshot)) {
      if (r.kind !== 'expense') continue;
      if (!r.date.startsWith(month)) continue;
      const key = r.category ?? 'uncategorised';
      totals.set(key, (totals.get(key) ?? 0) + r.amount);
    }
    return totals;
  };

  const now = byCat(thisMonth);
  const prev = byCat(lastMonth);

  if (now.size === 0 && prev.size === 0) {
    return JSON.stringify({
      ok: true,
      findings: [],
      note: 'No spending recorded for either month yet. Say so plainly.',
    });
  }

  // Only categories where the climb is meaningful both in percent AND money:
  // a 50% jump from ₪10 to ₪15 is noise.
  const findings: Array<{
    category: string;
    thisMonth: number;
    lastMonth: number;
    delta: number;
    deltaPct: number;
  }> = [];

  const categories = new Set([...now.keys(), ...prev.keys()]);
  for (const cat of categories) {
    const nowAmt = now.get(cat) ?? 0;
    const prevAmt = prev.get(cat) ?? 0;
    const delta = nowAmt - prevAmt;
    if (prevAmt === 0) {
      // New category this month: worth mentioning once it crosses a floor.
      if (nowAmt >= 100) {
        findings.push({ category: cat, thisMonth: nowAmt, lastMonth: 0, delta, deltaPct: Infinity });
      }
      continue;
    }
    const deltaPct = (delta / prevAmt) * 100;
    if (deltaPct >= minPct && delta >= 50) {
      findings.push({ category: cat, thisMonth: nowAmt, lastMonth: prevAmt, delta, deltaPct });
    }
  }

  findings.sort((a, b) => b.delta - a.delta);

  // Also compute the biggest savings: categories where spending dropped — the
  // vision also wants the assistant to acknowledge wins, not only warn.
  const savings: typeof findings = [];
  for (const cat of categories) {
    const nowAmt = now.get(cat) ?? 0;
    const prevAmt = prev.get(cat) ?? 0;
    if (prevAmt === 0) continue;
    const delta = nowAmt - prevAmt;
    const deltaPct = (delta / prevAmt) * 100;
    if (deltaPct <= -minPct && -delta >= 50) {
      savings.push({ category: cat, thisMonth: nowAmt, lastMonth: prevAmt, delta, deltaPct });
    }
  }
  savings.sort((a, b) => a.delta - b.delta);

  return JSON.stringify({
    ok: true,
    thisMonth: { month: thisMonth, total: [...now.values()].reduce((s, v) => s + v, 0) },
    lastMonth: { month: lastMonth, total: [...prev.values()].reduce((s, v) => s + v, 0) },
    climbing: findings.slice(0, 3).map((f) => ({
      category: f.category,
      thisMonth: amt(f.thisMonth),
      lastMonth: f.lastMonth === 0 ? 'none' : amt(f.lastMonth),
      change: `${f.deltaPct === Infinity ? 'new' : `+${Math.round(f.deltaPct)}%`}`,
      extraSpend: amt(f.delta),
      recommendation:
        f.lastMonth > 0
          ? `Returning to the ${amt(f.lastMonth)} baseline saves roughly ${amt(f.delta)} per month.`
          : null,
    })),
    improving: savings.slice(0, 2).map((f) => ({
      category: f.category,
      thisMonth: amt(f.thisMonth),
      lastMonth: amt(f.lastMonth),
      change: `${Math.round(f.deltaPct)}%`,
      saved: amt(-f.delta),
    })),
    instruction:
      findings.length === 0 && savings.length === 0
        ? 'Nothing climbed meaningfully. Say spending looks steady and leave it at that.'
        : 'Pick the single most useful line. Name the category, say the change in plain speech ("deliveries, up by about a third"), and give the saving the recommendation points to. One sentence. Prefer present_budget to show the detail, do not read all numbers aloud.',
  });
}

/**
 * Project recurring debits forward: "₪850 of standing charges in the next 30
 * days". Finds expense descriptions that repeated across months, estimates the
 * next hit from the day-of-month pattern, and totals them.
 */
export function answerUpcomingDebits(
  args: Record<string, unknown>,
  input: VoiceTurnInput,
): string {
  const horizon =
    typeof args.horizonDays === 'number' && args.horizonDays > 0
      ? Math.min(90, Math.round(args.horizonDays))
      : 30;
  const cur = input.snapshot.currency ? ` ${input.snapshot.currency}` : '';
  const amt = (n: number) => `${Math.round(n * 100) / 100}${cur}`;

  const expenses = paidRows(input.snapshot)
    .filter((m) => m.kind === 'expense')
    .filter((m) => /^\d{4}-\d{2}-\d{2}$/.test(m.date));

  // Payments the user already planned, with their due date: exact, not a
  // projection. Never part of the projected total below.
  const horizonDay = today(input.timezone, input.now.getTime() + horizon * 24 * 60 * 60 * 1000);
  const plannedPayments = input.snapshot.money
    .filter((m) => m.status === 'planned' && m.kind === 'expense' && m.date <= horizonDay)
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((m) => ({
      description: m.description,
      amount: amt(m.amount),
      dueDate: m.date,
      note: 'planned, not paid yet',
    }));

  if (expenses.length === 0) {
    return JSON.stringify({
      ok: true,
      upcoming: [],
      ...(plannedPayments.length ? { plannedPayments } : {}),
      note: plannedPayments.length
        ? 'There is no repeating charge history, but these payments are planned (NOT paid yet). Name them with their due dates. For "how much is left" call budget_status.'
        : 'No expense history to project from. Say so briefly if the user asked.',
    });
  }

  // Group by normalized description (and category when present): "Spotify" and
  // "spotify" are the same subscription, but "Spotify" and "Netflix" are not.
  type Row = typeof expenses[number];
  const key = (r: Row) => `${(r.category ?? '').toLowerCase()}|${normalizeTitle(r.description)}`;
  const groups = new Map<string, Row[]>();
  for (const r of expenses) {
    const k = key(r);
    const existing = groups.get(k);
    if (existing) existing.push(r);
    else groups.set(k, [r]);
  }

  const nowMs = input.now.getTime();
  const horizonMs = nowMs + horizon * 24 * 60 * 60 * 1000;

  const upcoming: Array<{
    description: string;
    amount: number;
    expectedDate: string;
    seenMonths: number;
    category: string | null;
  }> = [];

  for (const rows of groups.values()) {
    if (rows.length < 2) continue;

    // Distinct months seen — a monthly charge appears in distinct months, a
    // single-month flurry does not.
    const months = new Set(rows.map((r) => r.date.slice(0, 7)));
    if (months.size < 2) continue;

    // Average amount, rounded to the nearest shekel: a subscription varies a
    // little from month to month (currency rounding), but not wildly.
    const avg = rows.reduce((s, r) => s + r.amount, 0) / rows.length;

    // Typical day of month — use the latest sample as the forecast anchor.
    const latest = rows.reduce((a, b) => (a.date > b.date ? a : b));
    const [, , dayStr] = latest.date.split('-');
    const day = Number(dayStr);

    // Project the next due date: this month's same day if still ahead, else
    // next month's same day. Repeat until we leave the horizon.
    const [nowY, nowM, nowD] = (today(input.timezone, nowMs)).split('-').map(Number);
    let y = nowY!;
    let m = nowM!;
    // If the day has already passed this month, start from next month.
    if (day < nowD!) {
      m += 1;
      if (m > 12) {
        m = 1;
        y += 1;
      }
    }
    const expectedDate = `${y}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const expectedMs = new Date(`${expectedDate}T12:00:00Z`).getTime();
    if (expectedMs > horizonMs) continue;

    upcoming.push({
      description: latest.description,
      amount: Math.round(avg * 100) / 100,
      expectedDate,
      seenMonths: months.size,
      category: latest.category ?? null,
    });
  }

  upcoming.sort((a, b) => a.expectedDate.localeCompare(b.expectedDate));

  const total = upcoming.reduce((s, u) => s + u.amount, 0);

  return JSON.stringify({
    ok: true,
    horizonDays: horizon,
    upcoming: upcoming.map((u) => ({ ...u, amount: amt(u.amount) })),
    totalExpected: amt(total),
    ...(plannedPayments.length
      ? {
          plannedPayments,
          plannedNote:
            'plannedPayments are payments the user planned (NOT paid yet, not in totalExpected). Name them with their due dates; for "how much is left" call budget_status.',
        }
      : {}),
    note:
      upcoming.length === 0
        ? 'No recurring charges detected in the horizon. Say so plainly.'
        : `Over the next ${horizon} days, roughly ${amt(total)} of standing charges are expected. Say the total and name the biggest one or two. Do not read every entry — use present_summary or present_cards if more detail is useful.`,
  });
}

/**
 * Fetch weather from Open-Meteo. No API key, no account, free for the volumes
 * this app will ever see. The result is deliberately small: current reading
 * plus a next-24h precipitation picture, so the model can decide whether an
 * outdoor plan needs moving without wading through a full forecast.
 */
export async function answerCheckWeather(
  args: Record<string, unknown>,
  input: VoiceTurnInput,
): Promise<string> {
  const target = await resolveWeatherTarget(args, input);
  if ('refusal' in target) return target.refusal;
  const { point, placeLabel, date, hour, dayDiff, targeted } = target;
  const { latitude, longitude } = point;
  const futureDay = dayDiff > 0;

  const days = Math.max(
    1,
    Math.min(7, typeof args.days === 'number' && args.days > 0 ? Math.round(args.days) : 2),
  );

  const hourlyVars = 'temperature_2m,precipitation_probability,weather_code';
  const dailyVars =
    'weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max';
  // A day that is not today is asked for by date: Open-Meteo returns exactly
  // that day's 24 hours and its daily summary, and no "current" reading — the
  // weather right now has nothing to say about next Tuesday.
  const url = futureDay
    ? `https://api.open-meteo.com/v1/forecast?latitude=${latitude.toFixed(4)}&longitude=${longitude.toFixed(4)}` +
      `&hourly=${hourlyVars}&daily=${dailyVars}&start_date=${date}&end_date=${date}&timezone=auto`
    : `https://api.open-meteo.com/v1/forecast?latitude=${latitude.toFixed(4)}&longitude=${longitude.toFixed(4)}` +
      `&current=temperature_2m,precipitation,weather_code,wind_speed_10m` +
      `&hourly=${hourlyVars}` +
      `&daily=${dailyVars}` +
      `&forecast_days=${days}&timezone=auto`;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);

    if (!res.ok) {
      return JSON.stringify({
        ok: false,
        error: 'Weather lookup failed. Carry on without it; do not invent conditions.',
      });
    }

    const data = (await res.json()) as {
      current?: { temperature_2m: number; precipitation: number; weather_code: number; wind_speed_10m: number };
      hourly?: {
        time: string[];
        temperature_2m: number[];
        precipitation_probability: number[];
        weather_code: number[];
      };
      daily?: {
        time: string[];
        weather_code: number[];
        temperature_2m_max: number[];
        temperature_2m_min: number[];
        precipitation_sum: number[];
        precipitation_probability_max: number[];
      };
    };

    const dailyOut = (data.daily?.time ?? []).map((d, i) => ({
      date: d,
      high: Math.round(data.daily!.temperature_2m_max[i] ?? 0),
      low: Math.round(data.daily!.temperature_2m_min[i] ?? 0),
      rainPct: data.daily!.precipitation_probability_max[i] ?? 0,
      summary: weatherCodeLabel(data.daily!.weather_code[i] ?? 0),
    }));

    // The hours around the one the user cares about, on the day asked about:
    // two before to three after, which covers getting there and being there.
    const aroundHour =
      hour === null || !data.hourly
        ? []
        : data.hourly.time
            .map((t, i) => ({
              t,
              tempC: data.hourly!.temperature_2m[i],
              pop: data.hourly!.precipitation_probability[i] ?? 0,
              code: data.hourly!.weather_code[i] ?? 0,
            }))
            .filter((h) => {
              if (!h.t.startsWith(date)) return false;
              const hh = Number(h.t.slice(11, 13));
              return hh >= hour - 2 && hh <= hour + 3;
            })
            .map((h) => ({
              hour: h.t.slice(11, 16),
              tempC: Math.round(h.tempC ?? 0),
              rainPct: h.pop,
              summary: weatherCodeLabel(h.code),
            }));

    const dayLabel = describeWeatherDay(date, dayDiff);
    const where = placeLabel ? ` in ${placeLabel}` : '';
    const presentHint = `Use present_weather for the forecast rendering${
      placeLabel ? ` (location "${placeLabel}")` : ''
    }${futureDay ? ` with ONE days entry for that day only` : ''}. Say conditions naturally ("hot and clear until the evening, then a chance of rain"), not with raw numbers.`;

    if (futureDay) {
      if (dailyOut.length === 0) {
        return JSON.stringify({
          ok: false,
          error: `No forecast came back for ${dayLabel}${where}. Do not invent conditions.`,
          instruction: `Say plainly that you could not get the forecast for ${dayLabel}${where}; offer to try again.`,
        });
      }
      return JSON.stringify({
        ok: true,
        date,
        dayLabel,
        ...(placeLabel ? { place: placeLabel } : {}),
        ...(hour !== null ? { atHour: `${String(hour).padStart(2, '0')}:00`, aroundHour } : {}),
        days: dailyOut,
        instruction:
          `This is the forecast for ${dayLabel}${where} — NOT for right now and NOT for the next few hours. ` +
          `Talk about that day${hour !== null ? `, and about around ${String(hour).padStart(2, '0')}:00 when it matters` : ''}; ` +
          `never say "in the next few hours", "right now" or "today". ` +
          `If something outdoors is planned for that day and the rain chance is high, offer to move it or suggest preparing. ` +
          presentHint,
      });
    }

    // Peek the next 12 hours' precipitation probability — if any slot is high,
    // the model should know when to warn the user.
    const nowMs = input.now.getTime();
    const next12 = (data.hourly?.time ?? [])
      .map((t, i) => ({
        hour: t,
        ms: new Date(t).getTime(),
        tempC: data.hourly!.temperature_2m[i],
        pop: data.hourly!.precipitation_probability[i] ?? 0,
        code: data.hourly!.weather_code[i] ?? 0,
      }))
      .filter((h) => h.ms >= nowMs && h.ms <= nowMs + 12 * 60 * 60 * 1000);

    const peakPop = next12.reduce((max, h) => (h.pop > max.pop ? h : max), { pop: -1 } as typeof next12[number]);
    const willRain = peakPop && peakPop.pop >= 50;

    return JSON.stringify({
      ok: true,
      now: data.current
        ? {
            tempC: Math.round(data.current.temperature_2m),
            precipitation: data.current.precipitation,
            windKmh: Math.round(data.current.wind_speed_10m),
            code: data.current.weather_code,
            summary: weatherCodeLabel(data.current.weather_code),
          }
        : null,
      next12h: next12.slice(0, 6).map((h) => ({
        hour: h.hour.slice(11, 16),
        tempC: Math.round(h.tempC ?? 0),
        rainPct: h.pop,
        summary: weatherCodeLabel(h.code),
      })),
      ...(placeLabel && targeted ? { place: placeLabel } : {}),
      ...(hour !== null ? { atHour: `${String(hour).padStart(2, '0')}:00`, aroundHour } : {}),
      days: dailyOut,
      ...(willRain
        ? {
            rainWindow: {
              startsAtHour: peakPop.hour.slice(11, 16),
              peakRainPct: peakPop.pop,
              instruction:
                'Rain is likely in the next few hours. If an outdoor errand is on the schedule, offer to move it earlier.',
            },
          }
        : {}),
      instruction: targeted
        ? `This is today's weather${where}. ${presentHint}`
        : 'Use present_weather for the forecast rendering. Say conditions naturally ("hot and clear until the evening, then a chance of rain"), not with raw numbers.',
    });
  } catch (err) {
    logger.warn({ err: String(err) }, 'open-meteo lookup failed');
    return JSON.stringify({
      ok: false,
      error: 'Weather lookup failed. Carry on without it.',
    });
  }
}

/** How far ahead a day's forecast is offered. Open-Meteo goes to 16; the last days are guesses. */
const WEATHER_MAX_AHEAD_DAYS = 14;

/** Whole days from one YYYY-MM-DD to another (negative when `to` is earlier). */
function daysBetweenDates(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** "Tuesday 2026-12-01", with "tomorrow, " in front when it is. */
function describeWeatherDay(date: string, dayDiff: number): string {
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long' }).format(
    new Date(`${date}T12:00:00Z`),
  );
  if (dayDiff === 0) return `today (${weekday} ${date})`;
  if (dayDiff === 1) return `tomorrow (${weekday} ${date})`;
  return `${weekday} ${date}`;
}

/** The local hour (0-23) an ISO timestamp falls in, or null. */
function localHourOf(iso: string, timezone: string): number | null {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const h = Number(
    new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', hourCycle: 'h23' }).format(d),
  );
  return Number.isFinite(h) ? h : null;
}

interface WeatherTarget {
  point: Point;
  placeLabel: string | null;
  /** The day asked about, YYYY-MM-DD. */
  date: string;
  hour: number | null;
  /** 0 for today. Never negative or past the horizon. */
  dayDiff: number;
  /** The user named a day, place, hour or event — as opposed to "the weather". */
  targeted: boolean;
}

/**
 * Where and when a weather question is about. Event beats place beats the
 * phone's GPS; an event's day beats the date argument beats today.
 */
async function resolveWeatherTarget(
  args: Record<string, unknown>,
  input: VoiceTurnInput,
): Promise<WeatherTarget | { refusal: string }> {
  const zone = input.timezone;
  const todayStr = today(zone, input.now.getTime());
  const fail = (error: string, instruction?: string) => ({
    refusal: JSON.stringify({ ok: false, error, ...(instruction ? { instruction } : {}) }),
  });

  const eventId = typeof args.eventId === 'string' ? args.eventId.trim() : '';
  const placeArg = typeof args.place === 'string' ? args.place.trim() : '';
  const dateArg = typeof args.date === 'string' ? args.date.trim() : '';
  const hourArg =
    typeof args.hour === 'number' && Number.isInteger(args.hour) && args.hour >= 0 && args.hour <= 23
      ? args.hour
      : null;

  const event = eventId ? input.snapshot.events.find((e) => e.id === eventId) : undefined;
  if (eventId && !event) {
    return fail(
      `No agenda event has the id "${eventId}".`,
      'Call check_weather again with the date and the place the user named instead of an eventId.',
    );
  }

  let date: string = todayStr;
  let hour: number | null = hourArg;
  const eventDay = event ? dayOf(event.startsAt, zone) : null;
  if (event && eventDay) {
    date = eventDay;
    hour = localHourOf(event.startsAt, zone) ?? hourArg;
  } else if (dateArg) {
    const parsed = new Date(`${dateArg}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateArg) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== dateArg) {
      return fail(`"${dateArg}" is not a valid date.`, 'Call again with the date as YYYY-MM-DD.');
    }
    date = dateArg;
  }

  const dayDiff = daysBetweenDates(todayStr, date);
  if (dayDiff < 0) {
    return fail(
      `${date} is in the past.`,
      'Say that day has already passed; if they meant a coming day, ask which.',
    );
  }

  // Where. The event's own place first — saved coordinates, never a second
  // geocode when the phone already resolved it — then a place the user named,
  // then wherever the phone is.
  let point: Point | null = null;
  let placeLabel: string | null = null;
  if (event) {
    const text = event.location?.trim() ?? '';
    point = eventPoint(event) ?? (text ? await geocode(text) : null);
    if (point) placeLabel = text || event.title;
    else if (text && !placeArg) {
      return fail(
        `The map could not find "${text}", the place of "${event.title}".`,
        'Say you could not place that event on the map and ask where it is; then call check_weather again with place.',
      );
    }
  }
  if (!point && placeArg) {
    if (latinPlaceInHebrew(placeArg, input)) return { refusal: hebrewPlaceRefusal(placeArg) };
    point = await geocode(placeArg);
    if (!point) {
      return fail(
        `The map could not find "${placeArg}".`,
        'Say you could not find that place and ask the user to say it again; give no weather for it.',
      );
    }
    placeLabel = placeArg;
  }
  if (!point && input.location) {
    point = { latitude: input.location.latitude, longitude: input.location.longitude };
    placeLabel = input.location.city?.trim() || null;
  }
  if (!point) {
    return fail('No location yet. Ask the user to enable location services, or ask for the city.');
  }

  if (dayDiff > WEATHER_MAX_AHEAD_DAYS) {
    const where = placeLabel ? ` in ${placeLabel}` : '';
    return fail(
      `${date} is ${dayDiff} days away — beyond the ${WEATHER_MAX_AHEAD_DAYS}-day forecast.`,
      `Say plainly that the forecast for ${describeWeatherDay(date, dayDiff)}${where} is not available that far ahead, ` +
        'and offer to check again closer to the day. Give no weather for it; do not guess from the season.',
    );
  }

  return {
    point,
    placeLabel,
    date,
    hour,
    dayDiff,
    targeted: Boolean(event || placeArg || dateArg || hourArg !== null),
  };
}

/**
 * Map an Open-Meteo WMO code to one of the eight visual icons present_weather
 * already uses. Not a full weather report — the point is a label the model can
 * echo in plain speech.
 */
function weatherCodeLabel(code: number): string {
  if (code === 0) return 'sun';
  if (code <= 2) return 'partly_cloudy';
  if (code === 3) return 'cloud';
  if (code >= 45 && code <= 48) return 'fog';
  if (code >= 51 && code <= 67) return 'rain';
  if (code >= 71 && code <= 77) return 'snow';
  if (code >= 80 && code <= 82) return 'rain';
  if (code >= 85 && code <= 86) return 'snow';
  if (code >= 95) return 'storm';
  return 'cloud';
}

/**
 * Day fell apart — redistribute what did not get done.
 *
 * Finds overdue tasks (dueAt in the past, isDone false) and tasks dated for
 * today that are still open as the day runs out. For each, searches the next
 * few days' free windows and proposes a specific new slot. The model turns
 * the plan into one short pitch; a yes from the user becomes update_task calls.
 */
export async function answerReplanRemainder(
  args: Record<string, unknown>,
  input: VoiceTurnInput,
): Promise<string> {
  const lookAhead = Math.max(
    1,
    Math.min(
      7,
      typeof args.lookAheadDays === 'number' && args.lookAheadDays > 0
        ? Math.round(args.lookAheadDays)
        : 3,
    ),
  );

  const nowMs = input.now.getTime();
  const zone = input.timezone;
  const todayStr = today(zone, nowMs);

  const stranded = input.snapshot.tasks.filter((t) => {
    if (t.isDone) return false;
    if (!t.dueAt) return false;
    const due = new Date(t.dueAt).getTime();
    if (!Number.isFinite(due)) return false;
    // Overdue, OR due today and the day is more than 60% through.
    if (due < nowMs) return true;
    const dueDay = dayOf(t.dueAt, zone);
    if (dueDay === todayStr) {
      const [hStr, mStr] = (new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hour12: false }).format(input.now)).split(':');
      const minutesSinceMidnight = Number(hStr) * 60 + Number(mStr);
      return minutesSinceMidnight >= 18 * 60;
    }
    return false;
  });

  if (stranded.length === 0) {
    return JSON.stringify({
      ok: true,
      stranded: [],
      note: 'Nothing is actually stranded. Say the day is on track; do not invent moves.',
    });
  }

  const events: AvailabilityEvent[] = input.snapshot.events.map((e) => ({
    title: e.title,
    startsAt: e.startsAt,
    endsAt: e.endsAt ?? null,
    location: e.location ?? null,
  }));

  // Start the search from tomorrow — today is where they slipped.
  const tomorrowMs = nowMs + 24 * 60 * 60 * 1000;
  const fromDate = today(zone, tomorrowMs);

  const { days } = await findTime({
    fromDate,
    events,
    timeZone: zone,
    now: nowMs,
    prefs: input.profile
      ? {
          sleepStartHour: input.profile.sleepStartHour,
          sleepEndHour: input.profile.sleepEndHour,
          bufferMinutes: input.profile.bufferMinutes,
        }
      : undefined,
    wantDays: lookAhead,
    searchDays: lookAhead,
  });

  // Flatten the first few windows across the forecasted days — each task
  // claims one, 30-minute minimum, in order.
  const windows = days.flatMap((d) =>
    d.windows.filter((w) => w.minutes >= 30).map((w) => ({ date: d.date, ...w })),
  );

  if (windows.length === 0) {
    return JSON.stringify({
      ok: true,
      stranded: stranded.map((t) => ({ id: t.id, title: t.title })),
      proposals: [],
      note:
        'There are no 30-minute windows across the next few days. Say the next days are packed and ask the user how they want to triage.',
    });
  }

  const proposals = stranded.slice(0, 5).map((task, i) => {
    const w = windows[i % windows.length]!;
    return {
      taskId: task.id,
      title: task.title,
      newDueAt: w.startsAt,
      day: w.date,
      windowMinutes: w.minutes,
      reasonTail: w.nextTitle ? `before ${w.nextTitle}` : null,
    };
  });

  return JSON.stringify({
    ok: true,
    strandedCount: stranded.length,
    proposals,
    instruction:
      'Make ONE short pitch summarising the plan: "I can move X to tomorrow at 10, Y to Wednesday morning — want me to?" Do not list every move at length. On yes, call update_task per proposal with the newDueAt. Use present_summary if a visual confirmation is useful.',
  });
}

/**
 * Warn before overrun, not after. For each category budget, projects spending
 * forward from the current pace through the end of the month and flags the ones
 * likely to overshoot.
 */
export function answerBudgetAlert(
  _args: Record<string, unknown>,
  input: VoiceTurnInput,
  actions: VoiceAction[],
): string {
  const cur = input.snapshot.currency ? ` ${input.snapshot.currency}` : '';
  const amt = (n: number) => `${Math.round(n * 100) / 100}${cur}`;

  const budgets = input.snapshot.budgets ?? {};
  if (Object.keys(budgets).length === 0) {
    return JSON.stringify({
      ok: true,
      findings: [],
      note:
        'No budgets have been set. If the user asked, suggest briefly that setting a budget per category unlocks pacing warnings — do not nag.',
    });
  }

  // Determine how far into the month we are, in the user's zone.
  const todayStr = today(input.timezone, input.now.getTime());
  const [, , dStr] = todayStr.split('-');
  const dayOfMonth = Number(dStr);

  // Days in the current month, in the user's zone. Build YYYY-MM-DD for day 28,
  // then step forward until the month flips.
  const [yStr, mStr] = todayStr.split('-');
  const year = Number(yStr);
  const month = Number(mStr);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate(); // last day
  const daysLeft = Math.max(1, daysInMonth - dayOfMonth);
  const monthProgress = dayOfMonth / daysInMonth;

  const thisMonth = `${yStr}-${mStr}`;
  const spentByCat = new Map<string, number>();
  for (const r of paidRows(input.snapshot)) {
    if (r.kind !== 'expense') continue;
    if (!r.date.startsWith(thisMonth)) continue;
    const key = r.category ?? 'uncategorised';
    spentByCat.set(key, (spentByCat.get(key) ?? 0) + r.amount);
  }

  const findings: Array<{
    category: string;
    limit: number;
    spent: number;
    pct: number;
    projected: number;
    overshoot: number;
    daysLeft: number;
    severity: 'overrun' | 'risk' | 'ok';
  }> = [];

  for (const [cat, limit] of Object.entries(budgets)) {
    if (!(limit > 0)) continue;
    const spent = spentByCat.get(cat) ?? 0;
    const pct = spent / limit;
    // Pace projection: if we're a third into the month and already at a third,
    // we're on track. If we're a third in and at 60%, we project to 180% —
    // overshoot by 80%.
    const projected = monthProgress > 0 ? spent / monthProgress : spent;
    const overshoot = Math.max(0, projected - limit);

    let severity: 'overrun' | 'risk' | 'ok' = 'ok';
    if (spent >= limit) severity = 'overrun';
    else if (overshoot > 0 && projected > limit * 1.1) severity = 'risk';
    else if (pct >= 0.9) severity = 'risk';

    if (severity === 'ok') continue;
    findings.push({ category: cat, limit, spent, pct: pct * 100, projected, overshoot, daysLeft, severity });
  }

  // Overrun first, then biggest projected overshoot.
  findings.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === 'overrun' ? -1 : 1;
    return b.overshoot - a.overshoot;
  });

  // Auto-render a budget card for every category with a limit, so the user
  // sees the live state even when nothing is at risk. The model only speaks.
  if (Object.keys(budgets).length > 0) {
    const categoriesCard = Object.entries(budgets)
      .filter(([, limit]) => Number(limit) > 0)
      .map(([cat, limit]) => {
        const spent = spentByCat.get(cat) ?? 0;
        // Plain numbers: the card (parseBudget in the app) draws the gauge
        // from `spent` and `limit` and drops any row where they are not
        // numbers. Formatted strings here meant the card never appeared.
        return {
          name: cat,
          spent: Math.round(spent * 100) / 100,
          limit: Number(limit),
          pct: Math.round((spent / Number(limit)) * 100),
        };
      });
    actions.push({
      tool: 'present_budget',
      arguments: {
        title: input.language === 'he' ? 'תקציב' : 'Budget',
        monthProgressPct: Math.round(monthProgress * 100),
        daysLeft,
        categories: categoriesCard,
      },
    });
  }

  return JSON.stringify({
    ok: true,
    monthProgress: Math.round(monthProgress * 100),
    daysLeft,
    findings: findings.slice(0, 3).map((f) => ({
      category: f.category,
      budget: amt(f.limit),
      spent: amt(f.spent),
      pct: Math.round(f.pct),
      projected: amt(Math.round(f.projected)),
      overshootBy: f.overshoot > 0 ? amt(Math.round(f.overshoot)) : null,
      daysLeft: f.daysLeft,
      severity: f.severity,
      recommendation:
        f.severity === 'overrun'
          ? `Already over the ${amt(f.limit)} budget. Reset, reallocate from another category, or accept it — say which once.`
          : `On pace to overshoot by about ${amt(Math.round(f.overshoot))}. ${amt(Math.round((f.limit - f.spent) / Math.max(1, f.daysLeft)))} per day keeps it in budget.`,
    })),
    instruction:
      findings.length === 0
        ? 'All budgets are on track. Say so briefly and leave it at that. The budget card is ALREADY on screen; do NOT call present_budget.'
        : 'The budget card is ALREADY on screen (do NOT call present_budget again). Lead aloud with the single worst category. Say the number plainly ("food is 78 percent through with 11 days left — on pace to overshoot by about 240"), then give one concrete option.',
  });
}

/**
 * "I want to save 30,000 by October" → a tracked savings goal, with pace and
 * realism baked in from the current money snapshot.
 *
 * The device has no first-class goal entity today, so the handler also
 * pushes a create_task so the goal is at least visible in the list. The
 * present_summary card carries the pace numbers the user needs to decide
 * whether the target is realistic.
 */
export function answerCreateSavingsGoal(
  args: Record<string, unknown>,
  input: VoiceTurnInput,
  actions: VoiceAction[],
): string {
  const title = String(args.title ?? '').trim();
  const targetAmount = Number(args.targetAmount);
  const deadline = String(args.deadline ?? '').trim();
  const currentSaved = Number(args.currentSaved ?? 0) || 0;

  if (!title || !(targetAmount > 0) || !/^\d{4}-\d{2}-\d{2}$/.test(deadline)) {
    return JSON.stringify({
      ok: false,
      error: 'Need a title, a positive targetAmount, and a YYYY-MM-DD deadline.',
    });
  }

  const zone = input.timezone;
  const nowMs = input.now.getTime();
  const [y, m, d] = deadline.split('-').map(Number);
  const deadlineMs = Date.UTC(y!, m! - 1, d!);
  const daysLeft = Math.max(1, Math.round((deadlineMs - nowMs) / (24 * 60 * 60 * 1000)));
  const monthsLeft = Math.max(1, daysLeft / 30);
  const remaining = Math.max(0, targetAmount - currentSaved);
  const perMonth = remaining / monthsLeft;

  // Approximate current monthly net from the past ~60 days of money entries,
  // so the realism check isn't blind. A positive number is money coming in on
  // net; a negative one is net spend. Entries dated after now are left out: a
  // salary typed in ahead of payday is not money the user has had yet.
  const sinceMs = nowMs - 60 * 24 * 60 * 60 * 1000;
  const recent = paidRows(input.snapshot).filter((r) => {
    const at = Date.parse(r.date);
    return at >= sinceMs && at <= nowMs;
  });
  const inc = recent.filter((r) => r.kind === 'income').reduce((s, r) => s + r.amount, 0);
  const out = recent.filter((r) => r.kind === 'expense').reduce((s, r) => s + r.amount, 0);
  const netPerMonth = (inc - out) / 2;

  // The same net already pays for any other savings goal still open. Those
  // goals live as tasks whose notes this function wrote ("Needed per month:"),
  // so their monthly amounts are read back from there; judging a second goal
  // against the whole net would call both realistic when together they are not.
  const committedElsewhere = input.snapshot.tasks
    .filter((t) => !t.isDone && typeof t.notes === 'string' && t.notes.startsWith('Savings goal.'))
    .reduce((sum, t) => {
      const m = /Needed per month:\s*(-?\d+(?:\.\d+)?)/.exec(t.notes!);
      const n = m ? Number(m[1]) : 0;
      return Number.isFinite(n) && n > 0 ? sum + n : sum;
    }, 0);
  const freeNet = netPerMonth - committedElsewhere;
  const realistic = freeNet >= perMonth;

  const cur = input.snapshot.currency ? ` ${input.snapshot.currency}` : '';
  const amt = (n: number) => `${Math.round(n * 100) / 100}${cur}`;
  const he = input.language === 'he';

  // Spawn the goal as a task so the device at least shows it on the list;
  // notes carry the metadata until a first-class goal entity exists. The
  // notes stay in English: the "Needed per month:" line is read back above.
  // 09:00 on the deadline in the user's own zone — a fixed +02:00 put an
  // April deadline at 10:00, since Israel is on +03:00 by then.
  const deadlineIso = toZonedIso(fromLocal(y!, m!, d!, 9, 0, zone), zone);
  actions.push({
    tool: 'create_task',
    arguments: {
      title: `${title} — יעד חיסכון`,
      dueAt: deadlineIso,
      notes:
        `Savings goal.\nTarget: ${amt(targetAmount)}\nAlready saved: ${amt(currentSaved)}\n` +
        `Deadline: ${deadline} (${daysLeft} days)\nNeeded per month: ${amt(perMonth)}\nRecent net/month: ${amt(netPerMonth)}`,
    },
  });

  // And a summary card so the pace is on screen the moment this returns. The
  // net is the user's whole monthly net, not this goal's — the highlight says
  // so, since "Recent net" next to the goal's numbers read like the goal's.
  const otherGoals =
    committedElsewhere > 0
      ? he
        ? ` (אחרי ${amt(committedElsewhere)} ליעדים אחרים)`
        : ` (after ${amt(committedElsewhere)} for other goals)`
      : '';
  const paceLine = he
    ? realistic
      ? `הנטו שלך בחודשים האחרונים: ${amt(netPerMonth)} לחודש${otherGoals} — בקצב`
      : `הנטו שלך בחודשים האחרונים: ${amt(netPerMonth)} לחודש${otherGoals} — חסרים ${amt(perMonth - freeNet)} לחודש`
    : realistic
      ? `Your overall net, recent months: ${amt(netPerMonth)}/mo${otherGoals} — on pace`
      : `Your overall net, recent months: ${amt(netPerMonth)}/mo${otherGoals} — short by ${amt(perMonth - freeNet)}/mo`;
  actions.push({
    tool: 'present_summary',
    arguments: {
      title: title,
      stats: [
        { label: he ? 'יעד' : 'Target', value: amt(targetAmount) },
        { label: he ? 'נחסך' : 'Saved', value: amt(currentSaved) },
        { label: he ? 'נותר' : 'Remaining', value: amt(remaining) },
        { label: he ? 'נדרש בחודש' : 'Per month', value: amt(perMonth) },
      ],
      highlights: [he ? `עוד ${daysLeft} ימים` : `${daysLeft} days to go`, paceLine],
    },
  });

  return JSON.stringify({
    ok: true,
    goal: {
      title,
      targetAmount,
      currentSaved,
      remaining,
      deadline,
      daysLeft,
      perMonth,
      recentNetPerMonth: netPerMonth,
      committedToOtherGoalsPerMonth: committedElsewhere,
      realistic,
    },
    instruction: realistic
      ? 'The goal, the pace and a tracking task are ALREADY on screen (do NOT call create_task or present_summary again). Confirm in one sentence what you set up and that the recent net can carry it.'
      : 'The goal, the pace and a tracking task are ALREADY on screen (do NOT call create_task or present_summary again). Say the plan is tight — the recent net is below the monthly pace — and offer one concrete option: cut a specific category, extend the deadline, or lower the target.',
  });
}

/**
 * Weekly recap: what shifted this week, in numbers the model can quote without
 * doing arithmetic. Zone-aware week bounds — Sunday is day 0 (Israel/US).
 */
export function answerWeeklySummary(
  args: Record<string, unknown>,
  input: VoiceTurnInput,
  actions: VoiceAction[],
): string {
  const cur = input.snapshot.currency ? ` ${input.snapshot.currency}` : '';
  const amt = (n: number) => `${Math.round(n * 100) / 100}${cur}`;
  const weeksBack = Math.max(
    0,
    Math.min(4, typeof args.weeksBack === 'number' ? Math.round(args.weeksBack) : 0),
  );

  // Find the Sunday that opens the week we care about, in the user's zone.
  const zone = input.timezone;
  const nowMs = input.now.getTime();
  const todayStr = today(zone, nowMs);
  const [y, m, d] = todayStr.split('-').map(Number);
  const todayDate = new Date(Date.UTC(y!, m! - 1, d!));
  const dow = todayDate.getUTCDay(); // 0 = Sunday
  const sundayMs = todayDate.getTime() - dow * 24 * 60 * 60 * 1000 - weeksBack * 7 * 24 * 60 * 60 * 1000;
  const sunday = new Date(sundayMs);
  const saturday = new Date(sundayMs + 6 * 24 * 60 * 60 * 1000);

  const isoDate = (date: Date) =>
    `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
  const weekStart = isoDate(sunday);
  const weekEnd = isoDate(saturday);

  // Money in and out this week.
  const weekMoney = paidRows(input.snapshot).filter((r) => r.date >= weekStart && r.date <= weekEnd);
  const income = weekMoney.filter((r) => r.kind === 'income').reduce((s, r) => s + r.amount, 0);
  const spent = weekMoney.filter((r) => r.kind === 'expense').reduce((s, r) => s + r.amount, 0);

  const byCat = new Map<string, number>();
  for (const r of weekMoney) {
    if (r.kind !== 'expense') continue;
    const key = r.category ?? 'uncategorised';
    byCat.set(key, (byCat.get(key) ?? 0) + r.amount);
  }
  const biggestCat = [...byCat.entries()].sort((a, b) => b[1] - a[1])[0] ?? null;

  // Tasks finished this week (dueAt within the window AND isDone).
  // The snapshot's isDone only tells us current state, not when it finished,
  // so this is an approximation: a done task whose due date is this week.
  const tasksDoneThisWeek = input.snapshot.tasks.filter(
    (t) => t.isDone && t.dueAt && dayOf(t.dueAt, zone)! >= weekStart && dayOf(t.dueAt, zone)! <= weekEnd,
  );
  const tasksOpenThisWeek = input.snapshot.tasks.filter(
    (t) => !t.isDone && t.dueAt && dayOf(t.dueAt, zone)! >= weekStart && dayOf(t.dueAt, zone)! <= weekEnd,
  );

  // Which days were packed: count events per day.
  const eventsPerDay = new Map<string, number>();
  for (const e of input.snapshot.events) {
    const day = dayOf(e.startsAt, zone);
    if (!day || day < weekStart || day > weekEnd) continue;
    eventsPerDay.set(day, (eventsPerDay.get(day) ?? 0) + 1);
  }
  const packedDays = [...eventsPerDay.entries()]
    .filter(([, n]) => n >= 4)
    .map(([date]) => date);

  // Upcoming week preview — next 7 days of events.
  const upcoming = input.snapshot.events
    .filter((e) => {
      const t = new Date(e.startsAt).getTime();
      return t >= nowMs && t <= nowMs + 7 * 24 * 60 * 60 * 1000;
    })
    .slice(0, 5)
    .map((e) => ({
      title: e.title,
      when: localWhen(e.startsAt, zone, nowMs),
      startsAt: e.startsAt,
      location: e.location ?? null,
    }));

  // Auto-push the weekly summary card so the device always has numbers to
  // render — this used to depend on the model remembering a second call,
  // which it sometimes dropped.
  // The card is read on screen, so it is in the conversation's language.
  const W = cardWords(input.language);
  const cm = (n: number) => cardMoney(n, input.snapshot.currency, input.language);
  const weeklyStats = [
    { label: W.done, value: String(tasksDoneThisWeek.length) },
    { label: W.open, value: String(tasksOpenThisWeek.length) },
    { label: W.spent, value: cm(spent) },
    ...(income > 0
      ? [
          { label: W.earned, value: cm(income) },
          { label: W.balance, value: cm(income - spent) },
        ]
      : []),
  ];
  const weeklyHighlights: string[] = [];
  if (tasksDoneThisWeek.length > 0) weeklyHighlights.push(W.finishedWeek(tasksDoneThisWeek.length));
  if (biggestCat) weeklyHighlights.push(W.biggest(biggestCat[0], cm(biggestCat[1])));
  if (packedDays.length > 0) weeklyHighlights.push(W.packed(packedDays.map((d) => W.day(d, zone)).join(', ')));
  if (upcoming[0]) weeklyHighlights.push(W.next(upcoming[0].title));
  actions.push({
    tool: 'present_summary',
    arguments: {
      title: W.thisWeek,
      stats: weeklyStats,
      highlights: weeklyHighlights,
    },
  });

  return JSON.stringify({
    ok: true,
    weekStart,
    weekEnd,
    money: {
      income: amt(income),
      spent: amt(spent),
      balance: amt(income - spent),
      biggestCategory: biggestCat
        ? { name: biggestCat[0], amount: amt(biggestCat[1]) }
        : null,
    },
    tasks: {
      finished: tasksDoneThisWeek.length,
      stillOpen: tasksOpenThisWeek.length,
    },
    packedDays,
    upcoming,
    instruction:
      'The weekly summary card is ALREADY on screen (do NOT call present_summary again). ' +
      'Hand the user a short recap aloud: one line of what happened, one line of what is ahead. ' +
      'Celebrate wins ("you knocked out 12 tasks this week"), name the biggest spend, name tomorrow or Monday if it stands out.',
  });
}

/**
 * "Three workouts this week" → three concrete, non-adjacent calendar slots,
 * and the calendar events to put them there.
 *
 * The old shape asked the model to pitch a proposal, wait for yes, then issue
 * create_event calls on the next turn — and that second turn routinely never
 * fired. The model would re-propose different times or just talk, and the
 * device never got a single event. Now the slots become real events
 * immediately: each one is pushed to the shared `actions` list the device
 * will apply, with the user's chosen reminder lead baked in. The tool-result
 * tells the model there is nothing left to execute — only to confirm aloud
 * what landed.
 */
export async function answerPlanRecurringGoal(
  args: Record<string, unknown>,
  input: VoiceTurnInput,
  actions: VoiceAction[],
): Promise<string> {
  const title = String(args.title ?? '').trim();
  const duration = Math.max(
    15,
    Math.min(
      8 * 60,
      typeof args.durationMinutes === 'number' && args.durationMinutes > 0
        ? Math.round(args.durationMinutes)
        : 60,
    ),
  );
  const reminderMinutes =
    typeof args.reminderMinutesBefore === 'number' && args.reminderMinutesBefore >= 0
      ? Math.min(1440, Math.round(args.reminderMinutesBefore))
      : null;

  if (!title) {
    return JSON.stringify({ ok: false, error: 'No title given.' });
  }

  const zone = input.timezone;
  const nowMs = input.now.getTime();

  // ── SPECIFIC MODE ─────────────────────────────────────────────────────
  // Named weekdays (or a day of the month) + clock time: a REPEATING SERIES.
  // Every occurrence is pushed as a create_event that carries the same
  // `seriesId` and the `recurrence`, so the device saves them as one series
  // and keeps it topped up — it does not stop after a couple of weeks, and
  // it does not need the model to remember to renew it. Weekly series are
  // made 12 weeks ahead, monthly ones 12 months.
  const weekdayNames = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  const rawWeekdays = Array.isArray(args.weekdays)
    ? (args.weekdays as unknown[]).map((d) => String(d).toLowerCase()).filter((d) => weekdayNames.includes(d))
    : [];
  const monthDay =
    typeof args.monthDay === 'number' && Number.isInteger(args.monthDay) && args.monthDay >= 1 && args.monthDay <= 31
      ? args.monthDay
      : null;
  const timeOfDay = typeof args.timeOfDay === 'string' ? args.timeOfDay.trim() : '';
  const timeMatch = /^(\d{1,2}):(\d{2})$/.exec(timeOfDay);
  // Days named but no clock time: this used to fall through to goal mode,
  // which ignored the days and booked whatever hour it found free — Friday
  // and Sunday became Tuesday at 08:00. Named days are the user's choice;
  // the hour is a question, not a guess.
  if ((rawWeekdays.length > 0 || monthDay !== null) && !timeMatch) {
    return JSON.stringify({
      ok: false,
      needsTime: true,
      weekdays: rawWeekdays,
      ...(monthDay !== null ? { monthDay } : {}),
      error: 'Nothing was created: the days were named but not the time.',
      instruction:
        `Ask the user once, in one short sentence, at what time ${monthDay !== null ? 'on that day of the month' : 'on those days'}. Then call plan_recurring_goal again with the same ${monthDay !== null ? 'monthDay' : 'weekdays'} plus timeOfDay ("HH:MM"). Do not pick a time yourself and do not call create_event.`,
    });
  }
  if ((rawWeekdays.length > 0 || monthDay !== null) && timeMatch) {
    const hour = Math.min(23, Math.max(0, parseInt(timeMatch[1]!, 10)));
    const minute = Math.min(59, Math.max(0, parseInt(timeMatch[2]!, 10)));
    const clockText = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
    const weekdayToIndex: Record<string, number> = {
      sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6,
    };
    const targets = Array.from(new Set(rawWeekdays.map((d) => weekdayToIndex[d]!))).sort();
    const asDay = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : undefined);
    // Honour an explicit start date so "every Monday starting Nov 2" never
    // seeds Oct 28 Wednesdays into the first week.
    const startDay = asDay(args.startDate);
    // The one way a series ends: the user said when ("until the end of
    // January"). Without it the series goes on.
    const untilDay = asDay(args.untilDate);
    // `weeksAhead` is only how much is made right now; the device carries the
    // series on from there.
    const capWeeks =
      monthDay === null && typeof args.weeksAhead === 'number' && args.weeksAhead >= 1
        ? Math.round(args.weeksAhead)
        : undefined;

    const occurrences = planSeries({
      zone,
      nowMs,
      hour,
      minute,
      ...(monthDay !== null ? { monthDay } : { weekdays: targets }),
      startDay,
      untilDay,
      capWeeks,
    });

    const seriesId = randomUUID();
    const recurrence: Record<string, unknown> =
      monthDay !== null
        ? { freq: 'monthly', byMonthDay: monthDay, time: clockText, durationMinutes: duration }
        : { freq: 'weekly', byWeekday: targets, time: clockText, durationMinutes: duration };
    if (untilDay) recurrence.until = untilDay;

    const createdSpecific: Array<{ title: string; startsAt: string; endsAt: string }> = [];
    for (const o of occurrences) {
      const endsAt = new Date(o.startMs + duration * 60_000).toISOString();
      const startsAtIso = new Date(o.startMs).toISOString();
      const createArgs: Record<string, unknown> = {
        title,
        startsAt: startsAtIso,
        endsAt,
        seriesId,
        recurrence,
      };
      if (reminderMinutes !== null) createArgs.reminderMinutesBefore = reminderMinutes;
      actions.push({ tool: 'create_event', arguments: createArgs });
      createdSpecific.push({ title, startsAt: startsAtIso, endsAt });
    }

    // What will repeat, in words she can say back.
    const dayWords = targets.map((d) => weekdayNames[d]![0]!.toUpperCase() + weekdayNames[d]!.slice(1));
    const list =
      dayWords.length > 1 ? `${dayWords.slice(0, -1).join(', ')} and ${dayWords[dayWords.length - 1]}` : (dayWords[0] ?? '');
    const ordinalOf = (n: number) =>
      `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th'}`;
    const repeats =
      (monthDay !== null ? `every ${ordinalOf(monthDay)} of the month at ${clockText}` : `every ${list} at ${clockText}`) +
      (untilDay ? `, until ${untilDay}` : ', ongoing');

    if (occurrences.length === 0) {
      return JSON.stringify({
        ok: false,
        error: 'Nothing was created: no occurrence falls between now and the end date.',
        repeats,
      });
    }

    return JSON.stringify({
      ok: true,
      mode: 'specific',
      goalTitle: title,
      series: true,
      repeats,
      createdCount: createdSpecific.length,
      firstOccurrence: createdSpecific[0]!.startsAt,
      lastOccurrence: createdSpecific[createdSpecific.length - 1]!.startsAt,
      weekdays: monthDay !== null ? [] : rawWeekdays,
      ...(monthDay !== null ? { monthDay } : {}),
      timeOfDay: clockText,
      ongoing: !untilDay,
      reminderMinutesBefore: reminderMinutes,
      instruction: `A repeating series is PREPARED: ${repeats}. ${createdSpecific.length} dates are made now${untilDay ? '' : ' and more are added automatically as time passes'}. It is NOT saved yet — it waits on the user's screen as one row for their approval (do NOT call create_event). Say in one short sentence what will repeat — "${repeats}" — and ask them to approve it.`,
    });
  }

  // ── GOAL MODE ─────────────────────────────────────────────────────────
  const timesPerWeek = Math.max(
    1,
    Math.min(7, Math.round(Number(args.timesPerWeek) || 1)),
  );
  const period = ((args.preferredPeriod as string | undefined) ?? 'any') as
    | 'morning'
    | 'afternoon'
    | 'evening'
    | 'any';
  // "Three workouts starting Tuesday" starts on Tuesday, not today. The
  // search used to begin from today whatever the user said.
  const todayDate = today(zone, nowMs);
  const asked = typeof args.startDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(args.startDate)
    ? args.startDate
    : null;
  const fromDate = asked && asked > todayDate ? asked : todayDate;

  const events: AvailabilityEvent[] = input.snapshot.events.map((e) => ({
    title: e.title,
    startsAt: e.startsAt,
    endsAt: e.endsAt ?? null,
    location: e.location ?? null,
  }));

  const { days } = await findTime({
    fromDate,
    events,
    timeZone: zone,
    now: nowMs,
    prefs: input.profile
      ? {
          sleepStartHour: input.profile.sleepStartHour,
          sleepEndHour: input.profile.sleepEndHour,
          bufferMinutes: input.profile.bufferMinutes,
        }
      : undefined,
    wantDays: 7,
    searchDays: 7,
  });

  // Place each slot INSIDE its free window, within the period and the hours
  // the user allowed. This used to test only the hour a window opened and
  // book the slot at that opening: a free day's window opens at 08:00, so
  // "in the evening" found nothing on a free day (08 is not evening) and an
  // 08:00 slot went straight through "not before 9".
  //   start ≥ window start, period start, earliestHour
  //   start < period end (a "morning" slot starts in the morning)
  //   end   ≤ window end, 22:00 for the evening, latestHour
  const earliestHour = typeof args.earliestHour === 'number' ? args.earliestHour : null;
  const latestHour = typeof args.latestHour === 'number' ? args.latestHour : null;
  const PERIODS = {
    morning: { from: 6, startBefore: 12, endBy: null },
    afternoon: { from: 12, startBefore: 17, endBy: null },
    evening: { from: 17, startBefore: 22, endBy: 22 },
  } as const;
  const bounds = period === 'any' ? null : PERIODS[period];
  const QUARTER = 15 * 60_000;

  const slots = days.flatMap((d) => {
    const [y, mo, dd] = d.date.split('-').map(Number);
    const at = (hour: number) => fromLocal(y!, mo!, dd!, hour, 0, zone);
    return d.windows.flatMap((w) => {
      const windowStart = Date.parse(w.startsAt);
      const windowEnd = Date.parse(w.endsAt);
      if (!Number.isFinite(windowStart) || !Number.isFinite(windowEnd)) return [];
      let lo = windowStart;
      let hi = windowEnd;
      let startBefore = Infinity;
      if (bounds) {
        lo = Math.max(lo, at(bounds.from));
        startBefore = at(bounds.startBefore);
        if (bounds.endBy !== null) hi = Math.min(hi, at(bounds.endBy));
      }
      if (earliestHour !== null) lo = Math.max(lo, at(earliestHour));
      if (latestHour !== null) hi = Math.min(hi, at(latestHour));
      // A tidy quarter-hour start when the window has room for it.
      const rounded = Math.ceil(lo / QUARTER) * QUARTER;
      const start = rounded + duration * 60_000 <= hi ? rounded : lo;
      if (start >= startBefore || start + duration * 60_000 > hi) return [];
      return [
        {
          date: d.date,
          startsAt: toZonedIso(start, zone),
          windowMinutes: Math.round((hi - start) / 60_000),
        },
      ];
    });
  });

  if (slots.length === 0) {
    const hours =
      earliestHour !== null || latestHour !== null
        ? ` between ${earliestHour ?? 0}:00 and ${latestHour ?? 24}:00`
        : '';
    return JSON.stringify({
      ok: true,
      proposed: [],
      note:
        period === 'any'
          ? `No ${duration}-minute windows${hours} found in the next 7 days. Say the week is packed and ask the user how to make room.`
          : `No ${duration}-minute windows in the ${period}${hours} across the next 7 days. Ask if another time of day works.`,
    });
  }

  // Spread: one slot per day, with a rest day between when the week has room
  // for it — three workouts are Tue, Thu, Sat, not Tue, Wed, Thu. Only if
  // that cannot reach the count are next-door days allowed.
  const dayNumber = (date: string) => Math.round(Date.parse(`${date}T12:00:00Z`) / 86_400_000);
  const restDays = typeof args.restDays === 'number' ? Math.max(0, Math.min(3, Math.round(args.restDays))) : 1;
  const pickSpaced = (gap: number) => {
    const out: typeof slots = [];
    const days: number[] = [];
    for (const s of slots) {
      if (out.length >= timesPerWeek) break;
      const n = dayNumber(s.date);
      if (days.some((d) => Math.abs(d - n) <= gap)) continue;
      out.push(s);
      days.push(n);
    }
    return out;
  };
  let picked: typeof slots = pickSpaced(restDays);
  if (picked.length < timesPerWeek && restDays > 0) picked = pickSpaced(0);
  // If still short, allow a second slot on days that already have one, but
  // only when we really need the count. This happens on weeks with few free
  // days — better two on Tuesday than silently skipping the goal.
  if (picked.length < timesPerWeek) {
    for (const s of slots) {
      if (picked.length >= timesPerWeek) break;
      if (picked.some((p) => p.startsAt === s.startsAt)) continue;
      picked.push(s);
    }
  }

  const created = picked.map((s) => {
    const endsAt = new Date(new Date(s.startsAt).getTime() + duration * 60_000).toISOString();
    const createArgs: Record<string, unknown> = { title, startsAt: s.startsAt, endsAt };
    if (reminderMinutes !== null) createArgs.reminderMinutesBefore = reminderMinutes;
    actions.push({ tool: 'create_event', arguments: createArgs });
    return { title, startsAt: s.startsAt, endsAt, date: s.date };
  });

  return JSON.stringify({
    ok: true,
    mode: 'goal',
    goalTitle: title,
    timesPerWeekRequested: timesPerWeek,
    createdCount: created.length,
    created,
    reminderMinutesBefore: reminderMinutes,
    instruction:
      created.length < timesPerWeek
        ? `Only ${created.length} ${duration}-min slots fit this week — the rest were skipped. The ${created.length} that fit were ALREADY CREATED as calendar events (do NOT call create_event again for them). Confirm aloud in one sentence what landed, and ask whether to push the missing one(s) to next week.`
        : `All ${created.length} slots were ALREADY CREATED as calendar events (do NOT call create_event again for them). Confirm aloud in one short sentence what landed — "I put workouts on Monday, Wednesday and Friday at eight, with a thirty-minute heads-up before each" — nothing else.`,
  });
}

/**
 * Group upcoming events by city or short-prefix location string, so the model
 * can offer to batch tasks on a day the user is already heading somewhere.
 */
export function answerClusterErrands(
  args: Record<string, unknown>,
  input: VoiceTurnInput,
): string {
  const lookAhead = Math.max(
    1,
    Math.min(
      14,
      typeof args.lookAheadDays === 'number' ? Math.round(args.lookAheadDays) : 7,
    ),
  );

  const zone = input.timezone;
  const nowMs = input.now.getTime();
  const horizonMs = nowMs + lookAhead * 24 * 60 * 60 * 1000;

  // "City" from a free-text location: take the first comma segment, lowercased
  // and trimmed. "Beer Sheva, Industrial Zone" and "Beer Sheva, HaRav Herzog"
  // both land in "beer sheva".
  const cityOf = (loc: string): string =>
    loc.split(',')[0]!.trim().toLowerCase().replace(/\s+/g, ' ');

  const relevant = input.snapshot.events
    .filter((e) => {
      if (!e.location || !e.location.trim()) return false;
      const t = new Date(e.startsAt).getTime();
      return Number.isFinite(t) && t >= nowMs && t <= horizonMs;
    })
    .map((e) => ({
      id: e.id,
      title: e.title,
      startsAt: e.startsAt,
      day: dayOf(e.startsAt, zone)!,
      location: e.location!.trim(),
      city: cityOf(e.location!),
    }));

  if (relevant.length < 2) {
    return JSON.stringify({
      ok: true,
      clusters: [],
      note:
        relevant.length === 0
          ? 'No upcoming events have a location set in the lookahead. Encourage the user to add locations to events so clustering can work.'
          : 'Only one upcoming event has a location — not enough to cluster. Say so plainly, do not invent a cluster.',
    });
  }

  // Group by city.
  const byCity = new Map<string, typeof relevant>();
  for (const e of relevant) {
    const bucket = byCity.get(e.city);
    if (bucket) bucket.push(e);
    else byCity.set(e.city, [e]);
  }

  // Only real clusters: two or more events in the same city, and preferably
  // on different days — a cluster on one day already is one trip; the leverage
  // is proposing to batch another errand onto that trip.
  const clusters: Array<{
    city: string;
    events: Array<{ id: string; title: string; day: string; startsAt: string; location: string }>;
    spansDays: boolean;
  }> = [];
  for (const [city, es] of byCity.entries()) {
    if (es.length < 2) continue;
    const days = new Set(es.map((e) => e.day));
    clusters.push({
      city,
      events: es
        .sort((a, b) => a.startsAt.localeCompare(b.startsAt))
        .map((e) => ({
          id: e.id,
          title: e.title,
          day: e.day,
          startsAt: e.startsAt,
          location: e.location,
        })),
      spansDays: days.size > 1,
    });
  }

  clusters.sort((a, b) => b.events.length - a.events.length);

  return JSON.stringify({
    ok: true,
    lookAheadDays: lookAhead,
    clusters: clusters.slice(0, 3),
    instruction:
      clusters.length === 0
        ? 'No cities repeat in the lookahead. Say so briefly, nothing to batch.'
        : 'Name the biggest cluster plainly ("you have two things in Beer Sheva next week — Monday and Thursday"). If spansDays is true, offer to add any pending errand onto one of the days. Keep it to one sentence; use present_cards if details help.',
  });
}

/**
 * End-of-day close: what landed, what slipped, tomorrow's first thing.
 *
 * Zone-aware. Does not shame the user for unfinished tasks — the instruction
 * explicitly tells the model to lead with wins.
 */
export function answerEndOfDay(
  _args: Record<string, unknown>,
  input: VoiceTurnInput,
  actions: VoiceAction[],
): string {
  const zone = input.timezone;
  const nowMs = input.now.getTime();
  const todayStr = today(zone, nowMs);
  const tomorrowStr = today(zone, nowMs + 24 * 60 * 60 * 1000);

  // Tasks whose dueAt is today.
  const todayTasks = input.snapshot.tasks.filter(
    (t) => t.dueAt && dayOf(t.dueAt, zone) === todayStr,
  );
  const done = todayTasks.filter((t) => t.isDone);
  const open = todayTasks.filter((t) => !t.isDone);

  // Events that happened today (started before now).
  const todayEvents = input.snapshot.events.filter(
    (e) => dayOf(e.startsAt, zone) === todayStr,
  );
  const eventsBehindNow = todayEvents.filter(
    (e) => new Date(e.startsAt).getTime() <= nowMs,
  );

  // Money that moved today.
  const todayMoney = paidRows(input.snapshot).filter((m) => m.date === todayStr);
  const spent = todayMoney
    .filter((m) => m.kind === 'expense')
    .reduce((s, m) => s + m.amount, 0);
  const earned = todayMoney
    .filter((m) => m.kind === 'income')
    .reduce((s, m) => s + m.amount, 0);
  const cur = input.snapshot.currency ? ` ${input.snapshot.currency}` : '';
  const amt = (n: number) => `${Math.round(n * 100) / 100}${cur}`;

  // Tomorrow's first event, if any.
  const tomorrowEvents = input.snapshot.events
    .filter((e) => dayOf(e.startsAt, zone) === tomorrowStr)
    .sort((a, b) => a.startsAt.localeCompare(b.startsAt));
  const tomorrowFirst = tomorrowEvents[0]
    ? {
        title: tomorrowEvents[0].title,
        when: localWhen(tomorrowEvents[0].startsAt, zone, nowMs),
        startsAt: tomorrowEvents[0].startsAt,
        location: tomorrowEvents[0].location ?? null,
      }
    : null;

  // What is still to come tonight. "How does the rest of my day look?" asked
  // at 16:30 was answered with tomorrow, past a workout at 19:00.
  const aheadToday = todayEvents
    .filter((e) => new Date(e.startsAt).getTime() > nowMs)
    .sort((a, b) => a.startsAt.localeCompare(b.startsAt))
    .map((e) => ({
      title: e.title,
      when: localWhen(e.startsAt, zone, nowMs),
      location: e.location ?? null,
    }));

  // Push the on-screen summary card directly so the device always has
  // something to render. The model's job is just to narrate; verbal-only
  // summaries were the stakeholder's "she just talks" complaint.
  // The card is read on screen, so it is in the conversation's language
  // (it used to say "Done today", "Tomorrow kicks off" to a Hebrew user).
  const W = cardWords(input.language);
  const cm = (n: number) => cardMoney(n, input.snapshot.currency, input.language);
  const summaryStats = [
    { label: W.doneToday, value: String(done.length) },
    { label: W.open, value: String(open.length) },
    { label: W.spent, value: cm(spent) },
    ...(earned > 0 ? [{ label: W.earned, value: cm(earned) }] : []),
  ];
  const summaryHighlights: string[] = [];
  if (done.length > 0) summaryHighlights.push(W.finishedToday(done.length));
  if (open.length > 0) {
    summaryHighlights.push(W.openList(open.length, open.slice(0, 2).map((t) => t.title).join(', ')));
  }
  if (tomorrowFirst) {
    const hhmm = new Intl.DateTimeFormat('en-GB', {
      timeZone: zone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(tomorrowFirst.startsAt));
    summaryHighlights.push(W.tomorrow(hhmm, tomorrowFirst.title));
  }
  actions.push({
    tool: 'present_summary',
    arguments: {
      title: W.today,
      stats: summaryStats,
      highlights: summaryHighlights,
    },
  });

  return JSON.stringify({
    ok: true,
    today: {
      tasksDone: done.length,
      tasksOpen: open.length,
      openTitles: open.slice(0, 3).map((t) => ({ id: t.id, title: t.title })),
      eventsHeld: eventsBehindNow.length,
      stillAhead: aheadToday,
      spent: amt(spent),
      earned: amt(earned),
    },
    tomorrow: {
      first: tomorrowFirst,
      eventCount: tomorrowEvents.length,
    },
    instruction:
      done.length === 0 && open.length === 0 && eventsBehindNow.length === 0 && aheadToday.length === 0
        ? 'The day was quiet — no scheduled items. Say that plainly, no shame. The summary card is ALREADY on screen; do NOT call present_summary.'
        : 'The summary card is ALREADY on screen (do NOT call present_summary again). Lead aloud with a win ("you shipped ' +
          String(done.length) +
          ' today"), note what slipped in one phrase (not a list), say what is still ahead today (stillAhead) with its time if there is anything, and name tomorrow\'s first thing with a time. If anything slipped, offer replan_remainder in the SAME reply ("want me to find a spot for them tomorrow?"). Never read every slipped task aloud.',
  });
}

/** How close two timed entries may be before they count as the same time. */
const TASK_CLASH_MINUTES = 30;

/** "HH:MM" on the user's clock. */
function clockIn(zone: string, ms: number): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(ms));
}

/**
 * A few minutes either side of "now" are still now. "Remind me now" comes
 * back from the model as a time a minute or two behind the clock, and that
 * is not something to ask about.
 */
const PAST_GRACE_MINUTES = 5;

/**
 * Stops a delete, a move or an update from landing on an entry the user did not name.
 *
 * The id and matchTitle only have to agree with EACH OTHER (collectAction), so a
 * model that picks the wrong row and copies its title passes. "Cancel Friday's
 * dinner" deleted an entry called "תקלה" that way, and "cancel the meeting with
 * Ofaki" was answered as if there were such a meeting. Here the row's title is
 * held against the user's own words: at least one word of it has to be in what
 * they said. A bare "yes" or "the second one" names nothing and is let through.
 *
 * Deleting is checked against the whole request. A move or an update is checked
 * only when the request is a single clause (in a long request the entry may be
 * named in another clause, and "Thursday's meeting" is no name) and when the
 * title is not what is changing.
 *
 * The answer is NOT FOUND, said plainly. A closest entry is offered, as a
 * question, only when it is a strong match: every distinctive word the user
 * said is in its name, and no other entry matches as well — a shared generic
 * word ("lunch") is not a match.
 */
function reviewTarget(action: VoiceAction, snapshot: Snapshot, request: string | undefined): string | null {
  const tool = action.tool;
  const deleting = tool === 'delete_task' || tool === 'delete_event';
  const changing = tool === 'update_task' || tool === 'update_event' || tool === 'complete_task';
  if (!deleting && !changing) return null;
  if (!request?.trim()) return null;
  // After she asked which / what time, the user's answer ("the first", "at ten") names nothing.
  const answered = action.arguments.confirmedTarget === true || action.arguments.confirmedTime === true;
  if (changing && (answered || clauseCount(request) > 1 || typeof action.arguments.title === 'string')) return null;
  const id = typeof action.arguments.id === 'string' ? action.arguments.id : '';
  const onTasks = tool.endsWith('_task');
  // Someone may name a meeting by its place ("the one in Haifa"), so that counts as its name.
  const rows = onTasks
    ? snapshot.tasks.map((r) => ({ id: r.id, title: r.title, named: `${r.title} ${r.locationHint ?? ''}` }))
    : snapshot.events.map((r) => ({ id: r.id, title: r.title, named: `${r.title} ${r.location ?? ''}` }));
  const target = rows.find((r) => r.id === id);
  if (!target || plausiblyNamed(request, target.named)) return null;

  const closest = strongMatch(request, rows.filter((r) => r.id !== id).map((r) => ({ id: r.id, title: r.named })));
  const better = closest ? rows.find((r) => r.id === closest.id) : undefined;
  const verb = deleting ? 'deleted' : 'changed';
  const kindWord = onTasks ? 'משימה' : 'פגישה';
  return JSON.stringify({
    ok: false,
    found: false,
    error: `Not ${verb}: "${target.title}" is not what the user named — none of its words are in what they said. Nothing was changed.`,
    ...(better ? { didYouMean: { id: better.id, title: better.title } } : {}),
    instruction: better
      ? `Say in one short sentence that you did not find what they named, and ask whether they meant "${better.title}". Change nothing until they say yes; then call the tool for that id.`
      : `${NOT_FOUND_INSTRUCTION} (Here: "לא מצאתי ${kindWord} ..." with the name the user said.) Do NOT call present_delete_picker or any other tool for this unless they ask to see the list.`,
  });
}

/** The weekday as said in a sentence: "חמישי" (Hebrew, no "יום"), "Thursday" otherwise. */
function weekdayWord(language: string, zone: string, ms: number): string {
  const name = new Intl.DateTimeFormat(language === 'he' ? 'he-IL' : 'en-US', {
    timeZone: zone,
    weekday: 'long',
  }).format(new Date(ms));
  return language === 'he' ? name.replace(/^יום\s*/, '') : name;
}

/** "מתשע עד אחת עשרה" for a window — Hebrew only. */
function spokenRangeOf(language: string, zone: string, from: string, to: string): string | undefined {
  const start = spokenClock(language, zone, Date.parse(from));
  const end = spokenClock(language, zone, Date.parse(to));
  return start && end ? `מ${start} עד ${end}` : undefined;
}

/** The questionnaire's hours as the availability helpers want them. */
function availabilityPrefs(profile?: Profile) {
  return profile
    ? {
        sleepStartHour: profile.sleepStartHour,
        sleepEndHour: profile.sleepEndHour,
        bufferMinutes: profile.bufferMinutes,
      }
    : undefined;
}

/** How many free windows a question about a move reads out. */
const MOVE_WINDOWS_SAID = 4;

interface SaidWindow {
  startsAt: string;
  endsAt: string;
  minutes: number;
  spokenRange?: string;
}

/**
 * The free windows on the day an entry is being moved to, with the words to say
 * them. Computed in code from the agenda (and the user's waking hours): she
 * reads them, she does not work them out. Windows too short for the entry are
 * left out; at most four are returned, in the order of the day.
 */
async function freeWindowsFor(
  targetIso: string,
  excludeEventId: string | undefined,
  minutesNeeded: number,
  snapshot: Snapshot,
  zone: string,
  language: string,
  now: number,
  profile?: Profile,
): Promise<{ date: string; weekday: string; windows: SaidWindow[] } | null> {
  const targetMs = Date.parse(targetIso);
  if (!Number.isFinite(targetMs)) return null;
  const date = today(zone, targetMs);
  const busy: AvailabilityEvent[] = snapshot.events
    .filter((e) => e.id !== excludeEventId)
    .map((e) => ({ title: e.title, startsAt: e.startsAt, endsAt: e.endsAt ?? null, location: e.location ?? null }));
  let day;
  try {
    day = await freeWindowsForDay(date, busy, zone, now, availabilityPrefs(profile));
  } catch (err) {
    logger.warn({ err }, 'free windows for a move could not be worked out');
    return null;
  }
  const windows = day.windows
    .filter((w) => w.minutes >= minutesNeeded)
    .slice(0, MOVE_WINDOWS_SAID)
    .map((w) => {
      const spokenRange = spokenRangeOf(language, zone, w.startsAt, w.endsAt);
      return { startsAt: w.startsAt, endsAt: w.endsAt, minutes: w.minutes, ...(spokenRange ? { spokenRange } : {}) };
    });
  return { date, weekday: weekdayWord(language, zone, targetMs), windows };
}

/**
 * Whether this update moves the entry that a clash plan is making room from.
 *
 * "Eliyahu at nine, he is more urgent" while Yaron holds nine: she prepares the
 * new entry with confirmedClash and then moves Yaron to the free slot the clash
 * result suggested, all on one card. That move is not a guess she made — it is
 * the second half of a plan the user will approve — so it is not stopped for
 * "which one" and "what hour". It is recognised here by what is already
 * prepared this turn: a create or a move with confirmedClash, sitting on this
 * entry's current time.
 */
function isClashPlanMove(action: VoiceAction, snapshot: Snapshot, prepared: VoiceAction[]): boolean {
  if (action.tool !== 'update_event') return false;
  const id = typeof action.arguments.id === 'string' ? action.arguments.id : '';
  const row = snapshot.events.find((e) => e.id === id);
  if (!row) return false;
  const rowStart = Date.parse(row.startsAt);
  if (!Number.isFinite(rowStart)) return false;
  const rowEndRaw = row.endsAt ? Date.parse(row.endsAt) : Number.NaN;
  const rowEnd = Number.isFinite(rowEndRaw) && rowEndRaw > rowStart ? rowEndRaw : rowStart + 60 * 60_000;
  return prepared.some((p) => {
    if (p.arguments.confirmedClash !== true) return false;
    if (p.tool !== 'create_event' && p.tool !== 'update_event') return false;
    if (p.tool === 'update_event' && p.arguments.id === id) return false;
    const start = typeof p.arguments.startsAt === 'string' ? Date.parse(p.arguments.startsAt) : Number.NaN;
    if (!Number.isFinite(start)) return false;
    const endRaw = typeof p.arguments.endsAt === 'string' ? Date.parse(p.arguments.endsAt) : Number.NaN;
    const end = Number.isFinite(endRaw) && endRaw > start ? endRaw : start + 60 * 60_000;
    return start < rowEnd && end > rowStart;
  });
}

/**
 * A move needs the user's own words for WHICH entry and for the HOUR.
 *
 * "Move the Thursday meeting to Friday" was done at once — on whichever meeting
 * she picked, at whatever hour she chose. So an update that changes when an
 * entry is, with a request that never says an hour, is not prepared: she asks.
 * And when several entries fall on that day and the user named none of them,
 * she asks which. After the user answers she calls again with confirmedTarget /
 * confirmedTime. A request-less call (an older build) is not checked.
 *
 * The refusal does the work of the question: it names the entry it resolved
 * (title and current time, spoken), carries the free windows on the new day,
 * and hands her the whole question — "להזיז את 'פגישה עם רון' מחמישי בעשר
 * לשישי? בשישי פנוי מתשע עד אחת עשרה ומשתיים עד חמש — לאיזו שעה?" — so the
 * user is never left to guess which meeting it is, or what is open.
 */
async function reviewMove(
  action: VoiceAction,
  snapshot: Snapshot,
  request: string | undefined,
  zone: string,
  language: string,
  ctx: { now: number; profile?: Profile } = { now: Date.now() },
): Promise<string | null> {
  const tool = action.tool;
  if (tool !== 'update_event' && tool !== 'update_task') return null;
  if (!request?.trim()) return null;
  const a = action.arguments;
  const id = typeof a.id === 'string' ? a.id : '';
  const onTasks = tool === 'update_task';

  type Row = { id: string; title: string; named: string; when: string | null; end?: string | null };
  const rows: Row[] = onTasks
    ? snapshot.tasks
        .filter((r) => !r.isDone)
        .map((r) => ({ id: r.id, title: r.title, named: `${r.title} ${r.locationHint ?? ''}`, when: r.dueAt ?? null }))
    : snapshot.events.map((r) => ({
        id: r.id,
        title: r.title,
        named: `${r.title} ${r.location ?? ''}`,
        when: r.startsAt,
        end: r.endsAt ?? null,
      }));
  const row = rows.find((r) => r.id === id);
  if (!row) return null;

  const differs = (next: unknown, old: string | null | undefined) =>
    typeof next === 'string' && Date.parse(next) !== (old ? Date.parse(old) : Number.NaN);
  const moves = onTasks ? differs(a.dueAt, row.when) : differs(a.startsAt, row.when) || differs(a.endsAt, row.end);
  if (!moves) return null;

  const spokenOf = (iso: string) => spokenField(language, zone, iso);
  const kindWord = onTasks ? 'tasks' : 'events';

  // The new day, as far as the model's call says: its date is enough to look up
  // what is free there (the hour in it is her guess and is never used).
  const targetIso = onTasks
    ? typeof a.dueAt === 'string'
      ? a.dueAt
      : null
    : typeof a.startsAt === 'string'
      ? a.startsAt
      : null;
  const rowStart = row.when ? Date.parse(row.when) : Number.NaN;
  const rowEnd = row.end ? Date.parse(row.end) : Number.NaN;
  const minutesNeeded = onTasks
    ? 30
    : Number.isFinite(rowStart) && Number.isFinite(rowEnd) && rowEnd > rowStart
      ? Math.round((rowEnd - rowStart) / 60_000)
      : 60;
  const targetDay = targetIso
    ? await freeWindowsFor(
        targetIso,
        onTasks ? undefined : id,
        Math.min(minutesNeeded, 240),
        snapshot,
        zone,
        language,
        ctx.now,
        ctx.profile,
      )
    : null;
  const windowsFact = targetDay
    ? { targetDay: { date: targetDay.date, weekday: targetDay.weekday, freeWindows: targetDay.windows } }
    : {};
  const rangesSaid = targetDay?.windows.map((w) => w.spokenRange).filter((r): r is string => Boolean(r)) ?? [];
  const windowsSentence =
    language !== 'he' || !targetDay
      ? ''
      : rangesSaid.length > 0
        ? `ב${targetDay.weekday} פנוי ${rangesSaid.join(' ו')}`
        : `ב${targetDay.weekday} אין חלון פנוי`;

  // 1. Which one, when the user named none of several that day.
  if (a.confirmedTarget !== true && row.when) {
    const day = dayOf(row.when, zone);
    const sameDay = rows.filter((r) => r.id !== id && r.when && dayOf(r.when, zone) === day);
    if (sameDay.length > 0 && overlap(contentWords(request), contentWords(row.named)) === 0) {
      const options = [row, ...sameDay].map((r) => ({
        id: r.id,
        title: r.title,
        ...(r.when ? { startsAt: r.when, ...spokenOf(r.when) } : {}),
      }));
      return JSON.stringify({
        ok: false,
        needsAnswer: true,
        error: `Not moved: the user did not say which of ${options.length} ${kindWord} on that day they mean.`,
        options,
        ...windowsFact,
        instruction:
          'Do NOT pick one. Ask ONE short question naming them with their times ("את של עשר או של ארבע?" — in Hebrew say each `spoken` time)' +
          (windowsSentence ? ` and, in the same breath, say what is free on the new day ("${windowsSentence}")` : '') +
          '. When they answer, call the tool again with that id and confirmedTarget: true (and the hour they gave, with confirmedTime: true, if they gave one). Nothing was changed.',
      });
    }
  }

  // 2. The hour, when the user gave only a day (or nothing).
  if (a.confirmedTime !== true) {
    const clause = clauseAbout(request, row.title);
    // A bare "yes" is the answer to her own "באותה שעה, עשר?" — the user confirmed it.
    const bareYes = request.trim().split(/\s+/).length <= 4 && /^\s*(כן|בטח|סבבה|יאללה|אוקיי|אוקי|נכון|בסדר|yes|yeah|ok|okay|sure)(?=[\s.,!?]|$)/i.test(request);
    if (!bareYes && !saidClock(clause) && !saidClock(request)) {
      const was = row.when && !Number.isNaN(Date.parse(row.when)) ? spokenOf(row.when).spoken : undefined;
      const fromDay = Number.isFinite(rowStart) ? weekdayWord(language, zone, rowStart) : undefined;
      // "Book Ofek at 10:30 over Yaron and move Yaron later": the move is half of
      // a clash plan the new booking prepares; asking its hour is the wrong question.
      const makesRoom =
        !onTasks && /(תקבע|לקבוע|קבע|תכניס|להכניס|תשים|book|schedule|\badd\b)/i.test(request) && saidClock(request);
      const sameDayMove = Boolean(
        targetDay && Number.isFinite(rowStart) && today(zone, rowStart) === targetDay.date,
      );
      const question =
        language === 'he'
          ? `להזיז את '${row.title}'` +
            (sameDayMove ? (was ? ` מ${was}` : '') : `${fromDay ? ` מ${fromDay}` : ''}${was ? ` ב${was}` : ''}`) +
            (targetDay && !sameDayMove ? ` ל${targetDay.weekday}` : '') +
            `?${windowsSentence ? ` ${windowsSentence} —` : ''} לאיזו שעה?`
          : undefined;
      return JSON.stringify({
        ok: false,
        needsAnswer: true,
        error: `Not moved: the user did not say at what time "${row.title}" should be. You may not choose an hour for them.`,
        target: {
          id: row.id,
          title: row.title,
          ...(row.when ? { currentStartsAt: row.when } : {}),
          ...(was ? { currentSpoken: was } : {}),
          ...(fromDay ? { currentWeekday: fromDay } : {}),
        },
        ...(was ? { currentTimeSpoken: was } : {}),
        ...windowsFact,
        ...(question ? { question } : {}),
        instruction:
          'Do NOT pick an hour and do NOT call the tool again yet. Ask ONE short question that NAMES the entry you resolved (target.title, with its current time) — even when it is the only one — and offers the free windows on the new day' +
          (question ? `, in Hebrew exactly like this: "${question}"` : ' (say each window as a time range, never invent one)') +
          '. The user may also say "באותה שעה" (the same time' +
          (was ? `, ${was}` : '') +
          ') or name an hour. When they answer, call the tool again with that time and confirmedTime: true. If no window is free that day, say so and ask which other day or hour. Nothing was changed.' +
          (makesRoom
            ? ` BUT this request books something NEW in this entry's place ("${request.trim().slice(0, 120)}"): do NOT ask the question above. Call create_event for the new entry at the time the user said, with confirmedClash: true — the server then moves "${row.title}" out of the way itself and puts the whole plan on the card in one go.`
            : ''),
      });
    }
  }
  return null;
}

/**
 * Stops a new task from being given a time the user never said.
 *
 * "...remind me to call Dana..." in the middle of a long request became a
 * reminder at an hour she chose herself. The user's words are checked clause by
 * clause — the time of the dentist is not the time of the call — and a task with
 * a due time and no time in its own clause is not added: she is told to ask.
 * Without a `request` (an older build) nothing is checked.
 */
function reviewUnaskedTime(action: VoiceAction, request: string | undefined): string | null {
  if (action.tool !== 'create_task') return null;
  if (typeof action.arguments.dueAt !== 'string' || !request?.trim()) return null;
  const title = String(action.arguments.title ?? '');
  if (saidWhen(clauseAbout(request, title))) return null;
  return JSON.stringify({
    ok: false,
    needsAnswer: true,
    error: `Not added: the user did not say when "${title}" should be. You may not choose a day or a time for them.`,
    instruction:
      'Do NOT pick a time. Prepare the other parts of the request first. Then ask ONCE, briefly, about this one — in Hebrew "מתי להזכיר לך?". ' +
      'When they name a day or time, call create_task again with it. If they say it needs no time, call create_task again WITHOUT dueAt.',
  });
}

/**
 * Stops an event or a timed task from being written at a time that is over.
 *
 * The model works the date out from words, and "Thursday at nine" said on
 * Thursday at noon came back as this morning: the dentist was booked three
 * hours ago and nobody was told. Nothing is written; she says the time has
 * passed and asks, and a clear "yes, put it there" comes back with
 * `confirmedPast` — someone logging what already happened is allowed to.
 *
 * A task with only a date (midnight or 23:59 on the clock) is past only once
 * its whole day is: "pay the bill today" said in the afternoon is fine.
 */
function reviewPastTime(action: VoiceAction, now: number, zone: string): string | null {
  const args = action.arguments;
  if (args.confirmedPast === true) return null;

  let when: string | null = null;
  let dateOnly = false;
  if (action.tool === 'create_event' || action.tool === 'update_event') {
    when = typeof args.startsAt === 'string' ? args.startsAt : null;
  } else if (action.tool === 'create_task' || action.tool === 'update_task') {
    when = typeof args.dueAt === 'string' ? args.dueAt : null;
    if (when) {
      const ms = Date.parse(when);
      const clock = Number.isFinite(ms) ? clockIn(zone, ms) : '';
      dateOnly = clock === '00:00' || clock === '23:59';
    }
  }
  if (!when) return null;
  const at = Date.parse(when);
  if (!Number.isFinite(at)) return null;

  if (dateOnly) {
    if (today(zone, at) >= today(zone, now)) return null;
  } else if (at >= now - PAST_GRACE_MINUTES * 60_000) {
    return null;
  }

  const said = dateOnly ? today(zone, at) : localWhen(when, zone, now);
  const kind = action.tool === 'create_event' || action.tool === 'update_event' ? 'scheduled' : 'added';
  return JSON.stringify({
    ok: false,
    needsConfirmation: true,
    error: `Not ${kind} yet: ${said} has already passed (it is now ${localWhen(new Date(now).toISOString(), zone, now)}).`,
    instruction:
      `Do not write it on your own. Tell the user in one short sentence that ${said} has already passed, and ask whether they meant a later time (for example the same time next week or tomorrow) or want it recorded at that past time. ` +
      'If they name another time, use that time. Only if they clearly say to keep the past time, call the same tool again with the same arguments plus confirmedPast: true.',
  });
}

/**
 * Stops a task from landing on a time that is already taken.
 *
 * A task with a time rings at that time, the way a meeting does, so two at
 * once — or one in the middle of a meeting — is the same double booking the
 * calendar refuses for events. Nothing is added: she is told what is there and
 * asks whether to put it there anyway (`confirmedClash`) or somewhere else.
 *
 * Only a real clock time counts. Midnight and 23:59 are how a date with no
 * hour is written, and a task with no date clashes with nothing.
 */
function reviewTaskTime(action: VoiceAction, snapshot: Snapshot, zone: string): string | null {
  if (action.tool !== 'create_task' && action.tool !== 'update_task') return null;
  const args = action.arguments;
  if (args.confirmedClash === true || typeof args.dueAt !== 'string') return null;
  const due = Date.parse(args.dueAt);
  if (!Number.isFinite(due)) return null;
  const clock = clockIn(zone, due);
  if (clock === '00:00' || clock === '23:59') return null;

  const self = action.tool === 'update_task' && typeof args.id === 'string' ? args.id : undefined;
  const window = TASK_CLASH_MINUTES * 60_000;
  const task = snapshot.tasks.find((t) => {
    if (t.id === self || t.isDone || !t.dueAt) return false;
    const at = Date.parse(t.dueAt);
    if (!Number.isFinite(at) || Math.abs(at - due) >= window) return false;
    const c = clockIn(zone, at);
    return c !== '00:00' && c !== '23:59';
  });
  const event = task
    ? undefined
    : snapshot.events.find((e) => {
        const start = Date.parse(e.startsAt);
        if (!Number.isFinite(start)) return false;
        const end = e.endsAt ? Date.parse(e.endsAt) : Number.NaN;
        return due >= start && due < (Number.isFinite(end) ? end : start + 60 * 60_000);
      });
  if (!task && !event) return null;

  const title = task ? task.title : event!.title;
  const at = clockIn(zone, Date.parse(task ? task.dueAt! : event!.startsAt));
  const what = task ? `the task "${title}" at ${at}` : `the event "${title}" (from ${at})`;

  // Who should give way is a question of priority and flexibility: hand the
  // model both sides' priorities (a task's field, an event's note) so it can
  // recommend. Nothing is moved on its own.
  const mine = action.tool === 'update_task' ? snapshot.tasks.find((t) => t.id === self) : undefined;
  const existingFacts = task
    ? priorityFacts({ title: task.title, note: task.notes, priority: task.priority }, 'task')
    : priorityFacts(
        { title: event!.title, note: event!.note, location: event!.location },
        'event',
      );
  const incomingFacts = priorityFacts(
    {
      title: String(args.title ?? mine?.title ?? args.matchTitle ?? ''),
      note: typeof args.notes === 'string' ? args.notes : mine?.notes,
      priority: typeof args.priority === 'string' ? args.priority : mine?.priority,
    },
    'task',
  );
  return JSON.stringify({
    ok: false,
    needsConfirmation: true,
    error: `Not added yet: ${what} already holds ${clock}.`,
    ...clashPriorities(existingFacts, incomingFacts),
    instruction:
      `Do not add it on your own. Tell the user in one short sentence that "${title}" is already at that time and which of the two you would keep, by priority and flexibility (see priorities and recommendation), then ask: put it at ${clock} anyway, or at another time? ` +
      'If they name another time, use that time. Only if they clearly say to keep this time, call the same tool again with the same arguments plus confirmedClash: true.',
  });
}

/** What she is told to do with `alternatives` on a clash: say them, do not just point at the screen. */
const ALTERNATIVES_ALOUD =
  'Then SAY the first two or three `alternatives` out loud as times the user can pick ("אפשר בעשר וחצי, או באחת") — in Hebrew say each `spoken` word for word, and name the day when it is not the same day as the request. They are also on screen, but never answer with only "other times are on screen".';

/** Less spare than this between two meetings is said out loud as tight. */
const TIGHT_SPARE_MINUTES = 15;

/**
 * Turns a create or move that cannot be kept into an offer of times that can.
 *
 * Returns null when there is nothing to say — a different tool, no time on it,
 * or a time that is perfectly fine with no journey to mention — and the caller
 * carries on unchanged. A fine time with a journey either side comes back
 * with the same action and a result that tells her how long the drive is.
 *
 * The model is told the tool did not do what it asked for, in the same shape
 * as any other refusal, so its closing sentence says the meeting was not made
 * and why. The best two or three alternatives come back with their `spoken`
 * words and she says them: they are on screen to tap, but a user who is
 * listening has to hear them.
 */
async function reviewProposedTime(
  action: VoiceAction,
  snapshot: Snapshot,
  timeZone: string,
  now: number,
  profile?: Profile,
  language = 'en',
  said?: string,
): Promise<{ action: VoiceAction; result: string; extra?: VoiceAction[] } | null> {
  if (action.tool !== 'create_event' && action.tool !== 'update_event') return null;

  const args = action.arguments;
  const startsAt = typeof args.startsAt === 'string' ? args.startsAt : null;
  if (!startsAt) return null;

  const known: KnownEvent[] = snapshot.events.map((e) => ({
    id: e.id,
    title: e.title,
    startsAt: e.startsAt,
    endsAt: e.endsAt ?? null,
    location: e.location ?? null,
    locationLat: e.locationLat ?? null,
    locationLng: e.locationLng ?? null,
  }));

  const movingId = action.tool === 'update_event' && typeof args.id === 'string' ? args.id : undefined;
  const moving = movingId ? known.find((e) => e.id === movingId) : undefined;

  const newPlace = typeof args.location === 'string' && args.location ? args.location : null;
  // Moving a meeting in time keeps its place, and the place keeps the
  // coordinates the device already resolved — no second geocode for a re-time.
  const keepsPlace =
    !newPlace ||
    (moving?.location != null &&
      newPlace.trim().toLowerCase() === moving.location.trim().toLowerCase());
  const proposed: ProposedEvent = {
    title:
      (typeof args.title === 'string' && args.title) ||
      moving?.title ||
      (typeof args.matchTitle === 'string' ? args.matchTitle : 'the meeting'),
    startsAt,
    endsAt: typeof args.endsAt === 'string' ? args.endsAt : null,
    location: newPlace || moving?.location || null,
    ...(keepsPlace && moving
      ? { locationLat: moving.locationLat ?? null, locationLng: moving.locationLng ?? null }
      : {}),
  };

  const slotPrefs = availabilityPrefs(profile);
  const verdict = await reviewSchedule(
    proposed,
    known,
    timeZone,
    movingId,
    now,
    slotPrefs,
    args.confirmedTight === true,
  );
  // The user wants this one at that time (more urgent, or "put it there", or
  // "move the other one"): the overlap is the plan, not a reason to refuse.
  // The whole plan is prepared HERE, in one go — this entry at its time and the
  // entry in its way moved to the nearest free slot — so it never depends on her
  // making a second call (in a live session each call is its own request, and
  // the second half used to be refused for want of an hour). A clash that also
  // makes a journey impossible is still refused below.
  if (!verdict.ok && verdict.reason === 'clash' && !verdict.travel) {
    const inWay = snapshot.events.find(
      (e) => e.title === verdict.clashWith && e.id !== movingId && !e.id.startsWith(PENDING_ID),
    );
    const wants =
      args.confirmedClash === true ||
      (inWay ? userGivesWay(said, action.tool, inWay.title) : false);
    if (wants) {
      const booked: VoiceAction = { tool: action.tool, arguments: { ...args, confirmedClash: true } };
      const move = inWay
        ? await suggestMoveFor(
            inWay,
            proposed,
            known,
            movingId,
            timeZone,
            now,
            slotPrefs,
            language,
            verdict.durationMinutes,
            moveWishes(said, inWay, timeZone),
          )
        : null;
      if (!move) {
        // Nowhere for the other one to go: only an explicit "put it there
        // anyway" books it on top; a priority alone falls through to plan B.
        if (args.confirmedClash === true) return null;
      } else {
        const moveAction: VoiceAction = { tool: 'update_event', arguments: { ...move.updateArguments } };
        const newSpoken = spokenField(language, timeZone, startsAt).spoken;
        const sentence =
          language === 'he'
            ? `${proposed.title}${newSpoken ? ` ב${newSpoken}` : ''}, ואת ${move.title} אני מזיזה ל${move.sameDay ? '' : `${move.weekday ?? ''} ב`}${move.spoken ?? move.when}. לאשר הכל?`
            : undefined;
        return {
          action: booked,
          extra: [moveAction],
          result: JSON.stringify({
            ok: true,
            planPrepared: true,
            prepared: [
              { what: 'new', title: proposed.title, startsAt, ...(newSpoken ? { spoken: newSpoken } : {}) },
              {
                what: 'moved',
                id: move.id,
                title: move.title,
                from: move.currentSpoken ?? move.currentStartsAt,
                startsAt: move.startsAt,
                ...(move.spoken ? { spoken: move.spoken } : {}),
                when: move.when,
              },
            ],
            instruction:
              `The WHOLE plan is already on the approval card: "${proposed.title}" at the time the user asked AND "${move.title}" moved out of its way. ` +
              'Do NOT call update_event for it yourself and do NOT ask anything step by step. Say it in ONE sentence and ask once' +
              (sentence ? `, in Hebrew like this: "${sentence}"` : ' to approve it all') +
              '. If the user wants it otherwise ("later", "after twelve", another hour), call update_event for that entry with the time they said — it replaces the row on the card; the rest of the plan stays.',
          }),
        };
      }
    }
  }
  if (verdict.ok) {
    if (!verdict.legs?.length) return null;
    // The booking goes through exactly as it would have; only what she hears
    // back grows. Without this a fitting journey was never mentioned, and the
    // person was left to work out the drive to Haifa for themselves.
    const travel = verdict.legs.map((l) => {
      const spare = l.availableMinutes - l.neededMinutes;
      return {
        from: l.fromPlace,
        to: l.toPlace,
        fromTitle: l.fromTitle,
        toTitle: l.toTitle,
        neededMinutes: l.neededMinutes,
        availableMinutes: l.availableMinutes,
        spareMinutes: spare,
        drive: spokenDuration(l.neededMinutes),
        spare: spokenDuration(spare),
        basis: l.basis === 'route' ? 'google_route' : 'estimate',
        tight: spare < TIGHT_SPARE_MINUTES,
      };
    });
    return {
      action,
      result: JSON.stringify({
        ok: true,
        travel,
        instruction:
          'It is booked. Also mention the journey in one short sentence, using the drive and spare wording given: ' +
          '"the drive from <from> to <to> takes <drive>, so you\'ll have <spare> spare". ' +
          'When basis is "estimate" the minutes are only a straight-line minimum, not a route: give no drive time and no spare time, ' +
          'say only that the journey from <from> to <to> should fit but traffic is unknown, so check it before leaving. ' +
          'When tight is true, say it is tight. Do not add numbers of your own.',
      }),
    };
  }

  // The same times the screen shows, with the words to say them: a user in the
  // car hears "ten thirty, or two" — "other times are on screen" tells them nothing.
  const alternatives = verdict.options.slice(0, 3).map((iso) => ({
    startsAt: iso,
    when: localWhen(iso, timeZone, now),
    ...spokenField(language, timeZone, iso),
  }));

  const offer: VoiceAction = {
    tool: 'offer_times',
    arguments: {
      reason: verdict.reason,
      title: proposed.title,
      requestedAt: startsAt,
      durationMinutes: verdict.durationMinutes,
      ...(proposed.location ? { location: proposed.location } : {}),
      ...(verdict.reason === 'clash'
        ? { clashWith: verdict.clashWith }
        : verdict.reason === 'travel'
          ? { travel: verdict.travel }
          : { neighbour: verdict.neighbour }),
      options: verdict.options,
    },
  };

  if (verdict.reason === 'tight') {
    const n = verdict.neighbour;
    const where = n.place
      ? `"${n.title}" is in ${n.place} but this meeting has no place`
      : `nobody knows where "${n.title}" is`;
    const gap =
      n.side === 'after'
        ? `it would start ${n.gapMinutes} minutes after "${n.title}" ends`
        : `it would end ${n.gapMinutes} minutes before "${n.title}" starts`;
    return {
      action: offer,
      result: JSON.stringify({
        ok: false,
        needsConfirmation: true,
        error: `Not scheduled yet: ${gap}, and ${where}, so the journey between them cannot be worked out.`,
        offeredCount: verdict.options.length,
        ...(alternatives.length > 0 ? { alternatives } : {}),
        instruction:
          `Do not book it on your own. Tell the user in one sentence that ${gap} and that you do not know how far apart they are, then ask: book it anyway, or take one of the roomier times? ` +
          'Only if they clearly say to book it anyway, call the same tool again with the same arguments plus confirmedTight: true. ' +
          (alternatives.length > 0 ? ALTERNATIVES_ALOUD : 'Nothing roomier is free that day.'),
      }),
    };
  }

  const impossibleLeg = (t: TravelLeg) =>
    `They would be at "${t.fromTitle}" in ${t.fromPlace} and could not reach ${t.toPlace} in ${t.availableMinutes} minutes — it needs at least ${t.neededMinutes}.`;
  // A clash can come with an impossible journey as well; both are said, so
  // the next time she offers is not one the journey rules out.
  const because =
    verdict.reason === 'clash'
      ? `"${verdict.clashWith}" is already at that time.` +
        (verdict.travel ? ` Also: ${impossibleLeg(verdict.travel)}` : '')
      : impossibleLeg(verdict.travel);

  // A clash: give the model both sides' priorities (an event has none of its
  // own, so its note and title are read) so it can recommend which one should
  // give way. It still moves nothing itself.
  const clashing =
    verdict.reason === 'clash'
      ? snapshot.events.find((e) => e.title === verdict.clashWith && e.id !== movingId)
      : undefined;
  const movingRow = movingId ? snapshot.events.find((e) => e.id === movingId) : undefined;
  const priorities = clashing
    ? clashPriorities(
        priorityFacts({ title: clashing.title, note: clashing.note, location: clashing.location }, 'event'),
        priorityFacts(
          {
            title: proposed.title,
            note: typeof args.note === 'string' ? args.note : movingRow?.note,
            location: proposed.location,
          },
          'event',
        ),
      )
    : null;

  // A plain clash is not a question to put to the user step by step: the whole
  // plan is worked out here — where the clashing entry can go — and handed over
  // to be prepared in this same turn.
  if (clashing && verdict.reason === 'clash') {
    const suggestedMove = await suggestMoveFor(
      clashing,
      proposed,
      known,
      movingId,
      timeZone,
      now,
      slotPrefs,
      language,
      verdict.durationMinutes,
    );
    return {
      action: offer,
      result: JSON.stringify({
        ok: false,
        error: `Not scheduled yet. ${because}`,
        offeredCount: verdict.options.length,
        ...(alternatives.length > 0 ? { alternatives } : {}),
        ...(suggestedMove ? { suggestedMove } : {}),
        ...(priorities ?? {}),
        instruction: clashPlanInstruction(
          proposed.title,
          clashing.title,
          alternatives,
          suggestedMove,
          action.tool,
          priorities !== null,
        ),
      }),
    };
  }

  return {
    action: offer,
    result: JSON.stringify({
      ok: false,
      error: `Not scheduled. ${because}`,
      offeredCount: verdict.options.length,
      ...(alternatives.length > 0 ? { alternatives } : {}),
      ...(priorities ?? {}),
      instruction:
        alternatives.length > 0
          ? `Say briefly why it does not work. ${ALTERNATIVES_ALOUD}`
          : 'Say briefly why it does not work, and that nothing else is free — ask what they want to do.',
    }),
  };
}


/** Ids given to entries the card is about to create, so they can stand in the calendar. */
const PENDING_ID = 'pending:';

/**
 * The calendar as it will be once the card is approved: waiting moves and
 * deletions applied, waiting new entries added. A row the current call
 * replaces — the same entry moved again, or the same new entry prepared again —
 * is left out, so a revision is never checked against its own earlier draft.
 */
export function withPending(snapshot: Snapshot, pending: VoiceAction[], current: VoiceAction): Snapshot {
  if (pending.length === 0) return snapshot;
  const curId = typeof current.arguments.id === 'string' ? current.arguments.id : null;
  const curTitle = current.tool === 'create_event' ? createKey(current.arguments) : null;
  let events = snapshot.events.slice();
  pending.forEach((p, i) => {
    const a = p.arguments ?? {};
    const id = typeof a.id === 'string' ? a.id : null;
    if (p.tool === 'create_event') {
      if (curTitle && createKey(a) === curTitle) return;
      if (typeof a.startsAt !== 'string' || typeof a.title !== 'string') return;
      events.push({
        id: `${PENDING_ID}${i}`,
        title: a.title,
        startsAt: a.startsAt,
        endsAt: typeof a.endsAt === 'string' ? a.endsAt : null,
        location: typeof a.location === 'string' ? a.location : null,
      } as Snapshot['events'][number]);
      return;
    }
    if (!id || id === curId) return;
    if (p.tool === 'delete_event') {
      events = events.filter((e) => e.id !== id);
    } else if (p.tool === 'update_event') {
      events = events.map((e) => {
        if (e.id !== id) return e;
        const startsAt = typeof a.startsAt === 'string' ? a.startsAt : e.startsAt;
        let endsAt = typeof a.endsAt === 'string' ? a.endsAt : e.endsAt ?? null;
        // A new start with no new end keeps the entry's length.
        if (typeof a.startsAt === 'string' && typeof a.endsAt !== 'string' && e.endsAt) {
          const len = Date.parse(e.endsAt) - Date.parse(e.startsAt);
          if (Number.isFinite(len) && len > 0) endsAt = new Date(Date.parse(startsAt) + len).toISOString();
        }
        return {
          ...e,
          startsAt,
          endsAt,
          ...(typeof a.title === 'string' && a.title ? { title: a.title } : {}),
          ...(typeof a.location === 'string' ? { location: a.location } : {}),
        };
      });
    }
  });
  return { ...snapshot, events };
}

function titleKey(v: unknown): string {
  return typeof v === 'string' ? v.trim().toLowerCase().replace(/\s+/g, ' ') : '';
}

/** A new entry is "the same one again" by title AND day — a weekly workout is not one entry. */
function createKey(args: Record<string, unknown>): string {
  const day = typeof args.startsAt === 'string' ? args.startsAt.slice(0, 10) : '';
  return `${titleKey(args.title)}|${day}`;
}

/**
 * Adds a prepared change, replacing an earlier one for the same entry: the
 * last word on where Yaron goes is the one that stands.
 */
function pushReplacing(actions: VoiceAction[], next: VoiceAction): void {
  const id = typeof next.arguments.id === 'string' ? next.arguments.id : null;
  const sameEntry = (a: VoiceAction) =>
    (id !== null &&
      a.arguments.id === id &&
      ['update_event', 'delete_event'].includes(a.tool) &&
      ['update_event', 'delete_event'].includes(next.tool)) ||
    (next.tool === 'create_event' && a.tool === 'create_event' && createKey(a.arguments) === createKey(next.arguments));
  const at = actions.findIndex(sameEntry);
  if (at >= 0) actions.splice(at, 1);
  actions.push(next);
}

/** Words that say the new one wins: it is urgent or more important, or goes instead. */
const PRIORITY_WORDS =
  /(דחו[פף]|יותר חשוב|חשוב(?:ה)? יותר|עדיפות|קודם כל|במקום|על חשבון|urgent|more important|priority|instead)/i;
/** Words that ask for the other one to make room. */
const MOVE_OTHER_WORDS =
  /(תזיז|להזיז|תעביר|להעביר|תדח|לדחות|תקדימ|להקדים|\bmove\b|\bpush\b|\bbump\b|reschedule)/i;
/** Words in a title that do not say which one it is. */
const GENERIC_TITLE_WORDS = new Set(['פגישה', 'פגישת', 'עם', 'של', 'שיחה', 'meeting', 'with', 'call', 'the']);

/** Whether what the user said names this entry ("ירון" for "פגישה עם ירון זאבי"). */
function mentionsEntry(said: string, title: string): boolean {
  const hay = said.toLowerCase();
  return title
    .toLowerCase()
    .split(/[\s,.\-–—'"״׳]+/)
    .filter((w) => w.length >= 2 && !GENERIC_TITLE_WORDS.has(w))
    .some((w) => hay.includes(w.replace(/^[והבלמש](?=\S{3,})/, '')) || hay.includes(w));
}

/**
 * Whether the user's own words already decide a clash in favour of the new
 * entry: it is urgent or more important, or they said to move the other one.
 * Moving an entry is itself a "move" — so for a move, "move" counts only when
 * the entry in the way is the one named.
 */
export function userGivesWay(said: string | undefined, tool: string, inWayTitle: string): boolean {
  if (!said?.trim()) return false;
  if (PRIORITY_WORDS.test(said)) return true;
  if (!MOVE_OTHER_WORDS.test(said)) return false;
  return tool === 'create_event' || mentionsEntry(said, inWayTitle);
}

interface MoveWishes {
  /** "a bit later": not before where it is now. */
  laterOnly?: boolean;
  /** "after twelve": not before this instant. */
  notBefore?: number;
}

/** "later", "after twelve" — what the user said about where the other one goes. */
function moveWishes(said: string | undefined, entry: Snapshot['events'][number], zone: string): MoveWishes {
  if (!said) return {};
  const wishes: MoveWishes = {};
  if (/(מאוחר|יותר מאוחר|אחר כך|\blater\b)/i.test(said)) wishes.laterOnly = true;
  const m = said.match(/(?:אחרי|מאחרי|after)\s*(?:ה[-־]?|ה)?\s*(\d{1,2})(?::(\d{2}))?/i);
  if (m) {
    let hour = Number(m[1]);
    const minute = m[2] ? Number(m[2]) : 0;
    const start = Date.parse(entry.startsAt);
    if (Number.isFinite(start) && hour >= 0 && hour <= 23) {
      const entryHour = Number(
        new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', hour12: false }).format(new Date(start)),
      );
      // "after one" said about an afternoon is 13:00, not one at night.
      if (hour < 12 && hour + 12 > entryHour && hour < entryHour) hour += 12;
      const [y, mo, d] = today(zone, start).split('-').map(Number);
      const at = fromLocal(y!, mo!, d!, hour, minute, zone);
      if (Number.isFinite(at)) {
        wishes.notBefore = at;
        wishes.laterOnly = true;
      }
    }
  }
  return wishes;
}

/** Where a clashing entry can go: the slot nearest to where it is that fits it and the new entry. */
interface SuggestedMove {
  id: string;
  title: string;
  currentStartsAt: string;
  currentSpoken?: string;
  startsAt: string;
  endsAt: string;
  spoken?: string;
  /** "today 14:00", "tomorrow 09:30" — for a reply that is not Hebrew. */
  when: string;
  sameDay: boolean;
  /** The weekday it lands on, when that is not the same day. */
  weekday?: string;
  /** Exactly the arguments for the update_event that prepares the move. */
  updateArguments: Record<string, unknown>;
}

/**
 * Works out, in code, where the entry that is in the way should go so the new
 * one can have its time: the nearest free slot of the same length that day,
 * else the next day (findFreeSlots ranks by real closeness, so the same day
 * wins while it has room). The new entry counts as busy — otherwise the
 * suggestion could land on top of it — and each candidate is put through the
 * same journey check any booking gets. Returns null when the week has no room.
 */
async function suggestMoveFor(
  clashing: Snapshot['events'][number],
  proposed: ProposedEvent,
  known: KnownEvent[],
  movingId: string | undefined,
  zone: string,
  now: number,
  prefs: ReturnType<typeof availabilityPrefs>,
  language: string,
  newMinutes: number,
  wishes: MoveWishes = {},
): Promise<SuggestedMove | null> {
  const start = Date.parse(clashing.startsAt);
  if (!Number.isFinite(start)) return null;
  const endRaw = clashing.endsAt ? Date.parse(clashing.endsAt) : Number.NaN;
  const minutes = Number.isFinite(endRaw) && endRaw > start ? Math.round((endRaw - start) / 60_000) : 60;

  const newStart = Date.parse(proposed.startsAt);
  const others: KnownEvent[] = known.filter((e) => e.id !== clashing.id && e.id !== movingId);
  others.push({
    id: '__new',
    title: proposed.title,
    startsAt: proposed.startsAt,
    endsAt: new Date(newStart + newMinutes * 60_000).toISOString(),
    location: proposed.location ?? null,
    locationLat: proposed.locationLat ?? null,
    locationLng: proposed.locationLng ?? null,
  });

  // Candidates are looked for with half an hour of air around every entry (the
  // questionnaire's buffer counts towards it): a slot touching an entry whose
  // place is unknown would only be refused as "tight" when she prepares it.
  const airMs = Math.max(0, UNKNOWN_PLACE_MINUTES - (prefs?.bufferMinutes ?? 0)) * 60_000;
  const padded = others.map((e) => {
    const s = Date.parse(e.startsAt);
    const eRaw = e.endsAt ? Date.parse(e.endsAt) : Number.NaN;
    const eEnd = Number.isFinite(eRaw) && eRaw > s ? eRaw : s + 60 * 60_000;
    return Number.isFinite(s)
      ? { ...e, startsAt: new Date(s - airMs).toISOString(), endsAt: new Date(eEnd + airMs).toISOString() }
      : e;
  });
  const found = findFreeSlots(clashing.startsAt, minutes, padded, zone, 12, now, prefs);
  // "Later" / "after twelve": only slots from there on, while there are any.
  const floor = Math.max(wishes.laterOnly ? start : -Infinity, wishes.notBefore ?? -Infinity);
  const wished = Number.isFinite(floor) ? found.filter((c) => Date.parse(c) >= floor) : found;
  const pool = wished.length > 0 ? wished : found;
  if (pool.length === 0) return null;
  let pick: string | null = null;
  for (const candidate of pool) {
    const verdict = await reviewSchedule(
      {
        title: clashing.title,
        startsAt: candidate,
        endsAt: new Date(Date.parse(candidate) + minutes * 60_000).toISOString(),
        location: clashing.location ?? null,
        locationLat: clashing.locationLat ?? null,
        locationLng: clashing.locationLng ?? null,
      },
      others,
      zone,
      undefined,
      now,
      prefs,
      false,
    );
    if (verdict.ok) {
      pick = candidate;
      break;
    }
  }
  // None passes the journey check: still the nearest free slot, said as a
  // proposal — the user corrects it.
  const startsAt = pick ?? pool[0]!;
  const endsAt = new Date(Date.parse(startsAt) + minutes * 60_000).toISOString();
  const sameDay = today(zone, Date.parse(startsAt)) === today(zone, start);
  const was = spokenField(language, zone, clashing.startsAt).spoken;
  return {
    id: clashing.id,
    title: clashing.title,
    currentStartsAt: clashing.startsAt,
    ...(was ? { currentSpoken: was } : {}),
    startsAt,
    endsAt,
    ...spokenField(language, zone, startsAt),
    when: localWhen(startsAt, zone, now),
    sameDay,
    ...(sameDay ? {} : { weekday: weekdayWord(language, zone, Date.parse(startsAt)) }),
    updateArguments: {
      id: clashing.id,
      matchTitle: clashing.title,
      startsAt,
      endsAt,
      confirmedTime: true,
      // A fallback that sits tight against a neighbour of unknown place is part of
      // the plan she says aloud; the user approves it, so it is not asked again.
      ...(pick ? {} : { confirmedTight: true }),
    },
  };
}

/**
 * What she is told on a clash: prepare the WHOLE plan now, say it in one
 * sentence, ask once. No question about each step — the user corrects the plan
 * ("לא, תעשי אחרת") if something does not suit them.
 */
function clashPlanInstruction(
  newTitle: string,
  oldTitle: string,
  alternatives: Array<{ startsAt: string; spoken?: string }>,
  move: SuggestedMove | null,
  tool: string,
  hasPriorities: boolean,
): string {
  const parts: string[] = [
    'DO NOT ASK QUESTIONS ABOUT THIS ONE STEP AT A TIME. Prepare the whole plan on the approval card in THIS turn, say it in ONE sentence and ask once "לאשר הכל?". Do not ask which one gives way and do not ask where to put it: choose, prepare, and let the user correct you ("לא, תעשי אחרת") — then redo the plan their way, again in one go.',
  ];
  if (move) {
    parts.push(
      `PLAN A — when the user said "${newTitle}" is more urgent or more important, or wants it at that time, or said to move "${oldTitle}" (also when the recommendation favours the new one): ` +
        `(1) call ${tool} again with the same arguments plus confirmedClash: true; ` +
        `(2) call update_event with exactly suggestedMove.updateArguments (it moves "${oldTitle}" to ${move.spoken ?? move.when}${move.sameDay ? '' : `, ${move.when}`}); ` +
        `(3) say ONE sentence for the whole plan, each time as its \`spoken\` word for word — "${newTitle} בשעה שביקשת, ו${oldTitle} עובר ל…. לאשר הכל?"${move.sameDay ? '' : ` — and name the day ("${move.weekday ?? ''}"), it is not the same day`}.`,
    );
  } else {
    parts.push(`There is no free slot for "${oldTitle}" in the coming days, so it cannot be moved: use PLAN B only.`);
  }
  const alt = alternatives[0];
  parts.push(
    `PLAN B — the default when the user gave no priority, or said "${oldTitle}" stays: leave "${oldTitle}" alone and call ${tool} for "${newTitle}" at the nearest free time` +
      (alt
        ? ` (alternatives[0]: ${alt.spoken ?? alt.startsAt}, startsAt ${alt.startsAt}; keep its title, place and length)`
        : ' (nothing is free this week: say so plainly and ask what to do)') +
      `. Say ONE sentence — "${oldTitle} נשאר, ו${newTitle} ב…. לאשר?" — and wait for the answer.`,
  );
  if (hasPriorities) {
    parts.push(
      'Choosing between the plans when the user gave no priority: use `priorities` and `recommendation` — say in the same one sentence which of the two you would keep and which moves, by priority and then flexibility, as the plan you prepared (it still waits for their approval).',
    );
  }
  parts.push(
    'Change nothing the plan does not name and never invent entries. Everything waits on the approval card until the user approves it all. The other `alternatives` are on screen if the user prefers another time.',
  );
  return parts.join(' ');
}


/** The words on the day and week summary cards, in the conversation's language. */
function cardWords(language: string) {
  const he = language === 'he';
  return {
    today: he ? 'היום' : 'Today',
    thisWeek: he ? 'השבוע' : 'This week',
    doneToday: he ? 'בוצע היום' : 'Done today',
    done: he ? 'בוצע' : 'Done',
    open: he ? 'פתוחות' : 'Open',
    spent: he ? 'הוצאות' : 'Spent',
    earned: he ? 'הכנסות' : 'Earned',
    balance: he ? 'מאזן' : 'Balance',
    finishedToday: (n: number) => (he ? (n === 1 ? 'סיימת משימה אחת היום' : `סיימת ${n} משימות היום`) : `Finished ${n} today`),
    finishedWeek: (n: number) => (he ? (n === 1 ? 'סיימת משימה אחת השבוע' : `סיימת ${n} משימות השבוע`) : `Finished ${n} this week`),
    openList: (n: number, titles: string) => (he ? `${n === 1 ? 'משימה אחת פתוחה' : `${n} משימות פתוחות`}: ${titles}` : `${n} open: ${titles}`),
    tomorrow: (hhmm: string, title: string) => (he ? `מחר מתחילים ב-${hhmm} — ${title}` : `Tomorrow kicks off ${hhmm} — ${title}`),
    biggest: (cat: string, sum: string) => (he ? `ההוצאה הגדולה: ${cat} ${sum}` : `Biggest spend: ${cat} ${sum}`),
    packed: (days: string) => (he ? `ימים עמוסים: ${days}` : `Packed: ${days}`),
    next: (title: string) => (he ? `הבא בתור: ${title}` : `Next up: ${title}`),
    day: (date: string, zone: string) =>
      new Intl.DateTimeFormat(he ? 'he-IL' : 'en-US', { timeZone: zone, weekday: 'long', day: 'numeric', month: 'numeric' }).format(
        new Date(`${date}T12:00:00Z`),
      ),
  };
}

/** An amount on a card: "₪120" for shekels in Hebrew, "120 ILS" otherwise. */
function cardMoney(n: number, currency: string | null | undefined, language: string): string {
  const v = Math.round(n * 100) / 100;
  if (currency === 'ILS' && language === 'he') return `₪${v.toLocaleString('he-IL')}`;
  return currency ? `${v} ${currency}` : String(v);
}

/** Titles are compared as a person would hear them, not byte for byte. */
/**
 * "2 h 15 min" for 135. Tool results hand her a duration already in hours:
 * given "about 135 minutes" she said "an hour and a quarter" out loud, and
 * spoken arithmetic is not something to leave to the model.
 */
function spokenDuration(minutes: number): string {
  const m = Math.max(0, Math.round(minutes));
  const h = Math.floor(m / 60);
  const r = m % 60;
  if (h === 0) return `${r} min`;
  return r === 0 ? `${h} h` : `${h} h ${r} min`;
}

/**
 * "today 19:00", "tomorrow 18:00", "Friday, Nov 13, 09:30" — an instant the
 * way she should say it. Results used to carry bare UTC ISO strings, and
 * converting "2026-11-11T17:00:00.000Z" in her head she called tonight's
 * workout tomorrow's.
 */
function localWhen(iso: string, zone: string, nowMs: number): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d);
  const on = today(zone, d.getTime());
  if (on === today(zone, nowMs)) return `today ${time}`;
  if (on === today(zone, nowMs + 24 * 60 * 60 * 1000)) return `tomorrow ${time}`;
  const date = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    weekday: 'long',
    month: 'short',
    day: 'numeric',
  }).format(d);
  return `${date}, ${time}`;
}

function normalizeTitle(title: string): string {
  return title.trim().replace(/\s+/g, ' ').toLocaleLowerCase();
}

/**
 * Validates one tool call. Returns the action to send to the device, plus the
 * result string the model sees next round.
 *
 * Exported for tests: this is the gate every hallucinated id, bogus argument
 * and duplicate has to fail at, and it is worth checking without paying for a
 * round trip to the model to get here.
 */
export function collectAction(
  name: string,
  rawArguments: string,
  snapshot: Snapshot,
  timezone: string,
): { action: VoiceAction | null; result: string } {
  if (!isActionName(name)) {
    logger.warn({ name }, 'voice agent invoked an unknown tool');
    return { action: null, result: JSON.stringify({ ok: false, error: `Unknown tool ${name}` }) };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawArguments || '{}');
  } catch {
    return { action: null, result: JSON.stringify({ ok: false, error: 'Arguments were not JSON' }) };
  }

  const validated = ARG_SCHEMAS[name].safeParse(parsed);
  if (!validated.success) {
    return {
      action: null,
      result: JSON.stringify({ ok: false, error: 'Invalid arguments', issues: validated.error.issues }),
    };
  }

  // An id the model made up matches nothing the device sent us. Refusing here
  // is what stops a hallucinated id from deleting a real row.
  const source = ID_SOURCE[name];
  if (source) {
    const { id, matchTitle } = validated.data as { id: string; matchTitle: string };
    const row = rowsOf(snapshot, source).find((r) => r.id === id);
    if (!row) {
      logger.warn({ name, id }, 'voice agent referenced an id outside the snapshot');
      return {
        action: null,
        result: JSON.stringify({
          ok: false,
          found: false,
          error: 'No entry with that id. Nothing was changed.',
          instruction: NOT_FOUND_INSTRUCTION,
        }),
      };
    }
    // The agenda shows a shopping row as "ביצים (12)", so a title repeated
    // from it can carry the quantity; that is still the same row.
    const withoutQuantity = matchTitle.replace(/\s*\([^()]*\)\s*$/, '');
    if (
      normalizeTitle(row.title) !== normalizeTitle(matchTitle) &&
      normalizeTitle(row.title) !== normalizeTitle(withoutQuantity)
    ) {
      logger.warn({ name, id }, 'voice agent named an entry it did not identify');
      return {
        action: null,
        result: JSON.stringify({
          ok: false,
          found: false,
          error: `Entry ${id} is titled "${row.title}", not "${matchTitle}". Nothing was changed.`,
          instruction: NOT_FOUND_INSTRUCTION,
        }),
      };
    }
  }

  const args = validated.data as Record<string, unknown>;

  // Marking paid something that is already paid would put the money in twice.
  if (name === 'mark_paid') {
    const already = reviewMarkPaid(snapshot, String(args.id));
    if (already) return { action: null, result: already };
  }

  if (alreadyOnAgenda(name, args, snapshot, timezone)) {
    logger.warn(
      { name, title: args.title ?? args.name },
      'voice agent tried to re-add an existing entry',
    );
    return {
      action: null,
      result: JSON.stringify({
        ok: false,
        error:
          name === 'add_shopping_item'
            ? `"${args.name}" is already on the shopping list. Say so rather than adding it again.`
            : `"${args.title}" is already on the agenda for that day. Mention it rather than adding it again.`,
      }),
    };
  }

  return {
    action: { tool: name, arguments: args },
    result: JSON.stringify({ ok: true }),
  };
}
