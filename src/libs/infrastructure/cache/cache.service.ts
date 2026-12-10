/**
 * Cache Service
 * @class CacheService
 * @description Main cache service using new architecture (SOLID, DRY, KISS)
 *
 * This is the SINGLE ENTRY POINT for all cache operations.
 * Provider-agnostic: works with Redis, Dragonfly, or any cache provider.
 * Provider is selected via configuration (CACHE_PROVIDER environment variable).
 */

import {
  Injectable,
  OnModuleInit,
  OnModuleDestroy,
  Inject,
  forwardRef,
  Optional,
} from '@nestjs/common';
// IMPORTANT: avoid importing from the @config barrel in infra boot code (SWC TDZ/cycles).
import { ConfigService } from '@config/config.service';

// Interfaces - Centralized
import type { IAdvancedCacheProvider, IListTrimOptions, IListTrimResult } from '@core/types';

// Services
import { CacheRepository } from '@infrastructure/cache/repositories/cache.repository';
import { CacheKeyFactory } from '@infrastructure/cache/factories/cache-key.factory';
import { CircuitBreakerService } from '@core/resilience/circuit-breaker.service';
import { CacheMetricsService } from '@infrastructure/cache/services/cache-metrics.service';
import { FeatureFlagsService } from '@infrastructure/cache/services/feature-flags.service';
import { CacheVersioningService } from '@infrastructure/cache/services/cache-versioning.service';
import { CacheHealthMonitorService } from '@infrastructure/cache/services/cache-health-monitor.service';
// Import directly from file to avoid SWC TDZ circular dependency issues with barrel exports
import { CacheErrorHandler } from '@core/errors/cache-error.handler';
import { CacheOptionsBuilder } from '@infrastructure/cache/builders/cache-options.builder';
import { CacheProviderFactory } from '@infrastructure/cache/providers/cache-provider.factory';
import { canClearProtectedPatterns } from '@infrastructure/cache/utils/protected-keys.util';
import { escapeGlobLiteral } from '@infrastructure/cache/utils/pattern-delete.util';
import { SingleFlight } from '@infrastructure/cache/utils/single-flight.util';
import {
  isCallerFetchError,
  markCallerFetchError,
  unwrapCallerFetchError,
} from '@infrastructure/cache/utils/caller-fetch-error.util';
import { scopeInvalidationTags } from '@infrastructure/cache/utils/tag-scope.util';
import {
  BoundedIdSet,
  CACHE_INVALIDATION_CHANNEL,
  type CacheInvalidationScope,
  buildInvalidationMessage,
  l1ActionFor,
  parseInvalidationMessage,
} from '@infrastructure/cache/utils/cache-invalidation-broadcast.util';
import { randomUUID } from 'crypto';
import { HealthcareError } from '@core/errors';
import { ErrorCode } from '@core/errors/error-codes.enum';
import { SlowRetryScheduler } from '@utils/slow-retry-scheduler.util';

// Multi-Layer Cache (L1) - Optional
import { InMemoryCacheService } from '@infrastructure/cache/layers/in-memory-cache.service';
import { decryptPHIValue } from '@infrastructure/cache/utils/phi-encryption.util';
import { unwrapSwrEnvelope } from '@infrastructure/cache/strategies/swr-cache.strategy';

// Types
import type { CacheOperationOptions, HealthcareCacheConfig } from '@core/types';
import { LogType, LogLevel } from '@core/types';
import type { LoggerLike } from '@core/types';

/**
 * Main cache service - single entry point for all cache operations
 *
 * Architecture:
 * - Uses Repository pattern for cache operations
 * - Uses Strategy pattern for different cache behaviors
 * - Uses Factory pattern for key generation and provider selection
 * - Uses Chain of Responsibility for middleware
 * - Provider-agnostic: works with Redis, Dragonfly, or any cache provider
 * - Follows SOLID principles
 */
/** One independent step of a multi-part invalidation (a failure must not stop the others). */
/** Options object accepted by CacheService.set() (a bare number is the TTL in seconds). */
interface SetOptions {
  readonly ttl?: number;
  readonly tags?: readonly string[];
  /** See CacheOperationOptions.tagScopeClinicId. */
  readonly tagScopeClinicId?: string;
}

interface InvalidationStep {
  readonly label: string;
  readonly run: () => Promise<number>;
}

@Injectable()
export class CacheService implements OnModuleInit, OnModuleDestroy {
  private static readonly INVALIDATION_SUBSCRIBE_MAX_ATTEMPTS = 30;
  private static readonly INVALIDATION_SUBSCRIBE_RETRY_MS = 2000;
  private static readonly INVALIDATION_SUBSCRIBE_RETRY_MAX_MS = 30000;
  private static readonly INVALIDATION_SEEN_IDS_MAX = 2000;
  // Once the fast retry burst above is exhausted, don't give up forever: the cache client may
  // simply not have reached "ready" within that ~11-12 minute bootstrap window (it's a one-shot
  // sequence with nothing else re-arming it). Settle into a slow, indefinite retry instead.
  private static readonly INVALIDATION_SLOW_RETRY_MS = 60000;
  private readonly invalidationSlowRetry = new SlowRetryScheduler(
    CacheService.INVALIDATION_SLOW_RETRY_MS,
    () => this.attemptInvalidationSubscribe(0),
    () => this.cacheInvalidationSubscribed
  );
  /** Identifies this process's broadcasts (it ignores its own). */
  private readonly cacheProcessId = randomUUID();
  private readonly seenInvalidationIds = new BoundedIdSet(CacheService.INVALIDATION_SEEN_IDS_MAX);
  /**
   * Notified of every tag invalidation, local or broadcast (see onTagInvalidated). Created on the
   * first subscription, so a CacheService nobody listens to does no extra work per invalidation.
   */
  private tagInvalidationListeners?: Set<(tag: string | null) => void>;
  private pendingInvalidationPingId: string | null = null;
  private config!: HealthcareCacheConfig;
  private advancedProvider!: IAdvancedCacheProvider;

  private enableL1: boolean;
  private l1TTL: number;
  /** In-process single-flight for cache() misses (see SingleFlight). */
  private readonly readFlight = new SingleFlight();
  /** Distributed fill lock lifetime; longer than any sane cache fill. */
  private static readonly FILL_LOCK_TTL_SECONDS = 5;
  /** How long a process waits for another process's fill before fetching itself. */
  private static readonly FILL_WAIT_MS = 1000;
  private static readonly FILL_POLL_MS = 100;
  private cacheInvalidationSubscribed = false;

  constructor(
    @Inject(forwardRef(() => ConfigService))
    private readonly configService: ConfigService,
    @Inject(forwardRef(() => CacheRepository))
    private readonly cacheRepository: CacheRepository,
    @Inject(CacheKeyFactory)
    private readonly keyFactory: CacheKeyFactory,
    @Inject(forwardRef(() => CircuitBreakerService))
    private readonly circuitBreaker: CircuitBreakerService,
    @Inject(forwardRef(() => CacheMetricsService))
    private readonly metrics: CacheMetricsService,
    @Inject(forwardRef(() => FeatureFlagsService))
    private readonly featureFlags: FeatureFlagsService,
    @Inject(forwardRef(() => CacheVersioningService))
    private readonly versioning: CacheVersioningService,
    @Inject(forwardRef(() => CacheHealthMonitorService))
    private readonly healthMonitor: CacheHealthMonitorService,
    @Inject(forwardRef(() => CacheErrorHandler))
    private readonly errorHandler: CacheErrorHandler,
    @Inject(forwardRef(() => CacheProviderFactory))
    private readonly providerFactory: CacheProviderFactory,
    // Use string token to avoid importing LoggingService (prevents SWC TDZ circular-import issues)
    @Inject('LOGGING_SERVICE')
    private readonly loggingService: LoggerLike,
    @Optional()
    @Inject(forwardRef(() => InMemoryCacheService))
    private readonly l1CacheService: InMemoryCacheService | null
  ) {
    // Don't load config in constructor - wait for onModuleInit
    // ConfigService might not be fully initialized yet
    // L1 cache configuration will be loaded in onModuleInit
    this.enableL1 = false; // Will be set in onModuleInit
    this.l1TTL = 300; // Will be overridden in onModuleInit
  }

