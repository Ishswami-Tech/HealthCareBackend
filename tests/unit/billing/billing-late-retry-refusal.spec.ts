/**
 * No new payment order once a booking's own time to pay is over (2026-12-10: a retry order was
 * opened at 10:15:16 for a booking whose window ended at 10:14, then paid after the booking had
 * expired). The patient is told to book again instead.
 */
import { describe, expect, it } from '@jest/globals';
import { ConflictException } from '@nestjs/common';
import { PAYMENT_TIME_RAN_OUT_MESSAGE } from '../../../src/services/billing/payment-window.util';
import { CLINIC_ID, createFinalisationWorld, gatewayResult } from './billing-finalisation-world';

function retryWorld(
  appointment: Record<string, unknown>
): ReturnType<typeof createFinalisationWorld> {
  return createFinalisationWorld(
    {
      subscription: null,
      invoice: { subscriptionId: null, metadata: { appointmentId: 'apt-1' } },
      payment: { subscriptionId: null, appointmentId: 'apt-1', status: 'EXPIRED' },
      appointment: {
        id: 'apt-1',
        clinicId: CLINIC_ID,
        doctorId: 'doctor-1',
        type: 'VIDEO_CALL',
        status: 'PENDING',
        paymentExpiresAt: new Date(Date.now() + 10 * 60_000),
        date: new Date(Date.now() + 24 * 3600 * 1000),
        time: '10:00',
        duration: 15,
        ...appointment,
      },
    },
    gatewayResult()
  );
}

async function payInvoice(world: ReturnType<typeof createFinalisationWorld>): Promise<unknown> {
  return world.service.processInvoicePayment('inv-1').then(
    () => null,
    (error: unknown) => error
  );
}

describe('processInvoicePayment after the booking window', () => {
  it('refuses a new order once paymentExpiresAt has passed', async () => {
    const world = retryWorld({ paymentExpiresAt: new Date(Date.now() - 1000) });

    const error = await payInvoice(world);

    expect(error).toBeInstanceOf(ConflictException);
    expect((error as Error).message).toBe(PAYMENT_TIME_RAN_OUT_MESSAGE);
  });

  it('does not refuse for this reason while the window is still open', async () => {
    const world = retryWorld({});

    const error = await payInvoice(world);

    expect((error as Error | null)?.message).not.toBe(PAYMENT_TIME_RAN_OUT_MESSAGE);
  });
});

describe('processAppointmentPayment after the booking window', () => {
  async function openPayment(world: ReturnType<typeof createFinalisationWorld>): Promise<unknown> {
    return world.service.processAppointmentPayment('apt-1', 'VIDEO_CALL').then(
      () => null,
      (error: unknown) => error
    );
  }

  it('refuses a new order once paymentExpiresAt has passed', async () => {
    const world = retryWorld({ paymentExpiresAt: new Date(Date.now() - 1000) });

    const error = await openPayment(world);

    expect(error).toBeInstanceOf(ConflictException);
    expect((error as Error).message).toBe(PAYMENT_TIME_RAN_OUT_MESSAGE);
  });

  it('refuses on the fresh row when the cached read still shows an open window', async () => {
    const world = retryWorld({});
    // The expiry sweep closed the window after the cached snapshot was taken.
    world.db.row('appointment', 'apt-1')['paymentExpiresAt'] = new Date(Date.now() - 1000);
    world.db.service.findAppointmentByIdSafe.mockResolvedValueOnce({
      id: 'apt-1',
      clinicId: CLINIC_ID,
      type: 'VIDEO_CALL',
      status: 'PENDING',
      paymentExpiresAt: new Date(Date.now() + 10 * 60_000),
    });

    const error = await openPayment(world);

    expect(error).toBeInstanceOf(ConflictException);
    expect((error as Error).message).toBe(PAYMENT_TIME_RAN_OUT_MESSAGE);
  });
});
