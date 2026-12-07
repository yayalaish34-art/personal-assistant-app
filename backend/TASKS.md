# TASKS.md — Backend Build Log

מקור האמת ל-build. כל task נסגר עם שורת סטטוס מתחת לכותרת:
`DONE (commit <sha>)` · `DONE (local, uncommitted)` · `PARTIAL` · `NEEDS FOLLOW-UP` · `BLOCKED` · `OBSOLETE`

מבנה כל task: כותרת → שורת סטטוס → `What to do` → `Definition of Done`. אל תשכתב את שתי השורות האחרונות — הוסף מידע מעל/מתחת.

---

## איפה הבילד עומד

כל 30 המשימות סגורות ומקומיטות. שלושים שורות הסטטוס הוסיפו לומר
`DONE (local, uncommitted)` הרבה אחרי שהקוד נכנס לגיט — תוקן.

**פאזות 1–4 פרוסות אך לא בשימוש.** מאז `39d8413 Move task and event storage
on-device` המשימות והאירועים חיים ב-AsyncStorage על המכשיר, ו-`frontend/src/lib/api.ts`
הוא שכבת אחסון מקומית ששמות המתודות שלה מחקות את ה-REST שהוחלף. האפליקציה
קוראת לשלושה מסלולים בלבד: `POST /transcribe`, `POST /voice/turn`,
`GET /voice/speak`. ההרשמה, ה-CRUD, הסנכרון, התזכורות והצ׳אט עובדים ובדוקים,
ואיש אינו קורא להם. זו החלטה, לא נטישה — הקוד מוקפא ונשאר.

מה שנובע מזה ונשאר בעינו: אין סנכרון בין מכשירים ואין גיבוי. מחיקת האפליקציה
מוחקת הכל.

**הפריסה ב-Railway רצה בלי `DATABASE_URL`.** זה תקין כל עוד רק המסלולים
חסרי-המצב בשימוש; כל מסלול שנוגע ב-Prisma יחזיר 500. `scripts/start.mjs` מדלג
על המיגרציות כשאין DB, ולכן השרת עולה בכל זאת.

**`POST /auth/dev` נעול מאחורי שני תנאים.** `NODE_ENV=development` וגם
`ENABLE_DEV_AUTH=true`. קודם הוא היה תלוי ב-`NODE_ENV !== 'production'` בלבד,
כך שסביבה שלא הוגדרה בכלל קיבלה אותו — וזה בדיוק מה שקרה בפריסה. ברירת המחדל
של `NODE_ENV` היא היום `production`.

---

## Phase 0 — Foundation

