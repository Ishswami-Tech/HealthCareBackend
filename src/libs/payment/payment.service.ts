import { nowIso } from '@utils/date-time.util';
/**
 * Payment Service
 * ===============
 * Unified payment processing service
 * Handles payment provider selection, processing, and webhooks
 *
 * @module PaymentService
 * @description Centralized payment processing service
 */

import { HttpStatus, Injectable } from '@nestjs/common';
import { HealthcareError } from '@core/errors/healthcare-error.class';
import { ErrorCode } from '@core/errors/error-codes.enum';
import { toError } from '@core/errors/error-message.util';
import { HttpService } from '@infrastructure/http';
import { LoggingService } from '@logging';
import { EventService } from '@infrastructure/events/event.service';
import {
  LogType,
  LogLevel,
  EventCategory,
  EventPriority,
  PaymentIntentOptions,
  PaymentResult,
  PaymentStatusOptions,
  PaymentStatusResult,
  RefundOptions,
  RefundResult,
  ResumePaymentIntentOptions,
  ResumePaymentIntentResult,
  WebhookVerificationOptions,
  PaymentProviderAdapter,
  PaymentProvider,
  PaymentProviderConfig,
  EnterpriseEventPayload,
} from '@core/types';
import { PaymentProviderFactory } from './adapters/factories/payment-provider.factory';
import type {
  CashfreePaymentAdapter,
  CashfreePaymentLink,
  CashfreePaymentLinkOptions,
} from './adapters/cashfree/cashfree-payment.adapter';
import { PaymentConfigService } from '@config/payment-config.service';
import { formatCurrencyFromMinorUnits } from '../utils/currency.util';
import {
  describeNoEligibleProvider,
  hasUsableCredentials,
  selectPaymentProviderCandidates,
} from '@payment/provider-fallback.util';
import { resolveCheckoutMode } from '@payment/checkout-mode.util';

/**
 * Payment Service
 * Handles all payment operations with provider abstraction
 */
@Injectable()
export class PaymentService {
  constructor(
    private readonly loggingService: LoggingService,
    private readonly eventService: EventService,
    private readonly paymentConfigService: PaymentConfigService,
    private readonly paymentProviderFactory: PaymentProviderFactory,
    private readonly httpService: HttpService
  ) {}

  private isDemoPaymentMode(): boolean {
    const explicit = process.env['PAYMENT_DEMO_MODE'];
    if (typeof explicit === 'string' && explicit.trim().length > 0) {
      return explicit.trim().toLowerCase() === 'true';
    }

    // Never infer demo mode from localhost. Local development must exercise
    // the configured sandbox gateway, otherwise callbacks can confirm an
    // appointment without a real payment.
    return false;
  }

  private createDemoPaymentResult(
    clinicId: string,
    options: PaymentIntentOptions,
    provider: PaymentProvider
  ): PaymentResult {
    const paymentId = `demo_${provider}_${Date.now()}`;
    const orderId = options.orderId || paymentId;
    const metadata = {
      ...(options.metadata || {}),
      clinicId: options.clinicId || clinicId,
      demoMode: true,
      redirectUrl:
        typeof options.metadata?.['redirectUrl'] === 'string'
          ? options.metadata['redirectUrl']
          : undefined,
    };

    return {
      success: true,
      paymentId,
      orderId,
      amount: options.amount,
      currency: options.currency,
      status: 'pending',
      provider,
      paymentMethod: 'demo',
      metadata,
      providerResponse: {
        demoMode: true,
        provider,
        paymentId,
        orderId,
      },
      timestamp: new Date(),
    };
  }

  private createDemoPaymentStatus(
    paymentId: string,
    orderId: string,
    amount: number,
    currency: string,
    provider: PaymentProvider
  ): PaymentStatusResult {
    return {
      paymentId,
      status: 'completed',
      amount,
      currency,
      transactionId: paymentId || orderId,
      provider,
      metadata: {
        demoMode: true,
        orderId,
      },
      timestamp: new Date(),
    };
  }

