import { Injectable, computed, effect, inject, signal } from '@angular/core';
import {
  collection,
  deleteDoc,
  doc,
  onSnapshot,
  serverTimestamp,
  setDoc,
  Timestamp,
  writeBatch,
  WriteBatch,
  Firestore,
} from 'firebase/firestore';
import {
  DEFAULT_SETTINGS,
  ENTRIES,
  Entry,
  NAMES,
  QueueSettings,
  READER_SESSIONS,
  SETTINGS,
  SETTINGS_DOC,
  TICKETS,
  nameKeyOf,
} from '../models/queue.model';
import { AuthService } from './auth.service';
import { FIRESTORE } from './firebase';
import {
  AddWhere,
  SkippedName,
  addTimes,
  isValidMinutes,
  moveTimes,
  parseEntry,
  parseSettings,
  planAddNames,
  sortEntries,
  sortServing,
} from './queue-math';
import { errorCode, withTimeout } from './with-timeout';

const LOAD_ERROR = 'Could not load the line. Check your internet connection and reload the page.';

/**
 * "Not allowed" while reading the line just means this device was locked (or the
 * session was removed); the session watcher above handles that. Anything else is a
 * real loading problem.
 */
function loadFailed(target: { error: { set(v: string | null): void } }) {
  return (e: unknown) => {
    if (errorCode(e) !== 'permission-denied') target.error.set(LOAD_ERROR);
  };
}

/** Queue the writes for finishing a reading (serving -> done). */
function addFinish(batch: WriteBatch, db: Firestore, entry: Entry): void {
  batch.update(doc(db, ENTRIES, entry.uid), { status: 'done', doneAt: serverTimestamp() });
  batch.delete(doc(db, NAMES, entry.nameKey));
}

/** Queue the writes for calling someone in (waiting -> serving). */
function addCall(batch: WriteBatch, db: Firestore, entry: Entry): void {
  batch.delete(doc(db, TICKETS, entry.ticketId));
  batch.update(doc(db, ENTRIES, entry.uid), { status: 'serving', calledAt: serverTimestamp() });
}

/** What happened when the reader added names by hand. */
export interface AddNamesResult {
  /** False if the write failed (nothing was added). */
  ok: boolean;
  added: number;
  skipped: SkippedName[];
}

/** The palm reader's side: unlock this device, see everyone, move the line along. */
@Injectable({ providedIn: 'root' })
export class ReaderService {
  private readonly db = inject(FIRESTORE);
  private readonly auth = inject(AuthService);

  /** True once we know whether this device is unlocked. */
  readonly sessionChecked = signal(false);
  readonly isReader = signal(false);
  readonly error = signal<string | null>(null);
  readonly entries = signal<Entry[]>([]);
  readonly entriesLoaded = signal(false);
  readonly settings = signal<QueueSettings>({ ...DEFAULT_SETTINGS });
  readonly settingsLoaded = signal(false);
  /** True while any write is in flight. Buttons use it to stop double taps. */
  readonly busy = signal(false);

  readonly waiting = computed(() =>
    sortEntries(this.entries().filter((e) => e.status === 'waiting')),
  );
  readonly serving = computed(() =>
    sortServing(this.entries().filter((e) => e.status === 'serving')),
  );
  readonly doneCount = computed(() => this.entries().filter((e) => e.status === 'done').length);

  constructor() {
    // Is this device unlocked? Watch my own reader session document.
    effect((onCleanup) => {
      const uid = this.auth.uid();
      if (!uid) return;
      // Only trust what the server has confirmed. While a PIN is being checked, the
      // phone briefly shows the session as saved; a wrong PIN must never count as unlocked.
      const stop = onSnapshot(
        doc(this.db, READER_SESSIONS, uid),
        { includeMetadataChanges: true },
        (snap) => {
          if (snap.metadata.hasPendingWrites) return;
          this.isReader.set(snap.exists());
          this.sessionChecked.set(true);
        },
        () => this.error.set(LOAD_ERROR),
      );
      onCleanup(stop);
    });

    // Only once unlocked: watch every entry and the settings.
    effect((onCleanup) => {
      if (!this.isReader()) {
        this.entries.set([]);
        this.entriesLoaded.set(false);
        this.settingsLoaded.set(false);
        return;
      }
      const stops = [
        onSnapshot(
          collection(this.db, ENTRIES),
          (snap) => {
            const list: Entry[] = [];
            for (const d of snap.docs) {
              const entry = parseEntry(d.id, d.data({ serverTimestamps: 'estimate' }));
              if (entry) list.push(entry);
            }
            this.entries.set(list);
            this.entriesLoaded.set(true);
          },
          loadFailed(this),
        ),
        onSnapshot(
          doc(this.db, SETTINGS, SETTINGS_DOC),
          (snap) => {
            this.settings.set(parseSettings(snap.exists() ? snap.data() : undefined));
            this.settingsLoaded.set(true);
          },
          loadFailed(this),
        ),
      ];
      onCleanup(() => stops.forEach((stop) => stop()));
    });
  }

  /** Unlocks this device. Returns null on success, or a plain-English message. */
  async unlock(linkKey: string, pin: string): Promise<string | null> {
    const uid = this.auth.uid();
    if (!uid) return 'Could not connect. Check your internet connection and reload the page.';
    this.busy.set(true);
    try {
      await withTimeout(
        setDoc(doc(this.db, READER_SESSIONS, uid), {
          linkKey,
          pin,
          createdAt: serverTimestamp(),
        }),
      );
      return null;
    } catch (e) {
      return errorCode(e) === 'permission-denied'
        ? 'That PIN or link is not right.'
        : 'Could not check the PIN. Check your connection and try again.';
    } finally {
      this.busy.set(false);
    }
  }

