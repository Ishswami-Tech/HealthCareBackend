/// <reference types="jest" />
/**
 * Server-side age-based list trim (BaseCacheClientService.trimExpiredListEntries).
 *
 * Used by log retention instead of reading the whole 5 MB `logs` list into the API process. The
 * script runs on the cache server; these tests pin the arguments it receives, the cutoff format,
 * the reply mapping and the failure behaviour (thrown, so retention can report it, unlike the
 * plain list commands).
 */

import type Redis from 'ioredis';

import { HealthcareError } from '@core/errors';
import {
  TRIM_EXPIRED_LIST_ENTRIES_SCRIPT,
  buildListTrimArgs,
  parseListTrimReply,
  toListTrimCutoff,
} from '@infrastructure/cache/utils/list-trim.util';
import { PREFIX, TestCacheClient } from './support/fake-cache-server';

jest.mock('@config/config.service', () => ({ ConfigService: class ConfigService {} }));

function setup(options: { status?: string; evalResult?: unknown; evalError?: Error } = {}) {
  const evalMock = options.evalError
    ? jest.fn().mockRejectedValue(options.evalError)
    : jest.fn().mockResolvedValue(options.evalResult ?? [0, 0, 1]);
  const client = { status: options.status ?? 'ready', eval: evalMock } as unknown as Redis;
  const logger = { log: jest.fn().mockResolvedValue(undefined) };
  return { service: new TestCacheClient(PREFIX, client, logger), evalMock };
}

const RULES = {
  cutoffIso: '2026-11-25T05:05:17.000Z',
  markerCutoffIso: '2026-11-28T01:05:17.000Z',
  markers: ['health check', 'Heartbeat'],
  start: 0,
  maxEntries: 500,
};

describe('toListTrimCutoff', () => {
  it('turns an ISO-8601 UTC timestamp into YYYYMMDDhhmmss', () => {
    expect(toListTrimCutoff('2026-11-28T05:05:17.517Z')).toBe('20261128050517');
    expect(toListTrimCutoff('2026-01-02T03:04:05Z')).toBe('20260102030405');
  });

  it('rejects anything that is not an ISO-8601 UTC timestamp', () => {
    expect(toListTrimCutoff('2026-11-28T05:05:17+05:30')).toBeNull();
    expect(toListTrimCutoff('2026-11-28')).toBeNull();
    expect(toListTrimCutoff('not a date')).toBeNull();
  });
});

describe('buildListTrimArgs', () => {
  it('builds the script arguments with lower-case markers', () => {
    expect(
      buildListTrimArgs({
        cutoffIso: '2026-11-25T05:05:17.000Z',
        markerCutoffIso: '2026-11-28T01:05:17.000Z',
        markers: ['Heartbeat', ''],
        start: 2.9,
        maxEntries: 500,
      })
    ).toEqual(['20261125050517', '20261128010517', 2, 500, 'heartbeat']);
  });

  it('rejects invalid cutoffs and windows', () => {
    const base = { cutoffIso: '2026-11-25T05:05:17.000Z', start: 0, maxEntries: 500 };
    expect(buildListTrimArgs(base)).toEqual(['20261125050517', '', 0, 500]);
    expect(buildListTrimArgs({ ...base, cutoffIso: 'soon' })).toBeNull();
    expect(buildListTrimArgs({ ...base, markerCutoffIso: '2026-11-28' })).toBeNull();
    expect(buildListTrimArgs({ ...base, start: -1 })).toBeNull();
    expect(buildListTrimArgs({ ...base, maxEntries: 0 })).toBeNull();
    expect(buildListTrimArgs({ ...base, maxEntries: Number.NaN })).toBeNull();
  });
});

describe('parseListTrimReply', () => {
  it('maps the three-number reply and rejects anything else', () => {
    expect(parseListTrimReply([500, 12, 0])).toEqual({ examined: 500, removed: 12, done: false });
    expect(parseListTrimReply([3, 0, 1])).toEqual({ examined: 3, removed: 0, done: true });
    expect(parseListTrimReply([1, 2])).toBeNull();
    expect(parseListTrimReply(['1', 2, 3])).toBeNull();
    expect(parseListTrimReply('OK')).toBeNull();
  });
});

