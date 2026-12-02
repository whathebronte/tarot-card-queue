// Reliability stress test for the tarot queue. Tries hard to wipe the line or make people
// lose or swap their place. Runs against the local Firebase emulators only (never real data).
// Needs: `npm run emulators` and `npx ng serve --port 4300` running.
// Run: node tests/stress.mjs        (exit code 1 if anything fails)
//
// How it works: an expected model of the line is kept in this script. After EVERY step the
// emulator's real data is read with owner access ("god view", bypasses rules) and checked:
//   I1 every waiting entry has exactly one ticket, with the same joinedAt
//   I2 every ticket belongs to exactly one waiting entry (no ghost places)
//   I3 no two waiting/serving entries share a name; each has its names/ claim; no orphan claims
//   I4 the full ordered list of waiting names equals the expected model (nobody vanishes or swaps)
//   I5 every browser guest's screen shows the right "#N" (or the right state) within 10 seconds
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
import { initializeApp, deleteApp } from 'firebase/app';
import {
  getAuth,
  connectAuthEmulator,
  signInAnonymously,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
} from 'firebase/auth';
import {
  initializeFirestore,
  connectFirestoreEmulator,
  doc,
  collection,
  writeBatch,
  serverTimestamp,
  getDocFromServer,
  setLogLevel,
} from 'firebase/firestore';

setLogLevel('silent');
const APP = process.env.APP_URL ?? 'http://localhost:4300/';
const LINK_KEY = 'e2elinkkey1234567890abcdef';
const PIN = '246810';
const PROJECT = 'demo-tarot-queue';
const FS = `http://127.0.0.1:8080/v1/projects/${PROJECT}/databases/(default)/documents`;
const OWNER = { Authorization: 'Bearer owner', 'Content-Type': 'application/json' };
const SEED = Number(process.env.SEED ?? 20261202);
const CHURN_STEPS = Number(process.env.CHURN_STEPS ?? 70);

// ---------------------------------------------------------------- small helpers
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function mulberry32(a) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
let rand = mulberry32(SEED);
const pick = (arr) => arr[Math.floor(rand() * arr.length)];
function weighted(items) {
  const total = items.reduce((s, i) => s + i.w, 0);
  let r = rand() * total;
  for (const i of items) {
    r -= i.w;
    if (r <= 0) return i;
  }
  return items[items.length - 1];
}
async function until(fn, timeout = 10000, every = 150) {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(every);
  }
}

// Same rules as src/app/models/queue.model.ts
const cleanName = (n) => n.replace(/\s+/g, ' ').trim();
const nameKeyOf = (n) => n.toLowerCase().replace(/\s+/g, ' ').trim();

// ---------------------------------------------------------------- results
const results = [];
let scenarioName = '-';
let violations = [];
const counters = { invariantChecks: 0, i5Checks: 0, steps: 0 };
const consoleErrors = []; // { who, scenario, kind, text }

function violation(msg) {
  violations.push(msg);
  console.log(`   ! ${msg}`);
}
async function scenario(name, title, fn) {
  scenarioName = name;
  violations = [];
  const t0 = Date.now();
  let detail = '';
  try {
    detail = (await fn()) ?? '';
  } catch (e) {
    violations.push(`threw: ${e.stack?.split('\n').slice(0, 3).join(' | ') ?? e}`);
  }
  const ok = violations.length === 0;
  const secs = ((Date.now() - t0) / 1000).toFixed(0);
  const line = `${ok ? 'PASS' : 'FAIL'} ${name} ${title} (${secs}s)${detail ? ': ' + detail : ''}`;
  console.log(line);
  if (!ok) violations.slice(0, 12).forEach((v) => console.log(`       - ${v}`));
  results.push({ name, ok, line, violations: [...violations] });
}

// ---------------------------------------------------------------- god view (rules bypassed)
function tsParts(s) {
  // "2026-12-02T10:00:00.123456789Z" -> { ns: BigInt, ms: number }
  const m = /^(.*?)(?:\.(\d+))?Z$/.exec(s);
  const base = Date.parse(m[1] + 'Z');
  const frac = (m[2] ?? '').padEnd(9, '0').slice(0, 9);
  const ns = BigInt(base) * 1000000n + BigInt(frac);
  return { ns, ms: base + Math.floor(Number(frac) / 1e6) };
}
function field(f) {
  if (!f) return undefined;
  if ('stringValue' in f) return f.stringValue;
  if ('booleanValue' in f) return f.booleanValue;
  if ('integerValue' in f) return Number(f.integerValue);
  if ('timestampValue' in f) return f.timestampValue;
  return undefined;
}
async function listColl(name) {
  const out = [];
  let token = '';
  for (;;) {
    const res = await fetch(`${FS}/${name}?pageSize=300${token ? '&pageToken=' + encodeURIComponent(token) : ''}`, {
      headers: OWNER,
    });
    const json = await res.json();
    for (const d of json.documents ?? []) {
      const id = decodeURIComponent(d.name.split('/').pop());
      const f = {};
      for (const [k, v] of Object.entries(d.fields ?? {})) f[k] = field(v);
      out.push({ id, f });
    }
    if (!json.nextPageToken) break;
    token = json.nextPageToken;
  }
  return out;
}
async function readGod() {
  const [es, ts, ns] = await Promise.all([listColl('entries'), listColl('tickets'), listColl('names')]);
  const entries = new Map();
  for (const { id, f } of es) {
    const t = f.joinedAt ? tsParts(f.joinedAt) : { ns: 0n, ms: 0 };
    entries.set(id, { uid: id, ...f, joinedNs: t.ns, joinedMs: t.ms });
  }
  const tickets = new Map();
  for (const { id, f } of ts) {
    const t = f.joinedAt ? tsParts(f.joinedAt) : { ns: 0n, ms: 0 };
    tickets.set(id, { id, joinedNs: t.ns, joinedMs: t.ms });
  }
  const names = new Map(ns.map(({ id, f }) => [id, f.uid]));
  return { entries, tickets, names };
}
/** The line exactly as the app orders it: join time (to the millisecond), then ticket id. */
function waitingOf(god) {
  return [...god.entries.values()]
    .filter((e) => e.status === 'waiting')
    .sort((a, b) => a.joinedMs - b.joinedMs || (a.ticketId < b.ticketId ? -1 : a.ticketId > b.ticketId ? 1 : 0));
}
const namesOf = (god, status) =>
  [...god.entries.values()].filter((e) => e.status === status).map((e) => e.name);

function invariants(god) {
  const v = [];
  const all = [...god.entries.values()];
  const waiting = all.filter((e) => e.status === 'waiting');
  const active = all.filter((e) => e.status === 'waiting' || e.status === 'serving');
  // I1
  const seenTicketIds = new Map();
  for (const e of waiting) {
    seenTicketIds.set(e.ticketId, (seenTicketIds.get(e.ticketId) ?? 0) + 1);
    const t = god.tickets.get(e.ticketId);
    if (!t) v.push(`I1 ${e.name} is waiting but has no ticket`);
    else if (t.joinedNs !== e.joinedNs) v.push(`I1 ${e.name}: ticket time differs from entry time`);
  }
  // I2
  for (const [id, n] of seenTicketIds) if (n > 1) v.push(`I2 ticket ${id} used by ${n} waiting entries`);
  for (const id of god.tickets.keys()) {
    if (!seenTicketIds.has(id)) {
      const owner = all.find((e) => e.ticketId === id);
      v.push(`I2 ghost ticket ${id} (owner: ${owner ? owner.name + ' ' + owner.status : 'none'})`);
    }
  }
  // I3
  const byKey = new Map();
  for (const e of active) {
    byKey.set(e.nameKey, [...(byKey.get(e.nameKey) ?? []), e]);
    if (e.nameKey !== nameKeyOf(e.name)) v.push(`I3 ${e.name}: nameKey ${e.nameKey} does not match name`);
    if (god.names.get(e.nameKey) !== e.uid) v.push(`I3 ${e.name} (${e.status}) has no matching name claim`);
  }
  for (const [k, list] of byKey) if (list.length > 1) v.push(`I3 name "${k}" is held by ${list.length} people`);
  for (const [k, uid] of god.names) {
    const e = god.entries.get(uid);
    if (!e || (e.status !== 'waiting' && e.status !== 'serving') || e.nameKey !== k)
      v.push(`I3 orphan name claim "${k}" -> ${uid} (${e ? e.status : 'no entry'})`);
  }
  return v;
}

