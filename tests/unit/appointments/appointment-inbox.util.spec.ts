import { describe, expect, it } from '@jest/globals';
import { buildAppointmentInboxEntry } from '../../../src/services/appointments/plugins/notifications/appointment-inbox.util';

const facts = {
  doctorName: 'Chandrakumar Deshmukh',
  appointmentDate: '2 Dec 2026',
  appointmentTime: '04:15 PM',
  clinicName: 'Dr Chandrakumar Deshmukh Clinic',
};

describe('buildAppointmentInboxEntry: a new booking', () => {
  it('says "scheduled, complete the payment" while the visit still has to be paid', () => {
    const entry = buildAppointmentInboxEntry('created', { ...facts, awaitingPayment: true });
    expect(entry?.title).toBe('Complete payment to confirm');
    expect(entry?.message).toContain('is scheduled');
    expect(entry?.message).toContain('Please complete the payment to confirm it.');
    expect(entry?.message).not.toContain('is booked');
  });

  it('keeps "booked" for a booking with nothing to pay', () => {
    expect(buildAppointmentInboxEntry('created', facts)).toMatchObject({
      title: 'Appointment booked',
    });
    expect(
      buildAppointmentInboxEntry('created', { ...facts, awaitingPayment: false })?.message
    ).toContain('is booked');
  });

  it('leaves the confirmation after payment unchanged', () => {
    expect(
      buildAppointmentInboxEntry('confirmation', { ...facts, awaitingPayment: true })?.title
    ).toBe('Appointment confirmed');
  });
});