  /**
   * Get the payment provider adapter for a clinic: the requested provider (verification, refund,
   * webhook of an order opened on it) or the clinic's primary. Never silently swaps a requested
   * provider for another one - verifying a provider's order against a different gateway can only
   * give a wrong answer.
   */
  private async getProviderAdapter(
    clinicId: string,
    provider?: PaymentProvider
  ): Promise<PaymentProviderAdapter> {
    const config = await this.paymentConfigService.getClinicConfig(clinicId);
    if (!config || !config.payment.primary) {
      throw new Error(`No payment configuration found for clinic: ${clinicId}`);
    }

    const providerConfig = provider
      ? [config.payment.primary, ...(config.payment.fallback || [])].find(
          entry => entry?.provider === provider
        )
      : config.payment.primary;

    if (!providerConfig) {
      throw new Error(`Payment provider ${provider} is not configured for clinic: ${clinicId}`);
    }
    if (!hasUsableCredentials(providerConfig)) {
      throw new Error(
        `Payment provider ${providerConfig.provider} has no credentials for clinic: ${clinicId}`
      );
    }
    if (!providerConfig.enabled) {
      throw new Error(
        `Payment provider ${providerConfig.provider} is disabled for clinic: ${clinicId}`
      );
    }

    return this.createAdapter(providerConfig);
  }

  private async createAdapter(
    providerConfig: PaymentProviderConfig
  ): Promise<PaymentProviderAdapter> {
    // Create adapter with HttpService for PhonePe
    return this.paymentProviderFactory.createAdapterWithHttpService(
      providerConfig,
      this.httpService
    );
  }

