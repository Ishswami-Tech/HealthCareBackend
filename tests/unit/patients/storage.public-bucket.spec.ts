/// <reference types="jest" />
/**
 * S3StorageService public-asset bucket: public uploads go to S3_PUBLIC_BUCKET under
 * `<clinic-slug>/shared/<folder>/...` with the Contabo shared-bucket link
 * (`<endpoint>/<tenant>:<bucket>/<key>`), private uploads and PHI never do, and
 * deleteFile picks the bucket from the key.
 */

import {
  S3StorageService,
  buildPublicBaseUrl,
  isPublicBucketKey,
  slugifyStorageScope,
} from '@infrastructure/storage/s3-storage.service';

const sendMock = jest.fn();

jest.mock('uuid', () => ({ v4: () => 'uuid-1' }));
jest.mock('@config/config.service', () => ({ ConfigService: class ConfigService {} }));
jest.mock('@infrastructure/logging', () => ({ LoggingService: class LoggingService {} }));
jest.mock('@aws-sdk/client-s3', () => {
  class Command {
    constructor(public readonly input: Record<string, unknown>) {}
  }
  return {
    S3Client: class S3Client {
      send = (command: unknown) => sendMock(command) as Promise<unknown>;
    },
    PutObjectCommand: class PutObjectCommand extends Command {},
    GetObjectCommand: class GetObjectCommand extends Command {},
    DeleteObjectCommand: class DeleteObjectCommand extends Command {},
    HeadObjectCommand: class HeadObjectCommand extends Command {},
  };
});
jest.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: jest.fn() }));

const TENANT = '14d30d64c74a437991db265fa67aa23e';
const ENDPOINT = 'https://eu2.contabostorage.com';
const BASE_CONFIG: Record<string, unknown> = {
  S3_ENABLED: true,
  S3_PROVIDER: 'contabo',
  S3_ENDPOINT: ENDPOINT,
  S3_REGION: 'eu-central-1',
  S3_BUCKET: 'healthcaredata',
  S3_ACCESS_KEY_ID: 'AKIA123',
  S3_SECRET_ACCESS_KEY: 'secret',
};
const PUBLIC_CONFIG = { S3_PUBLIC_BUCKET: 'public-assets', S3_TENANT_ID: TENANT };

async function createService(overrides: Record<string, unknown> = {}): Promise<S3StorageService> {
  const values = { ...BASE_CONFIG, ...overrides };
  const configService = {
    get: jest.fn((key: string, fallback?: unknown) => (key in values ? values[key] : fallback)),
  };
  const logging = { log: jest.fn().mockResolvedValue(undefined) };
  const service = new S3StorageService(configService as never, logging as never);
  await service.onModuleInit();
  return service;
}

function lastInput(): Record<string, unknown> {
  const call = sendMock.mock.calls[sendMock.mock.calls.length - 1];
  return (call?.[0] as { input: Record<string, unknown> }).input;
}

beforeEach(() => {
  sendMock.mockReset();
  sendMock.mockResolvedValue({});
});

describe('slugifyStorageScope', () => {
  it.each([
    ['Dr. Chandrakumar Deshmukh', 'dr-chandrakumar-deshmukh'],
    ['  Vishwa  Yog -- Clinic  ', 'vishwa-yog-clinic'],
    ['Clínica São José', 'clinica-sao-jose'],
    ['dr-chandrakumar-deshmukh', 'dr-chandrakumar-deshmukh'],
  ])('%s -> %s', (input, expected) => {
    expect(slugifyStorageScope(input)).toBe(expected);
  });

  it('uses the platform scope for an empty or symbol-only value', () => {
    expect(slugifyStorageScope(undefined)).toBe('platform');
    expect(slugifyStorageScope('')).toBe('platform');
    expect(slugifyStorageScope('...')).toBe('platform');
  });

  it('never returns a private-bucket folder name', () => {
    expect(slugifyStorageScope('Documents')).toBe('documents-clinic');
    expect(isPublicBucketKey(`${slugifyStorageScope('Images')}/shared/images/x.png`)).toBe(true);
  });

  it('caps the slug at 63 characters without a trailing dash', () => {
    const slug = slugifyStorageScope(`${'a'.repeat(62)} b`);
    expect(slug.length).toBeLessThanOrEqual(63);
    expect(slug.endsWith('-')).toBe(false);
  });
});

describe('isPublicBucketKey', () => {
  it('treats keys that start with a folder as private-bucket keys', () => {
    expect(isPublicBucketKey('library-covers/u-post.jpg')).toBe(false);
    expect(isPublicBucketKey('documents/u-doc.pdf')).toBe(false);
    expect(isPublicBucketKey('video-recordings/appt/rec.mp4')).toBe(false);
  });

  it('treats keys that start with a scope as public-bucket keys', () => {
    expect(isPublicBucketKey('dr-chandrakumar-deshmukh/shared/library-covers/u-post.jpg')).toBe(
      true
    );
    expect(isPublicBucketKey('platform/shared/qr-codes/u-qr.png')).toBe(true);
  });

  it('never treats a URL or a bare file name as a public-bucket key', () => {
    expect(isPublicBucketKey('https://eu2.contabostorage.com/x:public-assets/a/b.jpg')).toBe(false);
    expect(isPublicBucketKey('s3://public-assets/a/b.jpg')).toBe(false);
    expect(isPublicBucketKey('cover.jpg')).toBe(false);
    expect(isPublicBucketKey('')).toBe(false);
  });
});

