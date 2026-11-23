/**
 * Clinic OPD switches: `clinic.settings.appointmentSettings.opdControls` (clinic-wide) and
 * `appointmentSettings.doctorConsultationControls[doctorId]` (per doctor).
 *
 * One place for the field names, how they are validated on PUT /clinics/:id, how a partial patch
 * is merged, how the effective value is resolved, and what changed (for the audit trail).
 *
 * Effective rules (agreed with web + mobile, 2026-11-23):
 * - Video bookable     = clinic `videoConsultationEnabled`   AND the doctor's override, if set.
 * - In-person bookable = clinic `generalConsultationEnabled` AND the doctor's override, if set.
 *   A doctor override can only restrict: it never re-enables what the clinic turned off.
 * - QR self check-in   = clinic `qrCheckInEnabled` (and the scanned location being active).
 *   Reception's manual check-in is always allowed.
 * Every "...Enabled" switch defaults to on: it is off only when stored as `false`, which is also
 * how the web settings page reads it (`!== false`).
 */

export const OPD_CONTROLS_KEY = 'opdControls';
/** Legacy singular key, still read when `opdControls` is absent. Never written. */
export const LEGACY_OPD_CONTROLS_KEY = 'opdControl';
export const DOCTOR_CONSULTATION_CONTROLS_KEY = 'doctorConsultationControls';

/** Clinic-wide on/off switches (booleans only). */
export const OPD_CONTROL_BOOLEAN_KEYS = [
  'qrCheckInEnabled',
  'requireLocationForQrCheckIn',
  'videoConsultationEnabled',
  'generalConsultationEnabled',
  'labBookingEnabled',
  'isOpdPaused',
  'clinicPaused',
  'emergencyOnly',
] as const;

/** Per-doctor override switches (booleans only). */
export const DOCTOR_CONTROL_BOOLEAN_KEYS = [
  'isPaused',
  'paused',
  'generalConsultationEnabled',
  'videoConsultationEnabled',
  'emergencyOnly',
] as const;

/** The one free-text field of both objects. */
export const PAUSE_REASON_KEY = 'pauseReason';
export const PAUSE_REASON_MAX_LENGTH = 500;

/** The switches whose changes are recorded in the audit trail. */
export const AUDITED_OPD_CONTROL_KEYS: readonly string[] = [
  ...OPD_CONTROL_BOOLEAN_KEYS,
  PAUSE_REASON_KEY,
];
export const AUDITED_DOCTOR_CONTROL_KEYS: readonly string[] = [
  ...DOCTOR_CONTROL_BOOLEAN_KEYS,
  PAUSE_REASON_KEY,
];

const OPD_BOOLEAN_SET: ReadonlySet<string> = new Set(OPD_CONTROL_BOOLEAN_KEYS);
const DOCTOR_BOOLEAN_SET: ReadonlySet<string> = new Set(DOCTOR_CONTROL_BOOLEAN_KEYS);

/** Upper bound on doctor overrides in one patch (a clinic never has this many doctors). */
const MAX_DOCTOR_OVERRIDES = 500;
const MAX_DOCTOR_ID_LENGTH = 100;

export type ConsultationKind = 'VIDEO' | 'IN_PERSON';

export interface EffectiveConsultationControls {
  generalConsultationEnabled: boolean;
  videoConsultationEnabled: boolean;
}

