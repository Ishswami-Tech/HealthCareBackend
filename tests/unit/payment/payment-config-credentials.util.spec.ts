import { describe, expect, it } from '@jest/globals';
import { BadRequestException } from '@nestjs/common';
import {
  PaymentProvider,
  type ClinicPaymentConfig,
  type PaymentProviderConfig,
} from '../../../src/libs/core/types/payment.types';
import {
  buildUpdatedPaymentProviders,
  getMissingRequiredCredentials,
  getProviderEnvironment,
  hasProviderCredentials,
  mergeProviderCredentials,
} from '../../../src/libs/payment/payment-config-credentials.util';

function entry(
  provider: PaymentProvider,
  credentials: Record<string, string>,
  overrides: Partial<PaymentProviderConfig> = {}
): PaymentProviderConfig {
  return { provider, enabled: true, credentials, ...overrides };
}

function stored(
  primary: PaymentProviderConfig,
  fallback?: PaymentProviderConfig[]
): ClinicPaymentConfig['payment'] {
  return { primary, ...(fallback ? { fallback } : {}) };
}

const RAZORPAY_FULL = { keyId: 'rzp_id', keySecret: 'rzp_secret', environment: 'production' };

describe('payment config credentials', () => {
  describe('hasProviderCredentials', () => {
    it('is false when only the environment is stored', () => {
      expect(hasProviderCredentials(PaymentProvider.RAZORPAY, { environment: 'sandbox' })).toBe(
        false
      );
    });

    it('is false when a required secret is missing or blank', () => {
      expect(hasProviderCredentials(PaymentProvider.RAZORPAY, { keyId: 'rzp_id' })).toBe(false);
      expect(
        hasProviderCredentials(PaymentProvider.CASHFREE, { appId: 'app', secretKey: '  ' })
      ).toBe(false);
    });

    it('is true when every required field is present, under canonical or legacy names', () => {
      expect(hasProviderCredentials(PaymentProvider.RAZORPAY, RAZORPAY_FULL)).toBe(true);
      expect(
        hasProviderCredentials(PaymentProvider.RAZORPAY, {
          razorpayKeyId: 'rzp_id',
          razorpayKeySecret: 'rzp_secret',
        })
      ).toBe(true);
      expect(
        hasProviderCredentials(PaymentProvider.PAYU, { merchantKey: 'k', merchantSalt: 's' })
      ).toBe(true);
    });

    it('trusts an encrypted blob and rejects a missing provider', () => {
      expect(hasProviderCredentials(PaymentProvider.RAZORPAY, { encrypted: 'abc' })).toBe(true);
      expect(hasProviderCredentials(undefined, RAZORPAY_FULL)).toBe(false);
    });
  });

  describe('getMissingRequiredCredentials', () => {
    it('names the canonical fields that are missing', () => {
      expect(getMissingRequiredCredentials(PaymentProvider.RAZORPAY, {})).toEqual([
        'keyId',
        'keySecret',
      ]);
      expect(getMissingRequiredCredentials(PaymentProvider.ZOHO, { accountId: 'a' })).toEqual([
        'accessToken',
      ]);
    });
  });

  describe('getProviderEnvironment', () => {
    it('returns the stored environment only when non-empty', () => {
      expect(getProviderEnvironment({ environment: 'production' })).toBe('production');
      expect(getProviderEnvironment({ environment: '' })).toBeUndefined();
      expect(getProviderEnvironment(undefined)).toBeUndefined();
    });
  });

  describe('mergeProviderCredentials', () => {
    it('keeps the stored environment when the incoming one is absent or empty', () => {
      const existing = { ...RAZORPAY_FULL };
      expect(mergeProviderCredentials(existing, {})['environment']).toBe('production');
      expect(mergeProviderCredentials(existing, { environment: '' })['environment']).toBe(
        'production'
      );
      expect(mergeProviderCredentials(existing, { environment: '  ' })['environment']).toBe(
        'production'
      );
    });

    it('takes a non-empty incoming environment', () => {
      expect(
        mergeProviderCredentials(RAZORPAY_FULL, { environment: 'sandbox' })['environment']
      ).toBe('sandbox');
    });

    it('keeps stored secrets for blank fields and copies legacy names to adapter names', () => {
      expect(
        mergeProviderCredentials(
          { keyId: 'old', keySecret: 'stored' },
          {
            razorpayKeyId: 'new',
            keySecret: '',
          }
        )
      ).toEqual({ keyId: 'new', keySecret: 'stored', razorpayKeyId: 'new' });
    });
  });

  describe('buildUpdatedPaymentProviders', () => {
    it('keeps the stored fallback list when the update omits fallback', () => {
      const fallback = [entry(PaymentProvider.CASHFREE, { appId: 'a', secretKey: 's' })];

      const result = buildUpdatedPaymentProviders(
        stored(entry(PaymentProvider.RAZORPAY, RAZORPAY_FULL), fallback),
        { primary: { provider: PaymentProvider.RAZORPAY, enabled: true, credentials: {} } }
      );

      expect(result.fallback).toEqual(fallback);
      expect(result.primary.credentials).toEqual(RAZORPAY_FULL);
    });

    it('does not persist server-environment fallbacks when keeping the stored list', () => {
      const own = entry(PaymentProvider.CASHFREE, { appId: 'a', secretKey: 's' });
      const env = entry(
        PaymentProvider.PAYU,
        { merchantKey: 'k', merchantSalt: 's' },
        { source: 'environment' }
      );

      const result = buildUpdatedPaymentProviders(
        stored(entry(PaymentProvider.RAZORPAY, RAZORPAY_FULL), [own, env]),
        { primary: { provider: PaymentProvider.RAZORPAY, enabled: true, credentials: {} } }
      );

      expect(result.fallback).toEqual([own]);
    });

    it('replaces the fallback list when one is provided (including an empty list)', () => {
      const storedConfig = stored(entry(PaymentProvider.RAZORPAY, RAZORPAY_FULL), [
        entry(PaymentProvider.CASHFREE, { appId: 'a', secretKey: 's' }),
      ]);
      const primary = { provider: PaymentProvider.RAZORPAY, enabled: true, credentials: {} };

      expect(
        buildUpdatedPaymentProviders(storedConfig, { primary, fallback: [] }).fallback
      ).toEqual([]);
      const replaced = buildUpdatedPaymentProviders(storedConfig, {
        primary,
        fallback: [{ provider: PaymentProvider.CASHFREE, enabled: false, credentials: {} }],
      }).fallback;
      // Stored secrets for the same provider survive a blank form.
      expect(replaced).toEqual([
        {
          provider: PaymentProvider.CASHFREE,
          enabled: false,
          credentials: { appId: 'a', secretKey: 's' },
        },
      ]);
    });

    it('rejects switching the primary to a provider that is missing required secrets', () => {
      const attempt = (): unknown =>
        buildUpdatedPaymentProviders(stored(entry(PaymentProvider.RAZORPAY, RAZORPAY_FULL)), {
          primary: {
            provider: PaymentProvider.CASHFREE,
            enabled: true,
            credentials: { cashfreeAppId: 'app', environment: 'sandbox' },
          },
        });

      expect(attempt).toThrow(BadRequestException);
      expect(attempt).toThrow(/cashfree.*secretKey/);
    });

    it('never reuses the previous provider credentials for a new primary', () => {
      // The razorpay keys must not count as cashfree credentials.
      expect(() =>
        buildUpdatedPaymentProviders(stored(entry(PaymentProvider.RAZORPAY, RAZORPAY_FULL)), {
          primary: { provider: PaymentProvider.CASHFREE, enabled: true, credentials: {} },
        })
      ).toThrow(BadRequestException);
    });

    it('allows switching when the new provider gets its secrets (incoming or stored as a fallback)', () => {
      const incoming = buildUpdatedPaymentProviders(
        stored(entry(PaymentProvider.RAZORPAY, RAZORPAY_FULL)),
        {
          primary: {
            provider: PaymentProvider.CASHFREE,
            enabled: true,
            credentials: { cashfreeAppId: 'app', cashfreeSecretKey: 'sec' },
          },
        }
      );
      expect(incoming.primary.credentials).toMatchObject({ appId: 'app', secretKey: 'sec' });

      const promoted = buildUpdatedPaymentProviders(
        stored(entry(PaymentProvider.RAZORPAY, RAZORPAY_FULL), [
          entry(PaymentProvider.CASHFREE, {
            appId: 'a',
            secretKey: 's',
            environment: 'production',
          }),
        ]),
        {
          primary: {
            provider: PaymentProvider.CASHFREE,
            enabled: true,
            credentials: { environment: '' },
          },
        }
      );
      expect(promoted.primary.credentials).toEqual({
        appId: 'a',
        secretKey: 's',
        environment: 'production',
      });
    });

    it('counts server-environment credentials for a switched primary without persisting them', () => {
      const result = buildUpdatedPaymentProviders(
        stored(entry(PaymentProvider.RAZORPAY, RAZORPAY_FULL), [
          entry(
            PaymentProvider.CASHFREE,
            { appId: 'env-app', secretKey: 'env-sec' },
            {
              source: 'environment',
            }
          ),
        ]),
        { primary: { provider: PaymentProvider.CASHFREE, enabled: true, credentials: {} } }
      );

      expect(result.primary.credentials).toEqual({});
    });

    it('does not block an update that keeps the same provider', () => {
      expect(() =>
        buildUpdatedPaymentProviders(
          stored(entry(PaymentProvider.RAZORPAY, { environment: 'sandbox' })),
          { primary: { provider: PaymentProvider.RAZORPAY, enabled: false, credentials: {} } }
        )
      ).not.toThrow();
    });
  });
});
