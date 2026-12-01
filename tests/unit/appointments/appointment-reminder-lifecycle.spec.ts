/// <reference types="jest" />
/**
 * Appointment reminder lifecycle.
 *
 * 2026-12-01: six Delayed reminder jobs sat in the queue, all for EXPIRED, unpaid video bookings.
 * A reminder was queued at create for every appointment and only cancelAppointment removed it.
 * Now: a video call gets its reminder only once CONFIRMED; the job is removed on every terminal
 * transition; and the processor re-checks the status for every type before anything is sent.
 */

jest.mock('uuid', () => ({ v4: () => '00000000-0000-4000-8000-000000000000' }));
jest.mock('@logging', () => jest.requireActual('@infrastructure/logging'), { virtual: true });
jest.mock('@services/billing/billing.service', () => ({ BillingService: class BillingService {} }));

import { Role } from '@core/types/enums.types';
import { AppointmentStatus } from '@dtos/appointment.dto';
import {
  REMINDER_TERMINAL_EVENTS,
  isReminderDeliverable,
  isReminderTerminalStatus,
  resolveReminderScheduledFor,
  shouldQueueReminderOnCreate,
} from '@services/appointments/plugins/reminders/appointment-reminder.util';
import {
  AppointmentReminderLifecycleListener,
  resolveLifecycleAppointmentId,
} from '@services/appointments/plugins/reminders/appointment-reminder-lifecycle.listener';
import { AppointmentReminderService } from '@services/appointments/plugins/reminders/appointment-reminder.service';
import { CLINIC, appointmentRow, rejection } from './appointments-harness';
import { buildRealCoreHarness } from './appointments-real-core-harness';

const ACTIVE_FOR_EVERY_TYPE = ['SCHEDULED', 'CONFIRMED'];
const ENDED = ['CANCELLED', 'COMPLETED', 'EXPIRED', 'NO_SHOW'];

describe('reminder rules', () => {
  it('queues at create for in-person and home visits only, never for video', () => {
    expect(shouldQueueReminderOnCreate('IN_PERSON')).toBe(true);
    expect(shouldQueueReminderOnCreate('HOME_VISIT')).toBe(true);
    expect(shouldQueueReminderOnCreate('VIDEO_CALL')).toBe(false);
  });

  it('delivers video only while CONFIRMED, other visits while SCHEDULED or CONFIRMED', () => {
    expect(isReminderDeliverable('VIDEO_CALL', 'CONFIRMED')).toBe(true);
    for (const status of ['PENDING', 'SCHEDULED', 'AWAITING_SLOT_CONFIRMATION', ...ENDED]) {
      expect(isReminderDeliverable('VIDEO_CALL', status)).toBe(false);
    }
    for (const status of ACTIVE_FOR_EVERY_TYPE) {
      expect(isReminderDeliverable('IN_PERSON', status)).toBe(true);
    }
    for (const status of [...ENDED, 'IN_PROGRESS', 'PENDING']) {
      expect(isReminderDeliverable('IN_PERSON', status)).toBe(false);
    }
  });

  it('treats CANCELLED, COMPLETED, EXPIRED and NO_SHOW as terminal', () => {
    for (const status of ENDED) expect(isReminderTerminalStatus(status)).toBe(true);
    for (const status of ['SCHEDULED', 'CONFIRMED', 'IN_PROGRESS', 'RESCHEDULED']) {
      expect(isReminderTerminalStatus(status)).toBe(false);
    }
  });

  it('runs 15 minutes before the IST slot, also for a stored IST-midnight Date', () => {
    // 2 Dec IST is stored as 1 Dec 18:30 UTC; a 14:00 IST slot is 08:30 UTC, the reminder 08:15.
    expect(resolveReminderScheduledFor(new Date('2026-12-01T18:30:00.000Z'), '14:00')).toEqual(
      new Date('2026-12-02T08:15:00.000Z')
    );
    expect(resolveReminderScheduledFor('2026-12-02', '16:15')).toEqual(
      new Date('2026-12-02T10:30:00.000Z')
    );
  });
});

describe('resolveLifecycleAppointmentId', () => {
  it.each([
    [{ payload: { appointmentId: 'a-1' } }],
    [{ payload: { appointment: { id: 'a-1' } } }],
    [{ appointmentId: 'a-1' }],
    [{ appointment: { id: 'a-1' } }],
  ])('reads the appointment id from %j', envelope => {
    expect(resolveLifecycleAppointmentId(envelope)).toBe('a-1');
  });

  it('answers null when there is none', () => {
    expect(resolveLifecycleAppointmentId({ payload: {} })).toBeNull();
    expect(resolveLifecycleAppointmentId(null)).toBeNull();
  });
});

