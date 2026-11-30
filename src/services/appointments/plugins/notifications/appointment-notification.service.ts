import {
  nowIso,
  formatDateKeyInIST,
  formatTimeInIST,
  parseIstDateTime,
} from '@utils/date-time.util';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@config/config.service';
import { CacheService } from '@infrastructure/cache/cache.service';
import { LoggingService } from '@infrastructure/logging';
import { LogType, LogLevel, AppointmentStatus } from '@core/types';
import { EmailService } from '@communication/channels/email/email.service';
import { WhatsAppService } from '@communication/channels/whatsapp/whatsapp.service';
import { PushNotificationService } from '@communication/channels/push/push.service';
import { DeviceTokenService } from '@communication/channels/push/device-token.service';
import {
  SocketService,
  type SocketEventData,
  type SocketEventPrimitive,
} from '@communication/channels/socket/socket.service';
import { DatabaseService } from '@infrastructure/database';
import { NotificationPreferenceService } from '@services/notification/notification-preference.service';
import { mergeAppointmentFacts } from './notification-template-facts';
import {
  APPOINTMENT_INBOX_LOCK_TTL_SECONDS,
  appointmentInboxLockKey,
  buildAppointmentInboxEntry,
} from './appointment-inbox.util';
import { EmailTemplate } from '@core/types';
import { findTreatmentCatalogEntryOrUndefined } from '@core/types/treatment-catalog.types';
import { APPOINTMENT_COMPLETED_PUSH } from '@communication/listeners/appointment-notification-dedup.util';
import type {
  PrismaTransactionClientWithDelegates,
  PrismaDelegateArgs,
} from '@core/types/prisma.types';
import type {
  NotificationData,
  NotificationResult,
  NotificationTemplate,
} from '@core/types/appointment.types';
import type { AppointmentWithRelations } from '@core/types/database.types';
// Re-export types for backward compatibility
export type { NotificationData, NotificationResult, NotificationTemplate };

function resolveText(value: unknown, fallback = ''): string {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  return fallback;
}

function resolveClinicDisplayName(templateData: unknown): string {
  const data = templateData as Record<string, unknown>;
  const directClinicName = resolveText(data['clinicName'] || data['clinicDisplayName'], '');
  if (directClinicName) {
    return directClinicName;
  }

  const nestedClinic = data['clinic'];
  if (nestedClinic && typeof nestedClinic === 'object' && !Array.isArray(nestedClinic)) {
    const clinicRecord = nestedClinic as Record<string, unknown>;
    const clinicName = resolveText(clinicRecord['name'] || clinicRecord['displayName'], '');
    if (clinicName) {
      return clinicName;
    }
  }

  const nestedAppointment = data['appointment'];
  if (
    nestedAppointment &&
    typeof nestedAppointment === 'object' &&
    !Array.isArray(nestedAppointment)
  ) {
    const appointmentRecord = nestedAppointment as Record<string, unknown>;
    const appointmentClinic = appointmentRecord['clinic'];
    if (
      appointmentClinic &&
      typeof appointmentClinic === 'object' &&
      !Array.isArray(appointmentClinic)
    ) {
      const clinicRecord = appointmentClinic as Record<string, unknown>;
      const clinicName = resolveText(clinicRecord['name'] || clinicRecord['displayName'], '');
      if (clinicName) {
        return clinicName;
      }
    }
    const clinicName = resolveText(appointmentRecord['clinicName'], '');
    if (clinicName) {
      return clinicName;
    }
  }

  return resolveText(data['appName'], 'Healthcare App');
}

function resolveServiceLabel(templateData: unknown): string {
  const data = templateData as Record<string, unknown>;
  const directServiceLabel = resolveText(data['serviceLabel'], '');
  if (directServiceLabel) {
    return directServiceLabel;
  }

  const appointmentType = resolveText(data['appointmentType'], '');
  const catalogEntry = findTreatmentCatalogEntryOrUndefined(appointmentType);
  if (catalogEntry?.label) {
    return catalogEntry.label;
  }

  return appointmentType || 'Appointment';
}

/**
 * The user account of the appointment's patient. Every channel addresses the patient by user id
 * (socket room `user:<id>`, email, WhatsApp, push), so this is the id the notice must carry; the
 * row's own patientId is a Patient.id that the socket room would not match.
 */
export function appointmentPatientUserId(
  appointment: Pick<AppointmentWithRelations, 'patient'> | null | undefined
): string | undefined {
  const patient = appointment?.patient;
  const userId = patient?.userId || patient?.user?.id;
  return userId && userId.trim() ? userId : undefined;
}

@Injectable()
export class AppointmentNotificationService {
  private readonly NOTIFICATION_CACHE_TTL = 3600; // 1 hour
  private readonly TEMPLATE_CACHE_TTL = 7200; // 2 hours

  constructor(
    private readonly cacheService: CacheService,
    private readonly loggingService: LoggingService,
    private readonly emailService: EmailService,
    private readonly whatsAppService: WhatsAppService,
    private readonly pushService: PushNotificationService,
    private readonly socketService: SocketService,
    private readonly configService: ConfigService,
    private readonly deviceTokenService: DeviceTokenService,
    private readonly databaseService: DatabaseService,
    private readonly notificationPreferenceService: NotificationPreferenceService
  ) {}

