/**
 * Reads and retention of the Logger UI ring buffer (`logs` list in the cache).
 *
 * The list holds up to 10,000 serialised log entries (~5 MB), appended in time order and capped
 * with LTRIM on every flush. Both helpers keep any single cache reply small: the API process has
 * one shared cache connection, and a multi-megabyte reply makes every other command on it wait
 * (traces: 0.4-0.8 s stalls of unrelated requests, up to the 5 s command timeout).
 */

import type { IAdvancedCacheProvider, ILogRetentionRules, ILogRingBufferLimits } from '@core/types';

/** Entries per cache round trip (~270 KB of log JSON). */
export const LOG_RING_BUFFER_CHUNK = 500;
/** Size cap of the ring buffer (the LTRIM in LoggingService.flushLogWriteBuffer). */
export const LOG_RING_BUFFER_MAX_ENTRIES = 10_000;

/**
 * Applies the retention rules to the list, one atomic server-side window of at most `chunk`
 * entries per call, starting at the oldest entry, until the cache reports that the rest of the
 * list holds nothing expired. Kept entries stay in place, so the next window starts after them.
 * At most `maxEntries / chunk + 1` calls are made (see ILogRingBufferLimits). Returns the number of entries removed.
 */
export async function trimExpiredLogEntries(
  cache: Pick<IAdvancedCacheProvider, 'trimExpiredListEntries'>,
  key: string,
  rules: ILogRetentionRules,
  limits: ILogRingBufferLimits = {}
): Promise<number> {
  const chunk = limits.chunk ?? LOG_RING_BUFFER_CHUNK;
  const maxEntries = limits.maxEntries ?? LOG_RING_BUFFER_MAX_ENTRIES;
  const maxCalls = Math.ceil(maxEntries / chunk) + 1;
  let start = 0;
  let removed = 0;
  for (let call = 0; call < maxCalls; call += 1) {
    const result = await cache.trimExpiredListEntries(key, {
      cutoffIso: rules.cutoffIso,
      markerCutoffIso: rules.markerCutoffIso,
      markers: rules.markers,
      start,
      maxEntries: chunk,
    });
    removed += result.removed;
    start += Math.max(0, result.examined - result.removed);
    if (result.done || result.examined === 0) {
      break;
    }
  }
  return removed;
}

/**
 * Every entry of the list in list order (oldest first, like `LRANGE 0 -1`), read in slices of
 * `chunk` entries from the tail (negative indexes). Reading from the tail keeps the read correct
 * while other replicas write: an RPUSH between two slices only shifts the next slice onto entries
 * already read (dropped here as duplicates; every entry carries a unique id, so equal strings are
 * the same entry), and a head LTRIM does not move negative indexes at all. `maxEntries * 2`
 * positions bound the loop in case of a very high write rate; it normally ends at the first short
 * slice.
 */
export async function readLogList(
  cache: Pick<IAdvancedCacheProvider, 'lRange'>,
  key: string,
  limits: ILogRingBufferLimits = {}
): Promise<string[]> {
  const chunk = limits.chunk ?? LOG_RING_BUFFER_CHUNK;
  const maxEntries = limits.maxEntries ?? LOG_RING_BUFFER_MAX_ENTRIES;
  const seen = new Set<string>();
  const newestFirst: string[] = [];
  for (let offset = 0; offset < maxEntries * 2; offset += chunk) {
    const slice = (await cache.lRange(key, -(offset + chunk), -(offset + 1))) || [];
    for (let i = slice.length - 1; i >= 0; i -= 1) {
      const entry = slice[i];
      if (entry !== undefined && !seen.has(entry)) {
        seen.add(entry);
        newestFirst.push(entry);
      }
    }
    if (slice.length < chunk) {
      break;
    }
  }
  return newestFirst.reverse();
}
