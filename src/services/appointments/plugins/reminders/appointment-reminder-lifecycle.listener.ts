/**
 * Keeps the appointment reminder job in step with the appointment's lifecycle events:
 *  - appointment.confirmed: a video call is now paid / its slot confirmed, so its reminder is
 *    queued (or re-queued for the confirmed slot). Video calls get no reminder at create.
 *  - appointment.cancelled / .completed / .noshow / .expired: the reminder is removed.
 * AppointmentsService.updateStatus also removes it on every terminal status change; both are
 * idempotent, and the queue processor re-checks the status before anything is sent.
 */
import { Injectable, OnModuleInit } from '@nestjs/common';
import { EventService } from '@infrastructure/events/event.service';
import { DatabaseService } from '@infrastructure/database';
import { LoggingService } from '@infrastructure/logging';
import { LogLevel, LogType } from '@core/types';
import {
  AppointmentReminderService,
  type ReminderAppointment,
} from '@services/appointments/plugins/reminders/appointment-reminder.service';
import {
  REMINDER_TERMINAL_EVENTS,
  isReminderDeliverable,
  isVideoAppointmentType,
  resolveReminderScheduledFor,
} from '@services/appointments/plugins/reminders/appointment-reminder.util';

interface LifecycleAppointmentRef {
  id?: string | null;
}

/**
 * What EventService hands listeners for the appointment lifecycle events: an enterprise envelope
 * (`{ payload: { appointmentId, appointment } }`) or the flat data.
 */
export interface AppointmentLifecycleEnvelope {
  appointmentId?: string | null;
  appointment?: LifecycleAppointmentRef | null;
  payload?: {
    appointmentId?: string | null;
    appointment?: LifecycleAppointmentRef | null;
  } | null;
}

function nonEmptyString(value: string | null | undefined): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

/** The appointment id an appointment lifecycle event is about (null when it carries none). */
export function resolveLifecycleAppointmentId(
  envelope: AppointmentLifecycleEnvelope | null | undefined
): string | null {
  if (!envelope || typeof envelope !== 'object') return null;
  const payload =
    envelope.payload && typeof envelope.payload === 'object' ? envelope.payload : null;
  return (
    nonEmptyString(payload?.appointmentId) ??
    nonEmptyString(payload?.appointment?.id) ??
    nonEmptyString(envelope.appointmentId) ??
    nonEmptyString(envelope.appointment?.id)
  );
}

/** The appointment columns the listener selects. */
interface ReminderAppointmentDbRow {
  id: string;
  patientId: string;
  doctorId: string;
  clinicId: string;
  type: string | null;
  status: string | null;
  date: Date | string | null;
  time: string | null;
  notes: string | null;
}

interface ReminderAppointmentRow extends ReminderAppointment {
  status: string;
}

@Injectable()
export class AppointmentReminderLifecycleListener implements OnModuleInit {
  constructor(
    private readonly eventService: EventService,
    private readonly databaseService: DatabaseService,
    private readonly reminderService: AppointmentReminderService,
    private readonly loggingService: LoggingService
  ) {}

  onModuleInit(): void {
    this.eventService.on('appointment.confirmed', envelope => {
      void this.handleConfirmed(envelope as AppointmentLifecycleEnvelope);
    });
    for (const eventName of REMINDER_TERMINAL_EVENTS) {
      this.eventService.on(eventName, envelope => {
        void this.handleTerminal(eventName, envelope as AppointmentLifecycleEnvelope);
      });
    }
  }

  /** A confirmed video call gets its reminder now (in-person ones were queued at create). */
  async handleConfirmed(envelope: AppointmentLifecycleEnvelope): Promise<void> {
    const appointmentId = resolveLifecycleAppointmentId(envelope);
    if (!appointmentId) return;
    try {
      const appointment = await this.loadAppointment(appointmentId);
      if (!appointment || !isVideoAppointmentType(appointment.type)) return;
      if (!isReminderDeliverable(appointment.type, appointment.status)) return;
      // A slot that has already passed needs no reminder.
      const slot = resolveReminderScheduledFor(appointment.date, appointment.time, 0);
      if (slot.getTime() <= Date.now()) return;
      await this.reminderService.scheduleAppointmentReminder(appointment);
    } catch (error) {
      await this.loggingService.log(
        LogType.SYSTEM,
        LogLevel.WARN,
        'Could not queue the reminder for a confirmed video appointment',
        'AppointmentReminderLifecycleListener',
        { appointmentId, error: error instanceof Error ? error.message : String(error) }
      );
    }
  }

  async handleTerminal(eventName: string, envelope: AppointmentLifecycleEnvelope): Promise<void> {
    const appointmentId = resolveLifecycleAppointmentId(envelope);
    if (!appointmentId) return;
    await this.reminderService.clearAppointmentReminder(appointmentId, eventName);
  }

  private async loadAppointment(appointmentId: string): Promise<ReminderAppointmentRow | null> {
    const row = await this.databaseService.executeHealthcareRead(async client => {
      const delegate = (
        client as unknown as {
          appointment: {
            findUnique: (args: {
              where: { id: string };
              select: Record<keyof ReminderAppointmentDbRow, true>;
            }) => Promise<ReminderAppointmentDbRow | null>;
          };
        }
      ).appointment;
      return await delegate.findUnique({
        where: { id: appointmentId },
        select: {
          id: true,
          patientId: true,
          doctorId: true,
          clinicId: true,
          type: true,
          status: true,
          date: true,
          time: true,
          notes: true,
        },
      });
    });
    if (!row || !row.date) return null;
    return {
      id: row.id,
      patientId: row.patientId,
      doctorId: row.doctorId,
      clinicId: row.clinicId,
      date: row.date,
      type: nonEmptyString(row.type),
      status: nonEmptyString(row.status) ?? '',
      time: nonEmptyString(row.time),
      notes: nonEmptyString(row.notes),
    };
  }
}
