/// <reference types="jest" />
/**
 * Fewer cache round trips (Temps N+1 detections, 2026-12-06):
 *  - a read that caps its L1 copy gets the value and its TTL in ONE pipelined round trip
 *    (GET + TTL), not a TTL call per key;
 *  - a multi-tag invalidation reads every tag set in one pipeline, not one SMEMBERS per tag;
 *  - invalidations made in the same tick are broadcast as one message per kind, not one PUBLISH
 *    per key or tag (one request published 51).
 */

jest.mock('@config/config.service', () => ({ ConfigService: class ConfigService {} }));
jest.mock('@config/cache.config', () => ({
  isCacheEnabled: (): boolean => true,
  getCacheProvider: (): string => 'dragonfly',
}));
jest.mock('@infrastructure/logging', () => ({ LoggingService: class LoggingService {} }));

import { CacheRepository } from '@infrastructure/cache/repositories/cache.repository';
import { CacheVersioningService } from '@infrastructure/cache/services/cache-versioning.service';
import { CacheKeyFactory } from '@infrastructure/cache/factories/cache-key.factory';
import { DragonflyCacheProvider } from '@infrastructure/cache/providers/dragonfly-cache.provider';
import type { DragonflyService } from '@cache/dragonfly/dragonfly.service';
import { CacheService } from '@infrastructure/cache/cache.service';
import { parseInvalidationMessage } from '@infrastructure/cache/utils/cache-invalidation-broadcast.util';
import { PREFIX, TestCacheClient, createFakeCacheServer } from './support/fake-cache-server';

function createStack() {
  const server = createFakeCacheServer();
  const logger = { log: jest.fn() };
  const client = new TestCacheClient(PREFIX, server.client, logger);
  const provider = new DragonflyCacheProvider(
    client as unknown as DragonflyService,
    { isDevelopment: (): boolean => false } as never,
    logger as never
  );
  const keyFactory = new CacheKeyFactory();
  const repository = new CacheRepository(
    { getBasicProvider: () => provider, getProvider: () => provider } as never,
    {} as never,
    {} as never,
    new CacheVersioningService(keyFactory),
    keyFactory,
    logger as never
  );
  const multi = jest.spyOn(provider, 'multi');
  const ttl = jest.spyOn(provider, 'ttl');
  const sMembers = jest.spyOn(provider, 'sMembers');
  return { repository, provider, multi, ttl, sMembers };
}

describe('CacheRepository.getWithTTL', () => {
  it('reads the value and its TTL in one pipelined round trip', async () => {
    const { repository, multi, ttl } = createStack();
    await repository.set('profile:1', { name: 'A' }, { ttl: 300 });
    multi.mockClear();

    const result = await repository.getWithTTL<{ name: string }>('profile:1');

    expect(result.value).toEqual({ name: 'A' });
    expect(result.ttl).toBeGreaterThan(0);
    expect(result.ttl).toBeLessThanOrEqual(300);
    expect(multi).toHaveBeenCalledTimes(1);
    expect(ttl).not.toHaveBeenCalled();
  });

  it('answers a miss as null with a negative TTL', async () => {
    const { repository } = createStack();

    await expect(repository.getWithTTL('missing')).resolves.toEqual({ value: null, ttl: -2 });
  });

  it('falls back to two calls when the pipeline fails', async () => {
    const { repository, multi, ttl } = createStack();
    await repository.set('profile:2', 'plain', { ttl: 300 });
    multi.mockRejectedValueOnce(new Error('pipeline down'));

    const result = await repository.getWithTTL('profile:2');

    expect(result.value).toBe('plain');
    expect(ttl).toHaveBeenCalledTimes(1);
  });
});

