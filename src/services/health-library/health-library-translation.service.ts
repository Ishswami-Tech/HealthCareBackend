/**
 * Health Library translations: a post written in one language, read in another.
 *
 * Rows live in `health_library_post_translations`, one per post and language:
 *   MACHINE - made by Google Translate (GoogleTranslateClient)
 *   MANUAL  - a staff correction; never replaced by a machine translation unless
 *             a refresh is explicitly forced
 * Each row keeps the hash of the original content it was made from. Editing the
 * post changes the hash: an outdated MACHINE row is no longer served (the reader
 * gets the original, marked PENDING, while it is redone); an outdated MANUAL row
 * is still served but flagged `translationOutdated`.
 *
 * Reads never wait for Google: a missing translation of a PUBLISHED post is made
 * in the background (one run per post at a time, through a CacheService lock), so
 * the next read has it. Publishing a post, or editing a published one, starts the
 * same background run for every other language.
 */

import { BadRequestException, HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { createHash } from 'crypto';
import { CacheService } from '@infrastructure/cache/cache.service';
import { DatabaseService } from '@infrastructure/database';
import { LoggingService } from '@infrastructure/logging';
import { LogLevel, LogType } from '@core/types';
import { HealthcareError } from '@core/errors/healthcare-error.class';
import { ErrorCode } from '@core/errors/error-codes.enum';
import type { AuditInfo, PrismaTransactionClient } from '@core/types/database.types';
import type { PrismaDelegateArgs } from '@core/types/prisma.types';
import { HEALTH_LIBRARY_LANGUAGES } from '@dtos/health-library.dto';
import type {
  HealthLibraryLanguage,
  HealthLibraryPostResponse,
  HealthLibrarySectionResponse,
  HealthLibraryTranslationListResponse,
  HealthLibraryTranslationResponse,
  HealthLibraryTranslationSource,
  UpsertHealthLibraryTranslationDto,
} from '@dtos/health-library.dto';
import { GoogleTranslateClient } from '@services/health-library/google-translate.client';
import { toHealthLibraryLanguage } from '@services/health-library/health-library.mapper';
import type {
  HealthLibraryActor,
  HealthLibraryClient,
  HealthLibraryPostRow,
  HealthLibraryTranslationRow,
} from '@services/health-library/health-library.types';

const SERVICE_NAME = 'HealthLibraryTranslationService';
const RESOURCE_TYPE = 'HEALTH_LIBRARY_POST';
const SYSTEM_ACTOR = 'system';
/** One background translation run per post at a time; the lock outlives a slow run. */
const TRANSLATE_LOCK_TTL_SECONDS = 5 * 60;
const TRANSLATE_LOCK_PREFIX = 'lock:health-library:translate';

/** The parts of a post that are translated, plus the language they are written in. */
export interface TranslatableContent {
  language: string;
  title: string;
  summary: string;
  sections: readonly HealthLibrarySectionResponse[] | null;
  whenToSeeDoctor: string | null;
}

interface TranslatedContent {
  title: string;
  summary: string;
  sections: HealthLibrarySectionResponse[];
  whenToSeeDoctor: string | null;
}

/** Hash of the original content a translation is made from (changes on any edit). */
export function contentHash(content: TranslatableContent): string {
  const sections = (content.sections ?? []).map(section => [section.heading, section.body]);
  return createHash('sha256')
    .update(
      JSON.stringify([
        content.language,
        content.title,
        content.summary,
        sections,
        content.whenToSeeDoctor ?? null,
      ])
    )
    .digest('hex');
}

export function isHealthLibraryLanguage(value: string): value is HealthLibraryLanguage {
  return (HEALTH_LIBRARY_LANGUAGES as readonly string[]).includes(value);
}

@Injectable()
export class HealthLibraryTranslationService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly loggingService: LoggingService,
    private readonly cacheService: CacheService,
    private readonly translator: GoogleTranslateClient
  ) {}

  isMachineTranslationEnabled(): boolean {
    return this.translator.isEnabled();
  }

  /**
   * Returns the posts in `lang`: each one written in another language gets its
   * usable translation laid over it, or comes back as the original marked PENDING
   * (and, when published, a translation is started in the background). Never
   * throws: if translations can't be read the originals are returned as PENDING.
   */
  async localize(
    posts: readonly HealthLibraryPostResponse[],
    lang: HealthLibraryLanguage | undefined
  ): Promise<HealthLibraryPostResponse[]> {
    if (!lang) {
      return [...posts];
    }
    const foreign = posts.filter(post => post.originalLanguage !== lang);
    if (foreign.length === 0) {
      return [...posts];
    }

    let rows: HealthLibraryTranslationRow[] = [];
    try {
      rows = await this.databaseService.executeHealthcareRead<HealthLibraryTranslationRow[]>(
        async client =>
          this.client(client).healthLibraryPostTranslation.findMany({
            where: { postId: { in: foreign.map(post => post.id) }, language: lang },
          } as PrismaDelegateArgs)
      );
    } catch (error) {
      await this.warn('Health library translations could not be read; serving originals', {
        language: lang,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    const byPost = new Map(rows.map(row => [row.postId, row] as const));

    return posts.map(post => {
      if (post.originalLanguage === lang) {
        return post;
      }
      const row = byPost.get(post.id);
      const fresh = row ? row.sourceHash === contentHash(post) : false;
      if (row && (fresh || row.source === 'MANUAL')) {
        return {
          ...post,
          title: row.title,
          summary: row.summary,
          sections: Array.isArray(row.sections) ? row.sections : [],
          whenToSeeDoctor: row.whenToSeeDoctor ?? null,
          language: lang,
          translationStatus: row.source === 'MANUAL' ? 'MANUAL' : 'MACHINE',
          translationOutdated: !fresh,
        };
      }
      if (post.status === 'PUBLISHED') {
        this.schedule(post.id, post.clinicId);
      }
      return { ...post, translationStatus: 'PENDING', translationOutdated: false };
    });
  }

  /**
   * Starts a background run that makes every missing or outdated machine
   * translation of the post. Returns immediately; at most one run per post at a
   * time; failures are logged, never thrown.
   */
  schedule(postId: string, clinicId: string): void {
    if (!this.translator.isEnabled()) {
      return;
    }
    void this.runExclusive(postId, clinicId);
  }

  /**
   * Makes the post's translations now: every other language that has no
   * translation, or only an outdated machine one. `force` also replaces staff
   * (MANUAL) translations. Returns the post's translations afterwards.
   */
  async refresh(
    postId: string,
    clinicId: string,
    force: boolean,
    actor: HealthLibraryActor
  ): Promise<HealthLibraryTranslationListResponse> {
    const post = await this.requirePost(postId, clinicId);
    if (!this.translator.isEnabled()) {
      throw new HealthcareError(
        ErrorCode.EXTERNAL_SERVICE_UNAVAILABLE,
        'Machine translation is not configured (GOOGLE_TRANSLATE_API_KEY)',
        HttpStatus.SERVICE_UNAVAILABLE
      );
    }
    await this.translateMissing(post, force, actor);
    return this.list(postId, clinicId);
  }

  async list(postId: string, clinicId: string): Promise<HealthLibraryTranslationListResponse> {
    const post = await this.requirePost(postId, clinicId);
    const hash = contentHash(post);
    const rows = await this.findTranslations(postId);
    return {
      originalLanguage: toHealthLibraryLanguage(post.language),
      machineTranslationEnabled: this.translator.isEnabled(),
      items: rows
        .filter(row => isHealthLibraryLanguage(row.language) && row.language !== post.language)
        .map(row => toTranslationResponse(row, hash)),
    };
  }

  /** Saves a staff translation of the post in `language` (a MANUAL row). */
  async saveManual(
    postId: string,
    clinicId: string,
    language: string,
    dto: UpsertHealthLibraryTranslationDto,
    actor: HealthLibraryActor
  ): Promise<HealthLibraryTranslationResponse> {
    if (!isHealthLibraryLanguage(language)) {
      throw new BadRequestException(
        `Unsupported language "${language}"; use one of ${HEALTH_LIBRARY_LANGUAGES.join(', ')}`
      );
    }
    const post = await this.requirePost(postId, clinicId);
    if (post.language === language) {
      throw new BadRequestException(
        `The post is written in "${language}": edit the post itself instead of translating it`
      );
    }
    const hash = contentHash(post);
    const row = await this.upsert(
      post,
      language,
      {
        title: dto.title.trim(),
        summary: dto.summary.trim(),
        sections: dto.sections.map(section => ({
          heading: section.heading.trim(),
          body: section.body.trim(),
        })),
        whenToSeeDoctor: dto.whenToSeeDoctor?.trim() || null,
      },
      'MANUAL',
      hash,
      actor
    );
    return toTranslationResponse(row, hash);
  }

  /**
   * Best-effort machine translation of short labels (category names) from
   * `source` into each of `targets`. Languages that fail are simply left out.
   */
  async translateLabel(
    text: string,
    source: HealthLibraryLanguage,
    targets: readonly HealthLibraryLanguage[]
  ): Promise<Partial<Record<HealthLibraryLanguage, string>>> {
    const result: Partial<Record<HealthLibraryLanguage, string>> = {};
    if (!this.translator.isEnabled()) {
      return result;
    }
    for (const target of targets) {
      if (target === source) {
        continue;
      }
      try {
        const [translated] = await this.translator.translate([text], source, target);
        if (translated?.trim()) {
          result[target] = translated.trim();
        }
      } catch (error) {
        await this.warn('Health library label translation failed', {
          target,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return result;
  }

  // ---------------------------------------------------------------------------

  private async runExclusive(postId: string, clinicId: string): Promise<void> {
    const lockKey = `${TRANSLATE_LOCK_PREFIX}:${clinicId}:${postId}`;
    let locked = false;
    try {
      locked = await this.cacheService.acquireLock(lockKey, TRANSLATE_LOCK_TTL_SECONDS);
      if (!locked) {
        return;
      }
      const post = await this.findPost(postId, clinicId);
      if (post && post.status === 'PUBLISHED') {
        await this.translateMissing(post, false, {});
      }
    } catch (error) {
      await this.warn('Health library background translation failed', {
        postId,
        clinicId,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      if (locked) {
        await this.cacheService.releaseLock(lockKey).catch(() => false);
      }
    }
  }

  private async translateMissing(
    post: HealthLibraryPostRow,
    force: boolean,
    actor: HealthLibraryActor
  ): Promise<void> {
    const source = post.language;
    const hash = contentHash(post);
    const existing = new Map(
      (await this.findTranslations(post.id)).map(row => [row.language, row] as const)
    );
    const translatedInto: string[] = [];
    for (const target of HEALTH_LIBRARY_LANGUAGES) {
      if (target === source) {
        continue;
      }
      const row = existing.get(target);
      const keep = row && (row.source === 'MANUAL' ? !force : row.sourceHash === hash && !force);
      if (keep) {
        continue;
      }
      const translated = await this.translateContent(post, source, target);
      await this.upsert(post, target, translated, 'MACHINE', hash, actor);
      translatedInto.push(target);
    }
    if (translatedInto.length === 0) {
      return;
    }
    await this.loggingService.log(
      LogType.SYSTEM,
      LogLevel.INFO,
      'Health library post translations updated',
      SERVICE_NAME,
      {
        postId: post.id,
        clinicId: post.clinicId,
        source,
        languages: translatedInto.join(','),
        force,
      }
    );
  }

  private async translateContent(
    post: HealthLibraryPostRow,
    source: string,
    target: string
  ): Promise<TranslatedContent> {
    const sections = Array.isArray(post.sections) ? post.sections : [];
    const texts = [
      post.title,
      post.summary,
      post.whenToSeeDoctor ?? '',
      ...sections.flatMap(section => [section.heading, section.body]),
    ];
    const out = await this.translator.translate(texts, source, target);
    const at = (index: number, fallback: string): string => out[index]?.trim() || fallback;
    return {
      title: at(0, post.title),
      summary: at(1, post.summary),
      whenToSeeDoctor: post.whenToSeeDoctor ? at(2, post.whenToSeeDoctor) : null,
      sections: sections.map((section, i) => ({
        heading: at(3 + i * 2, section.heading),
        body: at(4 + i * 2, section.body),
      })),
    };
  }

  private async upsert(
    post: HealthLibraryPostRow,
    language: HealthLibraryLanguage,
    content: TranslatedContent,
    source: HealthLibraryTranslationSource,
    sourceHash: string,
    actor: HealthLibraryActor
  ): Promise<HealthLibraryTranslationRow> {
    const data = {
      title: content.title,
      summary: content.summary,
      sections: content.sections.map(section => ({ ...section })),
      whenToSeeDoctor: content.whenToSeeDoctor,
      source,
      sourceHash,
    };
    return this.databaseService.executeHealthcareWrite<HealthLibraryTranslationRow>(
      async client =>
        this.client(client).healthLibraryPostTranslation.upsert({
          where: { postId_language: { postId: post.id, language } },
          create: { postId: post.id, clinicId: post.clinicId, language, ...data },
          update: data,
        } as PrismaDelegateArgs),
      this.auditInfo(actor, post.clinicId, post.id, { language, source })
    );
  }

  private async findTranslations(postId: string): Promise<HealthLibraryTranslationRow[]> {
    return this.databaseService.executeHealthcareRead<HealthLibraryTranslationRow[]>(async client =>
      this.client(client).healthLibraryPostTranslation.findMany({
        where: { postId },
        orderBy: { language: 'asc' },
      } as PrismaDelegateArgs)
    );
  }

  private async findPost(postId: string, clinicId: string): Promise<HealthLibraryPostRow | null> {
    return this.databaseService.executeHealthcareRead<HealthLibraryPostRow | null>(async client =>
      this.client(client).healthLibraryPost.findFirst({
        where: { id: postId, clinicId, deletedAt: null },
      } as PrismaDelegateArgs)
    );
  }

  private async requirePost(postId: string, clinicId: string): Promise<HealthLibraryPostRow> {
    const post = await this.findPost(postId, clinicId);
    if (!post) {
      throw new NotFoundException(`Health library post ${postId} not found`);
    }
    return post;
  }

  private client(client: PrismaTransactionClient): HealthLibraryClient {
    return client as unknown as HealthLibraryClient;
  }

  private auditInfo(
    actor: HealthLibraryActor,
    clinicId: string,
    resourceId: string,
    details: Record<string, string>
  ): AuditInfo {
    return {
      userId: actor.userId ?? SYSTEM_ACTOR,
      userRole: actor.role ?? SYSTEM_ACTOR,
      clinicId,
      resourceType: RESOURCE_TYPE,
      operation: 'TRANSLATE',
      resourceId,
      details,
    };
  }

  private async warn(message: string, metadata: Record<string, string | boolean>): Promise<void> {
    await this.loggingService.log(LogType.SYSTEM, LogLevel.WARN, message, SERVICE_NAME, metadata);
  }
}

function toTranslationResponse(
  row: HealthLibraryTranslationRow,
  currentHash: string
): HealthLibraryTranslationResponse {
  return {
    language: toHealthLibraryLanguage(row.language),
    title: row.title,
    summary: row.summary,
    sections: Array.isArray(row.sections) ? row.sections : [],
    whenToSeeDoctor: row.whenToSeeDoctor ?? null,
    source: row.source === 'MANUAL' ? 'MANUAL' : 'MACHINE',
    outdated: row.sourceHash !== currentHash,
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}
