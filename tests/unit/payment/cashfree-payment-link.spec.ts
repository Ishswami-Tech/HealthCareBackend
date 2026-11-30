/// <reference types="jest" />
import { CashfreePaymentAdapter } from '@payment/adapters/cashfree/cashfree-payment.adapter';
import { PaymentProvider } from '@core/types';
import type { LoggingService } from '@logging';
import type { HttpService } from '@infrastructure/http';

const LINK_ID = 'plink_3f2a9c1e7b4d4e8a9c0f1a2b3c4d5e6f_mio2x1k0';

function adapterWith(http: { get?: jest.Mock; post?: jest.Mock }): CashfreePaymentAdapter {
  const logging = { log: jest.fn().mockResolvedValue(undefined) } as unknown as LoggingService;
  const adapter = new CashfreePaymentAdapter(logging, http as unknown as HttpService);
  adapter.initialize({
    provider: PaymentProvider.CASHFREE,
    enabled: true,
    credentials: { appId: 'TEST_app', secretKey: 'cfsk_test', environment: 'sandbox' },
  } as never);
  return adapter;
}

describe('CashfreePaymentAdapter payment links', () => {
  it('creates a link that Cashfree texts to the patient, idempotent on the link id', async () => {
    const post = jest.fn().mockResolvedValue({
      data: {
        link_id: LINK_ID,
        link_status: 'ACTIVE',
        link_url: 'https://payments-test.cashfree.com/links/abc',
        link_expiry_time: '2026-11-30T16:00:00+05:30',
      },
    });
    const adapter = adapterWith({ post });
    const expiresAt = new Date('2026-11-30T10:30:00Z');

    await expect(
      adapter.createPaymentLink({
        linkId: LINK_ID,
        amount: 135000,
        currency: 'inr',
        purpose: 'Invoice INV-1',
        customerPhone: '+91 98765 43210',
        customerName: 'Asha',
        expiresAt,
        notify: { sms: true, email: false, whatsapp: true },
        notifyUrl: 'https://api.example.test/api/v1/payments/cashfree/webhook?clinicId=c1',
        notes: { clinicId: 'c1' },
      })
    ).resolves.toEqual({
      linkId: LINK_ID,
      linkUrl: 'https://payments-test.cashfree.com/links/abc',
      status: 'ACTIVE',
      expiresAt: '2026-11-30T16:00:00+05:30',
      whatsapp: true,
    });

    const [url, body, config] = post.mock.calls[0] as [
      string,
      Record<string, unknown>,
      { headers: Record<string, string> },
    ];
    expect(url).toBe('https://sandbox.cashfree.com/pg/links');
    expect(body).toMatchObject({
      link_id: LINK_ID,
      link_amount: 1350,
      link_currency: 'INR',
      link_partial_payments: false,
      link_notify: { send_sms: true, send_email: false, send_whatsapp: true },
      customer_details: { customer_phone: '9876543210', customer_name: 'Asha' },
      link_meta: {
        notify_url: 'https://api.example.test/api/v1/payments/cashfree/webhook?clinicId=c1',
      },
      link_notes: { clinicId: 'c1' },
    });
    expect(config.headers['x-idempotency-key']).toBe(LINK_ID);
  });

  it('refuses a link without a valid id, amount or phone', async () => {
    const post = jest.fn();
    const adapter = adapterWith({ post });
    const base = {
      linkId: LINK_ID,
      amount: 100,
      currency: 'INR',
      purpose: 'x',
      customerPhone: '9876543210',
      expiresAt: new Date(),
      notify: { sms: true, email: false, whatsapp: true },
    };
    await expect(adapter.createPaymentLink({ ...base, linkId: 'order_1' })).rejects.toThrow();
    await expect(adapter.createPaymentLink({ ...base, amount: 0 })).rejects.toThrow();
    await expect(adapter.createPaymentLink({ ...base, customerPhone: '123' })).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
  });

  it('verifies a paid link by the link id and reports the order Cashfree created for it', async () => {
    const get = jest.fn().mockImplementation((url: string) => {
      if (url.endsWith(`/links/${LINK_ID}`)) {
        return Promise.resolve({
          data: {
            link_id: LINK_ID,
            link_status: 'PAID',
            link_amount: '1350.00',
            link_amount_paid: '1350.00',
            link_currency: 'INR',
            link_notes: { clinicId: 'c1' },
          },
        });
      }
      if (url.endsWith(`/links/${LINK_ID}/orders`)) {
        return Promise.resolve({
          data: [
            { order_id: 'CFPay_old', order_status: 'EXPIRED' },
            { order_id: 'CFPay_paid', order_status: 'PAID' },
          ],
        });
      }
      return Promise.resolve({ data: [{ payment_status: 'SUCCESS', payment_group: 'upi' }] });
    });
    const result = await adapterWith({ get }).verifyPayment({
      orderId: LINK_ID,
      paymentId: LINK_ID,
    });

    expect(result).toMatchObject({
      status: 'completed',
      amount: 1350,
      currency: 'INR',
      transactionId: 'CFPay_paid',
      metadata: {
        order_id: LINK_ID,
        order_status: 'PAID',
        paidOrderId: 'CFPay_paid',
        paymentMethod: 'upi',
        order_tags: { clinicId: 'c1' },
      },
    });
    expect(get).not.toHaveBeenCalledWith(
      expect.stringContaining('/orders/plink_'),
      expect.anything()
    );
  });

  it('reports an active link as pending and an expired one as expired', async () => {
    const linkWith = (status: string): jest.Mock =>
      jest
        .fn()
        .mockResolvedValue({ data: { link_id: LINK_ID, link_status: status, link_amount: 10 } });
    await expect(
      adapterWith({ get: linkWith('ACTIVE') }).verifyPayment({
        orderId: LINK_ID,
        paymentId: LINK_ID,
      })
    ).resolves.toMatchObject({ status: 'pending' });
    await expect(
      adapterWith({ get: linkWith('EXPIRED') }).verifyPayment({
        orderId: LINK_ID,
        paymentId: LINK_ID,
      })
    ).resolves.toMatchObject({
      status: 'cancelled',
      metadata: { order_status: 'EXPIRED' },
    });
  });

  it('never reports a paid link without the paid order (the refundable reference)', async () => {
    const get = jest
      .fn()
      .mockImplementation((url: string) =>
        Promise.resolve(
          url.endsWith('/orders')
            ? { data: [{ order_id: 'CFPay_x', order_status: 'ACTIVE' }] }
            : { data: { link_id: LINK_ID, link_status: 'PAID', link_amount: 10 } }
        )
      );
    await expect(
      adapterWith({ get }).verifyPayment({ orderId: LINK_ID, paymentId: LINK_ID })
    ).rejects.toThrow();
  });

  it('cancels a link, and reports false when Cashfree refuses', async () => {
    const post = jest
      .fn()
      .mockResolvedValueOnce({ data: { link_id: LINK_ID, link_status: 'CANCELLED' } });
    const adapter = adapterWith({ post });
    await expect(adapter.cancelPaymentLink(LINK_ID)).resolves.toBe(true);
    expect(post.mock.calls[0]?.[0]).toBe(`https://sandbox.cashfree.com/pg/links/${LINK_ID}/cancel`);
    post.mockRejectedValueOnce(new Error('link already paid'));
    await expect(adapter.cancelPaymentLink(LINK_ID)).resolves.toBe(false);
  });

  it('still sends the link by SMS when the account refuses WhatsApp delivery', async () => {
    const refused = Object.assign(new Error('whatsapp not enabled'), { response: { status: 400 } });
    const post = jest
      .fn()
      .mockRejectedValueOnce(refused)
      .mockResolvedValueOnce({
        data: { link_id: LINK_ID, link_status: 'ACTIVE', link_url: 'https://cfre.in/x' },
      });
    const result = await adapterWith({ post }).createPaymentLink({
      linkId: LINK_ID,
      amount: 100,
      currency: 'INR',
      purpose: 'x',
      customerPhone: '9876543210',
      expiresAt: new Date(),
      notify: { sms: true, email: false, whatsapp: true },
    });
    expect(result.whatsapp).toBe(false);
    expect(post).toHaveBeenCalledTimes(2);
    const retry = post.mock.calls[1] as [
      string,
      { link_id: string; link_notify: Record<string, boolean> },
      { headers: Record<string, string> },
    ];
    expect(retry[1].link_id).toBe(LINK_ID);
    expect(retry[1].link_notify).toEqual({
      send_sms: true,
      send_email: false,
      send_whatsapp: false,
    });
    expect(retry[2].headers['x-idempotency-key']).toBe(`${LINK_ID}_nowa`);
  });

  it('does not retry when the failure is not a refusal (server error)', async () => {
    const post = jest
      .fn()
      .mockRejectedValue(Object.assign(new Error('boom'), { response: { status: 502 } }));
    await expect(
      adapterWith({ post }).createPaymentLink({
        linkId: LINK_ID,
        amount: 100,
        currency: 'INR',
        purpose: 'x',
        customerPhone: '9876543210',
        expiresAt: new Date(),
        notify: { sms: true, email: false, whatsapp: true },
      })
    ).rejects.toThrow();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('sees a payment the bank is still processing on the original order', async () => {
    const pending = jest.fn().mockResolvedValue({
      data: [
        { payment_status: 'FAILED', payment_group: 'upi' },
        { payment_status: 'PENDING', payment_group: 'upi' },
      ],
    });
    await expect(adapterWith({ get: pending }).hasPendingOrderPayment('order_1')).resolves.toBe(
      true
    );
    expect(pending.mock.calls[0]?.[0]).toBe(
      'https://sandbox.cashfree.com/pg/orders/order_1/payments'
    );

    const settled = jest.fn().mockResolvedValue({
      data: [{ payment_status: 'USER_DROPPED' }, { payment_status: 'FAILED' }],
    });
    await expect(adapterWith({ get: settled }).hasPendingOrderPayment('order_1')).resolves.toBe(
      false
    );
    const none = jest.fn().mockResolvedValue({ data: [] });
    await expect(adapterWith({ get: none }).hasPendingOrderPayment('order_1')).resolves.toBe(false);
  });
});
