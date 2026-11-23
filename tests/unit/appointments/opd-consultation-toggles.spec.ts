/**
 * Clinic consultation switches at booking time (appointmentSettings.opdControls +
 * doctorConsultationControls): video / in-person bookings are refused while switched off, on
 * every creation path, including POST /appointments/video/propose (which writes its own row
 * and used to skip the check). A doctor override only restricts.
 */
import { describe, it, expect, jest, beforeEach } from '@jest/globals';

jest.mock('uuid', () => ({ v4: () => '00000000-0000-4000-8000-000000000000' }));
jest.mock('@logging', () => jest.requireActual('@infrastructure/logging'), { virtual: true });
jest.mock('@services/billing/billing.service', () => ({ BillingService: class BillingService {} }));

import { Role } from '@core/types/enums.types';
import type { CreateAppointmentDto, ProposeVideoSlotsDto } from '@dtos/appointment.dto';
import { CLINIC, buildHarness, fixtureDateKey, rejection } from './appointments-harness';
import {
  PagedFakeDb,
  buildRealCoreHarness,
  type RealCoreHarness,
} from './appointments-real-core-harness';

const NEW_DATE = '2099-01-06';
const VIDEO_OFF = 'Video consultations are currently disabled for this doctor or clinic';
const IN_PERSON_OFF = 'In-person consultations are currently disabled for this doctor or clinic';

const controls = (
  opdControls: Record<string, unknown>,
  doctorConsultationControls?: Record<string, unknown>
): Record<string, unknown> => ({
  appointmentSettings: {
    opdControls,
    ...(doctorConsultationControls ? { doctorConsultationControls } : {}),
  },
});

describe('CoreAppointmentService.createAppointment with the consultation switches', () => {
  let harness: RealCoreHarness;

  beforeEach(() => {
    harness = buildRealCoreHarness();
    harness.db.insert('patient', { id: 'patient-1', userId: 'user-patient' });
    harness.db.insert('clinicLocation', { id: 'loc-1', locationId: 'loc-1' });
  });

  const dto = (type: 'VIDEO_CALL' | 'IN_PERSON', time = '10:00'): CreateAppointmentDto =>
    ({
      patientId: 'patient-1',
      doctorId: 'doctor-1',
      appointmentDate: `${NEW_DATE}T${time}:00+05:30`,
      type,
      ...(type === 'IN_PERSON' ? { locationId: 'loc-1' } : {}),
    }) as unknown as CreateAppointmentDto;

  const book = (body: CreateAppointmentDto) =>
    harness.realCore.createAppointment(body, {
      userId: 'user-patient',
      role: Role.PATIENT,
      clinicId: CLINIC,
    });

  it('video off: a video booking is refused, nothing written; in-person still books', async () => {
    harness.db.clinicSettings = controls({ videoConsultationEnabled: false });

    const refused = await book(dto('VIDEO_CALL'));
    expect(refused).toMatchObject({
      success: false,
      error: 'VALIDATION_ERROR',
      message: VIDEO_OFF,
    });
    expect(harness.db.createAppointmentSafe).not.toHaveBeenCalled();

    const booked = await book(dto('IN_PERSON', '11:00'));
    expect(booked.success).toBe(true);
  });

  it('in-person off: an in-person booking is refused; video still books', async () => {
    harness.db.clinicSettings = controls({ generalConsultationEnabled: false });

    const refused = await book(dto('IN_PERSON'));
    expect(refused).toMatchObject({ success: false, message: IN_PERSON_OFF });
    expect(harness.db.createAppointmentSafe).not.toHaveBeenCalled();

    const booked = await book(dto('VIDEO_CALL', '11:00'));
    expect(booked.success).toBe(true);
  });

  it('a doctor override of `true` does not re-enable a kind the clinic switched off', async () => {
    harness.db.clinicSettings = controls(
      { videoConsultationEnabled: false },
      { 'doctor-1': { videoConsultationEnabled: true } }
    );
    const refused = await book(dto('VIDEO_CALL'));
    expect(refused).toMatchObject({ success: false, message: VIDEO_OFF });
  });

  it('a doctor override of `false` restricts that doctor while the clinic is on', async () => {
    harness.db.clinicSettings = controls(
      { videoConsultationEnabled: true },
      { 'doctor-1': { videoConsultationEnabled: false } }
    );
    const refused = await book(dto('VIDEO_CALL'));
    expect(refused).toMatchObject({ success: false, message: VIDEO_OFF });
  });

  it('isConsultationTypeEnabled: both switches resolved fresh, other types never gated', async () => {
    harness.db.clinicSettings = controls({
      videoConsultationEnabled: false,
      generalConsultationEnabled: false,
    });
    await expect(
      harness.realCore.isConsultationTypeEnabled(CLINIC, 'doctor-1', 'VIDEO_CALL')
    ).resolves.toBe(false);
    await expect(
      harness.realCore.isConsultationTypeEnabled(CLINIC, 'doctor-1', 'IN_PERSON')
    ).resolves.toBe(false);
    await expect(
      harness.realCore.isConsultationTypeEnabled(CLINIC, 'doctor-1', 'HOME_VISIT')
    ).resolves.toBe(true);

    harness.db.clinicSettings = controls({ videoConsultationEnabled: true });
    await expect(
      harness.realCore.isConsultationTypeEnabled(CLINIC, 'doctor-1', 'VIDEO_CALL')
    ).resolves.toBe(true);
  });

  it('a doctor override of `true` does not re-enable in-person the clinic switched off', async () => {
    harness.db.clinicSettings = controls(
      { generalConsultationEnabled: false },
      { 'doctor-1': { generalConsultationEnabled: true } }
    );
    const refused = await book(dto('IN_PERSON'));
    expect(refused).toMatchObject({ success: false, message: IN_PERSON_OFF });
    expect(harness.db.createAppointmentSafe).not.toHaveBeenCalled();
  });
});

