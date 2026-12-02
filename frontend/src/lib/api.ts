import AsyncStorage from '@react-native-async-storage/async-storage';

import {
  cancelAllReminders,
  cancelReminder,
  fireFreedTimeNotice,
  refreshLateNudges,
  scheduleEventReminder,
  scheduleTaskReminder,
} from './notifications';
import { guessCategory, HISTORY_CAP, normalizeName, type ShoppingHistory } from './shopping';
import { missingRecurring, type Budgets, type MonthBudgets } from './finance';
import { getVoiceLanguage } from './i18n';
import { storedAlertLevel, type AlertLevel } from './alertLevel';
import type { Project, TaskPriority } from './projects';
import { shiftExtraReminders, type ExtraReminder } from './prep';

import { resolvePlacePoint } from './places';
import {
  applyDefPatch,
  dayKey,
  planSeriesDelete,
  planSeriesEdit,
  planTopUp,
  type EventEdit,
  type Recurrence,
  type SeriesDef,
  type SeriesScope,
} from './series';

let geofenceRefresh: (() => void) | null = null;
function triggerGeofenceRefresh() {
  if (!geofenceRefresh) {
    try {
      const mod = require('./geofencing') as { refreshGeofences: () => Promise<void> };
      geofenceRefresh = () => void mod.refreshGeofences();
    } catch {
      geofenceRefresh = () => {};
    }
  }
  geofenceRefresh();
}

// Local-only data layer. Everything lives in AsyncStorage on the device —
// there is no server, no network, and no account.
//
// The method names and return shapes mirror the REST API this replaced, so the
// screens did not have to change how they call it. Reads that were `GET /x`
// are now a JSON parse; writes that were `POST /x` are a read-modify-write.
//
// Identity: a device-scoped uuid generated on first launch. It exists so rows
// have a stable owner if data is ever synced; nothing authenticates.

const KEYS = {
  tasks: '@pa/tasks',
  events: '@pa/events',
  notes: '@pa/notes',
  shopping: '@pa/shopping',
  money: '@pa/money',
  debts: '@pa/debts',
  shopHistory: '@pa/shopHistory',
  priceFactor: '@pa/priceFactor',
  budgets: '@pa/budgets',
  // The overall budget per month, `{ 'YYYY-MM': amount }`. Its own key: the
  // `budgets` object above is a limit per expense category and is iterated as
  // such everywhere, so a total filed under a made-up category would leak into
  // every category list — and it could not be per month.
  monthBudgets: '@pa/monthBudgets',
  chat: '@pa/chat',
  /** Repeating events: one definition per series (see lib/series.ts). */
  series: '@pa/series',
  /** Projects: a plan whose tasks wait on each other (see lib/projects.ts). */
  projects: '@pa/projects',
  user: '@pa/user',
  seeded: '@pa/seeded',
  seededWeek: '@pa/seededWeek',
} as const;

async function readList<T>(key: string): Promise<T[]> {
  try {
    const raw = await AsyncStorage.getItem(key);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    // Corrupt payload — start clean rather than failing every read.
    return [];
  }
}

async function writeList<T>(key: string, rows: T[]): Promise<void> {
  await AsyncStorage.setItem(key, JSON.stringify(rows));
  // Any change to the calendar can add or drop a "still in the meeting?"
  // nudge (a meeting ended, moved or deleted, a next one added): one place
  // that sees every write, so none is missed.
  if (key === KEYS.events) lateNudgesSoon();
}

let lateTimer: ReturnType<typeof setTimeout> | null = null;
/** Recomputes the late nudges once the burst of writes is over. */
function lateNudgesSoon(): void {
  if (lateTimer) clearTimeout(lateTimer);
  lateTimer = setTimeout(() => {
    lateTimer = null;
    void refreshLateNudgesNow();
  }, 400);
}

/** The late nudges for the calendar as it is stored. Also called at launch. */
export async function refreshLateNudgesNow(): Promise<void> {
  try {
    const rows = await readList<Event>(KEYS.events);
    await refreshLateNudges(rows);
  } catch {
    /* best effort: a missed nudge, never a failed save */
  }
}

/** Kept so screens can keep catching a typed error. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }

  /** Always false now: there is nothing to sign in to. */
  get isAuthError(): boolean {
    return false;
  }
}

// ── Types (unchanged from the shape the screens were written against) ──

export type User = {
  id: string;
  email: string;
  name: string;
  language: 'he' | 'en';
  timezone: string;
  createdAt?: string;
};

export type Task = {
  id: string;
  title: string;
  notes: string | null;
  startAt: string | null;
  dueAt: string | null;
  isDone: boolean;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  /**
   * How many times this task's due date was moved later. Bumps on every
   * `updateTask` where `dueAt` is strictly later than the previous one.
   * Lets the agent recognise a task that keeps slipping and nudge rather
   * than silently re-schedule it again.
   */
  postponeCount?: number;
  /** The last time the user pushed this task later. ISO-8601. */
  lastPostponedAt?: string | null;
  /**
   * Priority as a field of its own. Tasks saved before it existed carry it as
   * a "[High] " prefix in `notes` instead; read either through `taskPriority`.
   */
  priority?: TaskPriority | null;
  /** The project this task belongs to (`@pa/projects`), if any. */
  projectId?: string;
  /** Ids of the tasks that must be done before this one can start. */
  dependsOn?: string[];
  /** How long the work takes; a due set by a plan is the end of that block. */
  durationMinutes?: number;
  /**
   * The place an errand belongs to ("the pharmacy on Herzl"), as the user said
   * it. The assistant uses it to fit the errand into a day's route, next to a
   * meeting that is close by (fit_errands).
   */
  locationHint?: string;
  /** How hard its reminder rings (alertLevel.ts). Absent is normal. */
  alertLevel?: AlertLevel;
};

export type { Project } from './projects';

export type Event = {
  id: string;
  title: string;
  note: string | null;
  /** Where it happens, as typed. Used to check a journey is possible. */
  location: string | null;
  /**
   * Where `location` was resolved to, once, right after it was saved (see
   * `ensureEventCoords`). Every travel check, reminder, geofence and the
   * server's own checks use these instead of geocoding the text again.
   * Cleared whenever `location` changes. Absent on events from older builds.
   */
  locationLat?: number | null;
  locationLng?: number | null;
  locationPlaceId?: string | null;
  startsAt: string;
  endsAt: string;
  /** When the user marked the event as finished, if before the planned end. */
  endedAt: string | null;
  reminderMinutesBefore: number | null;
  /**
   * Reminders on top of the ordinary one — "time to get ready", "time to
   * leave", or the user's own. Device-side only, like every reminder: each is
   * a local notification (notifications.ts), rescheduled whenever the event
   * is saved, shifted with the event when it moves, and cancelled with it.
   */
  extraReminders?: ExtraReminder[];
  /**
   * How hard its reminders ring (alertLevel.ts). Absent is normal; the "time
   * to leave" one is never quieter than important.
   */
  alertLevel?: AlertLevel;
  /** Set on every occurrence of a repeating event; they share one id. */
  seriesId?: string;
  /** How the series repeats — a copy on each occurrence, so it can be shown without a lookup. */
  recurrence?: Recurrence;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
};

/** A filed note — free text with nothing to do and nothing to schedule. */
export type Note = {
  id: string;
  text: string;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
};

// ── Shopping ────────────────────────────────────────────────────────────────

/** Aisles, roughly in the order a supermarket is walked. */
export const SHOPPING_CATEGORIES = [
  'produce',
  'dairy',
  'meat',
  'bakery',
  'cleaning',
  'pharmacy',
  'other',
] as const;

export type ShoppingCategory = (typeof SHOPPING_CATEGORIES)[number];

/** One line on the shopping list. Only `name` is ever required. */
export type ShoppingItem = {
  id: string;
  name: string;
  /** Free text — "2", "500g", "a couple" — because that is how people shop. */
  quantity: string | null;
  note: string | null;
  category: ShoppingCategory | null;
  isBought: boolean;
  /**
   * The event this was added for, when the assistant put both on the list in
   * one request ("dinner on Friday" and its groceries). Deleting that event
   * makes her ask whether to take these off too.
   */
  forEventId?: string;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
};

// ── Money ───────────────────────────────────────────────────────────────────

export const INCOME_CATEGORIES = ['salary', 'business', 'refund', 'gift', 'other'] as const;
export type IncomeCategory = (typeof INCOME_CATEGORIES)[number];

export const EXPENSE_CATEGORIES = [
  'shopping',
  'food',
  'housing',
  'bills',
  'transport',
  'health',
  'fun',
  'other',
] as const;
export type ExpenseCategory = (typeof EXPENSE_CATEGORIES)[number];

/**
 * Money in or money out. One row type rather than two tables: the fields are
 * identical, the sign is carried by `kind`, and every total on the screen is a
 * filter over the same list.
 */
export type MoneyEntry = {
  id: string;
  kind: 'income' | 'expense';
  description: string;
  /** Always positive. `kind` decides which way it counts. */
  amount: number;
  /**
   * Local YYYY-MM-DD, matching how the rest of the app writes plain dates.
   * The day it was paid — or, for a planned entry, the day it is due.
   */
  date: string;
  /**
   * 'planned' = due on `date` and not paid yet: it counts against the month's
   * budget but is not spent, and is left out of every total. Missing = paid,
   * so everything stored before this field existed reads exactly as it did.
   */
  status?: 'paid' | 'planned';
  category: IncomeCategory | ExpenseCategory | null;
  /** Repeats on the same day every month (rent, salary, subscriptions). */
  recurring?: boolean;
  /** Set on a copy made from a repeating entry: the original's id. */
  recurringFrom?: string | null;
  /** On an original: months (YYYY-MM) whose copy the user deleted. */
  skipMonths?: string[];
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
};

