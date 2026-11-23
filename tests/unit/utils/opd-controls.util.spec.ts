/**
 * Clinic OPD switches (QR self check-in, video, in-person): resolution order, validation of a
 * PUT /clinics/:id patch, sanitizing, partial merge and the audit diff.
 */
import { describe, expect, it } from '@jest/globals';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UpdateClinicDto } from '@dtos/clinic.dto';
import { mergeClinicSettings } from '@services/clinic/clinic.service';
import {
  diffOpdControls,
  findOpdControlsErrors,
  isQrCheckInEnabled,
  mergeOpdControlsPatch,
  resolveConsultationControls,
  sanitizeOpdControlsSettings,
} from '@utils/opd-controls.util';

const settings = (
  opdControls?: Record<string, unknown>,
  doctorConsultationControls?: Record<string, unknown>
): Record<string, unknown> => ({
  appointmentSettings: {
    ...(opdControls ? { opdControls } : {}),
    ...(doctorConsultationControls ? { doctorConsultationControls } : {}),
  },
});

describe('resolveConsultationControls: clinic AND doctor override', () => {
  it('everything is on by default (no settings at all)', () => {
    expect(resolveConsultationControls(undefined, 'doc-1')).toEqual({
      generalConsultationEnabled: true,
      videoConsultationEnabled: true,
    });
    expect(isQrCheckInEnabled({})).toBe(true);
  });

  it('a clinic switch off turns that kind off for every doctor', () => {
    const stored = settings({ videoConsultationEnabled: false });
    expect(resolveConsultationControls(stored, 'doc-1')).toEqual({
      generalConsultationEnabled: true,
      videoConsultationEnabled: false,
    });
  });

  it('a doctor override can never re-enable what the clinic turned off', () => {
    const stored = settings(
      { videoConsultationEnabled: false, generalConsultationEnabled: false },
      { 'doc-1': { videoConsultationEnabled: true, generalConsultationEnabled: true } }
    );
    expect(resolveConsultationControls(stored, 'doc-1')).toEqual({
      generalConsultationEnabled: false,
      videoConsultationEnabled: false,
    });
  });

  it('a doctor override restricts only that doctor', () => {
    const stored = settings({}, { 'doc-1': { generalConsultationEnabled: false } });
    expect(resolveConsultationControls(stored, 'doc-1').generalConsultationEnabled).toBe(false);
    expect(resolveConsultationControls(stored, 'doc-2').generalConsultationEnabled).toBe(true);
  });

  it('only a stored `false` turns a switch off (junk is never coerced to off)', () => {
    expect(isQrCheckInEnabled(settings({ qrCheckInEnabled: false }))).toBe(false);
    expect(isQrCheckInEnabled(settings({ qrCheckInEnabled: 'false' }))).toBe(true);
    expect(isQrCheckInEnabled(settings({ qrCheckInEnabled: null }))).toBe(true);
  });

  it('still reads the legacy singular opdControl when opdControls is absent', () => {
    const stored = { appointmentSettings: { opdControl: { qrCheckInEnabled: false } } };
    expect(isQrCheckInEnabled(stored)).toBe(false);
  });
});

describe('findOpdControlsErrors: PUT /clinics/:id validation', () => {
  it('accepts booleans, a short pause reason and null (= back to default)', () => {
    expect(
      findOpdControlsErrors(
        settings(
          {
            qrCheckInEnabled: false,
            videoConsultationEnabled: true,
            generalConsultationEnabled: null,
            pauseReason: 'Doctor on leave',
          },
          { 'doc-1': { videoConsultationEnabled: false, isPaused: false, pauseReason: '' } }
        )
      )
    ).toEqual([]);
  });

  it('refuses a string, a number or an object where a boolean switch belongs', () => {
    const errors = findOpdControlsErrors(
      settings(
        { qrCheckInEnabled: 'false', videoConsultationEnabled: 0 },
        { 'doc-1': { generalConsultationEnabled: { on: true } } }
      )
    );
    expect(errors).toEqual([
      'settings.appointmentSettings.opdControls.qrCheckInEnabled must be a boolean',
      'settings.appointmentSettings.opdControls.videoConsultationEnabled must be a boolean',
      'settings.appointmentSettings.doctorConsultationControls.doc-1.generalConsultationEnabled must be a boolean',
    ]);
  });

  it('refuses a non-object control block and an over-long pause reason', () => {
    expect(findOpdControlsErrors(settings(['x'] as unknown as Record<string, unknown>))).toEqual([
      'settings.appointmentSettings.opdControls must be an object',
    ]);
    expect(findOpdControlsErrors(settings({ pauseReason: 'x'.repeat(501) }))).toHaveLength(1);
  });

  it('does not refuse unknown keys (the settings page echoes the stored object back)', () => {
    expect(findOpdControlsErrors(settings({ someOldFlag: 'yes' }))).toEqual([]);
  });

  it('ignores a patch that does not touch the OPD switches', () => {
    expect(findOpdControlsErrors({ appointmentSettings: { walkInAllowed: 'x' } })).toEqual([]);
    expect(findOpdControlsErrors(undefined)).toEqual([]);
  });

  it('UpdateClinicDto answers 400 for a junk switch, and passes a valid one', async () => {
    const bad = plainToInstance(UpdateClinicDto, {
      settings: settings({ videoConsultationEnabled: 'no' }),
    });
    const badErrors = await validate(bad);
    expect(badErrors.map(error => error.property)).toEqual(['settings']);
    expect(JSON.stringify(badErrors[0]?.constraints)).toContain(
      'opdControls.videoConsultationEnabled must be a boolean'
    );

    const good = plainToInstance(UpdateClinicDto, {
      settings: settings({ videoConsultationEnabled: false, qrCheckInEnabled: true }),
    });
    expect(await validate(good)).toEqual([]);
  });
});

