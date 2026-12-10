/**
 * Cache Repository
 * @class CacheRepository
 * @description Repository pattern implementation for cache operations
 */

import { Injectable, Inject, forwardRef } from '@nestjs/common';
import type {
  ICacheRepository,
  ICacheProvider,
  IAdvancedCacheProvider,
  CacheOperationOptions,
} from '@core/types';
import { LogType, LogLevel } from '@core/types';
import type { LoggerLike } from '@core/types';
import { CacheStrategyManager } from '@infrastructure/cache/strategies/cache-strategy.manager';
import { CacheMiddlewareChain } from '@infrastructure/cache/middleware/cache-middleware.chain';
import { CacheVersioningService } from '@infrastructure/cache/services/cache-versioning.service';
import { CacheKeyFactory } from '@infrastructure/cache/factories/cache-key.factory';
import { CacheProviderFactory } from '@infrastructure/cache/providers/cache-provider.factory';
import {
  canDeleteKeysStrictly,
  canExtendExpiry,
  canWriteTagIndexes,
  isProtectedKey,
  type ITagIndexWriter,
} from '@infrastructure/cache/utils/protected-keys.util';
import { DELETE_BATCH_SIZE } from '@infrastructure/cache/utils/pattern-delete.util';
import {
  companionIndexTags,
  expandRegistrationTags,
} from '@infrastructure/cache/utils/tag-scope.util';

/** Slack added to an entry's TTL so its tag-index set outlives the entry. */
const TAG_SET_TTL_PADDING_SECONDS = 60;

/**
 * Cache repository implementation
 */
/** A raw cached string as the providers' get() returns it: parsed JSON, else the string itself. */
function parseCachedValue<T>(raw: string | null | undefined): T | null {
  if (raw === null || raw === undefined) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return raw as T;
  }
}

@Injectable()
export class CacheRepository implements ICacheRepository {
  private cacheProvider: ICacheProvider | undefined;

  constructor(
    @Inject(forwardRef(() => CacheProviderFactory))
    private readonly providerFactory: CacheProviderFactory,
    @Inject(CacheStrategyManager)
    private readonly strategyManager: CacheStrategyManager,
    @Inject(CacheMiddlewareChain)
    private readonly middlewareChain: CacheMiddlewareChain,
    @Inject(forwardRef(() => CacheVersioningService))
    private readonly versioningService: CacheVersioningService,
    @Inject(CacheKeyFactory)
    private readonly keyFactory: CacheKeyFactory,
    // String token (not LoggingService) to avoid circular-import issues in infra boot code
    @Inject('LOGGING_SERVICE')
    private readonly loggingService: LoggerLike
  ) {
    // Don't initialize provider in constructor - lazy load on first use
    // This prevents initialization errors when providers aren't ready yet
  }

  /**
   * Get or initialize cache provider (lazy loading)
   * This ensures provider is initialized when first needed, not during constructor
   */
  private getCacheProvider(): ICacheProvider {
    if (!this.cacheProvider || typeof this.cacheProvider.set !== 'function') {
      // Defensive check: ensure providerFactory is available
      if (!this.providerFactory || typeof this.providerFactory.getBasicProvider !== 'function') {
        throw new Error(
          'CacheProviderFactory is not initialized. Cannot get cache provider. This may indicate cache service initialization failure.'
        );
      }
      // Get provider from factory (provider-agnostic)
      const provider = this.providerFactory.getBasicProvider();
      if (!provider || typeof provider.set !== 'function') {
        throw new Error(
          'CacheProviderFactory.getBasicProvider() returned undefined or invalid provider. Cache may not be properly initialized.'
        );
      }
      this.cacheProvider = provider;
    }
    return this.cacheProvider;
  }

  /**
   * Tag indexes map logical cache tags to the versioned keys that were written with them.
   * This makes invalidateByTags() deterministic instead of relying on key naming conventions.
   */
  private getTagIndexKey(tag: string): string {
    return `cache:tag:${tag}`;
  }

  private getAdvancedCacheProvider(): IAdvancedCacheProvider {
    return this.getCacheProvider() as IAdvancedCacheProvider;
  }