  /**
   * Drops channels the patient has turned off (per-channel toggle or the `appointmentEnabled`
   * category toggle) before `sendNotification` fans out. Previously this service called
   * Email/WhatsApp/Push directly and never consulted preferences at all — unlike
   * `CommunicationService.send()`'s `filterChannelsByPreferences`, which every OTHER
   * notification path in the app already goes through.
   */
  private async filterChannelsByPatientPreference(
    channels: NotificationData['channels'],
    patientId: string,
    notificationId: string
  ): Promise<NotificationData['channels']> {
    if (channels.length === 0) return channels;
    const userId = await this.resolvePatientUserId(patientId, notificationId);
    if (!userId) return channels; // Can't resolve the recipient — fail open, same as before this fix.

    try {
      const prefs = await this.notificationPreferenceService.getPreferences(userId);
      if (prefs.appointmentEnabled === false) return [];
      return channels.filter(channel => {
        switch (channel) {
          case 'email':
            return prefs.emailEnabled !== false;
          case 'whatsapp':
            return prefs.whatsappEnabled !== false;
          case 'sms':
            return prefs.smsEnabled !== false;
          case 'push':
            return prefs.pushEnabled !== false;
          case 'socket':
            return prefs.socketEnabled !== false;
          default:
            return true;
        }
      });
    } catch (error) {
      void this.loggingService.log(
        LogType.ERROR,
        LogLevel.WARN,
        'Failed to load notification preferences; sending to all requested channels',
        'AppointmentNotificationService.filterChannelsByPatientPreference',
        { notificationId, patientId, error: error instanceof Error ? error.message : String(error) }
      );
      return channels;
    }
  }

  /**
   * Send appointment notification through multiple channels
   */
  async sendNotification(requestedNotificationData: NotificationData): Promise<NotificationResult> {
    const notificationData = await this.withAppointmentFacts(requestedNotificationData);
    const notificationId = `notif_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    const sentChannels: string[] = [];
    const failedChannels: string[] = [];
    const errors: string[] = [];

    void this.loggingService.log(
      LogType.NOTIFICATION,
      LogLevel.INFO,
      `Sending appointment notification ${notificationId}`,
      'AppointmentNotificationService',
      {
        appointmentId: notificationData.appointmentId,
        type: notificationData.type,
        channels: notificationData.channels,
      }
    );

    const allowedChannels = await this.filterChannelsByPatientPreference(
      notificationData.channels,
      notificationData.patientId,
      notificationId
    );

    // Process each allowed notification channel (channels the patient opted out of are skipped,
    // not attempted — see filterChannelsByPatientPreference)
    for (const channel of allowedChannels) {
      try {
        await this.sendViaChannel(channel, notificationData, notificationId);
        sentChannels.push(channel);
        void this.loggingService.log(
          LogType.NOTIFICATION,
          LogLevel.INFO,
          `Notification sent via ${channel}`,
          'AppointmentNotificationService',
          { notificationId }
        );
      } catch (_error) {
        failedChannels.push(channel);
        const errorMessage = _error instanceof Error ? _error.message : 'Unknown error';
        errors.push(`${channel}: ${errorMessage}`);
        void this.loggingService.log(
          LogType.ERROR,
          LogLevel.ERROR,
          `Failed to send notification via ${channel}`,
          'AppointmentNotificationService',
          {
            notificationId,
            error: errorMessage,
          }
        );
      }
    }

    // One in-app inbox row per appointment change (web bell / mobile notifications screen).
    await this.recordInAppNotification(notificationData, notificationId);

    // Log the notification attempt
    void this.loggingService.log(
      LogType.NOTIFICATION,
      LogLevel.INFO,
      `Appointment notification ${notificationData.type} sent`,
      'AppointmentNotificationService.sendNotification',
      {
        notificationId,
        appointmentId: notificationData.appointmentId,
        sentChannels,
        failedChannels,
        errors,
      }
    );

    return {
      success: sentChannels.length > 0,
      notificationId,
      sentChannels,
      failedChannels,
      errors: errors.length > 0 ? errors : [],
    };
  }

  /**
   * Persists the in-app inbox row (channel `socket`) for booking / confirmation / reschedule /
   * cancellation / expiry, once per (appointment, type). Best effort: never fails the delivery.
   */
  private async recordInAppNotification(
    notificationData: NotificationData,
    notificationId: string
  ): Promise<void> {
    const { appointmentId, patientId, clinicId, type, templateData } = notificationData;
    const entry = buildAppointmentInboxEntry(type, templateData);
    if (!entry || !appointmentId || !patientId) {
      return;
    }
    try {
      const userId = await this.resolvePatientUserId(patientId, notificationId);
      if (!userId) {
        return;
      }
      const firstForEvent = await this.cacheService.acquireLock(
        appointmentInboxLockKey(appointmentId, type),
        APPOINTMENT_INBOX_LOCK_TTL_SECONDS
      );
      if (!firstForEvent) {
        return;
      }
      await this.databaseService.executeHealthcareWrite(
        async client => {
          const typedClient = client as unknown as PrismaTransactionClientWithDelegates;
          return await typedClient.notification.create({
            data: {
              userId,
              type: 'PUSH_NOTIFICATION',
              channel: 'socket',
              title: entry.title,
              message: entry.message,
              category: 'APPOINTMENT',
              status: 'SENT',
              deliveryStatus: 'DELIVERED',
              sentAt: new Date(),
              deliveredAt: new Date(),
              appointmentId,
              clinicId: clinicId || null,
              data: { appointmentId, type, route: `/appointments/${appointmentId}` },
            } as PrismaDelegateArgs,
          } as PrismaDelegateArgs);
        },
        {
          userId: 'system',
          userRole: 'system',
          clinicId: clinicId || '',
          operation: 'CREATE',
          resourceType: 'NOTIFICATION',
          resourceId: appointmentId,
          timestamp: new Date(),
        }
      );
    } catch (error) {
      void this.loggingService.log(
        LogType.NOTIFICATION,
        LogLevel.WARN,
        'Failed to record in-app appointment notification',
        'AppointmentNotificationService.recordInAppNotification',
        {
          notificationId,
          appointmentId,
          type,
          error: error instanceof Error ? error.message : String(error),
        }
      );
    }
  }

  /**
   * Schedule a notification for future delivery
   */
  async scheduleNotification(
    notificationData: NotificationData,
    scheduledFor: Date
  ): Promise<NotificationResult> {
    const notificationId = `scheduled_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

    void this.loggingService.log(
      LogType.NOTIFICATION,
      LogLevel.INFO,
      `Scheduling notification ${notificationId}`,
      'AppointmentNotificationService',
      {
        appointmentId: notificationData.appointmentId,
        scheduledFor,
      }
    );

    // Store scheduled notification in cache
    const cacheKey = `scheduled_notification:${notificationId}`;
    await this.cacheService.set(
      cacheKey,
      {
        ...notificationData,
        notificationId,
        scheduledFor,
      },
      Math.floor((scheduledFor.getTime() - Date.now()) / 1000)
    );

    return {
      success: true,
      notificationId,
      sentChannels: [],
      failedChannels: [],
      scheduledFor,
    };
  }

