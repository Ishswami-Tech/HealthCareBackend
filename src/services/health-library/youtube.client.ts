/**
 * Reads a YouTube channel's playlists and videos for Doctor Talks.
 *
 * - With YOUTUBE_API_KEY (YouTube Data API v3): every playlist of the channel and every video.
 *   The key travels in the `X-Goog-Api-Key` header, never in the URL.
 * - Without it: the configured playlists from YouTube's public Atom feeds (no key; each feed
 *   lists the 15 newest videos of the playlist).
 *
 * Private and deleted videos are left out. Nothing here is patient data.
 */

import { HttpStatus, Injectable } from '@nestjs/common';
import { XMLParser } from 'fast-xml-parser';
import { ConfigService } from '@config/config.service';
import { HttpService } from '@infrastructure/http';
import { HealthcareError } from '@core/errors/healthcare-error.class';
import { ErrorCode } from '@core/errors/error-codes.enum';
import type {
  DoctorTalksPlaylistResponse,
  DoctorTalksVideoResponse,
} from '@dtos/health-library.dto';
import {
  YOUTUBE_API_KEY_ENV,
  isYouTubeId,
  playlistUrl,
  videoThumbnailUrl,
  videoUrl,
} from '@services/health-library/doctor-talks.config';

const API_BASE = 'https://www.googleapis.com/youtube/v3';
const FEED_URL = 'https://www.youtube.com/feeds/videos.xml';
const REQUEST_TIMEOUT_MS = 15000;
/** Safety cap on API paging (50 per page). */
const MAX_PAGES = 10;
const HIDDEN_TITLES = new Set(['Private video', 'Deleted video']);

/** Public feed: the 15 newest entries per playlist. */
export const FEED_MAX_ENTRIES = 15;

interface ApiThumbnails {
  medium?: { url?: string };
  high?: { url?: string };
  default?: { url?: string };
}

interface ApiPlaylistsPage {
  nextPageToken?: string;
  items?: Array<{ id?: string; snippet?: { title?: string; thumbnails?: ApiThumbnails } }>;
}

interface ApiPlaylistItemsPage {
  nextPageToken?: string;
  items?: Array<{
    snippet?: {
      title?: string;
      description?: string;
      thumbnails?: ApiThumbnails;
      resourceId?: { videoId?: string };
    };
    contentDetails?: { videoId?: string; videoPublishedAt?: string };
  }>;
}

interface FeedEntry {
  'yt:videoId'?: string;
  title?: string | number;
  published?: string;
  'media:group'?: {
    'media:thumbnail'?: { url?: string };
    'media:description'?: string | number;
    'media:community'?: { 'media:statistics'?: { views?: string | number } };
  };
}

interface ApiVideosPage {
  items?: Array<{
    id?: string;
    contentDetails?: { duration?: string };
    statistics?: { viewCount?: string };
  }>;
}

/** Longest description kept per video (the screen shows it under the player). */
export const MAX_DESCRIPTION_CHARS = 1500;

interface FeedDocument {
  feed?: { title?: string | number; entry?: FeedEntry | FeedEntry[] };
}

function pickThumbnail(thumbnails: ApiThumbnails | undefined): string | null {
  return thumbnails?.high?.url ?? thumbnails?.medium?.url ?? thumbnails?.default?.url ?? null;
}

function isoOrNull(value: string | undefined): string | null {
  if (!value) return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

/** A video entry, or null when it is not one we show (no id, private, deleted). */
export function toVideo(
  playlistId: string,
  raw: {
    id?: string | undefined;
    title?: string | undefined;
    publishedAt?: string | undefined;
    thumbnailUrl?: string | null | undefined;
    viewCount?: string | number | undefined;
    durationSeconds?: number | null | undefined;
    description?: string | undefined;
  }
): DoctorTalksVideoResponse | null {
  const id = (raw.id ?? '').trim();
  const title = (raw.title ?? '').trim();
  if (!isYouTubeId(id) || !title || HIDDEN_TITLES.has(title)) return null;
  return {
    id,
    title,
    publishedAt: isoOrNull(raw.publishedAt),
    thumbnailUrl: raw.thumbnailUrl ?? videoThumbnailUrl(id),
    url: videoUrl(id, playlistId),
    viewCount: toCount(raw.viewCount),
    durationSeconds:
      typeof raw.durationSeconds === 'number' && raw.durationSeconds > 0
        ? raw.durationSeconds
        : null,
    description: shortenDescription(raw.description),
  };
}

function toCount(value: string | number | undefined): number | null {
  if (value === undefined || value === '') return null;
  const count = Number(value);
  return Number.isFinite(count) && count >= 0 ? Math.floor(count) : null;
}

function shortenDescription(value: string | undefined): string {
  const text = (value ?? '').trim();
  return text.length > MAX_DESCRIPTION_CHARS
    ? `${text.slice(0, MAX_DESCRIPTION_CHARS).trimEnd()}…`
    : text;
}

/** ISO 8601 duration ("PT1H2M3S") in seconds, or null. */
export function parseIsoDuration(value: string | undefined): number | null {
  const match = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value ?? '');
  if (!match) return null;
  const [, d, h, m, s] = match;
  const total =
    Number(d ?? 0) * 86400 + Number(h ?? 0) * 3600 + Number(m ?? 0) * 60 + Number(s ?? 0);
  return total > 0 ? total : null;
}

