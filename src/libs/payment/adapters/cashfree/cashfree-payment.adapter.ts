/**
 * Cashfree Payment Adapter
 * ========================
 * Cashfree payment provider adapter
 * Implements PaymentProviderAdapter interface
 *
 * @module CashfreePaymentAdapter
 * @description Cashfree payment adapter for multi-tenant payment processing.
 * Follows the same pattern as Redis/Dragonfly: single interface, config-driven provider.
 * API: https://docs.cashfree.com/reference/pg-new-apis-endpoint
 */

import { Injectable } from '@nestjs/common';
import { HttpService } from '@infrastructure/http';
import { LoggingService } from '@logging';
import { LogType, LogLevel, PaymentVerificationCapability } from '@core/types';
import { BasePaymentAdapter } from '../base/base-payment-adapter';
import { extractErrorMessage, toError } from '@core/errors/error-message.util';
import type {
  PaymentIntentOptions,
  PaymentResult,
  PaymentStatusOptions,
  PaymentStatusResult,
  RefundOptions,
  ResumePaymentIntentOptions,
  ResumePaymentIntentResult,
  ResumeRejectReason,
  RefundResult,
  WebhookVerificationOptions,
  PaymentProviderConfig,
} from '@core/types/payment.types';
import * as crypto from 'crypto';
import {
  getBookingOrderExpiry,
  MIN_RESUMABLE_ORDER_SECONDS,
  toIstIsoString,
} from '@config/payment-window.config';
import { isPaymentLinkId } from '@payment/payment-link-id.util';

// Cashfree PG API types (v2025-01-01)
interface CashfreeOrderRequest {
  order_amount: number; // Amount in currency unit (e.g. 100.50 for INR)
  order_currency: string;
  order_id?: string; // Optional; Cashfree generates if not provided
  customer_details: {
    customer_id: string;
    customer_phone: string;
    customer_email?: string;
    customer_name?: string;
  };
  // Cashfree only recognizes a fixed set of keys here (return_url, notify_url,
  // payment_methods). Arbitrary keys are dropped, so custom identifiers must go
  // in order_tags instead.
  order_meta?: {
    return_url?: string;
    notify_url?: string;
    payment_methods?: string;
    payment_link?: string;
  };
  // Custom key/value pairs echoed back on the order and in webhooks (max 10).
  order_tags?: Record<string, string>;
  order_note?: string;
  // After this time Cashfree refuses any payment for the order (ISO 8601, min 15 min ahead).
  order_expiry_time?: string;
}

interface CashfreeOrderResponse {
  cf_order_id: number;
  order_id: string;
  payment_session_id?: string;
  entity: string;
  order_currency: string;
  order_amount: number;
  order_status: string;
  order_expiry_time: string;
  order_meta?: {
    payment_link?: string;
  };
  payment_link?: string;
  order_note?: string;
  created_at: string;
}

interface CashfreeOrderStatusResponse {
  cf_order_id: number;
  order_id: string;
  entity: string;
  order_currency: string;
  order_amount: number;
  order_status: string; // ACTIVE, PAID, EXPIRED
  order_payment_status?: string;
  order_expiry_time: string;
  created_at: string;
  payment_session_id?: string;
  payment_link?: string;
  order_meta?: {
    payment_link?: string;
  };
  order_splits?: unknown;
  // Echoes the order_tags set at creation (clinicId, appointmentId, ...).
  order_tags?: Record<string, string> | null;
}

/** Hard ceiling for the best-effort "how was it paid" lookup. */
const PAID_PAYMENT_GROUP_TIMEOUT_MS = 3000;
/** Bounded memo of orderId -> payment group so replayed callbacks skip the extra call. */
const PAID_PAYMENT_GROUP_CACHE_LIMIT = 500;
const paidPaymentGroupByOrder = new Map<string, string>();

function rememberPaidPaymentGroup(orderId: string, group: string): void {
  if (paidPaymentGroupByOrder.size >= PAID_PAYMENT_GROUP_CACHE_LIMIT) {
    const oldest = paidPaymentGroupByOrder.keys().next();
    if (!oldest.done) {
      paidPaymentGroupByOrder.delete(oldest.value);
    }
  }
  paidPaymentGroupByOrder.set(orderId, group);
}

/** One entry of GET /orders/{order_id}/payments (only the fields read here). */
interface CashfreeOrderPayment {
  payment_status?: string; // SUCCESS, FAILED, PENDING, ...
  payment_group?: string; // upi, credit_card, debit_card, net_banking, wallet, ...
}

/** POST /links (Payment Links API). Amounts are in currency units. */
interface CashfreeLinkRequest {
  link_id: string;
  link_amount: number;
  link_currency: string;
  link_purpose: string;
  customer_details: {
    customer_phone: string;
    customer_email?: string;
    customer_name?: string;
  };
  link_partial_payments: boolean;
  link_expiry_time: string;
  link_notify: { send_sms: boolean; send_email: boolean; send_whatsapp: boolean };
  link_auto_reminders: boolean;
  link_meta?: { notify_url?: string; return_url?: string };
  link_notes?: Record<string, string>;
}