// ---------------------------------------------------------------- expected model
let model = { waiting: [], serving: [], done: [], open: true };
const cloneModel = (m = model) => ({
  waiting: [...m.waiting],
  serving: [...m.serving],
  done: [...m.done],
  open: m.open,
});
const M = {
  drop(n) {
    model.waiting = model.waiting.filter((x) => x !== n);
    model.serving = model.serving.filter((x) => x !== n);
    model.done = model.done.filter((x) => x !== n);
  },
  join(n) {
    M.drop(n);
    model.waiting.push(n);
  },
  call(n) {
    model.waiting = model.waiting.filter((x) => x !== n);
    model.serving.push(n);
  },
  finishAll() {
    model.done.push(...model.serving);
    model.serving = [];
  },
  finish(n) {
    model.serving = model.serving.filter((x) => x !== n);
    model.done.push(n);
  },
  next() {
    M.finishAll();
    if (model.waiting.length) M.call(model.waiting[0]);
  },
  status(n) {
    if (model.waiting.includes(n)) return 'waiting';
    if (model.serving.includes(n)) return 'serving';
    if (model.done.includes(n)) return 'done';
    return 'none';
  },
};
function diffModel(god, m) {
  const d = [];
  const w = waitingOf(god).map((e) => e.name);
  if (JSON.stringify(w) !== JSON.stringify(m.waiting))
    d.push(`I4 waiting order is [${w.join(', ')}] but expected [${m.waiting.join(', ')}]`);
  const s = namesOf(god, 'serving').sort();
  if (JSON.stringify(s) !== JSON.stringify([...m.serving].sort()))
    d.push(`I4 serving is [${s.join(', ')}] but expected [${[...m.serving].sort().join(', ')}]`);
  const dn = namesOf(god, 'done').sort();
  if (JSON.stringify(dn) !== JSON.stringify([...m.done].sort()))
    d.push(`I4 done is [${dn.join(', ')}] but expected [${[...m.done].sort().join(', ')}]`);
  return d;
}
function modelFromGod(god) {
  return {
    waiting: waitingOf(god).map((e) => e.name),
    serving: namesOf(god, 'serving'),
    done: namesOf(god, 'done'),
    open: model.open,
  };
}

// ---------------------------------------------------------------- browser side
let browser;
const allContexts = [];
const phone = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true };
const bigDesk = { viewport: { width: 1000, height: 2600 }, deviceScaleFactor: 1 };

function attach(page, who) {
  page.on('pageerror', (e) => consoleErrors.push({ who, scenario: scenarioName, kind: 'pageerror', text: e.message }));
  page.on('console', (m) => {
    if (m.type() === 'error')
      consoleErrors.push({ who, scenario: scenarioName, kind: 'console', text: m.text().slice(0, 300) });
  });
}
async function newCtx(opts, storageState) {
  const ctx = await browser.newContext({ ...opts, ...(storageState ? { storageState } : {}) });
  allContexts.push(ctx);
  return ctx;
}
async function closeAllContexts() {
  for (const c of allContexts.splice(0)) await c.close().catch(() => {});
}
const guestState = (page) =>
  page.evaluate(() => {
    const body = document.body.innerText;
    return {
      num: document.querySelector('.tq-playing-card .number')?.textContent?.trim() ?? null,
      serving: body.includes("It's your turn"),
      done: body.includes('Thanks for coming'),
      join: !!document.querySelector('form.join'),
      closed: body.includes('Sign-ups are paused'),
      updating: body.includes('Updating your place'),
      loading: body.includes('Opening the line'),
      error: body.includes('Something went wrong'),
      joinProblem: document.querySelector('.problem')?.textContent?.trim() ?? null,
      title: document.title,
      blank: body.trim().length < 20,
    };
  });
async function guestJoinUi(page, name) {
  await page.getByLabel('Your name').fill(name);
  await page.getByRole('button', { name: 'Join the line' }).click();
}
async function openGuest(label, ctx) {
  const page = await ctx.newPage();
  attach(page, label);
  await page.goto(APP);
  return page;
}

async function newReader(label) {
  const ctx = await newCtx(bigDesk);
  // Skip the first-time guide (it is stored in localStorage on the device).
  await ctx.addInitScript(() => {
    try {
      localStorage.setItem('tarotqueue.readerGuideSeen', '1');
      localStorage.setItem('palmqueue.readerGuideSeen', '1');
    } catch {}
  });
  const page = await ctx.newPage();
  attach(page, label);
  await page.goto(`${APP}#/reader/${LINK_KEY}`);
  await page.getByLabel('PIN').fill(PIN);
  await page.getByRole('button', { name: 'Unlock' }).click();
  await page.getByText('Now reading').first().waitFor({ state: 'visible', timeout: 20000 });
  const skip = page.locator('button.skip');
  if (await skip.count()) await skip.first().click().catch(() => {});
  return { ctx, page, label };
}
const readerView = (page) =>
  page.evaluate(() => {
    const names = (sel) => [...document.querySelectorAll(sel)].map((e) => e.textContent.trim());
    return {
      waiting: names('.row:not(.serving) .who strong'),
      serving: names('.row.serving .who strong'),
      toggle: document.querySelector('mat-slide-toggle')?.textContent.trim() ?? '',
      snack: document.querySelector('.mat-mdc-snack-bar-container')?.textContent?.trim() ?? null,
      addResult: document.querySelector('section.add .result')?.textContent?.trim() ?? null,
      addProblem: !!document.querySelector('section.add .result.problem'),
      error: document.body.innerText.includes('Something went wrong'),
      pin: !!document.querySelector('form.pin'),
    };
  });
const waitingRow = (page, name) =>
  page
    .locator('.row:not(.serving)')
    .filter({ has: page.locator('.who strong', { hasText: new RegExp(`^${esc(name)}$`) }) });
const servingRow = (page, name) =>
  page
    .locator('.row.serving')
    .filter({ has: page.locator('.who strong', { hasText: new RegExp(`^${esc(name)}$`) }) });
async function clearSnack(page) {
  await page.evaluate(() => document.querySelector('.mat-mdc-snack-bar-container button')?.click());
}
async function confirmDialog(page) {
  await page.locator('mat-dialog-actions button').last().click();
}
/** Wait until the reader screen shows exactly the expected line. Returns true if it did. */
async function readerMatches(rd, m = model, timeout = 12000) {
  const ok = await until(async () => {
    const v = await readerView(rd.page);
    return (
      JSON.stringify(v.waiting) === JSON.stringify(m.waiting) &&
      JSON.stringify([...v.serving].sort()) === JSON.stringify([...m.serving].sort())
    );
  }, timeout);
  return !!ok;
}
const R = {
  next: (rd) => rd.page.locator('button.next').click(),
  call: (rd, n) => waitingRow(rd.page, n).getByRole('button', { name: 'Call', exact: true }).click(),
  finish: (rd, n) => servingRow(rd.page, n).getByRole('button', { name: 'Done', exact: true }).click(),
  up: (rd, n) => rd.page.getByRole('button', { name: `Move ${n} up`, exact: true }).click(),
  down: (rd, n) => rd.page.getByRole('button', { name: `Move ${n} down`, exact: true }).click(),
  async remove(rd, n) {
    await waitingRow(rd.page, n).getByRole('button', { name: 'Remove', exact: true }).click();
    await confirmDialog(rd.page);
  },
  async add(rd, names, where) {
    await rd.page.getByLabel('One name per line').fill(names.join('\n'));
    await rd.page.getByText(where === 'front' ? 'Front of the line' : 'End of the line').click();
    await rd.page.getByRole('button', { name: 'Add', exact: true }).click();
  },
  toggle: (rd) => rd.page.locator('mat-slide-toggle button, mat-slide-toggle').first().click(),
};