/** Parses a YouTube playlist Atom feed into a playlist (null when it has no title). */
export function parsePlaylistFeed(
  playlistId: string,
  xml: string
): DoctorTalksPlaylistResponse | null {
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '' });
  const document = parser.parse(xml) as FeedDocument;
  const feed = document.feed;
  const title = String(feed?.title ?? '').trim();
  if (!feed || !title) return null;
  const entries = Array.isArray(feed.entry) ? feed.entry : feed.entry ? [feed.entry] : [];
  const videos = entries
    .map(entry =>
      toVideo(playlistId, {
        id: entry['yt:videoId'],
        title: String(entry.title ?? ''),
        publishedAt: entry.published,
        thumbnailUrl: entry['media:group']?.['media:thumbnail']?.url ?? null,
        viewCount: entry['media:group']?.['media:community']?.['media:statistics']?.views,
        description: String(entry['media:group']?.['media:description'] ?? ''),
      })
    )
    .filter((video): video is DoctorTalksVideoResponse => video !== null);
  return {
    id: playlistId,
    title,
    thumbnailUrl: videos[0]?.thumbnailUrl ?? null,
    url: playlistUrl(playlistId),
    videos,
    // A feed holding the maximum number of entries may have cut older videos off.
    complete: entries.length < FEED_MAX_ENTRIES,
  };
}

@Injectable()
export class YouTubeClient {
  constructor(
    private readonly httpService: HttpService,
    private readonly configService: ConfigService
  ) {}

  hasApiKey(): boolean {
    return Boolean(this.apiKey());
  }

  /** Every playlist of the channel with all its videos (YouTube Data API). */
  async channelPlaylistsFromApi(channelId: string): Promise<DoctorTalksPlaylistResponse[]> {
    const lists: Array<{ id: string; title: string; thumbnailUrl: string | null }> = [];
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const data = await this.apiGet<ApiPlaylistsPage>('playlists', {
        part: 'snippet',
        channelId,
        maxResults: '50',
        ...(pageToken ? { pageToken } : {}),
      });
      for (const item of data.items ?? []) {
        const id = item.id ?? '';
        const title = (item.snippet?.title ?? '').trim();
        if (isYouTubeId(id) && title) {
          lists.push({ id, title, thumbnailUrl: pickThumbnail(item.snippet?.thumbnails) });
        }
      }
      pageToken = data.nextPageToken;
      if (!pageToken) break;
    }

    const playlists: DoctorTalksPlaylistResponse[] = [];
    for (const list of lists) {
      const videos = await this.playlistVideosFromApi(list.id);
      playlists.push({
        id: list.id,
        title: list.title,
        thumbnailUrl: list.thumbnailUrl ?? videos[0]?.thumbnailUrl ?? null,
        url: playlistUrl(list.id),
        videos,
        complete: true,
      });
    }
    return playlists;
  }

  /** One configured playlist from its public feed (no key needed). */
  async playlistFromFeed(playlistId: string): Promise<DoctorTalksPlaylistResponse | null> {
    const response = await this.httpService.get<string>(FEED_URL, {
      params: { playlist_id: playlistId },
      responseType: 'text',
      timeout: REQUEST_TIMEOUT_MS,
      retries: 1,
      retryDelay: 1000,
    });
    return parsePlaylistFeed(playlistId, String(response.data ?? ''));
  }

  private async playlistVideosFromApi(playlistId: string): Promise<DoctorTalksVideoResponse[]> {
    const videos: DoctorTalksVideoResponse[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const data = await this.apiGet<ApiPlaylistItemsPage>('playlistItems', {
        part: 'snippet,contentDetails',
        playlistId,
        maxResults: '50',
        ...(pageToken ? { pageToken } : {}),
      });
      for (const item of data.items ?? []) {
        const video = toVideo(playlistId, {
          id: item.contentDetails?.videoId ?? item.snippet?.resourceId?.videoId,
          title: item.snippet?.title,
          publishedAt: item.contentDetails?.videoPublishedAt,
          thumbnailUrl: pickThumbnail(item.snippet?.thumbnails),
          description: item.snippet?.description,
        });
        if (video) videos.push(video);
      }
      pageToken = data.nextPageToken;
      if (!pageToken) break;
    }
    return this.withVideoDetails(videos);
  }

  /** Length and view count for the videos (videos.list, 50 ids per request). */
  private async withVideoDetails(
    videos: DoctorTalksVideoResponse[]
  ): Promise<DoctorTalksVideoResponse[]> {
    const details = new Map<string, { durationSeconds: number | null; viewCount: number | null }>();
    for (let i = 0; i < videos.length; i += 50) {
      const ids = videos.slice(i, i + 50).map(video => video.id);
      const data = await this.apiGet<ApiVideosPage>('videos', {
        part: 'contentDetails,statistics',
        id: ids.join(','),
        maxResults: '50',
      });
      for (const item of data.items ?? []) {
        if (!item.id) continue;
        details.set(item.id, {
          durationSeconds: parseIsoDuration(item.contentDetails?.duration),
          viewCount: toCount(item.statistics?.viewCount),
        });
      }
    }
    return videos.map(video => ({ ...video, ...(details.get(video.id) ?? {}) }));
  }

  private async apiGet<T>(path: string, params: Record<string, string>): Promise<T> {
    const apiKey = this.apiKey();
    if (!apiKey) {
      throw new HealthcareError(
        ErrorCode.EXTERNAL_SERVICE_UNAVAILABLE,
        'YouTube API key is not configured',
        HttpStatus.SERVICE_UNAVAILABLE
      );
    }
    const response = await this.httpService.get<T>(`${API_BASE}/${path}`, {
      params,
      headers: { 'X-Goog-Api-Key': apiKey },
      timeout: REQUEST_TIMEOUT_MS,
      retries: 1,
      retryDelay: 1000,
    });
    return response.data;
  }

  private apiKey(): string {
    return (this.configService.getEnv(YOUTUBE_API_KEY_ENV) ?? '').trim();
  }
}
