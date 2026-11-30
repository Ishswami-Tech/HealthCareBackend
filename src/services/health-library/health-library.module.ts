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
import { DoctorTalksService } from '@services/health-library/doctor-talks.service';
import { YouTubeClient } from '@services/health-library/youtube.client';

@Module({
  imports: [CacheModule, StorageModule, EventsModule, HttpModule],
  controllers: [HealthLibraryController],
  providers: [
    HealthLibraryService,
    HealthLibraryCategoryService,
    HealthLibraryTranslationService,
    GoogleTranslateClient,
    DoctorTalksService,
    YouTubeClient,
  ],
  exports: [HealthLibraryService],
})
export class HealthLibraryModule {}
