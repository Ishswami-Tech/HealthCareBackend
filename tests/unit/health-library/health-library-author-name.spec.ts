/// <reference types="jest" />
import { healthLibraryAuthorName } from '@services/health-library/health-library.mapper';

const author = (firstName: string | null, lastName: string | null, role: string) => ({
  id: 'u1',
  firstName,
  lastName,
  role,
});

describe('healthLibraryAuthorName', () => {
  it('puts "Dr." before a doctor author', () => {
    expect(healthLibraryAuthorName(author('Chandrakumar', 'Deshmukh', 'DOCTOR'))).toBe(
      'Dr. Chandrakumar Deshmukh'
    );
    expect(healthLibraryAuthorName(author('Asha', 'Patil', 'ASSISTANT_DOCTOR'))).toBe(
      'Dr. Asha Patil'
    );
  });

  it('does not add a second "Dr."', () => {
    expect(healthLibraryAuthorName(author('Dr. Chandrakumar', 'Deshmukh', 'DOCTOR'))).toBe(
      'Dr. Chandrakumar Deshmukh'
    );
    expect(healthLibraryAuthorName(author('dr Chandrakumar', 'Deshmukh', 'DOCTOR'))).toBe(
      'dr Chandrakumar Deshmukh'
    );
  });

  it('keeps other staff names plain and handles missing names', () => {
    expect(healthLibraryAuthorName(author('Ishswami', 'Admin', 'CLINIC_ADMIN'))).toBe(
      'Ishswami Admin'
    );
    expect(healthLibraryAuthorName(author(null, null, 'DOCTOR'))).toBeNull();
    expect(healthLibraryAuthorName(null)).toBeNull();
    expect(healthLibraryAuthorName(undefined)).toBeNull();
  });
});
