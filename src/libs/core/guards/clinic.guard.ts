import {
  Injectable,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { IS_PUBLIC_KEY } from '@core/decorators/public.decorator';
// Use direct imports to avoid TDZ issues with barrel exports
import { DatabaseService } from '@infrastructure/database/database.service';
import { LoggingService } from '@infrastructure/logging/logging.service';
import { LogType, LogLevel } from '@core/types';
import { ClinicIsolationService } from '@infrastructure/database/internal/clinic-isolation.service';
import type { ClinicRequest } from '@core/types/guard.types';

/**
 * Clinic Guard for Healthcare Applications
 *
 * @class ClinicGuard
 * @implements CanActivate
 * @description Guards clinic-specific routes to ensure proper clinic context and access control.
 * Validates clinic access and sets clinic context for downstream use.
 *
 * @example
 * ```typescript
 * // Use with @UseGuards decorator
 * @Controller('appointments')
 * @UseGuards(ClinicGuard)
 * export class AppointmentsController {
 *   @Get()
 *   async getAppointments() {
 *     // Clinic context is automatically available
 *   }
 * }
 * ```
 */
@Injectable()
export class ClinicGuard implements CanActivate {
  /**
   * Creates a new ClinicGuard instance
   *
   * @param reflector - NestJS reflector for metadata access
   * @param prisma - Prisma service for database operations
   * @param loggingService - Logging service for audit trails
   * @param clinicIsolationService - Service for clinic access validation
   */
  constructor(
    @Inject(forwardRef(() => Reflector))
    private readonly reflector: Reflector,
    @Inject(forwardRef(() => DatabaseService))
    private readonly databaseService: DatabaseService,
    @Inject(forwardRef(() => LoggingService))
    private readonly loggingService: LoggingService,
    @Inject(forwardRef(() => ClinicIsolationService))
    private readonly clinicIsolationService: ClinicIsolationService
  ) {}

  /**
   * Determines if the current request can proceed with clinic access
   *
   * @param context - The execution context containing request information
   * @returns Promise<boolean> - True if access is allowed, false otherwise
   * @throws ForbiddenException - When clinic access is denied
   * @description Validates clinic access for clinic-specific routes and sets clinic context
   */
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<ClinicRequest>();
    const user = request.user; // From JWT (set by AuthGuard if authenticated)

    // Log the request details for debugging
    void this.loggingService.log(
      LogType.AUTH,
      LogLevel.DEBUG,
      `ClinicGuard processing request`,
      'ClinicGuard',
      {
        path: request.url,
        method: request.method,
        userId: user?.id,
        userRole: user?.role,
        hasUser: !!user,
      }
    );

    // Skip clinic validation for specific public modules
    // These modules don't require clinic context
    // NOTE: /appointments/doctor (availability) is intentionally NOT in this list —
    // although it is @Public(), it still needs req.clinicContext populated so the
    // controller can look up availability for the correct clinic.
    const publicModules = [
      '/health',
      '/dashboard',
      '/logger',
      '/queue',
      '/socket-test',
      '/docs',
      '/docs-json',
      '/docs-yaml',
    ];
    const isPublicModule = publicModules.some(module => request.url.startsWith(module));

    if (isPublicModule) {
      void this.loggingService.log(
        LogType.AUTH,
        LogLevel.DEBUG,
        `Public module, skipping clinic validation`,
        'ClinicGuard',
        { path: request.url }
      );
      return true;
    }

    // Check if this is a public endpoint
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    // Extract clinic ID from header
    const headerClinicId = this.extractClinicId(request);

    // BYPASS for SUPER_ADMIN when no clinic header is provided (allows global context access)
    if (!headerClinicId && user?.role === 'SUPER_ADMIN') {
      void this.loggingService.log(
        LogType.AUTH,
        LogLevel.DEBUG,
        `SUPER_ADMIN global context, skipping clinic validation`,
        'ClinicGuard',
        { userId: user?.id, path: request.url }
      );
      return true;
    }

    // For public endpoints WITHOUT clinic ID, skip validation entirely
    // This allows other public endpoints to work without clinic context
    if (isPublic && !headerClinicId && !user) {
      void this.loggingService.log(
        LogType.AUTH,
        LogLevel.DEBUG,
        `Public endpoint without clinic ID, skipping validation`,
        'ClinicGuard',
        { path: request.url }
      );
      return true;
    }

    // For all other cases, clinic ID is required
    if (!headerClinicId) {
      void this.loggingService.log(
        LogType.AUTH,
        LogLevel.WARN,
        `Clinic ID is required for this request`,
        'ClinicGuard',
        { path: request.url, method: request.method, isPublic, hasUser: !!user }
      );
      throw new ForbiddenException('Clinic ID is required. Please provide via X-Clinic-ID header.');
    }

    // STRATEGY 1: Public endpoints WITH clinic ID (login, OTP) - validate clinic exists
    if (isPublic || !user) {
      return await this.validatePublicEndpoint(request, headerClinicId);
    }

    // STRATEGY 2: SUPER_ADMIN naming a clinic explicitly (header / query / route param) may act
    // on any existing, active clinic - it is not bound to the clinic in its own JWT.
    const requestedClinicId = this.extractRequestedClinicId(request);
    if (user.role === 'SUPER_ADMIN' && requestedClinicId) {
      return await this.validateSuperAdminClinic(request, user, requestedClinicId);
    }

    // STRATEGY 3: Protected endpoints - validate header matches JWT
    return await this.validateProtectedEndpoint(request, user, headerClinicId);
  }

  /**
   * SUPER_ADMIN targeting a specific clinic: the clinic must exist and be active; the JWT clinic
   * match and the per-user clinic association check do not apply to a platform-wide role.
   */
  private async validateSuperAdminClinic(
    request: ClinicRequest,
    user: { id?: string; sub?: string; role?: string },
    requestedClinicId: string
  ): Promise<boolean> {
    let clinicUUID: string;
    try {
      const { resolveClinicUUID } = await import('@utils/clinic.utils');
      clinicUUID = await resolveClinicUUID(this.databaseService, requestedClinicId);
    } catch (error) {
      void this.loggingService.log(
        LogType.SECURITY,
        LogLevel.WARN,
        `SUPER_ADMIN requested an invalid or inactive clinic: ${requestedClinicId}`,
        'ClinicGuard',
        {
          clinicId: requestedClinicId,
          userId: user.id || user.sub,
          path: request.url,
          error: error instanceof Error ? error.message : String(error),
        }
      );
      throw new ForbiddenException(`Invalid or inactive clinic: ${requestedClinicId}`);
    }

    const contextResult = await this.clinicIsolationService.getClinicContext(clinicUUID);
    const locationId = this.extractLocationId(request);
    const mutableRequest = request as unknown as {
      clinicId?: string;
      locationId?: string;
      clinicContext?: Record<string, unknown>;
      user?: Record<string, unknown>;
      headers: Record<string, string | string[] | undefined>;
    };

    mutableRequest.clinicId = clinicUUID;
    mutableRequest.headers['x-clinic-id'] = clinicUUID;
    mutableRequest.user = { ...user, clinicId: clinicUUID, primaryClinicId: clinicUUID };
    if (locationId) {
      mutableRequest.locationId = locationId;
    }
    mutableRequest.clinicContext = (contextResult.success && contextResult.data
      ? contextResult.data
      : { clinicId: clinicUUID }) as unknown as Record<string, unknown>;

    void this.loggingService.log(
      LogType.AUTH,
      LogLevel.INFO,
      `SUPER_ADMIN clinic context set: ${requestedClinicId}`,
      'ClinicGuard',
      { clinicId: requestedClinicId, clinicUUID, userId: user.id || user.sub, path: request.url }
    );
    return true;
  }

  /**
   * Validate public endpoints (login, OTP)
   * Only checks if clinic exists and is active
   */
  private async validatePublicEndpoint(
    request: ClinicRequest,
    headerClinicId: string
  ): Promise<boolean> {
    try {
      // Resolve clinic ID to UUID and validate it exists
      const { resolveClinicUUID } = await import('@utils/clinic.utils');
      const clinicUUID = await resolveClinicUUID(this.databaseService, headerClinicId);

      // Store in request for use by controllers
      request.clinicId = clinicUUID;
      request.clinicContext = { clinicId: clinicUUID } as unknown as {
        [key: string]: unknown;
        clinicName?: string;
      };

      void this.loggingService.log(
        LogType.AUTH,
        LogLevel.DEBUG,
        `Public endpoint clinic validated: ${headerClinicId}`,
        'ClinicGuard',
        { clinicId: headerClinicId, clinicUUID, path: request.url }
      );

      return true;
    } catch (error) {
      void this.loggingService.log(
        LogType.SECURITY,
        LogLevel.ERROR,
        `Invalid clinic for public endpoint: ${headerClinicId}`,
        'ClinicGuard',
        {
          clinicId: headerClinicId,
          path: request.url,
          error: error instanceof Error ? error.message : String(error),
        }
      );
      throw new ForbiddenException(`Invalid or inactive clinic: ${headerClinicId}`);
    }
  }

  /**
   * Validate protected endpoints
   * Ensures header matches JWT payload (prevents spoofing)
   */
  private async validateProtectedEndpoint(
    request: ClinicRequest,
    user: { id?: string; sub?: string; clinicId?: string; primaryClinicId?: string; role?: string },
    headerClinicId: string
  ): Promise<boolean> {
    const userId = user.id || user.sub;
    const currentUser =
      userId && this.databaseService ? await this.databaseService.findUserByIdSafe(userId) : null;
    const databasePrimaryClinicId =
      currentUser && typeof currentUser === 'object' && 'primaryClinicId' in currentUser
        ? (currentUser as { primaryClinicId?: string | null }).primaryClinicId || undefined
        : undefined;

    // Extract clinic ID from JWT payload
    const jwtClinicId = user.clinicId || user.primaryClinicId || databasePrimaryClinicId;

    if (!jwtClinicId) {
      void this.loggingService.log(
        LogType.SECURITY,
        LogLevel.ERROR,
        'User JWT missing clinic ID',
        'ClinicGuard',
        { userId: user.id || user.sub, path: request.url }
      );
      throw new ForbiddenException('User account missing clinic association. Please re-login.');
    }

    try {
      // Resolve both to UUIDs for comparison
      const { resolveClinicUUID } = await import('@utils/clinic.utils');
      const resolveWithFallback = async (clinicId: string): Promise<string> => {
        try {
          return await resolveClinicUUID(this.databaseService, clinicId);
        } catch (_error) {
          if (
            databasePrimaryClinicId &&
            databasePrimaryClinicId !== clinicId &&
            databasePrimaryClinicId.trim() !== ''
          ) {
            return await resolveClinicUUID(this.databaseService, databasePrimaryClinicId);
          }
          throw _error;
        }
      };

      const headerUUID = await resolveWithFallback(headerClinicId);
      const jwtUUID = await resolveWithFallback(jwtClinicId);

      // Validate they match (prevents clinic ID spoofing)
      if (headerUUID !== jwtUUID) {
        void this.loggingService.log(
          LogType.SECURITY,
          LogLevel.ERROR,
          'Clinic ID mismatch: header does not match JWT',
          'ClinicGuard',
          {
            headerClinicId,
            jwtClinicId,
            headerUUID,
            jwtUUID,
            userId: user.id || user.sub,
            path: request.url,
          }
        );
        throw new ForbiddenException('Clinic authentication mismatch. Please re-login.');
      }

      // Validate user has access to this clinic
      const userId = user.id || user.sub;
      if (!userId) {
        throw new ForbiddenException('User ID missing from token');
      }

      const accessResult = await this.clinicIsolationService.validateClinicAccess(
        userId,
        headerUUID
      );

      if (!accessResult.success) {
        void this.loggingService.log(
          LogType.SECURITY,
          LogLevel.WARN,
          `User does not have access to clinic: ${headerClinicId}`,
          'ClinicGuard',
          {
            userId: user.id || user.sub,
            clinicId: headerUUID,
            error: accessResult.error,
            path: request.url,
          }
        );
        throw new ForbiddenException(`Clinic access denied: ${accessResult.error}`);
      }

      // Extract locationId if provided
      const locationId = this.extractLocationId(request);
      const mutableRequest = request as unknown as {
        clinicId?: string;
        locationId?: string;
        clinicContext?: Record<string, unknown>;
        user?: Record<string, unknown>;
        headers: Record<string, string | string[] | undefined>;
      };

      // Store validated clinic info in request
      mutableRequest.clinicId = headerUUID;
      mutableRequest.headers['x-clinic-id'] = headerUUID;
      mutableRequest.user = {
        ...user,
        clinicId: headerUUID,
        primaryClinicId: headerUUID,
      };
      if (locationId) {
        mutableRequest.locationId = locationId;
      }
      mutableRequest.clinicContext = accessResult.clinicContext as unknown as Record<
        string,
        unknown
      >;

      void this.loggingService.log(
        LogType.AUTH,
        LogLevel.DEBUG,
        `Protected endpoint clinic validated: ${headerClinicId}`,
        'ClinicGuard',
        {
          clinicId: headerClinicId,
          clinicUUID: headerUUID,
          userId: user.id || user.sub,
          clinicName: accessResult.clinicContext?.clinicName,
        }
      );

      return true;
    } catch (error) {
      if (error instanceof ForbiddenException) {
        throw error;
      }
      void this.loggingService.log(
        LogType.SECURITY,
        LogLevel.ERROR,
        `Clinic validation error: ${error instanceof Error ? error.message : String(error)}`,
        'ClinicGuard',
        {
          headerClinicId,
          jwtClinicId,
          userId: user.id || user.sub,
          path: request.url,
        }
      );
      throw new ForbiddenException('Clinic validation failed');
    }
  }

  /**
   * Extracts clinic ID from various sources in the request
   *
   * @param request - The clinic request object
   * @returns The clinic ID if found, null otherwise
   * @private
   */
  private extractClinicId(request: ClinicRequest): string | null {
    // Try to get clinic ID from various sources

    // 1. From headers
    const headerClinicId = request.headers['x-clinic-id'] || request.headers['clinic-id'];
    if (headerClinicId) {
      return headerClinicId;
    }

    // 2. From query parameters
    const queryClinicId = request.query?.clinicId || request.query?.clinic_id;
    if (queryClinicId) {
      return queryClinicId;
    }

    // 3. From JWT token (if user is authenticated)
    if (request.user?.clinicId) {
      return request.user.clinicId;
    }

    // 4. From route parameters
    const routeClinicId = request.params?.clinicId || request.params?.clinic_id;
    if (routeClinicId) {
      return routeClinicId;
    }

    // 5. From body (for POST/PUT requests)
    if (request.body?.clinicId) {
      return request.body.clinicId;
    }

    return null;
  }

  /**
   * The clinic the request explicitly names (header, query or route param) - unlike
   * extractClinicId, never the caller's own JWT clinic.
   */
  private extractRequestedClinicId(request: ClinicRequest): string | null {
    return (
      request.headers['x-clinic-id'] ||
      request.headers['clinic-id'] ||
      request.query?.clinicId ||
      request.query?.clinic_id ||
      request.params?.clinicId ||
      request.params?.clinic_id ||
      null
    );
  }

  /**
   * Extracts location ID from various sources in the request
   *
   * @param request - The clinic request object
   * @returns The location ID if found, null otherwise
   * @private
   */
  private extractLocationId(request: ClinicRequest): string | null {
    // Try to get location ID from various sources

    // 1. From headers
    const headerLocationId = request.headers['x-location-id'] || request.headers['location-id'];
    if (headerLocationId) {
      return headerLocationId;
    }

    // 2. From query parameters
    const queryLocationId = request.query?.locationId || request.query?.location_id;
    if (queryLocationId) {
      return queryLocationId;
    }

    // 3. From JWT token (if user is authenticated)
    const userLocationId = request.user?.['locationId'];
    if (typeof userLocationId === 'string') {
      return userLocationId;
    }

    // 4. From route parameters
    const routeLocationId = request.params?.locationId || request.params?.location_id;
    if (routeLocationId) {
      return routeLocationId;
    }

    // 5. From body (for POST/PUT requests)
    if (request.body?.['locationId']) {
      return request.body['locationId'] as string;
    }

    return null;
  }
}
