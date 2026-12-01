/**
 * Doctors and staff of a clinic, by the links each role uses: doctors through DoctorClinic,
 * staff through their role profile. Patients are not matched here.
 */
function clinicStaffLinks(clinicId: string): Record<string, unknown>[] {
  return [
    // Doctors linked via the DoctorClinic join table
    { doctor: { clinics: { some: { clinicId } } } },
    // Profile-based staff associations
    { receptionists: { clinicId } },
    { clinicAdmins: { clinicId } },
    { pharmacist: { clinicId } },
    { nurse: { clinicId } },
    { therapist: { clinicId } },
    { labTechnician: { clinicId } },
    { counselor: { clinicId } },
    { supportStaff: { clinicId } },
    { financeBilling: { clinicId } },
  ];
}

/**
 * Prisma `where` matching every user who belongs to a clinic, however they are linked:
 * patients through the User–Clinic join, doctors and staff (see clinicStaffLinks), anyone whose
 * primary clinic it is, and anyone with an active role assignment there. On a large clinic this
 * is every registered patient (tens of thousands): use it only where results are counted or paged.
 */
export function clinicMembershipWhere(clinicId: string): { OR: Record<string, unknown>[] } {
  return {
    OR: [
      // Users associated via their primary clinic assignment
      { primaryClinicId: clinicId },
      ...clinicStaffLinks(clinicId),
      // Many-to-many clinic relation (patients)
      { clinics: { some: { id: clinicId } } },
      // RBAC UserRole assignments
      { userRoles: { some: { clinicId, isActive: true } } },
    ],
  };
}

/**
 * Prisma `where` for the unpaged clinic user lists (GET /user/all, /user/role/*): the clinic's
 * doctors and staff, plus patients joined through the User–Clinic relation as before.
 *
 * Filtering on the User–Clinic join alone dropped every doctor and staff member. Patients are
 * deliberately not matched by primary clinic or role assignment: that is every registered
 * patient of the clinic (44k+ in production), far too many for a list without paging.
 */
export function clinicUserListWhere(clinicId: string): { OR: Record<string, unknown>[] } {
  return {
    OR: [...clinicStaffLinks(clinicId), { clinics: { some: { id: clinicId } } }],
  };
}
