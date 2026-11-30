import {
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  HttpCode,
  HttpStatus,
  Res,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  BadGatewayException,
  Request,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { FastifyReply } from 'fastify';
import * as path from 'path';
import { BillingService } from '@services/billing/billing.service';
import { InvoicePDFService } from '@services/billing/invoice-pdf.service';
import { QueueService } from '@queue/src/queue.service';
import { JobType, JobPriorityLevel } from '@core/types/queue.types';
import {
  CreateBillingPlanDto,
  UpdateBillingPlanDto,
  CreateSubscriptionDto,
  UpdateSubscriptionDto,
  SwitchSubscriptionDto,
  CreatePaymentDto,
  UpdatePaymentDto,
  CreateInvoiceDto,
  UpdateInvoiceDto,
  CreateClinicExpenseDto,
  CreateInsuranceClaimDto,
  UpdateInsuranceClaimDto,
  CreateInPersonSubscriptionAppointmentDto,
  CreateConsultationInvoiceDto,
  RecordInvoicePaymentDto,
} from '@dtos/billing.dto';
import { ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '@core/guards/jwt-auth.guard';
import { RolesGuard } from '@core/guards/roles.guard';
import { ClinicGuard } from '@core/guards/clinic.guard';
import { ProfileCompletionGuard } from '@core/guards/profile-completion.guard';
import { RbacGuard } from '@core/rbac/rbac.guard';
import { RequireResourcePermission } from '@core/rbac/rbac.decorators';
import { Roles } from '@core/decorators/roles.decorator';
import { RequiresProfileCompletion } from '@core/decorators/profile-completion.decorator';

import { Cache } from '@core/decorators';
import { RateLimitAPI } from '@security/rate-limit/rate-limit.decorator';
import { InvoiceStatus, Role } from '@core/types/enums.types';
import type { AuthenticatedRequest } from '@core/types';
import { PaymentProvider } from '@core/types';
import { ClinicAuthenticatedRequest } from '@core/types/clinic.types';
import { AppointmentType } from '@dtos/appointment.dto';
import { redactAppointmentResponse } from '@services/appointments/core/appointment-response-redaction.util';
import { billingScopedCacheKey } from '@services/billing/billing-cache-key.util';
import {
  CLINIC_INVOICE_QUERY_KEYS,
  legacyClinicInvoiceHeaders,
  parseClinicInvoiceQuery,
} from '@services/billing/clinic-invoice-list.util';
import { parseIdempotencyKey } from '@services/billing/idempotency-key.util';
import {
  assertReceiptAvailable,
  assertWhatsAppReceiptAllowed,
  stripClientSettlement,
} from '@services/billing/invoice-amount.util';

/** Query parameters that change the clinic payment list / ledger responses. */
const PAYMENT_LIST_QUERY_KEYS = [
  'status',
  'revenueModel',
  'appointmentType',
  'provider',
  'startDate',
  'endDate',
] as const;

type AppointmentServiceResult = {
  success: boolean;
  data?: Record<string, unknown>;
  error?: string;
  message?: string;
  metadata?: Record<string, unknown>;
};

type AppointmentsServiceLike = {
  createAppointment: (
    payload: Record<string, unknown>,
    userId: string,
    clinicId: string,
    role: string,
    options?: {
      skipInPersonSubscriptionAutoLink?: boolean;
    }
  ) => Promise<AppointmentServiceResult>;
  cancelAppointment: (
    appointmentId: string,
    reason: string,
    userId: string,
    clinicId: string,
    role: string
  ) => Promise<unknown>;
};

@ApiTags('billing')
@Controller('billing')
@UseGuards(JwtAuthGuard, RolesGuard, ClinicGuard, RbacGuard, ProfileCompletionGuard)
@RequiresProfileCompletion()
export class BillingController {
  private appointmentsServiceRef: AppointmentsServiceLike | null = null;

  constructor(
    private readonly billingService: BillingService,
    private readonly invoicePDFService: InvoicePDFService,
    private readonly queueService: QueueService,
    private readonly moduleRef: ModuleRef
  ) {}

  private getAppointmentsService(): AppointmentsServiceLike {
    if (!this.appointmentsServiceRef) {
      this.appointmentsServiceRef = this.moduleRef.get<AppointmentsServiceLike>(
        'APPOINTMENTS_SERVICE',
        { strict: false }
      );
    }
    if (!this.appointmentsServiceRef) {
      throw new Error('APPOINTMENTS_SERVICE is not available');
    }
    return this.appointmentsServiceRef;
  }

  private parsePaymentProvider(provider?: string): PaymentProvider | undefined {
    if (!provider) {
      return undefined;
    }

    const normalizedProvider = provider.trim().toLowerCase();
    const enabledProviders = (
      process.env['PAYMENT_ENABLED_PROVIDERS'] ||
      [
        PaymentProvider.CASHFREE,
        PaymentProvider.RAZORPAY,
        PaymentProvider.PHONEPE,
        PaymentProvider.ZOHO,
      ].join(',')
    )
      .split(',')
      .map(value => value.trim().toLowerCase())
      .filter(Boolean);

    if (!enabledProviders.includes(normalizedProvider)) {
      throw new BadRequestException(
        `Payment provider '${provider}' is not enabled. Enabled providers: ${enabledProviders.join(', ')}`
      );
    }

    return normalizedProvider as PaymentProvider;
  }

  private assertProviderAuthorized(req?: ClinicAuthenticatedRequest): void {
    const role = req?.user?.['role'];
    if (
      role !== Role.SUPER_ADMIN &&
      role !== Role.CLINIC_ADMIN &&
      role !== Role.FINANCE_BILLING &&
      role !== Role.PATIENT &&
      role !== Role.RECEPTIONIST
    ) {
      throw new ForbiddenException(
        'You are not authorized to select a payment provider. Please contact your clinic administrator.'
      );
    }
  }

  private parseAdminPaymentProvider(
    provider: string | undefined,
    req?: ClinicAuthenticatedRequest
  ): PaymentProvider | undefined {
    const parsedProvider = this.parsePaymentProvider(provider);
    if (!parsedProvider) {
      return undefined;
    }

    this.assertProviderAuthorized(req);
    return parsedProvider;
  }

  // ============ Billing Plans ============

  @Get('plans')
  @Roles(
    Role.SUPER_ADMIN,
    Role.CLINIC_ADMIN,
    Role.FINANCE_BILLING,
    Role.RECEPTIONIST,
    Role.NURSE,
    Role.PHARMACIST,
    Role.THERAPIST,
    Role.COUNSELOR,
    Role.LAB_TECHNICIAN,
    Role.SUPPORT_STAFF,
    Role.CLINIC_LOCATION_HEAD,
    Role.PATIENT
  )
  @RequireResourcePermission('billing', 'read')
  @Cache({
    customKeyGenerator: billingScopedCacheKey('billing:plans'),
    ttl: 3600, // 1 hour
    tags: ['billing', 'billing_plans'],
    enableSWR: true,
  })
  @RateLimitAPI()
  async getBillingPlans(@Request() req?: ClinicAuthenticatedRequest) {
    // 🔒 TENANT ISOLATION: Use validated clinicId from guard context
    const clinicId = req?.clinicContext?.clinicId;
    const role = req?.user?.['role'];
    const userId = req?.user?.['sub'];
    return this.billingService.getBillingPlans(clinicId, role, userId);
  }

  @Get('plans/:id')
  @Roles(
    Role.SUPER_ADMIN,
    Role.CLINIC_ADMIN,
    Role.FINANCE_BILLING,
    Role.RECEPTIONIST,
    Role.NURSE,
    Role.PHARMACIST,
    Role.THERAPIST,
    Role.COUNSELOR,
    Role.LAB_TECHNICIAN,
    Role.SUPPORT_STAFF,
    Role.CLINIC_LOCATION_HEAD,
    Role.PATIENT
  )
  @RequireResourcePermission('billing', 'read')
  @Cache({
    customKeyGenerator: billingScopedCacheKey('billing:plan'),
    ttl: 3600, // 1 hour
    tags: ['billing', 'billing_plans', 'billing_plan:{id}'],
    enableSWR: true,
  })
  @RateLimitAPI()
  async getBillingPlan(@Param('id') id: string, @Request() req?: ClinicAuthenticatedRequest) {
    // Clinic scoped: another clinic's plan answers 404 (platform-wide plans stay readable).
    return this.billingService.getBillingPlan(id, this.buildBillingAccessContext(req));
  }

  @Post('plans')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN)
  @RequireResourcePermission('billing', 'create')
  async createBillingPlan(
    @Body() createBillingPlanDto: CreateBillingPlanDto,
    @Request() req?: ClinicAuthenticatedRequest
  ) {
    return this.billingService.createBillingPlan(
      createBillingPlanDto,
      this.buildBillingAccessContext(req)
    );
  }

  @Put('plans/:id')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN)
  @RequireResourcePermission('billing', 'update')
  async updateBillingPlan(
    @Param('id') id: string,
    @Body() updateBillingPlanDto: UpdateBillingPlanDto,
    @Request() req?: ClinicAuthenticatedRequest
  ) {
    return this.billingService.updateBillingPlan(
      id,
      updateBillingPlanDto,
      this.buildBillingAccessContext(req)
    );
  }

  @Delete('plans/:id')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN)
  @RequireResourcePermission('billing', 'delete')
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteBillingPlan(@Param('id') id: string, @Request() req?: ClinicAuthenticatedRequest) {
    await this.billingService.deleteBillingPlan(id, this.buildBillingAccessContext(req));
  }

  // ============ Subscriptions ============

  @Post('subscriptions')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.PATIENT, Role.RECEPTIONIST)
  @RequireResourcePermission('subscriptions', 'create')
  async createSubscription(
    @Body() createSubscriptionDto: CreateSubscriptionDto,
    @Request() req?: ClinicAuthenticatedRequest
  ) {
    const role = req?.user?.['role'] as Role | undefined;
    const clinicId = req?.clinicContext?.clinicId;

    if (role && role !== Role.PATIENT && clinicId && createSubscriptionDto.clinicId !== clinicId) {
      throw new ForbiddenException('Cannot create subscriptions for a different clinic');
    }

    // Always persist the guard-validated clinic UUID: clients (e.g. the patient app)
    // send the public clinic code (CL0001) in the body, which would otherwise fail
    // assertBillingEntityAccess (code !== UUID) and the Subscription.clinicId FK.
    return this.billingService.createSubscription(
      {
        ...createSubscriptionDto,
        ...(clinicId ? { clinicId } : {}),
      },
      this.buildBillingAccessContext(req)
    );
  }

  @Get('subscriptions/user/:userId')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.FINANCE_BILLING, Role.RECEPTIONIST, Role.PATIENT)
  @RequireResourcePermission('subscriptions', 'read', { requireOwnership: true })
  @Cache({
    customKeyGenerator: billingScopedCacheKey('billing:subscriptions:user', { perCaller: true }),
    ttl: 1800, // 30 minutes
    tags: ['billing', 'subscriptions', 'user:{userId}'],
    enableSWR: true,
    containsPHI: true,
  })
  @RateLimitAPI()
  async getUserSubscriptions(
    @Param('userId') userId: string,
    @Request() req?: ClinicAuthenticatedRequest
  ) {
    const role = req?.user?.['role'];
    const requestingUserId = req?.user?.['sub'];
    // 🔒 TENANT ISOLATION: Use validated clinicId from guard context
    const clinicId = req?.clinicContext?.clinicId;
    return this.billingService.getUserSubscriptions(userId, role, requestingUserId, clinicId);
  }

  @Get('subscriptions/clinic')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.FINANCE_BILLING, Role.RECEPTIONIST)
  @RequireResourcePermission('subscriptions', 'read')
  @Cache({
    customKeyGenerator: billingScopedCacheKey('billing:subscriptions:clinic'),
    ttl: 1800,
    tags: ['billing', 'subscriptions', 'clinic:{clinicId}'],
    enableSWR: true,
    containsPHI: true,
  })
  @RateLimitAPI()
  async getClinicSubscriptions(@Request() req?: ClinicAuthenticatedRequest) {
    const clinicId = req?.clinicContext?.clinicId;
    if (!clinicId) {
      throw new NotFoundException('Clinic context is required');
    }
    return this.billingService.getClinicSubscriptions(clinicId);
  }

  @Get('subscriptions/:id')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.FINANCE_BILLING, Role.RECEPTIONIST, Role.PATIENT)
  @RequireResourcePermission('subscriptions', 'read')
  @Cache({
    customKeyGenerator: billingScopedCacheKey('billing:subscription', { perCaller: true }),
    ttl: 1800, // 30 minutes
    tags: ['billing', 'subscriptions', 'subscription:{id}'],
    enableSWR: true,
    containsPHI: true,
  })
  @RateLimitAPI()
  async getSubscription(@Param('id') id: string, @Request() req?: ClinicAuthenticatedRequest) {
    return this.billingService.getSubscription(id, this.buildBillingAccessContext(req));
  }

  @Put('subscriptions/:id')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.FINANCE_BILLING, Role.RECEPTIONIST)
  @RequireResourcePermission('subscriptions', 'update')
  async updateSubscription(
    @Param('id') id: string,
    @Body() updateSubscriptionDto: UpdateSubscriptionDto,
    @Request() req?: ClinicAuthenticatedRequest
  ) {
    return this.billingService.updateSubscription(
      id,
      updateSubscriptionDto,
      this.buildBillingAccessContext(req)
    );
  }

  @Post('subscriptions/:id/cancel')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.FINANCE_BILLING, Role.RECEPTIONIST, Role.PATIENT)
  @RequireResourcePermission('subscriptions', 'delete')
  async cancelSubscription(
    @Param('id') id: string,
    @Query('immediate') immediate?: string,
    @Request() req?: ClinicAuthenticatedRequest
  ) {
    return this.billingService.cancelSubscription(
      id,
      immediate === 'true',
      this.buildBillingAccessContext(req)
    );
  }

  @Post('subscriptions/:id/switch')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.FINANCE_BILLING, Role.RECEPTIONIST, Role.PATIENT)
  @RequireResourcePermission('subscriptions', 'update')
  async switchSubscription(
    @Param('id') id: string,
    @Body() switchSubscriptionDto: SwitchSubscriptionDto,
    @Request() req?: ClinicAuthenticatedRequest
  ) {
    return this.billingService.switchSubscription(
      id,
      switchSubscriptionDto.newPlanId,
      this.buildBillingAccessContext(req)
    );
  }

  @Post('subscriptions/:id/renew')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.FINANCE_BILLING, Role.RECEPTIONIST, Role.PATIENT)
  @RequireResourcePermission('subscriptions', 'update')
  async renewSubscription(@Param('id') id: string, @Request() req?: ClinicAuthenticatedRequest) {
    return this.billingService.renewSubscription(id, this.buildBillingAccessContext(req));
  }

  // ============ Invoices ============

  @Post('invoices')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.RECEPTIONIST, Role.FINANCE_BILLING)
  @RequireResourcePermission('invoices', 'create')
  async createInvoice(
    @Body() createInvoiceDto: CreateInvoiceDto,
    @Request() req?: ClinicAuthenticatedRequest
  ) {
    // TENANT ISOLATION: the invoice belongs to the caller's guard-validated clinic. The body used
    // to be trusted, so clinic staff could raise an invoice under another clinic.
    const clinicId = this.resolveInvoiceClinicId(createInvoiceDto.clinicId, req);
    // A bill raised by hand must charge something: amount > 0 and total > 0. It always starts
    // PENDING (a client-sent PAID / paidAt is ignored); payment goes through record-payment.
    return this.billingService.createInvoice(
      { ...stripClientSettlement(createInvoiceDto), status: InvoiceStatus.PENDING, clinicId },
      { allowZeroTotal: false }
    );
  }

  /**
   * Guard clinic wins; a body clinic that differs is refused (403). Only SUPER_ADMIN, who has no
   * clinic of its own, may name a clinic in the body, and then it is required.
   */
  private resolveInvoiceClinicId(
    bodyClinicId: string | undefined,
    req?: ClinicAuthenticatedRequest
  ): string {
    const guardClinicId = req?.clinicContext?.clinicId;
    const role = req?.user?.role;
    if (guardClinicId) {
      if (bodyClinicId && bodyClinicId !== guardClinicId && role !== Role.SUPER_ADMIN) {
        throw new ForbiddenException('Invoices can only be created for your own clinic');
      }
      return role === Role.SUPER_ADMIN && bodyClinicId ? bodyClinicId : guardClinicId;
    }
    if (role === Role.SUPER_ADMIN && bodyClinicId) {
      return bodyClinicId;
    }
    throw new BadRequestException('Clinic context is required to create an invoice');
  }

  @Get('invoices/user/:userId')
  @Roles(
    Role.SUPER_ADMIN,
    Role.CLINIC_ADMIN,
    Role.FINANCE_BILLING,
    Role.PATIENT,
    Role.RECEPTIONIST,
    Role.NURSE,
    Role.PHARMACIST,
    Role.THERAPIST,
    Role.COUNSELOR,
    Role.LAB_TECHNICIAN,
    Role.SUPPORT_STAFF,
    Role.CLINIC_LOCATION_HEAD
  )
  @RequireResourcePermission('invoices', 'read', { requireOwnership: true })
  @Cache({
    customKeyGenerator: billingScopedCacheKey('billing:invoices:user', { perCaller: true }),
    ttl: 900, // 15 minutes
    tags: ['billing', 'invoices', 'user:{userId}'],
    enableSWR: true,
    containsPHI: true,
  })
  @RateLimitAPI()
  async getUserInvoices(
    @Param('userId') userId: string,
    @Request() req?: ClinicAuthenticatedRequest
  ) {
    const role = req?.user?.['role'];
    const requestingUserId = req?.user?.['sub'];
    // 🔒 TENANT ISOLATION: Use validated clinicId from guard context
    const clinicId = req?.clinicContext?.clinicId;
    return this.billingService.getUserInvoices(userId, role, requestingUserId, clinicId);
  }

  @Get('invoices/clinic')
  @Roles(
    Role.SUPER_ADMIN,
    Role.CLINIC_ADMIN,
    Role.FINANCE_BILLING,
    Role.RECEPTIONIST,
    Role.PHARMACIST
  )
  @RequireResourcePermission('invoices', 'read')
  @Cache({
    // Every query parameter that changes the response is part of the key (pages never collide).
    customKeyGenerator: billingScopedCacheKey('billing:invoices:clinic', {
      queryKeys: CLINIC_INVOICE_QUERY_KEYS,
    }),
    ttl: 900,
    tags: ['billing', 'invoices', 'clinic:{clinicId}'],
    enableSWR: true,
    containsPHI: true,
  })
  @RateLimitAPI()
  /**
   * With `?page=` (limit <= 100; status, q, dateFrom, dateTo): `{ data, total, page, limit,
   * counts }`, newest first. Without `page` (legacy): the bare array of the newest 200 invoices,
   * X-Total-Count / X-Truncated headers (a cache hit replays the body only).
   */
  async getClinicInvoices(
    @Request() req?: ClinicAuthenticatedRequest,
    @Query() rawQuery?: Record<string, string | string[] | undefined>,
    @Res({ passthrough: true }) reply?: FastifyReply
  ) {
    const clinicId = req?.clinicContext?.clinicId;
    if (!clinicId) {
      throw new NotFoundException('Clinic context is required');
    }
    const parsed = parseClinicInvoiceQuery(rawQuery);
    if (!parsed.ok) {
      throw new BadRequestException(parsed.message);
    }
    // PHARMACIST is scoped to pharmacy/prescription invoices inside the service.
    if (parsed.query.mode === 'page') {
      return this.billingService.getClinicInvoicesPage(clinicId, req?.user?.role, parsed.query);
    }
    const list = await this.billingService.getClinicInvoices(clinicId, req?.user?.role);
    for (const [name, value] of Object.entries(legacyClinicInvoiceHeaders(list))) {
      reply?.header(name, value);
    }
    return list.data;
  }

  @Get('invoices/:id')
  @Roles(
    Role.SUPER_ADMIN,
    Role.CLINIC_ADMIN,
    Role.FINANCE_BILLING,
    Role.PATIENT,
    Role.RECEPTIONIST,
    Role.NURSE,
    Role.PHARMACIST,
    Role.THERAPIST,
    Role.COUNSELOR,
    Role.LAB_TECHNICIAN,
    Role.SUPPORT_STAFF,
    Role.CLINIC_LOCATION_HEAD
  )
  @RequireResourcePermission('invoices', 'read')
  @Cache({
    customKeyGenerator: billingScopedCacheKey('billing:invoice', { perCaller: true }),
    ttl: 1800, // 30 minutes
    tags: ['billing', 'invoices', 'invoice:{id}'],
    enableSWR: true,
    containsPHI: true,
  })
  @RateLimitAPI()
  async getInvoice(@Param('id') id: string, @Request() req?: ClinicAuthenticatedRequest) {
    return this.billingService.getInvoice(id, this.buildBillingAccessContext(req));
  }

  @Put('invoices/:id')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.RECEPTIONIST, Role.FINANCE_BILLING)
  @RequireResourcePermission('invoices', 'update')
  async updateInvoice(
    @Param('id') id: string,
    @Body() updateInvoiceDto: UpdateInvoiceDto,
    @Request() req?: ClinicAuthenticatedRequest
  ) {
    return this.billingService.updateInvoice(
      id,
      updateInvoiceDto,
      this.buildBillingAccessContext(req)
    );
  }

  @Post('invoices/:id/mark-paid')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.RECEPTIONIST, Role.FINANCE_BILLING)
  @RequireResourcePermission('invoices', 'update')
  async markInvoiceAsPaid(@Param('id') id: string, @Request() req?: ClinicAuthenticatedRequest) {
    return this.billingService.markInvoiceAsPaid(id, this.buildBillingAccessContext(req));
  }

  // ============ Bill History (OPD consultation + pharmacy invoices) ============

  private buildVisitActor(req?: ClinicAuthenticatedRequest): { userId?: string; role?: string } {
    return {
      ...(req?.user?.['sub'] ? { userId: req.user['sub'] as string } : {}),
      ...(req?.user?.['role'] ? { role: req.user['role'] as string } : {}),
    };
  }

  private requireClinicContext(req?: ClinicAuthenticatedRequest): string {
    const clinicId = req?.clinicContext?.clinicId;
    if (!clinicId) {
      throw new NotFoundException('Clinic context is required');
    }
    return clinicId;
  }

  @Post('visits/:visitId/consultation-invoice')
  @Roles(Role.RECEPTIONIST, Role.CLINIC_ADMIN, Role.FINANCE_BILLING, Role.SUPER_ADMIN)
  // NOTE: 'billing:create' (not 'invoices:create') so RECEPTIONIST — which
  // has billing:create but not invoices:create in rbac.service.ts — can
  // reach this route. DOCTOR/ASSISTANT_DOCTOR have invoices:create but not
  // billing:create, so they currently pass @Roles here but will still get a
  // 403 from RbacGuard. Neither DOCTOR nor RECEPTIONIST holds both
  // permissions today, so a single @RequireResourcePermission cannot satisfy
  // every role @Roles allows; granting the missing permission to whichever
  // role(s) should actually call this route manually is a follow-up in
  // rbac.service.ts, which is out of scope for this change. In practice the
  // primary path (OPD registration auto-creating the invoice) goes through
  // PatientVisitsService calling BillingService directly and is unaffected.
  @RequireResourcePermission('billing', 'create')
  async createConsultationInvoice(
    @Param('visitId') visitId: string,
    @Body() dto: CreateConsultationInvoiceDto,
    @Request() req?: ClinicAuthenticatedRequest
  ) {
    const clinicId = this.requireClinicContext(req);
    const actor = this.buildVisitActor(req);

    const invoice = await this.billingService.ensureVisitConsultationInvoice(visitId, clinicId, {
      ...(dto.amount !== undefined ? { amount: dto.amount } : {}),
      ...(dto.discount !== undefined ? { discount: dto.discount } : {}),
      ...(dto.waive !== undefined ? { waive: dto.waive } : {}),
      actor,
    });

    if (dto.collect) {
      return this.billingService.recordInvoicePayment(invoice.id, clinicId, {
        method: dto.collect.method,
        ...(dto.collect.amount !== undefined ? { amount: dto.collect.amount } : {}),
        ...(dto.collect.transactionId ? { transactionId: dto.collect.transactionId } : {}),
        ...(dto.collect.note ? { note: dto.collect.note } : {}),
        actor,
      });
    }

    return { invoice };
  }

  @Post('invoices/:id/record-payment')
  @Roles(
    Role.RECEPTIONIST,
    Role.PHARMACIST,
    Role.CLINIC_ADMIN,
    Role.FINANCE_BILLING,
    Role.SUPER_ADMIN
  )
  @RequireResourcePermission('payments', 'create')
  async recordInvoicePayment(
    @Param('id') invoiceId: string,
    @Body() dto: RecordInvoicePaymentDto,
    @Request() req?: ClinicAuthenticatedRequest
  ) {
    const clinicId = this.requireClinicContext(req);
    const idempotency = parseIdempotencyKey(req?.headers?.['idempotency-key']);
    if (idempotency.kind === 'invalid') {
      throw new BadRequestException('Idempotency-Key header is malformed');
    }
    return this.billingService.recordInvoicePayment(invoiceId, clinicId, {
      method: dto.method,
      ...(dto.amount !== undefined ? { amount: dto.amount } : {}),
      ...(dto.transactionId ? { transactionId: dto.transactionId } : {}),
      ...(dto.note ? { note: dto.note } : {}),
      ...(idempotency.kind === 'valid' ? { idempotencyKey: idempotency.key } : {}),
      actor: this.buildVisitActor(req),
    });
  }

  @Get('patients/:patientId/bills')
  @Roles(
    Role.RECEPTIONIST,
    Role.PHARMACIST,
    Role.NURSE,
    Role.CLINIC_ADMIN,
    Role.FINANCE_BILLING,
    Role.SUPER_ADMIN,
    Role.PATIENT
  )
  // NOTE: 'invoices:read' (not 'billing:read') so PHARMACIST — which has
  // invoices:read but not billing:read in rbac.service.ts — can reach this
  // route too. NURSE has neither permission today; granting NURSE
  // 'invoices:read' (or 'billing:read') in rbac.service.ts is a follow-up
  // this task could not make (rbac.service.ts is out of scope here).
  @RequireResourcePermission('invoices', 'read')
  async getPatientBills(
    @Param('patientId') patientId: string,
    @Request() req?: ClinicAuthenticatedRequest,
    @Query('type') type?: string,
    @Query('status') status?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string
  ) {
    const clinicId = this.requireClinicContext(req);
    return this.billingService.getPatientBillHistory(
      patientId,
      clinicId,
      {
        ...(type ? { type } : {}),
        ...(status ? { status } : {}),
        ...(from ? { from } : {}),
        ...(to ? { to } : {}),
        ...(limit ? { limit: Number.parseInt(limit, 10) } : {}),
        ...(offset ? { offset: Number.parseInt(offset, 10) } : {}),
      },
      this.buildVisitActor(req)
    );
  }

  // ============ Payments ============

  // Staff / finance only. A patient pays through the gateway (`*/process-payment`), where the
  // amount and target are derived server-side; a caller-chosen amount / invoice / plan id on a
  // payment row would let a ₹1 gateway order settle a larger bill.
  @Post('payments')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.RECEPTIONIST, Role.FINANCE_BILLING)
  @RequireResourcePermission('payments', 'create')
  async createPayment(
    @Body() createPaymentDto: CreatePaymentDto,
    @Request() req?: ClinicAuthenticatedRequest
  ) {
    const role = req?.user?.['role'] as Role | undefined;
    const clinicId = req?.clinicContext?.clinicId;
    // Always persist the guard-validated clinic UUID (the body may carry the public clinic code).
    return this.billingService.createPayment(
      {
        ...createPaymentDto,
        ...(role !== Role.SUPER_ADMIN && clinicId ? { clinicId } : {}),
      },
      this.buildBillingAccessContext(req)
    );
  }

  @Get('payments/user/:userId')
  @Roles(
    Role.SUPER_ADMIN,
    Role.CLINIC_ADMIN,
    Role.FINANCE_BILLING,
    Role.PATIENT,
    Role.RECEPTIONIST,
    Role.NURSE,
    Role.PHARMACIST,
    Role.THERAPIST,
    Role.COUNSELOR,
    Role.LAB_TECHNICIAN,
    Role.SUPPORT_STAFF,
    Role.CLINIC_LOCATION_HEAD
  )
  @RequireResourcePermission('payments', 'read', { requireOwnership: true })
  @Cache({
    customKeyGenerator: billingScopedCacheKey('billing:payments:user', { perCaller: true }),
    ttl: 900, // 15 minutes
    tags: ['billing', 'payments', 'user:{userId}'],
    enableSWR: true,
    containsPHI: true,
  })
  @RateLimitAPI()
  async getUserPayments(
    @Param('userId') userId: string,
    @Request() req?: ClinicAuthenticatedRequest
  ) {
    const role = req?.user?.['role'];
    const requestingUserId = req?.user?.['sub'];
    // 🔒 TENANT ISOLATION: Use validated clinicId from guard context
    const clinicId = req?.clinicContext?.clinicId;
    return this.billingService.getUserPayments(userId, role, requestingUserId, clinicId);
  }

  @Get('payments/clinic')
  @Roles(
    Role.SUPER_ADMIN,
    Role.CLINIC_ADMIN,
    Role.FINANCE_BILLING,
    Role.RECEPTIONIST,
    Role.PHARMACIST
  )
  // 'invoices:read' (not 'payments:read') so PHARMACIST - which has invoices:read but not
  // payments:read - can reach this route without also gaining GET payments/:id. Every other
  // role listed here holds both permissions. PHARMACIST rows are scoped in the service.
  @RequireResourcePermission('invoices', 'read')
  @Cache({
    customKeyGenerator: billingScopedCacheKey('billing:payments:clinic', {
      queryKeys: PAYMENT_LIST_QUERY_KEYS,
    }),
    ttl: 300,
    tags: ['billing', 'payments', 'clinic:{clinicId}'],
    enableSWR: true,
  })
  async getClinicPayments(
    @Request() req?: ClinicAuthenticatedRequest,
    @Query('status') status?: string,
    @Query('revenueModel') revenueModel?: string,
    @Query('appointmentType') appointmentType?: string,
    @Query('provider') provider?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string
  ) {
    const clinicId = req?.clinicContext?.clinicId;
    if (!clinicId) {
      throw new NotFoundException('Clinic context is required');
    }

    const parsedStartDate = startDate ? new Date(startDate) : undefined;
    const parsedEndDate = endDate ? new Date(endDate) : undefined;
    if (startDate && Number.isNaN(parsedStartDate?.getTime())) {
      throw new BadRequestException('Invalid startDate');
    }
    if (endDate && Number.isNaN(parsedEndDate?.getTime())) {
      throw new BadRequestException('Invalid endDate');
    }

    const paymentProvider = this.parsePaymentProvider(provider);

    return this.billingService.getClinicPayments(
      clinicId,
      {
        ...(status ? { status } : {}),
        ...(parsedStartDate ? { startDate: parsedStartDate } : {}),
        ...(parsedEndDate ? { endDate: parsedEndDate } : {}),
        ...(revenueModel
          ? { revenueModel: revenueModel as 'APPOINTMENT' | 'SUBSCRIPTION' | 'OTHER' }
          : {}),
        ...(appointmentType ? { appointmentType } : {}),
        ...(paymentProvider ? { provider: paymentProvider } : {}),
      },
      req?.user?.role
    );
  }

  @Get('payments/ledger')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.FINANCE_BILLING)
  @RequireResourcePermission('payments', 'read')
  @Cache({
    customKeyGenerator: billingScopedCacheKey('billing:payments:ledger', {
      queryKeys: PAYMENT_LIST_QUERY_KEYS,
    }),
    ttl: 300,
    tags: ['billing', 'payments', 'ledger', 'clinic:{clinicId}'],
    enableSWR: true,
  })
  async getClinicPaymentLedger(
    @Request() req?: ClinicAuthenticatedRequest,
    @Query('status') status?: string,
    @Query('revenueModel') revenueModel?: string,
    @Query('appointmentType') appointmentType?: string,
    @Query('provider') provider?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string
  ) {
    const clinicId = req?.clinicContext?.clinicId;
    if (!clinicId) {
      throw new NotFoundException('Clinic context is required');
    }

    const parsedStartDate = startDate ? new Date(startDate) : undefined;
    const parsedEndDate = endDate ? new Date(endDate) : undefined;
    if (startDate && Number.isNaN(parsedStartDate?.getTime())) {
      throw new BadRequestException('Invalid startDate');
    }
    if (endDate && Number.isNaN(parsedEndDate?.getTime())) {
      throw new BadRequestException('Invalid endDate');
    }

    const paymentProvider = this.parsePaymentProvider(provider);

    return this.billingService.getLedgerEntriesForClinic(clinicId, {
      ...(status ? { status } : {}),
      ...(parsedStartDate ? { startDate: parsedStartDate } : {}),
      ...(parsedEndDate ? { endDate: parsedEndDate } : {}),
      ...(revenueModel
        ? { revenueModel: revenueModel as 'APPOINTMENT' | 'SUBSCRIPTION' | 'OTHER' }
        : {}),
      ...(appointmentType ? { appointmentType } : {}),
      ...(paymentProvider ? { provider: paymentProvider } : {}),
    });
  }

  @Get('payments/:id')
  @Roles(
    Role.SUPER_ADMIN,
    Role.CLINIC_ADMIN,
    Role.FINANCE_BILLING,
    Role.PATIENT,
    Role.RECEPTIONIST,
    Role.NURSE,
    Role.PHARMACIST,
    Role.THERAPIST,
    Role.COUNSELOR,
    Role.LAB_TECHNICIAN,
    Role.SUPPORT_STAFF,
    Role.CLINIC_LOCATION_HEAD
  )
  @RequireResourcePermission('payments', 'read')
  @Cache({
    customKeyGenerator: billingScopedCacheKey('billing:payment', { perCaller: true }),
    ttl: 1800, // 30 minutes
    tags: ['billing', 'payments', 'payment:{id}'],
    enableSWR: true,
    containsPHI: true,
  })
  async getPayment(@Param('id') id: string, @Request() req?: ClinicAuthenticatedRequest) {
    return this.billingService.getPayment(id, this.buildBillingAccessContext(req));
  }

  @Put('payments/:id')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.RECEPTIONIST, Role.FINANCE_BILLING)
  @RequireResourcePermission('payments', 'update')
  async updatePayment(
    @Param('id') id: string,
    @Body() updatePaymentDto: UpdatePaymentDto,
    @Request() req?: ClinicAuthenticatedRequest
  ) {
    return this.billingService.updatePayment(
      id,
      updatePaymentDto,
      this.buildBillingAccessContext(req)
    );
  }

  /**
   * Process refund for a payment
   */
  @Post('payments/:id/refund')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.FINANCE_BILLING)
  @RequireResourcePermission('payments', 'update')
  async refundPayment(
    @Param('id') paymentId: string,
    @Body() body: { amount?: number; reason?: string },
    @Query('provider') provider?: string,
    @Request() req?: ClinicAuthenticatedRequest
  ) {
    // 🔒 TENANT ISOLATION: Use validated clinicId from guard context
    const clinicId = req?.clinicContext?.clinicId;
    if (!clinicId) {
      throw new NotFoundException('Clinic context is required for refund');
    }

    const paymentProvider = this.parsePaymentProvider(provider);

    const result = await this.billingService.refundPayment(
      clinicId,
      paymentId,
      body.amount,
      body.reason,
      paymentProvider
    );
    return {
      success: result.success,
      refundId: result.refundId,
      amount: result.amount,
      status: result.status,
      message: result.success
        ? 'Refund processed successfully'
        : `Refund failed: ${result.error || 'Unknown error'}`,
    };
  }

  @Post('payments/:id/reconcile')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.FINANCE_BILLING)
  @RequireResourcePermission('payments', 'update')
  async reconcilePayment(
    @Param('id') paymentId: string,
    @Body() body?: { provider?: string },
    @Request() req?: ClinicAuthenticatedRequest
  ) {
    const clinicId = req?.clinicContext?.clinicId;
    if (!clinicId) {
      throw new NotFoundException('Clinic context is required for payment reconciliation');
    }

    const paymentProvider = this.parsePaymentProvider(body?.provider);

    return this.billingService.reconcilePaymentForClinic(clinicId, paymentId, paymentProvider);
  }

  /**
   * Manual recovery reconciliation for a single appointment, used when a
   * provider payment succeeded but the automated webhook was missed or
   * rejected and the appointment has since auto-expired. Unlike
   * `payments/:id/reconcile`, this works even when no local Payment record
   * exists yet and does not require the appointment's payment window to
   * still be open — it independently re-verifies with the payment provider
   * before changing anything.
   */
  @Post('appointments/:appointmentId/manual-reconcile')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.FINANCE_BILLING)
  @RequireResourcePermission('payments', 'update')
  async manualReconcileAppointmentPayment(
    @Param('appointmentId') appointmentId: string,
    @Body() body?: { provider?: string; orderId?: string; transactionId?: string },
    @Request() req?: ClinicAuthenticatedRequest
  ) {
    const clinicId = req?.clinicContext?.clinicId;
    if (!clinicId) {
      throw new NotFoundException('Clinic context is required for payment reconciliation');
    }
    const actorUserId = (req?.user?.['sub'] as string | undefined) || 'unknown';

    const paymentProvider = this.parsePaymentProvider(body?.provider);

    return this.billingService.manualReconcileAppointmentPayment(
      clinicId,
      appointmentId,
      actorUserId,
      {
        ...(paymentProvider ? { provider: paymentProvider } : {}),
        ...(body?.orderId ? { orderId: body.orderId } : {}),
        ...(body?.transactionId ? { transactionId: body.transactionId } : {}),
      }
    );
  }

  // ============ Analytics ============

  @Get('analytics/revenue')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.FINANCE_BILLING)
  @RequireResourcePermission('reports', 'read')
  @Cache({
    customKeyGenerator: billingScopedCacheKey('billing:analytics:revenue', {
      queryKeys: ['startDate', 'endDate'],
    }),
    ttl: 300, // 5 minutes (analytics change frequently)
    tags: ['billing', 'analytics', 'revenue', 'clinic:{clinicId}'],
    enableSWR: true,
  })
  @RateLimitAPI()
  async getClinicRevenue(
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Request() req?: ClinicAuthenticatedRequest
  ) {
    // 🔒 TENANT ISOLATION: Use validated clinicId from guard context
    const clinicId = req?.clinicContext?.clinicId;
    if (!clinicId) {
      throw new NotFoundException('Clinic context is required for revenue analytics');
    }
    const role = req?.user?.['role'];
    const userId = req?.user?.['sub'];
    return this.billingService.getClinicRevenue(
      clinicId,
      startDate ? new Date(startDate) : undefined,
      endDate ? new Date(endDate) : undefined,
      role,
      userId
    );
  }

  @Get('analytics/subscriptions')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN)
  @RequireResourcePermission('reports', 'read')
  @Cache({
    customKeyGenerator: billingScopedCacheKey('billing:analytics:subscriptions'),
    ttl: 300, // 5 minutes (analytics change frequently)
    tags: ['billing', 'analytics', 'subscriptions', 'clinic:{clinicId}'],
    enableSWR: true,
  })
  @RateLimitAPI()
  async getSubscriptionMetrics(@Request() req?: ClinicAuthenticatedRequest) {
    // 🔒 TENANT ISOLATION: Use validated clinicId from guard context
    const clinicId = req?.clinicContext?.clinicId;
    if (!clinicId) {
      throw new NotFoundException('Clinic context is required for subscription metrics');
    }
    const role = req?.user?.['role'];
    const userId = req?.user?.['sub'];
    return this.billingService.getSubscriptionMetrics(clinicId, role, userId);
  }

  // ============ Subscription Appointments ============

  /**
   * Check if appointment can be booked with subscription
   * Supports both basic and detailed responses via query parameter
   */
  @Get('subscriptions/:id/coverage')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.FINANCE_BILLING, Role.RECEPTIONIST, Role.PATIENT)
  @RequireResourcePermission('subscriptions', 'read')
  @Cache({
    customKeyGenerator: billingScopedCacheKey('billing:subscription:coverage', {
      perCaller: true,
      queryKeys: ['appointmentType', 'detailed'],
    }),
    ttl: 300, // 5 minutes
    tags: ['billing', 'subscriptions', 'subscription:{id}'],
    enableSWR: true,
  })
  async checkAppointmentCoverage(
    @Param('id') subscriptionId: string,
    @Query('appointmentType') appointmentType?: string,
    @Query('detailed') detailed?: string,
    @Request() req?: ClinicAuthenticatedRequest
  ) {
    // Ownership/clinic gate: a patient may only inspect their own plan's coverage, staff only
    // their clinic's. (The coverage helpers below read the row without any requester.)
    await this.billingService.getSubscription(subscriptionId, this.buildBillingAccessContext(req));

    // If detailed=true, return detailed coverage info
    if (detailed === 'true') {
      return this.billingService.checkAppointmentCoverage(subscriptionId, appointmentType || '');
    }
    // Otherwise return basic coverage info
    return this.billingService.canBookAppointment(subscriptionId, appointmentType);
  }

  @Post('subscriptions/:subscriptionId/book-appointment/:appointmentId')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.RECEPTIONIST, Role.PATIENT)
  @RequireResourcePermission('subscriptions', 'create')
  async bookAppointmentWithSubscription(
    @Param('subscriptionId') subscriptionId: string,
    @Param('appointmentId') appointmentId: string,
    @Request() req?: ClinicAuthenticatedRequest
  ) {
    const requester = {
      ...(req?.user?.['sub'] ? { userId: req.user['sub'] } : {}),
      ...(req?.user?.['role'] ? { role: req.user['role'] } : {}),
      ...(req?.clinicContext?.clinicId ? { clinicId: req.clinicContext.clinicId } : {}),
    };
    await this.billingService.bookAppointmentWithSubscription(
      subscriptionId,
      appointmentId,
      requester
    );
    return { message: 'Appointment booked with subscription' };
  }

  @Post('subscriptions/:subscriptionId/book-inperson')
  @Roles(Role.PATIENT, Role.RECEPTIONIST, Role.CLINIC_ADMIN, Role.SUPER_ADMIN)
  @RequireResourcePermission('subscriptions', 'create')
  async bookInPersonAppointmentWithSubscription(
    @Param('subscriptionId') subscriptionId: string,
    @Body() body: CreateInPersonSubscriptionAppointmentDto,
    @Request() req: ClinicAuthenticatedRequest
  ) {
    const clinicId = req.clinicContext?.clinicId;
    const userId = req.user?.['sub'];
    const role = req.user?.['role'] || Role.PATIENT;

    if (!clinicId || !userId) {
      throw new BadRequestException('Clinic context and authenticated user are required');
    }

    if ((body.type || AppointmentType.IN_PERSON) !== AppointmentType.IN_PERSON) {
      throw new BadRequestException('This endpoint only supports IN_PERSON appointments');
    }

    const result = await this.getAppointmentsService().createAppointment(
      {
        ...body,
        type: AppointmentType.IN_PERSON,
      },
      userId,
      clinicId,
      role,
      {
        skipInPersonSubscriptionAutoLink: true,
      }
    );

    if (!result.success || !result.data) {
      // Include both error code and detailed violation message for better UX
      const errorMessage = result.message
        ? `${result.error}: ${result.message}`
        : result.error || 'Failed to create appointment';
      throw new BadRequestException(errorMessage);
    }

    const appointmentId = result.data['id'] as string;
    if (!appointmentId) {
      throw new BadRequestException('Created appointment missing ID');
    }

    try {
      await this.billingService.bookAppointmentWithSubscription(subscriptionId, appointmentId, {
        userId,
        role,
        clinicId,
      });
      return {
        success: true,
        appointment: redactAppointmentResponse(result.data, role),
        message: 'In-person appointment booked and linked to subscription',
      };
    } catch (linkError) {
      // Compensating rollback: cancel appointment if subscription link fails
      await this.getAppointmentsService().cancelAppointment(
        appointmentId,
        'Auto-cancelled: failed to link active subscription',
        userId,
        clinicId,
        role
      );
      throw linkError;
    }
  }

  @Post('appointments/:appointmentId/cancel-subscription')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.RECEPTIONIST, Role.PATIENT)
  @RequireResourcePermission('subscriptions', 'update')
  async cancelSubscriptionAppointment(
    @Param('appointmentId') appointmentId: string,
    @Request() req?: ClinicAuthenticatedRequest
  ) {
    await this.billingService.cancelSubscriptionAppointment(
      appointmentId,
      this.buildBillingAccessContext(req)
    );
    return { message: 'Subscription appointment cancelled, quota restored' };
  }

  @Get('subscriptions/user/:userId/active')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.FINANCE_BILLING, Role.RECEPTIONIST, Role.PATIENT)
  @RequireResourcePermission('subscriptions', 'read', { requireOwnership: true })
  @Cache({
    customKeyGenerator: billingScopedCacheKey('billing:subscription:active:user', {
      perCaller: true,
      queryKeys: ['clinicId'],
    }),
    ttl: 1800, // 30 minutes
    tags: ['billing', 'subscriptions', 'user:{userId}'],
    enableSWR: true,
    containsPHI: true,
  })
  @RateLimitAPI()
  async getActiveUserSubscription(
    @Param('userId') userId: string,
    @Query('clinicId') clinicId?: string,
    @Request() req?: ClinicAuthenticatedRequest
  ) {
    // The guard-validated clinic wins over the client-supplied ?clinicId (which may be a clinic
    // code or another clinic's id); the query value is only used when there is no guard clinic.
    const resolvedClinicId = req?.clinicContext?.clinicId || clinicId || undefined;
    return this.billingService.getActiveUserSubscription(
      userId,
      resolvedClinicId,
      this.buildBillingAccessContext(req)
    );
  }

  @Get('subscriptions/:id/usage-stats')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.FINANCE_BILLING, Role.RECEPTIONIST, Role.PATIENT)
  @RequireResourcePermission('subscriptions', 'read')
  @Cache({
    customKeyGenerator: billingScopedCacheKey('billing:subscription:usage', { perCaller: true }),
    ttl: 300, // 5 minutes
    tags: ['billing', 'subscriptions', 'subscription:{id}'],
    enableSWR: true,
    containsPHI: true,
  })
  @RateLimitAPI()
  async getSubscriptionUsageStats(
    @Param('id') subscriptionId: string,
    @Request() req?: ClinicAuthenticatedRequest
  ) {
    return this.billingService.getSubscriptionUsageStats(
      subscriptionId,
      this.buildBillingAccessContext(req)
    );
  }

  @Post('subscriptions/:id/reset-quota')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN)
  @RequireResourcePermission('subscriptions', 'update')
  async resetSubscriptionQuota(
    @Param('id') subscriptionId: string,
    @Request() req?: ClinicAuthenticatedRequest
  ) {
    await this.billingService.resetSubscriptionQuota(
      subscriptionId,
      this.buildBillingAccessContext(req)
    );
    return { message: 'Subscription quota reset' };
  }

  // ============ Invoice PDF & WhatsApp ============

  @Post('invoices/:id/generate-pdf')
  @Roles(
    Role.SUPER_ADMIN,
    Role.CLINIC_ADMIN,
    Role.RECEPTIONIST,
    Role.PHARMACIST,
    Role.FINANCE_BILLING
  )
  @RequireResourcePermission('invoices', 'read')
  async generateInvoicePDF(
    @Param('id') invoiceId: string,
    @Request() req?: ClinicAuthenticatedRequest
  ) {
    // Clinic/ownership gate before any work is queued for this invoice id.
    const invoice = await this.billingService.getInvoice(
      invoiceId,
      this.buildBillingAccessContext(req)
    );
    // Product rule: a receipt PDF exists only once the invoice is paid.
    assertReceiptAvailable(invoice?.status);
    await this.queueService.addJob(
      JobType.INVOICE_PDF,
      'generate_pdf',
      { invoiceId },
      { priority: JobPriorityLevel.NORMAL }
    );
    return { message: 'Invoice PDF generation triggered successfully' };
  }

  @Post('invoices/:id/send-whatsapp')
  // Billing desk and front desk send receipts too; getInvoice() below pins the invoice to the
  // caller's clinic.
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.FINANCE_BILLING, Role.RECEPTIONIST)
  @RequireResourcePermission('invoices', 'read')
  async sendReceiptViaWhatsApp(
    @Param('id') invoiceId: string,
    @Request() req?: ClinicAuthenticatedRequest
  ) {
    const invoice = await this.billingService.getInvoice(
      invoiceId,
      this.buildBillingAccessContext(req)
    );
    // 409 for an unpaid bill: use POST /billing-ops/invoices/:id/reminders for those.
    assertWhatsAppReceiptAllowed(invoice?.status);
    const success = await this.billingService.sendReceiptViaWhatsApp(invoiceId);
    if (!success) {
      // The provider (or the patient's number) refused it: a clear failure, never 201 success:false.
      throw new BadGatewayException({
        statusCode: HttpStatus.BAD_GATEWAY,
        code: 'WHATSAPP_SEND_FAILED',
        message: 'WhatsApp could not be sent — share the PDF instead',
      });
    }
    return { message: 'Receipt sent via WhatsApp successfully', success };
  }

  /**
   * Patient-facing PDF download: renders the receipt from the current invoice data and sends
   * it straight back (nothing is stored, so any replica can answer).
   */
  @Get(['invoices/:id/pdf-download', 'invoices/:id/download'])
  @Roles(
    Role.SUPER_ADMIN,
    Role.CLINIC_ADMIN,
    Role.FINANCE_BILLING,
    Role.RECEPTIONIST,
    Role.PATIENT,
    Role.PHARMACIST
  )
  @RequireResourcePermission('invoices', 'read')
  async downloadInvoicePDFById(
    @Param('id') invoiceId: string,
    @Res() res: FastifyReply,
    @Request() req?: ClinicAuthenticatedRequest
  ) {
    const accessContext = this.buildBillingAccessContext(req);
    const invoice = (await this.billingService.getInvoice(
      invoiceId,
      accessContext
    )) as unknown as Record<string, unknown> | null;

    if (!invoice) {
      throw new NotFoundException('Invoice not found');
    }
    // Product rule: a receipt PDF exists only once the invoice is paid.
    assertReceiptAvailable(invoice['status'] as string | undefined);

    const pdfData = await this.billingService.buildInvoicePDFData(invoiceId, accessContext);
    const pdf = await this.invoicePDFService.renderInvoicePDF(pdfData);

    const invoiceNumber = (invoice['invoiceNumber'] as string | null | undefined) || invoiceId;
    res.type('application/pdf');
    res.header('Content-Disposition', `attachment; filename="invoice-${invoiceNumber}.pdf"`);
    return res.send(pdf);
  }

  /**
   * The link sent with a receipt (`pdfUrl`). Serves the stored PDF from S3, so it works on
   * every replica and survives deploys. A link whose PDF is no longer stored (made before PDFs
   * went to S3, when they lived on one container's disk) is answered with a fresh rendering of
   * the same invoice instead of a 404.
   */
  @Get('invoices/download/:fileName')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.FINANCE_BILLING, Role.RECEPTIONIST, Role.PATIENT)
  @RequireResourcePermission('invoices', 'read')
  async downloadInvoice(
    @Param('fileName') fileName: string,
    @Res() res: FastifyReply,
    @Request() req?: ClinicAuthenticatedRequest
  ) {
    // Resolve the invoice from the file name and apply the same ownership / clinic check as
    // reading the invoice itself (before any storage is touched).
    const accessContext = this.buildBillingAccessContext(req);
    const invoiceId = await this.billingService.assertInvoiceFileAccess(fileName, accessContext);

    const pdf =
      (await this.invoicePDFService.getStoredInvoicePDF(fileName)) ??
      (await this.invoicePDFService.renderInvoicePDF(
        await this.billingService.buildInvoicePDFData(invoiceId, accessContext)
      ));

    res.type('application/pdf');
    res.header('Content-Disposition', `attachment; filename="${path.basename(fileName)}"`);
    return res.send(pdf);
  }

  @Post('subscriptions/:id/send-confirmation')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN)
  @RequireResourcePermission('subscriptions', 'read')
  async sendSubscriptionConfirmation(
    @Param('id') subscriptionId: string,
    @Request() req?: ClinicAuthenticatedRequest
  ) {
    await this.billingService.getSubscription(subscriptionId, this.buildBillingAccessContext(req));
    await this.billingService.sendSubscriptionConfirmation(subscriptionId);
    return { message: 'Subscription confirmation sent successfully' };
  }

  // ============ Payment Processing ============

  /**
   * Process subscription payment (monthly for in-person appointments)
   */
  @Post('subscriptions/:id/process-payment')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.FINANCE_BILLING, Role.PATIENT)
  @RequireResourcePermission('payments', 'create')
  async processSubscriptionPayment(
    @Param('id') subscriptionId: string,
    @Request() req?: ClinicAuthenticatedRequest
  ) {
    return this.runIdempotent(req, 'subscriptions/process-payment', subscriptionId, async () => {
      const result = await this.billingService.processSubscriptionPayment(
        subscriptionId,
        undefined,
        this.buildBillingAccessContext(req)
      );
      if (result.alreadyPaid) {
        return {
          success: true,
          invoice: result.invoice,
          alreadyPaid: true,
          message: 'This plan is free - no payment needed.',
        };
      }
      return {
        success: true,
        invoice: result.invoice,
        paymentIntent: result.paymentIntent,
        message: 'Payment intent created successfully. Redirect user to payment gateway.',
      };
    });
  }

  /**
   * Desk fallback for a plan purchase: returns the plan bill reception collects cash / UPI-at-
   * desk against (the open bill of the period, taken over from the online window, or a new
   * desk-raised bill). Settle it with POST /billing/invoices/:id/record-payment, which starts the
   * plan. No gateway order is opened. Staff only, own clinic only.
   */
  @Post('subscriptions/:id/desk-invoice')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.FINANCE_BILLING, Role.RECEPTIONIST)
  @RequireResourcePermission('payments', 'create')
  async openDeskPlanInvoice(
    @Param('id') subscriptionId: string,
    @Request() req?: ClinicAuthenticatedRequest
  ) {
    const access = this.buildBillingAccessContext(req);
    if (access.role !== Role.SUPER_ADMIN) {
      this.requireClinicContext(req);
    }
    const result = await this.billingService.openDeskPlanInvoice(
      subscriptionId,
      access,
      this.buildVisitActor(req)
    );
    return { success: true, invoice: result.invoice, reused: result.reused };
  }

  /**
   * Payment-intent creation honours an `Idempotency-Key` header: a retry with the same key gets
   * the first response instead of opening another gateway order (see idempotency-key.util).
   */
  private runIdempotent<T>(
    req: ClinicAuthenticatedRequest | undefined,
    route: string,
    resourceId: string,
    run: () => Promise<T>
  ): Promise<T> {
    const userId = req?.user?.['sub'] ?? req?.user?.['id'];
    return this.billingService.runIdempotentPaymentIntent(
      {
        userId: typeof userId === 'string' ? userId : undefined,
        route,
        resourceId,
        idempotencyKey: req?.headers?.['idempotency-key'],
      },
      run
    );
  }

  private buildBillingAccessContext(req?: ClinicAuthenticatedRequest) {
    const userId = req?.user?.['sub'] ?? req?.user?.['id'];
    const role = req?.user?.['role'];
    const clinicId = req?.clinicContext?.clinicId;

    return {
      ...(userId ? { userId } : {}),
      ...(role ? { role } : {}),
      ...(clinicId ? { clinicId } : {}),
    };
  }

  /**
   * Process per-appointment payment (for video appointments)
   */
  @Post('appointments/:id/process-payment')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.FINANCE_BILLING, Role.PATIENT)
  @RequireResourcePermission('payments', 'create')
  async processAppointmentPayment(
    @Param('id') appointmentId: string,
    @Body() body: { appointmentType: 'VIDEO_CALL' | 'IN_PERSON' | 'HOME_VISIT' },
    @Request() req?: ClinicAuthenticatedRequest
  ) {
    return this.runIdempotent(req, 'appointments/process-payment', appointmentId, async () => {
      const result = await this.billingService.processAppointmentPayment(
        appointmentId,
        body.appointmentType,
        undefined,
        this.buildBillingAccessContext(req)
      );
      return {
        success: true,
        invoice: result.invoice,
        paymentIntent: result.paymentIntent,
        message: 'Payment intent created successfully. Redirect user to payment gateway.',
      };
    });
  }

  @Post('invoices/:id/process-payment')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.FINANCE_BILLING, Role.PATIENT, Role.RECEPTIONIST)
  @RequireResourcePermission('payments', 'create')
  async processInvoicePayment(
    @Param('id') invoiceId: string,
    @Request() req?: ClinicAuthenticatedRequest
  ) {
    return this.runIdempotent(req, 'invoices/process-payment', invoiceId, async () => {
      const result = await this.billingService.processInvoicePayment(
        invoiceId,
        undefined,
        this.buildBillingAccessContext(req)
      );
      return {
        success: true,
        invoice: result.invoice,
        paymentIntent: result.paymentIntent,
        message: 'Invoice payment intent created successfully. Redirect user to payment gateway.',
      };
    });
  }

  /**
   * Sends the patient a Cashfree payment link for an unpaid invoice (Cashfree sends the request
   * by SMS and WhatsApp, and email when on file): the fallback when the in-app checkout cannot
   * complete.
   */
  @Post('invoices/:id/payment-link')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.FINANCE_BILLING, Role.PATIENT, Role.RECEPTIONIST)
  @RequireResourcePermission('payments', 'create')
  @RateLimitAPI({ points: 5, duration: 600 })
  async sendInvoicePaymentLink(
    @Param('id') invoiceId: string,
    @Request() req?: ClinicAuthenticatedRequest
  ) {
    const result = await this.billingService.sendInvoicePaymentLink(
      invoiceId,
      this.buildBillingAccessContext(req)
    );
    return {
      success: true,
      sms: result.sms,
      whatsapp: result.whatsapp,
      email: result.email,
      expiresAt: result.expiresAt,
      message: 'Payment link sent.',
    };
  }

  @Get('appointments/:id/payout-status')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.FINANCE_BILLING)
  @RequireResourcePermission('payments', 'read')
  async getAppointmentPayoutStatus(
    @Param('id') appointmentId: string,
    @Request() req?: ClinicAuthenticatedRequest
  ) {
    const clinicId = req?.clinicContext?.clinicId;
    if (!clinicId) {
      throw new NotFoundException('Clinic context is required for payout status');
    }
    return this.billingService.getAppointmentPayoutStatus(
      appointmentId,
      clinicId,
      this.buildBillingAccessContext(req)
    );
  }

  @Post('appointments/:id/release-payout')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.FINANCE_BILLING)
  @RequireResourcePermission('payments', 'update')
  async releaseAppointmentPayout(
    @Param('id') appointmentId: string,
    @Request() req?: ClinicAuthenticatedRequest
  ) {
    const clinicId = req?.clinicContext?.clinicId;
    const initiatedBy = req?.user?.['sub'] || 'system';
    if (!clinicId) {
      throw new NotFoundException('Clinic context is required for payout release');
    }
    return this.billingService.releasePayoutForAppointment(appointmentId, clinicId, initiatedBy);
  }

  // ============ Clinic Expenses ============

  @Post('expenses')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.FINANCE_BILLING)
  @RequireResourcePermission('billing', 'create')
  async createExpense(@Body() dto: CreateClinicExpenseDto, @Request() req: AuthenticatedRequest) {
    const userId = req.user?.['sub'] as string;
    return this.billingService.createClinicExpense(dto, userId);
  }

  @Get('expenses')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.FINANCE_BILLING)
  @RequireResourcePermission('billing', 'read')
  async getExpenses(@Request() req: ClinicAuthenticatedRequest) {
    // 🔒 TENANT ISOLATION: Use validated clinicId from guard context
    const clinicId = req.clinicContext?.clinicId;
    if (!clinicId) throw new NotFoundException('Clinic context required');
    return this.billingService.getClinicExpenses(clinicId);
  }

  @Delete('expenses/:id')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.FINANCE_BILLING)
  @RequireResourcePermission('billing', 'delete')
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteExpense(@Param('id') id: string, @Request() req: ClinicAuthenticatedRequest) {
    // 🔒 TENANT ISOLATION: Use validated clinicId from guard context
    const clinicId = req.clinicContext?.clinicId;
    if (!clinicId) throw new NotFoundException('Clinic context required');
    await this.billingService.deleteClinicExpense(id, clinicId);
  }

  // ============ Insurance Claims ============

  @Post('insurance-claims')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.FINANCE_BILLING, Role.PATIENT)
  @RequireResourcePermission('billing', 'create')
  async createInsuranceClaim(
    @Body() dto: CreateInsuranceClaimDto,
    @Request() req: ClinicAuthenticatedRequest
  ) {
    // The clinic always comes from the guard context, never from the body. A PATIENT can only
    // file a claim for THEMSELVES (ownership enforced in the service).
    const requester = this.buildBillingAccessContext(req);
    if (!requester.clinicId) throw new NotFoundException('Clinic context required');
    return this.billingService.createInsuranceClaim(dto, requester);
  }

  @Patch('insurance-claims/:id')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.FINANCE_BILLING)
  @RequireResourcePermission('billing', 'update')
  async updateInsuranceClaim(
    @Param('id') id: string,
    @Body() dto: UpdateInsuranceClaimDto,
    @Request() req: ClinicAuthenticatedRequest
  ) {
    // 🔒 TENANT ISOLATION: Use validated clinicId from guard context
    const clinicId = req.clinicContext?.clinicId;
    if (!clinicId) throw new NotFoundException('Clinic context required');
    return this.billingService.updateInsuranceClaimStatus(id, dto, clinicId);
  }

  @Get('insurance-claims')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.FINANCE_BILLING, Role.PATIENT)
  @RequireResourcePermission('billing', 'read')
  async getInsuranceClaims(@Request() req: ClinicAuthenticatedRequest) {
    // 🔒 TENANT ISOLATION: Use validated clinicId from guard context
    const clinicId = req.clinicContext?.clinicId;
    if (!clinicId) throw new NotFoundException('Clinic context required');
    // A PATIENT only ever receives their own claims (filtered in the service).
    return this.billingService.getInsuranceClaims(clinicId, this.buildBillingAccessContext(req));
  }

  @Delete('insurance-claims/:id')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.FINANCE_BILLING)
  @RequireResourcePermission('billing', 'delete')
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteInsuranceClaim(@Param('id') id: string, @Request() req: ClinicAuthenticatedRequest) {
    // 🔒 TENANT ISOLATION: Use validated clinicId from guard context
    const clinicId = req.clinicContext?.clinicId;
    if (!clinicId) throw new NotFoundException('Clinic context required');
    await this.billingService.deleteInsuranceClaim(id, clinicId);
  }

  @Get('dashboard/financial-stats')
  @Roles(Role.SUPER_ADMIN, Role.CLINIC_ADMIN, Role.FINANCE_BILLING)
  @RequireResourcePermission('reports', 'read')
  async getFinancialStats(@Request() req: ClinicAuthenticatedRequest) {
    // 🔒 TENANT ISOLATION: Use validated clinicId from guard context
    const clinicId = req.clinicContext?.clinicId;
    if (!clinicId) throw new NotFoundException('Clinic context required');
    return this.billingService.getStats(clinicId);
  }
}
