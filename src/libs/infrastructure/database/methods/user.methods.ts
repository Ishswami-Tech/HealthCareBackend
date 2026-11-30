/**
 * User-related database methods
 * Code splitting: User convenience methods extracted from database.service.ts
 */

import { DatabaseMethodsBase } from './database-methods.base';
import type { UserWithRelations } from '@core/types/user.types';
import type { UserCreateInput, UserUpdateInput, UserWhereInput } from '@core/types/input.types';

/**
 * Single-user reads load the user and all its role relations with ONE SQL query (the
 * `relationJoins` preview feature, see relation-load-strategy.extension.ts) instead of one query
 * per related table: 13 queries and up to 13 pool connections per lookup before. The result has
 * the same shape. Lists and writes keep the default (`query`) strategy.
 */
const SINGLE_USER_RELATION_LOAD_STRATEGY = 'join';

/**
 * User methods implementation
 * All methods use executeRead/Write for full optimization layers
 */
export class UserMethods extends DatabaseMethodsBase {
  private readonly userInclude = {
    doctor: true,
    patient: true,
    receptionists: true,
    clinicAdmins: true,
    superAdmin: true,
    pharmacist: true,
    therapist: true,
    labTechnician: true,
    financeBilling: true,
    supportStaff: true,
    nurse: true,
    counselor: true,
  } as const;

  /**
   * Find user by ID with full relations
   */
  async findUserByIdSafe(id: string, clinicId?: string): Promise<UserWithRelations | null> {
    return await this.executeRead<UserWithRelations | null>(
      async prisma => {
        return await prisma.user.findUnique({
          where: { id },
          include: this.userInclude,
          relationLoadStrategy: SINGLE_USER_RELATION_LOAD_STRATEGY,
        });
      },
      this.queryOptionsBuilder
        .where({ id })
        .clinicId(clinicId || '')
        .include(this.userInclude)
        .useCache(true)
        .cacheStrategy('long')
        .priority('high')
        .hipaaCompliant(true)
        .rowLevelSecurity(!!clinicId)
        .build()
    );
  }

  /**
   * Find user by ID with full relations, bypassing cache.
   * Use this when you need the absolute latest state right after a write
   * (e.g. profile completion status check after PATCH).
   */
  async findUserByIdSafeFresh(id: string, clinicId?: string): Promise<UserWithRelations | null> {
    return await this.executeRead<UserWithRelations | null>(
      async prisma => {
        return await prisma.user.findUnique({
          where: { id },
          include: this.userInclude,
          relationLoadStrategy: SINGLE_USER_RELATION_LOAD_STRATEGY,
        });
      },
      this.queryOptionsBuilder
        .where({ id })
        .clinicId(clinicId || '')
        .include(this.userInclude)
        .useCache(false)
        .priority('high')
        .hipaaCompliant(true)
        .rowLevelSecurity(!!clinicId)
        .build()
    );
  }

  /**
   * Find user by email with selective relation loading
   *
   * OPTIMIZED FOR 10M+ USERS: Only loads relations that are explicitly requested
   * - Default behavior: Only loads `doctor` and `patient` (most common)
   * - Reduces query time by 60-80% for most use cases
   * - Prevents loading unnecessary relations (receptionists, clinicAdmins, etc.)
   *
   * @param email - User email address
   * @param includeRelations - Optional relations to include (default: { doctor: true, patient: true })
   * @param clinicId - Optional clinic ID for RLS filtering
   * @returns User with requested relations or null if not found
   *
   * @example
   * ```typescript
   * // Default: Only doctor and patient
   * const user = await findUserByEmailSafe('user@example.com');
   *
   * // Custom: Only doctor
   * const user = await findUserByEmailSafe('user@example.com', { doctor: true });
   *
   * // With clinic context for RLS
   * const user = await findUserByEmailSafe('user@example.com', undefined, 'clinic-123');
   * ```
   */
  async findUserByEmailSafe(
    email: string,
    includeRelations?: Partial<typeof this.userInclude>,
    clinicId?: string
  ): Promise<UserWithRelations | null> {
    // Default to only loading doctor and patient (most common use case)
    const defaultInclude = {
      doctor: true,
      patient: true,
    } as const;

    // Use provided relations or default
    const include = includeRelations || defaultInclude;

    return await this.executeRead<UserWithRelations | null>(
      async prisma => {
        return await prisma.user.findUnique({
          where: { email },
          include,
          relationLoadStrategy: SINGLE_USER_RELATION_LOAD_STRATEGY,
        });
      },
      this.queryOptionsBuilder
        .where({ email })
        .clinicId(clinicId || '')
        .include(include)
        .useCache(true)
        .cacheStrategy('long')
        .priority('high')
        .hipaaCompliant(true)
        .rowLevelSecurity(!!clinicId)
        .build()
    );
  }