/** Money owed, in either direction, until it is settled. */
export type Debt = {
  id: string;
  /** 'owe' → I owe them. 'owed' → they owe me. */
  direction: 'owe' | 'owed';
  person: string;
  amount: number;
  description: string | null;
  date: string;
  isSettled: boolean;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
};

export type ChatMessage = {
  id: string;
  role: 'user' | 'assistant' | 'tool';
  content: string;
  toolCalls: unknown[] | null;
  toolCallId: string | null;
  pendingAction: { tool: string; arguments: Record<string, unknown> } | null;
  createdAt: string;
};

/** RFC-4122 v4 UUID. */
export function uuid(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

const nowIso = () => new Date().toISOString();

/** Device profile, created on first use. */
async function loadUser(): Promise<User> {
  const raw = await AsyncStorage.getItem(KEYS.user);
  if (raw) {
    try {
      return JSON.parse(raw) as User;
    } catch {
      /* fall through and recreate */
    }
  }
  const user: User = {
    id: uuid(),
    email: '',
    name: '',
    language: 'en',
    // Falls back to UTC on the rare platform without a resolved timezone.
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    createdAt: nowIso(),
  };
  await AsyncStorage.setItem(KEYS.user, JSON.stringify(user));
  return user;
}

/** Local YYYY-MM-DD, matching how the screens format dates. */
function localDay(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const live = <T extends { deletedAt: string | null }>(rows: T[]) =>
  rows.filter((r) => !r.deletedAt);

/**
 * Bumped whenever the sample set changes.
 *
 * The marker used to be a bare '1', so a device that had already launched
 * never saw a new set. Storing the version instead lets a changed sample reach
 * an install that is already running.
 */
const SEED_VERSION = '5';

/** Work and life, mixed the way a real month is. */
const TASK_POOL: [title: string, notes: string, hour: number][] = [
  ['Write the weekly update', '[Medium] Send before end of day', 17],
  ['Book flights for the offsite', '[High] Two travellers, direct', 12],
  ['Renew the SSL certificate', '[High] Expires this month', 10],
  ['Review the design handoff', '[Medium] Check spacing and states', 15],
  ['Pay the electricity bill', '[High] Before the late fee', 9],
  ['Call the accountant', '[Medium] Quarterly numbers', 11],
  ['Order a birthday present', '[Medium] Something she would use', 19],
  ['Refill the prescription', '[High] Two weeks left', 8],
  ['Clear the inbox', '[Low] Down to zero', 16],
  ['Draft the offsite agenda', '[Medium] Half a day, four topics', 14],
  ['Back up the laptop', '[Low] Overdue by a month', 21],
  ['Book the dentist follow-up', '[Medium] Six month check', 13],
  ['Update the CV', '[Low] Add the last two projects', 20],
  ['Water the plants', '[Low] The ones by the window', 18],
  ['Send the invoice', '[High] Net 30, chase if quiet', 10],
  ['Plan the weekend trip', '[Medium] Two nights, north', 20],
  ['Fix the leaking tap', '[Medium] Washer, not the whole unit', 17],
  ['Read the background job docs', '[Low] Retry semantics', 22],
  ['Renew the parking permit', '[High] Expires on the 28th', 9],
  ['Cancel the unused subscription', '[Low] The one from January', 16],
  ['Prepare the sprint demo', '[High] Five minutes, no slides', 15],
  ['Buy groceries', '[Medium] List is on the fridge', 18],
  ['Schedule the car service', '[Medium] Due at 60k', 11],
  ['Write the retro notes', '[Medium] Before it fades', 16],
  ['Return the parcel', '[Low] Wrong size', 13],
];

/** A trolley mid-week: some of it already picked up. */
const SHOPPING_POOL: [
  name: string,
  qty: string | null,
  note: string | null,
  cat: ShoppingCategory,
][] = [
  ['Milk', '2', null, 'dairy'],
  ['Bread', null, 'The seeded one', 'bakery'],
  ['Eggs', '12', null, 'dairy'],
  ['Tomatoes', '1kg', null, 'produce'],
  ['Cucumbers', '1kg', null, 'produce'],
  ['Chicken breast', '1.5kg', null, 'meat'],
  ['Salmon', '2 fillets', 'For Friday', 'meat'],
  ['Yoghurt', '6', null, 'dairy'],
  ['Bananas', null, null, 'produce'],
  ['Avocado', '3', 'Ripe', 'produce'],
  ['Olive oil', null, null, 'other'],
  ['Coffee', null, 'The dark roast', 'other'],
  ['Washing-up liquid', null, null, 'cleaning'],
  ['Laundry powder', null, null, 'cleaning'],
  ['Toilet paper', '9', null, 'cleaning'],
  ['Shampoo', null, null, 'pharmacy'],
  ['Toothpaste', '2', null, 'pharmacy'],
  ['Vitamin D', null, 'Ask the pharmacist', 'pharmacy'],
  ['Pasta', '3', null, 'other'],
  ['Rice', '1kg', null, 'other'],
  ['Cheese', null, 'Something hard', 'dairy'],
  ['Apples', '1kg', null, 'produce'],
];

/** A month of money, so the summary cards have something to total. */
const INCOME_POOL: [desc: string, amount: number, cat: IncomeCategory, day: number][] = [
  ['Monthly salary', 14200, 'salary', 1],
  ['Freelance — landing page', 3400, 'business', 6],
  ['Tax refund', 820, 'refund', 9],
  ['Freelance — logo work', 1500, 'business', 14],
  ['Birthday gift', 300, 'gift', 17],
  ['Reimbursed travel', 240, 'refund', 22],
  ['Freelance — retainer', 2800, 'business', 24],
];

const EXPENSE_POOL: [desc: string, amount: number, cat: ExpenseCategory, day: number][] = [
  ['Rent', 5200, 'housing', 1],
  ['Weekly shop', 640, 'food', 2],
  ['Electricity', 380, 'bills', 3],
  ['Petrol', 300, 'transport', 4],
  ['Coffee and pastry', 42, 'food', 5],
  ['Pharmacy', 120, 'health', 6],
  ['Weekly shop', 580, 'food', 9],
  ['Internet', 99, 'bills', 10],
  ['Cinema', 96, 'fun', 11],
  ['Bus pass', 225, 'transport', 12],
  ['New trainers', 420, 'shopping', 13],
  ['Weekly shop', 615, 'food', 16],
  ['Water bill', 210, 'bills', 17],
  ['Dentist', 450, 'health', 18],
  ['Dinner out', 280, 'fun', 19],
  ['Petrol', 290, 'transport', 20],
  ['Weekly shop', 700, 'food', 23],
  ['Phone bill', 89, 'bills', 24],
  ['Books', 150, 'shopping', 25],
  ['Gym membership', 199, 'health', 26],
];

/** Money owed in both directions, some already settled. */
const DEBT_POOL: [
  dir: 'owe' | 'owed',
  person: string,
  amount: number,
  desc: string,
  day: number,
  settled: boolean,
][] = [
  ['owed', 'Maya', 450, 'Concert tickets', 4, false],
  ['owe', 'Dad', 2000, 'Car insurance', 2, false],
  ['owed', 'Yoni', 120, 'Lunch', 11, false],
  ['owe', 'Noa', 300, 'Shared gift', 15, false],
  ['owed', 'Tal', 80, 'Taxi', 18, true],
  ['owe', 'Ronen', 650, 'Concert + dinner', 21, false],
  ['owed', 'Shira', 200, 'Groceries', 25, true],
];

const EVENT_POOL: [title: string, note: string, hour: number, minute: number][] = [
  ['Daily standup', '[Medium] Blockers and hand-offs', 9, 0],
  ['Review pull requests', '[High] Clear the queue', 11, 0],
  ['Design review', '[Medium] Onboarding flow', 14, 0],
  ['Gym', '[Low] Upper body, 45 min', 18, 0],
  ['Stakeholder demo', '[High] Walkthrough, 40 min', 11, 30],
  ['Dentist appointment', '[Low] Cleaning', 16, 30],
  ['Sprint planning', '[High] Scope and capacity', 9, 30],
  ['One-on-one', '[Medium] Career, not status', 13, 0],
  ['Lunch with Sarah', '[Low] The place on the corner', 12, 30],
  ['Team retro', '[Medium] What to stop doing', 15, 30],
  ['Parents evening', '[High] Both teachers', 17, 0],
  ['Yoga class', '[Low] Bring the mat', 7, 30],
];

/**
 * Fills the current month with example rows, so the screens have something
 * with shape to them — a week that is already done, a today with work on it,
 * and a month ahead that is not empty.
 *
 * Rows are appended rather than written over: an install that has been used
 * keeps whatever was created on it. The marker is stored either way, so
 * deleting everything does not bring it back on the next launch.
 */
/** Local YYYY-MM-DD from calendar fields, for the seeded money rows. */
function dayStr(year: number, month: number, day: number): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${year}-${p(month + 1)}-${p(day)}`;
}

/**
 * A week of made-up plans, from today to six days on — the same seven days
 * Home's weather rail shows — added once, on top of whatever is already there.
 *
 * It exists for looking at the app with something in it: every day has a few
 * tasks and a meeting or two, today's still-open ones sit later than now so
 * "Suggested next" and the foot have something to say, and a couple of today's
 * are already ticked so the progress card is not at zero. The titles follow
 * the interface language at the moment it runs, Hebrew or English.
 *
 * Bump `WEEK_SEED_VERSION` to add another week.
 */
const WEEK_SEED_VERSION = '1';

/** [title, note, hour, minute]; tasks first, meetings after. */
const WEEK_POOL: Record<'he' | 'en', { tasks: [string, string, number, number][]; events: [string, string, number, number][] }> = {
  he: {
    tasks: [
      ['לתכנן את המשימות של מחר', '[Medium] שלוש העיקריות', 21, 0],
      ['ללכת להליכה', '[Low] חצי שעה בפארק', 19, 0],
      ['לקרוא ספר', '[Low] פרק אחד לפחות', 22, 0],
      ['לקנות מצרכים לשבוע', '[Medium] הרשימה בקניות', 18, 30],
      ['להתקשר לאמא', '[Medium] לשאול מה שלומה', 20, 0],
      ['לשלם חשבון חשמל', '[High] לפני סוף החודש', 10, 0],
      ['להכין מצגת ללקוח', '[High] עשר שקופיות', 14, 0],
      ['אימון כושר', '[Medium] רגליים וגב', 7, 30],
      ['לבשל ארוחת ערב', '[Low] משהו קל', 19, 30],
      ['לשלוח דוח שבועי', '[Medium] עד סוף היום', 16, 0],
      ['לסדר את הארון', '[Low] בגדי חורף למעלה', 17, 0],
      ['לקבוע תור לרופא שיניים', '[Medium] בדיקה תקופתית', 11, 0],
    ],
    events: [
      ['פגישת צוות', '[Medium] עדכונים שבועיים', 9, 30],
      ['שיחה עם לקוח', '[High] סגירת פרויקט', 12, 0],
      ['ארוחת צהריים עם דנה', '[Low] בבית הקפה', 13, 0],
      ['סקירת עיצוב', '[Medium] מסכי ההרשמה', 15, 30],
    ],
  },
  en: {
    tasks: [
      ['Plan tomorrow’s top 3', '[Medium] Pick three, no more', 21, 0],
      ['Go for a walk', '[Low] Half an hour, the long loop', 19, 0],
      ['Read a book', '[Low] One chapter at least', 22, 0],
      ['Pick up groceries', '[Medium] The list is in Shopping', 18, 30],
      ['Call mum', '[Medium] Just to check in', 20, 0],
      ['Pay the phone bill', '[High] Before the end of the month', 10, 0],
      ['Prepare the client presentation', '[High] Ten slides', 14, 0],
      ['Gym workout', '[Medium] Legs and back', 7, 30],
      ['Cook dinner', '[Low] Something light', 19, 30],
      ['Send the weekly report', '[Medium] By end of day', 16, 0],
      ['Sort out the wardrobe', '[Low] Winter things up top', 17, 0],
      ['Book the dentist', '[Medium] Routine check-up', 11, 0],
    ],
    events: [
      ['Team sync', '[Medium] Weekly updates', 9, 30],
      ['Client call', '[High] Wrapping up the project', 12, 0],
      ['Lunch with Dana', '[Low] At the café', 13, 0],
      ['Design review', '[Medium] Sign-up screens', 15, 30],
    ],
  },
};

let weekSeeding: Promise<void> | null = null;

/** Adds the sample week once. Concurrent callers share one run. */
function seedWeekOnce(): Promise<void> {
  weekSeeding ??= (async () => {
    if ((await AsyncStorage.getItem(KEYS.seededWeek)) === WEEK_SEED_VERSION) return;
    await AsyncStorage.setItem(KEYS.seededWeek, WEEK_SEED_VERSION);

    const pool = WEEK_POOL[getVoiceLanguage() === 'he' ? 'he' : 'en'];
    const stamp = nowIso();
    const now = new Date();
    const base = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const at = (offset: number, h: number, m: number) =>
      new Date(base.getFullYear(), base.getMonth(), base.getDate() + offset, h, m, 0, 0);

    const tasks: Task[] = [];
    const events: Event[] = [];
    for (let offset = 0; offset < 7; offset++) {
      // Today gets the most; the rest three or four each.
      const taskCount = offset === 0 ? 6 : 3 + (offset % 2);
      for (let k = 0; k < taskCount; k++) {
        const [title, notes, hour, minute] = pool.tasks[(offset * 5 + k) % pool.tasks.length];
        let due = at(offset, hour, minute);
        // Today: the first two are done and behind us; the rest are still
        // ahead, spread over the rest of the evening, so none is already late.
        if (offset === 0 && k >= 2) {
          const later = new Date(now.getTime() + (k - 1) * 60 * 60 * 1000);
          later.setMinutes(0, 0, 0);
          const lastSlot = at(0, 23, 30);
          due = later > lastSlot ? lastSlot : later;
        }
        if (offset === 0 && k < 2) {
          due = new Date(Math.min(due.getTime(), now.getTime() - (k + 1) * 60 * 60 * 1000));
        }
        tasks.push({
          id: uuid(),
          title,
          notes,
          startAt: null,
          dueAt: due.toISOString(),
          isDone: offset === 0 && k < 2,
          createdAt: stamp,
          updatedAt: stamp,
          deletedAt: null,
        });
      }

      const eventCount = offset % 3 === 2 ? 1 : 2;
      for (let k = 0; k < eventCount; k++) {
        const [title, note, hour, minute] = pool.events[(offset + k) % pool.events.length];
        const starts = at(offset, hour, minute);
        events.push({
          id: uuid(),
          title,
          note,
          location: null,
          startsAt: starts.toISOString(),
          endsAt: new Date(starts.getTime() + 60 * 60 * 1000).toISOString(),
          endedAt: null,
          reminderMinutesBefore: 15,
          createdAt: stamp,
          updatedAt: stamp,
          deletedAt: null,
        });
      }
    }

    const [haveTasks, haveEvents] = await Promise.all([
      readList<Task>(KEYS.tasks),
      readList<Event>(KEYS.events),
    ]);
    await Promise.all([
      writeList(KEYS.tasks, [...haveTasks, ...tasks]),
      writeList(KEYS.events, [...haveEvents, ...events]),
    ]);
  })();
  return weekSeeding;
}

async function seedOnce(): Promise<void> {
  // The sample month first, so on a fresh install the week lands on top of it.
  await seedMonthOnce();
  await seedWeekOnce();
}

async function seedMonthOnce(): Promise<void> {
  if ((await AsyncStorage.getItem(KEYS.seeded)) === SEED_VERSION) return;
  await AsyncStorage.setItem(KEYS.seeded, SEED_VERSION);

  const stamp = nowIso();
  const today = new Date();
  const year = today.getFullYear();
  const month = today.getMonth();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const todayDate = today.getDate();

  /** A time on the given day of the current month. */
  const on = (day: number, h: number, m = 0) =>
    new Date(year, month, day, h, m, 0, 0).toISOString();

  const tasks: Task[] = [];
  for (let day = 1; day <= daysInMonth; day++) {
    // Today carries a full plate; every other day one or two things.
    const count = day === todayDate ? 7 : day % 3 === 0 ? 2 : 1;
    for (let k = 0; k < count; k++) {
      const [title, notes, hour] = TASK_POOL[(day * 2 + k) % TASK_POOL.length];
      tasks.push({
        id: uuid(),
        title,
        notes,
        startAt: null,
        dueAt: on(day, hour),
        // What is behind us is mostly done, and part of today is too — a day
        // with nothing ticked off leaves the completion card and the
        // productivity line both reading zero, which says nothing at all.
        //
        // Today's ticks alternate down the first five rather than sitting on
        // the front: a morning is done in the order things came up, not top
        // to bottom, and it puts a done row next to an open one so both are
        // on screen at once.
        isDone:
          day < todayDate ? (day + k) % 5 !== 0 : day === todayDate ? k < 5 && k % 2 === 0 : false,
        createdAt: stamp,
        updatedAt: stamp,
        deletedAt: null,
      });
    }
  }

  // A couple with no date at all: the list has to handle them.
  for (const [title, notes] of [
    ['Read the docs', '[Low] Background job patterns'],
    ['Tidy the photo library', '[Low] Whenever there is a gap'],
  ]) {
    tasks.push({
      id: uuid(),
      title,
      notes,
      startAt: null,
      dueAt: null,
      isDone: false,
      createdAt: stamp,
      updatedAt: stamp,
      deletedAt: null,
    });
  }

  const events: Event[] = [];
  for (let day = 1; day <= daysInMonth; day++) {
    const weekday = new Date(year, month, day).getDay();
    if (weekday === 6) continue; // Saturday stays clear
    const count = day === todayDate ? 4 : day % 2 === 0 ? 2 : 1;
    for (let k = 0; k < count; k++) {
      const [title, note, hour, minute] = EVENT_POOL[(day * 3 + k) % EVENT_POOL.length];
      events.push({
        id: uuid(),
        title,
        note,
        location: null,
        startsAt: on(day, hour, minute),
        endsAt: on(day, hour + 1, minute),
        endedAt: null,
        reminderMinutesBefore: 15,
        createdAt: stamp,
        updatedAt: stamp,
        deletedAt: null,
      });
    }
  }

  // ── The trolley ──
  // Roughly a third already ticked off, so both halves of the screen have
  // something in them rather than one empty section.
  const shopping: ShoppingItem[] = SHOPPING_POOL.map(([name, quantity, note, category], i) => ({
    id: uuid(),
    name,
    quantity,
    note,
    category,
    isBought: i % 3 === 2,
    createdAt: stamp,
    updatedAt: stamp,
    deletedAt: null,
  }));

  // ── Money ──
  // Dated across the current month so the totals are a real month's worth and
  // the rows sort into a sensible order.
  const money: MoneyEntry[] = [
    ...INCOME_POOL.map(([description, amount, category, day]) => ({
      id: uuid(),
      kind: 'income' as const,
      description,
      amount,
      date: dayStr(year, month, Math.min(day, daysInMonth)),
      category,
      createdAt: stamp,
      updatedAt: stamp,
      deletedAt: null,
    })),
    ...EXPENSE_POOL.map(([description, amount, category, day]) => ({
      id: uuid(),
      kind: 'expense' as const,
      description,
      amount,
      date: dayStr(year, month, Math.min(day, daysInMonth)),
      category,
      createdAt: stamp,
      updatedAt: stamp,
      deletedAt: null,
    })),
  ];

  const debts: Debt[] = DEBT_POOL.map(
    ([direction, person, amount, description, day, isSettled]) => ({
      id: uuid(),
      direction,
      person,
      amount,
      description,
      date: dayStr(year, month, Math.min(day, daysInMonth)),
      isSettled,
      createdAt: stamp,
      updatedAt: stamp,
      deletedAt: null,
    }),
  );

  // ── Shopping history ──
  // Half a year of ticks so the shopping stats page reads as a real household
  // rather than an empty grid. Each entry has (name, category, roughly-every
  // days). The timestamps are jittered so no two ticks land at the same time
  // and the "buy again" rhythm reads as human rather than mechanical.
  const shopHistorySeed: [string, ShoppingCategory, number][] = [
    ['Milk', 'dairy', 5],
    ['Bread', 'bakery', 4],
    ['Eggs', 'dairy', 7],
    ['Tomatoes', 'produce', 6],
    ['Cucumbers', 'produce', 6],
    ['Chicken breast', 'meat', 10],
    ['Salmon', 'meat', 21],
    ['Yoghurt', 'dairy', 6],
    ['Bananas', 'produce', 5],
    ['Avocado', 'produce', 8],
    ['Olive oil', 'other', 45],
    ['Coffee', 'other', 18],
    ['Washing-up liquid', 'cleaning', 30],
    ['Laundry powder', 'cleaning', 40],
    ['Toilet paper', 'cleaning', 12],
    ['Shampoo', 'pharmacy', 45],
    ['Toothpaste', 'pharmacy', 60],
    ['Pasta', 'other', 14],
    ['Rice', 'other', 30],
    ['Cheese', 'dairy', 9],
    ['Apples', 'produce', 7],
    ['Onions', 'produce', 14],
    ['Chocolate', 'other', 10],
    ['Cereal', 'other', 20],
  ];

  const HORIZON_DAYS = 180;
  const history: Record<string, { name: string; category: ShoppingCategory; times: string[] }> = {};
  for (const [name, category, everyDays] of shopHistorySeed) {
    const times: string[] = [];
    // Walk back from today, laying a tick every ~everyDays with ±30% jitter,
    // and cap to HISTORY_CAP so the store never grows unbounded.
    let offset = Math.floor(everyDays * (0.5 + Math.random() * 0.4));
    while (offset < HORIZON_DAYS && times.length < HISTORY_CAP) {
      const jitter = (Math.random() - 0.5) * everyDays * 0.5;
      const when = new Date(today.getTime() - (offset + jitter) * 86_400_000);
      // Ticks land mid-morning to mid-evening, when a shop actually happens.
      when.setHours(9 + Math.floor(Math.random() * 11), Math.floor(Math.random() * 60), 0, 0);
      times.push(when.toISOString());
      offset += Math.max(1, Math.round(everyDays + jitter));
    }
    // Oldest first inside a single entry — how `rememberPurchase` writes.
    times.reverse();
    history[normalizeName(name)] = { name, category, times };
  }

  const [haveEvents, haveTasks, haveShopping, haveMoney, haveDebts, haveShopHistory] = await Promise.all([
    readList<Event>(KEYS.events),
    readList<Task>(KEYS.tasks),
    readList<ShoppingItem>(KEYS.shopping),
    readList<MoneyEntry>(KEYS.money),
    readList<Debt>(KEYS.debts),
    AsyncStorage.getItem(KEYS.shopHistory),
  ]);

  // Merge, don't clobber: an install that already had a real history keeps
  // it, and only the entries this seed introduces are added.
  const mergedHistory: Record<string, { name: string; category: ShoppingCategory | null; times: string[] }> = (() => {
    try {
      const parsed = haveShopHistory ? JSON.parse(haveShopHistory) : {};
      return parsed && typeof parsed === 'object' ? { ...history, ...parsed } : { ...history };
    } catch {
      return { ...history };
    }
  })();

  await Promise.all([
    writeList(KEYS.events, [...haveEvents, ...events]),
    writeList(KEYS.tasks, [...haveTasks, ...tasks]),
    writeList(KEYS.shopping, [...haveShopping, ...shopping]),
    writeList(KEYS.money, [...haveMoney, ...money]),
    writeList(KEYS.debts, [...haveDebts, ...debts]),
    AsyncStorage.setItem(KEYS.shopHistory, JSON.stringify(mergedHistory)),
  ]);
}

/** Adds a tick to a thing's history. */
async function rememberPurchase(item: ShoppingItem): Promise<void> {
  const history = await api.shoppingHistory();
  const key = normalizeName(item.name);
  const prev = history[key];
  history[key] = {
    name: item.name,
    category: item.category ?? prev?.category ?? null,
    times: [...(prev?.times ?? []), nowIso()].slice(-HISTORY_CAP),
  };
  await AsyncStorage.setItem(KEYS.shopHistory, JSON.stringify(history));
}

/** Takes back a tick made by mistake: the last one, if it is still fresh. */
async function forgetPurchase(item: ShoppingItem): Promise<void> {
  const history = await api.shoppingHistory();
  const key = normalizeName(item.name);
  const prev = history[key];
  if (!prev?.times.length) return;
  const last = new Date(prev.times[prev.times.length - 1]).getTime();
  if (Date.now() - last > 10 * 60 * 1000) return;
  const times = prev.times.slice(0, -1);
  if (times.length) history[key] = { ...prev, times };
  else delete history[key];
  await AsyncStorage.setItem(KEYS.shopHistory, JSON.stringify(history));
}

/**
 * Resolve an event's place to coordinates, once, and keep them on the row.
 *
 * This is what makes every later travel check free: the reminder, the
 * geofence, the server's "can you make it" check and the calendar-based
 * nudge all read these numbers instead of geocoding the text again. Runs
 * after the write, in the background, so saving never waits on a network.
 * If the place was edited while the lookup was in flight, the stale answer
 * is dropped.
 */
async function ensureEventCoords(ids: string[]): Promise<void> {
  try {
    // Rows that share a place (a series) are looked up once, by the first.
    const before = (await readList<Event>(KEYS.events)).find((r) => r.id === ids[0]);
    const text = before?.location?.trim();
    if (!before || !text) return;
    if (typeof before.locationLat === 'number' && typeof before.locationLng === 'number') return;

    const point = await resolvePlacePoint(text, getVoiceLanguage());
    if (!point) return;

    await withEventLock(async () => {
      const rows = await readList<Event>(KEYS.events);
      const touched: Event[] = [];
      rows.forEach((r, i) => {
        if (!ids.includes(r.id) || r.location?.trim() !== text) return;
        // Derived data, not an edit: `updatedAt` stays where the user left it.
        rows[i] = {
          ...r,
          locationLat: point.latitude,
          locationLng: point.longitude,
          locationPlaceId: point.placeId,
        };
        touched.push(rows[i]);
      });
      if (touched.length === 0) return;
      await writeList(KEYS.events, rows);
      for (const e of touched) remind(e);
      triggerGeofenceRefresh();
    });
  } catch {
    /* best effort — the text is still there for every fallback */
  }
}

// ── Repeating events ────────────────────────────────────────────────────────
//
// Occurrences are ordinary event rows; the series store (`@pa/series`) holds
// the definitions that say how far ahead they have been made. See lib/series.ts.

/**
 * Event writes are read-modify-write on one list, and the top-up now writes in
 * the background, so they take turns rather than overwrite each other.
 */
let eventChain: Promise<unknown> = Promise.resolve();
function withEventLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = eventChain.then(() => fn());
  eventChain = run.catch(() => undefined);
  return run;
}

/**
 * Occurrences further out than this get their reminder later (the top-up
 * schedules them as they come into range): a phone only keeps a few dozen
 * pending notifications, and a 12-week series would use them all.
 */
const SERIES_REMINDER_DAYS = 14;

/** Rings the reminder, unless it is a far-off occurrence of a series. */
function remind(e: Event): void {
  if (e.seriesId && Date.parse(e.startsAt) > Date.now() + SERIES_REMINDER_DAYS * 86_400_000) return;
  void scheduleEventReminder(e);
}

/** One row with a patch put on it. A new place means the old coordinates are stale. */
function patchEventRow(
  row: Event,
  patch: EventEdit & { updatedAt?: string },
): { row: Event; placeChanged: boolean } {
  const placeChanged =
    patch.location !== undefined &&
    (patch.location ?? '').trim().toLowerCase() !== (row.location ?? '').trim().toLowerCase();
  // Moving an event moves its extra reminders with it, each staying as far
  // from the start as it was — unless this very patch sets them afresh.
  const shifted =
    patch.extraReminders === undefined && patch.startsAt !== undefined
      ? shiftExtraReminders(row.extraReminders, Date.parse(patch.startsAt) - Date.parse(row.startsAt))
      : undefined;
  return {
    placeChanged,
    row: {
      ...row,
      ...patch,
      ...(shifted ? { extraReminders: shifted } : {}),
      ...(placeChanged ? { locationLat: null, locationLng: null, locationPlaceId: null } : {}),
      updatedAt: patch.updatedAt ?? nowIso(),
    },
  };
}

const maxDay = (a: string, b: string) => (a > b ? a : b);

/** Creates or extends a series definition so it covers `through`. */
function upsertDef(defs: SeriesDef[], seed: Omit<SeriesDef, 'generatedThrough'>, through: string): SeriesDef[] {
  const i = defs.findIndex((d) => d.id === seed.id);
  if (i === -1) return [...defs, { ...seed, generatedThrough: through }];
  const next = [...defs];
  next[i] = { ...defs[i], generatedThrough: maxDay(defs[i].generatedThrough, through) };
  return next;
}

let topUpAt = 0;
let topUpRun: Promise<void> | null = null;
/** At most this often, and once per launch: nobody's series run dry between. */
const TOP_UP_EVERY_MS = 6 * 60 * 60 * 1000;

async function topUpSeriesNow(): Promise<void> {
  const created: Event[] = [];
  await withEventLock(async () => {
    const [defs, rows] = await Promise.all([readList<SeriesDef>(KEYS.series), readList<Event>(KEYS.events)]);
    if (defs.length === 0 && !rows.some((r) => r.seriesId)) return;
    const plan = planTopUp(defs, rows, dayKey(new Date()));
    const stamp = nowIso();
    for (const o of plan.create) {
      // A place already looked up on a sibling is not looked up again.
      const sibling = rows.find((r) => r.seriesId === o.seriesId && typeof r.locationLat === 'number');
      created.push({
        id: uuid(),
        title: o.def.title,
        note: o.def.note,
        location: o.def.location,
        ...(sibling && sibling.location === o.def.location
          ? {
              locationLat: sibling.locationLat,
              locationLng: sibling.locationLng,
              locationPlaceId: sibling.locationPlaceId,
            }
          : {}),
        startsAt: o.startsAt,
        endsAt: o.endsAt,
        endedAt: null,
        reminderMinutesBefore: o.def.reminderMinutesBefore,
        ...storedAlertLevel(o.def.alertLevel),
        seriesId: o.seriesId,
        recurrence: o.def.recurrence,
        createdAt: stamp,
        updatedAt: stamp,
        deletedAt: null,
      });
    }
    if (created.length > 0) await writeList(KEYS.events, [...created, ...rows]);
    if (JSON.stringify(plan.defs) !== JSON.stringify(defs)) await writeList(KEYS.series, plan.defs);
  });
  // Reminders for whatever has come into range, new rows and old alike.
  const soon = Date.now() + SERIES_REMINDER_DAYS * 86_400_000;
  const rows = await readList<Event>(KEYS.events);
  for (const e of rows) {
    const at = Date.parse(e.startsAt);
    if (e.seriesId && !e.deletedAt && at > Date.now() && at <= soon) void scheduleEventReminder(e);
  }
  if (created.length > 0) {
    triggerGeofenceRefresh();
    const needCoords = created.filter((e) => e.location && typeof e.locationLat !== 'number');
    if (needCoords.length > 0) void ensureEventCoords(needCoords.map((e) => e.id));
  }
}

/** Keeps every series made far enough ahead. Cheap to call: it runs once in a while. */
function ensureSeriesFresh(): Promise<void> {
  if (topUpRun) return topUpRun;
  if (Date.now() - topUpAt < TOP_UP_EVERY_MS) return Promise.resolve();
  topUpRun = topUpSeriesNow()
    .catch(() => {
      /* best effort: the next launch tries again */
    })
    .finally(() => {
      topUpAt = Date.now();
      topUpRun = null;
    });
  return topUpRun;
}

async function createEventRow(e: {
  id: string;
  title: string;
  note?: string;
  location?: string;
  startsAt: string;
  endsAt?: string;
  reminderMinutesBefore?: number | null;
  alertLevel?: AlertLevel;
  /** Set to make this one occurrence of a series (`createEventSeries` is the usual way). */
  seriesId?: string;
  recurrence?: Recurrence;
  updatedAt: string;
}): Promise<Event> {
  return withEventLock(async () => {
    const rows = await readList<Event>(KEYS.events);
    const existing = rows.find((r) => r.id === e.id);
    if (existing) return existing;

    const event: Event = {
      id: e.id,
      title: e.title,
      note: e.note ?? null,
      location: e.location ?? null,
      startsAt: e.startsAt,
      // Default duration matches what the old backend applied.
      endsAt: e.endsAt ?? new Date(new Date(e.startsAt).getTime() + 60 * 60 * 1000).toISOString(),
      endedAt: null,
      reminderMinutesBefore: e.reminderMinutesBefore ?? null,
      ...storedAlertLevel(e.alertLevel),
      ...(e.seriesId && e.recurrence ? { seriesId: e.seriesId, recurrence: e.recurrence } : {}),
      createdAt: nowIso(),
      updatedAt: e.updatedAt,
      deletedAt: null,
    };
    await writeList(KEYS.events, [event, ...rows]);
    remind(event);
    triggerGeofenceRefresh();
    void ensureEventCoords([event.id]);
    return event;
  });
}

async function updateEventRow(
  id: string,
  patch: EventEdit & { updatedAt?: string },
): Promise<Event> {
  return withEventLock(async () => {
    const rows = await readList<Event>(KEYS.events);
    const i = rows.findIndex((r) => r.id === id);
    if (i === -1) throw new ApiError(404, 'NOT_FOUND', 'Event not found');
    // A new place means the old coordinates describe somewhere else. Moving
    // only the time keeps them, so a re-time never costs a lookup.
    const { row, placeChanged } = patchEventRow(rows[i], patch);
    rows[i] = row;
    await writeList(KEYS.events, rows);
    remind(row);
    triggerGeofenceRefresh();
    if (placeChanged) void ensureEventCoords([id]);
    return row;
  });
}

async function deleteEventRow(id: string): Promise<void> {
  await withEventLock(async () => {
    const rows = await readList<Event>(KEYS.events);
    await writeList(
      KEYS.events,
      rows.filter((r) => r.id !== id),
    );
  });
  void cancelReminder(id);
  void cancelReminder(`leave-${id}`);
}

/**
 * Saves a repeating event: every occurrence as its own row, plus the series
 * definition that lets the top-up carry it on. Idempotent on the occurrence's
 * date, so a replay adds nothing twice.
 */
async function createEventSeries(s: {
  seriesId: string;
  title: string;
  note?: string | null;
  location?: string | null;
  reminderMinutesBefore: number | null;
  alertLevel?: AlertLevel;
  recurrence: Recurrence;
  occurrences: Array<{ id: string; startsAt: string; endsAt?: string }>;
  updatedAt: string;
}): Promise<Event[]> {
  const created: Event[] = [];
  await withEventLock(async () => {
    const [rows, defs] = await Promise.all([readList<Event>(KEYS.events), readList<SeriesDef>(KEYS.series)]);
    const haveDays = new Set(
      rows.filter((r) => r.seriesId === s.seriesId && !r.deletedAt).map((r) => dayKey(new Date(r.startsAt))),
    );
    const haveIds = new Set(rows.map((r) => r.id));
    let through = '';
    for (const o of s.occurrences) {
      const day = dayKey(new Date(o.startsAt));
      through = maxDay(through, day);
      if (haveIds.has(o.id) || haveDays.has(day)) continue;
      haveDays.add(day);
      created.push({
        id: o.id,
        title: s.title,
        note: s.note ?? null,
        location: s.location ?? null,
        startsAt: o.startsAt,
        endsAt:
          o.endsAt ?? new Date(Date.parse(o.startsAt) + s.recurrence.durationMinutes * 60_000).toISOString(),
        endedAt: null,
        reminderMinutesBefore: s.reminderMinutesBefore,
        ...storedAlertLevel(s.alertLevel),
        seriesId: s.seriesId,
        recurrence: s.recurrence,
        createdAt: nowIso(),
        updatedAt: s.updatedAt,
        deletedAt: null,
      });
    }
    if (created.length === 0) return;
    await writeList(KEYS.events, [...created, ...rows]);
    await writeList(
      KEYS.series,
      upsertDef(
        defs,
        {
          id: s.seriesId,
          title: s.title,
          note: s.note ?? null,
          location: s.location ?? null,
          reminderMinutesBefore: s.reminderMinutesBefore,
          ...storedAlertLevel(s.alertLevel),
          recurrence: s.recurrence,
        },
        through,
      ),
    );
  });
  for (const e of created) remind(e);
  if (created.length > 0) {
    triggerGeofenceRefresh();
    if (created[0].location) void ensureEventCoords(created.map((e) => e.id));
  }
  return created;
}

/**
 * An edit of a repeating event's occurrences. `one` is the plain update; the
 * others carry only what changed to the rest (see `planSeriesEdit`) and bring
 * the series definition along, so what is made later follows the change.
 * Returns what was there before, for undo.
 */
async function updateEventScoped(
  id: string,
  patch: EventEdit & { updatedAt?: string },
  scope: SeriesScope,
): Promise<{ before: Event[]; after: Event[] }> {
  const first = (await readList<Event>(KEYS.events)).find((r) => r.id === id);
  if (!first) throw new ApiError(404, 'NOT_FOUND', 'Event not found');
  if (scope === 'one' || !first.seriesId) {
    return { before: [first], after: [await updateEventRow(id, patch)] };
  }

  const before: Event[] = [];
  const after: Event[] = [];
  const moved: string[] = [];
  const placeChanged: string[] = [];
  await withEventLock(async () => {
    const [rows, defs] = await Promise.all([readList<Event>(KEYS.events), readList<SeriesDef>(KEYS.series)]);
    const anchor = rows.find((r) => r.id === id);
    if (!anchor) throw new ApiError(404, 'NOT_FOUND', 'Event not found');
    const { updates, defPatch } = planSeriesEdit(rows, anchor, patch, scope);
    const stamp = patch.updatedAt ?? nowIso();
    for (const u of updates) {
      const i = rows.findIndex((r) => r.id === u.id);
      if (i === -1) continue;
      before.push(rows[i]);
      const res = patchEventRow(rows[i], { ...u.patch, updatedAt: stamp });
      rows[i] = res.row;
      after.push(res.row);
      if (res.placeChanged) placeChanged.push(u.id);
      if (u.patch.startsAt) moved.push(u.id);
    }
    // The copy each occurrence carries should say what the series now does.
    if (defPatch.time !== undefined || defPatch.durationMinutes !== undefined) {
      rows.forEach((r, k) => {
        if (r.seriesId !== anchor.seriesId || !r.recurrence) return;
        rows[k] = {
          ...r,
          recurrence: {
            ...r.recurrence,
            ...(defPatch.time !== undefined ? { time: defPatch.time } : {}),
            ...(defPatch.durationMinutes !== undefined ? { durationMinutes: defPatch.durationMinutes } : {}),
          },
        };
      });
    }
    await writeList(KEYS.events, rows);
    if (anchor.seriesId && Object.keys(defPatch).length > 0) {
      const j = defs.findIndex((d) => d.id === anchor.seriesId);
      if (j !== -1) {
        defs[j] = applyDefPatch(defs[j], defPatch);
        await writeList(KEYS.series, defs);
      }
    }
  });
  for (const e of after) remind(e);
  triggerGeofenceRefresh();
  if (placeChanged.length > 0) void ensureEventCoords(placeChanged);
  return { before, after };
}

/**
 * A deletion of a repeating event's occurrences: only this one, this and the
 * ones after, or all. Returns what went (and the series as it was) for undo.
 */
async function deleteEventScoped(
  id: string,
  scope: SeriesScope,
): Promise<{ removed: Event[]; series: SeriesDef | null }> {
  const removed: Event[] = [];
  let series: SeriesDef | null = null;
  await withEventLock(async () => {
    const [rows, defs] = await Promise.all([readList<Event>(KEYS.events), readList<SeriesDef>(KEYS.series)]);
    const anchor = rows.find((r) => r.id === id);
    if (!anchor) return;
    const plan = planSeriesDelete(rows, anchor, scope);
    const gone = new Set(plan.ids);
    for (const r of rows) if (gone.has(r.id)) removed.push(r);
    await writeList(
      KEYS.events,
      rows.filter((r) => !gone.has(r.id)),
    );
    if (anchor.seriesId && plan.series !== 'keep') {
      series = defs.find((d) => d.id === anchor.seriesId) ?? null;
      await writeList(
        KEYS.series,
        plan.series === 'drop'
          ? defs.filter((d) => d.id !== anchor.seriesId)
          : defs.map((d) =>
              d.id === anchor.seriesId
                ? { ...d, recurrence: { ...d.recurrence, until: (plan.series as { until: string }).until } }
                : d,
            ),
      );
    }
  });
  for (const r of removed) {
    void cancelReminder(r.id);
    void cancelReminder(`leave-${r.id}`);
  }
  triggerGeofenceRefresh();
  return { removed, series };
}

/** Removes a series and all its occurrences. */
async function dropSeries(seriesId: string): Promise<void> {
  const removed: Event[] = [];
  await withEventLock(async () => {
    const [rows, defs] = await Promise.all([readList<Event>(KEYS.events), readList<SeriesDef>(KEYS.series)]);
    for (const r of rows) if (r.seriesId === seriesId) removed.push(r);
    await writeList(
      KEYS.events,
      rows.filter((r) => r.seriesId !== seriesId),
    );
    await writeList(
      KEYS.series,
      defs.filter((d) => d.id !== seriesId),
    );
  });
  for (const r of removed) {
    void cancelReminder(r.id);
    void cancelReminder(`leave-${r.id}`);
  }
  triggerGeofenceRefresh();
}

/** Puts rows back as they were (replacing any with the same id), and the series with them. */
async function restoreEvents(rowsBack: Event[], series?: SeriesDef | null): Promise<void> {
  await withEventLock(async () => {
    const rows = await readList<Event>(KEYS.events);
    const back = new Map(rowsBack.map((r) => [r.id, r]));
    await writeList(KEYS.events, [
      ...rowsBack.filter((r) => !rows.some((x) => x.id === r.id)),
      ...rows.map((r) => back.get(r.id) ?? r),
    ]);
    if (series) {
      const defs = await readList<SeriesDef>(KEYS.series);
      await writeList(KEYS.series, [...defs.filter((d) => d.id !== series.id), series]);
    }
  });
  for (const r of rowsBack) remind(r);
  triggerGeofenceRefresh();
}

export const api = {
  // ── Health: nothing to reach, so this always succeeds ──
  health: async () => ({ status: 'ok' }),

  // ── User ──
  getMe: async () => ({ user: await loadUser() }),
  updateMe: async (patch: Partial<Pick<User, 'name' | 'language' | 'timezone'>>) => {
    const user = { ...(await loadUser()), ...patch };
    await AsyncStorage.setItem(KEYS.user, JSON.stringify(user));
    return { user };
  },

  // ── Tasks ──
  listTasks: async () => ({
    tasks: (await seedOnce(), await readList<Task>(KEYS.tasks)),
    serverTime: nowIso(),
  }),

  createTask: async (t: {
    id: string;
    title: string;
    notes?: string;
    startAt?: string;
    dueAt?: string;
    updatedAt: string;
    priority?: TaskPriority;
    projectId?: string;
    dependsOn?: string[];
    durationMinutes?: number;
    locationHint?: string;
    alertLevel?: AlertLevel;
  }) => {
    const rows = await readList<Task>(KEYS.tasks);
    // Same id twice is a no-op, keeping the old create-is-idempotent rule.
    const existing = rows.find((r) => r.id === t.id);
    if (existing) return existing;

    const task: Task = {
      id: t.id,
      title: t.title,
      notes: t.notes ?? null,
      startAt: t.startAt ?? null,
      dueAt: t.dueAt ?? null,
      isDone: false,
      createdAt: nowIso(),
      updatedAt: t.updatedAt,
      deletedAt: null,
      ...(t.priority ? { priority: t.priority } : {}),
      ...(t.projectId ? { projectId: t.projectId } : {}),
      ...(t.dependsOn && t.dependsOn.length > 0 ? { dependsOn: t.dependsOn } : {}),
      ...(t.durationMinutes ? { durationMinutes: t.durationMinutes } : {}),
      ...(t.locationHint?.trim() ? { locationHint: t.locationHint.trim() } : {}),
      ...storedAlertLevel(t.alertLevel),
    };
    await writeList(KEYS.tasks, [task, ...rows]);
    // Reminders are scheduled here rather than in the screens, so a task the
    // assistant creates rings exactly like one typed into the form.
    void scheduleTaskReminder(task);
    // An errand task ("לקנות מתנה") may want a store geofence.
    triggerGeofenceRefresh();
    return task;
  },

  updateTask: async (
    id: string,
    rawPatch: Partial<Pick<Task, 'title' | 'notes' | 'startAt' | 'dueAt' | 'isDone' | 'priority' | 'alertLevel'>> & {
      updatedAt?: string;
      /** Moved because a task it waits for moved: not a slip, so not counted as one. */
      cascade?: boolean;
    },
  ) => {
    const { cascade, ...patch } = rawPatch;
    const rows = await readList<Task>(KEYS.tasks);
    const i = rows.findIndex((r) => r.id === id);
    if (i === -1) throw new ApiError(404, 'NOT_FOUND', 'Task not found');

    // A later `dueAt` is a postpone — the signal the agent needs to notice
    // a task is slipping. A completed task is not a postpone, nor is a date
    // being added for the first time; only an actual move to a later moment.
    const prev = rows[i];
    const movedLater =
      !cascade &&
      !prev.isDone &&
      !patch.isDone &&
      typeof patch.dueAt === 'string' &&
      typeof prev.dueAt === 'string' &&
      Date.parse(patch.dueAt) > Date.parse(prev.dueAt);
    const next: Task = { ...prev, ...patch, updatedAt: patch.updatedAt ?? nowIso() };
    if (movedLater) {
      next.postponeCount = (prev.postponeCount ?? 0) + 1;
      next.lastPostponedAt = next.updatedAt;
    }
    rows[i] = next;
    await writeList(KEYS.tasks, rows);
    // Moving the due date moves the reminder; completing it drops the reminder.
    void scheduleTaskReminder(rows[i]);
    triggerGeofenceRefresh();
    return rows[i];
  },

  deleteTask: async (id: string) => {
    const rows = await readList<Task>(KEYS.tasks);
    // Hard delete: there is no sync partner that needs to see a tombstone.
    await writeList(
      KEYS.tasks,
      rows.filter((r) => r.id !== id),
    );
    void cancelReminder(id);
    triggerGeofenceRefresh();
  },

  // ── Projects ──
  listProjects: async () => ({ projects: await readList<Project>(KEYS.projects) }),

  /** Same id twice is a no-op, like every create here. */
  createProject: async (p: { id: string; title: string; deadline?: string }) => {
    const rows = await readList<Project>(KEYS.projects);
    const existing = rows.find((r) => r.id === p.id);
    if (existing) return existing;
    const project: Project = {
      id: p.id,
      title: p.title,
      ...(p.deadline ? { deadline: p.deadline } : {}),
      createdAt: nowIso(),
    };
    await writeList(KEYS.projects, [...rows, project]);
    return project;
  },

  deleteProject: async (id: string) => {
    const rows = await readList<Project>(KEYS.projects);
    await writeList(
      KEYS.projects,
      rows.filter((r) => r.id !== id),
    );
  },

  // ── Events ──
  listEvents: async () => {
    await seedOnce();
    await ensureSeriesFresh();
    return { events: await readList<Event>(KEYS.events), serverTime: nowIso() };
  },

  createEvent: createEventRow,
  updateEvent: updateEventRow,

  /** Saves a repeating event's occurrences as one series. See `createEventSeries`. */
  createEventSeries,
  /** An edit of one occurrence, or of it and the ones after it, or of all of them. */
  updateEventScoped,
  /** A deletion of one occurrence, or of it and the ones after it, or of all of them. */
  deleteEventScoped,
  /** Takes a series away completely (undoing its creation). */
  dropSeries,
  /** Puts back what a scoped change took away or changed. */
  restoreEvents,
  /** The series a row belongs to, if the device still has its definition. */
  getSeries: async (seriesId: string) => (await readList<SeriesDef>(KEYS.series)).find((d) => d.id === seriesId),

  endEvent: async (id: string) => {
    const rows = await readList<Event>(KEYS.events);
    const i = rows.findIndex((r) => r.id === id);
    if (i === -1) return null;
    const now = nowIso();
    const endedMs = Date.parse(now);
    const scheduledEndMs = Date.parse(rows[i].endsAt);
    rows[i] = { ...rows[i], endedAt: now, updatedAt: now };
    await withEventLock(async () => {
      // Re-read inside the lock: the row may have moved while this waited.
      const fresh = await readList<Event>(KEYS.events);
      const j = fresh.findIndex((r) => r.id === id);
      if (j === -1) return;
      fresh[j] = { ...fresh[j], endedAt: now, updatedAt: now };
      await writeList(KEYS.events, fresh);
    });
    void cancelReminder(id);
    // Also drop the travel-aware "time to leave" reminder, if one is queued.
    void cancelReminder(`leave-${id}`);

    // Finishing noticeably ahead of schedule frees real minutes — the
    // moment the stakeholder keeps citing. Find the next anchor so the
    // notification can say "free until 14:30 Sami" instead of a bare
    // minute count, and only fire when there's enough time to use.
    if (
      Number.isFinite(scheduledEndMs) &&
      Number.isFinite(endedMs) &&
      scheduledEndMs > endedMs
    ) {
      const upcoming = rows
        .filter(
          (r) =>
            !r.deletedAt &&
            !r.endedAt &&
            r.id !== id &&
            Date.parse(r.startsAt) > endedMs,
        )
        .sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt))[0];

      void readList<Task>(KEYS.tasks).then((tasks) =>
        fireFreedTimeNotice({
          endedAtMs: endedMs,
          scheduledEndMs,
          nextStartsAt: upcoming ? new Date(upcoming.startsAt) : null,
          nextTitle: upcoming?.title ?? null,
          tasks,
        }),
      ).catch(() => undefined);
    }

    return rows[i];
  },

  deleteEvent: deleteEventRow,

  // ── Notes ──
  listNotes: async () => ({
    notes: live(await readList<Note>(KEYS.notes)),
  }),

  createNote: async (n: { id: string; text: string; updatedAt: string }) => {
    const rows = await readList<Note>(KEYS.notes);
    // Same id twice is a no-op, keeping the old create-is-idempotent rule.
    const existing = rows.find((r) => r.id === n.id);
    if (existing) return existing;

    const note: Note = {
      id: n.id,
      text: n.text,
      createdAt: nowIso(),
      updatedAt: n.updatedAt,
      deletedAt: null,
    };
    await writeList(KEYS.notes, [note, ...rows]);
    return note;
  },

  deleteNote: async (id: string) => {
    const rows = await readList<Note>(KEYS.notes);
    await writeList(
      KEYS.notes,
      rows.filter((r) => r.id !== id),
    );
  },

  // ── Shopping list ──
  listShopping: async () => ({
    items: (await seedOnce(), live(await readList<ShoppingItem>(KEYS.shopping))),
  }),

  createShoppingItem: async (i: {
    id: string;
    name: string;
    quantity?: string | null;
    note?: string | null;
    category?: ShoppingCategory | null;
    forEventId?: string;
    updatedAt: string;
  }) => {
    const rows = await readList<ShoppingItem>(KEYS.shopping);
    // Same id twice is a no-op, keeping the old create-is-idempotent rule.
    const existing = rows.find((r) => r.id === i.id);
    if (existing) return existing;

    const item: ShoppingItem = {
      id: i.id,
      name: i.name,
      quantity: i.quantity ?? null,
      note: i.note ?? null,
      // Whoever added it without an aisle — the quick add, the assistant —
      // still gets it shelved when the name says where.
      category: i.category ?? guessCategory(i.name),
      isBought: false,
      ...(i.forEventId ? { forEventId: i.forEventId } : {}),
      createdAt: nowIso(),
      updatedAt: i.updatedAt,
      deletedAt: null,
    };
    await writeList(KEYS.shopping, [item, ...rows]);
    return item;
  },

  updateShoppingItem: async (
    id: string,
    patch: Partial<Pick<ShoppingItem, 'name' | 'quantity' | 'note' | 'category' | 'isBought'>> & {
      updatedAt?: string;
    },
  ) => {
    const rows = await readList<ShoppingItem>(KEYS.shopping);
    const i = rows.findIndex((r) => r.id === id);
    if (i === -1) throw new ApiError(404, 'NOT_FOUND', 'Item not found');
    const wasBought = rows[i].isBought;
    rows[i] = { ...rows[i], ...patch, updatedAt: patch.updatedAt ?? nowIso() };
    await writeList(KEYS.shopping, rows);
    // Every tick is remembered, whoever made it, so the list can learn what
    // runs out and when. Unticking straight after takes the tick back.
    if (patch.isBought === true && !wasBought) await rememberPurchase(rows[i]);
    if (patch.isBought === false && wasBought) await forgetPurchase(rows[i]);
    return rows[i];
  },

  /** What has been bought before, and when — see `suggestionsFrom`. */
  shoppingHistory: async (): Promise<ShoppingHistory> => {
    try {
      const raw = await AsyncStorage.getItem(KEYS.shopHistory);
      const parsed = raw ? JSON.parse(raw) : null;
      if (parsed && typeof parsed === 'object') return parsed as ShoppingHistory;
    } catch {
      /* start again below */
    }
    // First read: what is already in the trolley is the first history there is.
    const history: ShoppingHistory = {};
    for (const r of live(await readList<ShoppingItem>(KEYS.shopping))) {
      if (!r.isBought) continue;
      history[normalizeName(r.name)] = { name: r.name, category: r.category, times: [r.updatedAt] };
    }
    await AsyncStorage.setItem(KEYS.shopHistory, JSON.stringify(history));
    return history;
  },

  /**
   * How far the price table is from what shops actually cost this user — 1
   * until a till receipt says otherwise. See `estimateCart`.
   */
  getPriceFactor: async (): Promise<number> => {
    const raw = await AsyncStorage.getItem(KEYS.priceFactor);
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : 1;
  },

  setPriceFactor: async (factor: number) => {
    await AsyncStorage.setItem(KEYS.priceFactor, String(factor));
  },

  /** Stops offering something the user no longer buys. */
  forgetShoppingSuggestion: async (name: string) => {
    const history = await api.shoppingHistory();
    delete history[normalizeName(name)];
    await AsyncStorage.setItem(KEYS.shopHistory, JSON.stringify(history));
  },

  deleteShoppingItem: async (id: string) => {
    const rows = await readList<ShoppingItem>(KEYS.shopping);
    await writeList(
      KEYS.shopping,
      rows.filter((r) => r.id !== id),
    );
  },

  /** Clears the trolley: everything already ticked off, in one go. */
  clearBoughtShopping: async () => {
    const rows = await readList<ShoppingItem>(KEYS.shopping);
    await writeList(
      KEYS.shopping,
      rows.filter((r) => !r.isBought),
    );
  },

  // ── Money: income and expenses ──
  listMoney: async () => {
    await seedOnce();
    let rows = await readList<MoneyEntry>(KEYS.money);
    // Repeating entries are copied into the months they have reached since the
    // last look — on reading, so there is no background job to miss a month.
    const stamp = nowIso();
    const made = missingRecurring(live(rows), new Date(), (t, date) => ({
      id: uuid(),
      kind: t.kind,
      description: t.description,
      amount: t.amount,
      date,
      category: t.category,
      recurringFrom: t.id,
      createdAt: stamp,
      updatedAt: stamp,
      deletedAt: null,
    }));
    if (made.length) {
      rows = [...made, ...rows];
      await writeList(KEYS.money, rows);
    }
    return { entries: live(rows) };
  },

  createMoneyEntry: async (e: {
    id: string;
    kind: 'income' | 'expense';
    description: string;
    amount: number;
    date: string;
    category?: IncomeCategory | ExpenseCategory | null;
    recurring?: boolean;
    /** 'planned' = due on `date`, not paid. Left out, the entry is paid. */
    status?: 'paid' | 'planned';
    updatedAt: string;
  }) => {
    const rows = await readList<MoneyEntry>(KEYS.money);
    const existing = rows.find((r) => r.id === e.id);
    if (existing) return existing;

    const planned = e.status === 'planned';
    const entry: MoneyEntry = {
      id: e.id,
      kind: e.kind,
      description: e.description,
      // Stored positive whatever arrives: `kind` is what carries the sign, and
      // a negative expense would subtract twice on the summary.
      amount: Math.abs(e.amount),
      date: e.date,
      // Only written when planned, so a paid entry is stored exactly as before.
      ...(planned ? { status: 'planned' as const } : {}),
      category: e.category ?? null,
      // A payment that has not happened cannot already repeat itself.
      recurring: planned ? false : (e.recurring ?? false),
      recurringFrom: null,
      createdAt: nowIso(),
      updatedAt: e.updatedAt,
      deletedAt: null,
    };
    await writeList(KEYS.money, [entry, ...rows]);
    return entry;
  },

  updateMoneyEntry: async (
    id: string,
    patch: Partial<
      Pick<
        MoneyEntry,
        'description' | 'amount' | 'date' | 'category' | 'kind' | 'recurring' | 'status'
      >
    > & {
      updatedAt?: string;
    },
  ) => {
    const rows = await readList<MoneyEntry>(KEYS.money);
    const i = rows.findIndex((r) => r.id === id);
    if (i === -1) throw new ApiError(404, 'NOT_FOUND', 'Entry not found');
    const next = { ...rows[i], ...patch, updatedAt: patch.updatedAt ?? nowIso() };
    if (patch.amount !== undefined) next.amount = Math.abs(patch.amount);
    // Paid is the absence of a status, so a paid entry reads as it always did.
    if (patch.status === 'paid') delete next.status;
    if (next.status === 'planned') next.recurring = false;
    rows[i] = next;
    await writeList(KEYS.money, rows);
    return rows[i];
  },

  deleteMoneyEntry: async (id: string) => {
    const rows = await readList<MoneyEntry>(KEYS.money);
    const gone = rows.find((r) => r.id === id);
    let next = rows.filter((r) => r.id !== id);
    // A deleted copy of a repeating entry must stay deleted: its month is
    // marked on the original, or the next read would make it again.
    if (gone?.recurringFrom) {
      const month = gone.date.slice(0, 7);
      next = next.map((r) =>
        r.id === gone.recurringFrom
          ? { ...r, skipMonths: [...new Set([...(r.skipMonths ?? []), month])] }
          : r,
      );
    }
    await writeList(KEYS.money, next);
  },

  /** Puts a deleted row back exactly as it was — the undo for a delete. */
  restoreMoneyEntry: async (entry: MoneyEntry) => {
    const rows = await readList<MoneyEntry>(KEYS.money);
    if (rows.some((r) => r.id === entry.id)) return;
    let next = [entry, ...rows];
    if (entry.recurringFrom) {
      const month = entry.date.slice(0, 7);
      next = next.map((r) =>
        r.id === entry.recurringFrom
          ? { ...r, skipMonths: (r.skipMonths ?? []).filter((m) => m !== month) }
          : r,
      );
    }
    await writeList(KEYS.money, next);
  },

  // ── Budgets: a monthly limit per expense category ──
  getBudgets: async (): Promise<Budgets> => {
    try {
      const raw = await AsyncStorage.getItem(KEYS.budgets);
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === 'object' ? (parsed as Budgets) : {};
    } catch {
      return {};
    }
  },

  /** A limit of 0 or less clears it. */
  setBudget: async (category: ExpenseCategory, limit: number) => {
    const budgets = await api.getBudgets();
    if (limit > 0) budgets[category] = limit;
    else delete budgets[category];
    await AsyncStorage.setItem(KEYS.budgets, JSON.stringify(budgets));
    return budgets;
  },

  // ── The overall budget for a month: `{ 'YYYY-MM': amount }` ──
  getMonthBudgets: async (): Promise<MonthBudgets> => {
    try {
      const raw = await AsyncStorage.getItem(KEYS.monthBudgets);
      const parsed = raw ? JSON.parse(raw) : {};
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const out: MonthBudgets = {};
      for (const [month, amount] of Object.entries(parsed)) {
        if (/^\d{4}-\d{2}$/.test(month) && typeof amount === 'number' && amount > 0) {
          out[month] = amount;
        }
      }
      return out;
    } catch {
      return {};
    }
  },

  /** An amount of 0 or less clears that month's budget. */
  setMonthBudget: async (month: string, amount: number) => {
    const budgets = await api.getMonthBudgets();
    if (amount > 0) budgets[month] = amount;
    else delete budgets[month];
    await AsyncStorage.setItem(KEYS.monthBudgets, JSON.stringify(budgets));
    return budgets;
  },

  // ── Debts ──
  listDebts: async () => ({
    debts: (await seedOnce(), live(await readList<Debt>(KEYS.debts))),
  }),

  createDebt: async (d: {
    id: string;
    direction: 'owe' | 'owed';
    person: string;
    amount: number;
    description?: string | null;
    date: string;
    updatedAt: string;
  }) => {
    const rows = await readList<Debt>(KEYS.debts);
    const existing = rows.find((r) => r.id === d.id);
    if (existing) return existing;

    const debt: Debt = {
      id: d.id,
      direction: d.direction,
      person: d.person,
      amount: Math.abs(d.amount),
      description: d.description ?? null,
      date: d.date,
      isSettled: false,
      createdAt: nowIso(),
      updatedAt: d.updatedAt,
      deletedAt: null,
    };
    await writeList(KEYS.debts, [debt, ...rows]);
    return debt;
  },

  updateDebt: async (
    id: string,
    patch: Partial<
      Pick<Debt, 'direction' | 'person' | 'amount' | 'description' | 'date' | 'isSettled'>
    > & { updatedAt?: string },
  ) => {
    const rows = await readList<Debt>(KEYS.debts);
    const i = rows.findIndex((r) => r.id === id);
    if (i === -1) throw new ApiError(404, 'NOT_FOUND', 'Debt not found');
    const next = { ...rows[i], ...patch, updatedAt: patch.updatedAt ?? nowIso() };
    if (patch.amount !== undefined) next.amount = Math.abs(patch.amount);
    rows[i] = next;
    await writeList(KEYS.debts, rows);
    return rows[i];
  },

  deleteDebt: async (id: string) => {
    const rows = await readList<Debt>(KEYS.debts);
    await writeList(
      KEYS.debts,
      rows.filter((r) => r.id !== id),
    );
  },

  // ── Agenda: events and tasks for a day or range, in local time ──
  agendaForDate: async (date: string) => {
    await seedOnce();
    await ensureSeriesFresh();
    const [events, tasks] = await Promise.all([
      readList<Event>(KEYS.events),
      readList<Task>(KEYS.tasks),
    ]);
    return {
      events: live(events).filter((e) => localDay(e.startsAt) === date),
      tasks: live(tasks).filter((t) => t.dueAt && localDay(t.dueAt) === date),
    };
  },

  agendaForRange: async (from: string, to: string) => {
    await ensureSeriesFresh();
    const [events, tasks] = await Promise.all([
      readList<Event>(KEYS.events),
      readList<Task>(KEYS.tasks),
    ]);
    const within = (day: string) => day >= from && day <= to;
    return {
      events: live(events).filter((e) => within(localDay(e.startsAt))),
      tasks: live(tasks).filter((t) => t.dueAt && within(localDay(t.dueAt))),
    };
  },

  // ── Chat history (local; reply logic lives in lib/assistant.ts) ──
  chatHistory: async () => ({
    messages: await readList<ChatMessage>(KEYS.chat),
    nextCursor: null as string | null,
  }),

  appendChat: async (messages: ChatMessage[]) => {
    const rows = await readList<ChatMessage>(KEYS.chat);
    await writeList(KEYS.chat, [...rows, ...messages]);
  },

  clearChat: async () => {
    await AsyncStorage.removeItem(KEYS.chat);
  },

  /** Wipes every stored row. Used by "Clear all data" in Profile. */
  clearAll: async () => {
    await AsyncStorage.multiRemove([
      KEYS.tasks,
      KEYS.events,
      KEYS.series,
      KEYS.projects,
      KEYS.notes,
      KEYS.shopping,
      KEYS.money,
      KEYS.debts,
      KEYS.shopHistory,
      KEYS.priceFactor,
      KEYS.budgets,
      KEYS.monthBudgets,
      KEYS.chat,
    ]);
    // Rows are gone, so their alarms must go with them.
    await cancelAllReminders();
  },
};
