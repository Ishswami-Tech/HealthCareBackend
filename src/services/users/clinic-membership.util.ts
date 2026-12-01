/**
 * Prisma `where` matching every user who belongs to a clinic, however they are linked:
 * patients through the User–Clinic join, doctors through DoctorClinic, staff through their
 * role profile or primary clinic, and anyone with an active role assignment there.
 *
 * Filtering on `clinics` alone (the patient join) dropped every doctor and staff member, so a
 * clinic-scoped user list showed patients only.
 */
export function clinicMembershipWhere(clinicId: string): { OR: Record<string, unknown>[] } {
  return {
    OR: [
      // Users associated via their primary clinic assignment
      { primaryClinicId: clinicId },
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
      // Many-to-many clinic relation (patients)
      { clinics: { some: { id: clinicId } } },
      // RBAC UserRole assignments
      { userRoles: { some: { clinicId, isActive: true } } },
    ],
  };
}