describe('AppointmentReminderService job handling', () => {
  function buildReminderService() {
    const jobs = new Map<string, { delay: number }>();
    const queue = {
      addJob: jest.fn(
        (
          _type: unknown,
          _name: unknown,
          _data: unknown,
          options: { correlationId: string; delay: number }
        ) => {
          jobs.set(options.correlationId, { delay: options.delay });
          return Promise.resolve({ id: options.correlationId });
        }
      ),
      removeJob: jest.fn((_queue: string, jobId: string) => Promise.resolve(jobs.delete(jobId))),
    };
    const service = new AppointmentReminderService(
      {} as never,
      { log: jest.fn() } as never,
      queue as never,
      {} as never
    );
    return { service, queue, jobs };
  }

  const confirmedVideo = {
    id: 'appt-9',
    patientId: 'patient-1',
    doctorId: 'doctor-1',
    clinicId: CLINIC,
    type: 'VIDEO_CALL',
    date: '2099-01-10',
    time: '14:00',
  };

  it('keeps exactly one job, reminder-appointment_reminder-<id>, when confirmed twice', async () => {
    const { service, jobs } = buildReminderService();

    await service.scheduleAppointmentReminder(confirmedVideo);
    await service.scheduleAppointmentReminder({ ...confirmedVideo, time: '16:00' });

    expect([...jobs.keys()]).toEqual(['reminder-appointment_reminder-appt-9']);
  });

  it('removes the job idempotently: a missing job is not an error', async () => {
    const { service, jobs } = buildReminderService();
    await service.scheduleAppointmentReminder(confirmedVideo);

    await expect(service.clearAppointmentReminder('appt-9', 'test')).resolves.toBe(true);
    await expect(service.clearAppointmentReminder('appt-9', 'test')).resolves.toBe(false);
    expect(jobs.size).toBe(0);
  });
});

describe('AppointmentReminderLifecycleListener', () => {
  function buildListener(row: Record<string, unknown> | null) {
    const handlers = new Map<string, (envelope: unknown) => void>();
    const events = {
      on: jest.fn((name: string, handler: (envelope: unknown) => void) => {
        handlers.set(name, handler);
      }),
    };
    const client = { appointment: { findUnique: jest.fn(() => Promise.resolve(row)) } };
    const database = {
      executeHealthcareRead: jest.fn((fn: (c: typeof client) => Promise<unknown>) => fn(client)),
    };
    const reminders = {
      scheduleAppointmentReminder: jest.fn(() => Promise.resolve({ success: true })),
      clearAppointmentReminder: jest.fn(() => Promise.resolve(true)),
    };
    const listener = new AppointmentReminderLifecycleListener(
      events as never,
      database as never,
      reminders as never,
      { log: jest.fn(() => Promise.resolve()) } as never
    );
    listener.onModuleInit();
    return { listener, handlers, reminders };
  }

  const futureVideo = (status: string): Record<string, unknown> => ({
    id: 'appt-1',
    patientId: 'patient-1',
    doctorId: 'doctor-1',
    clinicId: CLINIC,
    type: 'VIDEO_CALL',
    status,
    date: new Date('2099-01-09T18:30:00.000Z'),
    time: '14:00',
    notes: null,
  });

  it('queues the reminder when a video call is confirmed (payment or slot confirmation)', async () => {
    const { listener, reminders } = buildListener(futureVideo('CONFIRMED'));

    await listener.handleConfirmed({ payload: { appointmentId: 'appt-1' } });

    expect(reminders.scheduleAppointmentReminder).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'appt-1', type: 'VIDEO_CALL' })
    );
  });

  it.each(['PENDING', 'AWAITING_SLOT_CONFIRMATION', 'EXPIRED'])(
    'queues nothing for a video call that is %s',
    async status => {
      const { listener, reminders } = buildListener(futureVideo(status));
      await listener.handleConfirmed({ appointmentId: 'appt-1' });
      expect(reminders.scheduleAppointmentReminder).not.toHaveBeenCalled();
    }
  );

  it('leaves in-person visits alone (their reminder was queued at create)', async () => {
    const { listener, reminders } = buildListener({
      ...futureVideo('CONFIRMED'),
      type: 'IN_PERSON',
    });
    await listener.handleConfirmed({ appointmentId: 'appt-1' });
    expect(reminders.scheduleAppointmentReminder).not.toHaveBeenCalled();
  });

  it('queues nothing for a slot that has already passed', async () => {
    const { listener, reminders } = buildListener({
      ...futureVideo('CONFIRMED'),
      date: new Date('2020-01-09T18:30:00.000Z'),
    });
    await listener.handleConfirmed({ appointmentId: 'appt-1' });
    expect(reminders.scheduleAppointmentReminder).not.toHaveBeenCalled();
  });

  it.each(REMINDER_TERMINAL_EVENTS.map(name => [name]))(
    'removes the reminder on %s',
    async eventName => {
      const { handlers, reminders } = buildListener(null);
      handlers.get(eventName)?.({ payload: { appointmentId: 'appt-1' } });
      await new Promise(resolve => setImmediate(resolve));
      expect(reminders.clearAppointmentReminder).toHaveBeenCalledWith('appt-1', eventName);
    }
  );
});

describe('AppointmentsService.updateStatus removes the reminder when the visit ends', () => {
  function scheduledInPerson() {
    const harness = buildRealCoreHarness();
    harness.db.insert('appointment', appointmentRow({ status: 'SCHEDULED', checkedInAt: null }));
    return harness;
  }

  it('on EXPIRED (the expiry crons and staff use this path)', async () => {
    const harness = scheduledInPerson();

    const result = (await harness.service.updateStatus(
      'appt-1',
      { status: AppointmentStatus.EXPIRED } as never,
      'system',
      CLINIC,
      'SYSTEM'
    )) as { success: boolean };

    expect(result.success).toBe(true);
    expect(harness.reminders.clearAppointmentReminder).toHaveBeenCalledWith(
      'appt-1',
      'status EXPIRED'
    );
  });

  it('not when the status change is refused', async () => {
    const harness = scheduledInPerson();

    // A no-show before the slot time is refused (400): the visit is still on, keep its reminder.
    await rejection(
      harness.service.updateStatus(
        'appt-1',
        { status: AppointmentStatus.NO_SHOW } as never,
        'user-reception',
        CLINIC,
        Role.RECEPTIONIST
      )
    );

    expect(harness.reminders.clearAppointmentReminder).not.toHaveBeenCalled();
  });
});
