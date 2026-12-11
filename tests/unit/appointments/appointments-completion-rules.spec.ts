/**
 * Who may complete a video visit (its doctor and the clinic admin of its clinic, nobody else), the
 * audit trail of an administrator's completion, and the single definition of "paid (or comped)" the
 * completion gate shares with the video room. Same completion flow behind PATCH :id/status
 * COMPLETED, POST :id/complete and bulk completion.
 */
import { describe, it, expect, jest, beforeEach } from '@jest/globals';

jest.mock('uuid', () => ({ v4: () => '00000000-0000-4000-8000-000000000000' }));
jest.mock('@logging', () => jest.requireActual('@infrastructure/logging'), { virtual: true });
jest.mock('@services/billing/billing.service', () => ({ BillingService: class BillingService {} }));

import { Role } from '@core/types/enums.types';
import { LogType } from '@core/types/logging.types';
import type { CompleteAppointmentDto, UpdateAppointmentStatusDto } from '@dtos/appointment.dto';
import { AppointmentStatus } from '@dtos/appointment.dto';
import type { Row } from './test-helpers';
import {
  CLINIC,
  OTHER_CLINIC,
  appointmentRow,
  buildHarness,
  fixtureDate,
  paidVideoRow,
  rejection,
} from './appointments-harness';

const AUDIT_MESSAGE = 'Appointment completed by an administrator';

function completeDto(): CompleteAppointmentDto {
  return { notes: 'seen' } as CompleteAppointmentDto;
}

