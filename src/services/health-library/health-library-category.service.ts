/**
 * Health Library categories: the clinic's list of treatment types (Eyes, Knees &
 * Legs, Pregnancy, Autism, Ayurveda, ...) that patients filter the library by.
 *
 * Posts keep the category name in `HealthLibraryPost.category`; this table adds
 * the clinic's order and the per-language display names. The list endpoint merges
 * both: every listed category with its post count, plus any category that posts
 * use but nobody has added to the list yet (id null, after the listed ones).
 * Patients only get categories that have something for them to read.
 *
 * Renaming a category moves its posts to the new name in the same write; a
 * category that still has posts can't be deleted (move or delete them first).
 * Names are unique per clinic, case-insensitively.
 */

import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { DatabaseService } from '@infrastructure/database';
import { LoggingService } from '@infrastructure/logging';
import { LogLevel, LogType } from '@core/types';
import type { AuditInfo, PrismaTransactionClient } from '@core/types/database.types';
import type { PrismaDelegateArgs } from '@core/types/prisma.types';
import {
  DEFAULT_HEALTH_LIBRARY_LANGUAGE,
  HEALTH_LIBRARY_LANGUAGES,
} from '@dtos/health-library.dto';
import type {
  CreateHealthLibraryCategoryDto,
  HealthLibraryCategoryListResponse,
  HealthLibraryCategoryNamesDto,
  HealthLibraryCategoryResponse,
  HealthLibraryLanguage,
  ListHealthLibraryCategoriesQueryDto,
  UpdateHealthLibraryCategoryDto,
} from '@dtos/health-library.dto';
import { HealthLibraryTranslationService } from '@services/health-library/health-library-translation.service';
import type {
  HealthLibraryActor,
  HealthLibraryCategoryCountRow,
  HealthLibraryCategoryRow,
  HealthLibraryClient,
} from '@services/health-library/health-library.types';

const SERVICE_NAME = 'HealthLibraryCategoryService';
const RESOURCE_TYPE = 'HEALTH_LIBRARY_CATEGORY';
const SYSTEM_ACTOR = 'system';
/** Sort position of categories posts use but the clinic hasn't listed. */
const UNLISTED_SORT_ORDER = Number.MAX_SAFE_INTEGER;

type CategoryNames = Partial<Record<HealthLibraryLanguage, string>>;

const sameName = (a: string, b: string): boolean =>
  a.trim().toLowerCase() === b.trim().toLowerCase();