describe('TRIM_EXPIRED_LIST_ENTRIES_SCRIPT', () => {
  it('inspects one window, removes through tombstones and never rewrites the list', () => {
    const script = TRIM_EXPIRED_LIST_ENTRIES_SCRIPT;
    expect(script).toContain("redis.call('LRANGE', KEYS[1], start, start + limit - 1)");
    expect(script).toContain("redis.call('LSET', KEYS[1], start + i - 1, tombstone)");
    expect(script).toContain("redis.call('LREM', KEYS[1], 0, tombstone)");
    expect(script).not.toMatch(/'DEL'|'RPUSH'|'LPUSH'|'LTRIM'/);
    // Only the declared key is touched (Dragonfly rejects undeclared keys).
    expect(script.match(/KEYS\[\d+\]/g)?.every(match => match === 'KEYS[1]')).toBe(true);
  });

  it('uses a NUL-prefixed tombstone, which no JSON log entry can equal', () => {
    // The TS source holds `\\0`, so the Lua source holds the escape `\0` (a NUL byte in Lua).
    expect(TRIM_EXPIRED_LIST_ENTRIES_SCRIPT).toContain(
      "local tombstone = '\\0list-trim-tombstone'"
    );
    expect(JSON.stringify({ message: '\u0000list-trim-tombstone' })).not.toContain('\u0000');
  });

  it('compares times as numbers and keeps entries whose age cannot be read', () => {
    const script = TRIM_EXPIRED_LIST_ENTRIES_SCRIPT;
    expect(script).toContain('local stamp = tonumber(y .. mo .. d .. h .. mi .. s)');
    expect(script).toContain('if stamp >= horizon then');
    // An unreadable entry is neither removed nor a reason to stop.
    expect(script).toMatch(/local remove = false\n\s+if y ~= nil then/);
  });

  it('matches how LoggingService serialises an entry (timestamp is the last key)', () => {
    const pattern = /"timestamp":"(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})[.\d]*Z"}$/;
    const at = new Date('2026-11-28T05:05:17.517Z');
    const serialised = JSON.stringify({
      id: 'x',
      type: 'SYSTEM',
      level: 'INFO',
      message: 'm',
      context: 'c',
      metadata: { timestamp: at.toISOString(), nested: { timestamp: '1999-01-01T00:00:00.000Z' } },
      timestamp: at.toISOString(),
    });

    expect(pattern.exec(serialised)?.slice(1, 7).join('')).toBe('20261128050517');
  });
});

describe('BaseCacheClientService.trimExpiredListEntries()', () => {
  it('runs the script on the list key with converted cutoffs, the window and lower-case markers', async () => {
    const { service, evalMock } = setup({ evalResult: [500, 42, 0] });

    await expect(service.trimExpiredListEntries('logs', RULES)).resolves.toEqual({
      examined: 500,
      removed: 42,
      done: false,
    });
    expect(evalMock).toHaveBeenCalledWith(
      TRIM_EXPIRED_LIST_ENTRIES_SCRIPT,
      1,
      'logs',
      '20261125050517',
      '20261128010517',
      0,
      500,
      'health check',
      'heartbeat'
    );
  });

  it('sends an empty marker cutoff and no markers when only the general cutoff is given', async () => {
    const { service, evalMock } = setup({ evalResult: [3, 3, 1] });

    await expect(
      service.trimExpiredListEntries('logs', {
        cutoffIso: RULES.cutoffIso,
        start: 7,
        maxEntries: 50,
      })
    ).resolves.toEqual({ examined: 3, removed: 3, done: true });
    expect(evalMock).toHaveBeenCalledWith(
      TRIM_EXPIRED_LIST_ENTRIES_SCRIPT,
      1,
      'logs',
      '20261125050517',
      '',
      7,
      50
    );
  });

  it('does nothing and reports done while the client is not connected', async () => {
    const { service, evalMock } = setup({ status: 'connecting' });

    await expect(service.trimExpiredListEntries('logs', RULES)).resolves.toEqual({
      examined: 0,
      removed: 0,
      done: true,
    });
    expect(evalMock).not.toHaveBeenCalled();
  });

  it('refuses invalid cutoffs or windows without touching the cache', async () => {
    const { service, evalMock } = setup();

    for (const bad of [
      { ...RULES, cutoffIso: 'yesterday' },
      { ...RULES, markerCutoffIso: '2026-11-28' },
      { ...RULES, start: -1 },
      { ...RULES, maxEntries: 0 },
    ]) {
      await expect(service.trimExpiredListEntries('logs', bad)).rejects.toBeInstanceOf(
        HealthcareError
      );
    }
    expect(evalMock).not.toHaveBeenCalled();
  });

  it('throws on an unexpected reply instead of guessing', async () => {
    const { service } = setup({ evalResult: 'OK' });

    await expect(service.trimExpiredListEntries('logs', RULES)).rejects.toBeInstanceOf(
      HealthcareError
    );
  });

  it('throws when the script fails, instead of hiding it', async () => {
    const { service } = setup({ evalError: new Error('NOSCRIPT') });

    await expect(service.trimExpiredListEntries('logs', RULES)).rejects.toBeInstanceOf(
      HealthcareError
    );
  });
});