  private async registerTags(
    versionedKey: string,
    tags: readonly string[] | undefined,
    ttl: number,
    clinicId?: string
  ): Promise<void> {
    if (!tags || tags.length === 0) {
      return;
    }

    const provider = this.getAdvancedCacheProvider();
    // Collection tags are also indexed per clinic so a clinic's write can invalidate only its
    // own lists (tag-scope.util.ts).
    const uniqueTags = expandRegistrationTags(tags.filter(Boolean), clinicId);
    const tagSetTtl = ttl + TAG_SET_TTL_PADDING_SECONDS;

    if (canWriteTagIndexes(provider)) {
      await this.registerTagsInOneRoundTrip(provider, uniqueTags, versionedKey, tagSetTtl);
      return;
    }

    await Promise.all(
      uniqueTags.map(async tag => {
        try {
          const tagKey = this.getTagIndexKey(tag);
          await provider.sAdd(tagKey, versionedKey);
          await this.extendTagSetExpiry(provider, tagKey, tagSetTtl);
        } catch (error) {
          // Cache tag bookkeeping must never fail the source operation, but a missing index
          // entry means the entry cannot be invalidated by tag, so say so.
          this.logBookkeepingFailure('Failed to register cache tag', tag, error);
        }
      })
    );
  }

  /** registerTags for a provider that writes every tag index in one pipelined round trip. */
  private async registerTagsInOneRoundTrip(
    provider: ITagIndexWriter,
    tags: readonly string[],
    versionedKey: string,
    tagSetTtl: number
  ): Promise<void> {
    const tagKeys = tags.map(tag => this.getTagIndexKey(tag));
    try {
      const failed = new Set(await provider.addToTagIndexes(tagKeys, versionedKey, tagSetTtl));
      tags.forEach((tag, index) => {
        const tagKey = tagKeys[index];
        if (tagKey !== undefined && failed.has(tagKey)) {
          this.logBookkeepingFailure('Failed to register cache tag', tag, 'tag index write failed');
        }
      });
    } catch (error) {
      tags.forEach(tag => this.logBookkeepingFailure('Failed to register cache tag', tag, error));
    }
  }

  /**
   * A tag set is shared by every entry registered under the tag, and those entries have
   * different TTLs. The set must live as long as its longest-lived member, so its expiry is only
   * ever raised: letting the last registration decide (the old `EXPIRE tagKey ttl+60`) let a
   * short-lived entry shrink the set and orphan the long-lived ones.
   */
  private async extendTagSetExpiry(
    provider: ICacheProvider,
    tagKey: string,
    seconds: number
  ): Promise<void> {
    if (canExtendExpiry(provider)) {
      await provider.extendExpiry(tagKey, seconds);
      return;
    }
    const current = await provider.ttl(tagKey);
    if (current === -1 || current < seconds) {
      await provider.expire(tagKey, seconds);
    }
  }

