import { describe, expect, it } from '@jest/globals';
import {
  mapWithConcurrency,
  OperationTimeoutError,
  withTimeout,
} from '../../../src/libs/utils/async-bounds.util';

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('withTimeout', () => {
  it('settles with the operation when it answers in time', async () => {
    await expect(withTimeout(Promise.resolve('ok'), 1000, 'op')).resolves.toBe('ok');
  });

  it('rejects with OperationTimeoutError when the operation is too slow', async () => {
    const slow = deferred<string>();

    await expect(withTimeout(slow.promise, 10, 'Cashfree order check')).rejects.toBeInstanceOf(
      OperationTimeoutError
    );
    slow.resolve('late');
  });

  it('passes the operation rejection through', async () => {
    await expect(withTimeout(Promise.reject(new Error('boom')), 1000)).rejects.toThrow('boom');
  });
});

describe('mapWithConcurrency', () => {
  it('keeps the input order and never runs more than the cap at once', async () => {
    let inFlight = 0;
    let peak = 0;
    const results = await mapWithConcurrency([30, 5, 20, 1, 10], 2, async (delay, index) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise(resolve => setTimeout(resolve, delay));
      inFlight -= 1;
      return index;
    });

    expect(peak).toBeLessThanOrEqual(2);
    expect(results).toEqual([0, 1, 2, 3, 4].map(value => ({ value })));
  });

  it('holds a failed item as { error } without stopping the others', async () => {
    const results = await mapWithConcurrency([1, 2, 3], 3, async item => {
      if (item === 2) {
        throw new Error('row 2 failed');
      }
      return item * 10;
    });

    expect(results[0]).toEqual({ value: 10 });
    expect(results[1]).toMatchObject({ error: expect.any(Error) });
    expect((results[1] as { error: Error }).error.message).toBe('row 2 failed');
    expect(results[2]).toEqual({ value: 30 });
  });

  it('returns an empty list for no items', async () => {
    await expect(mapWithConcurrency([], 5, async () => 1)).resolves.toEqual([]);
  });
});