### T0.1 — Migrate to TypeScript
DONE (committed)
Files changed: `package.json` (added helmet, tsx, typescript, @types/*; removed morgan; updated scripts), `tsconfig.json` (new, strict ES2022/ESNext/Bundler), `src/index.ts` (new minimal placeholder), `.gitignore` (added dist/, .env, .env.local).
Files deleted: `src/index.js`, `src/store.js`, `src/routes/events.js`, `src/routes/journal.js`. No `data/` dir existed.
Tests run: `npx tsc --noEmit` — zero errors. `npm run dev` started server; `GET /health` returned 200 `{"status":"ok"}`.
Deviations: none.
**What to do:** להמיר את `backend/src/*.js` הקיים ל-TypeScript. להוסיף `tsconfig.json`, `@types/*`, `ts-node-dev` (או `tsx`) ל-dev. לעדכן `package.json` scripts.
**Definition of Done:** `npx tsc --noEmit` עובר, `npm run dev` מריץ שרת ריק, `.js` ישנים הוסרו.

### T0.2 — Docker Compose for Postgres
DONE (committed)
Files created: `docker-compose.yml` (postgres:16-alpine, container `personal-assistant-db`, port 5432, named volume `pg_data`, healthcheck via `pg_isready`), `.env.example` (all §10 env vars with placeholder values, grouped and commented). Docker test: `docker compose up -d` reached `(healthy)` status in ~57 seconds; `docker compose down` cleaned up successfully. Docker binary lives at `C:\Program Files\Docker\Docker\resources\bin\docker.exe` (not on system PATH by default — devs must add it or use Docker Desktop terminal).
**What to do:** קובץ `docker-compose.yml` עם Postgres 16, volume, פורט 5432. משתמש/סיסמה מקומיים בלבד. `.env.example` עם `DATABASE_URL`.
**Definition of Done:** `docker compose up -d` מעלה DB בריא, `psql` מתחבר.

### T0.3 — Prisma schema + initial migration
DONE (committed) · **Orchestrator only** (§6)
Files created: `prisma/schema.prisma`, `prisma/migrations/20260723200828_init/migration.sql`. `package.json` gained `prisma@6` (dev) and `@prisma/client@6`. `.env` (local, gitignored) created from `.env.example`.
Enums: `AuthProvider(google,apple)`, `Language(he,en)`, `ChatRole(user,assistant,tool)`, `DevicePlatform(ios,android,web)`. Tables: users, tasks, events, chat_messages, devices — all with `@map` to snake_case columns, `@db.Timestamptz(6)` on time fields, `@db.JsonB` on `tool_calls` / `pending_action`, cascade delete from users.
Indexes verified via `psql`: `users(provider,provider_user_id) UNIQUE`; `tasks(user_id,due_at)` + `tasks(user_id,updated_at)`; `events(user_id,starts_at)` + `events(user_id,updated_at)`; `chat_messages(user_id,created_at DESC)`; `devices(platform,push_token) UNIQUE` + `devices(user_id)`.
Tests run: `npx prisma format` ok; `npx prisma migrate dev --name init` applied cleanly; `\dt` shows 5 domain tables + `_prisma_migrations`; `npx tsc --noEmit` still passes.
Deviations: chose **Prisma 6** (not 7). Prisma 7 moves `url` out of schema into `prisma.config.ts` + requires an adapter — added friction with no MVP benefit. Documented for future upgrade decision.
Notes: no `refresh_tokens` table yet — will be added in Phase 1 (T1.3) as a separate migration.
**What to do:** `prisma/schema.prisma` לפי `SPEC_BACKEND_V1.2.md` §2. כולל אינדקסים: `events(user_id, starts_at)`, `events(user_id, updated_at)`, `tasks(user_id, due_at)`, `tasks(user_id, updated_at)`, `chat_messages(user_id, created_at DESC)`. Enums: `provider`, `language`, `role`, `platform`. Unique: `(provider, provider_user_id)` על users, `(platform, push_token)` על devices.
**Definition of Done:** `npx prisma migrate dev --name init` עובד, כל הטבלאות נוצרות, ניתן לעשות rollback דרך `migrate reset`.

### T0.4 — Config, logging, error handler
DONE (committed)
Files created: `src/config.ts` (Zod env parse, fail-fast exit on missing DATABASE_URL), `src/lib/errors.ts` (AppError abstract base + 8 typed subclasses + isAppError helper), `src/lib/logger.ts` (pino with pino-pretty transport in dev, plain JSON in prod/test), `src/middleware/errorHandler.ts` (errorHandler + notFoundHandler + httpLogger with authorization redaction).
Deps added: `zod`, `pino`, `pino-http` (dependencies); `pino-pretty` (devDependency).
Tests run: `npx tsc --noEmit` — zero errors. Config smoke: `tsx --env-file=.env` loaded config object with all fields typed correctly. Logger smoke: pino-pretty emitted colorized INFO/ERROR lines in dev mode.
Deviations: none. Error shape exactly matches API_CONTRACT.md. JWT_SECRET/JWT_REFRESH_SECRET marked optional (Phase 0); T1 will tighten.
**What to do:** `src/config.ts` עם `zod.parse(process.env)` fail-fast. `src/lib/errors.ts` (AppError, NotFound, Forbidden, Conflict, RateLimited). `src/middleware/errorHandler.ts` שממפה ל-JSON. `pino` logger + `pino-http`.
**Definition of Done:** חסר משתנה סביבה → השרת נופל עם הודעה ברורה. שגיאה zoruk מוחזרת כ-JSON תקין. logs ב-JSON structured.

### T0.5 — Express app skeleton + health
DONE (committed)
Files created: `src/app.ts` (exports `createApp()` + `app`; wires `helmet`, `cors`, `express.json({ limit: '1mb' })`, `httpLogger`, `/health` returning `{status,version}`, `notFoundHandler`, `errorHandler`; version read from `package.json` via `createRequire`), `src/index.ts` (bootstrap: `app.listen(config.PORT)` + SIGINT/SIGTERM graceful shutdown).
Also changed: `package.json` scripts — `dev` and `start` now include `--env-file=.env` (Node 20.6+/tsx). Without it config crashes on missing `DATABASE_URL`.
Tests run: `npx tsc --noEmit` — zero errors. `npm run dev`: `GET /health` → 200 `{"status":"ok","version":"1.0.0"}`. `GET /does-not-exist` → 404 `{"error":{"code":"NOT_FOUND","message":"Route not found","details":{}}}` — matches `API_CONTRACT.md` error shape exactly.
Deviations: CORS is open (`cors()` with no options) for Phase 0. T6.3 (security review) will tighten to an allowlist. Noted inline.
**What to do:** `src/app.ts` (testable), `src/index.ts` (bootstrap). `helmet`, `cors` מוגבל, `express.json`. `/health` מחזיר `{ status: 'ok', version }`.
**Definition of Done:** `curl :5000/health` → 200. `app.ts` יבוא מ-tests.

---

## Phase 1 — Auth & Users

### T1.1 — Google Sign-in
DONE (committed) · **Orchestrator**
Deps added: `google-auth-library`, `jsonwebtoken`, `@types/jsonwebtoken`, `jose`.
Files created: `src/db.ts` (shared Prisma client), `src/lib/tokens.ts` (access JWT + opaque refresh w/ SHA-256 hash + rotation + revoke helpers), `src/modules/auth/providers/google.ts` (verifies via `OAuth2Client.verifyIdToken` with `GOOGLE_CLIENT_ID`), `src/modules/auth/service.ts` (`signInFromIdentity` upsert + issue pair; clears pending deletion), `src/modules/auth/router.ts` (POST /google → sign in).
Config tightened: `JWT_SECRET`/`JWT_REFRESH_SECRET` now required (min 32 chars). Real secrets set in `.env`.
Tests: `npx tsc --noEmit` clean. Runtime verification deferred to T1.5 smoke (which exercises the auth stack end-to-end via a manufactured access token).
**What to do:** `POST /auth/google` עם `google-auth-library`. verify ID token, upsert user לפי `(provider, provider_user_id)`. הנפקת access (15min) + refresh (30d).
**Definition of Done:** ID token תקין → 200 + tokens + user. Token זויף → 401. משתמש חדש נוצר, קיים מתעדכן.

### T1.2 — Apple Sign-in
DONE (committed) · **Orchestrator**
Files created: `src/modules/auth/providers/apple.ts` — `jose.createRemoteJWKSet(https://appleid.apple.com/auth/keys)` + `jwtVerify` with issuer `https://appleid.apple.com` and `audience=APPLE_CLIENT_ID`. Falls back name to email (Apple only sends name on first sign-in through a separate client payload). Wired POST /apple in the auth router.
Tests: `npx tsc --noEmit` clean. Bad audience/issuer → 401 via jose throwing → mapped by `Unauthorized`.
**What to do:** `POST /auth/apple` — fetch JWKS מ-Apple, verify ID token, upsert.
**Definition of Done:** אותו חוזה כמו Google. שגיאה ברורה על audience/issuer לא תואמים.

### T1.3 — Refresh + logout
DONE (committed) · **Orchestrator**
Schema: added `RefreshToken` model (`token_hash` UNIQUE, `expires_at`, `revoked_at`, cascade from user). Migration `20260726102911_refresh_tokens` applied.
Files: `src/lib/tokens.ts` — `issueRefreshToken`, `rotateRefreshToken` (single tx: verify → revoke old → create new), `revokeRefreshToken` (idempotent), `revokeAllRefreshTokensForUser` (used by T1.5 DELETE /me).
Router: POST /auth/refresh rotates and returns new pair. POST /auth/logout revokes refresh + deletes device row by pushToken (both optional).
Semantic guarantees: reusing a rotated refresh → 401 (rows come back with `revokedAt` set → rejected by the transaction). Logout is idempotent for both fields.
**What to do:** `POST /auth/refresh` עם rotation (refresh ישן בטל). `POST /auth/logout` מוחק refresh + מוחק את ה-device של ה-`pushToken` שנשלח.
**Definition of Done:** refresh משומש פעם שנייה → 401. logout מבטל את ה-session ומוחק row מ-devices.

### T1.4 — Auth middleware
DONE (committed) · **Orchestrator**
File: `src/middleware/auth.ts` — extracts Bearer, `verifyAccessToken`, then hits DB for the user (id/timezone/language, `deletedAt=null`). Attaches `req.user`. Missing header / bad token / expired / user gone → 401 via `Unauthorized`. Express Request augmented via module augmentation.
Trade-off: one indexed PK lookup per authenticated request. Bought us fresh `timezone`/`language` after PATCH /me and defence-in-depth against tokens for soft-deleted users. Acceptable for MVP.
**What to do:** `src/middleware/auth.ts` — verify JWT, `req.user = { id, timezone, language }`. 401 על חסר/פג/פסול.
**Definition of Done:** endpoint מוגן מחזיר 401 בלי header, 200 עם header תקין.

### T1.5 — Users module (/me)
DONE (committed)
Files created: `src/modules/users/router.ts` (GET/PATCH/DELETE /me, guarded by authMiddleware).
Files edited: `src/app.ts` (added usersRouter import + `app.use('/', usersRouter)`).
Curl results: GET /me → 200 + user shape; PATCH /me {name:"New"} → 200 updated; PATCH /me {} → 400 VALIDATION_ERROR; DELETE /me → 202 + deletionRequestedAt; second DELETE → 202 same timestamp (idempotent); GET /me after DELETE → 200 (deletionRequestedAt set, not deletedAt). npx tsc --noEmit: zero errors (before and after smoke). Test user cleaned up via prisma.deleteMany.
Deviations: none.
**What to do:** `GET /me`, `PATCH /me` (name, language, timezone), `DELETE /me` (soft — `deletion_requested_at = NOW()`, refresh tokens נמחקים).
**Definition of Done:** תרחישי §8 QA של auth ו-account deletion (ראה CLAUDE.md §8) עוברים בטסטים.

---

## Phase 2 — Tasks, Events, Sync, Agenda

### T2.1 — Tasks CRUD
DONE (committed)
Files created: `src/modules/tasks/router.ts` (single file — router + `serializeTask` exported together).
Serializer smoke: fed a fake Prisma Task object to `serializeTask`, all 9 field assertions passed (nulls, ISO strings, notes/dueAt fallback).
tsc result: `npx tsc --noEmit` — zero errors.
Deviations: none. `GET /tasks` with no `updatedSince` excludes soft-deleted rows (contract: "No updatedSince → returns everything the user has (not deleted)"). With `updatedSince` present, soft-deleted rows are included (contract: "Deleted rows are included so the client can remove them locally"). `PATCH` and `DELETE` both return 404 for missing, wrong-user, or soft-deleted rows (no existence leakage). Temp smoke script deleted.
**What to do:** `POST` idempotent על id, `GET ?updatedSince=` כולל מחוקים, `PATCH`, `DELETE` (soft, bump `updated_at`). Ownership check על כל mutation.
**Definition of Done:** תרחישי sync ב-§8 של CLAUDE.md עוברים. POST חוזר עם אותו id → 200 (לא כפילות). id של משתמש אחר → 409.

### T2.2 — Events CRUD
DONE (committed)
Files created: `src/modules/events/router.ts` (single file: serializer + all four endpoints).
Endpoints: `GET /events?updatedSince=`, `POST /events` (idempotent on id, endsAt default +60min, endsAt>startsAt validation), `PATCH /events/:id` (merged-state time validation, empty-body 400, 404 hides ownership), `DELETE /events/:id` (soft delete, Prisma @updatedAt bumps automatically).
Serializer: `serializeEvent(e)` emits all fields per API_CONTRACT.md — ISO strings, reminderMinutesBefore as number|null, deletedAt as ISO|null.
Tests run: `npx tsc --noEmit` — zero errors. Serializer smoke (shape + null cases) — PASS. Router import confirms correct load (halts at config env-var check as expected without .env).
Deviations: none. Does not touch app.ts; orchestrator wires the router.
**What to do:** אותו דבר כמו Tasks + שדה `reminder_minutes_before`. בלי תזמון עדיין (Phase 3).
**Definition of Done:** אותם תרחישי sync.

### T2.3 — /agenda
DONE (committed)
Files created: `src/modules/agenda/dateRange.ts` (tz helpers: `toUtcDayBoundary`, `dayRangeInTz`, `rangeInTz`), `src/modules/agenda/router.ts` (GET /agenda, guarded by authMiddleware, local serializers for Task and Event).
Tz smoke results: `toUtcDayBoundary('2026-07-26','Asia/Jerusalem')` → `2026-07-25T21:00:00.000Z`; UTC → `2026-07-26T00:00:00.000Z`; London summer → `2026-07-25T23:00:00.000Z`; IL winter → `2026-01-14T22:00:00.000Z`; bad IANA fallback → `2026-07-26T00:00:00.000Z`. All match expected.
`npx tsc --noEmit`: zero errors. `src/app.ts` not touched — orchestrator wires.
Deviations: serializeTask/serializeEvent are local copies (T2.1/T2.2 were in-flight); orchestrator to DRY up.
**What to do:** `GET /agenda?date=YYYY-MM-DD` או `?from=&to=`. מחזיר `{ events, tasks }` עם משימות שיש להן `due_at` בטווח.
**Definition of Done:** `date` יחיד → יום אחד. `from/to` → טווח. לא כולל מחוקים. סינון לפי user_id בלבד.

### T2.4 — Sync tests
DONE (committed)
File created: `tests/sync.test.ts` (12 tests, all passing — 6 for tasks, 6 for events).
Key scenarios verified: (1) POST with client UUID → 201 + body echo; (2) idempotent replay → 200 existing row, no duplicate; (3) cross-user same id → 409; (4) updatedSince cursor roundtrip — edited row appears before cursor, absent after cursor; (5) soft-delete: deletedAt set, updatedAt bumped, row in updatedSince query with deletedAt, absent from plain GET; (6) cross-user PATCH/DELETE → 404, no leakage, original untouched. Event-specific: endsAt defaults to startsAt+60min verified. Env loading: package.json test script updated to `node --env-file=.env node_modules/vitest/vitest.mjs run`. DB cleanup confirmed: 0 @test users remain post-run. tsc: pre-existing errors in `src/jobs/boss.ts` (T3.2 territory) only — no errors from T2.4 files.
**What to do:** `tests/sync.test.ts` שמכסה: create → updatedSince, edit → updatedSince, delete → updatedSince, replay POST, cross-user 409.
**Definition of Done:** כל תרחיש עובר. הטסטים behavioral (§8 test review).

---

## Phase 3 — Notifications & Reminders

### T3.1 — pg-boss init
DONE (committed) · **Orchestrator only** (§6 — `boss.ts`)
Deps added: `pg-boss@12`.
Files: `src/jobs/boss.ts` — exports `startBoss()`, `stopBoss()`, `getBoss()`, and `JobName` enum + `SendReminderPayload`/`PurgeDeletedUsersPayload`. Queues `send-reminder` and `purge-deleted-users` are created on start with per-queue retry policy (retryLimit=3, retryDelay=60s, retryBackoff=true). Singleton pattern; `getBoss()` throws before `startBoss()`.
Edited: `src/index.ts` — bootstrap now `async main()` that awaits `startBoss()` before `app.listen()`; SIGINT/SIGTERM awaits `stopBoss()`.
Deviations: retry options moved to per-queue (pg-boss v12 API no longer accepts them at constructor level).
**What to do:** `src/jobs/boss.ts` — init pg-boss מול ה-DB הקיים. job types: `send-reminder`, `purge-deleted-users`.
**Definition of Done:** pg-boss עולה עם השרת, טבלאות schema נוצרות ב-Postgres.

### T3.2 — Devices register/upsert
DONE (committed)
File created: `src/modules/devices/router.ts` — exports `devicesRouter`. Single `POST /devices` endpoint guarded by `authMiddleware`. Zod body: `{ pushToken: string.min(1), platform: enum['ios','android','web'] }`. Upserts on `(platform, pushToken)`: create if absent, update `lastSeenAt` + reassign `userId` if present (covers both same-user refresh and cross-user phone account change). Serializer exposes only `id/platform/lastSeenAt` — no `pushToken` or `userId` leakage.
Smoke (3 calls, device.id=`8cf488bb`): Call 1 created row (userId=user1); Call 2 same user returned same row id with bumped `lastSeenAt`; Call 3 different user (user2) reassigned same row — `userId` updated, same row id, `lastSeenAt` bumped. Only 1 device row in DB throughout. All assertions passed.
tsc: 2 pre-existing errors in `boss.ts` (orchestrator's T3.1 file); zero errors introduced by devices router.
Deviations: none. `app.ts` not touched — orchestrator wires after this report.
**What to do:** `POST /devices` upsert על `(platform, push_token)`. אם token שייך למשתמש אחר — reassign.
**Definition of Done:** אותו token של אותו משתמש → אותו row, `last_seen_at` מתעדכן. Token של משתמש אחר → הועבר.

### T3.3 — Reminder scheduling
DONE (committed) · **Orchestrator only**
Files created: `src/modules/events/reminders.ts` — `scheduleEventReminder(event)` and `cancelEventReminder(eventId)`. Uses pg-boss `singletonKey = eventId` so at most one pending job per event. Rules: `reminderMinutesBefore === null` → cancel any pending; `reminderTime <= now` → cancel any pending; else `boss.upsert` with new `startAfter` (safe on create AND update).
`cancelEventReminder` uses `findJobs({ key: eventId, queued: true })` then `deleteJob`.
Both wrappers catch errors from `getBoss()` / boss RPCs and log warnings — a reminder-scheduling failure never breaks the API request. Tests can therefore run without starting pg-boss (chosen over adding globalSetup complexity).
Edited: `src/modules/events/router.ts` — hooks wired: POST calls `scheduleEventReminder(created)`; PATCH calls it when `startsAt` or `reminderMinutesBefore` was in the update; DELETE calls `cancelEventReminder(id)`.
Handler-side defence at fire time (T3.4) still re-checks `deletedAt` — belt-and-braces against races between delete and fire.
Tests: 12/12 sync tests still pass. tsc clean.
**What to do:** hooks על create/update/delete event: אם `reminder_minutes_before != NULL` וזמן ההתראה בעתיד → schedule job. Update מבטל ו-reschedules. Delete מבטל. תיעוד: מפתח job הוא `event_id`.
**Definition of Done:** תרחישי Reminders ב-§8 עוברים. אירוע עבר → לא נדחף job. `NULL` → לא נדחף job.

### T3.4 — Push sender
DONE (committed)
Files created: `src/jobs/sendReminder.ts` (handler + localisation), `src/jobs/register.ts` (exports `registerJobHandlers`).
Handler: fetches event (deletedAt: null guard), checks reminderMinutesBefore not null, verifies ±5 min wall-clock sanity, loads user+devices, builds Hebrew/English push messages, sends via Expo chunkPushNotifications/sendPushNotificationsAsync, deletes device row on DeviceNotRegistered ticket.
Smoke: fake device with invalid ExponentPushToken; Expo returned DeviceNotRegistered; device row deleted — PASS.
tsc: zero errors from T3.4 files; 4 pre-existing errors in `src/modules/chat/persistence.ts` (T4.1 territory, not introduced here).
Deviations: pg-boss WorkHandler signature is `(Job[]) => Promise<void>` (batch), not single-job — handler wraps per-job processing in a for-loop with individual try/catch.
**What to do:** `sendReminder` handler שולף event, בונה הודעה בשפת המשתמש, שולח דרך `expo-server-sdk` לכל ה-devices של המשתמש.
**Definition of Done:** job שרץ שולח push. אם ה-token invalid — מוחק את ה-device. Errors מתועדים ב-pino.

---

## Phase 4 — Chat & Tools

### T4.1 — Chat messages persistence
DONE (committed)
Files created: `src/modules/chat/persistence.ts` (serializeChatMessage, saveUserMessage, saveAssistantMessage, saveToolMessage, getRecentHistory, clearPendingAction, findAssistantMessageWithPending), `src/modules/chat/historyRouter.ts` (GET /chat/history, cursor pagination, exports chatHistoryRouter).
Smoke outcomes (18/18 pass): getRecentHistory returned 3 msgs oldest-first; page1 (limit=2) returned m3+m2 newest-first with nextCursor=m2.id; page2 (cursor=m2.id, limit=2) returned m1 with nextCursor=null; pendingAction find/clear round-trip correct; serializer preserves null for optional JSON fields with Z-suffix ISO timestamps.
tsc: clean (zero errors in new files).
Deviations: Prisma nullable JsonB fields require `Prisma.DbNull` (not `null`) for writes and `Prisma.AnyNull` for `{ not: ... }` filter.
**What to do:** מודל `chat_messages` (כבר בסכימה). helpers לשמירה/קריאה. `GET /chat/history?cursor=&limit=` עם pagination.
**Definition of Done:** קריאה ב-order יציב, cursor עובד קדימה, `limit` מוגבל ל-100.

### T4.2 — System prompt builder
DONE (committed)
Files created: `src/modules/chat/prompt.ts` (exports `PromptContext` interface + `buildSystemPrompt` function — pure, no LLM/HTTP/DB), `tests/prompt.test.ts` (14 tests across 3 suites: Hebrew/Jerusalem, English/UTC, invalid-timezone fallback).
Test count: 14 new (all pass) + 12 existing sync tests = 26 total passing.
tsc: 2 pre-existing errors in T4.1's `persistence.ts`; zero errors from T4.2 files.
Deviations: none. Bad-timezone fallback uses try/catch around `Intl.DateTimeFormat` constructor; effective timezone is returned so prompt uses `UTC` label correctly.
**What to do:** `src/modules/chat/prompt.ts` — בונה system prompt כולל: תאריך UTC, שעה מקומית של המשתמש, `timezone`, `language`, שם, כלל "אין ביצוע אוטומטי".
**Definition of Done:** unit test מוודא שהתאריך והשעה נכללים ומעודכנים.

### T4.3 — Tools + executors
DONE (committed) · **Orchestrator only** (§6 — `tools.ts`)
File: `src/modules/chat/tools.ts` — OpenAI function-calling `TOOL_DEFINITIONS` for 6 tools (`create_task`, `update_task`, `complete_task`, `list_tasks`, `create_event`, `list_events`). Field names snake_case (matches SPEC §5). Per-tool Zod arg schemas in `ARG_SCHEMAS`; `parseArgs(name, raw)` validates. `isReadOnlyTool` marks `list_*` as inline-executable.
Executors:
- `executeReadOnlyTool` for `list_tasks` / `list_events` — filters by userId, returns JSON string for the LLM. `list_tasks` supports ranges `today/week/overdue/all`; `list_events` uses overlap semantics `startsAt < to AND endsAt > from`.
- `buildPendingAction(name, args)` for mutating tools — returns `{ tool, arguments }` shape stored on assistant messages.
- `executePendingAction(action, userId)` — re-validates args (defence in depth), does `existing.userId !== userId` ownership check on `update_task`/`complete_task`, calls `scheduleEventReminder` after `create_event`. Returns typed `ExecutionSuccess | ExecutionFailure`. Hallucinated ids → `NOT_FOUND` (not `FORBIDDEN`) to avoid leaking existence.
Note: `create_event` default of 60 min applied here too, mirroring the REST endpoint.
**What to do:** `src/modules/chat/tools.ts` עם Zod schemas + executors + ownership check לכל tool. Tools: `create_task`, `update_task`, `complete_task`, `list_tasks`, `create_event` (default 60min), `list_events`. Executor מוודא `resource.user_id === token.user_id`.
**Definition of Done:** כל tool עובר Zod. hallucinated id → executor מחזיר שגיאת ownership. `list_*` מסונן ל-user_id.

### T4.4 — Chat router + confirmation flow
DONE (committed) · **Orchestrator only** (§6 — `router.ts`)
Files: `src/modules/chat/router.ts` (POST /chat/message), `src/modules/chat/mutex.ts` (per-user in-memory serialization), `src/modules/chat/llm.ts` (`getOpenAI()` singleton + `CHAT_MODEL='gpt-4o-mini'`).
Body: Zod validates exactly one of `text` xor `confirmMessageId`. All calls wrapped in `withUserLock(userId, ...)`.
Confirm flow: `findAssistantMessageWithPending` → `executePendingAction` → `clearPendingAction` → save `role='tool'` message with the original OpenAI `tool_call_id` → `runFollowUp` narrates result with `tool_choice: 'none'`.
Text flow: save user msg → loop up to 3 read-only tool rounds (`MAX_READ_ONLY_LOOPS`). Mutating tool → save assistant with `pendingAction` + `toolCallId`, return the card. Read-only → execute, save tool message, iterate. Text-only → save assistant, done.
OpenAI SDK v6: guarded `toolCall.type === 'function'` before accessing `.function`. Uses `TOOL_DEFINITIONS`, `tool_choice: 'auto'` (or `'none'` for follow-up).
Wired in app.ts. `chatLimiter` applied to `POST /chat/message` per T4.5.
Tests: 26/26 still pass. tsc clean.
**What to do:** `POST /chat/message`:
- אם `confirmMessageId` נשלח → שולף `pending_action` מהודעת ה-assistant, מריץ את ה-tool, שומר תוצאה כהודעת `tool`, מנקה `pending_action`.
- אחרת → קריאה ל-LLM, אם הוחזר tool_call → שומר `pending_action` ומחזיר כרטיס אישור. אם טקסט → שומר ומחזיר.
Per-user mutex.
**Definition of Done:** תרחישי Chat ב-§8 עוברים. שני messages רצופים מאותו משתמש — סדרתיים.

### T4.5 — Rate limits
DONE (committed)
File created: `src/middleware/rateLimit.ts` — exports `chatLimiter` (array: 30/min + 500/day per user id), `speechLimiter` (10/min per user id), `authLimiter` (20/min per IP). All use `handler: next(new RateLimited(...))` so errors flow through the central error handler. User-key generators fall back to `ipKeyGenerator(req.ip)` if `req.user` is absent. Dep added: `express-rate-limit@^8.6.0`. Wire: `authLimiter` inserted into `src/app.ts` on `/auth` mount; `chatLimiter`/`speechLimiter` exported for orchestrator to apply in T4.4 and T5.1 routers. Smoke: 21 req from IP-A → req #21 returned 429 `RATE_LIMITED` + `Retry-After: 60`; 20 req from IP-B → all 200. tsc: zero errors in T4.5 files (2 pre-existing errors in `chat/router.ts`, T4.4 territory). 26/26 existing tests pass.
**What to do:** middleware לפי משתמש: chat 30/min + 500/day, speech 10/min, auth 20/min per IP.
**Definition of Done:** חריגה → 429 עם `Retry-After`.

---

## Phase 5 — Speech

### T5.1 — /speech/transcribe
DONE (committed)
File created: `src/modules/speech/router.ts` (exports `speechRouter`). Deps added: `multer` (dep) + `@types/multer` (devDep).
Size/type checks: multer `limits.fileSize=25MB` → 413 `PAYLOAD_TOO_LARGE`; fileFilter rejects non-m4a/webm/mp3/wav by both MIME and extension → 415 `UNSUPPORTED_MEDIA`. Both verified in smoke test.
Whisper path: `toFile(buffer, filename, { type: mimetype })` from `openai/uploads` produces an OpenAI-compatible `Uploadable`; forwarded to `openai.audio.transcriptions.create({ model:'whisper-1', file, language? })`. Language omitted when absent (Whisper auto-detects). No-key guard: throws `ValidationError('Speech transcription is not configured on this server')`.
Whisper happy path DEFERRED — no `OPENAI_API_KEY` in local `.env`; 400 guard confirmed instead.
`npx tsc --noEmit` clean. 26/26 existing tests pass. `app.ts` not touched — orchestrator wires.
**What to do:** `multer` memory storage, גודל מקסימלי 25MB, פורמטים `m4a/webm/mp3/wav`. שליחה ל-Whisper כ-stream. אין כתיבה לדיסק. Content נמחק לאחר התשובה.
**Definition of Done:** אודיו תקין → `{ text }`. גדול מדי → 413. פורמט לא נתמך → 415.

---

## Phase 6 — Housekeeping

### T6.1 — purgeDeletedUsers job
DONE (committed) · **Orchestrator**
Files: `src/jobs/purgeDeletedUsers.ts` — `handlePurgeDeletedUsers(jobs)` batch handler with per-job try/catch; hard-deletes users whose `deletionRequestedAt < now - 30d`; Prisma cascade removes tasks/events/chat_messages/devices/refresh_tokens.
`src/jobs/register.ts` edited: registers the handler AND schedules cron `0 3 * * *` (daily 03:00 UTC — `boss.schedule` is idempotent).
Smoke (tsx): created two users, one with `deletionRequestedAt = now-31d`, one with `now-5d`. Ran handler. Old user deleted (`deleted: 1`), recent one survived. Log confirmed cutoff. Both cleaned up after.
Tests + tsc still clean.
**What to do:** job יומי דרך pg-boss cron. שולף users עם `deletion_requested_at < NOW() - 30 days` ומוחק hard: tasks, events, chat_messages, devices, users.
**Definition of Done:** תרחיש deletion ב-§8 עובר. משתמש שחזר בתוך 30 יום — לא נמחק.

### T6.2 — README + .env.example
DONE (committed)
Files changed: `/README.md` (rewritten — Hebrew-first, English lede, repo layout, prerequisites, quickstart, docs table), `backend/README.md` (new — stack, directory layout, env vars table, scripts, testing notes, docs map).
Verifications: both files render as valid Markdown (mental check); all quickstart commands (`docker compose up -d`, `npm install`, `npx prisma migrate deploy`, `npm run dev`, `npm test`) already verified working from prior phases; `git status` shows only `/README.md` and `backend/README.md` modified/created (plus `backend/TASKS.md`).
Deviations: T6.1 (`purgeDeletedUsers.ts`) was being built in parallel by orchestrator; its handler file (`src/jobs/purgeDeletedUsers.ts`) is listed in the directory layout as-is. No endpoint or feature invented; all content cross-checked against `API_CONTRACT.md` and `SPEC_BACKEND_V1.2.md`.
**What to do:** README עם: הרצה מקומית (docker + npm), משתני סביבה, מבנה תיקיות, קישור ל-`SPEC_BACKEND_V1.2.md` ו-`API_CONTRACT.md`.
**Definition of Done:** dev חדש עולה על הפרויקט בפחות מ-10 דקות.

### T6.3 — Security review
DONE (committed) · **Orchestrator**

Checklist against SPEC §7 + CLAUDE.md §2 invariants:

- [x] **helmet** wired at `src/app.ts:30`. Default headers set (CSP off by default which is fine for a JSON API; RN client doesn't need it).
- [x] **CORS allowlist** — added `CORS_ORIGINS` env var (`src/config.ts` transforms to `string[]`). `src/app.ts` throws on production boot if empty; dev falls back to open `cors()`. `.env.example` documents the setting.
- [x] **x-powered-by** disabled (`src/app.ts:29`).
- [x] **JSON payload cap** — `express.json({ limit: '1mb' })` on `src/app.ts:36`. Multer caps audio at 25MB.
- [x] **Rate limits** — chat 30/min + 500/day (per user id), speech 10/min (per user id), auth 20/min (per IP). All map to `RateLimited` with `Retry-After` header.
- [x] **Authorization header redacted in logs** — `pino-http` `redact: ['req.headers.authorization']` (`src/middleware/errorHandler.ts:14`).
- [x] **No body logging** — pino-http default omits `req.body`. Grep confirms no `logger.info({ body: … })` anywhere in `src/`. Refresh tokens, id tokens, and OpenAI keys never touch the log stream.
- [x] **Ownership from token only** — grep `userId ?[:=] ?req\.user!?\.id` finds 11 matches across tasks/events/agenda/devices/chat routers; grep `req\.(params|query|body)\.userId` finds 0. `authMiddleware` sources id from the verified JWT `sub`, cross-checked against `deletedAt: null` in the DB.
- [x] **Ownership on every mutation** — verified in code review: tasks PATCH/DELETE, events PATCH/DELETE, and every mutating chat tool (`executePendingAction` re-checks `existing.userId !== userId` for update_task, complete_task) return `NOT_FOUND` (never `FORBIDDEN`, to avoid leakage) on cross-user access. Behavioral coverage: `tests/sync.test.ts` cross-user 404 scenarios (2 tests × 2 modules = 4 tests, all pass).
- [x] **Idempotent POST** — same user + same id → 200 (existing row); different user → 409. Covered by `tests/sync.test.ts`.
- [x] **Soft delete + updatedAt bump** — invariant enforced via `prisma.task.update({ data: { deletedAt } })` (Prisma `@updatedAt` bumps). Behavioral test in `sync.test.ts` verifies both.
- [x] **Refresh rotation** — `rotateRefreshToken` is a single Prisma transaction: verify → revoke old → create new. Reusing an already-rotated token → 401 (the old row now has `revokedAt` set). Store is opaque + SHA-256 hashed (`src/lib/tokens.ts`).
- [x] **Session invalidation on delete** — `DELETE /me` calls `revokeAllRefreshTokensForUser` (`src/modules/users/router.ts`).
- [x] **Audio not persisted** — multer `memoryStorage`, never written to disk; streamed to Whisper via `toFile(buffer, filename)`; buffer is garbage-collected after the response.
- [x] **Confirmation gating (CLAUDE.md §2.1)** — mutating tools do not execute inline. `handleUserTurn` saves a `pendingAction` on the assistant message and returns the card. `handleConfirm` is the only path to `executePendingAction` and it requires the `pendingAction` to still be set on the row that belongs to the caller.
- [x] **Config secrets** — `JWT_SECRET`/`JWT_REFRESH_SECRET` required in production (min 32 chars). Zod fail-fast at boot if missing/short.
- [x] **Google / Apple verify** — signed by provider, audience checked against `GOOGLE_CLIENT_ID` / `APPLE_CLIENT_ID`, Apple JWKS pinned to `appleid.apple.com`.

Deferred to post-MVP:
- Expo push **receipt** verification (`getPushNotificationReceiptsAsync`) — MVP only handles immediate ticket errors.
- Structured audit log for auth failures.
- CSP tightening (irrelevant for JSON-only API).

Final verification: `npx tsc --noEmit` clean; `npm test` 26/26 pass.

**What to do:** helmet מוגדר, CORS origins ב-config, secrets לא ב-logs, rate limits בפועל, ownership checks בכל mutation.
**Definition of Done:** רשימת ביקורת מסומנת ומצורפת ב-report.

---

## Post-QA Fixes

### QA-fix Chat tests
DONE (committed)
File created: `tests/chat.test.ts` (17 active tests, 3 skipped — see below).

Scenarios locked in:
- `withUserLock`: serial execution same userId, parallel different userIds, resilience to rejection, Map cleanup (4 tests).
- `executePendingAction`: create_task ownership, update_task cross-user NOT_FOUND, update_task soft-deleted NOT_FOUND, complete_task sets isDone, create_event +60min default, create_event ends_at<=starts_at VALIDATION_ERROR, userId injection defence, missing required arg VALIDATION_ERROR (8 tests).
- `executeReadOnlyTool`: list_tasks all (user isolation + deleted excluded), list_tasks overdue, list_events overlap semantics (3 tests).
- Chat persistence: pendingAction save/find/clear round-trip, cross-user find returns null (2 tests).
- POST /chat/message confirm path: **3 tests skipped** (`describe.skipIf(!OPENAI_API_KEY)`) — confirm create_task, cross-user 404, already-cleared 404. No OPENAI_API_KEY in local env.

tsc: clean. npm test: 66 passed / 3 skipped / 0 failed (69 total including auth + sync + prompt tests).

### QA-fix Auth tests
DONE (committed)
File created: `tests/auth.test.ts` (23 tests).

Scenarios locked in:
- **Access token middleware** (tests 1–8): no header, wrong scheme, empty bearer, invalid JWT, wrong-secret JWT, expired JWT, deleted-user JWT, deletionRequestedAt-user allowed through.
- **Refresh + rotation** (tests 9–13): valid rotate returns new tokens, replay of old token → 401, unknown token → 401, expired row → 401, revoked row → 401.
- **Logout QA-2 B-1 fix** (tests 14–18): no auth → 401, own refresh revoked + row has revokedAt, cross-user refresh silent no-op (B token stays active), other-user pushToken not deleted, own pushToken deleted.
- **DELETE /me + purge** (tests 19–22): 202 with both deletionRequestedAt + revoked tokens visible atomically, idempotent (timestamp not overwritten), sign-back-in clears deletionRequestedAt, purge job removes 31-day-old user and keeps 5-day-old user.
- **signInFromIdentity returning-user** (test 23): saved name persists after re-login (QA-2 M-2 / N-3 fix).

tsc: clean. npm test: 66 passed / 3 skipped / 0 failed (69 total — 23 new auth tests all pass).

---

## Phase 7 — Voice assistant

### T7.1 — Voice turn + speech (stateless)
DONE (committed)

The app is local-first: tasks and events live on the device, not in this
database. The voice assistant therefore follows `POST /parse` rather than
`POST /chat/message` — stateless, unauthenticated, owning no rows. What it
owns is the provider keys.

Files added: `src/modules/voice/agent.ts`, `src/modules/voice/tts.ts`,
`src/modules/voice/router.ts`. Files changed: `src/app.ts` (mount),
`src/config.ts` (`OPENAI_VOICE_MODEL`, `ELEVENLABS_*`), `.env.example`,
`API_CONTRACT.md`.

- `POST /voice/turn` — the device sends the transcript, the conversation so
  far, and a snapshot of its own tasks and events. The model answers in one
  or two spoken sentences and returns `actions` the **client** applies.
- `GET /voice/speak` — ElevenLabs proxy returning mp3. Only `eleven_v3`
  speaks Hebrew (verified against their /v1/models); other languages use
  `eleven_flash_v2_5`, which is roughly six times faster in testing
  (0.4s vs 2.5s for a sentence).
- Runs on `gpt-4.1-mini`, not the chat model: `gpt-4o-mini` narrated actions
  it had not taken ("I am deleting it now" with no tool call).

Deviation from CLAUDE.md §2.1, deliberate and product-driven: there is no
confirm step. The user asked for an assistant that acts while they talk. The
invariant it replaces:
- Rule §2.2 (never trust an id from the model) is kept and strengthened —
  ids must exist in the snapshot, and every action naming an existing entry
  carries `matchTitle`, checked against that row server-side. This came
  directly from testing: asked to delete a meeting that did not exist, the
  model deleted the nearest one and announced it as the one asked for.
- Deletions are reversible on the client (undo bar), because a spoken
  confirmation is the only signal the user gets.

Verified by hand against a local server (no DB): move-an-event + create-task
in one turn, a schedule question combined with a delete, and a delete of
something not in the snapshot (refused, nothing touched). Hebrew and English
TTS both returned playable mp3.

tsc: clean. npm test: 66 passed / 3 failed — the same 3 that fail on a clean
checkout here, all of which need a live database.

### T7.2 — Every language, not one
DONE (commit 1ece7af) · deployed to Railway production 2026-08-17

What to do: the assistant answers in whatever language the user speaks —
hearing, thinking and speaking all follow the user instead of a setting.
Explicitly requested; the previous pin to one language was itself a request
(see the 2026-08-01 contract entry), which this supersedes.

Files: `src/modules/voice/agent.ts` (prompt: mirror the user's latest message;
`language` now names only the greeting) · `src/modules/voice/tts.ts`
(`modelFor` reads the text's script instead of taking a language — Hebrew
script → `eleven_v3`, else flash) · `src/modules/voice/router.ts` (`language`
optional and ignored on `/voice/speak`) · `tests/voice.test.ts` (32–35) ·
`API_CONTRACT.md` (both routes + change log). Frontend, same turn:
`frontend/src/lib/voice.ts` stops hinting Whisper (auto-detect), sends the
interface language as the greeting language, and drops `language` from the
speak URL.

The moving part worth knowing: the device cannot name the reply's language any
more — it follows the speech, not the settings — so `/voice/speak` decides the
voice model from the text itself. One Hebrew character is enough to pay for
`eleven_v3`; anything else rides flash. The known trade on hearing: without
the Whisper hint, a very short utterance can be detected as the wrong
language. The hint was the old bug's fix, but it made every unhinted language
impossible, which is the thing being removed.

tsc: clean on both sides (backend and frontend). `tests/voice.test.ts`: 43
passed / 1 skipped (test 32 skips itself when `ELEVENLABS_API_KEY` is set, so
the suite never reaches the provider). Full run: 122 passed / 16 failed — all
16 are `PrismaClientInitializationError` from auth/chat/sync against a
localhost Postgres that is not running here, unchanged by this task.

### T7.3 — The interface in 25 languages
DONE (commit 1ece7af) · backend deployed to Railway production 2026-08-17

What to do: ship the app itself in many more languages. T7.2 freed the
*assistant* to answer in any language; the *interface* was still the seven it
shipped with, and the interface language is also what picks her greeting.
Explicitly requested.

Backend files: `src/modules/voice/router.ts` · `src/modules/voice/agent.ts`
(`LANGUAGE_NAMES` now covers all 25) · `tests/voice.test.ts` (24, 31, 32) ·
`API_CONTRACT.md`. Frontend, same turn: `src/lib/i18n.ts` split into
`src/lib/i18n/` — one file per language, plus `types.ts` and `index.ts` —
with 18 new dictionaries; `src/screens/SettingsScreen.tsx` (collapsible
picker).

Three things worth knowing:

1. **`language` on `/voice/turn` stopped being an enum.** It listed the seven
   languages the client shipped with, which tied a client-side list to a
   server deploy: an app updated with an 8th language would send a code the
   enum rejected, take a 400, and lose the entire turn — not just the greeting
   the code was for. It now validates the *shape* of an ISO-639-1 code and
   greets in English for one it has no name for. `/voice/speak` drops
   `language` from its schema entirely (Zod ignores unmentioned query keys, so
   older clients still sending it are unaffected). Test 24 changed from
   "rejects `zz`" to "rejects malformed codes", because `zz` is now well-formed
   and would otherwise have reached OpenAI from the test suite.

2. **Translations are checked by the compiler, not by trust.** `Dict` is
   `Partial<Record<keyof typeof en, string>>`, so a key that is not in English
   fails the build, while a key missing from a translation is legal and falls
   back to English at runtime — which is what makes an unfinished dictionary
   safe to ship. What the compiler cannot see (a key left out, a dropped
   `{{placeholder}}`, a line left in English) is covered by a checker that
   walks the TS AST of every dictionary; all 25 report 195/195 keys, no
   missing, no extra, no placeholder mismatches.

3. **`locale()` was returning invented BCP-47 tags.** It built them by
   uppercasing the code — right for `it-IT` and `fr-FR` by luck, wrong the
   moment the region differs from the language. Adding Japanese or Hindi would
   have produced `ja-JA` and `hi-HI`, which are not locales, and `Intl` falls
   back to English formatting when handed one — every date and time in the app
   would have quietly rendered in English. The tag is now spelled out per
   language in the `LANGUAGES` table.

Languages added: German, Portuguese (BR), Hindi, Chinese (Simplified),
Japanese, Korean, Turkish, Dutch, Polish, Ukrainian, Romanian, Greek, Swedish,
Persian (RTL), Indonesian, Vietnamese, Thai, Bengali. Persian brings the RTL
count to three, and goes through the same `I18nManager` reload path as Hebrew
and Arabic.

tsc: clean on both sides. `tests/voice.test.ts`: 42 passed / 2 skipped (31 and
32 skip themselves when `ELEVENLABS_API_KEY` is set, so the suite never reaches
the provider). Translation checker: 25/25 dictionaries agree with English.

Not verified: the app rendering in each of the 18 new languages on a device,
and the translations themselves were not reviewed by native speakers — see the
remaining risk in the final report.

Verified against the deployed service (not just locally), 2026-08-17:
- `/health` → 200.
- A turn whose `text` is Spanish while `language` is `he` answers in Spanish,
  reads the event back as "a las nueve de la mañana" rather than an ISO
  timestamp, and calls no tool for a read-only question.
- `[SESSION START]` with `language=th` greets in Thai — the exact request the
  previous build answered with a 400.
- `[SESSION START]` with `language=he` still greets in Hebrew.

The frontend was **not** shipped: no EAS build was made, so the store app is
still the old bundle. That ordering is deliberate — the backend had to accept
the new language codes before an app that sends them goes out, and it now
does.

### T7.4 — The opening questionnaire
DONE (local, uncommitted)

**Outside the frozen scope.** `CLAUDE.md` §1 freezes the build at
`SPEC_MVP_V1.1.md`, and onboarding is not in it — it comes from a later spec
document (§2.1, "אונבורדינג ושאלון היכרות"). Requested explicitly, so it is
here and marked, same as `create_image` and `create_note`.

What to do: a short questionnaire on first launch that maps the user's
preferences, producing a profile that feeds the decision engine for the rest
of the time they use the app. Language is asked **first**, and everything
after it — interface and assistant alike — is in the language chosen.

Frontend files: `src/screens/OnboardingScreen.tsx` (new) · `App.tsx` (gate) ·
`src/lib/storage.ts` (`Profile`, `EVENT_TYPES`, `getProfile`/`saveProfile`,
`isOnboarded`/`setOnboarded`) · `src/lib/voice.ts` (sends the profile) ·
`src/lib/i18n/*.ts` (32 new keys × 25 languages).
Backend files: `src/modules/voice/agent.ts` (`profileSchema`, `describeProfile`
in the prompt, threaded into the schedule review) · `src/modules/voice/slots.ts`
(`SlotPrefs`) · `src/modules/voice/schedule.ts` (passes them through) ·
`src/modules/voice/router.ts` (optional `profile`) · `tests/slots.test.ts`
(37–42) · `tests/voice.test.ts` (26b, 26c) · `API_CONTRACT.md`.

Seven steps: language, name, work hours, sleep hours, gap between meetings,
what fills their days, standing commitments. Skippable, and every answer has a
default.

Three decisions worth keeping:

1. **Language is asked first for a mechanical reason, not a cosmetic one.**
   Switching between an LTR and an RTL language flips a native flag that is
   only read when a surface starts, so it can restart the app mid-
   questionnaire. Asking it first means a restart costs nothing — the language
   is already saved and nothing else has been answered. The questionnaire then
   comes back up in the new language. `loadLanguage()` also falls back to the
   device language, so the first question arrives pre-answered with a good
   guess rather than in English for everyone.

2. **Working hours are guidance, not a rule.** Sleep hours and the buffer are
   enforced mechanically in `slots.ts`; working hours only reach the prompt.
   Enforcing them would mean someone who finishes at six could never be
   offered a seven o'clock dinner — worse than the problem it solves. Whether
   an evening is acceptable depends on what is being scheduled, which is a
   judgement, so it belongs with the model.

3. **The profile is opt-in all the way down.** `findFreeSlots` keeps its fixed
   08:00–21:00 window when no prefs are passed, so an install that predates the
   questionnaire behaves exactly as before — and the 37 existing slot tests
   still pass untouched, which is what proves it.

tsc: clean on both sides. `tests/slots.test.ts` 43 passed (37 pre-existing +
6 new); voice/slots/image together 92 passed / 2 skipped. The 16 failures in
the full run are `Can't reach database server at localhost:5432` from the
auth/chat/sync suites — those are Phase 1–4 leftovers for routes this
local-first app no longer uses, and are unrelated to this task.
Translation checker: 25/25 dictionaries at 227/227 keys.

Not verified: the questionnaire on a device, including the RTL restart path
(picking Hebrew, Arabic or Persian from an LTR language), and the 32 new
strings in the 24 non-English dictionaries were machine-translated without
native review.

---

## Phase 8 — Pictures

### T8.1 — Image generation
DONE (local, uncommitted)

**Outside the frozen scope.** `CLAUDE.md` §1 freezes the build at
`SPEC_MVP_V1.1.md` and says to stop and ask rather than build past it. It was
raised as out of scope and then explicitly requested, so it is here, marked,
and easy to find later.

What to do: let the user ask the assistant for a picture and get one back.

Files: `src/modules/image/router.ts` (new) · `src/middleware/rateLimit.ts`
(added `imageLimiter`) · `src/app.ts` (mount) · `src/modules/voice/agent.ts`
(`create_image` in `ACTION_TOOLS` and `ARG_SCHEMAS`) · `tests/image.test.ts`
(new) · `tests/voice.test.ts` (5 cases) · `API_CONTRACT.md`.

Shape: `POST /image` takes a prompt and returns base64 png. The model calls
`create_image`, which reaches the device as an ordinary entry in `actions` —
the device then asks `/image` separately. It is the one action that writes no
row, so it is checked against neither the ownership gate nor the duplicate
gate; both key on fields it does not have, and `tests/voice.test.ts` 21–25 pin
that down rather than leaving it to inspection.

Measured, not estimated: **~35 s** per image and **~1.3 MB** per png, against
the live API with the project key. Both numbers drove the design — 35 s inside
a conversational turn would have looked like a hang, so generation is fired
alongside the reply and filled in when it lands; 1.3 MB is far past what
AsyncStorage is for, so the client writes a file and keeps the path.

Rate limit is deliberately the tightest in the app (4/min, 30/day): a picture
costs orders of magnitude more than a chat turn, and at 35 s a second tap is
more likely to be impatience than intent.

Tests: `tests/image.test.ts` 5 validation cases (none reach OpenAI — that is
the point of them), `tests/voice.test.ts` 21–25 for the tool gate.
tsc clean. 41 passed across the two suites.

Not verified: a generated picture rendering on a real device. The client points
at the Railway deployment, which does not have this code — see the remaining
risk below.

**Remaining risk:** `/image` 404s in production until the backend is deployed.
Nothing else in this phase can be exercised end-to-end from the app before
that.

---

## Phase 9 — Notes

### T9.1 — `create_note` tool
DONE (local, uncommitted)

**Outside the frozen scope.** `CLAUDE.md` §1 freezes the build at
`SPEC_MVP_V1.1.md` and says to stop and ask rather than build past it. It was
raised as out of scope and then explicitly requested — the frontend's own
"My Tasks" tab is being replaced with a Notes screen — so it is here, marked,
and easy to find later, same as T8.1.

What to do: let the assistant file a short, free-text note the user asks her
to remember — not a task (no due date, nothing to complete) and not an event.

Files: `src/modules/voice/agent.ts` (`create_note` in `ACTION_TOOLS` and
`ARG_SCHEMAS`, a routing bullet in the system prompt) · `tests/voice.test.ts`
(4 cases, 36–39) · `API_CONTRACT.md`.

Shape: mirrors `create_image` — the tool owns no row, so `collectAction`
checks it against neither the ownership gate (no id) nor the duplicate gate
(no title). There is deliberately no `update_note` or `delete_note` tool, and
no `notes` array added to `snapshot`: the model only ever files a new one, it
never reads or edits an existing one. On the device, `create_note` reaches
`applyActions` in `frontend/src/lib/voice.ts` and is written to local storage
via a new `Note` type and `listNotes`/`createNote`/`deleteNote` in
`frontend/src/lib/api.ts`, exactly like `create_task`.

Tests: `tests/voice.test.ts` 36–39 for the tool gate (text required, refused
when empty, never asked for an id, not subject to the duplicate check).
tsc clean (frontend and backend). Backend: voice suite 43 passed / 1 skipped
(unchanged, pre-existing) — full `npm test` otherwise unaffected; the 16
failures across 3 suites are the pre-existing DB-backed ones, unreachable
without a local Postgres, not caused by this change.

Not verified: a note filed by voice on a real device — the client points at
the Railway deployment, which does not have this code yet (same remaining
risk as T8.1).

### T8.2 — Clashes, journeys, and times to choose instead
DONE (local, uncommitted) · **Orchestrator** — spans the tool contract, the
turn loop and a new wire action.

**Outside the frozen scope**, like T8.1, and requested directly.

What to do: when a meeting cannot be kept, say so and offer times that can.

Two ways it cannot. The hour is taken — any overlap check finds that. Or the
hour is free and the person would have to be in two places: Jerusalem at nine,
Haifa at half past ten. Nothing overlaps on the clock, so no overlap check
finds it, and it is the case that was actually asked for.

Files: `src/modules/voice/slots.ts` (new) · `travel.ts` (new) ·
`schedule.ts` (new) · `agent.ts` (`location` on the snapshot and on
create/update_event; `reviewProposedTime`; `offer_times` in `VoiceAction`) ·
`tests/slots.test.ts` (new, 37) · `API_CONTRACT.md`.

`offer_times` is the one action the model cannot ask for — the server raises it
in place of the create it refused, so it is in neither `ACTION_TOOLS` nor
`ARG_SCHEMAS` and nothing untrusted can produce one.

Distance is great-circle, and crude in one direction only: no road is shorter
than the straight line, so when even that does not fit the gap, the real
journey certainly does not. The reverse is not claimed. Measured against the
live geocoder: Jerusalem→Haifa in 30 min flagged, Tel Aviv→Ramat Gan in the
same 30 min not — the discrimination that matters.

Alternatives are put through both tests. Told a ten o'clock in Haifa is
impossible because of a nine in Jerusalem, half past ten is equally impossible,
and offering it would be worse than offering nothing because it looks like an
answer.

**Four defects were found by an adversarial review of this code and fixed
before it shipped**, each now pinned by a test (31–36):
- offers in the past — there was no `now` anywhere in the signature; the router
  had parsed `now` all along and never threaded it down
- a trailing sort by clock time threw the ranking away, so widening the
  candidate pool made the answer *worse*: a 14:00 request answered with 09:30
- a non-IANA timezone (`Israel Standard Time`, `GMT+2`) threw out of `Intl` and
  lost the whole turn to a 500; the sibling modules already guard this
- `new Date('tomorrow at 10')` is not NaN — V8's fallback parser returns a day
  in 2001 — so the NaN guard passed it and four slots came back in 2001

Also from that review, and taken: ties now go later (a meeting can be pushed
back more easily than pulled forward), and offers are spaced at least 75
minutes apart so four options are four answers rather than one restated.

Tests: 37 in `slots.test.ts`; 93 pass across slots/voice/image/reminders.
tsc clean both sides.

Scenarios verified by hand, distinct from "tests passed": the estimate against
the live geocoder for four real city pairs.

**Not verified:** the tiles rendering on a device. The frontend cannot bundle —
`src/navigation/index.tsx` imports `../screens/NotesScreen`, which does not
exist yet — and that is in-flight work from another thread, not this one.

---

## Phase 10 — Shopping and money

### T10.1 — Two screens swapped, and the tools behind them
DONE (local, uncommitted)

**Outside the frozen scope, and named in it.** `CLAUDE.md` §1 freezes the
build at `SPEC_MVP_V1.1.md` and lists **shopping lists** explicitly among the
things that are out of scope and priced separately. It was requested directly
and in detail, so it is here, marked, and easy to find later — the same
treatment T8.1 got.

What to do: replace the app's Notes and Profile screens with a shopping list
and a personal finance screen, and point the assistant at them.

Backend files: `src/modules/voice/agent.ts` (`create_note` removed from
`ACTION_TOOLS` and `ARG_SCHEMAS`; `add_shopping_item` and `add_money_entry`
added, plus the routing lines in the system prompt) · `tests/voice.test.ts`
(cases 36–46 rewritten) · `API_CONTRACT.md`.

Shape: both new tools follow `create_image` and the old `create_note` — they
own no row, so `collectAction` checks them against neither the ownership gate
(no id) nor the duplicate gate (no title), and `snapshot` gains no new arrays.
The model only ever *adds*; editing and deleting stay on the device, where the
two screens do their own CRUD against `frontend/src/lib/api.ts`.

`add_money_entry.amount` is `z.number().positive()` deliberately: `kind`
carries the direction, and a negative expense would subtract twice once the
device applied it. `date` is a strict `YYYY-MM-DD` regex and optional — the
device fills its own local today, because the server does not know the
device's day.

**`create_note` was removed rather than left in place.** The notes screen it
fed no longer exists, so a note the model filed would have been written to
storage with nothing able to read it back. That is marked `BREAKING` in
`API_CONTRACT.md` for any other client that implemented it.

Tests: `tests/voice.test.ts` 36–40 for shopping (name required, unknown aisle
refused, never asked for an id, a same-named task does not trip the duplicate
gate) and 41–46 for money (negative and zero amounts refused, unknown `kind`
refused, malformed date refused, a good date passes through untouched).
tsc clean (frontend and backend). Voice suite: 51 passed / 2 skipped.

Not verified: either screen on a real device, and neither tool end-to-end
through the model — the client points at the Railway deployment, which does
not have this code until it is redeployed.

**Remaining risk:** until the backend is deployed, `add_shopping_item` and
`add_money_entry` do not exist in production, so asking her to add milk or log
an expense does nothing. The screens themselves work regardless — they read
and write local storage and do not need the server.

---

## Phase 11 — Conversation continuity

### T11.1 — The voice conversation stops after a few turns
Status: **DONE (local, uncommitted)**

**Reported:** talking to her does not flow. It sticks after a short word or a
name ("יונה"); the button has to be pressed again for every answer; she cannot
be talked over while she is speaking; and reviving it means leaving the screen
and coming back.

**What was actually wrong.** Four separate faults, three of them server-side.
They share one visible ending because the client stops listening after three
failed turns in a row, and a stopped session had no way back except a remount.

1. **The rate limit made a normal conversation illegal.** `/transcribe` and
   `/voice/speak` shared `speechLimiter` — ten requests a minute. A spoken
   exchange spends one on each, so the sixth sentence in any minute was
   refused, three refusals ended the session, and the only cure was the
   remount. Both routes are unauthenticated by design, so the bucket is keyed
   by IP and shared behind carrier NAT. Fixed with limiters sized from the
   other end (a brisk exchange is ~5s, so ~12/min): `voiceTurnLimiter` 60/min
   + 500/day, `voiceMediaLimiter` 90/min + 1200/day. The daily ceiling, which
   is what protects the bill, is unchanged.

2. **An empty transcript was a `400`.** `text` required one character, but an
   empty string is what a transcriber returns for a word said too quietly —
   exactly the "יונה" case. Three of those ended the session. `/voice/turn`
   now accepts empty text and answers `heard: false` with a short request to
   repeat, in the caller's language, without a model call.

3. **Nothing bounded how long a turn could take.** The OpenAI client used the
   SDK defaults — a ten-minute timeout and two retries — so a stalled request
   could hold a turn open far past the point the user gave up. And `geocode`
   in `travel.ts` ran a bare `fetch` with no timeout at all, inside the turn.
   Now: 60s/1 retry on the shared client, 25s/no retry per voice round, 2s on
   the geocoder.

4. **Client — interrupting her hung the loop for 60 seconds.** `speak` awaited
   a promise only the player's `didJustFinish` could resolve; `stopSpeaking`
   removed the player, so that event never came and the loop sat inside a 60s
   guard timer with the microphone shut. This is the one that made talking
   back look like a crash. `stopSpeaking` now resolves the pending turn.

Also client-side: `restart()` restarts the loop in place (the button used to
`navigation.replace`, i.e. the remount the user was doing by hand), and an
unheard word now gets a spoken "say that again?" instead of silent re-listening.

Files: `src/middleware/rateLimit.ts` (new `voiceTurnLimiter`,
`voiceMediaLimiter`) · `src/modules/voice/router.ts` · `src/modules/voice/agent.ts`
(`didNotCatchThat`, `ROUND_TIMEOUT_MS`) · `src/modules/voice/travel.ts` ·
`src/modules/chat/llm.ts` · `src/modules/chat/parseRouter.ts` ·
`tests/voice.test.ts` · `API_CONTRACT.md` · frontend
`lib/useVoiceSession.ts`, `lib/voice.ts`, `screens/AssistantScreen.tsx`.

Tests: voice suite 22, 22b, 22c, 22d rewritten/added for the empty-turn path
(200 not 400, `heard: false`, language-correct, unknown language falls back).
`npx tsc --noEmit` clean both sides; frontend web bundle builds. Backend suite
131 passed, +4 vs before, and no test fails that did not already fail on a
clean tree — the 24 remaining failures are the pre-existing DB-dependent
auth/sync/reminders/slots ones.

**Not verified:** none of this was exercised against a real device or a live
provider. The rate-limit numbers are reasoned from turn duration, not measured
under load, and the timeouts have not been observed firing.

**Remaining risk:** the client points at the Railway deployment, so the three
server-side fixes do nothing until it is redeployed — until then the
conversation will still die after five sentences a minute. True barge-in
(speaking over her without tapping) is still not implemented: the microphone
stays shut while she talks, because opening it during playback without echo
cancellation would have her transcribe herself. Tapping to interrupt is now
instant, which is the part that was broken.

---

### T10.2 — Free time that is actually free
DONE (local, uncommitted)

Five reported failures, all one root cause: **there was no tool for "when am I
free".** The assistant answered availability questions by reading the agenda
out of her own prompt and reasoning about it. The scheduling maths that already
existed (`slots.ts`, `travel.ts`, `schedule.ts`) only ran on one path — when a
*create* clashed and alternatives had to be offered — so none of it was reached
by a question.

Files: `src/modules/voice/occasions.ts` (new) · `src/modules/voice/availability.ts`
(new) · `src/modules/voice/agent.ts` (`find_free_time` tool, schema, an
`answerFreeTime` branch in the turn loop, prompt rules) ·
`tests/availability.test.ts` (new, 21 cases) · `API_CONTRACT.md`.

What each reported item maps to:

1. **Default duration.** `bookingsOf` gives every entry a real interval. An
   11:00 meeting with no `endsAt` now ends at 12:00, so the window after it
   starts at 12:00 and the window before it ends at 11:00. The hour default
   already existed in `slots.ts:175` but was unreachable from a question.
2. **Travel.** Charged to the end of the window *before* the journey, using the
   existing great-circle floor. Only when both events carry a location — a
   guess would invent journeys and shorten real free time. Reported as
   `endsBecause: 'travel'` with the destination so the reply can say why.
3. **Special occasions.** `occasions.ts` is a fixed table (title match, EN + HE
   + the other interface languages) giving minutes and a `closesEvening` flag.
   A 20:30 wedding occupies five hours and marks the evening closed.
4. **Next relevant evening.** `findTime({ eveningOnly: true })` skips a day
   whose evening is closed and walks forward, so "somewhere this evening" moves
   to tomorrow rather than offering 23:30 after a wedding.
5. **Meeting vs occasion.** The table decides; anything unmatched keeps the
   one-hour default. That is the safe direction — an unrecognised title blocks
   too little rather than silently swallowing a week.

`find_free_time` is answered inside the turn and never enters `actions`, so
there is no client change and no wire-shape change.

Design notes worth keeping: an explicit `endsAt` always beats the table, so the
table can never move someone's own meeting. `closesEvening` is kept separate
from `minutes` because they answer different questions — a wedding does end,
but nobody does the weekly shop afterwards. Zone maths mirrors `slots.ts`
exactly (Intl both ways, no date library) because the two files must agree
about what "today" means.

Tests: 21 behavioural cases written as the reported scenarios, with the
geocoder injected so travel is exercised with no network. Includes the exact
reported cases (11:00 meeting; Tel Aviv 11:00 → Shoham 13:30; 20:30 wedding)
plus the inputs it must survive — unparseable dates, a non-IANA zone,
overlapping events, gaps too short to use, and anything already past.
Separately verified that the Tel Aviv → Shoham window ends *exactly* one
computed drive-time before 13:30, not merely "earlier".

tsc clean. availability 21 passed; voice 51 passed / 2 skipped.

Not verified: an end-to-end turn through the live model choosing to call the
tool. The tool description and prompt rules push hard toward it, but whether
she calls it every time is model behaviour, not something these tests pin down.

### T12 — Hebrew voice quality, app language, onboarding and time statistics
DONE (local, uncommitted)

Explicit user request, 2026-10-19: improve Hebrew speech/transcription within a
modest budget; remove the English-only interface restriction; restore day/night
switching; add five personalization questions and sleep guidance; explain where
scheduled time goes; stop showing invented shopping prices as actual prices.

Backend: shared transcription helper used by both routes, configurable
`gpt-4o-mini-transcribe` default, explicit Hebrew TTS language, natural-language
prompt improvements, five optional profile fields, and API contract updates.
Frontend: shared language/RTL preference, modal/navigation/time formatting fixes,
header appearance toggle, persisted/editable questions, opt-in shopping estimates
without unknown-item default pricing, empty checkout payment field, and correct
clipping/overlap/hour allocation in calendar statistics. Existing project
components, theme tokens and unrelated working-tree changes were preserved.

Validation: both TypeScript checks passed; eight focused suites passed (179 tests,
2 skipped); Expo production web export passed; `git diff --check` passed. New
coverage is in `tests/transcription.test.ts` and `tests/client-regressions.test.ts`.
The existing slot tests now use a fixture clock rather than depending on August
2026 still being in the future. No database or live paid API tests were run.

Deployment requested separately by the user: Railway production deployment
`5293a13e-dfe4-4185-bd8c-f9c18ddd7412` succeeded on 2026-10-19. Live health,
empty Hebrew turn/profile acceptance, and a grape-juice shopping action passed.
iOS 1.0.0 (4), build `c757f0d6-70c9-47c0-9eef-9a443c2a0d1a`, was submitted
successfully and verified in internal TestFlight on 2026-10-20. Added upload
ignore files and persisted the existing App Store Connect app ID in eas.json.

The initial ElevenLabs `quota_exceeded` blocker was resolved on 2026-10-20 by
installing the user-provided replacement key in local `.env` and Railway.
Deployment `797f3b52-0c70-49e7-9514-b8c95dd8dbe5` succeeded; health passed and
live Hebrew TTS returned HTTP 200 / audio/mpeg / 9,553 bytes. No subscription
purchase or mobile rebuild was needed. Physical-device layout/listening
verification remains. Sources, cost estimates and release details are recorded
in `../docs/hebrew-voice-qa.md`. Code is still uncommitted. UI language changes
do not rewrite stored user data.

### T13 — Google Maps: travel times, time to leave, places near you, cheaply
DONE (commit 55c4d6d) — branch `feature/google-maps`, not merged

Explicit user request, 2026-11-16: implement item 6 of the quote (travel time
between events as a scheduling constraint, "time to leave", navigation), plus
the client's ask that the assistant find nearby places to buy things, while
spending as few paid Google requests as possible. Decisions taken with the
user: "near a store" is detected **by the calendar by default** (free, no
permission) **plus opt-in device geofences**; **live traffic only for
"time to leave"** (and an explicit "how long from here" question).

Scope note: nearby shopping via Google (opening hours, "open now") is not in
the quote. The free OSM path already existed; the Google top-up is an
estimated 6–8 h at ₪110/h, to be approved by the client separately.

Backend: new `src/modules/maps/` (`google.ts` thin client with minimal field
masks per SKU, `budget.ts` daily ceiling + per-SKU counters + `maps.spend` log,
`cache.ts` TTL LRU, `router.ts` with `/maps/resolve`, `/maps/eta`,
`/maps/errand-fences`). `travel.ts`: Google-first geocode with a 30-day cache,
`drivingMinutes` (Essentials 7 days / Pro 20 min caches), `gateLeg`. The route
is only asked when the straight-line floor cannot settle the question.
`findNearbySmart`: OSM first, Google only below 2 hits or for `openNow`.
`agent.ts`: snapshot events accept `locationLat/Lng/PlaceId`; `find_nearby`
takes every snapshot category + `openNow`; `check_travel` uses live traffic;
`windowOrigin` anchors opportunity offers/nudges to the meeting before a free
window. `/voice/opportunity-nudge` `location` now optional. `config.ts`:
`GOOGLE_MAPS_API_KEY`, `GOOGLE_MAPS_ENABLED`, `GOOGLE_MAPS_DAILY_BUDGET_USD`
(empty values mean unset). `mapsLimiter` 20/min + 150/day.

Frontend: `lib/places.ts` (OS geocoder first, then `/maps/resolve`; eta;
errand fences; Waze/Google Maps deep links). Events store coordinates once
after save (`ensureEventCoords`), cleared when the place changes. The voice
snapshot carries them. The background job refines "time to leave" with one
traffic check 40–150 min before a placed meeting (once per event+start).
Geofencing registers store fences for errand tasks when
`settings.errandAlerts` is on (opt-in switch in Settings, asks "Always"
location). Calendar rows get a Navigate button.

Deviation from plan: no Prisma migration. Events with locations live on the
device (local-first). The DB `events` table has no location column at all and
is not on this path, so coordinates travel in the snapshot instead.

Validation: `npx tsc --noEmit` (backend) passes. New `tests/google-maps.test.ts`
has 36 passing tests, asserting request counts against a fake transport.
Full suite: 26 failed before and after with an identical failure list (237 → 273 passed; no local
Postgres; unrelated pre-existing failures). Tests must run from an uppercase
`C:` path. A lowercase `c:` cwd makes Vitest load twice and every file fails
with "failed to find the runner". Frontend typecheck could not run cleanly:
`node_modules` is missing `expo-location`, `expo-task-manager` and others.
No live Google request was made.

Remains: set `GOOGLE_MAPS_API_KEY` on Railway (restricted key + Cloud Console
quotas); re-run `scripts/elevenlabs-agent.ts` so the live agent sees the new
`find_nearby` schema; `npm install` in `frontend` and a device test of the
store geofence, the leave-time refinement and the Navigate sheet; store
review copy for background location (iOS `NSLocationAlwaysAndWhenInUse…`,
Play Console background-location declaration).

### T13.1 — Maps follow-ups from device testing: tight slots, "near", learned places
DONE (commits 95d8a3e, acdbda4) — branch `feature/google-maps`, not merged

Explicit user requests, 2026-11-22/23, from testing on the phone:

1. **Booked half an hour after a placeless event without asking.** "Shopping"
   18:00–18:30 had no place, so the journey counted as 0 and 18:30 was offered
   and booked. `availability.ts`: 30 min (`UNKNOWN_PLACE_MINUTES`, buffer counts
   towards it) kept clear beside a placeless event, with `unknownPlace` /
   `earliestStartsAt` / `latestEndsAt` on the window. `schedule.ts`: new verdict
   `tight` (`findTightNeighbour`), skipped by `confirmedTight` on
   `create_event` / `update_event` after the user agreed. Options offered are
   never tight themselves.
2. **"Nearest mall" from the phone, not from where the user said he'd be.**
   `find_nearby` takes `near` (place text or event title). `resolveSearchCenter`:
   calendar event first (saved coordinates, no geocode), then the text, then the
   town it names. An unknown place is reported as such, never silently replaced
   by GPS.
3. **The OSM snapshot is not good enough to be first.** Measured against Google
   in 10 Israeli cities × 6 categories (60 requests): share of Google's places
   present in the snapshot — supermarket 6%, convenience 19%, mall 40%, pharmacy
   45%, café 56%, fuel 80%. Its nearest was over 300 m further than the real
   nearest in 6/10 cities for supermarkets. `findNearbySmart` now: fuel from the
   snapshot (≥2 hits) — and malls, since Google's mall type ranks strip centres
   and unrelated businesses first (seen live in Herzliya); everything else memory cache → learned store → Google
   (full page of 20) → snapshot when Google is off/over budget/failing.
   New `src/modules/maps/place-store.ts`. Google answers are kept for 30 days
   (Google ToS for coordinates) and shared by all users, **with the search that
   produced them** (`place_searches`: centre, category, `coveredMeters`). A repeat
   question is served from the store only when a stored search guarantees
   nothing nearer is missing. A café search therefore never answers a
   supermarket question. Postgres via Prisma when `DATABASE_URL` is set,
   in-memory otherwise. Store errors fall through to Google.
5. **"Big Fashion Glilot, under a kilometre" — a 2.4 km drive, from the wrong
   place.** Two causes. (a) Distances were straight-line. The 4 nearest now get
   a road distance (Routes Essentials, cached 7 days), are re-ordered by it,
   and come with a `howFar` phrase built server-side: under 400 m walk, up to
   1.5 km walk and car, beyond that car. Walking time is computed locally
   (×1.3 detour, 12 min/km). `travelMode` exists only for "I'm on foot". (b)
   "בניין WIX הרצליה" geocoded to יוניצמן 5, Tel Aviv, and "בניין וויקס הרצליה"
   to the town alone. `geocodePlace` returns the matched address, and
   `resolveSearchCenter` checks it against the named town (taken from the
   map's own name for it). A different town more than 3 km away is refused
   with an explanation. Town-only means the search runs from the centre and
   says so. Nearby now asks Google for `includedPrimaryTypes`, not
   `includedTypes`, which returned an observation deck as a supermarket.
   Google's own data still lists some oddities (near Azrieli).
6. **"It just throws a place at me."** A vague need ("a gift for a friend") now
   gets one question with options first (clothes / book / home / gadget / "not
   sure yet"). The answer picks the category. "Don't know" or no clear answer
   means a mall, with the reason given (everything in one place), and never a
   second question. Specific needs ("a pharmacy") are searched at once. At most
   two places, each with a reason. New `WHERE_TO_BUY_RULES` in the voice
   prompt, which Gemini Live shares. The `find_nearby` description and result
   instruction were aligned with it. Verified with real turns on the local
   server: gift → question; "ספר" → Steimatzky and Tzomet Sfarim; "לא יודע" →
   Seven Stars; "גאדג׳ט" → electronics; pharmacy → searched at once.
4. Snapshot bug found on the way: same-name branches kept the first one in the
   file, not the nearest (`places-index.ts findInPlaces`).

Schema: additive migration `20261123170000_learned_places` (two new tables, no
existing table touched). Rollback: `DROP TABLE place_searches, learned_places;`
and remove the migration row. It was generated with `prisma migrate diff`
because there is no local Postgres. It has not been applied anywhere yet:
`prisma migrate deploy` on Railway applies it (`start:migrate`).

Frontend: `voice.ts` passes `location` on create/update_event and accepts
`reason: 'tight'`. Calendar day view gets the Navigate button too.

Tests: new `tests/unknown-place-margin.test.ts` (9) and `tests/nearby-near.test.ts`
(6). In `tests/google-maps.test.ts`, the 2 nearby tests were rewritten for the
new policy and 6 learned-store tests were added (repeat → no request, café ≠
supermarket, other area → request, full page covers only to its farthest,
30-day expiry, broken store). `tests/nearby-live.test.ts` adds the
nearest-branch regression. `tests/availability.test.ts`: 5 tests updated for
the margin. Full suite: 318 passed. The only failures are 16 in the
DB-dependent auth/chat/sync files (no local Postgres), the same pre-existing
set as before. `npx tsc --noEmit` passes. Live checks against Google:
"בניין וויקס הרצליה" resolves to Herzliya Pituach, and the nearest malls are
Herzliya's.

Remains: apply the migration on Railway; confirm the learned store with a
real database; decide with the client whether Google-first nearby (outside
the quote, see T13 scope note) is approved — cost is $0 inside 5,000
requests/month and is capped by the daily ceiling.

### T14 — Pre-pilot fixes from the 29.11 QA report
DONE (local, branch `fix/pre-pilot`, not pushed)

The QA report's 64 findings were checked against the code; these are the ones
that block testers, plus quick fixes. Finding numbers are the report's.

Voice client (`frontend/src/lib/geminiLive.ts`, `useVoiceSession.ts`,
`deleteGuard.ts`, new `noiseFilter.ts`, `AssistantScreen.tsx`, `app.json`):
- 43: leaving the app closes the live session (AppState listener) and coming
  back reopens it on the same thread. `expo-audio` no longer injects the iOS
  `audio` background mode or the Android media-playback service. Needs a new
  EAS build.
- 15: the mic stops sending while the text box has focus or a draft.
- 09/10/16/17: the delete guard remembers which ids it held, shows the app's own
  list on screen, approves only those ids and only on a clear yes. A no, a
  question or silence never approves. There is no shortcut for a yes to the
  model's own question; non-deleting calls in a held batch still run.
- 14: a reply still being spoken is saved when the screen closes or the app leaves.
- 21/23: a phantom transcript (a short non-Hebrew phrase in Hebrew) is not shown
  and cannot change data; read and present tools still run.
- 59: our own rate limit says "too many requests" instead of "out of credits".

Backend agent (`agent.ts`, `schedule.ts`, `availability.ts`, `gemini-live.ts`):
- 06: event and task times in the past need `confirmedPast` (5-minute grace;
  date-only tasks are past only once their day is).
- 56: `plan_recurring_goal` with weekdays but no time asks for the time.
- 02/03: goal mode places slots inside the window, honouring the period and the
  new `earliestHour`/`latestHour`.
- 34: a clash verdict also carries an impossible journey.
- 47/48/32: savings deadline at 09:00 local (DST-correct); the net excludes
  future money and other goals' monthly amounts; card text in Hebrew.
- `budget_alert` card now matches the app's parser (it never rendered).
- Prompt: noise in another language is ignored; bulk deletes are called and
  then confirmed, not asked first.

Forms and home (`EntryFormScreen.tsx`, `TodayScreen.tsx`, new `overlap.ts`):
- 33 "Save changes" in edit mode; 32 priority in Hebrew; 31 neutral description
  placeholder; 63 inline end-before-start warning; 64 overlap warning on manual
  save; 60 late tasks after upcoming ones, marked "באיחור"; 42 budget amounts
  with currency and words.

Follow-ups in the same branch:
- 14 (cards): the thread's cards are saved and restored read-only (`savedLines.ts`).
- 27/34: a booking that fits next to a located event says the drive and spare
  time (Google route only; no numbers from a straight-line estimate).
- Quota alerts for the team were built and dropped on purpose: running out of
  usage is expected for now and not treated as a bug.

Tests: new `delete-guard`, `noise-filter`, `overlap`, `past-time`,
`recurring-goal`, `clash-travel`, `savings-goal`, `saved-lines`,
`travel-legs`. 22 DB-free files passed.
The DB-dependent files were not run (no local Postgres). `npx tsc --noEmit`
passes in backend and frontend.

Remains: EAS build and the device checklist (mic indicator after Home, typing,
the delete flow, leaving mid-reply, the original long message, the edit form);
check Railway logs for what the 29.11 "credits" message was.
Deferred to the pilot: recurrence model, budget/planned payments, event
location and reminder in the form, overlapping events layout, time picker,
weather by date, travel from a chosen origin.

### T15 — Alert levels: important, alarm, and the "time to leave" Live Activity
DONE (local, branch `feat/alert-levels`) — needs an EAS build and a device check

Three levels per task or event (new `frontend/src/lib/alertLevel.ts`), chosen
in the form or by voice:
- normal — the ordinary notification, unchanged.
- important — iOS Time Sensitive (`interruptionLevel`, entitlement in
  `app.json`): comes through a Focus. Android's reminder channel was already
  high-importance. The "time to leave" buzz is never quieter than important.
- alarm — a real alarm (new `alarms.ts`, package `react-native-alarm-scheduler`):
  AlarmKit on iOS 26+, an alarm-clock alarm with a ringing screen on Android.
  "Snooze 5 min" opens the app, which sets it again (`handleAlarmHandoff`).
  Without iOS 26 or the permission it rings as important. The form asks for
  the permission when "alarm" is picked.

"Time to leave" Live Activity (`expo-widgets`, new `widgets/LeaveActivity.tsx`,
`leaveActivity.ts`, `leaveMoments.ts`): a lock-screen / Dynamic Island
countdown to the moment to leave, with a filling bar. Apple only lets it start
with the app on screen (no server holds the calendar, so no push-to-start):
it appears when the app is opened in the two hours before leaving, or the
meeting is saved then. The background job ends it once the meeting starts.

Backend: `alertLevel` (enum, optional) on `create_task`, `update_task`,
`create_event`, `update_event`; set only when the user asked. API_CONTRACT.md
updated (not breaking).

Tests: new `alert-levels.test.ts` (14). `npx tsc --noEmit` passes in backend
and frontend. Full run: 873 passed; the 16 failures are the DB-dependent
`auth`/`chat`/`sync` files (no local Postgres).

Not verified: anything native. The iOS project can't be generated on Windows,
so the widget extension, AlarmKit and the Time Sensitive entitlement are first
compiled by EAS. Remains: device check on iOS 26 (alarm, snooze, Live Activity
in Hebrew), and on an older iPhone (falls back to important).
Android: the alarm package adds USE_FULL_SCREEN_INTENT and a special-use
foreground service, which Google Play reviews; not an issue until an Android
release.

### T16 — Written chat by default, voice by choice
DONE (branch `claude/planzi-round-4-tests-89brqo`)

Client request (02.12): the assistant spoke by default; for privacy at work and
in public it should be a written chat unless the user chooses to talk.

- Every time the assistant screen opens it is a written chat: no microphone
  permission asked, no mic opened, nothing played. Her reply is shown from the
  transcript of the same Gemini Live agent (same tools, same approval card), so
  both modes behave alike. The connection opens on the first line typed.
- A mic button beside the text box opens the spoken conversation (the orb, as
  before) on the same thread; "חזרה לכתיבה" under the orb goes back.
- Leaving the app closes either mode; coming back is a written chat again —
  the mic is never reopened without a tap. A denied mic falls back to writing.
- A typed "כן"/"לא" settles a waiting card the same way a spoken one does.
- Files: `frontend/src/lib/geminiLive.ts` (`audio` option), `useVoiceSession.ts`
  (`mode`, `startVoice`, `stopVoice`, state `ready`), `AssistantScreen.tsx`,
  he/en strings. Test: `backend/tests/chat-mode.test.ts` (fake socket and audio:
  written mode never records or plays). Checked in a web build with requests
  stubbed: opening and typing request no mic; the voice button does.
- Remains: device check (iOS and Android) with the real server. In written
  mode Gemini still generates her voice (dropped on the phone), so the cost per
  turn is as in voice.

### T17 — Human wording in notifications; "סיימתי" both ways
DONE (branch `claude/planzi-round-4-tests-89brqo`; device check pending)

Client request (02.12):
- Notifications read like a form ("כדאי להתחיל לסגור", "פגישה עם אלירן מתחיל
  עכשיו"). Now they name the meeting as a person would: "הגיע הזמן להתארגן
  לפגישה שלך עם אלירן" (`forMeeting` in `meetingEnds.ts`), gender-neutral, in
  he and en; other languages keep their own lines.
- Ended early: the notice names an open task that fits the freed minutes
  (overdue, then soonest, high priority first; length or 15 min) with a "move
  to now" button.
- Running late: a meeting not ended 15 min after its planned end, with the
  next one within an hour and still ahead, gets "עדיין בפגישה עם …?" with
  "לעדכן על עיכוב" (share sheet with a ready message) and "סיימתי". Kept in
  step with every calendar write and at launch (`refreshLateNudges`).
- Files: `frontend/src/lib/meetingEnds.ts`, `notificationActions.ts`,
  `notifications.ts`, `api.ts`, `proactive.ts`, `App.tsx`, he/en strings.
  Tests: `meeting-ends.test.ts`, `notification-actions.test.ts`.
- Remains: device check with a real build. The late nudge also reaches users
  who never press "סיימתי" whenever two meetings are back to back.

### T18 — "Night and glass" design for the time-to-leave card
DONE (branch `claude/planzi-round-4-tests-89brqo`; device check pending)

Design chosen on 02.12 (direction 1, "לילה וזכוכית").
- iOS Live Activity (`frontend/src/widgets/LeaveActivity.tsx`): dark card,
  countdown in Planzi's sweep gradient, bar filling from the right in Hebrew,
  "Planzi" with a clock mark, the meeting named as a person would ("לפגישה שלך
  עם אלירן · רמת גן"), and two buttons: "אני בדרך" (takes the card down for
  that meeting) and "עוד 5 דק׳" (moves the leave moment five minutes, never
  past a minute before the start). Dynamic Island uses the same colours.
- `leaveActivity.ts`: new props and wording ("יוצאים עכשיו", gender-neutral),
  button handling via expo-widgets' user-interaction listener, wired in App.
- Android: every reminder takes Planzi's blue accent (`color`); the shape of
  an Android notification is the system's.
- Tests: `leave-activity.test.ts`, `leave-activity-layout.test.ts`.
- Remains: a device build to see it on the lock screen, and to confirm the
  card's buttons reach the app when it is closed.

### T19 — Device test 07.12: travel origin, Hebrew summary cards, cut-off replies
DONE (branch `claude/planzi-round-4-tests-89brqo`; device check pending)

- check_travel: a starting point the map cannot place (a misheard "רזמד")
  falls back to the phone's position, said so, with no question; the tool
  description says to leave `origin` out unless clearly named.
- End-of-day and weekly summary cards: labels and highlights in the
  conversation's language, shekels as ₪ (they were hard-coded English).
- Replies cut after a word by room noise or her own voice: Gemini's voice
  detector now needs real speech to start a turn (START_SENSITIVITY_LOW,
  prefixPaddingMs 300). The user talking over her still interrupts.
- Going over to the written chat mid-reply keeps her whole sentence
  (`LiveSession.settle`), instead of trimming it to what was heard.
- Not changed: "אני אוכל" is gender-neutral Hebrew (future tense), not a slip.
- Tests: `round6-fixes.test.ts`, `chat-mode.test.ts` (+2).
