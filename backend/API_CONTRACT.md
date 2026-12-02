# API_CONTRACT.md — Wire Contract for Frontend

The frontend is built by a different developer who does not read backend code.
Every field, status code, and enum value here is the contract. Update this file
in the **same turn** as any endpoint change. Mark breaking changes as
`BREAKING <YYYY-MM-DD>`.

Base URL (dev): `http://localhost:5000`
Content-Type: `application/json; charset=utf-8` unless noted.
Timestamps: **ISO-8601 UTC**, always with `Z` suffix (e.g. `2026-07-23T14:30:00Z`).
Ids: UUID v4, lowercase.

---

## Enums

- `provider`: `google` | `apple`
- `language`: `he` | `en`
- `platform`: `ios` | `android` | `web`
- `role` (chat_messages): `user` | `assistant` | `tool`

---

## Auth headers

All endpoints except `POST /auth/*` require:
```
Authorization: Bearer <access_token>
```
Missing/expired → `401 Unauthorized`.

---

## Error shape

Every non-2xx returns:
```json
{
  "error": {
    "code": "NOT_FOUND",
    "message": "human readable",
    "details": { }
  }
}
```

Codes: `VALIDATION_ERROR` · `UNAUTHORIZED` · `FORBIDDEN` · `NOT_FOUND` ·
`CONFLICT` · `RATE_LIMITED` · `PAYLOAD_TOO_LARGE` · `UNSUPPORTED_MEDIA` ·
`INTERNAL`.

Rate-limited responses include `Retry-After` header (seconds).

---

## Auth

### `POST /auth/google`
Request:
```json
{
  "idToken": "<google id token>",
  "timezone": "Asia/Jerusalem"   // optional; IANA name of the device timezone.
                                 // Used only for NEW users (create path).
                                 // Defaults to "UTC" if omitted — send it to
                                 // avoid all new Israeli users being UTC.
}
```
Response `200`:
```json
{
  "user": { "id": "…", "email": "…", "name": "…", "language": "he", "timezone": "Asia/Jerusalem" },
  "accessToken": "…",
  "refreshToken": "…"
}
```
- `401` invalid token · `500` provider unavailable.

### `POST /auth/apple`
Same request/response shape as `/auth/google` (including optional `timezone`).

### `POST /auth/refresh`
Request:
```json
{ "refreshToken": "…" }
```
Response `200`:
```json
{ "accessToken": "…", "refreshToken": "…" }
```
Rotation: the returned `refreshToken` replaces the old one. Reusing a rotated
token → `401`.

### `POST /auth/logout`
**Requires `Authorization: Bearer <access_token>`.**

Request:
```json
{
  "refreshToken": "…",     // optional but strongly recommended — server
                           // revokes this refresh token so the session
                           // is closed on the server side too.
  "pushToken": "…"         // optional; deletes the device row for the
                           // caller's user + this pushToken.
}
```
Response `204`.
- Both `refreshToken` and `pushToken` are scoped to the caller — a token
  belonging to another user is a silent no-op (never leaks ownership).

---

## Users

### `GET /me`
Response `200`:
```json
{
  "user": {
    "id": "…",
    "email": "…",
    "name": "…",
    "language": "he",
    "timezone": "Asia/Jerusalem",
    "createdAt": "2026-01-05T09:00:00Z"
  }
}
```

### `PATCH /me`
Request (any subset):
```json
{ "name": "…", "language": "en", "timezone": "Europe/London" }
```
Response `200`: same as `GET /me`.

### `DELETE /me`
Response `202`:
```json
{ "deletionRequestedAt": "2026-07-23T14:30:00Z" }
```
Signing back in within 30 days cancels the deletion. All refresh tokens for
this user are invalidated immediately.

---

## Tasks

Task shape:
```json
{
  "id": "…",
  "title": "…",
  "notes": "… or null",
  "dueAt": "2026-07-23T14:30:00Z or null",
  "isDone": false,
  "createdAt": "…",
  "updatedAt": "…",
  "deletedAt": null
}
```

### `GET /tasks?updatedSince=<ISO>`
Response `200`:
```json
{
  "tasks": [ /* task, including rows with deletedAt != null */ ],
  "serverTime": "2026-07-23T14:30:05Z"
}
```
- Deleted rows are included so the client can remove them locally.
- Use `serverTime` as the next `updatedSince` cursor.
- No `updatedSince` → returns everything the user has (not deleted).

### `POST /tasks`
Request (client-generated `id`):
```json
{
  "id": "…",
  "title": "…",
  "notes": "… or omitted",
  "dueAt": "… or omitted",
  "updatedAt": "…"
}
```
Responses:
- `201` — created.
- `200` — same id already exists for this user (idempotent replay). Body is the existing row.
- `409` — id belongs to a different user. Code `CONFLICT`.

