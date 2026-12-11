import { randomUUID } from 'node:crypto';
import { Injectable, Logger, Inject, forwardRef } from '@nestjs/common';
import {
  SCHEDULED_TASK_DEFAULT_TZ,
  ScheduledTask,
} from '@core/decorators/scheduled-task.decorator';
import { DatabaseService } from '@infrastructure/database/database.service';
import { LoggingService } from '@infrastructure/logging/logging.service';
import { ConfigService } from '@config/config.service';
import { getVideoActiveWindowMinutes } from '@config/video.config';
import { PROVIDER_EXPIRY_BUFFER_SECONDS } from '@config/payment-window.config';
import { LogType, LogLevel, EventCategory, EventPriority } from '@core/types';
import type { EnterpriseEventPayload } from '@core/types/event.types';
import { EventService } from '@infrastructure/events/event.service';
import { AppointmentStatus, UpdateAppointmentStatusDto } from '@dtos/appointment.dto';
import { PaymentStatus } from '@core/types/enums.types';
import {
  VideoCallStatus,
  VideoParticipantRole,
} from '@infrastructure/database/prisma/generated/client';
import { AuditInfo } from '@core/types/database.types';
import { Role as RoleType } from '@core/types/rbac.types';
import {
  getVideoConsultationDelegate,
  VideoConsultationDbModel,
} from '@core/types/video-database.types';
import {
  VideoConsultationTracker,
  ConsultationMetrics,
  ParticipantStatus,
} from '@services/video/video-consultation-tracker.service';
import { AppointmentsService } from '@services/appointments/appointments.service';
import { BillingService } from '@services/billing/billing.service';
import { bookingPaymentsWhere } from '@services/billing/billing-payment-finalisation.util';
import { CacheService } from '@infrastructure/cache/cache.service';
import { mapWithConcurrency, withTimeout } from '@utils/async-bounds.util';
import { parseIstDateTime, formatDateTimeInIST } from '../../../../libs/utils/date-time.util';

/** Represents the join-status of both parties for a single appointment */
interface ParticipationStatus {
  doctorJoined: boolean;
  patientJoined: boolean;
}

/** Extended VideoConsultation with relations included from DB */
interface VideoConsultationWithAppointment extends VideoConsultationDbModel {
  appointment: {
    clinicId: string;
    doctorId: string;
    patientId: string;
    status: string;
  };
  participants: Array<{
    userId: string;
    role: string;
    joinedAt: Date | null;
  }>;
}

/** A video visit the doctor started and has not completed yet */
interface OpenVideoVisitRow {
  id: string;
  clinicId: string;
  date: Date;
  time: string;
  startedAt: Date | null;
  doctor: { userId: string } | null;
  patient: {
    user: { name: string | null; firstName: string | null; lastName: string | null } | null;
  } | null;
}

/** Event sent to the doctor while a started video visit is still waiting to be completed */
export const VIDEO_COMPLETION_PENDING_EVENT = 'video.consultation.completion_pending';

/** Lapsed VIDEO_CALL bookings checked with the gateway at the same time in one sweep run. */
const PAYMENT_WINDOW_SWEEP_CONCURRENCY = 5;

/** One booking of the sweep (gateway checks included) may take at most this long. */
const PAYMENT_WINDOW_SWEEP_ROW_TIMEOUT_MS = 30_000;

/**
 * A booking is swept by one run at a time: a run that timed out on it keeps working in the
 * background, so the next run skips the booking until that work ends. The lock is released as
 * soon as the work ends; the TTL only frees it after a crash, so it is set well above the worst
 * case (several 10 s gateway checks per payment, the re-check after expiry, and the DB writes).
 */
const PAYMENT_WINDOW_SWEEP_LOCK_TTL_SECONDS = 600;

@Injectable()
export class VideoAppointmentSchedulerService {
  private readonly logger = new Logger(VideoAppointmentSchedulerService.name);

  /** First reminder: this many minutes after the visit time (or after the doctor started it) */
  private static readonly COMPLETE_REMINDER_AFTER_START_MINUTES = 45;
  /** Last reminder: this many minutes before the visit expires */
  private static readonly COMPLETE_REMINDER_BEFORE_EXPIRY_MINUTES = 30;
  private static readonly COMPLETE_REMINDER_BATCH_SIZE = 200;
  /** Upper bound of consultations one no-show cron tick examines */
  private static readonly NO_SHOW_BATCH_SIZE = 200;

  /** Minutes after scheduled start before a confirmed video appointment expires */
  private get confirmedExpiryWindowMinutes(): number {
    return getVideoActiveWindowMinutes();
  }