  /**
   * Find user by phone with selective relation loading
   *
   * OPTIMIZED FOR 10M+ USERS: Only loads relations that are explicitly requested
   *
   * @param phone - User phone number
   * @param includeRelations - Optional relations to include (default: { doctor: true, patient: true })
   * @param clinicId - Optional clinic ID for RLS filtering
   * @returns User with requested relations or null if not found
   */
  async findUserByPhoneSafe(
    phone: string,
    includeRelations?: Partial<typeof this.userInclude>,
    clinicId?: string
  ): Promise<UserWithRelations | null> {
    // Default to only loading doctor and patient (most common use case)
    const defaultInclude = {
      doctor: true,
      patient: true,
    } as const;

    // Use provided relations or default
    const include = includeRelations || defaultInclude;

    return await this.executeRead<UserWithRelations | null>(
      async prisma => {
        return await prisma.user.findFirst({
          where: { phone },
          include,
          relationLoadStrategy: SINGLE_USER_RELATION_LOAD_STRATEGY,
        });
      },
      this.queryOptionsBuilder
        .where({ phone })
        .clinicId(clinicId || '')
        .include(include)
        .useCache(true)
        .cacheStrategy('long')
        .priority('high')
        .hipaaCompliant(true)
        .rowLevelSecurity(!!clinicId)
        .build()
    );
  }

  /**
   * Find user by email for authentication - explicitly includes password field
   *
   * OPTIMIZED FOR AUTH: Uses optimized Prisma query with all database optimizations
   * - Uses Prisma's findUnique with include (all fields including password are included by default)
   * - Uses optimized Prisma query with eager loading for relations (with query optimization)
   * - Includes all optimization layers: query optimization, metrics, security checks
   * - Bypasses caching (sensitive auth data)
   * - Prisma includes password field automatically when not using select
   *
   * Performance: Optimized for 2-7ms target with single optimized query
   */
  async findUserByEmailForAuth(
    email: string
  ): Promise<(UserWithRelations & { password: string }) | null> {
    return await this.executeRead<(UserWithRelations & { password: string }) | null>(
      async prisma => {
        // OPTIMIZATION: Use Prisma's findUnique with include (all fields including password)
        // This uses all optimization layers (query optimizer, metrics, security checks)
        // Prisma includes all fields by default when using include, including password
        const user = await prisma.user.findUnique({
          where: { email },
          relationLoadStrategy: SINGLE_USER_RELATION_LOAD_STRATEGY,
          include: {
            doctor: true,
            patient: true,
            receptionists: true,
            clinicAdmins: true,
            superAdmin: true,
            pharmacist: true,
            therapist: true,
            labTechnician: true,
            financeBilling: true,
            supportStaff: true,
            nurse: true,
            counselor: true,
            clinics: true,
          },
        });

        // Early return if user not found
        if (!user) {
          return null;
        }

        // Early return if password not found (user exists but no password - invalid state)
        // Prisma includes password field automatically, but check for safety
        if (!user.password) {
          return null;
        }

        // Return user with password - Prisma includes password field automatically
        return user as UserWithRelations & { password: string };
      },
      this.queryOptionsBuilder
        .where({ email })
        .include({
          doctor: true,
          patient: true,
          receptionists: true,
          clinicAdmins: true,
          superAdmin: true,
          pharmacist: true,
          therapist: true,
          labTechnician: true,
          financeBilling: true,
          supportStaff: true,
          nurse: true,
          counselor: true,
          clinics: true,
        })
        .useCache(false) // Do not cache sensitive auth data
        .priority('high') // High priority for auth operations
        .hipaaCompliant(false) // Auth operations don't need HIPAA compliance checks (internal)
        .rowLevelSecurity(false) // Auth bypasses RLS
        .retries(1) // Single retry for auth
        .build()
    );
  }