### `PATCH /tasks/:id`
Request (any subset):
```json
{ "title": "…", "notes": "…", "dueAt": "…", "isDone": true, "updatedAt": "…" }
```
Response `200`: updated task.
- `404` if not owned by user (or does not exist — same response, no leakage).

### `DELETE /tasks/:id`
Response `204`. Soft delete. `updatedAt` is bumped.

---

## Events

Event shape:
```json
{
  "id": "…",
  "title": "…",
  "note": "… or null",
  "startsAt": "2026-07-23T14:00:00Z",
  "endsAt": "2026-07-23T15:00:00Z",
  "reminderMinutesBefore": 15,
  "createdAt": "…",
  "updatedAt": "…",
  "deletedAt": null
}
```

### `GET /events?updatedSince=<ISO>`
Same semantics as `GET /tasks?updatedSince=`. Includes deleted rows.

### `POST /events`
Request:
```json
{
  "id": "…",
  "title": "…",
  "note": "…",
  "startsAt": "…",
  "endsAt": "… or omitted (defaults to startsAt + 60 min)",
  "reminderMinutesBefore": 15,
  "updatedAt": "…"
}
```
Responses: same idempotency rules as tasks.

### `PATCH /events/:id`
Any subset of the fields above. `reminderMinutesBefore: null` disables the
reminder.

### `DELETE /events/:id`
`204`. Soft delete. Any scheduled reminder is cancelled.

---

## Agenda

### `GET /agenda?date=YYYY-MM-DD`
### `GET /agenda?from=YYYY-MM-DD&to=YYYY-MM-DD`
Response `200`:
```json
{
  "events": [ /* event shape */ ],
  "tasks":  [ /* task shape — only tasks whose dueAt falls in the range */ ]
}
```
- `date` and `from`/`to` are interpreted in the **user's timezone**.
- Excludes deleted rows.
- `from` and `to` inclusive.

---

## Chat

Message shape:
```json
{
  "id": "…",
  "role": "user | assistant | tool",
  "content": "…",
  "toolCalls": [ … ] | null,
  "toolCallId": "…" | null,
  "pendingAction": {
    "tool": "create_event",
    "arguments": { "title": "…", "startsAt": "…", "endsAt": "…" }
  } | null,
  "createdAt": "…"
}
```

### `POST /chat/message`
**Normal message:**
```json
{ "text": "קבע לי פגישה מחר ב-10" }
```

**Confirming a pending action:**
```json
{ "confirmMessageId": "<id of the assistant message that carried pendingAction>" }
```
- The assistant message referenced must belong to the same user and still
  carry a non-null `pendingAction`, otherwise `404`.
- On confirm, the server executes the tool, appends a `role: "tool"` message
  with the result, and clears `pendingAction` on the original message.

Response `200`:
```json
{
  "messages": [ /* one or more chat messages appended, in order */ ]
}
```
- The last message is either the assistant's reply (text or with
  `pendingAction`) or, after a confirm, the `tool` result.

Rate limits: 30/min and 500/day per user → `429` with `Retry-After`.

### `GET /chat/history?cursor=<messageId>&limit=<n>`
Response `200`:
```json
{
  "messages": [ /* message shape, newest first */ ],
  "nextCursor": "…" | null
}
```
- `limit`: default 50, max 100.
- `cursor`: the `id` of the oldest message from the previous page. Omit for
  the first page.

---

## Speech

### `POST /speech/transcribe`
Content-Type: `multipart/form-data`
Fields:
- `audio` (file, required) — `m4a` · `webm` · `mp3` · `wav`. Max 25 MB.
- `language` (optional) — `he` or `en`. Hint only.

Response `200`:
```json
{ "text": "…" }
```
- `413` file too large · `415` unsupported format.
- Audio is **not stored**. It streams to the STT provider and is discarded.

Rate limit: 10/min per user.

---

## Stateless routes (no auth)

These carry no `Authorization` header and touch no rows. The request brings
everything the model needs and the response is applied by the client. What
lives on the server is the OpenAI key. Rate limiting is the only protection,
so treat the quotas as part of the contract.

### `POST /parse`
Turns one line of natural language into a single proposed task or event. The
client decides whether to apply it — nothing is written here.

Request:
```json
{
  "text": "dentist tomorrow at four",
  "timezone": "Asia/Jerusalem",
  "now": "2026-07-30T14:00:00.000Z"
}
```
- `text` required, 1–1000 chars.
- `timezone` IANA name, default `UTC`. Relative dates are meaningless without it.
- `now` optional ISO-8601; the client's clock, so "tomorrow" resolves against
  the user's day rather than the server's.

Response `200`:
```json
{
  "proposal": {
    "kind": "event",
    "title": "Dentist",
    "startsAt": "2026-07-31T16:00:00+03:00",
    "endsAt": "2026-07-31T17:00:00+03:00",
    "dueAt": null,
    "notes": null,
    "priority": null,
    "message": null
  }
}
```
- `kind` is `task` · `event` · `clarify`. Every field is always present;
  optionality is expressed as `null`, not as an absent key.