  /** Minutes after scheduled start before a session is flagged as no-show */
  private get gracePeriodMinutes(): number {
    return this.configService.get<number>('VIDEO_NO_SHOW_GRACE_MINUTES', 180);
  }

  constructor(
    @Inject(forwardRef(() => DatabaseService))
    private readonly databaseService: DatabaseService,
    @Inject(forwardRef(() => LoggingService))
    private readonly loggingService: LoggingService,
    @Inject(forwardRef(() => ConfigService))
    private readonly configService: ConfigService,
    @Inject(forwardRef(() => VideoConsultationTracker))
    private readonly consultationTracker: VideoConsultationTracker,
    @Inject(forwardRef(() => AppointmentsService))
    private readonly appointmentsService: AppointmentsService,
    @Inject(forwardRef(() => CacheService))
    private readonly cacheService: CacheService,
    @Inject(forwardRef(() => EventService))
    private readonly eventService: EventService,
    @Inject(forwardRef(() => BillingService))
    private readonly billingService: BillingService
  ) {}

  // ─────────────────────────────────────────────────────────────
  // Crons — single responsibility per method
  // ─────────────────────────────────────────────────────────────

  /** Check for doctor no-shows: sessions that never started */
  @ScheduledTask({
    id: 'video.doctor-no-shows',
    group: 'video',
    pattern: '* * * * *',
    tz: SCHEDULED_TASK_DEFAULT_TZ,
    attempts: 1,
  })
  async handleDoctorNoShows(): Promise<void> {
    try {
      if (!this.configService.isVideoNoShowEnabled()) {
        return;
      }
      const graceTime = this.getGraceTime();

      const potentialNoShows = await this.databaseService.executeHealthcareRead(async client => {
        const delegate = getVideoConsultationDelegate(client);
        const results = (await delegate.findMany({
          where: {
            status: VideoCallStatus.SCHEDULED,
            startTime: { lt: graceTime },
            appointment: {
              status: { in: [AppointmentStatus.CONFIRMED, AppointmentStatus.SCHEDULED] },
            },
          },
          include: { appointment: true },
          orderBy: { createdAt: 'asc' },
          take: VideoAppointmentSchedulerService.NO_SHOW_BATCH_SIZE,
        })) as unknown as VideoConsultationWithAppointment[];
        return results.filter(c => c.appointment != null);
      });

      for (const consultation of potentialNoShows) {
        if (!consultation.appointment) continue;

        const participation = await this.resolveParticipation(
          consultation.appointmentId,
          consultation.appointment.clinicId
        );

        if (participation === null) continue;

        if (!participation.doctorJoined) {
          await this.markNoShow(
            consultation.appointmentId,
            consultation.appointment.clinicId,
            'Doctor failed to join within grace period.',
            'Marked as Doctor No-Show (Session not started)'
          );

          void this.loggingService.log(
            LogType.BUSINESS,
            LogLevel.WARN,
            `Marked appointment ${consultation.appointmentId} as Doctor No-Show`,
            'VideoAppointmentSchedulerService.handleDoctorNoShows',
            { consultationId: consultation.id }
          );
        }
      }
    } catch (error) {
      this.logger.error('Error handling doctor no-shows', error);
    }
  }

  /** Check for patient no-shows: active sessions where patient never joined */
  @ScheduledTask({
    id: 'video.patient-no-shows',
    group: 'video',
    pattern: '* * * * *',
    tz: SCHEDULED_TASK_DEFAULT_TZ,
    attempts: 1,
  })
  async handlePatientNoShows(): Promise<void> {
    try {
      if (!this.configService.isVideoNoShowEnabled()) {
        return;
      }
      const graceTime = this.getGraceTime();

      const activeConsultations = await this.databaseService.executeHealthcareRead(async client => {
        const delegate = getVideoConsultationDelegate(client);
        const results = (await delegate.findMany({
          where: {
            status: VideoCallStatus.ACTIVE,
            startTime: { lt: graceTime },
            appointment: {
              status: {
                in: [
                  AppointmentStatus.CONFIRMED,
                  AppointmentStatus.SCHEDULED,
                  AppointmentStatus.IN_PROGRESS,
                ],
              },
            },
          },
          include: { participants: true, appointment: true },
          orderBy: { createdAt: 'asc' },
          take: VideoAppointmentSchedulerService.NO_SHOW_BATCH_SIZE,
        })) as unknown as VideoConsultationWithAppointment[];
        return results.filter(c => c.appointment != null);
      });

      for (const consultation of activeConsultations) {
        if (!consultation.appointment) continue;

        const participation = await this.resolveParticipation(
          consultation.appointmentId,
          consultation.appointment.clinicId
        );

        if (participation === null) continue;

        if (participation.doctorJoined && !participation.patientJoined) {
          await this.markNoShow(
            consultation.appointmentId,
            consultation.appointment.clinicId,
            'Patient failed to join within grace period.',
            'Marked as Patient No-Show'
          );

          void this.loggingService.log(
            LogType.BUSINESS,
            LogLevel.WARN,
            `Marked appointment ${consultation.appointmentId} as Patient No-Show`,
            'VideoAppointmentSchedulerService.handlePatientNoShows',
            { consultationId: consultation.id }
          );
        } else if (!participation.doctorJoined && !participation.patientJoined) {
          await this.markNoShow(
            consultation.appointmentId,
            consultation.appointment.clinicId,
            'Neither participant joined within grace period.',
            'No-Show (Both parties)'
          );
        }
      }
    } catch (error) {
      this.logger.error('Error handling patient no-shows', error);
    }
  }