  /** Forgets this device. Returns true on success. */
  lock(): Promise<boolean> {
    const uid = this.auth.uid();
    if (!uid) return Promise.resolve(false);
    return this.run(() => deleteDoc(doc(this.db, READER_SESSIONS, uid)));
  }

  /** Finishes everyone being read and calls the first person waiting. */
  next(): Promise<boolean> {
    const serving = this.serving();
    const first = this.waiting()[0];
    return this.run(() => {
      const batch = writeBatch(this.db);
      serving.forEach((e) => addFinish(batch, this.db, e));
      if (first) addCall(batch, this.db, first);
      return batch.commit();
    });
  }

  /** Calls one specific waiting person (skips ahead). */
  call(entry: Entry): Promise<boolean> {
    return this.run(() => {
      const batch = writeBatch(this.db);
      addCall(batch, this.db, entry);
      return batch.commit();
    });
  }

  finish(entry: Entry): Promise<boolean> {
    return this.run(() => {
      const batch = writeBatch(this.db);
      addFinish(batch, this.db, entry);
      return batch.commit();
    });
  }

  /** Removes a person from the line entirely (for example a no-show). */
  remove(entry: Entry): Promise<boolean> {
    return this.run(() => {
      const batch = writeBatch(this.db);
      if (entry.status === 'waiting') batch.delete(doc(this.db, TICKETS, entry.ticketId));
      if (entry.status !== 'done') batch.delete(doc(this.db, NAMES, entry.nameKey));
      batch.delete(doc(this.db, ENTRIES, entry.uid));
      return batch.commit();
    });
  }

  /**
   * Adds people by hand (walk-ins, or a paper list). 'front' puts them ahead of everyone
   * waiting, 'end' behind. All written together, or not at all.
   */
  async addNames(rawNames: readonly string[], where: AddWhere): Promise<AddNamesResult> {
    const inLine = this.entries().filter((e) => e.status !== 'done');
    const plan = planAddNames(rawNames, new Set(inLine.map((e) => e.nameKey)));
    if (plan.names.length === 0) return { ok: true, added: 0, skipped: plan.skipped };

    const times = addTimes(
      where,
      plan.names.length,
      this.waiting().map((e) => e.joinedAt),
      Date.now(),
    );
    const ok = await this.run(() => {
      const batch = writeBatch(this.db);
      plan.names.forEach((name, i) => {
        // One random piece is shared by the entry id and the ticket id. The rules need that pairing.
        const suffix = doc(collection(this.db, ENTRIES)).id;
        const id = 'manual_' + suffix;
        const ticketId = 'mt_' + suffix;
        const nameKey = nameKeyOf(name);
        const time = Timestamp.fromMillis(times[i]);
        batch.set(doc(this.db, ENTRIES, id), {
          name,
          nameKey,
          ticketId,
          joinedAt: time,
          status: 'waiting',
          manual: true,
        });
        batch.set(doc(this.db, TICKETS, ticketId), { joinedAt: time });
        batch.set(doc(this.db, NAMES, nameKey), { uid: id });
      });
      return batch.commit();
    });
    return ok
      ? { ok: true, added: plan.names.length, skipped: plan.skipped }
      : { ok: false, added: 0, skipped: plan.skipped };
  }

  /** Moves a waiting person one place towards the front. */
  moveUp(entry: Entry): Promise<boolean> {
    return this.move(entry, 'up');
  }

  /** Moves a waiting person one place towards the back. */
  moveDown(entry: Entry): Promise<boolean> {
    return this.move(entry, 'down');
  }

  private move(entry: Entry, direction: 'up' | 'down'): Promise<boolean> {
    const line = this.waiting();
    const index = line.findIndex((e) => e.uid === entry.uid);
    const times = moveTimes(
      line.map((e) => e.joinedAt),
      index,
      direction,
    );
    if (!times) return Promise.resolve(false);
    return this.run(() => {
      const batch = writeBatch(this.db);
      const set = (e: Entry, ms: number) => {
        const time = Timestamp.fromMillis(ms);
        batch.update(doc(this.db, ENTRIES, e.uid), { joinedAt: time });
        batch.update(doc(this.db, TICKETS, e.ticketId), { joinedAt: time });
      };
      for (const u of times) set(line[u.index], u.ms);
      return batch.commit();
    });
  }

  saveSettings(settings: QueueSettings): Promise<boolean> {
    if (!isValidMinutes(settings.minutesPerReading)) return Promise.resolve(false);
    return this.run(() =>
      setDoc(doc(this.db, SETTINGS, SETTINGS_DOC), {
        open: settings.open,
        minutesPerReading: settings.minutesPerReading,
      }),
    );
  }

  /** Runs one write at a time. Returns false (and never throws) if it failed. */
  private async run(write: () => Promise<unknown>): Promise<boolean> {
    if (this.busy()) return false;
    this.busy.set(true);
    try {
      await withTimeout(write());
      return true;
    } catch (e) {
      // Shown to the reader as a plain message by the page; the details help when debugging.
      console.error('Reader write failed', e);
      return false;
    } finally {
      this.busy.set(false);
    }
  }
}