- `kind: "clarify"` means the request had no actionable subject — `message`
  holds the question to put to the user, and the other fields are `null`.
- `400 VALIDATION_ERROR` when `OPENAI_API_KEY` is not configured on the server,
  or when the model returns empty or malformed output.

Rate limit: 30/min and 500/day, keyed on IP (there is no user).

### `POST /transcribe`
The unauthenticated counterpart to `POST /speech/transcribe`. Same contract;
this is the one the app actually calls, because it needs no account.

Content-Type: `multipart/form-data`
- `audio` (file, required) — `m4a` · `webm` · `mp3` · `wav` · `mp4`. Max 25 MB.

Response `200`:
```json
{ "text": "…" }
```
- `400 VALIDATION_ERROR` for a missing `audio` field, an unsupported format, or
  an unconfigured `OPENAI_API_KEY`.
- Audio is **not stored**. It is held in memory, streamed to the provider, and
  the buffer is released as soon as the response is sent.

Rate limit: 10/min, keyed on IP.

---

## Voice assistant

Stateless and unauthenticated, like `POST /parse`: the device owns the tasks
and events, sends what the assistant needs to see, and applies what comes back.
The server owns the provider keys and nothing else — it reads and writes no
rows for these two routes.

### `POST /voice/turn`
Request:
```json
{
  "text": "move the dentist to tomorrow at four",
  "language": "he",
  "timezone": "Asia/Jerusalem",
  "now": "2026-07-30T14:00:00.000Z",
  "userName": "Yonatan",
  "history": [{ "role": "user", "content": "…" }],
  "snapshot": {
    "tasks": [{ "id": "…", "title": "…", "notes": null, "dueAt": null, "isDone": false }],
    "events": [{ "id": "…", "title": "…", "note": null, "startsAt": "…", "endsAt": "…",
                 "location": "עזריאלי", "locationLat": 32.074, "locationLng": 34.792,
                 "locationPlaceId": "ChIJ…" }],
    "shopping": [{ "id": "…", "name": "Milk", "quantity": "2", "isBought": false }],
    "money": [{ "id": "…", "kind": "expense", "description": "Lunch", "amount": 42,
                "date": "2026-07-30", "category": "food" }],
    "debts": [{ "id": "…", "direction": "owed", "person": "Dan", "amount": 200,
                "description": null, "isSettled": false }],
    "budgets": { "food": 2000 },
    "currency": "ILS"
  },
  "profile": {
    "workStartHour": 9,
    "workEndHour": 18,
    "sleepStartHour": 23,
    "sleepEndHour": 7,
    "bufferMinutes": 15,
    "eventTypes": ["work", "family"],
    "fixedCommitments": "Gym Mon & Wed at 6am",
    "workDays": [0, 1, 2, 3, 4],
    "focusPeriod": "morning",
    "primaryGoal": "lessStress",
    "sleepQuality": "rested",
    "assistanceStyle": "brief"
  }
}
```
- `text` required, 0–2000 chars. Empty/whitespace text returns `heard: false`
  and a localized request to repeat, without a model call or API key requirement.
- `language` — **any ISO-639-1 code** (two lowercase letters, default `he`).
  It sets the language of the greeting and every reply. The app uses the same
  preference for its interface, RTL direction and transcription hint.
  Only the shape is validated, not the particular language: a code the server
  has no name for greets in English rather than failing the turn, so a client
  may ship a new interface language ahead of a server deploy. Malformed codes
  (`zzz`, `EN`, `e1`, `""`) are still `400`.
- `text` of exactly `"[SESSION START]"` means "the user just opened you":
  she greets them and summarises the day instead of answering anything.
- `history` — up to 40 earlier messages, oldest first, `user`/`assistant` only.
- `snapshot` — up to 200 tasks and 200 events, plus up to 200 `shopping`
  rows, 400 `money` rows (the client sends this month and last), 100 `debts`,
  a `budgets` map (expense category → monthly limit) and the ISO-4217
  `currency`. Every one of the newer fields is optional and defaults to empty,
  so an older client is unaffected. This is the whole of what she can see; ids
  come from here. Money totals are added up server-side and handed to the
  model, which is told never to sum entries itself.
- `snapshot.events[].locationLat` / `locationLng` / `locationPlaceId` —
  **optional**, where `location` was resolved to when the event was saved
  (device geocoder, or `POST /maps/resolve`). `lat` is `-90…90`, `lng`
  `-180…180`, else `400`. When both numbers are present the server uses them
  and never geocodes the text; this is what keeps travel checks free. Send
  them unchanged when only the time of an event changes; drop them when the
  place changes.
