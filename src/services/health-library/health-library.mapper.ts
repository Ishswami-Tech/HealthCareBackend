/**
 * Maps a persisted Health Library row to its public response shape.
 */

import {
  DEFAULT_HEALTH_LIBRARY_LANGUAGE,
  HEALTH_LIBRARY_LANGUAGES,
} from '@dtos/health-library.dto';
import type { HealthLibraryLanguage, HealthLibraryPostResponse } from '@dtos/health-library.dto';
import type { HealthLibraryPostRow } from '@services/health-library/health-library.types';

/** Roles whose byline reads "Dr. …" (the clinic's doctors). */
const DOCTOR_AUTHOR_ROLES = new Set(['DOCTOR', 'ASSISTANT_DOCTOR']);

/**
 * The byline name: first and last name, with "Dr." in front for a doctor author unless the name
 * already starts with it. Other staff keep their plain name.
 */
export function healthLibraryAuthorName(author: HealthLibraryPostRow['author']): string | null {
  if (!author) return null;
  const name = [author.firstName, author.lastName].filter(Boolean).join(' ').trim();
  if (!name) return null;
  if (!DOCTOR_AUTHOR_ROLES.has(String(author.role).toUpperCase())) return name;
  return /^dr\.?\s/i.test(name) ? name : `Dr. ${name}`;
}

export function toHealthLibraryResponse(
  row: HealthLibraryPostRow,
  includeAuthorId: boolean
): HealthLibraryPostResponse {
  const authorName = healthLibraryAuthorName(row.author);

  return {
    id: row.id,
    clinicId: row.clinicId,
    tab: row.tab,
    mediaType: row.mediaType,
    status: row.status,
    title: row.title,
    category: row.category,
    readTime: row.readTime ?? null,
    summary: row.summary,
    coverImageUrl: row.coverImageUrl ?? null,
    videoUrl: row.videoUrl ?? null,
    videoDurationSeconds: row.videoDurationSeconds ?? null,
    sections: Array.isArray(row.sections) ? row.sections : [],
    whenToSeeDoctor: row.whenToSeeDoctor ?? null,
    language: toHealthLibraryLanguage(row.language),
    originalLanguage: toHealthLibraryLanguage(row.language),
    translationStatus: 'ORIGINAL',
    translationOutdated: false,
    viewCount: row.viewCount,
    publishedAt: row.publishedAt ? new Date(row.publishedAt).toISOString() : null,
    // Staff-only: patients never learn which user authored a post.
    ...(includeAuthorId ? { authorId: row.authorId } : {}),
    authorName,
    authorRole: row.author?.role ?? null,
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}

/** A stored language code as a supported language (anything unknown reads as the default). */
export function toHealthLibraryLanguage(value: string | null | undefined): HealthLibraryLanguage {
  return (HEALTH_LIBRARY_LANGUAGES as readonly string[]).includes(value ?? '')
    ? (value as HealthLibraryLanguage)
    : DEFAULT_HEALTH_LIBRARY_LANGUAGE;
}
