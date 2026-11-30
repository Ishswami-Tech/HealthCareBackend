/// <reference types="jest" />

import { BadRequestException, HttpStatus, NotFoundException } from '@nestjs/common';
import type { CacheService } from '@infrastructure/cache/cache.service';
import type { DatabaseService } from '@infrastructure/database';
import type { LoggingService } from '@infrastructure/logging';
import type { PrismaDelegateArgs } from '@core/types/prisma.types';
import { HealthcareError } from '@core/errors/healthcare-error.class';
import type { HealthLibraryPostResponse } from '@dtos/health-library.dto';
import type { GoogleTranslateClient } from '@services/health-library/google-translate.client';
import {
  HealthLibraryTranslationService,
  contentHash,
} from '@services/health-library/health-library-translation.service';
import { toHealthLibraryResponse } from '@services/health-library/health-library.mapper';
import type {
  HealthLibraryPostRow,
  HealthLibraryTranslationRow,
} from '@services/health-library/health-library.types';
import { createFakeCache } from './health-library.fake-cache';
import type { FakeCache } from './health-library.fake-cache';
import {
  CLINIC_ID,
  DOCTOR,
  POST_ID,
  createHarness,
  createStatefulHarness,
  makeRow,
} from './health-library.test-utils';

const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) {
    await flush();
  }
};

interface Harness {
  service: HealthLibraryTranslationService;
  posts: HealthLibraryPostRow[];
  rows: HealthLibraryTranslationRow[];
  translate: jest.Mock<Promise<string[]>, [readonly string[], string, string]>;
  enabled: { value: boolean };
  cache: FakeCache;
  findMany: jest.Mock;
  log: jest.Mock;
}

function setup(posts: HealthLibraryPostRow[] = [makeRow({ language: 'mr' })]): Harness {
  const rows: HealthLibraryTranslationRow[] = [];
  const enabled = { value: true };
  const translate = jest.fn((texts: readonly string[], _source: string, target: string) =>
    Promise.resolve(texts.map(text => (text ? `${target}:${text}` : '')))
  );
  const matches = (row: HealthLibraryTranslationRow, where: PrismaDelegateArgs): boolean => {
    const postId = where['postId'] as string | { in: string[] };
    const okPost =
      typeof postId === 'string' ? row.postId === postId : postId.in.includes(row.postId);
    return okPost && (where['language'] === undefined || row.language === where['language']);
  };
  const findMany = jest.fn((args: PrismaDelegateArgs) =>
    Promise.resolve(rows.filter(row => matches(row, args['where'] as PrismaDelegateArgs)))
  );
  const client = {
    healthLibraryPost: {
      findFirst: (args: PrismaDelegateArgs) => {
        const where = args['where'] as { id: string; clinicId: string };
        return Promise.resolve(
          posts.find(post => post.id === where.id && post.clinicId === where.clinicId) ?? null
        );
      },
    },
    healthLibraryPostTranslation: {
      findMany,
      upsert: (args: PrismaDelegateArgs) => {
        const key = (args['where'] as { postId_language: { postId: string; language: string } })
          .postId_language;
        const index = rows.findIndex(
          row => row.postId === key.postId && row.language === key.language
        );
        const now = new Date('2026-11-30T00:00:00.000Z');
        if (index >= 0) {
          const updated = { ...rows[index], ...(args['update'] as object), updatedAt: now };
          rows[index] = updated as HealthLibraryTranslationRow;
          return Promise.resolve(rows[index]);
        }
        const created = {
          id: `tr-${rows.length + 1}`,
          ...(args['create'] as object),
          createdAt: now,
          updatedAt: now,
        } as HealthLibraryTranslationRow;
        rows.push(created);
        return Promise.resolve(created);
      },
    },
  };
  const database = {
    executeHealthcareRead: <T>(op: (c: typeof client) => Promise<T>): Promise<T> => op(client),
    executeHealthcareWrite: <T>(op: (c: typeof client) => Promise<T>): Promise<T> => op(client),
  };
  const log = jest.fn().mockResolvedValue(undefined);
  const cache = createFakeCache();
  const service = new HealthLibraryTranslationService(
    database as unknown as DatabaseService,
    { log } as unknown as LoggingService,
    cache as unknown as CacheService,
    {
      isEnabled: () => enabled.value,
      translate,
    } as unknown as GoogleTranslateClient
  );
  return { service, posts, rows, translate, enabled, cache, findMany, log };
}

