/// <reference types="jest" />

import { ConflictException, NotFoundException } from '@nestjs/common';
import type { DatabaseService } from '@infrastructure/database';
import type { LoggingService } from '@infrastructure/logging';
import type { PrismaDelegateArgs } from '@core/types/prisma.types';
import { HealthLibraryCategoryService } from '@services/health-library/health-library-category.service';
import type { HealthLibraryTranslationService } from '@services/health-library/health-library-translation.service';
import type { HealthLibraryCategoryRow } from '@services/health-library/health-library.types';
import { CLINIC_ID, DOCTOR } from './health-library.test-utils';

interface PostStub {
  category: string;
  status: 'PUBLISHED' | 'DRAFT';
  tab?: string;
}

function category(overrides: Partial<HealthLibraryCategoryRow>): HealthLibraryCategoryRow {
  return {
    id: 'cat-1',
    clinicId: CLINIC_ID,
    name: 'Eyes',
    names: null,
    sortOrder: 0,
    createdAt: new Date('2026-11-01T00:00:00.000Z'),
    updatedAt: new Date('2026-11-01T00:00:00.000Z'),
    ...overrides,
  };
}

const lower = (value: string): string => value.trim().toLowerCase();
type NameFilter = string | { equals: string; mode: string };
const nameMatches = (value: string, filter: NameFilter): boolean =>
  typeof filter === 'string' ? value === filter : lower(value) === lower(filter.equals);

function setup(
  categories: HealthLibraryCategoryRow[],
  posts: PostStub[]
): {
  service: HealthLibraryCategoryService;
  categories: HealthLibraryCategoryRow[];
  posts: PostStub[];
  translateLabel: jest.Mock;
  groupBy: jest.Mock;
} {
  const visiblePosts = (where: PrismaDelegateArgs): PostStub[] =>
    posts.filter(
      post =>
        (where['status'] === undefined || post.status === where['status']) &&
        (where['tab'] === undefined || post.tab === where['tab']) &&
        (where['category'] === undefined ||
          nameMatches(post.category, where['category'] as NameFilter))
    );
  const groupBy = jest.fn((args: PrismaDelegateArgs) => {
    const counts = new Map<string, number>();
    for (const post of visiblePosts(args['where'] as PrismaDelegateArgs)) {
      counts.set(post.category, (counts.get(post.category) ?? 0) + 1);
    }
    return Promise.resolve(
      [...counts.entries()].map(([name, count]) => ({ category: name, _count: { _all: count } }))
    );
  });
  const client = {
    healthLibraryPost: {
      groupBy,
      count: (args: PrismaDelegateArgs) =>
        Promise.resolve(visiblePosts(args['where'] as PrismaDelegateArgs).length),
      updateMany: (args: PrismaDelegateArgs) => {
        const where = args['where'] as PrismaDelegateArgs;
        const matched = visiblePosts(where);
        matched.forEach(post => {
          post.category = (args['data'] as { category: string }).category;
        });
        return Promise.resolve({ count: matched.length });
      },
    },
    healthLibraryCategory: {
      findMany: () =>
        Promise.resolve(
          [...categories].sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name))
        ),
      findFirst: (args: PrismaDelegateArgs) => {
        const where = args['where'] as {
          id?: string | { not: string };
          name?: NameFilter;
        };
        return Promise.resolve(
          categories.find(
            row =>
              (where.id === undefined ||
                (typeof where.id === 'string' ? row.id === where.id : row.id !== where.id.not)) &&
              (where.name === undefined || nameMatches(row.name, where.name))
          ) ?? null
        );
      },
      create: (args: PrismaDelegateArgs) => {
        const row = category({ id: `cat-${categories.length + 1}`, ...(args['data'] as object) });
        categories.push(row);
        return Promise.resolve(row);
      },
      update: (args: PrismaDelegateArgs) => {
        const id = (args['where'] as { id: string }).id;
        const row = categories.find(entry => entry.id === id) as HealthLibraryCategoryRow;
        Object.assign(row, args['data']);
        return Promise.resolve(row);
      },
      delete: (args: PrismaDelegateArgs) => {
        const id = (args['where'] as { id: string }).id;
        const index = categories.findIndex(entry => entry.id === id);
        return Promise.resolve(categories.splice(index, 1)[0]);
      },
    },
  };
  const database = {
    executeHealthcareRead: <T>(op: (c: typeof client) => Promise<T>): Promise<T> => op(client),
    executeHealthcareWrite: <T>(op: (c: typeof client) => Promise<T>): Promise<T> => op(client),
  };
  const translateLabel = jest.fn().mockResolvedValue({ hi: 'आँखें', mr: 'डोळे' });
  const service = new HealthLibraryCategoryService(
    database as unknown as DatabaseService,
    { log: jest.fn().mockResolvedValue(undefined) } as unknown as LoggingService,
    { translateLabel } as unknown as HealthLibraryTranslationService
  );
  return { service, categories, posts, translateLabel, groupBy };
}

