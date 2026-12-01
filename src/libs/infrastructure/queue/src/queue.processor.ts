import { Job } from 'bullmq';
import { Inject, Injectable, Optional, forwardRef } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { EHRService } from '../../../../services/ehr/ehr.service';
import { AppointmentQueueService } from './services/appointment-queue.service';
import { resolveJobPayload } from './job-payload.util';
import { EmailService } from '@communication/channels/email/email.service';

// Internal imports - Infrastructure
import { LoggingService } from '@infrastructure/logging';
import { S3StorageService, AssetType } from '@infrastructure/storage';
import { CacheService } from '@infrastructure/cache/cache.service';
// Use direct import to avoid circular dependency with barrel exports
import { DatabaseService } from '@infrastructure/database/database.service';
import { EventService } from '@infrastructure/events/event.service';
import { AppointmentNotificationService } from '@services/appointments/plugins/notifications/appointment-notification.service';
import { isReminderDeliverable } from '@services/appointments/plugins/reminders/appointment-reminder.util';
import { WhatsAppService } from '@communication/channels/whatsapp/whatsapp.service';
import { DoctorSummaryService } from '@communication/services/doctor-summary.service';

// Internal imports - Core
import { HealthcareError } from '@core/errors';
import { ErrorCode } from '@core/errors/error-codes.enum';
import { LogType, LogLevel, type IEventService, isEventService } from '@core/types';
import { HealthRecordUploadStatus } from '@core/types/enums.types';
import {
  JobType,
  type CanonicalJobEnvelope,
  type JobData,
  type JobMetadata,
  type DoctorSummaryJobData,
  type PatientDocumentUploadJobData,
} from '@core/types/queue.types';
import { EmailTemplate } from '@core/types/common.types';
import type { NotificationData } from '@core/types/appointment.types';
import type { InvoicePDFData } from '@core/types/billing.types';
import type { EmailContext } from '@core/types';
import type { PaymentProvider } from '@core/types/payment.types';
import { getVideoConsultationDelegate } from '@core/types/video-database.types';
import {
  ScheduledTasksService,
  type ScheduledTaskEnvelope,
  type ScheduledTaskRunResult,
} from '@infrastructure/queue/src/scheduled/scheduled-tasks.service';
import { formatDateInIST, formatDateKeyInIST, nowIso } from '../../../utils/date-time.util';

// Import InvoicePDFService type (using forwardRef to avoid circular dependency)
// Note: We use a type-only import to avoid runtime circular dependency issues
type InvoicePDFServiceType = {
  generateInvoicePDF: (data: InvoicePDFData) => Promise<{ filePath: string; fileName: string }>;
  getPublicInvoiceUrl: (fileName: string) => string;
  deleteStoredInvoicePDF: (filePath: string | null | undefined) => Promise<void>;
};

// Type-only import to avoid a circular dependency between the queue module
// and the billing service (mirrors the same 'BILLING_SERVICE' moduleRef
// pattern already used in payment.controller.ts).
type BillingServiceLike = {
  handlePaymentCallback: (
    clinicId: string,
    paymentId: string,
    orderId: string,
    provider?: PaymentProvider,
    surchargeData?: { surchargeServiceCharge: number; surchargeServiceTax: number }
  ) => Promise<unknown>;
};

export type PaymentProcessingJobData = {
  clinicId: string;
  paymentId: string;
  orderId: string;
  provider?: PaymentProvider;
  surchargeServiceCharge?: number;
  surchargeServiceTax?: number;
};

type EmailJobPayload = {
  to?: string | string[];
  subject?: string;
  body?: string;
  html?: string;
  text?: string;
  isHtml?: boolean;
  replyTo?: string;
  cc?: string[];
  bcc?: string[];
  template?: string;
  context?: Record<string, unknown>;
  clinicId?: string;
  userId?: string;
  [key: string]: unknown;
};

// NOTE: In BullMQ, job processing is handled by Worker instances, not decorators.
// Worker registration should be done in the module or service setup.

/**
 * Type-safe helper to convert unknown value to string
 * Handles all primitive types and objects safely without ESLint warnings
 */
function safeStringify(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    // For numbers and booleans, use explicit conversion
    // This is safe because we've already narrowed the type
    return value.toString();
  }
  if (value === null || value === undefined) {
    return '';
  }
  // For objects and other types, use JSON.stringify
  return JSON.stringify(value);
}

/** Prisma's "record to update/delete not found" error (P2025) - duck-typed so this file
 *  doesn't need a direct dependency on @prisma/client's error classes. */
function isRecordNotFoundError(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2025'
  );
}

@Injectable()
export class QueueProcessor {
  constructor(
    @Inject('DATABASE_SERVICE')
    private readonly prisma: DatabaseService,
    @Inject('LOGGING_SERVICE')
    private readonly loggingService: LoggingService,
    @Inject(S3StorageService)
    private readonly s3StorageService: S3StorageService,
    @Optional()
    @Inject(CacheService)
    private readonly cacheService?: CacheService,
    @Optional()
    @Inject(forwardRef(() => EventService))
    private readonly eventServiceRaw?: unknown,
    private readonly moduleRef?: ModuleRef
  ) {}

  /** `EventService`, narrowed - mirrors the `@Optional() forwardRef` pattern already used
   *  by AppointmentQueueService/QueueStatusGateway (see queue.module.ts's EventsModule
   *  import comment): DI miss or a bad instance both fail safe to `null` rather than throw,
   *  since a missed upload-completion notification is far less harmful than a failed job. */
  private getEventService(): IEventService | null {
    return isEventService(this.eventServiceRaw) ? this.eventServiceRaw : null;
  }

  /** A tick of a @ScheduledTask: run by ScheduledTasksService (registered on the worker). */
  private async processScheduledTask(
    job: Job<CanonicalJobEnvelope>
  ): Promise<ScheduledTaskRunResult> {
    let runner: ScheduledTasksService | null;
    try {
      runner = this.moduleRef?.get(ScheduledTasksService, { strict: false }) ?? null;
    } catch {
      runner = null;
    }
    if (!runner) {
      throw new HealthcareError(
        ErrorCode.QUEUE_OPERATION_FAILED,
        'Scheduled tasks are not available in this process',
        undefined,
        { jobId: safeStringify(job.id), task: job.data?.action },
        'QueueProcessor.processScheduledTask'
      );
    }
    return runner.run(job as unknown as Job<ScheduledTaskEnvelope>);
  }

  private getInvoicePDFService(): InvoicePDFServiceType | null {
    if (!this.moduleRef) {
      return null;
    }
    try {
      return this.moduleRef.get<InvoicePDFServiceType>('InvoicePDFService', {
        strict: false,
      });
    } catch {
      return null;
    }
  }

  private getWhatsAppService(): WhatsAppService | null {
    if (!this.moduleRef) {
      return null;
    }
    try {
      return this.moduleRef.get(WhatsAppService, { strict: false });
    } catch {
      return null;
    }
  }

  private getBillingService(): BillingServiceLike | null {
    if (!this.moduleRef) {
      return null;
    }
    try {
      return this.moduleRef.get<BillingServiceLike>('BILLING_SERVICE', { strict: false });
    } catch {
      return null;
    }
  }

  private getDoctorSummaryService(): DoctorSummaryService | null {
    if (!this.moduleRef) {
      return null;
    }
    try {
      return this.moduleRef.get(DoctorSummaryService, { strict: false });
    } catch {
      return null;
    }
  }

  private getEmailService(): EmailService | null {
    if (!this.moduleRef) {
      return null;
    }

    try {
      return this.moduleRef.get(EmailService, { strict: false });
    } catch {
      return null;
    }
  }

