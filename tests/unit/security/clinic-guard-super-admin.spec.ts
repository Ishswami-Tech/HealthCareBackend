/// <reference types="jest" />
/**
 * ClinicGuard: a SUPER_ADMIN may act on any existing, active clinic it names (X-Clinic-ID header or
 * :clinicId route param), e.g. to manage another clinic's payment config. Regression: the JWT
 * clinic fallback in extractClinicId sent the super admin through the "header must match JWT"
 * check and answered 403 "Clinic authentication mismatch. Please re-login.".
 * Every other role keeps the header-must-match-JWT rule.
 */
import { ForbiddenException, type ExecutionContext } from '@nestjs/common';

jest.mock('@infrastructure/logging/logging.service', () => ({ LoggingService: class {} }));
jest.mock('@infrastructure/database/database.service', () => ({ DatabaseService: class {} }));
jest.mock('@infrastructure/database/internal/clinic-isolation.service', () => ({
  ClinicIsolationService: class {},
}));
jest.mock('@utils/clinic.utils', () => ({ resolveClinicUUID: jest.fn() }));

import { ClinicGuard } from '@core/guards/clinic.guard';
import { resolveClinicUUID } from '@utils/clinic.utils';

const OWN_CLINIC = '11111111-1111-4111-8111-111111111111';
const OTHER_CLINIC = '22222222-2222-4222-8222-222222222222';
const INACTIVE_CLINIC = '33333333-3333-4333-8333-333333333333';
const MISSING_CLINIC = '44444444-4444-4444-8444-444444444444';

type TestRequest = {
  url: string;
  method: string;
  user: Record<string, unknown>;
  headers: Record<string, string>;
  params: Record<string, string>;
  query: Record<string, string>;
  body: Record<string, unknown>;
  clinicId?: string;
  clinicContext?: Record<string, unknown>;
};

function setup(options: {
  role: string;
  headers?: Record<string, string>;
  params?: Record<string, string>;
}) {
  (resolveClinicUUID as jest.Mock).mockImplementation((_db: unknown, id: string) => {
    if (id === OWN_CLINIC || id === OTHER_CLINIC) return Promise.resolve(id);
    if (id === INACTIVE_CLINIC) return Promise.reject(new Error('Clinic X is inactive'));
    return Promise.reject(new Error(`Clinic not found: ${id}`));
  });
  const clinicIsolationService = {
    validateClinicAccess: jest.fn((_userId: string, clinicId: string) =>
      Promise.resolve(
        clinicId === OWN_CLINIC
          ? { success: true, data: true, clinicContext: { clinicId, clinicName: 'Own' } }
          : { success: false, error: 'no access' }
      )
    ),
    getClinicContext: jest.fn((clinicId: string) =>
      Promise.resolve({ success: true, data: { clinicId, clinicName: 'Other' } })
    ),
  };
  const guard = new ClinicGuard(
    { getAllAndOverride: jest.fn().mockReturnValue(false) } as never,
    { findUserByIdSafe: jest.fn().mockResolvedValue({ primaryClinicId: OWN_CLINIC }) } as never,
    { log: jest.fn().mockResolvedValue(undefined) } as never,
    clinicIsolationService as never
  );
  const request: TestRequest = {
    url: `/api/v1/payments/config/${options.params?.['clinicId'] ?? OTHER_CLINIC}`,
    method: 'PUT',
    user: { id: 'user-1', role: options.role, clinicId: OWN_CLINIC },
    headers: options.headers ?? {},
    params: options.params ?? {},
    query: {},
    body: {},
  };
  const context = {
    getHandler: () => undefined,
    getClass: () => undefined,
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
  return { guard, context, request, clinicIsolationService };
}

describe('ClinicGuard SUPER_ADMIN clinic selection', () => {
  beforeEach(() => {
    (resolveClinicUUID as jest.Mock).mockReset();
  });

  it('lets a SUPER_ADMIN act on another active clinic named in X-Clinic-ID', async () => {
    const { guard, context, request, clinicIsolationService } = setup({
      role: 'SUPER_ADMIN',
      headers: { 'x-clinic-id': OTHER_CLINIC },
    });

    await expect(guard.canActivate(context)).resolves.toBe(true);

    expect(request.clinicId).toBe(OTHER_CLINIC);
    expect(request.headers['x-clinic-id']).toBe(OTHER_CLINIC);
    expect(request.user['clinicId']).toBe(OTHER_CLINIC);
    expect(request.clinicContext).toEqual({ clinicId: OTHER_CLINIC, clinicName: 'Other' });
    // A platform role is not checked for a per-user clinic association.
    expect(clinicIsolationService.validateClinicAccess).not.toHaveBeenCalled();
  });

  it('uses the :clinicId route param for a SUPER_ADMIN instead of the JWT clinic', async () => {
    const { guard, context, request } = setup({
      role: 'SUPER_ADMIN',
      params: { clinicId: OTHER_CLINIC },
    });

    await expect(guard.canActivate(context)).resolves.toBe(true);

    expect(request.clinicId).toBe(OTHER_CLINIC);
  });

  it('still rejects a CLINIC_ADMIN naming another clinic with the unchanged mismatch 403', async () => {
    const { guard, context, request } = setup({
      role: 'CLINIC_ADMIN',
      headers: { 'x-clinic-id': OTHER_CLINIC },
    });

    const attempt = guard.canActivate(context);
    await expect(attempt).rejects.toBeInstanceOf(ForbiddenException);
    await expect(attempt).rejects.toThrow('Clinic authentication mismatch. Please re-login.');
    expect(request.clinicId).toBeUndefined();
  });

  it('keeps a CLINIC_ADMIN on its own clinic working', async () => {
    const { guard, context, request } = setup({
      role: 'CLINIC_ADMIN',
      headers: { 'x-clinic-id': OWN_CLINIC },
    });

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(request.clinicId).toBe(OWN_CLINIC);
  });

  it.each([
    ['nonexistent', MISSING_CLINIC],
    ['inactive', INACTIVE_CLINIC],
  ])('rejects a SUPER_ADMIN naming a %s clinic', async (_label, clinicId) => {
    const { guard, context, request } = setup({
      role: 'SUPER_ADMIN',
      headers: { 'x-clinic-id': clinicId },
    });

    const attempt = guard.canActivate(context);
    await expect(attempt).rejects.toBeInstanceOf(ForbiddenException);
    await expect(attempt).rejects.toThrow(`Invalid or inactive clinic: ${clinicId}`);
    expect(request.clinicId).toBeUndefined();
  });

  it('keeps the SUPER_ADMIN global context when no clinic is named at all', async () => {
    const { guard, context, request } = setup({ role: 'SUPER_ADMIN' });
    request.user = { id: 'user-1', role: 'SUPER_ADMIN' };
    request.url = '/api/v1/clinics';

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(request.clinicId).toBeUndefined();
    expect(resolveClinicUUID).not.toHaveBeenCalled();
  });
});
