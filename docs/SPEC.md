# Tarot Queue: build spec (source of truth for the build)

Repo: /home/user/tarot-card-queue (branch claude/loving-wozniak-0fa4mq). Use Node 24:
`export PATH=/opt/node24/bin:$PATH`. Dependencies are already installed (`node_modules`,
`scripts/node_modules`). Do NOT run `npm install` of new packages without saying so in your report.

STAKES: the app goes live within the hour and cannot be patched afterwards. Prefer the
simplest robust option every time. Every failure must show a clear plain-English message,
never a blank screen. Never use em dashes (the long dash) anywhere: code comments, UI text, docs.

## What it is

A virtual queue for tarot readings at an in-person event, hosted on GitHub Pages at
`https://danilpalma.com/palm-queue/` (built with `--base-href ./`, hash routing).

- Visitors type their name and join the line. No account needed. Each browser/device gets one
  spot (Firebase anonymous sign-in, persisted by Firebase in the browser). Same name (ignoring
  capitals and extra spaces) cannot be in line twice.
- They can come back to the page (same device) and see their place: "#3 in line, 2 ahead of
  you, about 20 min".
- NO Google sign-in and NO emails in this build. Subtext tells visitors: "Your spot is saved on
  this phone. Keep this page open or come back to it on the same phone and browser to check
  your place." When they are next or second in line, show a highlighted "You're nearly up, head
  to the reading area" card, and put their place in the browser tab title, e.g. "(#2) Tarot queue".
- The tarot reader opens a private link `#/reader/<linkKey>`, enters a 6-digit PIN once per
  device, and gets the reader screen: see the whole line with names, "Next person" (finish
  current reading and call the next), call any specific person (skip ahead), mark done, remove
  no-shows, close/open the line to new sign-ups, and set reminder/estimate settings.
- Privacy: other visitors never see anyone's name. Only the reader sees names.

## Data (Firestore). Shapes in src/app/models/queue.model.ts. Rules in firestore.rules.

| Path | Fields | Who reads | Notes |
|---|---|---|---|
| entries/{uid} | name, nameKey, ticketId, joinedAt (ts), status 'waiting'/'serving'/'done', calledAt?, doneAt? | owner, reader (list) | |
| tickets/{ticketId} | joinedAt (ts) | any signed-in (list) | exists only while waiting. Random id. No personal data. |
| names/{nameKey} | uid | nobody | name claim while waiting/serving |
| readerSessions/{uid} | linkKey, pin, createdAt (ts) | owner | create only if linkKey+pin match secrets/reader |
| secrets/reader | linkKey, pin | nobody | set by hand in the console |
| settings/queue | open (bool), minutesPerReading (int 1..240) | any signed-in | reader writes the full object. Missing doc = DEFAULT_SETTINGS (open). |

Ordering of the line everywhere (visitor view and reader view): sort by joinedAt ascending, then by
ticketId ascending as a tie-break. Use `snapshot.data({ serverTimestamps: 'estimate' })` in the
app so freshly written timestamps are never null.

## Exact writes (all as one writeBatch each, using serverTimestamp() for times)

Visitor (uid = current user):
- **join(name)**: `clean = cleanName(name)`, `key = nameKeyOf(clean)`, require `isValidName(clean)`.
  `ticketId = doc(collection(db,'tickets')).id`.
  batch.set(entries/uid, {name: clean, nameKey: key, ticketId, joinedAt: serverTimestamp(), status: 'waiting'})
  (plain set, no merge; this also covers re-joining when the old entry is 'done'),
  batch.set(tickets/ticketId, {joinedAt: serverTimestamp()}), batch.set(names/key, {uid}).
  Only allowed when not currently waiting/serving.
  On `permission-denied`: if settings.open is false say "Sorry, the line just closed." else say
  "Someone called {name} is already in line. Add an initial, like \"{name} K\"." On any other
  error: "Could not join. Check your connection and try again."
- **leave()**: waiting: delete tickets/ticketId, names/nameKey, entries/uid.
  serving: delete names/nameKey, entries/uid. done: delete entries/uid.

Reader:
- **unlock(pin)**: setDoc(readerSessions/uid, {linkKey (from the URL), pin, createdAt: serverTimestamp()}).
  permission-denied => "That PIN or link is not right."
- **lock()**: deleteDoc(readerSessions/uid).
- **finish(entry)** (serving -> done): update entries/uid {status:'done', doneAt: serverTimestamp()},
  delete names/nameKey.
- **call(entry)** (waiting -> serving): delete tickets/ticketId, update entries/uid {status:'serving', calledAt: serverTimestamp()}.
- **next()**: one batch = finish() for every serving entry + call() for the first waiting entry.
  If nobody is waiting, it just finishes the current reading(s).
- **remove(entry)**: delete tickets/ticketId (if waiting), names/nameKey (if not done), entries/uid.
- **saveSettings(s)**: setDoc(settings/queue, full QueueSettings object).

Reader's view listens to the whole `entries` collection (allowed only for readers).

## Firebase connection

- src/environments/firebase-config.ts exports `firebaseConfig` (placeholder values with
  apiKey 'REPLACE_ME' until the real one arrives) and `isFirebaseConfigured = firebaseConfig.apiKey !== 'REPLACE_ME'`.
- environment.ts: `{ useEmulators: false, firebase: firebaseConfig }`.
- environment.development.ts: `{ useEmulators: true, firebase: { ...firebaseConfig, apiKey: 'demo-key', projectId: 'demo-tarot-queue', authDomain: 'demo-tarot-queue.firebaseapp.com' } }`.
  The dev build must work with the emulators even while the real config is a placeholder.
- Emulators: auth 127.0.0.1:9099, firestore 127.0.0.1:8080. Project id demo-tarot-queue.

## Look (match the leave planner at /home/user/leave-planner)

Same design language as leave-planner (read its src/styles.scss and planner-header/*,
planner-page.*, balance-card.ts): Inter font, Material 3 (Angular Material) with palette
overrides, slate text/background, white cards (`.tq-card`: radius 16px, soft shadow, 16px
padding), big bold numbers, Material Symbols Outlined icons, max-width page, mobile-first.
Title in header: `tarotqueue` + a coloured dot, same style as `leaveplanner.`.
Tarot accent: primary violet #7c3aed (darker #6d28d9, soft #f5f3ff), dot/star gold #eab308,
success green #059669, danger red #dc2626. Same slate neutrals as leave planner.