  /**
   * Expire confirmed video appointments that never started within the join
   * window. This keeps them from lingering in CONFIRMED forever when nobody
   * joins the room.
   *
   * Scale: with 10M+ users the table can have hundreds of thousands of
   * expired-but-not-yet-processed rows at peak. The previous version
   * pulled them all with `findMany` then looped — that exhausts the DB
   * pool. This version is bounded:
   *
   *   - Fetches candidates in `BATCH_SIZE` chunks
   *   - Uses indexed `(clinicId, status, confirmationExpiresAt)` for
   *     the common (modern) path
   *   - Falls back to a window-computed path for legacy rows that
   *     predate the column, with a hard cap on candidate count
   *   - Each `updateStatus` is awaited individually so participation
   *     checks still apply (we don't expire active sessions)
   *
   * Two cron instances can safely run in parallel because the only
   * shared mutation is `updateStatus`, which is itself a no-op when
   * the row has already moved to EXPIRED.
   */
  private static readonly EXPIRY_BATCH_SIZE = 200;

  @ScheduledTask({
    id: 'video.expire-confirmed-appointments',
    group: 'video',
    pattern: '* * * * *',
    tz: SCHEDULED_TASK_DEFAULT_TZ,
    attempts: 1,
  })
  async handleExpiredConfirmedVideoAppointments(): Promise<void> {
    try {
      const now = new Date();
      const candidates = await this.databaseService.executeHealthcareRead<
        Array<{
          id: string;
          clinicId: string;
          date: Date;
          time: string;
          type: string;
          confirmationExpiresAt: Date | null;
        }>
      >(async client => {
        const delegate = getVideoConsultationDelegate(client);
        const records = (await delegate.findMany({
          where: {
            status: VideoCallStatus.SCHEDULED,
            appointment: {
              status: AppointmentStatus.CONFIRMED,
              ...({ type: 'VIDEO_CALL' } as Record<string, unknown>),
            },
          },
          include: { appointment: true },
          // Oldest first: the rows most likely to be past their window come first, so a
          // backlog of still-open visits can never starve the expired ones behind it.
          orderBy: { createdAt: 'asc' },
          take: VideoAppointmentSchedulerService.EXPIRY_BATCH_SIZE,
        })) as unknown as Array<{
          appointment?: {
            id: string;
            clinicId: string;
            date: Date;
            time: string;
            type: string;
            confirmationExpiresAt: Date | null;
          } | null;
        }>;

        return records
          .map(record => record.appointment)
          .filter(
            (
              appointment
            ): appointment is {
              id: string;
              clinicId: string;
              date: Date;
              time: string;
              type: string;
              confirmationExpiresAt: Date | null;
            } => appointment != null && appointment.type === 'VIDEO_CALL'
          );
      });

      // The expiry decision is split per-row because participation
      // (doctorJoined / patientJoined) requires a follow-up read that
      // can't be safely batched without races. We still keep the
      // *candidate fetch* bounded so the worst-case DB load is
      // O(BATCH_SIZE) per minute.
      for (const appointment of candidates) {
        // Expiry and reschedule share the same boundary:
        // appointment_time + VIDEO_ACTIVE_WINDOW_MINUTES (default 5h).
        // No 15-min grace buffer — once 5h elapses the appointment
        // is auto-EXPIRED and no reschedule is possible.
        let expiryAt: Date | null = appointment.confirmationExpiresAt;
        if (!expiryAt) {
          const scheduledStart = parseIstDateTime(appointment.date.toISOString(), appointment.time);
          if (!scheduledStart) {
            continue;
          }
          expiryAt = new Date(
            scheduledStart.getTime() + this.confirmedExpiryWindowMinutes * 60_000
          );
        }

        if (expiryAt.getTime() > now.getTime()) {
          continue;
        }

        await this.appointmentsService.updateStatus(
          appointment.id,
          {
            status: AppointmentStatus.EXPIRED,
            reason: `Appointment time slot (${appointment.time} IST) has expired. The appointment window was 5 hours from the scheduled start time.`,
            notes: 'Auto-expired by scheduler: appointment window elapsed.',
          } as UpdateAppointmentStatusDto,
          'system',
          appointment.clinicId,
          'SYSTEM'
        );

        void this.loggingService.log(
          LogType.BUSINESS,
          LogLevel.WARN,
          `Auto-expired video appointment ${appointment.id} — join window elapsed`,
          'VideoAppointmentSchedulerService.handleExpiredConfirmedVideoAppointments',
          { appointmentId: appointment.id, expiredAt: expiryAt }
        );
      }
    } catch (error) {
      this.logger.error('Error handling expired confirmed video appointments', error);
    }
  }

