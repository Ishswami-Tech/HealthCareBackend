/// <reference types="jest" />
/**
 * Unit tests for the video appointment scheduler's open-visit reminders:
 * bounded/ordered candidate query and the reminder lock lifecycle.
 */

import { Logger } from '@nestjs/common';
import { VideoAppointmentSchedulerService } from '@services/appointments/plugins/video/video-scheduler.service';
import { getVideoActiveWindowMinutes } from '@config/video.config';

jest.mock('@infrastructure/database/prisma/generated/client', () => ({
  VideoCallStatus: {
    SCHEDULED: 'SCHEDULED',
    ACTIVE: 'ACTIVE',
    COMPLETED: 'COMPLETED',
    CANCELLED: 'CANCELLED',
    FAILED: 'FAILED',
  },
  VideoParticipantRole: { HOST: 'HOST', PARTICIPANT: 'PARTICIPANT' },
}));
jest.mock('@services/appointments/appointments.service', () => ({
  AppointmentsService: class AppointmentsService {},
}));
jest.mock('@services/video/video-consultation-tracker.service', () => ({
  VideoConsultationTracker: class VideoConsultationTracker {},
}));
jest.mock('@infrastructure/database/database.service', () => ({
  DatabaseService: class DatabaseService {},
}));
jest.mock('@infrastructure/logging/logging.service', () => ({
  LoggingService: class LoggingService {},
}));
jest.mock('@config/config.service', () => ({ ConfigService: class ConfigService {} }));
jest.mock('@infrastructure/events/event.service', () => ({ EventService: class EventService {} }));
jest.mock('@infrastructure/cache/cache.service', () => ({ CacheService: class CacheService {} }));
jest.mock('@services/billing/billing.service', () => ({ BillingService: class BillingService {} }));

type Deps = ConstructorParameters<typeof VideoAppointmentSchedulerService>;

const MINUTE = 60_000;
// Visit scheduled for 2026-03-10 10:00 IST; the doctor opened the call five minutes later.
const SCHEDULED_START_MS = new Date('2026-03-10T10:00:00+05:30').getTime();
const STARTED_AT = new Date(SCHEDULED_START_MS + 5 * MINUTE);
const FIRST_DUE_MS = STARTED_AT.getTime() + 45 * MINUTE;

function openVisit(): Record<string, unknown> {
  return {
    id: 'appt-1',
    clinicId: 'clinic-1',
    date: new Date('2026-03-10T00:00:00.000Z'),
    time: '10:00',
    startedAt: STARTED_AT,
    doctor: { userId: 'doctor-user' },
    patient: { user: { name: 'Pat Patient', firstName: null, lastName: null } },
  };
}

function expectedLockKey(nowMs: number): string {
  const expiresAt = SCHEDULED_START_MS + getVideoActiveWindowMinutes() * MINUTE;
  const lastDueAt = expiresAt - 30 * MINUTE;
  return `video:complete-reminder:appt-1:${nowMs >= lastDueAt ? 'last' : 'first'}`;
}

function createScheduler(): {
  scheduler: VideoAppointmentSchedulerService;
  findMany: jest.Mock;
  cacheService: { acquireLock: jest.Mock; releaseLock: jest.Mock };
  eventService: { emitEnterprise: jest.Mock };
} {
  const findMany = jest.fn().mockResolvedValue([openVisit()]);
  const databaseService = {
    executeHealthcareRead: jest.fn(
      async (operation: (client: unknown) => Promise<unknown>): Promise<unknown> =>
        operation({ appointment: { findMany } })
    ),
  };
  const cacheService = {
    acquireLock: jest.fn().mockResolvedValue(true),
    releaseLock: jest.fn().mockResolvedValue(true),
  };
  const eventService = { emitEnterprise: jest.fn().mockResolvedValue(undefined) };
  const loggingService = { log: jest.fn().mockResolvedValue(undefined) };

  const scheduler = new VideoAppointmentSchedulerService(
    databaseService as unknown as Deps[0],
    loggingService as unknown as Deps[1],
    {} as unknown as Deps[2],
    {} as unknown as Deps[3],
    {} as unknown as Deps[4],
    cacheService as unknown as Deps[5],
    eventService as unknown as Deps[6],
    // The open-visit reminder path never resolves lapsed payments, so billing stays an empty stub.
    {} as unknown as Deps[7]
  );

  return { scheduler, findMany, cacheService, eventService };
}

