import { nowIso, formatDateInIST, formatTimeInIST, parseIstDateTime } from '@utils/date-time.util';
/**
 * Notification Event Listener
 * ============================
 * Listens to business events and triggers appropriate communication
 * Bridges the central event system to the unified CommunicationService
 *
 * @module NotificationEventListener
 * @description Event-driven communication trigger system using CommunicationService
 */

import { Injectable, OnModuleInit, Inject, forwardRef } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
// Use direct imports to avoid TDZ issues with barrel exports
import { EventService } from '@infrastructure/events/event.service';
import { CommunicationService } from '@communication/communication.service';
import { AppointmentNotificationService } from '@services/appointments/plugins/notifications/appointment-notification.service';
import { LoggingService } from '@infrastructure/logging/logging.service';
import { DatabaseService } from '@infrastructure/database/database.service';
import {
  LogType,
  LogLevel,
  EventCategory,
  EventPriority,
  type IEventService,
  isEventService,
} from '@core/types';
import {
  CommunicationCategory,
  CommunicationPriority,
  type CommunicationChannel,
} from '@core/types';
import { findTreatmentCatalogEntryOrUndefined } from '@core/types/treatment-catalog.types';
import type { NotificationData } from '@core/types/appointment.types';
import type { EnterpriseEventPayload } from '@core/types';
import {
  APPOINTMENT_COMPLETED_EVENT,
  AppointmentNotificationDedup,
  appointmentCompletedChannels,
} from '@communication/listeners/appointment-notification-dedup.util';
import {
  QUEUE_PATIENT_ALERT_EVENT,
  isQueuePatientAlertEvent,
  queuePatientAlertContent,
  queuePatientAlertRecipientUserId,
} from '@communication/listeners/queue-patient-alert.util';
import {
  isQueueBoardEventWithoutPatient,
  recipientUserIds,
  remapRecipientUserIds,
  type NotificationRecipient,
} from '@communication/listeners/recipient-user-id.util';
import { loginAlertContent } from '@communication/listeners/login-alert-content.util';
import {
  MilestoneDedup,
  medicineDeskMilestone,
  medicineDeskMilestoneContent,
  type MedicineDeskDetails,
} from '@communication/listeners/medicine-desk-notification.util';