- `profile` — **optional**, the answers from the opening questionnaire. Existing
  fields have defaults and new preference fields are optional, so a partial object
  is valid and a missing one is fine (an install from before the questionnaire,
  or someone who skipped it). Hours are local wall-clock integers `0–23`;
  `bufferMinutes` is `0–120`; `eventTypes` is up to 20 short strings;
  `fixedCommitments` is free text up to 500 chars. Out-of-range values are a
  `400` rather than being clamped.

  Five additional optional fields (older clients can omit all five):
  - `workDays`: at most 7 integers, Sunday `0` through Saturday `6`.
  - `focusPeriod`: `morning | afternoon | evening | flexible`.
  - `primaryGoal`: `balance | productivity | lessStress | health | finances`.
  - `sleepQuality`: `rested | tired | irregular | unspecified`.
  - `assistanceStyle`: `brief | guided | proactive`.

  These are planning/conversation preferences supplied to the model; they do
  not create calendar entries or notification jobs automatically.

  Two of these change the times the server will offer in `offer_times`:
  **sleep hours** are never proposed, and **`bufferMinutes`** is kept clear
  either side of anything already in the diary. **Working hours are guidance
  only** — they reach the model, not the slot finder, so an evening can still
  be offered when the request calls for one.

Response `200`:
```json
{
  "reply": "העברתי את הפגישה למחר בארבע.",
  "actions": [
    { "tool": "update_event", "arguments": { "id": "…", "matchTitle": "…", "startsAt": "…" } }
  ],
  "canSpeak": true
}
```
- `reply` — one or two spoken sentences, plain text, in the language of `text`
  (or of `language`, for the greeting turn).
- `actions` — what the **client** must apply to its own storage, in order.
  Tools: `create_task` · `update_task` · `complete_task` · `delete_task` ·
  `create_event` · `update_event` · `delete_event` · `add_shopping_item` ·
  `check_shopping_item` · `remove_shopping_item` · `add_money_entry` ·
  `delete_money_entry` · `add_debt` · `settle_debt`. Times are ISO-8601 with an
  explicit offset.
- `create_task`, `update_task`, `create_event` and `update_event` may carry
  **`alertLevel`** — `normal` · `important` · `alarm` — how hard the reminder
  rings on the phone (*added 2026-12-01, not breaking*). Present only when the
  user asked for it ("make it an alarm", "an important reminder"); absent
  means leave the row's level as it is. Any other value is refused by the
  server. `important` is an iOS Time Sensitive notification; `alarm` is a real
  alarm (AlarmKit on iOS 26+, an alarm-clock alarm on Android), falling back to
  `important` where the phone can't set one.
- `find_free_time` is a **question, not a change**, and never appears in
  `actions`. The server answers it inside the turn and the client has nothing
  to apply. It exists because free time cannot be read off the agenda: an entry
  with no `endsAt` still occupies real time, a drive between two locations eats
  the gap before it, and some evenings are effectively over once an event
  starts. See **Free time** below.
- `add_shopping_item` puts one thing on the shopping list:
  `{ "tool": "add_shopping_item", "arguments": { "name": "milk",
  "quantity": "2", "note": "…", "category": "dairy" } }`. Only `name` is
  required. `category` is one of `produce` `dairy` `meat` `bakery` `cleaning`
  `pharmacy` `other`. One call per item — three items is three actions.
- `add_money_entry` records money in or out:
  `{ "tool": "add_money_entry", "arguments": { "kind": "expense",
  "description": "lunch", "amount": 42, "date": "2026-03-10",
  "category": "food" } }`. `kind` is `income` or `expense`; **`amount` is
  always positive** and `kind` alone carries the direction, so a client must
  not negate it a second time. `date` is `YYYY-MM-DD` and is omitted when the
  user gave none — the client fills in its own local today. `category` is one
  of `salary` `business` `refund` `gift` (income) or `shopping` `food`
  `housing` `bills` `transport` `health` `fun` `other` (expense).
- Neither carries `matchTitle` or an id. `add_shopping_item` is refused when an
  item of the same name (case and spacing aside) is still unbought in
  `snapshot.shopping`; one already bought may be added again, and the client is
  expected to move that row back onto the list rather than create a twin.
- `check_shopping_item` / `remove_shopping_item` — `{ "id", "matchTitle" }`,
  where `matchTitle` is the item's `name`. Tick it off / delete it.
- `delete_money_entry` — `{ "id", "matchTitle" }`, `matchTitle` is the
  entry's `description`.
- `add_debt` — `{ "direction": "owe" | "owed", "person", "amount",
  "description"? }`. `owe` means the user owes them. `amount` is positive. No
  date is sent; the client uses its local today.
- `settle_debt` — `{ "id", "matchTitle" }`, `matchTitle` is the `person`.
  Marks the debt settled.
