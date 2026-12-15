import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { createWithEmployeeNumber } from '../utils/employee-number.util';
import {
  HOD_FILTER,
  headsOfTeamsFilter,
  isHeadOfDepartment,
  ledTeamIds,
  leadsTeam,
} from '../utils/hierarchy.util';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import * as bcrypt from 'bcryptjs';

import {
  Employee,
  EmployeeDocument,
  EmployeeHierarchyRole,
  EmploymentStatus,
  EmploymentType,
  EmployeeLoan,
  EmployeeLoanDocument,
  LoanStatus,
} from '../schemas/employee.schema';
import {
  CreateEmployeeDto,
  UpdateEmployeeDto,
  EmployeeFilterDto,
  TerminateEmployeeDto,
  SuspendEmployeeDto,
} from '../dtos';
import { User, UserDocument } from '../../auth/schemas/user.schema';
import {
  HrTeam,
  HrTeamDocument,
  HrLocation,
  HrLocationDocument,
  EmployeeDocumentFile,
  EmployeeDocumentFileDocument,
  Payslip,
  PayslipDocument,
  EmployeeOnboarding,
  EmployeeOnboardingDocument,
  ProbationRecord,
  ProbationRecordDocument,
  LeaveRequest,
  LeaveRequestDocument,
} from '../schemas';
import {
  UserType,
  AccountStatus,
  StaffRole,
} from '../../../common/interfaces/user-role.enum';
import { PaginationDto, paginate } from '../../../common/pagination.dto';
import { EmailService } from '../../../common/utils/mailing/email.service';
import { OffboardingService } from './offboarding.service';
import { PayrollPolicyService } from './payroll-policy.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  TenantSubscription,
  TenantSubscriptionDocument,
  SubscriptionPlanConfig,
  SubscriptionPlanDocument,
} from '../../super_admin/schemas/subscription.schema';
// import { ProbationService } from './probation.service';

export interface DirectoryEmployee {
  _id: string;
  firstName: string;
  lastName: string;
  jobTitle: string;
}

@Injectable()
export class EmployeeService {
  constructor(
    @InjectModel(Employee.name)
    private readonly employeeModel: Model<EmployeeDocument>,
    @InjectModel(User.name)
    private readonly userModel: Model<UserDocument>,
    @InjectModel(HrTeam.name)
    private readonly teamModel: Model<HrTeamDocument>,
    @InjectModel(HrLocation.name)
    private readonly locationModel: Model<HrLocationDocument>,
    @InjectModel(TenantSubscription.name)
    private readonly subscriptionModel: Model<TenantSubscriptionDocument>,
    @InjectModel(SubscriptionPlanConfig.name)
    private readonly planModel: Model<SubscriptionPlanDocument>,
    @InjectModel(Payslip.name)
    private readonly payslipModel: Model<PayslipDocument>,
    @InjectModel(EmployeeLoan.name)
    private readonly loanModel: Model<EmployeeLoanDocument>,
    @InjectModel(EmployeeDocumentFile.name)
    private readonly documentFileModel: Model<EmployeeDocumentFileDocument>,
    @InjectModel(EmployeeOnboarding.name)
    private readonly onboardingModel: Model<EmployeeOnboardingDocument>,
    @InjectModel(ProbationRecord.name)
    private readonly probationRecordModel: Model<ProbationRecordDocument>,
    @InjectModel(LeaveRequest.name)
    private readonly leaveRequestModel: Model<LeaveRequestDocument>,
    @Inject(forwardRef(() => OffboardingService))
    private readonly offboardingService: OffboardingService,
    private readonly mailService: EmailService,
    private readonly eventEmitter: EventEmitter2,
    private readonly payrollPolicyService: PayrollPolicyService,
    // private readonly probationService: ProbationService,
  ) {}

  // ═══════════════════════════════════════════════════════════
  // TEAM (DEPARTMENT) CRUD
  // ═══════════════════════════════════════════════════════════

  async createTeam(
    tenantId: string,
    dto: { name: string; description?: string; lead?: string },
  ): Promise<HrTeamDocument> {
    const existing = await this.teamModel.findOne({
      tenantId: new Types.ObjectId(tenantId),
      name: { $regex: `^${dto.name}$`, $options: 'i' },
    });
    if (existing)
      throw new ConflictException(`Team "${dto.name}" already exists`);

    return this.teamModel.create({
      tenantId: new Types.ObjectId(tenantId),
      name: dto.name,
      description: dto.description ?? null,
    });
  }

  async getTeams(tenantId: string): Promise<HrTeamDocument[]> {
    const tId = new Types.ObjectId(tenantId);
    const teams = (await this.teamModel
      .find({ tenantId: tId, isActive: true })
      .sort({ name: 1 })
      .lean()) as any[];

    // Add member count
    const counts = await this.employeeModel.aggregate([
      {
        $match: {
          tenantId: tId,
          employmentStatus: { $nin: ['terminated', 'resigned'] },
        },
      },
      { $group: { _id: '$teamId', count: { $sum: 1 } } },
    ]);
    const countMap = counts.reduce(
      (m, c) => {
        m[c._id?.toString()] = c.count;
        return m;
      },
      {} as Record<string, number>,
    );

    const hods = await this.employeeModel
      .find({
        tenantId: tId,
        ...HOD_FILTER, // a real HoD, or a Manager acting as one
        employmentStatus: { $nin: ['terminated', 'resigned'] },
      })
      .select(
        'teamId additionalTeamIds firstName lastName jobTitle hierarchyRole actsAsHod',
      )
      .lean();
    // A head leads their own team and any additional teams they were given.
    const hodMap = hods.reduce(
      (m, h: any) => {
        for (const id of ledTeamIds(h)) m[id] = h;
        return m;
      },
      {} as Record<string, any>,
    );

    return teams.map((t) => {
      const hod = hodMap[t._id.toString()] ?? null;
      return {
        ...t,
        memberCount: countMap[t._id.toString()] ?? 0,
        headOfDepartment: hod
          ? {
              _id: hod._id.toString(),
              firstName: hod.firstName,
              lastName: hod.lastName,
              jobTitle: hod.jobTitle,
              // true when this is a Manager standing in as the HoD
              actsAsHod: hod.hierarchyRole !== 'head_of_department',
              // true when this person heads more than one team
              leadsMultipleTeams: ledTeamIds(hod).length > 1,
            }
          : null,
      };
    });
  }

  async updateTeam(
    tenantId: string,
    teamId: string,
    dto: { name?: string; description?: string; isAuditTeam?: boolean },
  ): Promise<HrTeamDocument> {
    const tId = new Types.ObjectId(tenantId);
    // At most one Audit team per tenant — unset any other team's flag
    // first, mirroring the one-HOD-per-team invariant enforced in
    // createEmployee.
    if (dto.isAuditTeam === true) {
      await this.teamModel.updateMany(
        { tenantId: tId, _id: { $ne: teamId } },
        { $set: { isAuditTeam: false } },
      );
    }
    const team = await this.teamModel.findOneAndUpdate(
      { _id: teamId, tenantId: tId },
      { $set: dto },
      { new: true },
    );
    if (!team) throw new NotFoundException('Team not found');
    return team;
  }

  async deleteTeam(tenantId: string, teamId: string): Promise<void> {
    const count = await this.employeeModel.countDocuments({
      tenantId: new Types.ObjectId(tenantId),
      teamId: new Types.ObjectId(teamId),
      employmentStatus: { $nin: ['terminated', 'resigned'] },
    });
    if (count > 0) {
      throw new BadRequestException(
        `Cannot delete team — ${count} active employee(s) are assigned to it. Reassign them first.`,
      );
    }
    await this.teamModel.findOneAndDelete({
      _id: teamId,
      tenantId: new Types.ObjectId(tenantId),
    });
    // Nobody keeps a deleted team in their "also leads" list.
    await this.employeeModel.updateMany(
      {
        tenantId: new Types.ObjectId(tenantId),
        additionalTeamIds: new Types.ObjectId(teamId),
      },
      { $pull: { additionalTeamIds: new Types.ObjectId(teamId) } },
    );
  }

  // ═══════════════════════════════════════════════════════════
  // LOCATION (BRANCH) CRUD
  // ═══════════════════════════════════════════════════════════

  async createLocation(
    tenantId: string,
    dto: {
      name: string;
      country: string;
      city?: string;
      address?: string;
      timezone?: string;
    },
  ): Promise<HrLocationDocument> {
    const existing = await this.locationModel.findOne({
      tenantId: new Types.ObjectId(tenantId),
      name: { $regex: `^${dto.name}$`, $options: 'i' },
    });
    if (existing)
      throw new ConflictException(`Location "${dto.name}" already exists`);

    const location = await this.locationModel.create({
      tenantId: new Types.ObjectId(tenantId),
      ...dto,
      city: dto.city ?? null,
      address: dto.address ?? null,
      timezone: dto.timezone ?? null,
    });

    // Payroll works differently per location/country. For a Rwanda-based
    // location, seed the statutory Rwanda deduction preset (PAYE, RSSB
    // pension, maternity, CBHI, etc.) automatically so payroll is accurate
    // from day one — the tenant isn't required to discover and click
    // "Apply Rwanda preset" in Payroll settings before running payroll.
    // Locations in other countries are left unconfigured so the tenant can
    // define their own deduction/bracket rules for that country.
    if (this.isRwandaCountry(dto.country)) {
      try {
        await this.payrollPolicyService.applyRwandaPreset(
          tenantId,
          (location._id as Types.ObjectId).toString(),
          false,
        );
      } catch {
        // Non-fatal — the tenant can still apply the preset manually from
        // Payroll → Policy if this best-effort seed fails for any reason.
      }
    }

    return location;
  }

  private isRwandaCountry(country: string | undefined | null): boolean {
    const normalized = (country ?? '').trim().toLowerCase();
    return normalized === 'rwanda' || normalized === 'rw';
  }

