/**
 * When an appointment reminder may exist and go out.
 *
 * One reminder job per appointment, id `reminder-appointment_reminder-<appointmentId>`, delayed to
 * APPOINTMENT_REMINDER_HOURS_BEFORE before the slot:
 *  - in-person / home visits: queued when the appointment is created;
 *  - video calls: queued only once the visit is CONFIRMED (payment completed or slot confirmed).
 *    An unpaid booking expires within minutes, and a reminder queued for it would sit in the queue
 *    until the slot (2026-12-01: six Delayed reminders, all for expired, unpaid video bookings).
 * The job is removed when the appointment ends (REMINDER_TERMINAL_STATUSES), and the processor
 * still re-checks the status when it runs (isReminderDeliverable).
 */
import { parseIstDateTime } from '@utils/date-time.util';

export const APPOINTMENT_REMINDER_TYPE = 'appointment_reminder';
export const APPOINTMENT_REMINDER_HOURS_BEFORE = 0.25;
export const APPOINTMENT_REMINDER_CHANNELS: readonly string[] = ['email', 'whatsapp'];

/** Statuses after which an appointment never needs its reminder again. */
export const REMINDER_TERMINAL_STATUSES: readonly string[] = [
  'CANCELLED',
  'COMPLETED',
  'EXPIRED',
  'NO_SHOW',
];

/** The appointment lifecycle events that end an appointment (the reminder job is removed). */
export const REMINDER_TERMINAL_EVENTS: readonly string[] = [
  'appointment.cancelled',
  'appointment.completed',
  'appointment.noshow',
  'appointment.expired',
];

function normalize(value: string | null | undefined): string {
  return String(value ?? '')
    .trim()
    .toUpperCase();
}

export function isVideoAppointmentType(type: string | null | undefined): boolean {
  return normalize(type) === 'VIDEO_CALL';
}

export function isReminderTerminalStatus(status: string | null | undefined): boolean {
  return REMINDER_TERMINAL_STATUSES.includes(normalize(status));
}

/**
 * Whether the reminder may go out now: a video call only while CONFIRMED (paid / slot confirmed),
 * any other visit only while SCHEDULED or CONFIRMED.
 */
export function isReminderDeliverable(
  type: string | null | undefined,
  status: string | null | undefined
): boolean {
  const current = normalize(status);
  if (isVideoAppointmentType(type)) {
    return current === 'CONFIRMED';
  }
  return current === 'SCHEDULED' || current === 'CONFIRMED';
}

/** Whether the reminder is queued when the appointment is created (video waits for CONFIRMED). */
export function shouldQueueReminderOnCreate(type: string | null | undefined): boolean {
  return !isVideoAppointmentType(type);
}

/**
 * When the reminder runs: `hoursBefore` before the slot (an IST date + "HH:mm" time). A slot that
 * cannot be parsed falls back to `hoursBefore` from now.
 */
export function resolveReminderScheduledFor(
  appointmentDate: string | Date | null | undefined,
  appointmentTime: string | null | undefined,
  hoursBefore: number = APPOINTMENT_REMINDER_HOURS_BEFORE,
  now: number = Date.now()
): Date {
  // A Date is the stored appointment day (IST midnight as an instant); parseIstDateTime reads its
  // IST calendar day, so it is passed as is, never through toISOString() (that is the UTC day).
  const date = appointmentDate ?? undefined;
  const slot =
    parseIstDateTime(date, appointmentTime ?? undefined) ??
    (typeof date === 'string' ? new Date(date) : null);
  if (slot instanceof Date && !Number.isNaN(slot.getTime())) {
    return new Date(slot.getTime() - hoursBefore * 60 * 60 * 1000);
  }
  return new Date(now + hoursBefore * 60 * 60 * 1000);
}