- `create_image` also arrives in `actions`, and is the one that changes no
  storage: `{ "tool": "create_image", "arguments": { "prompt": "…",
  "shape": "square" } }`. The client is expected to call `POST /image` with
  those arguments **separately**, and to keep talking while it waits — see the
  timing note there. It carries no `matchTitle` and no id, because it names
  nothing in the snapshot.
- Every action that names an existing entry carries `matchTitle`, the title as
  it appears in the snapshot. The server rejects the action when the id and the
  title disagree, so a misidentified entry never reaches the device.
- Ids outside the snapshot are dropped server-side; the model is told and asks
  the user instead.
- `canSpeak` — whether `/voice/speak` is configured. When false the client
  shows the reply without audio.
- `heard` — whether the turn carried any words. `true` on every normal turn.
  `false` only when `text` was empty or whitespace, in which case `reply` is a
  short request to say it again, `actions` is `[]`, and no model call was made.
  A client should show and speak that reply but keep it **out of the history**:
  it answers nothing, and sent back it reads as part of the conversation.

`text` may be empty. An empty string is not an error — it is what a
transcriber returns for a word said too quietly, a cough, or a sentence the
room swallowed — and it is answered with `heard: false` rather than rejected.

Rate limit: 60/min and 500/day per caller.

### Free time (`find_free_time`)

The model calls this whenever it needs to know when the user is free. The
server computes the answer and feeds it back into the same turn; **the client
never sees it**.

What it accounts for, none of which is derivable from `snapshot` alone:

- **Duration when `endsAt` is missing.** An ordinary entry occupies 60 minutes.
  A wedding, flight, show, party, funeral or big dinner occupies far more,
  from a fixed table keyed on the title (English and Hebrew, plus the other
  interface languages). A real `endsAt` always wins over the table.
- **Travel.** When the event before a window and the event after it both carry
  a `location`, the journey is costed with the same great-circle floor used by
  the clash checker, and charged to the **end of the earlier window** — which
  is where it is felt. Windows report `endsBecause: "travel"` plus the
  destination, so the reply can say *why* the free time stops early. A location
  that cannot be geocoded is charged nothing rather than guessed at.
