import { Entry, Ticket } from '../models/queue.model';
import {
  MAX_ADD_AT_ONCE,
  addTimes,
  estimateMinutes,
  formatClock,
  formatMinutes,
  isValidMinutes,
  millisOf,
  moveTimes,
  parseEntry,
  parseSettings,
  peopleText,
  planAddNames,
  positionOf,
  sortEntries,
  sortTickets,
} from './queue-math';

const t = (id: string, joinedAt: number): Ticket => ({ id, joinedAt });
const e = (ticketId: string, joinedAt: number): Entry => ({
  uid: 'u' + ticketId,
  name: ticketId,
  nameKey: ticketId,
  ticketId,
  joinedAt,
  status: 'waiting',
  calledAt: null,
  doneAt: null,
});

describe('line order', () => {
  it('sorts by join time then ticket id', () => {
    const sorted = sortTickets([t('b', 5), t('z', 1), t('a', 5)]);
    expect(sorted.map((x) => x.id)).toEqual(['z', 'a', 'b']);
  });

  it('does not change the input array', () => {
    const input = [t('b', 2), t('a', 1)];
    sortTickets(input);
    expect(input[0].id).toBe('b');
  });

  it('sorts entries the same way as tickets', () => {
    expect(sortEntries([e('b', 5), e('a', 5), e('c', 1)]).map((x) => x.ticketId)).toEqual([
      'c',
      'a',
      'b',
    ]);
  });
});

describe('positionOf', () => {
  const line = sortTickets([t('a', 1), t('b', 2), t('c', 3)]);
  it('is 1-based', () => {
    expect(positionOf(line, 'a')).toBe(1);
    expect(positionOf(line, 'c')).toBe(3);
  });
  it('is null when the ticket is not listed yet', () => {
    expect(positionOf(line, 'nope')).toBeNull();
    expect(positionOf([], 'a')).toBeNull();
  });
});

describe('estimates and text', () => {
  it('multiplies people ahead by minutes', () => {
    expect(estimateMinutes(2, 10)).toBe(20);
    expect(estimateMinutes(0, 10)).toBe(0);
    expect(estimateMinutes(-3, 10)).toBe(0);
  });
  it('formats minutes', () => {
    expect(formatMinutes(20)).toBe('20 min');
    expect(formatMinutes(60)).toBe('1 h');
    expect(formatMinutes(80)).toBe('1 h 20 min');
  });
  it('says person or people', () => {
    expect(peopleText(1)).toBe('1 person');
    expect(peopleText(0)).toBe('0 people');
    expect(peopleText(4)).toBe('4 people');
  });
  it('formats clock times', () => {
    expect(formatClock(new Date(2026, 0, 1, 19, 42).getTime())).toBe('7:42 pm');
    expect(formatClock(new Date(2026, 0, 1, 0, 5).getTime())).toBe('12:05 am');
    expect(formatClock(new Date(2026, 0, 1, 12, 0).getTime())).toBe('12:00 pm');
  });
  it('checks minutes per reading', () => {
    expect(isValidMinutes(1)).toBe(true);
    expect(isValidMinutes(240)).toBe(true);
    expect(isValidMinutes(0)).toBe(false);
    expect(isValidMinutes(241)).toBe(false);
    expect(isValidMinutes(2.5)).toBe(false);
    expect(isValidMinutes('5')).toBe(false);
  });
});

describe('reading database values', () => {
  it('reads timestamps and falls back to the given time', () => {
    expect(millisOf({ toMillis: () => 123 })).toBe(123);
    expect(millisOf(55)).toBe(55);
    expect(millisOf(null, 9)).toBe(9);
    expect(millisOf({}, 9)).toBe(9);
  });
  it('parses an entry', () => {
    const entry = parseEntry('u1', {
      name: 'Sam',
      nameKey: 'sam',
      ticketId: 'abcdefghij',
      joinedAt: { toMillis: () => 100 },
      status: 'serving',
      calledAt: { toMillis: () => 200 },
    });
    expect(entry).toEqual({
      uid: 'u1',
      name: 'Sam',
      nameKey: 'sam',
      ticketId: 'abcdefghij',
      joinedAt: 100,
      status: 'serving',
      calledAt: 200,
      doneAt: null,
      manual: false,
    });
  });
  it('rejects entries with no valid status', () => {
    expect(parseEntry('u1', undefined)).toBeNull();
    expect(parseEntry('u1', { status: 'weird' })).toBeNull();
  });
  it('parses settings with defaults', () => {
    expect(parseSettings(undefined)).toEqual({ open: true, minutesPerReading: 10 });
    expect(parseSettings({ open: false, minutesPerReading: 15 })).toEqual({
      open: false,
      minutesPerReading: 15,
    });
    expect(parseSettings({ open: true, minutesPerReading: 9999 }).minutesPerReading).toBe(10);
  });
});