  /**
   * Send reminder notifications for upcoming appointments
   */
  async sendReminderNotifications(
    clinicId: string,
    hoursBefore: number = 0.25
  ): Promise<{ processed: number; sent: number; failed: number }> {
    void this.loggingService.log(
      LogType.NOTIFICATION,
      LogLevel.INFO,
      `Sending reminder notifications for clinic ${clinicId}`,
      'AppointmentNotificationService',
      {
        hoursBefore,
      }
    );

    try {
      const now = new Date();
      const windowEnd = new Date(now.getTime() + hoursBefore * 60 * 60 * 1000);

      const appointments = await this.databaseService.findAppointmentsSafe(
        {
          clinicId,
          status: {
            in: [AppointmentStatus.SCHEDULED, AppointmentStatus.CONFIRMED],
          } as never,
          date: {
            gte: now,
            lte: windowEnd,
          } as never,
        } as never,
        {
          orderBy: { date: 'asc' },
          rowLevelSecurity: false,
        }
      );

      let sent = 0;
      let failed = 0;

      for (const appointment of appointments) {
        try {
          const patientName =
            appointment.patient?.user?.name ||
            [appointment.patient?.user?.firstName, appointment.patient?.user?.lastName]
              .filter(Boolean)
              .join(' ') ||
            'Patient';
          const doctorName =
            appointment.doctor?.user?.name ||
            [appointment.doctor?.user?.firstName, appointment.doctor?.user?.lastName]
              .filter(Boolean)
              .join(' ') ||
            'Doctor';
          const clinicName = appointment.clinic?.name || 'Healthcare Clinic';
          const appointmentDate = formatDateKeyInIST(appointment.date);
          const appointmentTime = appointment.time
            ? formatTimeInIST(parseIstDateTime('1970-01-01', appointment.time) ?? appointment.date)
            : formatTimeInIST(appointment.date);

          const result = await this.sendNotification({
            appointmentId: appointment.id,
            patientId: appointment.patientId,
            doctorId: appointment.doctorId,
            clinicId,
            type: 'reminder',
            priority: 'normal',
            channels: ['email', 'whatsapp'],
            templateData: {
              patientName,
              doctorName,
              appointmentDate,
              appointmentTime,
              location: appointment.location?.name || clinicName,
              clinicName,
              appointmentType: appointment.type || 'appointment',
            },
          });

          if (result.success) {
            sent++;
          } else {
            failed++;
          }
        } catch (error) {
          failed++;
          void this.loggingService.log(
            LogType.ERROR,
            LogLevel.ERROR,
            'Failed to send reminder notification for appointment',
            'AppointmentNotificationService.sendReminderNotifications',
            {
              clinicId,
              appointmentId: appointment.id,
              error: error instanceof Error ? error.message : String(error),
            }
          );
        }
      }

      const processed = appointments.length;
      return { processed, sent, failed };
    } catch (error) {
      void this.loggingService.log(
        LogType.ERROR,
        LogLevel.ERROR,
        `Failed to send reminder notifications: ${error instanceof Error ? error.message : String(error)}`,
        'AppointmentNotificationService.sendReminderNotifications',
        {
          clinicId,
          hoursBefore,
          error: error instanceof Error ? error.stack : undefined,
        }
      );
      return { processed: 0, sent: 0, failed: 0 };
    }
  }

  /**
   * Get notification templates
   */
  async getNotificationTemplates(clinicId: string, type?: string): Promise<NotificationTemplate[]> {
    const cacheKey = `notification_templates:${type || 'all'}`;

    try {
      const cached = await this.cacheService.get(cacheKey);
      if (cached && Array.isArray(cached)) {
        return cached as NotificationTemplate[];
      }

      // Get templates from database
      // Note: notificationTemplate model doesn't exist in Prisma schema
      // Return empty array until notificationTemplate model is added
      // Using DatabaseService pattern (no direct Prisma client access)
      const templates: unknown[] = [];

      const templateList: NotificationTemplate[] = templates.map((template: unknown) => {
        const templateData = template as Record<string, unknown>;
        return {
          id: templateData['id'] as string,
          name: templateData['name'] as string,
          type: templateData['type'] as string,
          channels: templateData['channels'] as string[],
          subject: templateData['subject'] as string,
          body: templateData['body'] as string,
          variables: templateData['variables'] as string[],
          isActive: templateData['isActive'] as boolean,
        };
      });

      await this.cacheService.set(cacheKey, templateList, this.TEMPLATE_CACHE_TTL);
      return templateList;
    } catch (_error) {
      void this.loggingService.log(
        LogType.ERROR,
        LogLevel.ERROR,
        'Failed to get notification templates',
        'AppointmentNotificationService',
        {
          error: _error instanceof Error ? _error.message : 'Unknown error',
        }
      );
      return [];
    }
  }

  /**
   * Send notification via specific channel
   */
  private async sendViaChannel(
    channel: string,
    notificationData: NotificationData,
    notificationId: string
  ): Promise<void> {
    switch (channel) {
      case 'email':
        await this.sendEmailNotification(notificationData, notificationId);
        break;

      case 'whatsapp':
        await this.sendWhatsAppNotification(notificationData, notificationId);
        break;

      case 'push':
        await this.sendPushNotification(notificationData, notificationId);
        break;

      case 'socket':
        await this.sendSocketNotification(notificationData, notificationId);
        break;

      default:
        throw new Error(`Unsupported notification channel: ${channel}`);
    }
  }

