/// <reference types="jest" />
/**
 * JwtAuthGuard clears the failed-attempt counter and lockout of the client after a successful
 * authentication. It ran two DELs on every authenticated request, and each `del()` also broadcasts
 * an L1 invalidation to every other process, although there is almost never anything to clear.
 * The keys are now checked first and only existing ones are deleted.
 */

import { JwtAuthGuard } from '@core/guards/jwt-auth.guard';

interface ResetInternals {
  cacheService: { exists: jest.Mock; del: jest.Mock };
  resetFailedAttempts(identifier: string): Promise<void>;
}

function createGuard(existing: readonly string[]): ResetInternals {
  const guard = Object.create(JwtAuthGuard.prototype) as unknown as ResetInternals;
  guard.cacheService = {
    exists: jest.fn((key: string) => Promise.resolve(existing.includes(key))),
    del: jest.fn(() => Promise.resolve(1)),
  };
  return guard;
}

describe('JwtAuthGuard.resetFailedAttempts', () => {
  it('deletes nothing (and broadcasts nothing) when there are no counters', async () => {
    const guard = createGuard([]);

    await guard.resetFailedAttempts('203.0.113.7');

    expect(guard.cacheService.exists).toHaveBeenCalledWith('auth:attempts:203.0.113.7');
    expect(guard.cacheService.exists).toHaveBeenCalledWith('auth:lockout:203.0.113.7');
    expect(guard.cacheService.del).not.toHaveBeenCalled();
  });

  it('deletes only the counter that exists', async () => {
    const guard = createGuard(['auth:attempts:203.0.113.7']);

    await guard.resetFailedAttempts('203.0.113.7');

    expect(guard.cacheService.del).toHaveBeenCalledTimes(1);
    expect(guard.cacheService.del).toHaveBeenCalledWith('auth:attempts:203.0.113.7');
  });

  it('deletes both the counter and the lockout when both exist, as before', async () => {
    const guard = createGuard(['auth:attempts:203.0.113.7', 'auth:lockout:203.0.113.7']);

    await guard.resetFailedAttempts('203.0.113.7');

    expect(guard.cacheService.del).toHaveBeenCalledTimes(2);
    expect(guard.cacheService.del).toHaveBeenCalledWith('auth:attempts:203.0.113.7');
    expect(guard.cacheService.del).toHaveBeenCalledWith('auth:lockout:203.0.113.7');
  });
});