describe('VideoAppointmentSchedulerService.handleOpenVideoVisitReminders', () => {
  const nowMs = FIRST_DUE_MS + MINUTE;

  beforeEach(() => {
    // Only Date is faked: promises and timers keep working normally.
    jest.useFakeTimers({
      now: nowMs,
      doNotFake: [
        'nextTick',
        'queueMicrotask',
        'setImmediate',
        'clearImmediate',
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'hrtime',
        'performance',
      ],
    });
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('queries a bounded, deterministically ordered batch', async () => {
    const { scheduler, findMany } = createScheduler();

    await scheduler.handleOpenVideoVisitReminders();

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: { date: 'asc' }, take: 200 })
    );
  });

  it('sends the reminder once and keeps the lock held', async () => {
    const { scheduler, cacheService, eventService } = createScheduler();

    await scheduler.handleOpenVideoVisitReminders();

    expect(cacheService.acquireLock).toHaveBeenCalledWith(
      expectedLockKey(nowMs),
      expect.any(Number)
    );
    expect(eventService.emitEnterprise).toHaveBeenCalledTimes(1);
    expect(cacheService.releaseLock).not.toHaveBeenCalled();
  });

  it('releases the reminder lock when the emit throws so the next tick can retry', async () => {
    const { scheduler, cacheService, eventService } = createScheduler();
    eventService.emitEnterprise.mockRejectedValue(new Error('event bus down'));

    await expect(scheduler.handleOpenVideoVisitReminders()).resolves.toBeUndefined();

    expect(cacheService.releaseLock).toHaveBeenCalledWith(expectedLockKey(nowMs));
  });

  it('does not let a failing lock release mask the original failure or crash the cron', async () => {
    const { scheduler, cacheService, eventService } = createScheduler();
    eventService.emitEnterprise.mockRejectedValue(new Error('event bus down'));
    cacheService.releaseLock.mockRejectedValue(new Error('cache down'));

    await expect(scheduler.handleOpenVideoVisitReminders()).resolves.toBeUndefined();

    expect(cacheService.releaseLock).toHaveBeenCalledTimes(1);
  });

  it('does nothing when another instance already holds the lock', async () => {
    const { scheduler, cacheService, eventService } = createScheduler();
    cacheService.acquireLock.mockResolvedValue(false);

    await scheduler.handleOpenVideoVisitReminders();

    expect(eventService.emitEnterprise).not.toHaveBeenCalled();
    expect(cacheService.releaseLock).not.toHaveBeenCalled();
  });
});

