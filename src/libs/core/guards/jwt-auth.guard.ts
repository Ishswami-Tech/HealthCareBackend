import {
  Injectable,
  CanActivate,
  ExecutionContext,
  UnauthorizedException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
// Import directly from file to avoid SWC TDZ circular dependency issues with barrel exports
import { ConfigService } from '@config/config.service';
import { JwtService } from '@nestjs/jwt';
import { CacheService } from '@infrastructure/cache/cache.service';
import { IS_PUBLIC_KEY } from '@core/decorators/public.decorator';
import {
  buildAuthRateLimitKey,
  decideSessionAccess,
  resolveVerifiedSessionId,
  resolveVerifiedUserId,
  shouldCheckLockout,
  shouldCountFailedAuthAttempt,
} from '@core/guards/jwt-auth-guard.util';
// Use direct import to avoid TDZ issues with barrel exports
import { LoggingService } from '@infrastructure/logging/logging.service';
import { LogLevel, LogType } from '@core/types';
import { Role } from '@core/types/enums.types';

import { JwtAuthService } from '@services/auth/core/jwt.service';
import * as crypto from 'crypto';
import type { FastifyRequestWithUser, JwtPayload } from '@core/types/guard.types';
import type { RedisSessionData as SessionData, LockoutStatus } from '@core/types/session.types';
import { SessionManagementService } from '@core/session/session-management.service';
import { RateLimitService } from '@security/rate-limit/rate-limit.service';
import { DatabaseService } from '@infrastructure/database';

function isNonEmptyTrimmedString(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

function hasVerifiedPhone(user: Record<string, unknown>): boolean {
  const phone = user['phone'] ?? user['mobile'];

  // Accept the account's own login-identity verification (isVerified, set true for any
  // successful OTP login regardless of channel) as well as phoneVerified specifically — same
  // fix as profile-completion.guard.ts's hasVerifiedContact and auth.service.ts's
  // isProfileComplete/calculateProfileCompletionFromUser (see
  // project_healthcarebackend_profile_completion_phoneverified_blocks_dashboard.md: this exact
  // check was independently duplicated in four places, each requiring its own fix).
  return (
    isNonEmptyTrimmedString(phone) &&
    (user['phoneVerified'] === true || user['isVerified'] === true)
  );
}

function hasCompletePatientProfileFields(user: Record<string, unknown>): boolean {
  const firstName = user['firstName'] ?? user['first_name'];
  const lastName = user['lastName'] ?? user['last_name'];

  return (
    isNonEmptyTrimmedString(firstName) &&
    isNonEmptyTrimmedString(lastName) &&
    hasVerifiedPhone(user)
  );
}

/**
 * Staff operational roles that are pre-validated by clinic admin.
 * Profile completion enforcement only applies to PATIENT onboarding.
 */
const STAFF_ROLES: ReadonlySet<string> = new Set([
  Role.RECEPTIONIST,
  Role.DOCTOR,
  Role.ASSISTANT_DOCTOR,
  Role.NURSE,
  Role.PHARMACIST,
  Role.THERAPIST,
  Role.COUNSELOR,
  Role.LAB_TECHNICIAN,
  Role.FINANCE_BILLING,
  Role.SUPPORT_STAFF,
  Role.CLINIC_ADMIN,
  Role.CLINIC_LOCATION_HEAD,
  Role.SUPER_ADMIN,
]);

/**
 * Profile completion enforcement currently applies to patient onboarding only.
 */
const PROFILE_COMPLETION_ENFORCED_ROLES: ReadonlySet<string> = new Set([Role.PATIENT]);

/**
 * JWT Authentication Guard for Healthcare Applications
 *
 * @class JwtAuthGuard
 * @implements CanActivate
 * @description Comprehensive JWT authentication guard with advanced security features including
 * session management, rate limiting, device fingerprinting, and progressive lockout protection.
 *
 * @example
 * ```typescript
 * // Use as global guard
 * @Controller('protected')
 * @UseGuards(JwtAuthGuard)
 * export class ProtectedController {
 *   @Get()
 *   async getProtectedData() {
 *     // Only authenticated users can access
 *   }
 * }
 * ```
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  /**
   * Progressive lockout intervals in minutes for failed authentication attempts
   *
   * @private
   * @readonly
   */
  private readonly LOCKOUT_INTERVALS = [
    10, // 10 minutes after 3 failures
    25, // 25 minutes after 4 failures
    45, // 45 minutes after 5 failures
    60, // 1 hour after 6 failures
    360, // 6 hours after 7 failures
  ];

  /**
   * Maximum authentication attempts before lockout
   *
   * @private
   * @readonly
   */
  private readonly MAX_ATTEMPTS = 10;

  /**
   * Time window for tracking authentication attempts (30 minutes)
   *
   * @private
   * @readonly
   */
  private readonly ATTEMPT_WINDOW = 30 * 60;

  /**
   * Default session inactivity threshold in seconds (15 minutes), used when
   * SESSION_INACTIVITY_THRESHOLD is not set.
   */
  private static readonly DEFAULT_SESSION_INACTIVITY_SECONDS = 15 * 60;

  /**
   * Session inactivity threshold in milliseconds.
   *
   * Read from SESSION_INACTIVITY_THRESHOLD (seconds), the same variable
   * rate-limit.config.ts documents, so the deployed value is honoured. This
   * used to be a hardcoded 15 minutes, which silently ignored the 2400 set in
   * production.
   *
   * @private
   */
  private get SESSION_ACTIVITY_THRESHOLD(): number {
    return (
      this.configService.getEnvNumber(
        'SESSION_INACTIVITY_THRESHOLD',
        JwtAuthGuard.DEFAULT_SESSION_INACTIVITY_SECONDS
      ) * 1000
    );
  }

  /**
   * Maximum number of concurrent sessions per user.
   * CRIT-1 FIX: Read from the same config source as SessionManagementService
   * (SESSION_MAX_PER_USER env var, default 10) so both components share a single
   * source of truth. Previously hardcoded to 5 while SessionManagementService
   * defaulted to 10, causing 429 errors for users with 6–10 valid sessions.
   *
   * @private
   */
  private get MAX_CONCURRENT_SESSIONS(): number {
    return this.configService.getEnvNumber('SESSION_MAX_PER_USER', 10);
  }

  /**
   * Security event retention period (30 days)
   *
   * @private
   * @readonly
   */
  private readonly SECURITY_EVENT_RETENTION = 30 * 24 * 60 * 60;

  /**
   * Public routes that should bypass authentication exactly as-is
   */
  private readonly publicExactPaths = new Set<string>([
    '/',
    '/health',
    '/health/check',
    '/api/v1/health',
    '/api/v1/health/test',
    '/api/v1/health/detailed',
    '/api/v1/health/service-status',
    '/api/v1/health/metrics',
    '/api/v1/health/summary',
    '/api/v1/auth/login',
    '/api/v1/auth/forgot-password',
    '/api/v1/auth/reset-password',
    '/api/v1/auth/request-otp',
    '/api/v1/auth/verify-otp',
    '/api/v1/auth/refresh',
  ]);

  /**
   * Public route prefixes (documentation, assets, etc.)
   */
  private readonly publicPrefixPaths = [
    '/docs',
    '/docs-json',
    '/docs-yaml',
    '/swagger',
    '/queue-dashboard',
    '/api-json',
    '/favicon.ico',
  ];

  /**
   * Paths that remain accessible even when profile is incomplete.
   * These endpoints are required to complete profile and maintain session.
   */
  private readonly profileCompletionBypassPrefixPaths = [
    '/api/v1/auth/',
    '/api/v1/profile/completion',
    '/api/v1/user/',
    '/api/v1/users/profile',
    '/api/v1/clinics/',
  ];

  /**
   * Paths that must stay available even if a client IP has an auth lockout.
   * These are required for profile completion and session recovery.
   */
  private readonly lockoutBypassPrefixPaths = [
    '/api/v1/profile/completion', // Fixed: was 'profile-completion' (hyphen)
    '/api/v1/user/',
    '/api/v1/users/profile',
    '/api/v1/clinics/',
    '/api/v1/doctors/',
    '/api/v1/appointments/',
    '/api/v1/video/',
    '/api/v1/billing/',
    '/api/v1/ehr/',
  ];

  /**
   * Creates a new JwtAuthGuard instance
   *
   * @param reflector - NestJS reflector for metadata access
   * @param jwtService - JWT service for token verification
   * @param jwtAuthService - Enhanced JWT authentication service
   * @param cacheService - Cache service for session and cache management
   * @param rateLimitService - Rate limiting service for security
   * @param loggingService - Logging service for audit trails
   */
  constructor(
    @Inject(forwardRef(() => Reflector))
    private readonly reflector: Reflector,
    @Inject(forwardRef(() => JwtService))
    private readonly jwtService: JwtService,
    @Inject(forwardRef(() => JwtAuthService))
    private readonly jwtAuthService: JwtAuthService,
    @Inject(forwardRef(() => CacheService))
    private readonly cacheService: CacheService,
    @Inject(forwardRef(() => LoggingService))
    private readonly loggingService: LoggingService,
    @Inject(forwardRef(() => ConfigService))
    private readonly configService: ConfigService,
    @Inject(forwardRef(() => SessionManagementService))
    private readonly sessionManagementService: SessionManagementService,
    @Inject(forwardRef(() => RateLimitService))
    private readonly rateLimitService?: RateLimitService,
    @Inject(forwardRef(() => DatabaseService))
    private readonly databaseService?: DatabaseService
  ) {}

  /**
   * Determines if the current request can proceed with JWT authentication
   *
   * @param context - The execution context containing request information
   * @returns Promise<boolean> - True if authentication is successful, false otherwise
   * @throws UnauthorizedException - When authentication fails
   * @description Validates JWT tokens, manages sessions, and enforces security policies
   */
  async canActivate(context: ExecutionContext): Promise<boolean> {
    try {
      const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
        context.getHandler(),
        context.getClass(),
      ]);

      const request = context.switchToHttp().getRequest<FastifyRequestWithUser>();
      const path = this.normalizePath(request.raw?.url);

      // Allow public endpoints without token
      if (isPublic || this.isPublicPath(path)) {
        return true;
      }

      // Skip rate limiting and security checks in development mode
      // Use ConfigService (which uses dotenv) for environment variable access
      const isDev =
        this.configService.isDevelopment() || this.configService.getEnvBoolean('DEV_MODE', false);
      if (isDev) {
        const token = this.extractTokenFromHeader(request);
        if (!token) {
          throw new UnauthorizedException('No token provided');
        }
        const payload: JwtPayload = await this.verifyToken(token);
        // Dev skips the session store, but a logged-out / revoked session still ends here
        // (one cache read), so logout behaves like production.
        const devSessionId = resolveVerifiedSessionId(payload);
        if (devSessionId && (await this.sessionManagementService.isSessionRevoked(devSessionId))) {
          throw new UnauthorizedException('Session has been revoked');
        }
        // Map JWT payload to request.user format expected by guards
        // RbacGuard expects request.user.id, but JWT uses 'sub' for user ID
        request.user = {
          ...payload,
          id: payload.sub || payload['id'], // Map 'sub' to 'id' for compatibility
          clinicId: payload['clinicId'], // Ensure clinicId is available
        } as JwtPayload;
        return true;
      }

      // Get client info
      const clientIp = request.ip || (request.headers['x-forwarded-for'] as string) || 'unknown';

      // The token is verified before the throttle checks so the request rate limit can be
      // keyed by the authenticated user: every web request reaches the API from the Next.js
      // server's IP, so an IP key throttled (and locked out) all web users together. A missing
      // or unverifiable token still shares the per-IP bucket and the per-IP lockout; its own
      // error is raised only after those checks, so the precedence (rate limit, then lockout,
      // then request validation, then the authentication error) is unchanged.
      const token = this.extractTokenFromHeader(request);
      let verifiedPayload: JwtPayload | null = null;
      let tokenError: Error | null = null;
      if (token) {
        try {
          verifiedPayload = await this.verifyToken(token);
        } catch (error) {
          tokenError =
            error instanceof Error ? error : new UnauthorizedException('Token validation failed');
        }
      }
      const verifiedUserId = resolveVerifiedUserId(verifiedPayload);
      const verifiedSessionId = resolveVerifiedSessionId(verifiedPayload);

      // Rate limiting and lockout status do not depend on each other's result, so they run
      // concurrently instead of as 2 sequential cache round-trips.
      const isProduction =
        !this.configService.isDevelopment() && !this.configService.getEnvBoolean('DEV_MODE', false);
      const shouldCheckRateLimit = !!this.rateLimitService && !this.configService.isDevelopment();
      const shouldCheckIpLockout = shouldCheckLockout({
        isProduction,
        hasRateLimitService: !!this.rateLimitService,
        hasVerifiedToken: verifiedPayload !== null,
        path,
        bypassPrefixes: this.lockoutBypassPrefixPaths,
      });

      const [rateLimitResult, lockoutStatus] = await Promise.all([
        shouldCheckRateLimit
          ? this.rateLimitService.checkRateLimit(
              buildAuthRateLimitKey({
                userId: verifiedUserId,
                sessionId: verifiedSessionId,
                clientIp,
                path,
              }),
              {
                windowMs: 60000, // 1 minute window
                max: 60, // 60 requests per minute for auth endpoints
              }
            )
          : Promise.resolve(null),
        shouldCheckIpLockout ? this.checkLockoutStatus(clientIp) : Promise.resolve(null),
      ]);

      if (rateLimitResult && !rateLimitResult.allowed) {
        void this.loggingService.log(
          LogType.SECURITY,
          LogLevel.WARN,
          'Rate limit exceeded for authentication endpoint',
          'JwtAuthGuard',
          {
            clientIp,
            path,
            remaining: rateLimitResult.remaining,
            resetTime: rateLimitResult.resetTime,
          }
        );

        throw new HttpException(
          {
            _error: 'Too Many Requests',
            message: 'Rate limit exceeded. Please try again later.',
            retryAfter: Math.ceil((rateLimitResult.resetTime.getTime() - Date.now()) / 1000),
            remaining: rateLimitResult.remaining,
          },
          HttpStatus.TOO_MANY_REQUESTS
        );
      }

      if (lockoutStatus && lockoutStatus.isLocked) {
        throw new HttpException(
          {
            _error: 'Account Locked',
            message: `Account temporarily locked due to multiple failed attempts. Try again in ${lockoutStatus.remainingMinutes} minutes.`,
            lockoutMinutes: lockoutStatus.remainingMinutes,
            retryAfter: lockoutStatus.remainingMinutes * 60,
          },
          HttpStatus.TOO_MANY_REQUESTS
        );
      }

      // Validate security headers and request integrity
      this.validateRequest(request);

      if (!token) {
        // Not counted as a failed attempt (handled in the catch block)
        throw new UnauthorizedException('No token provided');
      }

      // Raise the verification failure recorded above (verified before the throttle checks)
      if (tokenError) {
        throw tokenError;
      }
      if (!verifiedPayload) {
        throw new UnauthorizedException('Invalid token');
      }
      const payload: JwtPayload = verifiedPayload;
      const userId = payload.sub || payload['id'];

      // findUserByIdSafe (deactivation/profile-completion source of truth)
      // and checkConcurrentSessions both only need userId/payload.sub and
      // don't depend on each other's result - they used to run strictly
      // sequentially, adding a full extra DB-or-cache round-trip to every
      // authenticated request.
      //
      // checkConcurrentSessions must still complete before validateSession()
      // below - which it does, since both are awaited together right here -
      // preserving the original HIGH-2 FIX: validateSession() can call
      // restoreSession() and ADD a new entry to the Redis Set, so counting
      // concurrent sessions must happen first to count only pre-existing
      // sessions, not the one about to be restored, which previously caused
      // systematic false-positive 429s on cold cache.
      const shouldCheckUser = !!this.databaseService && typeof userId === 'string' && !!userId;
      const [user] = await Promise.all([
        shouldCheckUser ? this.databaseService.findUserByIdSafe(userId) : Promise.resolve(null),
        payload.sub ? this.checkConcurrentSessions(payload.sub) : Promise.resolve(undefined),
      ]);

      // Reject deactivated users - invalidate session on next request
      // Also check profile completion using DATABASE as source of truth
      if (shouldCheckUser) {
        if (user && typeof user === 'object' && 'isActive' in user && user.isActive === false) {
          throw new UnauthorizedException('Account has been deactivated');
        }

        // Cast user record for profile completion check
        const dbUser = user as Record<string, unknown> | null;
        const roleValue = dbUser?.['role'];
        const userRole = typeof roleValue === 'string' ? roleValue : '';
        const normalizedUserRole = userRole.toUpperCase();
        const isProfileComplete =
          !PROFILE_COMPLETION_ENFORCED_ROLES.has(normalizedUserRole) ||
          (dbUser ? hasCompletePatientProfileFields(dbUser) : false);
        if (
          dbUser &&
          !isProfileComplete &&
          !STAFF_ROLES.has(normalizedUserRole) &&
          PROFILE_COMPLETION_ENFORCED_ROLES.has(normalizedUserRole) &&
          this.shouldEnforceProfileCompletion(path)
        ) {
          throw new ForbiddenException({
            error: 'Profile Incomplete',
            message: 'Please complete your profile to access this feature.',
            requiresProfileCompletion: true,
            redirectUrl: '/profile-completion',
          });
        }
      }

      // Map JWT payload to request.user format expected by guards
      // RbacGuard expects request.user.id, but JWT uses 'sub' for user ID
      // Include isProfileComplete from database (source of truth) to ensure guards see current status
      request.user = {
        ...payload,
        id: userId, // Map 'sub' to 'id' for compatibility
        clinicId: payload['clinicId'], // Ensure clinicId is available
      } as JwtPayload;

      // Validate session (may restore from JWT on cold cache)
      const sessionData = await this.validateSession(payload.sub || 'anonymous', request);

      // Neither of these gates the request's success (updateSessionData
      // already swallows its own errors; resetFailedAttempts is pure
      // bookkeeping) and nothing after this point depends on their result,
      // so there's no reason to make the caller wait on 2 more cache/DB
      // round-trips before returning - fire-and-forget instead.
      if (payload.sub) {
        void this.updateSessionData(payload.sub, sessionData, request);
      }
      void this.resetFailedAttempts(clientIp).catch(() => {
        // Best-effort bookkeeping - a transient cache error here must not
        // fail an otherwise-valid, already-authenticated request.
      });

      return true;
    } catch (error) {
      // Skip error handling in development mode
      // Use ConfigService (which uses dotenv) for environment variable access
      const isDev =
        this.configService.isDevelopment() || this.configService.getEnvBoolean('DEV_MODE', false);
      if (isDev) {
        throw error;
      }
      await this.handleAuthenticationError(error as Error, context);
      throw error;
    }
  }

  private validateRequest(request: FastifyRequestWithUser): void {
    // Validate Content-Type for POST/PUT/PATCH requests. multipart/form-data is
    // the legitimate content type for file upload endpoints (e.g. documents,
    // prescriptions) - excluding it made every file upload fail with 400.
    const contentType = request.headers['content-type'] as string | undefined;
    if (
      ['POST', 'PUT', 'PATCH'].includes(request.method) &&
      !contentType?.includes('application/json') &&
      !contentType?.includes('multipart/form-data')
    ) {
      throw new HttpException('Invalid Content-Type', HttpStatus.BAD_REQUEST);
    }

    // Check for required security headers
    const requiredHeaders = ['user-agent', 'accept', 'host'];
    const missingHeaders = requiredHeaders.filter(header => !request.headers[header]);
    if (missingHeaders.length > 0) {
      throw new HttpException(
        `Missing required headers: ${missingHeaders.join(', ')}`,
        HttpStatus.BAD_REQUEST
      );
    }

    // Validate origin for CORS requests
    // Use ConfigService (which uses dotenv) for environment variable access
    if (request.headers.origin) {
      const corsConfig = this.configService.getCorsConfig();
      const allowedOrigins = (corsConfig.origin || '')
        .split(',')
        .map(origin => origin.trim())
        .filter(Boolean);
      const requestOrigin = request.headers.origin.trim();
      const normalizedRequestOrigins = new Set<string>([requestOrigin]);

      try {
        const url = new URL(requestOrigin);
        if (url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') {
          const host = url.hostname.toLowerCase();
          const variants = host.startsWith('www.') ? [host.slice(4)] : [`www.${host}`];
          for (const variantHost of variants) {
            const variant = new URL(url.toString());
            variant.hostname = variantHost;
            normalizedRequestOrigins.add(variant.toString().replace(/\/+$/u, ''));
          }
        }
      } catch {
        // Ignore malformed origin strings and use the raw origin only.
      }

      const isAllowed = [...normalizedRequestOrigins].some(origin =>
        allowedOrigins.includes(origin)
      );
      if (!isAllowed) {
        throw new HttpException('Invalid origin', HttpStatus.FORBIDDEN);
      }
    }
  }

  private async verifyToken(token: string): Promise<JwtPayload> {
    const logger = this.loggingService;
    void logger.log(
      LogType.AUTH,
      LogLevel.DEBUG,
      'Attempting to verify JWT token',
      'JwtAuthGuard',
      { tokenStart: token.substring(0, 20) + '...' }
    );

    let payload: JwtPayload | null = null;
    let lastError: Error | null = null;

    // Try basic JWT service first
    try {
      const verified = this.jwtService.verify<JwtPayload>(token);
      payload = verified;
      void logger.log(
        LogType.AUTH,
        LogLevel.DEBUG,
        'JWT token verified with basic service',
        'JwtAuthGuard',
        { userId: payload?.sub }
      );
    } catch (basicError) {
      lastError = basicError instanceof Error ? basicError : new Error('Unknown basic JWT error');
      void logger.log(
        LogType.AUTH,
        LogLevel.DEBUG,
        'Basic JWT verification failed, trying enhanced service',
        'JwtAuthGuard',
        { _error: lastError.message }
      );

      // Try enhanced JWT service as fallback
      try {
        payload = (await this.jwtAuthService.verifyEnhancedToken(token)) as unknown as JwtPayload;
        void logger.log(
          LogType.AUTH,
          LogLevel.DEBUG,
          'JWT token verified with enhanced service',
          'JwtAuthGuard',
          { userId: payload?.sub }
        );
        lastError = null; // Clear error since enhanced verification succeeded
      } catch (enhancedError) {
        lastError =
          enhancedError instanceof Error ? enhancedError : new Error('Unknown enhanced JWT error');
        void logger.log(
          LogType.AUTH,
          LogLevel.DEBUG,
          'Enhanced JWT verification also failed',
          'JwtAuthGuard',
          { _error: lastError.message }
        );
      }
    }

    // If both verifications failed, handle the error
    if (!payload && lastError) {
      const isExpectedError =
        lastError.name === 'TokenExpiredError' ||
        lastError.name === 'JsonWebTokenError' ||
        lastError.message?.includes('revoked');

      void logger.log(
        LogType.AUTH,
        isExpectedError ? LogLevel.INFO : LogLevel.ERROR,
        `All token verification methods failed: ${lastError.name}`,
        'JwtAuthGuard',
        { _error: lastError.message }
      );

      if (lastError.name === 'TokenExpiredError') {
        throw new UnauthorizedException('Token has expired');
      }
      if (lastError.name === 'JsonWebTokenError') {
        throw new UnauthorizedException('Invalid token format');
      }
      if (lastError.message && lastError.message.includes('revoked')) {
        throw new UnauthorizedException('Token has been revoked');
      }
      throw new UnauthorizedException('Token validation failed');
    }

    // Check blacklist regardless of verification method
    if (payload && payload.jti) {
      try {
        const blacklistKey = `jwt:blacklist:${payload.jti}`;
        const isBlacklisted = await this.cacheService.get<string>(blacklistKey);
        if (isBlacklisted) {
          void logger.log(
            LogType.AUTH,
            LogLevel.WARN,
            'Token validation failed: Token is blacklisted',
            'JwtAuthGuard',
            { userId: payload.sub, jti: payload.jti }
          );
          throw new UnauthorizedException('Token has been revoked');
        }
      } catch (blacklistError) {
        // CRITICAL: Re-throw UnauthorizedException immediately - this is NOT a cache error
        if (blacklistError instanceof UnauthorizedException) {
          throw blacklistError;
        }

        // Only catch and log actual cache/network errors
        void logger.log(
          LogType.AUTH,
          LogLevel.WARN,
          'Failed to check token blacklist (non-critical)',
          'JwtAuthGuard',
          {
            _error: blacklistError instanceof Error ? blacklistError.message : 'Unknown',
          }
        );
        // Continue with token validation even if blacklist check fails
      }
    }

    if (!payload) {
      throw new UnauthorizedException('Invalid token');
    }
    return payload;
  }

  /**
   * Get session data via SessionManagementService (handles partitioning).
   * LOW-2 FIX: Removed duplicate JSDoc block — the previous version had two
   * consecutive doc comments on this method, the first referencing a stale
   * implementation (direct cache read) that no longer exists.
   */
  private async getSessionData(userId: string, sessionId: string): Promise<SessionData | null> {
    const fullSession = await this.sessionManagementService.getSession(sessionId);

    if (!fullSession) {
      return null;
    }

    // Verify ownership
    if (fullSession.userId !== userId) {
      return null;
    }

    if (!fullSession.isActive) {
      return null;
    }

    // Convert FullSessionData to RedisSessionData shape expected by the rest of the guard
    const lastActivityAt =
      fullSession.lastActivity instanceof Date
        ? fullSession.lastActivity.toISOString()
        : new Date(fullSession.lastActivity).toISOString();

    // Reconstruct device fingerprint from userAgent
    const userAgent = fullSession.userAgent || 'unknown';
    const deviceFingerprint = crypto.createHash('sha256').update(userAgent).digest('hex');

    const mappedSession: SessionData = {
      sessionId: fullSession.sessionId,
      isActive: fullSession.isActive,
      lastActivityAt,
      deviceFingerprint,
      deviceInfo: {
        userAgent: userAgent,
      },
      ipAddress: fullSession.ipAddress || 'unknown',
    };

    // Record (not enforce) a return after inactivity. The public /auth/refresh route never
    // touches session activity, so a user whose tab kept refreshing tokens in the background
    // trips this on the first authenticated call back. That is routine, hence DEBUG: at WARN it
    // was the most frequent line in the production log and changed nothing.
    const lastActivityMs = new Date(lastActivityAt).getTime();
    const inactivityDuration = Date.now() - lastActivityMs;
    if (inactivityDuration > this.SESSION_ACTIVITY_THRESHOLD) {
      // Use explicit cast to satisfy eslint no-unsafe-call on forwardRef-injected logger
      const logger = this.loggingService as LoggingService;
      void logger.log(
        LogType.AUTH,
        LogLevel.DEBUG,
        'Session has been inactive beyond the activity threshold',
        'JwtAuthGuard',
        {
          userId,
          sessionId,
          inactivityMinutes: Math.floor(inactivityDuration / 60000),
          thresholdMinutes: Math.floor(this.SESSION_ACTIVITY_THRESHOLD / 60000),
        }
      );
    }

    return mappedSession;
  }

  private async validateSession(
    userId: string,
    request: FastifyRequestWithUser
  ): Promise<SessionData> {
    const logger = this.loggingService;
    // Get sessionId from token payload (more reliable than request.user which might not be set yet)
    const token = this.extractTokenFromHeader(request);
    let sessionId =
      (request.user as JwtPayload)?.sessionId || (request.headers['x-session-id'] as string);

    // If sessionId not found in request.user, try to decode token to get it
    if (!sessionId && token) {
      try {
        const decoded: unknown = this.jwtService.decode(token);
        if (decoded && typeof decoded === 'object' && decoded !== null && 'sessionId' in decoded) {
          sessionId = (decoded as { sessionId: string }).sessionId;
        }
      } catch (error) {
        void logger.log(
          LogType.AUTH,
          LogLevel.ERROR,
          'Failed to decode token for sessionId',
          'JwtAuthGuard',
          { error: error instanceof Error ? error.message : String(error) }
        );
      }
    }

    void logger.log(
      LogType.AUTH,
      LogLevel.DEBUG,
      'Attempting to validate session',
      'JwtAuthGuard',
      { userId, sessionId: sessionId || 'MISSING' }
    );

    if (!sessionId) {
      void logger.log(
        LogType.AUTH,
        LogLevel.WARN,
        'Session validation failed: No session ID provided in token or headers',
        'JwtAuthGuard',
        { userId }
      );
      throw new UnauthorizedException('Session ID is missing');
    }

    let sessionData = await this.getSessionData(userId, sessionId);
    // getSession() already returns null for a revoked id, so the revocation list is read only
    // when nothing usable is stored (one extra cache read on the cold-cache path only).
    const decision = decideSessionAccess({
      hasActiveSession: sessionData !== null,
      revoked:
        sessionData === null && (await this.sessionManagementService.isSessionRevoked(sessionId)),
    });
    if (decision === 'reject') {
      void logger.log(
        LogType.SECURITY,
        LogLevel.WARN,
        'Session validation failed: session was revoked',
        'JwtAuthGuard',
        { userId, sessionId }
      );
      throw new UnauthorizedException('Session has been revoked');
    }

    if (decision === 'restore') {
      // Cache can be cold after Redis/container restart. Recover session from still-valid JWT context.
      const tokenExp =
        typeof (request.user as JwtPayload)?.['exp'] === 'number'
          ? ((request.user as JwtPayload)['exp'] as number)
          : undefined;
      try {
        const clinicIdFromToken =
          typeof (request.user as JwtPayload)?.['clinicId'] === 'string'
            ? ((request.user as JwtPayload)['clinicId'] as string)
            : undefined;

        await this.sessionManagementService.restoreSession(sessionId, {
          userId,
          ...(clinicIdFromToken ? { clinicId: clinicIdFromToken } : {}),
          userAgent: (request.headers['user-agent'] as string) || 'unknown',
          ipAddress: request.ip || 'unknown',
          ...(tokenExp ? { expiresAt: new Date(tokenExp * 1000) } : {}),
          metadata: {
            recoveredBy: 'JwtAuthGuard',
          },
        });
        sessionData = await this.getSessionData(userId, sessionId);
      } catch {
        // fall through to existing unauthorized handling below
      }
    }

    if (!sessionData) {
      void logger.log(
        LogType.AUTH,
        LogLevel.WARN,
        'Session validation failed: Session not found in cache',
        'JwtAuthGuard',
        { userId, sessionId }
      );
      throw new UnauthorizedException('Invalid session');
    }

    void logger.log(LogType.AUTH, LogLevel.DEBUG, 'Session found in cache', 'JwtAuthGuard', {
      userId,
      sessionId,
    });

    // Skip device fingerprint check in DEV_MODE
    // Use ConfigService (which uses dotenv) for environment variable access
    const isDev =
      this.configService.isDevelopment() || this.configService.getEnvBoolean('DEV_MODE', false);
    if (!isDev) {
      const currentFingerprint = this.generateDeviceFingerprint(request);
      const currentUserAgent = (request.headers['user-agent'] as string) || 'unknown';
      const storedUserAgent = sessionData.deviceInfo?.userAgent || 'unknown';
      const isProxyOrServerAgent =
        this.isServerSideUserAgent(storedUserAgent) || this.isServerSideUserAgent(currentUserAgent);

      if (
        sessionData.deviceFingerprint !== currentFingerprint &&
        !isProxyOrServerAgent &&
        !this.isSimilarUserAgent(storedUserAgent, currentUserAgent)
      ) {
        void logger.log(
          LogType.AUTH,
          LogLevel.WARN,
          'Session validation failed: Device fingerprint mismatch',
          'JwtAuthGuard',
          {
            userId,
            sessionId,
            storedFingerprint: sessionData.deviceFingerprint,
            currentFingerprint: currentFingerprint,
            storedUserAgent,
            currentUserAgent,
          }
        );
        // Depending on security policy, you might want to invalidate the session here.
        // For now, we'll just log it.
      } else if (sessionData.deviceFingerprint !== currentFingerprint && isProxyOrServerAgent) {
        // Requests passing through SSR/proxies often present non-browser user agents.
        // Skip noisy mismatch warnings in those cases while retaining strict checks for browser traffic.
        void logger.log(
          LogType.AUTH,
          LogLevel.DEBUG,
          'Device fingerprint mismatch ignored for trusted server-side user agent',
          'JwtAuthGuard',
          {
            userId,
            sessionId,
            storedUserAgent,
            currentUserAgent,
          }
        );
      }
    }

    void logger.log(LogType.AUTH, LogLevel.INFO, 'Session validated successfully', 'JwtAuthGuard', {
      userId,
      sessionId,
    });
    return sessionData;
  }

  /**
   * Compare two user agent strings to determine if they are similar devices
   * This helps with browser updates and minor variations
   */
  private isSimilarUserAgent(storedAgent: string, currentAgent: string): boolean {
    if (!storedAgent || !currentAgent) return false;

    // Extract browser family (e.g., Chrome, Firefox, Safari)
    const getBrowserFamily = (ua: string): string => {
      ua = ua.toLowerCase();
      if (ua.includes('chrome')) return 'chrome';
      if (ua.includes('firefox')) return 'firefox';
      if (ua.includes('safari')) return 'safari';
      if (ua.includes('edge')) return 'edge';
      if (ua.includes('opera')) return 'opera';
      return ua;
    };

    // Extract OS family (e.g., Windows, Mac, Android)
    const getOSFamily = (ua: string): string => {
      ua = ua.toLowerCase();
      if (ua.includes('windows')) return 'windows';
      if (ua.includes('mac')) return 'mac';
      if (ua.includes('android')) return 'android';
      if (ua.includes('ios') || ua.includes('iphone') || ua.includes('ipad')) return 'ios';
      if (ua.includes('linux')) return 'linux';
      return ua;
    };

    const storedBrowser = getBrowserFamily(storedAgent);
    const currentBrowser = getBrowserFamily(currentAgent);
    const storedOS = getOSFamily(storedAgent);
    const currentOS = getOSFamily(currentAgent);

    // Consider similar if both browser family and OS family match
    return storedBrowser === currentBrowser && storedOS === currentOS;
  }

  /**
   * Detect server/proxy user-agents where strict browser fingerprint checks create false positives.
   */
  private isServerSideUserAgent(userAgent: string): boolean {
    const ua = (userAgent || '').toLowerCase();
    return (
      ua.includes('node') ||
      ua.includes('undici') ||
      ua.includes('axios') ||
      ua.includes('healthcarefrontend/')
    );
  }

  private async checkConcurrentSessions(userId: string): Promise<void> {
    const activeSessions = await this.sessionManagementService.getUserSessions(userId);
    if (activeSessions.length > this.MAX_CONCURRENT_SESSIONS) {
      await this.trackSecurityEvent(userId, 'MAX_SESSIONS_REACHED', {
        activeSessionCount: activeSessions.length,
      });
      throw new HttpException(
        `Maximum number of concurrent sessions (${this.MAX_CONCURRENT_SESSIONS}) reached`,
        HttpStatus.TOO_MANY_REQUESTS
      );
    }
  }

  private async updateSessionData(
    userId: string,
    sessionData: SessionData,
    request: FastifyRequestWithUser
  ): Promise<void> {
    try {
      const clientIp = request.ip || 'unknown';
      const userAgent = (request.headers['user-agent'] as string) || 'unknown';

      const updated = await this.sessionManagementService.updateSessionActivity(
        sessionData.sessionId,
        {
          ipAddress: clientIp,
          userAgent,
          updatedBy: 'JwtAuthGuard',
        }
      );

      if (!updated) {
        void this.loggingService.log(
          LogType.AUTH,
          LogLevel.DEBUG,
          'Session activity update skipped because session was unavailable',
          'JwtAuthGuard',
          { userId, sessionId: sessionData.sessionId }
        );
      }
    } catch (error) {
      void this.loggingService.log(
        LogType.ERROR,
        LogLevel.ERROR,
        'Failed to update session data',
        'JwtAuthGuard',
        { error: error instanceof Error ? error.message : String(error) }
      );
    }
  }

  private generateDeviceFingerprint(request: FastifyRequestWithUser): string {
    const userAgent = (request.headers['user-agent'] as string) || 'unknown';
    // Use a stable hash of the user agent. IP address is removed to support dynamic IPs.
    return crypto.createHash('sha256').update(userAgent).digest('hex');
  }

  private async trackSecurityEvent(
    identifier: string,
    eventType: string,
    details: Record<string, unknown>
  ): Promise<void> {
    try {
      const timestamp = new Date().toISOString();
      const event = {
        timestamp,
        eventType,
        identifier,
        details,
      };

      await this.cacheService.rPush(`security:events:${identifier}`, JSON.stringify(event));

      // Trim old events (keep last 1000 events)
      const eventKey = `security:events:${identifier}`;
      // Type assertion needed due to ESLint type inference limitation
      const cacheService = this.cacheService as CacheService & {
        lTrim: (key: string, start: number, stop: number) => Promise<string>;
      };
      await cacheService.lTrim(eventKey, -1000, -1);

      // Set expiry for events list
      await this.cacheService.expire(
        `security:events:${identifier}`,
        this.SECURITY_EVENT_RETENTION
      );
    } catch (error) {
      void this.loggingService.log(
        LogType.ERROR,
        LogLevel.ERROR,
        'Failed to track security event',
        'JwtAuthGuard',
        { error: error instanceof Error ? error.message : String(error) }
      );
    }
  }

  private async handleAuthenticationError(error: Error, context: ExecutionContext): Promise<void> {
    const request = context.switchToHttp().getRequest<FastifyRequestWithUser>();
    const clientIp = request.ip || (request.headers['x-forwarded-for'] as string) || 'unknown';

    // Track security event
    await this.trackSecurityEvent(clientIp, 'AUTHENTICATION_FAILURE', {
      error: error.message || '',
      path: request.raw?.url ?? '',
      method: request.method ?? '',
    });

    // Only a genuine credential failure (forged, malformed or unverifiable token) counts
    // towards the per-IP lockout. Expired/revoked/missing tokens, session problems of a
    // verified user, ForbiddenException ('Profile Incomplete', RBAC, clinic) and request
    // validation errors never do: the IP is shared by every web user behind the Next.js server.
    if (!shouldCountFailedAuthAttempt(error)) {
      return;
    }

    await this.recordFailedAttempt(clientIp);

    // Enhance error message if needed
    if (error instanceof UnauthorizedException) {
      const lockoutStatus = await this.checkLockoutStatus(clientIp);
      if (lockoutStatus.isLocked) {
        error.message = `Account is temporarily locked. Please try again in ${lockoutStatus.remainingMinutes} minutes.`;
      }
    }
  }

  private async checkLockoutStatus(identifier: string): Promise<LockoutStatus> {
    const lockoutKey = `auth:lockout:${identifier}`;

    const lockoutData = await this.cacheService.get<unknown>(lockoutKey);

    if (lockoutData) {
      let lockedUntil: number | undefined;

      if (typeof lockoutData === 'string') {
        try {
          const parsed = JSON.parse(lockoutData) as { lockedUntil?: number };
          lockedUntil = parsed.lockedUntil;
        } catch {
          lockedUntil = undefined;
        }
      } else if (typeof lockoutData === 'object' && lockoutData !== null) {
        const parsed = lockoutData as { lockedUntil?: unknown };
        lockedUntil = typeof parsed.lockedUntil === 'number' ? parsed.lockedUntil : undefined;
      }

      if (typeof lockedUntil === 'number') {
        const now = Date.now();
        if (now < lockedUntil) {
          const remainingMinutes = Math.ceil((lockedUntil - now) / (1000 * 60));
          return { isLocked: true, remainingMinutes };
        }
      }

      // Lockout expired or payload was malformed, clear it
      await this.cacheService.del(lockoutKey);
    }

    return { isLocked: false, remainingMinutes: 0 };
  }

  private async recordFailedAttempt(identifier: string): Promise<void> {
    const attemptsKey = `auth:attempts:${identifier}`;
    const lockoutKey = `auth:lockout:${identifier}`;

    const attempts = await this.cacheService.get<string>(attemptsKey);
    const currentAttempts = attempts ? parseInt(attempts, 10) : 0;
    const newAttempts = currentAttempts + 1;

    if (newAttempts >= this.MAX_ATTEMPTS) {
      const lockoutIndex = Math.min(
        newAttempts - this.MAX_ATTEMPTS,
        this.LOCKOUT_INTERVALS.length - 1
      );
      const lockoutMinutes = this.LOCKOUT_INTERVALS[lockoutIndex] || 60; // Default to 60 minutes
      const lockedUntil = Date.now() + lockoutMinutes * 60 * 1000;

      // Set lockout with progressive duration
      await this.cacheService.set(
        lockoutKey,
        JSON.stringify({
          lockedUntil,
          attempts: newAttempts,
          lockoutMinutes,
        }),
        lockoutMinutes * 60
      );

      // Track security event
      await this.trackSecurityEvent(identifier, 'ACCOUNT_LOCKOUT', {
        attempts: newAttempts,
        lockoutMinutes,
        lockedUntil: new Date(lockedUntil),
      });
    } else {
      // Update attempts count
      await this.cacheService.set(attemptsKey, newAttempts.toString(), this.ATTEMPT_WINDOW);
    }
  }

  /**
   * Clears the failed-attempt counter and lockout of `identifier` after a successful
   * authentication. Runs on every authenticated request, and almost always there is nothing to
   * clear, so the keys are checked first (both EXISTS share one pipelined round trip): each
   * `del()` also broadcasts an L1 invalidation to every other process, which used to cost two DELs
   * and two broadcasts per request. A key that exists is deleted exactly as before.
   */
  private async resetFailedAttempts(identifier: string): Promise<void> {
    const attemptsKey = `auth:attempts:${identifier}`;
    const lockoutKey = `auth:lockout:${identifier}`;
    const [hasAttempts, hasLockout] = await Promise.all([
      this.cacheService.exists(attemptsKey),
      this.cacheService.exists(lockoutKey),
    ]);
    const presentKeys = [hasAttempts ? attemptsKey : null, hasLockout ? lockoutKey : null].filter(
      (key): key is string => key !== null
    );
    await Promise.all(presentKeys.map(key => this.cacheService.del(key)));
  }

  private extractTokenFromHeader(request: FastifyRequestWithUser): string | undefined {
    const [type, token] = (request.headers.authorization as string)?.split(' ') ?? [];
    if (type === 'Bearer' && token) {
      return token;
    }

    const cookieToken = (
      request as FastifyRequestWithUser & {
        cookies?: Record<string, string | undefined>;
      }
    ).cookies?.['access_token'];

    return cookieToken || undefined;
  }

  private isPublicPath(path: string): boolean {
    if (!path || path === '/') {
      return true;
    }

    if (this.publicExactPaths.has(path)) {
      return true;
    }

    return this.publicPrefixPaths.some(publicPrefix => path.startsWith(publicPrefix));
  }

  private shouldEnforceProfileCompletion(path: string): boolean {
    return !this.profileCompletionBypassPrefixPaths.some(prefix => path.startsWith(prefix));
  }

  private normalizePath(path?: string | null): string {
    if (!path) {
      return '/';
    }
    const [cleanPath] = path.split('?');
    return cleanPath || '/';
  }
}