  private logBookkeepingFailure(message: string, tag: string, error: unknown): void {
    void this.loggingService.log(LogType.CACHE, LogLevel.WARN, message, 'CacheRepository', {
      tag,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  /**
   * Cache data with automatic fetch on miss
   */
  async cache<T>(
    key: string,
    fetchFn: () => Promise<T>,
    options: CacheOperationOptions = {}
  ): Promise<T> {
    // Version the key
    const versionedKey = this.versioningService.versionKey(key);

    // Execute middleware before
    const context = await this.middlewareChain.executeBefore({
      key: versionedKey,
      options,
    });

    try {
      // Execute cache strategy
      const result = await this.strategyManager.execute(context.key, fetchFn, context.options);

      // Execute middleware after
      const processedResult = await this.middlewareChain.executeAfter(context, result);
      await this.registerTags(
        context.key,
        context.options.tags,
        this.calculateTTL(context.options),
        context.options.tagScopeClinicId
      );
      return processedResult;
    } catch (error) {
      // Execute middleware on error
      const processedError = await this.middlewareChain.executeError(
        context,
        error instanceof Error ? error : new Error(String(error))
      );
      throw processedError;
    }
  }

  /**
   * Get cached value
   */
  async get<T>(key: string): Promise<T | null> {
    const versionedKey = this.versioningService.versionKey(key);
    const provider = this.getCacheProvider();
    return provider.get<T>(versionedKey);
  }

  /**
   * The value and its remaining TTL in ONE round trip (a pipelined GET + TTL), for the read path
   * that caps the L1 copy at the entry's remaining life. Reading them as two commands made every
   * L1 miss two round trips (Temps flagged the per-key TTL as an N+1 pattern, 2026-12-06).
   * Falls back to two calls when the provider has no pipeline or the pipeline fails.
   */
  async getWithTTL<T>(key: string): Promise<{ value: T | null; ttl: number }> {
    const versionedKey = this.versioningService.versionKey(key);
    const provider = this.getCacheProvider();
    const pipelined = provider as Partial<Pick<IAdvancedCacheProvider, 'multi'>>;
    if (typeof pipelined.multi === 'function') {
      const results = await pipelined
        .multi([
          { command: 'get', args: [versionedKey] },
          { command: 'ttl', args: [versionedKey] },
        ])
        .catch(() => null);
      const [getResult, ttlResult] = results ?? [];
      if (getResult && ttlResult && !getResult[0] && !ttlResult[0]) {
        return {
          value: parseCachedValue<T>(getResult[1] as string | null),
          ttl: typeof ttlResult[1] === 'number' ? ttlResult[1] : -1,
        };
      }
    }
    const [value, ttl] = await Promise.all([
      provider.get<T>(versionedKey),
      provider.ttl(versionedKey).catch(() => -1),
    ]);
    return { value, ttl };
  }

  /**
   * Set cached value
   */
  async set<T>(key: string, value: T, options: CacheOperationOptions = {}): Promise<void> {
    const versionedKey = this.versioningService.versionKey(key);
    const ttl = this.calculateTTL(options);
    const provider = this.getCacheProvider();
    await provider.set(versionedKey, value, ttl);
    await this.registerTags(versionedKey, options.tags, ttl, options.tagScopeClinicId);
  }

  /**
   * Delete cached value
   */
  async delete(key: string): Promise<boolean> {
    const versionedKey = this.versioningService.versionKey(key);
    const provider = this.getCacheProvider();
    const deleted = await provider.del(versionedKey);
    return deleted > 0;
  }

  /**
   * Delete multiple keys
   */
  async deleteMultiple(keys: readonly string[]): Promise<number> {
    if (keys.length === 0) {
      return 0;
    }
    const versionedKeys = keys.map(key => this.versioningService.versionKey(key));
    const provider = this.getCacheProvider();
    return provider.delMultiple(versionedKeys);
  }

  /**
   * Get multiple values
   */
  async getMultiple<T>(keys: readonly string[]): Promise<Map<string, T | null>> {
    if (keys.length === 0) {
      return new Map<string, T | null>();
    }
    const versionedKeys = keys.map(key => this.versioningService.versionKey(key));
    const provider = this.getCacheProvider();
    const result = await provider.getMultiple<T>(versionedKeys);
    // Map back to original keys
    const mapped = new Map<string, T | null>();
    keys.forEach((key, index) => {
      const versionedKey = versionedKeys[index];
      if (versionedKey) {
        mapped.set(key, result.get(versionedKey) ?? null);
      } else {
        mapped.set(key, null);
      }
    });
    return mapped;
  }

  /**
   * Set multiple values
   */
  async setMultiple<T>(
    entries: ReadonlyArray<{ key: string; value: T; ttl?: number }>
  ): Promise<void> {
    if (entries.length === 0) {
      return;
    }
    const versionedEntries = entries.map(entry => ({
      key: this.versioningService.versionKey(entry.key),
      value: entry.value,
      ...(entry.ttl !== undefined && { ttl: entry.ttl }),
    }));
    const provider = this.getCacheProvider();
    await provider.setMultiple(versionedEntries);
  }

  /**
   * Invalidate by pattern
   */
  async invalidateByPattern(pattern: string): Promise<number> {
    // Version the pattern
    const versionedPattern = `${pattern}:v*`;
    const provider = this.getCacheProvider();
    return provider.clearByPattern(versionedPattern);
  }

  /**
   * Invalidate by tags.
   *
   * Members are deleted in bounded chunks and removed from the tag set only after their chunk was
   * deleted successfully, so a failure part-way leaves the undeleted keys indexed for the next
   * invalidation instead of orphaning them. Removing exactly the processed members (rather than
   * deleting the whole set) also keeps entries registered while we were deleting.
   *
   * There is deliberately no keyspace-scan fallback for tags without an index: nothing writes
   * tag-encoded key names any more, and a `*:tag:<tag>:*` scan per empty tag was both expensive
   * and able to match the index sets of tags named `<tag>:...`.
   */
  async invalidateByTags(tags: readonly string[]): Promise<number> {
    let total = 0;
    const provider = this.getAdvancedCacheProvider();
    const uniqueTags = [...new Set(tags)];
    // Every tag set is read in one pipelined round trip instead of one SMEMBERS per tag.
    const membersByTag = await this.readTagMembers(provider, uniqueTags);
    for (const tag of uniqueTags) {
      total += await this.invalidateTag(provider, tag, membersByTag.get(tag));
    }
    return total;
  }

  /** The members of each tag's index set, read in one pipeline (missing entries: read singly). */
  private async readTagMembers(
    provider: IAdvancedCacheProvider,
    tags: readonly string[]
  ): Promise<Map<string, string[]>> {
    const membersByTag = new Map<string, string[]>();
    if (tags.length < 2 || typeof provider.multi !== 'function') return membersByTag;
    const results = await provider
      .multi(tags.map(tag => ({ command: 'smembers', args: [this.getTagIndexKey(tag)] })))
      .catch(() => null);
    if (!results) return membersByTag;
    tags.forEach((tag, index) => {
      const result = results[index];
      if (result && !result[0] && Array.isArray(result[1])) {
        membersByTag.set(
          tag,
          (result[1] as readonly string[]).filter(member => typeof member === 'string')
        );
      }
    });
    return membersByTag;
  }

  private async invalidateTag(
    provider: IAdvancedCacheProvider,
    tag: string,
    prefetchedMembers?: string[]
  ): Promise<number> {
    const tagKey = this.getTagIndexKey(tag);
    const members = prefetchedMembers ?? (await provider.sMembers(tagKey));
    const protectedMembers = members.filter(isProtectedKey);
    if (protectedMembers.length > 0) {
      // Never delete security state through a tag; drop the stale index entries instead.
      void this.loggingService.log(
        LogType.CACHE,
        LogLevel.WARN,
        'Cache tag invalidation skipped keys in protected namespaces',
        'CacheRepository',
        { tag, skipped: protectedMembers.length }
      );
      await provider.sRem(tagKey, ...protectedMembers);
    }

    const deletable = members.filter(member => !isProtectedKey(member));
    let deleted = 0;
    for (let index = 0; index < deletable.length; index += DELETE_BATCH_SIZE) {
      const chunk = deletable.slice(index, index + DELETE_BATCH_SIZE);
      deleted += await this.deleteTagMembers(provider, chunk);
      await provider.sRem(tagKey, ...chunk);
      await this.forgetInCompanionIndexes(provider, tag, chunk);
    }
    return deleted;
  }

  /** Drops deleted members from the sibling index sets of a collection tag (tag-scope.util). */
  private async forgetInCompanionIndexes(
    provider: IAdvancedCacheProvider,
    tag: string,
    members: readonly string[]
  ): Promise<void> {
    for (const companion of companionIndexTags(tag)) {
      try {
        await provider.sRem(this.getTagIndexKey(companion), ...members);
      } catch (error) {
        this.logBookkeepingFailure('Failed to prune companion cache tag index', companion, error);
      }
    }
  }

  /** Throws when the delete fails (when the provider can tell), so the caller keeps the index. */
  private deleteTagMembers(
    provider: IAdvancedCacheProvider,
    keys: readonly string[]
  ): Promise<number> {
    return canDeleteKeysStrictly(provider)
      ? provider.deleteKeysStrict(keys)
      : provider.delMultiple(keys);
  }

  /**
   * Check if key exists
   */
  async exists(key: string): Promise<boolean> {
    const versionedKey = this.versioningService.versionKey(key);
    const provider = this.getCacheProvider();
    return provider.exists(versionedKey);
  }

  /**
   * Get TTL for key
   */
  async getTTL(key: string): Promise<number> {
    const versionedKey = this.versioningService.versionKey(key);
    const provider = this.getCacheProvider();
    return provider.ttl(versionedKey);
  }

  /**
   * Calculate TTL from options
   * Optimized TTLs to improve cache hit rate (target: 70%+)
   */
  private calculateTTL(options: CacheOperationOptions): number {
    if (options.ttl) {
      return options.ttl;
    }

    // Optimized TTLs for better cache hit rates
    if (options.emergencyData) return 600; // Increased from 300 to 10 minutes
    if (options.containsPHI) return 3600; // Increased from 1800 to 1 hour (PHI data changes less frequently)
    if (options.patientSpecific) return 7200; // Increased from 3600 to 2 hours
    if (options.doctorSpecific) return 14400; // Increased from 7200 to 4 hours (doctor data is relatively static)
    if (options.clinicSpecific) return 28800; // Increased from 14400 to 8 hours (clinic data changes infrequently)

    switch (options.complianceLevel) {
      case 'restricted':
        return 1800; // Increased from 900 to 30 minutes
      case 'sensitive':
        return 3600; // Increased from 1800 to 1 hour
      default:
        return 7200; // Increased from 3600 to 2 hours (default TTL for better hit rates)
    }
  }
}
