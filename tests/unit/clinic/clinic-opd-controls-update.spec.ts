/**
 * PUT /clinics/:id for the OPD switches (QR self check-in, video, in-person):
 * - who may call it (route roles + the write-ownership check),
 * - a partial patch keeps the other switches, junk values never reach the database,
 * - every cached clinic read is invalidated (shared Dragonfly, several API replicas),
 * - the change is audited: who changed which switch from what to what.
 */
import { describe, expect, it, jest } from '@jest/globals';
import type { ExecutionContext } from '@nestjs/common';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

jest.mock('@logging', () => jest.requireActual('@infrastructure/logging'), { virtual: true });

import { RolesGuard } from '@core/guards/roles.guard';
import { ClinicController } from '@services/clinic/clinic.controller';
import { ClinicService } from '@services/clinic/clinic.service';
import {
  buildSlimSocketPayload,
  determineTargetRooms,
  summarizeEvent,
} from '@communication/channels/socket/socket-room-policy';

type Row = Record<string, unknown>;

const CLINIC_A = '11111111-1111-4111-8111-111111111111';
const CLINIC_B = '22222222-2222-4222-8222-222222222222';
const ADMIN_A = 'admin-a';

function roleContext(role: string): ExecutionContext {
  const handler = (ClinicController.prototype as unknown as Row)['updateClinic'];
  return {
    getHandler: () => handler,
    getClass: () => ClinicController,
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => ({ user: { role } }) }),
  } as unknown as ExecutionContext;
}

interface World {
  service: ClinicService;
  storedSettings: () => Row;
  updates: Row[];
  auditRows: Row[];
  cache: {
    delete: jest.Mock;
    invalidateCacheByTag: jest.Mock;
    invalidateCacheByPattern: jest.Mock;
    invalidateClinicAvailabilityCache: jest.Mock;
  };
  events: { emitEnterprise: jest.Mock };
  logging: { log: jest.Mock };
}

/** A ClinicService over an in-memory clinic table and the membership rows of ADMIN_A. */
function buildWorld(
  initialSettings: Row = {},
  membership: { clinicAdminOf?: string; roleIn?: string; primaryClinicId?: string } = {}
): World {
  let settings: Row = initialSettings;
  const updates: Row[] = [];
  const auditRows: Row[] = [];
  const clinics = [
    { id: CLINIC_A, clinicId: 'CL0001' },
    { id: CLINIC_B, clinicId: 'CL0002' },
  ];
  const client = {
    clinic: {
      findUnique: jest.fn(async () => ({ settings })),
      findFirst: jest.fn(async (args: { where: Row }) => {
        const where = args.where;
        return (
          clinics.find(c =>
            where['id'] !== undefined ? c.id === where['id'] : c.clinicId === where['clinicId']
          ) ?? null
        );
      }),
      update: jest.fn(async (args: { data: Row }) => {
        updates.push(args.data);
        if (args.data['settings']) settings = args.data['settings'] as Row;
        return { id: CLINIC_A, name: 'Clinic A', settings, locations: [] };
      }),
    },
    user: {
      findFirst: jest.fn(async (args: { where: { OR: Array<Row> } }) => {
        const primary = args.where.OR[0]?.['primaryClinicId'];
        return membership.primaryClinicId && primary === membership.primaryClinicId
          ? { id: ADMIN_A }
          : null;
      }),
    },
    userRole: {
      findFirst: jest.fn(async (args: { where: Row }) =>
        membership.roleIn && args.where['clinicId'] === membership.roleIn ? { id: 'ur-1' } : null
      ),
    },
    clinicAdmin: {
      findFirst: jest.fn(async (args: { where: Row }) =>
        membership.clinicAdminOf && args.where['clinicId'] === membership.clinicAdminOf
          ? { id: 'ca-1' }
          : null
      ),
    },
    auditLog: {
      create: jest.fn(async (args: { data: Row }) => {
        auditRows.push(args.data);
        return args.data;
      }),
    },
  };
  const database = {
    executeHealthcareRead: jest.fn(async (fn: (c: typeof client) => Promise<unknown>) =>
      fn(client)
    ),
    executeHealthcareWrite: jest.fn(async (fn: (c: typeof client) => Promise<unknown>) =>
      fn(client)
    ),
  };
  const logging = { log: jest.fn(async () => undefined) };
  const cache = {
    delete: jest.fn(async () => true),
    invalidateCacheByTag: jest.fn(async () => 0),
    invalidateCacheByPattern: jest.fn(async () => 0),
    invalidateClinicAvailabilityCache: jest.fn(async () => 0),
  };
  const events = {
    emit: jest.fn(async () => undefined),
    emitAsync: jest.fn(async () => undefined),
    emitEnterprise: jest.fn(async () => undefined),
    on: jest.fn(() => () => undefined),
    onAny: jest.fn(() => () => undefined),
  };
  const config = { get: jest.fn((_key: string, fallback?: unknown) => fallback) };
  const service = new ClinicService(
    database as never,
    logging as never,
    cache as never,
    events,
    config as never
  );
  return {
    service,
    storedSettings: () => settings,
    updates,
    auditRows,
    cache,
    events,
    logging,
  };
}