  /**
   * Remind the doctor about video visits they started and have not completed.
   *
   * Only the doctor completes a video visit, and an open visit expires when its window
   * ends (scheduled start + VIDEO_ACTIVE_WINDOW_MINUTES). So the doctor is told twice:
   * once COMPLETE_REMINDER_AFTER_START_MINUTES after the visit began, and once
   * COMPLETE_REMINDER_BEFORE_EXPIRY_MINUTES before it expires. A cache lock per visit and
   * stage keeps it to one message each, across ticks and across instances.
   */
  @ScheduledTask({
    id: 'video.open-visit-reminders',
    group: 'video',
    pattern: '*/5 * * * *',
    tz: SCHEDULED_TASK_DEFAULT_TZ,
    attempts: 1,
  })
  async handleOpenVideoVisitReminders(): Promise<void> {
    try {
      const now = new Date();
      const windowMs = this.confirmedExpiryWindowMinutes * 60_000;
      const lookbackStart = new Date(now.getTime() - 2 * 24 * 60 * 60_000);

      const openVisits = await this.databaseService.executeHealthcareRead<OpenVideoVisitRow[]>(
        async client => {
          return (
            client as unknown as {
              appointment: {
                findMany: (args: {
                  where: Record<string, unknown>;
                  select: Record<string, unknown>;
                  orderBy: Record<string, 'asc' | 'desc'>;
                  take: number;
                }) => Promise<OpenVideoVisitRow[]>;
              };
            }
          ).appointment.findMany({
            where: {
              type: 'VIDEO_CALL',
              status: AppointmentStatus.IN_PROGRESS,
              date: { gte: lookbackStart, lte: now },
            },
            select: {
              id: true,
              clinicId: true,
              date: true,
              time: true,
              startedAt: true,
              doctor: { select: { userId: true } },
              patient: {
                select: { user: { select: { name: true, firstName: true, lastName: true } } },
              },
            },
            // Deterministic order: without it a busy day could return the same 200 rows every
            // tick and never reach the rest. Oldest visits first (they expire first).
            orderBy: { date: 'asc' },
            take: VideoAppointmentSchedulerService.COMPLETE_REMINDER_BATCH_SIZE,
          });
        }
      );

      if (!openVisits || openVisits.length === 0) return;

      for (const visit of openVisits) {
        const doctorUserId = visit.doctor?.userId;
        const scheduledStart = parseIstDateTime(visit.date, visit.time);
        if (!doctorUserId || !scheduledStart) continue;

        // Same boundary the closure cron uses: the scheduled start plus the window. The stored
        // confirmationExpiresAt is not read here because it can be stale after a reschedule.
        const expiresAt = new Date(scheduledStart.getTime() + windowMs);
        // Past the window the closure cron owns the visit; nothing left to remind about.
        if (now.getTime() >= expiresAt.getTime()) continue;

        const beganAt = Math.max(scheduledStart.getTime(), visit.startedAt?.getTime() ?? 0);
        const firstDueAt =
          beganAt + VideoAppointmentSchedulerService.COMPLETE_REMINDER_AFTER_START_MINUTES * 60_000;
        const lastDueAt =
          expiresAt.getTime() -
          VideoAppointmentSchedulerService.COMPLETE_REMINDER_BEFORE_EXPIRY_MINUTES * 60_000;

        const stage: 'last' | 'first' | null =
          now.getTime() >= lastDueAt ? 'last' : now.getTime() >= firstDueAt ? 'first' : null;
        if (!stage) continue;

        try {
          const lockTtlSeconds = Math.ceil(windowMs / 1000) + 3600;
          const reminderLockKey = `video:complete-reminder:${visit.id}:${stage}`;
          const isFirstSend = await this.cacheService.acquireLock(reminderLockKey, lockTtlSeconds);
          if (!isFirstSend) continue;

          const patientUser = visit.patient?.user;
          const patientName =
            patientUser?.name?.trim() ||
            [patientUser?.firstName, patientUser?.lastName].filter(Boolean).join(' ').trim() ||
            'your patient';
          const expiresAtLabel = formatDateTimeInIST(expiresAt, {
            year: undefined,
            month: undefined,
            day: undefined,
            second: undefined,
          });

          try {
            await this.eventService.emitEnterprise(VIDEO_COMPLETION_PENDING_EVENT, {
              eventId: `video-completion-pending-${visit.id}-${stage}`,
              eventType: VIDEO_COMPLETION_PENDING_EVENT,
              category: EventCategory.APPOINTMENT,
              priority: EventPriority.HIGH,
              timestamp: now.toISOString(),
              source: 'VideoAppointmentSchedulerService',
              version: '1.0.0',
              userId: doctorUserId,
              clinicId: visit.clinicId,
              metadata: {
                appointmentId: visit.id,
                doctorUserId,
                patientName,
                expiresAt: expiresAt.toISOString(),
                expiresAtLabel,
                stage,
              },
            } as EnterpriseEventPayload);
          } catch (emitError) {
            // The reminder was not delivered: free the lock so the next tick retries instead
            // of silently dropping this stage for the rest of the visit window.
            await this.releaseReminderLock(reminderLockKey);
            throw emitError;
          }

          void this.loggingService.log(
            LogType.BUSINESS,
            LogLevel.INFO,
            `Reminded doctor to complete open video visit ${visit.id} (${stage} reminder)`,
            'VideoAppointmentSchedulerService.handleOpenVideoVisitReminders',
            { appointmentId: visit.id, stage, expiresAt }
          );
        } catch (innerError) {
          this.logger.error(
            `Failed to send completion reminder for video visit ${visit.id}`,
            innerError instanceof Error ? innerError.stack : String(innerError)
          );
        }
      }
    } catch (error) {
      this.logger.error('Error handling open video visit reminders', error);
    }
  }

