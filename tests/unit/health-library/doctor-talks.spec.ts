/// <reference types="jest" />

import type { ConfigService } from '@config/config.service';
import type { HttpService } from '@infrastructure/http';
import type { CacheService } from '@infrastructure/cache/cache.service';
import type { LoggingService } from '@infrastructure/logging';
import type { DoctorTalksPlaylistResponse } from '@dtos/health-library.dto';
import {
  DEFAULT_DOCTOR_TALKS_PLAYLIST_IDS,
  parseIdList,
} from '@services/health-library/doctor-talks.config';
import { DoctorTalksService } from '@services/health-library/doctor-talks.service';
import {
  FEED_MAX_ENTRIES,
  MAX_DESCRIPTION_CHARS,
  YouTubeClient,
  parseIsoDuration,
  parsePlaylistFeed,
  toVideo,
} from '@services/health-library/youtube.client';

const entry = (id: string, title: string): string => `
 <entry>
  <yt:videoId>${id}</yt:videoId>
  <title>${title}</title>
  <published>2026-09-11T10:52:35+00:00</published>
  <media:group>
   <media:thumbnail url="https://i2.ytimg.com/vi/${id}/hqdefault.jpg" width="480" height="360"/>
   <media:description>About ${title}</media:description>
   <media:community>
    <media:statistics views="1270"/>
   </media:community>
  </media:group>
 </entry>`;

const feed = (title: string, entries: string[]): string =>
  `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">
 <title>${title}</title>${entries.join('')}
</feed>`;

describe('Doctor Talks config', () => {
  it('reads a comma list of playlist ids, dropping blanks, junk and repeats', () => {
    expect(parseIdList(' PLa_1 , ,PLb-2,PLa_1,bad id!,')).toEqual(['PLa_1', 'PLb-2']);
    expect(parseIdList(undefined)).toEqual([]);
  });

  it("ships the doctor's playlists by default", () => {
    expect(DEFAULT_DOCTOR_TALKS_PLAYLIST_IDS.length).toBeGreaterThanOrEqual(9);
    expect(DEFAULT_DOCTOR_TALKS_PLAYLIST_IDS).toContain('PL3ZA4ZyCkM0t_96X_VPMUTw1sKF6C3vRT');
  });
});

describe('parsePlaylistFeed', () => {
  it('reads the playlist title and its videos (Devanagari titles included)', () => {
    const playlist = parsePlaylistFeed(
      'PLcGJewIQZGl4',
      feed('जिना सिखो - आयुर्वेद से', [entry('M572LkDXlwM', 'भविष्यात काय करतील आपले पोर')])
    );
    expect(playlist).toMatchObject({
      id: 'PLcGJewIQZGl4',
      title: 'जिना सिखो - आयुर्वेद से',
      url: 'https://www.youtube.com/playlist?list=PLcGJewIQZGl4',
      complete: true,
      thumbnailUrl: 'https://i2.ytimg.com/vi/M572LkDXlwM/hqdefault.jpg',
    });
    expect(playlist?.videos).toEqual([
      {
        id: 'M572LkDXlwM',
        title: 'भविष्यात काय करतील आपले पोर',
        publishedAt: '2026-09-11T10:52:35.000Z',
        thumbnailUrl: 'https://i2.ytimg.com/vi/M572LkDXlwM/hqdefault.jpg',
        url: 'https://www.youtube.com/watch?v=M572LkDXlwM&list=PLcGJewIQZGl4',
        viewCount: 1270,
        durationSeconds: null,
        description: 'About भविष्यात काय करतील आपले पोर',
      },
    ]);
  });

  it('marks a full feed as possibly incomplete (the feed lists the 15 newest only)', () => {
    const entries = Array.from({ length: FEED_MAX_ENTRIES }, (_, i) =>
      entry(`vid${String(i).padStart(8, '0')}`, `Video ${i}`)
    );
    expect(parsePlaylistFeed('PLx', feed('Big', entries))?.complete).toBe(false);
  });

  it('leaves out private and deleted videos, and refuses a feed without a title', () => {
    const playlist = parsePlaylistFeed(
      'PLx',
      feed('Mixed', [entry('aaaaaaaaaaa', 'Private video'), entry('bbbbbbbbbbb', 'Real talk')])
    );
    expect(playlist?.videos.map(video => video.title)).toEqual(['Real talk']);
    expect(parsePlaylistFeed('PLx', feed('', []))).toBeNull();
  });

  it('turns a video without a thumbnail into the standard YouTube one', () => {
    expect(toVideo('PLx', { id: 'ccccccccccc', title: 'T' })?.thumbnailUrl).toBe(
      'https://i.ytimg.com/vi/ccccccccccc/hqdefault.jpg'
    );
    expect(toVideo('PLx', { id: '', title: 'T' })).toBeNull();
  });
});