  async onModuleInit(): Promise<void> {
    // Load config after module initialization when all dependencies are ready
    this.config = this.loadConfig();
    this.advancedProvider = this.providerFactory.getProvider();

    // Load L1 cache configuration
    this.enableL1 = this.configService.getEnvBoolean('L1_CACHE_ENABLED', true);
    this.l1TTL = this.configService.getEnvNumber('L1_CACHE_DEFAULT_TTL', 300);

    await this.loggingService.log(
      LogType.SYSTEM,
      LogLevel.INFO,
      'Cache Service initialized with new architecture',
      'CacheService',
      {
        features: this.featureFlags.getFlags(),
        version: this.versioning.getCurrentVersion(),
        l1CacheEnabled: this.enableL1 && this.l1CacheService !== null,
        multiLayer: this.enableL1 && this.l1CacheService !== null,
      }
    );

    await this.subscribeToCacheInvalidations();
  }

  async onModuleDestroy(): Promise<void> {
    this.invalidationSlowRetry.stop();
    await this.loggingService.log(
      LogType.SYSTEM,
      LogLevel.INFO,
      'Cache Service shutting down',
      'CacheService',
      {}
    );
  }

  /**
   * Cross-process L1 invalidation (see cache-invalidation-broadcast.util). The cache client's
   * subscribe() silently does nothing while its connection is not ready yet, so the subscription
   * is confirmed with a self-addressed ping and retried until the ping round-trips. A retry that
   * leaves a second subscriber is harmless: message ids are deduped.
   */
  private async subscribeToCacheInvalidations(attempt = 1): Promise<void> {
    if (this.cacheInvalidationSubscribed || !this.l1CacheService || !this.enableL1) {
      return;
    }
    await this.attemptInvalidationSubscribe(attempt);

    const retry = setTimeout(
      () => {
        if (this.cacheInvalidationSubscribed) return;
        if (attempt >= CacheService.INVALIDATION_SUBSCRIBE_MAX_ATTEMPTS) {
          void this.loggingService.log(
            LogType.CACHE,
            LogLevel.ERROR,
            'Cache invalidation broadcasts not confirmed after fast retries: L1 entries may stay stale until their TTL, until it self-heals',
            'CacheService',
            { channel: CACHE_INVALIDATION_CHANNEL, attempts: attempt }
          );
          this.invalidationSlowRetry.start();
          return;
        }
        void this.subscribeToCacheInvalidations(attempt + 1);
      },
      Math.min(
        CacheService.INVALIDATION_SUBSCRIBE_RETRY_MS * attempt,
        CacheService.INVALIDATION_SUBSCRIBE_RETRY_MAX_MS
      )
    );
    retry.unref?.();
  }

  /** The actual subscribe-then-self-ping attempt, with no retry scheduling of its own. */
  private async attemptInvalidationSubscribe(attempt: number): Promise<void> {
    try {
      await this.subscribe(CACHE_INVALIDATION_CHANNEL, message => {
        this.handleCacheInvalidationMessage(message);
      });
      const pingId = randomUUID();
      this.pendingInvalidationPingId = pingId;
      await this.publish(
        CACHE_INVALIDATION_CHANNEL,
        buildInvalidationMessage(pingId, this.cacheProcessId, 'ping')
      );
    } catch (error) {
      void this.loggingService.log(
        LogType.CACHE,
        LogLevel.WARN,
        'Cache invalidation subscribe attempt failed',
        'CacheService',
        { attempt, error: error instanceof Error ? error.message : String(error) }
      );
    }
  }

  private handleCacheInvalidationMessage(raw: string): void {
    const action = l1ActionFor(raw, this.cacheProcessId);
    if (action.kind === 'ignore') return;
    if (action.kind === 'ping') {
      if (!this.cacheInvalidationSubscribed && action.id === this.pendingInvalidationPingId) {
        this.cacheInvalidationSubscribed = true;
        this.invalidationSlowRetry.stop();
        void this.loggingService.log(
          LogType.CACHE,
          LogLevel.INFO,
          'Subscribed to cache invalidation broadcasts (confirmed)',
          'CacheService',
          { channel: CACHE_INVALIDATION_CHANNEL }
        );
      }
      return;
    }
    const message = parseInvalidationMessage(raw);
    if (message && !this.seenInvalidationIds.add(message.id)) return;
    if (message?.scope === 'tag' && typeof message.value === 'string') {
      this.notifyTagInvalidated(message.value);
    } else if (message?.scope === 'tag' && message.value !== undefined) {
      // A coalesced broadcast: every tag invalidated in one tick of the publisher.
      for (const tag of message.value) this.notifyTagInvalidated(tag);
    } else if (message?.scope === 'clear' || message?.scope === 'pattern') {
      this.notifyTagInvalidated(null);
    }
    if (action.kind === 'delete') {
      for (const key of action.keys) this.l1CacheService?.delete(key);
      return;
    }
    this.l1CacheService?.clear();
  }

  private notifyTagInvalidated(tag: string | null): void {
    if (!this.tagInvalidationListeners) return;
    for (const listener of this.tagInvalidationListeners) {
      try {
        listener(tag);
      } catch (error) {
        void this.loggingService.log(
          LogType.CACHE,
          LogLevel.WARN,
          'Tag invalidation listener failed',
          'CacheService',
          { tag, error: error instanceof Error ? error.message : String(error) }
        );
      }
    }
  }

  /**
   * Invalidations made in the same tick, waiting to be broadcast as one message per kind (see
   * flushCacheInvalidations). One request that invalidated 51 tags used to publish 51 messages
   * (Temps N+1 detection, 2026-12-06).
   */
  private pendingInvalidation: {
    keys: Set<string>;
    tags: Set<string>;
    clear: boolean;
    flushed: Promise<void>;
  } | null = null;

  private async broadcastCacheInvalidation(
    scope: 'key' | 'keys' | 'pattern' | 'tag' | 'clear',
    value?: string | string[]
  ): Promise<void> {
    // Key deletes drop the local L1 copy here (tag / pattern / clear callers clear L1 themselves);
    // the publisher ignores its own message.
    const values = typeof value === 'string' ? [value] : (value ?? []);
    if (this.enableL1 && this.l1CacheService && (scope === 'key' || scope === 'keys')) {
      for (const key of values) {
        this.l1CacheService.delete(key);
      }
    }

    if (!this.pendingInvalidation) {
      const pending = {
        keys: new Set<string>(),
        tags: new Set<string>(),
        clear: false,
        flushed: Promise.resolve(),
      };
      pending.flushed = new Promise<void>(resolve => {
        setImmediate(() => {
          this.pendingInvalidation = null;
          void this.flushCacheInvalidations(pending).finally(resolve);
        });
      });
      this.pendingInvalidation = pending;
    }
    const pending = this.pendingInvalidation;
    if (scope === 'key' || scope === 'keys') {
      for (const key of values) pending.keys.add(key);
    } else if (scope === 'tag') {
      for (const tag of values) pending.tags.add(tag);
    } else {
      // pattern / clear: receivers clear their whole L1 and every tag listener for these anyway.
      pending.clear = true;
    }
    await pending.flushed;
  }

  /**
   * Publishes one tick's invalidations: a single `clear` when any pattern / clear was queued
   * (it supersedes the rest), otherwise at most one `key(s)` message and one `tag` message
   * (a string for one tag, an array for several; a receiver that predates arrays clears its
   * whole L1 for it, which is the safe default).
   */
  private async flushCacheInvalidations(pending: {
    keys: Set<string>;
    tags: Set<string>;
    clear: boolean;
  }): Promise<void> {
    const messages: Array<{ scope: CacheInvalidationScope; value?: string | string[] }> = [];
    if (pending.clear) {
      messages.push({ scope: 'clear' });
    } else {
      const keys = [...pending.keys];
      const tags = [...pending.tags];
      const [onlyKey] = keys;
      const [onlyTag] = tags;
      if (keys.length === 1 && onlyKey !== undefined)
        messages.push({ scope: 'key', value: onlyKey });
      else if (keys.length > 1) messages.push({ scope: 'keys', value: keys });
      if (tags.length === 1 && onlyTag !== undefined)
        messages.push({ scope: 'tag', value: onlyTag });
      else if (tags.length > 1) messages.push({ scope: 'tag', value: tags });
    }
    for (const message of messages) {
      try {
        await this.publish(
          CACHE_INVALIDATION_CHANNEL,
          buildInvalidationMessage(randomUUID(), this.cacheProcessId, message.scope, message.value)
        );
      } catch (error) {
        await this.loggingService.log(
          LogType.CACHE,
          LogLevel.WARN,
          'Failed to broadcast cache invalidation',
          'CacheService',
          {
            scope: message.scope,
            error: error instanceof Error ? error.message : String(error),
          }
        );
      }
    }
  }

