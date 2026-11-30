/// <reference types="jest" />
/**
 * A Cashfree payment link settles the invoice payment it was created for through the normal
 * callback path, and only when that payment recorded the link.
 */

jest.mock('@payment/payment.service', () => ({ PaymentService: class {} }), { virtual: true });
jest.mock(
  '@payment/payment.handoff-token.service',
  () => ({ PaymentHandoffTokenService: class {} }),
  { virtual: true }
);
jest.mock('@infrastructure/database', () => ({ DatabaseService: class {} }));

import { buildPaymentLinkId } from '@payment/payment-link-id.util';
import { CLINIC_ID, createFinalisationWorld, gatewayResult } from './billing-finalisation-world';

const PAYMENT_ID = '3f2a9c1e-7b4d-4e8a-9c0f-1a2b3c4d5e6f';
const LINK_ID = buildPaymentLinkId(PAYMENT_ID, new Date('2026-11-30T10:00:00Z'));

const paidLink = gatewayResult({
  paymentId: LINK_ID,
  transactionId: 'CFPay_paid',
  metadata: { order_id: LINK_ID, order_status: 'PAID', order_tags: { clinicId: CLINIC_ID } },
});

describe('BillingService.handlePaymentCallback with a payment link', () => {
  it('marks the invoice paid when the link recorded on the payment is paid', async () => {
    const world = createFinalisationWorld(
      {
        payment: {
          id: PAYMENT_ID,
          metadata: { orderId: 'order-1', provider: 'cashfree', paymentLinkIds: [LINK_ID] },
        },
      },
      paidLink
    );

    await world.service.handlePaymentCallback(CLINIC_ID, LINK_ID, LINK_ID);

    expect(world.db.row('invoice', 'inv-1')['status']).toBe('PAID');
    expect(world.db.row('payment', PAYMENT_ID)['status']).toBe('COMPLETED');
    expect(world.db.row('payment', PAYMENT_ID)['transactionId']).toBe('CFPay_paid');
  });

  it('refuses a link the payment never recorded (the id alone proves nothing)', async () => {
    const world = createFinalisationWorld(
      { payment: { id: PAYMENT_ID, metadata: { orderId: 'order-1', provider: 'cashfree' } } },
      paidLink
    );

    await expect(
      world.service.handlePaymentCallback(CLINIC_ID, LINK_ID, LINK_ID)
    ).rejects.toThrow();
    expect(world.db.row('invoice', 'inv-1')['status']).toBe('PENDING');
  });
});

type LinkCheckApi = {
  settlePaidPaymentLinks: (
    row: { id: string; metadata?: unknown },
    clinicId: string
  ) => Promise<boolean>;
};

describe('BillingService.settlePaidPaymentLinks (window sweep / before a new attempt)', () => {
  const linkedRow = {
    id: PAYMENT_ID,
    metadata: { orderId: 'order-1', provider: 'cashfree', paymentLinkIds: [LINK_ID] },
  };

  it('settles the payment when Cashfree reports its link paid', async () => {
    const world = createFinalisationWorld({ payment: linkedRow }, paidLink);
    const api = world.service as unknown as LinkCheckApi;

    await expect(api.settlePaidPaymentLinks(linkedRow, CLINIC_ID)).resolves.not.toBeNull();
    expect(world.paymentService['verifyPaymentStatus']).toHaveBeenCalledWith(CLINIC_ID, {
      orderId: LINK_ID,
      paymentId: LINK_ID,
      provider: 'cashfree',
    });
    expect(world.db.row('invoice', 'inv-1')['status']).toBe('PAID');
  });

  it('leaves the payment alone when the link is unpaid or cannot be checked', async () => {
    const unpaid = createFinalisationWorld(
      { payment: linkedRow },
      gatewayResult({ status: 'pending', metadata: { order_id: LINK_ID } })
    );
    await expect(
      (unpaid.service as unknown as LinkCheckApi).settlePaidPaymentLinks(linkedRow, CLINIC_ID)
    ).resolves.toBeNull();
    expect(unpaid.db.row('invoice', 'inv-1')['status']).toBe('PENDING');

    const unreachable = createFinalisationWorld({ payment: linkedRow }, paidLink);
    (unreachable.paymentService['verifyPaymentStatus'] as jest.Mock).mockRejectedValue(
      new Error('Cashfree down')
    );
    await expect(
      (unreachable.service as unknown as LinkCheckApi).settlePaidPaymentLinks(linkedRow, CLINIC_ID)
    ).resolves.toBeNull();
  });

  it('does nothing for a payment without links', async () => {
    const world = createFinalisationWorld({ payment: { id: PAYMENT_ID } }, paidLink);
    await expect(
      (world.service as unknown as LinkCheckApi).settlePaidPaymentLinks(
        { id: PAYMENT_ID, metadata: { orderId: 'order-1' } },
        CLINIC_ID
      )
    ).resolves.toBeNull();
    expect(world.paymentService['verifyPaymentStatus']).not.toHaveBeenCalled();
  });
});