describe('YouTubeClient (API key)', () => {
  it('lists every playlist of the channel and every video, key in a header', async () => {
    const get = jest.fn((url: string, options: { params: Record<string, string> }) => {
      if (url.endsWith('/videos')) {
        return Promise.resolve({
          data: {
            items: [
              {
                id: 'vid00000001',
                contentDetails: { duration: 'PT12M34S' },
                statistics: { viewCount: '980' },
              },
              {
                id: 'vid00000002',
                contentDetails: { duration: 'PT1H2S' },
                statistics: { viewCount: '5' },
              },
            ],
          },
        });
      }
      if (url.endsWith('/playlists')) {
        return Promise.resolve({
          data: { items: [{ id: 'PLone', snippet: { title: 'One' } }] },
        });
      }
      const page = options.params['pageToken'];
      return Promise.resolve({
        data: page
          ? {
              items: [{ snippet: { title: 'Second' }, contentDetails: { videoId: 'vid00000002' } }],
            }
          : {
              nextPageToken: 'p2',
              items: [
                { snippet: { title: 'First' }, contentDetails: { videoId: 'vid00000001' } },
                { snippet: { title: 'Deleted video' }, contentDetails: { videoId: 'vid00000009' } },
              ],
            },
      });
    });
    const client = new YouTubeClient(
      { get } as unknown as HttpService,
      { getEnv: () => 'yt-key' } as unknown as ConfigService
    );
    const playlists = await client.channelPlaylistsFromApi('UCchannel');
    expect(playlists).toHaveLength(1);
    expect(playlists[0]?.videos.map(video => video.title)).toEqual(['First', 'Second']);
    expect(playlists[0]?.videos.map(video => [video.durationSeconds, video.viewCount])).toEqual([
      [754, 980],
      [3602, 5],
    ]);
    expect(playlists[0]?.complete).toBe(true);
    for (const call of get.mock.calls) {
      const [url, options] = call as unknown as [string, { headers: Record<string, string> }];
      expect(url).not.toContain('yt-key');
      expect(options.headers['X-Goog-Api-Key']).toBe('yt-key');
    }
  });
});

describe('DoctorTalksService', () => {
  const playlist = (id: string, videos: number): DoctorTalksPlaylistResponse => ({
    id,
    title: id,
    thumbnailUrl: null,
    url: `https://www.youtube.com/playlist?list=${id}`,
    complete: true,
    videos: Array.from({ length: videos }, (_, i) => ({
      id: `${id}v${i}`.padEnd(11, '0'),
      title: `v${i}`,
      publishedAt: null,
      thumbnailUrl: 't',
      url: 'u',
      viewCount: null,
      durationSeconds: null,
      description: '',
    })),
  });

  function setup(feedResult: (id: string) => Promise<DoctorTalksPlaylistResponse | null>) {
    const store = new Map<string, unknown>();
    const cache = {
      get: jest.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
      set: jest.fn((key: string, value: unknown) => {
        store.set(key, value);
        return Promise.resolve();
      }),
    };
    const youtube = {
      hasApiKey: () => false,
      playlistFromFeed: jest.fn(feedResult),
      channelPlaylistsFromApi: jest.fn(),
    };
    const service = new DoctorTalksService(
      youtube as unknown as YouTubeClient,
      cache as unknown as CacheService,
      { getEnv: () => undefined } as unknown as ConfigService,
      { log: jest.fn().mockResolvedValue(undefined) } as unknown as LoggingService
    );
    return { service, cache, youtube, store };
  }

  it('reads every configured playlist, leaves out empty ones and caches the result', async () => {
    const { service, youtube, cache } = setup(id =>
      Promise.resolve(id === 'PLcGJewIQZGl4' ? playlist(id, 0) : playlist(id, 2))
    );
    const result = await service.get();
    expect(youtube.playlistFromFeed).toHaveBeenCalledTimes(
      DEFAULT_DOCTOR_TALKS_PLAYLIST_IDS.length
    );
    expect(result.source).toBe('youtube-feed');
    expect(result.playlists.map(p => p.id)).not.toContain('PLcGJewIQZGl4');
    expect(result.channel.url).toBe('https://www.youtube.com/channel/UCWw7oyXsslrmwv4tWGVzJ_Q');
    expect(cache.set).toHaveBeenCalledTimes(2);

    youtube.playlistFromFeed.mockClear();
    await expect(service.get()).resolves.toEqual(result);
    expect(youtube.playlistFromFeed).not.toHaveBeenCalled();
  });

  it('keeps the playlists that loaded when one feed fails', async () => {
    const { service } = setup(id =>
      id === 'PLJuDxaNjGGIU'
        ? Promise.reject(new Error('timeout'))
        : Promise.resolve(playlist(id, 1))
    );
    const result = await service.get();
    expect(result.playlists).toHaveLength(DEFAULT_DOCTOR_TALKS_PLAYLIST_IDS.length - 1);
  });

  it('serves the last good copy when YouTube cannot be reached, and 503 without one', async () => {
    const { service, store } = setup(() => Promise.reject(new Error('offline')));
    await expect(service.get()).rejects.toMatchObject({ statusCode: 503 });

    const lastGood = { channel: {}, playlists: [], source: 'youtube-feed', fetchedAt: 'x' };
    store.set('health-library:doctor-talks:v2:last-good', lastGood);
    await expect(service.get()).resolves.toBe(lastGood);
  });
});

describe('video details', () => {
  it('reads ISO 8601 lengths', () => {
    expect(parseIsoDuration('PT12M34S')).toBe(754);
    expect(parseIsoDuration('PT1H')).toBe(3600);
    expect(parseIsoDuration('P1DT1S')).toBe(86401);
    expect(parseIsoDuration('PT0S')).toBeNull();
    expect(parseIsoDuration('nonsense')).toBeNull();
  });

  it('shortens a long description and ignores a bad view count', () => {
    const video = toVideo('PLx', {
      id: 'ddddddddddd',
      title: 'T',
      description: 'x'.repeat(MAX_DESCRIPTION_CHARS + 50),
      viewCount: 'lots',
    });
    expect(video?.description.length).toBe(MAX_DESCRIPTION_CHARS + 1);
    expect(video?.viewCount).toBeNull();
  });
});