@Injectable()
export class HealthLibraryCategoryService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly loggingService: LoggingService,
    private readonly translations: HealthLibraryTranslationService
  ) {}

  async list(
    clinicId: string,
    query: ListHealthLibraryCategoriesQueryDto,
    canSeeUnpublished: boolean
  ): Promise<HealthLibraryCategoryListResponse> {
    const lang = query.lang ?? DEFAULT_HEALTH_LIBRARY_LANGUAGE;
    const { categories, counts } = await this.databaseService.executeHealthcareRead<{
      categories: HealthLibraryCategoryRow[];
      counts: HealthLibraryCategoryCountRow[];
    }>(async client => {
      const db = this.client(client);
      const categories = await db.healthLibraryCategory.findMany({
        where: { clinicId },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      } as PrismaDelegateArgs);
      const counts = await db.healthLibraryPost.groupBy({
        by: ['category'],
        where: {
          clinicId,
          deletedAt: null,
          ...(canSeeUnpublished ? {} : { status: 'PUBLISHED' }),
          ...(query.tab ? { tab: query.tab } : {}),
        },
        _count: { _all: true },
      } as PrismaDelegateArgs);
      return { categories, counts };
    });

    // Post counts per category name, case-insensitively (posts are free text).
    const remaining = new Map<string, { name: string; count: number }>();
    for (const row of counts) {
      const key = row.category.trim().toLowerCase();
      const entry = remaining.get(key) ?? { name: row.category.trim(), count: 0 };
      entry.count += row._count._all;
      remaining.set(key, entry);
    }

    const items: HealthLibraryCategoryResponse[] = categories.map(category => {
      const key = category.name.trim().toLowerCase();
      const count = remaining.get(key)?.count ?? 0;
      remaining.delete(key);
      return toResponse(category, lang, count);
    });
    const unlisted = [...remaining.values()]
      .filter(entry => entry.name.length > 0)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((entry): HealthLibraryCategoryResponse => ({
        id: null,
        name: entry.name,
        label: entry.name,
        names: {},
        sortOrder: UNLISTED_SORT_ORDER,
        postCount: entry.count,
      }));

    const all = [...items, ...unlisted];
    return { items: canSeeUnpublished ? all : all.filter(item => item.postCount > 0) };
  }

  async create(
    clinicId: string,
    dto: CreateHealthLibraryCategoryDto,
    actor: HealthLibraryActor
  ): Promise<HealthLibraryCategoryResponse> {
    const name = dto.name.trim();
    await this.assertNameFree(clinicId, name, null);
    const names = await this.withMachineNames(name, cleanNames(dto.names));

    const row = await this.databaseService.executeHealthcareWrite<HealthLibraryCategoryRow>(
      async client =>
        this.client(client).healthLibraryCategory.create({
          data: { clinicId, name, names, sortOrder: dto.sortOrder ?? 0 },
        } as PrismaDelegateArgs),
      this.auditInfo(actor, clinicId, 'CREATE', 'pending', { name })
    );
    await this.info('Health library category created', { clinicId, categoryId: row.id });
    return toResponse(row, DEFAULT_HEALTH_LIBRARY_LANGUAGE, await this.countPosts(clinicId, name));
  }

  async update(
    id: string,
    clinicId: string,
    dto: UpdateHealthLibraryCategoryDto,
    actor: HealthLibraryActor
  ): Promise<HealthLibraryCategoryResponse> {
    const existing = await this.requireCategory(id, clinicId);
    const name = dto.name?.trim();
    const renamed = name !== undefined && name !== existing.name;
    if (renamed && !sameName(name, existing.name)) {
      await this.assertNameFree(clinicId, name, id);
    }

    const data = {
      ...(renamed ? { name } : {}),
      ...(dto.names !== undefined ? { names: cleanNames(dto.names) } : {}),
      ...(dto.sortOrder !== undefined ? { sortOrder: dto.sortOrder } : {}),
    } as PrismaDelegateArgs;
    if (Object.keys(data).length === 0) {
      return toResponse(
        existing,
        DEFAULT_HEALTH_LIBRARY_LANGUAGE,
        await this.countPosts(clinicId, existing.name)
      );
    }

    const row = await this.databaseService.executeHealthcareWrite<HealthLibraryCategoryRow>(
      async client => {
        const db = this.client(client);
        if (renamed) {
          // Posts first: if the category write then fails, the posts show up under the
          // new name as an unlisted category instead of disappearing from the filter.
          await db.healthLibraryPost.updateMany({
            where: { clinicId, category: { equals: existing.name, mode: 'insensitive' } },
            data: { category: name },
          } as PrismaDelegateArgs);
        }
        return db.healthLibraryCategory.update({
          where: { id },
          data,
        } as PrismaDelegateArgs);
      },
      this.auditInfo(actor, clinicId, 'UPDATE', id, {
        fields: Object.keys(data).join(','),
        ...(renamed ? { renamedFrom: existing.name } : {}),
      })
    );
    await this.info('Health library category updated', { clinicId, categoryId: id });
    return toResponse(
      row,
      DEFAULT_HEALTH_LIBRARY_LANGUAGE,
      await this.countPosts(clinicId, row.name)
    );
  }

  async remove(id: string, clinicId: string, actor: HealthLibraryActor): Promise<void> {
    const existing = await this.requireCategory(id, clinicId);
    const inUse = await this.countPosts(clinicId, existing.name);
    if (inUse > 0) {
      throw new ConflictException(
        `Category "${existing.name}" still has ${inUse} post(s); move them to another category first`
      );
    }
    await this.databaseService.executeHealthcareWrite(
      async client =>
        this.client(client).healthLibraryCategory.delete({ where: { id } } as PrismaDelegateArgs),
      this.auditInfo(actor, clinicId, 'DELETE', id, { name: existing.name })
    );
    await this.info('Health library category deleted', { clinicId, categoryId: id });
  }

  // ---------------------------------------------------------------------------

  /** Fills in the names a caller didn't give with machine translations (best effort). */
  private async withMachineNames(name: string, names: CategoryNames): Promise<CategoryNames> {
    const missing = HEALTH_LIBRARY_LANGUAGES.filter(
      lang => lang !== DEFAULT_HEALTH_LIBRARY_LANGUAGE && !names[lang]
    );
    if (missing.length === 0) {
      return names;
    }
    const translated = await this.translations.translateLabel(
      names.en ?? name,
      DEFAULT_HEALTH_LIBRARY_LANGUAGE,
      missing
    );
    return { ...translated, ...names };
  }

  private async assertNameFree(
    clinicId: string,
    name: string,
    exceptId: string | null
  ): Promise<void> {
    const clash = await this.databaseService.executeHealthcareRead<HealthLibraryCategoryRow | null>(
      async client =>
        this.client(client).healthLibraryCategory.findFirst({
          where: {
            clinicId,
            name: { equals: name, mode: 'insensitive' },
            ...(exceptId ? { id: { not: exceptId } } : {}),
          },
        } as PrismaDelegateArgs)
    );
    if (clash) {
      throw new ConflictException(`A category named "${clash.name}" already exists`);
    }
  }

  private async requireCategory(id: string, clinicId: string): Promise<HealthLibraryCategoryRow> {
    const row = await this.databaseService.executeHealthcareRead<HealthLibraryCategoryRow | null>(
      async client =>
        this.client(client).healthLibraryCategory.findFirst({
          where: { id, clinicId },
        } as PrismaDelegateArgs)
    );
    if (!row) {
      throw new NotFoundException(`Health library category ${id} not found`);
    }
    return row;
  }

  private async countPosts(clinicId: string, name: string): Promise<number> {
    return this.databaseService.executeHealthcareRead<number>(async client =>
      this.client(client).healthLibraryPost.count({
        where: { clinicId, deletedAt: null, category: { equals: name, mode: 'insensitive' } },
      } as PrismaDelegateArgs)
    );
  }

  private client(client: PrismaTransactionClient): HealthLibraryClient {
    return client as unknown as HealthLibraryClient;
  }

  private auditInfo(
    actor: HealthLibraryActor,
    clinicId: string,
    operation: string,
    resourceId: string,
    details: Record<string, string>
  ): AuditInfo {
    return {
      userId: actor.userId ?? SYSTEM_ACTOR,
      userRole: actor.role ?? SYSTEM_ACTOR,
      clinicId,
      resourceType: RESOURCE_TYPE,
      operation,
      resourceId,
      details,
    };
  }

  private async info(message: string, metadata: Record<string, string>): Promise<void> {
    await this.loggingService.log(LogType.SYSTEM, LogLevel.INFO, message, SERVICE_NAME, metadata);
  }
}

/** Trimmed, non-empty names for supported languages only. */
function cleanNames(names: HealthLibraryCategoryNamesDto | undefined): CategoryNames {
  const out: CategoryNames = {};
  for (const lang of HEALTH_LIBRARY_LANGUAGES) {
    const value = names?.[lang]?.trim();
    if (value) {
      out[lang] = value;
    }
  }
  return out;
}

function toResponse(
  row: HealthLibraryCategoryRow,
  lang: HealthLibraryLanguage,
  postCount: number
): HealthLibraryCategoryResponse {
  const names = cleanNames(row.names ?? undefined);
  return {
    id: row.id,
    name: row.name,
    label: names[lang] ?? names.en ?? row.name,
    names,
    sortOrder: row.sortOrder,
    postCount,
  };
}