  /**
   * Send email notification
   */
  private async resolvePatientUserId(
    patientId: string,
    notificationId: string
  ): Promise<string | null> {
    try {
      const patient = await this.databaseService.executeHealthcareRead<{ userId: string } | null>(
        async client => {
          const typedClient = client as unknown as PrismaTransactionClientWithDelegates;
          return (await typedClient.patient.findUnique({
            where: { id: patientId } as PrismaDelegateArgs,
            select: { userId: true } as PrismaDelegateArgs,
          } as PrismaDelegateArgs)) as { userId: string } | null;
        }
      );

      if (patient?.userId) {
        return patient.userId;
      }

      const directUser = await this.databaseService.findUserByIdSafe(patientId);
      if (directUser?.id) {
        return directUser.id;
      }

      void this.loggingService.log(
        LogType.NOTIFICATION,
        LogLevel.WARN,
        'Patient notification recipient could not be resolved from patientId or userId',
        'AppointmentNotificationService.resolvePatientUserId',
        {
          notificationId,
          patientId,
        }
      );

      return null;
    } catch (error) {
      void this.loggingService.log(
        LogType.ERROR,
        LogLevel.WARN,
        'Failed to resolve patient user mapping',
        'AppointmentNotificationService.resolvePatientUserId',
        {
          notificationId,
          patientId,
          error: error instanceof Error ? error.message : String(error),
        }
      );

      return null;
    }
  }

  private async resolveDoctorUserId(
    doctorId: string,
    notificationId: string
  ): Promise<string | null> {
    try {
      const doctor = await this.databaseService.executeHealthcareRead<{ userId: string } | null>(
        async client => {
          const typedClient = client as unknown as PrismaTransactionClientWithDelegates;
          return (await typedClient.doctor.findUnique({
            where: { id: doctorId } as PrismaDelegateArgs,
            select: { userId: true } as PrismaDelegateArgs,
          } as PrismaDelegateArgs)) as { userId: string } | null;
        }
      );

      if (doctor?.userId) {
        return doctor.userId;
      }

      const directUser = await this.databaseService.findUserByIdSafe(doctorId);
      if (directUser?.id) {
        void this.loggingService.log(
          LogType.NOTIFICATION,
          LogLevel.WARN,
          'Doctor record not found, falling back to doctorId as userId',
          'AppointmentNotificationService.resolveDoctorUserId',
          {
            notificationId,
            doctorId,
            userId: directUser.id,
          }
        );

        return directUser.id;
      }

      return null;
    } catch (error) {
      void this.loggingService.log(
        LogType.ERROR,
        LogLevel.WARN,
        'Failed to resolve doctor user mapping',
        'AppointmentNotificationService.resolveDoctorUserId',
        {
          notificationId,
          doctorId,
          error: error instanceof Error ? error.message : String(error),
        }
      );

      return null;
    }
  }

  private async sendEmailNotification(
    notificationData: NotificationData,
    notificationId: string
  ): Promise<void> {
    const { appointmentId, templateData, type, clinicId, patientId } = notificationData;

    const patientUserId = await this.resolvePatientUserId(patientId, notificationId);

    // Fetch patient email using DatabaseService helper method (follows architecture rules)
    let patientEmail: string | undefined;
    try {
      const user = patientUserId
        ? await this.databaseService.findUserByIdSafe(patientUserId)
        : null;
      patientEmail = user?.email || undefined;
    } catch (error) {
      void this.loggingService.log(
        LogType.ERROR,
        LogLevel.WARN,
        `Failed to fetch patient email for notification`,
        'AppointmentNotificationService.sendEmailNotification',
        {
          notificationId,
          patientId,
          patientUserId,
          error: error instanceof Error ? error.message : String(error),
        }
      );
    }

    if (!patientEmail) {
      void this.loggingService.log(
        LogType.ERROR,
        LogLevel.WARN,
        `Skipping email notification - patient email not found`,
        'AppointmentNotificationService.sendEmailNotification',
        {
          notificationId,
          patientId,
          patientUserId,
        }
      );
      return;
    }

    const appointmentType = this.normalizeAppointmentType(templateData.appointmentType);
    const serviceLabel = resolveServiceLabel(templateData);
    const detailsUrl = appointmentId
      ? this.buildAppointmentDetailsUrl(appointmentId, appointmentType)
      : undefined;
    const enrichedTemplateData = {
      ...(templateData as Record<string, unknown>),
      appointmentType,
      serviceLabel,
      detailsUrl,
    };
    const subject = this.getEmailSubject(type, enrichedTemplateData);
    const body = this.getEmailBody(type, enrichedTemplateData);
    const emailTemplate =
      type === 'confirmation' || type === 'created'
        ? EmailTemplate.APPOINTMENT_CONFIRMATION
        : EmailTemplate.APPOINTMENT_REMINDER;

    await this.emailService.sendEmail({
      to: patientEmail,
      subject,
      template: emailTemplate,
      context: {
        patientName: templateData.patientName,
        doctorName: templateData.doctorName,
        appointmentDate: templateData.appointmentDate,
        appointmentTime: templateData.appointmentTime,
        location: templateData.location,
        clinicName: templateData.clinicName,
        appointmentType,
        serviceLabel,
        appointmentId,
        detailsUrl,
      },
      text: body,
      html: body,
      ...(clinicId && { clinicId }), // Pass clinicId for multi-tenant email routing
    });

    void this.loggingService.log(
      LogType.NOTIFICATION,
      LogLevel.INFO,
      `Email notification sent`,
      'AppointmentNotificationService',
      {
        notificationId,
        patientEmail,
        patientUserId,
      }
    );
  }

  /**
   * Template data arrives from many producers with placeholder defaults and raw timestamps. The
   * appointment row is the source of truth for names, date and time, so it is read once here and
   * merged in (see mergeAppointmentFacts); a lookup failure sends the producer's values as-is.
   */
  private async withAppointmentFacts(data: NotificationData): Promise<NotificationData> {
    try {
      const appointment = await this.databaseService.findAppointmentByIdSafe(data.appointmentId);
      return {
        ...data,
        // The recipient is the appointment's patient (as a user id). Producers used to pass the
        // event's userId, which is whoever acted: 'system' for a cron expiry (no one notified)
        // or the doctor who confirmed or completed the visit (the patient's notice to the doctor).
        patientId: appointmentPatientUserId(appointment) ?? data.patientId,
        templateData: mergeAppointmentFacts(data.templateData, appointment, {
          // A follow-up notice names the future follow-up date; its appointmentId is the visit
          // it follows, whose date and time must not replace it.
          rowDescribesVisit: data.type !== 'follow_up',
        }),
      };
    } catch (error) {
      void this.loggingService.log(
        LogType.NOTIFICATION,
        LogLevel.WARN,
        'Could not load the appointment to complete notification template data; sending producer values',
        'AppointmentNotificationService',
        {
          appointmentId: data.appointmentId,
          error: error instanceof Error ? error.message : String(error),
        }
      );
      return data;
    }
  }