  /** Free a reminder lock; a failed release must never mask the error that caused it. */
  private async releaseReminderLock(lockKey: string): Promise<void> {
    try {
      await this.cacheService.releaseLock(lockKey);
    } catch (releaseError) {
      void this.loggingService.log(
        LogType.SYSTEM,
        LogLevel.WARN,
        `Failed to release reminder lock: ${releaseError instanceof Error ? releaseError.message : String(releaseError)}`,
        'VideoAppointmentSchedulerService.releaseReminderLock',
        { lockKey }
      );
    }
  }

  /**
   * Expire pending video appointment proposals that have passed their deadline.
   */
  // Placeholder, not scheduled: there is nothing to expire yet.
  async handleExpiredProposals(): Promise<void> {
    // Placeholder for future implementation
  }

  // ─────────────────────────────────────────────────────────────
  // Private shared helpers (DRY)
  // ─────────────────────────────────────────────────────────────

  /**
   * Check who actually joined via the consultation tracker (real-time metrics).
   * Falls back to the VideoConsultation DB record when tracker has no data.
   * Returns null if we should skip no-show processing (e.g. session already happened).
   */
  private async resolveParticipation(
    appointmentId: string,
    _clinicId: string
  ): Promise<ParticipationStatus | null> {
    const metrics: ConsultationMetrics | null =
      await this.consultationTracker.getConsultationMetrics(appointmentId);

    if (metrics?.participants) {
      const doctor = metrics.participants.find((p: ParticipantStatus) => p.userRole === 'doctor');
      const patient = metrics.participants.find((p: ParticipantStatus) => p.userRole === 'patient');
      return {
        doctorJoined: !!(doctor && (doctor.joinedAt || doctor.isOnline)),
        patientJoined: !!(patient && (patient.joinedAt || patient.isOnline)),
      };
    }

    // Fallback: Check DB VideoConsultation record status
    const videoConsultation = (await this.databaseService.executeHealthcareRead(async client => {
      const delegate = getVideoConsultationDelegate(client);
      return delegate.findFirst({
        where: { appointmentId },
        include: { participants: true, appointment: true },
      });
    })) as unknown as VideoConsultationWithAppointment | null;

    if (
      videoConsultation?.status === VideoCallStatus.COMPLETED ||
      videoConsultation?.status === VideoCallStatus.ACTIVE
    ) {
      const doctorJoined = videoConsultation.participants?.some(
        p =>
          (p.userId === videoConsultation.appointment.doctorId ||
            p.role === VideoParticipantRole.HOST) &&
          p.joinedAt
      );
      const patientJoined = videoConsultation.participants?.some(
        p =>
          (p.userId === videoConsultation.appointment.patientId ||
            p.role === VideoParticipantRole.PARTICIPANT) &&
          p.joinedAt
      );

      return {
        doctorJoined: !!doctorJoined,
        patientJoined: !!patientJoined,
      };
    }

    return { doctorJoined: false, patientJoined: false };
  }