describe('planAddNames', () => {
  it('cleans names, skips blanks, repeats, invalid and already-in-line names', () => {
    const plan = planAddNames(
      ['  Sam   Lee ', '', 'sam lee', 'Ann', 'a/b', 'Taken'],
      new Set(['ann', 'taken']),
    );
    expect(plan.names).toEqual(['Sam Lee']);
    expect(plan.skipped).toEqual([
      { name: 'sam lee', reason: 'duplicate' },
      { name: 'Ann', reason: 'duplicate' },
      { name: 'a/b', reason: 'invalid' },
      { name: 'Taken', reason: 'duplicate' },
    ]);
  });

  it('keeps only the first 40 good names', () => {
    const raw = Array.from({ length: 45 }, (_, i) => `Person ${i}`);
    const plan = planAddNames(raw, new Set());
    expect(plan.names.length).toBe(MAX_ADD_AT_ONCE);
    expect(plan.skipped.length).toBe(5);
    expect(plan.skipped[0].reason).toBe('too many');
  });
});

describe('addTimes', () => {
  it('puts names after the last waiting person, in order', () => {
    expect(addTimes('end', 3, [100, 200], 50)).toEqual([201, 202, 203]);
  });
  it('ignores the clock at the end when people are waiting (the clock may be wrong)', () => {
    expect(addTimes('end', 2, [100], 5000)).toEqual([101, 102]);
  });
  it('puts names before the first waiting person, in order', () => {
    const times = addTimes('front', 2, [10000, 20000], 99999);
    expect(times).toEqual([10000 - 2 - 1000, 10000 - 2 - 1000 + 1]);
    expect(times[1]).toBeLessThan(10000);
  });
  it('works on an empty line', () => {
    expect(addTimes('front', 1, [], 5000)).toEqual([5000 - 1 - 1000]);
    expect(addTimes('end', 1, [], 5000)).toEqual([5000]);
  });
});

describe('moveTimes', () => {
  const times = [100, 200, 300];
  /** Applies a plan and returns the names in the order the app would show them. */
  function apply(ts: number[], plan: { index: number; ms: number }[] | null): number[] {
    const next = ts.map((t, i) => ({ i, t }));
    for (const u of plan ?? []) next[u.index].t = u.ms;
    // ties are broken by the original place, standing in for the ticket id
    return next.sort((x, y) => x.t - y.t || x.i - y.i).map((x) => x.i);
  }
  it('swaps times with the neighbour', () => {
    expect(moveTimes(times, 1, 'up')).toEqual([
      { index: 1, ms: 100 },
      { index: 0, ms: 200 },
    ]);
    expect(moveTimes(times, 1, 'down')).toEqual([
      { index: 1, ms: 300 },
      { index: 2, ms: 200 },
    ]);
  });
  it('does nothing at the ends', () => {
    expect(moveTimes(times, 0, 'up')).toBeNull();
    expect(moveTimes(times, 2, 'down')).toBeNull();
  });
  it('moves exactly one place even when many people share the same time', () => {
    const cases = [
      [100, 100], [100, 100, 100], [100, 100, 100, 100], [100, 101, 101], [100, 100, 101],
      [100, 101, 102, 102, 103], [5, 5, 6, 6, 7, 7], [100, 101, 102],
    ];
    for (const ts of cases) {
      for (let i = 0; i < ts.length; i++) {
        for (const dir of ['up', 'down'] as const) {
          const plan = moveTimes(ts, i, dir);
          const j = dir === 'up' ? i - 1 : i + 1;
          if (j < 0 || j >= ts.length) {
            expect(plan).toBeNull();
            continue;
          }
          // the expected order starts as 0..n-1, then i and j swap
          const expected = ts.map((_, k) => k);
          [expected[i], expected[j]] = [expected[j], expected[i]];
          expect(apply(ts, plan)).toEqual(expected);
        }
      }
    }
  });
});