describe('sanitizeOpdControlsSettings', () => {
  it('drops unknown keys and wrong types, keeps null, trims the pause reason', () => {
    const clean = sanitizeOpdControlsSettings({
      walkInAllowed: true,
      opdControl: { qrCheckInEnabled: false },
      opdControls: {
        qrCheckInEnabled: false,
        videoConsultationEnabled: 'false',
        generalConsultationEnabled: null,
        pauseReason: '  lunch  ',
        injected: { $where: 1 },
      },
      doctorConsultationControls: {
        'doc-1': { videoConsultationEnabled: false, other: 1, isPaused: null },
        'doc-2': 'nope',
      },
    });
    expect(clean).toEqual({
      walkInAllowed: true,
      opdControls: {
        qrCheckInEnabled: false,
        generalConsultationEnabled: null,
        pauseReason: 'lunch',
      },
      doctorConsultationControls: { 'doc-1': { videoConsultationEnabled: false } },
    });
  });
});

describe('mergeOpdControlsPatch: a partial patch keeps the other switches', () => {
  const stored = settings({
    qrCheckInEnabled: false,
    videoConsultationEnabled: false,
    labBookingEnabled: false,
  });

  it('turning one switch changes only that switch', () => {
    const patch = settings({ videoConsultationEnabled: true });
    const merged = mergeOpdControlsPatch(stored, mergeClinicSettings(stored, patch), patch);
    expect((merged?.['appointmentSettings'] as Record<string, unknown>)['opdControls']).toEqual({
      qrCheckInEnabled: false,
      videoConsultationEnabled: true,
      labBookingEnabled: false,
    });
  });

  it('null deletes one switch (back to its default)', () => {
    const patch = settings({ qrCheckInEnabled: null });
    const merged = mergeOpdControlsPatch(stored, mergeClinicSettings(stored, patch), patch);
    expect((merged?.['appointmentSettings'] as Record<string, unknown>)['opdControls']).toEqual({
      videoConsultationEnabled: false,
      labBookingEnabled: false,
    });
  });

  it('a patch without opdControls leaves the stored object as it was', () => {
    const patch = { appointmentSettings: { walkInAllowed: true } };
    const merged = mergeOpdControlsPatch(stored, mergeClinicSettings(stored, patch), patch);
    expect((merged?.['appointmentSettings'] as Record<string, unknown>)['opdControls']).toEqual(
      (stored['appointmentSettings'] as Record<string, unknown>)['opdControls']
    );
  });
});

describe('diffOpdControls: who changed which switch from what to what', () => {
  it('lists clinic and doctor changes, with null for "not set"', () => {
    const before = settings({ qrCheckInEnabled: true }, { 'doc-1': { isPaused: false } });
    const after = settings(
      { qrCheckInEnabled: false, videoConsultationEnabled: false },
      { 'doc-1': { isPaused: false, videoConsultationEnabled: false } }
    );
    expect(diffOpdControls(before, after)).toEqual([
      { scope: 'opdControls', key: 'qrCheckInEnabled', from: true, to: false },
      { scope: 'opdControls', key: 'videoConsultationEnabled', from: null, to: false },
      {
        scope: 'doctorConsultationControls',
        doctorId: 'doc-1',
        key: 'videoConsultationEnabled',
        from: null,
        to: false,
      },
    ]);
  });

  it('is empty when nothing changed', () => {
    const same = settings({ qrCheckInEnabled: false });
    expect(diffOpdControls(same, settings({ qrCheckInEnabled: false }))).toEqual([]);
  });
});