describe('CacheRepository.invalidateByTags', () => {
  it('reads every tag set in one pipeline and still deletes each tag’s entries', async () => {
    const { repository, multi, sMembers } = createStack();
    await repository.set('a', 1, { ttl: 300, tags: ['t1'] });
    await repository.set('b', 2, { ttl: 300, tags: ['t2'] });
    await repository.set('c', 3, { ttl: 300, tags: ['t3'] });
    multi.mockClear();

    const deleted = await repository.invalidateByTags(['t1', 't2', 't3']);

    expect(deleted).toBe(3);
    const smembersCalls = multi.mock.calls.filter(([commands]) =>
      commands.every(command => command.command === 'smembers')
    );
    expect(smembersCalls).toHaveLength(1);
    expect(smembersCalls[0]?.[0]).toHaveLength(3);
    expect(sMembers).not.toHaveBeenCalled();
    await expect(repository.get('a')).resolves.toBeNull();
    await expect(repository.get('c')).resolves.toBeNull();
  });
});

describe('CacheService invalidation broadcasts', () => {
  function serviceWithPublish() {
    const published: string[] = [];
    const service = Object.create(CacheService.prototype) as CacheService;
    Object.assign(service, {
      enableL1: true,
      cacheProcessId: 'proc-a',
      l1CacheService: { delete: jest.fn(), clear: jest.fn() },
      loggingService: { log: jest.fn() },
      pendingInvalidation: null,
      publish: jest.fn((_channel: string, message: string) => {
        published.push(message);
        return Promise.resolve(1);
      }),
    });
    const broadcast = (
      service as unknown as {
        broadcastCacheInvalidation: (
          scope: 'key' | 'keys' | 'pattern' | 'tag' | 'clear',
          value?: string | string[]
        ) => Promise<void>;
      }
    ).broadcastCacheInvalidation.bind(service);
    return { broadcast, published };
  }

  it('sends one tag message for every tag invalidated in the same tick', async () => {
    const { broadcast, published } = serviceWithPublish();

    await Promise.all(Array.from({ length: 51 }, (_, i) => broadcast('tag', `tag-${i}`)));

    expect(published).toHaveLength(1);
    const message = parseInvalidationMessage(published[0] ?? '');
    expect(message?.scope).toBe('tag');
    expect(message?.value).toHaveLength(51);
  });

  it('sends keys and tags as one message each, and a single clear when one is queued', async () => {
    const mixed = serviceWithPublish();
    await Promise.all([
      mixed.broadcast('key', 'k1'),
      mixed.broadcast('keys', ['k2', 'k3']),
      mixed.broadcast('tag', 'only-tag'),
    ]);
    expect(mixed.published.map(raw => parseInvalidationMessage(raw))).toEqual([
      expect.objectContaining({ scope: 'keys', value: ['k1', 'k2', 'k3'] }),
      expect.objectContaining({ scope: 'tag', value: 'only-tag' }),
    ]);

    const withClear = serviceWithPublish();
    await Promise.all([
      withClear.broadcast('key', 'k1'),
      withClear.broadcast('pattern', 'user:*'),
      withClear.broadcast('tag', 't'),
    ]);
    expect(withClear.published.map(raw => parseInvalidationMessage(raw)?.scope)).toEqual(['clear']);
  });

  it('starts a new message for invalidations in a later tick', async () => {
    const { broadcast, published } = serviceWithPublish();

    await broadcast('tag', 'first');
    await broadcast('tag', 'second');

    expect(published).toHaveLength(2);
  });

  it('a receiver notifies every tag of a coalesced message and clears its L1', () => {
    const notified: Array<string | null> = [];
    const clear = jest.fn();
    const receiver = Object.create(CacheService.prototype) as CacheService;
    Object.assign(receiver, {
      cacheProcessId: 'proc-b',
      l1CacheService: { delete: jest.fn(), clear },
      seenInvalidationIds: { add: () => true },
      tagInvalidationListeners: new Set([(tag: string | null) => notified.push(tag)]),
      loggingService: { log: jest.fn() },
    });
    const handle = (
      receiver as unknown as { handleCacheInvalidationMessage: (raw: string) => void }
    ).handleCacheInvalidationMessage.bind(receiver);

    handle(JSON.stringify({ id: 'm1', origin: 'proc-a', scope: 'tag', value: ['t1', 't2'] }));

    expect(notified).toEqual(['t1', 't2']);
    expect(clear).toHaveBeenCalledTimes(1);
  });
});