  async getLocations(tenantId: string): Promise<HrLocationDocument[]> {
    const tId = new Types.ObjectId(tenantId);
    const locations = (await this.locationModel
      .find({ tenantId: tId, isActive: true })
      .sort({ name: 1 })
      .lean()) as any[];

    // Add member count
    const counts = await this.employeeModel.aggregate([
      {
        $match: {
          tenantId: tId,
          employmentStatus: { $nin: ['terminated', 'resigned'] },
        },
      },
      { $group: { _id: '$locationId', count: { $sum: 1 } } },
    ]);
    const countMap = counts.reduce(
      (m, c) => {
        m[c._id?.toString()] = c.count;
        return m;
      },
      {} as Record<string, number>,
    );

    return locations.map((l) => ({
      ...l,
      memberCount: countMap[l._id.toString()] ?? 0,
    }));
  }

  async updateLocation(
    tenantId: string,
    locationId: string,
    dto: {
      name?: string;
      country?: string;
      city?: string;
      address?: string;
      timezone?: string;
    },
  ): Promise<HrLocationDocument> {
    const loc = await this.locationModel.findOneAndUpdate(
      { _id: locationId, tenantId: new Types.ObjectId(tenantId) },
      { $set: dto },
      { new: true },
    );
    if (!loc) throw new NotFoundException('Location not found');
    return loc;
  }

  async deleteLocation(tenantId: string, locationId: string): Promise<void> {
    const count = await this.employeeModel.countDocuments({
      tenantId: new Types.ObjectId(tenantId),
      locationId: new Types.ObjectId(locationId),
      employmentStatus: { $nin: ['terminated', 'resigned'] },
    });
    if (count > 0) {
      throw new BadRequestException(
        `Cannot delete location — ${count} active employee(s) are assigned to it. Reassign them first.`,
      );
    }
    await this.locationModel.findOneAndDelete({
      _id: locationId,
      tenantId: new Types.ObjectId(tenantId),
    });
  }

  // ═══════════════════════════════════════════════════════════
  // CREATE EMPLOYEE
  // ═══════════════════════════════════════════════════════════

  async getEmployeesByHierarchyRole(
    tenantId: string,
    role: EmployeeHierarchyRole,
  ): Promise<EmployeeDocument[]> {
    return this.employeeModel
      .find({
        tenantId: new Types.ObjectId(tenantId),
        // "Head of Department" includes a Manager acting as one.
        ...(role === EmployeeHierarchyRole.HEAD_OF_DEPARTMENT
          ? HOD_FILTER
          : { hierarchyRole: role }),
        employmentStatus: { $nin: ['terminated', 'resigned'] },
      })
      .select(
        'firstName lastName jobTitle employeeNumber teamId additionalTeamIds hierarchyRole actsAsHod',
      )
      .sort({ firstName: 1 })
      .lean() as any;
  }

  async createOwnerEmployee(
    tenantId: string,
    userId: string,
    firstName: string,
    lastName: string,
    email: string,
  ): Promise<EmployeeDocument> {
    const tId = new Types.ObjectId(tenantId);

    const existing = await this.employeeModel.findOne({
      userId: new Types.ObjectId(userId),
    });
    if (existing) return existing;

    return createWithEmployeeNumber<EmployeeDocument>(
      this.employeeModel,
      tId,
      (employeeNumber) => ({
        tenantId: tId,
        teamId: null,
        locationId: null,
        userId: new Types.ObjectId(userId),
        firstName,
        lastName,
        email: email.toLowerCase(),
        employeeNumber,
        jobTitle: 'Owner',
        hierarchyRole: EmployeeHierarchyRole.OWNER,
        reportsToManagerId: null,
        reportsToTenantId: tId,
        employmentType: EmploymentType.FULL_TIME,
        employmentStatus: EmploymentStatus.ACTIVE,
        startDate: new Date(),
        salaryCurrency: 'USD',
        salaryFrequency: 'monthly',
        annualLeaveBalance: 21,
        sickLeaveBalance: 10,
        metadata: { createdBy: userId, isOwnerRecord: true },
      }),
    );
  }

  // Real enforcement — the tenant's subscription plan (or a
  // per-tenant override the super admin set) caps how many team
  // members a tenant can have. Counts real Employee HR records, not
  // User login accounts: the tenant owner gets a real Employee
  // record at tenant creation (see createOwnerEmployeeRecord on the
  // super-admin side) even though their login account itself is
  // UserType.TENANT, not UserType.EMPLOYEE — counting User accounts
  // would silently miss the owner's own seat.
  //
  // Seat count uses `employmentStatus: $nin [terminated, resigned]`
  // — the same "still with the company" definition createEmployee's
  // own HoD-uniqueness check and getTeams' member counts already
  // use — rather than literally `employmentStatus: 'active'`. A
  // bug previously used the literal-active filter here, which meant
  // anyone created with a probationEndDate (employmentStatus
  // defaults to PROBATION, not ACTIVE — see createEmployee below)
  // never counted against the limit at all, so a tenant could add
  // unlimited "probationary" seats past their plan's cap simply by
  // always setting a probation end date. ON_LEAVE/SUSPENDED
  // employees are real occupied seats too, same reasoning.
  private async enforceUserLimit(tenantId: string): Promise<void> {
    const subscription = await this.subscriptionModel
      .findOne({ tenantId: new Types.ObjectId(tenantId) })
      .lean();

    let maxUsers = subscription?.maxUsersOverride ?? null;
    if (maxUsers == null && subscription?.plan) {
      const planConfig = await this.planModel
        .findOne({ plan: subscription.plan })
        .lean();
      maxUsers = planConfig?.maxUsers ?? 5;
    }
    if (maxUsers == null) maxUsers = 5;

    const currentCount = await this.employeeModel.countDocuments({
      tenantId: new Types.ObjectId(tenantId),
      employmentStatus: {
        $nin: [EmploymentStatus.TERMINATED, EmploymentStatus.RESIGNED],
      },
    });
    if (currentCount >= maxUsers) {
      throw new BadRequestException(
        `User limit reached (${maxUsers}) for your current plan. Upgrade your plan to add more team members.`,
      );
    }
  }

  /** The account's base currency (USD when none was ever set). */
  private async tenantBaseCurrency(tenantId: Types.ObjectId): Promise<string> {
    const tenant: any = await this.userModel
      .findById(tenantId)
      .select('tenantProfile.baseCurrency')
      .lean();
    return String(tenant?.tenantProfile?.baseCurrency || 'USD').toUpperCase();
  }