// ---------------------------------------------------------------- SDK guests (no browser)
const sdkApps = [];
let appCounter = 0;
const fbConfig = { apiKey: 'demo-key', projectId: PROJECT, authDomain: `${PROJECT}.firebaseapp.com` };
async function makeSdkGuest(label, auth = 'anon') {
  const app = initializeApp(fbConfig, `g${++appCounter}-${label}`);
  sdkApps.push(app);
  const a = getAuth(app);
  connectAuthEmulator(a, 'http://127.0.0.1:9099', { disableWarnings: true });
  const db = initializeFirestore(app, {});
  connectFirestoreEmulator(db, '127.0.0.1', 8080);
  let user;
  if (auth === 'anon') user = (await signInAnonymously(a)).user;
  else {
    try {
      user = (await createUserWithEmailAndPassword(a, auth.email, 'password123')).user;
    } catch {
      user = (await signInWithEmailAndPassword(a, auth.email, 'password123')).user;
    }
  }
  const uid = user.uid;
  const g = {
    label,
    uid,
    db,
    app,
    name: null,
    /** Exactly the batch written by QueueService.join(). */
    async join(raw) {
      const name = cleanName(raw);
      const key = nameKeyOf(name);
      const ticketId = doc(collection(db, 'tickets')).id;
      try {
        const batch = writeBatch(db);
        batch.set(doc(db, 'entries', uid), {
          name,
          nameKey: key,
          ticketId,
          joinedAt: serverTimestamp(),
          status: 'waiting',
        });
        batch.set(doc(db, 'tickets', ticketId), { joinedAt: serverTimestamp() });
        batch.set(doc(db, 'names', key), { uid });
        await Promise.race([batch.commit(), sleep(20000).then(() => Promise.reject(new Error('timeout')))]);
        g.name = name;
        g.info = { name, key, ticketId };
        return { ok: true };
      } catch (e) {
        return { ok: false, code: e.code ?? e.message };
      }
    },
    /** Exactly the batch written by QueueService.leave(). status = what this guest believes. */
    async leave(status) {
      let entry;
      if (!status || !g.info) {
        const snap = await getDocFromServer(doc(db, 'entries', uid));
        if (!snap.exists()) return { ok: true, gone: true };
        entry = snap.data();
      } else entry = { status, ticketId: g.info.ticketId, nameKey: g.info.key };
      try {
        const batch = writeBatch(db);
        if (entry.status === 'waiting') batch.delete(doc(db, 'tickets', entry.ticketId));
        if (entry.status !== 'done') batch.delete(doc(db, 'names', entry.nameKey));
        batch.delete(doc(db, 'entries', uid));
        await Promise.race([batch.commit(), sleep(20000).then(() => Promise.reject(new Error('timeout')))]);
        return { ok: true };
      } catch (e) {
        return { ok: false, code: e.code ?? e.message };
      }
    },
  };
  return g;
}
async function closeSdk() {
  await Promise.all(sdkApps.map((a) => deleteApp(a).catch(() => {})));
  sdkApps.length = 0;
}

// ---------------------------------------------------------------- reset
async function resetDb() {
  await fetch(`http://127.0.0.1:8080/emulator/v1/projects/${PROJECT}/databases/(default)/documents`, {
    method: 'DELETE',
  });
  const res = await fetch(`${FS}/secrets/reader`, {
    method: 'PATCH',
    headers: OWNER,
    body: JSON.stringify({ fields: { linkKey: { stringValue: LINK_KEY }, pin: { stringValue: PIN } } }),
  });
  if (!res.ok) throw new Error('could not seed secrets/reader');
  model = { waiting: [], serving: [], done: [], open: true };
}
async function cleanup() {
  await closeAllContexts();
  await closeSdk();
  await resetDb();
}

// ---------------------------------------------------------------- the checker (after EVERY step)
/** guests: [{ name, page, skip? }] browser guests whose screen is checked (I5). */
let watched = [];
function expectedGuestScreen(name) {
  const s = M.status(name);
  const idx = model.waiting.indexOf(name);
  if (s === 'waiting') return { kind: 'waiting', num: `#${idx + 1}` };
  if (s === 'serving') return { kind: 'serving' };
  if (s === 'done') return { kind: 'done' };
  return { kind: model.open ? 'join' : 'closed' };
}
function screenMatches(st, exp) {
  if (st.error || st.blank) return false;
  switch (exp.kind) {
    case 'waiting':
      return st.num === exp.num && st.title.startsWith(`(${exp.num})`);
    case 'serving':
      return st.serving;
    case 'done':
      return st.done;
    case 'join':
      return st.join;
    case 'closed':
      return st.closed;
  }
  return false;
}
async function checkScreens(label) {
  for (const g of watched.filter((x) => !x.skip)) {
    const exp = expectedGuestScreen(g.name);
    counters.i5Checks++;
    let last;
    const ok = await until(async () => {
      last = await guestState(g.page);
      if (last.error) consoleErrors.push({ who: g.name, scenario: scenarioName, kind: 'errorcard', text: label });
      return screenMatches(last, exp);
    }, 10000, 200);
    if (!ok)
      violation(
        `I5 [${label}] ${g.name} shows ${JSON.stringify({ num: last.num, serving: last.serving, done: last.done, join: last.join, closed: last.closed, updating: last.updating, err: last.error, title: last.title })} but expected ${JSON.stringify(exp)}`,
      );
  }
}
/**
 * Wait for the real data to match the expected model (or any of `alts`), then run I1-I4
 * (and I5 on the watched browser guests). If it never matches, report and adopt what is there.
 */
async function verify(label, { alts, screens = true, settle = 9000 } = {}) {
  counters.steps++;
  const candidates = alts ?? [model];
  let god;
  let matched = null;
  let diffs = [];
  const end = Date.now() + settle;
  for (;;) {
    god = await readGod();
    for (const c of candidates) {
      const d = diffModel(god, c);
      if (d.length === 0) {
        matched = c;
        break;
      }
      if (c === candidates[0]) diffs = d;
    }
    if (matched || Date.now() > end) break;
    await sleep(150);
  }
  if (matched) model = cloneModel(matched);
  else {
    diffs.forEach((d) => violation(`[${label}] ${d}`));
    model = { ...modelFromGod(god), open: model.open };
  }
  // I1-I3, confirmed on a second read so a read that straddles a write is never a false alarm
  let inv = invariants(god);
  if (inv.length) {
    await sleep(400);
    god = await readGod();
    inv = invariants(god);
  }
  counters.invariantChecks++;
  inv.forEach((v) => violation(`[${label}] ${v}`));
  if (screens) await checkScreens(label);
  return god;
}

// ---------------------------------------------------------------- shared setup for busy lines
async function startLine({ browserGuests, sdkGuests, interleave = true }) {
  const bg = [];
  const sg = [];
  const total = browserGuests + sdkGuests;
  let b = 0;
  let s = 0;
  const people = [];
  for (let i = 0; i < total; i++) {
    const useBrowser = interleave ? (i % 2 === 0 ? b < browserGuests : s >= sdkGuests) : i < browserGuests;
    if (useBrowser && b < browserGuests) {
      b++;
      people.push('b');
    } else {
      s++;
      people.push('s');
    }
  }
  let bi = 0;
  let si = 0;
  for (const kind of people) {
    if (kind === 'b') {
      const name = `Bro${String(++bi).padStart(2, '0')}`;
      const ctx = await newCtx(phone);
      const page = await openGuest(name, ctx);
      await page.getByText(/Join the line for a (palm |tarot )?reading/).waitFor({ timeout: 20000 });
      await guestJoinUi(page, name);
      await page.getByText('Joined as ' + name).waitFor({ timeout: 20000 });
      const g = { name, kind: 'browser', ctx, page };
      bg.push(g);
      M.join(name);
    } else {
      const name = `Sdk${String(++si).padStart(2, '0')}`;
      const g = await makeSdkGuest(name);
      const r = await g.join(name);
      if (!r.ok) violation(`setup: ${name} could not join: ${r.code}`);
      g.kind = 'sdk';
      g.name = name;
      sg.push(g);
      M.join(name);
    }
    await sleep(60);
  }
  return { bg, sg };
}