describe('video visit completion: the doctor and the clinic admin only', () => {
  let harness: ReturnType<typeof buildHarness>;

  beforeEach(() => {
    harness = buildHarness();
  });

  const complete = (role: string, userId: string, clinicId = CLINIC) =>
    harness.service.completeAppointment('appt-1', completeDto(), userId, clinicId, role);

  const auditEntries = () =>
    harness.logging.log.mock.calls.filter(call => call[2] === AUDIT_MESSAGE);

  function expectNothingChanged(): void {
    expect(harness.db.writes).toHaveLength(0);
    expect(harness.confirmationPlugin.process).not.toHaveBeenCalled();
    expect(harness.events.emit).not.toHaveBeenCalled();
    expect(harness.events.emitEnterprise).not.toHaveBeenCalled();
  }

  it('the treating doctor completes, with no administrator audit entry', async () => {
    harness.db.insert('appointment', paidVideoRow());

    const result = (await complete(Role.DOCTOR, 'user-doctor')) as { success: boolean };

    expect(result.success).toBe(true);
    expect(harness.db.rows('appointment')[0]?.['status']).toBe('COMPLETED');
    expect(auditEntries()).toHaveLength(0);
  });

  it('an assistant doctor never completes a visit, even as the appointment doctor (only the doctor does)', async () => {
    harness.db.insert('appointment', paidVideoRow());

    const error = await rejection(complete(Role.ASSISTANT_DOCTOR, 'user-doctor'));

    expect(error.getStatus()).toBe(403);
    expect(harness.db.rows('appointment')[0]?.['status']).toBe('IN_PROGRESS');
  });

  it('the clinic admin completes, and the audit entry names actor, role, appointment and previous status', async () => {
    harness.db.insert('appointment', paidVideoRow());

    const result = (await complete(Role.CLINIC_ADMIN, 'user-admin')) as { success: boolean };

    expect(result.success).toBe(true);
    expect(harness.db.rows('appointment')[0]?.['status']).toBe('COMPLETED');
    const [entry] = auditEntries();
    expect(entry?.[0]).toBe(LogType.AUDIT);
    expect(entry?.[4]).toEqual(
      expect.objectContaining({
        actorId: 'user-admin',
        actorRole: Role.CLINIC_ADMIN,
        appointmentId: 'appt-1',
        clinicId: CLINIC,
        previousStatus: 'IN_PROGRESS',
      })
    );
    expect(auditEntries()).toHaveLength(1);
  });

  it.each([
    [Role.ASSISTANT_DOCTOR, 'user-assistant'],
    [Role.DOCTOR, 'user-other-doctor'],
    [Role.RECEPTIONIST, 'user-reception'],
    [Role.NURSE, 'user-nurse'],
    [Role.SUPER_ADMIN, 'user-super'],
    [Role.PATIENT, 'user-patient'],
    ['USER', 'user-x'],
  ])(
    '%s (%s) gets 403: nothing is completed, emitted or logged as an admin completion',
    async (role, userId) => {
      harness.db.insert('appointment', paidVideoRow());

      const error = await rejection(complete(role, userId));

      expect(error.getStatus()).toBe(403);
      expectNothingChanged();
      expect(auditEntries()).toHaveLength(0);
    }
  );

  it('the clinic admin of another clinic gets 404: the appointment is not theirs to see', async () => {
    harness.db.insert('appointment', paidVideoRow());

    const error = await rejection(complete(Role.CLINIC_ADMIN, 'user-admin', OTHER_CLINIC));

    expect(error.getStatus()).toBe(404);
    expectNothingChanged();
    expect(auditEntries()).toHaveLength(0);
  });

  it('it still has to be IN_PROGRESS, even for the admin', async () => {
    harness.db.insert('appointment', paidVideoRow({ status: 'CONFIRMED' }));

    const error = await rejection(complete(Role.CLINIC_ADMIN, 'user-admin'));

    expect(error.getStatus()).toBe(400);
    expectNothingChanged();
  });

  describe('through PATCH :id/status COMPLETED (the same flow)', () => {
    const patch = (role: string, userId: string) =>
      harness.service.updateStatus(
        'appt-1',
        {
          status: AppointmentStatus.COMPLETED,
          notes: 'seen',
        } as unknown as UpdateAppointmentStatusDto,
        userId,
        CLINIC,
        role
      );

    it('the clinic admin completes', async () => {
      harness.db.insert('appointment', paidVideoRow());

      await patch(Role.CLINIC_ADMIN, 'user-admin');

      expect(harness.db.rows('appointment')[0]?.['status']).toBe('COMPLETED');
      expect(auditEntries()).toHaveLength(1);
    });

    it.each([Role.RECEPTIONIST, Role.NURSE, Role.ASSISTANT_DOCTOR])('%s gets 403', async role => {
      harness.db.insert('appointment', paidVideoRow());

      const error = await rejection(patch(role, 'user-staff'));

      expect(error.getStatus()).toBe(403);
      expect(harness.db.rows('appointment')[0]?.['status']).toBe('IN_PROGRESS');
    });
  });

  describe('through bulk completion (the same flow, per appointment)', () => {
    const bulk = (role: string, userId: string) =>
      harness.service.bulkCompleteSelectedAppointments(
        { clinicId: CLINIC },
        { appointmentIds: ['appt-1', 'appt-2'] } as never,
        userId,
        CLINIC,
        role
      );

    beforeEach(() => {
      harness.db.insert('appointment', paidVideoRow({ id: 'appt-1' }));
      harness.db.insert('appointment', paidVideoRow({ id: 'appt-2' }));
    });

    it('the clinic admin completes both', async () => {
      const result = await bulk(Role.CLINIC_ADMIN, 'user-admin');

      expect(result.data).toEqual({ completed: 2, failed: 0, refused: [] });
      expect(auditEntries()).toHaveLength(2);
    });

    it('a receptionist completes none: both count as failed', async () => {
      const result = await bulk(Role.RECEPTIONIST, 'user-reception');

      expect(result.data).toEqual({ completed: 0, failed: 2, refused: ['appt-1', 'appt-2'] });
      expect(harness.db.rows('appointment').every(row => row['status'] === 'IN_PROGRESS')).toBe(
        true
      );
    });
  });
});