  async createEmployee(
    dto: CreateEmployeeDto,
    tenantId: string,
    createdBy: string,
  ): Promise<EmployeeDocument> {
    const tId = new Types.ObjectId(tenantId);

    await this.enforceUserLimit(tenantId);

    // ── Validate team exists ─────────────────────────────────
    if (dto.teamId) {
      const team = await this.teamModel.findOne({
        _id: new Types.ObjectId(dto.teamId),
        tenantId: tId,
      });
      if (!team) throw new NotFoundException('Team not found');
    }

    // ── Validate location exists ─────────────────────────────
    if (dto.locationId) {
      const loc = await this.locationModel.findOne({
        _id: new Types.ObjectId(dto.locationId),
        tenantId: tId,
      });
      if (!loc) throw new NotFoundException('Location not found');
    }

    // ── Check email not already used ─────────────────────────
    const emailTaken = await this.userModel.findOne({
      email: dto.email.toLowerCase(),
    });
    if (emailTaken) {
      throw new ConflictException(
        'This email is already registered on the platform',
      );
    }

    // ── Validate hierarchy role + reporting relationship ─────
    const hierarchyRole = dto.hierarchyRole ?? EmployeeHierarchyRole.REGULAR;
    // A Manager can stand in as the team's Head of Department — for lean
    // organisations that have no separate HOD.
    const actsAsHod = !!dto.actsAsHod;
    let reportsToManagerId: Types.ObjectId | null = null;
    let reportsToTenantId: Types.ObjectId | null = null;

    if (actsAsHod && hierarchyRole !== EmployeeHierarchyRole.MANAGER) {
      throw new BadRequestException(
        'Only a Manager can act as Head of Department.',
      );
    }

    // Lean organisations: a regular employee can report straight to the
    // owner, with no Manager or Head of Department in between.
    const reportsDirectlyToOwner = !!dto.reportsToOwner;
    if (reportsDirectlyToOwner) {
      if (hierarchyRole !== EmployeeHierarchyRole.REGULAR) {
        throw new BadRequestException(
          'Only a regular employee can be set to report directly to the owner. A Head of Department already does, and a Manager can "act as Head of Department".',
        );
      }
      if (dto.reportsToManagerId) {
        throw new BadRequestException(
          'Choose either "reports directly to the owner" or a Manager — not both.',
        );
      }
    }

    if (
      hierarchyRole === EmployeeHierarchyRole.HEAD_OF_DEPARTMENT ||
      actsAsHod
    ) {
      if (dto.reportsToManagerId) {
        throw new BadRequestException(
          actsAsHod
            ? 'A Manager acting as Head of Department does not report to another employee — leave reportsToManagerId unset.'
            : 'A Head of Department does not report to another employee — leave reportsToManagerId unset.',
        );
      }
      if (!dto.teamId) {
        throw new BadRequestException(
          'A Head of Department must be assigned to a team (the department they head).',
        );
      }

      // ── One head per team — a real HoD or an acting one ──
      await this.assertTeamHasNoHead(tId, dto.teamId);

      reportsToTenantId = tId;
    } else if (reportsDirectlyToOwner) {
      reportsToTenantId = tId;
    } else {
      if (!dto.reportsToManagerId) {
        throw new BadRequestException(
          hierarchyRole === EmployeeHierarchyRole.MANAGER
            ? 'A Manager must report to a Head of Department — or tick "Acts as Head of Department" if the team has none.'
            : 'An employee must report to a Manager — or choose "Reports directly to the owner" if there are no managers.',
        );
      }

      const target = await this.employeeModel.findOne({
        _id: new Types.ObjectId(dto.reportsToManagerId),
        tenantId: tId,
      });

      if (!target) {
        throw new NotFoundException('The selected manager/HoD was not found.');
      }
      // A Manager reports to a HoD (real or acting); everyone else to a
      // Manager — which includes a Manager who is acting as the HoD.
      const targetOk =
        hierarchyRole === EmployeeHierarchyRole.MANAGER
          ? isHeadOfDepartment(target)
          : target.hierarchyRole === EmployeeHierarchyRole.MANAGER;
      if (!targetOk) {
        throw new BadRequestException(
          hierarchyRole === EmployeeHierarchyRole.MANAGER
            ? 'The selected person is not a Head of Department.'
            : 'The selected person is not a Manager.',
        );
      }

      if (!dto.teamId) {
        throw new BadRequestException(
          'A team must be selected — it must match the team of the manager/HoD being reported to.',
        );
      }
      // The manager/HoD must lead the selected team — as their own team or
      // as one of the extra teams they also lead.
      if (!leadsTeam(target, dto.teamId)) {
        throw new BadRequestException(
          hierarchyRole === EmployeeHierarchyRole.MANAGER
            ? 'This Head of Department does not lead the team selected.'
            : 'This Manager does not lead the team selected.',
        );
      }

      reportsToManagerId = target._id as Types.ObjectId;
    }

    // ── Extra teams this Manager / HoD also leads ────────────
    const additionalTeamIds = await this.resolveAdditionalTeams({
      tenantId: tId,
      role: hierarchyRole,
      isHead:
        hierarchyRole === EmployeeHierarchyRole.HEAD_OF_DEPARTMENT || actsAsHod,
      teamId: dto.teamId,
      requested: dto.additionalTeamIds,
    });

    // ── Create portal User account ───────────────────────────
    // Employees log into the TENANT app — UserType.EMPLOYEE
    const tempPassword = this.generateTempPassword();
    const hashedPassword = await bcrypt.hash(tempPassword, 12);

    const user = await this.userModel.create({
      userType: UserType.EMPLOYEE,
      firstName: dto.firstName,
      lastName: dto.lastName,
      email: dto.email.toLowerCase(),
      password: hashedPassword,
      phone: dto.phone ?? null,
      roles: dto.staffRoles ?? [],
      status: AccountStatus.ACTIVE,
      tenantId: tId,
      mustChangePassword: true,
    });

    // Paid in the currency chosen; when none was, the tenant's own base
    // currency (a Tanzanian firm's staff are in TZS, not a fixed default).
    const salaryCurrency = (
      dto.salaryCurrency || (await this.tenantBaseCurrency(tId))
    ).toUpperCase();

    // ── Create employee record ────────────────────────────────
    // The number is issued here (per tenant, collision-safe) — see
    // employee-number.util.
    const employee = await createWithEmployeeNumber<EmployeeDocument>(
      this.employeeModel,
      tId,
      (employeeNumber) => ({
        tenantId: tId,
        teamId: dto.teamId ? new Types.ObjectId(dto.teamId) : null,
        additionalTeamIds,
        locationId: dto.locationId ? new Types.ObjectId(dto.locationId) : null,
        userId: user._id,
        firstName: dto.firstName,
        lastName: dto.lastName,
        email: dto.email.toLowerCase(),
        phone: dto.phone ?? null,
        gender: dto.gender ?? null,
        dateOfBirth: dto.dateOfBirth ? new Date(dto.dateOfBirth) : null,
        nationality: dto.nationality ?? null,
        nationalId: dto.nationalId ?? null,
        address: dto.address ?? null,
        emergencyContactName: dto.emergencyContactName ?? null,
        emergencyContactPhone: dto.emergencyContactPhone ?? null,
        employeeNumber,
        jobTitle: dto.jobTitle,
        hierarchyRole,
        actsAsHod,
        reportsToManagerId,
        reportsToTenantId,
        employmentType: dto.employmentType ?? 'full_time',
        employmentStatus: dto.probationEndDate
          ? EmploymentStatus.PROBATION
          : EmploymentStatus.ACTIVE,
        startDate: new Date(dto.startDate),
        probationEndDate: dto.probationEndDate
          ? new Date(dto.probationEndDate)
          : null,
        salary: dto.salary ?? null,
        salaryCurrency,
        salaryFrequency: dto.salaryFrequency ?? 'monthly',
        bankName: dto.bankName ?? null,
        bankAccountNumber: dto.bankAccountNumber ?? null,
        taxId: dto.taxId ?? null,
        // Every allowance always carries the employee's own salary
        // currency — never a currency picked independently per
        // allowance — so it's set here, not accepted from the client.
        allowances: (dto.allowances ?? []).map((a) => ({
          key: a.key,
          label: a.label,
          amount: a.amount,
          currency: salaryCurrency,
        })),
        annualLeaveBalance: dto.annualLeaveBalance ?? 21,
        sickLeaveBalance: dto.sickLeaveBalance ?? 10,
        metadata: { createdBy },
      }),
    );

    // if (dto.probationEndDate) {
    //   await this.probationService.createProbationRecord(
    //     tenantId,
    //     (employee._id as Types.ObjectId).toString(),
    //     new Date(dto.probationEndDate),
    //   );
    // }

    if (dto.probationEndDate) {
      this.eventEmitter.emit('employee.probation.started', {
        tenantId,
        employeeId: (employee._id as Types.ObjectId).toString(),
        probationEndDate: new Date(dto.probationEndDate),
      });
    }
    // ── Get tenant business name for welcome email ────────────
    const tenant = await this.userModel
      .findById(tId)
      .select('tenantProfile firstName')
      .lean();
    const businessName =
      (tenant as any)?.tenantProfile?.businessName ||
      (tenant as any)?.firstName ||
      'Your Organization';

    // ── Send welcome email — login URL is the TENANT app ─────
    await this.mailService.sendEmployeeWelcome({
      to: dto.email,
      firstName: dto.firstName,
      businessName,
      employeeNumber: employee.employeeNumber,
      jobTitle: dto.jobTitle,
      tempPassword,
      loginUrl: `${process.env.TENANT_APP_URL}`,
    });

    return employee;
  }

  async resendWelcomeEmail(
    tenantId: string,
    employeeId: string,
  ): Promise<{ message: string }> {
    // 1. Find the employee, scoped to this tenant
    const employee = await this.employeeModel.findOne({
      _id: new Types.ObjectId(employeeId),
      tenantId: new Types.ObjectId(tenantId),
    });
    if (!employee) throw new NotFoundException('Employee not found.');

    // 2. Find their linked User record
    const user = await this.userModel.findById(employee.userId);
    if (!user)
      throw new NotFoundException('User account not found for this employee.');

    // ── COOLDOWN CHECK ───────────────────────────────────────────
    // Enforce 5-minute minimum between resend attempts.
    // Prevents multiple passwords being "in flight" simultaneously,
    // which causes the stale-password race condition.
    if (user.lastWelcomeEmailSentAt) {
      const minutesSinceLastSend =
        (Date.now() - new Date(user.lastWelcomeEmailSentAt).getTime()) /
        (1000 * 60);
      if (minutesSinceLastSend < 5) {
        const remaining = Math.ceil(5 - minutesSinceLastSend);
        throw new BadRequestException(
          `Please wait ${remaining} more minute${remaining !== 1 ? 's' : ''} before resending.`,
        );
      }
    }

    // 3. Generate a new temp password — same method as createEmployee()
    const tempPassword = Math.random().toString(36).slice(-8);
    const hashedPassword = await bcrypt.hash(tempPassword, 10);

    // 4. Update the user's password and flag mustChangePassword
    await this.userModel.findByIdAndUpdate(user._id, {
      password: hashedPassword,
      mustChangePassword: true,
      lastWelcomeEmailSentAt: new Date(),
    });

    // 5. Fetch tenant businessName — same pattern as createEmployee()
    const tenant = await this.userModel
      .findById(tenantId)
      .select('tenantProfile')
      .lean();

    // 6. Send the welcome email using the same mailService call — to
    // the linked User's own email, since that's what login actually
    // checks against. (employee.email and user.email are normally kept
    // in sync by updateEmployee, but sending to the login email itself
    // here is the belt-and-braces version: it's the one address that's
    // guaranteed to match what AuthService.login() looks up.)
    await this.mailService.sendEmployeeWelcome({
      to: user.email,
      firstName: employee.firstName,
      businessName: (tenant as any)?.tenantProfile?.businessName ?? '',
      jobTitle: employee.jobTitle,
      employeeNumber: employee.employeeNumber,
      tempPassword,
      loginUrl: `${process.env.TENANT_APP_URL}/login`,
    });

    return { message: 'Welcome email resent successfully.' };
  }

  async updateStaffRoles(
    tenantId: string,
    employeeId: string,
    staffRoles: StaffRole[],
  ): Promise<{ employeeId: string; staffRoles: StaffRole[] }> {
    const employee = await this.employeeModel.findOne({
      _id: employeeId,
      tenantId: new Types.ObjectId(tenantId),
    });
    if (!employee) throw new NotFoundException('Employee not found');
    if (!employee.userId) {
      throw new BadRequestException(
        'This employee has no linked login account.',
      );
    }

    await this.userModel.findByIdAndUpdate(employee.userId, {
      roles: staffRoles,
    });

    return {
      employeeId: (employee._id as Types.ObjectId).toString(),
      staffRoles,
    };
  }

  // ═══════════════════════════════════════════════════════════
  // GET EMPLOYEES
  // ═══════════════════════════════════════════════════════════

