/// <reference types="jest" />
/**
 * Clinic payment-config endpoints (GET/PUT /payments/config/:clinicId, POST /payments/config/verify):
 * - the response carries the stored, non-secret environment so the admin form stops resending
 *   'sandbox' over a production config;
 * - hasCredentials means "every required gateway field is configured", not "some key exists";
 * - a PUT without `fallback` keeps the stored fallbacks;
 * - Razorpay verify accepts keyId / keySecret (what the adapter and the form use) and the legacy
 *   razorpayKeyId / razorpayKeySecret names.
 */
import { BadRequestException } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

jest.mock('../../../src/libs/payment/payment.service', () => ({ PaymentService: class {} }));
jest.mock('../../../src/libs/payment/payment.handoff-token.service', () => ({
  PaymentHandoffTokenService: class {},
}));
jest.mock('@infrastructure/database', () => ({ DatabaseService: class {} }));
jest.mock('@infrastructure/cache', () => ({ CacheService: class {} }));
jest.mock('@infrastructure/logging/logging.service', () => ({ LoggingService: class {} }));
jest.mock('@config/payment-config.service', () => ({ PaymentConfigService: class {} }));
jest.mock('@queue/src/queue.service', () => ({ QueueService: class {} }));
jest.mock('@core/guards/jwt-auth.guard', () => ({ JwtAuthGuard: class {} }));
jest.mock('@core/guards/roles.guard', () => ({ RolesGuard: class {} }));
jest.mock('@core/guards/clinic.guard', () => ({ ClinicGuard: class {} }));
jest.mock('@core/rbac/rbac.guard', () => ({ RbacGuard: class {} }));
jest.mock('@utils/clinic.utils', () => ({ resolveClinicUUID: jest.fn() }));

import { PaymentController } from '../../../src/libs/payment/payment.controller';
import { PaymentProvider, type ClinicPaymentConfig } from '@core/types';
import { resolveClinicUUID } from '@utils/clinic.utils';

const CLINIC = 'clinic-1';

function config(payment: ClinicPaymentConfig['payment']): ClinicPaymentConfig {
  return { clinicId: CLINIC, payment, createdAt: new Date(0), updatedAt: new Date(0) };
}

function setup(stored: ClinicPaymentConfig) {
  let current = stored;
  const paymentConfigService = {
    getClinicConfig: jest.fn(() => Promise.resolve(current)),
    saveClinicConfig: jest.fn((next: ClinicPaymentConfig) => {
      current = next;
      return Promise.resolve();
    }),
  };
  const controller = new PaymentController(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { log: jest.fn().mockResolvedValue(undefined) } as never,
    paymentConfigService as never,
    {} as never,
    {} as never
  );
  const request = { clinicId: CLINIC, user: { role: 'CLINIC_ADMIN' } } as unknown as FastifyRequest;
  return { controller, paymentConfigService, request };
}

describe('PaymentController clinic payment config', () => {
  beforeEach(() => {
    (resolveClinicUUID as jest.Mock).mockReset().mockResolvedValue(CLINIC);
  });

  it('GET returns each provider environment and a requirement-based hasCredentials', async () => {
    const { controller, request } = setup(
      config({
        primary: {
          provider: PaymentProvider.RAZORPAY,
          enabled: true,
          credentials: { keyId: 'rzp_id', keySecret: 'rzp_secret', environment: 'production' },
        },
        fallback: [
          {
            provider: PaymentProvider.CASHFREE,
            enabled: true,
            credentials: { environment: 'sandbox' },
          },
        ],
      })
    );

    const response = await controller.getClinicPaymentConfig(CLINIC, request);

    expect(response.primary).toMatchObject({
      provider: PaymentProvider.RAZORPAY,
      hasCredentials: true,
      environment: 'production',
    });
    // Only an environment stored: not usable, so not "configured".
    expect(response.fallback?.[0]).toMatchObject({ hasCredentials: false, environment: 'sandbox' });
    expect(JSON.stringify(response)).not.toContain('rzp_secret');
  });

  it('PUT keeps the stored fallback and environment when the form omits them', async () => {
    const cashfree = {
      provider: PaymentProvider.CASHFREE,
      enabled: true,
      credentials: { appId: 'a', secretKey: 's' },
    };
    const { controller, paymentConfigService, request } = setup(
      config({
        primary: {
          provider: PaymentProvider.RAZORPAY,
          enabled: true,
          credentials: { keyId: 'rzp_id', keySecret: 'rzp_secret', environment: 'production' },
        },
        fallback: [cashfree],
      })
    );

    const response = await controller.updateClinicPaymentConfig(
      CLINIC,
      {
        primary: {
          provider: PaymentProvider.RAZORPAY,
          enabled: true,
          credentials: { keySecret: '', environment: '' },
        },
      },
      request
    );

    const saved = paymentConfigService.saveClinicConfig.mock.calls[0]![0];
    expect(saved.payment.fallback).toEqual([cashfree]);
    expect(saved.payment.primary?.credentials).toEqual({
      keyId: 'rzp_id',
      keySecret: 'rzp_secret',
      environment: 'production',
    });
    expect(response.primary.environment).toBe('production');
    expect(response.fallback).toHaveLength(1);
  });

  it('PUT rejects switching the primary to a provider without its required secrets', async () => {
    const { controller, paymentConfigService, request } = setup(
      config({
        primary: {
          provider: PaymentProvider.RAZORPAY,
          enabled: true,
          credentials: { keyId: 'rzp_id', keySecret: 'rzp_secret' },
        },
      })
    );

    await expect(
      controller.updateClinicPaymentConfig(
        CLINIC,
        {
          primary: {
            provider: PaymentProvider.PHONEPE,
            enabled: true,
            credentials: { phonepeClientId: 'pp', environment: 'sandbox' },
          },
        },
        request
      )
    ).rejects.toThrow(BadRequestException);
    expect(paymentConfigService.saveClinicConfig).not.toHaveBeenCalled();
  });

  describe('POST config/verify (razorpay)', () => {
    const { controller } = setup(config({}));

    it('accepts keyId / keySecret', async () => {
      await expect(
        controller.verifyPaymentProvider({
          provider: PaymentProvider.RAZORPAY,
          credentials: { keyId: 'rzp_id', keySecret: 'rzp_secret', environment: 'sandbox' },
        })
      ).resolves.toMatchObject({ valid: true });
    });

    it('still accepts the legacy razorpayKeyId / razorpayKeySecret names', async () => {
      await expect(
        controller.verifyPaymentProvider({
          provider: PaymentProvider.RAZORPAY,
          credentials: { razorpayKeyId: 'rzp_id', razorpayKeySecret: 'rzp_secret' },
        })
      ).resolves.toMatchObject({ valid: true });
    });

    it('reports missing fields under the keyId / keySecret names', async () => {
      await expect(
        controller.verifyPaymentProvider({
          provider: PaymentProvider.RAZORPAY,
          credentials: { keyId: 'rzp_id', environment: 'sandbox' },
        })
      ).resolves.toEqual({ valid: false, error: 'Missing required fields: keySecret' });
    });
  });
});
