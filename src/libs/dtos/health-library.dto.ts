/**
 * Health Library DTOs — clinic-authored wellness articles & videos shown to
 * patients in the mobile app's Health Library (`HealthLibraryPost` / schema.prisma).
 *
 * Authoring (create/update/publish/archive/delete) is restricted to
 * DOCTOR / RECEPTIONIST / CLINIC_ADMIN / SUPER_ADMIN. Reading published posts
 * is open to any authenticated, clinic-scoped user (including PATIENT).
 */

import { applyDecorators } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import type { TransformFnParams } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUrl,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

export const HEALTH_LIBRARY_TABS = ['ARTICLES', 'GUIDES', 'PRACTICES', 'COURSES'] as const;
export type HealthLibraryTabValue = (typeof HEALTH_LIBRARY_TABS)[number];

export const HEALTH_LIBRARY_MEDIA_TYPES = ['ARTICLE', 'VIDEO'] as const;
export type HealthLibraryMediaTypeValue = (typeof HEALTH_LIBRARY_MEDIA_TYPES)[number];

export const HEALTH_LIBRARY_STATUSES = ['DRAFT', 'PUBLISHED', 'ARCHIVED'] as const;
export type HealthLibraryStatusValue = (typeof HEALTH_LIBRARY_STATUSES)[number];

/** Languages a post can be written in and read in (ISO 639-1): English, Hindi, Marathi. */
export const HEALTH_LIBRARY_LANGUAGES = ['en', 'hi', 'mr'] as const;
export type HealthLibraryLanguage = (typeof HEALTH_LIBRARY_LANGUAGES)[number];
export const DEFAULT_HEALTH_LIBRARY_LANGUAGE: HealthLibraryLanguage = 'en';

/**
 * Where the text of a returned post comes from:
 *   ORIGINAL - the post as written (no other language asked for, or it is already in it)
 *   MACHINE  - Google Translate of the original
 *   MANUAL   - a translation corrected by staff
 *   PENDING  - no usable translation yet: the original is returned and one is being made
 */
export const HEALTH_LIBRARY_TRANSLATION_STATUSES = [
  'ORIGINAL',
  'MACHINE',
  'MANUAL',
  'PENDING',
] as const;
export type HealthLibraryTranslationStatus = (typeof HEALTH_LIBRARY_TRANSLATION_STATUSES)[number];

export const HEALTH_LIBRARY_TRANSLATION_SOURCES = ['MACHINE', 'MANUAL'] as const;
export type HealthLibraryTranslationSource = (typeof HEALTH_LIBRARY_TRANSLATION_SOURCES)[number];

const TITLE_MAX_LENGTH = 200;
const CATEGORY_MAX_LENGTH = 60;
const READ_TIME_MAX_LENGTH = 40;
const SUMMARY_MAX_LENGTH = 500;
const WHEN_TO_SEE_DOCTOR_MAX_LENGTH = 1000;
const SECTION_HEADING_MAX_LENGTH = 150;
const SECTION_BODY_MAX_LENGTH = 4000;
const MAX_SECTIONS = 30;
const MAX_VIDEO_DURATION_SECONDS = 24 * 60 * 60;
const MAX_CATEGORY_SORT_ORDER = 10000;

/** Video links must be absolute https URLs (no host allow-list; no http/ftp/javascript). */
export const HEALTH_LIBRARY_URL_OPTIONS = {
  protocols: ['https'],
  require_protocol: true,
  require_tld: true,
  max_allowed_length: 500,
};

function trimString({ value }: TransformFnParams): string {
  return typeof value === 'string' ? value.trim() : (value as string);
}

/** Trims strings before validation so whitespace-only values fail `@IsNotEmpty`. */
const TrimString = (): PropertyDecorator => Transform(trimString);

/**
 * PATCH semantics for non-nullable fields: omitted (`undefined`) means "leave
 * unchanged" and skips validation, but an explicit `null` must still reach the
 * validators so it is rejected with a 400 instead of crashing the service.
 * (`@IsOptional()` — which `PartialType` adds to every field — also accepts null.)
 */
