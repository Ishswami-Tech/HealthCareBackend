/// <reference types="jest" />
/**
 * processReminderJob re-checks the appointment when the reminder runs, for every type: a video
 * call only while CONFIRMED, any other visit only while SCHEDULED or CONFIRMED. Before, only video
 * calls were checked, so an in-person visit that ended without going through cancelAppointment
 * (expired, no-show, a generic status change) still got its reminder message.
 */

jest.mock('@services/appointments/plugins/notifications/appointment-notification.service', () => ({
  AppointmentNotificationService: class AppointmentNotificationService {},
}));

import type { Job } from 'bullmq';
import { QueueProcessor } from '@infrastructure/queue/src/queue.processor';

function buildProcessor(appointment: Record<string, unknown> | null) {
  const notifications = { sendNotification: jest.fn(() => Promise.resolve({ success: true })) };
  const client = { appointment: { findUnique: jest.fn(() => Promise.resolve(appointment)) } };
  const prisma = {
    executeHealthcareRead: jest.fn((fn: (c: typeof client) => Promise<unknown>) => fn(client)),
    // The cached read must not be used for this check.
    findAppointmentByIdSafe: jest.fn(() => Promise.reject(new Error('cached read used'))),
  };
  const moduleRef = { get: jest.fn(() => notifications) };
  const processor = new QueueProcessor(
    prisma as never,
    { log: jest.fn(() => Promise.resolve()) } as never,
    {} as never,
    undefined,
    undefined,
    moduleRef as never
  );
  return { processor, notifications };
}

const job = {
  id: 'reminder-appointment_reminder-appt-1',
  data: {
    appointmentId: 'appt-1',
    patientId: 'patient-1',
    doctorId: 'doctor-1',
    clinicId: 'clinic-1',
    reminderType: 'appointment_reminder',
    channels: ['email', 'whatsapp'],
    templateData: {},
  },
} as unknown as Job;

describe('processReminderJob status check', () => {
  it.each(['CANCELLED', 'EXPIRED', 'NO_SHOW', 'COMPLETED', 'IN_PROGRESS'])(
    'sends nothing for an in-person visit that is %s',
    async status => {
      const { processor, notifications } = buildProcessor({ type: 'IN_PERSON', status });
      await expect(processor.processReminderJob(job as never)).resolves.toEqual({ success: true });
      expect(notifications.sendNotification).not.toHaveBeenCalled();
    }
  );

  it.each(['SCHEDULED', 'CONFIRMED'])('sends for an in-person visit that is %s', async status => {
    const { processor, notifications } = buildProcessor({ type: 'IN_PERSON', status });
    await processor.processReminderJob(job as never);
    expect(notifications.sendNotification).toHaveBeenCalledTimes(1);
  });

  it('sends for a CONFIRMED video call, nothing for an unpaid or expired one', async () => {
    const confirmed = buildProcessor({ type: 'VIDEO_CALL', status: 'CONFIRMED' });
    await confirmed.processor.processReminderJob(job as never);
    expect(confirmed.notifications.sendNotification).toHaveBeenCalledTimes(1);

    for (const status of ['PENDING', 'EXPIRED']) {
      const ended = buildProcessor({ type: 'VIDEO_CALL', status });
      await ended.processor.processReminderJob(job as never);
      expect(ended.notifications.sendNotification).not.toHaveBeenCalled();
    }
  });

  it('sends nothing when the appointment no longer exists', async () => {
    const { processor, notifications } = buildProcessor(null);
    await processor.processReminderJob(job as never);
    expect(notifications.sendNotification).not.toHaveBeenCalled();
  });
});