export interface OpdControlChange {
  /** `opdControls` for a clinic-wide switch, `doctorConsultationControls` for an override. */
  scope: typeof OPD_CONTROLS_KEY | typeof DOCTOR_CONSULTATION_CONTROLS_KEY;
  doctorId?: string;
  key: string;
  /** `null` = not set (the default applies). */
  from: boolean | string | null;
  to: boolean | string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function appointmentSettingsOf(clinicSettings: unknown): Record<string, unknown> {
  if (!isRecord(clinicSettings)) return {};
  const appointmentSettings = clinicSettings['appointmentSettings'];
  return isRecord(appointmentSettings) ? appointmentSettings : {};
}

/** Default-on switch: off only when stored as exactly `false`. */
export function isSwitchOn(value: unknown): boolean {
  return value !== false;
}

/** Default-off switch: on only when stored as exactly `true`. */
export function isSwitchSet(value: unknown): boolean {
  return value === true;
}

/** The clinic-wide controls of a clinic's stored settings (`{}` when none). */
export function readOpdControls(clinicSettings: unknown): Record<string, unknown> {
  const appointmentSettings = appointmentSettingsOf(clinicSettings);
  const controls = appointmentSettings[OPD_CONTROLS_KEY];
  if (isRecord(controls)) return controls;
  const legacy = appointmentSettings[LEGACY_OPD_CONTROLS_KEY];
  return isRecord(legacy) ? legacy : {};
}

/** One doctor's override (`{}` when the doctor has none). */
export function readDoctorConsultationControl(
  clinicSettings: unknown,
  doctorId: string | null | undefined
): Record<string, unknown> {
  if (!doctorId) return {};
  const map = appointmentSettingsOf(clinicSettings)[DOCTOR_CONSULTATION_CONTROLS_KEY];
  if (!isRecord(map)) return {};
  const control = map[doctorId];
  return isRecord(control) ? control : {};
}

/** Which consultation kinds may be booked with `doctorId` (clinic AND doctor override). */
export function resolveConsultationControls(
  clinicSettings: unknown,
  doctorId: string | null | undefined
): EffectiveConsultationControls {
  const clinic = readOpdControls(clinicSettings);
  const doctor = readDoctorConsultationControl(clinicSettings, doctorId);
  return {
    generalConsultationEnabled:
      isSwitchOn(clinic['generalConsultationEnabled']) &&
      isSwitchOn(doctor['generalConsultationEnabled']),
    videoConsultationEnabled:
      isSwitchOn(clinic['videoConsultationEnabled']) &&
      isSwitchOn(doctor['videoConsultationEnabled']),
  };
}

export function isConsultationKindEnabled(
  controls: EffectiveConsultationControls,
  kind: ConsultationKind
): boolean {
  return kind === 'VIDEO' ? controls.videoConsultationEnabled : controls.generalConsultationEnabled;
}

export function consultationDisabledMessage(kind: ConsultationKind): string {
  return kind === 'VIDEO'
    ? 'Video consultations are currently disabled for this doctor or clinic'
    : 'In-person consultations are currently disabled for this doctor or clinic';
}

/** QR self check-in switch of the clinic (default on). */
export function isQrCheckInEnabled(clinicSettings: unknown): boolean {
  return isSwitchOn(readOpdControls(clinicSettings)['qrCheckInEnabled']);
}

/** "Require location for QR check-in" switch of the clinic (default on). */
export function isLocationRequiredForQrCheckIn(clinicSettings: unknown): boolean {
  return isSwitchOn(readOpdControls(clinicSettings)['requireLocationForQrCheckIn']);
}

// ---------------------------------------------------------------------------------------------
// Validation (PUT /clinics/:id) and sanitizing
// ---------------------------------------------------------------------------------------------

function controlObjectErrors(
  value: unknown,
  path: string,
  booleanKeys: ReadonlySet<string>
): string[] {
  // `null` deletes the object (back to the defaults).
  if (value === null) return [];
  if (!isRecord(value)) return [`${path} must be an object`];
  const errors: string[] = [];
  for (const [key, entry] of Object.entries(value)) {
    // `null` deletes one switch (back to its default).
    if (entry === null) continue;
    if (booleanKeys.has(key)) {
      if (typeof entry !== 'boolean') errors.push(`${path}.${key} must be a boolean`);
    } else if (key === PAUSE_REASON_KEY) {
      if (typeof entry !== 'string') errors.push(`${path}.${key} must be a string`);
      else if (entry.length > PAUSE_REASON_MAX_LENGTH) {
        errors.push(`${path}.${key} must be at most ${PAUSE_REASON_MAX_LENGTH} characters`);
      }
    }
    // Unknown keys are not an error: the settings page echoes the stored object back on every
    // save, so an old key there must not block the save. The service strips them.
  }
  return errors;
}

/**
 * Problems with the OPD switches of an incoming clinic `settings` patch: a known switch that is
 * not a boolean, a pause reason that is not a short string, a control object that is not an
 * object. Empty when there are none (or the patch does not touch them). Unknown keys are not
 * reported; `sanitizeOpdControlsSettings` drops them.
 */
export function findOpdControlsErrors(settings: unknown): string[] {
  if (!isRecord(settings)) return [];
  const appointmentSettings = settings['appointmentSettings'];
  if (appointmentSettings === undefined || appointmentSettings === null) return [];
  if (!isRecord(appointmentSettings)) return ['settings.appointmentSettings must be an object'];

  const errors: string[] = [];
  const base = 'settings.appointmentSettings';
  if (OPD_CONTROLS_KEY in appointmentSettings) {
    errors.push(
      ...controlObjectErrors(
        appointmentSettings[OPD_CONTROLS_KEY],
        `${base}.${OPD_CONTROLS_KEY}`,
        OPD_BOOLEAN_SET
      )
    );
  }
  // The legacy `opdControl` key is not validated: it is never written (the sanitizer drops it).
  if (DOCTOR_CONSULTATION_CONTROLS_KEY in appointmentSettings) {
    const map = appointmentSettings[DOCTOR_CONSULTATION_CONTROLS_KEY];
    const mapPath = `${base}.${DOCTOR_CONSULTATION_CONTROLS_KEY}`;
    if (map !== null && !isRecord(map)) {
      errors.push(`${mapPath} must be an object keyed by doctor id`);
    } else if (isRecord(map)) {
      const entries = Object.entries(map);
      if (entries.length > MAX_DOCTOR_OVERRIDES) {
        errors.push(`${mapPath} has more than ${MAX_DOCTOR_OVERRIDES} doctors`);
      }
      for (const [doctorId, control] of entries) {
        if (!doctorId.trim() || doctorId.length > MAX_DOCTOR_ID_LENGTH) {
          errors.push(`${mapPath} has an invalid doctor id`);
          continue;
        }
        errors.push(...controlObjectErrors(control, `${mapPath}.${doctorId}`, DOCTOR_BOOLEAN_SET));
      }
    }
  }
  return errors;
}

function sanitizeControlObject(
  value: Record<string, unknown>,
  booleanKeys: ReadonlySet<string>
): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry === null) {
      clean[key] = null;
    } else if (booleanKeys.has(key)) {
      if (typeof entry === 'boolean') clean[key] = entry;
    } else if (key === PAUSE_REASON_KEY && typeof entry === 'string') {
      clean[key] = entry.trim().slice(0, PAUSE_REASON_MAX_LENGTH);
    }
  }
  return clean;
}

