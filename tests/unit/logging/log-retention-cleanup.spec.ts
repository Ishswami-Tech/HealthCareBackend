/// <reference types="jest" />
/**
 * LoggingService log retention no longer reads and rewrites the whole `logs` list.
 *
 * It used to LRANGE all 10,000 entries (~5 MB) every 5 minutes per replica and DEL + RPUSH them
 * back, which blocked every other command on the shared cache connection. It now asks the cache
 * to apply the same rules on the server: 72 h for every entry, 4 h for health-check entries.
 */

import { LoggingService } from '@infrastructure/logging/logging.service';

interface CleanupInternals {
  cacheService: Record<string, jest.Mock>;
  generalLogRetentionMs: number;
  healthLogRetentionMs: number;
  logRetentionCleanupIntervalMs: number;
  lastLogRetentionCleanupAt: number;
  logRetentionCleanupPromise: Promise<void> | null;
  serviceStartTime: number;
  STARTUP_GRACE_PERIOD: number;
  cleanupExpiredLogCache(force?: boolean): Promise<void>;
}

const HOUR_MS = 60 * 60 * 1000;

function createService(trim: jest.Mock): CleanupInternals {
  const service = Object.create(LoggingService.prototype) as unknown as CleanupInternals;
  service.cacheService = {
    trimExpiredListEntries: trim,
    lRange: jest.fn().mockResolvedValue([]),
    del: jest.fn().mockResolvedValue(0),
    rPush: jest.fn().mockResolvedValue(0),
    lTrim: jest.fn().mockResolvedValue('OK'),
  };
  service.generalLogRetentionMs = 72 * HOUR_MS;
  service.healthLogRetentionMs = 4 * HOUR_MS;
  service.logRetentionCleanupIntervalMs = 5 * 60 * 1000;
  service.lastLogRetentionCleanupAt = 0;
  service.logRetentionCleanupPromise = null;
  service.serviceStartTime = Date.now() - 10 * 60 * 1000;
  service.STARTUP_GRACE_PERIOD = 60_000;
  return service;
}

describe('LoggingService.cleanupExpiredLogCache', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('applies the 72 h and 4 h (health-check) rules on the server, without reading or rewriting the list', async () => {
    const now = new Date('2026-11-28T12:00:00.000Z').getTime();
    jest.spyOn(Date, 'now').mockReturnValue(now);
    const trim = jest.fn().mockResolvedValue({ examined: 12, removed: 3, done: true });
    const service = createService(trim);

    await service.cleanupExpiredLogCache(true);

    expect(trim).toHaveBeenCalledTimes(1);
    expect(trim).toHaveBeenCalledWith('logs', {
      cutoffIso: '2026-11-25T12:00:00.000Z',
      markerCutoffIso: '2026-11-28T08:00:00.000Z',
      markers: expect.arrayContaining(['health check', 'get /health', 'heartbeat', 'healthcheck']),
      start: 0,
      maxEntries: 500,
    });
    expect(service.cacheService['lRange']).not.toHaveBeenCalled();
    expect(service.cacheService['del']).not.toHaveBeenCalled();
    expect(service.cacheService['rPush']).not.toHaveBeenCalled();
    expect(service.lastLogRetentionCleanupAt).toBe(now);
  });

  it('runs at most once per interval', async () => {
    const trim = jest.fn().mockResolvedValue({ examined: 0, removed: 0, done: true });
    const service = createService(trim);
    service.lastLogRetentionCleanupAt = Date.now();

    await service.cleanupExpiredLogCache();

    expect(trim).not.toHaveBeenCalled();
  });

  it('reports a failed trim once and waits for the next interval instead of retrying on every flush', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const trim = jest.fn().mockRejectedValue(new Error('script rejected'));
    const service = createService(trim);

    await service.cleanupExpiredLogCache();
    await service.cleanupExpiredLogCache();

    expect(trim).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      '[LoggingService] Failed to clean up expired logs: script rejected'
    );
  });
});
