/**
 * Doctor Talks: the doctor's YouTube videos, by playlist, for the patient apps.
 *
 * Built from YouTube (YouTubeClient) and cached for CACHE_TTL_SECONDS. A copy of the last good
 * result is kept for STALE_TTL_SECONDS: when YouTube cannot be reached, readers get that copy
 * instead of an error. Empty playlists are left out.
 */

import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@config/config.service';
import { CacheService } from '@infrastructure/cache/cache.service';
import { LoggingService } from '@infrastructure/logging';
import { LogLevel, LogType } from '@core/types';
import { HealthcareError } from '@core/errors/healthcare-error.class';
import { ErrorCode } from '@core/errors/error-codes.enum';
import type { DoctorTalksPlaylistResponse, DoctorTalksResponse } from '@dtos/health-library.dto';
import { YouTubeClient } from '@services/health-library/youtube.client';
import {
  DEFAULT_DOCTOR_TALKS_CHANNEL_ID,
  DEFAULT_DOCTOR_TALKS_CHANNEL_TITLE,
  DEFAULT_DOCTOR_TALKS_PLAYLIST_IDS,
  DOCTOR_TALKS_CHANNEL_ID_ENV,
  DOCTOR_TALKS_PLAYLIST_IDS_ENV,
  channelUrl,
  isYouTubeId,
  parseIdList,
} from '@services/health-library/doctor-talks.config';

const SERVICE_NAME = 'DoctorTalksService';
const CACHE_KEY = 'health-library:doctor-talks:v2';
const STALE_CACHE_KEY = 'health-library:doctor-talks:v2:last-good';
/** New videos show up within this time. */
export const CACHE_TTL_SECONDS = 6 * 60 * 60;
/** How long the last good result is served when YouTube cannot be reached. */
export const STALE_TTL_SECONDS = 7 * 24 * 60 * 60;

@Injectable()
export class DoctorTalksService {
  constructor(
    private readonly youtube: YouTubeClient,
    private readonly cache: CacheService,
    private readonly configService: ConfigService,
    private readonly loggingService: LoggingService
  ) {}

  async get(): Promise<DoctorTalksResponse> {
    const cached = await this.readCache(CACHE_KEY);
    if (cached) return cached;

    try {
      const fresh = await this.build();
      await Promise.all([
        this.cache.set(CACHE_KEY, fresh, CACHE_TTL_SECONDS),
        this.cache.set(STALE_CACHE_KEY, fresh, STALE_TTL_SECONDS),
      ]);
      return fresh;
    } catch (error) {
      await this.loggingService.log(
        LogType.SYSTEM,
        LogLevel.WARN,
        `Doctor Talks could not be loaded from YouTube: ${
          error instanceof Error ? error.message : String(error)
        }`,
        SERVICE_NAME
      );
      const stale = await this.readCache(STALE_CACHE_KEY);
      if (stale) return stale;
      throw new HealthcareError(
        ErrorCode.EXTERNAL_SERVICE_UNAVAILABLE,
        'Doctor Talks are not available right now. Please try again later.',
        HttpStatus.SERVICE_UNAVAILABLE
      );
    }
  }

  private async build(): Promise<DoctorTalksResponse> {
    const channelId = this.channelId();
    let playlists: DoctorTalksPlaylistResponse[];
    let source: DoctorTalksResponse['source'];

    if (this.youtube.hasApiKey()) {
      playlists = await this.youtube.channelPlaylistsFromApi(channelId);
      source = 'youtube-api';
    } else {
      // Feeds are read one at a time: a few small requests, gentle on YouTube.
      playlists = [];
      for (const playlistId of this.playlistIds()) {
        try {
          const playlist = await this.youtube.playlistFromFeed(playlistId);
          if (playlist) playlists.push(playlist);
        } catch (error) {
          await this.loggingService.log(
            LogType.SYSTEM,
            LogLevel.WARN,
            `Doctor Talks playlist feed failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
            SERVICE_NAME,
            { playlistId }
          );
        }
      }
      if (playlists.length === 0) {
        throw new Error('No Doctor Talks playlist could be read');
      }
      source = 'youtube-feed';
    }

    return {
      channel: {
        id: channelId,
        title: DEFAULT_DOCTOR_TALKS_CHANNEL_TITLE,
        url: channelUrl(channelId),
      },
      playlists: playlists.filter(playlist => playlist.videos.length > 0),
      source,
      fetchedAt: new Date().toISOString(),
    };
  }

  private async readCache(key: string): Promise<DoctorTalksResponse | null> {
    try {
      return await this.cache.get<DoctorTalksResponse>(key);
    } catch {
      return null;
    }
  }

  private channelId(): string {
    const configured = (this.configService.getEnv(DOCTOR_TALKS_CHANNEL_ID_ENV) ?? '').trim();
    return isYouTubeId(configured) ? configured : DEFAULT_DOCTOR_TALKS_CHANNEL_ID;
  }

  private playlistIds(): string[] {
    const configured = parseIdList(this.configService.getEnv(DOCTOR_TALKS_PLAYLIST_IDS_ENV));
    return configured.length > 0 ? configured : [...DEFAULT_DOCTOR_TALKS_PLAYLIST_IDS];
  }
}