// ================================================================= SCENARIOS
async function s1() {
  await resetDb();
  const guests = await Promise.all(Array.from({ length: 40 }, (_, i) => makeSdkGuest(`burst${i}`)));
  const names = guests.map((_, i) => `Burst ${String(i + 1).padStart(2, '0')}`);
  const res = await Promise.all(guests.map((g, i) => g.join(names[i])));
  const failed = res.filter((r) => !r.ok);
  if (failed.length) violation(`${failed.length} of 40 joins failed: ${JSON.stringify(failed.slice(0, 3))}`);
  const god = await readGod();
  const waiting = waitingOf(god);
  if (waiting.length !== 40) violation(`expected 40 waiting, found ${waiting.length}`);
  // positions 1..40 unique and equal to the visitor view: tickets sorted the way a guest's phone sorts them
  const ticketOrder = [...god.tickets.values()]
    .sort((a, b) => a.joinedMs - b.joinedMs || (a.id < b.id ? -1 : 1))
    .map((t) => t.id);
  const positions = waiting.map((e) => ticketOrder.indexOf(e.ticketId) + 1);
  if (JSON.stringify(positions) !== JSON.stringify(Array.from({ length: 40 }, (_, i) => i + 1)))
    violation('positions are not exactly 1..40 (ticket order differs from entry order)');
  // order = server joinedAt order (full precision); ties inside one millisecond are counted
  const byNs = [...god.entries.values()].sort((a, b) => (a.joinedNs < b.joinedNs ? -1 : a.joinedNs > b.joinedNs ? 1 : 0));
  const appOrder = waiting.map((e) => e.name);
  const trueOrder = byNs.map((e) => e.name);
  const sameMs = new Set(waiting.map((e) => e.joinedMs)).size;
  const rank = new Map(trueOrder.map((n, i) => [n, i]));
  let crossMs = 0;
  let sameMsSwaps = 0;
  for (let i = 0; i < waiting.length; i++)
    for (let j = i + 1; j < waiting.length; j++) {
      if (rank.get(waiting[i].name) > rank.get(waiting[j].name)) {
        if (waiting[i].joinedMs !== waiting[j].joinedMs) crossMs++;
        else sameMsSwaps++;
      }
    }
  if (crossMs) violation(`app order differs from server time order across different milliseconds (${crossMs} pairs)`);
  counters.s1SameMsSwaps = sameMsSwaps;
  const set = new Set(waiting.map((e) => e.name));
  if (!names.every((n) => set.has(n))) violation('some burst guests are missing from the line');
  model = { waiting: appOrder, serving: [], done: [], open: true };
  await verify('S1 after burst', { screens: false });
  counters.s1Distinct = sameMs;
  await cleanup();
  return `40 guests joined at once, all in line, positions 1..40 unique, ${sameMs} distinct join milliseconds (${counters.s1SameMsSwaps} same-millisecond pairs ordered by ticket id instead of true time)`;
}

async function s2() {
  await resetDb();
  const variants = ['Sam', 'sam', 'SAM', ' Sam ', 'sAm', 'S a m'.replace(/ /g, '') + ''];
  let detail = [];
  for (let round = 1; round <= 3; round++) {
    const guests = await Promise.all(variants.map((_, i) => makeSdkGuest(`sam${round}-${i}`)));
    const res = await Promise.all(guests.map((g, i) => g.join(variants[i])));
    const wins = res.filter((r) => r.ok).length;
    const denied = res.filter((r) => !r.ok && r.code === 'permission-denied').length;
    if (wins !== 1) violation(`round ${round}: ${wins} guests got in as Sam (expected exactly 1)`);
    if (denied !== 5) violation(`round ${round}: ${denied} permission-denied (expected 5), results ${JSON.stringify(res.map((r) => r.code ?? 'ok'))}`);
    const god = await readGod();
    const inLine = waitingOf(god);
    if (inLine.length !== 1) violation(`round ${round}: ${inLine.length} entries in line, expected 1`);
    model = { waiting: inLine.map((e) => e.name), serving: [], done: [], open: true };
    await verify(`S2 round ${round}`, { screens: false });
    detail.push(`r${round}: ${wins} in, ${denied} denied`);
    // the winner leaves, so the next round can race for the name again
    const winner = guests[res.findIndex((r) => r.ok)];
    const lv = await winner.leave('waiting');
    if (!lv.ok) violation(`round ${round}: winner could not leave: ${lv.code}`);
    M.drop(model.waiting[0]);
    await verify(`S2 round ${round} after leave`, { screens: false });
    await closeSdk();
  }
  await cleanup();
  return detail.join('; ');
}

async function s3() {
  await resetDb();
  // (a) browser double tap, two ways
  const ctx1 = await newCtx(phone);
  const p1 = await openGuest('Tap1', ctx1);
  await p1.getByText(/Join the line for a (palm |tarot )?reading/).waitFor({ timeout: 20000 });
  await p1.getByLabel('Your name').fill('Tap One');
  const btn = p1.locator('form.join button[type=submit]');
  await btn.dblclick({ delay: 20, noWaitAfter: true });
  await p1.getByText('Joined as Tap One').waitFor({ timeout: 20000 });
  M.join('Tap One');
  watched = [{ name: 'Tap One', page: p1 }];
  await verify('S3 double click');
  let god = await readGod();
  if (god.tickets.size !== 1 || god.entries.size !== 1) violation(`double click: ${god.entries.size} entries, ${god.tickets.size} tickets`);

  const ctx2 = await newCtx(phone);
  const p2 = await openGuest('Tap2', ctx2);
  await p2.getByText(/Join the line for a (palm |tarot )?reading/).waitFor({ timeout: 20000 });
  await p2.getByLabel('Your name').fill('Tap Two');
  // five submits in the same instant, bypassing the button
  await p2.evaluate(() => {
    const f = document.querySelector('form.join');
    for (let i = 0; i < 5; i++) f.requestSubmit();
  });
  await p2.getByText('Joined as Tap Two').waitFor({ timeout: 20000 });
  M.join('Tap Two');
  watched.push({ name: 'Tap Two', page: p2 });
  await verify('S3 five instant submits');
  god = await readGod();
  if (god.tickets.size !== 2 || god.entries.size !== 2) violation(`five submits: ${god.entries.size} entries, ${god.tickets.size} tickets`);

  // (b) one account sends the join twice at the same moment (two tabs, flaky double send)
  const g = await makeSdkGuest('dbl');
  const r = await Promise.all([g.join('Dbl One'), g.join('Dbl One')]);
  if (r.filter((x) => x.ok).length !== 1) violation(`same name twice: ${r.filter((x) => x.ok).length} succeeded: ${JSON.stringify(r)}`);
  const g2 = await makeSdkGuest('dbl2');
  const r2 = await Promise.all([g2.join('Dbl Alpha'), g2.join('Dbl Beta')]);
  if (r2.filter((x) => x.ok).length !== 1) violation(`two names, one account: ${r2.filter((x) => x.ok).length} succeeded: ${JSON.stringify(r2)}`);
  god = await readGod();
  const sdkIn = waitingOf(god).filter((e) => e.uid === g.uid || e.uid === g2.uid);
  if (sdkIn.length !== 2) violation(`expected 2 entries for the two double-sending accounts, got ${sdkIn.length}`);
  const winnerName = (g2.info && g2.info.name) || '';
  M.join('Dbl One');
  M.join(winnerName || sdkIn.find((e) => e.uid === g2.uid)?.name);
  await verify('S3 double send from one account');
  watched = [];
  await cleanup();
  return 'double click, 5 instant submits, and doubled SDK sends: always exactly 1 entry + 1 ticket + 1 name per person';
}

