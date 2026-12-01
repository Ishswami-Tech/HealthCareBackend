/// <reference types="jest" />
import { clinicMembershipWhere } from '@services/users/clinic-membership.util';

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
