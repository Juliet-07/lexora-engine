import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type EmployeeDocument = Employee & Document;
export type EmployeeAttendanceDocument = EmployeeAttendance & Document;

export enum EmploymentType {
  FULL_TIME = 'full_time',
  PART_TIME = 'part_time',
  CONTRACT = 'contract',
  INTERN = 'intern',
  CONSULTANT = 'consultant',
}

export enum WorkerCategory {
  EMPLOYEE = 'employee',
  CONSULTANT = 'consultant',
}

export enum EmploymentStatus {
  ACTIVE = 'active',
  ON_LEAVE = 'on_leave',
  SUSPENDED = 'suspended',
  TERMINATED = 'terminated',
  RESIGNED = 'resigned',
  PROBATION = 'probation',
}

export enum Gender {
  MALE = 'male',
  FEMALE = 'female',
  OTHER = 'other',
}

export enum EmployeeAttendanceStatus {
  PRESENT = 'present',
  LATE = 'late',
  REMOTE = 'remote',
  ABSENT = 'absent',
  ON_LEAVE = 'on_leave',
}

export enum EmployeeHierarchyRole {
  REGULAR = 'regular',
  MANAGER = 'manager',
  HEAD_OF_DEPARTMENT = 'head_of_department',
  OWNER = 'owner',
}

export enum EmployeeRecordType {
  NOTE = 'note',
  FIRST_WARNING = 'first_warning',
  SECOND_WARNING = 'second_warning',
  FINAL_WARNING = 'final_warning',
  SUSPENSION = 'suspension',
  TERMINATION = 'termination',
}

export enum EducationLevel {
  SECONDARY = 'secondary',
  TVET_DIPLOMA = 'tvet_diploma',
  BACHELORS = 'bachelors',
  MASTERS = 'masters',
  PHD = 'phd',
}

export enum OccupationalCategory {
  MANAGERS = 'managers',
  PROFESSIONALS = 'professionals',
  TECHNICIANS = 'technicians',
  CLERICAL = 'clerical',
  SERVICE_SALES = 'service_sales',
  ELEMENTARY = 'elementary',
}

@Schema({ _id: false })
export class NextOfKin {
  @Prop({ default: null }) name: string | null;
  @Prop({ default: null }) relationship: string | null;
  @Prop({ default: null }) phone: string | null;
}
export const NextOfKinSchema = SchemaFactory.createForClass(NextOfKin);

@Schema({ _id: false })
export class MedicalInfo {
  @Prop({ default: null }) bloodGroup: string | null;
  @Prop({ default: null }) allergies: string | null;
  @Prop({ default: null }) conditions: string | null;
  @Prop({ default: null }) medications: string | null;
  @Prop({ default: null }) doctorName: string | null;
  @Prop({ default: null }) doctorPhone: string | null;
}
export const MedicalInfoSchema = SchemaFactory.createForClass(MedicalInfo);

@Schema({ _id: false })
export class EmployeeReference {
  @Prop({ required: true }) name: string;
  @Prop({ default: null }) relationship: string | null;
  @Prop({ default: null }) email: string | null;
  @Prop({ default: null }) phone: string | null;
}
export const EmployeeReferenceSchema =
  SchemaFactory.createForClass(EmployeeReference);

@Schema({ _id: false })
export class EmployeeCertificate {
  @Prop({ required: true }) name: string; // display name, e.g. "AML Certification"
  @Prop({ required: true }) fileUrl: string;
  @Prop({ required: true }) originalFileName: string;
  @Prop({ default: () => new Date() }) uploadedAt: Date;
}
export const EmployeeCertificateSchema =
  SchemaFactory.createForClass(EmployeeCertificate);

@Schema({ _id: false })
export class EmployeeAllowance {
  @Prop({ required: true })
  key: string;

  @Prop({ required: true })
  label: string;

  @Prop({ required: true })
  amount: number;