const opd = (settings: Row): Row =>
  ((settings['appointmentSettings'] as Row | undefined)?.['opdControls'] as Row) ?? {};

describe('PUT /clinics/:id roles', () => {
  const guard = new RolesGuard(new Reflector());

  it('only SUPER_ADMIN and CLINIC_ADMIN get past the route roles; everyone else is 403', () => {
    const allowed = [
      'SUPER_ADMIN',
      'CLINIC_ADMIN',
      'DOCTOR',
      'RECEPTIONIST',
      'PATIENT',
      'NURSE',
      'CLINIC_LOCATION_HEAD',
      'FINANCE_BILLING',
    ].filter(role => {
      try {
        return guard.canActivate(roleContext(role));
      } catch {
        return false;
      }
    });
    expect(allowed).toEqual(['SUPER_ADMIN', 'CLINIC_ADMIN']);
  });
});

describe('ClinicService.assertCanUpdateClinic (write ownership)', () => {
  it('SUPER_ADMIN may change any clinic, without a membership', async () => {
    const world = buildWorld();
    await expect(
      world.service.assertCanUpdateClinic(CLINIC_B, { userId: 'root', role: 'SUPER_ADMIN' })
    ).resolves.toBeUndefined();
  });

  it('CLINIC_ADMIN may change their own clinic (ClinicAdmin row, active role or primary clinic)', async () => {
    for (const membership of [
      { clinicAdminOf: CLINIC_A },
      { roleIn: CLINIC_A },
      { primaryClinicId: CLINIC_A },
    ]) {
      const world = buildWorld({}, membership);
      await expect(
        world.service.assertCanUpdateClinic(CLINIC_A, { userId: ADMIN_A, role: 'CLINIC_ADMIN' })
      ).resolves.toBeUndefined();
    }
  });

  it('CLINIC_ADMIN of clinic A is 403 on clinic B, even when B is the env-configured clinic or named by public code', async () => {
    const world = buildWorld({}, { clinicAdminOf: CLINIC_A });
    const previous = process.env['CLINIC_ID'];
    process.env['CLINIC_ID'] = CLINIC_B;
    try {
      await expect(
        world.service.assertCanUpdateClinic(CLINIC_B, { userId: ADMIN_A, role: 'CLINIC_ADMIN' })
      ).rejects.toBeInstanceOf(ForbiddenException);
      await expect(
        world.service.assertCanUpdateClinic('CL0002', { userId: ADMIN_A, role: 'CLINIC_ADMIN' })
      ).rejects.toBeInstanceOf(ForbiddenException);
    } finally {
      if (previous === undefined) delete process.env['CLINIC_ID'];
      else process.env['CLINIC_ID'] = previous;
    }
  });

  it('every other role is 403 even for its own clinic', async () => {
    const world = buildWorld({}, { roleIn: CLINIC_A, clinicAdminOf: CLINIC_A });
    for (const role of ['DOCTOR', 'RECEPTIONIST', 'PATIENT', 'NURSE', undefined]) {
      await expect(
        world.service.assertCanUpdateClinic(CLINIC_A, { userId: ADMIN_A, ...(role && { role }) })
      ).rejects.toBeInstanceOf(ForbiddenException);
    }
  });

  it('an unknown clinic is 404', async () => {
    const world = buildWorld({}, { clinicAdminOf: CLINIC_A });
    await expect(
      world.service.assertCanUpdateClinic('33333333-3333-4333-8333-333333333333', {
        userId: ADMIN_A,
        role: 'CLINIC_ADMIN',
      })
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('ClinicService.updateClinic with OPD switches', () => {
  const stored = {
    appointmentSettings: {
      walkInAllowed: true,
      opdControls: {
        qrCheckInEnabled: true,
        videoConsultationEnabled: true,
        labBookingEnabled: false,
      },
    },
  };
  const ACTOR = { userId: ADMIN_A, role: 'CLINIC_ADMIN' };

  it('a partial patch changes only that switch; junk keys/values never reach the database', async () => {
    const world = buildWorld(stored);
    await world.service.updateClinic(
      CLINIC_A,
      {
        settings: {
          appointmentSettings: {
            opdControls: { qrCheckInEnabled: false, videoConsultationEnabled: 'no', evil: 1 },
          },
        },
      } as never,
      ACTOR
    );
    expect(opd(world.storedSettings())).toEqual({
      qrCheckInEnabled: false,
      videoConsultationEnabled: true,
      labBookingEnabled: false,
    });
    expect((world.storedSettings()['appointmentSettings'] as Row)['walkInAllowed']).toBe(true);
  });

  it('invalidates every cached clinic read on the shared cache', async () => {
    const world = buildWorld(stored);
    await world.service.updateClinic(
      CLINIC_A,
      { settings: { appointmentSettings: { opdControls: { videoConsultationEnabled: false } } } },
      ACTOR
    );
    const tags = world.cache.invalidateCacheByTag.mock.calls.map(call => call[0]);
    expect(tags).toEqual(expect.arrayContaining([`clinic:${CLINIC_A}`, 'user_clinic', 'app_name']));
    expect(world.cache.invalidateCacheByPattern).toHaveBeenCalledWith('clinic:app:*');
    // The slot grid follows the switches too.
    expect(world.cache.invalidateClinicAvailabilityCache).toHaveBeenCalledWith(CLINIC_A);
  });

  it('records who changed which switch from what to what (AuditLog row + event)', async () => {
    const world = buildWorld(stored);
    await world.service.updateClinic(
      CLINIC_A,
      {
        settings: {
          appointmentSettings: {
            opdControls: { qrCheckInEnabled: false, generalConsultationEnabled: false },
            doctorConsultationControls: { 'doc-1': { videoConsultationEnabled: false } },
          },
        },
      },
      ACTOR
    );

    const changes = [
      { scope: 'opdControls', key: 'qrCheckInEnabled', from: true, to: false },
      { scope: 'opdControls', key: 'generalConsultationEnabled', from: null, to: false },
      {
        scope: 'doctorConsultationControls',
        doctorId: 'doc-1',
        key: 'videoConsultationEnabled',
        from: null,
        to: false,
      },
    ];
    expect(world.auditRows).toHaveLength(1);
    expect(world.auditRows[0]).toMatchObject({
      userId: ADMIN_A,
      action: 'CLINIC_OPD_CONTROLS_UPDATED',
      clinicId: CLINIC_A,
      resourceType: 'CLINIC',
      resourceId: CLINIC_A,
      metadata: {
        actorRole: 'CLINIC_ADMIN',
        changes: changes.map(change => ({ doctorId: null, ...change })),
      },
    });
    expect(String(world.auditRows[0]?.['description'])).toContain(
      'qrCheckInEnabled: true -> false'
    );
    expect(world.events.emitEnterprise).toHaveBeenCalledWith(
      'clinic.opd_controls.updated',
      expect.objectContaining({
        clinicId: CLINIC_A,
        userId: ADMIN_A,
        metadata: { actorRole: 'CLINIC_ADMIN', changes },
      })
    );
  });

  it('writes no audit row when no switch actually changed', async () => {
    const world = buildWorld(stored);
    await world.service.updateClinic(
      CLINIC_A,
      { settings: { appointmentSettings: { opdControls: { qrCheckInEnabled: true } } } },
      ACTOR
    );
    expect(world.auditRows).toHaveLength(0);
    expect(world.events.emitEnterprise).not.toHaveBeenCalledWith(
      'clinic.opd_controls.updated',
      expect.anything()
    );
  });
});

/**
 * Realtime: web and mobile refresh their toggles on the existing `clinic.updated` event (no
 * separate `clinic.settings.updated`). It must leave after the shared caches are cleared, so the
 * refetch it triggers reads the new switches, and reach both the staff and the patient room.
 */
describe('PUT /clinics/:id realtime refresh (clinic.updated)', () => {
  const ACTOR = { userId: ADMIN_A, role: 'CLINIC_ADMIN' };

  it('emits clinic.updated with the clinic id, after every clinic read cache is invalidated', async () => {
    const world = buildWorld({ appointmentSettings: { opdControls: { qrCheckInEnabled: true } } });
    await world.service.updateClinic(
      CLINIC_A,
      { settings: { appointmentSettings: { opdControls: { qrCheckInEnabled: false } } } },
      ACTOR
    );

    const emitIndex = world.events.emitEnterprise.mock.calls.findIndex(
      call => call[0] === 'clinic.updated'
    );
    expect(emitIndex).toBeGreaterThanOrEqual(0);
    const envelope = world.events.emitEnterprise.mock.calls[emitIndex]?.[1] as Row;
    expect(envelope).toMatchObject({ eventType: 'clinic.updated', clinicId: CLINIC_A });

    const emitOrder = world.events.emitEnterprise.mock.invocationCallOrder[emitIndex] ?? 0;
    const lastInvalidation = Math.max(
      ...world.cache.invalidateCacheByTag.mock.invocationCallOrder,
      ...world.cache.invalidateCacheByPattern.mock.invocationCallOrder,
      ...world.cache.invalidateClinicAvailabilityCache.mock.invocationCallOrder
    );
    expect(emitOrder).toBeGreaterThan(lastInvalidation);

    // What EventSocketBroadcaster does with it: both clinic rooms, slim payload with the id.
    const summary = summarizeEvent(envelope);
    expect(determineTargetRooms('clinic.updated', summary.ids)).toEqual(
      expect.arrayContaining([`clinic:${CLINIC_A}`, `clinic:${CLINIC_A}:public`])
    );
    expect(buildSlimSocketPayload('clinic.updated', summary, 'now')).toMatchObject({
      eventType: 'clinic.updated',
      clinicId: CLINIC_A,
    });
  });
});