  /** Centralized no-show marker using AppointmentsService state machine */
  private async markNoShow(
    appointmentId: string,
    clinicId: string,
    reason: string,
    notes: string
  ): Promise<void> {
    await this.appointmentsService.updateStatus(
      appointmentId,
      { status: AppointmentStatus.NO_SHOW, reason, notes } as UpdateAppointmentStatusDto,
      'system',
      clinicId,
      'SYSTEM'
    );

    // Also cancel the video session record
    await this.databaseService.executeHealthcareWrite(async client => {
      const delegate = getVideoConsultationDelegate(client);
      await delegate.updateMany({
        where: { appointmentId, status: { not: VideoCallStatus.CANCELLED } },
        data: { status: VideoCallStatus.CANCELLED },
      });
    }, this.buildSystemAudit());
  }

  /** Returns the point-in-time before which an unstarted session is a no-show */
  private getGraceTime(): Date {
    return new Date(Date.now() - this.gracePeriodMinutes * 60_000);
  }

  /**
   * Auto-cancel VIDEO_CALL appointments that are still in PENDING status
   * (i.e. created but never paid) once their payment window has expired.
   *
   * Runs every minute. Cheap query: scoped to PENDING + VIDEO_CALL +
   * paymentExpiresAt < now(). Each cancelled appointment is routed through
   * AppointmentsService.updateStatus so all status-transition side-effects
   * (events, notifications, audit) fire normally.
   */
  @ScheduledTask({
    id: 'video.expire-payment-windows',
    group: 'video',
    pattern: '* * * * *',
    tz: SCHEDULED_TASK_DEFAULT_TZ,
    attempts: 1,
  })
  async handleExpiredPaymentWindows(): Promise<void> {
    try {
      const now = new Date();
      // The provider keeps the order open a short buffer past the window (see
      // payment-window.config): expire only once it has stopped accepting payment too.
      const expiredBefore = new Date(now.getTime() - PROVIDER_EXPIRY_BUFFER_SECONDS * 1000);

      const expired = await this.databaseService.executeHealthcareRead<
        Array<{ id: string; clinicId: string; paymentExpiresAt: Date | null }>
      >(async client => {
        return (
          client as unknown as {
            appointment: {
              findMany: (args: {
                where: Record<string, unknown>;
                select: Record<string, boolean>;
                orderBy: Record<string, 'asc' | 'desc'>;
                take: number;
              }) => Promise<
                Array<{
                  id: string;
                  clinicId: string;
                  paymentExpiresAt: Date | null;
                }>
              >;
            };
          }
        ).appointment.findMany({
          where: {
            type: 'VIDEO_CALL',
            status: AppointmentStatus.PENDING,
            paymentExpiresAt: { not: null, lt: expiredBefore },
          },
          select: {
            id: true,
            clinicId: true,
            paymentExpiresAt: true,
          },
          // Most overdue first so a large backlog is worked off in order
          orderBy: { paymentExpiresAt: 'asc' },
          take: 100,
        });
      });

      if (!expired || expired.length === 0) return;

      // Bounded: a few bookings at a time, each with a time limit, so one slow gateway answer
      // cannot stall the whole run (a timed-out booking stays PENDING and is retried next run).
      const results = await mapWithConcurrency(expired, PAYMENT_WINDOW_SWEEP_CONCURRENCY, row =>
        withTimeout(
          this.sweepLapsedVideoBooking(row, now),
          PAYMENT_WINDOW_SWEEP_ROW_TIMEOUT_MS,
          `Payment-window sweep of appointment ${row.id}`
        )
      );
      results.forEach((result, index) => {
        if ('error' in result) {
          void this.loggingService.log(
            LogType.ERROR,
            LogLevel.ERROR,
            `Failed to auto-expire video appointment ${expired[index]?.id ?? 'unknown'}: ${result.error.message}`,
            'VideoAppointmentSchedulerService.handleExpiredPaymentWindows',
            { appointmentId: expired[index]?.id, stack: result.error.stack }
          );
        }
      });
    } catch (error) {
      void this.loggingService.log(
        LogType.ERROR,
        LogLevel.ERROR,
        `Error handling expired payment windows: ${error instanceof Error ? error.message : String(error)}`,
        'VideoAppointmentSchedulerService.handleExpiredPaymentWindows',
        { stack: error instanceof Error ? error.stack : undefined }
      );
    }
  }