/**
 * Cleans the OPD switches of an incoming `appointmentSettings` patch: unknown keys and values of
 * the wrong type are dropped (the DTO already answers 400 for them; this is the service-side
 * guarantee), `null` is kept so the merge deletes the key. The legacy `opdControl` key is never
 * written. Other appointment settings are returned untouched.
 */
export function sanitizeOpdControlsSettings(
  appointmentSettings: Record<string, unknown>
): Record<string, unknown> {
  const next = { ...appointmentSettings };
  delete next[LEGACY_OPD_CONTROLS_KEY];

  if (OPD_CONTROLS_KEY in next) {
    const controls = next[OPD_CONTROLS_KEY];
    if (controls === null) {
      next[OPD_CONTROLS_KEY] = null;
    } else if (isRecord(controls)) {
      next[OPD_CONTROLS_KEY] = sanitizeControlObject(controls, OPD_BOOLEAN_SET);
    } else {
      delete next[OPD_CONTROLS_KEY];
    }
  }

  if (DOCTOR_CONSULTATION_CONTROLS_KEY in next) {
    const map = next[DOCTOR_CONSULTATION_CONTROLS_KEY];
    if (map === null) {
      next[DOCTOR_CONSULTATION_CONTROLS_KEY] = null;
    } else if (isRecord(map)) {
      const cleanMap: Record<string, unknown> = {};
      for (const [doctorId, control] of Object.entries(map)) {
        if (!doctorId.trim() || doctorId.length > MAX_DOCTOR_ID_LENGTH) continue;
        if (!isRecord(control)) continue;
        // A doctor's override is replaced as a whole (the settings page sends every doctor's
        // full override), so `null` inside it simply means "not set".
        const clean = sanitizeControlObject(control, DOCTOR_BOOLEAN_SET);
        for (const key of Object.keys(clean)) {
          if (clean[key] === null) delete clean[key];
        }
        cleanMap[doctorId] = clean;
      }
      next[DOCTOR_CONSULTATION_CONTROLS_KEY] = cleanMap;
    } else {
      delete next[DOCTOR_CONSULTATION_CONTROLS_KEY];
    }
  }
  return next;
}