describe('CoreAppointmentService.getDoctorAvailability with the consultation switches', () => {
  let harness: RealCoreHarness;

  beforeEach(() => {
    harness = buildRealCoreHarness();
    // The switches are read with the doctor's clinic link (no link: the grid is not offered).
    (harness.db.paged as Record<string, unknown>)['doctorClinic'] = {
      findUnique: async () => ({
        locationId: null,
        startTime: null,
        endTime: null,
        doctor: { workingHours: null, isAvailable: true },
        location: null,
      }),
    };
  });

  interface Availability {
    availableSlots: string[];
    restrictions?: { videoConsultationEnabled: boolean; generalConsultationEnabled: boolean };
  }

  const availability = async (appointmentType: string): Promise<Availability> =>
    (await harness.realCore.getDoctorAvailability('doctor-1', NEW_DATE, {
      userId: 'user-x',
      role: 'USER',
      clinicId: CLINIC,
      appointmentType,
    })) as Availability;

  it('clinic off + doctor override on: no slot for that kind, and restrictions report it off', async () => {
    harness.db.clinicSettings = controls(
      { videoConsultationEnabled: false },
      { 'doctor-1': { videoConsultationEnabled: true } }
    );

    const video = await availability('VIDEO_CALL');
    expect(video.availableSlots).toEqual([]);
    expect(video.restrictions).toMatchObject({
      videoConsultationEnabled: false,
      generalConsultationEnabled: true,
    });

    // The other kind is unaffected and still offers slots.
    const inClinic = await availability('IN_PERSON');
    expect(inClinic.availableSlots.length).toBeGreaterThan(0);
    expect(inClinic.restrictions).toMatchObject({ videoConsultationEnabled: false });
  });

  it('clinic on + doctor override off: that doctor offers no slot for the kind', async () => {
    harness.db.clinicSettings = controls(
      { generalConsultationEnabled: true },
      { 'doctor-1': { generalConsultationEnabled: false } }
    );
    const inClinic = await availability('IN_PERSON');
    expect(inClinic.availableSlots).toEqual([]);
    expect(inClinic.restrictions).toMatchObject({ generalConsultationEnabled: false });
  });
});

describe('AppointmentsService.proposeVideoAppointment (POST /appointments/video/propose)', () => {
  function build(videoEnabled: boolean) {
    // The mocked core (availability) on a database with the guarded insert.
    const harness = buildHarness({ db: new PagedFakeDb() });
    // Patient + doctor lookup of the propose path.
    harness.db.executeHealthcareRead.mockImplementationOnce(async () => ({
      patientId: 'patient-1',
      doctorId: 'doctor-1',
    }));
    const isConsultationTypeEnabled = jest.fn(
      async (_clinicId: string, _doctorId: string, _type: string) => videoEnabled
    );
    Object.assign(harness.core, { isConsultationTypeEnabled });
    return { harness, isConsultationTypeEnabled };
  }

  const dto = (): ProposeVideoSlotsDto =>
    ({
      patientId: 'patient-1',
      doctorId: 'doctor-1',
      proposedSlots: [
        { date: fixtureDateKey(), time: '10:00' },
        { date: fixtureDateKey(), time: '11:00' },
        { date: fixtureDateKey(), time: '12:00' },
      ],
    }) as unknown as ProposeVideoSlotsDto;

  it('video switched off (clinic or doctor): 400, no availability lookup, no row', async () => {
    const { harness, isConsultationTypeEnabled } = build(false);

    const error = await rejection(harness.service.proposeVideoAppointment(dto(), 'user-p', CLINIC));

    expect(error.getStatus()).toBe(400);
    expect(error.message).toBe(VIDEO_OFF);
    expect(isConsultationTypeEnabled).toHaveBeenCalledWith(CLINIC, 'doctor-1', 'VIDEO_CALL');
    expect(harness.core.getDoctorAvailability).not.toHaveBeenCalled();
    expect(harness.db.rows('appointment')).toHaveLength(0);
  });

  it('video on: the proposal is created as before', async () => {
    const { harness } = build(true);

    const result = await harness.service.proposeVideoAppointment(dto(), 'user-p', CLINIC);

    expect(result.success).toBe(true);
    expect(harness.db.rows('appointment')).toHaveLength(1);
    expect(harness.db.rows('appointment')[0]).toMatchObject({ type: 'VIDEO_CALL' });
  });
});
