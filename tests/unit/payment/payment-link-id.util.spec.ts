import { describe, expect, it } from '@jest/globals';
import { isDistinctGatewayPayment } from '../../../src/services/billing/billing-payment-finalisation.util';
import {
  buildPaymentLinkId,
  isPaymentLinkId,
  paymentLinkIdsOf,
  paymentRowIdFromLinkId,
} from '../../../src/libs/payment/payment-link-id.util';

const PAYMENT_ID = '3f2a9c1e-7b4d-4e8a-9c0f-1a2b3c4d5e6f';

describe('payment link ids', () => {
  it('names the payment row and fits Cashfree (letters, digits, underscores, <= 50 chars)', () => {
    const linkId = buildPaymentLinkId(PAYMENT_ID, new Date('2026-11-30T10:00:00Z'));
    expect(linkId).toMatch(/^plink_[0-9a-f]{32}_[0-9a-z]+$/);
    expect(linkId.length).toBeLessThanOrEqual(50);
    expect(isPaymentLinkId(linkId)).toBe(true);
    expect(paymentRowIdFromLinkId(linkId)).toBe(PAYMENT_ID);
  });

  it('is never mistaken for an order id, and refuses a non-UUID payment id', () => {
    for (const value of [
      'order_1',
      'INV-2026-000001ab12cd34',
      'CFPay_U1mgll3c0e9g_x',
      'plink_x',
      '',
    ]) {
      expect(isPaymentLinkId(value)).toBe(false);
      expect(paymentRowIdFromLinkId(value)).toBeNull();
    }
    expect(() => buildPaymentLinkId('pay-1')).toThrow();
  });

  it('reads only valid link ids from payment metadata', () => {
    const linkId = buildPaymentLinkId(PAYMENT_ID);
    expect(paymentLinkIdsOf({ paymentLinkIds: [linkId, 'order_1', 7] })).toEqual([linkId]);
    expect(paymentLinkIdsOf(null)).toEqual([]);
    expect(paymentLinkIdsOf({ paymentLinkIds: 'x' })).toEqual([]);
  });
});

describe('isDistinctGatewayPayment after a payment-link settlement', () => {
  const linkId = buildPaymentLinkId(PAYMENT_ID);
  const settledByLink = {
    storedTransactionId: 'CFPay_paid',
    storedMetadata: {
      orderId: 'order-1',
      callbackAudit: { orderId: linkId, verifiedTransactionId: 'CFPay_paid' },
    },
  };

  it('flags a payment on the attempt own order as a second charge', () => {
    expect(
      isDistinctGatewayPayment({
        ...settledByLink,
        verifiedTransactionId: 'order-1',
        orderId: 'order-1',
      })
    ).toBe(true);
  });

  it('treats a redelivery of the link payment as the same payment', () => {
    expect(
      isDistinctGatewayPayment({
        ...settledByLink,
        verifiedTransactionId: 'CFPay_paid',
        orderId: linkId,
      })
    ).toBe(false);
    expect(
      isDistinctGatewayPayment({
        ...settledByLink,
        verifiedTransactionId: 'CFPay_paid',
        orderId: 'order-1',
      })
    ).toBe(false);
  });

  it('keeps the old rule for an order settlement (known order = redelivery)', () => {
    expect(
      isDistinctGatewayPayment({
        storedTransactionId: 'order-1',
        storedMetadata: { orderId: 'order-1', callbackAudit: { orderId: 'order-1' } },
        verifiedTransactionId: 'other',
        orderId: 'order-1',
      })
    ).toBe(false);
  });
});