  /**
   * Send WhatsApp notification
   * Supports multi-tenant communication via clinicId
   */
  private async sendWhatsAppNotification(
    notificationData: NotificationData,
    notificationId: string
  ): Promise<void> {
    const { templateData, type, patientId, doctorId, clinicId } = notificationData;
    const [patientUserId, doctorUserId] = await Promise.all([
      this.resolvePatientUserId(patientId, notificationId),
      doctorId ? this.resolveDoctorUserId(doctorId, notificationId) : Promise.resolve(null),
    ]);

    // Fetch recipient phone numbers using DatabaseService (follows architecture rules)
    const [patientUser, doctorUser] = await Promise.all([
      patientUserId ? this.databaseService.findUserByIdSafe(patientUserId) : Promise.resolve(null),
      doctorUserId ? this.databaseService.findUserByIdSafe(doctorUserId) : Promise.resolve(null),
    ]);

    const patientPhone = patientUser?.phone || null;
    const doctorPhone = doctorUser?.phone || null;

    if (!patientPhone && !doctorPhone) {
      void this.loggingService.log(
        LogType.NOTIFICATION,
        LogLevel.WARN,
        `Skipping WhatsApp notification - no phone number found`,
        'AppointmentNotificationService',
        { notificationId, patientId, patientUserId, doctorId, doctorUserId }
      );
      return;
    }

    try {
      const appointmentType = this.normalizeAppointmentType(templateData.appointmentType);
      const serviceLabel = resolveServiceLabel(templateData);
      const detailsUrl = this.buildAppointmentDetailsUrl(
        notificationData.appointmentId,
        appointmentType
      );
      const deliveryResults: Array<{ role: 'patient' | 'doctor' | 'clinic_cc'; phone: string }> =
        [];

      const sendForRecipient = async (
        role: 'patient' | 'doctor',
        phone: string | null
      ): Promise<void> => {
        if (!phone) {
          void this.loggingService.log(
            LogType.NOTIFICATION,
            LogLevel.WARN,
            `Skipping WhatsApp notification - no ${role} phone number found`,
            'AppointmentNotificationService',
            { notificationId, patientId, patientUserId, doctorId, doctorUserId }
          );
          return;
        }

        let didSend = false;
        if (type === 'confirmation' || type === 'created') {
          if (role === 'patient') {
            await this.whatsAppService.sendAppointmentConfirmation(
              phone,
              templateData.patientName,
              templateData.doctorName,
              templateData.appointmentDate,
              templateData.appointmentTime,
              templateData.location,
              clinicId,
              detailsUrl,
              appointmentType,
              role,
              serviceLabel
            );
            didSend = true;
          } else if (role === 'doctor') {
            // The doctor's copy used to be free text, which Meta refuses with 131047
            // ("Re-engagement message") unless the doctor replied within the last 24 hours.
            // The confirmation template addressed to the doctor is always deliverable.
            await this.whatsAppService.sendAppointmentConfirmation(
              phone,
              templateData.patientName,
              templateData.doctorName,
              templateData.appointmentDate,
              templateData.appointmentTime,
              templateData.location,
              clinicId,
              detailsUrl,
              appointmentType,
              role,
              serviceLabel
            );
            didSend = true;
          }
        } else if (type === 'reminder' || type === 'updated') {
          if (role === 'patient') {
            await this.whatsAppService.sendAppointmentReminder(
              phone,
              templateData.patientName,
              templateData.doctorName,
              templateData.appointmentDate,
              templateData.appointmentTime,
              templateData.location,
              clinicId,
              detailsUrl,
              appointmentType,
              serviceLabel
            );
            didSend = true;
          }
        }

        if (didSend) {
          deliveryResults.push({ role, phone });
        }
      };

      await sendForRecipient('patient', patientPhone);
      // Notify doctor via WhatsApp for new/updated appointments
      const shouldNotifyDoctor = true;
      if (doctorPhone && shouldNotifyDoctor) {
        await sendForRecipient('doctor', doctorPhone);
      }

      // CC WhatsApp to clinic/owner phone for reminder and appointment update notifications
      // Clinic/owner copy of each patient notification. Configurable; the default keeps the
      // number that has been receiving these copies. Set it empty to turn the copy off.
      const ccPhone = this.configService.getEnv('APPOINTMENT_NOTIFICATION_CC_PHONE', '7218378311');
      if (
        ccPhone &&
        ['reminder', 'updated', 'confirmation', 'created', 'cancellation', 'expired'].includes(type)
      ) {
        try {
          const ccSent = await this.sendClinicCopy(
            type,
            ccPhone,
            templateData,
            appointmentType,
            serviceLabel,
            detailsUrl,
            clinicId
          );
          if (ccSent) {
            deliveryResults.push({ role: 'clinic_cc' as const, phone: ccPhone });
          }
        } catch (ccError) {
          void this.loggingService.log(
            LogType.NOTIFICATION,
            LogLevel.WARN,
            `Failed to send CC WhatsApp to clinic phone`,
            'AppointmentNotificationService',
            {
              notificationId,
              ccPhone,
              type,
              error: ccError instanceof Error ? ccError.message : 'Unknown error',
            }
          );
        }
      }

      if (deliveryResults.length === 0) {
        throw new Error('No WhatsApp recipients were available for notification');
      }

      void this.loggingService.log(
        LogType.NOTIFICATION,
        LogLevel.INFO,
        `WhatsApp notification sent`,
        'AppointmentNotificationService',
        {
          notificationId,
          type,
          clinicId,
          recipients: deliveryResults,
        }
      );
    } catch (error) {
      void this.loggingService.log(
        LogType.ERROR,
        LogLevel.ERROR,
        `Failed to send WhatsApp notification: ${error instanceof Error ? error.message : 'Unknown error'}`,
        'AppointmentNotificationService',
        {
          notificationId,
          error: error instanceof Error ? error.stack : undefined,
        }
      );
      throw error;
    }
  }