const RejectNullWhenPresent = (): PropertyDecorator =>
  ValidateIf((_object, value): boolean => value !== undefined);

const TitleRules = (): PropertyDecorator =>
  applyDecorators(TrimString(), IsString(), IsNotEmpty(), MaxLength(TITLE_MAX_LENGTH));
const CategoryRules = (): PropertyDecorator =>
  applyDecorators(TrimString(), IsString(), IsNotEmpty(), MaxLength(CATEGORY_MAX_LENGTH));
const SummaryRules = (): PropertyDecorator =>
  applyDecorators(TrimString(), IsString(), IsNotEmpty(), MaxLength(SUMMARY_MAX_LENGTH));
const ReadTimeRules = (): PropertyDecorator =>
  applyDecorators(TrimString(), IsString(), MaxLength(READ_TIME_MAX_LENGTH));
const WhenToSeeDoctorRules = (): PropertyDecorator =>
  applyDecorators(TrimString(), IsString(), MaxLength(WHEN_TO_SEE_DOCTOR_MAX_LENGTH));
const VideoUrlRules = (): PropertyDecorator =>
  applyDecorators(TrimString(), IsUrl(HEALTH_LIBRARY_URL_OPTIONS));
const VideoDurationRules = (): PropertyDecorator =>
  applyDecorators(
    Type(() => Number),
    IsInt(),
    Min(1),
    Max(MAX_VIDEO_DURATION_SECONDS)
  );

export class HealthLibrarySectionDto {
  @ApiProperty({ example: 'Move a little, most days' })
  @TrimString()
  @IsString()
  @IsNotEmpty()
  @MaxLength(SECTION_HEADING_MAX_LENGTH)
  heading!: string;

  @ApiProperty({ example: 'Aim for 30 minutes of brisk walking most days of the week.' })
  @TrimString()
  @IsString()
  @IsNotEmpty()
  @MaxLength(SECTION_BODY_MAX_LENGTH)
  body!: string;
}

export class CreateHealthLibraryPostDto {
  @ApiProperty({ enum: HEALTH_LIBRARY_TABS, example: 'ARTICLES' })
  @IsIn(HEALTH_LIBRARY_TABS)
  tab!: HealthLibraryTabValue;

  @ApiPropertyOptional({ enum: HEALTH_LIBRARY_MEDIA_TYPES, default: 'ARTICLE' })
  @IsOptional()
  @IsIn(HEALTH_LIBRARY_MEDIA_TYPES)
  mediaType?: HealthLibraryMediaTypeValue;

  @ApiProperty({ example: '5 Everyday Habits for a Healthier Heart' })
  @TitleRules()
  title!: string;

  @ApiProperty({ example: 'Heart Health' })
  @CategoryRules()
  category!: string;

  @ApiPropertyOptional({ example: '6 min read' })
  @IsOptional()
  @ReadTimeRules()
  readTime?: string;

  @ApiProperty({ example: 'Small, steady routines add up to real support for your heart.' })
  @SummaryRules()
  summary!: string;

  @ApiPropertyOptional({
    description:
      'Absolute https video URL (YouTube/Vimeo/direct) — required when mediaType is VIDEO (checked in the service). Cover images are uploaded via POST /health-library/:id/cover-image.',
  })
  @IsOptional()
  @VideoUrlRules()
  videoUrl?: string;

  @ApiPropertyOptional({ example: 240 })
  @IsOptional()
  @VideoDurationRules()
  videoDurationSeconds?: number;