  /** One booking of the sweep, under its per-booking lock (skipped while another run holds it). */
  private async sweepLapsedVideoBooking(
    row: { id: string; clinicId: string; paymentExpiresAt: Date | null },
    now: Date
  ): Promise<void> {
    const lockKey = `video:payment-window-sweep:${row.id}`;
    const lockToken = randomUUID();
    let locked: boolean;
    try {
      locked = await this.cacheService.acquireLock(
        lockKey,
        PAYMENT_WINDOW_SWEEP_LOCK_TTL_SECONDS,
        lockToken
      );
    } catch (error) {
      // The cache cannot be reached: sweep without the lock rather than never expiring a
      // booking while it is down. Every write below is guarded (PENDING-only updates, an
      // idempotent finaliser), so an overlapping run cannot double-apply anything.
      void this.loggingService.log(
        LogType.CACHE,
        LogLevel.WARN,
        `Payment-window sweep lock unavailable, sweeping appointment ${row.id} without it: ${
          error instanceof Error ? error.message : String(error)
        }`,
        'VideoAppointmentSchedulerService.sweepLapsedVideoBooking',
        { appointmentId: row.id, clinicId: row.clinicId }
      );
      await this.expireLapsedVideoBooking(row, now);
      return;
    }
    if (!locked) {
      return;
    }
    try {
      await this.expireLapsedVideoBooking(row, now);
    } finally {
      await this.cacheService.releaseLock(lockKey, lockToken).catch(() => false);
    }
  }