  /**
   * Send push notification
   */
  private async sendPushNotification(
    notificationData: NotificationData,
    notificationId: string
  ): Promise<void> {
    const { templateData, type, patientId } = notificationData;
    const patientUserId = await this.resolvePatientUserId(patientId, notificationId);

    // Fetch patient device tokens using DeviceTokenService
    // DeviceTokenService uses in-memory storage (primary) with optional database persistence
    // This follows the architecture pattern: use service layer, not direct database access
    let deviceTokens: string[] = [];
    try {
      const tokenData = patientUserId
        ? await this.deviceTokenService.getActiveUserTokens(patientUserId)
        : [];
      deviceTokens = tokenData.map(token => token.token);
    } catch (error) {
      void this.loggingService.log(
        LogType.ERROR,
        LogLevel.WARN,
        `Failed to fetch device tokens for push notification`,
        'AppointmentNotificationService.sendPushNotification',
        {
          notificationId,
          patientId,
          patientUserId,
          error: error instanceof Error ? error.message : String(error),
        }
      );
    }

    if (deviceTokens.length === 0) {
      void this.loggingService.log(
        LogType.NOTIFICATION,
        // Expected for patients who only use the web app; nothing to act on, so it is not an error.
        LogLevel.DEBUG,
        `Skipping push notification - no device tokens found`,
        'AppointmentNotificationService.sendPushNotification',
        {
          notificationId,
          patientId,
          patientUserId,
        }
      );
      return;
    }

    const title = this.getPushTitle(type, templateData);
    const body = this.getPushBody(type, templateData);

    for (const token of deviceTokens) {
      await this.pushService.sendToDevice(token, {
        title,
        body,
        data: {
          appointmentId: notificationData.appointmentId,
          type: notificationData.type,
        },
      });
    }

    void this.loggingService.log(
      LogType.NOTIFICATION,
      LogLevel.INFO,
      `Push notification sent`,
      'AppointmentNotificationService',
      {
        notificationId,
        deviceTokens: deviceTokens.length,
        patientUserId,
      }
    );
  }

  /**
   * Send socket notification
   */
  private async sendSocketNotification(
    notificationData: NotificationData,
    notificationId: string
  ): Promise<void> {
    const { appointmentId, patientId, clinicId, type, templateData } = notificationData;

    // Convert templateData to SocketEventData format (exclude changes field as it may contain non-primitives)
    // SocketEventData only accepts primitives: string | number | boolean | null
    const socketData: Record<string, string | number | boolean | null> = {
      patientName: templateData.patientName,
      doctorName: templateData.doctorName,
      appointmentDate: templateData.appointmentDate,
      appointmentTime: templateData.appointmentTime,
      location: templateData.location,
      clinicName: templateData.clinicName,
    };

    const appointmentType = templateData['appointmentType'];
    if (appointmentType) {
      socketData['appointmentType'] = appointmentType;
    }
    const notes = templateData['notes'];
    if (notes) {
      socketData['notes'] = notes;
    }
    const rescheduleUrl = templateData['rescheduleUrl'];
    if (rescheduleUrl) {
      socketData['rescheduleUrl'] = rescheduleUrl;
    }
    const cancelUrl = templateData['cancelUrl'];
    if (cancelUrl) {
      socketData['cancelUrl'] = cancelUrl;
    }
    // Note: changes field is excluded from socket data as it may contain non-primitive values
    // Changes are only used in email/notification templates, not socket events

    // Send to patient's personal room
    // socketData contains only primitives, so it's compatible with SocketEventData
    // The 'data' field contains a Record<string, SocketEventPrimitive> which is valid
    // Type assertion needed because TypeScript needs explicit confirmation of nested Record structure
    const eventData: SocketEventData = {
      appointmentId,
      type,
      data: socketData as Record<string, SocketEventPrimitive>,
      timestamp: nowIso(),
    };
    void this.socketService.sendToUser(patientId, 'appointment_notification', eventData);

    // Send to clinic room for staff
    const clinicEventData: SocketEventData = {
      appointmentId,
      patientId,
      type,
      timestamp: nowIso(),
    };
    void this.socketService.sendToRoom(`clinic:${clinicId}`, 'appointment_update', clinicEventData);

    await this.loggingService.log(
      LogType.NOTIFICATION,
      LogLevel.INFO,
      `Socket notification sent`,
      'AppointmentNotificationService',
      {
        notificationId,
        patientId,
        clinicId,
      }
    );
  }

  /**
   * Get email subject based on notification type
   */
  private getEmailSubject(type: string, templateData: unknown): string {
    const displayName = resolveClinicDisplayName(templateData);
    const subjects = {
      reminder: `Appointment reminder from ${displayName}`,
      confirmation: `Appointment confirmed by ${displayName}`,
      cancellation: `Appointment cancellation notice from ${displayName}`,
      expired: `Appointment expired from ${displayName}`,
      reschedule: `Appointment rescheduled by ${displayName}`,
      follow_up: `Follow-up required from ${displayName}`,
    };

    return subjects[type as keyof typeof subjects] || 'APPOINTMENT NOTIFICATION';
  }