// ---------------------------------------------------------------- S4 churn
const PEOPLE_NAMES = [];
async function s4() {
  await resetDb();
  rand = mulberry32(SEED);
  const rd = await newReader('Reader');
  const { bg, sg } = await startLine({ browserGuests: 6, sdkGuests: 10 });
  watched = bg;
  for (const g of bg) g.page.on('pageerror', () => {});
  await readerMatches(rd);
  await verify('S4 start');
  let extra = 0;
  const newWalkin = () => `Walk${String(++extra).padStart(2, '0')}`;
  const stepLog = {};
  const sdkOf = (name) => sg.find((g) => g.name === name);
  const browserOf = (name) => bg.find((g) => g.name === name);
  const inLine = (n) => M.status(n) !== 'none';
  const everyone = () => [...bg, ...sg];

  for (let step = 1; step <= CHURN_STEPS; step++) {
    const w = model.waiting.length;
    const opsAvail = [];
    const add = (kind, weight) => weight > 0 && opsAvail.push({ kind, w: weight });
    const low = w < 6;
    const high = w > 18;
    add('next', (w || model.serving.length ? 3 : 0) * (high ? 2 : low ? 0.4 : 1));
    add('call', w ? 3 * (high ? 2 : low ? 0.4 : 1) : 0);
    add('finish', model.serving.length ? 1 : 0);
    add('up', w >= 2 ? 3 : 0);
    add('down', w >= 2 ? 3 : 0);
    add('remove', w ? 1.2 * (high ? 2 : low ? 0.3 : 1) : 0);
    add('addFront', 1 * (low ? 2 : 1));
    add('addEnd', 1 * (low ? 2 : 1));
    add('closeOpen', 1);
    add('sdkLeave', sg.some((g) => inLine(g.name)) ? 2 * (low ? 0.3 : 1) : 0);
    add('sdkJoin', model.open && sg.some((g) => !inLine(g.name) || M.status(g.name) === 'done') ? 3 * (low ? 2.5 : high ? 0.3 : 1) : 0);
    add('bReload', 1.2);
    add('bLeave', bg.some((g) => M.status(g.name) === 'waiting') ? 0.8 : 0);
    add('bJoin', model.open && bg.some((g) => M.status(g.name) === 'none' || M.status(g.name) === 'done') ? 2 : 0);
    const op = weighted(opsAvail).kind;
    stepLog[op] = (stepLog[op] ?? 0) + 1;
    let label = `S4 step ${step} ${op}`;

    // The reader's own screen must show the true line before the reader acts.
    if (!(await readerMatches(rd))) violation(`[${label}] reader screen does not match the true line before acting`);
    await clearSnack(rd.page);
    const alts = undefined;
    try {
      switch (op) {
        case 'next': {
          label += ` (${model.waiting[0] ?? 'none'})`;
          await R.next(rd);
          M.next();
          break;
        }
        case 'call': {
          const n = pick(model.waiting);
          label += ` ${n}`;
          await R.call(rd, n);
          M.call(n);
          break;
        }
        case 'finish': {
          const n = pick(model.serving);
          label += ` ${n}`;
          await R.finish(rd, n);
          M.finish(n);
          break;
        }
        case 'up':
        case 'down': {
          const i = op === 'up' ? 1 + Math.floor(rand() * (w - 1)) : Math.floor(rand() * (w - 1));
          const n = model.waiting[i];
          label += ` ${n} from #${i + 1}`;
          if (op === 'up') {
            await R.up(rd, n);
            [model.waiting[i - 1], model.waiting[i]] = [model.waiting[i], model.waiting[i - 1]];
          } else {
            await R.down(rd, n);
            [model.waiting[i + 1], model.waiting[i]] = [model.waiting[i], model.waiting[i + 1]];
          }
          break;
        }
        case 'remove': {
          const n = pick(model.waiting);
          label += ` ${n}`;
          await R.remove(rd, n);
          M.drop(n);
          break;
        }
        case 'addFront':
        case 'addEnd': {
          const count = 1 + Math.floor(rand() * 2);
          const names = Array.from({ length: count }, newWalkin);
          label += ` ${names.join('+')}`;
          await R.add(rd, names, op === 'addFront' ? 'front' : 'end');
          if (op === 'addFront') model.waiting.unshift(...names);
          else model.waiting.push(...names);
          break;
        }
        case 'closeOpen': {
          await R.toggle(rd);
          model.open = false;
          await until(async () => (await readerView(rd.page)).toggle.includes('Closed'), 8000);
          // while closed: a guest on the SDK tries to join and must be refused; nobody changes place
          const spare = sg.find((g) => !inLine(g.name)) ?? (await makeSdkGuest('late'));
          const r = await spare.join('Late Comer');
          if (r.ok || r.code !== 'permission-denied') violation(`[${label}] join while closed gave ${JSON.stringify(r)}`);
          await verify(label + ' (closed)');
          await R.toggle(rd);
          model.open = true;
          await until(async () => (await readerView(rd.page)).toggle.includes('Open'), 8000);
          label += ' then reopen';
          break;
        }
        case 'sdkLeave': {
          const g = pick(sg.filter((x) => inLine(x.name)));
          label += ` ${g.name}(${M.status(g.name)})`;
          const r = await g.leave(M.status(g.name));
          if (!r.ok) violation(`[${label}] leave failed ${r.code}`);
          M.drop(g.name);
          break;
        }
        case 'sdkJoin': {
          const g = pick(sg.filter((x) => !inLine(x.name) || M.status(x.name) === 'done'));
          label += ` ${g.name}`;
          const typed = rand() < 0.4 ? `  ${g.name.slice(0, 3)}   ${g.name.slice(3)} ` : g.name;
          // typed with odd spacing is stored tidied: "Sdk 03" is NOT the same text as "Sdk03", so keep names identical
          const r = await g.join(typed === g.name ? g.name : g.name);
          if (!r.ok) violation(`[${label}] join failed ${r.code}`);
          else M.join(g.name);
          break;
        }
        case 'bReload': {
          const g = pick(bg);
          label += ` ${g.name}`;
          await g.page.reload();
          break;
        }
        case 'bLeave': {
          const g = pick(bg.filter((x) => M.status(x.name) === 'waiting'));
          label += ` ${g.name}`;
          await g.page.getByRole('button', { name: 'Leave the line' }).click();
          await confirmDialog(g.page);
          M.drop(g.name);
          break;
        }
        case 'bJoin': {
          const g = pick(bg.filter((x) => M.status(x.name) === 'none' || M.status(x.name) === 'done'));
          label += ` ${g.name}`;
          if (M.status(g.name) === 'done') await g.page.getByRole('button', { name: 'Join again' }).click();
          await guestJoinUi(g.page, g.name);
          M.join(g.name);
          break;
        }
      }
    } catch (e) {
      violation(`[${label}] could not perform step: ${e.message.split('\n')[0]}`);
      await sleep(500);
    }
    await verify(label, { alts });
    // a failed reader write must be visible (snackbar), a good one must not leave a snackbar
    const rv = await readerView(rd.page);
    if (rv.error) violation(`[${label}] reader screen shows an error card`);
    if (rv.snack) violation(`[${label}] unexpected reader error message: ${rv.snack}`);
  }
  watched = [];
  const summary = Object.entries(stepLog).map(([k, v]) => `${k}:${v}`).join(' ');
  await cleanup();
  return `${CHURN_STEPS} steps, 6 browser + 10 SDK guests + reader, seed ${SEED} (${summary})`;
}

// ---------------------------------------------------------------- S5 offline
async function s5() {
  await resetDb();
  const rd = await newReader('Reader');
  const { bg, sg } = await startLine({ browserGuests: 3, sdkGuests: 3, interleave: false });
  // line: Bro01, Bro02, Bro03, Sdk01, Sdk02, Sdk03 ; Bro03 is the one that goes offline
  watched = bg;
  await readerMatches(rd);
  await verify('S5 start');
  const off = bg[2];
  if (M.status(off.name) !== 'waiting' || model.waiting.indexOf(off.name) !== 2) violation('setup: offline guest is not #3');
  await off.ctx.setOffline(true);
  off.skip = true;
  let offlineBad = 0;
  const looks = async (tag, expectNum) => {
    const st = await guestState(off.page);
    if (st.blank || st.error || st.join || st.loading) {
      offlineBad++;
      violation(`offline (${tag}): page shows blank/error/join form: ${JSON.stringify(st)}`);
    } else if (st.num !== expectNum) {
      offlineBad++;
      violation(`offline (${tag}): shows ${st.num ?? 'no number'} instead of last known place ${expectNum}`);
    }
  };
  await sleep(1500);
  await looks('start', '#3');
  // the reader calls two people while the guest is offline
  await R.call(rd, 'Bro01');
  M.call('Bro01');
  await verify('S5 call 1', { screens: true });
  await looks('after 1st call', '#3');
  await sleep(4000);
  await R.call(rd, 'Bro02');
  M.call('Bro02');
  await verify('S5 call 2');
  for (let t = 0; t < 4; t++) {
    await sleep(3500);
    await looks(`t+${t * 3.5 + 8}s`, '#3');
  }
  // reload of nothing else; the visitor also must not be able to act destructively: leave button still there
  await off.ctx.setOffline(false);
  off.skip = false;
  const start = Date.now();
  const ok = await until(async () => (await guestState(off.page)).num === '#1', 20000, 250);
  if (!ok) violation(`after going online the guest still shows ${(await guestState(off.page)).num} instead of #1 within 20 s`);
  else counters.s5Back = ((Date.now() - start) / 1000).toFixed(1);
  await verify('S5 after reconnect');
  watched = [];
  await cleanup();
  return `offline 20 s with 2 calls, last place kept on screen, back to #1 after ${counters.s5Back ?? '?'} s`;
}

