/// <reference types="jest" />
import { clinicMembershipWhere, clinicUserListWhere } from '@services/users/clinic-membership.util';

describe('clinic-membership.util', () => {
  it('matches patients, doctors and staff of the clinic', () => {
    const { OR } = clinicMembershipWhere('c1');

    expect(OR).toEqual(
      expect.arrayContaining([
        { clinics: { some: { id: 'c1' } } },
        { doctor: { clinics: { some: { clinicId: 'c1' } } } },
        { primaryClinicId: 'c1' },
        { receptionists: { clinicId: 'c1' } },
        { clinicAdmins: { clinicId: 'c1' } },
        { userRoles: { some: { clinicId: 'c1', isActive: true } } },
      ])
    );
  });

  it('scopes every condition to the given clinic only', () => {
    const conditions = JSON.stringify(clinicMembershipWhere('c1'));

    expect(conditions).not.toContain('c2');
    // Each of the 13 links names the clinic once.
    expect(conditions.match(/"c1"/g)).toHaveLength(clinicMembershipWhere('c1').OR.length);
  });
});

describe('clinicUserListWhere', () => {
  it('matches doctors, staff and joined patients of the clinic', () => {
    const { OR } = clinicUserListWhere('c1');

    expect(OR).toEqual(
      expect.arrayContaining([
        { clinics: { some: { id: 'c1' } } },
        { doctor: { clinics: { some: { clinicId: 'c1' } } } },
        { clinicAdmins: { clinicId: 'c1' } },
        { receptionists: { clinicId: 'c1' } },
      ])
    );
  });

  it('leaves out primary-clinic and role-assignment matches (every registered patient)', () => {
    const { OR } = clinicUserListWhere('c1');

    expect(OR).not.toContainEqual({ primaryClinicId: 'c1' });
    expect(OR).not.toContainEqual({ userRoles: { some: { clinicId: 'c1', isActive: true } } });
    expect(OR.length).toBe(clinicMembershipWhere('c1').OR.length - 2);
  });
});