  /**
   * Create payment intent (for subscriptions or one-time payments).
   * Uses primary provider from clinic config; on failure tries fallback providers in order.
   * Only one provider at a time - fallback only when primary fails.
   */
  async createPaymentIntent(
    clinicId: string,
    options: PaymentIntentOptions,
    provider?: PaymentProvider
  ): Promise<PaymentResult> {
    const config = await this.paymentConfigService.getClinicConfig(clinicId);
    if (!config || !config.payment.primary) {
      throw new Error(`No payment configuration found for clinic: ${clinicId}`);
    }

    const displayAmount = formatCurrencyFromMinorUnits(options.amount, options.currency);
    const paymentOptions: PaymentIntentOptions = {
      ...options,
      clinicId: options.clinicId || clinicId,
    };

    if (this.isDemoPaymentMode()) {
      const demoProvider = provider || config.payment.primary.provider;
      const demoResult = this.createDemoPaymentResult(clinicId, paymentOptions, demoProvider);
      const normalizedDemoResult: PaymentResult = {
        ...demoResult,
        metadata: {
          ...(demoResult.metadata || {}),
          amount: options.amount,
          displayAmount,
          currency: options.currency,
        },
      };

      const demoEventPayload: EnterpriseEventPayload = {
        eventId: `payment-intent-${normalizedDemoResult.paymentId}`,
        eventType: 'payment.intent.created',
        category: EventCategory.BILLING,
        priority: EventPriority.HIGH,
        timestamp: nowIso(),
        source: 'PaymentService',
        version: '1.0.0',
        clinicId,
        ...(options.customerId && { userId: options.customerId }),
        metadata: {
          paymentId: normalizedDemoResult.paymentId,
          amount: options.amount,
          displayAmount,
          currency: options.currency,
          appointmentId: options.appointmentId,
          appointmentType: options.appointmentType,
          isSubscription: options.isSubscription,
          demoMode: true,
        },
      };
      void Promise.allSettled([
        this.loggingService.log(
          LogType.PAYMENT,
          LogLevel.INFO,
          `Demo payment intent created with provider: ${demoProvider}`,
          'PaymentService',
          { clinicId, provider: demoProvider, paymentId: normalizedDemoResult.paymentId }
        ),
        this.eventService.emitEnterprise('payment.intent.created', demoEventPayload),
      ]);

      return normalizedDemoResult;
    }

    // Only providers the CLINIC configured and enabled are tried (primary, then the clinic's own
    // fallbacks); a provider merely enabled in the server env is never used to open an order the
    // clinic has not set up (its settlement and callback order id would not belong to the
    // clinic). A requested provider is strict: never swapped for another one.
    const selection = selectPaymentProviderCandidates(config, provider);
    const providersToTry = selection.candidates;

    if (providersToTry.length === 0) {
      const message = describeNoEligibleProvider(selection, provider);
      await this.loggingService.log(LogType.PAYMENT, LogLevel.WARN, message, 'PaymentService', {
        clinicId,
        requestedProvider: provider,
        excluded: selection.excluded,
      });
      throw new HealthcareError(
        ErrorCode.PAYMENT_SERVICE_FAILED,
        message,
        HttpStatus.BAD_REQUEST,
        undefined,
        'PaymentService.createPaymentIntent'
      );
    }

    await this.loggingService.log(
      LogType.PAYMENT,
      LogLevel.INFO,
      `Provider order for payment intent: ${providersToTry.map(entry => entry.provider).join(' -> ')}`,
      'PaymentService',
      {
        clinicId,
        requestedProvider: provider,
        strictProvider: Boolean(provider),
        excluded: selection.excluded,
      }
    );

    let lastError: Error | null = null;
    const skippedForMissingPhone: PaymentProvider[] = [];

    for (const [index, providerConfig] of providersToTry.entries()) {
      const p = providerConfig.provider;
      if (index > 0) {
        // An explicit, logged fallback to another provider the clinic itself configured.
        await this.loggingService.log(
          LogType.PAYMENT,
          LogLevel.WARN,
          `Falling back to clinic-configured payment provider ${p} after ${providersToTry[index - 1]?.provider} could not open the order`,
          'PaymentService',
          { clinicId, provider: p, previousProvider: providersToTry[index - 1]?.provider }
        );
      }
      try {
        const adapter = await this.createAdapter(providerConfig);

        // Some gateways (Cashfree) make customer_phone mandatory on order creation.
        // Without a phone the order can never be created, so skip rather than spend a
        // failed attempt on a guaranteed rejection — that let a transient-looking
        // "provider failed" line mask a pure data problem.
        if (
          adapter.requiresCustomerPhone?.() === true &&
          !(paymentOptions.customerPhone && paymentOptions.customerPhone.trim().length > 0)
        ) {
          skippedForMissingPhone.push(p);
          await this.loggingService.log(
            LogType.PAYMENT,
            LogLevel.WARN,
            `Skipping provider ${p}: it requires a customer phone number and none is on file`,
            'PaymentService',
            {
              clinicId,
              provider: p,
              customerId: options.customerId,
              appointmentId: options.appointmentId,
            }
          );
          continue;
        }

        const result = await adapter.createPaymentIntent(paymentOptions);
        if (!result.success) {
          throw new Error(result.error || `Payment provider ${p} returned an unsuccessful result`);
        }
        const checkoutMode = resolveCheckoutMode(result.provider);
        const normalizedResult: PaymentResult = {
          ...result,
          metadata: {
            ...(result.metadata || {}),
            amount: options.amount,
            displayAmount,
            currency: options.currency,
            // Cashfree/Razorpay must open on the approved payment bridge (checkout-mode.util).
            ...(checkoutMode ? { checkoutMode } : {}),
          },
        };

        const eventPayload: EnterpriseEventPayload = {
          eventId: `payment-intent-${normalizedResult.paymentId || Date.now()}`,
          eventType: 'payment.intent.created',
          category: EventCategory.BILLING,
          priority: EventPriority.HIGH,
          timestamp: nowIso(),
          source: 'PaymentService',
          version: '1.0.0',
          clinicId,
          ...(options.customerId && { userId: options.customerId }),
          metadata: {
            paymentId: normalizedResult.paymentId,
            amount: options.amount,
            displayAmount: formatCurrencyFromMinorUnits(options.amount, options.currency),
            currency: options.currency,
            appointmentId: options.appointmentId,
            appointmentType: options.appointmentType,
            isSubscription: options.isSubscription,
          },
        };
        void Promise.allSettled([
          this.loggingService.log(
            LogType.PAYMENT,
            LogLevel.INFO,
            `Payment intent created with provider: ${normalizedResult.provider}`,
            'PaymentService',
            { clinicId, provider: normalizedResult.provider, paymentId: normalizedResult.paymentId }
          ),
          this.eventService.emitEnterprise('payment.intent.created', eventPayload),
        ]);

        return normalizedResult;
      } catch (error) {
        // Normalize here too: a provider SDK can reject with a plain object before
        // the adapter's retry wrapper ever sees it, and `String(error)` would bake
        // "[object Object]" into the logged failure message.
        lastError = toError(error);
        await this.loggingService.log(
          LogType.PAYMENT,
          LogLevel.WARN,
          `Provider ${p} failed for clinic ${clinicId}: ${lastError.message}`,
          'PaymentService',
          { clinicId, provider: p }
        );
      }
    }

    // Every candidate was skipped for the same data problem: report that precisely
    // instead of "All payment providers failed: undefined".
    if (!lastError && skippedForMissingPhone.length > 0) {
      const message =
        `Cannot create payment intent: the configured provider(s) ${skippedForMissingPhone.join(', ')} ` +
        `require a customer phone number, and no phone is on file for this customer.`;

      await this.loggingService.log(LogType.PAYMENT, LogLevel.ERROR, message, 'PaymentService', {
        clinicId,
        skippedProviders: skippedForMissingPhone,
        customerId: options.customerId,
        appointmentId: options.appointmentId,
      });

      // Metadata is intentionally omitted from the thrown error: the global
      // HttpExceptionFilter forwards HealthcareError.metadata into the response
      // body unsanitized, and clinicId/customerId/appointmentId should not leak.
      // The message itself is safe and actionable for the caller.
      throw new HealthcareError(
        ErrorCode.VALIDATION_REQUIRED_FIELD,
        message,
        HttpStatus.BAD_REQUEST,
        undefined,
        'PaymentService.createPaymentIntent'
      );
    }

    await this.loggingService.log(
      LogType.PAYMENT,
      LogLevel.ERROR,
      `All payment providers failed: ${lastError?.message}`,
      'PaymentService',
      { clinicId }
    );
    throw lastError || new Error('Failed to create payment intent');
  }

