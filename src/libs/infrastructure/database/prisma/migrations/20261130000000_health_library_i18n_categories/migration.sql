-- Health Library: multi-language posts and clinic-managed categories.
--   * health_library_posts.language - language the post was written in (en | hi | mr).
--     Every existing post is backfilled as English ('en'); staff set the right language
--     on a post written in Hindi or Marathi with PATCH /health-library/:id.
--   * health_library_post_translations - the post in other languages (Google Translate
--     MACHINE rows, or MANUAL staff corrections), one row per post and language.
--   * health_library_categories - treatment-type categories with per-language names.
-- Idempotent: safe to re-run and safe where `prisma db push` already created any of it.

-- 1. Post language
ALTER TABLE "health_library_posts" ADD COLUMN IF NOT EXISTS "language" TEXT NOT NULL DEFAULT 'en';

-- 2. Translations
CREATE TABLE IF NOT EXISTS "health_library_post_translations" (
  "id" TEXT NOT NULL,
  "postId" TEXT NOT NULL,
  "clinicId" TEXT NOT NULL,
  "language" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "summary" TEXT NOT NULL,
  "sections" JSONB,
  "whenToSeeDoctor" TEXT,
  "source" TEXT NOT NULL DEFAULT 'MACHINE',
  "sourceHash" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "health_library_post_translations_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "health_library_post_translations_postId_language_key"
  ON "health_library_post_translations"("postId", "language");
CREATE INDEX IF NOT EXISTS "health_library_post_translations_clinicId_language_idx"
  ON "health_library_post_translations"("clinicId", "language");

-- 3. Categories
CREATE TABLE IF NOT EXISTS "health_library_categories" (
  "id" TEXT NOT NULL,
  "clinicId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "names" JSONB,
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "health_library_categories_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "health_library_categories_clinicId_name_key"
  ON "health_library_categories"("clinicId", "name");
CREATE INDEX IF NOT EXISTS "health_library_categories_clinicId_sortOrder_idx"
  ON "health_library_categories"("clinicId", "sortOrder");