  /**
   * Get email body based on notification type
   */
  private getEmailBody(type: string, templateData: unknown): string {
    const data = templateData as Record<string, unknown>;
    const displayName = resolveClinicDisplayName(templateData);
    const patientName = resolveText(data['patientName'], 'there');
    const doctorName = resolveText(data['doctorName'], 'Doctor');
    const appointmentDate = resolveText(data['appointmentDate'], 'soon');
    const appointmentTime = resolveText(data['appointmentTime'], 'TBD');
    const location = resolveText(data['location'], displayName);
    const appointmentType = this.normalizeAppointmentType(
      resolveText(data['appointmentType'], 'appointment')
    );
    const serviceLabel = resolveText(data['serviceLabel'], appointmentType);
    const detailsUrl = resolveText(data['detailsUrl'], '');
    const cancellationReason = resolveText(data['cancellationReason'], '');
    const cancelledBy = resolveText(data['cancelledBy'], '');
    const isVideoAppointment = appointmentType === 'video';
    const locationRow = isVideoAppointment ? '' : `<p><strong>Location:</strong> ${location}</p>`;
    const appointmentVenueText = isVideoAppointment ? '' : ` at ${displayName}`;
    const joinLinkRow =
      isVideoAppointment && detailsUrl
        ? `
        <p><a href="${detailsUrl}">Join video appointment</a></p>
        <p>${detailsUrl}</p>
      `
        : detailsUrl
          ? `<p><a href="${detailsUrl}">View appointment details</a></p>`
          : '';
    const typeLabel =
      appointmentType === 'video' ? 'video appointment' : `${serviceLabel} appointment`;
    const videoScheduledLine = `scheduled for ${appointmentDate} at ${appointmentTime}`;
    const bodies = {
      reminder: `
        <h2>Appointment Reminder</h2>
        <p>Hello ${patientName},</p>
        <p>This is a reminder for your ${typeLabel} with ${doctorName}${appointmentVenueText}.</p>
        <p><strong>Date:</strong> ${appointmentDate}</p>
        <p><strong>Time:</strong> ${appointmentTime}</p>
        ${locationRow}
        ${isVideoAppointment ? joinLinkRow : ''}
        <p>${isVideoAppointment ? 'Please use the join link above at the scheduled time.' : 'Please arrive 15 minutes early and bring any required documents.'}</p>
      `,
      confirmation: `
        <h2>Appointment Confirmed</h2>
        <p>Hello ${patientName},</p>
        <p>Your ${typeLabel} with ${doctorName}${appointmentVenueText} has been confirmed.</p>
        <p><strong>Date:</strong> ${appointmentDate}</p>
        <p><strong>Time:</strong> ${appointmentTime}</p>
        ${locationRow}
        ${joinLinkRow}
        <p>${isVideoAppointment ? 'Please use the video join link above at the scheduled time.' : 'Please open your appointment details in the app for location or join link.'}</p>
      `,
      cancellation: `
        <h2>Appointment Cancelled</h2>
        <p>Hello ${patientName},</p>
        <p>
          ${
            isVideoAppointment
              ? `Your ${typeLabel} with ${doctorName} ${videoScheduledLine} has been cancelled.`
              : `Your ${typeLabel} with ${doctorName} at ${displayName} ${videoScheduledLine} has been cancelled.`
          }
        </p>
        ${cancellationReason ? `<p><strong>Reason:</strong> ${cancellationReason}</p>` : ''}
        ${cancelledBy ? `<p><strong>Cancelled by:</strong> ${cancelledBy}</p>` : ''}
        ${
          appointmentType === 'video'
            ? '<p>The video consultation link for this appointment is no longer active.</p>'
            : ''
        }
        <p>Please contact the clinic if you need to reschedule or have any questions.</p>
      `,
      expired: `
        <h2>Appointment Expired</h2>
        <p>Hello ${patientName},</p>
        <p>
          ${
            isVideoAppointment
              ? `Your ${typeLabel} with ${doctorName} ${videoScheduledLine} has expired because nobody joined within the allowed video window.`
              : `Your ${typeLabel} with ${doctorName} at ${displayName} ${videoScheduledLine} has expired.`
          }
        </p>
        ${
          isVideoAppointment
            ? '<p>The video consultation link for this appointment is no longer active.</p>'
            : ''
        }
        <p>Please contact the clinic if you need help rescheduling.</p>
      `,
      reschedule: `
        <h2>Appointment Rescheduled</h2>
        <p>Hello ${patientName},</p>
        <p>Your ${typeLabel} with ${doctorName}${appointmentVenueText} has been rescheduled.</p>
        <p><strong>New Date:</strong> ${appointmentDate}</p>
        <p><strong>New Time:</strong> ${appointmentTime}</p>
        ${locationRow}
        ${isVideoAppointment ? joinLinkRow : ''}
      `,
    };

    return bodies[type as keyof typeof bodies] || 'APPOINTMENT NOTIFICATION';
  }

  /**
   * Get push notification title
   */
  private getPushTitle(type: string, templateData: unknown): string {
    const data = templateData as Record<string, unknown>;
    const displayName = resolveText(data['clinicName'] || data['appName'], 'Healthcare App');
    const titles = {
      reminder: `Appointment Reminder - ${displayName}`,
      confirmation: `Appointment Confirmed`,
      cancellation: `Appointment Cancelled`,
      expired: `Appointment Expired`,
      reschedule: `Appointment Rescheduled`,
      follow_up: `Follow-up Required`,
      created: `Appointment Booked`,
      updated: `Appointment Update`,
      completed: APPOINTMENT_COMPLETED_PUSH.title,
      prescription: `Prescription Ready`,
    };

    if (type === 'created' && isAwaitingPayment(templateData)) {
      return 'Complete payment to confirm';
    }
    return titles[type as keyof typeof titles] || 'Appointment Notification';
  }

  /**
   * Get push notification body
   */
  private getPushBody(type: string, templateData: unknown): string {
    if (type === 'created' && isAwaitingPayment(templateData)) {
      return 'Your appointment is scheduled. Please complete the payment to confirm your appointment.';
    }
    const bodies = {
      reminder: 'You have an upcoming appointment. Open the app for details.',
      confirmation: 'Your appointment has been confirmed. Open the app for details.',
      cancellation: `Your appointment has been cancelled`,
      expired: `Your appointment has expired`,
      reschedule: `Your appointment has been rescheduled`,
      follow_up: `Please schedule a follow-up appointment`,
      created: 'Your appointment has been booked. Open the app for details.',
      updated: 'There is an update to your appointment. Open the app for details.',
      completed: APPOINTMENT_COMPLETED_PUSH.body,
      prescription: 'Your prescription is ready. Open the app for details.',
    };

    return bodies[type as keyof typeof bodies] || 'Appointment notification';
  }

