import { Module } from '@nestjs/common';
import { CacheModule } from '@infrastructure/cache/cache.module';
import { StorageModule } from '@infrastructure/storage/storage.module';
import { EventsModule } from '@infrastructure/events/events.module';
import { HttpModule } from '@infrastructure/http';
import { HealthLibraryController } from '@services/health-library/health-library.controller';
import { HealthLibraryService } from '@services/health-library/health-library.service';
import { HealthLibraryCategoryService } from '@services/health-library/health-library-category.service';
import { HealthLibraryTranslationService } from '@services/health-library/health-library-translation.service';
import { GoogleTranslateClient } from '@services/health-library/google-translate.client';

@Module({
  imports: [CacheModule, StorageModule, EventsModule, HttpModule],
  controllers: [HealthLibraryController],
  providers: [
    HealthLibraryService,
    HealthLibraryCategoryService,
    HealthLibraryTranslationService,
    GoogleTranslateClient,
  ],
  exports: [HealthLibraryService],
})
export class HealthLibraryModule {}