/** A payment link (create / GET /links/{link_id}); only the fields read here. */
interface CashfreeLinkResponse {
  cf_link_id?: number | string;
  link_id: string;
  link_status?: string; // ACTIVE, PAID, PARTIALLY_PAID, EXPIRED, CANCELLED
  link_amount?: number | string;
  link_amount_paid?: number | string;
  link_currency?: string;
  link_url?: string;
  link_expiry_time?: string;
  link_created_at?: string;
  link_notes?: Record<string, string> | null;
}

/** One entry of GET /links/{link_id}/orders (only the fields read here). */
interface CashfreeLinkOrder {
  order_id?: string;
  order_status?: string; // ACTIVE, PAID, EXPIRED
}

export interface CashfreePaymentLinkOptions {
  linkId: string;
  /** Smallest currency unit (paise), like PaymentIntentOptions.amount. */
  amount: number;
  currency: string;
  purpose: string;
  customerPhone: string;
  customerName?: string;
  customerEmail?: string;
  expiresAt: Date;
  /**
   * Cashfree sends the payment request itself, on the merchant's behalf: SMS and WhatsApp (a card
   * with the verified business name and a Pay Now button) to customerPhone, email to
   * customerEmail.
   */
  notify: { sms: boolean; email: boolean; whatsapp: boolean };
  notifyUrl?: string;
  notes?: Record<string, string>;
}

export interface CashfreePaymentLink {
  linkId: string;
  linkUrl: string;
  status: string;
  expiresAt: string;
  /** Whether Cashfree accepted WhatsApp delivery for this link. */
  whatsapp: boolean;
}

interface CashfreeRefundRequest {
  refund_amount: number; // Currency unit (required)
  refund_id: string;
  refund_note?: string;
  refund_speed?: 'STANDARD' | 'INSTANT';
}

interface CashfreeRefundResponse {
  cf_refund_id: number;
  refund_id: string;
  order_id: string;
  refund_amount: number;
  refund_status: string; // PENDING, SUCCESS, CANCELLED, ONHOLD
  refund_note?: string;
  created_at: string;
}

/**
 * Cashfree Payment Adapter
 * Handles payment processing via Cashfree PG API
 */
@Injectable()
export class CashfreePaymentAdapter extends BasePaymentAdapter {
  private httpService: HttpService | null = null;
  private appId: string = '';
  private secretKey: string = '';
  private baseUrl: string = 'https://sandbox.cashfree.com/pg';
  private apiVersion: string = '2025-01-01';
  private environment: 'sandbox' | 'production' = 'sandbox';

  constructor(loggingService: LoggingService, httpService: HttpService) {
    super(loggingService);
    this.httpService = httpService;
  }

  /**
   * Initialize adapter with clinic-specific configuration
   */
  initialize(config: PaymentProviderConfig): void {
    this.config = config;

    if (!config.credentials || typeof config.credentials !== 'object') {
      throw new Error('Cashfree credentials are required');
    }

    const creds = config.credentials;
    if ('encrypted' in creds) {
      throw new Error('Cashfree credentials must be decrypted before use');
    }
    const credentials = creds;
    this.appId =
      credentials['appId'] ||
      credentials['app_id'] ||
      credentials['apiKey'] ||
      credentials['x_client_id'] ||
      '';
    this.secretKey =
      credentials['secretKey'] || credentials['secret_key'] || credentials['x_client_secret'] || '';
    this.baseUrl =
      credentials['baseUrl'] ||
      credentials['base_url'] ||
      (credentials['environment'] === 'production'
        ? 'https://api.cashfree.com/pg'
        : 'https://sandbox.cashfree.com/pg');
    this.environment = credentials['environment'] === 'production' ? 'production' : 'sandbox';
    this.apiVersion = credentials['apiVersion'] || credentials['api_version'] || '2025-01-01';

    if (!this.appId || !this.secretKey) {
      throw new Error('Cashfree appId and secretKey are required');
    }
  }

  getProviderName(): string {
    return 'cashfree';
  }

  /**
   * Cashfree's `/orders/{orderId}` endpoint accepts order IDs.
   * The `orderId` used in `createPaymentIntent()` maps directly to their order API.
   */
  getVerificationCapability(): PaymentVerificationCapability {
    return {
      idType: 'order_id',
      canVerifyByOrderId: () => true,
      canVerifyByPaymentId: () => false,
      requiresCapturedPayment: () => false,
    };
  }

  /**
   * Cashfree makes `customer_details.customer_phone` mandatory on order creation,
   * so an order can never be created for a customer with no phone on file.
   * Declaring it lets `PaymentService` route such requests to another provider
   * instead of attempting a guaranteed rejection.
   */
  override requiresCustomerPhone(): boolean {
    return true;
  }

