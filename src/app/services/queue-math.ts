import {
  DEFAULT_SETTINGS,
  Entry,
  EntryStatus,
  QueueSettings,
  Ticket,
  cleanName,
  isValidName,
  nameKeyOf,
} from '../models/queue.model';

/** Anything that sits in the line: ordered by join time, then by id so ties never flip. */
interface InLine {
  joinedAt: number;
}

function compareLine(a: InLine & { id: string }, b: InLine & { id: string }): number {
  if (a.joinedAt !== b.joinedAt) return a.joinedAt - b.joinedAt;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** The line, front first: join time, then ticket id as the tie-break. */
export function sortTickets(tickets: readonly Ticket[]): Ticket[] {
  return [...tickets].sort(compareLine);
}

/** Entries in line order. Uses the ticket id as tie-break, same as sortTickets. */
export function sortEntries(entries: readonly Entry[]): Entry[] {
  return [...entries].sort((a, b) =>
    compareLine({ id: a.ticketId, joinedAt: a.joinedAt }, { id: b.ticketId, joinedAt: b.joinedAt }),
  );
}

/** Entries being read, oldest call first. */
export function sortServing(entries: readonly Entry[]): Entry[] {
  return [...entries].sort(
    (a, b) =>
      (a.calledAt ?? 0) - (b.calledAt ?? 0) ||
      compareLine(
        { id: a.ticketId, joinedAt: a.joinedAt },
        { id: b.ticketId, joinedAt: b.joinedAt },
      ),
  );
}

/** 1-based place of a ticket in an already sorted line, or null if it is not in the list. */
export function positionOf(sorted: readonly Ticket[], ticketId: string): number | null {
  const index = sorted.findIndex((t) => t.id === ticketId);
  return index < 0 ? null : index + 1;
}

/** Rough wait for a number of people ahead. Never negative. */
export function estimateMinutes(peopleAhead: number, minutesPerReading: number): number {
  return Math.max(0, Math.round(peopleAhead)) * Math.max(0, minutesPerReading);
}

/** "20 min", "1 h 20 min", "2 h". */
export function formatMinutes(minutes: number): string {
  const total = Math.max(0, Math.round(minutes));
  if (total < 60) return `${total} min`;
  const h = Math.floor(total / 60);
  const m = total % 60;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

/** "1 person" or "3 people". */
export function peopleText(count: number): string {
  return count === 1 ? '1 person' : `${count} people`;
}

/** "7:42 pm" in the viewer's local time. */
export function formatClock(ms: number): string {
  const d = new Date(ms);
  const h = d.getHours();
  const m = d.getMinutes();
  const suffix = h >= 12 ? 'pm' : 'am';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, '0')} ${suffix}`;
}

/**
 * Turns a Firestore Timestamp (or anything with toMillis, or a plain number) into
 * milliseconds. Missing or odd values become "now" so a row is never dropped or sorted
 * to a strange place.
 */
export function millisOf(value: unknown, fallback: number = Date.now()): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value && typeof value === 'object' && 'toMillis' in value) {
    const fn = (value as { toMillis: unknown }).toMillis;
    if (typeof fn === 'function') {
      const ms: unknown = fn.call(value);
      if (typeof ms === 'number' && Number.isFinite(ms)) return ms;
    }
  }
  return fallback;
}

function optionalMillis(value: unknown): number | null {
  return value === null || value === undefined ? null : millisOf(value);
}

const STATUSES: readonly EntryStatus[] = ['waiting', 'serving', 'done'];

/** Reads an entries/{uid} document. Returns null if it is not a usable entry. */
export function parseEntry(uid: string, data: Record<string, unknown> | undefined): Entry | null {
  if (!data) return null;
  const status = data['status'];
  if (typeof status !== 'string' || !STATUSES.includes(status as EntryStatus)) return null;
  return {
    uid,
    name: typeof data['name'] === 'string' ? data['name'] : '',
    nameKey: typeof data['nameKey'] === 'string' ? data['nameKey'] : '',
    ticketId: typeof data['ticketId'] === 'string' ? data['ticketId'] : '',
    joinedAt: millisOf(data['joinedAt']),
    status: status as EntryStatus,
    calledAt: optionalMillis(data['calledAt']),
    doneAt: optionalMillis(data['doneAt']),
    manual: data['manual'] === true,
  };
}

/** Reads settings/queue. A missing document or odd values fall back to the defaults. */
export function parseSettings(data: Record<string, unknown> | undefined): QueueSettings {
  if (!data) return { ...DEFAULT_SETTINGS };
  const minutes = data['minutesPerReading'];
  return {
    open: data['open'] !== false,
    minutesPerReading:
      typeof minutes === 'number' && Number.isFinite(minutes) && minutes >= 1 && minutes <= 240
        ? Math.round(minutes)
        : DEFAULT_SETTINGS.minutesPerReading,
  };
}

/** True if the value is a whole number from 1 to 240 (what the rules accept). */
export function isValidMinutes(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 240;
}

/** Most names the reader can add in one go. */
export const MAX_ADD_AT_ONCE = 40;

export type AddWhere = 'front' | 'end';

export interface SkippedName {
  name: string;
  reason: 'duplicate' | 'invalid' | 'too many';
}

export interface AddPlan {
  /** Cleaned names to add, in the order typed. */
  names: string[];
  skipped: SkippedName[];
}

/**
 * Works out which typed names can be added. Blank lines are ignored quietly. Names that
 * are not usable, repeat an earlier line, or match someone already in line are skipped
 * and reported. Only the first MAX_ADD_AT_ONCE good names are kept.
 */
export function planAddNames(rawNames: readonly string[], takenKeys: ReadonlySet<string>): AddPlan {
  const names: string[] = [];
  const skipped: SkippedName[] = [];
  const seen = new Set<string>(takenKeys);
  for (const raw of rawNames) {
    const name = cleanName(raw);
    if (name === '') continue;
    if (!isValidName(name)) {
      skipped.push({ name, reason: 'invalid' });
      continue;
    }
    const key = nameKeyOf(name);
    if (seen.has(key)) {
      skipped.push({ name, reason: 'duplicate' });
      continue;
    }
    if (names.length >= MAX_ADD_AT_ONCE) {
      skipped.push({ name, reason: 'too many' });
      continue;
    }
    seen.add(key);
    names.push(name);
  }
  return { names, skipped };
}

/**
 * The join times for a batch of added names, in the order given.
 * End of line: just after the last person waiting. Front: well before the first person
 * waiting, leaving room so the new people stay in the order typed.
 */
export function addTimes(
  where: AddWhere,
  count: number,
  waitingTimes: readonly number[],
  now: number,
): number[] {
  // End of line: right after the last person waiting, never "now". The reader's own clock can be
  // minutes off the server clock that stamps everyone else, and a fast clock would let people who
  // join later jump ahead of walk-ins. The clock is only used when nobody is waiting.
  const base =
    where === 'end'
      ? waitingTimes.length > 0
        ? waitingTimes[waitingTimes.length - 1] + 1
        : now
      : (waitingTimes.length > 0 ? waitingTimes[0] : now) - count - 1000;
  return Array.from({ length: count }, (_, i) => base + i);
}

/** One person's new join time after a move. `index` is their place in the line before the move. */
export interface MoveUpdate {
  index: number;
  ms: number;
}

/**
 * New join times for moving the person at `index` one place up (towards the front) or
 * down. Returns null at either end of the line.
 *
 * The line is ordered by join time, then ticket id, and several people can share the same
 * millisecond (a busy moment). So swapping two times is only safe when both are strictly
 * between their outer neighbours. Otherwise a window of people around the pair is given fresh,
 * strictly increasing times (1 ms apart) between the people just outside the window, so the
 * mover moves exactly one place and nobody else changes place.
 */
export function moveTimes(
  waitingTimes: readonly number[],
  index: number,
  direction: 'up' | 'down',
): MoveUpdate[] | null {
  const len = waitingTimes.length;
  const other = direction === 'up' ? index - 1 : index + 1;
  if (index < 0 || index >= len || other < 0 || other >= len) return null;
  const lo = Math.min(index, other);
  const hi = lo + 1;
  const a = waitingTimes[lo];
  const b = waitingTimes[hi];
  const before = lo > 0 ? waitingTimes[lo - 1] : -Infinity;
  const after = hi < len - 1 ? waitingTimes[hi + 1] : Infinity;
  if (before < a && a < b && b < after) {
    return [
      { index, ms: waitingTimes[other] },
      { index: other, ms: waitingTimes[index] },
    ];
  }
  for (let grow = 0; ; grow++) {
    const first = Math.max(0, lo - grow);
    const last = Math.min(len - 1, hi + grow);
    const lower = first > 0 ? waitingTimes[first - 1] : null;
    const upper = last < len - 1 ? waitingTimes[last + 1] : null;
    const base = lower === null ? waitingTimes[first] : lower + 1;
    const count = last - first + 1;
    if (upper !== null && base + count - 1 >= upper) continue;
    const order: number[] = [];
    for (let k = first; k <= last; k++) order.push(k === lo ? hi : k === hi ? lo : k);
    return order
      .map((who, position) => ({ index: who, ms: base + position }))
      .filter((u) => u.ms !== waitingTimes[u.index] || u.index === index);
  }
}
