import { ExchangeRateService } from '../../hr/services/exchange-rate.service';
import { subscriptionExpiry } from '../../../common/utils/subscription-expiry.util';
import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { User, UserDocument } from '../../auth/schemas/user.schema';
import { UpdateTenantProfileDto } from '../dtos/tenant.dto';
import {
  UserType,
  AccountStatus,
} from '../../../common/interfaces/user-role.enum';
import { EmailService } from '../../../common/utils/mailing/email.service';
import {
  SubscriptionPlanConfig,
  SubscriptionPlanDocument,
  PlatformModule,
  PlatformModuleDocument,
} from 'src/modules/super_admin/schemas';
import { Employee, EmployeeDocument } from 'src/modules/hr/schemas';
import {
  ClientProfileRecord,
  ClientProfileDocument,
} from '../schemas/client-profile.schema';
import { Risk, RiskDocument } from '../../grc/risk/schemas/risk.schema';
import {
  Incident,
  IncidentDocument,
} from '../../grc/risk/schemas/incident.schema';
import {
  ComplianceObligation,
  ComplianceObligationDocument,
  ObligationStatus,
  regulatorDisplayName,
} from '../../grc/compliance/schemas/obligation.schema';
import {
  Deal,
  DealDocument,
  DealStatus,
} from '../../grc/deals/schemas/deal.schema';
import {
  Mandate,
  MandateDocument_,
  MandateStage,
} from '../../crm/projects/schemas/mandate.schema';
import {
  Task,
  TaskDocument_,
  TaskStatus,
} from '../../crm/projects/schemas/task.schema';
import {
  Ticket,
  TicketDocument,
  TicketStatus,
} from '../../crm/projects/schemas/ticket.schema';
import {
  Invoice,
  InvoiceDocument,
  InvoiceStage,
} from '../../crm/finance/schemas/invoice.schema';
import {
  LeaveRequest,
  LeaveRequestDocument,
  LeaveStatus,
} from '../../hr/schemas/leave-request.schema';
import {
  TimeEntry,
  TimeEntryDocument,
  TimesheetStatus,
} from '../../crm/projects/schemas/time-entry.schema';
import {
  RiskStatus,
  ControlEffectiveness,
} from '../../grc/risk/schemas/risk.schema';
import { IncidentStatus } from '../../grc/risk/schemas/incident.schema';
import {
  Deficiency,
  DeficiencyDocument,
  DefStatus,
} from '../../grc/risk/schemas/control.schema';
import { HealthScoreService } from '../../grc/health-score/health-score.service';

// Role hierarchy — members can only assign roles below their own level
const ROLE_HIERARCHY: Record<string, number> = {
  tenant_owner: 5,
  tenant_admin: 4,
  tenant_manager: 3,
  tenant_compliance: 2,
  tenant_finance: 2,
  tenant_support: 1,
};

@Injectable()
export class TenantService {
  constructor(
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    @InjectModel(SubscriptionPlanConfig.name)
    private readonly planModel: Model<SubscriptionPlanDocument>,
    @InjectModel('TenantSubscription')
    private readonly subscriptionModel: Model<any>,
    @InjectModel(PlatformModule.name)
    private readonly moduleModel: Model<PlatformModuleDocument>,
    @InjectModel(Employee.name)
    private readonly employeeModel: Model<EmployeeDocument>,
    @InjectModel(ClientProfileRecord.name)
    private readonly clientProfileModel: Model<ClientProfileDocument>,
    @InjectModel(Risk.name)
    private readonly riskModel: Model<RiskDocument>,
    @InjectModel(Incident.name)
    private readonly incidentModel: Model<IncidentDocument>,
    @InjectModel(ComplianceObligation.name)
    private readonly obligationModel: Model<ComplianceObligationDocument>,
    @InjectModel(Deficiency.name)
    private readonly deficiencyModel: Model<DeficiencyDocument>,
    @InjectModel(Deal.name)
    private readonly dealModel: Model<DealDocument>,
    @InjectModel(Mandate.name)
    private readonly mandateModel: Model<MandateDocument_>,
    @InjectModel(Task.name)
    private readonly taskModel: Model<TaskDocument_>,
    @InjectModel(Ticket.name)
    private readonly ticketModel: Model<TicketDocument>,
    @InjectModel(Invoice.name)
    private readonly invoiceModel: Model<InvoiceDocument>,
    @InjectModel(LeaveRequest.name)
    private readonly leaveModel: Model<LeaveRequestDocument>,
    @InjectModel(TimeEntry.name)
    private readonly timeEntryModel: Model<TimeEntryDocument>,
    private readonly mailService: EmailService,
    private readonly healthScoreService: HealthScoreService,
    private readonly exchangeRates: ExchangeRateService,
  ) {}