  @Prop({ default: null })
  currency: string | null;
}
export const EmployeeAllowanceSchema =
  SchemaFactory.createForClass(EmployeeAllowance);

@Schema({ timestamps: true, collection: 'hr_employees' })
export class Employee {
  // ── Ownership ──────────────────────────────────────────────
  // tenantId: the organization this employee belongs to
  // teamId:   the department/team
  // locationId: the branch/office
  // userId:   linked User record for portal login
  @Prop({ type: Types.ObjectId, ref: 'User', required: true, index: true })
  tenantId: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'HrTeam', default: null, index: true })
  teamId: Types.ObjectId | null;

  // Extra teams this person ALSO leads, on top of their own team (teamId).
  // For lean organisations where one Manager / Head of Department looks
  // after several teams. Only meaningful for a Manager or HOD — see
  // utils/hierarchy.util.ts (ledTeamIds / leadsTeam).
  @Prop({ type: [{ type: Types.ObjectId, ref: 'HrTeam' }], default: [] })
  additionalTeamIds: Types.ObjectId[];

  @Prop({ type: Types.ObjectId, ref: 'HrLocation', default: null, index: true })
  locationId: Types.ObjectId | null;

  @Prop({ type: Types.ObjectId, ref: 'User', default: null })
  userId: Types.ObjectId | null;

  @Prop({ enum: WorkerCategory, default: WorkerCategory.EMPLOYEE, index: true })
  workerCategory: WorkerCategory;

  // ── Personal Info ──────────────────────────────────────────
  @Prop({ required: true, trim: true })
  firstName: string;

  @Prop({ required: true, trim: true })
  lastName: string;

  @Prop({ required: true, lowercase: true, trim: true, index: true })
  email: string;

  @Prop({ default: null })
  phone: string | null;

  @Prop({ enum: Gender, default: null })
  gender: Gender | null;

  @Prop({ default: null })
  dateOfBirth: Date | null;

  @Prop({ default: null })
  nationality: string | null;

  @Prop({ default: null })
  nationalId: string | null;

  @Prop({ type: Object, default: null })
  address: {
    street?: string;
    city?: string;
    state?: string;
    country?: string;
  } | null;

  @Prop({ default: null })
  emergencyContactName: string | null;

  @Prop({ default: null })
  emergencyContactPhone: string | null;

  @Prop({ type: NextOfKinSchema, default: null })
  nextOfKin: NextOfKin | null;

  @Prop({ type: MedicalInfoSchema, default: null })
  medicalInfo: MedicalInfo | null;

  @Prop({ type: [EmployeeReferenceSchema], default: [] })
  references: EmployeeReference[];

  @Prop({ type: [EmployeeCertificateSchema], default: [] })
  certificates: EmployeeCertificate[];

  // ── Employment Info ────────────────────────────────────────
  // Unique per tenant — see the (tenantId, employeeNumber) index below.
  @Prop({ required: true })
  employeeNumber: string;

  @Prop({ required: true })
  jobTitle: string;

  @Prop({
    enum: EmployeeHierarchyRole,
    default: EmployeeHierarchyRole.REGULAR,
    index: true,
  })
  hierarchyRole: EmployeeHierarchyRole;

  // A Manager who also acts as their team's Head of Department — for lean
  // organisations with no separate HOD. Only meaningful when hierarchyRole
  // is MANAGER. See utils/hierarchy.util.ts.
  @Prop({ default: false })
  actsAsHod: boolean;

  @Prop({ enum: EmploymentType, default: EmploymentType.FULL_TIME })
  employmentType: EmploymentType;

  @Prop({ type: Types.ObjectId, ref: 'Employee', default: null, index: true })
  reportsToManagerId: Types.ObjectId | null;

  @Prop({ enum: EmploymentStatus, default: EmploymentStatus.ACTIVE })
  employmentStatus: EmploymentStatus;

  @Prop({ type: Types.ObjectId, ref: 'User', default: null })
  reportsToTenantId: Types.ObjectId | null;

  @Prop({ default: 0 })
  onboardingStep: number;

  @Prop({ default: false })
  onboardingCompleted: boolean;

  @Prop({ required: true })
  startDate: Date;

  @Prop({ default: null })
  endDate: Date | null;

  @Prop({ default: null })
  probationEndDate: Date | null;

  // ── Compensation ───────────────────────────────────────────
  @Prop({ default: null })
  salary: number | null;

  @Prop({ default: 'RWF' })
  salaryCurrency: string;

  @Prop({ default: 'monthly' })
  salaryFrequency: string;

  @Prop({ default: null })
  bankName: string | null;

  @Prop({ default: null })
  bankAccountNumber: string | null;

  @Prop({ default: null })
  taxId: string | null;

  @Prop({ type: [EmployeeAllowanceSchema], default: [] })
  allowances: EmployeeAllowance[];

  // ── Overtime (deprecated) ───────────────────────────────────
  // Superseded Oct 2026 by the tenant-configurable OvertimePolicy
  // (per location or tenant-wide default — see
  // schemas/overtime-policy.schema.ts and
  // EmployeeOvertimeService#logOvertime), because overtime rules
  // differ by the country a tenant operates from and these two
  // fields hardcoded a single Rwanda-shaped rule (40hr week /
  // 1.5x) that no UI ever let a tenant change. Left in place,
  // unused, rather than removed, since dropping a Mongoose field
  // is low-value churn; no code reads them anymore.
  @Prop({ default: 40 })
  weeklyContractedHours: number;

  @Prop({ default: 1.5 })
  overtimeMultiplier: number;

  // ── Leave Balance ──────────────────────────────────────────
  @Prop({ default: 21 })
  annualLeaveBalance: number;

  @Prop({ default: 0 })
  annualLeaveUsed: number;

  @Prop({ default: 10 })
  sickLeaveBalance: number;

  @Prop({ default: 0 })
  sickLeaveUsed: number;

  // ── Documents ─────────────────────────────────────────────
  @Prop({
    type: [
      {
        name: String,
        url: String,
        uploadedAt: { type: Date, default: Date.now },
      },
    ],
    default: [],
  })
  documents: { name: string; url: string; uploadedAt: Date }[];

  @Prop({ default: null })
  avatarUrl: string | null;

  @Prop({ type: Object, default: {} })
  metadata: Record<string, any>;

  // ── Suspension ─────────────────────────────────────────────
  @Prop({ default: null })
  suspensionReason: string | null;

  @Prop({ default: null })
  suspensionStartDate: Date | null;

  // Reactivation is lazy, not scheduled — checked at login time
  // (see AuthService.login) rather than via a background job.
  @Prop({ default: null })
  suspensionEndDate: Date | null;

  // The issued suspension letter, if one was generated through the
  // Contracts system as part of suspending this person.
  @Prop({ type: Types.ObjectId, ref: 'Contract', default: null })
  suspensionLetterContractId: Types.ObjectId | null;

  // ── MIFOTRA reporting fields — self-reported ────────────────
  @Prop({ enum: EducationLevel, default: null })
  educationLevel: EducationLevel | null;

  @Prop({ enum: OccupationalCategory, default: null })
  occupationalCategory: OccupationalCategory | null;

  @Prop({ default: false })
  hasDisability: boolean;

  @Prop({ default: null })
  disabilityNote: string | null;
}