  @ApiPropertyOptional({ type: [HealthLibrarySectionDto] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_SECTIONS)
  @ValidateNested({ each: true })
  @Type(() => HealthLibrarySectionDto)
  sections?: HealthLibrarySectionDto[];

  @ApiPropertyOptional({
    example: 'Call 112 for chest pain, breathlessness or sudden weakness.',
  })
  @IsOptional()
  @WhenToSeeDoctorRules()
  whenToSeeDoctor?: string;

  @ApiPropertyOptional({
    enum: HEALTH_LIBRARY_LANGUAGES,
    default: DEFAULT_HEALTH_LIBRARY_LANGUAGE,
    description: 'Language the post is written in; readers can ask for the others (?lang=)',
  })
  @IsOptional()
  @IsIn(HEALTH_LIBRARY_LANGUAGES)
  language?: HealthLibraryLanguage;
}

/**
 * PATCH body. Every field is optional (omit = unchanged). Required columns
 * (tab, mediaType, title, category, summary, sections) reject an explicit
 * `null` with a 400; the genuinely optional ones (readTime, videoUrl,
 * videoDurationSeconds, whenToSeeDoctor) accept `null` to clear the value.
 * The cover image is only settable through the upload endpoint, never here.
 */
export class UpdateHealthLibraryPostDto {
  @ApiPropertyOptional({ enum: HEALTH_LIBRARY_TABS })
  @RejectNullWhenPresent()
  @IsIn(HEALTH_LIBRARY_TABS)
  tab?: HealthLibraryTabValue;

  @ApiPropertyOptional({ enum: HEALTH_LIBRARY_MEDIA_TYPES })
  @RejectNullWhenPresent()
  @IsIn(HEALTH_LIBRARY_MEDIA_TYPES)
  mediaType?: HealthLibraryMediaTypeValue;

  @ApiPropertyOptional({ example: '5 Everyday Habits for a Healthier Heart' })
  @RejectNullWhenPresent()
  @TitleRules()
  title?: string;

  @ApiPropertyOptional({ example: 'Heart Health' })
  @RejectNullWhenPresent()
  @CategoryRules()
  category?: string;

  @ApiPropertyOptional({ example: '6 min read', nullable: true })
  @IsOptional()
  @ReadTimeRules()
  readTime?: string | null;

  @ApiPropertyOptional({
    example: 'Small, steady routines add up to real support for your heart.',
  })
  @RejectNullWhenPresent()
  @SummaryRules()
  summary?: string;

  @ApiPropertyOptional({
    description: 'Absolute https video URL; null clears it (not allowed for VIDEO posts)',
    nullable: true,
  })
  @IsOptional()
  @VideoUrlRules()
  videoUrl?: string | null;

  @ApiPropertyOptional({ example: 240, nullable: true })
  @IsOptional()
  @VideoDurationRules()
  videoDurationSeconds?: number | null;

  @ApiPropertyOptional({
    type: [HealthLibrarySectionDto],
    description: 'Replaces all sections; send [] to clear',
  })
  @RejectNullWhenPresent()
  @IsArray()
  @ArrayMaxSize(MAX_SECTIONS)
  @ValidateNested({ each: true })
  @Type(() => HealthLibrarySectionDto)
  sections?: HealthLibrarySectionDto[];

  @ApiPropertyOptional({
    example: 'Call 112 for chest pain, breathlessness or sudden weakness.',
    nullable: true,
  })
  @IsOptional()
  @WhenToSeeDoctorRules()
  whenToSeeDoctor?: string | null;

  @ApiPropertyOptional({ enum: HEALTH_LIBRARY_LANGUAGES })
  @RejectNullWhenPresent()
  @IsIn(HEALTH_LIBRARY_LANGUAGES)
  language?: HealthLibraryLanguage;
}

const LangQuery = (): PropertyDecorator =>
  applyDecorators(
    ApiPropertyOptional({
      enum: HEALTH_LIBRARY_LANGUAGES,
      description:
        'Reader language. Posts written in another language come back translated when a translation exists (translationStatus tells which).',
    }),
    IsOptional(),
    IsIn(HEALTH_LIBRARY_LANGUAGES)
  );

/** `?lang=` on single-post reads. */
export class HealthLibraryLanguageQueryDto {
  @LangQuery()
  lang?: HealthLibraryLanguage;
}

export class ListHealthLibraryCategoriesQueryDto {
  @LangQuery()
  lang?: HealthLibraryLanguage;