  async getEmployees(
    tenantId: string,
    pagination: PaginationDto,
    filters: EmployeeFilterDto,
  ) {
    const { skip, limit, page } = pagination;
    const query: any = { tenantId: new Types.ObjectId(tenantId) };

    if (filters.teamId) query.teamId = new Types.ObjectId(filters.teamId);
    if (filters.locationId)
      query.locationId = new Types.ObjectId(filters.locationId);
    if (filters.employmentStatus) {
      // Caller asked for a specific status explicitly — honor it as-is,
      // including 'terminated'/'resigned' (e.g. the Archived view below
      // uses this directly).
      query.employmentStatus = filters.employmentStatus;
    } else if (filters.archived) {
      // The Archived view: only terminated/resigned employees.
      query.employmentStatus = { $in: ['terminated', 'resigned'] };
    } else {
      // Default: a terminated or resigned employee is no longer part of
      // headcount and shouldn't show up in the regular directory, or
      // anywhere else "active employees" are listed (assignment pickers,
      // etc.) — same exclusion already applied by the other employee
      // lookups in this file (direct reports, hierarchy queries, the
      // headcount dashboard).
      query.employmentStatus = { $nin: ['terminated', 'resigned'] };
    }
    if (filters.employmentType) query.employmentType = filters.employmentType;
    if (filters.search) {
      query.$or = [
        { firstName: { $regex: filters.search, $options: 'i' } },
        { lastName: { $regex: filters.search, $options: 'i' } },
        { email: { $regex: filters.search, $options: 'i' } },
        { employeeNumber: { $regex: filters.search, $options: 'i' } },
        { jobTitle: { $regex: filters.search, $options: 'i' } },
      ];
    }

    const [items, total] = await Promise.all([
      this.employeeModel
        .find(query)
        .skip(skip)
        .limit(limit)
        .sort({ firstName: 1 })
        .populate('teamId', 'name description lead')
        .populate('locationId', 'name country city')
        .lean(),
      this.employeeModel.countDocuments(query),
    ]);

    const userIds = items
      .map((e) => e.userId)
      .filter((id): id is Types.ObjectId => !!id);
    const usersWithRoles = userIds.length
      ? await this.userModel
          .find({ _id: { $in: userIds } })
          .select('roles')
          .lean()
      : [];
    const rolesByUserId = new Map(
      usersWithRoles.map((u) => [
        (u._id as Types.ObjectId).toString(),
        u.roles ?? [],
      ]),
    );
    const itemsWithRoles = items.map((e) => ({
      ...e,
      roles: e.userId ? (rolesByUserId.get(e.userId.toString()) ?? []) : [],
    }));

    return paginate(itemsWithRoles, total, page, limit);
  }

  async getEmployeeDirectory(tenantId: string): Promise<DirectoryEmployee[]> {
    const employees = await this.employeeModel
      .find({
        tenantId: new Types.ObjectId(tenantId),
        employmentStatus: {
          $nin: [EmploymentStatus.TERMINATED, EmploymentStatus.RESIGNED],
        },
      })
      .select('firstName lastName jobTitle')
      .sort({ firstName: 1 })
      .lean();

    return employees.map((e) => ({
      _id: (e._id as Types.ObjectId).toString(),
      firstName: e.firstName,
      lastName: e.lastName,
      jobTitle: e.jobTitle,
    }));
  }

  async getEmployeeById(
    employeeId: string,
    tenantId: string,
  ): Promise<EmployeeDocument> {
    const employee = await this.employeeModel
      .findOne({ _id: employeeId, tenantId: new Types.ObjectId(tenantId) })
      .populate('teamId', 'name description lead')
      .populate('locationId', 'name country city timezone')
      .populate('userId', 'email status roles')
      .populate('reportsToManagerId', 'firstName lastName jobTitle')
      .populate('reportsToTenantId', 'firstName lastName')
      .lean();

    if (!employee) throw new NotFoundException('Employee not found');
    return employee as EmployeeDocument;
  }