- **Events with no place.** Next to an event without a `location` the
  journey cannot be known, so 30 minutes are kept clear beside it (the
  user's `bufferMinutes` counts towards the 30, not on top). The model is
  told which event caused it and the earliest start if it is close by, and
  says so rather than silently offering the later time.
- **Evenings that are over.** Occasions flagged `closesEvening` mean the rest
  of that evening is not offered at all. With `eveningOnly: true` the search
  skips such a day entirely and moves to the next one, instead of returning a
  technically-free 23:30.

Sleep hours and the buffer come from `profile` when the device sends one;
without a profile the old fixed 08:00–22:00 window applies, unchanged.

### `offer_times` with `reason: "tight"`

`offer_times.arguments.reason` is `clash | travel | tight`. `tight` means the
requested time is free, but it sits less than 30 minutes (or `bufferMinutes`,
if larger) from an event where one of the two has no place, so the journey
between them is unknown. The meeting is **not** booked; the model asks first.
```json
{ "tool": "offer_times",
  "arguments": { "reason": "tight", "title": "פגישה עם דנה",
                 "requestedAt": "2026-11-24T16:30:00.000Z", "durationMinutes": 60,
                 "neighbour": { "title": "קניות בסופר", "side": "after",
                                "gapMinutes": 0 },
                 "options": ["2026-11-24T17:00:00.000Z", "…"] } }
```
- `neighbour.side`: `after` = the meeting would start soon after it ends;
  `before` = it would end soon before it starts. `neighbour.place` is present
  only when the neighbour has a place (then the new meeting has none).
- `options` never contains a time that is itself tight.
- When the user says to book it anyway, the model retries `create_event` /
  `update_event` with `confirmedTight: true`, which skips this check only. A
  real overlap (`clash`) or an impossible journey (`travel`) is still refused.

---

### `GET /voice/speak?text=<text>`
Response `200`: `audio/mpeg` (the mp3 itself, with `Content-Length`).
- `text` max 900 chars — a spoken answer, not a document.
- `language` is **no longer part of this route**. A client still appending it
  is neither rejected nor affected by it. The voice model is chosen from the
  text itself: Hebrew script gets `eleven_v3`, the only model that speaks it;
  everything else gets the faster flash model.
- Returns audio a media player can stream directly; the client passes this URL
  to the player rather than buffering the body.
- `400` when speech is not configured on the server, or generation failed.
- Nothing is stored: the audio is generated per request and discarded.

Rate limit: 90/min and 1200/day per caller.

---

## Images

### `POST /image`
Request:
```json
{ "prompt": "a cat asleep on a windowsill", "shape": "square" }
```
- `prompt` required, 1–1000 chars, English. This is what gets drawn.
- `shape` one of `square` (default) · `portrait` · `landscape`, mapping to
  1024×1024, 1024×1536 and 1536×1024.

Response `200`:
```json
{ "image": "<base64 png>", "mimeType": "image/png" }
```
- Base64 rather than a URL, so the client owns the bytes and has nothing that
  expires. Measured: a 1024×1024 png is roughly **1.3 MB** before base64 adds a
  third on top. Write it to a file — it is far too large for a key-value store.
- **Measured generation time: about 35 seconds.** Do not await this inside a
  conversational turn; ask for it alongside and fill the result in when it
  lands.
- `400` when image generation is not configured on the server, or the model
  returned nothing.

Rate limit: 4/min and 30/day per caller — deliberately tighter than the rest,
because a picture costs orders of magnitude more than a chat turn and takes
long enough that a double tap is more likely than a genuine second request.

Unauthenticated and stateless: nothing is stored server-side.

---

## Maps (stateless, no auth)

Places and driving times for the device. Like `/voice/*` these own no data
and need no account: the server holds the Google Maps key and a daily spend
ceiling (`GOOGLE_MAPS_DAILY_BUDGET_USD`). Without a key, or past the ceiling,
every route still answers `200` from the free path (OSM snapshot,
straight-line estimate). It never errors because Google is unavailable.

Rate limit (all `/maps/*` together): **20/min and 150/day per caller**.
`429` in the usual error shape, with `Retry-After`.

### `POST /maps/resolve`
Text → coordinates, meant to be called **once per event**, and only after the
device's own geocoder found nothing.
```json
{ "text": "עזריאלי תל אביב", "language": "he" }
```
Response `200`:
```json
{ "place": { "placeId": "ChIJ…", "latitude": 32.074, "longitude": 34.792,
             "formattedAddress": "…" },
  "source": "google" }
```
- `source`: `google` (found), `none` (Google had no match → `place: null`),
  `disabled` (no key on the server → `place: null`).
- `text` 1–200 chars after trimming, else `400`. `language` two-letter code,
  default `he`.
- Store the result on the event (`locationLat`, `locationLng`,
  `locationPlaceId`) and send it in the voice snapshot from then on.

### `POST /maps/eta`
Driving time for the "time to leave" alert, with live traffic when available.
Call it **once per event**, about an hour before leaving, and only when the
device's own estimate is 15 minutes or more.
```json
{ "from": { "latitude": 32.08, "longitude": 34.78 },
  "to":   { "latitude": 31.77, "longitude": 35.21 },
  "arriveBy": "2026-11-17T09:00:00+02:00" }
```
Response `200`: `{ "minutes": 72, "withTraffic": true, "distanceKm": 54.3 }`
- `minutes` is door to door (a few minutes of parking included).
- `withTraffic: false` means the straight-line minimum instead. That happens
  with no key, past the budget, under 1 km, or when `arriveBy` is more than
  3 hours away (traffic that far ahead is noise).
- `arriveBy` optional, ISO-8601 with offset.

### `POST /maps/errand-fences`
Stores worth a geofence for the open errand tasks. Always free: the server
answers from its local OSM snapshot and never calls Google.
```json
{ "near": { "latitude": 32.075, "longitude": 34.773 },
  "tasks": [{ "id": "t1", "title": "לקנות מתנה לרונית" }],
  "max": 10, "radiusMeters": 5000 }
```
Response `200`:
```json
{ "fences": [{ "id": "32.07540,34.77350", "taskId": "t1",
               "taskTitle": "לקנות מתנה לרונית", "placeName": "דיזנגוף סנטר",
               "category": "mall", "latitude": 32.0754, "longitude": 34.7735,
               "distanceKm": 0.1 }] }
```
- `tasks` up to 100. Tasks that do not name an errand (e.g. "call mom") are
  skipped. Up to 3 stores per task, and a store shared by two tasks is
  returned once.
- `max` 1–15 (default 10). iOS allows 20 regions per app in total, and event
  geofences share them. `radiusMeters` 500–20000 (default 5000).

### `POST /voice/opportunity-nudge`
Same body as before, except **`location` is now optional** (not breaking,
only relaxed). With no GPS, a free window that opens right after a meeting
whose event carries `locationLat`/`locationLng` is measured from that
meeting, and the push `body` says so ("2.1 ק"מ מ"פגישה ברמת גן""). With
neither GPS nor a placed meeting the answer is `shouldNudge: false`. Send the
key only with an object, never `null`.

---

## Devices

### `POST /devices`
Request:
```json
{ "pushToken": "ExpoPushToken[…]", "platform": "ios" }
```
Response `200`:
```json
{ "device": { "id": "…", "platform": "ios", "lastSeenAt": "…" } }
```
- Upsert on `(platform, pushToken)`. If the token was previously owned by
  another user, ownership transfers to the caller.

---

## Sync semantics summary

1. Client generates UUIDs for tasks/events → offline creation works.
2. `POST` is idempotent on `id` (`200` on replay, `409` on cross-user collision).
3. `GET …?updatedSince=` returns rows including soft-deleted ones. Client
   removes local rows whose `deletedAt != null`.
4. `updatedAt` bumps on every mutation, including soft delete.
5. Conflict resolution is last-write-wins by `updatedAt` — client sends
   `updatedAt`, server keeps the larger of the two.

---

## Change log

- `2026-11-23` — Not breaking for a client that ignores unknown values.
  `offer_times.arguments.reason` gains **`tight`** with a `neighbour` object
  (see "`offer_times` with `reason: "tight"`"). A client that switches on
  `reason` must handle it, at least as `clash`. Voice tools `create_event` and
  `update_event` take an optional `confirmedTight` (model-only). Free windows
  keep 30 minutes beside an event with no place. Voice tool `find_nearby`
  takes an optional `near` ("בניין וויקס הרצליה", or an event title), and the
  search is measured from there instead of the GPS. `find_nearby` now asks
  Google first for every category except fuel and malls, and the answers are kept 30
  days in a shared learned store, so a repeat question about the same area is
  free. Still server-side only, and never in `actions`.
  Each place comes back with a ready `howFar` phrase instead of a bare
  straight-line km: a walk under 400 m, walk and car up to 1.5 km, car (road
  distance and minutes from Routes Essentials) beyond. An optional
  `travelMode` (`walk` | `drive`) is set only when the user said how they
  travel. A `near` the map found in a different town than the one named is
  refused with an explanation, never searched.
  `/maps/errand-fences` is unchanged and still free. Additive migration
  `20261123170000_learned_places` (tables `place_searches`,
  `learned_places`).

- `2026-11-16` — Google Maps layer, nothing breaking. New `/maps/resolve`,
  `/maps/eta` and `/maps/errand-fences`. `snapshot.events[]` gains optional
  `locationLat`, `locationLng` and `locationPlaceId`. `/voice/opportunity-nudge`
  `location` is now optional. Voice tool `find_nearby` takes any category the
  local snapshot knows (was 12) plus an optional `openNow`. It is answered
  server-side and never returned in `actions`. `check_travel` may now answer
  with live traffic (`withTraffic: true`). Without `GOOGLE_MAPS_API_KEY`
  everything behaves exactly as before.

- `2026-10-19` — Added the five optional personalization fields above. Both
  transcription routes use `OPENAI_TRANSCRIBE_MODEL` (default
  `gpt-4o-mini-transcribe`) with language hints; their `{ text }` response is
  unchanged. Audio is released on success and failure, with no automatic
  fallback to a more expensive model. Empty voice turns require no API key.
  Reply language follows the selected app language, including after a switch.
  Shopping actions still contain no price field; client price estimates are
  opt-in and never prefill an actual expense.

- `2026-11-29` — Monthly budget and planned payments (not breaking). `snapshot`
  gains optional `monthBudgets` (`{ "YYYY-MM": amount }`) and each `money` row an
  optional `status: "paid" | "planned"` (missing = paid; planned rows are due on
  `date`, never counted as spent). New tools: `set_monthly_budget { month,
  amount }` (0 clears), `mark_paid { id, matchTitle, date? }` (both held for
  approval on the device) and `budget_status { month? }` (answered on the
  server from the snapshot; pushes a `present_summary` card).
  `add_money_entry` gains `status`; a future date without `status: "planned"`
  is refused. Old clients ignore the new fields and tools.

- `2026-09-17` — The voice assistant sees the shopping list, money and debts.
  `snapshot` gains optional `shopping`, `money`, `debts`, `budgets` and
  `currency` (all default to empty — not breaking). New actions:
  `check_shopping_item`, `remove_shopping_item`, `delete_money_entry`,
  `add_debt`, `settle_debt`; the id-bearing ones go through the same
  id-and-`matchTitle` gate as tasks and events. `add_shopping_item` is now
  refused for an item still unbought on the list. A client that does not know
  the new tools must skip them, as it already does for unknown tools.

- `2026-08-27` — Added `find_free_time` to the voice assistant. It is answered
  server-side and is **never** returned in `actions`, so no client change is
  required and nothing about the existing wire shape moves. It fixes three
  wrong answers the model gave when it derived free time from the agenda text:
  an entry with no `endsAt` was treated as a moment rather than an hour;
  travel between two located events was invisible; and an evening event such as
  a wedding was treated as one hour, so the rest of that evening looked free.
  Not breaking.

- `2026-08-27` — **BREAKING** for any client that implemented it: the
  `create_note` tool is **removed** from the `actions` of `POST /voice/turn`,
  and `add_shopping_item` and `add_money_entry` take its place. The notes
  screen it fed no longer exists in the app, so a note the model filed had
  nowhere to be read; the two new tools feed the shopping list and the finance
  screen that replaced it. Same stateless shape as the tools around them: no
  id, no `matchTitle`, and no new arrays in `snapshot`. A client that ignores
  unknown tools degrades to doing nothing for these two rather than breaking.
  **Outside the frozen MVP v1.1 scope** (`CLAUDE.md` §1, which names shopping
  lists explicitly); built on an explicit request, same as `create_image`.

- `2026-08-18` — **BREAKING (relaxed)** `POST /voice/turn` no longer rejects an
  empty `text`. It used to require at least one character and answered `400`;
  it now returns `200` with `heard: false` and a short spoken request to
  repeat. A client relying on the `400` to detect silence must read `heard`
  instead. The response gained `heard` on every turn (`true` for a normal one).
  Rate limits on the conversational routes were raised: `POST /voice/turn` to
  60/min (500/day unchanged), and `POST /transcribe` and `GET /voice/speak` to
  90/min and 1200/day. The old limit shared ten requests a minute between
  transcribing and speaking, which is two per spoken exchange, so a
  conversation held at a normal pace was cut off after five sentences.
- `2026-08-17` — `POST /voice/turn` accepts an optional `profile`, the output
  of the new opening questionnaire. Sleep hours and the preferred gap between
  meetings now shape the times returned in `offer_times`; working hours,
  event types and standing commitments reach the model as guidance. Not
  breaking — the field is optional and omitting it gives exactly the previous
  behaviour. **Outside the frozen MVP v1.1 scope** (`CLAUDE.md` §1); built on
  an explicit request, same as `create_image` and `create_note`.
- `2026-08-16` — The interface ships in 25 languages, and `language` on
  `POST /voice/turn` is no longer a fixed enum: any two-letter ISO-639-1 code
  is accepted, and one the server has no name for greets in English instead of
  returning `400`. The enum tied a list living in the client to a server
  deploy — an app shipping a new interface language ahead of the server would
  have lost the whole turn, not just the greeting the code was for.
  `GET /voice/speak` no longer declares `language` at all; a client still
  appending it is unaffected. Not breaking: every previously valid request
  stays valid.
- `2026-08-15` — Added a `create_note` tool to the `actions` of
  `POST /voice/turn`, for filing free-text notes that are neither a task nor
  an event. No id, no `matchTitle`, no `update_note`/`delete_note`, and no
  `notes` array added to `snapshot` — the model only ever files a new one. Not
  breaking — a client that ignores an unknown tool in `actions` behaves as
  before. **Outside the frozen MVP v1.1 scope** (`CLAUDE.md` §1); built on an
  explicit request, same as `create_image`.
- `2026-08-13` — The voice assistant speaks every language: replies mirror the
  language of `text` on `POST /voice/turn`, and `language` there now sets only
  the opening greeting. On `GET /voice/speak` the `language` parameter is
  accepted but ignored — the voice model is picked from the text's script
  (Hebrew → `eleven_v3`, otherwise flash). Wire shapes are unchanged and old
  callers keep working, so not breaking; only the answering language moved,
  from "always `language`" to "the language spoken to her".
- `2026-08-13` — Added image generation: `POST /image`, and a `create_image`
  tool that arrives in the `actions` of `POST /voice/turn`. Stateless and
  unauthenticated like the rest of the assistant. Not breaking — a client that
  ignores an unknown tool in `actions` behaves as before. **Outside the frozen
  MVP v1.1 scope** (`CLAUDE.md` §1); built on an explicit request.
- `2026-07-23` — Initial contract (aligns with `SPEC_BACKEND_V1.2.md`).
- `2026-08-01` — The voice assistant answers in Hebrew by default:
  `language` on `POST /voice/turn` and `GET /voice/speak` now defaults to
  `he` instead of `en`. `POST /transcribe` accepts an optional `language`
  field (ISO-639-1) as a hint to the speech-to-text model; unrecognised
  values are ignored rather than forwarded. Not breaking — callers that send
  `language` are unaffected.
- `2026-07-30` — Added the voice assistant: `POST /voice/turn` and
  `GET /voice/speak`. Stateless and unauthenticated, like `POST /parse` — the
  client applies the returned `actions` to its own storage. Nothing in the
  existing contract changed.
- `2026-08-10` — Documented `POST /parse` and `POST /transcribe`, which the app
  has been calling all along without ever being written down. No behaviour
  changed; the contract had a hole in it.
- `2026-08-10` — **BREAKING (deployments only)** `POST /auth/dev` now requires
  `NODE_ENV=development` **and** `ENABLE_DEV_AUTH=true`. It used to mount
  wherever `NODE_ENV !== 'production'`, which included any environment where
  the variable was simply never set. `NODE_ENV` itself now defaults to
  `production`. Anywhere else the route is not mounted and returns `404`. No
  request or response shape changed — this only removes the route from
  environments that should never have had it.
