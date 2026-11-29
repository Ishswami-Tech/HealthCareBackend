import type { IListTrimOptions, IListTrimResult } from '@core/types';

/**
 * Age-based removal of entries from a time-ordered list, done on the cache server.
 *
 * Used for the Logger UI ring buffer (`logs`). Its old retention pass read the whole list
 * (10,000 entries, ~5 MB) into the API process, filtered it and wrote it back (DEL + RPUSH). On
 * the single shared cache connection every other command queued behind that multi-megabyte reply
 * (traces: 0.4-0.8 s stalls, up to the 5 s command timeout). This script applies the same rules to
 * one window of the list per call, on the server, and returns three numbers.
 *
 * Rules (the old pass's rules):
 * - an entry older than the cutoff (ARGV[1]) is removed;
 * - an entry containing one of the markers (ARGV[5..], lower case, matched case-insensitively
 *   against the whole entry) is removed once older than the marker cutoff (ARGV[2], optional);
 * - an entry whose age cannot be read is kept, and the walk goes on past it.
 *
 * The list is appended in time order, so the walk ends at the first entry newer than both cutoffs:
 * nothing from there on can be removed. An entry's age is its final top-level
 * `"timestamp":"<ISO-8601 UTC>"` field (how LoggingService serialises entries: `timestamp` is the
 * last key). Times are compared as YYYYMMDDhhmmss numbers (second precision; an entry in the cutoff
 * second is kept), so the server's collation locale plays no part.
 *
 * Removal: each removed entry is overwritten in place (LSET, by its index in this window) with a
 * tombstone, then one LREM drops the tombstones. The decision and the removal happen in one atomic
 * script, so another replica's RPUSH / LTRIM cannot make it remove a different entry. The tombstone
 * starts with a NUL byte, which a JSON entry can never contain (JSON.stringify escapes control
 * characters), so LREM never matches a real entry.
 *
 * KEYS[1] = list key. ARGV[1] = cutoff, ARGV[2] = marker cutoff or '' (both YYYYMMDDhhmmss),
 * ARGV[3] = index of the first entry to inspect, ARGV[4] = max entries to inspect, ARGV[5..] =
 * markers. Returns { examined, removed, done } where done = 1 when the walk reached an entry newer
 * than both cutoffs or the end of the list.
 */
export const TRIM_EXPIRED_LIST_ENTRIES_SCRIPT = `
local cutoff = tonumber(ARGV[1])
local markerCutoff = tonumber(ARGV[2])
local start = tonumber(ARGV[3])
local limit = tonumber(ARGV[4])
if cutoff == nil or start == nil or limit == nil or start < 0 or limit < 1 then
  return {0, 0, 1}
end
local horizon = cutoff
if markerCutoff ~= nil and markerCutoff > horizon then
  horizon = markerCutoff
end
local tombstone = '\\0list-trim-tombstone'
local entries = redis.call('LRANGE', KEYS[1], start, start + limit - 1)
local examined = 0
local removed = 0
local done = 0
for i = 1, #entries do
  local entry = entries[i]
  local y, mo, d, h, mi, s = string.match(entry,
    '"timestamp":"(%d%d%d%d)%-(%d%d)%-(%d%d)T(%d%d):(%d%d):(%d%d)[%.%d]*Z"}$')
  local remove = false
  if y ~= nil then
    local stamp = tonumber(y .. mo .. d .. h .. mi .. s)
    if stamp >= horizon then
      done = 1
      break
    end
    if stamp < cutoff then
      remove = true
    elseif markerCutoff ~= nil and stamp < markerCutoff and #ARGV >= 5 then
      local text = string.lower(entry)
      for m = 5, #ARGV do
        if string.find(text, ARGV[m], 1, true) then
          remove = true
          break
        end
      end
    end
  end
  examined = i
  if remove then
    redis.call('LSET', KEYS[1], start + i - 1, tombstone)
    removed = removed + 1
  end
end
if removed > 0 then
  redis.call('LREM', KEYS[1], 0, tombstone)
end
if #entries < limit then
  done = 1
end
return {examined, removed, done}
`;

/**
 * The script's ARGV for `options` (cutoffs as YYYYMMDDhhmmss, window, lower-case markers), or null
 * when a cutoff is not an ISO-8601 UTC timestamp or the window is not a valid index range.
 */
export function buildListTrimArgs(options: IListTrimOptions): Array<string | number> | null {
  const cutoff = toListTrimCutoff(options.cutoffIso);
  const markerCutoff =
    options.markerCutoffIso === undefined ? '' : toListTrimCutoff(options.markerCutoffIso);
  const start = Math.floor(options.start);
  const limit = Math.floor(options.maxEntries);
  if (cutoff === null || markerCutoff === null) {
    return null;
  }
  if (!Number.isFinite(start) || start < 0 || !Number.isFinite(limit) || limit < 1) {
    return null;
  }
  const markers = (options.markers ?? []).map(marker => marker.toLowerCase()).filter(Boolean);
  return [cutoff, markerCutoff, start, limit, ...markers];
}

/**
 * The script's `{ examined, removed, done }` reply, or null when the reply has another shape.
 */
export function parseListTrimReply(reply: unknown): IListTrimResult | null {
  if (!Array.isArray(reply) || reply.length !== 3) {
    return null;
  }
  const values: readonly unknown[] = reply;
  const [examined, removed, done] = values;
  if (typeof examined !== 'number' || typeof removed !== 'number' || typeof done !== 'number') {
    return null;
  }
  return { examined, removed, done: done !== 0 };
}

/**
 * `2026-11-28T05:05:17.517Z` -> `20261128050517` (the script's cutoff format), or null when the
 * value is not an ISO-8601 UTC timestamp.
 */
export function toListTrimCutoff(cutoffIso: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?Z$/.exec(cutoffIso);
  if (!match) {
    return null;
  }
  return match.slice(1, 7).join('');
}