function response(row: HealthLibraryPostRow): HealthLibraryPostResponse {
  return toHealthLibraryResponse(row, false);
}

function storedTranslation(
  post: HealthLibraryPostRow,
  overrides: Partial<HealthLibraryTranslationRow> = {}
): HealthLibraryTranslationRow {
  return {
    id: 'tr-x',
    postId: post.id,
    clinicId: post.clinicId,
    language: 'en',
    title: 'Translated title',
    summary: 'Translated summary',
    sections: [{ heading: 'H', body: 'B' }],
    whenToSeeDoctor: null,
    source: 'MACHINE',
    sourceHash: contentHash(post),
    createdAt: new Date('2026-11-01T00:00:00.000Z'),
    updatedAt: new Date('2026-11-01T00:00:00.000Z'),
    ...overrides,
  };
}

describe('contentHash', () => {
  it('changes when anything translated (or the language) changes, not otherwise', () => {
    const post = makeRow();
    const edited: HealthLibraryPostRow = { ...post, viewCount: 99, tab: 'GUIDES' };
    const same = contentHash(edited);
    expect(same).toBe(contentHash(post));
    expect(contentHash({ ...post, title: 'x' })).not.toBe(same);
    expect(contentHash({ ...post, language: 'hi' })).not.toBe(same);
    expect(contentHash({ ...post, sections: [{ heading: 'a', body: 'b' }] })).not.toBe(same);
  });
});