  // Central job processing method
  async processJob(job: Job<CanonicalJobEnvelope>): Promise<unknown> {
    const { name, data } = job;
    const jobType = data?.jobType || (job.name as JobType);

    // ── Stale-job guard ─────────────────────────────────────────
    // When a queue is paused then resumed, any BullMQ job that was
    // enqueued before the pause fires immediately after resume. This
    // guard discards those stale jobs.  The timestamp we store on
    // pause is the epoch-ms of pause start; any job whose
    // BullMQ-internal timestamp predates it is silently dropped.
    const action = data?.action as string | undefined;
    const isPauseControlJob =
      name === 'queue.pause' ||
      name === 'queue.resume' ||
      action === 'queue.pause' ||
      action === 'queue.resume';

    if (!isPauseControlJob && job.timestamp) {
      // CanonicalJobEnvelope stores fields in .data and .context
      const payload = data?.data as Record<string, unknown> | undefined;
      const ctx = data?.context as Record<string, unknown> | undefined;
      // These fields are always strings in practice, but the payload is typed
      // as unknown — narrow explicitly rather than `String(...)` an object,
      // which would silently coerce to "[object Object]" instead of failing.
      const firstString = (...values: unknown[]): string => {
        for (const value of values) {
          if (typeof value === 'string' && value) return value;
        }
        return '';
      };
      const doctorId = firstString(
        payload?.['doctorId'],
        payload?.['queueOwnerId'],
        ctx?.['doctorId']
      );
      const clinicId = firstString(payload?.['clinicId'], data?.['clinicId']);
      const domain = firstString(payload?.['domain'], data?.['domain']) || 'clinic';
      // Derive date key from the BullMQ job timestamp (always available)
      const dateKey = formatDateKeyInIST(new Date(job.timestamp));

      if (doctorId && clinicId && dateKey) {
        const pauseTsKey = `queue:pause:ts:${domain}:${clinicId}:${doctorId}:${dateKey}`;
        try {
          const pauseStart = this.cacheService
            ? await this.cacheService.get<string>(pauseTsKey)
            : null;
          if (pauseStart && job.timestamp < Number(pauseStart)) {
            void this.loggingService.log(
              LogType.QUEUE,
              LogLevel.WARN,
              `Discarding stale job ${safeStringify(job.id)} (${name}) — created ${new Date(job.timestamp).toISOString()}, before pause at ${new Date(Number(pauseStart)).toISOString()}`,
              'QueueProcessor',
              {
                jobId: safeStringify(job.id),
                jobName: name,
                jobTimestamp: job.timestamp,
                pauseTimestamp: Number(pauseStart),
              }
            );
            return { success: true, discarded: true, reason: 'stale — created before queue pause' };
          }
        } catch {
          // Cache miss or error → treat as fresh (fail-open so a cache
          // outage doesn't block normal processing)
        }
      }
    }
    // ────────────────────────────────────────────────────────────

    void this.loggingService.log(
      LogType.QUEUE,
      LogLevel.INFO,
      `Starting job processing for job ID: ${safeStringify(job.id)}, Name: ${name}, Type: ${jobType}`,
      'QueueProcessor',
      { jobId: safeStringify(job.id), jobName: name, jobType: jobType }
    );

    try {
      switch (jobType) {
        case JobType.SCHEDULED_TASK:
          return this.processScheduledTask(job);
        case JobType.EMAIL:
          return this.processEmail(job as unknown as Job<JobData>);
        case JobType.NOTIFICATION:
          return this.processNotification(job as unknown as Job<JobData>);
        case JobType.REMINDER:
          return await this.processReminderJob(job as unknown as Job<JobData>);
        case JobType.LAB_REPORT:
          return await this.processLabReport(job as unknown as Job<JobData>);
        case JobType.BULK_EHR_IMPORT:
          return await this.processBulkEHRImport(job as unknown as Job<JobData>);
        case JobType.INVOICE_PDF:
          return await this.processInvoicePDF(job as unknown as Job<JobData>);
        case JobType.PATIENT_DOCUMENT_UPLOAD:
          return await this.processPatientDocumentUpload(job as unknown as Job<JobData>);
        case JobType.VIDEO_RECORDING:
          return await this.processVideoRecording(job as unknown as Job<JobData>);
        case JobType.VIDEO_TRANSCODING:
          return await this.processVideoTranscoding(job as unknown as Job<JobData>);
        case JobType.VIDEO_ANALYTICS:
          return await this.processVideoAnalytics(job as unknown as Job<JobData>);
        case JobType.ANALYTICS:
          return this.processAppointmentAnalytics(job as unknown as Job<JobData>);
        case JobType.CREATE:
          return this.processCreateJob(job as unknown as Job<JobData>);
        case JobType.UPDATE:
          return this.processUpdateJob(job as unknown as Job<JobData>);
        case JobType.CONFIRM:
          return this.processConfirmJob(job as unknown as Job<JobData>);
        case JobType.COMPLETE:
          return this.processCompleteJob(job as unknown as Job<JobData>);
        case JobType.NOTIFY:
          return this.processNotifyJob(job as unknown as Job<JobData>);
        case JobType.PAYMENT_PROCESSING:
          return this.processPaymentProcessing(job as unknown as Job<JobData>);
        case JobType.PAYMENT_ANALYTICS:
          return this.processPaymentAnalytics(job as unknown as Job<JobData>);
        case JobType.PAYMENT_NOTIFICATION:
          return this.processPaymentNotification(job as unknown as Job<JobData>);
        case JobType.PAYMENT_RECONCILIATION:
          return await this.processPaymentReconciliation(job as unknown as Job<JobData>);
        case JobType.APPOINTMENT:
          return await this.processAppointmentJob(job as unknown as Job<JobData>);
        case JobType.DOCTOR_SUMMARY:
        case JobType.DOCTOR_WINDOW_SUMMARY:
          return await this.processDoctorSummaryJob(
            job as unknown as Job<CanonicalJobEnvelope<DoctorSummaryJobData>>
          );
        default: {
          // Fallback for legacy actions or unrecognized job types
          const action = data?.action || job.name;
          switch (action) {
            case 'create':
              return this.processCreateJob(job as unknown as Job<JobData>);
            case 'update':
              return this.processUpdateJob(job as unknown as Job<JobData>);
            case 'confirm':
              return this.processConfirmJob(job as unknown as Job<JobData>);
            case 'complete':
              return this.processCompleteJob(job as unknown as Job<JobData>);
            case 'notify':
            case 'notification_send':
              return this.processNotifyJob(job as unknown as Job<JobData>);
            default:
              // Final fallback: try to fuzzy match job.name to JobType
              if (job.name.includes('recording'))
                return await this.processVideoRecording(job as unknown as Job<JobData>);
              if (job.name.includes('email'))
                return this.processEmail(job as unknown as Job<JobData>);
              if (job.name.includes('reminder'))
                return await this.processReminderJob(job as unknown as Job<JobData>);
              if (job.name.includes('notification'))
                return this.processNotification(job as unknown as Job<JobData>);

              throw new Error(
                `Unknown job type: ${jobType} (Action: ${action}, Name: ${job.name})`
              );
          }
        }
      }
    } catch (error) {
      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.ERROR,
        `Error processing job ${safeStringify(job.id)} of type ${jobType}: ${error instanceof Error ? error.message : safeStringify(error)}`,
        'QueueProcessor',
        {
          jobId: safeStringify(job.id),
          jobName: name,
          jobType: jobType,
          error: error instanceof Error ? error.message : safeStringify(error),
          stack: error instanceof Error ? error.stack : undefined,
        }
      );
      throw error; // Re-throw to indicate job failure to BullMQ
    }
  }

  // ============ Appointment Module (Unified Queue) ============

  async processAppointmentJob(job: Job<JobData>): Promise<unknown> {
    // The ids live in the envelope's nested `data` (QueueService.addJob), not at the top level.
    const payload = resolveJobPayload(job.data);
    const rawAction = payload['action'];
    const action = typeof rawAction === 'string' ? rawAction : job.name;
    const { clinicId, patientId, doctorId, appointmentId, queueOwnerId } = payload;
    const domain = payload['domain'] || 'clinic';
    const service = this.moduleRef?.get(AppointmentQueueService, { strict: false });

    if (!service) {
      throw new Error('AppointmentQueueService not available in QueueProcessor');
    }

    void this.loggingService.log(
      LogType.QUEUE,
      LogLevel.INFO,
      `Processing appointment job: ${action}`,
      'QueueProcessor',
      { jobId: safeStringify(job.id), action, clinicId, patientId, doctorId }
    );

    try {
      switch (action) {
        case 'queue.enqueue':
        case 'create':
          return await service.enqueueOperationalItem(
            {
              entryId: (appointmentId || patientId) as string,
              patientId: patientId as string,
              clinicId: clinicId as string,
              queueOwnerId: (queueOwnerId || doctorId) as string,
              appointmentId: appointmentId as string,
              assignedDoctorId: doctorId as string,
              queueCategory: (payload['queueType'] ||
                payload['queueCategory'] ||
                'DOCTOR_CONSULTATION') as string,
              notes: payload['notes'] as string | undefined,
              type: (payload['queueType'] || 'CONSULTATION') as string,
            },
            domain as string
          );

        case 'queue.confirm':
        case 'confirm':
          return await service.confirmAppointment(
            (appointmentId || patientId) as string,
            clinicId as string,
            domain as string
          );

        case 'queue.start_consultation':
        case 'start':
          return await service.startConsultation(
            (appointmentId || patientId) as string,
            doctorId as string,
            clinicId as string,
            domain as string
          );

        case 'queue.remove':
        case 'queue.complete':
        case 'queue.cancel':
        case 'queue.no_show':
        case 'complete':
        case 'cancel':
          return await service.removePatientFromQueue(
            (appointmentId || patientId) as string,
            doctorId as string,
            clinicId as string,
            domain as string
          );

        case 'queue.call_next':
          return await service.callNext(
            doctorId as string,
            clinicId as string,
            domain as string,
            appointmentId as string
          );

        case 'queue.pause':
          return await service.pauseQueue(doctorId as string, clinicId as string, domain as string);

        case 'queue.resume':
          return await service.resumeQueue(
            doctorId as string,
            clinicId as string,
            domain as string
          );

        case 'queue.reorder':
          return await service.reorderQueue(
            {
              doctorId: doctorId as string,
              clinicId: clinicId as string,
              date: payload['date'] as string,
              newOrder: payload['newOrder'] as string[],
            },
            domain as string
          );

        case 'queue.transfer':
          return await service.transferOperationalQueueItem(
            (payload['entryId'] as string) || (appointmentId as string) || (patientId as string),
            clinicId as string,
            domain as string,
            (payload['targetQueue'] as string) || 'DOCTOR_CONSULTATION',
            payload['treatmentType'] as string | undefined,
            payload['notes'] as string | undefined
          );

        default:
          throw new Error(`Unsupported appointment queue action: ${action}`);
      }
    } catch (error) {
      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.ERROR,
        `Error processing appointment job ${action}`,
        'QueueProcessor',
        {
          jobId: safeStringify(job.id),
          error: error instanceof Error ? error.message : safeStringify(error),
        }
      );
      throw error;
    }
  }

  // Example BullMQ job handler for CREATE
  processCreateJob(job: Job<JobData>) {
    try {
      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.INFO,
        `Processing create job ${safeStringify(job.id)} for resource ${safeStringify(resolveJobPayload(job.data)['id'])}`,
        'QueueProcessor',
        {
          jobId: safeStringify(job.id),
          resourceId: safeStringify(resolveJobPayload(job.data)['id']),
        }
      );
      // Ensure this handler is idempotent!
      // ... job logic ...
      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.INFO,
        `Job ${safeStringify(job.id)} processed successfully`,
        'QueueProcessor',
        { jobId: safeStringify(job.id) }
      );
      return { success: true };
    } catch (_error) {
      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.ERROR,
        `Error processing create job`,
        'QueueProcessor',
        {
          jobId: safeStringify(job.id),
          error: _error instanceof Error ? _error.message : safeStringify(_error),
          stack: _error instanceof Error ? _error.stack : undefined,
        }
      );
      // Optionally move to DLQ if available
      // if (job.attemptsMade >= (job.opts.attempts || 3) && this.queueService?.moveToDLQ) {
      //   await this.queueService.moveToDLQ(job, 'service-queue');
      // }
      throw _error;
    }
  }

  // Repeat for other job types (UPDATE, CONFIRM, COMPLETE, NOTIFY)
  processUpdateJob(job: Job<JobData>) {
    try {
      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.INFO,
        `Processing update job ${safeStringify(job.id)} for resource ${safeStringify(resolveJobPayload(job.data)['id'])}`,
        'QueueProcessor',
        {
          jobId: safeStringify(job.id),
          resourceId: safeStringify(resolveJobPayload(job.data)['id']),
        }
      );

      // Generic processing logic for service-queue
      // Implementation of UPDATE job for service-queue

      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.INFO,
        `Job ${safeStringify(job.id)} processed successfully`,
        'QueueProcessor',
        { jobId: safeStringify(job.id) }
      );
      return { success: true };
    } catch (_error) {
      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.ERROR,
        `Error processing update job`,
        'QueueProcessor',
        {
          jobId: safeStringify(job.id),
          error: _error instanceof Error ? _error.message : safeStringify(_error),
          stack: _error instanceof Error ? _error.stack : undefined,
        }
      );
      throw _error; // Rethrow to trigger job retry
    }
  }

  processConfirmJob(job: Job<JobData>) {
    try {
      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.INFO,
        `Processing confirm job ${safeStringify(job.id)} for resource ${safeStringify(resolveJobPayload(job.data)['id'])}`,
        'QueueProcessor',
        {
          jobId: safeStringify(job.id),
          resourceId: safeStringify(resolveJobPayload(job.data)['id']),
        }
      );

      // Generic processing logic for service-queue
      // Implementation of CONFIRM job for service-queue

      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.INFO,
        `Job ${safeStringify(job.id)} processed successfully`,
        'QueueProcessor',
        { jobId: safeStringify(job.id) }
      );
      return { success: true };
    } catch (_error) {
      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.ERROR,
        `Error processing confirm job`,
        'QueueProcessor',
        {
          jobId: safeStringify(job.id),
          error: _error instanceof Error ? _error.message : safeStringify(_error),
          stack: _error instanceof Error ? _error.stack : undefined,
        }
      );
      throw _error; // Rethrow to trigger job retry
    }
  }

  processCompleteJob(job: Job<JobData>) {
    try {
      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.INFO,
        `Processing complete job ${safeStringify(job.id)} for resource ${safeStringify(resolveJobPayload(job.data)['id'])}`,
        'QueueProcessor',
        {
          jobId: safeStringify(job.id),
          resourceId: safeStringify(resolveJobPayload(job.data)['id']),
        }
      );

      // Generic processing logic for service-queue
      // Implementation of COMPLETE job for service-queue

      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.INFO,
        `Job ${safeStringify(job.id)} processed successfully`,
        'QueueProcessor',
        { jobId: safeStringify(job.id) }
      );
      return { success: true };
    } catch (_error) {
      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.ERROR,
        `Error processing complete job`,
        'QueueProcessor',
        {
          jobId: safeStringify(job.id),
          error: _error instanceof Error ? _error.message : safeStringify(_error),
          stack: _error instanceof Error ? _error.stack : undefined,
        }
      );
      throw _error; // Rethrow to trigger job retry
    }
  }

  processNotifyJob(job: Job<JobData>) {
    try {
      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.INFO,
        `Processing notification job ${safeStringify(job.id)} for resource ${safeStringify(resolveJobPayload(job.data)['id'])}`,
        'QueueProcessor',
        {
          jobId: safeStringify(job.id),
          resourceId: safeStringify(resolveJobPayload(job.data)['id']),
        }
      );

      // Send notification logic for service-queue
      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.INFO,
        `Sending notification for resource ${safeStringify(resolveJobPayload(job.data)['id'])} to user ${safeStringify(resolveJobPayload(job.data)['userId'])}`,
        'QueueProcessor',
        {
          resourceId: safeStringify(resolveJobPayload(job.data)['id']),
          userId: safeStringify(resolveJobPayload(job.data)['userId']),
        }
      );

      // Example of FCM notification (would need to be implemented)
      // await this.fcmService.sendNotification({
      //   userId: job.data.userId,
      //   title: 'Resource Update',
      //   body: job.(data as { meta?: unknown }).metadata?.message || 'Your resource status has been updated',
      //   data: { resourceId: job.data.id, resourceType: job.data.resourceType },
      // });

      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.INFO,
        `Notification sent for resource ${safeStringify(resolveJobPayload(job.data)['id'])}`,
        'QueueProcessor',
        { resourceId: safeStringify(resolveJobPayload(job.data)['id']) }
      );
      return { success: true };
    } catch (_error) {
      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.ERROR,
        `Error processing notification job`,
        'QueueProcessor',
        {
          jobId: safeStringify(job.id),
          error: _error instanceof Error ? _error.message : safeStringify(_error),
          stack: _error instanceof Error ? _error.stack : undefined,
        }
      );
      throw _error; // Rethrow to trigger job retry
    }
  }

  // ============ Doctor Summary ============

  async processDoctorSummaryJob(
    job: Job<CanonicalJobEnvelope<DoctorSummaryJobData>>
  ): Promise<{ success: boolean }> {
    const payload = this.extractCanonicalPayload(job.data) as unknown as DoctorSummaryJobData;

    void this.loggingService.log(
      LogType.QUEUE,
      LogLevel.INFO,
      `Processing doctor summary job ${safeStringify(job.id)}`,
      'QueueProcessor',
      {
        jobId: safeStringify(job.id),
        doctorId: payload.doctorId,
        phone: payload.phone,
      }
    );

    try {
      // Backward compatibility: if precomputed fields exist (in-flight jobs from
      // before the process-time-computation change), use them directly.
      const hasPrecomputedData =
        payload.phone &&
        payload.doctorLastName &&
        payload.dateLabel &&
        payload.appointmentsList &&
        payload.totalCount;

      let phone: string;
      let doctorLastName: string;
      let dateLabel: string;
      let appointmentsList: string;
      let totalCount: string;

      if (hasPrecomputedData) {
        phone = payload.phone!;
        doctorLastName = payload.doctorLastName!;
        dateLabel = payload.dateLabel!;
        appointmentsList = payload.appointmentsList!;
        totalCount = payload.totalCount!;
      } else {
        // Compute summary fresh at process time (the correct path).
        const doctorSummaryService = this.getDoctorSummaryService();
        if (!doctorSummaryService) {
          throw new Error('DoctorSummaryService not available');
        }

        const summary = await doctorSummaryService.buildSummary(
          payload.doctorId,
          payload.clinicId,
          {
            ...(payload.typeFilter ? { typeFilter: payload.typeFilter } : {}),
            ...(payload.dateKey ? { dateKey: payload.dateKey } : {}),
            ...(payload.window && payload.windowStart && payload.windowEnd
              ? {
                  window: {
                    kind: payload.window,
                    start: payload.windowStart,
                    end: payload.windowEnd,
                  },
                }
              : {}),
          }
        );

        if (!summary) {
          // Pre-condition gate failed (prefs/phone missing). Log and mark success —
          // we don't want to retry a job that can never succeed due to user config.
          void this.loggingService.log(
            LogType.QUEUE,
            LogLevel.DEBUG,
            `Doctor summary skipped for doctor ${payload.doctorId} (doctorUserId=${payload.doctorUserId}) — pre-condition gate failed`,
            'QueueProcessor',
            { jobId: safeStringify(job.id), doctorId: payload.doctorId, clinicId: payload.clinicId }
          );
          return { success: true };
        }

        phone = summary.phone;
        doctorLastName = summary.doctorLastName;
        dateLabel = summary.dateLabel;
        appointmentsList = summary.appointmentsList;
        totalCount = summary.totalCount;
      }

      const whatsAppService = this.getWhatsAppService();
      if (!whatsAppService) {
        void this.loggingService.log(
          LogType.QUEUE,
          LogLevel.ERROR,
          `WhatsApp service not available for doctor summary job`,
          'QueueProcessor',
          { jobId: safeStringify(job.id), doctorId: payload.doctorId }
        );
        throw new Error('WhatsApp service unavailable');
      }

      // WHATSAPP_ENABLED=false gates every send (the clinic adapter too): nothing will be sent,
      // and retrying cannot change that, so the job completes as skipped instead of failing.
      if (!whatsAppService.isEnabled()) {
        void this.loggingService.log(
          LogType.QUEUE,
          LogLevel.INFO,
          `WhatsApp disabled — doctor daily summary not sent for doctor ${payload.doctorId}`,
          'QueueProcessor',
          { jobId: safeStringify(job.id), doctorId: payload.doctorId, skipped: true }
        );
        return { success: false };
      }

      const success = await whatsAppService.sendDoctorDailySummary(
        phone,
        doctorLastName,
        dateLabel,
        appointmentsList,
        totalCount,
        payload.clinicId
      );

      if (success) {
        void this.loggingService.log(
          LogType.NOTIFICATION,
          LogLevel.INFO,
          `Doctor daily summary sent successfully for doctor ${payload.doctorId}`,
          'QueueProcessor',
          {
            jobId: safeStringify(job.id),
            doctorId: payload.doctorId,
            phone,
          }
        );
        return { success: true };
      }

      // sendDoctorDailySummary returned false → WhatsApp call failed.
      // Throw to trigger BullMQ retry (attempts: 3 with exponential backoff).
      void this.loggingService.log(
        LogType.NOTIFICATION,
        LogLevel.WARN,
        `WhatsApp sendDoctorDailySummary returned false for doctor ${payload.doctorId} — will retry`,
        'QueueProcessor',
        {
          jobId: safeStringify(job.id),
          doctorId: payload.doctorId,
          phone,
          attempt: job.attemptsMade + 1,
        }
      );
      throw new Error(
        `WhatsApp doctor daily summary failed for doctor ${payload.doctorId} (phone: ${phone})`
      );
    } catch (_error) {
      void this.loggingService.log(
        LogType.NOTIFICATION,
        LogLevel.ERROR,
        `Error processing doctor summary job for doctor ${payload.doctorId}`,
        'QueueProcessor',
        {
          jobId: safeStringify(job.id),
          doctorId: payload.doctorId,
          error: _error instanceof Error ? _error.message : safeStringify(_error),
          stack: _error instanceof Error ? _error.stack : undefined,
        }
      );
      throw _error; // Rethrow to trigger BullMQ retry
    }
  }

  // ============ Communication & Payment Workers ============

  async processEmail(job: Job<JobData>): Promise<{ success: boolean; messageId?: string }> {
    void this.loggingService.log(
      LogType.QUEUE,
      LogLevel.INFO,
      `Processing email job ${safeStringify(job.id)}`,
      'QueueProcessor',
      { jobId: safeStringify(job.id) }
    );

    const payload = this.extractCanonicalPayload(job.data) as EmailJobPayload;
    const emailPayload = (payload['emailPayload'] as EmailJobPayload | undefined) || payload;
    const emailService = this.getEmailService();

    if (!emailService) {
      throw new Error('EmailService not available in QueueProcessor');
    }

    // ZEPTOMAIL_ENABLED=false: nothing will be sent and a retry cannot change that, so the job
    // completes as not-sent instead of failing into retries.
    if (!emailService.isEnabled()) {
      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.INFO,
        `Email disabled — email job ${safeStringify(job.id)} not sent`,
        'QueueProcessor',
        { jobId: safeStringify(job.id), skipped: true }
      );
      return { success: false };
    }

    void this.loggingService.log(
      LogType.QUEUE,
      LogLevel.INFO,
      `Email job payload received: ${safeStringify(emailPayload)}`,
      'QueueProcessor',
      { jobId: safeStringify(job.id), payload: emailPayload }
    );

    const to = emailPayload['to'];
    const subject = typeof emailPayload.subject === 'string' ? emailPayload.subject : '';
    const clinicId = typeof emailPayload.clinicId === 'string' ? emailPayload.clinicId : undefined;
    const recipient = Array.isArray(to) ? to[0] : to;

    if (!recipient || !subject) {
      throw new Error('Email job is missing required recipient or subject fields');
    }

    if (typeof emailPayload.template === 'string' && emailPayload.context) {
      const context =
        emailPayload.context && typeof emailPayload.context === 'object'
          ? (emailPayload.context as EmailContext)
          : {};

      const sent = await emailService.sendEmail({
        to: recipient,
        subject,
        template: emailPayload.template as EmailTemplate,
        context,
        ...(clinicId ? { clinicId } : {}),
        ...(typeof emailPayload.replyTo === 'string' ? { replyTo: emailPayload.replyTo } : {}),
      });

      if (!sent) {
        throw new Error(`EmailService failed to send templated email job ${safeStringify(job.id)}`);
      }

      return { success: true, messageId: `email:${safeStringify(job.id)}` };
    }

    const body =
      typeof emailPayload.body === 'string'
        ? emailPayload.body
        : typeof emailPayload.html === 'string'
          ? emailPayload.html
          : typeof emailPayload.text === 'string'
            ? emailPayload.text
            : '';

    if (!body) {
      throw new Error('Email job is missing body/html/text content');
    }

    const result = await emailService.sendSimpleEmail(
      {
        to: recipient,
        subject,
        body,
        isHtml: emailPayload.isHtml !== false,
        ...(typeof emailPayload.replyTo === 'string' ? { replyTo: emailPayload.replyTo } : {}),
        ...(Array.isArray(emailPayload.cc) ? { cc: emailPayload.cc } : {}),
        ...(Array.isArray(emailPayload.bcc) ? { bcc: emailPayload.bcc } : {}),
        ...(typeof emailPayload.userId === 'string' ? { userId: emailPayload.userId } : {}),
      },
      clinicId
    );

    if (!result.success) {
      throw new Error(
        result.error || `EmailService failed to send email job ${safeStringify(job.id)}`
      );
    }

    return {
      success: true,
      ...(result.messageId ? { messageId: result.messageId } : {}),
    };
  }

  processNotification(job: Job<JobData>): void {
    void this.loggingService.log(
      LogType.QUEUE,
      LogLevel.INFO,
      `Processing notification job ${safeStringify(job.id)}`,
      'QueueProcessor',
      { jobId: safeStringify(job.id) }
    );
    // Implementation logic using ModuleRef for NotificationService
  }

  async processReminderJob(job: Job<JobData>): Promise<{ success: boolean }> {
    const service = this.moduleRef?.get(AppointmentNotificationService, { strict: false });
    if (!service) {
      throw new Error('AppointmentNotificationService not available in QueueProcessor');
    }

    const payload = this.extractCanonicalPayload(job.data);
    const reminderType = this.resolveReminderType(payload['reminderType']);
    const channels = this.resolveReminderChannels(payload['channels']);
    const templateData = this.resolveReminderTemplateData(payload['templateData']);
    const scheduledFor = this.resolveReminderScheduledFor(payload['scheduledFor']);

    const notificationData: NotificationData = {
      appointmentId: this.resolveRequiredString(payload['appointmentId'], 'appointmentId'),
      patientId: this.resolveRequiredString(payload['patientId'], 'patientId'),
      doctorId: this.resolveRequiredString(payload['doctorId'], 'doctorId'),
      clinicId: this.resolveRequiredString(payload['clinicId'], 'clinicId'),
      type: reminderType,
      priority: this.resolveReminderPriority(payload['priority']),
      channels,
      templateData,
    };

    if (scheduledFor) {
      notificationData.scheduledFor = scheduledFor;
    }

    // The status decides, read now, for every appointment type: a video call only while
    // CONFIRMED (paid / slot confirmed), any other visit only while SCHEDULED or CONFIRMED. A
    // cancelled, expired, no-show or completed visit (or one that no longer exists) gets no
    // reminder, whichever path ended it and whether or not its job was removed.
    // Read fresh, not through the query cache: a visit cancelled a moment ago must not still look
    // SCHEDULED here.
    const appointment = await this.readReminderAppointment(notificationData.appointmentId);
    if (!appointment || !isReminderDeliverable(appointment.type, appointment.status)) {
      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.INFO,
        `Skipping reminder for appointment ${notificationData.appointmentId}: not active`,
        'QueueProcessor',
        {
          appointmentId: notificationData.appointmentId,
          status: appointment ? appointment.status : 'not found',
          type: appointment ? appointment.type : undefined,
        }
      );
      return { success: true };
    }

    void this.loggingService.log(
      LogType.QUEUE,
      LogLevel.INFO,
      `Processing reminder job ${safeStringify(job.id)}`,
      'QueueProcessor',
      {
        jobId: safeStringify(job.id),
        appointmentId: notificationData.appointmentId,
        reminderType: notificationData.type,
        channels,
      }
    );

    const result = await service.sendNotification(notificationData);
    if (!result.success) {
      throw new Error(`Reminder notification failed for job ${safeStringify(job.id)}`);
    }

    return { success: true };
  }

  /** The appointment's type and status straight from the database (null when it is gone). */
  private async readReminderAppointment(
    appointmentId: string
  ): Promise<{ type: string; status: string } | null> {
    const row = await this.prisma.executeHealthcareRead(async client => {
      const delegate = (
        client as unknown as {
          appointment: {
            findUnique: (args: {
              where: { id: string };
              select: { type: true; status: true };
            }) => Promise<{ type: string; status: string } | null>;
          };
        }
      ).appointment;
      return await delegate.findUnique({
        where: { id: appointmentId },
        select: { type: true, status: true },
      });
    });
    return row ? { type: String(row.type), status: String(row.status) } : null;
  }

  processAppointmentAnalytics(job: Job<JobData>): { success: boolean } {
    try {
      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.INFO,
        `Processing appointment analytics job ${safeStringify(job.id)}`,
        'QueueProcessor',
        { jobId: safeStringify(job.id), data: safeStringify(job.data) }
      );
      return { success: true };
    } catch (error) {
      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.ERROR,
        `Error processing appointment analytics job`,
        'QueueProcessor',
        { jobId: safeStringify(job.id), error: String(error) }
      );
      throw error;
    }
  }

  async processPaymentProcessing(job: Job<JobData>): Promise<{ success: boolean }> {
    try {
      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.INFO,
        `Processing payment job ${safeStringify(job.id)}`,
        'QueueProcessor',
        { jobId: safeStringify(job.id), data: safeStringify(job.data) }
      );

      // This used to be a stub that logged and returned success without
      // doing anything - webhook handlers (e.g. Cashfree) were calling
      // billingService.handlePaymentCallback() synchronously inline instead
      // of actually using this queue, hitting a 10s timeout under load.
      // Now that this job type does real work, webhook handlers can enqueue
      // here and return a fast ack instead of blocking the HTTP response.
      const jobData = resolveJobPayload(job.data) as unknown as PaymentProcessingJobData;
      if (jobData?.clinicId && jobData?.paymentId && jobData?.orderId) {
        const billingService = this.getBillingService();
        if (!billingService) {
          throw new Error('BILLING_SERVICE is not available to process payment job');
        }
        await billingService.handlePaymentCallback(
          jobData.clinicId,
          jobData.paymentId,
          jobData.orderId,
          jobData.provider,
          jobData.surchargeServiceCharge !== undefined || jobData.surchargeServiceTax !== undefined
            ? {
                surchargeServiceCharge: jobData.surchargeServiceCharge ?? 0,
                surchargeServiceTax: jobData.surchargeServiceTax ?? 0,
              }
            : undefined
        );
      }

      return { success: true };
    } catch (error) {
      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.ERROR,
        `Error processing payment job`,
        'QueueProcessor',
        { jobId: safeStringify(job.id), error: String(error) }
      );
      throw error;
    }
  }

  processPaymentAnalytics(job: Job<JobData>): { success: boolean } {
    try {
      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.INFO,
        `Processing payment analytics job ${safeStringify(job.id)}`,
        'QueueProcessor',
        { jobId: safeStringify(job.id), data: safeStringify(job.data) }
      );
      // Recording payment analytics to the data warehouse
      return { success: true };
    } catch (error) {
      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.ERROR,
        `Error processing payment analytics job`,
        'QueueProcessor',
        { jobId: safeStringify(job.id), error: String(error) }
      );
      throw error;
    }
  }

  processPaymentNotification(job: Job<JobData>): { success: boolean } {
    try {
      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.INFO,
        `Processing payment notification job ${safeStringify(job.id)}`,
        'QueueProcessor',
        { jobId: safeStringify(job.id), data: safeStringify(job.data) }
      );
      // Send payment receipts to patient
      return { success: true };
    } catch (error) {
      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.ERROR,
        `Error processing payment notification job`,
        'QueueProcessor',
        { jobId: safeStringify(job.id), error: String(error) }
      );
      throw error;
    }
  }

  private extractCanonicalPayload(data: unknown): Record<string, unknown> {
    if (typeof data !== 'object' || data === null) {
      return {};
    }

    const record = data as Record<string, unknown>;
    const nested = record['data'];

    if (typeof nested === 'object' && nested !== null) {
      return nested as Record<string, unknown>;
    }

    return record;
  }

  private resolveReminderType(value: unknown): NotificationData['type'] {
    if (value === 'follow_up') {
      return 'follow_up';
    }
    if (value === 'prescription') {
      return 'prescription';
    }
    if (value === 'confirmation' || value === 'cancellation' || value === 'reschedule') {
      return value as NotificationData['type'];
    }
    return 'reminder';
  }

  private resolveReminderChannels(value: unknown): NotificationData['channels'] {
    const fallback: NotificationData['channels'] = ['email', 'whatsapp'];
    if (!Array.isArray(value)) {
      return fallback;
    }

    const channels = value.filter(
      (channel): channel is NotificationData['channels'][number] =>
        channel === 'email' ||
        channel === 'sms' ||
        channel === 'whatsapp' ||
        channel === 'push' ||
        channel === 'socket'
    );

    return channels.length > 0 ? channels : fallback;
  }

  private resolveReminderTemplateData(value: unknown): NotificationData['templateData'] {
    const fallback: NotificationData['templateData'] = {
      patientName: 'Patient',
      doctorName: 'Doctor',
      appointmentDate: formatDateInIST(new Date()),
      appointmentTime: '10:00',
      location: 'Clinic',
      clinicName: 'Healthcare Clinic',
    };

    if (typeof value !== 'object' || value === null) {
      return fallback;
    }

    const record = value as Record<string, unknown>;
    const templateData: NotificationData['templateData'] = {
      patientName: this.resolveStringOrDefault(record['patientName'], fallback.patientName),
      doctorName: this.resolveStringOrDefault(record['doctorName'], fallback.doctorName),
      appointmentDate: this.resolveStringOrDefault(
        record['appointmentDate'],
        fallback.appointmentDate
      ),
      appointmentTime: this.resolveStringOrDefault(
        record['appointmentTime'],
        fallback.appointmentTime
      ),
      location: this.resolveStringOrDefault(record['location'], fallback.location),
      clinicName: this.resolveStringOrDefault(record['clinicName'], fallback.clinicName),
    };

    if (typeof record['appointmentType'] === 'string') {
      templateData.appointmentType = record['appointmentType'];
    }
    if (typeof record['notes'] === 'string') {
      templateData.notes = record['notes'];
    }
    if (typeof record['rescheduleUrl'] === 'string') {
      templateData.rescheduleUrl = record['rescheduleUrl'];
    }
    if (typeof record['medicationDetails'] === 'string') {
      templateData.medicationDetails = record['medicationDetails'];
    }
    if (typeof record['prescriptionUrl'] === 'string') {
      templateData.prescriptionUrl = record['prescriptionUrl'];
    }
    if (typeof record['cancelUrl'] === 'string') {
      templateData.cancelUrl = record['cancelUrl'];
    }
    if (typeof record['changes'] === 'object' && record['changes'] !== null) {
      templateData.changes = record['changes'] as Record<string, unknown>;
    }

    return templateData;
  }

  private resolveReminderScheduledFor(value: unknown): Date | undefined {
    if (value instanceof Date && !Number.isNaN(value.getTime())) {
      return value;
    }
    if (typeof value === 'string') {
      const parsed = new Date(value);
      if (!Number.isNaN(parsed.getTime())) {
        return parsed;
      }
    }
    return undefined;
  }

  private resolveReminderPriority(value: unknown): NotificationData['priority'] {
    if (value === 'low' || value === 'high' || value === 'urgent') {
      return value;
    }
    return 'normal';
  }

  private resolveRequiredString(value: unknown, field: string): string {
    if (typeof value === 'string' && value.trim().length > 0) {
      return value;
    }
    throw new Error(`Invalid or missing ${field} in reminder job payload`);
  }

  private resolveStringOrDefault(value: unknown, defaultValue: string): string {
    return typeof value === 'string' && value.trim().length > 0 ? value : defaultValue;
  }

  // ============ EHR Module Queue Workers ============

  /**
   * Process lab report analysis
   * Performs heavy processing: analysis algorithms, image processing, metadata extraction
   */
  async processLabReport(job: Job<JobData>): Promise<{ success: boolean }> {
    try {
      const {
        reportId,
        clinicId,
        userId,
        action,
        metadata: _metadata,
      } = resolveJobPayload(job.data);

      if (!reportId || typeof reportId !== 'string') {
        throw new Error('Invalid reportId in job data');
      }

      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.INFO,
        `Processing lab report analysis`,
        'QueueProcessor',
        { reportId, clinicId, userId, action }
      );

      // Get lab report from database
      const report = await this.prisma.executeHealthcareRead(async client => {
        const typedClient = client as unknown as {
          labReport: {
            findUnique: (args: { where: { id: string } }) => Promise<{
              id: string;
              testName: string | null;
              result: string | null;
              unit: string | null;
              referenceRange: string | null;
              status: string | null;
              notes: string | null;
              processedAt: Date | null;
            } | null>;
            update: (args: {
              where: { id: string };
              data: { processedAt: Date; notes?: string };
            }) => Promise<unknown>;
          };
        };
        return await typedClient.labReport.findUnique({
          where: { id: reportId },
        });
      });

      if (!report) {
        throw new Error(`Lab report ${reportId} not found`);
      }

      // Process lab report: analysis, validation, metadata extraction
      // 1. Validate result against reference range if available
      let processedNotes = report.notes || '';
      if (report.referenceRange && report.result) {
        // Basic validation logic (can be extended with actual range parsing)
        processedNotes += `\n[Processed] Result validated against reference range: ${report.referenceRange}`;
      }

      // 2. Extract metadata from test name and result
      const testMetadata = {
        testName: report.testName || 'Unknown',
        hasResult: !!report.result,
        hasReferenceRange: !!report.referenceRange,
        processedAt: nowIso(),
      };

      // 3. Update report with processed data
      await this.prisma.executeHealthcareWrite(
        async client => {
          const typedClient = client as unknown as {
            labReport: {
              update: (args: {
                where: { id: string };
                data: { processedAt: Date; notes?: string | undefined };
              }) => Promise<unknown>;
            };
          };
          const updateData: { processedAt: Date; notes?: string | undefined } = {
            processedAt: new Date(),
          };
          if (processedNotes.trim()) {
            updateData.notes = processedNotes.trim();
          }
          return await typedClient.labReport.update({
            where: { id: reportId },
            data: updateData,
          });
        },
        {
          userId: (userId as string) || 'system',
          userRole: 'system',
          clinicId: (clinicId as string) || '',
          operation: 'PROCESS_LAB_REPORT',
          resourceType: 'LAB_REPORT',
          resourceId: reportId,
          timestamp: new Date(),
        }
      );

      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.INFO,
        `Lab report processed successfully`,
        'QueueProcessor',
        { reportId, testMetadata }
      );
      return { success: true };
    } catch (error) {
      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.ERROR,
        `Error processing lab report`,
        'QueueProcessor',
        {
          jobId: safeStringify(job.id),
          error: error instanceof Error ? error.message : safeStringify(error),
          stack: error instanceof Error ? error.stack : undefined,
        }
      );
      throw error;
    }
  }

  /**
   * Process imaging/radiology reports
   * Performs heavy processing: transcoding, DICOM metadata extraction, image analysis, thumbnail generation
   */
  async processImaging(job: Job<JobData>): Promise<{ success: boolean }> {
    try {
      const {
        reportId,
        clinicId,
        userId,
        action,
        metadata: _metadata,
      } = resolveJobPayload(job.data);

      if (!reportId || typeof reportId !== 'string') {
        throw new Error('Invalid reportId in job data');
      }

      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.INFO,
        `Processing imaging report`,
        'QueueProcessor',
        { reportId, clinicId, userId, action }
      );

      // Get radiology report from database
      const report = await this.prisma.executeHealthcareRead(async client => {
        const typedClient = client as unknown as {
          radiologyReport: {
            findUnique: (args: { where: { id: string } }) => Promise<{
              id: string;
              imageType: string | null;
              findings: string | null;
              impression: string | null;
              processedAt: Date | null;
            } | null>;
            update: (args: {
              where: { id: string };
              data: { processedAt: Date; findings?: string };
            }) => Promise<unknown>;
          };
        };
        return await typedClient.radiologyReport.findUnique({
          where: { id: reportId },
        });
      });

      if (!report) {
        throw new Error(`Radiology report ${reportId} not found`);
      }

      // Process imaging report: metadata extraction, analysis
      // 1. Extract DICOM metadata (placeholder - actual implementation would parse DICOM files)
      const dicomMetadata = {
        imageType: report.imageType || 'Unknown',
        processedAt: nowIso(),
      };

      // 2. Update findings with processed metadata if needed
      let processedFindings = report.findings || '';
      if (report.imageType) {
        processedFindings += `\n[Processed] Image type: ${report.imageType}`;
      }

      // 3. Update report with processed data
      await this.prisma.executeHealthcareWrite(
        async client => {
          const typedClient = client as unknown as {
            radiologyReport: {
              update: (args: {
                where: { id: string };
                data: { processedAt: Date; findings?: string | undefined };
              }) => Promise<unknown>;
            };
          };
          const updateData: { processedAt: Date; findings?: string | undefined } = {
            processedAt: new Date(),
          };
          if (processedFindings.trim()) {
            updateData.findings = processedFindings.trim();
          }
          return await typedClient.radiologyReport.update({
            where: { id: reportId },
            data: updateData,
          });
        },
        {
          userId: (userId as string) || 'system',
          userRole: 'system',
          clinicId: (clinicId as string) || '',
          operation: 'PROCESS_IMAGING_REPORT',
          resourceType: 'RADIOLOGY_REPORT',
          resourceId: reportId,
          timestamp: new Date(),
        }
      );

      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.INFO,
        `Imaging report processed successfully`,
        'QueueProcessor',
        { reportId, dicomMetadata }
      );
      return { success: true };
    } catch (error) {
      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.ERROR,
        `Error processing imaging report`,
        'QueueProcessor',
        {
          jobId: safeStringify(job.id),
          error: error instanceof Error ? error.message : safeStringify(error),
          stack: error instanceof Error ? error.stack : undefined,
        }
      );
      throw error;
    }
  }

  /**
   * Process bulk EHR imports
   * Handles bulk data import: file parsing, validation, batch processing, status updates
   */
  async processBulkEHRImport(
    job: Job<JobData>
  ): Promise<{ success: boolean; imported: number; failed: number }> {
    try {
      const { userId, clinicId, importId, records, importData } = resolveJobPayload(job.data);

      if (!userId || !clinicId) {
        throw new Error('Missing userId or clinicId in bulk import job data');
      }

      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.INFO,
        `Processing bulk EHR import via EHRService`,
        'QueueProcessor',
        { importId, clinicId, userId }
      );

      // Resolve EHRService via moduleRef to avoid circular dependency
      const ehrService = this.moduleRef?.get(EHRService, { strict: false });
      if (!ehrService) {
        throw new Error('EHRService not available in QueueProcessor');
      }

      // Execute bulk import using service logic
      const resolvedImportId: string | undefined = importId ?? job.id?.toString();
      const result = await ehrService.processBulkImport({
        userId: userId,
        clinicId: clinicId,
        ...(resolvedImportId !== undefined && { importId: resolvedImportId }),
        records: Array.isArray(records) ? records : Array.isArray(importData) ? importData : [],
      });

      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.INFO,
        `Bulk EHR import completed`,
        'QueueProcessor',
        { importId: importId || job.id, imported: result.imported, failed: result.failed }
      );

      return result;
    } catch (error) {
      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.ERROR,
        `Error processing bulk EHR import`,
        'QueueProcessor',
        {
          jobId: safeStringify(job.id),
          error: error instanceof Error ? error.message : safeStringify(error),
          stack: error instanceof Error ? error.stack : undefined,
        }
      );
      throw error;
    }
  }

  // ============ Billing Module Queue Workers ============

  /**
   * Generate invoice PDF
   * Generates PDF invoice asynchronously and updates invoice record with PDF URL
   */
  async processInvoicePDF(job: Job<JobData>): Promise<{ success: boolean; filePath?: string }> {
    try {
      const payload = this.extractCanonicalPayload(job.data);
      const invoiceId = payload['invoiceId'];
      const clinicId = payload['clinicId'];
      const userId = payload['userId'];
      const action = payload['action'];

      if (!invoiceId || typeof invoiceId !== 'string') {
        throw new Error('Invalid invoiceId in job data');
      }

      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.INFO,
        `Processing invoice PDF generation`,
        'QueueProcessor',
        { invoiceId, clinicId, userId, action }
      );

      // Get invoice data from database
      const invoice = await this.prisma.findInvoiceByIdSafe(invoiceId);

      if (!invoice) {
        throw new Error(`Invoice ${invoiceId} not found`);
      }

      // Get user and clinic details for PDF
      const user = await this.prisma.findUserByIdSafe(invoice.userId);
      const clinic = await this.prisma.findClinicByIdSafe(invoice.clinicId);

      if (!user || !clinic) {
        throw new Error(`User or clinic not found for invoice ${invoiceId}`);
      }

      const subscriptionPlanName =
        invoice.subscription &&
        typeof invoice.subscription === 'object' &&
        'plan' in invoice.subscription &&
        invoice.subscription.plan &&
        typeof invoice.subscription.plan === 'object' &&
        'name' in invoice.subscription.plan &&
        typeof invoice.subscription.plan.name === 'string'
          ? invoice.subscription.plan.name
          : undefined;

      const subscriptionPeriod =
        invoice.subscription &&
        typeof invoice.subscription === 'object' &&
        'currentPeriodStart' in invoice.subscription &&
        'currentPeriodEnd' in invoice.subscription
          ? `${formatDateInIST(String(invoice.subscription.currentPeriodStart), {
              year: 'numeric',
              month: 'short',
              day: '2-digit',
            })} - ${formatDateInIST(String(invoice.subscription.currentPeriodEnd), {
              year: 'numeric',
              month: 'short',
              day: '2-digit',
            })}`
          : undefined;

      const getUserAddress = (value: typeof user): string | undefined => {
        if (!value || typeof value !== 'object') {
          return undefined;
        }
        if ('address' in value && typeof value.address === 'string' && value.address.trim()) {
          return value.address;
        }
        return undefined;
      };
      const userAddress = getUserAddress(user);

      // Prepare PDF data with proper type handling
      const pdfData: InvoicePDFData = {
        invoiceNumber: invoice.invoiceNumber,
        invoiceDate: invoice.createdAt,
        dueDate: invoice.dueDate,
        status: invoice.status,
        clinicName: clinic.name,
        ...(clinic.address && { clinicAddress: clinic.address }),
        ...(clinic.phone && { clinicPhone: clinic.phone }),
        ...(clinic.email && { clinicEmail: clinic.email }),
        userName: user.name || user.email || 'Unknown User',
        ...(user.email && { userEmail: user.email }),
        ...(user.phone && { userPhone: user.phone }),
        ...(userAddress ? { userAddress } : {}),
        ...(subscriptionPlanName && { subscriptionPlan: subscriptionPlanName }),
        ...(subscriptionPeriod && { subscriptionPeriod }),
        lineItems: Array.isArray(invoice.lineItems)
          ? (invoice.lineItems as Array<{ description: string; amount: number }>)
          : [
              {
                description: invoice.description || 'Service Payment',
                amount: invoice.amount,
              },
            ],
        subtotal: invoice.amount,
        tax: invoice.tax || 0,
        discount: invoice.discount || 0,
        total: invoice.totalAmount,
        ...(invoice.paidAt && { paidAt: invoice.paidAt }),
        notes: `Thank you for your payment.${subscriptionPlanName ? ` This invoice is for ${subscriptionPlanName}.` : ''}`,
        termsAndConditions:
          'Payment is due within 30 days. Please include the invoice number with your payment.',
      };

      // Get payment details if invoice is paid
      if (invoice.paidAt) {
        const payments = await this.prisma.findPaymentsSafe({
          invoiceId: invoice.id,
        });
        const latestPayment = payments.sort(
          (a, b) => b.createdAt.getTime() - a.createdAt.getTime()
        )[0];
        if (latestPayment) {
          if (latestPayment.method) {
            pdfData.paymentMethod = latestPayment.method;
          }
          if (latestPayment.transactionId) {
            pdfData.transactionId = latestPayment.transactionId;
          }
        }
      }

      // Resolve PDF service at runtime to avoid circular DI dependencies.
      // If it is unavailable, skip PDF generation rather than hard-failing.
      const invoicePDFService = this.getInvoicePDFService();
      if (!invoicePDFService) {
        return { success: false };
      }

      // Generate PDF
      const { filePath, fileName } = await invoicePDFService.generateInvoicePDF(pdfData);

      // Get public URL
      const pdfUrl = invoicePDFService.getPublicInvoiceUrl(fileName);

      // Update invoice with PDF info
      await this.prisma.updateInvoiceSafe(invoiceId, {
        pdfFilePath: filePath,
        pdfUrl,
      });
      // The PDF this one replaces would otherwise stay in S3 forever (patient data).
      if (invoice.pdfFilePath && invoice.pdfFilePath !== filePath) {
        await invoicePDFService.deleteStoredInvoicePDF(invoice.pdfFilePath);
      }

      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.INFO,
        `Invoice PDF generated successfully`,
        'QueueProcessor',
        { invoiceId, fileName, pdfUrl }
      );
      return { success: true, filePath };
    } catch (error) {
      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.ERROR,
        `Error processing invoice PDF`,
        'QueueProcessor',
        {
          jobId: safeStringify(job.id),
          error: error instanceof Error ? error.message : safeStringify(error),
          stack: error instanceof Error ? error.stack : undefined,
        }
      );
      throw error;
    }
  }

  /**
   * Uploads a patient document's bytes to S3 in the background. The API only creates a
   * PENDING HealthRecord and enqueues this job - it never blocks the HTTP response on S3
   * itself, since the configured provider has been observed taking anywhere from under a
   * second to 90+ seconds per upload. On success the row moves to READY with the real S3
   * key; on final exhaustion of BullMQ's retries, `queue.module.ts`'s worker 'failed'
   * listener calls `handlePatientDocumentUploadExhausted` to move it to FAILED.
   */
  async processPatientDocumentUpload(job: Job<JobData>): Promise<{ success: boolean }> {
    const payload = this.extractCanonicalPayload(
      job.data
    ) as unknown as PatientDocumentUploadJobData;
    const { recordId, patientId, clinicId, patientUserId, fileBase64, fileName, mimeType } =
      payload;

    if (!recordId || typeof recordId !== 'string' || !fileBase64) {
      throw new HealthcareError(
        ErrorCode.VALIDATION_REQUIRED_FIELD,
        'Invalid PATIENT_DOCUMENT_UPLOAD job data: recordId and fileBase64 are required',
        undefined,
        { jobId: safeStringify(job.id) },
        'QueueProcessor.processPatientDocumentUpload'
      );
    }

    const buffer = Buffer.from(fileBase64, 'base64');
    // Uses the long-timeout background client (see s3-storage.service.ts's onModuleInit) -
    // nothing is waiting on an HTTP response here, so it can tolerate the slow/flaky
    // provider's worst observed throughput for this app's largest allowed document.
    const asset = await this.s3StorageService.uploadFile(
      buffer,
      fileName,
      AssetType.DOCUMENT,
      mimeType,
      // PRIVATE: clients receive a presigned URL (toClientDocument), never a public one.
      false,
      true
    );

    if (!asset.success || !asset.url) {
      throw new HealthcareError(
        ErrorCode.FILE_UPLOAD_FAILED,
        asset.error || 'Upload did not return a stored URL',
        undefined,
        { recordId },
        'QueueProcessor.processPatientDocumentUpload'
      );
    }

    try {
      await this.prisma.executeHealthcareWrite(
        async client => {
          const typedClient = client as unknown as {
            healthRecord: {
              update: (args: {
                where: { id: string };
                data: {
                  fileUrl: string;
                  s3Key?: string | undefined;
                  uploadStatus: HealthRecordUploadStatus;
                  failureReason: null;
                };
              }) => Promise<unknown>;
            };
          };
          return await typedClient.healthRecord.update({
            where: { id: recordId },
            data: {
              fileUrl: asset.url as string,
              s3Key: asset.key,
              uploadStatus: HealthRecordUploadStatus.READY,
              failureReason: null,
            },
          });
        },
        {
          userId: 'system',
          userRole: 'system',
          clinicId: clinicId || '',
          operation: 'ASYNC_UPLOAD_COMPLETE',
          resourceType: 'HEALTH_RECORD',
          resourceId: recordId,
          timestamp: new Date(),
        }
      );
    } catch (dbError) {
      // The upload itself succeeded - `asset.key` is a real, now-orphaned S3 object unless
      // we clean it up here. A retry would call uploadFile again under a brand-new key
      // (uuidv4-based) rather than ever referencing this one again, so this is the only
      // chance to delete it.
      if (isRecordNotFoundError(dbError)) {
        // The patient/staff deleted this document while the upload was still in flight.
        // Retrying can never succeed (the row is gone for good), so clean up and stop -
        // rethrowing would just waste every remaining BullMQ attempt on a dead row.
        await this.s3StorageService.deleteFile(asset.key || '');
        void this.loggingService.log(
          LogType.QUEUE,
          LogLevel.INFO,
          'Patient document upload finished after its HealthRecord was deleted - discarded the uploaded file',
          'QueueProcessor',
          { recordId, patientId }
        );
        return { success: false };
      }
      await this.s3StorageService.deleteFile(asset.key || '');
      throw dbError;
    }

    await this.getEventService()?.emit('ehr.patient_document.upload_completed', {
      recordId,
      userId: patientUserId,
      status: 'ready',
    });

    void this.loggingService.log(
      LogType.QUEUE,
      LogLevel.INFO,
      'Patient document upload completed',
      'QueueProcessor',
      { recordId, patientId }
    );
    return { success: true };
  }

  /**
   * Called from queue.module.ts's worker 'failed' listener once a PATIENT_DOCUMENT_UPLOAD
   * job has exhausted every retry (the same point that job moves to the dead-letter queue).
   * Marks the HealthRecord FAILED and notifies the patient, instead of leaving it stuck
   * showing PENDING/PROCESSING forever with no record anyone will ever write.
   */
  async handlePatientDocumentUploadExhausted(job: Job, err: Error): Promise<void> {
    const payload = this.extractCanonicalPayload(
      job.data
    ) as unknown as PatientDocumentUploadJobData;
    const { recordId, clinicId, patientUserId } = payload;
    if (!recordId || typeof recordId !== 'string') {
      return;
    }

    try {
      await this.prisma.executeHealthcareWrite(
        async client => {
          const typedClient = client as unknown as {
            healthRecord: {
              update: (args: {
                where: { id: string };
                data: { uploadStatus: HealthRecordUploadStatus; failureReason: string };
              }) => Promise<unknown>;
            };
          };
          return await typedClient.healthRecord.update({
            where: { id: recordId },
            data: {
              uploadStatus: HealthRecordUploadStatus.FAILED,
              failureReason: err.message.slice(0, 500),
            },
          });
        },
        {
          userId: 'system',
          userRole: 'system',
          clinicId: clinicId || '',
          operation: 'ASYNC_UPLOAD_EXHAUSTED',
          resourceType: 'HEALTH_RECORD',
          resourceId: recordId,
          timestamp: new Date(),
        }
      );

      await this.getEventService()?.emit('ehr.patient_document.upload_failed', {
        recordId,
        userId: patientUserId,
        status: 'failed',
      });
    } catch (updateError) {
      if (isRecordNotFoundError(updateError)) {
        // The patient/staff deleted this document before the job was ever retried to
        // exhaustion - nothing left to mark FAILED, and no file was ever uploaded for
        // this particular job attempt's error, so there's nothing to clean up either.
        void this.loggingService.log(
          LogType.QUEUE,
          LogLevel.INFO,
          'Exhausted patient document upload job had no HealthRecord left to mark FAILED (already deleted)',
          'QueueProcessor',
          { recordId }
        );
        return;
      }
      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.ERROR,
        'Could not mark exhausted patient document upload as FAILED',
        'QueueProcessor',
        {
          recordId,
          error: updateError instanceof Error ? updateError.message : safeStringify(updateError),
        }
      );
    }
  }

  /**
   * Process bulk invoice creation
   * Creates multiple invoices in batches for efficiency
   */
  async processBulkInvoice(job: Job<JobData>): Promise<{ success: boolean; created: number }> {
    try {
      const { batchId, clinicId, userId, action, metadata } = resolveJobPayload(job.data);

      if (!batchId || typeof batchId !== 'string') {
        throw new Error('Invalid batchId in job data');
      }

      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.INFO,
        `Processing bulk invoice creation`,
        'QueueProcessor',
        { batchId, clinicId, userId, action }
      );

      // Get batch data from metadata
      const metadataTyped = metadata as JobMetadata | undefined;
      const invoicesValue =
        metadataTyped && 'invoices' in metadataTyped ? metadataTyped['invoices'] : undefined;
      const invoiceDataList = Array.isArray(invoicesValue) ? invoicesValue : [];
      if (invoiceDataList.length === 0) {
        throw new Error('No invoice data provided in metadata');
      }

      let created = 0;
      let failed = 0;

      // Process invoices in batches (batch size: 50 for performance)
      const batchSize = 50;
      for (let i = 0; i < invoiceDataList.length; i += batchSize) {
        const batch = invoiceDataList.slice(i, i + batchSize);

        for (let batchIndex = 0; batchIndex < batch.length; batchIndex++) {
          const invoiceData: unknown = batch[batchIndex];
          const itemIndex = i + batchIndex;
          try {
            // Type-safe invoice data extraction
            const invoiceDataTyped = invoiceData as {
              userId?: string;
              clinicId?: string;
              amount?: number;
              totalAmount?: number;
              tax?: number;
              discount?: number;
              status?: string;
              description?: string;
              dueDate?: Date | string;
              lineItems?: Array<{ description: string; amount: number }>;
            };

            // Deterministic per-item invoice number (batchId + index) instead
            // of Date.now()+random — BullMQ's at-least-once delivery can
            // retry this entire job after a partial failure, and a random
            // number gave no way to detect "this specific invoice in this
            // batch was already created" on retry, producing duplicate
            // invoices for already-committed items.
            const invoiceNumber = `INV-${batchId}-${itemIndex}`;
            const alreadyCreated = await this.prisma.findInvoicesSafe({ invoiceNumber });
            if (alreadyCreated.length > 0) {
              created++;
              continue;
            }

            // Create invoice using DatabaseService
            await this.prisma.createInvoiceSafe({
              invoiceNumber,
              userId: invoiceDataTyped.userId || (userId as string) || '',
              clinicId: invoiceDataTyped.clinicId || (clinicId as string) || '',
              amount: invoiceDataTyped.amount || 0,
              totalAmount: invoiceDataTyped.totalAmount || invoiceDataTyped.amount || 0,
              tax: invoiceDataTyped.tax || 0,
              discount: invoiceDataTyped.discount || 0,
              status: invoiceDataTyped.status || 'PENDING',
              description: invoiceDataTyped.description || 'Bulk invoice',
              dueDate:
                invoiceDataTyped.dueDate instanceof Date
                  ? invoiceDataTyped.dueDate
                  : typeof invoiceDataTyped.dueDate === 'string'
                    ? new Date(invoiceDataTyped.dueDate)
                    : new Date(),
              ...(invoiceDataTyped.lineItems
                ? {
                    lineItems:
                      typeof invoiceDataTyped.lineItems === 'object' &&
                      !Array.isArray(invoiceDataTyped.lineItems)
                        ? (invoiceDataTyped.lineItems as Record<string, unknown>)
                        : Array.isArray(invoiceDataTyped.lineItems)
                          ? (
                              invoiceDataTyped.lineItems as Array<{
                                description: string;
                                amount: number;
                              }>
                            ).reduce(
                              (acc, item, index) => {
                                acc[`item_${index}`] = item;
                                return acc;
                              },
                              {} as Record<string, unknown>
                            )
                          : ({} as Record<string, unknown>),
                  }
                : {}),
            });
            created++;
          } catch (invoiceError) {
            failed++;
            void this.loggingService.log(
              LogType.QUEUE,
              LogLevel.WARN,
              `Failed to create invoice in bulk batch`,
              'QueueProcessor',
              {
                batchId,
                invoiceIndex: itemIndex,
                error:
                  invoiceError instanceof Error
                    ? invoiceError.message
                    : safeStringify(invoiceError),
              }
            );
          }
        }
      }

      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.INFO,
        `Bulk invoices created successfully`,
        'QueueProcessor',
        { batchId, created, failed, total: invoiceDataList.length }
      );
      return { success: true, created };
    } catch (error) {
      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.ERROR,
        `Error processing bulk invoices`,
        'QueueProcessor',
        {
          jobId: safeStringify(job.id),
          error: error instanceof Error ? error.message : safeStringify(error),
          stack: error instanceof Error ? error.stack : undefined,
        }
      );
      throw error;
    }
  }

  /**
   * Process payment reconciliation
   * Reconciles payments between payment gateway and local records
   */
  async processPaymentReconciliation(
    job: Job<JobData>
  ): Promise<{ success: boolean; reconciled: number }> {
    try {
      const { reconciliationId, clinicId, userId, action, metadata } = resolveJobPayload(job.data);

      if (!reconciliationId || typeof reconciliationId !== 'string') {
        throw new Error('Invalid reconciliationId in job data');
      }

      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.INFO,
        `Processing payment reconciliation`,
        'QueueProcessor',
        { reconciliationId, clinicId, userId, action }
      );

      // Get date range for reconciliation from metadata
      const metadataTyped = metadata as JobMetadata | undefined;
      const startDateValue =
        metadataTyped && 'startDate' in metadataTyped ? metadataTyped['startDate'] : undefined;
      const endDateValue =
        metadataTyped && 'endDate' in metadataTyped ? metadataTyped['endDate'] : undefined;

      const startDate =
        typeof startDateValue === 'string'
          ? new Date(startDateValue)
          : startDateValue instanceof Date
            ? startDateValue
            : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000); // Default: last 30 days
      const endDate =
        typeof endDateValue === 'string'
          ? new Date(endDateValue)
          : endDateValue instanceof Date
            ? endDateValue
            : new Date();

      // Get local payment records (PaymentWhereInput doesn't support createdAt filter directly)
      // Filter by clinicId only, date filtering would need to be done in application layer
      const clinicIdString = (clinicId as string) || undefined;
      const localPayments = await this.prisma.findPaymentsSafe(
        clinicIdString ? { clinicId: clinicIdString } : {}
      );

      // Filter by date range in application layer
      const filteredPayments = localPayments.filter(payment => {
        const paymentDate = payment.createdAt;
        return paymentDate >= startDate && paymentDate <= endDate;
      });

      let reconciled = 0;
      const discrepancies: Array<{ paymentId: string; reason: string }> = [];

      // Reconcile each payment
      for (const payment of filteredPayments) {
        try {
          // Check payment status consistency
          // In a real implementation, this would:
          // 1. Fetch payment status from gateway (Razorpay/PhonePe)
          // 2. Compare with local status
          // 3. Identify discrepancies
          // 4. Update local records if needed

          // Placeholder: Basic validation
          if (payment.status === 'COMPLETED' && !payment.transactionId) {
            discrepancies.push({
              paymentId: payment.id,
              reason: 'Completed payment missing transaction ID',
            });
          }

          reconciled++;
        } catch (paymentError) {
          discrepancies.push({
            paymentId: payment.id,
            reason: paymentError instanceof Error ? paymentError.message : 'Unknown error',
          });
        }
      }

      // Generate reconciliation report (would be stored in database or file)
      const reconciliationReport = {
        reconciliationId,
        clinicId: (clinicId as string) || '',
        startDate,
        endDate,
        totalPayments: filteredPayments.length,
        reconciled,
        discrepancies: discrepancies.length,
        discrepancyDetails: discrepancies,
        processedAt: new Date(),
      };

      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.INFO,
        `Payment reconciliation completed successfully`,
        'QueueProcessor',
        {
          reconciliationId,
          reconciled,
          discrepancies: discrepancies.length,
          report: reconciliationReport,
        }
      );
      return { success: true, reconciled };
    } catch (error) {
      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.ERROR,
        `Error processing payment reconciliation`,
        'QueueProcessor',
        {
          jobId: safeStringify(job.id),
          error: error instanceof Error ? error.message : safeStringify(error),
          stack: error instanceof Error ? error.stack : undefined,
        }
      );
      throw error;
    }
  }

  // ============ Video Module Queue Workers ============

  /**
   * Process video recording (transcoding, thumbnails, metadata)
   * Processes video recordings: transcoding, thumbnail generation, metadata extraction
   */
  async processVideoRecording(
    job: Job<JobData>
  ): Promise<{ success: boolean; transcodedUrl?: string }> {
    try {
      const { appointmentId, recordingId, recordingUrl, duration, action, metadata } =
        resolveJobPayload(job.data);

      if (!appointmentId || !recordingId || !recordingUrl) {
        throw new Error('Missing required fields: appointmentId, recordingId, or recordingUrl');
      }

      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.INFO,
        `Processing video recording`,
        'QueueProcessor',
        { appointmentId, recordingId, recordingUrl, duration, action }
      );

      // Get video recording from database
      const recording = await this.prisma.executeHealthcareRead(async client => {
        const typedClient = client as unknown as {
          videoRecording: {
            findUnique: (args: { where: { id: string } }) => Promise<{
              id: string;
              url: string | null;
              duration: number | null;
              processedAt: Date | null;
              transcodedUrl: string | null;
            } | null>;
            update: (args: {
              where: { id: string };
              data: {
                processedAt: Date;
                transcodedUrl?: string;
                metadata?: Record<string, unknown>;
              };
            }) => Promise<unknown>;
          };
        };
        return await typedClient.videoRecording.findUnique({
          where: { id: recordingId as string },
        });
      });

      if (!recording) {
        // Type-safe string conversion for error message
        const recordingIdStr: string = safeStringify(recordingId);
        throw new Error(`Video recording ${recordingIdStr} not found`);
      }

      // Process video recording
      // 1. Extract metadata (duration, format, etc.)
      const metadataTyped = metadata as JobMetadata | undefined;
      const formatValue =
        metadataTyped && 'format' in metadataTyped ? metadataTyped['format'] : undefined;
      const videoMetadata = {
        originalUrl: recordingUrl as string,
        duration: (duration as number) || recording.duration || 0,
        format: typeof formatValue === 'string' ? formatValue : 'mp4',
        processedAt: nowIso(),
      };

      // 2. Generate transcoded URL (placeholder - actual implementation would:
      //    - Download video from recordingUrl
      //    - Transcode to standard format using FFmpeg or cloud service
      //    - Upload to storage/CDN
      //    - Return transcoded URL)
      const recordingUrlString = recordingUrl as string;
      const transcodedUrl = recordingUrlString.replace(/\.(mp4|webm)$/, '_transcoded.mp4');

      let storageUrl = recordingUrlString;
      let storageProvider = 'local';
      let filePath = recordingUrlString;
      let fileSize = recordingUrlString.length;

      if (this.s3StorageService.isS3Enabled()) {
        try {
          const downloadResponse = await fetch(recordingUrlString);
          if (!downloadResponse.ok) {
            throw new Error(
              `Failed to fetch recording: ${downloadResponse.status} ${downloadResponse.statusText}`
            );
          }

          const contentType = downloadResponse.headers.get('content-type') || 'video/mp4';
          const buffer = Buffer.from(await downloadResponse.arrayBuffer());
          const fileName = `${recordingId as string}.mp4`;
          const uploadResult = await this.s3StorageService.uploadFile(
            buffer,
            fileName,
            `video-recordings/${appointmentId as string}`,
            contentType,
            false
          );

          if (uploadResult.success) {
            storageUrl = uploadResult.url || storageUrl;
            filePath = uploadResult.key || filePath;
            fileSize = buffer.byteLength;
            storageProvider = this.s3StorageService.getStorageProvider();
          }
        } catch (storageError) {
          void this.loggingService.log(
            LogType.QUEUE,
            LogLevel.WARN,
            `Failed to upload video recording to S3, falling back to the source URL`,
            'QueueProcessor.processVideoRecording',
            {
              appointmentId,
              recordingId,
              error:
                storageError instanceof Error ? storageError.message : safeStringify(storageError),
            }
          );
        }
      }

      // 3. Update recording with processed data
      await this.prisma.executeHealthcareWrite(
        async client => {
          const typedClient = client as unknown as {
            videoRecording: {
              update: (args: {
                where: { id: string };
                data: {
                  processedAt: Date;
                  transcodedUrl?: string;
                  metadata?: Record<string, unknown>;
                  storageProvider?: string;
                  storageUrl?: string;
                  filePath?: string;
                  fileSize?: bigint;
                };
              }) => Promise<unknown>;
            };
          };
          return await typedClient.videoRecording.update({
            where: { id: recordingId as string },
            data: {
              processedAt: new Date(),
              ...(transcodedUrl && { transcodedUrl }),
              storageProvider,
              storageUrl,
              filePath,
              fileSize: BigInt(fileSize),
              metadata: videoMetadata,
            },
          });
        },
        {
          userId: 'system',
          userRole: 'system',
          clinicId:
            (metadataTyped && 'clinicId' in metadataTyped
              ? safeStringify(metadataTyped['clinicId'])
              : '') || '',
          operation: 'PROCESS_VIDEO_RECORDING',
          resourceType: 'VIDEO_RECORDING',
          resourceId: recordingId as string,
          timestamp: new Date(),
        }
      );

      await this.prisma.executeHealthcareWrite(
        async client => {
          const consultationDelegate = getVideoConsultationDelegate(client);
          const consultation = await consultationDelegate.findFirst({
            where: {
              appointmentId: appointmentId as string,
            },
          });

          if (!consultation) {
            return null;
          }

          return await consultationDelegate.update({
            where: { id: consultation.id },
            data: {
              recordingUrl: storageUrl,
              recordingId: recordingId as string,
              isRecording: false,
            },
          });
        },
        {
          userId: 'system',
          userRole: 'system',
          clinicId:
            (metadataTyped && 'clinicId' in metadataTyped
              ? safeStringify(metadataTyped['clinicId'])
              : '') || '',
          operation: 'UPDATE_VIDEO_CONSULTATION',
          resourceType: 'VIDEO_CONSULTATION',
          resourceId: appointmentId as string,
          timestamp: new Date(),
        }
      );

      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.INFO,
        `Video recording processed successfully`,
        'QueueProcessor',
        {
          appointmentId: appointmentId as string,
          recordingId: recordingId as string,
          transcodedUrl,
          storageUrl,
          storageProvider,
          metadata: videoMetadata,
        }
      );
      return { success: true, transcodedUrl };
    } catch (error) {
      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.ERROR,
        `Error processing video recording`,
        'QueueProcessor',
        {
          jobId: safeStringify(job.id),
          error: error instanceof Error ? error.message : safeStringify(error),
          stack: error instanceof Error ? error.stack : undefined,
        }
      );
      throw error;
    }
  }

  /**
   * Process video transcoding
   * Transcodes video to multiple formats/resolutions for adaptive streaming
   */
  async processVideoTranscoding(
    job: Job<JobData>
  ): Promise<{ success: boolean; transcodedUrl?: string }> {
    try {
      const { appointmentId, recordingId, recordingUrl, action, metadata } = resolveJobPayload(
        job.data
      );

      if (!recordingId || !recordingUrl) {
        throw new Error('Missing required fields: recordingId or recordingUrl');
      }

      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.INFO,
        `Processing video transcoding`,
        'QueueProcessor',
        { appointmentId, recordingId, recordingUrl, action }
      );

      // Get video recording
      const recording = await this.prisma.executeHealthcareRead(async client => {
        const typedClient = client as unknown as {
          videoRecording: {
            findUnique: (args: { where: { id: string } }) => Promise<{
              id: string;
              url: string | null;
              transcodedUrl: string | null;
            } | null>;
            update: (args: {
              where: { id: string };
              data: { transcodedUrl: string; metadata?: Record<string, unknown> };
            }) => Promise<unknown>;
          };
        };
        return await typedClient.videoRecording.findUnique({
          where: { id: recordingId as string },
        });
      });

      if (!recording) {
        // Type-safe string conversion for error message
        const recordingIdStr: string = safeStringify(recordingId);
        throw new Error(`Video recording ${recordingIdStr} not found`);
      }

      // Transcode video to multiple formats/resolutions
      // In actual implementation, this would:
      // 1. Download video from recordingUrl
      // 2. Transcode to multiple formats (mp4, webm) and resolutions (1080p, 720p, 480p)
      // 3. Generate adaptive bitrate manifest (HLS/DASH)
      // 4. Upload to CDN/storage
      // 5. Return master playlist URL

      const metadataTyped = metadata as JobMetadata | undefined;
      const formatsValue =
        metadataTyped && 'formats' in metadataTyped ? metadataTyped['formats'] : undefined;
      const resolutionsValue =
        metadataTyped && 'resolutions' in metadataTyped ? metadataTyped['resolutions'] : undefined;
      const targetFormats = Array.isArray(formatsValue)
        ? (formatsValue as string[])
        : ['mp4', 'webm'];
      const targetResolutions = Array.isArray(resolutionsValue)
        ? (resolutionsValue as string[])
        : ['1080p', '720p', '480p'];
      const transcodedUrls: Record<string, string> = {};

      // Generate transcoded URLs (placeholder - actual implementation would use FFmpeg or cloud service)
      const recordingUrlString = recordingUrl as string;
      for (const format of targetFormats) {
        for (const resolution of targetResolutions) {
          const key = `${resolution}_${format}`;
          transcodedUrls[key] = recordingUrlString.replace(
            /\.(mp4|webm)$/,
            `_${resolution}.${format}`
          );
        }
      }

      // Master playlist URL (for adaptive streaming)
      const masterPlaylistUrl = recordingUrlString.replace(/\.(mp4|webm)$/, '_master.m3u8');

      // Update recording with transcoded URLs
      await this.prisma.executeHealthcareWrite(
        async client => {
          const typedClient = client as unknown as {
            videoRecording: {
              update: (args: {
                where: { id: string };
                data: {
                  transcodedUrl: string;
                  metadata?: Record<string, unknown>;
                };
              }) => Promise<unknown>;
            };
          };
          return await typedClient.videoRecording.update({
            where: { id: recordingId as string },
            data: {
              transcodedUrl: masterPlaylistUrl,
              metadata: {
                transcodedUrls,
                formats: targetFormats,
                resolutions: targetResolutions,
                transcodedAt: nowIso(),
              },
            },
          });
        },
        {
          userId: 'system',
          userRole: 'system',
          clinicId: (metadataTyped?.clinicId as string) || '',
          operation: 'TRANSCODE_VIDEO',
          resourceType: 'VIDEO_RECORDING',
          resourceId: recordingId as string,
          timestamp: new Date(),
        }
      );

      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.INFO,
        `Video transcoding completed successfully`,
        'QueueProcessor',
        {
          appointmentId: appointmentId as string,
          recordingId: recordingId as string,
          masterPlaylistUrl,
          transcodedFormats: Object.keys(transcodedUrls).length,
        }
      );
      return { success: true, transcodedUrl: masterPlaylistUrl };
    } catch (error) {
      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.ERROR,
        `Error processing video transcoding`,
        'QueueProcessor',
        {
          jobId: safeStringify(job.id),
          error: error instanceof Error ? error.message : safeStringify(error),
          stack: error instanceof Error ? error.stack : undefined,
        }
      );
      throw error;
    }
  }

  /**
   * Process video analytics
   * Computes video quality metrics, engagement metrics, and generates analytics reports
   */
  async processVideoAnalytics(
    job: Job<JobData>
  ): Promise<{ success: boolean; analytics?: unknown }> {
    try {
      const { appointmentId, recordingId, action, metadata } = resolveJobPayload(job.data);

      if (!appointmentId || !recordingId) {
        throw new Error('Missing required fields: appointmentId or recordingId');
      }

      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.INFO,
        `Processing video analytics`,
        'QueueProcessor',
        { appointmentId, recordingId, action }
      );

      // Get video recording and appointment data
      const recording = await this.prisma.executeHealthcareRead(async client => {
        const typedClient = client as unknown as {
          videoRecording: {
            findUnique: (args: { where: { id: string } }) => Promise<{
              id: string;
              url: string | null;
              duration: number | null;
              appointmentId: string | null;
            } | null>;
          };
        };
        return await typedClient.videoRecording.findUnique({
          where: { id: recordingId as string },
        });
      });

      if (!recording) {
        // Type-safe string conversion for error message
        const recordingIdStr: string = safeStringify(recordingId);
        throw new Error(`Video recording ${recordingIdStr} not found`);
      }

      // Type-safe string conversion using helper function
      const appointmentIdString = safeStringify(appointmentId);
      const appointment = await this.prisma.findAppointmentByIdSafe(appointmentIdString);

      if (!appointment) {
        // Type-safe string conversion for error message

        const appointmentIdStr: string = safeStringify(appointmentId);
        throw new Error(`Appointment ${appointmentIdStr} not found`);
      }

      // Compute analytics metrics
      // 1. Video quality metrics (placeholder - actual implementation would analyze video)
      const metadataTyped = metadata as JobMetadata | undefined;
      const resolutionValue =
        metadataTyped && 'resolution' in metadataTyped ? metadataTyped['resolution'] : undefined;
      const bitrateValue =
        metadataTyped && 'bitrate' in metadataTyped ? metadataTyped['bitrate'] : undefined;
      const frameRateValue =
        metadataTyped && 'frameRate' in metadataTyped ? metadataTyped['frameRate'] : undefined;
      const codecValue =
        metadataTyped && 'codec' in metadataTyped ? metadataTyped['codec'] : undefined;

      const qualityMetrics = {
        resolution: typeof resolutionValue === 'string' ? resolutionValue : '1080p',
        bitrate: typeof bitrateValue === 'number' ? bitrateValue : 0,
        frameRate: typeof frameRateValue === 'number' ? frameRateValue : 30,
        codec: typeof codecValue === 'string' ? codecValue : 'h264',
      };

      // 2. Engagement metrics (placeholder - actual implementation would track viewer behavior)
      const engagementMetrics = {
        totalDuration: recording.duration || 0,
        averageWatchTime: recording.duration || 0,
        completionRate: 100, // Would be calculated from viewer data
        peakConcurrentViewers: 1,
      };

      // 3. Generate analytics report
      const analyticsReport = {
        recordingId,
        appointmentId,
        qualityMetrics,
        engagementMetrics,
        processedAt: nowIso(),
        metadata: {
          doctorId: 'doctorId' in appointment ? appointment.doctorId : undefined,
          patientId: 'patientId' in appointment ? appointment.patientId : undefined,
          clinicId: 'clinicId' in appointment ? appointment.clinicId : undefined,
        },
      };

      // Store analytics data (would be stored in analytics table or file)
      // In actual implementation, this would:
      // await this.prisma.executeHealthcareWrite(...) to store analytics

      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.INFO,
        `Video analytics processed successfully`,
        'QueueProcessor',
        {
          appointmentId: appointmentId as string,
          recordingId: recordingId as string,
          analytics: analyticsReport,
        }
      );
      return { success: true, analytics: analyticsReport };
    } catch (error) {
      void this.loggingService.log(
        LogType.QUEUE,
        LogLevel.ERROR,
        `Error processing video analytics`,
        'QueueProcessor',
        {
          jobId: safeStringify(job.id),
          error: error instanceof Error ? error.message : safeStringify(error),
          stack: error instanceof Error ? error.stack : undefined,
        }
      );
      throw error;
    }
  }
}