  /**
   * Checkout retry: ask the provider the earlier order was opened on whether the patient can still
   * pay it. Read-only. Resolves `undefined` when the answer is unknown - demo mode, a provider
   * without resume support, or a failed lookup - so the caller keeps its plain retry path (whose
   * duplicate-order handling validates the order too). Never falls back to another provider.
   */
  async resumePaymentIntent(
    clinicId: string,
    options: ResumePaymentIntentOptions,
    provider: PaymentProvider
  ): Promise<ResumePaymentIntentResult | undefined> {
    if (this.isDemoPaymentMode()) {
      return undefined;
    }

    try {
      const adapter = await this.getProviderAdapter(clinicId, provider);
      if (!adapter.resumePaymentIntent) {
        return undefined;
      }

      const outcome = await adapter.resumePaymentIntent(options);
      if (!outcome.resumable) {
        return outcome;
      }

      // Same shape createPaymentIntent returns, so callers treat both alike.
      return {
        resumable: true,
        result: {
          ...outcome.result,
          metadata: {
            ...(outcome.result.metadata || {}),
            amount: options.amount,
            displayAmount: formatCurrencyFromMinorUnits(options.amount, options.currency),
            currency: options.currency,
          },
        },
      };
    } catch (error) {
      await this.loggingService.log(
        LogType.PAYMENT,
        LogLevel.WARN,
        'Could not look up the earlier provider order for a checkout retry; retrying with the same order id',
        'PaymentService.resumePaymentIntent',
        {
          clinicId,
          provider,
          orderId: options.orderId,
          error: toError(error, 'order lookup failed').message,
        }
      );
      return undefined;
    }
  }

  /**
   * Creates a Cashfree payment link for the clinic (Cashfree hosts the page and sends it to the
   * patient by SMS / WhatsApp / email). Only Cashfree offers this; the clinic must have Cashfree configured and enabled.
   */
  async createCashfreePaymentLink(
    clinicId: string,
    options: CashfreePaymentLinkOptions
  ): Promise<CashfreePaymentLink> {
    if (this.isDemoPaymentMode()) {
      return {
        linkId: options.linkId,
        linkUrl: `https://payments-test.cashfree.com/links/demo_${options.linkId}`,
        status: 'ACTIVE',
        expiresAt: options.expiresAt.toISOString(),
        whatsapp: options.notify.whatsapp,
      };
    }
    const adapter = await this.getProviderAdapter(clinicId, PaymentProvider.CASHFREE);
    const linkCapable = adapter as Partial<Pick<CashfreePaymentAdapter, 'createPaymentLink'>>;
    if (
      adapter.getProviderName() !== 'cashfree' ||
      typeof linkCapable.createPaymentLink !== 'function'
    ) {
      throw new Error('Payment links need the Cashfree provider');
    }
    return await linkCapable.createPaymentLink.call(adapter, options);
  }