  async getEmployeeStats(tenantId: string) {
    const tId = new Types.ObjectId(tenantId);

    const [
      total,
      byStatus,
      byTeam,
      byLocation,
      recentJoins,
      teamCount,
      locationCount,
    ] = await Promise.all([
      this.employeeModel.countDocuments({ tenantId: tId }),
      this.employeeModel.aggregate([
        { $match: { tenantId: tId } },
        { $group: { _id: '$employmentStatus', count: { $sum: 1 } } },
      ]),
      this.employeeModel.aggregate([
        {
          $match: { tenantId: tId, employmentStatus: EmploymentStatus.ACTIVE },
        },
        { $group: { _id: '$teamId', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ]),
      this.employeeModel.aggregate([
        {
          $match: { tenantId: tId, employmentStatus: EmploymentStatus.ACTIVE },
        },
        { $group: { _id: '$locationId', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ]),
      this.employeeModel
        .find({
          tenantId: tId,
          employmentStatus: { $nin: ['terminated', 'resigned'] },
        })
        .sort({ createdAt: -1 })
        .limit(5)
        .populate('teamId', 'name')
        .populate('locationId', 'name')
        .select('firstName lastName jobTitle teamId locationId startDate')
        .lean(),
      this.teamModel.countDocuments({ tenantId: tId, isActive: true }),
      this.locationModel.countDocuments({ tenantId: tId, isActive: true }),
    ]);

    const statusMap = byStatus.reduce(
      (m, s) => ({ ...m, [s._id]: s.count }),
      {} as Record<string, number>,
    );

    const terminatedCount = statusMap[EmploymentStatus.TERMINATED] ?? 0;
    const resignedCount = statusMap[EmploymentStatus.RESIGNED] ?? 0;

    return {
      // `total` is kept as-is (every employee record, archived or not) for
      // backward compatibility — the headcount the UI actually shows is
      // activeHeadcount below, since a terminated/resigned employee isn't
      // part of headcount any more (see EmployeeService.getEmployees).
      total,
      active: statusMap[EmploymentStatus.ACTIVE] ?? 0,
      onLeave: statusMap[EmploymentStatus.ON_LEAVE] ?? 0,
      probation: statusMap[EmploymentStatus.PROBATION] ?? 0,
      terminated: terminatedCount,
      resigned: resignedCount,
      // Everyone currently on the books — active, on leave, on probation,
      // suspended — i.e. total minus the archived (terminated/resigned).
      activeHeadcount: total - terminatedCount - resignedCount,
      archivedCount: terminatedCount + resignedCount,
      teamCount,
      locationCount,
      byTeam,
      byLocation,
      recentJoins,
    };
  }

  // ═══════════════════════════════════════════════════════════
  // UPDATE / TERMINATE
  // ═══════════════════════════════════════════════════════════

  async updateEmployee(
    employeeId: string,
    tenantId: string,
    dto: UpdateEmployeeDto,
  ): Promise<EmployeeDocument> {
    const update: any = { ...dto };
    // Validated and converted below; never written straight from the request.
    delete update.additionalTeamIds;
    if (dto.startDate) update.startDate = new Date(dto.startDate);
    if (dto.endDate) update.endDate = new Date(dto.endDate);
    if (dto.dateOfBirth) update.dateOfBirth = new Date(dto.dateOfBirth);
    if (dto.probationEndDate)
      update.probationEndDate = new Date(dto.probationEndDate);
    // Team and location must belong to this tenant (this is also how the
    // Owner's record is placed in a team and location).
    if (dto.teamId) {
      const team = await this.teamModel.findOne({
        _id: new Types.ObjectId(dto.teamId),
        tenantId: new Types.ObjectId(tenantId),
      });
      if (!team) throw new NotFoundException('Team not found');
      update.teamId = team._id;
    }
    if (dto.locationId) {
      const loc = await this.locationModel.findOne({
        _id: new Types.ObjectId(dto.locationId),
        tenantId: new Types.ObjectId(tenantId),
      });
      if (!loc) throw new NotFoundException('Location not found');
      update.locationId = loc._id;
    }

    // Changing an employee's email must also change their login email —
    // they're the same person logging in with it. Previously only
    // Employee.email was updated, leaving User.email stale: the welcome
    // email (and anything else addressed to employee.email) would go to
    // the new address while the account could still only be found by
    // the old one, so logging in with the new email as advertised
    // returned "invalid credentials".
    if (dto.email) {
      const newEmail = dto.email.toLowerCase();
      const current = await this.employeeModel
        .findOne({ _id: employeeId, tenantId: new Types.ObjectId(tenantId) })
        .select('email userId')
        .lean();
      if (!current) throw new NotFoundException('Employee not found');

      if (newEmail !== (current as any).email?.toLowerCase()) {
        const emailTaken = await this.userModel.findOne({
          email: newEmail,
          _id: { $ne: (current as any).userId },
        });
        if (emailTaken) {
          throw new ConflictException(
            'This email is already registered on the platform',
          );
        }
      }
      update.email = newEmail;
    }

    // Every allowance always carries the employee's own salary
    // currency. This PATCH may change allowances without touching
    // salaryCurrency (or vice versa), so resolve the currency to use
    // against whichever one actually applies: the incoming
    // salaryCurrency if this request sets it, otherwise the
    // employee's current one.
    if (dto.allowances) {
      const currency =
        dto.salaryCurrency ??
        (
          await this.employeeModel
            .findOne({
              _id: employeeId,
              tenantId: new Types.ObjectId(tenantId),
            })
            .select('salaryCurrency')
            .lean()
        )?.salaryCurrency ??
        'RWF';
      update.allowances = dto.allowances.map((a) => ({
        key: a.key,
        label: a.label,
        amount: a.amount,
        currency,
      }));
    } else if (dto.salaryCurrency) {
      // salaryCurrency changed but this PATCH didn't touch allowances —
      // re-stamp any already-stored allowances to the new currency too,
      // so they never drift out of sync with the salary they're meant
      // to always match (amounts are left as-is, same as how the salary
      // figure itself isn't re-converted by a currency-only change).
      const existing = await this.employeeModel
        .findOne({ _id: employeeId, tenantId: new Types.ObjectId(tenantId) })
        .select('allowances')
        .lean();
      if (existing?.allowances?.length) {
        update.allowances = existing.allowances.map((a) => ({
          key: a.key,
          label: a.label,
          amount: a.amount,
          currency: dto.salaryCurrency,
        }));
      }
    }

    // Reinstating someone from terminated/resigned back into a live
    // status (active, probation, on_leave, suspended) occupies a
    // seat again — enforce the same plan limit createEmployee does.
    // Without this, a tenant at their seat cap could terminate one
    // person, hire a replacement to refill the freed seat, then
    // PATCH the terminated person's employmentStatus straight back
    // to "active" here and end up over the limit again.
    if (dto.employmentStatus) {
      const freedStatuses: EmploymentStatus[] = [
        EmploymentStatus.TERMINATED,
        EmploymentStatus.RESIGNED,
      ];
      if (!freedStatuses.includes(dto.employmentStatus)) {
        const existing = await this.employeeModel
          .findOne({ _id: employeeId, tenantId: new Types.ObjectId(tenantId) })
          .select('employmentStatus')
          .lean();
        if (
          existing &&
          freedStatuses.includes(
            (existing as any).employmentStatus as EmploymentStatus,
          )
        ) {
          await this.enforceUserLimit(tenantId);
        }
      }
    }

    if (
      dto.hierarchyRole !== undefined ||
      dto.reportsToManagerId !== undefined ||
      dto.actsAsHod !== undefined ||
      dto.reportsToOwner !== undefined
    ) {
      const current = await this.employeeModel.findOne({
        _id: employeeId,
        tenantId: new Types.ObjectId(tenantId),
      });
      if (!current) throw new NotFoundException('Employee not found');

      const newRole = dto.hierarchyRole ?? current.hierarchyRole;
      const newTeamId = dto.teamId ?? current.teamId?.toString();

      const directReportCount = await this.employeeModel.countDocuments({
        tenantId: new Types.ObjectId(tenantId),
        reportsToManagerId: current._id,
        employmentStatus: { $nin: ['terminated', 'resigned'] },
      });

      if (directReportCount > 0 && newRole !== current.hierarchyRole) {
        throw new BadRequestException(
          `Cannot change this person's role — ${directReportCount} employee(s) currently report to them. Reassign those reports first.`,
        );
      }

      // A Manager may act as the team's Head of Department; nobody else can.
      if (dto.actsAsHod && newRole !== EmployeeHierarchyRole.MANAGER) {
        throw new BadRequestException(
          'Only a Manager can act as Head of Department.',
        );
      }
      const newActsAsHod =
        newRole === EmployeeHierarchyRole.MANAGER
          ? (dto.actsAsHod ?? !!current.actsAsHod)
          : false;

      if (
        newRole === EmployeeHierarchyRole.HEAD_OF_DEPARTMENT ||
        newActsAsHod
      ) {
        if (dto.reportsToManagerId) {
          throw new BadRequestException(
            'A Head of Department does not report to another employee.',
          );
        }
        if (!newTeamId) {
          throw new BadRequestException(
            'A Head of Department must be assigned to a team (the department they head).',
          );
        }
        // One head per team. Skipped for someone who already is this team's
        // head and is just being re-saved.
        const alreadyHeadOfThisTeam =
          isHeadOfDepartment(current) &&
          current.teamId?.toString() === newTeamId;
        if (!alreadyHeadOfThisTeam) {
          await this.assertTeamHasNoHead(
            new Types.ObjectId(tenantId),
            newTeamId,
            current._id as Types.ObjectId,
          );
        }
        update.reportsToManagerId = null;
        update.reportsToTenantId = new Types.ObjectId(tenantId);
      } else if (
        // Reports straight to the owner (lean organisation, no managers).
        // Explicit when asked for; otherwise kept for someone who already
        // is a regular employee reporting to the owner and isn't being
        // handed to a Manager in this save.
        newRole === EmployeeHierarchyRole.REGULAR &&
        !dto.reportsToManagerId &&
        (dto.reportsToOwner ??
          (current.hierarchyRole === EmployeeHierarchyRole.REGULAR &&
            !current.reportsToManagerId &&
            !!current.reportsToTenantId))
      ) {
        update.reportsToManagerId = null;
        update.reportsToTenantId = new Types.ObjectId(tenantId);
      } else {
        if (dto.reportsToOwner) {
          throw new BadRequestException(
            'Only a regular employee can be set to report directly to the owner, and not while also choosing a Manager.',
          );
        }
        const targetId =
          dto.reportsToManagerId ?? current.reportsToManagerId?.toString();
        if (!targetId) {
          throw new BadRequestException(
            newRole === EmployeeHierarchyRole.MANAGER
              ? 'A Manager must report to a Head of Department — or tick "Acts as Head of Department" if the team has none.'
              : 'An employee must report to a Manager — or choose "Reports directly to the owner" if there are no managers.',
          );
        }

        const target = await this.employeeModel.findOne({
          _id: new Types.ObjectId(targetId),
          tenantId: new Types.ObjectId(tenantId),
        });
        // A Manager reports to a HoD (real or acting); everyone else to a
        // Manager — including a Manager acting as the HoD.
        const targetOk =
          !!target &&
          (newRole === EmployeeHierarchyRole.MANAGER
            ? isHeadOfDepartment(target)
            : target.hierarchyRole === EmployeeHierarchyRole.MANAGER);
        if (!target || !targetOk) {
          throw new BadRequestException(
            newRole === EmployeeHierarchyRole.MANAGER
              ? 'The selected person is not a Head of Department.'
              : 'The selected person is not a Manager.',
          );
        }
        if (!leadsTeam(target, newTeamId)) {
          throw new BadRequestException(
            'The selected manager/HoD does not lead this team.',
          );
        }

        update.reportsToManagerId = target._id;
        update.reportsToTenantId = null;
      }

      update.actsAsHod = newActsAsHod;
      update.hierarchyRole = newRole;
    }

    // ── Extra teams this Manager / HoD also leads ────────────
    if (
      dto.additionalTeamIds !== undefined ||
      dto.teamId !== undefined ||
      dto.hierarchyRole !== undefined ||
      dto.actsAsHod !== undefined
    ) {
      const tId = new Types.ObjectId(tenantId);
      const cur = await this.employeeModel.findOne({
        _id: employeeId,
        tenantId: tId,
      });
      if (!cur) throw new NotFoundException('Employee not found');

      const newRole: EmployeeHierarchyRole =
        update.hierarchyRole ?? cur.hierarchyRole;
      const newActsAsHod: boolean = update.actsAsHod ?? !!cur.actsAsHod;
      const newTeamId = (update.teamId ?? cur.teamId)?.toString() ?? null;
      const canLeadMore =
        newRole === EmployeeHierarchyRole.MANAGER ||
        newRole === EmployeeHierarchyRole.HEAD_OF_DEPARTMENT;
      const explicit = dto.additionalTeamIds !== undefined;
      const existing = (cur.additionalTeamIds ?? []).map((t) => t.toString());

      // Someone who is no longer a Manager / HoD simply stops leading extra
      // teams; asking for extra teams for them is an error (see resolve…).
      const requested = explicit
        ? dto.additionalTeamIds
        : canLeadMore
          ? existing
          : [];

      const resolved = await this.resolveAdditionalTeams({
        tenantId: tId,
        role: newRole,
        isHead:
          newRole === EmployeeHierarchyRole.HEAD_OF_DEPARTMENT || newActsAsHod,
        teamId: newTeamId,
        requested,
        exceptEmployeeId: cur._id as Types.ObjectId,
      });

      // Don't let a team be dropped while people there still report to this
      // person — they would be left without a manager.
      const keep = new Set(resolved.map((t) => t.toString()));
      if (newTeamId) keep.add(newTeamId);
      const dropped = existing.filter((t) => !keep.has(t));
      if (dropped.length > 0) {
        const stranded = await this.employeeModel.countDocuments({
          tenantId: tId,
          reportsToManagerId: cur._id,
          teamId: { $in: dropped.map((t) => new Types.ObjectId(t)) },
          employmentStatus: { $nin: ['terminated', 'resigned'] },
        });
        if (stranded > 0) {
          throw new BadRequestException(
            `Cannot stop leading ${dropped.length === 1 ? 'that team' : 'those teams'} — ${stranded} employee(s) there still report to this person. Reassign them first.`,
          );
        }
      }

      update.additionalTeamIds = resolved;
    }

    const employee = await this.employeeModel
      .findOneAndUpdate(
        { _id: employeeId, tenantId: new Types.ObjectId(tenantId) },
        { $set: update },
        { new: true },
      )
      .lean();

    if (!employee) throw new NotFoundException('Employee not found');

    if (dto.firstName || dto.lastName || dto.phone || dto.email) {
      const userUpdate: any = {};
      if (dto.firstName) userUpdate.firstName = dto.firstName;
      if (dto.lastName) userUpdate.lastName = dto.lastName;
      if (dto.phone) userUpdate.phone = dto.phone;
      if (dto.email) userUpdate.email = dto.email.toLowerCase();
      await this.userModel.findByIdAndUpdate(
        (employee as any).userId,
        userUpdate,
      );
    }

    return employee as EmployeeDocument;
  }

  // ═══════════════════════════════════════════════════════════
  // DELETE EMPLOYEE
  // ═══════════════════════════════════════════════════════════
  //
  // Distinct from terminateEmployee: termination is a status change
  // that preserves the record (and creates an offboarding record) for
  // someone who genuinely worked here. Delete is for permanently
  // removing a record outright — e.g. a duplicate entry or someone
  // added by mistake — and is guarded much more conservatively since
  // it can't be undone.
  //
  // Blocked outright for:
  //   - the Owner record (the tenant's own seat; can't be removed
  //     this way — there's no one to transfer tenancy to)
  //   - anyone with active direct reports (same reasoning as
  //     terminateEmployee — reassign them first)
  //   - anyone with payroll history (a Payslip referencing them) or
  //     an outstanding loan balance — financial/compliance records
  //     must never be silently orphaned by a hard delete; Terminate
  //     is the right action for someone who's actually been paid
  //
  // On an allowed delete, records that exist solely to describe this
  // one employee and have no standalone value or audit significance
  // once they're gone are cascade-removed along with them (their
  // login account, uploaded documents, leave requests, probation
  // record, onboarding record) — left dangling, these would either
  // show up as broken/crashing references in populate-dependent
  // views (e.g. exactly the "overdue forever" probation bug Round 3
  // fixed, for someone whose Employee row no longer even exists) or
  // sit as meaningless orphaned rows with no one to point to.
  //
  // Deliberately NOT cascaded — these are genuine historical/audit
  // records whose value outlives the employment relationship, and
  // every one of them already denormalizes the fields (name, job
  // title, etc.) that a UI needs to display them even once the
  // employeeId reference is dangling: contracts, performance reviews,
  // disputes, requisitions, succession-plan successor entries,
  // resolved/historical loans, GRC meeting/audit/BCP participation,
  // learning records, vendor assignments.
  async deleteEmployee(tenantId: string, employeeId: string): Promise<void> {
    const tId = new Types.ObjectId(tenantId);
    const employee = await this.employeeModel.findOne({
      _id: employeeId,
      tenantId: tId,
    });
    if (!employee) throw new NotFoundException('Employee not found');

    if (employee.hierarchyRole === EmployeeHierarchyRole.OWNER) {
      throw new BadRequestException('The Owner record cannot be deleted.');
    }

    const directReportCount = await this.employeeModel.countDocuments({
      tenantId: tId,
      reportsToManagerId: employee._id,
      employmentStatus: {
        $nin: [EmploymentStatus.TERMINATED, EmploymentStatus.RESIGNED],
      },
    });
    if (directReportCount > 0) {
      throw new BadRequestException(
        `${employee.firstName} ${employee.lastName} has ${directReportCount} employee(s) reporting to them. Reassign those reports before deleting this record.`,
      );
    }

    const payslipCount = await this.payslipModel.countDocuments({
      employeeId: employee._id,
    });
    if (payslipCount > 0) {
      throw new BadRequestException(
        `${employee.firstName} ${employee.lastName} has payroll history and can't be deleted. Use "Terminate" instead to preserve their payroll and financial records.`,
      );
    }

    const outstandingLoan = await this.loanModel.findOne({
      employeeId: employee._id,
      status: { $in: [LoanStatus.ACTIVE, LoanStatus.PAUSED] },
      outstandingBalance: { $gt: 0 },
    });
    if (outstandingLoan) {
      throw new BadRequestException(
        `${employee.firstName} ${employee.lastName} has an outstanding loan balance. Resolve or cancel it before deleting this record.`,
      );
    }

    await Promise.all([
      this.userModel.findByIdAndDelete(employee.userId),
      this.documentFileModel.deleteMany({ employeeId: employee._id }),
      this.onboardingModel.deleteMany({ employeeId: employee._id }),
      this.probationRecordModel.deleteMany({ employeeId: employee._id }),
      this.leaveRequestModel.deleteMany({ employeeId: employee._id }),
    ]);

    await this.employeeModel.deleteOne({ _id: employee._id, tenantId: tId });
  }

  async suspendEmployee(
    tenantId: string,
    employeeId: string,
    dto: SuspendEmployeeDto,
  ): Promise<EmployeeDocument> {
    const employee = await this.employeeModel.findOne({
      _id: employeeId,
      tenantId: new Types.ObjectId(tenantId),
    });
    if (!employee) throw new NotFoundException('Employee not found');
    if (employee.hierarchyRole === EmployeeHierarchyRole.OWNER) {
      throw new BadRequestException('The Owner record cannot be suspended.');
    }

    if (
      [EmploymentStatus.TERMINATED, EmploymentStatus.RESIGNED].includes(
        employee.employmentStatus,
      )
    ) {
      throw new BadRequestException(
        'Cannot suspend someone who has already left the organization.',
      );
    }
    if (employee.employmentStatus === EmploymentStatus.SUSPENDED) {
      throw new ConflictException('This employee is already suspended.');
    }

    const endDate = new Date(dto.endDate);
    if (endDate <= new Date()) {
      throw new BadRequestException(
        'Suspension end date must be in the future.',
      );
    }

    employee.employmentStatus = EmploymentStatus.SUSPENDED;
    employee.suspensionReason = dto.reason;
    employee.suspensionStartDate = new Date();
    employee.suspensionEndDate = endDate;
    if (dto.contractId) {
      employee.suspensionLetterContractId = new Types.ObjectId(dto.contractId);
    }
    await employee.save();

    if (employee.userId) {
      await this.userModel.findByIdAndUpdate(employee.userId, {
        status: AccountStatus.SUSPENDED,
      });
    }

    return employee;
  }

  // Manual early end to a suspension — the automatic path (login
  // time, once suspensionEndDate has passed) is separate, in
  // AuthService.login.
  async reinstateEmployee(
    tenantId: string,
    employeeId: string,
  ): Promise<EmployeeDocument> {
    const employee = await this.employeeModel.findOne({
      _id: employeeId,
      tenantId: new Types.ObjectId(tenantId),
    });
    if (!employee) throw new NotFoundException('Employee not found');
    if (employee.employmentStatus !== EmploymentStatus.SUSPENDED) {
      throw new BadRequestException(
        'This employee is not currently suspended.',
      );
    }

    employee.employmentStatus = EmploymentStatus.ACTIVE;
    employee.suspensionReason = null;
    employee.suspensionStartDate = null;
    employee.suspensionEndDate = null;
    await employee.save();

    if (employee.userId) {
      await this.userModel.findByIdAndUpdate(employee.userId, {
        status: AccountStatus.ACTIVE,
      });
    }

    return employee;
  }

  async terminateEmployee(
    tenantId: string,
    employeeId: string,
    dto: TerminateEmployeeDto,
  ): Promise<EmployeeDocument> {
    console.log('[terminateEmployee] DEBUG', {
      employeeId,
      employeeIdType: typeof employeeId,
      employeeIdLength: employeeId?.length,
      isValidObjectId: Types.ObjectId.isValid(employeeId),
      tenantId,
      tenantIdType: typeof tenantId,
    });

    const employee = await this.employeeModel.findOne({
      _id: employeeId,
      tenantId: new Types.ObjectId(tenantId),
    });
    if (!employee) throw new NotFoundException('Employee not found');
    if (employee.hierarchyRole === EmployeeHierarchyRole.OWNER) {
      throw new BadRequestException('The Owner record cannot be terminated.');
    }

    const existingProcess = await this.offboardingService.findActiveForEmployee(
      tenantId,
      (employee._id as Types.ObjectId).toString(),
    );
    if (existingProcess) {
      throw new BadRequestException(
        'This employee already has an offboarding process in progress.',
      );
    }

    const directReportCount = await this.employeeModel.countDocuments({
      tenantId: new Types.ObjectId(tenantId),
      reportsToManagerId: employee._id,
      employmentStatus: { $nin: ['terminated', 'resigned'] },
    });

    if (directReportCount > 0) {
      if (!dto.reassignDirectReportsTo) {
        throw new BadRequestException(
          `${employee.firstName} ${employee.lastName} has ${directReportCount} employee(s) reporting to them. Choose a replacement, or explicitly clear their reporting line, before terminating.`,
        );
      }

      const target =
        dto.reassignDirectReportsTo === 'clear'
          ? null
          : new Types.ObjectId(dto.reassignDirectReportsTo);

      if (target) {
        const replacement = await this.employeeModel.findById(target);
        if (!replacement) {
          throw new NotFoundException(
            'The selected replacement was not found.',
          );
        }
      }

      await this.reassignDirectReports(
        new Types.ObjectId(tenantId),
        employee._id as Types.ObjectId,
        target,
      );
    }

    if (dto.status !== 'terminated' && dto.status !== 'resigned') {
      throw new BadRequestException(
        'Offboarding can only be triggered for a "terminated" or "resigned" status.',
      );
    }

    const isTermination = dto.status === EmploymentStatus.TERMINATED;

    employee.endDate = new Date(dto.endDate);
    if (!isTermination) {
      // Resignation is voluntary and announced — the employee already
      // knows, so there's no notice/appeal process to sit through. Keep
      // today's behavior: flip immediately.
      employee.employmentStatus = dto.status as any;
    }
    // A dismissal, by contrast, is only a DECISION to offboard — not yet
    // a fact. Due process (notice, the appeal window, final pay, the
    // certificate of service) still has to run, and an appeal can
    // reverse it entirely. So the employee stays fully active — counted
    // in headcount, assignable, able to log in — until every one of the
    // 7 offboarding steps completes (certificate of service sent), at
    // which point OffboardingService calls finalizeTermination() below
    // to actually flip employmentStatus and deactivate their login.
    await employee.save();

    if (!isTermination) {
      // Lets ProbationService end an in-progress probation the moment
      // employment itself ends, rather than leaving the record open to
      // be endlessly (and wrongly) flagged "overdue" on the Probation
      // dashboard for someone who no longer works here. Same decoupled
      // event pattern as 'employee.probation.started' above. For a
      // termination this fires later, from finalizeTermination().
      this.eventEmitter.emit('employee.terminated', {
        tenantId,
        employeeId: (employee._id as Types.ObjectId).toString(),
      });
    }

    await this.offboardingService.createFromTermination({
      tenantId,
      employeeId: (employee._id as any).toString(),
      employeeName: `${employee.firstName} ${employee.lastName}`,
      jobTitle: employee.jobTitle,
      startDate: employee.startDate,
      endDate: new Date(dto.endDate),
      reason: dto.reason ?? null,
      status: dto.status,
      category: dto.category ?? null,
    });

    // The old "termination notice" email is gone — the tenant now
    // composes and sends the actual notice themselves, from Step 2 of
    // the offboarding flow (OffboardingService.sendNotice), with
    // whatever text they typed. Nothing automatic to send here anymore.

    return employee;
  }

  // Called once an offboarding record for a TERMINATION reaches
  // COMPLETED — i.e. all 7 steps are done and the certificate of
  // service has just been sent (see OffboardingService.
  // maybeFinalizeTermination). This is the moment the dismissal
  // becomes real: the employee drops out of headcount and every
  // "active employees" list, and their login stops working.
  // No-ops quietly if the employee is already terminated, so it's
  // always safe to call.
  async finalizeTermination(
    tenantId: string,
    employeeId: string,
  ): Promise<void> {
    const employee = await this.employeeModel.findOne({
      _id: employeeId,
      tenantId: new Types.ObjectId(tenantId),
    });
    if (
      !employee ||
      employee.employmentStatus === EmploymentStatus.TERMINATED
    ) {
      return;
    }

    employee.employmentStatus = EmploymentStatus.TERMINATED as any;
    await employee.save();

    if (employee.userId) {
      await this.userModel.findByIdAndUpdate(employee.userId, {
        status: AccountStatus.INACTIVE,
      });
    }

    this.eventEmitter.emit('employee.terminated', {
      tenantId,
      employeeId: (employee._id as Types.ObjectId).toString(),
    });
  }

  // The employee's own, self-submitted resignation (from their Notices
  // dashboard) — unlike a dismissal, this is voluntary and the employee
  // already knows, so it keeps today's "flip immediately" behavior: a
  // real RESIGNATION offboarding record is created right away, carrying
  // their own typed letter as both the notice content and the reason.
  async submitOwnResignation(
    userId: string,
    dto: { content: string; lastWorkingDay: string },
  ): Promise<EmployeeDocument> {
    const employee = await this.employeeModel.findOne({
      userId: new Types.ObjectId(userId),
    });
    if (!employee) throw new NotFoundException('Employee profile not found');

    const tenantId = (employee.tenantId as Types.ObjectId).toString();

    const existingProcess = await this.offboardingService.findActiveForEmployee(
      tenantId,
      (employee._id as Types.ObjectId).toString(),
    );
    if (existingProcess) {
      throw new BadRequestException(
        'An offboarding process is already in progress for you.',
      );
    }

    employee.employmentStatus = EmploymentStatus.RESIGNED as any;
    employee.endDate = new Date(dto.lastWorkingDay);
    await employee.save();

    const employeeName = `${employee.firstName} ${employee.lastName}`;

    this.eventEmitter.emit('employee.terminated', {
      tenantId,
      employeeId: (employee._id as Types.ObjectId).toString(),
    });

    // Lets the tenant know a resignation came in — nothing else in this
    // flow alerts them, since there was no tenant action that kicked it
    // off (unlike a termination, which the tenant obviously already
    // knows about). Sends both an email and an in-app notification.
    this.eventEmitter.emit('tenant.employee.resignation_submitted', {
      tenantId,
      employeeId: (employee._id as Types.ObjectId).toString(),
      employeeName,
      lastWorkingDay: new Date(dto.lastWorkingDay),
    });

    // `reason` is a plain-text field shown in the offboarding record's
    // "Notes" block (no HTML rendering there). The full typed letter,
    // as rich HTML, belongs in noticeContent instead (rendered properly
    // on both the tenant's Step 2 and the employee's own Notices page),
    // so strip tags here rather than dumping raw HTML into a plain-text
    // field. Previously capped at 300 chars, which just cut the text off
    // mid-sentence with no way to read the rest — the tenant-side "Notes"
    // block now clips its own preview and offers a "Read more" popup for
    // the full text, so this no longer needs to truncate at all.
    const plainTextReason = dto.content
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    await this.offboardingService.createFromTermination({
      tenantId,
      employeeId: (employee._id as Types.ObjectId).toString(),
      employeeName,
      jobTitle: employee.jobTitle,
      startDate: employee.startDate,
      endDate: new Date(dto.lastWorkingDay),
      reason: plainTextReason || 'Employee-submitted resignation',
      status: 'resigned',
      category: null,
      noticeContent: dto.content,
    });

    return employee;
  }

  // Called from OffboardingService.recordAppealOutcome() when an
  // appeal is upheld as "overturned" or "modified" — the termination
  // decision is reversed, so the employee goes back onto the books.
  // Distinct from reinstateEmployee() above, which ends a SUSPENSION;
  // this ends a TERMINATION. Direct-report reassignment made while
  // terminating is NOT undone automatically (the replacement manager
  // may already be settled in); HR re-assigns reports back manually
  // if that's what they want.
  async reverseTerminationByAppeal(
    tenantId: string,
    employeeId: string,
  ): Promise<EmployeeDocument> {
    const employee = await this.employeeModel.findOne({
      _id: employeeId,
      tenantId: new Types.ObjectId(tenantId),
    });
    if (!employee) throw new NotFoundException('Employee not found');

    employee.employmentStatus = EmploymentStatus.ACTIVE as any;
    employee.endDate = null as any;
    await employee.save();

    this.eventEmitter.emit('employee.reinstated', {
      tenantId,
      employeeId: (employee._id as Types.ObjectId).toString(),
    });

    return employee;
  }

  // ═══════════════════════════════════════════════════════════
  // EMPLOYEE SELF-SERVICE
  // ═══════════════════════════════════════════════════════════

  async getMyProfile(userId: string): Promise<EmployeeDocument> {
    const employee = await this.employeeModel
      .findOne({ userId: new Types.ObjectId(userId) })
      .populate('teamId', 'name description lead')
      .populate('locationId', 'name country city')
      .populate('reportsToManagerId', 'firstName lastName jobTitle')
      .lean();

    if (!employee) throw new NotFoundException('Employee profile not found');
    return employee as EmployeeDocument;
  }

  async updateMyProfile(
    userId: string,
    dto: {
      phone?: string;
      dateOfBirth?: string;
      address?: {
        street?: string;
        city?: string;
        state?: string;
        country?: string;
      };
      emergencyContactName?: string;
      emergencyContactPhone?: string;
      bankName?: string;
      bankAccountNumber?: string;
      nationality?: string;
      nationalId?: string;
      educationLevel?: string;
      occupationalCategory?: string;
      hasDisability?: boolean;
      disabilityNote?: string;
    },
  ): Promise<EmployeeDocument> {
    const employee = await this.employeeModel.findOne({
      userId: new Types.ObjectId(userId),
    });
    if (!employee) throw new NotFoundException('Employee profile not found');

    const update: any = {};
    if (dto.phone !== undefined) update.phone = dto.phone;
    if (dto.dateOfBirth !== undefined)
      update.dateOfBirth = dto.dateOfBirth ? new Date(dto.dateOfBirth) : null;
    if (dto.address !== undefined) update.address = dto.address;
    if (dto.emergencyContactName !== undefined)
      update.emergencyContactName = dto.emergencyContactName;
    if (dto.emergencyContactPhone !== undefined)
      update.emergencyContactPhone = dto.emergencyContactPhone;
    if (dto.nationality !== undefined) update.nationality = dto.nationality;
    if (dto.nationalId !== undefined) update.nationalId = dto.nationalId;
    if (dto.bankName !== undefined) update.bankName = dto.bankName;
    if (dto.bankAccountNumber !== undefined)
      update.bankAccountNumber = dto.bankAccountNumber;
    if (dto.educationLevel !== undefined)
      update.educationLevel = dto.educationLevel;
    if (dto.occupationalCategory !== undefined)
      update.occupationalCategory = dto.occupationalCategory;
    if (dto.hasDisability !== undefined)
      update.hasDisability = dto.hasDisability;
    if (dto.disabilityNote !== undefined)
      update.disabilityNote = dto.disabilityNote;

    const updated = await this.employeeModel
      .findByIdAndUpdate(employee._id, { $set: update }, { new: true })
      .lean();

    if (dto.phone) {
      await this.userModel.findByIdAndUpdate(userId, { phone: dto.phone });
    }

    return updated as EmployeeDocument;
  }

  // ═══════════════════════════════════════════════════════════
  // REPORTING SYSTEM
  // ═══════════════════════════════════════════════════════════

  async getDirectReports(managerUserId: string): Promise<EmployeeDocument[]> {
    const manager = await this.employeeModel.findOne({
      userId: new Types.ObjectId(managerUserId),
    });
    if (!manager) throw new NotFoundException('Employee profile not found');

    if (manager.hierarchyRole !== EmployeeHierarchyRole.MANAGER) {
      throw new BadRequestException('Only a Manager has direct reports.');
    }

    return this.employeeModel
      .find({
        tenantId: manager.tenantId,
        reportsToManagerId: manager._id,
        employmentStatus: { $nin: ['terminated', 'resigned'] },
      })
      .populate('teamId', 'name')
      .populate('locationId', 'name')
      .sort({ firstName: 1 })
      .lean() as any;
  }

  async getDirectReportsOf(
    tenantId: string,
    employeeId: string,
  ): Promise<EmployeeDocument[]> {
    return this.employeeModel
      .find({
        tenantId: new Types.ObjectId(tenantId),
        reportsToManagerId: new Types.ObjectId(employeeId),
        employmentStatus: { $nin: ['terminated', 'resigned'] },
      })
      .select('firstName lastName jobTitle teamId locationId')
      .populate('teamId', 'name')
      .populate('locationId', 'name')
      .sort({ firstName: 1 })
      .lean() as any;
  }

  async getDepartmentTree(hodUserId: string): Promise<{
    managers: (EmployeeDocument & { directReports: EmployeeDocument[] })[];
  }> {
    const hod = await this.employeeModel.findOne({
      userId: new Types.ObjectId(hodUserId),
    });
    if (!hod) throw new NotFoundException('Employee profile not found');

    if (!isHeadOfDepartment(hod)) {
      throw new BadRequestException(
        'Only a Head of Department has a department tree.',
      );
    }

    const managers = await this.employeeModel
      .find({
        tenantId: hod.tenantId,
        reportsToManagerId: hod._id,
        // every team this head leads, not only their own
        teamId: { $in: ledTeamIds(hod).map((t) => new Types.ObjectId(t)) },
        employmentStatus: { $nin: ['terminated', 'resigned'] },
      })
      .populate('teamId', 'name')
      .populate('locationId', 'name')
      .sort({ firstName: 1 })
      .lean();

    if (managers.length === 0) {
      return { managers: [] };
    }

    const managerIds = managers.map((m) => m._id);
    const allReports = await this.employeeModel
      .find({
        tenantId: hod.tenantId,
        reportsToManagerId: { $in: managerIds },
        teamId: { $in: ledTeamIds(hod).map((t) => new Types.ObjectId(t)) }, // same reasoning
        employmentStatus: { $nin: ['terminated', 'resigned'] },
      })
      .populate('teamId', 'name')
      .sort({ firstName: 1 })
      .lean();

    const reportsByManagerId = new Map<string, any[]>();
    for (const emp of allReports) {
      const key = (emp as any).reportsToManagerId.toString();
      if (!reportsByManagerId.has(key)) reportsByManagerId.set(key, []);
      reportsByManagerId.get(key)!.push(emp);
    }

    return {
      managers: managers.map((m) => ({
        ...m,
        directReports: reportsByManagerId.get((m._id as any).toString()) ?? [],
      })) as any,
    };
  }

  // async getDepartmentTeam(hodUserId: string) {
  //   const hod = await this.employeeModel.findOne({
  //     userId: new Types.ObjectId(hodUserId),
  //   });
  //   if (!hod || hod.hierarchyRole !== 'head_of_department') return [];

  //   // HOP 1: managers who report to this HoD
  //   const managers = await this.employeeModel
  //     .find({
  //       reportsToManagerId: hod._id,
  //       hierarchyRole: 'manager',
  //       employmentStatus: { $nin: ['terminated', 'resigned'] },
  //     })
  //     .populate('teamId', 'name')
  //     .populate('locationId', 'name')
  //     .lean();

  //   const managerIds = managers.map((m) => m._id);

  //   // HOP 2: regulars who report to those managers
  //   const regulars =
  //     managerIds.length === 0
  //       ? []
  //       : await this.employeeModel
  //           .find({
  //             reportsToManagerId: { $in: managerIds },
  //             employmentStatus: { $nin: ['terminated', 'resigned'] },
  //           })
  //           .populate('teamId', 'name')
  //           .populate('locationId', 'name')
  //           .lean();

  //   // Return flat array — frontend groups by teamId?.name itself
  //   return [...managers, ...regulars];
  // }

  async promoteManagerToHeadOfDepartment(
    tenantId: string,
    teamId: string,
    promotedManagerId: string,
    regularsReassignToManagerId: string | null, // null ONLY valid if promotedManager has zero Regular reports
  ): Promise<{
    newHod: EmployeeDocument;
    reassignedManagers: number;
    reassignedRegulars: number;
  }> {
    const tId = new Types.ObjectId(tenantId);
    const tmId = new Types.ObjectId(teamId);

    const promotedManager = await this.employeeModel.findOne({
      _id: new Types.ObjectId(promotedManagerId),
      tenantId: tId,
      teamId: tmId,
      hierarchyRole: EmployeeHierarchyRole.MANAGER,
    });
    if (!promotedManager) {
      throw new NotFoundException('This person is not a Manager in this team.');
    }

    const currentHod = await this.employeeModel.findOne({
      tenantId: tId,
      teamId: tmId,
      hierarchyRole: EmployeeHierarchyRole.HEAD_OF_DEPARTMENT,
      employmentStatus: { $nin: ['terminated', 'resigned'] },
    });
    if (!currentHod) {
      throw new BadRequestException(
        'This team has no current Head of Department to replace.',
      );
    }
    if ((currentHod._id as any).toString() === promotedManagerId) {
      throw new BadRequestException(
        'This person is already the Head of Department.',
      );
    }

    // Check the promoted Manager's own Regular reports FIRST — fail
    // fast, before making any other change, if the required
    // reassignment target is missing or invalid.
    const regularReportCount = await this.employeeModel.countDocuments({
      tenantId: tId,
      reportsToManagerId: promotedManager._id,
      employmentStatus: { $nin: ['terminated', 'resigned'] },
    });

    let validatedRegularsTarget: Types.ObjectId | null = null;
    if (regularReportCount > 0) {
      if (!regularsReassignToManagerId) {
        throw new BadRequestException(
          `${promotedManager.firstName} ${promotedManager.lastName} has ${regularReportCount} employee(s) reporting to them. Choose another Manager in this team to take them over before promoting.`,
        );
      }
      const newManagerTarget = await this.employeeModel.findOne({
        _id: new Types.ObjectId(regularsReassignToManagerId),
        tenantId: tId,
        teamId: tmId,
        hierarchyRole: EmployeeHierarchyRole.MANAGER,
        employmentStatus: { $nin: ['terminated', 'resigned'] },
      });
      if (!newManagerTarget) {
        throw new BadRequestException(
          'The selected replacement Manager was not found in this team.',
        );
      }
      if ((newManagerTarget._id as any).toString() === promotedManagerId) {
        throw new BadRequestException(
          'Cannot reassign reports to the same person being promoted.',
        );
      }
      validatedRegularsTarget = newManagerTarget._id as Types.ObjectId;
    }

    // All validated — now perform the actual changes.

    // 1. Demote the outgoing HoD back to Manager, reporting to the
    // NEW HoD (promotedManager) — they step down a level, not out.
    currentHod.hierarchyRole = EmployeeHierarchyRole.MANAGER;
    currentHod.reportsToTenantId = null;
    currentHod.reportsToManagerId = promotedManager._id as Types.ObjectId;
    await currentHod.save();

    // 2. Promote the Manager into the HoD slot.
    promotedManager.hierarchyRole = EmployeeHierarchyRole.HEAD_OF_DEPARTMENT;
    promotedManager.reportsToManagerId = null;
    promotedManager.reportsToTenantId = tId;
    await promotedManager.save();

    // 3. Move every Manager who reported to the OLD HoD onto the
    // NEW HoD. (The old HoD, now a Manager, was already pointed at
    // the new HoD in step 1 — this catches everyone ELSE who also
    // reported to them.)
    const reassignedManagers = await this.reassignDirectReports(
      tId,
      currentHod._id as Types.ObjectId,
      promotedManager._id as Types.ObjectId,
    );

    // 4. Move the promoted Manager's former Regular reports onto the
    // chosen replacement Manager (no-op if they had none).
    const reassignedRegulars = validatedRegularsTarget
      ? await this.reassignDirectReports(
          tId,
          promotedManager._id as Types.ObjectId,
          validatedRegularsTarget,
        )
      : 0;

    return { newHod: promotedManager, reassignedManagers, reassignedRegulars };
  }
  // ═══════════════════════════════════════════════════════════
  // PRIVATE
  // ═══════════════════════════════════════════════════════════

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

  /**
   * A team has one head: a real Head of Department OR a Manager acting as one.
   * Throws if the team already has one (other than `exceptEmployeeId`).
   */
  private async assertTeamHasNoHead(
    tenantId: Types.ObjectId,
    teamId: string,
    exceptEmployeeId?: Types.ObjectId | string,
    teamLabel = 'this team',
  ): Promise<void> {
    // Includes a head who leads this team as one of their additional teams.
    const existing = await this.employeeModel.findOne({
      tenantId,
      ...headsOfTeamsFilter([teamId]),
      employmentStatus: { $nin: ['terminated', 'resigned'] },
      ...(exceptEmployeeId && {
        _id: { $ne: new Types.ObjectId(exceptEmployeeId.toString()) },
      }),
    });
    if (!existing) return;
    const name = `${existing.firstName} ${existing.lastName}`;
    throw new ConflictException(
      existing.hierarchyRole === EmployeeHierarchyRole.HEAD_OF_DEPARTMENT
        ? `${name} is already the Head of Department for ${teamLabel}. Terminate/reassign them first, or choose a different team.`
        : `${name} is already acting as Head of Department for ${teamLabel}. Turn that off for them first, or choose a different team.`,
    );
  }

  /**
   * Validates the extra teams a Manager / Head of Department also leads and
   * returns them as ObjectIds (own team removed, duplicates removed).
   *
   *  - only a Manager or HoD can lead extra teams;
   *  - the person needs their own team first;
   *  - every team must exist in this tenant;
   *  - for a head (HoD, or Manager acting as one) none of those teams may
   *    already have a different head.
   */
  private async resolveAdditionalTeams(opts: {
    tenantId: Types.ObjectId;
    role: EmployeeHierarchyRole;
    isHead: boolean;
    teamId?: string | null;
    requested?: string[];
    exceptEmployeeId?: Types.ObjectId | string;
  }): Promise<Types.ObjectId[]> {
    const wanted = [...new Set((opts.requested ?? []).map(String))].filter(
      (id) => id !== opts.teamId,
    );
    if (wanted.length === 0) return [];

    if (
      opts.role !== EmployeeHierarchyRole.MANAGER &&
      opts.role !== EmployeeHierarchyRole.HEAD_OF_DEPARTMENT
    ) {
      throw new BadRequestException(
        'Only a Manager or Head of Department can lead more than one team.',
      );
    }
    if (!opts.teamId) {
      throw new BadRequestException(
        "Select this person's own team before adding other teams they lead.",
      );
    }

    const ids = wanted.map((id) => new Types.ObjectId(id));
    const teams = await this.teamModel
      .find({ _id: { $in: ids }, tenantId: opts.tenantId })
      .select('name')
      .lean();
    if (teams.length !== ids.length) {
      throw new NotFoundException('One of the selected teams was not found.');
    }

    if (opts.isHead) {
      for (const team of teams) {
        await this.assertTeamHasNoHead(
          opts.tenantId,
          String(team._id),
          opts.exceptEmployeeId,
          `the team "${team.name}"`,
        );
      }
    }
    return ids;
  }

  private async reassignDirectReports(
    tenantId: Types.ObjectId,
    fromEmployeeId: Types.ObjectId,
    toEmployeeId: Types.ObjectId | null, // null = explicitly clear, never silent
  ): Promise<number> {
    const result = await this.employeeModel.updateMany(
      {
        tenantId,
        reportsToManagerId: fromEmployeeId,
        employmentStatus: { $nin: ['terminated', 'resigned'] },
      },
      { $set: { reportsToManagerId: toEmployeeId } },
    );
    return result.modifiedCount;
  }
}