// ---------------------------------------------------------------- S6 close/reopen
async function s6() {
  await resetDb();
  const { bg, sg } = await startLine({ browserGuests: 1, sdkGuests: 3, interleave: false });
  // Bro01 is #1, make them #2 by adding someone first? keep: line Bro01, Sdk01..03 ; add someone before via SDK order is fixed.
  const g = bg[0];
  watched = [g];
  await verify('S6 start');
  const state = await g.ctx.storageState({ indexedDB: true });
  const hasIdb = JSON.stringify(state.origins ?? []).includes('firebaseLocalStorageDb');
  await g.ctx.close();
  allContexts.splice(allContexts.indexOf(g.ctx), 1);
  const ctx2 = await newCtx(phone, state);
  const page2 = await openGuest('Bro01-restored', ctx2);
  g.page = page2;
  g.ctx = ctx2;
  await page2.getByText('Joined as Bro01').waitFor({ timeout: 20000 }).catch(() => {});
  if (!hasIdb) violation('storageState did not contain the Firebase sign-in (indexedDB); restored context cannot be the same user');
  await verify('S6 restored context');
  const god = await readGod();
  if (god.entries.size !== 4) violation(`restored context created extra entries: ${god.entries.size}`);

  // a second tab in the same browser shows the same spot, and cannot create another
  const tab2 = await ctx2.newPage();
  attach(tab2, 'Bro01-tab2');
  await tab2.goto(APP);
  const st2 = await until(async () => {
    const s = await guestState(tab2);
    return s.num ? s : null;
  }, 15000);
  if (!st2 || st2.num !== '#1') violation(`second tab shows ${st2?.num} instead of #1`);
  if (await tab2.getByText('Joined as Bro01').count() === 0) violation('second tab does not show the guest name');
  if (await tab2.locator('form.join').count()) violation('second tab offers a join form to someone already in line');
  await verify('S6 second tab');

  // two tabs that are both still on the join form race with DIFFERENT names: only one spot may exist
  const ctx3 = await newCtx(phone);
  const ta = await openGuest('Twin-a', ctx3);
  const tb = await ctx3.newPage();
  attach(tb, 'Twin-b');
  await tb.goto(APP);
  await ta.getByText(/Join the line for a (palm |tarot )?reading/).waitFor({ timeout: 20000 });
  await tb.getByText(/Join the line for a (palm |tarot )?reading/).waitFor({ timeout: 20000 });
  await ta.getByLabel('Your name').fill('Twin Alpha');
  await tb.getByLabel('Your name').fill('Twin Beta');
  await Promise.all([
    ta.evaluate(() => document.querySelector('form.join').requestSubmit()),
    tb.evaluate(() => document.querySelector('form.join').requestSubmit()),
  ]);
  await sleep(2500);
  const g2 = await readGod();
  const twins = waitingOf(g2).filter((e) => /^Twin/.test(e.name));
  if (twins.length !== 1) violation(`two tabs racing with different names created ${twins.length} entries`);
  else {
    M.join(twins[0].name);
    const other = twins[0].name === 'Twin Alpha' ? 'Twin Beta' : 'Twin Alpha';
    const sa = await guestState(ta);
    const sb = await guestState(tb);
    if (sa.num !== sb.num) violation(`the two tabs show different places: ${sa.num} vs ${sb.num}`);
    if (sa.num !== '#5') violation(`tab shows ${sa.num} expected #5`);
    counters.s6TwinMsg = [sa.joinProblem, sb.joinProblem].filter(Boolean).join(' / ');
    void other;
  }
  await verify('S6 two tabs racing', { screens: true });

  // the same account (same uid) in two places: a second join must not create a second spot
  const email = `same${Date.now()}@example.com`;
  const a1 = await makeSdkGuest('same-a', { email });
  const a2 = await makeSdkGuest('same-b', { email });
  if (a1.uid !== a2.uid) violation('test setup: two apps did not share a uid');
  const r1 = await a1.join('Same One');
  const r2 = await a2.join('Same Two');
  const r3 = await a2.join('Same One');
  if (!r1.ok) violation('first join of shared account failed');
  if (r2.ok || r3.ok) violation(`second join from the same account succeeded: ${JSON.stringify([r2, r3])}`);
  M.join('Same One');
  await verify('S6 same account twice');
  watched = [];
  await cleanup();
  return `restored context ${hasIdb ? 'with' : 'WITHOUT'} Firebase sign-in kept the spot; 2nd tab same spot; twin tabs: ${counters.s6TwinMsg ? 'loser message "' + counters.s6TwinMsg + '"' : 'no message'}`;
}

// ---------------------------------------------------------------- S7 two readers
async function s7() {
  await resetDb();
  const rdA = await newReader('ReaderA');
  const rdB = await newReader('ReaderB');
  const { bg, sg } = await startLine({ browserGuests: 2, sdkGuests: 8, interleave: true });
  watched = bg;
  await readerMatches(rdA);
  await readerMatches(rdB);
  await verify('S7 start');
  let snackLoser = 0;
  for (let round = 1; round <= 4; round++) {
    await readerMatches(rdA);
    await readerMatches(rdB);
    await clearSnack(rdA.page);
    await clearSnack(rdB.page);
    const before = cloneModel();
    const once = cloneModel();
    const m1 = cloneModel(before);
    // one advance
    const save = model;
    model = m1;
    M.next();
    const afterOne = cloneModel(m1);
    M.next();
    const afterTwo = cloneModel(m1);
    model = save;
    await Promise.all([R.next(rdA), R.next(rdB)]);
    const god = await verify(`S7 round ${round} simultaneous Next`, { alts: [afterOne, afterTwo], screens: false });
    const advancedTwice = JSON.stringify(model.waiting) === JSON.stringify(afterTwo.waiting) && afterOne.waiting.join() !== afterTwo.waiting.join();
    if (advancedTwice)
      violation(`round ${round}: both readers' simultaneous Next advanced the line (someone skipped): serving ${model.serving.join()}`);
    await sleep(800);
    const sa = (await readerView(rdA.page)).snack;
    const sb = (await readerView(rdB.page)).snack;
    if (!advancedTwice && !(sa || sb)) violation(`round ${round}: the losing reader saw no error message`);
    if (sa || sb) snackLoser++;
    await checkScreens(`S7 round ${round}`);
    await sleep(1700);
  }
  // one reader double-clicks Next three different ways
  for (const how of ['sync dblclick', 'two clicks 120 ms apart', 'dblclick()']) {
    await readerMatches(rdA);
    await clearSnack(rdA.page);
    const save = model;
    model = cloneModel(save);
    M.next();
    const expected = cloneModel(model);
    model = save;
    const btn = rdA.page.locator('button.next');
    if (how === 'sync dblclick') await rdA.page.evaluate(() => { const b = document.querySelector('button.next'); b.click(); b.click(); });
    else if (how === 'two clicks 120 ms apart') {
      await btn.click({ noWaitAfter: true });
      await sleep(120);
      await btn.click({ force: true, noWaitAfter: true });
    } else await btn.dblclick({ force: true });
    await verify(`S7 double click (${how})`, { alts: [expected] });
    await sleep(1800);
  }
  watched = [];
  await cleanup();
  return `4 simultaneous Next from 2 readers (never skipped, loser told: ${snackLoser}/4) and 3 double-click styles, each advanced exactly once`;
}