describe('a paid video visit the expiry job closed can still be completed', () => {
  // 2026-12-10: visits the doctor held on WhatsApp were auto-expired although paid, and the clinic
  // admin got "Only an appointment that is in progress can be completed (this one is expired)".
  let harness: ReturnType<typeof buildHarness>;

  beforeEach(() => {
    harness = buildHarness();
  });

  const complete = (role: string, userId: string) =>
    harness.service.completeAppointment('appt-1', completeDto(), userId, CLINIC, role);

  const expiredVisit = (overrides: Row = {}): Row =>
    paidVideoRow({ status: 'EXPIRED', date: fixtureDate(-2), ...overrides });

  it('the clinic admin completes a paid EXPIRED video visit whose start has passed', async () => {
    harness.db.insert('appointment', expiredVisit());

    const result = (await complete(Role.CLINIC_ADMIN, 'user-admin')) as { success: boolean };

    expect(result.success).toBe(true);
    const row = harness.db.rows('appointment')[0];
    expect(row?.['status']).toBe('COMPLETED');
    expect((row?.['metadata'] as Record<string, unknown>)['completedFromExpired']).toMatchObject({
      by: 'user-admin',
      role: Role.CLINIC_ADMIN,
    });
  });

  it('the treating doctor completes it too', async () => {
    harness.db.insert('appointment', expiredVisit());

    await complete(Role.DOCTOR, 'user-doctor');

    expect(harness.db.rows('appointment')[0]?.['status']).toBe('COMPLETED');
  });

  it('a PAID invoice alone does not reopen it: the own payment of the visit must have been applied', async () => {
    // A late payment refused because the slot was given away leaves the invoice PAID while the
    // booking's own payment stays unpaid: that money is held for refund / rebook.
    harness.db.insert(
      'appointment',
      expiredVisit({ payment: { status: 'EXPIRED', invoice: { status: 'PAID' } } })
    );

    const error = await rejection(complete(Role.CLINIC_ADMIN, 'user-admin'));

    expect(error.getStatus()).toBe(400);
    expect(harness.db.writes).toHaveLength(0);
  });

  it('a visit whose payment was flagged as a late settlement is refused', async () => {
    harness.db.insert(
      'appointment',
      expiredVisit({
        payment: {
          status: 'COMPLETED',
          metadata: { settlementReview: { reason: 'LATE_SETTLEMENT', status: 'PENDING_REVIEW' } },
          invoice: { status: 'PAID' },
        },
      })
    );

    const error = await rejection(complete(Role.CLINIC_ADMIN, 'user-admin'));

    expect(error.getStatus()).toBe(400);
    expect(harness.db.rows('appointment')[0]?.['status']).toBe('EXPIRED');
  });

  it('a visit paid by a retry order (its payment found on the booking, not the link) completes', async () => {
    // The retry order's payment carries no unique appointment link: the linked payment stays
    // EXPIRED while a COMPLETED payment of the booking exists.
    harness.db.insert(
      'appointment',
      expiredVisit({ payment: { status: 'EXPIRED', invoice: { status: 'PAID' } } })
    );
    harness.db.insert('payment', {
      id: 'pay-retry',
      clinicId: CLINIC,
      appointmentId: 'appt-1',
      status: 'COMPLETED',
      metadata: {},
    });

    const result = (await complete(Role.CLINIC_ADMIN, 'user-admin')) as { success: boolean };

    expect(result.success).toBe(true);
    expect(harness.db.rows('appointment')[0]?.['status']).toBe('COMPLETED');
  });

  it('a retry-order payment flagged as a late settlement does not reopen it', async () => {
    harness.db.insert(
      'appointment',
      expiredVisit({ payment: { status: 'EXPIRED', invoice: { status: 'PAID' } } })
    );
    harness.db.insert('payment', {
      id: 'pay-retry',
      clinicId: CLINIC,
      appointmentId: 'appt-1',
      status: 'COMPLETED',
      metadata: { settlementReview: { reason: 'LATE_SETTLEMENT', status: 'PENDING_REVIEW' } },
    });

    const error = await rejection(complete(Role.CLINIC_ADMIN, 'user-admin'));

    expect(error.getStatus()).toBe(400);
    expect(harness.db.rows('appointment')[0]?.['status']).toBe('EXPIRED');
  });

  it("another clinic's completed payment of the same booking id does not reopen it", async () => {
    harness.db.insert(
      'appointment',
      expiredVisit({ payment: { status: 'EXPIRED', invoice: { status: 'PAID' } } })
    );
    harness.db.insert('payment', {
      id: 'pay-other',
      clinicId: OTHER_CLINIC,
      appointmentId: 'appt-1',
      status: 'COMPLETED',
      metadata: {},
    });

    const error = await rejection(complete(Role.CLINIC_ADMIN, 'user-admin'));

    expect(error.getStatus()).toBe(400);
  });

  it('a visit inside its early-join minutes but before its start is refused', async () => {
    // Ten minutes from now, in IST: the join window (start - 15 min) is open, the start is not.
    const startIst = new Date(Date.now() + 10 * 60_000 + 330 * 60_000).toISOString();
    harness.db.insert(
      'appointment',
      expiredVisit({
        date: new Date(`${startIst.slice(0, 10)}T00:00:00.000+05:30`),
        time: startIst.slice(11, 16),
      })
    );

    const error = await rejection(complete(Role.CLINIC_ADMIN, 'user-admin'));

    expect(error.getStatus()).toBe(400);
    expect(harness.db.rows('appointment')[0]?.['status']).toBe('EXPIRED');
  });

  it('an unpaid EXPIRED video booking is refused', async () => {
    harness.db.insert(
      'appointment',
      expiredVisit({ payment: { status: 'EXPIRED', invoice: null } })
    );

    const error = await rejection(complete(Role.CLINIC_ADMIN, 'user-admin'));

    expect(error.getStatus()).toBe(400);
    expect(harness.db.writes).toHaveLength(0);
  });

  it('a paid EXPIRED visit booked for later is refused until its start time', async () => {
    harness.db.insert('appointment', expiredVisit({ date: fixtureDate(2) }));

    const error = await rejection(complete(Role.CLINIC_ADMIN, 'user-admin'));

    expect(error.getStatus()).toBe(400);
    expect(harness.db.rows('appointment')[0]?.['status']).toBe('EXPIRED');
  });

  it('an EXPIRED in-person visit is still refused', async () => {
    harness.db.insert(
      'appointment',
      expiredVisit({ type: 'IN_PERSON', locationId: 'loc-1', payment: null })
    );

    const error = await rejection(complete(Role.CLINIC_ADMIN, 'user-admin'));

    expect(error.getStatus()).toBe(400);
    expect(harness.db.writes).toHaveLength(0);
  });
});