describe('buildPublicBaseUrl', () => {
  it('builds the Contabo shared-bucket form from the tenant id', () => {
    expect(
      buildPublicBaseUrl({ endpoint: `${ENDPOINT}/`, tenantId: TENANT, bucket: 'public-assets' })
    ).toBe(`${ENDPOINT}/${TENANT}:public-assets`);
  });

  it('prefers an explicit base URL and trims its trailing slash', () => {
    expect(
      buildPublicBaseUrl({
        explicitBaseUrl: 'https://cdn.example.com/assets/',
        endpoint: ENDPOINT,
        tenantId: TENANT,
        bucket: 'public-assets',
      })
    ).toBe('https://cdn.example.com/assets');
  });

  it('is empty when neither an explicit URL nor a tenant id is known', () => {
    expect(buildPublicBaseUrl({ endpoint: ENDPOINT, bucket: 'public-assets' })).toBe('');
  });
});

describe('uploadFile with a public bucket', () => {
  it('stores a public file under the clinic scope and returns its shared link', async () => {
    const service = await createService(PUBLIC_CONFIG);

    const result = await service.uploadFile(
      Buffer.from('jpg'),
      'post-1-1.jpg',
      'library-covers',
      'image/jpeg',
      true,
      false,
      'Dr. Chandrakumar Deshmukh'
    );

    const key = 'dr-chandrakumar-deshmukh/shared/library-covers/uuid-1-post-1-1.jpg';
    expect(lastInput()).toMatchObject({
      Bucket: 'public-assets',
      Key: key,
      ContentType: 'image/jpeg',
      ACL: 'public-read',
    });
    expect(result).toEqual({
      success: true,
      key,
      url: `${ENDPOINT}/${TENANT}:public-assets/${key}`,
    });
  });

  it('files a public upload with no owner under the platform scope', async () => {
    const service = await createService(PUBLIC_CONFIG);

    const result = await service.uploadFile(
      Buffer.from('png'),
      'qr.png',
      'qr-codes',
      'image/png',
      true
    );

    expect(result.key).toBe('platform/shared/qr-codes/uuid-1-qr.png');
    expect(lastInput()).toMatchObject({ Bucket: 'public-assets' });
  });

  it('keeps private files in the main bucket with their old key and link', async () => {
    const service = await createService(PUBLIC_CONFIG);

    const result = await service.uploadFile(
      Buffer.from('pdf'),
      'doc.pdf',
      'documents',
      'application/pdf',
      false,
      false,
      'Dr. Chandrakumar Deshmukh'
    );

    expect(lastInput()).toMatchObject({
      Bucket: 'healthcaredata',
      Key: 'documents/uuid-1-doc.pdf',
    });
    expect(lastInput()).not.toHaveProperty('ACL');
    expect(result.url).toBe(`${ENDPOINT}/AKIA123:healthcaredata/documents/uuid-1-doc.pdf`);
  });

  it('never sends a PHI folder to the public bucket, even when marked public', async () => {
    const service = await createService(PUBLIC_CONFIG);

    await service.uploadFile(
      Buffer.from('pdf'),
      'rx.pdf',
      'prescriptions',
      'application/pdf',
      true
    );

    expect(lastInput()).toMatchObject({
      Bucket: 'healthcaredata',
      Key: 'prescriptions/uuid-1-rx.pdf',
    });
  });
});

describe('uploadFile without a public bucket', () => {
  it('keeps the previous behaviour when S3_PUBLIC_BUCKET is not set', async () => {
    const service = await createService();

    const result = await service.uploadFile(
      Buffer.from('jpg'),
      'post-1-1.jpg',
      'library-covers',
      'image/jpeg',
      true,
      false,
      'Dr. Chandrakumar Deshmukh'
    );

    expect(lastInput()).toMatchObject({
      Bucket: 'healthcaredata',
      Key: 'library-covers/uuid-1-post-1-1.jpg',
    });
    expect(result.key).toBe('library-covers/uuid-1-post-1-1.jpg');
  });

  it('does not use the public bucket when its link cannot be built', async () => {
    const service = await createService({ S3_PUBLIC_BUCKET: 'public-assets' });

    await service.uploadFile(Buffer.from('png'), 'qr.png', 'qr-codes', 'image/png', true);

    expect(lastInput()).toMatchObject({ Bucket: 'healthcaredata' });
  });
});

describe('deleteFile', () => {
  it('deletes a scoped key from the public bucket', async () => {
    const service = await createService(PUBLIC_CONFIG);

    await expect(
      service.deleteFile('dr-chandrakumar-deshmukh/shared/library-covers/uuid-1-post.jpg')
    ).resolves.toBe(true);

    expect(lastInput()).toMatchObject({
      Bucket: 'public-assets',
      Key: 'dr-chandrakumar-deshmukh/shared/library-covers/uuid-1-post.jpg',
    });
  });

  it('deletes a folder key (incl. an old cover) from the main bucket', async () => {
    const service = await createService(PUBLIC_CONFIG);

    await service.deleteFile('library-covers/uuid-1-post.jpg');

    expect(lastInput()).toMatchObject({
      Bucket: 'healthcaredata',
      Key: 'library-covers/uuid-1-post.jpg',
    });
  });

  it('uses the main bucket for every key when no public bucket is configured', async () => {
    const service = await createService();

    await service.deleteFile('dr-chandrakumar-deshmukh/shared/library-covers/uuid-1-post.jpg');

    expect(lastInput()).toMatchObject({ Bucket: 'healthcaredata' });
  });
});