  /**
   * Whether the clinic's Cashfree order has a payment the bank is still processing. False when it
   * cannot be checked (logged): the caller's other safeguards still apply.
   */
  async cashfreeOrderHasPendingPayment(clinicId: string, orderId: string): Promise<boolean> {
    if (this.isDemoPaymentMode()) {
      return false;
    }
    try {
      const adapter = await this.getProviderAdapter(clinicId, PaymentProvider.CASHFREE);
      const checker = adapter as Partial<Pick<CashfreePaymentAdapter, 'hasPendingOrderPayment'>>;
      if (typeof checker.hasPendingOrderPayment !== 'function') {
        return false;
      }
      return await checker.hasPendingOrderPayment.call(adapter, orderId);
    } catch (error) {
      await this.loggingService.log(
        LogType.PAYMENT,
        LogLevel.WARN,
        `Could not check the order for a pending payment: ${
          error instanceof Error ? error.message : String(error)
        }`,
        'PaymentService',
        { clinicId, orderId }
      );
      return false;
    }
  }

  /**
   * Cancels an earlier Cashfree payment link of the clinic so only the newest one can be paid.
   * Best effort: resolves false when it could not be cancelled (already paid / expired / error).
   */
  async cancelCashfreePaymentLink(clinicId: string, linkId: string): Promise<boolean> {
    if (this.isDemoPaymentMode()) {
      return true;
    }
    try {
      const adapter = await this.getProviderAdapter(clinicId, PaymentProvider.CASHFREE);
      const linkCapable = adapter as Partial<Pick<CashfreePaymentAdapter, 'cancelPaymentLink'>>;
      if (typeof linkCapable.cancelPaymentLink !== 'function') {
        return false;
      }
      return await linkCapable.cancelPaymentLink.call(adapter, linkId);
    } catch {
      return false;
    }
  }

  /**
   * Verify payment status
   */
  async verifyPayment(
    clinicId: string,
    options: PaymentStatusOptions,
    provider?: PaymentProvider
  ): Promise<PaymentStatusResult> {
    try {
      if (this.isDemoPaymentMode()) {
        const normalizedProvider = provider || PaymentProvider.CASHFREE;
        return this.createDemoPaymentStatus(
          options.paymentId,
          options.orderId || options.paymentId,
          0,
          'INR',
          normalizedProvider
        );
      }

      const adapter = await this.getProviderAdapter(clinicId, provider);
      return await adapter.verifyPayment(options);
    } catch (error) {
      await this.loggingService.log(
        LogType.PAYMENT,
        LogLevel.ERROR,
        `Failed to verify payment: ${error instanceof Error ? error.message : String(error)}`,
        'PaymentService',
        {
          clinicId,
          paymentId: options.paymentId,
          error: error instanceof Error ? error.stack : undefined,
        }
      );
      throw error;
    }
  }

  /**
   * Verify payment status with provider-aware ID routing.
   *
   * Unlike `verifyPayment()` which blindly passes the caller's ID to the gateway,
   * this method reads the provider's `getVerificationCapability()` and only calls
   * the gateway with an ID type the provider actually supports.
   *
   * If the gateway requires a paymentId but only an orderId is available
   * (the common case for the handoff callback), gateway verification is SKIPPED
   * — the webhook remains the source of truth for payment completion.
   */
  async verifyPaymentStatus(
    clinicId: string,
    options: {
      orderId?: string;
      paymentId?: string;
      provider: PaymentProvider;
    }
  ): Promise<PaymentStatusResult> {
    const { orderId, paymentId, provider } = options;

    if (!provider) {
      throw new Error('Payment provider is required for status verification');
    }

    const adapter = await this.getProviderAdapter(clinicId, provider);

    if (!adapter) {
      throw new Error(`Payment provider "${provider}" is not configured`);
    }

    const capability = adapter.getVerificationCapability();

    let verificationStrategy: 'order_id' | 'payment_id' | 'skipped';

    // `canVerifyByPaymentId()` only says the endpoint exists — it cannot tell that
    // the supplied value IS a payment ID. Handoff tokens routinely carry the
    // gateway ORDER id in the paymentId field (no pay_* id exists until checkout
    // completes), so also ask the provider whether the ID shape is usable.
    const canUsePaymentId =
      capability.canVerifyByPaymentId() &&
      Boolean(paymentId) &&
      (capability.isVerifiablePaymentId?.(paymentId!) ?? true);

    if (canUsePaymentId) {
      verificationStrategy = 'payment_id';
    } else if (capability.canVerifyByOrderId() && orderId) {
      verificationStrategy = 'order_id';
    } else {
      verificationStrategy = 'skipped';
    }

    if (verificationStrategy === 'skipped') {
      const fallbackId = paymentId || orderId || `skip-${Date.now()}`;
      await this.loggingService.log(
        LogType.PAYMENT,
        LogLevel.INFO,
        'Skipping gateway verification — insufficient ID type for provider',
        'PaymentService',
        {
          clinicId,
          provider,
          hasOrderId: Boolean(orderId),
          hasPaymentId: Boolean(paymentId),
          capability: capability.idType,
        }
      );

      return {
        paymentId: fallbackId,
        status: 'pending',
        amount: 0,
        currency: 'INR',
        provider,
        timestamp: new Date(),
        metadata: { verificationSkipped: true, reason: 'insufficient_ids' },
      };
    }

    // Must follow the chosen strategy: falling back to `paymentId || orderId` here
    // would re-send a rejected payment ID even after routing picked order_id.
    const idToVerify = verificationStrategy === 'payment_id' ? paymentId! : orderId!;

    const verifyOptions: PaymentStatusOptions = {
      paymentId: idToVerify,
      ...(options.orderId && { orderId: options.orderId }),
    };
    return await this.verifyPayment(clinicId, verifyOptions, provider);
  }