describe('VideoAppointmentSchedulerService.handleExpiredPaymentWindows', () => {
  // 2026-12-10: a booking was expired 36 s before its retry payment landed. The sweep now asks
  // the gateway first, and also finds retry payments that carry no appointment link.
  const lapsedRow = {
    id: 'appt-1',
    clinicId: 'clinic-1',
    paymentExpiresAt: new Date(Date.now() - 10 * MINUTE),
  };

  function createSweep(resolution: string): {
    scheduler: VideoAppointmentSchedulerService;
    updateStatus: jest.Mock;
    paymentUpdateMany: jest.Mock;
    paymentCount: jest.Mock;
    resolveLapsed: jest.Mock;
    emitEnterprise: jest.Mock;
    acquireLock: jest.Mock;
    releaseLock: jest.Mock;
  } {
    const paymentUpdateMany = jest.fn().mockResolvedValue({ count: 1 });
    const paymentCount = jest.fn().mockResolvedValue(0);
    const databaseService = {
      executeHealthcareRead: jest.fn(
        async (operation: (client: unknown) => Promise<unknown>): Promise<unknown> =>
          operation({ appointment: { findMany: jest.fn().mockResolvedValue([lapsedRow]) } })
      ),
      executeHealthcareWrite: jest.fn(
        async (operation: (client: unknown) => Promise<unknown>): Promise<unknown> =>
          operation({ payment: { updateMany: paymentUpdateMany, count: paymentCount } })
      ),
    };
    const updateStatus = jest.fn().mockResolvedValue(undefined);
    // The first answer decides; the re-check after the expiry finds nothing paid by default.
    const resolveLapsed = jest.fn().mockResolvedValueOnce(resolution).mockResolvedValue('unpaid');
    const emitEnterprise = jest.fn().mockResolvedValue(undefined);
    const acquireLock = jest.fn().mockResolvedValue(true);
    const releaseLock = jest.fn().mockResolvedValue(true);
    const scheduler = new VideoAppointmentSchedulerService(
      databaseService as unknown as Deps[0],
      { log: jest.fn().mockResolvedValue(undefined) } as unknown as Deps[1],
      {} as unknown as Deps[2],
      {} as unknown as Deps[3],
      { updateStatus } as unknown as Deps[4],
      { acquireLock, releaseLock } as unknown as Deps[5],
      { emitEnterprise } as unknown as Deps[6],
      { resolveLapsedAppointmentPayment: resolveLapsed } as unknown as Deps[7]
    );
    return {
      scheduler,
      updateStatus,
      paymentUpdateMany,
      paymentCount,
      resolveLapsed,
      emitEnterprise,
      acquireLock,
      releaseLock,
    };
  }

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  it.each(['open', 'paid', 'retry'])(
    'leaves the booking alone when the gateway answer is %s',
    async resolution => {
      const { scheduler, updateStatus, paymentUpdateMany } = createSweep(resolution);

      await scheduler.handleExpiredPaymentWindows();

      expect(updateStatus).not.toHaveBeenCalled();
      expect(paymentUpdateMany).not.toHaveBeenCalled();
    }
  );

  it('expires an unpaid booking and its open attempts, including unlinked retry payments', async () => {
    const { scheduler, updateStatus, paymentUpdateMany } = createSweep('unpaid');

    await scheduler.handleExpiredPaymentWindows();

    const where = (paymentUpdateMany.mock.calls[0]?.[0] as { where: Record<string, unknown> })
      .where;
    expect(where).toMatchObject({ clinicId: 'clinic-1', status: 'PENDING' });
    expect(JSON.stringify(where['OR'])).toContain('invoice');
    expect(updateStatus).toHaveBeenCalledWith(
      'appt-1',
      expect.objectContaining({ status: 'EXPIRED' }),
      'system',
      'clinic-1',
      'SYSTEM'
    );
  });

  it('does not expire a booking that a payment completed meanwhile', async () => {
    const { scheduler, updateStatus, paymentCount } = createSweep('unpaid');
    paymentCount.mockResolvedValue(1);

    await scheduler.handleExpiredPaymentWindows();

    expect(updateStatus).not.toHaveBeenCalled();
  });

  it('re-confirms a booking paid while it was being expired, without announcing the expiry', async () => {
    const { scheduler, updateStatus, resolveLapsed, emitEnterprise } = createSweep('unpaid');
    resolveLapsed.mockReset();
    resolveLapsed.mockResolvedValueOnce('unpaid').mockResolvedValueOnce('paid');

    await scheduler.handleExpiredPaymentWindows();

    expect(updateStatus).toHaveBeenCalledTimes(1);
    expect(resolveLapsed).toHaveBeenCalledTimes(2);
    expect(emitEnterprise).not.toHaveBeenCalled();
  });

  it('expires a booking whose late payment was refused, with the refund reason', async () => {
    const { scheduler, updateStatus, paymentCount, resolveLapsed } = createSweep('late');
    // The refused payment is COMPLETED: it must not hold the booking back.
    paymentCount.mockResolvedValue(1);

    await scheduler.handleExpiredPaymentWindows();

    expect(updateStatus).toHaveBeenCalledWith(
      'appt-1',
      expect.objectContaining({
        status: 'EXPIRED',
        reason: expect.stringContaining('flagged for refund') as unknown as string,
      }),
      'system',
      'clinic-1',
      'SYSTEM'
    );
    // Settled already: no second gateway question after the expiry.
    expect(resolveLapsed).toHaveBeenCalledTimes(1);
  });

  it('announces the expiry when nothing was paid meanwhile', async () => {
    const { scheduler, emitEnterprise } = createSweep('unpaid');

    await scheduler.handleExpiredPaymentWindows();

    expect(emitEnterprise).toHaveBeenCalledWith(
      'appointment.expired',
      expect.objectContaining({ payload: { appointmentId: 'appt-1' } })
    );
  });

  it('skips a booking another run is still sweeping, and releases its own lock', async () => {
    const busy = createSweep('unpaid');
    busy.acquireLock.mockResolvedValue(false);

    await busy.scheduler.handleExpiredPaymentWindows();

    expect(busy.resolveLapsed).not.toHaveBeenCalled();
    expect(busy.updateStatus).not.toHaveBeenCalled();

    const free = createSweep('unpaid');
    await free.scheduler.handleExpiredPaymentWindows();

    const [lockKey, , token] = free.acquireLock.mock.calls[0] as [string, number, string];
    expect(lockKey).toBe('video:payment-window-sweep:appt-1');
    expect(free.releaseLock).toHaveBeenCalledWith(lockKey, token);
  });

  it('still sweeps a booking when the cache cannot be reached for its lock', async () => {
    // A cache outage must not stop every lapsed booking from expiring (their slots stay held).
    const { scheduler, acquireLock, releaseLock, resolveLapsed, updateStatus } =
      createSweep('unpaid');
    acquireLock.mockRejectedValue(new Error('cache down'));

    await scheduler.handleExpiredPaymentWindows();

    expect(resolveLapsed).toHaveBeenCalled();
    expect(updateStatus).toHaveBeenCalledWith(
      'appt-1',
      expect.objectContaining({ status: 'EXPIRED' }),
      'system',
      'clinic-1',
      'SYSTEM'
    );
    expect(releaseLock).not.toHaveBeenCalled();
  });

  it('a lock release that fails does not fail the swept booking', async () => {
    const { scheduler, releaseLock, updateStatus } = createSweep('unpaid');
    releaseLock.mockRejectedValue(new Error('cache down'));

    await expect(scheduler.handleExpiredPaymentWindows()).resolves.toBeUndefined();

    expect(updateStatus).toHaveBeenCalledTimes(1);
    expect(releaseLock).toHaveBeenCalledTimes(1);
  });

  it('holds the lock long enough for a slow run (gateway checks, re-check, writes)', async () => {
    const { scheduler, acquireLock } = createSweep('unpaid');

    await scheduler.handleExpiredPaymentWindows();

    const [, ttlSeconds] = acquireLock.mock.calls[0] as [string, number, string];
    expect(ttlSeconds).toBeGreaterThanOrEqual(300);
  });
});