describe('completion requires the visit to be paid or comped (the shared definition)', () => {
  let harness: ReturnType<typeof buildHarness>;

  beforeEach(() => {
    harness = buildHarness();
  });

  const complete = () =>
    harness.service.completeAppointment(
      'appt-1',
      completeDto(),
      'user-doctor',
      CLINIC,
      Role.DOCTOR
    );

  const video = (overrides: Row): void => {
    harness.db.insert('appointment', paidVideoRow(overrides));
  };

  it('a PENDING payment row whose invoice is PAID is paid: the doctor is not stuck IN_PROGRESS', async () => {
    video({ payment: { status: 'PENDING', invoice: { status: 'PAID' } } });

    const result = (await complete()) as { success: boolean };

    expect(result.success).toBe(true);
    expect(harness.db.rows('appointment')[0]?.['status']).toBe('COMPLETED');
  });

  it.each(['PAID', 'COMPLETED', 'SUCCESS', 'CAPTURED'])('a %s payment is paid', async status => {
    video({ payment: { status, invoice: null } });

    expect(((await complete()) as { success: boolean }).success).toBe(true);
  });

  it('a visit covered by a subscription plan is comped', async () => {
    video({ payment: null, subscriptionId: 'sub-1', isSubscriptionBased: true });

    expect(((await complete()) as { success: boolean }).success).toBe(true);
  });

  it.each([
    ['no payment at all', { payment: null }],
    [
      'a PENDING payment and a PENDING invoice',
      { payment: { status: 'PENDING', invoice: { status: 'PENDING' } } },
    ],
    ['a FAILED payment', { payment: { status: 'FAILED', invoice: null } }],
    [
      'a plan flag without a plan',
      { payment: null, subscriptionId: null, isSubscriptionBased: true },
    ],
  ])('%s is not paid: 400 and nothing is written', async (_label, overrides) => {
    video(overrides);

    const error = await rejection(complete());

    expect(error.getStatus()).toBe(400);
    expect(error.message).toContain('Payment must be completed');
    expect(harness.db.writes).toHaveLength(0);
  });

  it('an in-person visit is not gated on payment (unchanged)', async () => {
    harness.db.insert('appointment', appointmentRow({ payment: null }));

    expect(((await complete()) as { success: boolean }).success).toBe(true);
  });
});

