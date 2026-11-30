/// <reference types="jest" />

import { HttpStatus } from '@nestjs/common';
import type { ConfigService } from '@config/config.service';
import type { HttpService } from '@infrastructure/http';
import { HealthcareError } from '@core/errors/healthcare-error.class';
import {
  GoogleTranslateClient,
  MAX_CHARS_PER_REQUEST,
  MAX_TEXTS_PER_REQUEST,
  batchIndexes,
} from '@services/health-library/google-translate.client';

interface PostCall {
  url: string;
  body: { q: string[]; source: string; target: string; format: string };
  options: { headers: Record<string, string> };
}

function setup(apiKey: string | undefined): {
  client: GoogleTranslateClient;
  post: jest.Mock;
  calls: () => PostCall[];
} {
  const post = jest.fn((_url: string, body: PostCall['body'], _options?: PostCall['options']) =>
    Promise.resolve({
      data: {
        data: {
          translations: body.q.map(text => ({ translatedText: `[${body.target}] ${text}` })),
        },
      },
    })
  );
  const config = {
    getEnv: (key: string, fallback?: string): string | undefined =>
      key === 'GOOGLE_TRANSLATE_API_KEY' ? apiKey : fallback,
  };
  const client = new GoogleTranslateClient(
    { post } as unknown as HttpService,
    config as unknown as ConfigService
  );
  return {
    client,
    post,
    calls: () =>
      post.mock.calls.map(([url, body, options]) => ({ url, body, options }) as PostCall),
  };
}

describe('GoogleTranslateClient', () => {
  it('is disabled without an API key and refuses to translate with a 503', async () => {
    const { client, post } = setup(undefined);
    expect(client.isEnabled()).toBe(false);
    const error = await client.translate(['hello'], 'en', 'hi').catch((e: Error) => e);
    expect(error).toBeInstanceOf(HealthcareError);
    expect((error as HealthcareError).getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect(post).not.toHaveBeenCalled();
  });

  it('sends plain text with the key in a header (never the URL) and keeps the order', async () => {
    const { client, calls } = setup(' secret-key ');
    expect(client.isEnabled()).toBe(true);

    const out = await client.translate(['Eye flu', '', 'Line 1\nLine 2'], 'en', 'mr');

    expect(out).toEqual(['[mr] Eye flu', '', '[mr] Line 1\nLine 2']);
    const [call] = calls();
    expect(call?.url).toBe('https://translation.googleapis.com/language/translate/v2');
    expect(call?.url).not.toContain('secret-key');
    expect(call?.options.headers['X-Goog-Api-Key']).toBe('secret-key');
    expect(call?.body).toEqual({
      q: ['Eye flu', 'Line 1\nLine 2'],
      source: 'en',
      target: 'mr',
      format: 'text',
    });
  });

  it('rejects an answer that does not line up with the request', async () => {
    const { client, post } = setup('key');
    post.mockResolvedValueOnce({ data: { data: { translations: [] } } });
    const error = await client.translate(['a'], 'en', 'hi').catch((e: Error) => e);
    expect((error as HealthcareError).getStatus()).toBe(HttpStatus.BAD_GATEWAY);
  });

  it('splits long input into several requests', async () => {
    const { client, post } = setup('key');
    const texts = Array.from({ length: MAX_TEXTS_PER_REQUEST + 5 }, (_, i) => `text ${i}`);
    const out = await client.translate(texts, 'hi', 'en');
    expect(post).toHaveBeenCalledTimes(2);
    expect(out[MAX_TEXTS_PER_REQUEST + 4]).toBe(`[en] text ${MAX_TEXTS_PER_REQUEST + 4}`);
  });
});

describe('batchIndexes', () => {
  it('skips blank texts and respects the count and character budgets', () => {
    expect(batchIndexes(['a', ' ', 'b'])).toEqual([[0, 2]]);
    const big = 'x'.repeat(MAX_CHARS_PER_REQUEST - 10);
    expect(batchIndexes([big, 'y'.repeat(20), 'z'])).toEqual([[0], [1, 2]]);
    expect(batchIndexes(['x'.repeat(MAX_CHARS_PER_REQUEST + 1)])).toEqual([[0]]);
  });
});