/**
 * `mergeClinicSettings` merges one level inside `appointmentSettings`, so a patch carrying only
 * `opdControls: { qrCheckInEnabled: false }` used to replace the whole stored object and reset
 * every other switch (video, in-person, pause...) to its default. This keeps the stored switches
 * the patch does not set; `null` deletes one (back to its default). `opdControls: null` still
 * removes the whole object.
 */
export function mergeOpdControlsPatch(
  existingSettings: unknown,
  mergedSettings: Record<string, unknown> | undefined,
  patch: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (!mergedSettings || !patch) return mergedSettings;
  const patchAppointment = patch['appointmentSettings'];
  const patchControls = isRecord(patchAppointment) ? patchAppointment[OPD_CONTROLS_KEY] : undefined;
  if (!isRecord(patchControls)) return mergedSettings;

  const stored = readOpdControls(existingSettings);
  const controls: Record<string, unknown> = { ...stored, ...patchControls };
  for (const [key, value] of Object.entries(patchControls)) {
    if (value === null) delete controls[key];
  }
  const mergedAppointment = isRecord(mergedSettings['appointmentSettings'])
    ? mergedSettings['appointmentSettings']
    : {};
  return {
    ...mergedSettings,
    appointmentSettings: { ...mergedAppointment, [OPD_CONTROLS_KEY]: controls },
  };
}

// ---------------------------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------------------------

function auditValue(value: unknown): boolean | string | null {
  if (typeof value === 'boolean' || typeof value === 'string') return value;
  return null;
}

function diffControlObject(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  keys: readonly string[],
  base: Omit<OpdControlChange, 'key' | 'from' | 'to'>
): OpdControlChange[] {
  const changes: OpdControlChange[] = [];
  for (const key of keys) {
    const from = auditValue(before[key]);
    const to = auditValue(after[key]);
    if (from !== to) changes.push({ ...base, key, from, to });
  }
  return changes;
}

/** Every OPD switch whose stored value differs between two versions of a clinic's settings. */
export function diffOpdControls(
  beforeSettings: unknown,
  afterSettings: unknown
): OpdControlChange[] {
  const changes = diffControlObject(
    readOpdControls(beforeSettings),
    readOpdControls(afterSettings),
    AUDITED_OPD_CONTROL_KEYS,
    { scope: OPD_CONTROLS_KEY }
  );

  const beforeMap = appointmentSettingsOf(beforeSettings)[DOCTOR_CONSULTATION_CONTROLS_KEY];
  const afterMap = appointmentSettingsOf(afterSettings)[DOCTOR_CONSULTATION_CONTROLS_KEY];
  const doctorIds = new Set<string>([
    ...(isRecord(beforeMap) ? Object.keys(beforeMap) : []),
    ...(isRecord(afterMap) ? Object.keys(afterMap) : []),
  ]);
  for (const doctorId of [...doctorIds].sort()) {
    changes.push(
      ...diffControlObject(
        readDoctorConsultationControl(beforeSettings, doctorId),
        readDoctorConsultationControl(afterSettings, doctorId),
        AUDITED_DOCTOR_CONTROL_KEYS,
        { scope: DOCTOR_CONSULTATION_CONTROLS_KEY, doctorId }
      )
    );
  }
  return changes;
}