describe('in-person visit completion: the treating doctor, an admin, or a covering assistant', () => {
  let harness: ReturnType<typeof buildHarness>;

  beforeEach(() => {
    harness = buildHarness();
  });

  const complete = (role: string, userId: string) =>
    harness.service.completeAppointment('appt-1', completeDto(), userId, CLINIC, role);

  const coverage = (primaryDoctorIds: string[], isActive = true) =>
    jest
      .spyOn(harness.service, 'getClinicAssistantDoctorCoverage')
      .mockResolvedValue([{ assistantDoctorId: 'doctor-assistant', primaryDoctorIds, isActive }]);

  it('the treating doctor completes', async () => {
    harness.db.insert('appointment', appointmentRow());

    expect(((await complete(Role.DOCTOR, 'user-doctor')) as { success: boolean }).success).toBe(
      true
    );
  });

  it.each([
    [Role.CLINIC_ADMIN, 'user-admin'],
    [Role.SUPER_ADMIN, 'user-super'],
  ])('%s completes any visit of the clinic', async (role, userId) => {
    harness.db.insert('appointment', appointmentRow());

    expect(((await complete(role, userId)) as { success: boolean }).success).toBe(true);
    expect(harness.db.rows('appointment')[0]?.['status']).toBe('COMPLETED');
  });

  it.each([
    [Role.DOCTOR, 'user-other-doctor'],
    [Role.RECEPTIONIST, 'user-reception'],
    [Role.NURSE, 'user-nurse'],
    [Role.THERAPIST, 'user-therapist'],
  ])(
    "%s who is not the treating doctor gets 403 for another doctor's visit",
    async (role, userId) => {
      harness.db.insert('appointment', appointmentRow());

      const error = await rejection(complete(role, userId));

      expect(error.getStatus()).toBe(403);
      expect(harness.db.writes).toHaveLength(0);
      expect(harness.db.rows('appointment')[0]?.['status']).toBe('IN_PROGRESS');
    }
  );

  it('an assistant doctor is refused even when the clinic coverage assigns them to the treating doctor', async () => {
    harness.db.insert('appointment', appointmentRow());
    jest.spyOn(harness.service, 'resolveDoctorEntityId').mockResolvedValue('doctor-assistant');
    coverage(['doctor-1']);

    const error = await rejection(complete(Role.ASSISTANT_DOCTOR, 'user-assistant'));

    expect(error.getStatus()).toBe(403);
    expect(harness.db.rows('appointment')[0]?.['status']).not.toBe('COMPLETED');
  });

  it.each([
    ['covers a different doctor', ['doctor-9'], true],
    ['the coverage is inactive', ['doctor-1'], false],
    ['no coverage is configured', [], true],
  ])('an assistant doctor gets 403 when %s', async (_label, primaryDoctorIds, isActive) => {
    harness.db.insert('appointment', appointmentRow());
    jest.spyOn(harness.service, 'resolveDoctorEntityId').mockResolvedValue('doctor-assistant');
    coverage(primaryDoctorIds, isActive);

    const error = await rejection(complete(Role.ASSISTANT_DOCTOR, 'user-assistant'));

    expect(error.getStatus()).toBe(403);
    expect(harness.db.writes).toHaveLength(0);
  });

  it('an assistant doctor without a doctor profile gets 403 without a coverage lookup', async () => {
    harness.db.insert('appointment', appointmentRow());
    jest.spyOn(harness.service, 'resolveDoctorEntityId').mockResolvedValue(null);
    const coverageSpy = coverage(['doctor-1']);

    const error = await rejection(complete(Role.ASSISTANT_DOCTOR, 'user-assistant'));

    expect(error.getStatus()).toBe(403);
    expect(coverageSpy).not.toHaveBeenCalled();
  });

  it('bulk completion skips the visits of other doctors and reports their ids as refused', async () => {
    harness.db.insert('appointment', appointmentRow({ id: 'appt-1' }));
    harness.db.insert(
      'appointment',
      appointmentRow({
        id: 'appt-2',
        doctorId: 'doctor-2',
        doctor: { id: 'doctor-2', userId: 'user-other-doctor' },
      })
    );
    harness.db.insert('appointment', appointmentRow({ id: 'appt-3', status: 'CANCELLED' }));

    const result = await harness.service.bulkCompleteSelectedAppointments(
      { clinicId: CLINIC },
      { appointmentIds: ['appt-1', 'appt-2', 'appt-3'] } as never,
      'user-doctor',
      CLINIC,
      Role.DOCTOR
    );

    expect(result.data).toEqual({ completed: 1, failed: 2, refused: ['appt-2'] });
    expect(harness.db.rows('appointment').map(row => row['status'])).toEqual([
      'COMPLETED',
      'IN_PROGRESS',
      'CANCELLED',
    ]);
  });
});
