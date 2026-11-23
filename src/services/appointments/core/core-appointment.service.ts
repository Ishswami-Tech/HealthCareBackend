import {
  Injectable,
  Inject,
  forwardRef,
  HttpException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { ConfigService } from '@config/config.service';

// Infrastructure Services
// Using unified DatabaseService for all database operations
import { LoggingService } from '@infrastructure/logging';
import { EventService } from '@infrastructure/events/event.service';
import { LogType, LogLevel } from '@core/types';
import { CacheService } from '@infrastructure/cache/cache.service';
import { QueueService } from '@infrastructure/queue';
import { JobType } from '@core/types/queue.types';
import { DatabaseService } from '@infrastructure/database';
import { HealthcareErrorsService } from '@core/errors';

// Core Services
import { ConflictResolutionService } from './conflict-resolution.service';
import { AppointmentWorkflowEngine } from './appointment-workflow-engine.service';
import { BusinessRulesEngine } from './business-rules-engine.service';
import {
  assertUpdateFieldsAllowed,
  buildAppointmentUpdateData,
  getGenericStatusChangeRefusal,
} from './appointment-state-contract';
import {
  appointmentSlotKind,
  doctorDayLockKey,
  findConflictingSlotKind,
  isSlotTaken,
  loadDoctorDayAppointments,
  readDoctorDayAppointments,
  SLOT_FREEING_STATUSES,
  slotConflictMessage,
} from './appointment-slot-conflict.util';
import {
  resolveClinicVisitDurations,
  resolveVisitDurationMinutes,
  visitMinutesForType,
} from '@utils/visit-duration.util';
import {
  consultationDisabledMessage,
  isConsultationKindEnabled,
  resolveConsultationControls,
} from '@utils/opd-controls.util';
import {
  intersectSessionLayers,
  LEGACY_DEFAULT_WORKING_HOURS,
} from '@services/appointments/core/session-layers.util';
import { type DayBookability, resolveDayBookability } from '@utils/clinic-working-days.util';

// DTOs and Types
import {
  CreateAppointmentDto,
  UpdateAppointmentDto,
  AppointmentFilterDto,
  AppointmentStatus,
  AppointmentPriority,
} from '@dtos/appointment.dto';
import {
  isVideoCallAppointmentType,
  isInPersonAppointmentType,
  isHomeVisitAppointmentType,
} from '@core/types/appointment-guards.types';
import { resolveClinicUUID } from '@utils/clinic.utils';
import { getVideoPaymentWindowMinutes, getVideoActiveWindowMinutes } from '@config/video.config';
// PaymentStatus, PaymentMethod, Language removed - not used in this service
import type {
  AppointmentContext,
  AppointmentResult,
  AppointmentMetricsData,
} from '@core/types/appointment.types';
import {
  formatDateKeyInIST,
  IST_TIMEZONE,
  parseIstDateTime,
  nowIso,
} from '../../../libs/utils/date-time.util';
import { startOfIstDay, endOfIstDay } from '@utils/clock.util';
import { readClosureForDay, type ClosureDecision } from './clinic-closure.util';
import { readDayOverrideForDay } from './day-availability.util';
import { queuePriorityWeight } from '@infrastructure/queue/src/services/live-queue-rebuild.util';
import {
  SAFE_APPOINTMENT_PEOPLE_INCLUDE,
  toSafeAppointmentUsers,
} from './appointment-response-redaction.util';

// CoreAppointmentMetrics is an alias for AppointmentMetricsData
export type CoreAppointmentMetrics = AppointmentMetricsData;

// Use centralized types from database service
import type {
  AppointmentBase as Appointment,
  PatientBase as Patient,
  Doctor,
  Clinic,
} from '@core/types/database.types';
import { getVideoConsultationDelegate } from '@core/types/video-database.types';
import type {
  PrismaTransactionClientWithDelegates,
  PrismaDelegateArgs,
} from '@core/types/prisma.types';

export type AppointmentData = Appointment;

/** Rows the paged appointment list counts at most (100 pages of 100); see `totalCapped`. */
export const APPOINTMENT_LIST_COUNT_CAP = 10_000;

/** Tag set of one clinic's cached appointment metrics (an entity tag: not clinic-expanded). */
function appointmentMetricsTag(clinicId: string): string {
  return `appointment_metrics:${clinicId}`;
}

/** The appointment columns the generic update decides on. */
interface AppointmentUpdateRow {
  id: string;
  clinicId: string;
  patientId: string;
  doctorId: string;
  type: string;
  status: string;
  metadata?: unknown;
  date?: Date | string | null;
  time?: string | null;
}
export type PatientData = Patient;
export type DoctorData = Doctor;
export type ClinicData = Clinic;

// Removed duplicate interfaces - using centralized types from database service

/**
 * Core Appointment Service
 *
 * Handles base appointment operations with enterprise-grade features:
 * - CRUD operations with validation
 * - Conflict resolution and intelligent scheduling
 * - Business rules enforcement
 * - Workflow management
 * - Performance optimization
 * - Audit logging
 */
@Injectable()
export class CoreAppointmentService {
  private readonly CACHE_TTL = 300; // 5 minutes
  private readonly METRICS_CACHE_TTL = 600; // 10 minutes

  constructor(
    @Inject(forwardRef(() => DatabaseService))
    private readonly databaseService: DatabaseService,
    @Inject(forwardRef(() => LoggingService)) private readonly loggingService: LoggingService,
    @Inject(forwardRef(() => CacheService)) private readonly cacheService: CacheService,
    @Inject(forwardRef(() => QueueService))
    private readonly queueService: QueueService,
    @Inject(forwardRef(() => EventService))
    private readonly eventService: EventService,
    @Inject(forwardRef(() => ConfigService)) private readonly configService: ConfigService,
    @Inject(forwardRef(() => HealthcareErrorsService))
    private readonly errors: HealthcareErrorsService,
    @Inject(forwardRef(() => ConflictResolutionService))
    private readonly conflictResolutionService: ConflictResolutionService,
    @Inject(forwardRef(() => AppointmentWorkflowEngine))
    private readonly workflowEngine: AppointmentWorkflowEngine,
    @Inject(forwardRef(() => BusinessRulesEngine))
    private readonly businessRules: BusinessRulesEngine
  ) {}

  /**
   * Create a new appointment with comprehensive validation
   */
  async createAppointment(
    createDto: CreateAppointmentDto,
    context: AppointmentContext
  ): Promise<AppointmentResult> {
    const startTime = Date.now();

    try {
      void this.loggingService.log(
        LogType.BUSINESS,
        LogLevel.INFO,
        `Creating appointment for patient ${createDto.patientId} with doctor ${createDto.doctorId}`,
        'CoreAppointmentService.createAppointment'
      );

      // 0. Validate clinic context integrity
      if (createDto.clinicId && createDto.clinicId !== context.clinicId) {
        let resolvedRequestClinicId: string | null = null;
        try {
          resolvedRequestClinicId = await resolveClinicUUID(
            this.databaseService,
            createDto.clinicId
          );
        } catch (_error) {
          resolvedRequestClinicId = null;
        }

        if (resolvedRequestClinicId !== context.clinicId) {
          return {
            success: false,
            error: 'VALIDATION_ERROR',
            message: 'Clinic ID mismatch: Request body does not match context',
            metadata: { processingTime: Date.now() - startTime },
          };
        }
      }

      // 1. Validate appointment type requirements using strict type guards
      if (isVideoCallAppointmentType(createDto.type)) {
        // VIDEO_CALL appointments don't require locationId (can be null/optional)
        // Video room will be auto-created after appointment creation
      } else if (isInPersonAppointmentType(createDto.type)) {
        // IN_PERSON appointments require locationId
        if (!(createDto as { locationId?: string }).locationId) {
          return {
            success: false,
            error: 'VALIDATION_ERROR',
            message: 'Location ID is required for in-person appointments',
            metadata: {
              processingTime: Date.now() - startTime,
            },
          };
        }
      } else if (isHomeVisitAppointmentType(createDto.type)) {
        // HOME_VISIT appointments may not require locationId (patient's address)
        // But should have address information
      }

      // 1a. Validate appointment date is not in the past and is a clinic working day
      const appointmentDateIso = (createDto as unknown as Record<string, unknown>)[
        'appointmentDate'
      ] as string | undefined;
      if (appointmentDateIso) {
        const utcDate = new Date(appointmentDateIso);
        if (!Number.isNaN(utcDate.getTime())) {
          // Use Intl to correctly convert the UTC date to IST date components
          const istFormatted = new Intl.DateTimeFormat('en-CA', {
            timeZone: IST_TIMEZONE,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
          }).format(utcDate);

          const [aptYearStr, aptMonthStr, aptDayStr] = istFormatted.split('-');
          const aptYear = Number(aptYearStr);
          const aptMonth = Number(aptMonthStr);
          const aptDay = Number(aptDayStr);

          // Get today's date in IST using the same Intl approach
          const todayFormatted = new Intl.DateTimeFormat('en-CA', {
            timeZone: IST_TIMEZONE,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
          }).format(new Date());
          const [todayYearStr, todayMonthStr, todayDayStr] = todayFormatted.split('-');
          const todayYear = Number(todayYearStr);
          const todayMonth = Number(todayMonthStr);
          const todayDay = Number(todayDayStr);

          // Get current time in IST for past-time check
          const nowTimeParts = new Intl.DateTimeFormat('en-GB', {
            timeZone: IST_TIMEZONE,
            hour: '2-digit',
            minute: '2-digit',
          }).formatToParts(new Date());
          const nowHour = Number(
            nowTimeParts.find((p: { type: string }) => p.type === 'hour')?.value ?? '0'
          );
          const nowMinute = Number(
            nowTimeParts.find((p: { type: string }) => p.type === 'minute')?.value ?? '0'
          );

          // Get appointment time in IST
          const aptTimeParts = new Intl.DateTimeFormat('en-GB', {
            timeZone: IST_TIMEZONE,
            hour: '2-digit',
            minute: '2-digit',
          }).formatToParts(utcDate);
          const aptHour = Number(
            aptTimeParts.find((p: { type: string }) => p.type === 'hour')?.value ?? '0'
          );
          const aptMinute = Number(
            aptTimeParts.find((p: { type: string }) => p.type === 'minute')?.value ?? '0'
          );

          // Past date check (numeric comparison)
          const aptDateNum = aptYear * 10000 + aptMonth * 100 + aptDay;
          const todayDateNum = todayYear * 10000 + todayMonth * 100 + todayDay;

          if (aptDateNum < todayDateNum) {
            return {
              success: false,
              error: 'VALIDATION_ERROR',
              message:
                'Cannot book an appointment in the past. Please select today or a future date.',
              metadata: { processingTime: Date.now() - startTime },
            };
          }

          // Working days come from the clinic settings (default Mon-Fri) and the location's
          // per-day hours: the same rule as the availability grid (clinic-working-days.util).
          const dayCheck = await this.resolveBookableDay(
            context.clinicId,
            istFormatted,
            isVideoCallAppointmentType(createDto.type)
              ? null
              : ((createDto as { locationId?: string }).locationId ?? null)
          );
          if (!dayCheck.open) {
            return {
              success: false,
              error: 'VALIDATION_ERROR',
              message: dayCheck.message,
              metadata: { processingTime: Date.now() - startTime },
            };
          }

          // If booking for today, check time hasn't passed (IST)
          if (aptDateNum === todayDateNum) {
            const aptMinutes = aptHour * 60 + aptMinute;
            const nowMinutes = nowHour * 60 + nowMinute;
            if (aptMinutes < nowMinutes) {
              return {
                success: false,
                error: 'VALIDATION_ERROR',
                message:
                  'Cannot book an appointment for a time that has already passed. Please select a future time slot.',
                metadata: { processingTime: Date.now() - startTime },
              };
            }
          }
        }
      }

      // 2. Validate business rules
      const businessRuleValidation = await this.businessRules.validateAppointmentCreation(
        createDto,
        context
      );
      if (!businessRuleValidation.passed) {
        return {
          success: false,
          error: 'BUSINESS_RULE_VIOLATION',
          message: businessRuleValidation.violations.join(', '),
          metadata: {
            processingTime: Date.now() - startTime,
            warnings: businessRuleValidation.violations,
          },
        };
      }

      // 3. Normalize relation IDs
      // The API layer may supply User IDs for doctor/patient, while Prisma relations require entity IDs.
      const resolvedIds = await this.databaseService.executeHealthcareRead<{
        patientId: string | null;
        patientUserId: string | null;
        doctorId: string | null;
        doctorUserId: string | null;
        locationId: string | null;
        familyMemberId: string | null;
      }>(async client => {
        const typedClient = client as unknown as PrismaTransactionClientWithDelegates;

        const patient = await typedClient.patient.findFirst({
          where: {
            OR: [{ id: createDto.patientId }, { userId: createDto.patientId }],
          } as PrismaDelegateArgs,
          select: { id: true, userId: true } as PrismaDelegateArgs,
        } as PrismaDelegateArgs);

        // Optional "who is this for": the dependent must be an active family
        // member of the booking patient (never another family's member).
        const rawFamilyMemberId = createDto.familyMemberId;
        const familyMember =
          rawFamilyMemberId && patient?.id
            ? await (
                client as unknown as {
                  familyMember: {
                    findFirst: (args: PrismaDelegateArgs) => Promise<{ id: string } | null>;
                  };
                }
              ).familyMember.findFirst({
                where: {
                  id: rawFamilyMemberId,
                  patientId: patient.id,
                  isActive: true,
                  deletedAt: null,
                } as PrismaDelegateArgs,
                select: { id: true } as PrismaDelegateArgs,
              } as PrismaDelegateArgs)
            : null;

        const doctor = await typedClient.doctor.findFirst({
          where: {
            OR: [{ id: createDto.doctorId }, { userId: createDto.doctorId }],
          } as PrismaDelegateArgs,
          select: { id: true, userId: true } as PrismaDelegateArgs,
        } as PrismaDelegateArgs);

        const rawLocationId = (createDto as { locationId?: string }).locationId;
        const location = rawLocationId
          ? await typedClient.clinicLocation.findFirst({
              where: {
                OR: [{ id: rawLocationId }, { locationId: rawLocationId }],
              } as PrismaDelegateArgs,
              select: { id: true } as PrismaDelegateArgs,
            } as PrismaDelegateArgs)
          : null;

        return {
          patientId: patient?.id ?? null,
          patientUserId: patient?.userId ?? null,
          doctorId: doctor?.id ?? null,
          doctorUserId: doctor?.userId ?? null,
          locationId: location?.id ?? null,
          familyMemberId: familyMember?.id ?? null,
        };
      });

      // Log patient ID resolution for debugging
      void this.loggingService.log(
        LogType.BUSINESS,
        LogLevel.INFO,
        `[createAppointment] Patient ID resolution: input=${createDto.patientId}, resolved=${resolvedIds.patientId}, userId=${resolvedIds.patientUserId}`,
        'CoreAppointmentService.createAppointment',
        {
          inputPatientId: createDto.patientId,
          resolvedPatientId: resolvedIds.patientId,
          patientUserId: resolvedIds.patientUserId,
        }
      );

      if (!resolvedIds.patientId) {
        return {
          success: false,
          error: 'VALIDATION_ERROR',
          message: 'Patient record not found for the provided patientId',
          metadata: {
            processingTime: Date.now() - startTime,
          },
        };
      }

      if (!resolvedIds.doctorId) {
        return {
          success: false,
          error: 'VALIDATION_ERROR',
          message: 'Doctor record not found for the provided doctorId',
          metadata: {
            processingTime: Date.now() - startTime,
          },
        };
      }

      if (isInPersonAppointmentType(createDto.type) && !resolvedIds.locationId) {
        return {
          success: false,
          error: 'VALIDATION_ERROR',
          message: 'Location record not found for the provided locationId',
          metadata: {
            processingTime: Date.now() - startTime,
          },
        };
      }

      if (createDto.familyMemberId && !resolvedIds.familyMemberId) {
        return {
          success: false,
          error: 'VALIDATION_ERROR',
          message: 'Family member not found for this patient',
          metadata: {
            processingTime: Date.now() - startTime,
          },
        };
      }

      // The clinic-admin settings page's "General/Video Consultation Enabled" toggles (clinic-wide,
      // with a per-doctor override) previously only hid slots from the booking calendar — nothing
      // stopped a direct POST here while a toggle was off. Enforce it at creation too.
      if (
        (isVideoCallAppointmentType(createDto.type) || isInPersonAppointmentType(createDto.type)) &&
        !(await this.isConsultationTypeEnabled(
          context.clinicId,
          resolvedIds.doctorId,
          createDto.type
        ))
      ) {
        return {
          success: false,
          error: 'VALIDATION_ERROR',
          message: consultationDisabledMessage(
            isVideoCallAppointmentType(createDto.type) ? 'VIDEO' : 'IN_PERSON'
          ),
          metadata: {
            processingTime: Date.now() - startTime,
          },
        };
      }

      // 3a. Holidays / closures / approved doctor leave (clinic_holidays): the same days the
      // availability grid shows as closed can never be booked.
      const bookingDayKey = formatDateKeyInIST(this.resolveAppointmentDateTime(createDto));
      if (bookingDayKey) {
        const closure = await this.readCalendarClosure(
          context.clinicId,
          resolvedIds.doctorId,
          bookingDayKey,
          isVideoCallAppointmentType(createDto.type) ? null : resolvedIds.locationId
        );
        if (closure.closed) {
          return {
            success: false,
            error: 'VALIDATION_ERROR',
            message: closure.reason ?? 'Clinic is closed on this day',
            metadata: { processingTime: Date.now() - startTime },
          };
        }
      }

      // 4. Check for scheduling conflicts. The conflict check (read) and the
      // eventual insert further below are not atomic on their own — two
      // concurrent booking requests for the same doctor/slot (different
      // patients, or the same patient double-clicking/double-tabbing) can
      // both read zero conflicts before either commits, then both insert,
      // producing two confirmed appointments for the same doctor at the
      // same time. Serialize the whole conflict-check-through-insert span
      // per doctor+slot with a short-lived distributed lock.
      const appointmentDate = new Date(createDto.appointmentDate);
      const bookingLockKey = `lock:booking:${resolvedIds.doctorId}:${context.clinicId}:${appointmentDate.toISOString()}`;
      const bookingLockAcquired = await this.cacheService.acquireLock(bookingLockKey, 15);
      if (!bookingLockAcquired) {
        return {
          success: false,
          error: 'SCHEDULING_CONFLICT',
          message: 'This slot is currently being booked by another request. Please try again.',
          metadata: { processingTime: Date.now() - startTime },
        };
      }

      try {
        // The slot as IST wall-clock, the way it is stored and compared. Normalizing it keeps
        // date-only inputs from collapsing to midnight UTC and surfacing as 05:30 in IST.
        const appointmentDateTime = this.resolveAppointmentDateTime(createDto);
        const { date: dateStr, time: timeStr } = this.getISTDateAndTime(appointmentDateTime);

        // 4a. Idempotency: prevent creating a duplicate active appointment for the
        // same (patient, doctor, date, time, location) tuple within a short window.
        // Frontend payment-retry flows can otherwise create multiple rows for the
        // same logical slot. For video appointments, this guards against the
        // payment-retry race; for in-person, it protects against rapid double-clicks.
        const dedupWindowMs = isVideoCallAppointmentType(createDto.type)
          ? 24 * 60 * 60 * 1000 // 24 hours for video appointments (payment retries common)
          : 10 * 60 * 1000; // 10 minutes for in-person (quick double-click guard)
        const dedupWindowStart = new Date(Date.now() - dedupWindowMs);
        const existingRecent = (await this.databaseService.executeRead(async prisma => {
          const tx = prisma as unknown as PrismaTransactionClientWithDelegates;
          return tx.appointment.findFirst({
            where: {
              patientId: resolvedIds.patientId,
              doctorId: resolvedIds.doctorId,
              ...(resolvedIds.locationId
                ? { locationId: resolvedIds.locationId }
                : { locationId: null }),
              date: new Date(`${dateStr}T00:00:00.000+05:30`),
              time: timeStr,
              type: createDto.type,
              createdAt: { gte: dedupWindowStart },
              // Only resurrect an appointment that is still actually payable/active.
              // Without this filter, a prior abandoned/expired attempt at the same
              // slot (auto-flipped to EXPIRED by the video-scheduler cron) gets
              // returned here as if it were a fresh booking, and the frontend then
              // force-triggers payment against a dead row, failing with
              // "This appointment is no longer payable."
              status: {
                notIn: [
                  AppointmentStatus.CANCELLED,
                  AppointmentStatus.EXPIRED,
                  AppointmentStatus.COMPLETED,
                ],
              },
            },
            orderBy: { createdAt: 'desc' },
          });
        })) as { id: string } | null;

        if (existingRecent) {
          void this.loggingService.log(
            LogType.BUSINESS,
            LogLevel.WARN,
            `Duplicate appointment creation detected; returning existing appointment ${existingRecent.id}`,
            'CoreAppointmentService.createAppointment',
            {
              patientId: resolvedIds.patientId,
              doctorId: resolvedIds.doctorId,
              date: dateStr,
              time: timeStr,
              existingId: existingRecent.id,
            }
          );
          return {
            success: true,
            data: { id: existingRecent.id } as unknown as Record<string, unknown>,
            message: 'An active appointment already exists for this slot.',
            metadata: { processingTime: Date.now() - startTime },
          };
        }

        // 4b. Visit length: the clinic's setting for this appointment type (in-person / video),
        // resolved here on the server. A duration sent by the client is never used.
        const clinicSettings = await this.databaseService.executeHealthcareRead(async client => {
          const typedClient = client as unknown as {
            clinic: {
              findUnique: (args: unknown) => Promise<{ settings?: unknown } | null>;
            };
          };

          return typedClient.clinic.findUnique({
            where: { id: context.clinicId },
            select: { settings: true },
          });
        });
        const durationMinutes = resolveVisitDurationMinutes(
          clinicSettings?.settings,
          createDto.type
        );

        // 4c. Doctor slot rule, read fresh inside the booking lock: one doctor may hold a video
        // visit and an in-clinic visit in the same slot, never two of the same kind. It runs after
        // the idempotency lookup above so a patient's own payment retry still finds its row.
        const slotQuery = {
          doctorId: resolvedIds.doctorId,
          clinicId: context.clinicId,
          dayKey: dateStr,
        };
        const slotRequest = {
          type: createDto.type,
          time: timeStr,
          durationMinutes,
        };
        const dayAppointments = await loadDoctorDayAppointments(this.databaseService, slotQuery);
        const conflictingKind = findConflictingSlotKind(dayAppointments, slotRequest);
        if (conflictingKind) {
          throw new ConflictException(slotConflictMessage(conflictingKind));
        }

        if (isVideoCallAppointmentType(createDto.type)) {
          const appointmentSettings = this.extractAppointmentSettings(clinicSettings?.settings);
          const videoCallWindow = this.extractVideoCallWindow(appointmentSettings);
          if (
            videoCallWindow &&
            !this.isSlotWithinWindow(timeStr, durationMinutes, videoCallWindow)
          ) {
            return {
              success: false,
              error: 'VALIDATION_ERROR',
              message: 'Video appointment must be scheduled within the clinic video call window',
              metadata: {
                processingTime: Date.now() - startTime,
              },
            };
          }
        }

        const appointmentData: Record<string, unknown> = {
          ...createDto,
          patientId: resolvedIds.patientId,
          doctorId: resolvedIds.doctorId,
          ...(resolvedIds.locationId && { locationId: resolvedIds.locationId }),
          userId: context.userId, // Add required userId
          clinicId: context.clinicId, // Enforce context clinic ID
          priority: createDto.priority || AppointmentPriority.NORMAL,
          date: new Date(`${dateStr}T00:00:00.000+05:30`),
          time: timeStr,
          duration: durationMinutes,
        };

        // VIDEO_CALL appointments require upfront per-appointment payment.
        // Start them in PENDING with a payment-expiry window so that:
        //   - the UI can show a countdown timer
        //   - the scheduler can auto-cancel unpaid appointments
        // IN_PERSON appointments are subscription-based, so they go straight
        // to SCHEDULED (and then CONFIRMED by the receptionist).
        const appointmentType = String(createDto.type || '').toUpperCase();
        if (appointmentType === 'VIDEO_CALL') {
          const windowMinutes = getVideoPaymentWindowMinutes();
          const expiresAt = new Date(Date.now() + windowMinutes * 60_000);
          appointmentData['status'] = AppointmentStatus.PENDING;
          appointmentData['paymentExpiresAt'] = expiresAt;
          // Surface the window in metadata so the frontend can render a
          // countdown without having to know the exact expiry timestamp yet.
          appointmentData['metadata'] = {
            ...((createDto as { metadata?: Record<string, unknown> }).metadata || {}),
            paymentWindowMinutes: windowMinutes,
            paymentWindowStartedAt: new Date().toISOString(),
          };
        } else {
          appointmentData['status'] = AppointmentStatus.SCHEDULED;
        }
        // Keep the patient's booking remark (reason / complaint) apart from `notes`: clinicians
        // write their own notes onto that column later, which would otherwise erase it.
        const bookingRemark = typeof createDto.notes === 'string' ? createDto.notes.trim() : '';
        if (bookingRemark) {
          const currentMetadata = appointmentData['metadata'];
          appointmentData['metadata'] = {
            ...(currentMetadata &&
            typeof currentMetadata === 'object' &&
            !Array.isArray(currentMetadata)
              ? (currentMetadata as Record<string, unknown>)
              : {}),
            patientRemarks: bookingRemark,
          };
        }
        // Remove appointmentDate as it's not part of AppointmentCreateInput
        delete appointmentData['appointmentDate'];
        // createAppointmentSafe builds a relation-style create input, so the
        // validated dependent is linked through the relation, not the scalar FK.
        delete appointmentData['familyMemberId'];
        if (resolvedIds.familyMemberId) {
          appointmentData['familyMember'] = { connect: { id: resolvedIds.familyMemberId } };
        }

        // Cast to AppointmentCreateInput - appointmentData has all required fields from createDto
        // DB-level guard: the insert runs in one transaction that holds an advisory lock on the
        // doctor's day and re-checks the slot there (the cache lock above is per exact start time
        // and best effort; this one also serializes overlapping slots).
        const appointment = (await this.databaseService.createAppointmentSafe(
          appointmentData as unknown as Parameters<
            typeof this.databaseService.createAppointmentSafe
          >[0],
          {
            lockKey: doctorDayLockKey(resolvedIds.doctorId, dateStr),
            assertFree: async tx => {
              const rows = await readDoctorDayAppointments(tx, slotQuery);
              const kind = findConflictingSlotKind(rows, slotRequest);
              if (kind) throw new ConflictException(slotConflictMessage(kind));
            },
          }
        )) as AppointmentData;

        // Cast for AppointmentResult compatibility. createAppointmentSafe reads full user rows:
        // the answer (and the created event) carry only the safe user columns.
        const appointmentResult = toSafeAppointmentUsers(
          appointment as unknown as Record<string, unknown>
        );

        // 5. Auto-create video room for VIDEO_CALL appointments
        // Note: Video room creation is handled by AppointmentsService after appointment creation
        // to avoid circular dependencies. The video room creation is triggered via event.
        if (isVideoCallAppointmentType(appointment.type)) {
          void this.loggingService.log(
            LogType.BUSINESS,
            LogLevel.INFO,
            `Video appointment created - video room will be auto-created`,
            'CoreAppointmentService.createAppointment',
            { appointmentId: appointment.id, type: appointment.type }
          );
        }

        // 6. Initialize workflow
        this.workflowEngine.initializeWorkflow(appointment.id, 'APPOINTMENT_CREATED');

        // 7. Queue background operations
        void this.queueBackgroundOperations(appointment, context);

        // 8. `appointment.created` is emitted ONCE by AppointmentsService.createAppointment (the
        // only caller) as an enterprise event; emitting it here as well delivered every booking
        // twice to sockets and listeners (INT-05).

        // 7. HIPAA audit log
        void this.hipaaAuditLog('CREATE_APPOINTMENT', context, {
          appointmentId: appointment.id,
          patientId: appointment.patientId,
          outcome: 'SUCCESS',
        });

        // 8. Invalidate cache
        void Promise.all([
          this.invalidateAppointmentCache(context.clinicId, appointment.id),
          resolvedIds.patientUserId
            ? this.cacheService.invalidateMyAppointmentsCache(resolvedIds.patientUserId)
            : Promise.resolve(0),
          resolvedIds.patientUserId
            ? this.cacheService.invalidateUpcomingAppointmentsCache(resolvedIds.patientUserId)
            : Promise.resolve(0),
          // Tag, not the `doctor:<id>:clinic:<id>:*` glob (a keyspace SCAN per booking): the
          // doctor's availability grids are registered under `doctor_availability` above.
          resolvedIds.doctorUserId
            ? this.cacheService.invalidateCacheByTag(`doctor:${resolvedIds.doctorUserId}`)
            : Promise.resolve(0),
        ]).catch((error: unknown) => {
          void this.loggingService.log(
            LogType.SYSTEM,
            LogLevel.WARN,
            'Failed to invalidate appointment cache after create',
            'CoreAppointmentService.createAppointment',
            {
              clinicId: context.clinicId,
              patientUserId: resolvedIds.patientUserId,
              doctorUserId: resolvedIds.doctorUserId,
              error: error instanceof Error ? error.message : String(error),
            }
          );
        });

        const processingTime = Date.now() - startTime;
        void this.loggingService.log(
          LogType.BUSINESS,
          LogLevel.INFO,
          `Appointment created successfully in ${processingTime}ms`,
          'CoreAppointmentService.createAppointment',
          { processingTime }
        );

        return {
          success: true,
          data: appointmentResult,
          message: 'Appointment created successfully',
          metadata: {
            processingTime,
            warnings: [],
          },
        };
      } finally {
        await this.cacheService.releaseLock(bookingLockKey);
      }
    } catch (error) {
      // A slot the doctor already holds is an answer for the client (409), not an internal failure.
      if (error instanceof ConflictException) {
        throw error;
      }

      const processingTime = Date.now() - startTime;
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      void this.loggingService.log(
        LogType.SYSTEM,
        LogLevel.ERROR,
        `Failed to create appointment: ${errorMessage}`,
        'CoreAppointmentService.createAppointment',
        {
          error: errorMessage,
          stack: error instanceof Error ? error.stack : undefined,
          processingTime,
        }
      );

      // HIPAA audit log for failure
      await this.hipaaAuditLog('CREATE_APPOINTMENT', context, {
        outcome: 'FAILURE',
        error: errorMessage,
      });

      return {
        success: false,
        error: 'INTERNAL_ERROR',
        message: 'Failed to create appointment',
        metadata: { processingTime },
      };
    }
  }

  /**
   * Get appointments with advanced filtering and pagination
   * Optimized for 10M+ users: Uses indexes, pagination, and efficient queries
   *
   * NOTE: Caching is handled by AppointmentsService wrapper to avoid double caching
   * This method focuses on database query optimization only (SOLID: Single Responsibility)
   */
  async getAppointments(
    filters: AppointmentFilterDto,
    context: AppointmentContext,
    page: number = 1,
    limit: number = 20
  ): Promise<AppointmentResult> {
    const startTime = Date.now();

    try {
      // Build where clause with role-based access control (uses indexed fields)
      const where = this.buildAppointmentWhereClause(filters, context);

      // Calculate pagination offset (optimized for large datasets)
      const offset = (page - 1) * limit;

      // Parallel queries for data and count (optimized for 10M+ users)
      // Both queries use the same filters on indexed fields (clinicId, doctorId, patientId,
      // status, date). The count is capped (audit P1): an unfiltered staff list used to count
      // every appointment of the clinic on every page; past the cap `totalCapped` is true and
      // paging keeps working (hasNext stays true while a full page came back).
      const countCap = Math.max(APPOINTMENT_LIST_COUNT_CAP, offset + limit + 1);
      const [appointments, total] = await Promise.all([
        this.databaseService.findAppointmentsSafe(where, {
          skip: offset,
          take: limit,
          // Recent-first ordering keeps the newest relevant appointments visible
          // across all roles while remaining stable for pagination.
          orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
        }),
        this.databaseService.countAppointmentsSafe(where, { cap: countCap }),
      ]);
      const totalCapped = total >= countCap;

      // Apply priority-based sorting for doctor/staff if requested or by default for specific statuses
      let sortedAppointments = appointments;
      const isClinicStaff = ['DOCTOR', 'RECEPTIONIST', 'PHARMACIST', 'ASSISTANT_DOCTOR'].includes(
        context.role
      );
      const normalizedStatus = String(filters.status || '').toUpperCase();

      if (
        isClinicStaff &&
        (normalizedStatus === 'SCHEDULED' ||
          normalizedStatus === 'CONFIRMED' ||
          normalizedStatus === 'WAITING' ||
          filters.priority)
      ) {
        // The queue's priority scale: only a raised priority sorts ahead (M3 / B6).
        sortedAppointments = [...appointments].sort((a, b) => {
          const pA = queuePriorityWeight(a.priority);
          const pB = queuePriorityWeight(b.priority);
          if (pA !== pB) return pB - pA;
          return new Date(a.date).getTime() - new Date(b.date).getTime();
        });
      }

      // Deduplicate appointments that share the same doctor/patient/date/time/location.
      // This guards against duplicate rows created by payment retries, webhook
      // replays, or other retry paths that may produce the same logical slot
      // more than once. The dedup key is stable across rows.
      const dedupedAppointments: typeof sortedAppointments = [];
      const dedupKeyToFirstId = new Map<string, string>();
      for (const apt of sortedAppointments) {
        const record = apt as unknown as {
          id?: string;
          doctorId?: string | null;
          patientId?: string | null;
          date?: Date | string | null;
          time?: string | null;
          locationId?: string | null;
        };

        const doctorKey = String(record.doctorId || 'doctor');
        const patientKey = String(record.patientId || 'patient');
        const dateKey = record.date ? new Date(record.date).toISOString().split('T')[0] : 'date';
        const timeKey = String(record.time || 'time');
        const locationKey = String(record.locationId || 'location');

        const dedupKey = `${doctorKey}|${patientKey}|${dateKey}|${timeKey}|${locationKey}`;

        if (!dedupKeyToFirstId.has(dedupKey)) {
          dedupKeyToFirstId.set(dedupKey, String(record.id || ''));
          dedupedAppointments.push(apt);
        }
      }

      // Recalculate pagination using the deduplicated count so the page metadata
      // remains consistent with the response payload.
      const dedupedTotal = total - (sortedAppointments.length - dedupedAppointments.length);

      // Flatten doctor/patient display names onto each appointment. Callers
      // (mobile, web) read `doctorName`/`patientName` directly rather than
      // the nested `doctor.user`/`patient.user` relations this list returns.
      const appointmentsWithNames = dedupedAppointments.map(apt => {
        const record = apt as unknown as Record<string, unknown>;
        const doctorRecord = record['doctor'] as Record<string, unknown> | undefined;
        const patientRecord = record['patient'] as Record<string, unknown> | undefined;
        const doctorUserRecord = doctorRecord?.['user'] as Record<string, unknown> | undefined;
        const patientUserRecord = patientRecord?.['user'] as Record<string, unknown> | undefined;
        return {
          ...apt,
          doctorName: this.resolvePersonName(doctorUserRecord ?? doctorRecord, 'Doctor'),
          patientName: this.resolvePersonName(patientUserRecord ?? patientRecord, 'Patient'),
        };
      });

      const result = {
        appointments: appointmentsWithNames,
        pagination: {
          page,
          limit,
          total: dedupedTotal,
          totalPages: Math.ceil(dedupedTotal / limit),
          hasNext: page * limit < dedupedTotal,
          hasPrev: page > 1,
          ...(totalCapped ? { totalCapped: true } : {}),
        },
      };

      // HIPAA audit log (async, non-blocking)
      void this.hipaaAuditLog('VIEW_APPOINTMENTS', context, {
        outcome: 'SUCCESS',
        filters,
        resultCount: appointments.length,
      });

      const processingTime = Date.now() - startTime;
      return {
        success: true,
        data: result,
        message: 'Appointments retrieved successfully',
        metadata: { processingTime },
      };
    } catch (error) {
      const processingTime = Date.now() - startTime;
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';

      // Robust error handling - log synchronously for critical errors
      void this.loggingService.log(
        LogType.SYSTEM,
        LogLevel.ERROR,
        `Failed to get appointments: ${errorMessage}`,
        'CoreAppointmentService.getAppointments',
        {
          error: errorMessage,
          stack: error instanceof Error ? error.stack : undefined,
          processingTime,
          filters,
          context: { clinicId: context.clinicId, role: context.role },
        }
      );

      return {
        success: false,
        error: 'INTERNAL_ERROR',
        message: 'Failed to retrieve appointments',
        metadata: { processingTime },
      };
    }
  }

  /**
   * Whether `type` (only VIDEO_CALL / IN_PERSON are gated; any other type is always allowed) may
   * be booked with `doctorId` right now: the clinic-wide switch in
   * appointmentSettings.opdControls AND the doctor's override in
   * appointmentSettings.doctorConsultationControls[doctorId], both on unless stored as `false`.
   * An override only restricts; it never re-enables what the clinic turned off. Read fresh (no
   * cache), so a switch takes effect on the next booking. Same resolution the availability read
   * uses (opd-controls.util).
   */
  async isConsultationTypeEnabled(
    clinicId: string,
    doctorId: string,
    type: string
  ): Promise<boolean> {
    if (!isVideoCallAppointmentType(type) && !isInPersonAppointmentType(type)) {
      return true;
    }
    const clinic = await this.databaseService.executeHealthcareRead<{
      settings: unknown;
    } | null>(async client => {
      const typedClient = client as unknown as {
        clinic: {
          findUnique: (args: PrismaDelegateArgs) => Promise<{ settings: unknown } | null>;
        };
      };
      return await typedClient.clinic.findUnique({
        where: { id: clinicId } as PrismaDelegateArgs,
        select: { settings: true } as PrismaDelegateArgs,
      } as PrismaDelegateArgs);
    });

    return isConsultationKindEnabled(
      resolveConsultationControls(clinic?.settings, doctorId),
      isVideoCallAppointmentType(type) ? 'VIDEO' : 'IN_PERSON'
    );
  }

  /**
   * The appointment columns the generic update decides on, read fresh (never from a cache) and
   * scoped to the caller's clinic.
   */
  private async loadAppointmentForUpdate(
    appointmentId: string,
    clinicId: string
  ): Promise<AppointmentUpdateRow | null> {
    return await this.databaseService.executeHealthcareRead(async client => {
      const delegate = client['appointment'] as unknown as {
        findFirst: (args: PrismaDelegateArgs) => Promise<AppointmentUpdateRow | null>;
      };
      return await delegate.findFirst({
        where: { id: appointmentId, clinicId },
        select: {
          id: true,
          clinicId: true,
          patientId: true,
          doctorId: true,
          type: true,
          status: true,
          metadata: true,
          date: true,
          time: true,
        },
      } as PrismaDelegateArgs);
    });
  }

  /** The updated appointment with the relations the callers (events, API response) expect. */
  private async loadUpdatedAppointment(
    appointmentId: string,
    clinicId: string
  ): Promise<AppointmentData | null> {
    return await this.databaseService.executeHealthcareRead(async client => {
      const delegate = client['appointment'] as unknown as {
        findFirst: (args: PrismaDelegateArgs) => Promise<AppointmentData | null>;
      };
      return await delegate.findFirst({
        where: { id: appointmentId, clinicId },
        include: {
          ...SAFE_APPOINTMENT_PEOPLE_INCLUDE,
          clinic: true,
        },
      } as PrismaDelegateArgs);
    });
  }

  /**
   * Writes the update scoped to the clinic and, when the status changes, only while the row still
   * has the status the transition was validated against. Returns false when the row moved on in
   * the meantime (a doctor completing a visit the scheduler is about to expire, say): the newer
   * state wins and nothing is overwritten.
   */
  private async applyAppointmentUpdate(
    appointmentId: string,
    updateData: Record<string, unknown>,
    expectedStatus: string | undefined,
    context: AppointmentContext
  ): Promise<boolean> {
    const writtenAt = new Date();
    const result = await this.databaseService.executeHealthcareWrite(
      async client => {
        return await (
          client as unknown as {
            appointment: {
              updateMany: (args: {
                where: Record<string, unknown>;
                data: Record<string, unknown>;
              }) => Promise<{ count: number }>;
            };
          }
        ).appointment.updateMany({
          where: {
            id: appointmentId,
            clinicId: context.clinicId,
            ...(expectedStatus !== undefined ? { status: expectedStatus } : {}),
          },
          data: { ...updateData, updatedAt: writtenAt },
        });
      },
      {
        userId: context.userId,
        userRole: context.role,
        clinicId: context.clinicId,
        operation: 'UPDATE_APPOINTMENT',
        resourceType: 'APPOINTMENT',
        resourceId: appointmentId,
        timestamp: writtenAt,
        details: { fields: Object.keys(updateData), previousStatus: expectedStatus ?? null },
      }
    );
    return result.count > 0;
  }

  /**
   * Update an appointment's non-structural fields and, where the rules allow it, its status.
   *
   * This is the one generic update every route ends up in, so the rules live here:
   * - an allowlist of fields per caller (see appointment-state-contract): never the date, doctor,
   *   clinic, patient, type, payment state or timestamps; those have their own flows;
   * - the status rules of the state contract (no completing, starting or confirming around the
   *   dedicated flows; only SYSTEM expires an in-progress visit);
   * - a clinic-scoped, status-conditional write.
   * Refusals of the caller's request are HTTP errors (400 / 403); a transition the state table does
   * not allow, or a row that changed underneath, is reported as an unsuccessful result.
   */
  async updateAppointment(
    appointmentId: string,
    updateDto: UpdateAppointmentDto,
    context: AppointmentContext
  ): Promise<AppointmentResult> {
    const startTime = Date.now();

    assertUpdateFieldsAllowed(updateDto, context.role);

    try {
      // 1. Fresh, clinic-scoped read. Another clinic's appointment is simply not found.
      const existingAppointment = await this.loadAppointmentForUpdate(
        appointmentId,
        context.clinicId
      );

      if (!existingAppointment) {
        return {
          success: false,
          error: 'APPOINTMENT_NOT_FOUND',
          message: 'Appointment not found',
          metadata: { processingTime: Date.now() - startTime },
        };
      }

      // 2. Status: one equal to the current status is a no-op, anything else must satisfy the
      //    product rules and then the transition table.
      const requestedStatus = updateDto.status ? String(updateDto.status).toUpperCase() : undefined;
      const statusChange =
        requestedStatus !== undefined &&
        requestedStatus !== String(existingAppointment.status).toUpperCase()
          ? requestedStatus
          : undefined;

      if (statusChange !== undefined) {
        const refusal = getGenericStatusChangeRefusal({
          currentStatus: existingAppointment.status,
          targetStatus: statusChange,
          appointmentType: existingAppointment.type,
          role: context.role,
          slotStartsAt: parseIstDateTime(
            existingAppointment.date ?? undefined,
            existingAppointment.time ?? null
          ),
        });
        if (refusal) {
          throw refusal.httpStatus === 403
            ? new ForbiddenException(refusal.message)
            : new BadRequestException(refusal.message);
        }

        if (
          !this.workflowEngine.isValidStatusTransition(existingAppointment.status, statusChange)
        ) {
          return {
            success: false,
            error: 'INVALID_STATUS_TRANSITION',
            message: `Cannot transition from ${existingAppointment.status} to ${statusChange}`,
            metadata: { processingTime: Date.now() - startTime },
          };
        }
      }

      // 3. Update, built field by field from the allowlisted request.
      const updateData = buildAppointmentUpdateData({
        updateDto,
        existing: existingAppointment,
        statusChange,
      });

      if (Object.keys(updateData).length > 0) {
        const applied = await this.applyAppointmentUpdate(
          appointmentId,
          updateData,
          statusChange !== undefined ? existingAppointment.status : undefined,
          context
        );
        if (!applied) {
          return {
            success: false,
            error: 'APPOINTMENT_CONFLICT',
            message: 'The appointment was changed by someone else. Reload it and try again.',
            metadata: { processingTime: Date.now() - startTime },
          };
        }
      }

      const updatedAppointment = await this.loadUpdatedAppointment(appointmentId, context.clinicId);
      if (!updatedAppointment) {
        return {
          success: false,
          error: 'APPOINTMENT_NOT_FOUND',
          message: 'Appointment not found',
          metadata: { processingTime: Date.now() - startTime },
        };
      }

      // Cast for AppointmentResult compatibility
      const updatedAppointmentResult = updatedAppointment as unknown as Record<string, unknown>;

      // 4. Update workflow if status changed
      if (statusChange !== undefined) {
        this.workflowEngine.transitionStatus(
          appointmentId,
          existingAppointment.status,
          statusChange,
          context.userId
        );
      }

      // 5. Queue background operations
      await this.queueBackgroundOperations(updatedAppointment, context, 'UPDATE');

      // 6. 'appointment.updated' is emitted once by AppointmentsService.updateAppointment (the only
      // caller), after its queue cleanup and cache invalidation, so listeners and socket clients
      // that refetch never read stale cache. Emitting here too delivered every PATCH twice.

      // 7. HIPAA audit log
      await this.hipaaAuditLog('UPDATE_APPOINTMENT', context, {
        appointmentId: updatedAppointment.id,
        patientId: updatedAppointment.patientId,
        outcome: 'SUCCESS',
        changes: updateDto,
      });

      // 8. Invalidate cache
      await this.invalidateAppointmentCache(context.clinicId, updatedAppointment.id);

      const processingTime = Date.now() - startTime;
      return {
        success: true,
        data: updatedAppointmentResult,
        message: 'Appointment updated successfully',
        metadata: { processingTime },
      };
    } catch (error) {
      // A refusal of the caller's request is an answer for the client, not an internal failure.
      if (error instanceof HttpException) {
        throw error;
      }

      const processingTime = Date.now() - startTime;
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      void this.loggingService.log(
        LogType.SYSTEM,
        LogLevel.ERROR,
        `Failed to update appointment: ${errorMessage}`,
        'CoreAppointmentService.updateAppointment',
        {
          error: errorMessage,
          stack: error instanceof Error ? error.stack : undefined,
          processingTime,
        }
      );

      return {
        success: false,
        error: 'INTERNAL_ERROR',
        message: 'Failed to update appointment',
        metadata: { processingTime },
      };
    }
  }

  /**
   * Cancel appointment with business rule validation
   */
  async cancelAppointment(
    appointmentId: string,
    reason: string,
    context: AppointmentContext
  ): Promise<AppointmentResult> {
    const startTime = Date.now();

    try {
      // 1. Get existing appointment
      // Get appointments using unified database service
      const existingAppointment = await this.databaseService.findAppointmentByIdSafe(appointmentId);

      // Enforce strict isolation: Appointment must belong to current clinic context
      if (!existingAppointment || existingAppointment.clinicId !== context.clinicId) {
        return {
          success: false,
          error: 'APPOINTMENT_NOT_FOUND',
          message: 'Appointment not found',
          metadata: { processingTime: Date.now() - startTime },
        };
      }

      // 2. Validate cancellation is allowed
      if (!this.workflowEngine.canCancelAppointment(existingAppointment.status)) {
        return {
          success: false,
          error: 'CANCELLATION_NOT_ALLOWED',
          message: `Cannot cancel appointment in ${existingAppointment.status} status`,
          metadata: { processingTime: Date.now() - startTime },
        };
      }

      // Patient video bookings are managed through payment and rescheduling;
      // staff and system workflows retain cancellation access.
      const isPatient = String(context.role).toUpperCase() === 'PATIENT';
      const isVideoAppointment = String(existingAppointment.type).toUpperCase() === 'VIDEO_CALL';
      if (isPatient && isVideoAppointment) {
        return {
          success: false,
          error: 'CANCELLATION_NOT_ALLOWED',
          message: 'Video appointments can only be rescheduled by the patient.',
          metadata: { processingTime: Date.now() - startTime },
        };
      }

      // 3. Cancel appointment
      const cancelledAppointment = await this.databaseService.updateAppointmentSafe(appointmentId, {
        status: AppointmentStatus.CANCELLED,
        cancellationReason: reason,
        cancelledBy: context.userId,
        cancelledAt: new Date(),
      });

      // 4. Update workflow
      this.workflowEngine.transitionStatus(
        appointmentId,
        existingAppointment.status,
        AppointmentStatus.CANCELLED,
        context.userId
      );

      // 5. Queue background operations
      await this.queueBackgroundOperations(cancelledAppointment, context, 'CANCELLATION');

      // 6. Keep any linked video session aligned with the appointment status
      await this.cancelAssociatedVideoSession(appointmentId, context);

      // 7. Emit events
      const appointmentRecord = existingAppointment as unknown as Record<string, unknown>;
      const patientRecord =
        (appointmentRecord['patient'] as Record<string, unknown> | undefined) || undefined;
      const doctorRecord =
        (appointmentRecord['doctor'] as Record<string, unknown> | undefined) || undefined;
      const patientUserRecord =
        (patientRecord?.['user'] as Record<string, unknown> | undefined) || undefined;
      const doctorUserRecord =
        (doctorRecord?.['user'] as Record<string, unknown> | undefined) || undefined;
      const clinicRecord = (existingAppointment as unknown as Record<string, unknown>)['clinic'] as
        Record<string, unknown> | undefined;
      const clinicName =
        (typeof clinicRecord?.['name'] === 'string' && clinicRecord['name'].trim()) ||
        (typeof clinicRecord?.['displayName'] === 'string' && clinicRecord['displayName'].trim()) ||
        'Healthcare Clinic';
      await this.eventService.emit('appointment.cancelled', {
        appointmentId: cancelledAppointment.id,
        clinicId: cancelledAppointment.clinicId,
        clinicName,
        clinicDisplayName: clinicName,
        doctorId: cancelledAppointment.doctorId,
        patientId: cancelledAppointment.patientId,
        patientName: this.resolvePersonName(patientUserRecord ?? patientRecord, 'Patient'),
        doctorName: this.resolvePersonName(doctorUserRecord ?? doctorRecord, 'Doctor'),
        appointmentType: existingAppointment.type,
        appointmentDate: existingAppointment.date,
        appointmentTime: existingAppointment.time,
        reason: reason,
        appointment: cancelledAppointment,
        context,
      });

      // 8. HIPAA audit log
      await this.hipaaAuditLog('CANCEL_APPOINTMENT', context, {
        appointmentId: cancelledAppointment.id,
        patientId: cancelledAppointment.patientId,
        outcome: 'SUCCESS',
        reason,
      });

      // 9. Invalidate cache
      await this.invalidateAppointmentCache(context.clinicId, cancelledAppointment.id);

      const processingTime = Date.now() - startTime;
      return {
        success: true,
        data: cancelledAppointment as unknown as Record<string, unknown>,
        message: 'Appointment cancelled successfully',
        metadata: { processingTime },
      };
    } catch (error) {
      const processingTime = Date.now() - startTime;
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      void this.loggingService.log(
        LogType.SYSTEM,
        LogLevel.ERROR,
        `Failed to cancel appointment: ${errorMessage}`,
        'CoreAppointmentService.cancelAppointment',
        {
          error: errorMessage,
          stack: error instanceof Error ? error.stack : undefined,
          processingTime,
        }
      );

      return {
        success: false,
        error: 'INTERNAL_ERROR',
        message: 'Failed to cancel appointment',
        metadata: { processingTime },
      };
    }
  }

  /**
   * Get appointment metrics for analytics
   */
  async getAppointmentMetrics(
    clinicId: string,
    dateRange: { from: Date; to: Date },
    _context: AppointmentContext
  ): Promise<AppointmentResult> {
    const startTime = Date.now();

    try {
      const cacheKey = `metrics:${clinicId}:${dateRange.from.toISOString()}:${dateRange.to.toISOString()}`;

      // Try to get from cache first
      const cachedMetrics = await this.cacheService.get(cacheKey);
      if (cachedMetrics) {
        return {
          success: true,
          data: cachedMetrics as Record<string, unknown>,
          message: 'Metrics retrieved from cache',
          metadata: { processingTime: Date.now() - startTime },
        };
      }

      // Get appointments using unified database service

      // Get appointments in date range
      const appointments = await this.databaseService.findAppointmentsSafe({
        clinicId,
      });

      // Calculate metrics
      const metrics = this.calculateAppointmentMetrics(appointments, dateRange);

      // Cache the metrics
      await this.cacheService.set(cacheKey, metrics, {
        ttl: this.METRICS_CACHE_TTL,
        tags: [appointmentMetricsTag(clinicId)],
      });

      const processingTime = Date.now() - startTime;
      return {
        success: true,
        data: metrics as unknown as Record<string, unknown>,
        message: 'Appointment metrics retrieved successfully',
        metadata: { processingTime },
      };
    } catch (error) {
      const processingTime = Date.now() - startTime;
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      void this.loggingService.log(
        LogType.SYSTEM,
        LogLevel.ERROR,
        `Failed to get appointment metrics: ${errorMessage}`,
        'CoreAppointmentService.getAppointmentMetrics',
        {
          error: errorMessage,
          stack: error instanceof Error ? error.stack : undefined,
          processingTime,
        }
      );

      return {
        success: false,
        error: 'INTERNAL_ERROR',
        message: 'Failed to retrieve appointment metrics',
        metadata: { processingTime },
      };
    }
  }

  // =============================================
  // PRIVATE HELPER METHODS
  // =============================================

  /**
   * Resolve a display name off a user-shaped record (name, firstName+lastName,
   * or email), falling back to a generic label when none is present.
   */
  private resolvePersonName(value: unknown, fallback: string): string {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return fallback;
    }

    const record = value as Record<string, unknown>;
    const name = typeof record['name'] === 'string' ? record['name'].trim() : '';
    if (name) {
      return name;
    }

    const firstName = typeof record['firstName'] === 'string' ? record['firstName'].trim() : '';
    const lastName = typeof record['lastName'] === 'string' ? record['lastName'].trim() : '';
    const fullName = [firstName, lastName].filter(Boolean).join(' ').trim();
    if (fullName) {
      return fullName;
    }

    const email = typeof record['email'] === 'string' ? record['email'].trim() : '';
    return email || fallback;
  }

  private buildAppointmentWhereClause(
    filters: AppointmentFilterDto,
    context: AppointmentContext
  ): Record<string, unknown> {
    const where: Record<string, unknown> = { clinicId: context.clinicId };
    const rawStatusList = (filters as AppointmentFilterDto & { statusList?: AppointmentStatus[] })
      .statusList;
    const rawStatusValue = String(filters.status || '').trim();
    const normalizedStatusList =
      Array.isArray(rawStatusList) && rawStatusList.length > 0
        ? rawStatusList
            .map(value => String(value).trim().toUpperCase())
            .filter((value): value is AppointmentStatus =>
              Object.values(AppointmentStatus).includes(value as AppointmentStatus)
            )
        : rawStatusValue.includes(',')
          ? rawStatusValue
              .split(',')
              .map(value => value.trim().toUpperCase())
              .filter((value): value is AppointmentStatus =>
                Object.values(AppointmentStatus).includes(value as AppointmentStatus)
              )
          : rawStatusValue
            ? [rawStatusValue.toUpperCase() as AppointmentStatus]
            : [];

    // Apply role-based filtering
    switch (context.role) {
      case 'DOCTOR':
      case 'ASSISTANT_DOCTOR':
        // For clinical roles, ensure we filter by the doctorId (which is the UUID in Doctor table)
        // context.doctorId should be pre-resolved in the AppointmentsService wrapper.
        // An assistant without a Doctor row of their own lists the doctors they cover
        // (context.doctorIds, resolved by AppointmentsService.getAppointments).
        where['doctorId'] = context.doctorIds
          ? { in: context.doctorIds }
          : context.doctorId || context.userId;
        break;
      case 'PATIENT':
        // Appointment.patientId references Patient.id, while Appointment.userId is the booking user.
        // Query both so patient dashboards survive profile-cache gaps and legacy self-booked rows.
        where['OR'] = [
          { userId: context.userId },
          { patientId: context.patientId || '__missing_patient_profile__' },
        ];
        break;
      case 'SUPER_ADMIN':
      case 'NURSE':
      case 'RECEPTIONIST':
      case 'PHARMACIST':
      case 'LAB_TECHNICIAN':
      case 'SUPPORT_STAFF':
      case 'CLINIC_ADMIN':
      case 'CLINIC_LOCATION_HEAD':
        // These roles can see all appointments in their clinic (already filtered by clinicId)
        // Enforce location scope when clinic context is location-tagged.
        if (
          (context.role === 'RECEPTIONIST' ||
            context.role === 'NURSE' ||
            context.role === 'PHARMACIST') &&
          context.locationId
        ) {
          where['locationId'] = context.locationId;
        }
        break;
      default:
        // For unknown roles, restrict to user's own appointments
        where['OR'] = [
          { doctorId: context.doctorId || context.userId },
          { patientId: context.patientId || '__missing_patient_profile__' },
        ];
        break;
    }

    // Apply filters
    if (normalizedStatusList && normalizedStatusList.length > 0) {
      where['status'] =
        normalizedStatusList.length === 1 ? normalizedStatusList[0] : { in: normalizedStatusList };
    } else if (filters.status) {
      where['status'] = filters.status;
    }
    if (filters.type) where['type'] = filters.type;
    if (filters.priority) where['priority'] = filters.priority;
    if (filters.isFollowUp !== undefined) where['isFollowUp'] = filters.isFollowUp;
    if (filters.patientId) {
      if (context.role === 'PATIENT' && context.userId) {
        if (context.patientId && filters.patientId !== context.patientId) {
          where['OR'] = [
            ...(Array.isArray(where['OR']) ? (where['OR'] as Array<Record<string, unknown>>) : []),
            { patientId: filters.patientId },
            { patientId: context.patientId },
            { patientId: context.userId },
          ];
        } else {
          where['patientId'] = filters.patientId || context.patientId || context.userId;
        }
      } else {
        where['patientId'] = filters.patientId;
      }
    }
    if (!(context.role === 'RECEPTIONIST' && context.locationId) && filters.locationId) {
      where['locationId'] = filters.locationId;
    }

    if (filters.date || filters.startDate || filters.endDate) {
      where['date'] = {};

      if (filters.date) {
        const startOfDay = startOfIstDay(new Date(filters.date));
        const endOfDay = endOfIstDay(new Date(filters.date));
        (where['date'] as Record<string, unknown>)['gte'] = startOfDay ?? new Date(filters.date);
        (where['date'] as Record<string, unknown>)['lte'] = endOfDay ?? new Date(filters.date);
      } else {
        if (filters.startDate) {
          const start = startOfIstDay(new Date(filters.startDate));
          (where['date'] as Record<string, unknown>)['gte'] = start ?? new Date(filters.startDate);
        }
        if (filters.endDate) {
          const end = endOfIstDay(new Date(filters.endDate));
          (where['date'] as Record<string, unknown>)['lte'] = end ?? new Date(filters.endDate);
        }
      }
    }

    return where;
  }

  private async queueBackgroundOperations(
    appointment: AppointmentData,
    _context: AppointmentContext,
    operation: string = 'CREATE'
  ): Promise<void> {
    try {
      // Queue notification job using canonical JobType
      await this.queueService.addJob(
        JobType.NOTIFICATION,
        'APPOINTMENT_NOTIFICATION',
        {
          appointmentId: appointment.id,
          operation,
          context: _context,
        },
        {
          priority: (QueueService.PRIORITIES as { NORMAL: number }).NORMAL,
          delay: 0,
          attempts: 3,
        }
      );

      // Queue analytics job using canonical JobType
      await this.queueService.addJob(
        JobType.ANALYTICS,
        'APPOINTMENT_ANALYTICS',
        {
          appointmentId: appointment.id,
          operation,
          context: _context,
        },
        {
          priority: (QueueService.PRIORITIES as { LOW: number }).LOW,
          delay: 5000, // 5 second delay
          attempts: 2,
        }
      );
      // No longer queues APPOINTMENT_PROCESSING here: it was a stub (logged and returned
      // {success:true} without reading operation/appointmentId at all) enqueued at HIGH priority
      // on every single appointment create/update — pure queue throughput waste, nothing ever
      // depended on its result. Removed rather than inventing unspecified "processing" logic for
      // it; add it back with real behavior if a concrete need shows up.
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      void this.loggingService.log(
        LogType.SYSTEM,
        LogLevel.ERROR,
        `Failed to queue background operations: ${errorMessage}`,
        'CoreAppointmentService.queueBackgroundOperations',
        { error: errorMessage }
      );
      // Don't throw error as background operations shouldn't break main flow
    }
  }

  private async cancelAssociatedVideoSession(
    appointmentId: string,
    context: AppointmentContext
  ): Promise<void> {
    try {
      await this.databaseService.executeHealthcareWrite(
        async client => {
          const delegate = getVideoConsultationDelegate(client);
          await delegate.updateMany({
            where: { appointmentId, status: { not: 'CANCELLED' } },
            data: { status: 'CANCELLED' },
          });
        },
        {
          userId: context.userId,
          userRole: context.role,
          operation: 'CANCEL_APPOINTMENT',
          resourceType: 'videoConsultation',
          resourceId: appointmentId,
          clinicId: context.clinicId,
        }
      );

      await this.cacheService.del(`video_session:${appointmentId}`);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      void this.loggingService.log(
        LogType.SYSTEM,
        LogLevel.WARN,
        `Failed to cancel linked video session: ${errorMessage}`,
        'CoreAppointmentService.cancelAssociatedVideoSession',
        {
          appointmentId,
          error: errorMessage,
        }
      );
    }
  }

  /**
   * Tag sets only (SMEMBERS + DEL), never a keyspace SCAN: this runs on every create / update /
   * cancel. The clinic's appointment lists (HTTP interceptor and service level), the detail of
   * the appointment, the doctor availability grids and this clinic's metrics are all registered
   * in these tags when they are written. The previous globs (`*clinic:<id>:appointments:*`,
   * `healthcare:appointment:*` for every clinic, ...) walked the whole keyspace per write.
   */
  private async invalidateAppointmentCache(
    clinicId: string,
    appointmentId?: string
  ): Promise<void> {
    try {
      await this.cacheService.invalidateCollectionTags(
        [
          'appointments',
          'clinic_appointments',
          'doctor_availability',
          appointmentMetricsTag(clinicId),
          ...(appointmentId ? [`appointment:${appointmentId}`] : []),
        ],
        clinicId
      );

      await this.eventService.emit('doctor.availability.changed', {
        clinicId,
        source: 'CoreAppointmentService.invalidateAppointmentCache',
        timestamp: nowIso(),
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      void this.loggingService.log(
        LogType.SYSTEM,
        LogLevel.ERROR,
        `Failed to invalidate cache: ${errorMessage}`,
        'CoreAppointmentService.invalidateAppointmentCache',
        { error: errorMessage }
      );
    }
  }

  private getISTDateAndTime(date: Date): { date: string; time: string } {
    const istDate = new Intl.DateTimeFormat('en-CA', {
      timeZone: IST_TIMEZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date);

    const istTime = new Intl.DateTimeFormat('en-GB', {
      timeZone: IST_TIMEZONE,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(date);

    return { date: istDate, time: istTime };
  }

  private resolveAppointmentDateTime(createDto: CreateAppointmentDto): Date {
    const appointmentDateValue = String(createDto.appointmentDate || '').trim();
    const slotTimeValue = String(
      (createDto as CreateAppointmentDto & { time?: string }).time || ''
    ).trim();

    if (appointmentDateValue && appointmentDateValue.includes('T')) {
      const parsed = new Date(appointmentDateValue);
      if (!Number.isNaN(parsed.getTime())) {
        return parsed;
      }
    }

    if (appointmentDateValue && /^\d{4}-\d{2}-\d{2}$/.test(appointmentDateValue)) {
      const parsed = parseIstDateTime(appointmentDateValue, slotTimeValue);
      if (parsed) {
        return parsed;
      }
    }

    const parsed = new Date(appointmentDateValue);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }

    return new Date();
  }

  private calculateAppointmentMetrics(
    appointments: AppointmentData[],
    _dateRange: { from: Date; to: Date }
  ): CoreAppointmentMetrics {
    const totalAppointments = appointments.length;
    const statusCounts: Record<string, number> = {};
    const priorityCounts: Record<string, number> = {};
    let totalDuration = 0;
    let completedCount = 0;
    let _cancelledCount = 0;
    let noShowCount = 0;

    appointments.forEach(appointment => {
      // Count by status
      statusCounts[appointment.status] = (statusCounts[appointment.status] || 0) + 1;

      // Count by priority
      const appointmentWithPriority = appointment as { priority?: string };
      if (appointmentWithPriority.priority) {
        priorityCounts[appointmentWithPriority.priority] =
          (priorityCounts[appointmentWithPriority.priority] || 0) + 1;
      }

      // Calculate duration
      if (appointment.duration) {
        totalDuration += appointment.duration;
      }

      // Count specific statuses
      if (appointment.status === 'COMPLETED') completedCount++;
      if (appointment.status === 'CANCELLED') _cancelledCount++;
      if (appointment.status === 'NO_SHOW') noShowCount++;
    });

    const averageDuration = totalDuration > 0 ? totalDuration / totalAppointments : 0;
    const completionRate = totalAppointments > 0 ? (completedCount / totalAppointments) * 100 : 0;
    const noShowRate = totalAppointments > 0 ? (noShowCount / totalAppointments) * 100 : 0;

    return {
      totalAppointments,
      appointmentsByStatus: statusCounts,
      appointmentsByPriority: priorityCounts,
      averageDuration,
      conflictResolutionRate: 0, // Would be calculated from conflict resolution service
      noShowRate,
      completionRate,
      averageWaitTime: 0, // Would be calculated from queue service
      queueEfficiency: 0, // Would be calculated from queue service
    };
  }

  private async hipaaAuditLog(
    action: string,
    context: AppointmentContext,
    details: unknown
  ): Promise<void> {
    try {
      await this.loggingService.log(
        LogType.AUDIT,
        LogLevel.INFO,
        `HIPAA Audit: ${action}`,
        'CoreAppointmentService',
        {
          action,
          userId: context.userId,
          role: context.role,
          clinicId: context.clinicId,
          timestamp: nowIso(),
          ...(details as Record<string, unknown>),
          compliance: {
            hipaa: true,
            phiAccessed: true,
            auditTrail: true,
          },
        }
      );
    } catch (_error) {
      // Silent failure for audit logging - already in error handling
      void this.loggingService.log(
        LogType.SYSTEM,
        LogLevel.ERROR,
        `Failed to log HIPAA audit: ${_error instanceof Error ? _error.message : 'Unknown error'}`,
        'CoreAppointmentService.hipaaAuditLog',
        { error: _error instanceof Error ? _error.message : String(_error) }
      );
      // Don't throw _error as audit logging failure shouldn't break the main operation
    }
  }

  /**
   * Get doctor availability for a specific date
   */
  async getDoctorAvailability(
    doctorId: string,
    date: string,
    _context?: AppointmentContext
  ): Promise<unknown> {
    try {
      type SessionWindow = { start: string; end: string };
      const isRecord = (value: unknown): value is Record<string, unknown> =>
        typeof value === 'object' && value !== null && !Array.isArray(value);
      const normalizeTime = (value: unknown): string | null => {
        if (typeof value !== 'string') return null;
        const trimmed = value.trim();
        const match = /^(\d{1,2}):(\d{2})$/.exec(trimmed);
        if (!match) return null;
        const h = Number(match[1]);
        const m = Number(match[2]);
        if (!Number.isFinite(h) || !Number.isFinite(m) || h < 0 || h > 23 || m < 0 || m > 59) {
          return null;
        }
        return `${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}`;
      };
      const extractSessions = (value: unknown): SessionWindow[] => {
        if (!value) return [];
        if (Array.isArray(value)) {
          return value
            .map(item => {
              if (!isRecord(item)) return null;
              const start = normalizeTime(item['start']);
              const end = normalizeTime(item['end']);
              if (!start || !end) return null;
              return { start, end };
            })
            .filter((x): x is SessionWindow => !!x);
        }
        if (isRecord(value)) {
          const start = normalizeTime(value['start']);
          const end = normalizeTime(value['end']);
          if (start && end) return [{ start, end }];
        }
        return [];
      };
      const extractDaySessions = (raw: unknown, dayName: string): SessionWindow[] => {
        // Location hours are stored as a JSON string (PUT .../working-hours): read them as JSON.
        let value = raw;
        if (typeof value === 'string') {
          try {
            value = JSON.parse(value) as unknown;
          } catch {
            return [];
          }
        }
        if (!value) return [];
        if (isRecord(value) && dayName in value) {
          return extractSessions(value[dayName]);
        }
        return extractSessions(value);
      };

      const defaultWorkingHours = { ...LEGACY_DEFAULT_WORKING_HOURS };
      const workingHours = { ...defaultWorkingHours };
      let sessionWindows: SessionWindow[] = [];
      // Slot grid step = the visit length of the requested type (clinic setting, defaults
      // in-person 3 min / video 15 min until the clinic settings are read below).
      let slotDuration = visitMinutesForType(
        resolveClinicVisitDurations(undefined),
        _context?.appointmentType
      );
      let clinicPaused = false;
      let doctorPaused = false;
      let emergencyOnly = false;
      let generalConsultationEnabled = true;
      let videoConsultationEnabled = true;
      let pauseReason = '';
      let videoCallWindow: { start: string; end: string } | null = null;
      const dayName = new Intl.DateTimeFormat('en-US', {
        timeZone: IST_TIMEZONE,
        weekday: 'long',
      })
        .format(new Date(`${date}T00:00:00.000+05:30`))
        .toLowerCase();

      // Check doctor-clinic association and specific location availability
      if (_context?.clinicId) {
        try {
          const doctorClinic = await this.databaseService.executeHealthcareRead(async client => {
            const typedClient = client as unknown as PrismaTransactionClientWithDelegates & {
              doctorClinic: { findUnique: (args: PrismaDelegateArgs) => Promise<unknown> };
              clinic: { findUnique: (args: PrismaDelegateArgs) => Promise<unknown> };
            };
            const association = await typedClient.doctorClinic.findUnique({
              where: {
                doctorId_clinicId: {
                  doctorId,
                  clinicId: _context.clinicId,
                },
              } as PrismaDelegateArgs,
              include: {
                doctor: { select: { workingHours: true, isAvailable: true } },
                location: { select: { id: true, workingHours: true } },
              } as PrismaDelegateArgs,
            } as PrismaDelegateArgs);

            const clinic = await typedClient.clinic.findUnique({
              where: { id: _context.clinicId } as PrismaDelegateArgs,
              select: { settings: true } as PrismaDelegateArgs,
            } as PrismaDelegateArgs);

            // The visit's own location decides its closed weekdays (same as the booking check).
            const requestedLocation =
              _context.locationId && _context.appointmentType !== 'VIDEO_CALL'
                ? await (
                    client as unknown as {
                      clinicLocation: {
                        findFirst: (args: PrismaDelegateArgs) => Promise<unknown>;
                      };
                    }
                  ).clinicLocation.findFirst({
                    where: {
                      id: _context.locationId,
                      clinicId: _context.clinicId,
                    } as PrismaDelegateArgs,
                    select: { workingHours: true } as PrismaDelegateArgs,
                  } as PrismaDelegateArgs)
                : null;

            return { association, clinic, requestedLocation };
          });

          const associationData = doctorClinic as {
            association?: {
              locationId: string | null;
              startTime: Date | null;
              endTime: Date | null;
              doctor?: { workingHours?: unknown; isAvailable?: boolean } | null;
              location?: { workingHours?: unknown } | null;
            } | null;
            clinic?: { settings?: unknown } | null;
            requestedLocation?: { workingHours?: unknown } | null;
          } | null;

          const association = associationData?.association;
          const clinicSettings = isRecord(associationData?.clinic?.settings)
            ? associationData?.clinic?.settings
            : {};
          const appointmentSettings = isRecord(clinicSettings['appointmentSettings'])
            ? clinicSettings['appointmentSettings']
            : {};
          videoCallWindow = this.extractVideoCallWindow(appointmentSettings);
          const holidayClosures = this.extractHolidayClosures(appointmentSettings);
          const clinicOpdControls = isRecord(appointmentSettings['opdControls'])
            ? appointmentSettings['opdControls']
            : isRecord(appointmentSettings['opdControl'])
              ? appointmentSettings['opdControl']
              : {};
          const doctorControlMap = isRecord(appointmentSettings['doctorConsultationControls'])
            ? appointmentSettings['doctorConsultationControls']
            : {};
          const doctorControl = isRecord(doctorControlMap[doctorId])
            ? doctorControlMap[doctorId]
            : {};

          // Same resolution as the booking (visit-duration.util), so every offered slot books.
          slotDuration = visitMinutesForType(
            resolveClinicVisitDurations(clinicSettings),
            _context?.appointmentType
          );
          clinicPaused = Boolean(
            clinicOpdControls['isOpdPaused'] ?? clinicOpdControls['clinicPaused'] ?? false
          );
          doctorPaused = Boolean(doctorControl['isPaused'] ?? doctorControl['paused'] ?? false);
          emergencyOnly = Boolean(
            clinicOpdControls['emergencyOnly'] ?? doctorControl['emergencyOnly'] ?? false
          );
          // Clinic switch AND doctor override (an override never re-enables a clinic "off"):
          // the same resolution the booking enforces (isConsultationTypeEnabled).
          ({ generalConsultationEnabled, videoConsultationEnabled } = resolveConsultationControls(
            clinicSettings,
            doctorId
          ));
          pauseReason =
            (typeof doctorControl['pauseReason'] === 'string'
              ? doctorControl['pauseReason']
              : '') ||
            (typeof clinicOpdControls['pauseReason'] === 'string'
              ? clinicOpdControls['pauseReason']
              : '');

          if (association?.doctor?.isAvailable === false) {
            doctorPaused = true;
          }

          if (association) {
            // If doctor is assigned to a specific location, satisfy strict location requirement
            if (
              _context?.appointmentType !== 'VIDEO_CALL' &&
              _context.locationId &&
              association.locationId &&
              association.locationId !== _context.locationId
            ) {
              return {
                doctorId,
                date,
                available: false,
                availableSlots: [],
                bookedSlots: [],
                workingHours,
                restrictions: {
                  clinicPaused,
                  doctorPaused: true,
                  emergencyOnly,
                  generalConsultationEnabled,
                  videoConsultationEnabled,
                  reason: 'Doctor is not available at this location',
                },
                message: 'Doctor is not available at this location',
              };
            }

            if (holidayClosures.has(date)) {
              return {
                doctorId,
                date,
                available: false,
                availableSlots: [],
                bookedSlots: [],
                workingHours,
                restrictions: {
                  clinicPaused,
                  doctorPaused,
                  emergencyOnly,
                  generalConsultationEnabled,
                  videoConsultationEnabled,
                  reason: 'Clinic is closed on this holiday',
                },
                message: 'Clinic is closed on this holiday',
              };
            }

            // Closed weekday (clinic working days, location per-day hours): no slot is offered on
            // a day the booking would refuse.
            const workingDay = resolveDayBookability({
              dateKey: date,
              clinicSettings,
              locationWorkingHours:
                _context?.appointmentType === 'VIDEO_CALL'
                  ? null
                  : (associationData?.requestedLocation?.workingHours ??
                    association.location?.workingHours),
            });
            if (!workingDay.open) {
              return {
                doctorId,
                date,
                available: false,
                availableSlots: [],
                bookedSlots: [],
                workingHours,
                restrictions: {
                  clinicPaused,
                  doctorPaused,
                  emergencyOnly,
                  generalConsultationEnabled,
                  videoConsultationEnabled,
                  reason: workingDay.message,
                },
                message: workingDay.message,
              };
            }

            // Holidays / closures / approved doctor leave from the clinic_holidays table.
            const calendarClosure = await this.readCalendarClosure(
              _context.clinicId,
              doctorId,
              date,
              _context?.appointmentType === 'VIDEO_CALL' ? null : (_context.locationId ?? null)
            );
            if (calendarClosure.closed) {
              const reason = calendarClosure.reason ?? 'Clinic is closed on this day';
              return {
                doctorId,
                date,
                available: false,
                availableSlots: [],
                bookedSlots: [],
                workingHours,
                restrictions: {
                  clinicPaused,
                  doctorPaused,
                  emergencyOnly,
                  generalConsultationEnabled,
                  videoConsultationEnabled,
                  reason,
                },
                message: reason,
              };
            }

            // Dated OPD-window override for this exact day (dynamic availability, L1). An
            // explicit "closed for the day" ([] sessions) is handled right here — before the
            // paused-flag check below — so it closes the day even when the clinic OPD happens
            // to be paused. A shrunken window (sessions non-empty) is applied further down in
            // the cascade: it replaces the doctor's own weekly blocks, but location / clinic
            // windows still take precedence exactly as they do for the weekly schedule, and a
            // paused day still suppresses it. The lookup fails open (null = no override), so
            // with no override this path is byte-for-byte today's behavior. See
            // day-availability.util.
            const dayOverride = await readDayOverrideForDay(
              this.databaseService,
              _context.clinicId,
              doctorId,
              date,
              _context?.appointmentType === 'VIDEO_CALL' ? null : (_context.locationId ?? null)
            );
            if (dayOverride && dayOverride.sessions.length === 0) {
              const dayClosedMessage = dayOverride.reason
                ? `The doctor is unavailable on this day: ${dayOverride.reason}`
                : 'The doctor is unavailable on this day';
              return {
                doctorId,
                date,
                available: false,
                availableSlots: [],
                bookedSlots: [],
                workingHours,
                restrictions: {
                  clinicPaused,
                  doctorPaused,
                  emergencyOnly,
                  generalConsultationEnabled,
                  videoConsultationEnabled,
                  reason: dayClosedMessage,
                },
                message: dayClosedMessage,
              };
            }

            if (
              clinicPaused ||
              doctorPaused ||
              (!generalConsultationEnabled && !videoConsultationEnabled)
            ) {
              return {
                doctorId,
                date,
                available: false,
                availableSlots: [],
                bookedSlots: [],
                workingHours,
                restrictions: {
                  clinicPaused,
                  doctorPaused,
                  emergencyOnly,
                  generalConsultationEnabled,
                  videoConsultationEnabled,
                  reason: pauseReason || 'Consultation is currently paused',
                },
                message:
                  pauseReason ||
                  (clinicPaused
                    ? 'Clinic OPD is temporarily paused'
                    : doctorPaused
                      ? 'Doctor consultation is temporarily paused'
                      : 'Consultation is currently disabled'),
              };
            }

            // The requested kind alone is switched off (the other is still bookable): offer no
            // slot for it, so the grid never shows a time the booking would refuse.
            const requestedKind = isVideoCallAppointmentType(_context?.appointmentType)
              ? 'VIDEO'
              : isInPersonAppointmentType(_context?.appointmentType)
                ? 'IN_PERSON'
                : null;
            if (
              requestedKind &&
              !isConsultationKindEnabled(
                { generalConsultationEnabled, videoConsultationEnabled },
                requestedKind
              )
            ) {
              const disabledMessage = consultationDisabledMessage(requestedKind);
              return {
                doctorId,
                date,
                available: false,
                availableSlots: [],
                bookedSlots: [],
                workingHours,
                restrictions: {
                  clinicPaused,
                  doctorPaused,
                  emergencyOnly,
                  generalConsultationEnabled,
                  videoConsultationEnabled,
                  reason: disabledMessage,
                },
                message: disabledMessage,
              };
            }

            const locationSessions = extractDaySessions(
              association.location?.workingHours,
              dayName
            );
            // Dated override (when it has sessions) replaces the doctor's own weekly blocks for
            // this date; the cascade order is otherwise unchanged — location / clinic windows
            // still take precedence exactly as they do for the weekly schedule, and an
            // override with no blocks already returned the "unavailable" day above.
            const overrideSessions = dayOverride
              ? extractSessions(dayOverride.sessions as unknown)
              : [];
            const doctorSessions =
              dayOverride && dayOverride.sessions.length > 0
                ? overrideSessions
                : extractDaySessions(association.doctor?.workingHours, dayName);
            const clinicSessions = extractDaySessions(
              appointmentSettings['operatingWindowsByDay'],
              dayName
            );
            const hasJsonSchedule =
              !!association.location?.workingHours ||
              !!association.doctor?.workingHours ||
              isRecord(appointmentSettings['operatingWindowsByDay']);

            // Update working hours if defined - extract HH:mm using IST to avoid UTC shifts
            const timeFormatOptions = {
              timeZone: IST_TIMEZONE,
              hour: '2-digit',
              minute: '2-digit',
              hour12: false,
            } as const;
            if (association.startTime) {
              workingHours.start = new Intl.DateTimeFormat('en-US', timeFormatOptions).format(
                new Date(association.startTime)
              );
            }
            if (association.endTime) {
              workingHours.end = new Intl.DateTimeFormat('en-US', timeFormatOptions).format(
                new Date(association.endTime)
              );
            }

            const legacySession = [{ start: workingHours.start, end: workingHours.end }];
            // Slots sit inside EVERY configured layer (location hours, clinic windows, the
            // doctor's hours or dated override). Empty location/clinic windows mean "not set";
            // a doctor whose stored schedule has no block that weekday is off that day.
            const doctorLayer =
              dayOverride && dayOverride.sessions.length > 0
                ? overrideSessions
                : association.doctor?.workingHours
                  ? doctorSessions
                  : null;
            const intersected = intersectSessionLayers([
              locationSessions.length > 0 ? locationSessions : null,
              clinicSessions.length > 0 ? clinicSessions : null,
              doctorLayer,
            ]);
            sessionWindows = intersected ?? (hasJsonSchedule ? [] : legacySession);

            // For VIDEO_CALL appointments with a configured videoCallWindow that falls
            // OUTSIDE the session windows, add videoCallWindow as a separate valid session.
            // This allows video appointments to be booked during the clinic's video hours
            // even when the doctor's regular session hours don't cover that window.
            if (_context?.appointmentType === 'VIDEO_CALL' && videoCallWindow) {
              const vwStart = this.timeToMinutes(videoCallWindow.start);
              const vwEnd = this.timeToMinutes(videoCallWindow.end);
              const covered = sessionWindows.some(w => {
                const s = this.timeToMinutes(w.start);
                const e = this.timeToMinutes(w.end);
                return s <= vwStart && e >= vwEnd;
              });
              if (!covered && vwStart < vwEnd) {
                sessionWindows.push({ start: videoCallWindow.start, end: videoCallWindow.end });
              }
            }

            if (sessionWindows.length === 0 && hasJsonSchedule) {
              return {
                doctorId,
                date,
                available: false,
                availableSlots: [],
                bookedSlots: [],
                workingHours,
                restrictions: {
                  clinicPaused,
                  doctorPaused,
                  emergencyOnly,
                  generalConsultationEnabled,
                  videoConsultationEnabled,
                  reason: 'Clinic is closed on this day',
                },
                message: 'Clinic is closed on this day',
              };
            }
          }
        } catch (e) {
          // Fallback to defaults if check fails
          void this.loggingService.log(
            LogType.SYSTEM,
            LogLevel.WARN,
            `Failed to check doctor details for availability: ${e instanceof Error ? e.message : String(e)}`,
            'CoreAppointmentService.getDoctorAvailability'
          );
        }
      }

      if (sessionWindows.length === 0) {
        sessionWindows = [{ start: defaultWorkingHours.start, end: defaultWorkingHours.end }];
      }

      // Build a precise day-boundary filter so only appointments on THIS date in IST count
      // Use IST offset (+05:30) to define the exact start and end of the day in that timezone
      const dayStart = new Date(`${date}T00:00:00.000+05:30`);
      const dayEnd = new Date(`${date}T23:59:59.999+05:30`);

      // Only the slot columns are read: the grid needs type/time/duration (status for the log),
      // not the patient/doctor/location relations of the list query. On a busy day (hundreds of
      // visits) this runs on every slot-grid load and inside every booking.
      const appointmentsResult = await this.databaseService.executeHealthcareRead(async client => {
        const delegate = client['appointment'] as unknown as {
          findMany: (args: PrismaDelegateArgs) => Promise<unknown[]>;
        };
        return await delegate.findMany({
          where: {
            doctorId,
            ...(_context?.clinicId && { clinicId: _context.clinicId }),
            // Filter to only active appointments on the requested date.
            // Cancelled/Completed/No-show/Expired appointments free up the slot.
            date: { gte: dayStart, lte: dayEnd },
            status: { notIn: [...SLOT_FREEING_STATUSES] },
          },
          select: { id: true, type: true, time: true, duration: true, status: true },
        } as PrismaDelegateArgs);
      });

      // Ensure appointments is an array
      // findAppointmentsSafe should return AppointmentWithRelations[], but handle edge cases
      type AppointmentItem = Record<string, unknown> & {
        id?: string;
        type?: string;
        time?: string;
        duration?: string | number;
        status?: string;
      };
      let appointments: AppointmentItem[] = [];
      if (Array.isArray(appointmentsResult)) {
        appointments = appointmentsResult as unknown as AppointmentItem[];
      } else if (
        appointmentsResult &&
        typeof appointmentsResult === 'object' &&
        'data' in appointmentsResult
      ) {
        const data = (appointmentsResult as { data: unknown }).data;
        appointments = Array.isArray(data) ? (data as AppointmentItem[]) : [];
      }

      // A doctor may hold a video visit and an in-clinic visit in the same slot, so only
      // appointments of the requested kind occupy it (every non-video type is in-clinic). The
      // booking and reschedule checks apply the same rule.
      const requestedSlotKind = appointmentSlotKind(_context?.appointmentType);
      appointments = appointments.filter(
        apt => appointmentSlotKind(apt.type) === requestedSlotKind
      );
      const occupiedSlots = appointments.map(apt => ({
        id: String(apt.id ?? ''),
        type: apt.type ?? null,
        time: apt.time ?? null,
        duration: Number(apt.duration) || null,
      }));

      // DEBUG: Log appointments for video slots issue
      void this.loggingService.log(
        LogType.BUSINESS,
        LogLevel.INFO,
        `[getDoctorAvailability] Appointments query result for doctor ${doctorId} on ${date}`,
        'CoreAppointmentService.getDoctorAvailability',
        {
          appointmentsCount: appointments.length,
          appointmentsTimes: appointments.slice(0, 20).map(a => ({
            time: a.time,
            duration: a.duration,
            status: a.status,
          })),
          isToday:
            new Intl.DateTimeFormat('en-CA', { timeZone: IST_TIMEZONE }).format(new Date()) ===
            date,
        }
      );

      // Generate time slots based on working hours
      const timeSlots = [];
      const slotsByTime = new Map<
        string,
        { time: string; available: boolean; appointmentId?: string | null }
      >();
      const validSessions = sessionWindows
        .map(window => {
          const [startHour, startMinute] = window.start.split(':').map(Number);
          const [endHour, endMinute] = window.end.split(':').map(Number);
          const startMinutes = (startHour || 0) * 60 + (startMinute || 0);
          const endMinutes = (endHour || 0) * 60 + (endMinute || 0);
          if (!Number.isFinite(startMinutes) || !Number.isFinite(endMinutes)) {
            return null;
          }
          return { ...window, startMinutes, endMinutes };
        })
        .filter((w): w is SessionWindow & { startMinutes: number; endMinutes: number } => !!w);

      if (validSessions.length === 0) {
        validSessions.push({
          start: defaultWorkingHours.start,
          end: defaultWorkingHours.end,
          startMinutes: 11 * 60,
          endMinutes: 23 * 60 + 59,
        });
      }

      const earliestStart = Math.min(...validSessions.map(x => x.startMinutes));
      const latestEnd = Math.max(...validSessions.map(x => x.endMinutes));
      workingHours.start = `${Math.floor(earliestStart / 60)
        .toString()
        .padStart(2, '0')}:${(earliestStart % 60).toString().padStart(2, '0')}`;
      workingHours.end = `${Math.floor(latestEnd / 60)
        .toString()
        .padStart(2, '0')}:${(latestEnd % 60).toString().padStart(2, '0')}`;

      for (const window of validSessions) {
        for (
          let currentMinutes = window.startMinutes;
          currentMinutes + slotDuration <= window.endMinutes;
          currentMinutes += slotDuration
        ) {
          const hour = Math.floor(currentMinutes / 60);
          const minute = currentMinutes % 60;

          const time = `${hour.toString().padStart(2, '0')}:${minute.toString().padStart(2, '0')}`;

          if (_context?.appointmentType === 'VIDEO_CALL' && videoCallWindow) {
            if (!this.isSlotWithinWindow(time, slotDuration, videoCallWindow)) {
              // Skip slots outside video call window
              continue;
            }
          }

          // Booked when an appointment of the same kind overlaps [slot, slot + visit length); a row
          // without a duration occupies one visit length (same rule as the booking check).
          const isBooked = isSlotTaken(
            occupiedSlots,
            requestedSlotKind,
            currentMinutes,
            slotDuration,
            slotDuration
          );

          // Mark slot as unavailable if an appointment of the same kind holds it
          // Video filtering happens earlier - if we reach here, slot is within video window
          if (isBooked) {
            slotsByTime.set(time, {
              time,
              available: false,
              appointmentId: null,
            });
            continue;
          }

          // 3. For today's availability, filter out slots that have already passed
          const dateParts = date.split('-');
          const now = new Date();

          const requestedDateKey = [dateParts[0], dateParts[1], dateParts[2]]
            .map((part, index) =>
              index === 0 ? String(part || '2000') : String(part || '01').padStart(2, '0')
            )
            .join('-');
          const isToday = requestedDateKey === formatDateKeyInIST(now);

          if (isToday) {
            // Calculate current minutes in IST explicitly
            const istTimeOptions = {
              timeZone: IST_TIMEZONE,
              hour: '2-digit',
              minute: '2-digit',
              hour12: false,
            } as const;
            const istTimeParts = new Intl.DateTimeFormat('en-US', istTimeOptions).format(now);
            const [currentHourStr, currentMinuteStr] = istTimeParts.split(':');
            const currentHour = parseInt(currentHourStr || '0', 10);
            const currentMinute = parseInt(currentMinuteStr || '0', 10);
            const totalCurrentMinutes = currentHour * 60 + currentMinute;

            // For same-day booking, only hide slots that are already in the past.
            if (currentMinutes < totalCurrentMinutes) {
              slotsByTime.set(time, {
                time,
                available: false,
                appointmentId: null,
              });
              continue;
            }
          }

          slotsByTime.set(time, {
            time,
            available: true,
            appointmentId: null,
          });
        }
      }
      timeSlots.push(
        ...Array.from(slotsByTime.values()).sort((a, b) => a.time.localeCompare(b.time))
      );

      // Log availability details for debugging video slots issue
      void this.loggingService.log(
        LogType.BUSINESS,
        LogLevel.INFO,
        `[getDoctorAvailability] Video slots analysis for doctor ${doctorId} on ${date}`,
        'CoreAppointmentService.getDoctorAvailability',
        {
          appointmentType: _context?.appointmentType,
          slotDuration,
          videoCallWindow,
          workingSessions: validSessions.map(w => ({ start: w.start, end: w.end })),
          earliestStart,
          latestEnd,
          validSessionCount: validSessions.length,
          totalSlotsGenerated: slotsByTime.size,
          availableSlots: timeSlots.filter(slot => slot.available).length,
          bookedSlots: timeSlots.filter(slot => !slot.available).length,
          bookedAppointmentCount: appointments.length,
          allSlotTimes: Array.from(slotsByTime.keys()),
        }
      );

      return {
        doctorId,
        date,
        available: timeSlots.some(slot => slot.available),
        availableSlots: timeSlots.filter(slot => slot.available).map(slot => slot.time),
        bookedSlots: timeSlots.filter(slot => !slot.available).map(slot => slot.time),
        workingHours,
        workingSessions: validSessions.map(({ start, end }) => ({ start, end })),
        videoCallWindow,
        slotDuration,
        restrictions: {
          clinicPaused,
          doctorPaused,
          emergencyOnly,
          generalConsultationEnabled,
          videoConsultationEnabled,
          reason: pauseReason || '',
        },
        message: timeSlots.some(slot => slot.available)
          ? 'Doctor has available slots'
          : 'Doctor is fully booked for this date',
      };
    } catch (_error) {
      void this.loggingService.log(
        LogType.SYSTEM,
        LogLevel.ERROR,
        `Failed to get doctor availability: ${_error instanceof Error ? _error.message : 'Unknown error'}`,
        'CoreAppointmentService.getDoctorAvailability',
        { error: _error instanceof Error ? _error.message : String(_error) }
      );
      throw _error;
    }
  }

  /**
   * Booking-side working-day check (clinic `workingDays` setting, the location's per-day hours,
   * holiday dates in the settings). A failed lookup falls back to the clinic default days
   * (Mon-Fri), the rule that applied before the setting existed.
   */
  private async resolveBookableDay(
    clinicId: string,
    dateKey: string,
    locationId: string | null
  ): Promise<DayBookability> {
    let clinicSettings: unknown = undefined;
    let locationWorkingHours: unknown = undefined;
    try {
      const loaded = await this.databaseService.executeHealthcareRead(async client => {
        const typed = client as unknown as {
          clinic: { findUnique: (args: PrismaDelegateArgs) => Promise<unknown> };
          clinicLocation: { findFirst: (args: PrismaDelegateArgs) => Promise<unknown> };
        };
        const clinic = (await typed.clinic.findUnique({
          where: { id: clinicId } as PrismaDelegateArgs,
          select: { settings: true } as PrismaDelegateArgs,
        } as PrismaDelegateArgs)) as { settings?: unknown } | null;
        const location = locationId
          ? ((await typed.clinicLocation.findFirst({
              where: { id: locationId, clinicId } as PrismaDelegateArgs,
              select: { workingHours: true } as PrismaDelegateArgs,
            } as PrismaDelegateArgs)) as { workingHours?: unknown } | null)
          : null;
        return { settings: clinic?.settings, workingHours: location?.workingHours };
      });
      clinicSettings = loaded.settings;
      locationWorkingHours = loaded.workingHours;
    } catch (error) {
      void this.loggingService.log(
        LogType.BUSINESS,
        LogLevel.WARN,
        `Working-day lookup failed, using the default working days: ${error instanceof Error ? error.message : String(error)}`,
        'CoreAppointmentService.resolveBookableDay',
        { clinicId, dateKey }
      );
    }
    return resolveDayBookability({
      dateKey,
      clinicSettings,
      locationWorkingHours,
      closedDateKeys: this.extractHolidayClosures(this.extractAppointmentSettings(clinicSettings)),
    });
  }

  private extractAppointmentSettings(settings: unknown): Record<string, unknown> {
    if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) {
      return {};
    }

    const record = settings as Record<string, unknown>;
    return typeof record['appointmentSettings'] === 'object' &&
      record['appointmentSettings'] !== null &&
      !Array.isArray(record['appointmentSettings'])
      ? (record['appointmentSettings'] as Record<string, unknown>)
      : record;
  }

  private normalizeTimeValue(value: unknown): string | null {
    if (typeof value !== 'string') {
      return null;
    }

    const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
    if (!match) {
      return null;
    }

    const hour = Number(match[1]);
    const minute = Number(match[2]);
    if (
      !Number.isFinite(hour) ||
      !Number.isFinite(minute) ||
      hour < 0 ||
      hour > 23 ||
      minute < 0 ||
      minute > 59
    ) {
      return null;
    }

    return `${hour.toString().padStart(2, '0')}:${minute.toString().padStart(2, '0')}`;
  }

  private extractVideoCallWindow(
    settings: Record<string, unknown>
  ): { start: string; end: string } | null {
    const rawWindow = settings['videoCallWindow'];
    if (typeof rawWindow !== 'object' || rawWindow === null || Array.isArray(rawWindow)) {
      return null;
    }

    const windowRecord = rawWindow as Record<string, unknown>;
    const start = this.normalizeTimeValue(windowRecord['start']);
    const end = this.normalizeTimeValue(windowRecord['end']);
    if (!start || !end) {
      return null;
    }

    const startMinutes = this.timeToMinutes(start);
    const endMinutes = this.timeToMinutes(end);
    if (endMinutes <= startMinutes) {
      return null;
    }

    return { start, end };
  }

  /**
   * Closure of `dayKey` from the clinic_holidays table (see clinic-closure.util). Fails open with a
   * warning: a lookup error must not take availability / booking down.
   */
  private async readCalendarClosure(
    clinicId: string,
    doctorId: string,
    dayKey: string,
    locationId: string | null
  ): Promise<ClosureDecision> {
    try {
      return await readClosureForDay(this.databaseService, clinicId, doctorId, {
        dayKey,
        locationId,
      });
    } catch (error) {
      void this.loggingService.log(
        LogType.BUSINESS,
        LogLevel.WARN,
        'Clinic holiday lookup failed; treating the day as open',
        'CoreAppointmentService.readCalendarClosure',
        {
          clinicId,
          doctorId,
          dayKey,
          error: error instanceof Error ? error.message : String(error),
        }
      );
      return { closed: false, reason: null };
    }
  }

  private extractHolidayClosures(settings: Record<string, unknown>): Set<string> {
    const rawClosures = settings['holidayClosures'];
    const closures = new Set<string>();

    const addDate = (value: unknown) => {
      if (typeof value !== 'string') {
        return;
      }

      const trimmed = value.trim();
      if (!trimmed) {
        return;
      }

      const normalized = this.normalizeDateValue(trimmed);
      if (normalized) {
        closures.add(normalized);
      }
    };

    if (Array.isArray(rawClosures)) {
      rawClosures.forEach(entry => {
        if (typeof entry === 'string') {
          addDate(entry);
          return;
        }

        if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
          const record = entry as Record<string, unknown>;
          addDate(record['date']);
        }
      });
    } else if (typeof rawClosures === 'string') {
      addDate(rawClosures);
    }

    const legacyHolidayDates = settings['holidayDates'];
    if (Array.isArray(legacyHolidayDates)) {
      legacyHolidayDates.forEach(addDate);
    } else if (typeof legacyHolidayDates === 'string') {
      addDate(legacyHolidayDates);
    }

    return closures;
  }

  private normalizeDateValue(value: string): string | null {
    const trimmed = value.trim();
    if (!trimmed) {
      return null;
    }

    const isoMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
    if (isoMatch) {
      const [, year, month, day] = isoMatch;
      return `${year}-${month}-${day}`;
    }

    const date = new Date(trimmed);
    if (Number.isNaN(date.getTime())) {
      return null;
    }

    const year = date.getFullYear();
    const month = `${date.getMonth() + 1}`.padStart(2, '0');
    const day = `${date.getDate()}`.padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  private timeToMinutes(value: string): number {
    const [hourRaw, minuteRaw] = value.split(':');
    const hour = Number(hourRaw);
    const minute = Number(minuteRaw);
    return (Number.isFinite(hour) ? hour : 0) * 60 + (Number.isFinite(minute) ? minute : 0);
  }

  private isSlotWithinWindow(
    slotTime: string,
    durationMinutes: number,
    window: { start: string; end: string }
  ): boolean {
    const slotStart = this.timeToMinutes(this.normalizeTimeValue(slotTime) ?? slotTime);
    const slotEnd = slotStart + Math.max(1, Number(durationMinutes) || 0);
    const windowStart = this.timeToMinutes(window.start);
    const windowEnd = this.timeToMinutes(window.end);
    return slotStart >= windowStart && slotEnd <= windowEnd;
  }

  // ─── Idempotent status transitions ──────────────────────────
  // At 10M-user scale, network retries on state transitions are
  // common (TCP RST, client reload, idempotency-key dedup). A naive
  // read-then-write that runs twice would re-stamp
  // `confirmationExpiresAt`, effectively resetting the patient's
  // countdown — a real correctness bug. We centralise the
  // CONFIRMED transition here as a single atomic compare-and-set
  // (`UPDATE ... WHERE status = $expected`) so retries are safe.
  //
  // Returns:
  //   - the post-update row on success
  //   - `null` when the row doesn't exist or has already moved
  //     past CONFIRMED (treated as a successful no-op, NOT an error)

  /**
   * Atomically transition an appointment to CONFIRMED.
   *
   * Only succeeds if the row is currently in one of
   * `expectedFromStatuses` (default `[SCHEDULED]`). If the row was
   * already CONFIRMED, the existing row is returned and no fields
   * are touched (idempotent — preserves the original confirmation
   * window). Any other status is rejected.
   *
   * NOTE: this uses Prisma's `updateMany` (which compiles to a
   * single SQL statement with a `WHERE status IN (...)` clause) so
   * the entire check-and-set happens atomically at the DB level.
   * Two concurrent retries cannot both win because the WHERE
   * clause prevents the second transition from matching.
   */
  async confirmAppointmentIdempotent(
    appointmentId: string,
    expectedFromStatuses: AppointmentStatus[] = [AppointmentStatus.SCHEDULED],
    auditContext: Record<string, unknown> = {}
  ): Promise<Appointment | null> {
    // Look up the appointment's scheduled date/time so we can compute
    // the join-window expiry relative to the appointment time, not
    // confirmation time. The previous `Date.now() + 5h` approach made
    // appointments confirmed early expire BEFORE the visit ever
    // started (e.g. 9 AM confirmation for a 5 PM slot would auto-expire
    // at 2 PM).
    const existing = await this.databaseService.findAppointmentsSafe({ id: appointmentId });
    const existingRow = existing[0] as
      | {
          date?: Date | string | null;
          time?: string | null;
          type?: string | null;
        }
      | undefined;

    let expiryTimestamp: Date;
    const windowMinutes = getVideoActiveWindowMinutes();

    if (existingRow?.date && existingRow?.time) {
      // date is a Date in DB; convert to YYYY-MM-DD, time is "HH:mm"
      const d = existingRow.date;
      const dateStr = formatDateKeyInIST(d);
      const timeStr = String(existingRow.time).padStart(5, '0').slice(0, 5);
      const scheduledStart = new Date(`${dateStr}T${timeStr}:00+05:30`);
      if (!Number.isNaN(scheduledStart.getTime())) {
        // The join window is centred on the appointment: it opens 15 min
        // before scheduled start and closes 5 hours after. The expiry
        // stamp marks the closing edge of that window.
        expiryTimestamp = new Date(scheduledStart.getTime() + windowMinutes * 60_000);
      } else {
        expiryTimestamp = new Date(Date.now() + windowMinutes * 60_000);
      }
    } else {
      expiryTimestamp = new Date(Date.now() + windowMinutes * 60_000);
    }

    // 1. Fast path: already CONFIRMED. Return the row without
    //    touching `confirmationExpiresAt` (idempotent — preserves
    //    the original countdown).
    const alreadyConfirmed = await this.databaseService.findAppointmentsSafe({
      id: appointmentId,
      status: AppointmentStatus.CONFIRMED,
    });

    if (alreadyConfirmed.length > 0) {
      // `findAppointmentsSafe` returns rows with relations, but our
      // `Appointment` alias is `AppointmentBase` — narrow to that.
      return alreadyConfirmed[0] as unknown as Appointment;
    }

    // 2. Atomic compare-and-set. `updateMany` with a where-clause
    //    is the entire correctness guarantee: retries from a stale
    //    read will simply not match and the update becomes a no-op
    //    returning `count = 0`.
    const transitioned = await this.databaseService.executeHealthcareWrite(
      async client => {
        // We use the raw prisma client here (via the transaction
        // wrapper) for `updateMany` with a NOT-status equality;
        // `updateAppointmentSafe` only supports equality `where`.
        return (await (
          client as unknown as {
            appointment: {
              updateMany: (args: {
                where: Record<string, unknown>;
                data: Record<string, unknown>;
              }) => Promise<{ count: number }>;
            };
          }
        ).appointment.updateMany({
          where: {
            id: appointmentId,
            status: { in: expectedFromStatuses as unknown as string[] },
          },
          data: {
            status: AppointmentStatus.CONFIRMED,
            confirmationExpiresAt: expiryTimestamp,
            updatedAt: new Date(),
          },
        })) as { count: number };
      },
      {
        userId: 'system',
        clinicId: '',
        resourceType: 'APPOINTMENT',
        operation: 'UPDATE',
        resourceId: appointmentId,
        userRole: 'system',
        details: {
          status: AppointmentStatus.CONFIRMED,
          ...auditContext,
          confirmationExpiresAt: expiryTimestamp.toISOString(),
          idempotent: true,
        },
      }
    );

    if (!transitioned.count) {
      // Row moved to a different terminal state (CANCELLED,
      // EXPIRED, COMPLETED) — caller decides whether to retry or
      // surface a domain error.
      return null;
    }

    // 3. Return the post-update row so callers don't need a second
    //    round trip.
    const postUpdate = await this.databaseService.findAppointmentsSafe({
      id: appointmentId,
    });

    return (postUpdate[0] as unknown as Appointment) ?? null;
  }
}