  /**
   * Get auth headers for Cashfree API
   */
  private getHeaders(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      'x-api-version': this.apiVersion,
      'x-client-id': this.appId,
      'x-client-secret': this.secretKey,
      Accept: 'application/json',
    };
  }

  private getHttpStatus(error: unknown): number | undefined {
    if (!error || typeof error !== 'object') {
      return undefined;
    }

    const candidate = error as {
      response?: {
        status?: unknown;
        statusCode?: unknown;
        data?: {
          statusCode?: unknown;
          code?: unknown;
          status?: unknown;
        };
      };
      status?: unknown;
      statusCode?: unknown;
      code?: unknown;
      /** HttpService wraps gateway failures in a HealthcareError and keeps the gateway status here. */
      metadata?: { status?: unknown };
      cause?: {
        status?: unknown;
        statusCode?: unknown;
      };
      message?: unknown;
    };

    const rawStatus =
      candidate.metadata?.status ??
      candidate.response?.status ??
      candidate.response?.statusCode ??
      candidate.response?.data?.statusCode ??
      candidate.response?.data?.status ??
      candidate.status ??
      candidate.statusCode ??
      candidate.cause?.status ??
      candidate.cause?.statusCode;

    if (typeof rawStatus === 'number') {
      return rawStatus;
    }

    const message = typeof candidate.message === 'string' ? candidate.message : '';
    if (message.includes('409') || message.toLowerCase().includes('conflict')) {
      return 409;
    }

    const code = typeof candidate.code === 'string' ? candidate.code : '';
    if (code === '409' || code.toUpperCase() === 'ERR_BAD_REQUEST') {
      const responseStatus = candidate.response?.status;
      if (typeof responseStatus === 'number') {
        return responseStatus;
      }
    }

    return undefined;
  }

  private async fetchOrderById(
    orderId: string,
    requestOptions: { suppressErrorLogging?: boolean } = {}
  ): Promise<CashfreeOrderStatusResponse> {
    if (!this.httpService) {
      throw new Error('HTTP service not initialized');
    }

    const response = await this.httpService.get<CashfreeOrderStatusResponse>(
      `${this.baseUrl}/orders/${encodeURIComponent(orderId)}`,
      { headers: this.getHeaders(), ...requestOptions }
    );

    if (!response.data?.order_id) {
      throw new Error('Invalid response from Cashfree fetch order');
    }

    return response.data;
  }

  /**
   * How a paid order was paid (upi, credit_card, net_banking, ...). The order itself does not
   * carry it, so this reads the order's payments. Best effort: it must never fail or slow down
   * payment verification, so the lookup is raced against a hard timeout (the request-level
   * timeout alone does not bound retries/queueing inside the HTTP client) and a resolved group
   * is remembered per order, so replayed callbacks/webhooks do not call Cashfree again.
   */
  private async fetchPaidPaymentGroup(orderId: string): Promise<string | undefined> {
    if (!this.httpService) {
      return undefined;
    }

    const known = paidPaymentGroupByOrder.get(orderId);
    if (known) {
      return known;
    }

    const lookup: Promise<string | undefined> = this.httpService
      .get<CashfreeOrderPayment[]>(`${this.baseUrl}/orders/${orderId}/payments`, {
        headers: this.getHeaders(),
        timeout: PAID_PAYMENT_GROUP_TIMEOUT_MS,
        retries: 0,
        suppressErrorLogging: true,
      })
      .then(response => {
        const payments = Array.isArray(response.data) ? response.data : [];
        const paid = payments.find(
          payment => String(payment.payment_status || '').toUpperCase() === 'SUCCESS'
        );
        return paid?.payment_group || undefined;
      })
      .catch((): undefined => undefined);

    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<undefined>(resolve => {
      timer = setTimeout(() => resolve(undefined), PAID_PAYMENT_GROUP_TIMEOUT_MS);
    });

    try {
      const group = await Promise.race([lookup, deadline]);
      if (group) {
        rememberPaidPaymentGroup(orderId, group);
      }
      return group;
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  /**
   * Whether an existing order may be handed to the patient again for `amountInUnits`: it must
   * still be ACTIVE, for the same amount and currency, carry a checkout session, and have at least
   * MIN_RESUMABLE_ORDER_SECONDS left before Cashfree closes it. Returns why not, or null if it may.
   */
  private assessExistingOrder(
    order: CashfreeOrderStatusResponse,
    amountInUnits: number,
    currency: string
  ): ResumeRejectReason | null {
    const status = String(order.order_status || '').toUpperCase();
    if (status === 'PAID') return 'paid';
    if (status === 'EXPIRED') return 'expired';
    if (status !== 'ACTIVE') return 'not_active';

    const sameCurrency =
      String(order.order_currency || '').toUpperCase() === currency.toUpperCase();
    if (
      !sameCurrency ||
      Math.round(Number(order.order_amount) * 100) !== Math.round(amountInUnits * 100)
    ) {
      return 'amount_mismatch';
    }

    // An unparsable expiry is treated as closing now: a fresh order is always safe to open.
    const expiresAt = Date.parse(order.order_expiry_time);
    if (
      !Number.isFinite(expiresAt) ||
      expiresAt - Date.now() < MIN_RESUMABLE_ORDER_SECONDS * 1000
    ) {
      return 'expired';
    }

    if (!order.payment_session_id) return 'no_session';
    return null;
  }

  /** The pending PaymentResult the checkout needs, for a created or a resumed order. */
  private toPendingOrderResult(
    data: CashfreeOrderResponse | CashfreeOrderStatusResponse,
    amount: number,
    currency: string
  ): PaymentResult {
    const pendingResult = this.createPendingResult(data.order_id, amount, currency, data.order_id);
    const responseOrderMeta = data.order_meta || {};
    const redirectUrl =
      (typeof responseOrderMeta.payment_link === 'string'
        ? responseOrderMeta.payment_link
        : undefined) || (typeof data.payment_link === 'string' ? data.payment_link : undefined);
    pendingResult.metadata = {
      environment: this.environment,
      ...(data.payment_session_id ? { paymentSessionId: data.payment_session_id } : {}),
      ...(redirectUrl ? { redirectUrl } : {}),
      orderStatus: data.order_status,
    };
    pendingResult.providerResponse = data;
    return pendingResult;
  }

  /**
   * Checkout retry: return the order opened earlier if the patient can still pay it, without
   * sending a create (which Cashfree answers with 409 for an existing order id). Read-only.
   */
  async resumePaymentIntent(
    options: ResumePaymentIntentOptions
  ): Promise<ResumePaymentIntentResult> {
    let order: CashfreeOrderStatusResponse;
    try {
      // A missing order is an expected answer here (reported as not_found), so the HTTP layer
      // must not log it as an error; any other failure is rethrown for the caller to handle.
      order = await this.fetchOrderById(options.orderId, { suppressErrorLogging: true });
    } catch (error) {
      if (this.getHttpStatus(error) === 404) {
        return { resumable: false, reason: 'not_found' };
      }
      throw error;
    }

    const reason = this.assessExistingOrder(order, options.amount / 100, options.currency);
    if (reason) {
      return { resumable: false, reason, orderStatus: order.order_status };
    }

    await this.logger.log(
      LogType.PAYMENT,
      LogLevel.INFO,
      'Cashfree order resumed for checkout retry',
      'CashfreePaymentAdapter',
      { orderId: order.order_id, orderExpiryTime: order.order_expiry_time }
    );
    return {
      resumable: true,
      result: this.toPendingOrderResult(order, options.amount, options.currency),
    };
  }

  async verify(): Promise<boolean> {
    if (!this.httpService || !this.appId || !this.secretKey) {
      return false;
    }
    try {
      return this.appId.length > 0 && this.secretKey.length > 0;
    } catch (error) {
      await this.logger.log(
        LogType.PAYMENT,
        LogLevel.WARN,
        'Cashfree verification failed',
        'CashfreePaymentAdapter',
        { error: error instanceof Error ? error.message : String(error) }
      );
      return false;
    }
  }

  /**
   * Create payment intent (order) via Cashfree
   * Amount in options is in smallest unit (paise); Cashfree expects order_amount in currency units (rupees).
   */
  async createPaymentIntent(options: PaymentIntentOptions): Promise<PaymentResult> {
    if (!this.httpService) {
      return this.createErrorResult('Cashfree adapter not initialized');
    }

    try {
      this.validatePaymentIntentOptions(options);

      // Cashfree expects amount in currency units (e.g. rupees), not paise
      const amountInUnits = options.amount / 100;
      const orderId =
        options.orderId || `order_${Date.now()}_${Math.random().toString(36).substring(7)}`;
      // The booking's own payment window when it has one (else the app-wide window): Cashfree
      // itself stops accepting a payment after it, so a retry order cannot stay payable long
      // after the booking expired.
      const orderExpiryTime = toIstIsoString(getBookingOrderExpiry(options.paymentWindowEndsAt));
      // The expiry is part of the key: a repeated create for the same order id with a new expiry
      // is a NEW request (Cashfree answers 409 and the existing order is fetched below), never a
      // replay with a different body (which Cashfree rejects with 422).
      const idempotencySource = [
        options.clinicId || '',
        options.appointmentId || '',
        options.subscriptionId || '',
        options.customerId || '',
        orderId,
        orderExpiryTime,
      ].join('|');
      const idempotencyKey = crypto
        .createHash('sha256')
        .update(idempotencySource)
        .digest('hex')
        .slice(0, 32)
        .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, '$1-$2-$3-$4-$5');

      // Accept all URL key variants sent by BillingService
      // BillingService uses: redirectUrl, callbackUrl
      // Legacy/direct callers may use: returnUrl, notifyUrl
      const returnUrl =
        (options.metadata?.['returnUrl'] as string | undefined) ||
        (options.metadata?.['redirectUrl'] as string | undefined);
      const notifyUrl =
        (options.metadata?.['notifyUrl'] as string | undefined) ||
        (options.metadata?.['callbackUrl'] as string | undefined) ||
        (() => {
          const baseUrl = options.metadata?.['baseUrl'] as string | undefined;
          if (!baseUrl) return undefined;
          return `${baseUrl}/api/v1/payments/cashfree/webhook`;
        })();

      // Cashfree requires customerPhone. Try to derive from available data.
      const customerPhone =
        options.customerPhone ||
        (() => {
          // Only derive from customerId if it looks like a phone number (no letters/prefixes)
          const raw = options.customerId || '';
          if (/^\+?\d[\d\s-]{8,}$/.test(raw)) {
            const digits = raw.replace(/\D/g, '');
            if (digits.length >= 10) {
              return `+${digits}`;
            }
          }
          return undefined;
        })();

      if (!customerPhone) {
        const err = new Error(
          'customerPhone is required to create a Cashfree order. Ensure the user has registered via WhatsApp OTP and has a phone number.'
        );
        await this.logger.log(
          LogType.PAYMENT,
          LogLevel.ERROR,
          'Cashfree payment intent failed: missing customerPhone',
          'CashfreePaymentAdapter',
          {
            clinicId: options.clinicId,
            appointmentId: options.appointmentId,
            customerId: options.customerId,
            orderId: options.orderId || orderId,
          }
        );
        return this.createErrorResult(err);
      }

      // order_meta carries ONLY Cashfree's recognized keys.
      const orderMeta: NonNullable<CashfreeOrderRequest['order_meta']> = {};
      if (returnUrl) orderMeta.return_url = returnUrl;
      if (notifyUrl) orderMeta.notify_url = notifyUrl;

      // Custom identifiers go in order_tags, which Cashfree persists and echoes
      // back in the webhook payload. This is what lets the webhook resolve the
      // clinic without a query param (see PaymentController.handleCashfreeWebhook).
      const orderTags: Record<string, string> = {};
      if (options.clinicId) orderTags['clinicId'] = options.clinicId;
      if (options.appointmentId) orderTags['appointmentId'] = options.appointmentId;
      if (options.subscriptionId) orderTags['subscriptionId'] = options.subscriptionId;
      if (options.orderId) orderTags['orderId'] = options.orderId;

      const body: CashfreeOrderRequest = {
        order_amount: amountInUnits,
        order_currency: options.currency.toUpperCase(),
        order_id: orderId,
        customer_details: {
          customer_id: options.customerId || `cust_${Date.now()}`,
          customer_phone: customerPhone,
          ...(options.customerEmail && { customer_email: options.customerEmail }),
          ...(options.customerName && { customer_name: options.customerName }),
        },
        ...(Object.keys(orderMeta).length > 0 ? { order_meta: orderMeta } : {}),
        ...(Object.keys(orderTags).length > 0 ? { order_tags: orderTags } : {}),
        ...(options.description && { order_note: options.description }),
        order_expiry_time: orderExpiryTime,
      };

      let data: CashfreeOrderResponse | CashfreeOrderStatusResponse | null = null;
      let lastError: unknown = null;

      for (let attempt = 0; attempt < this.maxRetries; attempt += 1) {
        try {
          const response = await this.httpService.post<CashfreeOrderResponse>(
            `${this.baseUrl}/orders`,
            body,
            {
              headers: {
                ...this.getHeaders(),
                'x-idempotency-key': idempotencyKey,
              },
            }
          );

          data = response.data;
          break;
        } catch (error) {
          lastError = error;
          const status = this.getHttpStatus(error);

          if (status === 409) {
            await this.logger.log(
              LogType.PAYMENT,
              LogLevel.WARN,
              'Cashfree order already exists, fetching existing order instead of retrying create',
              'CashfreePaymentAdapter',
              {
                orderId,
                appointmentId: options.appointmentId,
                subscriptionId: options.subscriptionId,
              }
            );

            // Only hand back an order the patient can still pay for this exact amount: an
            // expired, paid or different-amount order must never reach the checkout.
            const existing = await this.fetchOrderById(orderId);
            const reason = this.assessExistingOrder(existing, amountInUnits, options.currency);
            if (reason) {
              const notReusable = new Error(
                `Cashfree order ${orderId} already exists and cannot be reused (${reason}, status ${existing.order_status})`
              ) as Error & { cause?: unknown };
              notReusable.cause = error;
              throw notReusable;
            }
            data = existing;
            break;
          }

          if (attempt === this.maxRetries - 1) {
            throw error;
          }

          const delay = this.retryDelay * Math.pow(2, attempt);
          await this.delay(delay);

          await this.logger.log(
            LogType.PAYMENT,
            LogLevel.WARN,
            `Payment operation attempt ${attempt + 1} failed, retrying...`,
            this.getProviderName(),
            {
              attempt: attempt + 1,
              maxRetries: this.maxRetries,
              // Cashfree rejects with an axios-shaped object; String(error) would
              // log "[object Object]" and hide the gateway's own description.
              error: extractErrorMessage(error) ?? 'Unknown Cashfree error',
            }
          );
        }
      }

      if (!data?.order_id) {
        throw toError(lastError, 'Invalid response from Cashfree create order');
      }

      await this.logger.log(
        LogType.PAYMENT,
        LogLevel.INFO,
        'Cashfree payment intent created successfully',
        'CashfreePaymentAdapter',
        {
          orderId: data.order_id,
          amount: options.amount,
          currency: options.currency,
          appointmentId: options.appointmentId,
        }
      );

      return this.toPendingOrderResult(data, options.amount, options.currency);
    } catch (error) {
      await this.logger.log(
        LogType.PAYMENT,
        LogLevel.ERROR,
        'Failed to create Cashfree payment intent',
        'CashfreePaymentAdapter',
        {
          error: error instanceof Error ? error.message : String(error),
          amount: options.amount,
          currency: options.currency,
        }
      );
      return this.createErrorResult(error instanceof Error ? error : String(error));
    }
  }

  /**
   * Verify payment status via Cashfree (fetch order status)
   */
  async verifyPayment(options: PaymentStatusOptions): Promise<PaymentStatusResult> {
    if (!this.httpService) {
      throw new Error('Cashfree adapter not initialized');
    }

    try {
      const orderId = options.orderId || options.paymentId;
      if (!orderId) {
        throw new Error('Order ID or Payment ID is required');
      }
      if (isPaymentLinkId(orderId)) {
        return await this.verifyPaymentLink(orderId);
      }

      const response = await this.executeWithRetry(async () => {
        if (!this.httpService) throw new Error('HTTP service not initialized');
        return await this.httpService.get<CashfreeOrderStatusResponse>(
          `${this.baseUrl}/orders/${orderId}`,
          { headers: this.getHeaders() }
        );
      });

      const data = response.data;
      if (!data) {
        throw new Error('Failed to fetch order status from Cashfree');
      }

      let status: PaymentStatusResult['status'];
      const orderStatus = (data.order_status || data.order_payment_status || '').toUpperCase();
      if (orderStatus === 'PAID' || orderStatus === 'SUCCESS') {
        status = 'completed';
      } else if (
        orderStatus === 'EXPIRED' ||
        orderStatus === 'FAILED' ||
        orderStatus === 'CANCELLED'
      ) {
        status = orderStatus === 'EXPIRED' ? 'cancelled' : 'failed';
      } else if (orderStatus === 'ACTIVE' || orderStatus === 'PROCESSING') {
        status = 'processing';
      } else {
        status = 'pending';
      }

      // Saved on the payment record so the invoice can show "Paid via ...".
      const paymentMethod =
        status === 'completed' ? await this.fetchPaidPaymentGroup(data.order_id) : undefined;

      return {
        paymentId: data.order_id,
        status,
        amount: data.order_amount || 0,
        currency: data.order_currency || 'INR',
        transactionId: data.order_id,
        provider: this.getProviderName(),
        timestamp: new Date(data.created_at || Date.now()),
        metadata: {
          // The order Cashfree answered for (the callback binding checks it is the one asked).
          order_id: data.order_id,
          order_status: data.order_status,
          ...(paymentMethod ? { paymentMethod } : {}),
          // Lets BillingService bind a gateway order that has no local payment
          // record (e.g. created by the payment bridge) to its appointment.
          ...(data.order_tags ? { order_tags: data.order_tags } : {}),
        },
      };
    } catch (error) {
      await this.logger.log(
        LogType.PAYMENT,
        LogLevel.ERROR,
        'Failed to verify Cashfree payment',
        'CashfreePaymentAdapter',
        {
          error: error instanceof Error ? error.message : String(error),
          paymentId: options.paymentId,
        }
      );
      throw error;
    }
  }

  /**
   * Creates a Cashfree payment link (POST /links). Cashfree hosts the payment page on its own
   * domain and sends the request to the customer itself (notify), so it works where the app SDK is
   * not (yet) allowed. The link id is the merchant reference the payment is verified with.
   */
  async createPaymentLink(options: CashfreePaymentLinkOptions): Promise<CashfreePaymentLink> {
    if (!this.httpService) {
      throw new Error('Cashfree adapter not initialized');
    }
    if (!isPaymentLinkId(options.linkId)) {
      throw new Error('Invalid payment link id');
    }
    if (!(options.amount > 0)) {
      throw new Error('A payment link needs an amount');
    }
    const phoneDigits = options.customerPhone.replace(/\D/g, '');
    if (phoneDigits.length < 10) {
      throw new Error('A payment link needs the customer phone');
    }

    const body: CashfreeLinkRequest = {
      link_id: options.linkId,
      link_amount: options.amount / 100,
      link_currency: options.currency.toUpperCase(),
      link_purpose: options.purpose.slice(0, 500),
      customer_details: {
        // Cashfree's SMS goes to a 10-digit Indian mobile number.
        customer_phone: phoneDigits.slice(-10),
        ...(options.customerEmail && { customer_email: options.customerEmail }),
        ...(options.customerName && { customer_name: options.customerName }),
      },
      link_partial_payments: false,
      link_expiry_time: toIstIsoString(options.expiresAt),
      link_notify: {
        send_sms: options.notify.sms,
        send_email: options.notify.email && Boolean(options.customerEmail),
        send_whatsapp: options.notify.whatsapp,
      },
      link_auto_reminders: false,
      ...(options.notifyUrl ? { link_meta: { notify_url: options.notifyUrl } } : {}),
      ...(options.notes && Object.keys(options.notes).length > 0
        ? { link_notes: options.notes }
        : {}),
    };

    const send = async (
      request: CashfreeLinkRequest,
      idempotencyKey: string
    ): Promise<CashfreeLinkResponse | undefined> => {
      if (!this.httpService) throw new Error('HTTP service not initialized');
      const response = await this.httpService.post<CashfreeLinkResponse>(
        `${this.baseUrl}/links`,
        request,
        // One link per id: a retried create returns the same link, never a second message.
        { headers: { ...this.getHeaders(), 'x-idempotency-key': idempotencyKey } }
      );
      return response.data;
    };

    let whatsapp = body.link_notify.send_whatsapp;
    let data: CashfreeLinkResponse | undefined;
    try {
      data = await send(body, options.linkId);
    } catch (error) {
      // WhatsApp delivery is a Cashfree account feature: when the account refuses it, the link
      // still goes out by SMS (and email) instead of not at all. A refused create made no link,
      // so the same link id is reused (under its own idempotency key: the body differs).
      const status = this.getHttpStatus(error);
      if (!whatsapp || status === undefined || status < 400 || status >= 500 || status === 409) {
        throw error;
      }
      await this.logger.log(
        LogType.PAYMENT,
        LogLevel.WARN,
        'Cashfree refused the payment link with WhatsApp delivery; sending it without WhatsApp',
        'CashfreePaymentAdapter',
        { linkId: options.linkId, status, error: extractErrorMessage(error) }
      );
      whatsapp = false;
      data = await send(
        { ...body, link_notify: { ...body.link_notify, send_whatsapp: false } },
        `${options.linkId}_nowa`
      );
    }
    if (!data?.link_url || !data.link_id) {
      throw new Error('Invalid response from Cashfree create payment link');
    }
    await this.logger.log(
      LogType.PAYMENT,
      LogLevel.INFO,
      'Cashfree payment link created',
      'CashfreePaymentAdapter',
      { linkId: data.link_id, linkStatus: data.link_status, amount: options.amount, whatsapp }
    );
    return {
      linkId: data.link_id,
      linkUrl: data.link_url,
      status: String(data.link_status || 'ACTIVE'),
      expiresAt: String(data.link_expiry_time || body.link_expiry_time),
      whatsapp,
    };
  }

  /**
   * Whether an order has a payment the bank has not decided yet (payment_status PENDING, e.g. a
   * UPI payment still being approved). Used before offering the patient another way to pay.
   */
  async hasPendingOrderPayment(orderId: string): Promise<boolean> {
    if (!this.httpService) {
      throw new Error('Cashfree adapter not initialized');
    }
    const response = await this.httpService.get<CashfreeOrderPayment[]>(
      `${this.baseUrl}/orders/${orderId}/payments`,
      { headers: this.getHeaders(), timeout: 10000, retries: 1 }
    );
    const payments = Array.isArray(response.data) ? response.data : [];
    return payments.some(
      payment => String(payment.payment_status || '').toUpperCase() === 'PENDING'
    );
  }

  /**
   * Cancels a payment link (POST /links/{link_id}/cancel) so it can no longer be paid. Cashfree
   * refuses to cancel a link that is already paid or expired; that is reported as false.
   */
  async cancelPaymentLink(linkId: string): Promise<boolean> {
    if (!this.httpService) {
      throw new Error('Cashfree adapter not initialized');
    }
    if (!isPaymentLinkId(linkId)) {
      throw new Error('Invalid payment link id');
    }
    try {
      const response = await this.httpService.post<CashfreeLinkResponse>(
        `${this.baseUrl}/links/${linkId}/cancel`,
        {},
        { headers: this.getHeaders() }
      );
      return String(response.data?.link_status || '').toUpperCase() === 'CANCELLED';
    } catch {
      return false;
    }
  }

  /**
   * Status of a payment link (GET /links/{link_id}). `metadata.order_id` is the link id (the
   * reference the payment record holds); the transaction id is the order Cashfree created for the
   * paid link, which is also the order a refund goes to.
   */
  private async verifyPaymentLink(linkId: string): Promise<PaymentStatusResult> {
    const response = await this.executeWithRetry(async () => {
      if (!this.httpService) throw new Error('HTTP service not initialized');
      return await this.httpService.get<CashfreeLinkResponse>(`${this.baseUrl}/links/${linkId}`, {
        headers: this.getHeaders(),
      });
    });
    const data = response.data;
    if (!data?.link_id) {
      throw new Error('Failed to fetch payment link status from Cashfree');
    }

    const linkStatus = String(data.link_status || '').toUpperCase();
    let status: PaymentStatusResult['status'];
    if (linkStatus === 'PAID') {
      status = 'completed';
    } else if (linkStatus === 'EXPIRED' || linkStatus === 'CANCELLED') {
      status = 'cancelled';
    } else {
      // ACTIVE, or PARTIALLY_PAID (partial payments are disabled on our links).
      status = 'pending';
    }

    // The order Cashfree created for the paid link is the payment's refundable reference: a paid
    // link is never reported without it (the check fails and is retried instead).
    let paidOrderId: string | undefined;
    if (status === 'completed') {
      const orders = await this.executeWithRetry(async () => {
        if (!this.httpService) throw new Error('HTTP service not initialized');
        return await this.httpService.get<CashfreeLinkOrder[]>(
          `${this.baseUrl}/links/${linkId}/orders`,
          { headers: this.getHeaders() }
        );
      });
      const list = Array.isArray(orders.data) ? orders.data : [];
      paidOrderId = list.find(
        order => String(order.order_status || '').toUpperCase() === 'PAID'
      )?.order_id;
      if (!paidOrderId) {
        throw new Error('Cashfree reports the payment link paid but returned no paid order');
      }
    }
    const paymentMethod = paidOrderId ? await this.fetchPaidPaymentGroup(paidOrderId) : undefined;
    const amountPaid = Number(data.link_amount_paid ?? 0);
    const amount = Number(data.link_amount ?? 0);

    return {
      paymentId: linkId,
      status,
      amount: status === 'completed' && amountPaid > 0 ? amountPaid : amount,
      currency: data.link_currency || 'INR',
      transactionId: paidOrderId ?? linkId,
      provider: this.getProviderName(),
      timestamp: new Date(data.link_created_at || Date.now()),
      metadata: {
        order_id: linkId,
        // Same vocabulary as an order, so an expired link reads as an expired payment.
        order_status: linkStatus === 'PAID' ? 'PAID' : linkStatus || 'ACTIVE',
        link_status: linkStatus,
        paymentLinkId: linkId,
        ...(paidOrderId ? { paidOrderId } : {}),
        ...(paymentMethod ? { paymentMethod } : {}),
        ...(data.link_notes ? { order_tags: data.link_notes } : {}),
      },
    };
  }

  /**
   * Process refund via Cashfree
   * Endpoint: POST /orders/{order_id}/refunds
   */
  async refund(options: RefundOptions): Promise<RefundResult> {
    if (!this.httpService) {
      return {
        success: false,
        paymentId: options.paymentId,
        amount: 0,
        status: 'failed',
        provider: this.getProviderName(),
        error: 'Cashfree adapter not initialized',
        timestamp: new Date(),
      };
    }

    try {
      this.validateRefundOptions(options);

      const refundId = `refund_${Date.now()}_${Math.random().toString(36).substring(7)}`;

      let refundAmountInUnits: number;
      if (options.amount !== undefined && options.amount > 0) {
        refundAmountInUnits = options.amount / 100;
      } else {
        // Full refund: fetch order to get order_amount
        const orderRes = await this.executeWithRetry(async () => {
          if (!this.httpService) throw new Error('HTTP service not initialized');
          return await this.httpService.get<CashfreeOrderStatusResponse>(
            `${this.baseUrl}/orders/${options.paymentId}`,
            { headers: this.getHeaders() }
          );
        });
        if (!orderRes.data?.order_amount) {
          throw new Error('Could not fetch order amount for full refund');
        }
        refundAmountInUnits = orderRes.data.order_amount;
      }

      const body: CashfreeRefundRequest = {
        refund_id: refundId,
        refund_amount: refundAmountInUnits,
        ...(options.reason && { refund_note: options.reason }),
      };

      const response = await this.executeWithRetry(async () => {
        if (!this.httpService) throw new Error('HTTP service not initialized');
        return await this.httpService.post<CashfreeRefundResponse>(
          `${this.baseUrl}/orders/${options.paymentId}/refunds`,
          body,
          { headers: this.getHeaders() }
        );
      });

      const data = response.data;
      if (!data) {
        throw new Error('Invalid refund response from Cashfree');
      }

      const success = data.refund_status === 'SUCCESS' || data.refund_status === 'PENDING';
      const amountRefunded = Math.round((data.refund_amount || 0) * 100);

      await this.logger.log(
        LogType.PAYMENT,
        LogLevel.INFO,
        'Cashfree refund processed successfully',
        'CashfreePaymentAdapter',
        {
          refundId: data.refund_id,
          paymentId: options.paymentId,
          amount: amountRefunded,
        }
      );

      return {
        success,
        refundId: data.refund_id,
        paymentId: options.paymentId,
        amount: amountRefunded,
        status: data.refund_status === 'SUCCESS' ? 'completed' : 'processing',
        provider: this.getProviderName(),
        timestamp: new Date(data.created_at || Date.now()),
      };
    } catch (error) {
      await this.logger.log(
        LogType.PAYMENT,
        LogLevel.ERROR,
        'Failed to process Cashfree refund',
        'CashfreePaymentAdapter',
        {
          error: error instanceof Error ? error.message : String(error),
          paymentId: options.paymentId,
        }
      );
      return {
        success: false,
        paymentId: options.paymentId,
        amount: 0,
        status: 'failed',
        provider: this.getProviderName(),
        error: error instanceof Error ? error.message : String(error),
        timestamp: new Date(),
      };
    }
  }

  /**
   * Verify Cashfree webhook signature.
   * Cashfree payment webhooks sign the exact raw request body prefixed with the webhook timestamp.
   */
  async verifyWebhook(options: WebhookVerificationOptions): Promise<boolean> {
    try {
      const payloadStr =
        typeof options.payload === 'string' ? options.payload : JSON.stringify(options.payload);
      if (!options.timestamp) {
        throw new Error('Cashfree webhook timestamp is required');
      }

      // Replay protection: reject webhooks with stale timestamps (>5 min old).
      // Cashfree's `x-webhook-timestamp` header is epoch MILLISECONDS (per their
      // docs example: 1617695238078 — 13 digits), so this must stay in
      // milliseconds throughout; comparing it against a seconds-based `now`
      // made every real webhook look ~1000x too old and rejected all of them.
      const webhookTimestampMs = parseInt(options.timestamp, 10);
      if (Number.isNaN(webhookTimestampMs)) {
        await this.logger.log(
          LogType.PAYMENT,
          LogLevel.WARN,
          'Cashfree webhook rejected — invalid timestamp format',
          'CashfreePaymentAdapter',
          {}
        );
        return false;
      }
      const nowMs = Date.now();
      const driftMs = Math.abs(nowMs - webhookTimestampMs);
      if (driftMs > 5 * 60 * 1000) {
        await this.logger.log(
          LogType.PAYMENT,
          LogLevel.WARN,
          'Cashfree webhook rejected — timestamp outside 5-minute window',
          'CashfreePaymentAdapter',
          { webhookTimestampMs, nowMs, driftMs }
        );
        return false;
      }

      const expectedSignature = crypto
        .createHmac('sha256', this.secretKey)
        .update(`${options.timestamp}${payloadStr}`)
        .digest('base64');

      if (options.signature.length !== expectedSignature.length) {
        return false;
      }

      return crypto.timingSafeEqual(
        Buffer.from(options.signature, 'utf8'),
        Buffer.from(expectedSignature, 'utf8')
      );
    } catch (error) {
      await this.logger.log(
        LogType.PAYMENT,
        LogLevel.ERROR,
        'Failed to verify Cashfree webhook',
        'CashfreePaymentAdapter',
        { error: error instanceof Error ? error.message : String(error) }
      );
      return false;
    }
  }
}