export const EmployeeSchema = SchemaFactory.createForClass(Employee);

// Employee numbers are a per-tenant sequence (EMP-0001 in every tenant), so
// they are unique per tenant — never globally.
EmployeeSchema.index(
  { tenantId: 1, employeeNumber: 1 },
  { unique: true, name: 'tenantId_1_employeeNumber_1' },
);

// ── Attendance — clientId removed ─────────────────────────────

@Schema({ timestamps: true, collection: 'hr_employee_attendance' })
export class EmployeeAttendance {
  @Prop({ type: Types.ObjectId, ref: 'Employee', required: true, index: true })
  employeeId: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'User', required: true, index: true })
  tenantId: Types.ObjectId;

  @Prop({ required: true })
  date: Date;

  @Prop({ required: true })
  clockIn: Date;

  @Prop({ default: null })
  clockOut: Date | null;

  @Prop({ default: 0 })
  breakMinutes: number;

  @Prop({ default: null })
  breakStartedAt: Date | null;

  @Prop({ default: null })
  hoursWorked: number | null;

  @Prop({ default: 'Office' })
  location: string;

  @Prop({
    enum: EmployeeAttendanceStatus,
    default: EmployeeAttendanceStatus.PRESENT,
  })
  status: EmployeeAttendanceStatus;

  @Prop({ default: null })
  note: string | null;
}