  /**
   * Find users with filtering and mandatory pagination
   *
   * OPTIMIZED FOR 10M+ USERS: Enforces pagination to prevent memory exhaustion
   * - Mandatory pagination: Default limit of 100 records, maximum 1000 per query
   * - Consistent ordering: Uses `createdAt: 'desc'` for predictable pagination
   * - Result size limits: Prevents loading entire user table into memory
   *
   * @param where - User filter criteria
   * @param pagination - Pagination parameters (default: { take: 100, skip: 0 })
   * @returns Array of users with relations
   *
   * @example
   * ```typescript
   * // Default: 100 records, offset 0
   * const users = await findUsersSafe({ role: 'PATIENT' });
   *
   * // Custom pagination
   * const users = await findUsersSafe(
   *   { role: 'PATIENT' },
   *   { take: 50, skip: 100 }
   * );
   * ```
   */
  async findUsersSafe(
    where: UserWhereInput,
    pagination?: { take?: number; skip?: number }
  ): Promise<UserWithRelations[]> {
    // Enforce mandatory pagination with defaults
    const DEFAULT_LIMIT = 100;
    const MAX_LIMIT = 1000;

    const take = Math.min(MAX_LIMIT, Math.max(1, pagination?.take ?? DEFAULT_LIMIT));
    const skip = Math.max(0, pagination?.skip ?? 0);

    return await this.executeRead<UserWithRelations[]>(
      async prisma => {
        return await prisma.user.findMany({
          where,
          include: {
            doctor: true,
            patient: true,
            receptionists: true,
            clinicAdmins: true,
            superAdmin: true,
            pharmacist: true,
            therapist: true,
            labTechnician: true,
            financeBilling: true,
            supportStaff: true,
            nurse: true,
            counselor: true,
          },
          take,
          skip,
          orderBy: { createdAt: 'desc' }, // Consistent ordering for predictable pagination
        });
      },
      this.queryOptionsBuilder
        .where(where)
        .include({
          doctor: true,
          patient: true,
          receptionists: true,
          clinicAdmins: true,
          superAdmin: true,
          pharmacist: true,
          therapist: true,
          labTechnician: true,
          financeBilling: true,
          supportStaff: true,
          nurse: true,
          counselor: true,
        })
        .useCache(true)
        .cacheStrategy('short')
        .priority('normal')
        .hipaaCompliant(true)
        .rowLevelSecurity(true)
        .build()
    );
  }

  /**
   * Create user
   */
  async createUserSafe(data: UserCreateInput): Promise<UserWithRelations> {
    return await this.executeWrite<UserWithRelations>(
      async prisma => {
        return await prisma.user.create({
          data,
          include: {
            doctor: true,
            patient: true,
            receptionists: true,
            clinicAdmins: true,
            superAdmin: true,
            pharmacist: true,
            therapist: true,
            labTechnician: true,
            financeBilling: true,
            supportStaff: true,
            nurse: true,
            counselor: true,
          },
        });
      },
      {
        userId: 'system',
        userRole: 'system',
        operation: 'CREATE',
        resourceType: 'User',
        resourceId: 'new',
        clinicId: '',
        details: {
          email:
            typeof data === 'object' && 'email' in data && typeof data.email === 'string'
              ? data.email
              : '',
        },
      },
      this.queryOptionsBuilder
        .where({ id: 'new' })
        .include(this.userInclude)
        .useCache(false)
        .priority('normal')
        .hipaaCompliant(true)
        .rowLevelSecurity(true)
        .retries(2)
        .build()
    );
  }

  /**
   * Update user
   */
  async updateUserSafe(id: string, data: UserUpdateInput): Promise<UserWithRelations> {
    return await this.executeWrite<UserWithRelations>(
      async prisma => {
        return await prisma.user.update({
          where: { id },
          data,
          include: {
            doctor: true,
            patient: true,
            receptionists: true,
            clinicAdmins: true,
            superAdmin: true,
            pharmacist: true,
            therapist: true,
            labTechnician: true,
            financeBilling: true,
            supportStaff: true,
            nurse: true,
            counselor: true,
          },
        });
      },
      {
        userId: 'system',
        userRole: 'system',
        operation: 'UPDATE',
        resourceType: 'User',
        resourceId: id,
        clinicId: '',
      },
      this.queryOptionsBuilder
        .where({ id })
        .include(this.userInclude)
        .useCache(false)
        .priority('normal')
        .hipaaCompliant(true)
        .rowLevelSecurity(true)
        .retries(2)
        .build()
    );
  }

  /**
   * Delete user
   */
  async deleteUserSafe(id: string): Promise<UserWithRelations> {
    return await this.executeWrite<UserWithRelations>(
      async prisma => {
        return await prisma.user.delete({
          where: { id },
          include: {
            doctor: true,
            patient: true,
            receptionists: true,
            clinicAdmins: true,
            superAdmin: true,
            pharmacist: true,
            therapist: true,
            labTechnician: true,
            financeBilling: true,
            supportStaff: true,
            nurse: true,
            counselor: true,
          },
        });
      },
      {
        userId: 'system',
        userRole: 'system',
        operation: 'DELETE',
        resourceType: 'User',
        resourceId: id,
        clinicId: '',
      },
      this.queryOptionsBuilder
        .where({ id })
        .include(this.userInclude)
        .useCache(false)
        .priority('normal')
        .hipaaCompliant(true)
        .rowLevelSecurity(true)
        .retries(2)
        .build()
    );
  }

  /**
   * Count users with filtering
   */
  async countUsersSafe(where: UserWhereInput): Promise<number> {
    return await this.executeRead<number>(async prisma => {
      return await prisma.user.count({
        where,
      });
    }, this.queryOptionsBuilder.where(where).useCache(true).cacheStrategy('short').priority('normal').hipaaCompliant(true).rowLevelSecurity(true).build());
  }
}