describe('HealthLibraryCategoryService.list', () => {
  const listed = [
    category({ id: 'eyes', name: 'Eyes', names: { mr: 'डोळे' }, sortOrder: 1 }),
    category({ id: 'autism', name: 'Autism', sortOrder: 2 }),
    category({ id: 'preg', name: 'Pregnancy', sortOrder: 0 }),
  ];
  const posts: PostStub[] = [
    { category: 'Eyes', status: 'PUBLISHED' },
    { category: 'eyes ', status: 'PUBLISHED' },
    { category: 'Pregnancy', status: 'DRAFT' },
    { category: 'COVID-19', status: 'PUBLISHED' },
  ];

  it('gives patients the listed categories in order, then unlisted ones, all with posts', async () => {
    const h = setup(
      listed.map(c => ({ ...c })),
      posts.map(p => ({ ...p }))
    );
    const { items } = await h.service.list(CLINIC_ID, { lang: 'mr' }, false);
    expect(items.map(item => [item.id, item.name, item.label, item.postCount])).toEqual([
      ['eyes', 'Eyes', 'डोळे', 2],
      [null, 'COVID-19', 'COVID-19', 1],
    ]);
    expect(h.groupBy.mock.calls[0]?.[0]).toMatchObject({
      where: { clinicId: CLINIC_ID, deletedAt: null, status: 'PUBLISHED' },
    });
  });

  it('gives staff every category, empty ones included, counting drafts', async () => {
    const h = setup(
      listed.map(c => ({ ...c })),
      posts.map(p => ({ ...p }))
    );
    const { items } = await h.service.list(CLINIC_ID, {}, true);
    expect(items.map(item => [item.name, item.label, item.postCount])).toEqual([
      ['Pregnancy', 'Pregnancy', 1],
      ['Eyes', 'Eyes', 2],
      ['Autism', 'Autism', 0],
      ['COVID-19', 'COVID-19', 1],
    ]);
  });
});

describe('HealthLibraryCategoryService writes', () => {
  it('creates a category, machine-translating the names not given', async () => {
    const h = setup([], []);
    const created = await h.service.create(
      CLINIC_ID,
      { name: ' Eyes ', names: { mr: 'नेत्र' }, sortOrder: 3 },
      DOCTOR
    );
    expect(h.translateLabel).toHaveBeenCalledWith('Eyes', 'en', ['hi']);
    expect(created).toMatchObject({
      name: 'Eyes',
      names: { hi: 'आँखें', mr: 'नेत्र' },
      sortOrder: 3,
      postCount: 0,
    });
  });

  it('refuses a duplicate name, whatever the case', async () => {
    const h = setup([category({ name: 'Eyes' })], []);
    await expect(h.service.create(CLINIC_ID, { name: 'EYES' }, DOCTOR)).rejects.toBeInstanceOf(
      ConflictException
    );
  });

  it('renaming moves the posts to the new name', async () => {
    const h = setup(
      [category({ id: 'c', name: 'Eye Care' })],
      [
        { category: 'Eye Care', status: 'PUBLISHED' },
        { category: 'eye care', status: 'DRAFT' },
        { category: 'Other', status: 'PUBLISHED' },
      ]
    );
    const updated = await h.service.update('c', CLINIC_ID, { name: 'Eyes' }, DOCTOR);
    expect(updated).toMatchObject({ name: 'Eyes', postCount: 2 });
    expect(h.posts.map(post => post.category)).toEqual(['Eyes', 'Eyes', 'Other']);
  });

  it('refuses a rename onto another category, but allows changing the case', async () => {
    const h = setup([category({ id: 'a', name: 'Eyes' }), category({ id: 'b', name: 'Legs' })], []);
    await expect(h.service.update('b', CLINIC_ID, { name: 'eyes' }, DOCTOR)).rejects.toBeInstanceOf(
      ConflictException
    );
    await expect(h.service.update('a', CLINIC_ID, { name: 'EYES' }, DOCTOR)).resolves.toMatchObject(
      {
        name: 'EYES',
      }
    );
  });

  it('deletes only an empty category', async () => {
    const h = setup(
      [category({ id: 'a', name: 'Eyes' }), category({ id: 'b', name: 'Legs' })],
      [{ category: 'Eyes', status: 'DRAFT' }]
    );
    await expect(h.service.remove('a', CLINIC_ID, DOCTOR)).rejects.toBeInstanceOf(
      ConflictException
    );
    await h.service.remove('b', CLINIC_ID, DOCTOR);
    expect(h.categories.map(c => c.id)).toEqual(['a']);
    await expect(h.service.remove('zzz', CLINIC_ID, DOCTOR)).rejects.toBeInstanceOf(
      NotFoundException
    );
  });
});
