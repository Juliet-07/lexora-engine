import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  Bill,
  BillDocument,
  BillStatus,
} from '../../finance/schemas/purchases.schema';
import {
  Vendor,
  VendorDocument,
  VendorStatus,
  VendorApprovalStatus,
  DD_CHECKLIST,
} from '../schemas';
import {
  CreateVendorDto,
  UpdateVendorDto,
  AddVendorNoteDto,
  RequestVendorApprovalDto,
  DecideVendorApprovalDto,
  AddVendorApprovalCommentDto,
  AddVendorSpendDto,
} from '../dtos';
import {
  Employee,
  EmployeeDocument,
  EmployeeHierarchyRole,
} from '../../../hr/schemas/employee.schema';

// Real approver eligibility — enforced here, not just filtered in
// the UI. Anyone attempting to name an approver outside this set
// gets rejected server-side.
const ELIGIBLE_APPROVER_ROLES = [
  EmployeeHierarchyRole.MANAGER,
  EmployeeHierarchyRole.HEAD_OF_DEPARTMENT,
];

export const REVIEW_MONTHS: Record<string, number> = {
  Quarterly: 3,
  'Semi-annual': 6,
  Annual: 12,
  Biennial: 24,
};

@Injectable()
export class VendorService {
  constructor(
    @InjectModel(Vendor.name) private readonly model: Model<VendorDocument>,
    @InjectModel(Employee.name)
    private readonly employeeModel: Model<EmployeeDocument>,
    @InjectModel(Bill.name) private readonly billModel: Model<BillDocument>,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  // ── Spend, sourced from Finance ─────────────────────────────
  // A vendor's spend is what has actually been PAID to it: every
  // bill with this vendorId in status Paid (a bill raised from a
  // purchase order carries both the vendor and the poId, so a PO
  // that was billed and paid lands here automatically). Grouped by
  // the month of payment. Manually recorded months are kept only
  // for months that have no paid bill, so nothing is counted twice.
  // Always an array — older vendor documents have no `spend` field.
  private async withFinanceSpend<T extends { _id: any; spend?: any[] }>(
    tenantId: string,
    vendors: T[],
  ): Promise<
    (T & { spend: { month: string; amount: number; source: string }[] })[]
  > {
    if (!vendors.length) return [];
    const paid = await this.billModel
      .find({
        tenantId: new Types.ObjectId(tenantId),
        vendorId: { $in: vendors.map((v) => v._id) },
        status: BillStatus.PAID,
      })
      .select('vendorId amount paidAt updatedAt')
      .lean();
    const byVendor = new Map<string, Map<string, number>>();
    for (const b of paid) {
      const when = new Date((b as any).paidAt ?? (b as any).updatedAt);
      const month = `${when.getUTCFullYear()}-${String(when.getUTCMonth() + 1).padStart(2, '0')}`;
      const key = String(b.vendorId);
      const m = byVendor.get(key) ?? new Map<string, number>();
      m.set(month, (m.get(month) ?? 0) + (b.amount ?? 0));
      byVendor.set(key, m);
    }
    return vendors.map((v) => {
      const billed = byVendor.get(String(v._id)) ?? new Map<string, number>();
      const spend = [...billed.entries()].map(([month, amount]) => ({
        month,
        amount,
        source: 'bills',
      }));
      for (const e of v.spend ?? []) {
        if (!billed.has(e.month)) {
          spend.push({ month: e.month, amount: e.amount, source: 'manual' });
        }
      }
      spend.sort((a, b) => a.month.localeCompare(b.month));
      return { ...v, spend };
    });
  }

  private async getRawDoc(tenantId: string, id: string) {
    const doc = await this.model.findOne({
      _id: id,
      tenantId: new Types.ObjectId(tenantId),
    });
    if (!doc) throw new NotFoundException('Vendor not found');
    return doc;
  }

  private logActivity(v: VendorDocument, text: string) {
    v.activity.unshift({ at: new Date(), text } as any);
  }

  // ═══════════════════════════════════════════════════════════
  // REGISTRY
  // ═══════════════════════════════════════════════════════════

  async getAll(tenantId: string) {
    const vendors = await this.model
      .find({ tenantId: new Types.ObjectId(tenantId) })
      .sort({ createdAt: -1 })
      .lean();
    return this.withFinanceSpend(tenantId, vendors);
  }

  async getById(tenantId: string, id: string) {
    const v = await this.model
      .findOne({ _id: id, tenantId: new Types.ObjectId(tenantId) })
      .lean();
    if (!v) throw new NotFoundException('Vendor not found');
    const [withSpend] = await this.withFinanceSpend(tenantId, [v]);
    return withSpend;
  }

  async create(tenantId: string, dto: CreateVendorDto) {
    const created = await this.model.create({
      tenantId: new Types.ObjectId(tenantId),
      legalName: dto.legalName,
      tradingName: dto.tradingName ?? '',
      category: dto.category,
      serviceSummary: dto.serviceSummary ?? '',
      jurisdiction: dto.jurisdiction ?? '',
      registrationNumber: dto.registrationNumber ?? '',
      taxId: dto.taxId ?? '',
      contactName: dto.contactName ?? '',
      contactTitle: dto.contactTitle ?? '',
      contactEmail: dto.contactEmail ?? '',
      contactPhone: dto.contactPhone ?? '',
      website: dto.website ?? '',
      engagementType: dto.engagementType ?? '',
      annualValue: dto.annualValue ?? 0,
      currency: dto.currency ?? 'USD',
      paymentTerms: dto.paymentTerms ?? '',
      budgetCode: dto.budgetCode ?? '',
      usedByModules: dto.usedByModules ?? [],
      risk: dto.risk ?? undefined,
      reviewFrequency: dto.reviewFrequency ?? 'Annual',
      justification: dto.justification ?? '',
      status: VendorStatus.PENDING_DD,
      ddItems: DD_CHECKLIST.map((c) => ({
        label: c.label,
        hint: c.hint,
        done: false,
        documentName: '',
        documentUrl: '',
        uploadedAt: null,
        uploadedBy: '',
      })),
      activity: [{ at: new Date(), text: 'Vendor registered' }],
    });
    return created.toObject();
  }

  async update(tenantId: string, id: string, dto: UpdateVendorDto) {
    const v = await this.getRawDoc(tenantId, id);
    Object.entries(dto).forEach(([key, value]) => {
      if (value === undefined) return;
      if (key === 'nextReview') {
        (v as any).nextReview = new Date(value as string);
      } else {
        (v as any)[key] = value;
      }
    });
    await v.save();
    return v.toObject();
  }

  async setStatus(tenantId: string, id: string, status: VendorStatus) {
    const v = await this.getRawDoc(tenantId, id);
    v.status = status;
    this.logActivity(v, `Status changed to ${status}`);
    await v.save();
    return v.toObject();
  }

  // ═══════════════════════════════════════════════════════════
  // DUE DILIGENCE — a checklist item can only be marked done by
  // attaching a real document to it. There is no separate "toggle"
  // path that skips the upload.
  // ═══════════════════════════════════════════════════════════

  async uploadDdEvidence(
    tenantId: string,
    id: string,
    itemId: string,
    uploadedBy: string,
    file: Express.Multer.File,
  ) {
    const v = await this.getRawDoc(tenantId, id);
    const item = v.ddItems.find((d: any) => String(d._id) === itemId);
    if (!item) throw new NotFoundException('Checklist item not found');

    item.documentName = file.originalname;
    item.documentUrl = `/uploads/crm/vendors/${file.filename}`;
    item.uploadedAt = new Date();
    item.uploadedBy = uploadedBy;
    item.done = true;

    this.logActivity(v, `Evidence uploaded for "${item.label}"`);

    // This is the point the status actually changes — the moment
    // the last checklist item gets real evidence. Only fires while
    // still Pending DD, so it never overrides a status a tenant
    // has since moved on their own (e.g. Suspended).
    const allDone = v.ddItems.every((d) => d.done);
    if (allDone && v.status === VendorStatus.PENDING_DD) {
      v.status = VendorStatus.PENDING_APPROVAL;
      this.logActivity(
        v,
        'All due diligence items complete — ready for approval',
      );
    }

    await v.save();
    return v.toObject();
  }

  async removeDdEvidence(tenantId: string, id: string, itemId: string) {
    const v = await this.getRawDoc(tenantId, id);
    const item = v.ddItems.find((d: any) => String(d._id) === itemId);
    if (!item) throw new NotFoundException('Checklist item not found');

    item.documentName = '';
    item.documentUrl = '';
    item.uploadedAt = null;
    item.uploadedBy = '';
    item.done = false;

    this.logActivity(v, `Evidence removed for "${item.label}"`);
    await v.save();
    return v.toObject();
  }

  // ═══════════════════════════════════════════════════════════
  // NOTES
  // ═══════════════════════════════════════════════════════════

  async addNote(
    tenantId: string,
    id: string,
    author: string,
    dto: AddVendorNoteDto,
  ) {
    const v = await this.getRawDoc(tenantId, id);
    v.notes.unshift({
      at: new Date(),
      author,
      title: dto.title,
      body: dto.body ?? '',
    } as any);
    await v.save();
    return v.toObject();
  }

  // ═══════════════════════════════════════════════════════════
  // APPROVAL — real employee reference, restricted server-side to
  // Manager / Head of Department, exactly as requested.
  // ═══════════════════════════════════════════════════════════

  async getEligibleApprovers(tenantId: string) {
    const employees = await this.employeeModel
      .find({
        tenantId: new Types.ObjectId(tenantId),
        hierarchyRole: { $in: ELIGIBLE_APPROVER_ROLES },
      })
      .select('firstName lastName jobTitle hierarchyRole actsAsHod userId')
      .lean();
    return employees.map((e: any) => ({
      employeeId: String(e._id),
      name: `${e.firstName} ${e.lastName}`.trim(),
      jobTitle: e.jobTitle,
      hierarchyRole: e.hierarchyRole,
      actsAsHod: !!e.actsAsHod,
    }));
  }

  // Employee-side view — vendors this HOD/Manager still needs to
  // decide on, and ones they've already approved. Scoped to their
  // own employee record as approver, never every vendor in the
  // tenant. Returns empty lists (not an error) for an employee who
  // isn't currently an eligible approver — the tab simply has
  // nothing to show them, which is a legitimate, ordinary state.
  async getMyApprovals(tenantId: string, employeeId: string) {
    const [pending, approved] = await Promise.all([
      this.model
        .find({
          tenantId: new Types.ObjectId(tenantId),
          approverEmployeeId: new Types.ObjectId(employeeId),
          approvalStatus: VendorApprovalStatus.PENDING,
        })
        .sort({ approvalRequestedAt: -1 })
        .lean(),
      this.model
        .find({
          tenantId: new Types.ObjectId(tenantId),
          approverEmployeeId: new Types.ObjectId(employeeId),
          approvalStatus: VendorApprovalStatus.APPROVED,
        })
        .sort({ approvalDecidedAt: -1 })
        .lean(),
    ]);
    return { pending, approved };
  }

  async getMyApprovalsByUser(tenantId: string, userId: string) {
    const employee = await this.employeeModel
      .findOne({
        tenantId: new Types.ObjectId(tenantId),
        userId: new Types.ObjectId(userId),
      })
      .select('_id')
      .lean();
    // No linked employee record, or not currently an approver on
    // anything — an empty tab, not an error.
    if (!employee) return { pending: [], approved: [] };
    return this.getMyApprovals(tenantId, String(employee._id));
  }

  // Same detail an admin sees, but only reachable when the calling
  // employee is genuinely the approver on this vendor — never a
  // way for an employee to browse arbitrary vendor records.
  async getVendorForApprover(
    tenantId: string,
    userId: string,
    vendorId: string,
  ) {
    const employee = await this.employeeModel
      .findOne({
        tenantId: new Types.ObjectId(tenantId),
        userId: new Types.ObjectId(userId),
      })
      .select('_id')
      .lean();
    if (!employee) throw new NotFoundException('Vendor not found');

    const v = await this.model
      .findOne({
        _id: vendorId,
        tenantId: new Types.ObjectId(tenantId),
        approverEmployeeId: employee._id,
      })
      .lean();
    if (!v) throw new NotFoundException('Vendor not found');
    return v;
  }

  private assertDueDiligenceComplete(v: VendorDocument) {
    if (!v.ddItems.every((d) => d.done)) {
      throw new BadRequestException(
        'Complete due diligence — every checklist item needs its evidence uploaded — before requesting or giving approval.',
      );
    }
  }

  // Shared state transition for both the tenant-direct and
  // assigned-employee decision paths, so the actual rules can never
  // drift between them. Approval lands the vendor on "Approved" —
  // not "Active" — since contracting still has to happen and be
  // fully executed before the vendor is genuinely active.
  private applyApprovalDecision(
    v: VendorDocument,
    decision: 'approved' | 'rejected',
    note: string | undefined,
  ) {
    v.approvalStatus =
      decision === 'approved'
        ? VendorApprovalStatus.APPROVED
        : VendorApprovalStatus.REJECTED;
    v.approvalDecidedAt = new Date();
    v.approvalDecisionNote = note ?? '';

    if (decision === 'approved') {
      v.status = VendorStatus.APPROVED;
      this.logActivity(
        v,
        `Approved by ${v.approverName} — contracting can now begin`,
      );
    } else {
      v.status = VendorStatus.PENDING_DD;
      this.logActivity(v, `Rejected by ${v.approverName}`);
    }
  }

  async requestApproval(
    tenantId: string,
    id: string,
    dto: RequestVendorApprovalDto,
  ) {
    const employee = await this.employeeModel.findOne({
      _id: dto.approverEmployeeId,
      tenantId: new Types.ObjectId(tenantId),
    });
    if (!employee) throw new NotFoundException('Employee not found');
    if (!ELIGIBLE_APPROVER_ROLES.includes(employee.hierarchyRole)) {
      throw new BadRequestException(
        'Only employees who are a Head of Department or Manager can be set as an approver.',
      );
    }

    const v = await this.getRawDoc(tenantId, id);
    this.assertDueDiligenceComplete(v);

    v.approverEmployeeId = employee._id as any;
    v.approverName = `${employee.firstName} ${employee.lastName}`.trim();
    v.approvalStatus = VendorApprovalStatus.PENDING;
    v.approvalRequestedAt = new Date();
    v.approvalDecidedAt = null;
    v.approvalDecisionNote = '';
    v.status = VendorStatus.PENDING_APPROVAL;

    this.logActivity(v, `Approval requested from ${v.approverName}`);
    await v.save();

    // Real notification, both channels — once assigned, the
    // decision genuinely belongs to this person, not the tenant.
    if (employee.userId) {
      this.eventEmitter.emit('employee.vendor_approval.assigned', {
        tenantId,
        employeeUserId: String(employee.userId),
        vendorId: String(v._id),
        vendorName: v.legalName,
      });
    }

    return v.toObject();
  }

  // Tenant deciding directly — only reachable when nobody has been
  // assigned. Once a vendor is assigned to an employee, the
  // decision is genuinely theirs; the tenant route below refuses to
  // record one on their behalf.
  async decideApproval(
    tenantId: string,
    id: string,
    dto: DecideVendorApprovalDto,
  ) {
    const v = await this.getRawDoc(tenantId, id);

    if (v.approverEmployeeId) {
      throw new ForbiddenException(
        `This vendor's approval was assigned to ${v.approverName} — only they can decide. Wait for their decision, or reassign it.`,
      );
    }
    if (v.approvalStatus !== VendorApprovalStatus.NOT_REQUESTED) {
      throw new BadRequestException('This vendor has already been decided on.');
    }
    this.assertDueDiligenceComplete(v);

    v.approverName = 'Tenant';
    this.applyApprovalDecision(v, dto.decision, dto.note);
    await v.save();
    return v.toObject();
  }

  // Same decision, but reachable by the assigned approver
  // themselves — verified as the actual approverEmployeeId on this
  // vendor, never trusted from the request.
  async decideApprovalAsEmployee(
    tenantId: string,
    userId: string,
    vendorId: string,
    dto: DecideVendorApprovalDto,
  ) {
    const employee = await this.employeeModel
      .findOne({
        tenantId: new Types.ObjectId(tenantId),
        userId: new Types.ObjectId(userId),
      })
      .select('_id')
      .lean();
    if (!employee) throw new NotFoundException('Vendor not found');

    const v = await this.model.findOne({
      _id: vendorId,
      tenantId: new Types.ObjectId(tenantId),
      approverEmployeeId: employee._id,
    });
    if (!v) throw new NotFoundException('Vendor not found');
    if (v.approvalStatus !== VendorApprovalStatus.PENDING) {
      throw new BadRequestException(
        'This vendor has no pending approval request.',
      );
    }

    this.applyApprovalDecision(v, dto.decision, dto.note);
    await v.save();

    // Real notification back to the tenant — they assigned this
    // out, so they need to be told what was decided, not left to
    // notice it themselves.
    this.eventEmitter.emit('tenant.vendor_approval.decided', {
      tenantId,
      vendorId: String(v._id),
      vendorName: v.legalName,
      decision: dto.decision,
      decidedBy: v.approverName,
    });

    return v.toObject();
  }

  // The assigned approver leaves a comment for the tenant — before or
  // after deciding. Verified against approverEmployeeId, never trusted
  // from the request, and the tenant is notified.
  async addApprovalCommentAsEmployee(
    tenantId: string,
    userId: string,
    vendorId: string,
    dto: AddVendorApprovalCommentDto,
  ) {
    const text = (dto.text ?? '').trim();
    if (!text) throw new BadRequestException('Write a comment first.');
    const employee = await this.employeeModel
      .findOne({
        tenantId: new Types.ObjectId(tenantId),
        userId: new Types.ObjectId(userId),
      })
      .select('_id firstName lastName')
      .lean();
    if (!employee) throw new NotFoundException('Vendor not found');

    const v = await this.model.findOne({
      _id: vendorId,
      tenantId: new Types.ObjectId(tenantId),
      approverEmployeeId: employee._id,
    });
    if (!v) throw new NotFoundException('Vendor not found');

    const author =
      v.approverName ||
      `${(employee as any).firstName ?? ''} ${(employee as any).lastName ?? ''}`.trim() ||
      'Approver';
    v.approvalComments.push({
      at: new Date(),
      author,
      by: 'approver',
      text,
    } as any);
    this.logActivity(v, `${author} commented on the approval request`);
    await v.save();

    this.eventEmitter.emit('tenant.vendor_approval.commented', {
      tenantId,
      vendorId: String(v._id),
      vendorName: v.legalName,
      commentedBy: author,
      text,
    });
    return v.toObject();
  }

  // The tenant replies to the approver on the same thread. Only possible
  // once an approver has been assigned — there is nobody to answer
  // otherwise — and the approver is notified.
  async addApprovalCommentAsTenant(
    tenantId: string,
    vendorId: string,
    dto: AddVendorApprovalCommentDto,
  ) {
    const text = (dto.text ?? '').trim();
    if (!text) throw new BadRequestException('Write a reply first.');
    const v = await this.getRawDoc(tenantId, vendorId);
    if (!v.approverEmployeeId) {
      throw new BadRequestException(
        'Assign an approver before commenting on the approval.',
      );
    }
    v.approvalComments.push({
      at: new Date(),
      author: 'Tenant',
      by: 'tenant',
      text,
    } as any);
    this.logActivity(v, `Tenant replied on the approval thread`);
    await v.save();

    const approver = await this.employeeModel
      .findOne({
        _id: v.approverEmployeeId,
        tenantId: new Types.ObjectId(tenantId),
      })
      .select('userId')
      .lean();
    if ((approver as any)?.userId) {
      this.eventEmitter.emit('employee.vendor_approval.replied', {
        tenantId,
        employeeUserId: String((approver as any).userId),
        vendorId: String(v._id),
        vendorName: v.legalName,
        text,
      });
    }
    return v.toObject();
  }

  // ═══════════════════════════════════════════════════════════
  // SPEND — manual tracking for now; a natural future hook for
  // real Finance-sourced figures once that connection is built.
  // ═══════════════════════════════════════════════════════════

  async addSpendEntry(tenantId: string, id: string, dto: AddVendorSpendDto) {
    const v = await this.getRawDoc(tenantId, id);
    const existing = v.spend.find((s) => s.month === dto.month);
    if (existing) {
      existing.amount = dto.amount;
    } else {
      v.spend.push({ month: dto.month, amount: dto.amount } as any);
    }
    await v.save();
    return v.toObject();
  }
}