describe('HealthLibraryTranslationService.localize', () => {
  it('returns posts untouched when no language is asked for or it is the original', async () => {
    const h = setup();
    const post = response(h.posts[0] as HealthLibraryPostRow);
    expect(await h.service.localize([post], undefined)).toEqual([post]);
    expect(await h.service.localize([post], 'mr')).toEqual([post]);
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('lays a fresh machine translation over the original', async () => {
    const h = setup();
    const row = h.posts[0] as HealthLibraryPostRow;
    h.rows.push(storedTranslation(row));

    const [out] = await h.service.localize([response(row)], 'en');

    expect(out).toMatchObject({
      title: 'Translated title',
      summary: 'Translated summary',
      sections: [{ heading: 'H', body: 'B' }],
      language: 'en',
      originalLanguage: 'mr',
      translationStatus: 'MACHINE',
      translationOutdated: false,
    });
  });

  it('serves the original as PENDING and translates a published post in the background', async () => {
    const h = setup();
    const row = h.posts[0] as HealthLibraryPostRow;

    const [out] = await h.service.localize([response(row)], 'hi');
    expect(out).toMatchObject({
      title: row.title,
      language: 'mr',
      translationStatus: 'PENDING',
    });

    await settle();
    expect(h.rows.map(r => r.language).sort()).toEqual(['en', 'hi']);
    expect(h.rows.find(r => r.language === 'hi')?.title).toBe(`hi:${row.title}`);
    const [later] = await h.service.localize([response(row)], 'hi');
    expect(later?.translationStatus).toBe('MACHINE');
  });

  it('does not translate drafts in the background', async () => {
    const h = setup([makeRow({ language: 'mr', status: 'DRAFT' })]);
    const [out] = await h.service.localize([response(h.posts[0] as HealthLibraryPostRow)], 'en');
    await settle();
    expect(out?.translationStatus).toBe('PENDING');
    expect(h.translate).not.toHaveBeenCalled();
  });

  it('does not serve an outdated machine translation, but does serve an outdated staff one', async () => {
    const h = setup([
      makeRow({ id: 'a', language: 'mr' }),
      makeRow({ id: 'b', language: 'mr', title: 'Other' }),
    ]);
    const [a, b] = h.posts as [HealthLibraryPostRow, HealthLibraryPostRow];
    h.rows.push(storedTranslation(a, { sourceHash: 'old' }));
    h.rows.push(storedTranslation(b, { sourceHash: 'old', source: 'MANUAL', title: 'Staff' }));
    h.enabled.value = false;

    const [outA, outB] = await h.service.localize([response(a), response(b)], 'en');

    expect(outA).toMatchObject({ title: a.title, translationStatus: 'PENDING' });
    expect(outB).toMatchObject({
      title: 'Staff',
      translationStatus: 'MANUAL',
      translationOutdated: true,
    });
  });

  it('falls back to the originals when translations cannot be read', async () => {
    const h = setup();
    h.enabled.value = false;
    h.findMany.mockRejectedValueOnce(new Error('db down'));
    const row = h.posts[0] as HealthLibraryPostRow;
    const [out] = await h.service.localize([response(row)], 'en');
    expect(out).toMatchObject({ title: row.title, translationStatus: 'PENDING' });
  });

  it('runs one background translation per post at a time', async () => {
    const h = setup();
    const post = response(h.posts[0] as HealthLibraryPostRow);
    await Promise.all([h.service.localize([post], 'en'), h.service.localize([post], 'en')]);
    await settle();
    // One run translates both missing languages: 2 calls, not 4.
    expect(h.translate).toHaveBeenCalledTimes(2);
  });
});

describe('HealthLibraryTranslationService.refresh', () => {
  it('translates every other language, keeping fresh and staff translations', async () => {
    const h = setup([makeRow({ language: 'en' })]);
    const row = h.posts[0] as HealthLibraryPostRow;
    h.rows.push(storedTranslation(row, { language: 'hi', source: 'MANUAL', sourceHash: 'old' }));

    const result = await h.service.refresh(POST_ID, CLINIC_ID, false, DOCTOR);

    expect(h.translate).toHaveBeenCalledTimes(1);
    expect(h.translate.mock.calls[0]?.[1]).toBe('en');
    expect(h.translate.mock.calls[0]?.[2]).toBe('mr');
    expect(result.originalLanguage).toBe('en');
    expect(result.items).toEqual([
      expect.objectContaining({ language: 'hi', source: 'MANUAL', outdated: true }),
      expect.objectContaining({
        language: 'mr',
        source: 'MACHINE',
        outdated: false,
        title: `mr:${row.title}`,
        sections: [{ heading: 'mr:Move a little', body: 'mr:Walk for 30 minutes most days.' }],
      }),
    ]);
  });

  it('replaces staff translations only when forced', async () => {
    const h = setup([makeRow({ language: 'en' })]);
    const row = h.posts[0] as HealthLibraryPostRow;
    h.rows.push(storedTranslation(row, { language: 'hi', source: 'MANUAL' }));
    h.rows.push(storedTranslation(row, { language: 'mr' }));

    await h.service.refresh(POST_ID, CLINIC_ID, false, DOCTOR);
    expect(h.translate).not.toHaveBeenCalled();

    await h.service.refresh(POST_ID, CLINIC_ID, true, DOCTOR);
    expect(h.translate).toHaveBeenCalledTimes(2);
    expect(h.rows.find(r => r.language === 'hi')?.source).toBe('MACHINE');
  });

  it('is a 503 when translation is not configured, and a 404 for an unknown post', async () => {
    const h = setup();
    h.enabled.value = false;
    const error = await h.service.refresh(POST_ID, CLINIC_ID, false, DOCTOR).catch((e: Error) => e);
    expect(error).toBeInstanceOf(HealthcareError);
    expect((error as HealthcareError).getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    await expect(h.service.refresh('nope', CLINIC_ID, false, DOCTOR)).rejects.toBeInstanceOf(
      NotFoundException
    );
  });
});

describe('HealthLibraryTranslationService.saveManual', () => {
  const dto = {
    title: ' Eye flu ',
    summary: 'Summary',
    sections: [{ heading: 'Heading', body: 'Body' }],
  };

  it('stores a staff translation made from the current original', async () => {
    const h = setup();
    const saved = await h.service.saveManual(POST_ID, CLINIC_ID, 'en', dto, DOCTOR);
    expect(saved).toMatchObject({
      language: 'en',
      title: 'Eye flu',
      source: 'MANUAL',
      outdated: false,
    });
    expect(h.rows[0]?.sourceHash).toBe(contentHash(h.posts[0] as HealthLibraryPostRow));
  });

  it('rejects unsupported languages and the language the post is written in', async () => {
    const h = setup();
    await expect(
      h.service.saveManual(POST_ID, CLINIC_ID, 'fr', dto, DOCTOR)
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      h.service.saveManual(POST_ID, CLINIC_ID, 'mr', dto, DOCTOR)
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('HealthLibraryTranslationService.translateLabel', () => {
  it('translates into the other languages and leaves out the ones that fail', async () => {
    const h = setup();
    h.translate.mockImplementationOnce(() => Promise.reject(new Error('quota')));
    await expect(h.service.translateLabel('Eyes', 'en', ['en', 'hi', 'mr'])).resolves.toEqual({
      mr: 'mr:Eyes',
    });
  });

  it('returns nothing when translation is not configured', async () => {
    const h = setup();
    h.enabled.value = false;
    await expect(h.service.translateLabel('Eyes', 'en', ['hi'])).resolves.toEqual({});
  });
});

describe('HealthLibraryService language wiring', () => {
  // The main service harness, with HealthLibraryTranslationService stubbed.
  const utils = { createHarness, createStatefulHarness, makeRow };

  it('creates posts in the given language (English by default)', async () => {
    const h = utils.createHarness();
    h.post.create.mockImplementation(args =>
      Promise.resolve(utils.makeRow({ ...(args['data'] as object) }))
    );
    await h.service.create(
      { tab: 'ARTICLES', title: 'T', category: 'Eyes', summary: 'S', language: 'mr' },
      CLINIC_ID,
      DOCTOR
    );
    await h.service.create(
      { tab: 'ARTICLES', title: 'T', category: 'Eyes', summary: 'S' },
      CLINIC_ID,
      DOCTOR
    );
    expect((h.post.create.mock.calls[0]?.[0]['data'] as { language: string }).language).toBe('mr');
    expect((h.post.create.mock.calls[1]?.[0]['data'] as { language: string }).language).toBe('en');
  });

  it('passes the reader language to localize on list and get', async () => {
    const h = utils.createHarness();
    h.post.findMany.mockResolvedValue([utils.makeRow()]);
    h.post.count.mockResolvedValue(1);
    h.post.findFirst.mockResolvedValue(utils.makeRow());
    await h.service.list({ lang: 'hi' }, CLINIC_ID, true);
    await h.service.getById(POST_ID, CLINIC_ID, true, DOCTOR, 'mr');
    expect(h.translations.localize.mock.calls.map(call => call[1])).toEqual(['hi', 'mr']);
  });

  it('starts translations when a post is published and when a published post is edited', async () => {
    const h = utils.createStatefulHarness([utils.makeRow({ status: 'DRAFT' })]);
    await h.service.publish(POST_ID, CLINIC_ID, DOCTOR);
    expect(h.translations.schedule).toHaveBeenCalledWith(POST_ID, CLINIC_ID);
    h.translations.schedule.mockClear();
    await h.service.update(POST_ID, CLINIC_ID, { title: 'New title' }, DOCTOR);
    expect(h.translations.schedule).toHaveBeenCalledWith(POST_ID, CLINIC_ID);
  });

  it('does not translate drafts on edit', async () => {
    const h = utils.createStatefulHarness([utils.makeRow({ status: 'DRAFT' })]);
    await h.service.update(POST_ID, CLINIC_ID, { title: 'New title' }, DOCTOR);
    expect(h.translations.schedule).not.toHaveBeenCalled();
  });
});
