# Palm Queue

A virtual line for palm readings at an in-person event. Guests scan a QR code, type their name and watch their place in line on their own phone. The palm reader runs the line from a private, PIN-protected screen.

Live at: https://danilpalma.com/palm-queue/

## For guests

1. Scan the QR code (or open the link), type a name, tap **Join the line**. No account needed.
2. The page shows your place ("#3 in line, about 20 min") and updates by itself. Your spot is saved on that phone and browser, so you can close the page and come back.
3. At #2 and #1 a "You're nearly up" card appears. When the reader calls you, the screen says "It's your turn!" (and vibrates on Android).
4. A small "Bring a friend" QR lets someone in line sign a friend up.

Other guests never see anyone's name.

## For the reader

- Open the private reader link (it contains a secret key) and enter the 6 digit PIN once per device. Both are stored in the Firebase console under `secrets/reader` (`linkKey`, `pin`). The link is `https://danilpalma.com/palm-queue/#/reader/<linkKey>`.
- A tooltip tour explains every control on first unlock; **How it works** replays it.
- **Next** finishes the current reading and calls the next person. **Call** takes someone out of order (anyone skipped keeps their place). **Done**, **Remove** (no-shows), and arrows to move people.
- **Add names** for people without a phone, or to copy a paper list: choose **Front** for people who were waiting before the page opened.
- **New sign-ups** toggle pauses joining; people in line keep their place.
- **Show QR for the table** opens a full screen QR that keeps the screen awake.
- **Lock** removes this device's access. To lock out every reader device at once, delete the documents in `readerSessions` in the Firebase console. Change the PIN in `secrets/reader` to stop new unlocks.

A 9:16 share image of the QR is in [`docs/palm-queue-qr-9x16.png`](docs/palm-queue-qr-9x16.png).

## Privacy and safety

- Guests sign in invisibly (Firebase anonymous sign-in). No emails, no accounts, no analytics.
- Security rules ([`firestore.rules`](firestore.rules)) make sure guests can only see the length of the line, never names; only the reader sees names. Every change to the line is all-or-nothing, so nobody can lose or duplicate a place, and no "ghost" places can be created. Rules are tested with 94 automated tests.
- One spot per phone and browser, and the same name cannot be in line twice (ignoring capitals and spaces). Blocking by IP address is not possible on this free setup (the site never sees IP addresses) and would block everyone sharing the venue Wi-Fi.

## Firebase setup (already done)

Project `tarot-queue-2719f` on the free Spark plan: Anonymous sign-in on, authorized domains `danilpalma.com` and `whathebronte.github.io`, Firestore in `asia-southeast1`, rules from [`firestore.rules`](firestore.rules) published, and `secrets/reader` created by hand. **If `firestore.rules` changes, paste it into Firestore Database > Rules and Publish again.**

## Publishing

Every change merged into `main` is tested (lint, unit tests, security rules tests) and published to GitHub Pages automatically (Actions tab, about 3 minutes). If a check fails, nothing is published.

## What it costs

Nothing for an event of this size. Firebase Spark (free) allows 50,000 reads and 20,000 writes per day; GitHub Pages is free.

## Running it on a computer (for developers)

Needs Node.js 24 and Java 21 (for the Firebase emulator).

```bash
npm install
npm run emulators            # terminal 1: a pretend Firebase, never real data
npx ng serve --port 4300     # terminal 2: then open http://localhost:4300
npm run lint
npm test                     # queue maths and helpers
npm run test:rules           # security rules, against the emulator
node tests/e2e.mjs           # full browser test (needs both terminals running)
node tests/stress.mjs        # break-it tests: bursts, races, offline, two readers
```

## Data shapes

| Path | Holds | Who can read |
|---|---|---|
| `entries/{uid}` | name, ticketId, joinedAt, status (waiting, serving, done) | that guest, the reader |
| `tickets/{id}` | joinedAt only (one per person waiting) | everyone on the page, to count the line |
| `names/{nameKey}` | which guest holds a name | nobody |
| `readerSessions/{uid}` | an unlocked reader device | that device |
| `secrets/reader` | linkKey, pin | nobody |
| `settings/queue` | open, minutesPerReading | everyone on the page |
