/**
 * Doctor Talks: the doctor's YouTube channel and the playlists shown in the apps.
 *
 * Defaults are Dr. Chandrakumar Deshmukh's channel (@Viddhakarma) and its playlists, in the
 * order the channel shows them. Environment overrides:
 *   DOCTOR_TALKS_YOUTUBE_CHANNEL_ID  channel id (UC...)
 *   DOCTOR_TALKS_PLAYLIST_IDS        comma-separated playlist ids, in display order
 *   YOUTUBE_API_KEY                  optional YouTube Data API v3 key. With it, every playlist of the
 *                                    channel and every video is listed (new playlists appear on
 *                                    their own). Without it, the configured playlists are read from
 *                                    YouTube's public feeds, which give the 15 newest videos each.
 */

export const DOCTOR_TALKS_CHANNEL_ID_ENV = 'DOCTOR_TALKS_YOUTUBE_CHANNEL_ID';
export const DOCTOR_TALKS_PLAYLIST_IDS_ENV = 'DOCTOR_TALKS_PLAYLIST_IDS';
export const YOUTUBE_API_KEY_ENV = 'YOUTUBE_API_KEY';

export const DEFAULT_DOCTOR_TALKS_CHANNEL_ID = 'UCWw7oyXsslrmwv4tWGVzJ_Q';
export const DEFAULT_DOCTOR_TALKS_CHANNEL_TITLE = 'Dr. Chandrakumar Deshmukh';

export const DEFAULT_DOCTOR_TALKS_PLAYLIST_IDS: readonly string[] = [
  'PL3ZA4ZyCkM0t_96X_VPMUTw1sKF6C3vRT', // Viddhakarma As It Is
  'PLJuDxaNjGGIU', // Infertility Guide - viddhakarma
  'PL3ZA4ZyCkM0vTKV-AZ_LN8Pvv-GHrO27a', // Balrog - uttarsthan
  'PL3ZA4ZyCkM0upJk3v5faqRZinPzFAqIpy', // Shankha Marma - Everything you needed
  'PL3ZA4ZyCkM0uIEGnDpO1lQ3hBf-8TQnBe', // Apasmar - Epilepsy
  'PL3ZA4ZyCkM0tjWUVGrEYr3XJFLHU063l3', // Unmad - Vgbhat - Autism
  'PL3ZA4ZyCkM0sbhSRc6jatdnPl7nJRAK5Q', // Unexplained diseases
  'PL3ZA4ZyCkM0sCVCQu4-EWS7WJVlJIi5nt', // Gogate sir old case paper reading
  'PLcGJewIQZGl4', // जिना सिखो - आयुर्वेद से
];

const YOUTUBE_ID = /^[A-Za-z0-9_-]{2,64}$/;

/** A comma-separated id list as clean, de-duplicated ids (invalid entries are dropped). */
export function parseIdList(raw: string | undefined | null): string[] {
  if (!raw) return [];
  const ids: string[] = [];
  for (const part of raw.split(',')) {
    const id = part.trim();
    if (YOUTUBE_ID.test(id) && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

export function isYouTubeId(value: string): boolean {
  return YOUTUBE_ID.test(value);
}

export function channelUrl(channelId: string): string {
  return `https://www.youtube.com/channel/${channelId}`;
}

export function playlistUrl(playlistId: string): string {
  return `https://www.youtube.com/playlist?list=${playlistId}`;
}

export function videoUrl(videoId: string, playlistId?: string): string {
  return playlistId
    ? `https://www.youtube.com/watch?v=${videoId}&list=${playlistId}`
    : `https://www.youtube.com/watch?v=${videoId}`;
}

/** YouTube's own thumbnail for a video (always available, no API call). */
export function videoThumbnailUrl(videoId: string): string {
  return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
}