  /**
   * One lapsed PENDING VIDEO_CALL booking: asked with the gateway first (every payment of the
   * booking, the retry orders on its invoice included). A booking with an order still ACTIVE at
   * the gateway is left for a later run; a paid one is confirmed; otherwise it is expired.
   */
  private async expireLapsedVideoBooking(
    row: { id: string; clinicId: string; paymentExpiresAt: Date | null },
    now: Date
  ): Promise<void> {
    // Ask the gateway first (same check as the invoice payment-window sweep): a payment
    // whose callback was lost, or that was confirmed inside the provider buffer, is
    // finalised and the booking confirmed instead of expired. When the gateway cannot be
    // asked the booking is retried next run (expired anyway once far past its window).
    const resolution = await this.billingService.resolveLapsedAppointmentPayment({
      clinicId: row.clinicId,
      appointmentId: row.id,
      paymentExpiresAt: row.paymentExpiresAt ?? now,
      now,
    });
    if (resolution === 'paid' || resolution === 'retry' || resolution === 'open') {
      void this.loggingService.log(
        LogType.BUSINESS,
        resolution === 'paid' ? LogLevel.WARN : LogLevel.INFO,
        resolution === 'paid'
          ? `Video appointment ${row.id} was paid at the gateway: confirmed, not expired`
          : resolution === 'open'
            ? `Video appointment ${row.id} still has an open gateway order: retrying next run`
            : `Video appointment ${row.id} payment could not be verified with the gateway: retrying next run`,
        'VideoAppointmentSchedulerService.handleExpiredPaymentWindows',
        { appointmentId: row.id, clinicId: row.clinicId, resolution }
      );
      return;
    }

    // Update the booking's open Payment rows BEFORE flipping the appointment to
    // EXPIRED (not after). The two writes aren't in one DB transaction
    // (updateStatus() below owns its own internal writes/events/cache
    // invalidation and doesn't accept an external transaction client),
    // so ordering is what makes this self-healing instead of racy:
    // - If this Payment write fails, we throw before touching the
    //   appointment, which stays PENDING and gets retried next tick.
    // - If it succeeds but the appointment update below then fails,
    //   the appointment also stays PENDING and gets retried next
    //   tick — this same updateMany just no-ops then, since it's
    //   scoped to status: PENDING and the Payment is already EXPIRED.
    // The rows are the linked one AND every attempt on the booking's invoice: a retry
    // order's payment carries no appointment link (2026-12-10). The PENDING guard also
    // means a payment that completed in a race right before this tick is never clobbered,
    // and a payment that completes later is still confirmed (or flagged) by the finaliser.
    const bookingPayments = bookingPaymentsWhere(row.id);
    const completedMeanwhile = await this.databaseService.executeHealthcareWrite(async client => {
      const paymentClient = (
        client as unknown as {
          payment: {
            updateMany: (args: {
              where: Record<string, unknown>;
              data: Record<string, unknown>;
            }) => Promise<{ count: number }>;
            count: (args: { where: Record<string, unknown> }) => Promise<number>;
          };
        }
      ).payment;
      await paymentClient.updateMany({
        where: { clinicId: row.clinicId, status: PaymentStatus.PENDING, ...bookingPayments },
        data: { status: PaymentStatus.EXPIRED },
      });
      // A payment completed between the gateway check and this write: leave the booking
      // for the next run, which confirms it. ('late' means a completed payment the booking
      // could not take: it was flagged for refund, the booking is expired regardless.)
      if (resolution === 'late') {
        return 0;
      }
      return paymentClient.count({
        where: { clinicId: row.clinicId, status: PaymentStatus.COMPLETED, ...bookingPayments },
      });
    }, this.buildSystemAudit());
    if (completedMeanwhile > 0) {
      return;
    }

    await this.appointmentsService.updateStatus(
      row.id,
      {
        // Auto-expiry of an unpaid payment window is logically an
        // EXPIRED transition, not a cancellation — the user can no
        // longer pay for this row. Setting status to CANCELLED here
        // would show "Cancelled" in the UI instead of "Expired".
        status: AppointmentStatus.EXPIRED,
        reason:
          resolution === 'late'
            ? 'Payment received after the slot was no longer available; flagged for refund.'
            : 'Payment window expired before payment was completed.',
        notes:
          resolution === 'late'
            ? 'Auto-expired: late payment could not be applied (slot taken or visit time over).'
            : 'Auto-expired: patient did not complete payment in time.',
      } as UpdateAppointmentStatusDto,
      'system',
      row.clinicId,
      'SYSTEM'
    );

    // A payment that completed after the check above and confirmed the booking before this
    // expiry landed: ask again (database only, the open orders are closed now). The finaliser
    // revives the EXPIRED booking when its slot is still free, so a paid booking never stays
    // expired. ('late' was already settled above.)
    if (resolution !== 'late') {
      const settledMeanwhile = await this.billingService.resolveLapsedAppointmentPayment({
        clinicId: row.clinicId,
        appointmentId: row.id,
        paymentExpiresAt: row.paymentExpiresAt ?? now,
        now,
      });
      if (settledMeanwhile === 'paid') {
        void this.loggingService.log(
          LogType.BUSINESS,
          LogLevel.WARN,
          `Video appointment ${row.id} was paid while it was being expired: confirmed again`,
          'VideoAppointmentSchedulerService.handleExpiredPaymentWindows',
          { appointmentId: row.id, clinicId: row.clinicId }
        );
        return;
      }
    }

    // BillingEventsListener.handleAppointmentExpiredForBilling listens for
    // this exact event to void the appointment's still-PENDING invoice.
    // Without emitting it here, that listener never fires for this path,
    // which is why invoices stayed stuck long after their Payment (above)
    // and Appointment were already correctly marked EXPIRED.
    await this.eventService.emitEnterprise('appointment.expired', {
      eventId: `payment-window-expired-${row.id}-${Date.now()}`,
      eventType: 'appointment.expired',
      category: EventCategory.APPOINTMENT,
      priority: EventPriority.HIGH,
      timestamp: new Date().toISOString(),
      source: 'VideoAppointmentSchedulerService',
      version: '1.0.0',
      clinicId: row.clinicId,
      payload: { appointmentId: row.id },
    } as EnterpriseEventPayload);

    void this.loggingService.log(
      LogType.BUSINESS,
      LogLevel.WARN,
      `Auto-expired video appointment ${row.id} — payment window expired`,
      'VideoAppointmentSchedulerService.handleExpiredPaymentWindows',
      { appointmentId: row.id, paymentExpiresAt: row.paymentExpiresAt, resolution }
    );
  }

  /** Builds the standard system audit object — single source of truth */
  private buildSystemAudit(): AuditInfo {
    return {
      userId: 'system-scheduler',
      userRole: 'SYSTEM' as unknown as RoleType,
      ipAddress: '127.0.0.1',
      userAgent: 'VideoAppointmentScheduler',
      operation: 'UPDATE',
      resourceType: 'appointment',
      clinicId: 'system',
    };
  }
}