  /**
   * Load configuration
   * Safe to call even if ConfigService is not fully initialized
   */
  private loadConfig(): HealthcareCacheConfig {
    // Use ConfigService (which uses dotenv) for all environment variable access
    const getConfig = <T>(key: string, defaultValue: T): T => {
      try {
        if (typeof defaultValue === 'number') {
          return this.configService.getEnvNumber(key, defaultValue as number) as unknown as T;
        }
        if (typeof defaultValue === 'boolean') {
          return this.configService.getEnvBoolean(key, defaultValue as boolean) as unknown as T;
        }
        return this.configService.getEnv(key, defaultValue as string) as unknown as T;
      } catch {
        // Defensive fallback - should rarely be needed
        return defaultValue;
      }
    };

    return {
      patientRecordsTTL: getConfig('CACHE_PATIENT_RECORDS_TTL', 3600),
      appointmentsTTL: getConfig('CACHE_APPOINTMENTS_TTL', 1800),
      doctorProfilesTTL: getConfig('CACHE_DOCTOR_PROFILES_TTL', 7200),
      clinicDataTTL: getConfig('CACHE_CLINIC_DATA_TTL', 14400),
      medicalHistoryTTL: getConfig('CACHE_MEDICAL_HISTORY_TTL', 7200),
      prescriptionsTTL: getConfig('CACHE_PRESCRIPTIONS_TTL', 1800),
      emergencyDataTTL: getConfig('CACHE_EMERGENCY_DATA_TTL', 300),
      enableCompression: getConfig('CACHE_ENABLE_COMPRESSION', true),
      enableMetrics: getConfig('CACHE_ENABLE_METRICS', true),
      defaultTTL: getConfig('CACHE_DEFAULT_TTL', 7200), // Increased from 3600 to 7200 (2 hours) for better hit rate
      maxCacheSize: getConfig('CACHE_MAX_SIZE_MB', 1024),
      enableBatchOperations: getConfig('CACHE_ENABLE_BATCH', true),
      compressionThreshold: getConfig('CACHE_COMPRESSION_THRESHOLD', 1024),
      connectionPoolSize: getConfig('CACHE_CONNECTION_POOL_SIZE', 100),
      maxConnections: getConfig('CACHE_MAX_CONNECTIONS', 1000),
      connectionTimeout: getConfig('CACHE_CONNECTION_TIMEOUT', 5000),
      commandTimeout: getConfig('CACHE_COMMAND_TIMEOUT', 3000),
      retryAttempts: getConfig('CACHE_RETRY_ATTEMPTS', 3),
      retryDelay: getConfig('CACHE_RETRY_DELAY', 1000),
      circuitBreakerThreshold: getConfig('CACHE_CIRCUIT_BREAKER_THRESHOLD', 10),
      circuitBreakerTimeout: getConfig('CACHE_CIRCUIT_BREAKER_TIMEOUT', 30000),
      adaptiveCachingEnabled: getConfig('CACHE_ADAPTIVE_ENABLED', true),
      loadBalancingEnabled: getConfig('CACHE_LOAD_BALANCING_ENABLED', true),
      shardingEnabled: getConfig('CACHE_SHARDING_ENABLED', false),
      replicationEnabled: getConfig('CACHE_REPLICATION_ENABLED', false),
      memoryOptimizationEnabled: getConfig('CACHE_MEMORY_OPTIMIZATION_ENABLED', true),
      performanceMonitoringEnabled: getConfig('CACHE_PERFORMANCE_MONITORING_ENABLED', true),
      autoScalingEnabled: getConfig('CACHE_AUTO_SCALING_ENABLED', false),
      cacheWarmingEnabled: getConfig('CACHE_WARMING_ENABLED', false),
      predictiveCachingEnabled: getConfig('CACHE_PREDICTIVE_ENABLED', false),
      compressionLevel: getConfig('CACHE_COMPRESSION_LEVEL', 6),
      encryptionEnabled: getConfig('CACHE_ENCRYPTION_ENABLED', true),
      auditLoggingEnabled: getConfig('CACHE_AUDIT_LOGGING_ENABLED', true),
    };
  }

  // ===== MAIN CACHE METHOD - Single entry point =====

  /**
   * Ensure config is initialized (lazy initialization)
   */
  private ensureConfigInitialized(): void {
    if (!this.config) {
      this.config = this.loadConfig();
    }
    if (!this.advancedProvider) {
      // Guard: Check if providerFactory is available before calling getProvider()
      // This prevents errors during early bootstrap when dependencies aren't ready
      if (!this.providerFactory) {
        throw new Error(
          'CacheService: providerFactory not initialized yet. Cache operations are not available during bootstrap.'
        );
      }
      this.advancedProvider = this.providerFactory.getProvider();
    }
  }

  /**
   * Get advanced provider with lazy initialization
   */
  private getProvider(): IAdvancedCacheProvider {
    this.ensureConfigInitialized();
    return this.advancedProvider;
  }

  /**
   * Get config with lazy initialization
   */
  private getConfig(): HealthcareCacheConfig {
    this.ensureConfigInitialized();
    return this.config;
  }

  /**
   * Cache data with automatic fetch on miss
   * This is the main method to use for all caching needs
   *
   * Now supports multi-layer caching (L1’ L2’ L3):
   * - L1: In-memory cache (fastest, process-local)
   * - L2: Distributed cache (Redis/Dragonfly - this service)
   * - L3: Database (via fetchFn)
   */
  async cache<T>(
    key: string,
    fetchFn: () => Promise<T>,
    options: CacheOperationOptions = {}
  ): Promise<T> {
    // Ensure config is initialized
    try {
      this.ensureConfigInitialized();
    } catch (_configError) {
      // If config initialization fails, fall back to direct fetch
      return await fetchFn();
    }

    // Check if cacheRepository is available
    if (!this.cacheRepository) {
      // Cache repository not available - fall back to direct fetch
      return await fetchFn();
    }

    // Stampede protection: concurrent misses for one key in this process share ONE fetch
    // (forceRefresh callers explicitly want their own fresh read).
    if (options.forceRefresh) {
      return this.cacheThroughLayers(key, fetchFn, options);
    }
    return this.readFlight.run(key, () => this.cacheThroughLayers(key, fetchFn, options));
  }