// ---------------------------------------------------------------- S8 races
async function s8() {
  await resetDb();
  const rd = await newReader('Reader');
  const { bg, sg } = await startLine({ browserGuests: 2, sdkGuests: 10, interleave: true });
  watched = bg;
  await readerMatches(rd);
  await verify('S8 start');
  const note = [];
  const errMark = () => consoleErrors.length;
  const raceOnce = async (label, readerAct, guestAct) => {
    await readerMatches(rd);
    await clearSnack(rd.page);
    rd.page.setDefaultTimeout(2500);
    const mark = errMark();
    // if the guest's leave lands first, the row is gone before the reader can click: that is a fine outcome
    const gdelay = Math.floor(rand() * 130);
    await Promise.all([readerAct().catch((e) => { if (!/Timeout/.test(e.message)) throw e; }), (async () => { await sleep(gdelay); return guestAct(); })()]);
    await sleep(700);
    rd.page.setDefaultTimeout(30000);
    let rv = await readerView(rd.page);
    const readerFailed = consoleErrors.slice(mark).some((e) => e.who === 'Reader' && /Reader write failed/.test(e.text));
    if (readerFailed && !rv.snack && !rv.addProblem) {
      const late = await until(async () => (await readerView(rd.page)).snack, 3000, 100);
      if (late) rv = await readerView(rd.page);
    }
    if (readerFailed && !rv.snack && !rv.addProblem)
      violation(`[${label}] reader write failed but no error message was shown`);
    if (!readerFailed && rv.snack) violation(`[${label}] error message shown though nothing failed: ${rv.snack}`);
    return { readerFailed };
  };
  let failedMoves = 0;
  let failedCalls = 0;
  let appliedMoves = 0;
  // (a) reader moves a person up while that person leaves
  for (let i = 0; i < 6; i++) {
    const g = pick(sg.filter((x) => M.status(x.name) === 'waiting' && model.waiting.indexOf(x.name) >= 1));
    if (!g) break;
    const idx = model.waiting.indexOf(g.name);
    const base = cloneModel();
    const without = cloneModel(base);
    without.waiting = without.waiting.filter((n) => n !== g.name);
    const delay = 0;
    const r = await raceOnce(
      `S8a ${g.name} up vs leave`,
      async () => {
        await sleep(delay);
        await R.up(rd, g.name);
      },
      () => g.leave('waiting'),
    );
    if (r.readerFailed) failedMoves++;
    else appliedMoves++;
    await verify(`S8a #${i + 1} move ${g.name} up (#${idx + 1}) vs leave`, { alts: [without] });
    // make sure the line has people again
    const back = sg.find((x) => M.status(x.name) === 'none');
    if (back) {
      const jr = await back.join(back.name);
      if (jr.ok) M.join(back.name);
      await verify('S8a rejoin');
    }
  }
  // (b) reader calls someone while they leave (the guest still believes it is waiting)
  for (let i = 0; i < 6; i++) {
    const g = pick(sg.filter((x) => M.status(x.name) === 'waiting' && model.waiting.indexOf(x.name) >= 1));
    if (!g) break;
    const without = cloneModel();
    without.waiting = without.waiting.filter((n) => n !== g.name);
    const delay = 0;
    const r = await raceOnce(
      `S8b ${g.name} call vs leave`,
      async () => {
        await sleep(delay);
        await R.call(rd, g.name);
      },
      () => g.leave('waiting'),
    );
    if (r.readerFailed) failedCalls++;
    // either the call came first (then the leave removed the serving spot) or the leave came first.
    // Both end with the person gone from the line and no ghost serving spot; nobody else changes.
    const god = await verify(`S8b #${i + 1} call ${g.name} vs leave`, { alts: [without] });
    if ([...god.entries.values()].some((e) => e.name === g.name)) violation(`S8b ${g.name} still has an entry`);
    const back = sg.find((x) => M.status(x.name) === 'none');
    if (back) {
      const jr = await back.join(back.name);
      if (jr.ok) M.join(back.name);
      await verify('S8b rejoin');
    }
  }
  // (c) reader adds a name at the same moment a guest joins with that same name
  let readerWon = 0;
  let guestWon = 0;
  for (let i = 0; i < 6; i++) {
    const g = sg.find((x) => M.status(x.name) === 'none') ?? (await makeSdkGuest(`c${i}`));
    const nm = `Clash${i}`;
    await readerMatches(rd);
    await clearSnack(rd.page);
    const base = cloneModel();
    const delay = 60 + Math.floor(rand() * 260);
    const gr = { r: null };
    await Promise.all([
      (async () => {
        await R.add(rd, [nm], 'end');
      })(),
      (async () => {
        await sleep(delay);
        gr.r = await g.join(nm);
      })(),
    ]);
    await sleep(1500);
    const rv = await readerView(rd.page);
    const god = await readGod();
    const entries = [...god.entries.values()].filter((e) => e.name === nm);
    if (entries.length !== 1) violation(`S8c ${nm}: ${entries.length} entries`);
    else {
      const manual = entries[0].uid.startsWith('manual_');
      const guestIn = gr.r.ok;
      if (manual === guestIn) violation(`S8c ${nm}: reader entry ${manual}, guest joined ${guestIn} (exactly one must win)`);
      if (manual) readerWon++;
      else guestWon++;
      if (!manual && !rv.addProblem && !/Nobody was added|Skipped/.test(rv.addResult ?? '')) violation(`S8c ${nm}: reader lost the race but saw no error message (addResult: ${rv.addResult})`);
      if (manual && gr.r.ok === false && gr.r.code !== 'permission-denied') violation(`S8c ${nm}: guest got ${gr.r.code}`);
      const win = cloneModel(base);
      if (g.name && M.status(g.name) === 'none' && !manual) win.waiting.push(nm);
      if (manual) win.waiting.push(nm);
      if (!manual) {
        g.name = nm; // this guest now holds Clash name
      }
      // register the people so model names exist
      const alt = win;
      await verify(`S8c clash ${nm} (${manual ? 'reader' : 'guest'} won)`, { alts: [alt] });
      if (!manual) {
        // that guest leaves again so the pool of SDK guests stays usable under their original name
        await g.leave('waiting');
        M.drop(nm);
        g.name = null;
        g.info = null;
        g.label = g.label;
      }
    }
    if (!sg.includes(g)) sg.push(g);
    g.name = g.name ?? g.label;
  }
  // (d) Next at the same moment the first person leaves
  for (let i = 0; i < 4; i++) {
    for (const x of sg) if (!x.info && M.status(x.label) === 'none') x.name = x.label;
    await readerMatches(rd);
    const first = model.waiting[0];
    const g = sg.find((x) => x.info && x.info.name === first);
    if (!g) break;
    const afterNext = cloneModel();
    const m = model;
    model = afterNext;
    M.next();
    M.drop(first); // the leave wins afterwards: they are gone either way
    const alt1 = cloneModel(afterNext);
    model = m;
    const alt2 = cloneModel();
    // leave first, then Next calls the next person (stale local view: the Next batch aims at the old first and fails)
    alt2.waiting = alt2.waiting.filter((n) => n !== first);
    const r = await raceOnce(`S8d Next vs ${first} leaving`, () => R.next(rd), () => g.leave('waiting'));
    await verify(`S8d #${i + 1} Next vs ${first} leaves`, { alts: [alt1, alt2, withServing(alt2, model)] });
    const back = sg.find((x) => x.info && M.status(x.info.name) === 'none');
    void back;
    // finish serving and refill
    await readerMatches(rd);
    if (model.serving.length) {
      await R.finish(rd, model.serving[0]);
      M.finish(model.serving[0]);
      await verify('S8d finish');
    }
    const free = sg.find((x) => x.info && M.status(x.info.name) === 'none');
    if (free) {
      const jr = await free.join(free.info.name);
      if (jr.ok) M.join(free.info.name);
      await verify('S8d rejoin');
    }
  }
  watched = [];
  await cleanup();
  return `move/leave x6 (reader write failed ${failedMoves}), call/leave x6 (failed ${failedCalls}), add/join clash x6 (reader won ${readerWon}, guest won ${guestWon}), Next/leave x4`;
}
function withServing(alt, _m) {
  return alt;
}