function resolveText(value: unknown, fallback = ''): string {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  return fallback;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Users to tell about a video visit event: the patient (`userId` on the envelope) and, when it is
 * a different account, the user who booked the visit (`metadata.bookerUserId`). VideoService
 * resolves both when it emits, so no lookup is needed here. The clinician is never included.
 */
function resolveVideoVisitRecipientUserIds(payload: EnterpriseEventPayload): string[] {
  const candidates: unknown[] = [payload.userId, payload.metadata?.['bookerUserId']];
  const userIds = candidates
    .map(candidate => resolveText(candidate).trim())
    .filter(candidate => candidate.length > 0);
  return [...new Set(userIds)];
}

/**
 * Metadata keys that must not travel in the push/socket `data` of an event, whatever the emitter
 * put in `metadata`. The "complete this visit" reminder still carries the patient's name from the
 * scheduler; the text is generic, so the name is dropped here too rather than reaching the device.
 */
const NOTIFICATION_METADATA_BLOCKLIST: Readonly<Record<string, readonly string[]>> = {
  'video.consultation.completion_pending': ['patientName'],
};

function sanitizeNotificationMetadata(
  eventType: string,
  metadata: Record<string, unknown>
): Record<string, unknown> {
  const blocked = NOTIFICATION_METADATA_BLOCKLIST[eventType];
  if (!blocked) {
    return metadata;
  }
  return Object.fromEntries(Object.entries(metadata).filter(([key]) => !blocked.includes(key)));
}

/**
 * `started` tells the patient only when the DOCTOR starts the visit for the first time (a rejoin,
 * or a patient/front desk opening the room, notifies nobody). `ended` is only emitted when the
 * visit was completed (by its doctor or a clinic admin), so it always notifies.
 */
function shouldNotifyVideoVisitEvent(payload: EnterpriseEventPayload): boolean {
  if (payload.eventType !== 'video.consultation.started') {
    return true;
  }
  return payload.metadata?.['actorRole'] === 'doctor' && payload.metadata?.['firstStart'] === true;
}

/**
 * Event-to-Communication mapping rules
 */
interface CommunicationRule {
  eventPattern: string | RegExp;
  category: CommunicationCategory;
  channels?: CommunicationChannel[];
  priority: CommunicationPriority;
  template?: string;
  recipients: (payload: EnterpriseEventPayload) => Array<{
    userId?: string;
    email?: string;
    phoneNumber?: string;
    deviceToken?: string;
    socketRoom?: string;
  }>;
  shouldNotify: (_payload: EnterpriseEventPayload) => boolean;
  /** In-app plus only the first reachable out-of-app channel of `channels` (one message). */
  singleExternalChannel?: boolean;
  /** The emitter already sends at most one message per happening (its own idempotency key). */
  skipRateLimit?: boolean;
}

const DESK_MILESTONE_DEDUP_TTL_MS = 30 * 60_000;
/** Repeats of the same appointment event inside this window are one notification. */
const APPOINTMENT_NOTIFICATION_DEDUP_TTL_MS = 30_000;
/** A booking and a check-in of one appointment this close together (a walk-in) notify once. */
const APPOINTMENT_FIRST_CONTACT_WINDOW_MS = 2 * 60_000;

/**
 * A field of a medicine-desk event. The simple `emit` wraps the data in an envelope: routing ids
 * are lifted into `metadata`, everything else (action, prescriptionId) stays in `payload`.
 */
function deskPayloadValue(payload: EnterpriseEventPayload, key: string): string {
  const root = payload as unknown as Record<string, unknown>;
  const inner = root['payload'];
  const innerValue =
    inner && typeof inner === 'object' ? (inner as Record<string, unknown>)[key] : undefined;
  const value = payload.metadata?.[key] ?? root[key] ?? innerValue ?? '';
  return typeof value === 'string' ? value : '';
}

/** A numeric field of a medicine-desk payload (0 when missing / not a number). */
function deskPayloadNumber(payload: EnterpriseEventPayload, key: string): number {
  const root = payload as unknown as Record<string, unknown>;
  const inner = root['payload'];
  const innerValue =
    inner && typeof inner === 'object' ? (inner as Record<string, unknown>)[key] : undefined;
  const value = Number(payload.metadata?.[key] ?? root[key] ?? innerValue ?? 0);
  return Number.isFinite(value) ? value : 0;
}

/** Prescription facts of a medicine-desk payload the patient message is built from. */
function deskDetails(payload: EnterpriseEventPayload): MedicineDeskDetails {
  return {
    medicationCount: deskPayloadNumber(payload, 'medicationCount'),
    pendingAmount: deskPayloadNumber(payload, 'pendingAmount'),
    doctorName: deskPayloadValue(payload, 'doctorName'),
  };
}

@Injectable()
export class NotificationEventListener implements OnModuleInit {
  private readonly communicationRules: CommunicationRule[] = [
    // EHR Events - Generic Pattern
    {
      eventPattern:
        /^ehr\.(medical_history|lab_report|radiology_report|surgical_record|vital|allergy|medication|immunization)\.created$/,
      category: CommunicationCategory.EHR_RECORD,
      channels: ['socket', 'push', 'email', 'whatsapp'],
      priority: CommunicationPriority.HIGH,
      template: 'ehr_record_created',
      recipients: payload => {
        const recipients: Array<{
          userId?: string;
          email?: string;
          deviceToken?: string;
          socketRoom?: string;
        }> = [];
        if (payload.userId) {
          recipients.push({
            userId: payload.userId,
            socketRoom: `user:${payload.userId}`,
          });
        }
        if (payload.clinicId) {
          // Add clinic staff based on event type
          recipients.push({
            userId: payload.clinicId,
            socketRoom: `clinic:${payload.clinicId}`,
          });
        }
        return recipients;
      },
      shouldNotify: () => true,
    },
    // EHR Critical Alerts - Vital Signs Out of Range
    {
      eventPattern: /^ehr\.vital\.created$/,
      category: CommunicationCategory.EHR_RECORD,
      channels: ['socket', 'push', 'email', 'whatsapp'],
      priority: CommunicationPriority.CRITICAL,
      template: 'vital_critical_alert',
      recipients: payload => {
        const recipients: Array<{
          userId?: string;
          email?: string;
          deviceToken?: string;
          socketRoom?: string;
        }> = [];
        // Check if vital signs are out of range (metadata should contain this info)
        const isCritical = payload.metadata?.['isCritical'] as boolean | undefined;
        if (isCritical) {
          if (payload.userId) {
            recipients.push({
              userId: payload.userId,
              socketRoom: `user:${payload.userId}`,
            });
          }
          if (payload.clinicId) {
            // Alert clinic staff for critical vitals
            recipients.push({
              socketRoom: `clinic:${payload.clinicId}:doctors`,
            });
          }
        }
        return recipients;
      },
      shouldNotify: payload => {
        // Only notify if vital signs are critical
        return (payload.metadata?.['isCritical'] as boolean | undefined) === true;
      },
    },
    // EHR Critical Alerts - Critical Allergy Added
    {
      eventPattern: /^ehr\.allergy\.created$/,
      category: CommunicationCategory.EHR_RECORD,
      channels: ['socket', 'push', 'email', 'whatsapp'],
      priority: CommunicationPriority.CRITICAL,
      template: 'allergy_critical_alert',
      recipients: payload => {
        const recipients: Array<{
          userId?: string;
          email?: string;
          deviceToken?: string;
          socketRoom?: string;
        }> = [];
        // Check if allergy is critical/severe
        const severity = payload.metadata?.['severity'] as string | undefined;
        const isCritical = severity === 'severe' || severity === 'critical';
        if (isCritical) {
          if (payload.userId) {
            recipients.push({
              userId: payload.userId,
              socketRoom: `user:${payload.userId}`,
            });
          }
          if (payload.clinicId) {
            // Alert clinic staff for critical allergies
            recipients.push({
              socketRoom: `clinic:${payload.clinicId}:doctors`,
            });
          }
        }
        return recipients;
      },
      shouldNotify: payload => {
        // Only notify if allergy is critical/severe
        const severity = payload.metadata?.['severity'] as string | undefined;
        return severity === 'severe' || severity === 'critical';
      },
    },
    // EHR Surgical Record Created - Specific Notification
    {
      eventPattern: /^ehr\.surgical_record\.created$/,
      category: CommunicationCategory.EHR_RECORD,
      channels: ['socket', 'push', 'email', 'whatsapp'],
      priority: CommunicationPriority.HIGH,
      template: 'surgical_record_created',
      recipients: payload => {
        const recipients: Array<{
          userId?: string;
          email?: string;
          deviceToken?: string;
          socketRoom?: string;
        }> = [];
        if (payload.userId) {
          recipients.push({
            userId: payload.userId,
            socketRoom: `user:${payload.userId}`,
          });
        }
        if (payload.clinicId) {
          // Notify clinic staff about surgical records
          recipients.push({
            socketRoom: `clinic:${payload.clinicId}:doctors`,
          });
        }
        return recipients;
      },
      shouldNotify: () => true,
    },
    // EHR Immunization Record Created - Specific Notification
    {
      eventPattern: /^ehr\.immunization\.created$/,
      category: CommunicationCategory.EHR_RECORD,
      channels: ['socket', 'push', 'email', 'whatsapp'],
      priority: CommunicationPriority.NORMAL,
      template: 'immunization_record_created',
      recipients: payload => {
        const recipients: Array<{
          userId?: string;
          email?: string;
          deviceToken?: string;
          socketRoom?: string;
        }> = [];
        if (payload.userId) {
          recipients.push({
            userId: payload.userId,
            socketRoom: `user:${payload.userId}`,
          });
        }
        return recipients;
      },
      shouldNotify: () => true,
    },
    // EHR Prescription Created - Patient, Doctor, and Clinic Notification
    {
      eventPattern: /^ehr\.prescription\.created$/,
      category: CommunicationCategory.PRESCRIPTION,
      channels: ['socket', 'push', 'email', 'whatsapp'],
      priority: CommunicationPriority.HIGH,
      template: 'prescription_created',
      recipients: payload => {
        const recipients: Array<{
          userId?: string;
          email?: string;
          deviceToken?: string;
          socketRoom?: string;
        }> = [];
        const patientId =
          payload.userId ||
          (payload.metadata?.['patientId'] as string | undefined) ||
          ((payload as unknown as Record<string, unknown>)['patientId'] as string | undefined);
        const doctorId =
          (payload.metadata?.['doctorId'] as string | undefined) ||
          ((payload as unknown as Record<string, unknown>)['doctorId'] as string | undefined);

        if (patientId) {
          recipients.push({
            userId: patientId,
            socketRoom: `user:${patientId}`,
          });
        }
        if (doctorId) {
          recipients.push({
            userId: doctorId,
            socketRoom: `user:${doctorId}`,
          });
        }
        if (payload.clinicId) {
          recipients.push({
            socketRoom: `clinic:${payload.clinicId}`,
          });
        }
        return recipients;
      },
      shouldNotify: () => true,
    },
    // Diet Plan Created/Generated - Care Plan Notification
    {
      eventPattern: /^diet\.plan\.(created|generated)$/,
      category: CommunicationCategory.PRESCRIPTION,
      channels: ['socket', 'push', 'email', 'whatsapp'],
      priority: CommunicationPriority.NORMAL,
      template: 'diet_plan_ready',
      recipients: payload => {
        const recipients: Array<{
          userId?: string;
          email?: string;
          deviceToken?: string;
          socketRoom?: string;
        }> = [];
        const patientId =
          payload.userId ||
          (payload.metadata?.['patientId'] as string | undefined) ||
          ((payload as unknown as Record<string, unknown>)['patientId'] as string | undefined);
        const doctorId =
          (payload.metadata?.['doctorId'] as string | undefined) ||
          ((payload as unknown as Record<string, unknown>)['doctorId'] as string | undefined);

        if (patientId) {
          recipients.push({
            userId: patientId,
            socketRoom: `user:${patientId}`,
          });
        }
        if (doctorId) {
          recipients.push({
            userId: doctorId,
            socketRoom: `user:${doctorId}`,
          });
        }
        if (payload.clinicId) {
          recipients.push({
            socketRoom: `clinic:${payload.clinicId}`,
          });
        }
        return recipients;
      },
      shouldNotify: () => true,
    },
    // Pharmacy Medicine Desk Queue Updates: the patient is told when the prescription reaches
    // the pharmacy (ready, amount to pay) and when medicines are ready to collect (dispensed),
    // once per prescription and milestone, in-app plus ONE out-of-app channel in preference
    // order. Staff screens refresh from the socket broadcaster.
    {
      eventPattern: /^pharmacy\.medicine_desk\.updated$/,
      category: CommunicationCategory.PRESCRIPTION,
      channels: ['socket', 'push', 'whatsapp', 'email'],
      singleExternalChannel: true,
      priority: CommunicationPriority.NORMAL,
      template: 'pharmacy_medicine_desk_update',
      recipients: payload => {
        const patientId =
          deskPayloadValue(payload, 'patientUserId') || deskPayloadValue(payload, 'patientId');
        return patientId ? [{ userId: patientId, socketRoom: `user:${patientId}` }] : [];
      },
      shouldNotify: payload => {
        const milestone = medicineDeskMilestone(
          deskPayloadValue(payload, 'action'),
          deskDetails(payload)
        );
        if (!milestone) return false;
        const prescriptionId =
          deskPayloadValue(payload, 'prescriptionId') || deskPayloadValue(payload, 'entryId');
        return this.deskMilestoneDedup.firstTime(`${prescriptionId}:${milestone}`, Date.now());
      },
    },
    // Ayurveda: Prakriti Assessment Completed
    {
      eventPattern: /^ayurveda\.prakriti\.assessed$/,
      category: CommunicationCategory.PRESCRIPTION,
      channels: ['socket', 'push', 'email', 'whatsapp'],
      priority: CommunicationPriority.NORMAL,
      template: 'ayurveda_prakriti_result',
      recipients: payload => {
        const recipients: Array<{
          userId?: string;
          email?: string;
          deviceToken?: string;
          socketRoom?: string;
        }> = [];
        const patientId =
          (payload.metadata?.['patientId'] as string | undefined) ||
          ((payload as unknown as Record<string, unknown>)['patientId'] as string | undefined);
        const doctorId =
          (payload.metadata?.['doctorId'] as string | undefined) ||
          ((payload as unknown as Record<string, unknown>)['doctorId'] as string | undefined);
        if (patientId) {
          recipients.push({ userId: patientId, socketRoom: `user:${patientId}` });
        }
        if (doctorId) {
          recipients.push({ userId: doctorId, socketRoom: `user:${doctorId}` });
        }
        if (payload.clinicId) {
          recipients.push({ socketRoom: `clinic:${payload.clinicId}` });
        }
        return recipients;
      },
      shouldNotify: () => true,
    },
    // Ayurveda: Diagnosis Created
    {
      eventPattern: /^ayurveda\.diagnosis\.created$/,
      category: CommunicationCategory.EHR_RECORD,
      channels: ['socket', 'push', 'email'],
      priority: CommunicationPriority.HIGH,
      template: 'ayurveda_diagnosis_ready',
      recipients: payload => {
        const recipients: Array<{
          userId?: string;
          email?: string;
          deviceToken?: string;
          socketRoom?: string;
        }> = [];
        const patientId =
          (payload.metadata?.['patientId'] as string | undefined) ||
          ((payload as unknown as Record<string, unknown>)['patientId'] as string | undefined);
        if (patientId) {
          recipients.push({ userId: patientId, socketRoom: `user:${patientId}` });
        }
        if (payload.clinicId) {
          recipients.push({ socketRoom: `clinic:${payload.clinicId}` });
        }
        return recipients;
      },
      shouldNotify: () => true,
    },
    // Ayurveda: Prescription Created
    {
      eventPattern: /^ayurveda\.prescription\.created$/,
      category: CommunicationCategory.PRESCRIPTION,
      channels: ['socket', 'push', 'whatsapp'],
      priority: CommunicationPriority.HIGH,
      template: 'ayurveda_prescription_ready',
      recipients: payload => {
        const recipients: Array<{
          userId?: string;
          email?: string;
          deviceToken?: string;
          socketRoom?: string;
        }> = [];
        const patientId =
          (payload.metadata?.['patientId'] as string | undefined) ||
          ((payload as unknown as Record<string, unknown>)['patientId'] as string | undefined);
        if (patientId) {
          recipients.push({ userId: patientId, socketRoom: `user:${patientId}` });
        }
        if (payload.clinicId) {
          recipients.push({ socketRoom: `clinic:${payload.clinicId}` });
        }
        return recipients;
      },
      shouldNotify: () => true,
    },
    // Ayurveda: Dosha Imbalance Detected
    {
      eventPattern: /^ayurveda\.dosha\.imbalance$/,
      category: CommunicationCategory.PRESCRIPTION,
      channels: ['socket', 'push'],
      priority: CommunicationPriority.HIGH,
      template: 'ayurveda_dosha_imbalance',
      recipients: payload => {
        const recipients: Array<{
          userId?: string;
          email?: string;
          deviceToken?: string;
          socketRoom?: string;
        }> = [];
        const patientId =
          (payload.metadata?.['patientId'] as string | undefined) ||
          ((payload as unknown as Record<string, unknown>)['patientId'] as string | undefined);
        if (patientId) {
          recipients.push({ userId: patientId, socketRoom: `user:${patientId}` });
        }
        return recipients;
      },
      shouldNotify: () => true,
    },
    // User Events
    {
      eventPattern: /^user\.(logged_in|otp_logged_in|google_oauth_logged_in)$/,
      category: CommunicationCategory.LOGIN,
      channels: ['email', 'whatsapp'],
      priority: CommunicationPriority.NORMAL,
      template: 'login_notification',
      recipients: payload => {
        if (payload.userId) {
          return [{ userId: payload.userId }];
        }
        return [];
      },
      shouldNotify: () => true,
    },
    {
      eventPattern: /^user\.created$/,
      category: CommunicationCategory.USER_ACTIVITY,
      channels: ['email', 'whatsapp'],
      priority: CommunicationPriority.NORMAL,
      template: 'user_welcome',
      recipients: payload => {
        if (payload.userId) {
          return [{ userId: payload.userId }];
        }
        return [];
      },
      shouldNotify: () => true,
    },
    {
      eventPattern: /^user\.updated$/,
      category: CommunicationCategory.USER_ACTIVITY,
      channels: ['socket', 'push', 'email', 'whatsapp'],
      priority: CommunicationPriority.NORMAL,
      template: 'user_updated',
      recipients: payload => {
        if (payload.userId) {
          return [
            {
              userId: payload.userId,
              socketRoom: `user:${payload.userId}`,
            },
          ];
        }
        return [];
      },
      shouldNotify: () => true,
    },
    // Appointment Events
    {
      eventPattern: /^appointment\.created$/,
      category: CommunicationCategory.APPOINTMENT,
      // Booking creation notifies patient via socket/push, and doctor via WhatsApp for immediate awareness.
      channels: ['socket', 'push', 'whatsapp'],
      priority: CommunicationPriority.HIGH,
      template: 'appointment_confirmation',
      recipients: payload => {
        const recipients: Array<{
          userId?: string;
          email?: string;
          deviceToken?: string;
          socketRoom?: string;
        }> = [];
        // Handle both enterprise event format (userId) and simple format (patientId)
        const patientId =
          payload.userId ||
          (payload.metadata?.['patientId'] as string | undefined) ||
          (payload.metadata?.['userId'] as string | undefined);
        if (patientId) {
          recipients.push({
            userId: patientId,
            socketRoom: `user:${patientId}`,
          }); // Patient
        }
        // Handle both enterprise event format (metadata.doctorId) and simple format (doctorId)
        const doctorId = payload.metadata?.['doctorId'] as string | undefined;
        if (doctorId) {
          recipients.push({
            userId: doctorId,
            socketRoom: `user:${doctorId}`,
          }); // Doctor
        }
        if (payload.clinicId) {
          recipients.push({
            socketRoom: `clinic:${payload.clinicId}`,
          });
        }
        return recipients;
      },
      shouldNotify: () => true,
    },
    {
      eventPattern: /^appointment\.confirmed$/,
      category: CommunicationCategory.APPOINTMENT,
      channels: ['socket', 'push', 'email', 'whatsapp'],
      priority: CommunicationPriority.HIGH,
      template: 'appointment_confirmation',
      recipients: payload => {
        const recipients: Array<{
          userId?: string;
          email?: string;
          deviceToken?: string;
          socketRoom?: string;
        }> = [];
        const patientId =
          payload.userId ||
          (payload.metadata?.['patientId'] as string | undefined) ||
          (payload.metadata?.['userId'] as string | undefined);
        if (patientId) {
          recipients.push({
            userId: patientId,
            socketRoom: `user:${patientId}`,
          });
        }
        const doctorId = payload.metadata?.['doctorId'] as string | undefined;
        if (doctorId) {
          recipients.push({
            userId: doctorId,
            socketRoom: `user:${doctorId}`,
          });
        }
        if (payload.clinicId) {
          recipients.push({
            socketRoom: `clinic:${payload.clinicId}`,
          });
        }
        return recipients;
      },
      shouldNotify: () => true,
    },
    {
      eventPattern: /^appointment\.(cancelled|rescheduled)$/,
      category: CommunicationCategory.APPOINTMENT,
      channels: ['socket', 'push', 'email', 'whatsapp'],
      priority: CommunicationPriority.HIGH,
      template: 'appointment_updated',
      recipients: payload => {
        const recipients: Array<{
          userId?: string;
          email?: string;
          deviceToken?: string;
          socketRoom?: string;
        }> = [];
        // Handle both enterprise event format (userId) and simple format (patientId)
        const patientId =
          payload.userId ||
          (payload.metadata?.['patientId'] as string | undefined) ||
          (payload.metadata?.['userId'] as string | undefined);
        if (patientId) {
          recipients.push({
            userId: patientId,
            socketRoom: `user:${patientId}`,
          });
        }
        // Handle both enterprise event format (metadata.doctorId) and simple format (doctorId)
        const doctorId = payload.metadata?.['doctorId'] as string | undefined;
        if (doctorId) {
          recipients.push({
            userId: doctorId,
            socketRoom: `user:${doctorId}`,
          });
        }
        if (payload.clinicId) {
          recipients.push({
            socketRoom: `clinic:${payload.clinicId}`,
          });
        }
        return recipients;
      },
      shouldNotify: () => true,
    },
    {
      eventPattern: /^appointment\.(completed|updated)$/,
      category: CommunicationCategory.APPOINTMENT,
      channels: ['socket', 'push'],
      priority: CommunicationPriority.NORMAL,
      template: 'appointment_updated',
      recipients: payload => {
        const recipients: Array<{
          userId?: string;
          email?: string;
          deviceToken?: string;
          socketRoom?: string;
        }> = [];
        // Handle both enterprise event format (userId) and simple format (patientId)
        const patientId =
          payload.userId ||
          (payload.metadata?.['patientId'] as string | undefined) ||
          (payload.metadata?.['userId'] as string | undefined);
        if (patientId) {
          recipients.push({
            userId: patientId,
            socketRoom: `user:${patientId}`,
          });
        }
        // Handle both enterprise event format (metadata.doctorId) and simple format (doctorId)
        const doctorId = payload.metadata?.['doctorId'] as string | undefined;
        if (doctorId) {
          recipients.push({
            userId: doctorId,
            socketRoom: `user:${doctorId}`,
          });
        }
        if (payload.clinicId) {
          recipients.push({
            socketRoom: `clinic:${payload.clinicId}`,
          });
        }
        return recipients;
      },
      shouldNotify: payload => {
        const metadata = payload.metadata;
        const nestedPayload = payload.payload as Record<string, unknown> | undefined;
        const status = resolveText(
          metadata?.['status'] || nestedPayload?.['status'] || ''
        ).toUpperCase();

        // Payment completion emits a dedicated appointment.confirmed event.
        // Skip the generic update notification for confirmed appointments to avoid duplicate messages.
        return status !== 'CONFIRMED';
      },
    },
    {
      eventPattern: /^appointment\.(checked_in|consultation_started)$/,
      category: CommunicationCategory.APPOINTMENT,
      channels: ['socket', 'push', 'email', 'whatsapp'], // Real-time + Email + WhatsApp
      priority: CommunicationPriority.NORMAL,
      template: 'appointment_status',
      recipients: payload => {
        const recipients: Array<{
          userId?: string;
          deviceToken?: string;
          socketRoom?: string;
        }> = [];
        // Get appointmentId to find patient and doctor
        const appointmentId =
          (payload.metadata?.['appointmentId'] as string | undefined) ||
          ((payload as unknown as Record<string, unknown>)?.['appointmentId'] as
            string | undefined);
        if (appointmentId) {
          recipients.push({
            socketRoom: `appointment:${appointmentId}`,
          });
        }
        // Handle both enterprise event format (userId) and simple format (patientId)
        const patientId = payload.userId || (payload.metadata?.['patientId'] as string | undefined);
        if (patientId) {
          recipients.push({
            userId: patientId,
            socketRoom: `user:${patientId}`,
          });
        }
        // Handle both enterprise event format (metadata.doctorId) and simple format (doctorId)
        const doctorId = payload.metadata?.['doctorId'] as string | undefined;
        if (doctorId) {
          recipients.push({
            userId: doctorId,
            socketRoom: `user:${doctorId}`,
          });
        }
        // Add clinic room for staff monitoring
        if (payload.clinicId) {
          recipients.push({
            socketRoom: `clinic:${payload.clinicId}`,
          });
        }
        return recipients;
      },
      shouldNotify: () => true,
    },
    // Live queue "2 ahead" / "you're next": built and deduplicated (once per appointment and
    // threshold) by QueuePatientAlertService on queue mutations; recipient = the patient's User.id.
    {
      eventPattern: QUEUE_PATIENT_ALERT_EVENT,
      category: CommunicationCategory.APPOINTMENT,
      channels: ['socket', 'push'],
      priority: CommunicationPriority.HIGH,
      skipRateLimit: true,
      recipients: payload => {
        const userId = queuePatientAlertRecipientUserId(payload);
        return userId ? [{ userId, socketRoom: `user:${userId}` }] : [];
      },
      shouldNotify: () => true,
    },
    // Queue Position Updates
    {
      eventPattern: /^appointment\.queue\.(position\.updated|updated|reordered)$/,
      category: CommunicationCategory.APPOINTMENT,
      channels: ['socket', 'push', 'email', 'whatsapp'], // Real-time + Email + WhatsApp for important updates
      priority: CommunicationPriority.NORMAL,
      template: 'queue_position_update',
      recipients: payload => {
        const recipients: Array<{
          userId?: string;
          deviceToken?: string;
          socketRoom?: string;
        }> = [];
        // Get appointmentId from metadata to find patient
        const appointmentId = payload.metadata?.['appointmentId'] as string | undefined;
        if (appointmentId) {
          // Add appointment-specific room for real-time updates
          recipients.push({
            socketRoom: `appointment:${appointmentId}`,
          });
        }
        // Add user-specific room if userId is in payload
        if (payload.userId) {
          recipients.push({
            userId: payload.userId,
            socketRoom: `user:${payload.userId}`,
          });
        }
        // Add clinic room for staff monitoring
        if (payload.clinicId) {
          recipients.push({
            socketRoom: `clinic:${payload.clinicId}`,
          });
        }
        return recipients;
      },
      shouldNotify: payload => {
        // Only notify if position changed significantly (e.g., moved up by 2+ positions)
        const position = payload.metadata?.['position'] as number | undefined;
        const previousPosition = payload.metadata?.['previousPosition'] as number | undefined;
        if (position !== undefined && previousPosition !== undefined) {
          // Notify if moved up by 2+ positions or reached position 1
          return position < previousPosition - 1 || position === 1;
        }
        // Always notify if no previous position (first update)
        return true;
      },
    },
    {
      eventPattern: /^doctor\.availability\.changed$/,
      category: CommunicationCategory.APPOINTMENT,
      channels: ['socket'],
      priority: CommunicationPriority.NORMAL,
      recipients: payload => {
        const recipients: Array<{
          userId?: string;
          socketRoom?: string;
        }> = [];

        const eventPayload = payload as unknown as Record<string, unknown>;
        const doctorId =
          (payload.metadata?.['doctorId'] as string | undefined) ||
          (eventPayload['doctorId'] as string | undefined);
        if (doctorId) {
          recipients.push({
            userId: doctorId,
            socketRoom: `user:${doctorId}`,
          });
        }

        if (payload.clinicId) {
          recipients.push({
            socketRoom: `clinic:${payload.clinicId}`,
          });
        }

        const appointmentId =
          (payload.metadata?.['appointmentId'] as string | undefined) ||
          (eventPayload['appointmentId'] as string | undefined);
        if (appointmentId) {
          recipients.push({
            socketRoom: `appointment:${appointmentId}`,
          });
        }

        return recipients;
      },
      shouldNotify: () => true,
    },
    // Follow-up Appointment Events
    {
      eventPattern: /^appointment\.followup\.(plan\.created|scheduled)$/,
      category: CommunicationCategory.APPOINTMENT,
      channels: ['socket', 'push', 'email', 'whatsapp'],
      priority: CommunicationPriority.NORMAL,
      template: 'followup_scheduled',
      recipients: payload => {
        const recipients: Array<{
          userId?: string;
          email?: string;
          deviceToken?: string;
          socketRoom?: string;
        }> = [];
        // Handle both enterprise event format (userId) and simple format (patientId)
        const patientId =
          payload.userId ||
          (payload.metadata?.['patientId'] as string | undefined) ||
          ((payload as unknown as Record<string, unknown>)?.['patientId'] as string | undefined);
        if (patientId) {
          recipients.push({
            userId: patientId,
            socketRoom: `user:${patientId}`,
          });
        }
        // Handle both enterprise event format (metadata.doctorId) and simple format (doctorId)
        const doctorId =
          (payload.metadata?.['doctorId'] as string | undefined) ||
          ((payload as unknown as Record<string, unknown>)?.['doctorId'] as string | undefined);
        if (doctorId) {
          recipients.push({
            userId: doctorId,
            socketRoom: `user:${doctorId}`,
          });
        }
        if (payload.clinicId) {
          recipients.push({
            socketRoom: `clinic:${payload.clinicId}`,
          });
        }
        return recipients;
      },
      shouldNotify: () => true,
    },
    {
      eventPattern: /^appointment\.followup\.plan\.(updated|cancelled)$/,
      category: CommunicationCategory.APPOINTMENT,
      channels: ['socket', 'push', 'email', 'whatsapp'],
      priority: CommunicationPriority.NORMAL,
      template: 'followup_updated',
      recipients: payload => {
        const recipients: Array<{
          userId?: string;
          email?: string;
          deviceToken?: string;
          socketRoom?: string;
        }> = [];
        // Handle both enterprise event format (userId) and simple format (patientId)
        const patientId =
          payload.userId ||
          (payload.metadata?.['patientId'] as string | undefined) ||
          ((payload as unknown as Record<string, unknown>)?.['patientId'] as string | undefined);
        if (patientId) {
          recipients.push({
            userId: patientId,
            socketRoom: `user:${patientId}`,
          });
        }
        // Handle both enterprise event format (metadata.doctorId) and simple format (doctorId)
        const doctorId =
          (payload.metadata?.['doctorId'] as string | undefined) ||
          ((payload as unknown as Record<string, unknown>)?.['doctorId'] as string | undefined);
        if (doctorId) {
          recipients.push({
            userId: doctorId,
            socketRoom: `user:${doctorId}`,
          });
        }
        return recipients;
      },
      shouldNotify: () => true,
    },
    // Recurring Appointment Series Events
    {
      eventPattern: /^appointment\.series\.(created|updated)$/,
      category: CommunicationCategory.APPOINTMENT,
      channels: ['socket', 'push', 'email', 'whatsapp'],
      priority: CommunicationPriority.NORMAL,
      template: 'recurring_appointment',
      recipients: payload => {
        const recipients: Array<{
          userId?: string;
          email?: string;
          deviceToken?: string;
          socketRoom?: string;
        }> = [];
        // Handle both enterprise event format (userId) and simple format (patientId)
        const patientId =
          payload.userId ||
          (payload.metadata?.['patientId'] as string | undefined) ||
          ((payload as unknown as Record<string, unknown>)?.['patientId'] as string | undefined);
        if (patientId) {
          recipients.push({
            userId: patientId,
            socketRoom: `user:${patientId}`,
          });
        }
        return recipients;
      },
      shouldNotify: () => true,
    },
    // Video Consultation Events: tell the patient the doctor has joined / the visit is done.
    // VideoService puts the routing in the envelope (`userId` = the patient's user account,
    // `metadata.bookerUserId`, `metadata.actorRole`, `metadata.firstStart`); the clinician who
    // caused the event is never a recipient.
    {
      eventPattern: /^video\.consultation\.(started|ended)$/,
      category: CommunicationCategory.APPOINTMENT,
      channels: ['socket', 'push', 'email', 'whatsapp'], // Real-time + Email + WhatsApp
      priority: CommunicationPriority.HIGH,
      template: 'video_consultation',
      recipients: payload =>
        resolveVideoVisitRecipientUserIds(payload).map(userId => ({
          userId,
          socketRoom: `user:${userId}`,
        })),
      shouldNotify: payload => shouldNotifyVideoVisitEvent(payload),
    },
    // Open video visit: remind the doctor to complete it before it expires
    {
      eventPattern: /^video\.consultation\.completion_pending$/,
      category: CommunicationCategory.APPOINTMENT,
      channels: ['socket', 'push'],
      priority: CommunicationPriority.HIGH,
      template: 'video_completion_pending',
      recipients: payload => {
        const doctorUserId =
          (payload.metadata?.['doctorUserId'] as string | undefined) || payload.userId;
        return doctorUserId ? [{ userId: doctorUserId, socketRoom: `user:${doctorUserId}` }] : [];
      },
      shouldNotify: () => true,
    },
    // Billing Events
    {
      eventPattern: /^billing\.(payment|invoice)\.(created|paid)$/,
      category: CommunicationCategory.BILLING,
      channels: ['push', 'email', 'whatsapp', 'socket'],
      priority: CommunicationPriority.NORMAL,
      template: 'billing_notification',
      recipients: payload => {
        if (payload.userId) {
          return [{ userId: payload.userId }];
        }
        return [];
      },
      shouldNotify: () => true,
    },
    // Overdue-invoice reminder (billing-ops.service.ts sendReminder): staff picks WhatsApp or
    // SMS in the DTO, but SMS has no working adapter — send on WhatsApp, the only live channel.
    {
      eventPattern: /^billing\.invoice\.reminder\.requested$/,
      category: CommunicationCategory.BILLING,
      channels: ['whatsapp'],
      priority: CommunicationPriority.NORMAL,
      template: 'invoice_reminder',
      recipients: payload => {
        if (payload.userId) {
          return [{ userId: payload.userId }];
        }
        return [];
      },
      shouldNotify: () => true,
    },
    // Staff moves a home lab booking to CONFIRMED / SAMPLE_COLLECTED / COMPLETED / CANCELLED
    // (patient-ops.service.ts setLabBookingStatus) — the patient otherwise only finds out by
    // pulling to refresh app/lab-booking.tsx.
    {
      eventPattern: /^clinic-ops\.lab-booking\.status-changed$/,
      category: CommunicationCategory.APPOINTMENT,
      channels: ['push', 'whatsapp', 'socket'],
      priority: CommunicationPriority.NORMAL,
      template: 'lab_booking_status',
      recipients: payload => {
        if (payload.userId) {
          return [{ userId: payload.userId }];
        }
        return [];
      },
      shouldNotify: () => true,
    },
  ];

  private typedEventService?: IEventService;
  private typedCommunicationService?: CommunicationService;
  private appointmentNotificationService?: AppointmentNotificationService | undefined;
  // One notification per appointment happening: see appointment-notification-dedup.util.
  private readonly appointmentNotificationDedup = new AppointmentNotificationDedup(
    APPOINTMENT_NOTIFICATION_DEDUP_TTL_MS,
    APPOINTMENT_FIRST_CONTACT_WINDOW_MS
  );
  private readonly deskMilestoneDedup = new MilestoneDedup(DESK_MILESTONE_DEDUP_TTL_MS);

  constructor(
    @Inject(forwardRef(() => EventService))
    eventService: unknown,
    @Inject(forwardRef(() => CommunicationService))
    private readonly communicationService: unknown,
    @Inject(forwardRef(() => ModuleRef))
    private readonly moduleRef: ModuleRef,
    @Inject(forwardRef(() => DatabaseService))
    private readonly databaseService: DatabaseService,
    @Inject(forwardRef(() => LoggingService))
    private readonly loggingService: LoggingService
  ) {
    // Type guard ensures type safety when using the service
    // This handles forwardRef circular dependency type resolution issues
    if (!isEventService(eventService)) {
      throw new Error('EventService is not available or invalid');
    }
    this.typedEventService = eventService;

    // Type guard for CommunicationService
    if (!this.communicationService || typeof this.communicationService !== 'object') {
      throw new Error('CommunicationService is not available or invalid');
    }
    if (typeof (this.communicationService as CommunicationService).send !== 'function') {
      throw new Error('CommunicationService.send method is not available');
    }
    this.typedCommunicationService = this.communicationService as CommunicationService;
  }

  /**
   * Resolve AppointmentNotificationService on demand rather than only once at
   * onModuleInit. NestJS does not guarantee every module's providers are
   * registered by the time a sibling module's onModuleInit runs, so a
   * one-shot lookup here can permanently fail for events that happen to fire
   * during that startup window (e.g. appointment.confirmed/completed/updated/
   * cancelled emitted very early by other modules' own bootstrap logic) even
   * though the service is genuinely available moments later. Falling back to
   * moduleRef.get() again at the point of use is cheap and self-heals once
   * the DI container has finished registering everything - it only stays
   * permanently undefined in contexts that truly never have this provider
   * (e.g. worker bootstrap).
   */
  private resolveAppointmentNotificationService(): AppointmentNotificationService | undefined {
    if (this.appointmentNotificationService) {
      return this.appointmentNotificationService;
    }
    try {
      this.appointmentNotificationService = this.moduleRef.get(AppointmentNotificationService, {
        strict: false,
      });
    } catch {
      // Not available in this module context (e.g., worker bootstrap) - try again next time.
      this.appointmentNotificationService = undefined;
    }
    return this.appointmentNotificationService;
  }

  async onModuleInit(): Promise<void> {
    this.resolveAppointmentNotificationService();

    // Subscribe via EventService.onAny() rather than the NestJS @OnEvent('**')
    // decorator. NestJS registers wildcard @OnEvent patterns with the
    // underlying EventEmitter2's plain .on(), which - unlike .onAny() - does
    // not reliably prepend the matched event name as a separate argument to
    // the listener. That mismatch was the actual cause of the persistent
    // "appointment notification could not be built" warnings: the payload
    // ended up in the wrong parameter, so it fell back through code paths
    // that reconstructed a near-empty envelope. EventService.onAny() is the
    // codebase's own documented mechanism for "listen to all events" and
    // guarantees the (event, payload) argument order this handler expects.
    if (this.typedEventService) {
      this.typedEventService.onAny((event, ...args) => {
        void this.handleEvent(
          event,
          args[0] as EnterpriseEventPayload | Record<string, unknown> | undefined
        );
      });
    }

    await this.loggingService.log(
      LogType.SYSTEM,
      LogLevel.INFO,
      'NotificationEventListener initialized - listening to business events via CommunicationService',
      'NotificationEventListener',
      {
        ruleCount: this.communicationRules.length,
      }
    );
  }

  /**
   * Generic event handler that processes all events.
   * Registered via EventService.onAny() in onModuleInit (see comment there
   * for why this isn't a NestJS @OnEvent('**') handler).
   */
  async handleEvent(
    eventType: string | string[] | Record<string, unknown>,
    payload: EnterpriseEventPayload | Record<string, unknown> | undefined
  ): Promise<void> {
    // Normalize eventType to string (declare outside try block for catch block access)
    let normalizedEventType = 'unknown';
    try {
      if (typeof eventType === 'string') {
        normalizedEventType = eventType;
      } else if (Array.isArray(eventType)) {
        normalizedEventType = eventType.join('.');
      } else if (eventType && typeof eventType === 'object' && 'eventType' in eventType) {
        // If eventType is an object with eventType property, extract it
        const extractedEventType = (eventType as { eventType: unknown }).eventType;
        if (typeof extractedEventType === 'string') {
          normalizedEventType = extractedEventType;
        } else if (extractedEventType !== null && extractedEventType !== undefined) {
          // Only stringify if it's a primitive type, otherwise use 'unknown'
          if (
            typeof extractedEventType === 'number' ||
            typeof extractedEventType === 'boolean' ||
            typeof extractedEventType === 'bigint'
          ) {
            normalizedEventType = String(extractedEventType);
          } else {
            normalizedEventType = 'unknown';
          }
        } else {
          normalizedEventType = 'unknown';
        }
        // If payload is undefined, use eventType as payload
        if (!payload || (typeof payload === 'object' && Object.keys(payload).length === 0)) {
          payload = eventType;
        }
      } else if (eventType && typeof eventType === 'object') {
        // For other object types, use 'unknown' instead of stringifying
        normalizedEventType = 'unknown';
      }

      // Normalize payload
      const eventPayload = this.normalizePayload(payload);

      if (this.shouldSkipDuplicateAppointmentNotification(normalizedEventType, eventPayload)) {
        await this.loggingService.log(
          LogType.NOTIFICATION,
          LogLevel.DEBUG,
          `Skipping duplicate appointment notification for event ${normalizedEventType}`,
          'NotificationEventListener',
          {
            eventType: normalizedEventType,
            appointmentId:
              eventPayload.metadata?.['appointmentId'] ||
              (eventPayload as unknown as Record<string, unknown>)['appointmentId'],
            paymentId:
              eventPayload.metadata?.['paymentId'] ||
              (eventPayload as unknown as Record<string, unknown>)['paymentId'],
          }
        );
        return;
      }

      // Find matching communication rule
      const rule = this.findMatchingRule(normalizedEventType, eventPayload);

      if (!rule) {
        // No communication rule for this event
        return;
      }

      // Check if communication should be sent
      if (!rule.shouldNotify(eventPayload)) {
        return;
      }

      // Queue-board refreshes name no patient by design (see isQueueBoardEventWithoutPatient).
      if (
        isQueueBoardEventWithoutPatient(
          normalizedEventType,
          eventPayload as unknown as Readonly<Record<string, object | string | null>>
        )
      ) {
        await this.loggingService.log(
          LogType.NOTIFICATION,
          LogLevel.INFO,
          `No patient notification for queue event ${normalizedEventType} (live refresh, no patient)`,
          'NotificationEventListener'
        );
        return;
      }

      if (
        normalizedEventType.startsWith('appointment.') &&
        !isQueuePatientAlertEvent(normalizedEventType)
      ) {
        const notificationData = this.buildAppointmentConfirmationNotificationData(eventPayload);
        const notificationService = this.resolveAppointmentNotificationService();
        if (notificationData && notificationService) {
          const appointmentRecord = asRecord(
            (eventPayload as unknown as Record<string, unknown>)['appointment']
          );
          const statusText = resolveText(
            appointmentRecord?.['status'] ||
              (eventPayload as unknown as Record<string, unknown>)['status'] ||
              eventPayload.metadata?.['status'],
            ''
          ).toUpperCase();
          const rawPayloadRecord = eventPayload as unknown as Record<string, unknown>;
          const nestedPayload = asRecord(rawPayloadRecord['payload']);
          const eventContext =
            asRecord(rawPayloadRecord['context']) || asRecord(nestedPayload?.['context']);
          const confirmationFromBilling =
            resolveText(eventContext?.['source']) === 'BillingEventsListener' ||
            resolveText(eventContext?.['source']).toLowerCase().includes('billing') ||
            Boolean(rawPayloadRecord['paymentId']) ||
            Boolean(nestedPayload?.['paymentId']) ||
            Boolean(rawPayloadRecord['paymentStatus']) ||
            Boolean(nestedPayload?.['paymentStatus']);

          // Both events of a check-in (checked_in + confirmed) are one "confirmed" notification;
          // whichever arrives first sends it and the dedup drops the other.
          const isCheckInEvent = normalizedEventType === 'appointment.checked_in';
          const nextType =
            normalizedEventType === 'appointment.confirmed' || isCheckInEvent
              ? 'confirmation'
              : normalizedEventType === 'appointment.cancelled'
                ? 'cancellation'
                : normalizedEventType === 'appointment.expired' ||
                    (normalizedEventType === 'appointment.updated' && statusText === 'EXPIRED')
                  ? 'expired'
                  : normalizedEventType === 'appointment.rescheduled'
                    ? 'reschedule'
                    : normalizedEventType === 'appointment.created'
                      ? 'created'
                      : normalizedEventType === APPOINTMENT_COMPLETED_EVENT
                        ? 'completed'
                        : 'updated';

          const nextChannels: NotificationData['channels'] =
            normalizedEventType === 'appointment.confirmed'
              ? confirmationFromBilling
                ? ['email', 'whatsapp', 'push', 'socket']
                : ['push', 'socket']
              : normalizedEventType === 'appointment.cancelled' ||
                  normalizedEventType === 'appointment.rescheduled' ||
                  nextType === 'expired'
                ? ['email', 'push', 'socket']
                : nextType === 'completed'
                  ? appointmentCompletedChannels(
                      await this.hasPrescriptionWithMedicines(notificationData.appointmentId)
                    )
                  : ['push', 'socket'];

          notificationData.type = nextType as NotificationData['type'];
          notificationData.channels = nextChannels;
          const result = await notificationService.sendNotification(notificationData);

          await this.loggingService.log(
            LogType.NOTIFICATION,
            result.success ? LogLevel.INFO : LogLevel.WARN,
            `Processed appointment notification for event ${normalizedEventType}`,
            'NotificationEventListener',
            {
              eventType: normalizedEventType,
              category: rule.category,
              success: result.success,
              requestId: result.notificationId,
              sentChannels: result.sentChannels,
            }
          );
        } else {
          const reason = !notificationData
            ? 'missing required ids (see preceding log)'
            : 'AppointmentNotificationService unavailable';
          await this.loggingService.log(
            LogType.NOTIFICATION,
            LogLevel.WARN,
            `Appointment notification could not be built for ${normalizedEventType}; skipping generic fallback. Reason: ${reason}`,
            'NotificationEventListener'
          );
        }
        return;
      }

      // Get recipients
      const recipients = await this.resolveRecipients(normalizedEventType, eventPayload, rule);

      if (recipients.length === 0) {
        await this.loggingService.log(
          LogType.NOTIFICATION,
          LogLevel.DEBUG,
          `No recipients found for event ${normalizedEventType}`,
          'NotificationEventListener',
          { eventType: normalizedEventType }
        );
        return;
      }

      // Generate communication content
      const { title, body } = this.generateCommunicationContent(
        normalizedEventType,
        eventPayload,
        rule
      );

      // Send communication via CommunicationService
      const communicationRequest = {
        category: rule.category,
        title,
        body,
        recipients,
        ...(rule.channels && rule.channels.length > 0 && { channels: rule.channels }),
        ...(rule.singleExternalChannel ? { singleExternalChannel: true } : {}),
        priority: rule.priority,
        data: {
          eventType: normalizedEventType,
          eventId: eventPayload.eventId,
          ...(eventPayload.userId && { userId: eventPayload.userId }),
          ...(eventPayload.clinicId && { clinicId: eventPayload.clinicId }),
          ...(eventPayload.metadata && {
            metadata: sanitizeNotificationMetadata(normalizedEventType, eventPayload.metadata),
          }),
        },
        respectPreferences: true,
        applyRateLimit: !rule.skipRateLimit,
      };
      if (!this.typedCommunicationService) {
        throw new Error('CommunicationService is not available');
      }
      const result = await this.typedCommunicationService.send(communicationRequest);

      await this.loggingService.log(
        LogType.NOTIFICATION,
        result.success ? LogLevel.INFO : LogLevel.WARN,
        `Processed communication for event ${normalizedEventType}`,
        'NotificationEventListener',
        {
          eventType: normalizedEventType,
          recipientCount: recipients.length,
          category: rule.category,
          channels: rule.channels,
          success: result.success,
          requestId: result.requestId,
        }
      );
    } catch (error) {
      await this.loggingService.log(
        LogType.NOTIFICATION,
        LogLevel.ERROR,
        `Error processing communication for event ${normalizedEventType || 'unknown'}: ${error instanceof Error ? error.message : 'Unknown error'}`,
        'NotificationEventListener',
        {
          eventType: normalizedEventType || 'unknown',
          error: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : undefined,
        }
      );
    }
  }

  private shouldSkipDuplicateAppointmentNotification(
    eventType: string,
    payload: EnterpriseEventPayload | Record<string, unknown>
  ): boolean {
    // Queue alerts carry their own per appointment + threshold key (NEAR then NEXT can be seconds
    // apart and both must be delivered).
    if (!eventType.startsWith('appointment.') || isQueuePatientAlertEvent(eventType)) {
      return false;
    }

    const record = payload as Record<string, unknown>;
    const metadata = asRecord(record['metadata']);
    const nestedPayload = asRecord(record['payload']);
    const appointmentId = resolveText(
      metadata?.['appointmentId'] ??
        record['appointmentId'] ??
        nestedPayload?.['appointmentId'] ??
        ''
    ).trim();
    const paymentId = resolveText(
      metadata?.['paymentId'] ?? record['paymentId'] ?? nestedPayload?.['paymentId'] ?? ''
    ).trim();
    const checkInMarker =
      record['checkInMethod'] ??
      record['checkedInAt'] ??
      metadata?.['checkInMethod'] ??
      metadata?.['checkedInAt'] ??
      nestedPayload?.['checkInMethod'] ??
      nestedPayload?.['checkedInAt'];
    return this.appointmentNotificationDedup.shouldSkip(
      eventType,
      { appointmentId, paymentId, fromCheckIn: Boolean(checkInMarker) },
      Date.now()
    );
  }

  /**
   * Normalize payload to EnterpriseEventPayload
   */
  private normalizePayload(payload: unknown): EnterpriseEventPayload {
    if (this.isEnterpriseEventPayload(payload)) {
      return payload;
    }

    // If payload is wrapped, extract it
    if (typeof payload === 'object' && payload !== null && 'payload' in payload) {
      const wrapped = payload as { payload: unknown };
      if (this.isEnterpriseEventPayload(wrapped.payload)) {
        return wrapped.payload;
      }
    }

    // Create minimal EnterpriseEventPayload from plain object
    const plain = payload as Record<string, unknown>;
    const result: EnterpriseEventPayload = {
      eventId: `evt_${Date.now()}_${Math.random().toString(36).substring(7)}`,
      eventType: (plain['eventType'] as string) || 'unknown',
      category: (plain['category'] as EventCategory) || EventCategory.SYSTEM,
      priority: (plain['priority'] as EventPriority) || EventPriority.NORMAL,
      timestamp: nowIso(),
      source: (plain['source'] as string) || 'NotificationEventListener',
      version: '1.0.0',
      metadata: plain,
    };
    // Handle userId - can be userId, patientId, or in payload.userId
    const userId =
      plain['userId'] ||
      plain['patientId'] ||
      ((plain['payload'] as Record<string, unknown>)?.['userId'] as string | undefined);
    if (userId && typeof userId === 'string') {
      result.userId = userId;
    }
    // Handle clinicId - can be clinicId or in payload.clinicId
    const clinicId =
      plain['clinicId'] ||
      ((plain['payload'] as Record<string, unknown>)?.['clinicId'] as string | undefined);
    if (clinicId && typeof clinicId === 'string') {
      result.clinicId = clinicId;
    }
    // Ensure metadata contains doctorId and patientId for appointment events
    if (!result.metadata) {
      result.metadata = {};
    }
    const doctorId =
      plain['doctorId'] ||
      ((plain['payload'] as Record<string, unknown>)?.['doctorId'] as string | undefined);
    if (doctorId && typeof doctorId === 'string') {
      result.metadata['doctorId'] = doctorId;
    }
    if (userId && typeof userId === 'string') {
      result.metadata['patientId'] = userId;
      result.metadata['userId'] = userId;
    }
    return result;
  }

  private async resolveRecipients(
    eventType: string,
    payload: EnterpriseEventPayload,
    rule: CommunicationRule
  ): Promise<
    Array<{
      userId?: string;
      email?: string;
      phoneNumber?: string;
      deviceToken?: string;
      socketRoom?: string;
    }>
  > {
    const rawRecipients = rule.recipients(payload);

    // Already the patient's User.id (resolved by the emitter in its one batched read).
    if (isQueuePatientAlertEvent(eventType)) {
      return rawRecipients;
    }

    if (!eventType.startsWith('appointment.')) {
      return await this.mapDoctorProfileRecipients(rawRecipients);
    }

    const appointmentId = payload.metadata?.['appointmentId'] as string | undefined;
    if (!appointmentId) {
      return rawRecipients.filter(recipient => !recipient.userId);
    }

    const appointment = await this.databaseService.findAppointmentByIdSafe(appointmentId);
    if (!appointment) {
      return rawRecipients.filter(recipient => !recipient.userId);
    }

    const patientProfileId = appointment.patientId;
    const doctorProfileId = appointment.doctorId;
    const patientUserId = appointment.patient?.userId || appointment.patient?.user?.id || undefined;
    const doctorUserId = appointment.doctor?.userId || appointment.doctor?.user?.id || undefined;

    const resolvedRecipients = rawRecipients
      .map(recipient => {
        if (!recipient.userId) {
          return recipient;
        }

        if (recipient.userId === patientProfileId && patientUserId) {
          return {
            ...recipient,
            userId: patientUserId,
            ...(recipient.socketRoom && { socketRoom: `user:${patientUserId}` }),
          };
        }

        if (recipient.userId === doctorProfileId && doctorUserId) {
          return {
            ...recipient,
            userId: doctorUserId,
            ...(recipient.socketRoom && { socketRoom: `user:${doctorUserId}` }),
          };
        }

        return recipient;
      })
      .filter(
        recipient =>
          !recipient.userId ||
          recipient.userId === patientUserId ||
          recipient.userId === doctorUserId
      );

    return resolvedRecipients;
  }

  /**
   * True when the visit has a prescription with at least one medicine that reached the pharmacy
   * (not a draft, returned or cancelled one): its "Prescription ready" push stands in for the
   * completion push. A failed lookup reads as false, so the patient still gets one push.
   */
  private async hasPrescriptionWithMedicines(appointmentId: string): Promise<boolean> {
    if (!appointmentId) return false;
    try {
      const count = await this.databaseService.executeHealthcareRead<number>(async client => {
        const prescriptionClient = client as unknown as {
          prescription: { count: (args: object) => Promise<number> };
        };
        return prescriptionClient.prescription.count({
          where: {
            appointmentId,
            status: { notIn: ['DRAFT', 'RETURNED', 'CANCELLED'] },
            items: { some: {} },
          },
        });
      });
      return count > 0;
    } catch (error) {
      void this.loggingService.log(
        LogType.NOTIFICATION,
        LogLevel.WARN,
        'Prescription lookup for the completion push failed; sending the push',
        'NotificationEventListener',
        { appointmentId, error: error instanceof Error ? error.message : String(error) }
      );
      return false;
    }
  }

  /**
   * Non-appointment events (doctor availability, prescriptions, queue ...) often name the doctor
   * by Doctor.id or the patient by Patient.id; the recipient must be the User.id or the
   * notification is dropped as "user not found". One lookup per profile table per event; a
   * failure keeps the recipients unchanged.
   */
  private async mapDoctorProfileRecipients<Recipient extends NotificationRecipient>(
    recipients: Recipient[]
  ): Promise<Recipient[]> {
    const ids = recipientUserIds(recipients);
    if (ids.length === 0) return recipients;
    try {
      const profiles = await this.databaseService.executeHealthcareRead<
        Array<{ id: string; userId: string }>
      >(async client => {
        const profileClient = client as unknown as Record<
          'doctor' | 'patient',
          {
            findMany: (args: {
              where: { id: { in: string[] } };
              select: { id: true; userId: true };
            }) => Promise<Array<{ id: string; userId: string }>>;
          }
        >;
        const query = { where: { id: { in: ids } }, select: { id: true, userId: true } } as const;
        const [doctors, patients] = await Promise.all([
          profileClient.doctor.findMany(query),
          profileClient.patient.findMany(query),
        ]);
        return [...doctors, ...patients];
      });
      const profileToUser = new Map(
        profiles
          .filter(profile => profile.userId && profile.userId !== profile.id)
          .map(profile => [profile.id, profile.userId])
      );
      if (profileToUser.size === 0) return recipients;
      return remapRecipientUserIds(recipients, profileToUser);
    } catch (error) {
      void this.loggingService.log(
        LogType.NOTIFICATION,
        LogLevel.WARN,
        'Could not resolve doctor / patient recipients to their user ids',
        'NotificationEventListener',
        { error: error instanceof Error ? error.message : String(error) }
      );
      return recipients;
    }
  }

  /**
   * Type guard for EnterpriseEventPayload
   */
  private isEnterpriseEventPayload(payload: unknown): payload is EnterpriseEventPayload {
    return (
      typeof payload === 'object' &&
      payload !== null &&
      'eventId' in payload &&
      'eventType' in payload &&
      'category' in payload &&
      'priority' in payload &&
      'timestamp' in payload &&
      'source' in payload &&
      'version' in payload
    );
  }

  /**
   * Find matching communication rule for event
   */
  private findMatchingRule(
    eventType: string,
    _payload: EnterpriseEventPayload
  ): CommunicationRule | undefined {
    return this.communicationRules.find(rule => {
      if (typeof rule.eventPattern === 'string') {
        return eventType.startsWith(rule.eventPattern);
      }
      if (rule.eventPattern instanceof RegExp) {
        return rule.eventPattern.test(eventType);
      }
      return false;
    });
  }

  /**
   * Generate communication title and body based on event
   */
  private generateCommunicationContent(
    eventType: string,
    payload: EnterpriseEventPayload,
    _rule: CommunicationRule
  ): { title: string; body: string } {
    // Queue patient alerts are `appointment.queue.patient_alert`: they must be handled before the
    // generic `appointment.` branch below, which would otherwise swallow them and leave the
    // default "You have a new notification" text on the push.
    if (isQueuePatientAlertEvent(eventType)) {
      return queuePatientAlertContent(payload);
    }

    // Default content
    let title = 'Notification';
    let body = 'You have a new notification';

    // Customize based on event type
    if (eventType === 'video.consultation.started') {
      // Generic on purpose: push and WhatsApp text is visible on a lock screen, so no names.
      title = 'Your doctor has joined';
      body = 'Your video consultation is ready. Open the app to join.';
    } else if (eventType === 'video.consultation.ended') {
      title = 'Consultation completed';
      body =
        'Your video consultation has ended. You can view the summary and rate your visit in the app.';
    } else if (eventType === 'video.consultation.completion_pending') {
      // Generic on purpose, like started/ended: push and socket text can show on a lock screen,
      // so it never names the patient. The tap opens the visit through the deep link the app
      // builds from `metadata.appointmentId`.
      title = 'Complete this visit';
      body = 'A video visit is still open — tap to complete it';
    } else if (eventType.startsWith('ehr.prescription.')) {
      const medicationCount =
        Number(payload.metadata?.['medicationsCount'] ?? payload.metadata?.['count'] ?? 0) ||
        Number((payload as unknown as Record<string, unknown>)['count'] ?? 0);
      const prescriptionId = resolveText(
        payload.metadata?.['prescriptionId'] ||
          (payload as unknown as Record<string, unknown>)['prescriptionId'],
        ''
      );
      title = 'Prescription Ready';
      body = medicationCount
        ? `Your prescription${prescriptionId ? ` (${prescriptionId})` : ''} has been prepared with ${medicationCount} medication${medicationCount === 1 ? '' : 's'}.`
        : `Your prescription${prescriptionId ? ` (${prescriptionId})` : ''} has been prepared.`;
    } else if (eventType.startsWith('ehr.')) {
      const recordType = eventType.split('.')[1]?.replace(/_/g, ' ') || 'record';
      title = 'New Medical Record';
      body = `A new ${recordType} has been added to your health records`;
    } else if (eventType.startsWith('appointment.')) {
      const displayName = resolveText(
        (payload as unknown as Record<string, unknown>)['clinicName'] ||
          payload.metadata?.['clinicName'] ||
          payload.metadata?.['appName'],
        'Healthcare App'
      );
      if (eventType.includes('.created')) {
        title = 'Appointment scheduled';
        body = `Your appointment has been successfully scheduled at ${displayName}.`;
      } else if (eventType.includes('.confirmed')) {
        title = 'Appointment confirmed';
        body = `Your appointment has been confirmed at ${displayName}.`;
      } else if (eventType.includes('.cancelled')) {
        title = 'Appointment cancelled';
        body = `Your appointment has been cancelled at ${displayName}.`;
      } else if (eventType.includes('.expired')) {
        title = 'Appointment expired';
        body = `Your appointment has expired at ${displayName}.`;
      } else if (eventType.includes('.rescheduled')) {
        title = 'Appointment rescheduled';
        body = `Your appointment has been rescheduled at ${displayName}.`;
      }
    } else if (eventType === 'billing.invoice.reminder.requested') {
      // billing-ops.service.ts already composed the full, localized reminder text
      // (sendReminder's DEFAULT_MESSAGES or the staff's own custom message) — use it verbatim
      // rather than re-deriving generic copy.
      const nested = asRecord((payload as unknown as Record<string, unknown>)['payload']);
      title = 'Payment reminder';
      body = resolveText(
        nested?.['message'],
        'You have an unpaid invoice. Please complete your payment.'
      );
    } else if (eventType === 'clinic-ops.lab-booking.status-changed') {
      const nested = asRecord((payload as unknown as Record<string, unknown>)['payload']);
      const packageName = resolveText(nested?.['packageName'], 'Your lab test');
      const status = resolveText(nested?.['status'], '').toUpperCase();
      title = 'Lab booking update';
      body =
        status === 'CONFIRMED'
          ? `${packageName} is confirmed. The phlebotomist will call before arriving.`
          : status === 'SAMPLE_COLLECTED'
            ? `${packageName}: your sample has been collected.`
            : status === 'COMPLETED'
              ? `${packageName}: your results are ready. Check the app for your report.`
              : status === 'CANCELLED'
                ? `${packageName} was cancelled by the clinic.`
                : `${packageName} status: ${status || 'updated'}.`;
    } else if (eventType.startsWith('diet.plan.')) {
      const goal = resolveText(
        payload.metadata?.['goal'] || (payload as unknown as Record<string, unknown>)['goal'],
        'dietary support'
      );
      const durationDays = Number(
        payload.metadata?.['durationDays'] ??
          (payload as unknown as Record<string, unknown>)['durationDays'] ??
          0
      );
      const planTitle = resolveText(
        payload.metadata?.['planTitle'] || (payload as unknown as Record<string, unknown>)['title'],
        'Diet Plan'
      );
      title = `${planTitle} Ready`;
      body =
        durationDays > 0
          ? `Your ${goal} diet plan has been generated for ${durationDays} days.`
          : `Your ${goal} diet plan has been generated.`;
    } else if (eventType.startsWith('pharmacy.medicine_desk.')) {
      const details = deskDetails(payload);
      const milestone = medicineDeskMilestone(deskPayloadValue(payload, 'action'), details);
      ({ title, body } = milestone
        ? medicineDeskMilestoneContent(milestone, details)
        : { title: 'Pharmacy Update', body: 'Your pharmacy request has been updated.' });
    } else if (eventType.startsWith('ayurveda.')) {
      if (eventType.includes('.prakriti.assessed')) {
        const prakritiType = resolveText(
          payload.metadata?.['prakritiType'] ||
            (payload as unknown as Record<string, unknown>)['prakritiType'],
          'your'
        );
        title = 'Prakriti Assessment Complete';
        body = `Your Ayurvedic constitution (Prakriti) has been assessed as ${prakritiType}. Your personalized treatment plan is being prepared.`;
      } else if (eventType.includes('.diagnosis.created')) {
        const diagnosisLabel = resolveText(
          payload.metadata?.['diagnosisLabel'] ||
            (payload as unknown as Record<string, unknown>)['diagnosisLabel'],
          'new'
        );
        title = 'Ayurvedic Diagnosis Ready';
        body = `A new Ayurvedic diagnosis (${diagnosisLabel}) has been recorded in your health records.`;
      } else if (eventType.includes('.prescription.created')) {
        title = 'Ayurvedic Prescription Ready';
        body =
          'Your Ayurvedic prescription has been created. Please collect your medicines from the pharmacy.';
      } else if (eventType.includes('.dosha.imbalance')) {
        const dominantDosha = resolveText(
          payload.metadata?.['dominantDosha'] ||
            (payload as unknown as Record<string, unknown>)['dominantDosha'],
          ''
        );
        title = 'Dosha Imbalance Alert';
        body = dominantDosha
          ? `${dominantDosha} imbalance has been detected. Please consult your Ayurvedic physician.`
          : 'A dosha imbalance has been detected. Please consult your Ayurvedic physician.';
      } else {
        title = 'Ayurveda Update';
        body = 'You have a new Ayurveda-related notification.';
      }
    } else if (eventType.startsWith('user.')) {
      // Matches the same three event names the rule above is registered for (user.logged_in,
      // user.otp_logged_in, user.google_oauth_logged_in) — `.includes('.logged_in')` missed the
      // otp/google_oauth variants (no literal dot before "logged_in" in those), so every OTP
      // login — the only login method this app uses — fell through to the generic
      // "You have a new notification" instead of the real login-alert copy below.
      if (eventType.endsWith('logged_in')) {
        const clinicName = resolveText(
          (payload as unknown as Record<string, unknown>)['clinicName'] ||
            payload.metadata?.['clinicName']
        );
        const appName = resolveText(
          (payload as unknown as Record<string, unknown>)['appName'] ||
            payload.metadata?.['appName'],
          'Healthcare App'
        );
        const displayName = resolveText(clinicName || appName, 'Healthcare App');
        const isFirstLogin =
          Boolean((payload as unknown as Record<string, unknown>)['isFirstLogin']) ||
          Boolean(payload.metadata?.['isFirstLogin']);
        const loginMethod =
          typeof payload.metadata?.['loginMethod'] === 'string'
            ? payload.metadata['loginMethod']
            : null;
        ({ title, body } = loginAlertContent({
          displayName,
          loginMethod,
          loginTime: formatTimeInIST(payload.timestamp),
          isFirstLogin,
        }));
      } else if (eventType.includes('.created')) {
        const displayName = resolveText(
          (payload as unknown as Record<string, unknown>)['clinicName'] ||
            payload.metadata?.['clinicName'] ||
            payload.metadata?.['appName'],
          'Healthcare App'
        );
        title = `Account created at ${displayName}`;
        body = `Your account has been created successfully for ${displayName}.`;
      } else if (eventType.includes('.updated')) {
        title = 'Account updated';
        body = 'Your account information has been updated.';
      }
    } else if (eventType.startsWith('billing.')) {
      title = 'Billing Update';
      body = 'You have a new billing notification';
    } else if (eventType.startsWith('appointment.queue.')) {
      const position = payload.metadata?.['position'] as number | undefined;
      const totalInQueue = payload.metadata?.['totalInQueue'] as number | undefined;
      const estimatedWaitTime = payload.metadata?.['estimatedWaitTime'] as number | undefined;
      if (eventType.includes('.position.updated')) {
        title = 'Queue Position Update';
        if (position === 1) {
          body = 'You are next in line! The doctor will see you shortly.';
        } else if (position !== undefined) {
          const waitTimeText =
            estimatedWaitTime !== undefined
              ? `Estimated wait time: ${estimatedWaitTime} minutes`
              : '';
          body = `Your position in queue: ${position}${totalInQueue ? ` of ${totalInQueue}` : ''}. ${waitTimeText}`;
        } else {
          body = 'Your queue position has been updated';
        }
      } else if (eventType.includes('.reordered')) {
        title = 'Queue Updated';
        body = 'The queue order has been updated';
      } else {
        title = 'Queue Update';
        body = 'Your appointment queue status has changed';
      }
    }

    return { title, body };
  }

  private buildAppointmentConfirmationNotificationData(
    payload: EnterpriseEventPayload
  ): NotificationData | null {
    const eventPayload = payload as unknown as Record<string, unknown>;
    const metadataRecord = asRecord(eventPayload['metadata']);
    // normalizePayload wraps enterprise events: appointment data can be at
    // eventPayload.payload.appointment (enterprise) or eventPayload.metadata.appointment (plain).
    // When normalizePayload falls back to its own reconstruction (the raw event
    // didn't satisfy isEnterpriseEventPayload - e.g. missing `category`), it
    // sets metadata to the ENTIRE original raw object, so a caller's own
    // `payload: {...}` sub-object ends up nested one level deeper at
    // metadata.payload instead of top-level payload/metadata. Check all paths
    // before falling back to empty object.
    const appointmentFromPayload = asRecord(
      (eventPayload['payload'] as Record<string, unknown> | undefined)?.['appointment']
    );
    const appointmentFromMetadata = asRecord(metadataRecord?.['appointment']);
    const appointmentFromMetadataPayload = asRecord(
      asRecord(metadataRecord?.['payload'])?.['appointment']
    );
    const appointment =
      appointmentFromPayload || appointmentFromMetadata || appointmentFromMetadataPayload || {};
    const nestedPayload =
      asRecord((eventPayload['payload'] as Record<string, unknown> | undefined)?.['payload']) ||
      asRecord(eventPayload['payload'] as Record<string, unknown> | undefined) ||
      asRecord(metadataRecord?.['payload']) ||
      metadataRecord ||
      {};
    const asString = (value: unknown): string | undefined =>
      typeof value === 'string' && value.trim() ? value.trim() : undefined;
    const patientRecord = asRecord(appointment['patient']);
    const patientUserRecord = asRecord(patientRecord?.['user']);
    const doctorRecord = asRecord(appointment['doctor']);
    const doctorUserRecord = asRecord(doctorRecord?.['user']);
    const clinicRecord = asRecord(appointment['clinic']);

    const toDisplayDate = (value: unknown): string => {
      if (value === null || value === undefined || value === '') {
        return '';
      }
      if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!trimmed) {
          return '';
        }
        return (
          formatDateInIST(trimmed, {
            year: 'numeric',
            month: 'short',
            day: '2-digit',
          }) || trimmed
        );
      }
      return (
        formatDateInIST(value as Date, {
          year: 'numeric',
          month: 'short',
          day: '2-digit',
        }) || ''
      );
    };

    const toDisplayTime = (value: unknown): string => {
      if (value === null || value === undefined || value === '') {
        return '';
      }
      if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!trimmed) {
          return '';
        }
        const timeOnlyMatch = /^([01]?\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?(?:\s*(am|pm))?$/i.exec(
          trimmed
        );
        if (timeOnlyMatch) {
          const parsedSlotTime = parseIstDateTime('1970-01-01', trimmed);
          if (parsedSlotTime) {
            return formatTimeInIST(parsedSlotTime, {
              hour: '2-digit',
              minute: '2-digit',
              hour12: true,
            });
          }
        }
        const parsed = new Date(`1970-01-01T${trimmed}`);
        if (!Number.isNaN(parsed.getTime())) {
          const formatted = formatTimeInIST(parsed, {
            hour: '2-digit',
            minute: '2-digit',
            hour12: true,
          });
          if (formatted) {
            return formatted;
          }
        }
        return trimmed;
      }
      return (
        formatTimeInIST(value as Date, {
          hour: '2-digit',
          minute: '2-digit',
          hour12: true,
        }) || ''
      );
    };

    // Flat payload/metadata fields are checked first since they're the fast
    // path most emitters use, but several call sites (e.g. appointment.confirmed/
    // completed/updated/cancelled) only attach a full nested `appointment` object
    // without also duplicating flat ids at the top level. Falling back to the
    // patient/doctor/clinic records already parsed above (instead of giving up
    // and skipping the notification) is what those callers actually need.
    // Patient fields first: the envelope's userId is whoever ACTED ('system' for a cron, the
    // doctor who confirmed or completed the visit), so it is only a last resort for producers
    // that send nothing else (a patient acting on their own booking).
    const patientId =
      (patientRecord?.['userId'] as string | undefined) ||
      (patientUserRecord?.['id'] as string | undefined) ||
      (payload.metadata?.['patientId'] as string | undefined) ||
      (eventPayload['patientId'] as string | undefined) ||
      (nestedPayload['patientId'] as string | undefined) ||
      (patientRecord?.['id'] as string | undefined) ||
      payload.userId ||
      (payload.metadata?.['userId'] as string | undefined) ||
      (eventPayload['userId'] as string | undefined) ||
      (nestedPayload['userId'] as string | undefined);
    const doctorId =
      (payload.metadata?.['doctorId'] as string | undefined) ||
      (eventPayload['doctorId'] as string | undefined) ||
      (nestedPayload['doctorId'] as string | undefined) ||
      (doctorRecord?.['id'] as string | undefined) ||
      (doctorRecord?.['userId'] as string | undefined) ||
      (doctorUserRecord?.['id'] as string | undefined);
    const clinicId =
      payload.clinicId ||
      (payload.metadata?.['clinicId'] as string | undefined) ||
      (eventPayload['clinicId'] as string | undefined) ||
      (nestedPayload['clinicId'] as string | undefined) ||
      (clinicRecord?.['id'] as string | undefined);
    const appointmentId =
      (payload.metadata?.['appointmentId'] as string | undefined) ||
      (eventPayload['appointmentId'] as string | undefined) ||
      (nestedPayload['appointmentId'] as string | undefined) ||
      (appointment['id'] as string | undefined);

    if (!patientId || !doctorId || !clinicId || !appointmentId) {
      const missing = [
        !patientId && 'patientId',
        !doctorId && 'doctorId',
        !clinicId && 'clinicId',
        !appointmentId && 'appointmentId',
      ]
        .filter(Boolean)
        .join(', ');
      void this.loggingService.log(
        LogType.NOTIFICATION,
        LogLevel.WARN,
        `Cannot build appointment notification: missing ${missing}. Raw payload keys: [${Object.keys(eventPayload).join(', ')}]; metadata keys: [${Object.keys(metadataRecord || {}).join(', ')}]; nested payload keys: [${Object.keys(nestedPayload).join(', ')}]`,
        'NotificationEventListener'
      );
      return null;
    }

    const appointmentType =
      (payload.metadata?.['appointmentType'] as string | undefined) ||
      (eventPayload['appointmentType'] as string | undefined) ||
      (eventPayload['type'] as string | undefined) ||
      (appointment['type'] as string | undefined) ||
      (appointment['appointmentType'] as string | undefined) ||
      (nestedPayload['type'] as string | undefined) ||
      (nestedPayload['appointmentType'] as string | undefined) ||
      'in-person';
    const treatmentType =
      (payload.metadata?.['treatmentType'] as string | undefined) ||
      (eventPayload['treatmentType'] as string | undefined) ||
      (appointment['treatmentType'] as string | undefined) ||
      (nestedPayload['treatmentType'] as string | undefined) ||
      undefined;
    const serviceLabel =
      (payload.metadata?.['serviceLabel'] as string | undefined) ||
      (eventPayload['serviceLabel'] as string | undefined) ||
      findTreatmentCatalogEntryOrUndefined(treatmentType)?.label ||
      undefined;
    const appointmentDateValue =
      payload.metadata?.['appointmentDate'] ||
      payload.metadata?.['scheduledDate'] ||
      eventPayload['appointmentDate'] ||
      eventPayload['scheduledDate'] ||
      appointment['appointmentDate'] ||
      appointment['scheduledDate'] ||
      nestedPayload['appointmentDate'] ||
      nestedPayload['scheduledDate'] ||
      appointment['date'];
    const appointmentTimeValue =
      payload.metadata?.['appointmentTime'] ||
      payload.metadata?.['scheduledTime'] ||
      eventPayload['appointmentTime'] ||
      eventPayload['scheduledTime'] ||
      appointment['appointmentTime'] ||
      appointment['scheduledTime'] ||
      nestedPayload['appointmentTime'] ||
      nestedPayload['scheduledTime'] ||
      appointment['time'];

    // A video booking starts PENDING with a payment deadline: it is scheduled, not confirmed,
    // until it is paid (the payment then sends "Appointment confirmed").
    const statusValue = asString(appointment['status']) || asString(eventPayload['status']) || '';
    const paymentDeadline =
      appointment['paymentExpiresAt'] ??
      nestedPayload['paymentExpiresAt'] ??
      eventPayload['paymentExpiresAt'];
    const awaitingPayment =
      statusValue.toUpperCase() === 'PENDING' &&
      paymentDeadline !== undefined &&
      paymentDeadline !== null &&
      paymentDeadline !== '';

    return {
      appointmentId,
      patientId,
      doctorId,
      clinicId,
      type: 'confirmation',
      priority: 'high',
      channels: ['email', 'whatsapp', 'push'],
      templateData: {
        patientName:
          asString(payload.metadata?.['patientName']) ||
          asString(eventPayload['patientName']) ||
          asString(patientUserRecord?.['name']) ||
          (asString(patientUserRecord?.['firstName']) && asString(patientUserRecord?.['lastName'])
            ? `${asString(patientUserRecord?.['firstName'])} ${asString(patientUserRecord?.['lastName'])}`
            : undefined) ||
          asString(patientUserRecord?.['firstName']) ||
          asString(patientRecord?.['name']) ||
          asString(appointment['patientName']) ||
          asString(nestedPayload['patientName']) ||
          'Patient',
        doctorName:
          asString(payload.metadata?.['doctorName']) ||
          asString(eventPayload['doctorName']) ||
          asString(doctorUserRecord?.['name']) ||
          (asString(doctorUserRecord?.['firstName']) && asString(doctorUserRecord?.['lastName'])
            ? `${asString(doctorUserRecord?.['firstName'])} ${asString(doctorUserRecord?.['lastName'])}`
            : undefined) ||
          asString(doctorUserRecord?.['firstName']) ||
          asString(doctorRecord?.['name']) ||
          asString(appointment['doctorName']) ||
          asString(nestedPayload['doctorName']) ||
          'Doctor',
        appointmentDate: toDisplayDate(appointmentDateValue) || formatDateInIST(nowIso()),
        appointmentTime:
          toDisplayTime(appointmentTimeValue) ||
          formatTimeInIST(nowIso(), {
            hour: '2-digit',
            minute: '2-digit',
            hour12: true,
          }),
        location:
          asString(payload.metadata?.['location']) ||
          asString(eventPayload['location']) ||
          asString(clinicRecord?.['name']) ||
          asString(appointment['location']) ||
          asString(nestedPayload['location']) ||
          'Clinic',
        clinicName:
          asString(payload.metadata?.['clinicName']) ||
          asString(eventPayload['clinicName']) ||
          asString(clinicRecord?.['name']) ||
          asString(appointment['clinicName']) ||
          asString(nestedPayload['clinicName']) ||
          'Healthcare Clinic',
        appointmentType,
        ...(serviceLabel ? { serviceLabel } : {}),
        ...(awaitingPayment ? { awaitingPayment: true } : {}),
      },
    };
  }
}