  /**
   * Cross-process half of the stampede protection. On an L2 miss the first process takes a short
   * fill lock and rebuilds the key; the others wait up to FILL_WAIT_MS for it to appear and then
   * read it (or give up and fetch themselves, so a dead lock holder costs latency, never data).
   * Returns the release function for the lock holder.
   */
  private async coordinateFill(key: string): Promise<() => Promise<void>> {
    const lockKey = `cache:fill:${key}`;
    const noop = (): Promise<void> => Promise.resolve();
    let acquired: boolean;
    try {
      acquired = await this.acquireLock(lockKey, CacheService.FILL_LOCK_TTL_SECONDS);
    } catch {
      return noop; // lock store unavailable: fail open
    }
    if (acquired) {
      return async (): Promise<void> => {
        await this.releaseLock(lockKey).catch(() => false);
      };
    }
    const deadline = Date.now() + CacheService.FILL_WAIT_MS;
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, CacheService.FILL_POLL_MS));
      if (await this.cacheRepository.exists(key).catch(() => false)) break;
    }
    return noop;
  }

  private async cacheThroughLayers<T>(
    key: string,
    fetchFn: () => Promise<T>,
    options: CacheOperationOptions
  ): Promise<T> {
    const startTime = Date.now();

    // Errors from the caller's own fetch (e.g. NotFoundException) are its result, not a cache
    // failure: mark them so the catch below and the repository middleware pass them through.
    const callerFetch = async (): Promise<T> => {
      try {
        return await fetchFn();
      } catch (error) {
        markCallerFetchError(error);
        throw error;
      }
    };

    try {
      // Check circuit breaker
      if (!this.circuitBreaker?.canExecute()) {
        // Circuit breaker is open or unavailable - fall back to direct fetch
        const responseTime = Date.now() - startTime;
        if (this.metrics) {
          this.metrics.recordOperation(true, responseTime, false);
        }
        return await callerFetch();
      }

      // L1: Check in-memory cache first (if enabled)
      if (this.enableL1 && this.l1CacheService && !options.forceRefresh) {
        const l1Value = this.l1CacheService.get<T>(key);
        if (l1Value !== null) {
          // L1 hit - return immediately (fastest path)
          const responseTime = Date.now() - startTime;
          if (this.metrics) {
            this.metrics.recordOperation(true, responseTime, true);
          }
          if (this.circuitBreaker) {
            this.circuitBreaker.recordSuccess();
          }
          return l1Value;
        }
      }

      // Execute cache operation (strategy handles hit/miss, stale data, SWR internally).
      // This is L2 (distributed cache). Rather than probing `exists(key)` first to decide
      // whether to coordinate a fill with other processes (a second, separate round-trip
      // for a determination the strategy below immediately re-derives itself via its own
      // read), wrap `fetchFn` so stampede-protection only engages at the exact point a
      // strategy actually decides it needs fresh data. `missOccurred` flips to true only
      // if some strategy really calls it, which is a more precise "was this a miss" signal
      // than a bare exists() check (e.g. a fully-expired SWR entry still "exists" but is
      // about to trigger its own fetchFn - the old exists()-based check would have wrongly
      // skipped fill-coordination for exactly that case).
      let missOccurred = false;
      const coordinatedFetchFn = options.forceRefresh
        ? callerFetch
        : async (): Promise<T> => {
            missOccurred = true;
            const releaseFill = await this.coordinateFill(key);
            try {
              return await callerFetch();
            } finally {
              await releaseFill();
            }
          };

      const result = await this.cacheRepository.cache(key, coordinatedFetchFn, options);
      const keyExists = !options.forceRefresh && !missOccurred;

      // Populate L1 after L2 cache operation (if enabled)
      if (this.enableL1 && this.l1CacheService) {
        // Use shorter TTL for L1 (typically 30s) vs L2 (longer TTL from options)
        const l1TTL = options.ttl ? Math.min(options.ttl, this.l1TTL) : this.l1TTL;
        this.l1CacheService.set(key, result, l1TTL);
      }

      // Record success with hit/miss tracking
      if (this.circuitBreaker) {
        this.circuitBreaker.recordSuccess();
      }
      const responseTime = Date.now() - startTime;
      if (this.metrics) {
        // Note: For SWR, if key existed it's considered a hit even if revalidated
        this.metrics.recordOperation(true, responseTime, keyExists);
      }

      return result;
    } catch (error) {
      // The caller's own fetch failed (a 404, a validation error, a DB error in its query): the
      // cache worked. Rethrow it as-is - no circuit-breaker failure, no cache-failure log, and no
      // second and third run of the same fetch that would only fail again.
      if (isCallerFetchError(error)) {
        throw unwrapCallerFetchError(error);
      }

      // Record failure
      if (this.circuitBreaker) {
        this.circuitBreaker.recordFailure();
      }
      const responseTime = Date.now() - startTime;
      if (this.metrics) {
        this.metrics.recordOperation(false, responseTime, false);
      }

      // This is the point where a strategy-level failure (e.g. serialization
      // erroring inside cacheRepository.cache()) gets silently downgraded to
      // "fall back to direct fetch" below — the caller gets a correct
      // response, so nothing looked broken, but the key never actually
      // caches and every future call pays the same fetchFn cost forever.
      // Logging here (rather than only in BaseCacheStrategy.setCached, which
      // never runs when the failure happens before the strategy's own
      // set call) is what actually surfaces the root cause.
      void this.loggingService.log(
        LogType.CACHE,
        LogLevel.WARN,
        `[CacheService] cache() failed for key "${key}", falling back to direct fetch: ${error instanceof Error ? error.message : String(error)}`,
        'CacheService.cache',
        { key, error: error instanceof Error ? error.stack : String(error) }
      );

      // Handle error with graceful degradation
      if (this.errorHandler) {
        try {
          return await this.errorHandler.handleWithFallback(
            error,
            { operation: 'cache', key },
            callerFetch
          );
        } catch (fallbackError) {
          // The fallback fetch itself failed (e.g. a 404): that is the caller's result, so it is
          // returned as-is instead of running the same fetch once more.
          if (isCallerFetchError(fallbackError)) {
            throw unwrapCallerFetchError(fallbackError);
          }
          // The error handler failed before fetching: fall back to direct fetch
          return await fetchFn();
        }
      } else {
        // No error handler available - fall back to direct fetch
        return await fetchFn();
      }
    }
  }

  // ===== HEALTHCARE-SPECIFIC METHODS =====

  /**
   * Cache patient records
   */
  async cachePatientRecords<T>(
    patientId: string,
    clinicId: string,
    fetchFn: () => Promise<T>,
    options: CacheOperationOptions = {}
  ): Promise<T> {
    const key = this.keyFactory.patient(patientId, clinicId, 'records');
    const builder = CacheOptionsBuilder.forPatient();
    const finalOptions = { ...builder.build(), ...options };
    return this.cache(key, fetchFn, finalOptions);
  }

  /**
   * Cache medical history
   */
  async cacheMedicalHistory<T>(
    patientId: string,
    clinicId: string,
    fetchFn: () => Promise<T>,
    options: CacheOperationOptions = {}
  ): Promise<T> {
    this.ensureConfigInitialized();
    const key = this.keyFactory.medicalHistory(patientId, clinicId);
    const builder = CacheOptionsBuilder.forPHI().ttl(this.getConfig().medicalHistoryTTL);
    const finalOptions = { ...builder.build(), ...options };
    return this.cache(key, fetchFn, finalOptions);
  }

  /**
   * Cache emergency data
   */
  async cacheEmergencyData<T>(
    patientId: string,
    fetchFn: () => Promise<T>,
    options: CacheOperationOptions = {}
  ): Promise<T> {
    const key = this.keyFactory.emergencyContacts(patientId);
    const builder = CacheOptionsBuilder.forEmergency();
    const finalOptions = { ...builder.build(), ...options };
    return this.cache(key, fetchFn, finalOptions);
  }

  /**
   * Cache prescriptions
   */
  async cachePrescriptions<T>(
    patientId: string,
    clinicId: string,
    fetchFn: () => Promise<T>,
    options: CacheOperationOptions = {}
  ): Promise<T> {
    const key = this.keyFactory.prescription(patientId, clinicId);
    const builder = CacheOptionsBuilder.forPHI().ttl(this.getConfig().prescriptionsTTL);
    const finalOptions = { ...builder.build(), ...options };
    return this.cache(key, fetchFn, finalOptions);
  }

  // ===== BASIC OPERATIONS =====

  /**
   * @param options.skipL1 Read straight from the distributed cache and don't keep a local copy.
   *   For values other replicas overwrite on a timer (e.g. topology heartbeats), where the L1
   *   copy would show this replica a snapshot up to the entry's whole TTL old.
   */
  async get<T>(key: string, options: { skipL1?: boolean } = {}): Promise<T | null> {
    this.ensureConfigInitialized();
    const useL1 = this.enableL1 && Boolean(this.l1CacheService) && !options.skipL1;

    // L1: Check in-memory cache first (if enabled)
    if (useL1 && this.l1CacheService) {
      const l1Value = this.l1CacheService.get<T>(key);
      if (l1Value !== null) {
        return l1Value;
      }
    }

    // L2: Check distributed cache
    // PHI entries are written through cache()/PHICacheStrategy, which encrypts
    // the value (see phi-encryption.util.ts) before it reaches the provider.
    // This plain get() path bypasses that strategy on the way out, so without
    // decrypting here it returns the raw "enc:v1:..." ciphertext string as if
    // it were T — every caller of a HIPAA-compliant cached read (e.g.
    // findUserByIdSafe) silently got back an undecryptable string instead of
    // the record once the entry was cached. decryptPHIValue is a safe no-op
    // for non-PHI values (passes through non-strings, JSON.parses plain
    // strings, only decrypts the "enc:v1:" prefix), so applying it
    // unconditionally here is safe for every caller of get().
    const populateL1 = useL1;
    // Fetch the entry's remaining TTL concurrently with its value, to cap the L1 copy below.
    // One round trip for both (pipelined GET + TTL), not two per L1 miss.
    const { value: rawL2Value, ttl: remainingTtl } = populateL1
      ? await this.cacheRepository.getWithTTL<T>(key)
      : { value: await this.cacheRepository.get<T>(key), ttl: -1 };
    // Same for SWR: cache() stores an SWR entry as an envelope ({ data, timestamp, __swr }), and
    // get() returns the value inside, so a get() after a cache() returns what cache() returned
    // (and the L1 copy below holds the value, not the envelope).
    const l2Value = rawL2Value !== null ? unwrapSwrEnvelope(decryptPHIValue<T>(rawL2Value)) : null;

    // Never keep the L1 copy longer than the entry lives in L2 (set() already caps this way).
    // -1 = no expiry or TTL unknown -> default L1 TTL; 0/-2 = expiring/gone -> don't cache in L1.
    if (l2Value !== null && populateL1 && this.l1CacheService) {
      const l1TTL = remainingTtl === -1 ? this.l1TTL : Math.min(remainingTtl, this.l1TTL);
      if (l1TTL > 0) {
        this.l1CacheService.set(key, l2Value, l1TTL);
      }
    }

    return l2Value;
  }

  async set<T>(key: string, value: T, ttl?: number): Promise<void>;
  async set<T>(key: string, value: T, ttl?: SetOptions | number): Promise<void>;
  async set<T>(key: string, value: T, ttl?: SetOptions | number): Promise<void> {
    this.ensureConfigInitialized();
    const resolvedTtl = typeof ttl === 'number' ? ttl : ttl?.ttl;
    const resolvedTags = typeof ttl === 'number' ? undefined : ttl?.tags;
    const tagScopeClinicId = typeof ttl === 'number' ? undefined : ttl?.tagScopeClinicId;
    // Tags are registered in the repository's tag index so that
    // invalidateCacheByTag() reaches entries written via set() as well as cache().
    const options: CacheOperationOptions = {
      ...(resolvedTtl !== undefined ? { ttl: resolvedTtl } : {}),
      ...(resolvedTags && resolvedTags.length > 0 ? { tags: [...resolvedTags] } : {}),
      ...(tagScopeClinicId ? { tagScopeClinicId } : {}),
    };

    // Set in L2 (distributed cache)
    await this.cacheRepository.set(key, value, options);

    // Set in L1 (in-memory cache) with shorter TTL
    if (this.enableL1 && this.l1CacheService) {
      const l1TTL = resolvedTtl ? Math.min(resolvedTtl, this.l1TTL) : this.l1TTL;
      this.l1CacheService.set(key, value, l1TTL);
    }
  }

  async del(...keys: string[]): Promise<number> {
    if (keys.length === 0) {
      return 0;
    }
    if (keys.length === 1) {
      const key = keys[0];
      if (!key) {
        return 0;
      }
      const deleted = await this.cacheRepository.delete(key);
      await this.broadcastCacheInvalidation('key', key);
      return deleted ? 1 : 0;
    }
    const deletedCount = await this.cacheRepository.deleteMultiple(keys);
    await this.broadcastCacheInvalidation('keys', keys);
    return deletedCount;
  }

  async acquireLock(key: string, ttlSeconds: number, value: string = '1'): Promise<boolean> {
    return this.getProvider().acquireLock(key, ttlSeconds, value);
  }

  /** See ICacheProvider.releaseLock: with `value`, only the holder that set it releases. */
  async releaseLock(key: string, value?: string): Promise<boolean> {
    return this.getProvider().releaseLock(key, value);
  }

  async exists(key: string): Promise<boolean> {
    return this.cacheRepository.exists(key);
  }

  async ttl(key: string): Promise<number> {
    return this.cacheRepository.getTTL(key);
  }

  async expire(key: string, seconds: number): Promise<number> {
    return this.getProvider().expire(key, seconds);
  }

  // ===== INVALIDATION METHODS =====

  async invalidateCache(key: string): Promise<boolean> {
    const deleted = await this.cacheRepository.delete(key);
    await this.broadcastCacheInvalidation('key', key);
    return deleted;
  }

  /**
   * Deletes the entries matching `pattern` (a glob over the logical key names).
   *
   * Never throws: this facade is called from request paths that ignore the result, so a failed
   * delete is logged at ERROR with the pattern and reported as 0 instead of failing the request.
   * Protected security namespaces (sessions, lockouts, audit trail, ...) are never deleted.
   */
  async invalidateCacheByPattern(pattern: string): Promise<number> {
    let count = 0;
    this.notifyTagInvalidated(null);
    try {
      // Invalidate L2 (distributed cache)
      count = await this.cacheRepository.invalidateByPattern(pattern);
    } catch (error) {
      void this.loggingService.log(
        LogType.CACHE,
        LogLevel.ERROR,
        'Cache pattern invalidation failed; entries may be stale until their TTL expires',
        'CacheService.invalidateCacheByPattern',
        { pattern, error: error instanceof Error ? error.message : String(error) }
      );
    }

    // L1 doesn't support pattern matching, so clear it entirely
    // This is acceptable since L1 is small and fast to rebuild
    if (this.enableL1 && this.l1CacheService) {
      this.l1CacheService.clear();
    }

    await this.broadcastCacheInvalidation('pattern', pattern);

    return count;
  }

  async invalidateByPattern(pattern: string): Promise<number> {
    return this.invalidateCacheByPattern(pattern);
  }

  async invalidatePattern(pattern: string): Promise<number> {
    return this.invalidateCacheByPattern(pattern);
  }

  async delPattern(pattern: string): Promise<number> {
    return this.invalidateCacheByPattern(pattern);
  }

  /**
   * Deletes the entries registered under `tag`. Like the pattern variant it never throws; a
   * failure is logged at ERROR and the tag index keeps the keys that were not deleted, so the
   * next invalidation of the tag retries them.
   */
  async invalidateCacheByTag(tag: string): Promise<number> {
    let count = 0;
    this.notifyTagInvalidated(tag);
    try {
      // Invalidate L2 (distributed cache)
      count = await this.cacheRepository.invalidateByTags([tag]);
    } catch (error) {
      void this.loggingService.log(
        LogType.CACHE,
        LogLevel.ERROR,
        'Cache tag invalidation failed; entries may be stale until their TTL expires',
        'CacheService.invalidateCacheByTag',
        { tag, error: error instanceof Error ? error.message : String(error) }
      );
    }

    // L1 doesn't support tags, so clear it entirely
    if (this.enableL1 && this.l1CacheService) {
      this.l1CacheService.clear();
    }

    await this.broadcastCacheInvalidation('tag', tag);

    return count;
  }

  /**
   * Registers a listener for every invalidation, made in this process (by any caller) or
   * broadcast by another process: `tag` for a tag invalidation, `null` when a pattern or the
   * whole cache was invalidated. Local invalidations are reported before their deletes run.
   * Returns an unsubscribe function. Used by the database query cache so an in-flight read does
   * not store a result that a write has just invalidated.
   * @param listener - Called with the invalidated tag, or null for "everything"
   * @returns Function that removes the listener
   */
  onTagInvalidated(listener: (tag: string | null) => void): () => void {
    this.tagInvalidationListeners ??= new Set();
    this.tagInvalidationListeners.add(listener);
    return () => {
      this.tagInvalidationListeners?.delete(listener);
    };
  }

  async invalidatePatientCache(patientId: string, clinicId?: string): Promise<number> {
    // Ids are interpolated into globs: escape them so an id can never widen the pattern.
    const pattern = clinicId
      ? this.keyFactory.patient(escapeGlobLiteral(patientId), escapeGlobLiteral(clinicId), '*')
      : this.keyFactory.patient(escapeGlobLiteral(patientId), undefined, '*');
    let count = await this.invalidateCacheByPattern(pattern);

    // Also invalidate by patient tags to ensure mapping caches (like getPatientByUserId) are cleared
    count += await this.invalidateCacheByTag(`user:${patientId}`);
    count += await this.invalidateCacheByTag('user_patients');
    count += await this.invalidateCacheByTag('patients');

    return count;
  }

  async invalidateDoctorCache(doctorId: string, clinicId?: string): Promise<number> {
    const pattern = clinicId
      ? this.keyFactory.doctor(escapeGlobLiteral(doctorId), escapeGlobLiteral(clinicId), '*')
      : this.keyFactory.doctor(escapeGlobLiteral(doctorId), undefined, '*');
    return this.invalidateCacheByPattern(pattern);
  }

  /** Invalidate user data without scanning authentication/session namespaces for the user's id. */
  async invalidateUserDataCache(userId: string, clinicId?: string): Promise<number> {
    const id = escapeGlobLiteral(userId);
    const clinic = clinicId ? escapeGlobLiteral(clinicId) : '*';
    const roots = [
      `user:${id}:*`,
      `users:one:${id}:*`,
      `users:one:v5:${id}:*`,
      `users:one:v6:${id}:*`,
      `users:one:v7:${id}:*`,
      `users:one:v8:${id}:*`,
    ];
    let count = await this.invalidateCacheByTag(`user:${userId}`);
    count += await this.invalidateCacheByTag(`doctor:${userId}`);
    for (const root of roots) {
      for (const pattern of [root, `healthcare:${root}`, `clinic:${clinic}:${root}`]) {
        count += await this.invalidateCacheByPattern(pattern);
      }
    }
    return count;
  }

  async invalidateAppointmentCache(
    appointmentId: string,
    patientId?: string,
    doctorId?: string,
    clinicId?: string
  ): Promise<number> {
    // Tag sets are the hot path: every cached appointment read (HTTP lists / detail / upcoming,
    // the detail `appointment:<id>:detail`) is
    // registered in the tag sets below, so SMEMBERS + DEL reaches it without a keyspace SCAN.
    // The glob deletes only remain as the fallback for a write that does not know its clinic.
    const patterns: string[] = [];
    // Core tags every appointment write tags its cache entries with (see
    // appointments.controller.ts) — invalidating only `appointment:${id}` and
    // `clinic:${id}` left list/detail/upcoming views stale until TTL expiry.
    const tags = [
      `appointment:${appointmentId}`,
      'appointments',
      'appointment_data',
      'appointment_details',
      'patient_appointments',
      'upcoming_appointments',
    ];

    if (clinicId) {
      tags.push(`clinic:${clinicId}`, 'clinic_appointments');
    } else {
      patterns.push(this.keyFactory.appointment(escapeGlobLiteral(appointmentId), '*'));
      if (patientId) {
        patterns.push(this.keyFactory.patient(escapeGlobLiteral(patientId), undefined, '*'));
      }
    }

    if (patientId) {
      // The patient dashboard summary (PatientsService.getDashboardSummary) is tagged
      // `user:${patientId}` and composes appointment data — without this, completing
      // or cancelling an appointment left the dashboard's appointment fields stale
      // until the dashboard cache's own TTL expired. Same bug class as the payment
      // handoff staleness fixed earlier: an appointment write path that didn't bust
      // every cache tagged with that user.
      tags.push(`user:${patientId}`);
    }

    if (doctorId) {
      tags.push(`doctor:${doctorId}`, 'doctor_availability');
    }

    let invalidated = 0;
    for (const pattern of patterns) {
      invalidated += await this.invalidateCacheByPattern(pattern);
    }

    // With a clinic, collection tags (`appointments`, ...) only reach that clinic's lists plus
    // clinic-less entries instead of every clinic's (tag-scope.util.ts).
    invalidated += await this.invalidateCollectionTags(tags, clinicId);

    return invalidated;
  }

  /**
   * Invalidates `tags`, scoping collection tags (bare words such as `appointments`) to
   * `clinicId` when one is given. Entity tags (`appointment:<id>`, `user:<id>`) are unchanged;
   * without a clinic every tag is invalidated globally (previous behaviour).
   */
  async invalidateCollectionTags(tags: readonly string[], clinicId?: string): Promise<number> {
    let invalidated = 0;
    for (const tag of scopeInvalidationTags(tags, clinicId)) {
      invalidated += await this.invalidateCacheByTag(tag);
    }
    return invalidated;
  }

  /**
   * The upcoming-appointments reads (GET /appointments/upcoming and
   * /appointments/user/:userId/upcoming) store their entries under a key that carries the
   * clinic, caller, role and handler after the user id, so an exact
   * `appointments:upcoming:<userId>` pattern can never match them. They register the
   * `upcoming_appointments` tag, which is what is invalidated here (plus `user:<id>` for
   * service-level entries tagged with the user).
   */
  async invalidateUpcomingAppointmentsCache(userId: string): Promise<number> {
    let count = await this.invalidateCacheByTag('upcoming_appointments');
    count += await this.invalidateCacheByTag(`user:${userId}`);
    return count;
  }

  /**
   * This method removes all video-specific cache entries associated with a given appointmentId
   *
   * Invalidated:
   * - tag `appointment:{appointmentId}` (registered by every video read route:
   *   consultation status, recording, participants, analytics)
   * - pattern `*video:consultation:status:{appointmentId}:*` and the `details` twin. Entries
   *   written by the HealthcareCacheInterceptor look like
   *   `clinic:<clinicId>:video:consultation:status:<id>:<handler>[:<actor>]:q-<digest>`, so the
   *   pattern needs the leading `*` to reach the clinic prefix.
   *
   * @param appointmentId - The ID of the appointment whose video caches should be invalidated
   * @returns true on success, false on failure
   *
   * @description
   * This method is called after successful payment for video appointments to ensure
   * fresh appointment data is retrieved (specifically, updated payment status).
   * Handles errors gracefully by logging them without throwing exceptions,
   * ensuring cache invalidation failures don't disrupt payment processing workflows.
   *
   * @example
   * // Invalidate video cache after payment webhook
   * const success = await cacheService.invalidateVideoCacheForAppointment('apt-123');
   * if (success) {
   *   console.log('Video cache invalidated for appointment apt-123');
   * }
   */
  async invalidateVideoCacheForAppointment(appointmentId: string): Promise<boolean> {
    try {
      await this.loggingService.log(
        LogType.CACHE,
        LogLevel.DEBUG,
        `Invalidating video cache for appointment: ${appointmentId}`,
        'CacheService',
        { appointmentId }
      );

      // The tag index is the deterministic path (it does not depend on key layout); the
      // video-specific patterns (leading `*` for the clinic prefix) are the belt and braces.
      const tag = `appointment:${appointmentId}`;
      const steps: readonly InvalidationStep[] = [
        { label: `tag ${tag}`, run: (): Promise<number> => this.invalidateCacheByTag(tag) },
        ...[
          `*video:consultation:status:${escapeGlobLiteral(appointmentId)}:*`,
          `*video:consultation:details:${escapeGlobLiteral(appointmentId)}:*`,
        ].map(pattern => ({
          label: `pattern ${pattern}`,
          run: (): Promise<number> => this.invalidateCacheByPattern(pattern),
        })),
      ];

      let totalInvalidated = 0;
      for (const step of steps) {
        totalInvalidated += await this.runVideoInvalidationStep(appointmentId, step);
      }

      await this.loggingService.log(
        LogType.CACHE,
        LogLevel.DEBUG,
        `Video cache invalidation completed for appointment: ${appointmentId}`,
        'CacheService',
        { appointmentId, invalidatedKeysCount: totalInvalidated }
      );

      return true;
    } catch (error) {
      await this.loggingService.log(
        LogType.CACHE,
        LogLevel.WARN,
        `Error invalidating video cache for appointment: ${appointmentId}`,
        'CacheService',
        {
          appointmentId,
          error: error instanceof Error ? error.message : String(error),
        }
      );
      // Return false but don't throw - cache invalidation failures should not break payment processing
      return false;
    }
  }

  /** One failing step must not stop the remaining video invalidations (payment flow). */
  private async runVideoInvalidationStep(
    appointmentId: string,
    step: InvalidationStep
  ): Promise<number> {
    try {
      return await step.run();
    } catch (stepError) {
      await this.loggingService.log(
        LogType.CACHE,
        LogLevel.WARN,
        `Failed to invalidate video cache ${step.label}`,
        'CacheService',
        {
          appointmentId,
          step: step.label,
          error: stepError instanceof Error ? stepError.message : String(stepError),
        }
      );
      return 0;
    }
  }

  /**
   * GET /appointments/my-appointments stores its entries under a key that carries the caller,
   * clinic, filter digest and handler, so an exact `appointments:my:<userId>` pattern can never
   * match them. That read registers the `appointments` and `my_appointments` tags;
   * `patient_appointments` is what the write routes invalidate and is kept for entries
   * written under it.
   */
  async invalidateMyAppointmentsCache(userId: string): Promise<number> {
    let count = await this.invalidateCacheByTag('my_appointments');
    count += await this.invalidateCacheByTag('patient_appointments');
    count += await this.invalidateCacheByTag('appointments');
    count += await this.invalidateCacheByTag(`user:${userId}`);
    return count;
  }

  /**
   * Cached doctor availability of ONE clinic (keys `healthcare:doctor:<id>:clinic:<clinicId>:
   * location:...:availability:...`, plus the legacy `availability:<clinicId>:*`). Used when the
   * clinic's calendar changes (location hours, holidays, leave); other clinics are untouched.
   */
  async invalidateClinicAvailabilityCache(clinicId: string): Promise<number> {
    const id = escapeGlobLiteral(clinicId);
    if (!id) return 0;
    const patterns = [`*doctor:*:clinic:${id}:*availability*`, `availability:${id}:*`];
    let invalidated = 0;
    for (const pattern of patterns) {
      invalidated += await this.invalidateCacheByPattern(pattern);
    }
    return invalidated;
  }

  async invalidateClinicCache(clinicId: string): Promise<number> {
    const id = escapeGlobLiteral(clinicId);
    const patterns = [
      this.keyFactory.clinic(id, '*'),
      `clinic:${id}:*`,
      `clinic_locations:${id}:*`,
      `location:list:${id}:*`,
      `location:${id}:*`,
    ];

    let invalidated = 0;
    for (const pattern of patterns) {
      invalidated += await this.invalidateCacheByPattern(pattern);
    }

    return invalidated;
  }

  async clearPHICache(): Promise<number> {
    return this.invalidateCacheByTag('phi_data');
  }

  // ===== METRICS & MONITORING =====

  getCacheMetrics() {
    return this.metrics.getMetrics();
  }

  async getCacheMetricsAsync(): Promise<import('@core/types').CacheMetrics> {
    return this.getProvider().getCacheMetrics();
  }

  getCircuitBreakerState() {
    return this.circuitBreaker.getState();
  }

  // ===== KEY FACTORY ACCESS =====

  getKeyFactory(): CacheKeyFactory {
    return this.keyFactory;
  }

  // ===== OPTIONS BUILDER ACCESS =====

  static createOptionsBuilder(): CacheOptionsBuilder {
    return new CacheOptionsBuilder();
  }

  // ===== RATE LIMITING METHODS =====

  async isRateLimited(
    key: string,
    limit?: number,
    windowSeconds?: number,
    options: {
      burst?: number;
      cost?: number;
      bypassDev?: boolean;
    } = {}
  ): Promise<boolean> {
    try {
      return await this.getProvider().isRateLimited(key, limit, windowSeconds, options);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      if (!errorMessage.includes('circuit breaker')) {
        void this.loggingService.log(
          LogType.CACHE,
          LogLevel.WARN,
          'Rate limit check failed - failing open',
          'CacheService',
          { key, error: errorMessage }
        );
      }
      return false; // Fail open
    }
  }

  async getRateLimit(
    key: string,
    limit?: number,
    windowSeconds?: number
  ): Promise<{
    remaining: number;
    reset: number;
    total: number;
    used: number;
  }> {
    try {
      return await this.getProvider().getRateLimit(key, limit, windowSeconds);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      if (!errorMessage.includes('circuit breaker')) {
        void this.loggingService.log(
          LogType.CACHE,
          LogLevel.WARN,
          'Rate limit get failed',
          'CacheService',
          { key, error: errorMessage }
        );
      }
      return {
        remaining: limit || 999999,
        reset: 0,
        total: limit || 999999,
        used: 0,
      };
    }
  }

  async clearRateLimit(key: string): Promise<void> {
    return this.getProvider().clearRateLimit(key);
  }

  updateRateLimits(type: string, config: { limit: number; window: number }): Promise<void> {
    return this.getProvider().updateRateLimits(type, config);
  }

  getRateLimitConfig(type?: string): unknown {
    return this.getProvider().getRateLimitConfig(type);
  }

  // ===== HEALTH AND MONITORING =====

  /**
   * Health check using optimized health monitor
   * Uses dedicated health check with timeout protection and caching
   */
  async healthCheck(): Promise<boolean> {
    const healthStatus = await this.healthMonitor.getHealthStatus();
    return healthStatus.healthy;
  }

  /**
   * Get health status with latency
   * Uses optimized health monitor for real-time status
   */
  async getHealthStatus(): Promise<[boolean, number]> {
    const healthStatus = await this.healthMonitor.getHealthStatus();
    return [healthStatus.healthy, healthStatus.connection.latency || 0];
  }

  async getCacheStats(): Promise<{ hits: number; misses: number }> {
    return this.getProvider().getCacheStats();
  }

  async getCacheHealth(): Promise<{
    status: 'healthy' | 'warning' | 'critical';
    memoryUsage: number;
    hitRate: number;
    connectionStatus: boolean;
    lastHealthCheck: Date;
  }> {
    try {
      const connectionStatus = await this.getProvider().isHealthy();
      const stats = await this.getProvider().getCacheStats();
      const hitRate = stats.hits / (stats.hits + stats.misses) || 0;

      let status: 'healthy' | 'warning' | 'critical' = 'healthy';
      if (hitRate < 0.7) status = 'warning';
      if (hitRate < 0.5 || !connectionStatus) status = 'critical';

      return {
        status,
        memoryUsage: 0,
        hitRate,
        connectionStatus,
        lastHealthCheck: new Date(),
      };
    } catch (error) {
      await this.loggingService.log(
        LogType.ERROR,
        LogLevel.ERROR,
        'Cache health check failed',
        'CacheService',
        { error: error instanceof Error ? error.message : 'Unknown error' }
      );
      return {
        status: 'critical',
        memoryUsage: 0,
        hitRate: 0,
        connectionStatus: false,
        lastHealthCheck: new Date(),
      };
    }
  }

  /**
   * Admin tooling. By default sessions, lockouts, the audit trail, rate limiter state and the tag
   * indexes are NOT cleared. `includeProtected` is the explicit opt-in to clear those as well.
   */
  async clearAllCache(options: { readonly includeProtected?: boolean } = {}): Promise<number> {
    const cleared = options.includeProtected
      ? await this.clearProtectedByPattern('*')
      : await this.getProvider().clearAllCache();
    if (this.enableL1 && this.l1CacheService) {
      this.l1CacheService.clear();
    }
    if (cleared > 0) {
      await this.broadcastCacheInvalidation('clear');
    }
    return cleared;
  }

  /** Admin tooling; see {@link clearAllCache} for `includeProtected`. Throws when the delete fails. */
  async clearCache(
    pattern?: string,
    options: { readonly includeProtected?: boolean } = {}
  ): Promise<number> {
    const effectivePattern = pattern || '*';
    this.notifyTagInvalidated(null);
    const cleared = options.includeProtected
      ? await this.clearProtectedByPattern(effectivePattern)
      : await this.getProvider().clearByPattern(effectivePattern);
    if (this.enableL1 && this.l1CacheService) {
      this.l1CacheService.clear();
    }
    if (cleared > 0) {
      await this.broadcastCacheInvalidation('pattern', effectivePattern);
    }
    return cleared;
  }

  private async clearProtectedByPattern(pattern: string): Promise<number> {
    const provider = this.getProvider();
    if (!canClearProtectedPatterns(provider)) {
      throw new HealthcareError(
        ErrorCode.CACHE_OPERATION_FAILED,
        'The active cache provider cannot clear protected cache namespaces',
        undefined,
        { pattern },
        'CacheService.clearProtectedByPattern'
      );
    }
    return provider.clearByPatternAllowProtected(pattern);
  }

  async resetCacheStats(): Promise<void> {
    return this.getProvider().resetCacheStats();
  }

  async getCacheDebug(): Promise<unknown> {
    return this.getProvider().getCacheDebug();
  }

  // ===== SECURITY AND AUDIT =====

  async trackSecurityEvent(identifier: string, eventType: string, details: unknown): Promise<void> {
    return this.getProvider().trackSecurityEvent(identifier, eventType, details);
  }

  async getSecurityEvents(identifier: string, limit?: number): Promise<unknown[]> {
    return this.getProvider().getSecurityEvents(identifier, limit);
  }

  async clearSecurityEvents(identifier: string): Promise<void> {
    return this.getProvider().clearSecurityEvents(identifier);
  }

  // ===== BATCH OPERATIONS =====

  async batchGet<T>(keys: string[]): Promise<Map<string, T | null>> {
    return this.cacheRepository.getMultiple<T>(keys);
  }

  async batchSet<T>(keyValuePairs: Array<{ key: string; value: T; ttl?: number }>): Promise<void> {
    await this.cacheRepository.setMultiple(keyValuePairs);
  }

  async batchDelete(keys: string[]): Promise<number> {
    return this.cacheRepository.deleteMultiple(keys);
  }

  async delete(key: string): Promise<boolean> {
    // Delete from L2 (distributed cache)
    const deleted = await this.cacheRepository.delete(key);

    // Delete from L1 (in-memory cache)
    if (this.enableL1 && this.l1CacheService) {
      this.l1CacheService.delete(key);
    }

    return deleted;
  }

  // ===== HASH OPERATIONS =====

  async hSet(key: string, field: string, value: string): Promise<number> {
    return this.getProvider().hSet(key, field, value);
  }

  async hGet(key: string, field: string): Promise<string | null> {
    return this.getProvider().hGet(key, field);
  }

  async hDel(key: string, field: string): Promise<number> {
    return this.getProvider().hDel(key, field);
  }

  async hGetAll(key: string): Promise<Record<string, string>> {
    return this.getProvider().hGetAll(key);
  }

  async hincrby(key: string, field: string, increment: number): Promise<number> {
    return this.getProvider().hincrby(key, field, increment);
  }

  // ===== SET OPERATIONS =====

  async sAdd(key: string, ...members: string[]): Promise<number> {
    return this.getProvider().sAdd(key, ...members);
  }

  async sMembers(key: string): Promise<string[]> {
    return this.getProvider().sMembers(key);
  }

  async sRem(key: string, ...members: string[]): Promise<number> {
    return this.getProvider().sRem(key, ...members);
  }

  async sCard(key: string): Promise<number> {
    return this.getProvider().sCard(key);
  }

  // ===== LIST OPERATIONS =====

  async lRange(key: string, start: number, stop: number): Promise<string[]> {
    return this.getProvider().lRange(key, start, stop);
  }

  async lLen(key: string): Promise<number> {
    return this.getProvider().lLen(key);
  }

  async rPush(key: string, ...values: string[]): Promise<number> {
    try {
      return this.getProvider().rPush(key, ...values);
    } catch (error) {
      // Handle case where provider is not initialized yet (during bootstrap)
      const errorMessage = error instanceof Error ? error.message : String(error);
      if (errorMessage.includes('not initialized') || errorMessage.includes('providerFactory')) {
        // Silently fail during bootstrap - cache will be available after onModuleInit
        return 0;
      }
      throw error;
    }
  }

  async lTrim(key: string, start: number, stop: number): Promise<string> {
    try {
      return this.getProvider().lTrim(key, start, stop);
    } catch (error) {
      // Handle case where provider is not initialized yet (during bootstrap)
      const errorMessage = error instanceof Error ? error.message : String(error);
      if (errorMessage.includes('not initialized') || errorMessage.includes('providerFactory')) {
        // Silently fail during bootstrap - cache will be available after onModuleInit
        return 'OK';
      }
      throw error;
    }
  }

  /** See IAdvancedCacheProvider.trimExpiredListEntries (server-side age-based list trim). */
  async trimExpiredListEntries(key: string, options: IListTrimOptions): Promise<IListTrimResult> {
    try {
      return await this.getProvider().trimExpiredListEntries(key, options);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      if (errorMessage.includes('not initialized') || errorMessage.includes('providerFactory')) {
        // During bootstrap the provider is not ready yet; the next retention pass retries.
        return { examined: 0, removed: 0, done: true };
      }
      throw error;
    }
  }

  // ===== SORTED SET OPERATIONS =====

  async zadd(key: string, score: number, member: string): Promise<number> {
    return this.getProvider().zadd(key, score, member);
  }

  async zcard(key: string): Promise<number> {
    return this.getProvider().zcard(key);
  }

  async zrevrange(key: string, start: number, stop: number): Promise<string[]> {
    return this.getProvider().zrevrange(key, start, stop);
  }

  async zrangebyscore(key: string, min: string | number, max: string | number): Promise<string[]> {
    return this.getProvider().zrangebyscore(key, min, max);
  }

  async zremrangebyscore(key: string, min: number, max: number): Promise<number> {
    return this.getProvider().zremrangebyscore(key, min, max);
  }

  // ===== PUB/SUB OPERATIONS =====

  async publish(channel: string, message: string): Promise<number> {
    return this.getProvider().publish(channel, message);
  }

  async subscribe(channel: string, callback: (message: string) => void): Promise<void> {
    return this.getProvider().subscribe(channel, callback);
  }

  // ===== UTILITY OPERATIONS =====

  async expireAt(key: string, timestamp: number): Promise<number> {
    return this.getProvider().expireAt(key, timestamp);
  }

  async incr(key: string): Promise<number> {
    return this.getProvider().incr(key);
  }

  async keys(pattern: string): Promise<string[]> {
    return this.getProvider().keys(pattern);
  }

  async multi(
    commands: Array<{ command: string; args: unknown[] }>
  ): Promise<Array<[Error | null, unknown]>> {
    return this.getProvider().multi(commands);
  }

  async retryOperation<T>(operation: () => Promise<T>): Promise<T> {
    return this.getProvider().retryOperation(operation);
  }

  async ping(): Promise<string> {
    return this.getProvider().ping();
  }

  // ===== CACHE WARMING =====

  async warmClinicCache(clinicId: string): Promise<void> {
    await this.loggingService.log(
      LogType.CACHE,
      LogLevel.INFO,
      'Starting cache warming for clinic',
      'CacheService',
      { clinicId }
    );

    try {
      const clinicInfoKey = this.keyFactory.clinic(clinicId, 'info');
      await this.set(
        clinicInfoKey,
        {
          id: clinicId,
          name: 'Clinic',
          status: 'active',
        },
        this.getConfig().clinicDataTTL
      );

      // Don't seed with empty array — the doctors list will be populated
      // by the first request and cached correctly. Seeding [] here would
      // cause a stale-empty cache bug similar to the one fixed in the
      // cache interceptor.

      await this.loggingService.log(
        LogType.CACHE,
        LogLevel.INFO,
        'Cache warming completed for clinic',
        'CacheService',
        { clinicId }
      );
    } catch (error) {
      await this.loggingService.log(
        LogType.ERROR,
        LogLevel.ERROR,
        'Cache warming failed for clinic',
        'CacheService',
        {
          clinicId,
          error: error instanceof Error ? error.message : 'Unknown error',
        }
      );
      throw error;
    }
  }

  /**
   * Warm healthcare-specific caches
   * This method is a convenience wrapper that delegates to CacheWarmingService
   * For comprehensive warming, use CacheWarmingService directly
   *
   * @param clinicId - Clinic ID to warm caches for
   */
  async warmHealthcareCache(clinicId: string): Promise<void> {
    await this.loggingService.log(
      LogType.CACHE,
      LogLevel.INFO,
      'Healthcare cache warming initiated',
      'CacheService',
      { clinicId }
    );

    // Delegate to warmClinicCache which handles healthcare-specific warming
    await this.warmClinicCache(clinicId);

    await this.loggingService.log(
      LogType.CACHE,
      LogLevel.INFO,
      'Healthcare cache warming completed',
      'CacheService',
      { clinicId }
    );
  }
}