  /**
   * Process refund
   */
  async refund(
    clinicId: string,
    options: RefundOptions,
    provider?: PaymentProvider
  ): Promise<RefundResult> {
    try {
      if (this.isDemoPaymentMode()) {
        return {
          success: true,
          refundId: `demo_refund_${Date.now()}`,
          paymentId: options.paymentId,
          amount: options.amount || 0,
          status: 'completed',
          provider: provider || PaymentProvider.CASHFREE,
          timestamp: new Date(),
          providerResponse: {
            demoMode: true,
            reason: options.reason || 'Demo refund',
          },
        };
      }

      const adapter = await this.getProviderAdapter(clinicId, provider);
      const result = await adapter.refund(options);

      // Emit refund event
      if (result.success) {
        const refundEventPayload: EnterpriseEventPayload = {
          eventId: `payment-refund-${result.refundId || Date.now()}`,
          eventType: 'payment.refunded',
          category: EventCategory.BILLING,
          priority: EventPriority.HIGH,
          timestamp: nowIso(),
          source: 'PaymentService',
          version: '1.0.0',
          clinicId,
          metadata: {
            refundId: result.refundId,
            paymentId: options.paymentId,
            amount: result.amount,
          },
        };
        await this.eventService.emitEnterprise('payment.refunded', refundEventPayload);
      }

      return result;
    } catch (error) {
      await this.loggingService.log(
        LogType.PAYMENT,
        LogLevel.ERROR,
        `Failed to process refund: ${error instanceof Error ? error.message : String(error)}`,
        'PaymentService',
        {
          clinicId,
          paymentId: options.paymentId,
          error: error instanceof Error ? error.stack : undefined,
        }
      );
      throw error;
    }
  }

  /**
   * Fetch refund status
   */
  async getRefundStatus(
    clinicId: string,
    refundId: string,
    provider?: PaymentProvider
  ): Promise<RefundResult> {
    try {
      const adapter = await this.getProviderAdapter(clinicId, provider);
      if (!adapter.getRefundStatus) {
        throw new Error(
          `Refund status lookup is not supported by provider: ${adapter.getProviderName()}`
        );
      }
      return await adapter.getRefundStatus(refundId);
    } catch (error) {
      await this.loggingService.log(
        LogType.PAYMENT,
        LogLevel.ERROR,
        `Failed to fetch refund status: ${error instanceof Error ? error.message : String(error)}`,
        'PaymentService',
        {
          clinicId,
          refundId,
          error: error instanceof Error ? error.stack : undefined,
        }
      );
      throw error;
    }
  }

  /**
   * Verify webhook signature
   */
  async verifyWebhook(
    clinicId: string,
    options: WebhookVerificationOptions,
    provider?: PaymentProvider
  ): Promise<boolean> {
    try {
      if (this.isDemoPaymentMode()) {
        return true;
      }

      const adapter = await this.getProviderAdapter(clinicId, provider);
      return await adapter.verifyWebhook(options);
    } catch (error) {
      await this.loggingService.log(
        LogType.PAYMENT,
        LogLevel.ERROR,
        `Failed to verify webhook: ${error instanceof Error ? error.message : String(error)}`,
        'PaymentService',
        {
          clinicId,
          error: error instanceof Error ? error.stack : undefined,
        }
      );
      return false;
    }
  }
}