  // ═══════════════════════════════════════════════════════════
  // DASHBOARD
  // ═══════════════════════════════════════════════════════════

  async getDashboard(tenantId: string) {
    const tId = new Types.ObjectId(tenantId);
    const now = new Date();
    const startOfWeek = new Date(now);
    startOfWeek.setDate(now.getDate() - now.getDay());
    startOfWeek.setHours(0, 0, 0, 0);

    const [
      teamByRole,
      subscription,
      recentMembers,
      totalTeam,
      activeTeam,
      // ── HR stats ──────────────────────────────────────────
      totalEmployees,
      activeEmployees,
      seatsUsed,
      employeesByClient,
      hrRecentJoins,
      // ── KYC / AML ───────────────────────────────────────────
      kycTotal,
      kycApproved,
      kycHighRisk,
      pendingKyc,
      // ── GRC ───────────────────────────────────────────────
      openRisks,
      openIncidents,
      overdueObligations,
      openDeficiencies,
      liveDeals,
      dealsWon,
      // ── CRM ───────────────────────────────────────────────
      activeMandates,
      openTasks,
      tasksDone,
      tasksTotal,
      overdueInvoices,
      openInvoices,
      paidInvoices,
      openTickets,
      // ── HR: leave ─────────────────────────────────────────
      pendingLeave,
      // ── Delivery pulse ──────────────────────────────────────
      weeklyTimeEntries,
      recentTimeEntries,
    ] = await Promise.all([
      // Existing team queries
      this.userModel.aggregate([
        { $match: { userType: UserType.TENANT, tenantId: tId } },
        { $unwind: '$roles' },
        { $group: { _id: '$roles', count: { $sum: 1 } } },
      ]),
      this.subscriptionModel
        .findOne({ tenantId: tId })
        .select(
          'plan status activeModules trialEndsAt currentPeriodEnd maxUsersOverride',
        )
        .lean(),
      this.userModel
        .find({ userType: UserType.TENANT, tenantId: tId })
        .select('firstName lastName email roles status createdAt')
        .sort({ createdAt: -1 })
        .limit(5)
        .lean(),
      this.userModel.countDocuments({
        userType: UserType.TENANT,
        tenantId: tId,
      }),
      this.userModel.countDocuments({
        userType: UserType.TENANT,
        tenantId: tId,
        status: AccountStatus.ACTIVE,
      }),

      // HR queries
      this.employeeModel.countDocuments({ tenantId: tId }),
      this.employeeModel.countDocuments({
        tenantId: tId,
        employmentStatus: 'active',
      }),
      // Live seat count for the plan's user limit — anyone not
      // terminated/resigned still occupies a seat (active, probation,
      // on_leave, suspended), matching EmployeeService#enforceUserLimit
      // and the super-admin tenant list's own userCount. Deliberately
      // not the same as `activeEmployees` above, which is the literal
      // "active" status dashboard stat, not a billing seat count.
      this.employeeModel.countDocuments({
        tenantId: tId,
        employmentStatus: { $nin: ['terminated', 'resigned'] },
      }),
      this.employeeModel.aggregate([
        { $match: { tenantId: tId, employmentStatus: 'active' } },
        { $group: { _id: '$clientId', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
        { $limit: 5 },
      ]),
      this.employeeModel
        .find({
          tenantId: tId,
          employmentStatus: { $nin: ['terminated', 'resigned'] },
        })
        .sort({ createdAt: -1 })
        .limit(5)
        .select('firstName lastName jobTitle department clientId startDate')
        .lean(),

      // ── KYC / AML ──────────────────────────────────────────
      this.clientProfileModel.countDocuments({ tenantId: tId }),
      this.clientProfileModel.countDocuments({
        tenantId: tId,
        kycStatus: 'approved',
      }),
      this.clientProfileModel.countDocuments({
        tenantId: tId,
        riskLevel: 'high',
      }),
      this.clientProfileModel
        .find({ tenantId: tId, kycStatus: { $ne: 'approved' } })
        .populate('userId', 'firstName lastName businessName')
        .populate('assignedTo', 'firstName lastName')
        .sort({ updatedAt: -1 })
        .limit(5)
        .select('userId kycStatus riskLevel assignedTo updatedAt')
        .lean(),

      // ── GRC: risk register ────────────────────────────────
      this.riskModel
        .find({ tenantId: tId, status: { $ne: RiskStatus.CLOSED } })
        .select('title likelihood impact controls owner status')
        .lean(),
      // ── GRC: incidents ─────────────────────────────────────
      this.incidentModel
        .find({ tenantId: tId, status: { $ne: IncidentStatus.CLOSED } })
        .select('title severity status')
        .lean(),
      // ── GRC: compliance obligations ────────────────────────
      this.obligationModel
        .find({
          tenantId: tId,
          status: { $in: [ObligationStatus.DUE, ObligationStatus.OVERDUE] },
        })
        .select('title regulator regulatorName status nextDueDate')
        .lean(),
      // ── GRC: open deficiencies — shown on the dashboard's GRC card.
      this.deficiencyModel.countDocuments({
        tenantId: tId,
        status: { $ne: DefStatus.CLOSED },
      }),
      // ── GRC: deals ──────────────────────────────────────────
      this.dealModel
        .find({ tenantId: tId, status: DealStatus.ACTIVE })
        .select('value currency status')
        .lean(),
      this.dealModel.countDocuments({
        tenantId: tId,
        status: DealStatus.COMPLETED,
      }),

      // ── CRM: mandates ───────────────────────────────────────
      this.mandateModel
        .find({ tenantId: tId, stage: { $ne: MandateStage.CLOSE } })
        .select('name clientName rag progress targetDate')
        .lean(),
      // ── CRM: tasks ───────────────────────────────────────────
      this.taskModel.countDocuments({
        tenantId: tId,
        status: { $ne: TaskStatus.DONE },
      }),
      this.taskModel.countDocuments({ tenantId: tId, status: TaskStatus.DONE }),
      this.taskModel.countDocuments({ tenantId: tId }),
      // ── CRM: invoices ────────────────────────────────────────
      this.invoiceModel
        .find({ tenantId: tId, stage: InvoiceStage.OVERDUE })
        .select(
          'ref clientName dueOn currency lines discount vatRate whtRate paidAmount',
        )
        .lean(),
      this.invoiceModel
        .find({
          tenantId: tId,
          stage: { $nin: [InvoiceStage.PAID, InvoiceStage.DRAFT] },
        })
        .select('currency lines discount vatRate whtRate paidAmount')
        .lean(),
      this.invoiceModel
        .find({ tenantId: tId, stage: InvoiceStage.PAID })
        .select('currency paidAmount')
        .lean(),
      // ── CRM: tickets ─────────────────────────────────────────
      this.ticketModel.countDocuments({
        tenantId: tId,
        status: { $nin: [TicketStatus.RESOLVED, TicketStatus.CLOSED] },
      }),

      // ── HR: leave ────────────────────────────────────────────
      this.leaveModel
        .find({ tenantId: tId, status: LeaveStatus.PENDING })
        .populate('employeeId', 'firstName lastName')
        .sort({ createdAt: -1 })
        .limit(5)
        .lean(),

      // ── Delivery pulse: this week's approved time entries ────
      this.timeEntryModel
        .find({
          tenantId: tId,
          status: TimesheetStatus.APPROVED,
          date: { $gte: startOfWeek },
        })
        .select('hours billable rate currency')
        .lean(),
      // ── Recent activity: most recently logged entries ────────
      this.timeEntryModel
        .find({ tenantId: tId })
        .sort({ createdAt: -1 })
        .limit(6)
        .select('member mandateName taskTitle hours date narrative')
        .lean(),
    ]);

    // ── Real risk scoring — same formula RiskService itself uses,
    // so "critical" here means the same thing it means on the real
    // risk register, not a different, looser dashboard-only bar.
    const residualScore = (r: {
      likelihood: number;
      impact: number;
      controls: { effectiveness: ControlEffectiveness }[];
    }) => {
      const best = r.controls.reduce<ControlEffectiveness | null>((acc, c) => {
        if (c.effectiveness === ControlEffectiveness.EFFECTIVE)
          return ControlEffectiveness.EFFECTIVE;
        if (
          c.effectiveness === ControlEffectiveness.PARTIALLY_EFFECTIVE &&
          acc !== ControlEffectiveness.EFFECTIVE
        )
          return ControlEffectiveness.PARTIALLY_EFFECTIVE;
        return acc;
      }, null);
      let likelihood = r.likelihood;
      if (best === ControlEffectiveness.EFFECTIVE)
        likelihood = Math.max(1, likelihood - 2);
      else if (best === ControlEffectiveness.PARTIALLY_EFFECTIVE)
        likelihood = Math.max(1, likelihood - 1);
      return likelihood * r.impact;
    };
    const invoicePayable = (inv: any) => {
      const subtotal = (inv.lines ?? []).reduce(
        (s: number, l: any) => s + l.qty * l.unit,
        0,
      );
      const net = subtotal - (inv.discount ?? 0);
      const vat = (net * (inv.vatRate ?? 0)) / 100;
      const wht = (net * (inv.whtRate ?? 0)) / 100;
      return net + vat - wht;
    };

    const criticalRisks = openRisks.filter((r) => residualScore(r) >= 17);
    const dueObligations = overdueObligations.filter(
      (o) => o.status === ObligationStatus.DUE,
    );
    const trueOverdueObligations = overdueObligations.filter(
      (o) => o.status === ObligationStatus.OVERDUE,
    );

    // Every score on the dashboard is read from the GRC Health Score — the
    // one calculation behind the GRC Overview and GRC Reporting — instead of
    // being worked out again here. The ring is the company score; each
    // module card shows that module's own score from the same model, so the
    // dashboard can never disagree with the GRC pages (PO feedback, Nov
    // 2026). A module nothing has been recorded in scores 0 ("not started").
    const hs = await this.healthScoreService.summary(tenantId);
    const kycScore = hs.modules.aml?.score ?? null;
    const hrScore = hs.modules.hr?.score ?? null;
    const crmScore = hs.modules.crm?.score ?? null;
    const grcScore = hs.modules.grc?.score ?? null;
    const financeScore = hs.modules.finance?.score ?? null;
    const overallScore = hs.composite;
    // Money is shown in the account's own currency (Finance Settings), never
    // an assumed dollar. Records keep the currency they were made in, so each
    // amount is converted into the account currency before it is added up; if
    // a rate is unavailable the amount is used as it is rather than failing
    // the whole dashboard.
    const { baseCurrency } = await this.getBaseCurrency(tenantId);
    const rateCache = new Map<string, number>();
    const toBase = async (amount: number, from?: string | null) => {
      const f = String(from || baseCurrency).toUpperCase();
      if (!amount || f === baseCurrency) return amount || 0;
      if (!rateCache.has(f)) {
        try {
          rateCache.set(
            f,
            (await this.exchangeRates.getRate(f, baseCurrency)).rate,
          );
        } catch {
          rateCache.set(f, 1);
        }
      }
      return amount * rateCache.get(f)!;
    };
    const sumBase = async <T>(
      rows: T[],
      amount: (r: T) => number,
      currency: (r: T) => string | undefined,
    ) => {
      let total = 0;
      for (const r of rows) total += await toBase(amount(r), currency(r));
      return total;
    };
    const atRiskMandates = activeMandates.filter((m) => m.rag !== 'Green');
    const receivables = await sumBase(
      openInvoices as any[],
      (i) => invoicePayable(i) - (i.paidAmount ?? 0),
      (i) => i.currency,
    );
    const collected = await sumBase(
      paidInvoices as any[],
      (i) => i.paidAmount ?? 0,
      (i) => i.currency,
    );
    const dealValue = await sumBase(
      liveDeals as any[],
      (d) => d.value ?? 0,
      (d) => d.currency,
    );

    // ── Delivery pulse — real, from this week's approved entries
    // only, same rule the finance module itself uses: unapproved
    // hours aren't real revenue yet.
    const totalHours = weeklyTimeEntries.reduce((s, e: any) => s + e.hours, 0);
    const billableHours = weeklyTimeEntries
      .filter((e: any) => e.billable)
      .reduce((s, e: any) => s + e.hours, 0);
    const weeklyRevenue = await sumBase(
      weeklyTimeEntries.filter((e: any) => e.billable) as any[],
      (e) => e.hours * (e.rate ?? 0),
      (e) => e.currency,
    );
    const utilisation = totalHours
      ? Math.round((billableHours / totalHours) * 100)
      : 0;

    // ── Real attention feed — same records the module pages
    // themselves would flag, not a fabricated summary. ─────────
    const attention: any[] = [];
    criticalRisks.slice(0, 2).forEach((r: any) =>
      attention.push({
        id: `risk-${r._id}`,
        module: 'GRC',
        title: r.title,
        detail: `Residual score ${residualScore(r)} · owner ${r.owner}`,
        severity: 'critical',
        to: '/grc/risk/register',
      }),
    );
    trueOverdueObligations.slice(0, 2).forEach((o: any) =>
      attention.push({
        id: `obl-${o._id}`,
        module: 'GRC',
        title: o.title,
        detail: `${regulatorDisplayName(o.regulator, o.regulatorName)} · due ${new Date(o.nextDueDate).toLocaleDateString()}`,
        severity: 'critical',
        to: '/grc/compliance/obligations',
      }),
    );
    overdueInvoices.slice(0, 2).forEach((i: any) =>
      attention.push({
        id: `inv-${i._id}`,
        module: 'CRM',
        title: `${i.ref} — ${i.clientName}`,
        detail: `Overdue since ${new Date(i.dueOn).toLocaleDateString()} · ${i.currency} ${Math.round(invoicePayable(i) - (i.paidAmount ?? 0)).toLocaleString()}`,
        severity: 'critical',
        to: '/crm/finance/invoicing',
      }),
    );
    atRiskMandates.slice(0, 2).forEach((m: any) =>
      attention.push({
        id: `mnd-${m._id}`,
        module: 'CRM',
        title: m.name,
        detail: `${m.clientName} · ${m.progress}% complete · target ${new Date(m.targetDate).toLocaleDateString()}`,
        severity: m.rag === 'Red' ? 'critical' : 'warning',
        to: '/crm/mandates',
      }),
    );
    pendingKyc.slice(0, 2).forEach((c: any) =>
      attention.push({
        id: `kyc-${c._id}`,
        module: 'AML/KYC',
        title:
          c.userId?.businessName ||
          `${c.userId?.firstName ?? ''} ${c.userId?.lastName ?? ''}`.trim(),
        detail: `KYC ${c.kycStatus} · ${c.riskLevel} risk${c.assignedTo ? ` · officer ${c.assignedTo.firstName} ${c.assignedTo.lastName}` : ''}`,
        severity: c.riskLevel === 'high' ? 'critical' : 'warning',
        to: '/clients',
      }),
    );
    pendingLeave.slice(0, 2).forEach((l: any) =>
      attention.push({
        id: `leave-${l._id}`,
        module: 'HR',
        title: `${l.employeeId?.firstName ?? ''} ${l.employeeId?.lastName ?? ''} — ${l.type} leave`,
        detail: `${new Date(l.startDate).toLocaleDateString()} → ${new Date(l.endDate).toLocaleDateString()} · awaiting approval`,
        severity: 'info',
        to: '/my/leave',
      }),
    );
    openIncidents.slice(0, 2).forEach((i: any) =>
      attention.push({
        id: `inc-${i._id}`,
        module: 'GRC',
        title: i.title,
        detail: `${i.severity} severity · ${i.status}`,
        severity: i.severity === 'Critical' ? 'critical' : 'warning',
        to: '/grc/risk/incidents',
      }),
    );
    const rank: Record<string, number> = { critical: 0, warning: 1, info: 2 };
    attention.sort((a, b) => rank[a.severity] - rank[b.severity]);

    // Resolve the plan's real user limit — a per-tenant override
    // the super admin set, falling back to the plan config's own
    // maxUsers, same precedence EmployeeService#enforceUserLimit
    // uses, so this number is never shown as a seat ceiling the
    // backend wouldn't actually enforce.
    let maxUsers: number | null = subscription?.maxUsersOverride ?? null;
    if (maxUsers == null && subscription?.plan) {
      const planConfig = await this.planModel
        .findOne({ plan: subscription.plan })
        .select('maxUsers')
        .lean();
      maxUsers = planConfig?.maxUsers ?? 5;
    }
    if (maxUsers == null) maxUsers = 5;

    return {
      // The account currency every money figure here is in.
      currency: baseCurrency,
      team: {
        total: totalTeam,
        active: activeTeam,
        byRole: teamByRole,
        recentMembers,
      },
      subscription: {
        plan: subscription?.plan || null,
        status: subscription?.status || null,
        activeModules: subscription?.activeModules || [],
        trialEndsAt: subscription?.trialEndsAt || null,
        currentPeriodEnd: subscription?.currentPeriodEnd || null,
        expiry: this.expiryPayload(subscription),
        maxUsers,
        seatsUsed,
        seatsRemaining: Math.max(maxUsers - seatsUsed, 0),
      },
      hr: {
        totalEmployees,
        activeEmployees,
        employeesByClient,
        recentJoins: hrRecentJoins,
        pendingLeave: pendingLeave.length,
        score: hrScore,
      },
      kyc: {
        total: kycTotal,
        approved: kycApproved,
        pending: kycTotal - kycApproved,
        highRisk: kycHighRisk,
        score: kycScore,
      },
      grc: {
        openRisks: openRisks.length,
        criticalRisks: criticalRisks.length,
        openIncidents: openIncidents.length,
        dueObligations: dueObligations.length,
        overdueObligations: trueOverdueObligations.length,
        openDeficiencies,
        liveDeals: liveDeals.length,
        dealsWon,
        dealValue,
        score: grcScore,
      },
      crm: {
        activeMandates: activeMandates.length,
        atRiskMandates: atRiskMandates.length,
        openTasks,
        tasksDone,
        tasksTotal,
        openTickets,
        overdueInvoices: overdueInvoices.length,
        receivables,
        score: crmScore,
      },
      attention: attention.slice(0, 10),
      wins: [
        {
          label: 'Collected',
          value: `${baseCurrency} ${Math.round(collected).toLocaleString()}`,
          hint: 'Cash received on settled invoices',
        },
        {
          label: 'Tasks delivered',
          value: `${tasksDone}/${tasksTotal}`,
          hint: 'Delivery items closed out',
        },
        {
          label: 'Deals closed',
          value: dealsWon,
          hint: 'Transactions completed',
        },
        {
          label: 'Pipeline value',
          value: `${baseCurrency} ${new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(dealValue)}`,
          hint: 'Value of live deals in flight',
        },
      ],
      overallScore,
      healthScore: {
        composite: hs.composite,
        grade: hs.grade,
        gradeLabel: hs.gradeLabel,
        coverage: hs.coverage,
        periodLabel: hs.periodLabel,
        modules: hs.modules,
      },
      finance: { score: financeScore },
      deliveryPulse: {
        totalHours,
        billableHours,
        revenue: weeklyRevenue,
        utilisation,
      },
      recentActivity: recentTimeEntries.map((e: any) => ({
        id: e._id,
        projectName: e.mandateName,
        description: e.taskTitle || e.narrative || 'Time logged',
        teamMemberName: e.member,
        hours: e.hours,
        date: e.date,
      })),
      generatedAt: new Date(),
    };
  }
  // ═══════════════════════════════════════════════════════════
  // PROFILE
  // ═══════════════════════════════════════════════════════════

  async getMyProfile(tenantId: string): Promise<UserDocument> {
    const tenant = await this.userModel
      .findById(tenantId)
      .select('-password -passwordResetToken')
      .lean();
    if (!tenant) throw new NotFoundException('Tenant not found');
    return tenant as UserDocument;
  }

  /**
   * The account's base currency — what every screen defaults to and shows
   * money in. It is set in Finance Settings (owner only) and read here by
   * every user of the tenant.
   */
  async getBaseCurrency(tenantId: string): Promise<{ baseCurrency: string }> {
    const tenant = await this.userModel
      .findById(tenantId)
      .select('tenantProfile.baseCurrency')
      .lean();
    if (!tenant) throw new NotFoundException('Tenant not found');
    return {
      baseCurrency: String(
        (tenant as any)?.tenantProfile?.baseCurrency || 'USD',
      ).toUpperCase(),
    };
  }

  async updateMyProfile(
    tenantId: string,
    dto: UpdateTenantProfileDto,
  ): Promise<UserDocument> {
    const update: any = {};
    if (dto.phone) update.phone = dto.phone;

    const profileFields = [
      'businessName',
      'industry',
      'website',
      'registrationNumber',
      'taxId',
      'address',
      'contactPerson',
    ];
    for (const field of profileFields) {
      if (dto[field] !== undefined) {
        update[`tenantProfile.${field}`] = dto[field];
      }
    }

    const tenant = await this.userModel
      .findByIdAndUpdate(tenantId, { $set: update }, { new: true })
      .select('-password -passwordResetToken');

    if (!tenant) throw new NotFoundException('Tenant not found');
    return tenant;
  }

  // ═══════════════════════════════════════════════════════════
  // MODULES (view-only for tenant)
  // ═══════════════════════════════════════════════════════════

  async getMyModules(tenantId: string) {
    const subscription = await this.subscriptionModel
      .findOne({ tenantId: new Types.ObjectId(tenantId) })
      .select(
        'plan status activeModules baseModules addonModules trialEndsAt currentPeriodEnd',
      )
      .lean();

    if (!subscription) {
      return {
        plan: null,
        status: null,
        activeModules: [],
        baseModules: [],
        addonModules: [],
        message: 'No subscription found. Contact your administrator.',
      };
    }

    return {
      plan: subscription.plan,
      status: subscription.status,
      activeModules: subscription.activeModules || [],
      baseModules: subscription.baseModules || [],
      addonModules: subscription.addonModules || [],
      trialEndsAt: subscription.trialEndsAt,
      currentPeriodEnd: subscription.currentPeriodEnd,
      expiry: this.expiryPayload(subscription),
    };
  }

  // Dashboard indicator data: null unless the subscription is within the
  // reminder window (EXPIRY_WARNING_DAYS) — the same stages the emails use.
  private expiryPayload(sub: any) {
    const expiry = subscriptionExpiry(sub);
    if (!expiry || !expiry.stage) return null;
    return {
      daysLeft: expiry.daysLeft,
      stage: expiry.stage,
      expiresAt: expiry.expiresAt,
      isTrial: expiry.isTrial,
    };
  }

  // ── Get available plans (for tenant to browse before upgrading) ──
  async getAvailablePlans() {
    return this.planModel
      .find({ isActive: true })
      .select(
        'plan displayName description priceMonthly priceAnnual features maxClients maxUsers includedModules',
      )
      .sort({ priceMonthly: 1 })
      .lean();
  }

  // ── Self-upgrade plan ─────────────────────────────────────────
  async upgradePlan(tenantId: string, newPlan: string) {
    const plan = await this.planModel
      .findOne({ plan: newPlan, isActive: true })
      .lean();
    if (!plan)
      throw new NotFoundException(`Plan "${newPlan}" not found or inactive`);

    const current = await this.subscriptionModel.findOne({
      tenantId: new Types.ObjectId(tenantId),
    });
    if (!current) throw new NotFoundException('No subscription found');

    if (current.plan === newPlan) {
      throw new BadRequestException('You are already on this plan');
    }

    // Every plan grants every real, active platform module — plans
    // only actually differ by maxUsers. Deliberately not filtered by
    // plan: the previous paid-plan branch queried a field
    // (includedInPlans) that never existed on PlatformModule, so it
    // silently always returned nothing, leaving a tenant with no
    // modules after upgrading to a paid plan.
    const allModules = (
      await this.moduleModel.find({ isActive: true }).select('key').lean()
    ).map((m) => m.key);

    // A tenant's own per-tenant module toggle is independent of
    // plan — upgrading must not silently re-enable something the
    // super admin had deliberately switched off for them.
    const activeModules = current.activeModules?.length
      ? current.activeModules
      : allModules;
    const periodEnd = new Date(new Date().setMonth(new Date().getMonth() + 1));

    await this.subscriptionModel.findOneAndUpdate(
      { tenantId: new Types.ObjectId(tenantId) },
      {
        plan: newPlan,
        status: 'active',
        baseModules: allModules,
        activeModules,
        currentPeriodStart: new Date(),
        currentPeriodEnd: periodEnd,
        trialEndsAt: null,
        cancelledAt: null,
      },
    );

    return {
      success: true,
      message: `Successfully upgraded to the ${plan.plan || newPlan} plan.`,
    };
  }

  // ═══════════════════════════════════════════════════════════
  // PRIVATE HELPERS
  // ═══════════════════════════════════════════════════════════

  private enforceRoleHierarchy(inviterRoles: string[], targetRole: string) {
    const inviterMaxLevel = Math.max(
      ...inviterRoles.map((r) => ROLE_HIERARCHY[r] ?? 0),
    );
    const targetLevel = ROLE_HIERARCHY[targetRole] ?? 0;

    if (targetLevel >= inviterMaxLevel) {
      throw new ForbiddenException(
        `You cannot assign the "${targetRole}" role. ` +
          `You can only assign roles below your own access level.`,
      );
    }
  }

  private leaveTypeLabel(type: string): string {
    const map: Record<string, string> = {
      annual: 'Annual Leave',
      sick: 'Sick Leave',
      maternity: 'Maternity Leave',
      paternity: 'Paternity Leave',
      compassionate: 'Compassionate Leave',
      study: 'Study Leave',
      unpaid: 'Unpaid Leave',
    };
    return map[type] ?? type;
  }

  private generateTempPassword(): string {
    const chars = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
    const special = '@#$!';
    let pass = '';
    for (let i = 0; i < 10; i++) {
      pass += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    pass += special.charAt(Math.floor(Math.random() * special.length));
    pass += Math.floor(Math.random() * 9);
    return pass;
  }
}