  private normalizeAppointmentType(appointmentType?: string): string {
    const normalized = (appointmentType || '').trim().toUpperCase();
    if (normalized === 'VIDEO_CALL' || normalized === 'VIDEO') {
      return 'video';
    }
    if (normalized === 'IN_PERSON' || normalized === 'INPERSON' || normalized === 'IN-PERSON') {
      return 'in-person';
    }
    if (normalized === 'HOME_VISIT' || normalized === 'HOME VISIT') {
      return 'home-visit';
    }
    return appointmentType?.trim() || 'in-person';
  }

  private buildAppointmentDetailsUrl(appointmentId: string, appointmentType: string): string {
    const frontendBaseUrl =
      this.configService.getEnv('FRONTEND_URL') ||
      this.configService.getEnv('NEXT_PUBLIC_APP_URL') ||
      'http://localhost:3000';
    const normalizedFrontendUrl = frontendBaseUrl.replace(/\/+$/, '');

    if (appointmentType === 'video') {
      return `${normalizedFrontendUrl}/meet/${encodeURIComponent(appointmentId)}`;
    }

    return `${normalizedFrontendUrl}/patient/appointments?appointmentId=${encodeURIComponent(appointmentId)}`;
  }

  /**
   * The clinic/owner copy of a patient notification. Meta delivers free text only inside a
   * 24-hour window the recipient opened by replying (error 131047 otherwise), so the copy rides
   * the approved confirmation or reminder template, with the greeting slot marking it as a copy.
   * Cancellation and expiry have no template and stay free text.
   */
  private async sendClinicCopy(
    type: NotificationData['type'],
    ccPhone: string,
    templateData: NotificationData['templateData'],
    appointmentType: string,
    serviceLabel: string | undefined,
    detailsUrl: string | undefined,
    clinicId: string | undefined
  ): Promise<boolean> {
    const copyGreeting = `${resolveText(templateData.patientName, 'Patient')} (clinic copy)`;

    if (type === 'confirmation' || type === 'created') {
      return await this.whatsAppService.sendAppointmentConfirmation(
        ccPhone,
        copyGreeting,
        templateData.doctorName,
        templateData.appointmentDate,
        templateData.appointmentTime,
        templateData.location,
        clinicId,
        detailsUrl,
        appointmentType,
        'patient',
        serviceLabel
      );
    }

    if (type === 'reminder' || type === 'updated') {
      return await this.whatsAppService.sendAppointmentReminder(
        ccPhone,
        copyGreeting,
        templateData.doctorName,
        templateData.appointmentDate,
        templateData.appointmentTime,
        templateData.location,
        clinicId,
        detailsUrl,
        appointmentType,
        serviceLabel
      );
    }

    const ccMessage = this.buildClinicCCMessage(
      type,
      templateData,
      appointmentType,
      serviceLabel,
      detailsUrl
    );
    return await this.whatsAppService.sendCustomMessage(ccPhone, ccMessage, clinicId);
  }

  private buildClinicCCMessage(
    type: string,
    templateData: Record<string, unknown>,
    appointmentType?: string,
    serviceLabel?: string,
    detailsUrl?: string
  ): string {
    const patientName = resolveText(templateData['patientName'] as string | undefined, 'Patient');
    const doctorName = resolveText(templateData['doctorName'] as string | undefined, 'Doctor');
    const appointmentDate = resolveText(
      templateData['appointmentDate'] as string | undefined,
      'TBD'
    );
    const appointmentTime = resolveText(
      templateData['appointmentTime'] as string | undefined,
      'TBD'
    );
    const typeLabel = resolveText(
      serviceLabel,
      resolveText(appointmentType, 'in-person')
    ).toUpperCase();

    const typeLabels: Record<string, string> = {
      reminder: `Reminder sent to ${patientName}`,
      updated: `Appointment updated for ${patientName}`,
      confirmation: `Confirmation sent to ${patientName}`,
      created: `New appointment created for ${patientName}`,
      cancellation: `Cancellation sent to ${patientName}`,
      expired: `Expiry notice sent to ${patientName}`,
    };

    const header = typeLabels[type] || `Notification for ${patientName}`;
    const joinLink = detailsUrl ? `\nLink: ${detailsUrl}` : '';

    return [
      header,
      '',
      `Patient: ${patientName}`,
      `Doctor: ${doctorName}`,
      `Type: ${typeLabel}`,
      `Date: ${appointmentDate}`,
      `Time: ${appointmentTime}`,
      `${joinLink}`.trim(),
    ]
      .filter(Boolean)
      .join('\n');
  }

  private buildDoctorDailySummaryMessage(
    doctorName: string,
    clinicName: string,
    appointments: Array<{
      patientName: string;
      date: string;
      time: string;
      location?: string;
      appointmentType?: string;
    }>
  ): string {
    const today = formatDateKeyInIST(new Date());
    const clinicLabel = resolveText(clinicName, 'Healthcare Clinic');
    const lines: string[] = [
      `Daily Appointment Summary - ${doctorName}`,
      `Date: ${today}`,
      '',
      `You have ${appointments.length} appointment(s) today:`,
      '',
    ];

    appointments.forEach((apt, index) => {
      const typeLabel = resolveText(apt.appointmentType, 'consultation').toUpperCase();
      const locationLabel = resolveText(apt.location, clinicLabel);
      lines.push(`${index + 1}. ${apt.patientName}`);
      lines.push(`   Type: ${typeLabel}`);
      lines.push(`   Time: ${apt.time}`);
      lines.push(`   Location: ${locationLabel}`);
      lines.push('');
    });

    lines.push('Reply to this message for any changes or cancellations.');

    return lines.join('\n');
  }
}

/** A booking that is scheduled but not confirmed until it is paid (templateData.awaitingPayment). */
function isAwaitingPayment(templateData: unknown): boolean {
  return (
    typeof templateData === 'object' &&
    templateData !== null &&
    (templateData as Record<string, unknown>)['awaitingPayment'] === true
  );
}