  @ApiPropertyOptional({
    enum: HEALTH_LIBRARY_TABS,
    description: 'Count only posts of this tab (chips for one tab of the library)',
  })
  @IsOptional()
  @IsIn(HEALTH_LIBRARY_TABS)
  tab?: HealthLibraryTabValue;
}

export class ListHealthLibraryQueryDto {
  @LangQuery()
  lang?: HealthLibraryLanguage;

  @ApiPropertyOptional({ enum: HEALTH_LIBRARY_TABS })
  @IsOptional()
  @IsIn(HEALTH_LIBRARY_TABS)
  tab?: HealthLibraryTabValue;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(60)
  category?: string;

  @ApiPropertyOptional({ enum: HEALTH_LIBRARY_MEDIA_TYPES })
  @IsOptional()
  @IsIn(HEALTH_LIBRARY_MEDIA_TYPES)
  mediaType?: HealthLibraryMediaTypeValue;

  @ApiPropertyOptional({
    enum: HEALTH_LIBRARY_STATUSES,
    description: 'Staff only — patients and other read-only roles always see PUBLISHED',
  })
  @IsOptional()
  @IsIn(HEALTH_LIBRARY_STATUSES)
  status?: HealthLibraryStatusValue;

  @ApiPropertyOptional({ example: 'sleep' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @ApiPropertyOptional({ default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @ApiPropertyOptional({ default: 0 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number;
}

/** Display name of a category per language; English falls back to `name`. */
export class HealthLibraryCategoryNamesDto {
  @ApiPropertyOptional({ example: 'Eyes' })
  @IsOptional()
  @CategoryRules()
  en?: string;

  @ApiPropertyOptional({ example: 'आँखें' })
  @IsOptional()
  @CategoryRules()
  hi?: string;

  @ApiPropertyOptional({ example: 'डोळे' })
  @IsOptional()
  @CategoryRules()
  mr?: string;
}

export class CreateHealthLibraryCategoryDto {
  @ApiProperty({
    example: 'Eyes',
    description: 'Category name stored on posts (HealthLibraryPost.category); unique per clinic',
  })
  @CategoryRules()
  name!: string;

  @ApiPropertyOptional({
    type: HealthLibraryCategoryNamesDto,
    description: 'Names in other languages. Missing ones are machine-translated when possible.',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => HealthLibraryCategoryNamesDto)
  names?: HealthLibraryCategoryNamesDto;

  @ApiPropertyOptional({ example: 10, description: 'Lower comes first' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(MAX_CATEGORY_SORT_ORDER)
  sortOrder?: number;
}

/** PATCH body: renaming also moves every post of the old name to the new one. */
export class UpdateHealthLibraryCategoryDto {
  @ApiPropertyOptional({ example: 'Eyes' })
  @RejectNullWhenPresent()
  @CategoryRules()
  name?: string;

  @ApiPropertyOptional({
    type: HealthLibraryCategoryNamesDto,
    description: 'Replaces the per-language names',
  })
  @RejectNullWhenPresent()
  @ValidateNested()
  @Type(() => HealthLibraryCategoryNamesDto)
  names?: HealthLibraryCategoryNamesDto;

  @ApiPropertyOptional({ example: 10 })
  @RejectNullWhenPresent()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(MAX_CATEGORY_SORT_ORDER)
  sortOrder?: number;
}

/** Staff correction of a post in one language (stored as a MANUAL translation). */
export class UpsertHealthLibraryTranslationDto {
  @ApiProperty({ example: 'डोळ्यांचा फ्लू - आयुर्वेद दृष्टिकोन' })
  @TitleRules()
  title!: string;

  @ApiProperty()
  @SummaryRules()
  summary!: string;

  @ApiProperty({ type: [HealthLibrarySectionDto] })
  @IsArray()
  @ArrayMaxSize(MAX_SECTIONS)
  @ValidateNested({ each: true })
  @Type(() => HealthLibrarySectionDto)
  sections!: HealthLibrarySectionDto[];

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @WhenToSeeDoctorRules()
  whenToSeeDoctor?: string | null;
}

export class RefreshHealthLibraryTranslationsDto {
  @ApiPropertyOptional({
    default: false,
    description:
      'Also replace staff (MANUAL) translations. By default only missing or outdated machine translations are redone.',
  })
  @IsOptional()
  @IsBoolean()
  force?: boolean;
}

export interface HealthLibrarySectionResponse {
  heading: string;
  body: string;
}

export interface HealthLibraryPostResponse {
  id: string;
  clinicId: string;
  tab: HealthLibraryTabValue;
  mediaType: HealthLibraryMediaTypeValue;
  status: HealthLibraryStatusValue;
  title: string;
  category: string;
  readTime: string | null;
  summary: string;
  coverImageUrl: string | null;
  videoUrl: string | null;
  videoDurationSeconds: number | null;
  sections: HealthLibrarySectionResponse[];
  whenToSeeDoctor: string | null;
  /** Language of the returned title/summary/sections. */
  language: HealthLibraryLanguage;
  /** Language the post was written in. */
  originalLanguage: HealthLibraryLanguage;
  translationStatus: HealthLibraryTranslationStatus;
  /** A staff translation made before the original was last edited (still returned). */
  translationOutdated: boolean;
  viewCount: number;
  publishedAt: string | null;
  /** Only returned to author roles — omitted for PATIENT / read-only callers. */
  authorId?: string;
  authorName: string | null;
  authorRole: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface HealthLibraryListResponse {
  items: HealthLibraryPostResponse[];
  total: number;
}

export interface HealthLibraryCategoryResponse {
  /** null for a category that posts use but nobody has added to the clinic's list yet. */
  id: string | null;
  name: string;
  /** Name in the requested language (falls back to `name`). */
  label: string;
  names: Partial<Record<HealthLibraryLanguage, string>>;
  sortOrder: number;
  /** Posts in this category the caller can see (published only, for patients). */
  postCount: number;
}

export interface HealthLibraryCategoryListResponse {
  items: HealthLibraryCategoryResponse[];
}

/** One video of a Doctor Talks playlist (opened in YouTube). */
export interface DoctorTalksVideoResponse {
  id: string;
  title: string;
  /** When the video was published (ISO), when YouTube reports it. */
  publishedAt: string | null;
  thumbnailUrl: string;
  /** Opens the video in YouTube, inside its playlist. */
  url: string;
  /** YouTube view count, when known. */
  viewCount: number | null;
  /** Length in seconds (YouTube Data API only; null from the public feeds). */
  durationSeconds: number | null;
  /** The video's description (shortened), '' when none. */
  description: string;
}

export interface DoctorTalksPlaylistResponse {
  id: string;
  title: string;
  thumbnailUrl: string | null;
  url: string;
  videos: DoctorTalksVideoResponse[];
  /**
   * False when only the newest videos are listed (public feed, 15 per playlist); the playlist
   * link shows the rest on YouTube.
   */
  complete: boolean;
}

/** GET /health-library/doctor-talks: the doctor's YouTube channel, by playlist. */
export interface DoctorTalksResponse {
  channel: { id: string; title: string; url: string };
  playlists: DoctorTalksPlaylistResponse[];
  source: 'youtube-api' | 'youtube-feed';
  fetchedAt: string;
}

export interface HealthLibraryTranslationResponse {
  language: HealthLibraryLanguage;
  title: string;
  summary: string;
  sections: HealthLibrarySectionResponse[];
  whenToSeeDoctor: string | null;
  source: HealthLibraryTranslationSource;
  /** Made from an older version of the original. */
  outdated: boolean;
  updatedAt: string;
}

export interface HealthLibraryTranslationListResponse {
  originalLanguage: HealthLibraryLanguage;
  /** False when no translation provider is configured (GOOGLE_TRANSLATE_API_KEY). */
  machineTranslationEnabled: boolean;
  items: HealthLibraryTranslationResponse[];
}