export const EmployeeAttendanceSchema =
  SchemaFactory.createForClass(EmployeeAttendance);

export type EmployeeLoanDocument = EmployeeLoan & Document;

export enum LoanStatus {
  PENDING = 'pending', // employee requested, awaiting tenant decision — invisible to payroll
  ACTIVE = 'active',
  REJECTED = 'rejected', // tenant declined the request
  PAID_OFF = 'paid_off',
  CANCELLED = 'cancelled',
  PAUSED = 'paused', // tenant can pause a deduction without cancelling the loan
}

export enum LoanCreatedBy {
  EMPLOYEE = 'employee',
  TENANT = 'tenant',
}

@Schema({ timestamps: true, collection: 'hr_employee_loans' })
export class EmployeeLoan {
  @Prop({ type: Types.ObjectId, ref: 'Employee', required: true, index: true })
  employeeId: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'User', required: true, index: true })
  tenantId: Types.ObjectId;

  @Prop({ required: true, trim: true })
  label: string; // e.g. "Salary Advance — June 2026", "Emergency Loan"

  @Prop({ required: true })
  principalAmount: number;

  @Prop({ required: true })
  currency: string;

  // For a PENDING request, this starts at 0 — the employee never
  // proposes an installment, only the tenant sets one, at approval
  // time. getActiveLoanDeductionsForEmployee() only reads loans
  // with status ACTIVE, so a 0 here on a pending request can never
  // accidentally reach payroll regardless of this placeholder value.
  @Prop({ required: true, default: 0 })
  monthlyInstallment: number;

  // Decremented by monthlyInstallment (or the remainder, if smaller)
  // each time a payroll run successfully deducts this loan.
  @Prop({ required: true })
  outstandingBalance: number;

  @Prop({ enum: LoanStatus, default: LoanStatus.ACTIVE })
  status: LoanStatus;

  @Prop({ default: () => new Date() })
  startDate: Date;

  @Prop({ default: null })
  endDate: Date | null;

  @Prop({ default: null })
  note: string | null;

  @Prop({ enum: LoanCreatedBy, required: true, default: LoanCreatedBy.TENANT })
  createdBy: LoanCreatedBy;

  @Prop({ default: null })
  requestedReason: string | null;

  @Prop({ type: Types.ObjectId, ref: 'User', default: null })
  decidedBy: Types.ObjectId | null;

  @Prop({ default: null })
  decidedAt: Date | null;

  @Prop({ default: null })
  rejectionReason: string | null;

  @Prop({
    type: [
      {
        payrollRunId: { type: Types.ObjectId, ref: 'PayrollRun' },
        amount: Number,
        deductedAt: Date,
      },
    ],
    default: [],
  })
  deductionHistory: {
    payrollRunId: Types.ObjectId;
    amount: number;
    deductedAt: Date;
  }[];
}

export const EmployeeLoanSchema = SchemaFactory.createForClass(EmployeeLoan);

export type EmployeeOvertimeLogDocument = EmployeeOvertimeLog & Document;

