import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  UseGuards,
  Request,
  Put,
  ForbiddenException,
  BadRequestException,
  Res,
  Query,
  HttpStatus,
} from '@nestjs/common';
import { HealthcareError, ErrorCode } from '@core/errors';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
  ApiBody,
  ApiSecurity,
} from '@nestjs/swagger';
import { UsersService } from '@services/users/users.service';
import { AuthService } from '@services/auth/auth.service';
import type { FastifyReply } from 'fastify';
import type { JwtGuardUser } from '@core/types/guard.types';
import { LocationManagementService } from '../services/location-management.service';
import {
  UserResponseDto,
  UpdateUserRoleDto,
  CreateUserDto,
  UpdateUserProfileDto,
} from '@dtos/user.dto';
import { JwtAuthGuard } from '@core/guards/jwt-auth.guard';
import { Roles } from '@core/decorators/roles.decorator';
import { RolesGuard } from '@core/guards/roles.guard';
import { ClinicGuard } from '@core/guards/clinic.guard';
import { ClinicId, OptionalClinicId } from '@core/decorators/clinic.decorator';
import { ClinicAuthenticatedRequest } from '@core/types/clinic.types';
import { Role } from '@core/types/enums.types';
import {
  resolveUserSearchScope,
  USER_SEARCH_ALLOWED_ROLES,
  UserSearchScopeError,
  type UserSearchScope,
} from '@services/users/user-search-scope.util';
import { RbacGuard } from '@core/rbac/rbac.guard';
import { RequireResourcePermission } from '@core/rbac/rbac.decorators';
import { RbacService } from '@core/rbac/rbac.service';
import { RateLimitAPI } from '@security/rate-limit/rate-limit.decorator';
import { PatientCache, InvalidatePatientCache } from '@core/decorators';
import { DatabaseService } from '@infrastructure/database';
import { SessionManagementService } from '@core/session/session-management.service';
import { revokeOwnSession } from '@services/auth/core/session-view.util';

@ApiTags('Users')
@Controller('user')
@ApiBearerAuth()
@ApiSecurity('session-id')
@UseGuards(JwtAuthGuard, RolesGuard, ClinicGuard, RbacGuard)
export class UsersController {
  constructor(
    private readonly usersService: UsersService,
    private readonly authService: AuthService,
    private readonly rbacService: RbacService,
    private readonly locationManagementService: LocationManagementService,
    private readonly databaseService: DatabaseService,
    private readonly sessionService: SessionManagementService
  ) {}

