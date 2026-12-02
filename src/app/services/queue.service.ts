import { Injectable, computed, effect, inject, signal } from '@angular/core';
import {
  collection,
  doc,
  getDoc,
  onSnapshot,
  query,
  orderBy,
  serverTimestamp,
  writeBatch,
} from 'firebase/firestore';
import {
  DEFAULT_SETTINGS,
  ENTRIES,
  Entry,
  NAMES,
  QueueSettings,
  SETTINGS,
  SETTINGS_DOC,
  TICKETS,
  Ticket,
  cleanName,
  isValidName,
  nameKeyOf,
} from '../models/queue.model';
import { AuthService } from './auth.service';
import { FIRESTORE } from './firebase';
import {
  estimateMinutes,
  millisOf,
  parseEntry,
  parseSettings,
  positionOf,
  sortTickets,
} from './queue-math';
import { errorCode, withTimeout } from './with-timeout';

const LOAD_ERROR = 'Could not load the line. Check your internet connection and reload the page.';

/** The visitor's side: the line size, their own spot, and joining or leaving. */
@Injectable({ providedIn: 'root' })
export class QueueService {
  private readonly db = inject(FIRESTORE);
  private readonly auth = inject(AuthService);

  readonly settings = signal<QueueSettings>({ ...DEFAULT_SETTINGS });
  readonly entry = signal<Entry | null>(null);
  readonly tickets = signal<Ticket[]>([]);
  readonly error = signal<string | null>(null);
  /** True while a join or leave is being sent. */
  readonly busy = signal(false);

  readonly settingsLoaded = signal(false);
  private readonly entryLoaded = signal(false);
  private readonly ticketsLoaded = signal(false);

  readonly loaded = computed(
    () => this.settingsLoaded() && this.entryLoaded() && this.ticketsLoaded(),
  );

  /** The line, front first. Only holds people still waiting. */
  readonly line = computed(() => sortTickets(this.tickets()));
  readonly waitingCount = computed(() => this.line().length);

  /** My place (1 = next), or null if I am not waiting or my ticket has not shown up yet. */
  readonly position = computed(() => {
    const entry = this.entry();
    return entry?.status === 'waiting' ? positionOf(this.line(), entry.ticketId) : null;
  });
  readonly ahead = computed(() => {
    const p = this.position();
    return p === null ? null : p - 1;
  });
  /** Rough minutes until my turn, or for a newcomer, until they would be done waiting. */
  readonly estimate = computed(() => {
    const ahead = this.ahead();
    return ahead === null ? null : estimateMinutes(ahead, this.settings().minutesPerReading);
  });
  readonly estimateForNewcomer = computed(() =>
    estimateMinutes(this.waitingCount(), this.settings().minutesPerReading),
  );

  constructor() {
    effect((onCleanup) => {
      const uid = this.auth.uid();
      if (!uid) return;
      const fail = () => this.error.set(LOAD_ERROR);

      const stops = [
        onSnapshot(
          doc(this.db, SETTINGS, SETTINGS_DOC),
          (snap) => {
            this.settings.set(parseSettings(snap.exists() ? snap.data() : undefined));
            this.settingsLoaded.set(true);
          },
          fail,
        ),
        // Only show a spot once the server has confirmed it. The phone shows its own
        // changes instantly, before they are saved; if the page were closed in that moment
        // the guest would have seen a place number that was never actually saved.
        onSnapshot(
          doc(this.db, ENTRIES, uid),
          { includeMetadataChanges: true },
          (snap) => {
            if (snap.metadata.hasPendingWrites) return;
            const data = snap.exists() ? snap.data({ serverTimestamps: 'estimate' }) : undefined;
            this.entry.set(parseEntry(uid, data));
            this.entryLoaded.set(true);
          },
          fail,
        ),
        onSnapshot(
          query(collection(this.db, TICKETS), orderBy('joinedAt')),
          (snap) => {
            this.tickets.set(
              snap.docs.map((d) => ({
                id: d.id,
                joinedAt: millisOf(d.data({ serverTimestamps: 'estimate' })['joinedAt']),
              })),
            );
            this.ticketsLoaded.set(true);
          },
          fail,
        ),
      ];
      onCleanup(() => stops.forEach((stop) => stop()));
    });
  }

  /** Joins the line. Returns null on success, or a plain-English message. */
  async join(rawName: string): Promise<string | null> {
    const uid = this.auth.uid();
    if (!uid) return 'Could not connect. Check your internet connection and reload the page.';
    const current = this.entry();
    if (current && current.status !== 'done') return null;

    const name = cleanName(rawName);
    if (!isValidName(name)) return 'Please type your name (up to 40 letters, no slashes).';
    if (!this.settings().open) return 'Sorry, the line just closed.';

    const key = nameKeyOf(name);
    const ticketId = doc(collection(this.db, TICKETS)).id;
    this.busy.set(true);
    try {
      const batch = writeBatch(this.db);
      batch.set(doc(this.db, ENTRIES, uid), {
        name,
        nameKey: key,
        ticketId,
        joinedAt: serverTimestamp(),
        status: 'waiting',
      });
      batch.set(doc(this.db, TICKETS, ticketId), { joinedAt: serverTimestamp() });
      batch.set(doc(this.db, NAMES, key), { uid });
      await withTimeout(batch.commit());
      return null;
    } catch (e) {
      if (errorCode(e) === 'permission-denied') {
        // Another tab on this same phone may have just joined first. If this phone now
        // holds a spot, that is a success, not a "name taken" problem.
        try {
          const mine = await getDoc(doc(this.db, ENTRIES, uid));
          const status = mine.exists() ? mine.data()['status'] : null;
          if (status === 'waiting' || status === 'serving') return null;
        } catch {
          // Could not check; fall through to the usual message.
        }
        return this.settings().open
          ? `That name is taken. Add an initial, like "${name} K".`
          : 'Sorry, the line just closed.';
      }
      return 'Could not join. Check your connection and try again.';
    } finally {
      this.busy.set(false);
    }
  }

  /** Leaves the line (or clears a finished spot). Returns null on success, or a message. */
  async leave(): Promise<string | null> {
    const uid = this.auth.uid();
    const entry = this.entry();
    if (!uid || !entry) return null;
    this.busy.set(true);
    try {
      const batch = writeBatch(this.db);
      if (entry.status === 'waiting') batch.delete(doc(this.db, TICKETS, entry.ticketId));
      if (entry.status !== 'done') batch.delete(doc(this.db, NAMES, entry.nameKey));
      batch.delete(doc(this.db, ENTRIES, uid));
      await withTimeout(batch.commit());
      return null;
    } catch {
      return 'Could not leave the line. Check your connection and try again.';
    } finally {
      this.busy.set(false);
    }
  }
}