export enum OvertimeStatus {
  PENDING = 'pending', // employee logged it, awaiting tenant decision — counts as 0 for payroll until approved
  APPROVED = 'approved',
  REJECTED = 'rejected', // tenant declined — counts as 0 for payroll, same as never logging it
}

// Which kind of day the overtime was worked on, since the pay rate
// depends on it (Oct 2026 PO note). Weekend/ordinary is derived from
// workDate's day of week; public holiday is the employee's own flag
// at logging time — there's no tenant-maintained holiday calendar,
// so this is self-reported rather than system-detected.
export enum OvertimeDayType {
  ORDINARY = 'ordinary', // Monday–Friday, not flagged as a public holiday
  WEEKEND = 'weekend', // Saturday/Sunday, not flagged as a public holiday
  PUBLIC_HOLIDAY = 'public_holiday',
}

@Schema({ timestamps: true, collection: 'hr_employee_overtime_logs' })
export class EmployeeOvertimeLog {
  @Prop({ type: Types.ObjectId, ref: 'Employee', required: true, index: true })
  employeeId: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'User', required: true, index: true })
  tenantId: Types.ObjectId;

  // The specific date the overtime was worked — drives dayType below.
  @Prop({ required: true })
  workDate: Date;

  // Self-reported by the employee when logging — ticked when workDate
  // is a public holiday, even if it also happens to be a weekday.
  @Prop({ default: false })
  isPublicHoliday: boolean;

  // Snapshot of the day-type classification at logging time (derived
  // from workDate + isPublicHoliday), so a later change to either
  // never rewrites an already-logged entry's rate.
  @Prop({ enum: OvertimeDayType, required: true })
  dayType: OvertimeDayType;

  // Human-readable period this overtime applies to, e.g. "October 2026",
  // matching how PayrollRun.periodLabel is presented elsewhere.
  @Prop({ required: true, trim: true })
  periodLabel: string;

  @Prop({ required: true })
  periodStart: Date;

  @Prop({ required: true })
  periodEnd: Date;

  @Prop({ required: true, min: 0 })
  hoursLogged: number;

  // Snapshots of the rate/multiplier/currency in effect when the
  // employee logged the hours, so a later change to the employee's
  // salary or contract terms never rewrites an already-logged entry.
  @Prop({ required: true })
  hourlyRate: number;

  @Prop({ required: true })
  multiplier: number;

  @Prop({ required: true })
  amount: number;

  @Prop({ required: true })
  currency: string;

  @Prop({ default: null })
  note: string | null;

  @Prop({ enum: OvertimeStatus, default: OvertimeStatus.PENDING, index: true })
  status: OvertimeStatus;

  @Prop({ type: Types.ObjectId, ref: 'User', default: null })
  decidedBy: Types.ObjectId | null;

  @Prop({ default: null })
  decidedAt: Date | null;

  @Prop({ default: null })
  rejectionReason: string | null;
}

export const EmployeeOvertimeLogSchema =
  SchemaFactory.createForClass(EmployeeOvertimeLog);

export type EmployeeRecordDocument = EmployeeRecord & Document;
@Schema({ timestamps: true, collection: 'employee_records' })
export class EmployeeRecord {
  @Prop({ required: true, type: Types.ObjectId }) tenantId: Types.ObjectId;

  @Prop({ required: true, type: Types.ObjectId })
  employeeId: Types.ObjectId;

  @Prop({ required: true, enum: EmployeeRecordType }) type: string;

  @Prop({ required: true }) description: string;

  @Prop({ required: true, type: Types.ObjectId })
  recordedBy: Types.ObjectId;

  @Prop({ required: true }) recordedAt: Date;

  @Prop({ default: null }) emailSentAt: Date | null;

  @Prop({ default: null }) terminationTriggerError: string | null;
}

export const EmployeeRecordSchema =
  SchemaFactory.createForClass(EmployeeRecord);