// ---------------------------------------------------------------- S9 reader reload / lock
async function s9() {
  await resetDb();
  let rd = await newReader('Reader');
  const { bg, sg } = await startLine({ browserGuests: 3, sdkGuests: 10, interleave: true });
  watched = bg;
  await readerMatches(rd);
  await R.call(rd, model.waiting[2]);
  M.call(model.waiting[2]);
  await verify('S9 start');
  const snapshotModel = cloneModel();
  // plain reloads
  for (let i = 1; i <= 4; i++) {
    await rd.page.reload();
    await rd.page.getByText('Now reading').first().waitFor({ timeout: 20000 });
    if (!(await readerMatches(rd))) violation(`reload ${i}: reader screen differs from the line`);
    await verify(`S9 reload ${i}`);
  }
  // lock and unlock
  for (let i = 1; i <= 2; i++) {
    await rd.page.getByRole('button', { name: 'Lock', exact: true }).click();
    await confirmDialog(rd.page);
    await rd.page.getByLabel('PIN').waitFor({ timeout: 15000 });
    await verify(`S9 locked ${i}`);
    await rd.page.getByLabel('PIN').fill(PIN);
    await rd.page.getByRole('button', { name: 'Unlock' }).click();
    await rd.page.getByText('Now reading').first().waitFor({ timeout: 20000 });
    if (!(await readerMatches(rd))) violation(`unlock ${i}: reader screen differs from the line`);
    await verify(`S9 unlocked ${i}`);
  }
  // reload in the middle of writes: either the whole action happened or none of it
  const midWrite = async (label, act, after) => {
    await readerMatches(rd);
    const before = cloneModel();
    const m = model;
    model = cloneModel(before);
    after();
    const done = cloneModel();
    model = m;
    await act();
    await rd.page.reload();
    await rd.page.getByText('Now reading').first().waitFor({ timeout: 20000 });
    await verify(label, { alts: [done, before] });
    await readerMatches(rd);
  };
  await midWrite('S9 reload right after Next', () => R.next(rd), () => M.next());
  await sleep(1700);
  const first = () => model.waiting[0];
  await midWrite('S9 reload right after Add 3 names (front)', () => R.add(rd, ['Mid1', 'Mid2', 'Mid3'], 'front'), () => model.waiting.unshift('Mid1', 'Mid2', 'Mid3'));
  const n = model.waiting[3];
  await midWrite(`S9 reload right after Move ${n} up`, () => R.up(rd, n), () => {
    const i = model.waiting.indexOf(n);
    [model.waiting[i - 1], model.waiting[i]] = [model.waiting[i], model.waiting[i - 1]];
  });
  const rm = model.waiting[5];
  await midWrite(`S9 reload right after Remove ${rm}`, () => R.remove(rd, rm), () => M.drop(rm));
  // the reader's browser is closed and a brand new one signs in with the PIN while guests keep moving
  await rd.ctx.close();
  allContexts.splice(allContexts.indexOf(rd.ctx), 1);
  rd = await newReader('Reader2');
  if (!(await readerMatches(rd))) violation('new reader device does not show the true line');
  await verify('S9 new reader device');
  // a browser guest reloads in the middle of joining
  const ctx = await newCtx(phone);
  const gp = await openGuest('Midjoin', ctx);
  await gp.getByText(/Join the line for a (palm |tarot )?reading/).waitFor({ timeout: 20000 });
  await gp.getByLabel('Your name').fill('Midjoin');
  const beforeJoin = cloneModel();
  const afterJoin = cloneModel();
  afterJoin.waiting.push('Midjoin');
  await gp.getByRole('button', { name: 'Join the line' }).click({ noWaitAfter: true });
  await gp.reload();
  await sleep(1500);
  await verify('S9 guest reloads mid-join', { alts: [afterJoin, beforeJoin] });
  void snapshotModel;
  void first;
  watched = [];
  await cleanup();
  return '4 reloads, 2 lock/unlock cycles, reload mid Next/Add/Move/Remove, new reader device, guest reload mid-join: line never partially changed';
}


// ---------------------------------------------------------------- S12 moves inside a burst (equal join times)
async function s12() {
  await resetDb();
  const rd = await newReader('Reader');
  const guests = await Promise.all(Array.from({ length: 24 }, (_, i) => makeSdkGuest(`tie${i}`)));
  await Promise.all(guests.map((g, i) => g.join(`Tie ${String(i + 1).padStart(2, '0')}`)));
  const god0 = await readGod();
  const ties = waitingOf(god0).length - new Set(waitingOf(god0).map((e) => e.joinedMs)).size;
  model = { waiting: waitingOf(god0).map((e) => e.name), serving: [], done: [], open: true };
  await verify('S12 start', { screens: false });
  for (let step = 1; step <= 30; step++) {
    await readerMatches(rd);
    const w = model.waiting.length;
    const up = rand() < 0.5;
    const i = up ? 1 + Math.floor(rand() * (w - 1)) : Math.floor(rand() * (w - 1));
    const n = model.waiting[i];
    if (up) {
      await R.up(rd, n);
      [model.waiting[i - 1], model.waiting[i]] = [model.waiting[i], model.waiting[i - 1]];
    } else {
      await R.down(rd, n);
      [model.waiting[i + 1], model.waiting[i]] = [model.waiting[i], model.waiting[i + 1]];
    }
    await verify(`S12 step ${step} move ${n} ${up ? 'up' : 'down'} from #${i + 1}`, { screens: false });
  }
  await cleanup();
  return `24 simultaneous joins (${ties} pairs share a millisecond), then 30 single-step moves each moved exactly one place`;
}

// ---------------------------------------------------------------- S11 reader clock skew (extra)
async function s11() {
  await resetDb();
  const OFFSET = 3 * 60 * 1000;
  const ctx = await newCtx(bigDesk);
  await ctx.addInitScript((off) => {
    try {
      localStorage.setItem('tarotqueue.readerGuideSeen', '1');
      localStorage.setItem('palmqueue.readerGuideSeen', '1');
    } catch {}
    const real = Date.now.bind(Date);
    Date.now = () => real() + off;
  }, OFFSET);
  const page = await ctx.newPage();
  attach(page, 'SkewedReader');
  await page.goto(`${APP}#/reader/${LINK_KEY}`);
  await page.getByLabel('PIN').fill(PIN);
  await page.getByRole('button', { name: 'Unlock' }).click();
  await page.getByText('Now reading').first().waitFor({ timeout: 20000 });
  const rd = { ctx, page };
  const { sg } = await startLine({ browserGuests: 0, sdkGuests: 3 });
  await readerMatches(rd);
  await R.add(rd, ['Walkin A'], 'end');
  M.join('Walkin A');
  await verify('S11 walk-in added at the end by a reader whose clock is 3 minutes fast', { screens: false });
  const late = await makeSdkGuest('late');
  await late.join('Latecomer');
  M.join('Latecomer');
  await verify('S11 later online guest must be behind the walk-in', { screens: false });
  // empty line variant: only the manual person is waiting, then a guest joins
  await cleanup();
  return 'reader clock +3 min: walk-in added at end, later online guest stays behind it';
}

// ---------------------------------------------------------------- S10 error summary
function s10() {
  const expected = (e) => {
    if (e.scenario === 'S5' && /ERR_INTERNET_DISCONNECTED|Failed to load resource|net::/.test(e.text)) return true;
    if (/S7|S8/.test(e.scenario) && /Reader write failed/.test(e.text)) return true;
    return false;
  };
  const unexpected = consoleErrors.filter((e) => !expected(e));
  const expectedList = consoleErrors.length - unexpected.length;
  const byKind = {};
  for (const e of unexpected) {
    const k = `${e.scenario} ${e.who} ${e.kind}: ${e.text.slice(0, 160)}`;
    byKind[k] = (byKind[k] ?? 0) + 1;
  }
  for (const [k, n] of Object.entries(byKind)) violation(`${n}x ${k}`);
  return `${consoleErrors.length} browser errors seen, ${expectedList} expected (offline / deliberately lost races), ${unexpected.length} unexpected, 0 error cards required`;
}

// ================================================================= main
async function ensureUp() {
  for (const [name, url] of [['app', APP], ['firestore', 'http://127.0.0.1:8080/'], ['auth', 'http://127.0.0.1:9099/']]) {
    try {
      await fetch(url);
    } catch {
      console.log(`The ${name} at ${url} is not running. Start it first (see the comment at the top of this file).`);
      process.exit(2);
    }
  }
}
await ensureUp();
browser = await chromium.launch();
const only = process.env.ONLY ? process.env.ONLY.split(',') : null;
const run = (id, title, fn) => (only && !only.includes(id) ? Promise.resolve() : scenario(id, title, fn));
try {
  await run('S1', 'burst of 40 simultaneous joins', s1);
  await run('S2', 'six guests race for the same name (3 rounds)', s2);
  await run('S3', 'double tap on Join', s3);
  await run('S4', `randomised churn (${CHURN_STEPS} steps)`, s4);
  await run('S5', 'guest offline for 20 s', s5);
  await run('S6', 'close and reopen, second tab, same account twice', s6);
  await run('S7', 'two reader devices press Next together', s7);
  await run('S8', 'races between reader and guests', s8);
  await run('S9', 'reader reload and lock/unlock in a busy line', s9);
  await run('S12', 'one-step moves inside a burst (equal join times)', s12);
  await run('S11', 'extra: reader clock 3 minutes fast', s11);
  await scenario('S10', 'no error cards or unexpected browser errors', s10);
} finally {
  await cleanup().catch(() => {});
  await browser.close().catch(() => {});
}
const failed = results.filter((r) => !r.ok);
console.log('\n================ SUMMARY');
for (const r of results) console.log(r.line);
console.log(
  `\n${results.length - failed.length}/${results.length} scenarios passed. Steps verified: ${counters.steps}. Invariant checks (I1-I4 each): ${counters.invariantChecks}. Screen checks (I5): ${counters.i5Checks}.`,
);
process.exit(failed.length ? 1 : 0);