  @Post()
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.RECEPTIONIST, Role.DOCTOR)
  @RequireResourcePermission('users', 'create')
  @ApiOperation({
    summary: 'Create user',
    description:
      'Create a new user. Accessible by Super Admin, Clinic Admin, and Receptionist with create permission. Doctors may also use this to register a new patient (patient role only).',
  })
  @ApiBody({ type: CreateUserDto })
  @ApiResponse({
    status: 201,
    description: 'User created successfully',
    type: UserResponseDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Bad request - Validation failed',
  })
  @ApiResponse({
    status: 403,
    description: 'Forbidden - Insufficient permissions',
  })
  async create(
    @Body() createUserDto: CreateUserDto,
    @Request() req: ClinicAuthenticatedRequest,
    @ClinicId() clinicId: string
  ): Promise<UserResponseDto> {
    const userId = req.user?.sub || req.user?.id;
    if (!userId) {
      throw new ForbiddenException('User ID not found in token');
    }
    return this.usersService.createUser(
      createUserDto,
      userId,
      clinicId,
      req.user?.role as Role | undefined
    );
  }

  @Get('all')
  @RateLimitAPI()
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.RECEPTIONIST)
  @RequireResourcePermission('users', 'read')
  @PatientCache({
    keyTemplate: 'users:all:members:{role}:{clinicId}',
    ttl: 1800, // 30 minutes
    tags: ['users', 'user_lists'],
    priority: 'normal',
    enableSWR: true,
    containsPHI: true,
    compress: true,
  })
  @ApiOperation({
    summary: 'Get all users',
    description: 'Retrieve a list of all users. Only accessible by Super Admin and Clinic Admin.',
  })
  @ApiResponse({
    status: 200,
    description: 'List of users retrieved successfully',
    type: [UserResponseDto],
  })
  @ApiResponse({
    status: 403,
    description: 'Forbidden - Insufficient permissions',
  })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized - Invalid token or missing session ID',
  })
  async findAll(@OptionalClinicId() clinicId?: string): Promise<UserResponseDto[]> {
    return this.usersService.findAll(undefined, clinicId);
  }

  @Get('search')
  @Roles(...USER_SEARCH_ALLOWED_ROLES)
  // patients:read: every role that held users:read also holds it, and it is what a patient
  // lookup needs; staff results are narrowed to PATIENT rows of their clinic below.
  @RequireResourcePermission('patients', 'read')
  @ApiOperation({
    summary: 'Search users',
    description:
      'Search users by name, email, or phone. `roles` filters by role (comma-separated or repeated). ' +
      'Clinic staff (reception, doctors, pharmacy, nursing, billing) are scoped to their own clinic ' +
      'and get PATIENT results unless they pass `roles` explicitly; admins keep the full search.',
  })
  @ApiResponse({ status: 200, description: 'Return search results.' })
  async search(
    @Request() req: ClinicAuthenticatedRequest,
    @Query('q') query: string,
    @Query('roles') roles?: string | string[],
    @Query('limit') limit?: number,
    @Query('offset') offset?: number,
    @OptionalClinicId() clinicId?: string
  ) {
    let scope: UserSearchScope;
    try {
      scope = resolveUserSearchScope({ callerRole: req.user?.role, clinicId, roles });
    } catch (error) {
      if (error instanceof UserSearchScopeError) {
        throw error.kind === 'FORBIDDEN'
          ? new ForbiddenException(error.message)
          : new BadRequestException(error.message);
      }
      throw error;
    }
    return this.usersService.search(query, scope.clinicId, scope.roles, limit, offset);
  }

  @Get('stats')
  @RequireResourcePermission('users', 'read')
  @ApiOperation({
    summary: 'Get user statistics',
    description: 'Get user counts by role and status.',
  })
  @ApiResponse({ status: 200, description: 'Return user statistics.' })
  async getStats(
    @Request() req: ClinicAuthenticatedRequest,
    @OptionalClinicId() clinicId?: string
  ) {
    // A Super Admin sees the whole system: the clinic header (or the clinic in their token)
    // only selects a working context and must not narrow these totals.
    if (req.user?.role === Role.SUPER_ADMIN) return this.usersService.getStats(undefined);
    // Everyone else gets their clinic's numbers - never the whole platform's.
    if (!clinicId) {
      throw new HealthcareError(
        ErrorCode.VALIDATION_REQUIRED_FIELD,
        'Clinic context is required',
        HttpStatus.BAD_REQUEST,
        { field: 'clinicId' },
        'UsersController.getStats'
      );
    }
    return this.usersService.getStats(clinicId);
  }

  @Get('profile')
  @RequireResourcePermission('profile', 'read', { requireOwnership: true })
  @PatientCache({
    keyTemplate: 'user:{userId}:profile',
    // 30s meant every poll faster than that landed on a fully-expired key -
    // observed at 6-7s response times in production regardless of load,
    // the same class of bug fixed for dashboard-summary. Freshness after a
    // profile write doesn't depend on this TTL: AuthController's profile
    // update path already explicitly invalidates 'user:{userId}:*' /
    // 'user_profiles' (see auth.controller.ts), so widening this is safe.
    ttl: 300,
    tags: ['user_profiles', 'users'],
    priority: 'high',
    enableSWR: false,
    containsPHI: true,
    compress: true,
  })
  @ApiOperation({
    summary: 'Get user profile',
    description:
      'Retrieve the profile of the currently authenticated user. Cached for performance.',
    operationId: 'getUserProfile',
  })
  @ApiResponse({
    status: 200,
    description: 'User profile retrieved successfully',
    type: UserResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized - Invalid or missing token',
  })
  @ApiResponse({
    status: 403,
    description: 'Forbidden - User ID not found in token',
  })
  async getProfile(@Request() req: ClinicAuthenticatedRequest): Promise<UserResponseDto> {
    const userId = req.user?.sub || req.user?.id;
    if (!userId) {
      throw new ForbiddenException('User ID not found in token');
    }
    return this.usersService.findOne(userId);
  }

  @Post('me/deactivate')
  @RateLimitAPI({ points: 5, duration: 3600 })
  @ApiOperation({
    summary: 'Delete (deactivate) my account',
    description:
      'Self-service account deletion for the authenticated user (any role except SUPER_ADMIN). ' +
      'Soft delete: sets isActive=false and deletedAt=now, revokes all sessions. Clinical records ' +
      'are retained as required by law. The account can no longer sign in.',
    operationId: 'deactivateMyAccount',
  })
  @ApiResponse({ status: 201, description: 'Account deactivated' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  async deactivateMyAccount(
    @Request() req: ClinicAuthenticatedRequest
  ): Promise<{ success: boolean; message: string; deactivatedAt: string }> {
    const userId = req.user?.sub || req.user?.id;
    if (!userId) {
      throw new ForbiddenException('User ID not found in token');
    }

    const { deactivatedAt } = await this.usersService.deactivateOwnAccount(
      userId,
      req.clinicContext?.clinicId
    );

    // Revoke every session so refresh tokens / other devices stop working immediately.
    try {
      await this.authService.revokeAllSessionsForUser(userId);
    } catch {
      // Best effort: JwtAuthGuard also rejects inactive users on every request.
    }

    return {
      success: true,
      message: 'Your account has been deactivated.',
      deactivatedAt,
    };
  }

  @Get(':id')
  @RequireResourcePermission('users', 'read')
  @PatientCache({
    keyTemplate: 'users:one:{id}:{clinicId}',
    ttl: 3600, // 1 hour
    tags: ['users', 'user_details'],
    priority: 'high',
    enableSWR: true,
    containsPHI: true,
    compress: true,
  })
  @ApiOperation({
    summary: 'Get user by ID',
    description: 'Retrieve a specific user by their unique identifier',
  })
  @ApiResponse({
    status: 200,
    description: 'User found and retrieved successfully',
    type: UserResponseDto,
  })
  @ApiResponse({ status: 404, description: 'User not found' })
  async findOne(
    @Param('id') id: string,
    @OptionalClinicId() clinicId?: string
  ): Promise<UserResponseDto> {
    return this.usersService.findOne(id, clinicId);
  }

  @Get(':id/activity')
  @RequireResourcePermission('users', 'read')
  @ApiOperation({
    summary: 'Get user activity',
    description: 'Get recent activity logs for a user.',
  })
  @ApiResponse({ status: 200, description: 'Return user activity logs.' })
  async getUserActivity(@Param('id') id: string, @OptionalClinicId() clinicId?: string) {
    return this.usersService.getUserActivity(id, 20, clinicId);
  }

  @Patch(':id')
  @UseGuards(RbacGuard)
  @RequireResourcePermission('users', 'update', { requireOwnership: true })
  @InvalidatePatientCache({
    patterns: ['users:one:{id}', 'users:all:*', 'user:{id}:*'],
    tags: ['users', 'user_details', 'user_lists'],
  })
  @ApiOperation({
    summary: 'Update user',
    description:
      'Update user information. Super Admin can update any user. All authenticated users can update their own information.',
  })
  @ApiResponse({
    status: 200,
    description: 'User updated successfully',
    type: UserResponseDto,
  })
  async update(
    @Param('id') id: string,
    @Body() updateUserDto: UpdateUserProfileDto,
    @Request() req: ClinicAuthenticatedRequest,
    @Res({ passthrough: true }) reply: FastifyReply
  ): Promise<UserResponseDto> {
    if (!id || id === 'undefined') {
      throw new BadRequestException('User ID is required in the URL');
    }

    const { user } = req;
    const currentUserId = user.sub || user.id;

    if (!currentUserId) {
      throw new ForbiddenException('User ID not found in token');
    }

    // RBAC: Super Admin can update any user, others can only update themselves
    const hasPermission = user.role === Role.SUPER_ADMIN || currentUserId === id;
    if (!hasPermission) {
      throw new ForbiddenException('You do not have permission to update this user.');
    }

    // Use validate and update rather than purely update so the DB profile status flag updates
    const updatedUser = await this.usersService.updateUserProfileWithValidation(
      id,
      updateUserDto as unknown as Record<string, unknown>,
      currentUserId,
      req.clinicContext?.clinicId
    );

    // Check DB flag for profile completion since UserResponseDto doesn't include it
    // Use direct DB read to bypass any caching and get the latest state
    const profileStatus = await this.authService.checkProfileCompletionStatus(
      id,
      updatedUser.role as Role
    );

    // Also fetch the latest user data from DB to ensure response reflects current state
    // (use cache-bypassing read so we get the absolute latest value)
    const latestUser = await this.databaseService.findUserByIdSafeFresh(id);
    const finalProfileComplete = profileStatus.isComplete;

    // If profile is complete, refresh the session tokens to reflect new user data
    if (finalProfileComplete) {
      // Use the fresh user data we already fetched (or fetch it fresh) to
      // ensure the new JWT contains the updated profile fields (firstName/lastName/phone).
      // getUserProfile() is cached for 30min and would return stale data.
      const fullProfile = latestUser
        ? {
            id: latestUser.id,
            email: latestUser.email,
            name: `${latestUser.firstName ?? ''} ${latestUser.lastName ?? ''}`.trim(),
            role: latestUser.role as Role,
            ...(latestUser.primaryClinicId && { clinicId: latestUser.primaryClinicId }),
          }
        : await this.authService.getUserProfile(id);
      const sessionId = (req.user as JwtGuardUser)?.sessionId || 'unknown';
      const tokens = await this.authService.generateTokens(
        fullProfile,
        sessionId,
        req.headers['x-device-fingerprint'] as string,
        req.headers['user-agent'],
        req.ip
      );
      this.authService.setAuthCookies(reply, tokens);
    }

    return {
      ...updatedUser,
      profileComplete: finalProfileComplete,
      isProfileComplete: finalProfileComplete,
      requiresProfileCompletion: !finalProfileComplete,
    };
  }

  /**
   * Revoke one of the caller's OWN sessions (settings > active sessions). No @Roles: every
   * authenticated role has sessions. Ownership is enforced in revokeOwnSession (another user's
   * session id -> 404). Two path segments, so it never collides with `DELETE :id` below.
   */
  @Delete('sessions/:id')
  @ApiOperation({
    summary: 'Revoke one of my sessions',
    description:
      'Invalidates a session that belongs to the authenticated user. Another user’s session (or an unknown id) is reported as not found.',
  })
  @ApiResponse({ status: 200, description: 'Session revoked' })
  @ApiResponse({ status: 404, description: 'Session not found (or not yours)' })
  async revokeMySession(
    @Param('id') sessionId: string,
    @Request() req: ClinicAuthenticatedRequest
  ): Promise<{ success: boolean; sessionId: string; revoked: boolean; wasCurrent: boolean }> {
    const userId = req.user?.sub ?? req.user?.id;
    if (!userId) {
      throw new ForbiddenException('User ID not found in token');
    }
    const result = await revokeOwnSession(this.sessionService, userId, sessionId);
    return { success: true, ...result, wasCurrent: req.user?.['sessionId'] === sessionId };
  }

  @Delete(':id')
  @Roles(Role.SUPER_ADMIN)
  @RequireResourcePermission('users', 'delete')
  @ApiOperation({
    summary: 'Delete user',
    description: 'Permanently delete a user. Only accessible by Super Admin.',
  })
  @ApiResponse({ status: 200, description: 'User deleted successfully' })
  @ApiResponse({
    status: 403,
    description: 'Forbidden - Insufficient permissions',
  })
  async remove(@Param('id') id: string): Promise<void> {
    return this.usersService.remove(id);
  }

  @Get('role/patient')
  @RequireResourcePermission('patients', 'read')
  @PatientCache({
    keyTemplate: 'users:role:patient:{clinicId}',
    ttl: 1800, // 30 minutes
    tags: ['users', 'user_lists', 'patients'],
    priority: 'normal',
    enableSWR: true,
    containsPHI: true,
    compress: true,
  })
  @ApiOperation({
    summary: 'Get all patients',
    description:
      'Retrieve a list of all users with the patient role, scoped to the current clinic.',
  })
  @ApiResponse({
    status: 200,
    description: 'List of patients retrieved successfully',
    type: [UserResponseDto],
  })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized - Invalid or missing token',
  })
  async getPatients(@OptionalClinicId() clinicId?: string): Promise<UserResponseDto[]> {
    return this.usersService.getPatients(clinicId);
  }

  @Get('role/doctors')
  @RequireResourcePermission('users', 'read')
  @PatientCache({
    keyTemplate: 'users:role:doctors:{clinicId}:{locationId}',
    ttl: 1800, // 30 minutes
    tags: ['users', 'user_lists', 'doctors'],
    priority: 'normal',
    enableSWR: true,
    containsPHI: true,
    compress: true,
  })
  @ApiOperation({
    summary: 'Get all doctors',
    description:
      'Retrieves a list of all users with the Doctor role, scoped to the current clinic.',
  })
  @ApiResponse({
    status: 200,
    description: 'List of doctors retrieved successfully',
    type: [UserResponseDto],
  })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized - Invalid or missing token',
  })
  async getDoctors(
    @OptionalClinicId() clinicId?: string,
    @Query('locationId') locationId?: string
  ): Promise<UserResponseDto[]> {
    return this.usersService.getDoctors(clinicId, locationId);
  }

  @Get('role/receptionists')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN)
  @RequireResourcePermission('users', 'read')
  @PatientCache({
    keyTemplate: 'users:role:receptionists:{clinicId}',
    ttl: 1800, // 30 minutes
    tags: ['users', 'user_lists', 'receptionists'],
    priority: 'normal',
    enableSWR: true,
    containsPHI: true,
    compress: true,
  })
  @ApiOperation({
    summary: 'Get all receptionists',
    description:
      'Retrieves a list of all users with the Receptionist role, scoped to the current clinic.',
  })
  @ApiResponse({
    status: 200,
    description: 'List of receptionists retrieved successfully',
    type: [UserResponseDto],
  })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized - Invalid or missing token',
  })
  @ApiResponse({
    status: 403,
    description: 'Forbidden - Insufficient permissions',
  })
  async getReceptionists(@OptionalClinicId() clinicId?: string): Promise<UserResponseDto[]> {
    return this.usersService.getReceptionists(clinicId);
  }

  @Get('role/clinic-admins')
  @Roles(Role.SUPER_ADMIN)
  @RequireResourcePermission('users', 'read')
  @PatientCache({
    keyTemplate: 'users:role:clinic-admins:{clinicId}',
    ttl: 1800, // 30 minutes
    tags: ['users', 'user_lists', 'clinic_admins'],
    priority: 'normal',
    enableSWR: true,
    containsPHI: true,
    compress: true,
  })
  @ApiOperation({
    summary: 'Get all clinic admins',
    description:
      'Retrieves a list of all users with the Clinic Admin role. Only accessible by Super Admin.',
  })
  @ApiResponse({
    status: 200,
    description: 'List of clinic admins retrieved successfully',
    type: [UserResponseDto],
  })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized - Invalid or missing token',
  })
  @ApiResponse({
    status: 403,
    description: 'Forbidden - Insufficient permissions',
  })
  async getClinicAdmins(@OptionalClinicId() clinicId?: string): Promise<UserResponseDto[]> {
    return this.usersService.getClinicAdmins(clinicId);
  }

  @Put(':id/role')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN)
  @RequireResourcePermission('users', 'update')
  @ApiOperation({
    summary: 'Update user role',
    description:
      "Update a user's role. Super Admin can assign any role. Clinic Admin can assign roles to staff within their clinic only (DOCTOR, ASSISTANT_DOCTOR, RECEPTIONIST, PHARMACIST, NURSE).",
  })
  @ApiBody({ type: UpdateUserRoleDto })
  @ApiResponse({
    status: 200,
    description: 'User role updated successfully',
    type: UserResponseDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Bad request - Missing required fields for the specified role',
  })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized - Invalid or missing token',
  })
  @ApiResponse({
    status: 403,
    description: 'Forbidden - Insufficient permissions',
  })
  @ApiResponse({ status: 404, description: 'User not found' })
  async updateUserRole(
    @Param('id') id: string,
    @Body() updateUserRoleDto: UpdateUserRoleDto,
    @Request() req: ClinicAuthenticatedRequest,
    @OptionalClinicId() clinicId?: string
  ): Promise<UserResponseDto> {
    const currentUserId = req.user?.sub || req.user?.id;
    if (!currentUserId) {
      throw new ForbiddenException('User ID not found in token');
    }

    const targetClinicId = updateUserRoleDto.clinicId || clinicId;

    // We pass an empty Partial for CreateUserDto fields during role-only updates
    // The service handles creating the role-specific records (Doctor, etc.)
    return this.usersService.updateUserRole(
      id,
      updateUserRoleDto.role,
      {
        email: '', // Not used for role update
        password: '', // Not used for role update
        firstName: '', // Not used for role update
        lastName: '', // Not used for role update
        phone: '', // Not used for role update
        role: updateUserRoleDto.role,
        clinicId: targetClinicId,
      } as CreateUserDto,
      currentUserId,
      targetClinicId
    );
  }

  @Post(':id/change-location')
  @RateLimitAPI()
  @Roles(Role.CLINIC_ADMIN, Role.SUPER_ADMIN)
  @RequireResourcePermission('users', 'change-location')
  @ApiOperation({
    summary: 'Change user location',
    description:
      'Change the location assignment for a staff user. Only accessible by Clinic Admin and Super Admin.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        locationId: {
          type: 'string',
          format: 'uuid',
          description: 'New location ID',
        },
      },
      required: ['locationId'],
    },
  })
  @ApiResponse({
    status: 200,
    description: 'Location changed successfully',
    schema: {
      type: 'object',
      properties: {
        success: { type: 'boolean' },
        message: { type: 'string' },
      },
    },
  })
  @ApiResponse({
    status: 403,
    description: 'Forbidden - Only clinic admin or super admin can change locations',
  })
  @ApiResponse({ status: 404, description: 'User or location not found' })
  async changeUserLocation(
    @Param('id') userId: string,
    @Body() body: { locationId: string },
    @ClinicId() clinicId: string,
    @Request() request: ClinicAuthenticatedRequest
  ): Promise<{ success: boolean; message: string }> {
    const currentUserId = request.user?.sub || request.user?.id;
    if (!currentUserId) {
      throw new ForbiddenException('User ID not found in token');
    }

    await this.locationManagementService.changeUserLocation(
      userId,
      body.locationId,
      currentUserId,
      clinicId
    );

    return {
      success: true,
      message: 'User location changed successfully',
    };
  }
}
