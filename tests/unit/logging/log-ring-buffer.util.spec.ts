/// <reference types="jest" />
/**
 * Logger UI ring buffer (`logs`): retention trim and full read.
 *
 * The retention pass used to LRANGE the whole list (10,000 entries, ~5 MB), filter it in the API
 * process and DEL + RPUSH it back, and the filtered log search read it in one reply too. On the
 * single shared cache connection, every other command waited behind that reply (0.4-0.8 s stalls,
 * up to the 5 s timeout). Retention now applies the same rules on the server one window at a time,
 * and the search reads the list in slices from the tail.
 */

import type { IListTrimOptions, IListTrimResult } from '@core/types';
import { readLogList, trimExpiredLogEntries } from '@infrastructure/logging/log-ring-buffer.util';

/** Redis LRANGE semantics (inclusive, negative indexes from the tail, clamped). */
function lrange(list: readonly string[], start: number, stop: number): string[] {
  const length = list.length;
  const from = Math.max(start < 0 ? length + start : start, 0);
  const to = Math.min(stop < 0 ? length + stop : stop, length - 1);
  return from > to ? [] : list.slice(from, to + 1);
}

const entry = (n: number): string => JSON.stringify({ id: `log-${n}`, message: `line ${n}` });

const RULES = {
  cutoffIso: '2026-11-25T12:00:00.000Z',
  markerCutoffIso: '2026-11-28T08:00:00.000Z',
  markers: ['heartbeat'],
};

describe('readLogList', () => {
  it('returns every entry in list order (oldest first, like LRANGE 0 -1), in slices', async () => {
    const list = Array.from({ length: 1234 }, (_, i) => entry(i));
    const calls: Array<[number, number]> = [];
    const reader = {
      lRange: (_key: string, start: number, stop: number): Promise<string[]> => {
        calls.push([start, stop]);
        return Promise.resolve(lrange(list, start, stop));
      },
    };

    const result = await readLogList(reader, 'logs', { chunk: 500 });

    expect(result).toEqual(list);
    expect(calls).toEqual([
      [-500, -1],
      [-1000, -501],
      [-1500, -1001],
    ]);
  });

  it('stops after one read when the list is shorter than a chunk, and handles an empty list', async () => {
    const lRange = jest.fn((_key: string, start: number, stop: number) =>
      Promise.resolve(lrange([entry(1), entry(2)], start, stop))
    );
    await expect(readLogList({ lRange }, 'logs', { chunk: 500 })).resolves.toEqual([
      entry(1),
      entry(2),
    ]);
    expect(lRange).toHaveBeenCalledTimes(1);

    await expect(
      readLogList({ lRange: () => Promise.resolve([]) }, 'logs', { chunk: 500 })
    ).resolves.toEqual([]);
  });

  it('reads an exact multiple of the chunk size and ends on the empty slice', async () => {
    const list = Array.from({ length: 1000 }, (_, i) => entry(i));
    const lRange = jest.fn((_key: string, start: number, stop: number) =>
      Promise.resolve(lrange(list, start, stop))
    );

    await expect(readLogList({ lRange }, 'logs', { chunk: 500 })).resolves.toEqual(list);
    expect(lRange).toHaveBeenCalledTimes(3);
  });

  it('neither loses nor duplicates entries when another replica pushes and trims mid-read', async () => {
    let list = Array.from({ length: 1200 }, (_, i) => entry(i));
    const original = [...list];
    let reads = 0;
    const reader = {
      lRange: (_key: string, start: number, stop: number): Promise<string[]> => {
        const slice = lrange(list, start, stop);
        reads += 1;
        if (reads === 1) {
          // Between the first and second slice: 50 new lines are pushed and the 10,000 cap
          // trims 30 of the oldest off the head.
          list = [...list.slice(30), ...Array.from({ length: 50 }, (_, i) => entry(5000 + i))];
        }
        return Promise.resolve(slice);
      },
    };

    const result = await readLogList(reader, 'logs', { chunk: 500 });

    expect(new Set(result).size).toBe(result.length);
    // Everything that existed when the read started is returned in order, except what the cap
    // evicted meanwhile.
    expect(result).toEqual(original.slice(30));
  });
});

describe('trimExpiredLogEntries', () => {
  function trimmer(results: IListTrimResult[]): {
    trimExpiredListEntries: jest.Mock<Promise<IListTrimResult>, [string, IListTrimOptions]>;
  } {
    return {
      trimExpiredListEntries: jest.fn((_key: string, _options: IListTrimOptions) =>
        Promise.resolve(results.shift() ?? { examined: 0, removed: 0, done: true })
      ),
    };
  }

  it('walks the list window by window, starting each window after the entries it kept', async () => {
    const cache = trimmer([
      { examined: 500, removed: 120, done: false },
      { examined: 500, removed: 500, done: false },
      { examined: 40, removed: 10, done: true },
    ]);

    await expect(trimExpiredLogEntries(cache, 'logs', RULES, { chunk: 500 })).resolves.toBe(630);

    const starts = cache.trimExpiredListEntries.mock.calls.map(([, options]) => options.start);
    expect(starts).toEqual([0, 380, 380]);
    expect(cache.trimExpiredListEntries).toHaveBeenCalledWith('logs', {
      ...RULES,
      start: 0,
      maxEntries: 500,
    });
  });

  it('makes one call when nothing is expired', async () => {
    const cache = trimmer([{ examined: 0, removed: 0, done: true }]);

    await expect(trimExpiredLogEntries(cache, 'logs', RULES)).resolves.toBe(0);
    expect(cache.trimExpiredListEntries).toHaveBeenCalledTimes(1);
  });

  it('is bounded by the ring buffer size even if the cache never reports done', async () => {
    const cache = {
      trimExpiredListEntries: jest.fn(() =>
        Promise.resolve({ examined: 500, removed: 0, done: false })
      ),
    };

    await trimExpiredLogEntries(cache, 'logs', RULES, { chunk: 500, maxEntries: 10_000 });
    expect(cache.trimExpiredListEntries).toHaveBeenCalledTimes(21);
  });

  it('propagates a failed call so the caller can report it', async () => {
    const cache = {
      trimExpiredListEntries: (): Promise<IListTrimResult> =>
        Promise.reject(new Error('script rejected')),
    };

    await expect(trimExpiredLogEntries(cache, 'logs', RULES)).rejects.toThrow('script rejected');
  });
});
