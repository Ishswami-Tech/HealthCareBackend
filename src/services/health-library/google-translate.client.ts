/**
 * Google Cloud Translation (Basic, v2) client for Health Library content.
 *
 * Configured with GOOGLE_TRANSLATE_API_KEY (an API key restricted to the Cloud
 * Translation API). Without it the client reports itself disabled and posts stay
 * in their original language. The key travels in the `X-Goog-Api-Key` header, never
 * in the URL, so it can't end up in request logs.
 *
 * Texts are sent as plain text (`format: 'text'`, so line breaks survive) in
 * batches below Google's per-request limits; empty strings are not sent.
 */

import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@config/config.service';
import { HttpService } from '@infrastructure/http';
import { HealthcareError } from '@core/errors/healthcare-error.class';
import { ErrorCode } from '@core/errors/error-codes.enum';

export const GOOGLE_TRANSLATE_API_KEY_ENV = 'GOOGLE_TRANSLATE_API_KEY';
export const GOOGLE_TRANSLATE_API_URL_ENV = 'GOOGLE_TRANSLATE_API_URL';
const DEFAULT_API_URL = 'https://translation.googleapis.com/language/translate/v2';

/** Google recommends at most 128 texts and ~5k characters per request. */
export const MAX_TEXTS_PER_REQUEST = 100;
export const MAX_CHARS_PER_REQUEST = 5000;
const REQUEST_TIMEOUT_MS = 20000;

interface TranslateRequestBody {
  q: string[];
  source: string;
  target: string;
  format: 'text';
}

interface TranslateResponseBody {
  data?: { translations?: Array<{ translatedText?: string }> };
}

@Injectable()
export class GoogleTranslateClient {
  constructor(
    private readonly httpService: HttpService,
    private readonly configService: ConfigService
  ) {}

  isEnabled(): boolean {
    return Boolean(this.apiKey());
  }

  /**
   * Translates `texts` from `source` to `target`, returning one result per input in
   * the same order. Throws a 503 HealthcareError when not configured, and one with
   * EXTERNAL_SERVICE_INVALID_RESPONSE when Google's answer doesn't line up.
   */
  async translate(texts: readonly string[], source: string, target: string): Promise<string[]> {
    const apiKey = this.apiKey();
    if (!apiKey) {
      throw new HealthcareError(
        ErrorCode.EXTERNAL_SERVICE_UNAVAILABLE,
        'Machine translation is not configured',
        HttpStatus.SERVICE_UNAVAILABLE
      );
    }
    const results = texts.map(() => '');
    for (const batch of batchIndexes(texts)) {
      const body: TranslateRequestBody = {
        q: batch.map(index => texts[index] ?? ''),
        source,
        target,
        format: 'text',
      };
      const response = await this.httpService.post<TranslateResponseBody, TranslateRequestBody>(
        this.apiUrl(),
        body,
        {
          headers: { 'X-Goog-Api-Key': apiKey, 'Content-Type': 'application/json' },
          timeout: REQUEST_TIMEOUT_MS,
          retries: 2,
          retryDelay: 1000,
          exponentialBackoff: true,
        }
      );
      const translations = response.data?.data?.translations ?? [];
      if (translations.length !== batch.length) {
        throw new HealthcareError(
          ErrorCode.EXTERNAL_SERVICE_INVALID_RESPONSE,
          `Translation returned ${translations.length} texts for ${batch.length}`,
          HttpStatus.BAD_GATEWAY
        );
      }
      batch.forEach((index, position) => {
        results[index] = translations[position]?.translatedText ?? '';
      });
    }
    return results;
  }

  private apiKey(): string {
    return (this.configService.getEnv(GOOGLE_TRANSLATE_API_KEY_ENV) ?? '').trim();
  }

  private apiUrl(): string {
    return (
      this.configService.getEnv(GOOGLE_TRANSLATE_API_URL_ENV, DEFAULT_API_URL) ?? DEFAULT_API_URL
    );
  }
}

/**
 * Groups the indexes of the non-blank texts into request-sized batches (count and
 * total length). A single text longer than the character budget goes alone.
 */
export function batchIndexes(texts: readonly string[]): number[][] {
  const batches: number[][] = [];
  let current: number[] = [];
  let chars = 0;
  texts.forEach((text, index) => {
    if (!text.trim()) {
      return;
    }
    const tooLong = chars + text.length > MAX_CHARS_PER_REQUEST;
    if (current.length > 0 && (current.length >= MAX_TEXTS_PER_REQUEST || tooLong)) {
      batches.push(current);
      current = [];
      chars = 0;
    }
    current.push(index);
    chars += text.length;
  });
  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}
