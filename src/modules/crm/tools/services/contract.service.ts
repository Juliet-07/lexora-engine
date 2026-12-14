import { inferContractType } from 'src/common/utils/contract-type.util';
import {
  buildAddendumClauses,
  buildVariationClauses,
  nextVariationRef,
  variationHistory,
  variationLabel,
  VARIATION_FLOW,
} from 'src/common/utils/contract-variations.util';
import {
  appendAddendum,
  applyClauseChanges,
  markVariations,
  type ClauseMark,
  parseClauses,
  redlineDocument,
  sameText,
} from 'src/common/utils/contract-clauses.util';
import {
  buildDefaultCover,
  composeContractDocument,
  refreshTableOfContents,
  renderTemplateDocument,
  restructureDocument,
  splitContractDocument,
} from 'src/common/utils/contract-structure.util';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { Connection, Model, Types } from 'mongoose';
import * as fs from 'fs';
import * as crypto from 'crypto';
import { Comment, CommentDocument, CommentSubjectType } from '../schemas';
import { Vendor, VendorDocument } from '../../crm/schemas/vendor.schema';
import { REVIEW_MONTHS as VENDOR_REVIEW_MONTHS } from '../../crm/services/vendor.service';
import { AddCommentDto, EditCommentDto, ToggleReactionDto } from '../dtos';
import { EmployeeService } from 'src/modules/hr/services/employee.service';
import {
  ApprovalWorkflowService,
  RequestUser,
} from 'src/modules/approvals/services/approval-workflow.service';
import {
  DecideApprovalDto,
  SubmitApprovalDto,
} from 'src/modules/approvals/dtos/approval.dto';
import {
  ToolContract,
  ToolContractDocument_,
  ContractStage,
  CONTRACT_STAGES,
  TenantContractTemplate,
  TenantContractTemplateDocument,
  TenantTemplateSourceType,
  TenantLetterhead,
  TenantLetterheadDocument,
  ToolContractSigningToken,
  ToolContractSigningTokenDocument,
  ToolContractInteractionType,
  SignatureStatus,
  ClauseChangeStatus,
  VariationType,
  VariationStatus,
  type ContractMergeField,
} from '../schemas';
import {
  CreateContractDto,
  AddNegotiationRoundDto,
  UpdateClauseChangeStatusDto,
  CreateVariationDto,
  UpdateVariationDto,
  AdvanceVariationDto,
  AddObligationDto,
  SetObligationDoneDto,
  GenerateFromTemplateDto,
  SendForSignatureDto,
  TenantRespondToCommentDto,
  EditRenderedBodyDto,
  CountersignToolContractDto,
  SubmitContractSignatureDto,
  UpdateContractGovernanceDto,
  UpdateContractSetupDto,
  UpdateContractStructureDto,
  ContractDrafterFieldsDto,
  AddConditionPrecedentDto,
  SetConditionPrecedentSatisfiedDto,
} from '../dtos';
import {
  PlatformContractTemplateService,
  PlatformTemplateFolderService,
} from 'src/modules/super_admin/services/contract-template.service';
import { ToolContractPdfService } from './contract-pdf.service';
import { EmailService } from 'src/common/utils/mailing/email.service';
import {
  renderContractBodyMarked,
  formatScopeOfWorkList,
  findUnresolvedTokens,
} from 'src/common/utils/contract-fields.util';
import { resolveBusinessName } from 'src/common/utils/resolve-business-name.util';
import {
  buildCommonMergeFields,
  loadTenantCompany,
  overlayNonEmpty,
} from 'src/common/utils/contract-common-fields';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { User, UserDocument } from 'src/modules/auth/schemas/user.schema';
import { UserType } from 'src/common/interfaces/user-role.enum';
import {
  ClientProfileRecord,
  ClientProfileDocument,
} from 'src/modules/tenant/schemas/client-profile.schema';
import {
  PortfolioRisk,
  PortfolioRiskDocument,
} from 'src/modules/crm/projects/schemas/portfolio-risk.schema';

import {
  SigningPackData,
  buildSigningCertificate,
  describeDevice,
} from 'src/common/utils/pdf/deal-signing.util';

import { resolveStoredPath } from '../../../../common/upload/storage-paths';
const DEFAULT_SIGNING_EXPIRY_HOURS = 168; // 7 days

// Stages in which a contract is in force and can be formally amended.
const AMENDABLE_STAGES: ContractStage[] = [
  ContractStage.ACTIVE,
  ContractStage.RENEWAL,
];

@Injectable()
export class CommentService {
  constructor(
    @InjectModel(Comment.name)
    private readonly model: Model<CommentDocument>,
    // See hr/services/payroll-run.service.ts — EmployeeService sits in
    // a circular import with OffboardingService, which leaves a plain
    // injection of it unresolvable at boot without forwardRef.
    @Inject(forwardRef(() => EmployeeService))
    private readonly employeeService: EmployeeService,
  ) {}

  // Reconstructs the real nested tree the frontend expects from a
  // flat collection with real parentId references — Mongo doesn't
  // handle arbitrarily deep nested subdocuments well, so replies are
  // never stored nested, only presented that way.
  private buildTree(flat: any[]): any[] {
    const byId = new Map(
      flat.map((c) => [String(c._id), { ...c, replies: [] as any[] }]),
    );
    const roots: any[] = [];
    for (const c of flat) {
      const node = byId.get(String(c._id));
      if (c.parentId) {
        const parent = byId.get(String(c.parentId));
        // A parent that's been hard-deleted (shouldn't normally
        // happen, since delete is soft) falls back to top-level
        // rather than silently vanishing the reply.
        if (parent) parent.replies.push(node);
        else roots.push(node);
      } else {
        roots.push(node);
      }
    }
    return roots;
  }

  async getThread(
    tenantId: string,
    subjectType: CommentSubjectType,
    subjectId: string,
  ) {
    const flat = await this.model
      .find({
        tenantId: new Types.ObjectId(tenantId),
        subjectType,
        subjectId: new Types.ObjectId(subjectId),
      })
      .sort({ createdAt: 1 })
      .lean();
    return this.buildTree(
      flat.map((c) => ({
        ...c,
        reactions: c.reactions ? Object.fromEntries(c.reactions as any) : {},
      })),
    );
  }

  async addComment(
    tenantId: string,
    subjectType: CommentSubjectType,
    subjectId: string,
    dto: AddCommentDto,
  ) {
    const created = await this.model.create({
      tenantId: new Types.ObjectId(tenantId),
      subjectType,
      subjectId: new Types.ObjectId(subjectId),
      parentId: dto.parentId ? new Types.ObjectId(dto.parentId) : null,
      author: dto.author,
      body: dto.body,
    });
    return created.toObject();
  }

  async editComment(tenantId: string, commentId: string, dto: EditCommentDto) {
    const c = await this.model.findOne({
      _id: commentId,
      tenantId: new Types.ObjectId(tenantId),
    });
    if (!c) throw new NotFoundException('Comment not found');
    c.body = dto.body;
    c.edited = true;
    await c.save();
    return c.toObject();
  }

  // Soft delete — the thread structure (replies to this comment)
  // stays intact, matching the mockup's own "This comment was
  // deleted" placeholder rather than orphaning real replies.
  async deleteComment(tenantId: string, commentId: string) {
    const c = await this.model.findOne({
      _id: commentId,
      tenantId: new Types.ObjectId(tenantId),
    });
    if (!c) throw new NotFoundException('Comment not found');
    c.deleted = true;
    c.deletedAt = new Date();
    await c.save();
    return c.toObject();
  }

  async toggleReaction(
    tenantId: string,
    commentId: string,
    dto: ToggleReactionDto,
  ) {
    const c = await this.model.findOne({
      _id: commentId,
      tenantId: new Types.ObjectId(tenantId),
    });
    if (!c) throw new NotFoundException('Comment not found');
    const current = c.reactions.get(dto.emoji) ?? [];
    const next = current.includes(dto.author)
      ? current.filter((u) => u !== dto.author)
      : [...current, dto.author];
    c.reactions.set(dto.emoji, next);
    c.markModified('reactions');
    await c.save();
    return c.toObject();
  }

  // Real employee directory for @mention autocomplete — no fake
  // online/away/DND presence, since there's no real presence system
  // anywhere in this platform to back that with.
  async getMentionDirectory(tenantId: string) {
    const employees = await this.employeeService.getEmployeeDirectory(tenantId);
    return employees.map((e) => ({
      name: `${e.firstName} ${e.lastName}`,
      role: e.jobTitle,
    }));
  }
}

// ── Letterhead — one real uploaded image per tenant, used at the
// top of generated contract PDFs in a later stage. Re-uploading
// replaces the existing real file on disk, same discipline the
// engagement letter upload already follows. ───────────────────────

@Injectable()
export class TenantLetterheadService {
  constructor(
    @InjectModel(TenantLetterhead.name)
    private readonly model: Model<TenantLetterheadDocument>,
  ) {}

  async getMine(tenantId: string) {
    return this.model
      .findOne({ tenantId: new Types.ObjectId(tenantId) })
      .lean();
  }

  async upload(tenantId: string, file: Express.Multer.File) {
    if (!file) throw new BadRequestException('No file uploaded.');
    const tId = new Types.ObjectId(tenantId);
    const existing = await this.model.findOne({ tenantId: tId });
    if (existing) {
      if (
        existing.imagePath &&
        fs.existsSync(resolveStoredPath(existing.imagePath))
      ) {
        fs.unlinkSync(resolveStoredPath(existing.imagePath));
      }
      existing.imageUrl = toFileUrl(file.path);
      existing.imagePath = file.path;
      existing.imageMimeType = file.mimetype;
      await existing.save();
      return existing.toObject();
    }
    const created = await this.model.create({
      tenantId: tId,
      imageUrl: toFileUrl(file.path),
      imagePath: file.path,
      imageMimeType: file.mimetype,
    });
    return created.toObject();
  }

  async delete(tenantId: string) {
    const existing = await this.model.findOne({
      tenantId: new Types.ObjectId(tenantId),
    });
    if (!existing) throw new NotFoundException('No letterhead uploaded.');
    if (
      existing.imagePath &&
      fs.existsSync(resolveStoredPath(existing.imagePath))
    ) {
      fs.unlinkSync(resolveStoredPath(existing.imagePath));
    }
    await existing.deleteOne();
    return { deleted: true };
  }
}

@Injectable()
export class ContractService {
  constructor(
    @InjectModel(ToolContract.name)
    private readonly model: Model<ToolContractDocument_>,
    @InjectModel(TenantContractTemplate.name)
    private readonly templateModel: Model<TenantContractTemplateDocument>,
    @InjectModel(ToolContractSigningToken.name)
    private readonly tokenModel: Model<ToolContractSigningTokenDocument>,
    @InjectModel(User.name)
    private readonly userModel: Model<UserDocument>,
    @InjectModel(ClientProfileRecord.name)
    private readonly clientProfileModel: Model<ClientProfileDocument>,
    private readonly letterheadService: TenantLetterheadService,
    private readonly platformTemplateService: PlatformContractTemplateService,
    private readonly pdfService: ToolContractPdfService,
    private readonly emailService: EmailService,
    @InjectModel(PortfolioRisk.name)
    private readonly portfolioRiskModel: Model<PortfolioRiskDocument>,
    @InjectModel(Vendor.name)
    private readonly vendorModel: Model<VendorDocument>,
    private readonly eventEmitter: EventEmitter2,
    private readonly approvals: ApprovalWorkflowService,
    @InjectConnection() private readonly connection: Connection,
  ) {}

  private async nextRef(tenantId: Types.ObjectId): Promise<string> {
    const year = new Date().getFullYear();
    const count = await this.model.countDocuments({
      tenantId,
      ref: new RegExp(`^CTR-${year}-`),
    });
    return `CTR-${year}-${String(count + 1).padStart(2, '0')}`;
  }

  async getAll(tenantId: string) {
    const contracts = await this.model
      .find({ tenantId: new Types.ObjectId(tenantId) })
      .select('-originalBody')
      .sort({ createdAt: -1 })
      .lean();
    // A contract's clientId can point at a client or at a board member
    // (their appointment letter and other contracts with them). Say which,
    // so the register can offer a clients filter and a board members
    // filter instead of mixing both people into "clients".
    const ids = [
      ...new Set(
        contracts.filter((c) => c.clientId).map((c) => String(c.clientId)),
      ),
    ];
    const boardIds = new Set<string>();
    if (ids.length) {
      const boardUsers = await this.userModel
        .find({ _id: { $in: ids }, userType: UserType.BOARD_MEMBER })
        .select('_id')
        .lean();
      for (const u of boardUsers) boardIds.add(String(u._id));
    }
    return contracts.map((c) => ({
      ...c,
      partyKind: this.partyKind(c, boardIds),
    }));
  }

  private partyKind(
    c: { clientId?: unknown; origin?: string },
    boardIds: Set<string>,
  ): 'client' | 'board_member' | 'external' {
    if (c.clientId && boardIds.has(String(c.clientId))) return 'board_member';
    if (c.origin === 'board_onboarding') return 'board_member';
    return c.clientId ? 'client' : 'external';
  }

  // Real, filtered list for the KYC onboarding module's own
  // Contracting tab — every contract actually issued as part of
  // onboarding a client, by the real origin marker set at
  // generation time. Never the tenant's whole CRM contract book.
  async getOnboardingContracts(tenantId: string) {
    return this.model
      .find({
        tenantId: new Types.ObjectId(tenantId),
        origin: 'kyc_onboarding',
      })
      .sort({ createdAt: -1 })
      .lean();
  }

  // Real, filtered list for a single vendor's own Contracts tab —
  // every contract actually issued to that vendor, by the real
  // vendorId link set at generation time.
  async getVendorContracts(tenantId: string, vendorId: string) {
    return this.model
      .find({
        tenantId: new Types.ObjectId(tenantId),
        vendorId: new Types.ObjectId(vendorId),
      })
      .sort({ createdAt: -1 })
      .lean();
  }

  async getById(tenantId: string, id: string) {
    const c = await this.model
      .findOne({ _id: id, tenantId: new Types.ObjectId(tenantId) })
      .lean();
    if (!c) throw new NotFoundException('Contract not found');
    return this.withLiveGovernanceData(tenantId, c as any);
  }

  // Real cross-references computed live at read time — never stored
  // on the contract itself, so they can never drift from the actual
  // client/mandate/tenant records they describe. Replaces what used
  // to be entirely fabricated placeholder data (fake KYC status, a
  // hardcoded tenant name, made-up risk records) with the genuine
  // thing wherever a real link exists, and honestly omits it
  // (null/empty) where no real link exists rather than inventing one.
  private async withLiveGovernanceData(tenantId: string, c: any) {
    const tenantBusinessName = await resolveBusinessName(
      this.userModel,
      tenantId,
    );

    let counterpartyKycStatus: string | null = null;
    let counterpartyRegistrationNumber: string | null = null;
    if (c.clientId) {
      const profile = await this.clientProfileModel
        .findOne({ userId: c.clientId })
        .lean();
      if (profile) {
        counterpartyKycStatus = (profile as any).kycStatus ?? null;
        counterpartyRegistrationNumber =
          (profile as any).entityProfile?.companyRegistrationNumber ?? null;
      }
    }

    let linkedRisks: any[] = [];
    if (c.mandateId) {
      linkedRisks = await this.portfolioRiskModel
        .find({
          tenantId: new Types.ObjectId(tenantId),
          mandateId: c.mandateId,
        })
        .lean();
    }

    // The pre-variation snapshot is large and only needed by the document
    // view, which asks for it separately.
    const { originalBody, ...rest } = c;
    return {
      ...rest,
      hasVariations: (c.variations ?? []).some(
        (v: any) => v.status === 'executed',
      ),
      tenantBusinessName,
      counterpartyKycStatus,
      counterpartyRegistrationNumber,
      linkedRisks,
    };
  }

  async create(tenantId: string, dto: CreateContractDto) {
    const tId = new Types.ObjectId(tenantId);
    const { counterparty, counterpartyEmail } = await this.resolveCounterparty(
      tenantId,
      dto.clientId,
      dto.vendorId,
      dto.counterparty,
      dto.counterpartyEmail,
    );
    const ref = await this.nextRef(tId);
    const secondParty = this.secondPartyFromDto(dto, counterpartyEmail);
    // Own text can still have the proper shape: a cover page and a contents
    // page in front of the body (the contents fill in as headings are added).
    let renderedBody = dto.content ?? '';
    if (dto.withCover || dto.withContents) {
      renderedBody = composeContractDocument({
        cover: dto.withCover
          ? buildDefaultCover({
              title: dto.title,
              parties: await this.coverParties(
                tenantId,
                counterparty,
                secondParty,
              ),
              reference: ref,
              date: new Date().toISOString().slice(0, 10),
            })
          : '',
        tocEnabled: !!dto.withContents,
        body: renderedBody,
        keepEmptyToc: true,
      });
    }
    const created = await this.model.create({
      tenantId: tId,
      ref,
      title: dto.title,
      counterparty,
      counterpartyEmail,
      tenantIsParty: !secondParty,
      secondParty,
      // a contract that is not the firm's own carries none of its branding
      showLetterhead: dto.showLetterhead ?? !secondParty,
      // own text: the person's own formatting unless they ask for house style
      styleMode: dto.styleMode ?? 'free',
      type:
        dto.type ??
        inferContractType({ title: dto.title, withVendor: !!dto.vendorId }),
      value: dto.value ?? 0,
      currency: dto.currency ?? 'USD',
      expiresOn: new Date(dto.expiresOn),
      autoRenew: dto.autoRenew ?? false,
      owner: dto.owner ?? '',
      clientId: dto.clientId ? new Types.ObjectId(dto.clientId) : null,
      vendorId: dto.vendorId ? new Types.ObjectId(dto.vendorId) : null,
      origin: dto.vendorId ? 'vendor' : 'crm',
      mandateId: dto.mandateId ? new Types.ObjectId(dto.mandateId) : null,
      mandateName: dto.mandateName ?? '',
      // Real, directly-authored content — a contract doesn't need a
      // template to have real text a tenant can review, edit, and
      // eventually send for signature.
      renderedBody,
      requiresSignature: true,
      signatureStatus: SignatureStatus.NOT_SENT,
    });
    return created.toObject();
  }

  // Simple forward progression through the real stage sequence — no
  // skipping, matching a real contract's own lifecycle discipline.
  async advanceStage(tenantId: string, id: string) {
    const c = await this.model.findOne({
      _id: id,
      tenantId: new Types.ObjectId(tenantId),
    });
    if (!c) throw new NotFoundException('Contract not found');
    const i = CONTRACT_STAGES.indexOf(c.stage);
    if (i === CONTRACT_STAGES.length - 1) {
      throw new BadRequestException(
        'This contract is already at its final stage',
      );
    }
    // Going out to the client is the first step past internal sign-off.
    if (CONTRACT_STAGES[i + 1] === ContractStage.CLIENT_REVIEW)
      await this.approvals.assertCleared(
        tenantId,
        'crm_contracts',
        c.approval,
        'it goes to the client for review',
      );
    c.stage = CONTRACT_STAGES[i + 1];
    await c.save();
    return c.toObject();
  }

  async initiateRenewal(tenantId: string, id: string) {
    const c = await this.model.findOne({
      _id: id,
      tenantId: new Types.ObjectId(tenantId),
    });
    if (!c) throw new NotFoundException('Contract not found');
    c.stage = ContractStage.RENEWAL;
    await c.save();
    return c.toObject();
  }

  async toggleAutoRenew(tenantId: string, id: string) {
    const c = await this.model.findOne({
      _id: id,
      tenantId: new Types.ObjectId(tenantId),
    });
    if (!c) throw new NotFoundException('Contract not found');
    c.autoRenew = !c.autoRenew;
    await c.save();
    return c.toObject();
  }

  async addNegotiationRound(
    tenantId: string,
    id: string,
    dto: AddNegotiationRoundDto,
  ) {
    const c = await this.model.findOne({
      _id: id,
      tenantId: new Types.ObjectId(tenantId),
    });
    if (!c) throw new NotFoundException('Contract not found');
    c.rounds.push({
      round: c.rounds.length + 1,
      by: dto.by,
      at: new Date(dto.at),
      summary: dto.summary,
      changes: (dto.changes ?? []).map((ch) => ({
        clauseRef: ch.clauseRef,
        change: ch.change,
        note: ch.note ?? '',
        status: ClauseChangeStatus.PENDING,
      })),
    } as any);
    await c.save();
    return c.toObject();
  }

  async updateClauseChangeStatus(
    tenantId: string,
    id: string,
    roundId: string,
    changeId: string,
    dto: UpdateClauseChangeStatusDto,
  ) {
    const c = await this.model.findOne({
      _id: id,
      tenantId: new Types.ObjectId(tenantId),
    });
    if (!c) throw new NotFoundException('Contract not found');
    const round = (c.rounds as any).id(roundId);
    if (!round) throw new NotFoundException('Negotiation round not found');
    const change = (round.changes as any).id(changeId);
    if (!change) throw new NotFoundException('Clause change not found');
    change.status = dto.status;
    c.markModified('rounds');
    await c.save();
    return c.toObject();
  }

  // ═══════════════════════════════════════════════════════════
  // VARIATIONS — amendments, addenda, side letters, waivers and
  // extensions. They apply to a contract that has been executed and
  // is in force (Active / Renewal); each goes draft → review →
  // approved → executed, and executing it applies it to the text.
  // ═══════════════════════════════════════════════════════════

  private async actorName(userId: string): Promise<string> {
    const u: any = await this.userModel
      .findById(userId)
      .select('firstName lastName email')
      .lean();
    const name = `${u?.firstName ?? ''} ${u?.lastName ?? ''}`.trim();
    return name || u?.email || 'Team member';
  }

  private assertVariable(c: any) {
    if (AMENDABLE_STAGES.includes(c.stage)) return;
    throw new BadRequestException(
      c.stage === ContractStage.EXPIRY_TERMINATION
        ? 'This contract has expired or been terminated, so it can no longer be varied.'
        : `Amendments and other variations apply once a contract has been executed and is Active. This one is at "${c.stage}" — edit it in the editor or log a negotiation round instead.`,
    );
  }

  private nextVariationRef(c: any, type: VariationType): string {
    return nextVariationRef(c.variations, c.amendments, type);
  }

  private variationLabel(type: VariationType): string {
    return variationLabel(type);
  }

  private buildVariationClauses(
    c: any,
    type: VariationType,
    picked: { ref: string; amended: string }[],
  ) {
    return buildVariationClauses(parseClauses(c.renderedBody), type, picked);
  }

  private buildAddendumClauses(
    list: { ref?: string; title: string; text: string }[],
  ) {
    return buildAddendumClauses(list);
  }

  private hist(user: string, action: string) {
    return variationHistory(user, action);
  }

  private findVariation(c: any, ref: string) {
    const v = (c.variations ?? []).find((x: any) => x.ref === ref);
    if (!v) throw new NotFoundException('Variation not found');
    return v;
  }

  private async getVariableContract(tenantId: string, id: string) {
    const c = await this.model.findOne({
      _id: id,
      tenantId: new Types.ObjectId(tenantId),
    });
    if (!c) throw new NotFoundException('Contract not found');
    return c;
  }

  // The clauses of the contract as it reads now — what a new variation
  // can pick from.
  async getClauses(tenantId: string, id: string) {
    const c = await this.getVariableContract(tenantId, id);
    return {
      clauses: parseClauses(c.renderedBody),
      canVary: AMENDABLE_STAGES.includes(c.stage),
    };
  }

  async createVariation(
    tenantId: string,
    userId: string,
    id: string,
    dto: CreateVariationDto,
  ) {
    const c = await this.getVariableContract(tenantId, id);
    this.assertVariable(c);
    const title = String(dto.title ?? '').trim();
    if (!title) throw new BadRequestException('Give the variation a title.');

    const actor = await this.actorName(userId);
    const ref = this.nextVariationRef(c, dto.type);
    const isAddendum = dto.type === VariationType.ADDENDUM;
    const history = [
      this.hist(
        actor,
        `Created ${this.variationLabel(dto.type).toLowerCase()} ${ref}`,
      ),
    ];
    if (dto.submit) history.unshift(this.hist(actor, 'Submitted for review'));
    c.variations.push({
      ref,
      type: dto.type,
      title,
      status: dto.submit ? VariationStatus.REVIEW : VariationStatus.DRAFT,
      reason: (dto.reason ?? '').trim(),
      effectiveDate: dto.effectiveDate ? new Date(dto.effectiveDate) : null,
      clauses: isAddendum
        ? []
        : this.buildVariationClauses(c, dto.type, dto.clauses ?? []),
      addendumClauses: isAddendum
        ? this.buildAddendumClauses(dto.addendumClauses ?? [])
        : [],
      createdBy: actor,
      approvedBy: null,
      executedBy: null,
      executedDate: null,
      history,
    } as any);
    await c.save();
    return this.findVariation(c, ref).toObject();
  }

  async updateVariation(
    tenantId: string,
    userId: string,
    id: string,
    ref: string,
    dto: UpdateVariationDto,
  ) {
    const c = await this.getVariableContract(tenantId, id);
    this.assertVariable(c);
    const v = this.findVariation(c, ref);
    if (v.status !== VariationStatus.DRAFT) {
      throw new BadRequestException(
        'Only a draft can be edited. Return it to draft first.',
      );
    }
    if (dto.title !== undefined) {
      const t = dto.title.trim();
      if (!t) throw new BadRequestException('Give the variation a title.');
      v.title = t;
    }
    if (dto.reason !== undefined) v.reason = dto.reason.trim();
    if (dto.effectiveDate !== undefined) {
      v.effectiveDate = dto.effectiveDate ? new Date(dto.effectiveDate) : null;
    }
    if (v.type === VariationType.ADDENDUM) {
      if (dto.addendumClauses) {
        v.addendumClauses = this.buildAddendumClauses(
          dto.addendumClauses,
        ) as any;
      }
    } else if (dto.clauses) {
      // Re-reads the clause text, so a draft that was started before
      // another variation changed the same clause is brought up to date.
      v.clauses = this.buildVariationClauses(c, v.type, dto.clauses) as any;
    }
    v.history.unshift(this.hist(await this.actorName(userId), 'Edited draft'));
    await c.save();
    return this.findVariation(c, ref).toObject();
  }

  async deleteVariation(tenantId: string, id: string, ref: string) {
    const c = await this.getVariableContract(tenantId, id);
    const v = this.findVariation(c, ref);
    if (v.status !== VariationStatus.DRAFT) {
      throw new BadRequestException('Only a draft can be deleted.');
    }
    c.variations = c.variations.filter((x: any) => x.ref !== ref) as any;
    await c.save();
    return { deleted: true, ref };
  }

  async advanceVariation(
    tenantId: string,
    userId: string,
    id: string,
    ref: string,
    dto: AdvanceVariationDto,
  ) {
    const c = await this.getVariableContract(tenantId, id);
    const v = this.findVariation(c, ref);
    const to = dto.to as VariationStatus;
    if (!VARIATION_FLOW[v.status]?.includes(to)) {
      throw new BadRequestException(
        `A variation that is ${v.status} cannot move to ${to}.`,
      );
    }
    const actor = await this.actorName(userId);
    const labels: Record<string, string> = {
      draft: 'Returned to draft',
      review: 'Submitted for review',
      approved: 'Approved',
      executed: 'Executed and applied to the contract',
    };

    if (to === VariationStatus.EXECUTED) {
      this.assertVariable(c);
      this.applyVariation(c, v);
      v.executedDate = new Date();
      v.executedBy = actor;
      c.amendments.push({
        ref: v.ref,
        at: v.executedDate,
        summary: `${this.variationLabel(v.type)}: ${v.title}`,
      } as any);
      c.interactions.push({
        type: ToolContractInteractionType.UPDATED,
        occurredAt: new Date(),
        actor: 'tenant',
        message: `${this.variationLabel(v.type)} ${v.ref} executed — ${v.title}`,
        tenantUserId: new Types.ObjectId(userId),
      } as any);
    }
    if (to === VariationStatus.APPROVED) v.approvedBy = actor;
    if (to === VariationStatus.DRAFT) v.approvedBy = null;

    v.status = to;
    v.history.unshift(this.hist(actor, labels[to]));
    await c.save();
    return this.findVariation(c, ref).toObject();
  }

  // Writes an approved variation into the contract text. Refuses (and
  // changes nothing) if a clause it relies on has since been changed.
  private applyVariation(c: any, v: any) {
    if (v.type === VariationType.ADDENDUM) {
      if (c.originalBody == null) c.originalBody = c.renderedBody;
      c.renderedBody = refreshTableOfContents(
        appendAddendum(
          c.renderedBody,
          v.ref,
          v.title,
          v.addendumClauses.map((x: any) => ({
            ref: x.ref,
            title: x.title,
            text: x.text,
          })),
        ),
      );
      return;
    }
    const current = parseClauses(c.renderedBody);
    for (const vc of v.clauses) {
      const cur = current.find((x) => x.ref === vc.ref);
      if (!cur) {
        throw new ConflictException(
          `Clause ${vc.ref} no longer exists in the contract, so ${v.ref} cannot be applied.`,
        );
      }
      if (!sameText(cur.text, vc.original)) {
        throw new ConflictException(
          `Clause ${vc.ref} has been changed since ${v.ref} was drafted. Return it to draft and open it for editing to refresh it, then submit again.`,
        );
      }
    }
    if (c.originalBody == null) c.originalBody = c.renderedBody;
    c.renderedBody = refreshTableOfContents(
      applyClauseChanges(
        c.renderedBody,
        v.clauses.map((x: any) => ({ ref: x.ref, text: x.amended })),
      ),
    );
  }

  // The contract text: as it reads now, as originally signed, or with
  // every executed variation shown as a redline.
  async getVariationDocument(
    tenantId: string,
    id: string,
    mode: 'current' | 'original' | 'redline',
  ) {
    const c = await this.getVariableContract(tenantId, id);
    const executed = (c.variations ?? [])
      .filter((v: any) => v.status === VariationStatus.EXECUTED)
      .sort(
        (a: any, b: any) =>
          new Date(a.executedDate).getTime() -
          new Date(b.executedDate).getTime(),
      );
    const original = c.originalBody ?? c.renderedBody;
    let html = c.renderedBody;
    // The clause each executed variation last changed (a later one wins).
    const finalText = new Map<string, ClauseMark>();
    for (const v of executed) {
      for (const cl of v.clauses ?? []) {
        finalText.set(cl.ref, {
          text: cl.amended,
          varRef: v.ref,
          action: cl.action,
        });
      }
    }
    if (mode === 'original') html = original;
    else if (mode === 'current')
      html = markVariations(c.renderedBody, finalText);
    else if (mode === 'redline' && c.originalBody != null) {
      html = redlineDocument(
        original,
        finalText,
        executed
          .filter((v: any) => v.type === VariationType.ADDENDUM)
          .map((v: any) => ({
            ref: v.ref,
            title: v.title,
            clauses: v.addendumClauses.map((x: any) => ({
              ref: x.ref,
              title: x.title,
              text: x.text,
            })),
          })),
      );
    }
    return { mode, html, executedCount: executed.length };
  }

  async addObligation(tenantId: string, id: string, dto: AddObligationDto) {
    const c = await this.model.findOne({
      _id: id,
      tenantId: new Types.ObjectId(tenantId),
    });
    if (!c) throw new NotFoundException('Contract not found');
    c.obligations.push({
      label: dto.label,
      due: new Date(dto.due),
      type: dto.type,
      leadDays: dto.leadDays ?? 14,
      done: false,
      doneAt: null,
    } as any);
    await c.save();
    return c.toObject();
  }

  async setObligationDone(
    tenantId: string,
    id: string,
    obligationId: string,
    dto: SetObligationDoneDto,
  ) {
    const c = await this.model.findOne({
      _id: id,
      tenantId: new Types.ObjectId(tenantId),
    });
    if (!c) throw new NotFoundException('Contract not found');
    const obligation = (c.obligations as any).id(obligationId);
    if (!obligation) throw new NotFoundException('Obligation not found');
    obligation.done = dto.done;
    obligation.doneAt = dto.done ? new Date() : null;
    await c.save();
    return c.toObject();
  }

  // ── Governance panel — real, tenant-entered fields. ────────────
  async updateGovernance(
    tenantId: string,
    id: string,
    dto: UpdateContractGovernanceDto,
  ) {
    const c = await this.model.findOne({
      _id: id,
      tenantId: new Types.ObjectId(tenantId),
    });
    if (!c) throw new NotFoundException('Contract not found');
    if (dto.governingLaw !== undefined) c.governingLaw = dto.governingLaw;
    if (dto.adrClause !== undefined) c.adrClause = dto.adrClause;
    if (dto.leadDrafterUserId !== undefined) {
      c.leadDrafterUserId = dto.leadDrafterUserId as any;
    }
    if (dto.leadDrafterName !== undefined)
      c.leadDrafterName = dto.leadDrafterName;
    if (dto.noticeDays !== undefined) c.noticeDays = dto.noticeDays;
    if (dto.conflictCheckStatus !== undefined)
      c.conflictCheckStatus = dto.conflictCheckStatus;
    if (dto.riskClassification !== undefined)
      c.riskClassification = dto.riskClassification;
    await c.save();
    return this.withLiveGovernanceData(tenantId, c.toObject());
  }

  // ── Setup tab edits ─────────────────────────────────────────────
  // Parties, value, currency, dates and the other details captured when the
  // contract was created. What may still change depends on how far the
  // contract has gone: once it has been sent for signature the identity of
  // the other party is fixed (the signing link went to that address), and
  // once it has been signed the value and title are too — from then on
  // those change through an amendment, not by editing the record.
  async updateSetup(
    tenantId: string,
    id: string,
    dto: UpdateContractSetupDto,
    user?: RequestUser,
  ) {
    const c = await this.model.findOne({
      _id: id,
      tenantId: new Types.ObjectId(tenantId),
    });
    if (!c) throw new NotFoundException('Contract not found');

    const signedOff =
      c.signatureStatus === SignatureStatus.SIGNED ||
      c.signatureStatus === SignatureStatus.COUNTERSIGNED;
    const identityLocked =
      c.signatureStatus !== SignatureStatus.NOT_SENT &&
      c.signatureStatus !== SignatureStatus.DECLINED;
    const onboardingLinked =
      c.origin === 'kyc_onboarding' || c.origin === 'board_onboarding';

    const changesParty =
      dto.partyType !== undefined ||
      dto.clientId !== undefined ||
      dto.vendorId !== undefined ||
      dto.counterparty !== undefined ||
      dto.counterpartyEmail !== undefined;
    const SECOND_KEYS = [
      'secondPartyName',
      'secondPartyEmail',
      'secondPartyRepresentativeName',
      'secondPartyRepresentativeTitle',
      'secondPartyAddress',
      'secondPartyJurisdiction',
    ] as const;
    const changesSecondParty =
      dto.tenantIsParty !== undefined ||
      SECOND_KEYS.some((k) => dto[k] !== undefined);
    if (changesSecondParty && onboardingLinked) {
      throw new ConflictException(
        'This contract belongs to an onboarding — its parties come from the onboarding record.',
      );
    }
    if (changesSecondParty && identityLocked) {
      throw new ConflictException(
        signedOff
          ? 'This contract has been signed, so its parties can no longer be changed. Use an amendment to change the terms.'
          : 'This contract has been sent for signature, so its parties can no longer be changed. Decline or recall it first.',
      );
    }
    if (changesParty && onboardingLinked) {
      throw new ConflictException(
        'This contract belongs to an onboarding — change who it is with from the onboarding record.',
      );
    }
    if (changesParty && identityLocked) {
      throw new ConflictException(
        signedOff
          ? 'This contract has been signed, so who it is with can no longer be changed. Use an amendment to change the terms.'
          : 'This contract has been sent for signature to the current address, so who it is with can no longer be changed. Decline or recall it first.',
      );
    }
    if (
      signedOff &&
      (dto.value !== undefined ||
        dto.currency !== undefined ||
        dto.title !== undefined)
    ) {
      throw new ConflictException(
        'This contract has been signed, so its title and value can no longer be edited. Use an amendment to change the terms.',
      );
    }

    // Anything that changes what the document is about voids a previous
    // approval, and is refused while the contract is with the approvers.
    const material =
      changesParty ||
      [
        'title',
        'value',
        'currency',
        'effectiveOn',
        'expiresOn',
        'clientRepresentativeName',
        'clientRepresentativeTitle',
        'clientRegisteredAddress',
        'clientJurisdiction',
        'leadProfessionalName',
        'leadProfessionalTitle',
        'tenantRegisteredAddress',
        'tenantCompanyJurisdiction',
        ...SECOND_KEYS,
        'tenantIsParty',
      ].some((k) => (dto as any)[k] !== undefined);
    if (material) {
      await this.guardApprovalOnEdit(c, user, 'The contract setup was edited');
    }

    if (dto.title !== undefined) {
      if (!dto.title.trim())
        throw new BadRequestException('The contract needs a title.');
      c.title = dto.title.trim();
    }

    const choosesParty =
      dto.partyType !== undefined ||
      dto.clientId !== undefined ||
      dto.vendorId !== undefined;
    if (changesParty && !choosesParty && (c.clientId || c.vendorId)) {
      throw new BadRequestException(
        'This party is a registered record, so its name and email come from that record. Switch it to an external party to type different details.',
      );
    }
    if (changesParty) {
      const type =
        dto.partyType ??
        (dto.clientId ? 'client' : dto.vendorId ? 'vendor' : undefined) ??
        (c.clientId ? 'client' : c.vendorId ? 'vendor' : 'external');
      if (type === 'client') {
        const clientId = dto.clientId ?? (c.clientId ? String(c.clientId) : '');
        if (!clientId)
          throw new BadRequestException('Pick the registered client.');
        const party = await this.resolveClientDisplay(tenantId, clientId);
        c.clientId = new Types.ObjectId(clientId);
        c.vendorId = null;
        c.counterparty = party!.name;
        c.counterpartyEmail = party!.email;
        if (c.origin === 'vendor') c.origin = 'crm';
      } else if (type === 'vendor') {
        const vendorId = dto.vendorId ?? (c.vendorId ? String(c.vendorId) : '');
        if (!vendorId)
          throw new BadRequestException('Pick the registered vendor.');
        const party = await this.resolveVendorDisplay(tenantId, vendorId);
        c.vendorId = new Types.ObjectId(vendorId);
        c.clientId = null;
        c.counterparty = party!.name;
        c.counterpartyEmail = party!.email;
        c.origin = 'vendor';
      } else {
        // External party — the name and email are whatever was typed. A
        // registered client's or vendor's own name and email are not
        // editable here; they belong to that record.
        const linked = !!c.clientId || !!c.vendorId;
        const switching = dto.partyType === 'external';
        if (linked && !switching) {
          throw new BadRequestException(
            'This party is a registered record, so its name and email come from that record. Switch it to an external party to type different details.',
          );
        }
        const name = (dto.counterparty ?? c.counterparty ?? '').trim();
        const email = (dto.counterpartyEmail ?? c.counterpartyEmail ?? '')
          .trim()
          .toLowerCase();
        if (!name || !email)
          throw new BadRequestException(
            'An external party needs both a name and an email address.',
          );
        c.clientId = null;
        c.vendorId = null;
        c.counterparty = name;
        c.counterpartyEmail = email;
        if (c.origin === 'vendor') c.origin = 'crm';
      }
    }

    const text = [
      'clientRepresentativeName',
      'clientRepresentativeTitle',
      'clientRegisteredAddress',
      'clientJurisdiction',
      'leadProfessionalName',
      'leadProfessionalTitle',
      'tenantRegisteredAddress',
      'tenantCompanyJurisdiction',
      'owner',
    ] as const;
    for (const k of text) {
      if (dto[k] !== undefined) (c as any)[k] = dto[k].trim();
    }
    // Who the second party is: the firm itself, or — when the firm only
    // drafted the contract — an outside party that signs by email.
    if (changesSecondParty) {
      const makeDrafterOnly =
        dto.tenantIsParty === false ||
        (dto.tenantIsParty === undefined && this.isDrafterOnly(c));
      if (makeDrafterOnly) {
        const cur = c.secondParty;
        const merged: ContractDrafterFieldsDto = {
          tenantIsParty: false,
          secondPartyName: dto.secondPartyName ?? cur?.name,
          secondPartyEmail: dto.secondPartyEmail ?? cur?.email,
          secondPartyRepresentativeName:
            dto.secondPartyRepresentativeName ?? cur?.representativeName,
          secondPartyRepresentativeTitle:
            dto.secondPartyRepresentativeTitle ?? cur?.representativeTitle,
          secondPartyAddress: dto.secondPartyAddress ?? cur?.address,
          secondPartyJurisdiction:
            dto.secondPartyJurisdiction ?? cur?.jurisdiction,
        };
        const becoming = !this.isDrafterOnly(c);
        // validated first, so a refused change leaves the contract untouched
        const second = this.secondPartyFromDto(merged, c.counterpartyEmail);
        c.tenantIsParty = false;
        c.secondParty = second as any;
        // a contract that is not the firm's own is not dressed as one
        if (becoming && dto.showLetterhead === undefined)
          c.showLetterhead = false;
      } else {
        c.tenantIsParty = true;
        c.secondParty = null;
      }
    }
    if (
      this.isDrafterOnly(c) &&
      c.secondParty?.email &&
      c.secondParty.email === (c.counterpartyEmail ?? '').toLowerCase()
    ) {
      throw new BadRequestException(
        'The two parties need different email addresses — each receives their own signing link.',
      );
    }
    if (dto.showLetterhead !== undefined) c.showLetterhead = dto.showLetterhead;
    if (dto.styleMode !== undefined) c.styleMode = dto.styleMode;
    if (dto.value !== undefined) c.value = dto.value;
    if (dto.currency !== undefined && dto.currency.trim())
      c.currency = dto.currency.trim().toUpperCase();
    if (dto.effectiveOn !== undefined)
      c.effectiveOn = dto.effectiveOn ? new Date(dto.effectiveOn) : null;
    if (dto.expiresOn !== undefined) c.expiresOn = new Date(dto.expiresOn);
    if (dto.autoRenew !== undefined) c.autoRenew = dto.autoRenew;
    if (dto.noticeDays !== undefined) c.noticeDays = dto.noticeDays;

    c.interactions.push({
      type: ToolContractInteractionType.UPDATED,
      occurredAt: new Date(),
      actor: 'tenant',
      message: 'Contract setup details were edited',
      tenantUserId: null,
    } as any);
    c.markModified('approval');
    await c.save();
    return this.withLiveGovernanceData(tenantId, c.toObject());
  }

  // ── Cover page and contents page ────────────────────────────────
  // A contract written by hand has no cover or contents until the person asks
  // for them. The contents are rebuilt from the headings every time the text
  // is saved, so they never drift from it.
  async updateStructure(
    tenantId: string,
    id: string,
    dto: UpdateContractStructureDto,
    user?: RequestUser,
  ) {
    const c = await this.model.findOne({
      _id: id,
      tenantId: new Types.ObjectId(tenantId),
    });
    if (!c) throw new NotFoundException('Contract not found');
    if (
      c.signatureStatus !== SignatureStatus.NOT_SENT &&
      c.signatureStatus !== SignatureStatus.SENT
    ) {
      throw new ConflictException(
        'This contract has already been signed or declined and its document can no longer be changed.',
      );
    }
    if (c.signature || c.tenantSignature) {
      throw new ConflictException(
        'A party has already signed this contract, so its document can no longer be changed.',
      );
    }
    await this.guardApprovalOnEdit(c, user, 'The document layout was edited');

    const current = splitContractDocument(c.renderedBody ?? '');
    let cover: string | undefined;
    if (dto.cover === false) cover = '';
    else if (dto.coverHtml !== undefined && !dto.resetCover)
      cover = dto.coverHtml;
    else if (dto.cover === true || dto.resetCover) {
      if (dto.resetCover || !current.cover.trim()) {
        cover = buildDefaultCover({
          title: c.title,
          parties: await this.coverParties(
            tenantId,
            c.counterparty,
            this.isDrafterOnly(c) ? c.secondParty : null,
          ),
          reference: c.ref,
          date: new Date().toISOString().slice(0, 10),
        });
      }
    }
    c.renderedBody = restructureDocument(c.renderedBody ?? '', {
      cover,
      tocEnabled: dto.contents,
      tocTitle: dto.contentsTitle,
    });
    c.interactions.push({
      type: ToolContractInteractionType.UPDATED,
      occurredAt: new Date(),
      actor: 'tenant',
      message: 'Cover page / contents page changed',
      tenantUserId: null,
    } as any);
    c.markModified('approval');
    await c.save();
    return this.withLiveGovernanceData(tenantId, c.toObject());
  }

  // ── Delete a contract and everything that hangs off it ──────────
  // What is attached to a contract, so the tenant sees what goes before
  // confirming. Works on collections by name (same approach as the
  // mandate delete) so this module needs no imports from the ones that
  // merely point at a contract.
  private contractLinks(tenantId: string, id: string) {
    const contractId = new Types.ObjectId(id);
    const tId = new Types.ObjectId(tenantId);
    const idText = String(id);
    // notifications carry the screen they open, which ends in the contract id
    const linkEndsWithId = { link: { $regex: `/${idText}$` } };
    return {
      contractId,
      tId,
      tokens: { contractId },
      comments: {
        tenantId: tId,
        subjectType: 'Contract',
        subjectId: contractId,
      },
      tenantNotifications: { tenantId: tId, ...linkEndsWithId },
      clientNotifications: { tenantId: tId, ...linkEndsWithId },
    };
  }

  async getDeleteImpact(tenantId: string, id: string) {
    const c = await this.model
      .findOne({ _id: id, tenantId: new Types.ObjectId(tenantId) })
      .lean();
    if (!c) throw new NotFoundException('Contract not found');
    const l = this.contractLinks(tenantId, id);
    const col = (n: string) => this.connection.collection(n);
    const [signingLinks, comments, tenantNotes, clientNotes, boardMembers] =
      await Promise.all([
        col('crm_tools_contract_signing_tokens').countDocuments(l.tokens),
        col('crm_comments').countDocuments(l.comments),
        col('tenant_notifications').countDocuments(l.tenantNotifications),
        col('client_notifications').countDocuments(l.clientNotifications),
        col('grc_board_members').countDocuments({ contractId: l.contractId }),
      ]);
    const signed =
      c.signatureStatus === SignatureStatus.SIGNED ||
      c.signatureStatus === SignatureStatus.COUNTERSIGNED;
    return {
      ref: c.ref,
      title: c.title,
      stage: c.stage,
      signatureStatus: c.signatureStatus,
      signed,
      active:
        c.stage === ContractStage.ACTIVE || c.stage === ContractStage.RENEWAL,
      origin: c.origin,
      removes: {
        contract: 1,
        obligations: c.obligations?.length ?? 0,
        negotiationRounds: c.rounds?.length ?? 0,
        variations: c.variations?.length ?? 0,
        signingLinks,
        comments,
        notifications: tenantNotes + clientNotes,
      },
      detaches: { boardMembers },
    };
  }

  // Permanent. The contract record (with its obligations, negotiation
  // rounds, variations, approval trail, signatures and activity) goes, and
  // so does everything stored about it elsewhere: signing links, comment
  // threads, and notifications that point at it. A board member's
  // appointment-letter link is cleared rather than the member removed.
  async deleteContract(tenantId: string, id: string) {
    const impact = await this.getDeleteImpact(tenantId, id);
    const l = this.contractLinks(tenantId, id);
    const col = (n: string) => this.connection.collection(n);
    await col('crm_tools_contract_signing_tokens').deleteMany(l.tokens);
    await col('crm_comments').deleteMany(l.comments);
    await col('tenant_notifications').deleteMany(l.tenantNotifications);
    await col('client_notifications').deleteMany(l.clientNotifications);
    await col('grc_board_members').updateMany(
      { contractId: l.contractId },
      { $set: { contractId: null } },
    );
    await this.model.deleteOne({ _id: l.contractId, tenantId: l.tId });
    return { deleted: true, ...impact };
  }

  // ── Conditions precedent — real, tenant-defined checklist. ─────
  async addConditionPrecedent(
    tenantId: string,
    id: string,
    dto: AddConditionPrecedentDto,
  ) {
    const c = await this.model.findOne({
      _id: id,
      tenantId: new Types.ObjectId(tenantId),
    });
    if (!c) throw new NotFoundException('Contract not found');
    c.conditionsPrecedent.push({
      label: dto.label,
      detail: dto.detail ?? '',
      satisfied: false,
    } as any);
    await c.save();
    return c.toObject();
  }

  async setConditionPrecedentSatisfied(
    tenantId: string,
    id: string,
    conditionId: string,
    dto: SetConditionPrecedentSatisfiedDto,
  ) {
    const c = await this.model.findOne({
      _id: id,
      tenantId: new Types.ObjectId(tenantId),
    });
    if (!c) throw new NotFoundException('Contract not found');
    const condition = (c.conditionsPrecedent as any).id(conditionId);
    if (!condition) throw new NotFoundException('Condition not found');
    condition.satisfied = dto.satisfied;
    await c.save();
    return c.toObject();
  }

  // ── Approval chain ──────────────────────────────────────────────
  // The tenant owner sets up (Approval workflow) who drafts, who reviews
  // and approves, and in what order; the owner is always the last step.
  // A drafter submits the contract, each step is decided in turn on the
  // server (nobody can skip ahead or approve for someone else), and the
  // contract cannot go to the client or for signature until it is approved.
  private approvalCtx(c: any) {
    return {
      label: `Contract “${c.title}”`,
      link: `/crm/contracts/${String(c._id)}`,
    };
  }

  private recordApproval(c: any, actor: string, message: string) {
    c.interactions.push({
      type: ToolContractInteractionType.UPDATED,
      occurredAt: new Date(),
      actor: 'tenant',
      message: `${actor}: ${message}`,
      tenantUserId: null,
    } as any);
  }

  // While the contract is with the approvers it is frozen; changing one that
  // has already been approved voids that approval, so what was signed off is
  // always what goes out.
  private async guardApprovalOnEdit(
    c: any,
    user: RequestUser | undefined,
    reason: string,
  ) {
    this.approvals.assertEditable(c.approval);
    if (!user) return;
    const voided = await this.approvals.voidIfApproved(
      user,
      c.approval,
      reason,
    );
    if (voided) {
      c.approval = voided as any;
      c.markModified('approval');
    }
  }

  async submitForApproval(
    user: RequestUser,
    id: string,
    dto: SubmitApprovalDto,
  ) {
    const c = await this.model.findOne({
      _id: id,
      tenantId: new Types.ObjectId(ApprovalWorkflowService.tenantOf(user)),
    });
    if (!c) throw new NotFoundException('Contract not found');
    if (!c.renderedBody?.trim())
      throw new BadRequestException(
        'Add the contract text (or generate it from a template) before submitting it for approval.',
      );
    const next = await this.approvals.submit(
      user,
      'crm_contracts',
      c.approval,
      this.approvalCtx(c),
    );
    c.approval = next as any;
    if (c.stage === ContractStage.DRAFT)
      c.stage = ContractStage.INTERNAL_REVIEW;
    this.recordApproval(
      c,
      next.submittedByName,
      next.status === 'Approved'
        ? 'submitted and approved (owner)'
        : `submitted for approval${dto.note ? ` — ${dto.note}` : ''}`,
    );
    c.markModified('approval');
    await c.save();
    return c.toObject();
  }

  async decideApproval(user: RequestUser, id: string, dto: DecideApprovalDto) {
    const c = await this.model.findOne({
      _id: id,
      tenantId: new Types.ObjectId(ApprovalWorkflowService.tenantOf(user)),
    });
    if (!c) throw new NotFoundException('Contract not found');
    const next = await this.approvals.decide(
      user,
      'crm_contracts',
      c.approval,
      dto.decision,
      dto.note ?? '',
      this.approvalCtx(c),
    );
    c.approval = next as any;
    const last = next.history[next.history.length - 1];
    this.recordApproval(
      c,
      last?.byName ?? 'Approver',
      `${dto.decision === 'Approved' ? 'approved' : 'sent back'}${dto.note ? ` — ${dto.note}` : ''}`,
    );
    // Sent back: it returns to the drafter to be reworked.
    if (next.status === 'Sent back') c.stage = ContractStage.DRAFT;
    c.markModified('approval');
    await c.save();
    return c.toObject();
  }

  // Real, live-computed views — never separately stored, so they
  // can never drift from the contracts they're derived from.
  async getExpiring(tenantId: string, withinDays = 90) {
    const cutoff = new Date(Date.now() + withinDays * 86400000);
    return this.model
      .find({
        tenantId: new Types.ObjectId(tenantId),
        expiresOn: { $gte: new Date(), $lte: cutoff },
      })
      .sort({ expiresOn: 1 })
      .lean();
  }

  async getObligationsDue(tenantId: string, withinDays = 90) {
    const contracts = await this.model
      .find({ tenantId: new Types.ObjectId(tenantId) })
      .lean();
    const cutoff = new Date(Date.now() + withinDays * 86400000);
    const due: any[] = [];
    for (const c of contracts) {
      for (const o of c.obligations) {
        if (!o.done && o.due <= cutoff) {
          due.push({
            ...o,
            contractId: c._id,
            contractTitle: c.title,
            contractRef: c.ref,
          });
        }
      }
    }
    return due.sort((a, b) => a.due.getTime() - b.due.getTime());
  }

  // ── E-signature workflow (Stage 3) ──────────────────────────

  // Real, tenant-scoped client lookup — without the tenantId check
  // a tenant could pass another tenant's client id and pull their
  // real name/email into a contract that isn't theirs.
  private async resolveClientDisplay(
    tenantId: string,
    clientId: string | undefined,
  ): Promise<{ name: string; email: string } | null> {
    if (!clientId) return null;
    const client = await this.userModel
      .findOne({ _id: clientId, tenantId: new Types.ObjectId(tenantId) })
      .lean();
    if (!client) throw new NotFoundException('Client not found');
    const name =
      [client.firstName, client.lastName].filter(Boolean).join(' ') ||
      client.clientProfile?.companyName ||
      client.email;
    return { name, email: client.email };
  }

  private async resolveVendorDisplay(
    tenantId: string,
    vendorId: string | undefined,
  ): Promise<{ name: string; email: string } | null> {
    if (!vendorId) return null;
    const vendor = await this.vendorModel
      .findOne({ _id: vendorId, tenantId: new Types.ObjectId(tenantId) })
      .lean();
    if (!vendor) throw new NotFoundException('Vendor not found');
    if (vendor.approvalStatus !== 'approved') {
      throw new BadRequestException(
        'This vendor has not been approved yet — contracting can only begin once approval is completed.',
      );
    }
    if (!vendor.contactEmail) {
      throw new BadRequestException(
        'This vendor has no contact email on file — add one before generating a contract.',
      );
    }
    return {
      name: vendor.contactName || vendor.legalName,
      email: vendor.contactEmail,
    };
  }

  // Three real, distinct paths for who a contract is with — a
  // registered client (name/email derived from the real client
  // record, authoritative, never trusted from the request body), a
  // registered vendor (same rule, from the real vendor record), or
  // an external party (a consultant who isn't a platform record at
  // all, whose name/email genuinely can only come from what the
  // tenant typed in). Exactly one of these must be real.
  private async resolveCounterparty(
    tenantId: string,
    clientId: string | undefined,
    vendorId: string | undefined,
    fallbackName: string | undefined,
    fallbackEmail: string | undefined,
  ): Promise<{ counterparty: string; counterpartyEmail: string }> {
    const client = await this.resolveClientDisplay(tenantId, clientId);
    if (client) {
      return { counterparty: client.name, counterpartyEmail: client.email };
    }
    const vendor = await this.resolveVendorDisplay(tenantId, vendorId);
    if (vendor) {
      return { counterparty: vendor.name, counterpartyEmail: vendor.email };
    }
    if (!fallbackName || !fallbackEmail) {
      throw new BadRequestException(
        'Pick a registered client or vendor, or provide both a name and email for an external party.',
      );
    }
    return { counterparty: fallbackName, counterpartyEmail: fallbackEmail };
  }

  // The second party of a contract the firm only DRAFTED. The firm is not a
  // party, so its own details must never be put in the document: the
  // second party's name and email are required (it signs by email), and
  // must be a different address from the first party's.
  private secondPartyFromDto(
    dto: ContractDrafterFieldsDto,
    firstPartyEmail: string,
  ) {
    if (dto.tenantIsParty !== false) return null;
    const name = dto.secondPartyName?.trim();
    const email = dto.secondPartyEmail?.trim().toLowerCase();
    if (!name || !email) {
      throw new BadRequestException(
        'This contract is between two other parties, so add the second party’s name and email address — they receive it for signing.',
      );
    }
    if (email === (firstPartyEmail ?? '').trim().toLowerCase()) {
      throw new BadRequestException(
        'The two parties need different email addresses — each receives their own signing link.',
      );
    }
    return {
      name,
      email,
      representativeName: dto.secondPartyRepresentativeName?.trim() ?? '',
      representativeTitle: dto.secondPartyRepresentativeTitle?.trim() ?? '',
      address: dto.secondPartyAddress?.trim() ?? '',
      jurisdiction: dto.secondPartyJurisdiction?.trim() ?? '',
    };
  }

  // Who is named on the contract's cover page: the two parties, with the
  // firm only when it really is one of them.
  private async coverParties(
    tenantId: string,
    counterparty: string,
    secondParty: { name: string } | null,
  ) {
    const first = secondParty
      ? secondParty.name
      : await resolveBusinessName(this.userModel, tenantId);
    return [{ name: first }, { name: counterparty }];
  }

  private isDrafterOnly(c: { tenantIsParty?: boolean }) {
    return c.tenantIsParty === false;
  }

  // The letterhead image for this contract's PDFs — none when the contract
  // is switched to carry no firm branding.
  private async letterheadFor(
    tenantId: string,
    c: { showLetterhead?: boolean },
  ) {
    if (c.showLetterhead === false) return null;
    const letterhead = await this.letterheadService.getMine(tenantId);
    return (letterhead as any)?.imagePath ?? null;
  }

  private async draftPdfFor(
    tenantId: string,
    c: ToolContractDocument_,
  ): Promise<Buffer> {
    const businessName = await resolveBusinessName(this.userModel, tenantId);
    return this.pdfService.buildDraftContractPdf(
      c.renderedBody,
      c.title,
      businessName,
      await this.letterheadFor(tenantId, c),
      c.showLetterhead !== false,
    );
  }

  private async signedPdfFor(
    tenantId: string,
    c: ToolContractDocument_,
  ): Promise<Buffer> {
    const businessName = await resolveBusinessName(this.userModel, tenantId);
    return this.pdfService.buildSignedContractPdf(
      c,
      businessName,
      await this.letterheadFor(tenantId, c),
      c.showLetterhead !== false,
    );
  }

  // Real generation from a real template — authored or uploaded,
  // either a tenant's own or a published platform one. Authored
  // templates get real merge-field substitution; uploaded ones
  // (no text content to substitute) get an honest placeholder body
  // the tenant is expected to fill in themselves — see the edit
  // guard below, which allows editing immediately, before sending.
  async generateFromTemplate(
    tenantId: string,
    dto: GenerateFromTemplateDto,
  ): Promise<ToolContractDocument_> {
    const tId = new Types.ObjectId(tenantId);

    let template: any;
    if (dto.templateSource === 'tenant') {
      template = await this.templateModel
        .findOne({ _id: dto.templateId, tenantId: tId })
        .lean();
      if (!template) throw new NotFoundException('Template not found');
    } else {
      template = await this.platformTemplateService.getById(dto.templateId);
      if (template.status !== 'Published') {
        throw new BadRequestException(
          'This platform template is not published and cannot be used.',
        );
      }
    }

    const firmCompany = await loadTenantCompany(this.userModel, tenantId);
    const { counterparty, counterpartyEmail } = await this.resolveCounterparty(
      tenantId,
      dto.clientId,
      dto.vendorId,
      dto.counterparty,
      dto.counterpartyEmail,
    );
    // When the firm only drafts the contract, "our" side of the document is
    // the second party the person typed in — never the firm's own details.
    const secondParty = this.secondPartyFromDto(dto, counterpartyEmail);
    const tenantCompany = secondParty
      ? {
          name: secondParty.name,
          registeredAddress: secondParty.address,
          jurisdiction: secondParty.jurisdiction,
          registrationNumber: '',
          taxId: '',
          email: secondParty.email,
          phone: '',
          representative: secondParty.representativeName,
          representativeTitle: secondParty.representativeTitle,
        }
      : firmCompany;
    const businessName = tenantCompany.name;
    if (secondParty) {
      dto = {
        ...dto,
        tenantCompanyJurisdiction: secondParty.jurisdiction,
        tenantRegisteredAddress: secondParty.address,
        leadProfessionalName: secondParty.representativeName,
        leadProfessionalTitle: secondParty.representativeTitle,
      };
    }

    // Real merge-field substitution for both — an uploaded template's
    // content is now real, extracted HTML (via mammoth at upload
    // time), not a placeholder, so it gets the same treatment an
    // authored template's content does.
    //
    // Typed as Record<ContractMergeField, string> — every field
    // CONTRACT_MERGE_FIELDS declares must be populated here, and
    // nothing extra can sneak in, so the "what tokens can a template
    // use" list and what actually gets substituted can't drift apart
    // again the way counterpartyName's siblings quietly did before.
    const standardFields: Record<ContractMergeField, string> = {
      title: dto.title,
      counterpartyName: counterparty,
      recipientName: counterparty,
      recipientEmail: counterpartyEmail,
      scopeOfWork: formatScopeOfWorkList(dto.scopeOfWork ?? ''),
      tenantCompanyName: businessName,
      contractValue: dto.value != null ? String(dto.value) : '',
      contractCurrency: dto.currency ?? 'USD',
      effectiveDate: new Date().toISOString().slice(0, 10),
      expiryDate: dto.expiresOn,
      todayDate: new Date().toISOString().slice(0, 10),
      tenantCompanyJurisdiction: dto.tenantCompanyJurisdiction ?? '',
      clientJurisdiction: dto.clientJurisdiction ?? '',
      leadProfessionalName: dto.leadProfessionalName ?? '',
      leadProfessionalTitle: dto.leadProfessionalTitle ?? '',
      clientRepresentativeName: dto.clientRepresentativeName ?? '',
      clientRepresentativeTitle: dto.clientRepresentativeTitle ?? '',
      commencementDate: dto.commencementDate ?? '',
      engagementDuration: dto.engagementDuration ?? '',
      tenantRegisteredAddress: dto.tenantRegisteredAddress ?? '',
      clientRegisteredAddress: dto.clientRegisteredAddress ?? '',
      serviceCategory: dto.serviceCategory ?? '',
    };
    // The common fields (parties A/B, our company's profile details,
    // dates, value…) are filled the same way in every module. The form's
    // own values win where they were entered.
    const ref = await this.nextRef(tId);
    const fields = overlayNonEmpty(
      buildCommonMergeFields({
        tenant: tenantCompany,
        title: dto.title,
        reference: ref,
        governingLaw: dto.tenantCompanyJurisdiction,
        scopeOfWork: dto.scopeOfWork,
        partyA: {
          name: businessName,
          address: dto.tenantRegisteredAddress,
          representative: dto.leadProfessionalName,
          representativeTitle: dto.leadProfessionalTitle,
        },
        partyB: {
          name: counterparty,
          email: counterpartyEmail,
          address: dto.clientRegisteredAddress,
          representative: dto.clientRepresentativeName,
          representativeTitle: dto.clientRepresentativeTitle,
        },
        expiryDate: dto.expiresOn,
        value: dto.value,
        currency: dto.currency ?? 'USD',
      }),
      standardFields,
    );
    const renderedBody = renderTemplateDocument(template, fields);

    const created = await this.model.create({
      tenantId: tId,
      ref,
      title: dto.title,
      counterparty,
      counterpartyEmail,
      tenantIsParty: !secondParty,
      secondParty,
      showLetterhead: dto.showLetterhead ?? !secondParty,
      styleMode: dto.styleMode ?? null,
      type:
        dto.type ??
        inferContractType({
          title: dto.title,
          templateTitle: template.title,
          templateCategory: template.category,
          withVendor: !!dto.vendorId,
        }),
      stage: ContractStage.DRAFT,
      value: dto.value ?? 0,
      currency: dto.currency ?? 'USD',
      scopeOfWork: dto.scopeOfWork ?? '',
      tenantCompanyJurisdiction: dto.tenantCompanyJurisdiction ?? '',
      clientJurisdiction: dto.clientJurisdiction ?? '',
      leadProfessionalName: dto.leadProfessionalName ?? '',
      leadProfessionalTitle: dto.leadProfessionalTitle ?? '',
      clientRepresentativeName: dto.clientRepresentativeName ?? '',
      clientRepresentativeTitle: dto.clientRepresentativeTitle ?? '',
      commencementDate: dto.commencementDate
        ? new Date(dto.commencementDate)
        : null,
      engagementDuration: dto.engagementDuration ?? '',
      tenantRegisteredAddress: dto.tenantRegisteredAddress ?? '',
      clientRegisteredAddress: dto.clientRegisteredAddress ?? '',
      serviceCategory: dto.serviceCategory ?? '',
      expiresOn: new Date(dto.expiresOn),
      autoRenew: dto.autoRenew ?? false,
      owner: dto.owner ?? '',
      clientId: dto.clientId ? new Types.ObjectId(dto.clientId) : null,
      vendorId: dto.vendorId ? new Types.ObjectId(dto.vendorId) : null,
      mandateId: dto.mandateId ? new Types.ObjectId(dto.mandateId) : null,
      mandateName: dto.mandateName ?? '',
      templateId: dto.templateSource === 'tenant' ? template._id : null,
      templateName: template.title,
      renderedBody,
      requiresSignature: true,
      signatureStatus: SignatureStatus.NOT_SENT,
      origin: dto.vendorId ? 'vendor' : (dto.origin ?? 'crm'),
    });
    return created;
  }

  private async issueSigningToken(
    contract: ToolContractDocument_,
    expiresInHours: number,
    party: 'first' | 'second' = 'first',
  ): Promise<string> {
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + expiresInHours * 60 * 60 * 1000);
    await this.tokenModel.create({
      contractId: contract._id,
      token,
      expiresAt,
      party,
      issuedToEmail:
        party === 'second'
          ? contract.secondParty!.email
          : contract.counterpartyEmail,
    });
    return token;
  }

  // The second party of a contract the firm only drafted signs through its
  // own emailed link on the public signing page — it is never a client or a
  // user of the platform.
  private async sendToSecondParty(
    tenantId: string,
    contract: ToolContractDocument_,
    expiresInHours: number,
  ): Promise<void> {
    const sp = contract.secondParty;
    if (!sp?.email) return;
    const tenantBaseUrl = process.env.TENANT_APP_URL;
    if (!tenantBaseUrl) {
      throw new Error(
        'TENANT_APP_URL is not configured — cannot build a valid signing link',
      );
    }
    const token = await this.issueSigningToken(
      contract,
      expiresInHours,
      'second',
    );
    try {
      const pdfBuffer = await this.draftPdfFor(tenantId, contract);
      await this.emailService.sendContractForSignature(
        {
          to: sp.email,
          signerName: sp.name,
          signingUrl: `${tenantBaseUrl}/sign-tool-contract/${token}`,
        },
        pdfBuffer,
      );
    } catch (err) {
      console.error(
        `Failed to send contract email to the second party of ${contract._id}:`,
        err,
      );
    }
  }

  // Both outside parties have signed: the contract is fully executed. (The
  // firm does not countersign a contract it only drafted.)
  private markExecuted(contract: ToolContractDocument_, at: Date) {
    contract.signatureStatus = SignatureStatus.COUNTERSIGNED;
    contract.interactions.push({
      type: ToolContractInteractionType.COUNTERSIGNED,
      occurredAt: at,
      actor: 'signer',
      message: 'Both parties have signed',
      tenantUserId: null,
    } as any);
    if (!contract.executedOn) contract.executedOn = at;
    if (!contract.effectiveOn) contract.effectiveOn = at;
    if (contract.stage !== ContractStage.ACTIVE) {
      contract.stage = ContractStage.ACTIVE;
    }
  }

  async sendForSignature(
    tenantId: string,
    contractId: string,
    dto: SendForSignatureDto,
  ): Promise<ToolContractDocument_> {
    const contract = await this.model.findOne({
      _id: contractId,
      tenantId: new Types.ObjectId(tenantId),
    });
    if (!contract) throw new NotFoundException('Contract not found');
    if (!contract.renderedBody) {
      throw new BadRequestException(
        'This contract has no content yet — add content or generate it from a template first.',
      );
    }
    await this.approvals.assertCleared(
      tenantId,
      'crm_contracts',
      contract.approval,
      'it is sent for signature',
    );
    if (!contract.counterpartyEmail) {
      throw new BadRequestException(
        'This contract has no counterparty email on file — add one before sending.',
      );
    }
    const drafterOnly = this.isDrafterOnly(contract);
    if (drafterOnly) {
      if (!contract.secondParty?.email) {
        throw new BadRequestException(
          'This contract has no second party email on file — add one in the contract setup before sending.',
        );
      }
      // The first party has signed and the second has not: only the second
      // party's link goes out again.
      if (
        contract.signature &&
        !contract.tenantSignature &&
        contract.signatureStatus !== SignatureStatus.COUNTERSIGNED
      ) {
        contract.interactions.push({
          type: ToolContractInteractionType.RESENT,
          occurredAt: new Date(),
          actor: 'tenant',
          message: 'Sent again to the second party',
          tenantUserId: null,
        } as any);
        await contract.save();
        await this.sendToSecondParty(
          tenantId,
          contract,
          dto.expiresInHours ?? DEFAULT_SIGNING_EXPIRY_HOURS,
        );
        return contract;
      }
    }
    // The second party signed first and the first has not: only the first
    // party's link goes out again, and the status stays as it is.
    const firstOnly =
      drafterOnly &&
      !!contract.tenantSignature &&
      !contract.signature &&
      contract.signatureStatus !== SignatureStatus.COUNTERSIGNED;
    if (
      !firstOnly &&
      (contract.signatureStatus === SignatureStatus.SIGNED ||
        contract.signatureStatus === SignatureStatus.COUNTERSIGNED)
    ) {
      throw new ConflictException('This contract has already been signed.');
    }

    const wasAlreadySent =
      firstOnly || contract.signatureStatus === SignatureStatus.SENT;
    if (!firstOnly) contract.signatureStatus = SignatureStatus.SENT;
    contract.interactions.push({
      type: wasAlreadySent
        ? ToolContractInteractionType.RESENT
        : ToolContractInteractionType.SENT,
      occurredAt: new Date(),
      actor: 'tenant',
      message: null,
      tenantUserId: null,
    } as any);

    // Three real, distinct delivery paths:
    //  1. A registered, already ACTIVE client (or board member) signs
    //     through their own authenticated app portal — no token
    //     needed.
    //  2. A linked user still genuinely PENDING (never activated —
    //     the real KYC-onboarding / board-onboarding case, where
    //     they have no usable credentials yet) gets a real,
    //     token-gated public link, but hosted on THEIR OWN eventual
    //     app (client app for a client, board app for a board
    //     member) — that's their own eventual home, not the internal
    //     tenant app, even before they can log in.
    //  3. An external party with no linked-user relationship at all
    //     (no clientId) has no connection to either app, so they keep
    //     the real, token-gated public link on the TENANT app
    //     instead.
    let isActiveRegisteredClient = false;
    let isPendingClient = false;
    let isBoardMember = false;
    if (contract.clientId) {
      const linkedClient = await this.userModel
        .findById(contract.clientId)
        .select('status userType')
        .lean();
      isActiveRegisteredClient = linkedClient?.status === 'active';
      isPendingClient = !isActiveRegisteredClient && !!linkedClient;
      isBoardMember = linkedClient?.userType === UserType.BOARD_MEMBER;
    }
    const linkedAppBaseUrl = isBoardMember
      ? process.env.BOARD_APP_URL
      : process.env.CLIENT_APP_URL;
    const linkedAppEnvVarName = isBoardMember
      ? 'BOARD_APP_URL'
      : 'CLIENT_APP_URL';
    let signingUrl: string;
    if (isActiveRegisteredClient) {
      if (!linkedAppBaseUrl) {
        throw new Error(
          `${linkedAppEnvVarName} is not configured — cannot build a valid contract link`,
        );
      }
      signingUrl = isBoardMember
        ? `${linkedAppBaseUrl}/onboarding`
        : `${linkedAppBaseUrl}/contracts`;
    } else if (isPendingClient) {
      if (!linkedAppBaseUrl) {
        throw new Error(
          `${linkedAppEnvVarName} is not configured — cannot build a valid signing link`,
        );
      }
      const token = await this.issueSigningToken(
        contract,
        dto.expiresInHours ?? DEFAULT_SIGNING_EXPIRY_HOURS,
      );
      signingUrl = `${linkedAppBaseUrl}/sign-contract/${token}`;
    } else {
      const tenantBaseUrl = process.env.TENANT_APP_URL;
      if (!tenantBaseUrl) {
        throw new Error(
          'TENANT_APP_URL is not configured — cannot build a valid signing link',
        );
      }
      const token = await this.issueSigningToken(
        contract,
        dto.expiresInHours ?? DEFAULT_SIGNING_EXPIRY_HOURS,
      );
      signingUrl = `${tenantBaseUrl}/sign-tool-contract/${token}`;
    }

    await contract.save();

    // Only an already-active registered client can actually log in
    // to see an in-app notification right now — a pending client (no
    // usable credentials yet) or an external counterparty (no
    // platform account at all) has nothing to check, so the real
    // email is their only real signal.
    if (isActiveRegisteredClient) {
      this.eventEmitter.emit('client.document.sent_for_signature', {
        tenantId,
        clientUserId: String(contract.clientId),
        contractId: String(contract._id),
        title: contract.title,
      });
    }

    try {
      // Real PDF of the contract as it stands right now, attached
      // alongside the link — so the counterparty has a real
      // document in hand, not just a link to click through.
      const pdfBuffer = await this.draftPdfFor(tenantId, contract);
      await this.emailService.sendContractForSignature(
        {
          to: contract.counterpartyEmail,
          signerName: contract.counterparty,
          signingUrl,
        },
        pdfBuffer,
      );
    } catch (err) {
      console.error(`Failed to send contract email for ${contractId}:`, err);
    }
    if (drafterOnly && !firstOnly) {
      await this.sendToSecondParty(
        tenantId,
        contract,
        dto.expiresInHours ?? DEFAULT_SIGNING_EXPIRY_HOURS,
      );
    }
    return contract;
  }

  async respondToComment(
    tenantId: string,
    contractId: string,
    tenantUserId: string,
    dto: TenantRespondToCommentDto,
  ): Promise<ToolContractDocument_> {
    const contract = await this.model.findOne({
      _id: contractId,
      tenantId: new Types.ObjectId(tenantId),
    });
    if (!contract) throw new NotFoundException('Contract not found');
    contract.interactions.push({
      type: ToolContractInteractionType.TENANT_RESPONSE,
      occurredAt: new Date(),
      actor: 'tenant',
      message: dto.message,
      tenantUserId: new Types.ObjectId(tenantUserId),
    } as any);
    await contract.save();
    return contract;
  }

  // Allowed while Not Sent or Sent — a tenant should be able to
  // review and edit content immediately after generating, not only
  // after sending it. Blocked once Signed/Countersigned/Declined,
  // since real recipients may already have real copies by then.
  async editRenderedBody(
    tenantId: string,
    contractId: string,
    dto: EditRenderedBodyDto,
    user?: RequestUser,
  ): Promise<ToolContractDocument_> {
    const contract = await this.model.findOne({
      _id: contractId,
      tenantId: new Types.ObjectId(tenantId),
    });
    if (!contract) throw new NotFoundException('Contract not found');
    if (
      contract.signatureStatus !== SignatureStatus.NOT_SENT &&
      contract.signatureStatus !== SignatureStatus.SENT
    ) {
      throw new ConflictException(
        contract.signatureStatus === SignatureStatus.SIGNED ||
          contract.signatureStatus === SignatureStatus.COUNTERSIGNED
          ? 'This contract has already been signed and can no longer be edited.'
          : 'This contract was declined and can no longer be edited.',
      );
    }
    // once either party has signed, the text they signed must not change
    if (contract.signature || contract.tenantSignature) {
      throw new ConflictException(
        'A party has already signed this contract, so its text can no longer be edited.',
      );
    }
    await this.guardApprovalOnEdit(
      contract,
      user,
      'The contract text was edited',
    );
    // Keep the contents page in step with the headings as they now stand.
    contract.renderedBody = refreshTableOfContents(dto.renderedBody);
    // Values changed in the editor's Merge Fields panel are also written
    // back onto the contract's own saved details, so the register, the
    // resync action and anything else reading them agree with the
    // document. Only fields that map onto a stored detail are applied;
    // identity fields (title, counterparty, tenant name) stay as they are
    // — changing those in one clause of a document is a wording change,
    // not a change to who the contract is with.
    if (dto.mergeFieldValues) {
      this.applyMergeFieldValues(contract, dto.mergeFieldValues);
    }
    contract.interactions.push({
      type: ToolContractInteractionType.UPDATED,
      occurredAt: new Date(),
      actor: 'tenant',
      message: dto.changeNote ?? null,
      tenantUserId: null,
    } as any);
    await contract.save();
    return contract;
  }

  // Maps the panel's merge-field keys onto the contract's stored
  // details. Unknown keys and unusable values (a non-numeric contract
  // value, an unparsable date) are skipped rather than rejected — the
  // document text has already been saved by then, and a field the
  // contract doesn't store simply lives in the document alone.
  private applyMergeFieldValues(
    contract: ToolContractDocument_,
    values: Record<string, string>,
  ): void {
    const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
    const plain = [
      'scopeOfWork',
      'tenantCompanyJurisdiction',
      'clientJurisdiction',
      'leadProfessionalName',
      'leadProfessionalTitle',
      'clientRepresentativeName',
      'clientRepresentativeTitle',
      'engagementDuration',
      'tenantRegisteredAddress',
      'clientRegisteredAddress',
      'serviceCategory',
    ] as const;
    for (const key of plain) {
      if (key in values) (contract as any)[key] = text(values[key]);
    }
    if ('contractCurrency' in values && text(values.contractCurrency)) {
      contract.currency = text(values.contractCurrency).toUpperCase();
    }
    if ('contractValue' in values) {
      const n = Number(text(values.contractValue).replace(/,/g, ''));
      if (Number.isFinite(n) && n >= 0) contract.value = n;
    }
    if ('commencementDate' in values) {
      const raw = text(values.commencementDate);
      const d = raw ? new Date(raw) : null;
      if (!raw) contract.commencementDate = null;
      else if (d && !Number.isNaN(d.getTime())) contract.commencementDate = d;
    }
  }

  // Re-applies merge-field substitution using the contract's OWN
  // saved field values (scopeOfWork, jurisdiction, lead professional,
  // etc. — already persisted on the document at generation time),
  // against its current renderedBody.
  //
  // This exists for contracts generated before a merge field existed
  // in the code: renderContractBody() deliberately leaves an unmapped
  // {{token}} literal rather than blanking it (see contract-fields.util),
  // so a contract generated by an older build still shows the raw
  // {{tenantCompanyJurisdiction}}-style token today even though the
  // field is now supported and the tenant already filled it in on the
  // drafting form — the stored renderedBody was simply never re-rendered.
  // Re-running renderContractBody() against the CURRENT renderedBody
  // (not the original template) is safe and idempotent: any field
  // already substituted the first time round is now plain text, no
  // longer wrapped in {{}}, so this only ever fills in what's still
  // outstanding — it can't double-substitute or corrupt prior edits.
  // Same edit window as editRenderedBody: Not Sent or Sent only.
  async resyncMergeFields(
    tenantId: string,
    contractId: string,
    user?: RequestUser,
  ): Promise<ToolContractDocument_ & { unresolvedMergeFields?: string[] }> {
    const contract = await this.model.findOne({
      _id: contractId,
      tenantId: new Types.ObjectId(tenantId),
    });
    if (!contract) throw new NotFoundException('Contract not found');
    if (
      contract.signatureStatus !== SignatureStatus.NOT_SENT &&
      contract.signatureStatus !== SignatureStatus.SENT
    ) {
      throw new ConflictException(
        contract.signatureStatus === SignatureStatus.SIGNED ||
          contract.signatureStatus === SignatureStatus.COUNTERSIGNED
          ? 'This contract has already been signed and can no longer be edited.'
          : 'This contract was declined and can no longer be edited.',
      );
    }

    await this.guardApprovalOnEdit(
      contract,
      user,
      'Merge fields were refreshed',
    );

    const tenantCompany = await loadTenantCompany(this.userModel, tenantId);
    const businessName = tenantCompany.name;
    const createdAt = (contract as any).createdAt as Date | undefined;
    const standardFields: Record<ContractMergeField, string> = {
      title: contract.title,
      counterpartyName: contract.counterparty,
      recipientName: contract.counterparty,
      recipientEmail: contract.counterpartyEmail,
      scopeOfWork: formatScopeOfWorkList(contract.scopeOfWork ?? ''),
      tenantCompanyName: businessName,
      contractValue: contract.value != null ? String(contract.value) : '',
      contractCurrency: contract.currency ?? 'USD',
      effectiveDate: createdAt
        ? new Date(createdAt).toISOString().slice(0, 10)
        : '',
      expiryDate: contract.expiresOn
        ? new Date(contract.expiresOn).toISOString().slice(0, 10)
        : '',
      todayDate: new Date().toISOString().slice(0, 10),
      tenantCompanyJurisdiction: contract.tenantCompanyJurisdiction ?? '',
      clientJurisdiction: contract.clientJurisdiction ?? '',
      leadProfessionalName: contract.leadProfessionalName ?? '',
      leadProfessionalTitle: contract.leadProfessionalTitle ?? '',
      clientRepresentativeName: contract.clientRepresentativeName ?? '',
      clientRepresentativeTitle: contract.clientRepresentativeTitle ?? '',
      commencementDate: contract.commencementDate
        ? new Date(contract.commencementDate).toISOString().slice(0, 10)
        : '',
      engagementDuration: contract.engagementDuration ?? '',
      tenantRegisteredAddress: contract.tenantRegisteredAddress ?? '',
      clientRegisteredAddress: contract.clientRegisteredAddress ?? '',
      serviceCategory: contract.serviceCategory ?? '',
    };
    // Common fields too, so a contract drafted before a field existed
    // (or before the company profile was completed) can still fill it.
    const fields = overlayNonEmpty(
      buildCommonMergeFields({
        tenant: tenantCompany,
        title: contract.title,
        reference: contract.ref,
        governingLaw: contract.tenantCompanyJurisdiction,
        scopeOfWork: contract.scopeOfWork,
        partyA: {
          name: businessName,
          address: contract.tenantRegisteredAddress,
          representative: contract.leadProfessionalName,
          representativeTitle: contract.leadProfessionalTitle,
        },
        partyB: {
          name: contract.counterparty,
          email: contract.counterpartyEmail,
          address: contract.clientRegisteredAddress,
          representative: contract.clientRepresentativeName,
          representativeTitle: contract.clientRepresentativeTitle,
        },
        effectiveDate: createdAt
          ? new Date(createdAt).toISOString().slice(0, 10)
          : undefined,
        expiryDate: contract.expiresOn
          ? new Date(contract.expiresOn).toISOString().slice(0, 10)
          : undefined,
        value: contract.value,
        currency: contract.currency ?? 'USD',
      }),
      standardFields,
    );

    contract.renderedBody = refreshTableOfContents(
      renderContractBodyMarked(contract.renderedBody, fields),
    );
    contract.interactions.push({
      type: ToolContractInteractionType.UPDATED,
      occurredAt: new Date(),
      actor: 'tenant',
      message: "Merge fields resynced from the contract's own saved details.",
      tenantUserId: null,
    } as any);
    await contract.save();

    const unresolvedMergeFields = findUnresolvedTokens(contract.renderedBody);
    return Object.assign(contract, { unresolvedMergeFields });
  }

  async countersign(
    tenantId: string,
    contractId: string,
    signedByUserId: string,
    dto: CountersignToolContractDto,
    ipAddress: string | null,
    userAgent: string | null,
  ): Promise<ToolContractDocument_> {
    const contract = await this.model.findOne({
      _id: contractId,
      tenantId: new Types.ObjectId(tenantId),
    });
    if (!contract) throw new NotFoundException('Contract not found');
    if (this.isDrafterOnly(contract)) {
      throw new ConflictException(
        'Your firm is not a party to this contract, so there is nothing for it to countersign — the second party signs through its own link.',
      );
    }
    if (contract.signatureStatus !== SignatureStatus.SIGNED) {
      throw new ConflictException(
        contract.signatureStatus === SignatureStatus.COUNTERSIGNED
          ? 'This contract has already been fully executed.'
          : 'The counterparty must sign first before you can countersign.',
      );
    }

    const signedAt = new Date();
    contract.tenantSignature = {
      signedAt,
      signerName: dto.signerName,
      signedByUserId: new Types.ObjectId(signedByUserId),
      signatureImageData: dto.signatureImageData ?? null,
      stampImageData: dto.stampImageData ?? null,
      ipAddress,
      userAgent,
    } as any;
    contract.signatureStatus = SignatureStatus.COUNTERSIGNED;
    contract.interactions.push({
      type: ToolContractInteractionType.COUNTERSIGNED,
      occurredAt: signedAt,
      actor: 'tenant',
      message: null,
      tenantUserId: new Types.ObjectId(signedByUserId),
    } as any);
    if (!contract.executedOn) contract.executedOn = signedAt;
    if (!contract.effectiveOn) contract.effectiveOn = signedAt;
    if (contract.stage !== ContractStage.ACTIVE) {
      contract.stage = ContractStage.ACTIVE;
    }

    await contract.save();

    if (contract.clientId) {
      this.eventEmitter.emit('client.document.countersigned', {
        tenantId,
        clientUserId: String(contract.clientId),
        contractId: String(contract._id),
        title: contract.title,
      });
    }

    await this.activateVendor(tenantId, contract, signedAt);

    return contract;
  }

  // The vendor becomes genuinely Active only once the contract is fully
  // executed by both sides, not merely approved. Only ever advances a vendor
  // still in "Approved" (awaiting its first contract); never touches one
  // that is already Active, Suspended, or Offboarded.
  private async activateVendor(
    tenantId: string,
    contract: ToolContractDocument_,
    signedAt: Date,
  ): Promise<void> {
    if (!contract.vendorId) return;
    const vendor = await this.vendorModel.findOne({
      _id: contract.vendorId,
      tenantId: new Types.ObjectId(tenantId),
    });
    if (vendor && vendor.status === 'Approved') {
      vendor.status = 'Active' as any;
      if (!vendor.onboardedAt) vendor.onboardedAt = signedAt;
      const months = VENDOR_REVIEW_MONTHS[vendor.reviewFrequency] ?? 12;
      const next = new Date(signedAt);
      next.setMonth(next.getMonth() + months);
      vendor.nextReview = next;
      vendor.activity.unshift({
        at: signedAt,
        text: `Contract "${contract.title}" fully executed — vendor activated`,
      } as any);
      await vendor.save();
    }
  }

  async sendSignedCopy(
    tenantId: string,
    contractId: string,
  ): Promise<ToolContractDocument_> {
    const contract = await this.model.findOne({
      _id: contractId,
      tenantId: new Types.ObjectId(tenantId),
    });
    if (!contract) throw new NotFoundException('Contract not found');
    if (contract.signatureStatus !== SignatureStatus.COUNTERSIGNED) {
      throw new ConflictException(
        'Both parties must sign before the fully-executed copy can be sent.',
      );
    }
    const pdfBuffer = await this.signedPdfFor(tenantId, contract);

    // A contract the firm only drafted goes to both outside parties.
    const recipients = [
      { to: contract.counterpartyEmail, signerName: contract.counterparty },
      ...(this.isDrafterOnly(contract) && contract.secondParty?.email
        ? [
            {
              to: contract.secondParty.email,
              signerName: contract.secondParty.name,
            },
          ]
        : []),
    ];
    try {
      for (const r of recipients) {
        await this.emailService.sendSignedContractCopy(
          {
            to: r.to,
            signerName: r.signerName,
            contractBody: contract.renderedBody,
            signerSignatureName: contract.signature!.signerName,
            signerSignedAt: contract.signature!.signedAt,
            tenantSignatureName: contract.tenantSignature!.signerName,
            tenantSignedAt: contract.tenantSignature!.signedAt,
            tenantSignatureImageData:
              contract.tenantSignature!.signatureImageData,
            tenantStampImageData: contract.tenantSignature!.stampImageData,
          },
          pdfBuffer,
        );
      }
    } catch (err) {
      console.error(
        `Failed to send signed copy for contract ${contractId}:`,
        err,
      );
      throw err;
    }

    contract.signedCopySentAt = new Date();
    contract.interactions.push({
      type: ToolContractInteractionType.SIGNED_COPY_SENT,
      occurredAt: contract.signedCopySentAt,
      actor: 'tenant',
      message: null,
      tenantUserId: null,
    } as any);
    await contract.save();
    return contract;
  }

  async getSignedContractPdf(
    tenantId: string,
    contractId: string,
  ): Promise<Buffer> {
    const contract = await this.getById(tenantId, contractId);
    if (contract.signatureStatus !== SignatureStatus.COUNTERSIGNED) {
      throw new ConflictException(
        'Only a fully executed (countersigned) contract can be downloaded as PDF.',
      );
    }
    return this.signedPdfFor(tenantId, contract as any);
  }

  // Download the contract as a PDF at ANY stage: the fully executed copy once
  // both sides have signed, otherwise the document as it stands (the same
  // layout as the preview, marked as not yet signed). The "executed copy"
  // download above stays strict for the Execution tab.
  async exportPdf(
    tenantId: string,
    contractId: string,
  ): Promise<{ buffer: Buffer; filename: string }> {
    const contract = await this.getById(tenantId, contractId);
    if (!contract.renderedBody) {
      throw new BadRequestException(
        'This contract has no content yet — add content or generate it from a template first.',
      );
    }
    const buffer =
      contract.signatureStatus === SignatureStatus.COUNTERSIGNED
        ? await this.signedPdfFor(tenantId, contract as any)
        : await this.draftPdfFor(tenantId, contract as any);
    const safe =
      (contract.title ?? 'contract')
        .replace(/[^\w\- ]+/g, '')
        .trim()
        .slice(0, 80) || 'contract';
    return { buffer, filename: `${safe} (${contract.ref}).pdf` };
  }

  // The certificate of signing for a fully executed contract: both
  // signatures with time, IP and device, the document fingerprint, and the
  // trail of events. Only once the client has signed AND the tenant has
  // countersigned.
  async getSigningCertificate(
    tenantId: string,
    contractId: string,
  ): Promise<Buffer> {
    const contract = await this.getById(tenantId, contractId);
    if (
      contract.signatureStatus !== SignatureStatus.COUNTERSIGNED ||
      !contract.signature ||
      !contract.tenantSignature
    ) {
      throw new ConflictException(
        'The signing certificate is available once both parties have signed.',
      );
    }
    // when the firm only drafted the contract, "our side" is the second party
    const businessName =
      this.isDrafterOnly(contract) && contract.secondParty?.name
        ? contract.secondParty.name
        : await resolveBusinessName(this.userModel, tenantId);
    const client = contract.signature;
    const mine = contract.tenantSignature;
    const countersigner: any = mine.signedByUserId
      ? await this.userModel
          .findById(mine.signedByUserId)
          .select('email')
          .lean()
      : null;

    const LABEL: Partial<Record<ToolContractInteractionType, string>> = {
      [ToolContractInteractionType.SENT]: 'Sent for signature',
      [ToolContractInteractionType.RESENT]: 'Sent again for signature',
      [ToolContractInteractionType.VIEWED]: 'Opened by the counterparty',
      [ToolContractInteractionType.SIGNED]: 'Signed by the counterparty',
      [ToolContractInteractionType.COUNTERSIGNED]: `Countersigned by ${businessName}`,
      [ToolContractInteractionType.SIGNED_COPY_SENT]:
        'Fully executed copy sent to the counterparty',
      [ToolContractInteractionType.DECLINED]: 'Declined by the counterparty',
    };
    const audit = (contract.interactions ?? [])
      .filter((i) => LABEL[i.type])
      .map((i) => ({
        at: i.occurredAt,
        text: LABEL[i.type]!,
        ip:
          i.type === ToolContractInteractionType.SIGNED
            ? (client.ipAddress ?? null)
            : i.type === ToolContractInteractionType.COUNTERSIGNED
              ? (mine.ipAddress ?? null)
              : null,
      }))
      .sort((a, b) => +new Date(a.at) - +new Date(b.at));

    const sent = (contract.interactions ?? []).find(
      (i) =>
        i.type === ToolContractInteractionType.SENT ||
        i.type === ToolContractInteractionType.RESENT,
    );
    const method = (img: string | null | undefined) =>
      img && img.startsWith('data:image/png') ? 'drawn' : 'typed';

    const data: SigningPackData = {
      businessName,
      dealName: contract.counterparty,
      contextLabel: 'Counterparty',
      documentName: contract.title,
      reference: '',
      // SHA-256 of the contract text as it stood when signed.
      hash: crypto
        .createHash('sha256')
        .update(contract.renderedBody ?? '')
        .digest('hex'),
      initiatedAt: sent?.occurredAt ?? null,
      completedAt: mine.signedAt,
      signatories: [
        {
          name: client.signerName,
          title: 'Counterparty',
          side: contract.counterparty,
          email: contract.counterpartyEmail,
          signed: true,
          method: method(client.signatureImageData),
          data: client.signatureImageData ?? client.signerName,
          signedAt: client.signedAt,
          ip: client.ipAddress ?? null,
          device: describeDevice(client.userAgent ?? null),
          hash: null,
        },
        {
          name: mine.signerName,
          title: 'Countersigned for the company',
          side: businessName,
          email: countersigner?.email ?? contract.secondParty?.email ?? '',
          signed: true,
          method: method(mine.signatureImageData),
          data: mine.signatureImageData ?? mine.signerName,
          signedAt: mine.signedAt,
          ip: mine.ipAddress ?? null,
          device: describeDevice(mine.userAgent ?? null),
          hash: null,
        },
      ],
      audit,
    };
    return buildSigningCertificate(data);
  }

  // Real preview of the contract as a document — works at any
  // status, so a tenant can see exactly what will be sent (real
  // letterhead, real content) before it ever goes out. Same
  // unsigned-layout PDF the send-for-signature email attaches, just
  // available on demand rather than only at send time.
  async getPreviewPdf(tenantId: string, contractId: string): Promise<Buffer> {
    const contract = await this.getById(tenantId, contractId);
    if (!contract.renderedBody) {
      throw new BadRequestException(
        'This contract has no content yet — add content or generate it from a template first.',
      );
    }
    return this.draftPdfFor(tenantId, contract as any);
  }

  // ── SIGNER-FACING (public, token-gated) ──

  async getContractByToken(token: string): Promise<ToolContractDocument_> {
    const tokenDoc = await this.tokenModel.findOne({ token });
    if (!tokenDoc)
      throw new NotFoundException('Invalid or unknown signing link.');
    if (tokenDoc.expiresAt < new Date()) {
      throw new BadRequestException(
        'This signing link has expired. Ask the sender to resend it.',
      );
    }
    const contract = await this.model.findById(tokenDoc.contractId);
    if (!contract) throw new NotFoundException('Contract not found.');
    return contract;
  }

  // Which side a signing link belongs to — the second link only exists on a
  // contract the firm merely drafted.
  async getTokenParty(token: string): Promise<'first' | 'second'> {
    const tokenDoc = await this.tokenModel.findOne({ token }).lean();
    return tokenDoc?.party === 'second' ? 'second' : 'first';
  }

  async recordView(token: string): Promise<void> {
    const contract = await this.getContractByToken(token);
    contract.interactions.push({
      type: ToolContractInteractionType.VIEWED,
      occurredAt: new Date(),
      actor: 'signer',
      message: null,
      tenantUserId: null,
    } as any);
    await contract.save();
  }

  async submitComment(
    token: string,
    message: string,
  ): Promise<ToolContractDocument_> {
    const contract = await this.getContractByToken(token);
    if (
      contract.signatureStatus === SignatureStatus.SIGNED ||
      contract.signatureStatus === SignatureStatus.COUNTERSIGNED ||
      contract.signatureStatus === SignatureStatus.DECLINED
    ) {
      throw new ConflictException(
        'This contract is already finalized and can no longer receive comments.',
      );
    }
    contract.interactions.push({
      type: ToolContractInteractionType.COMMENT,
      occurredAt: new Date(),
      actor: 'signer',
      message,
      tenantUserId: null,
    } as any);
    await contract.save();

    if (contract.clientId) {
      this.eventEmitter.emit('tenant.contract.client_commented', {
        tenantId: String(contract.tenantId),
        clientUserId: String(contract.clientId),
        contractId: String(contract._id),
        title: contract.title,
        message,
        origin: contract.origin,
      });
    }

    return contract;
  }

  async sign(
    token: string,
    dto: SubmitContractSignatureDto,
    ipAddress: string | null,
    userAgent: string | null,
  ): Promise<ToolContractDocument_> {
    const tokenDoc = await this.tokenModel.findOne({ token });
    if (!tokenDoc)
      throw new NotFoundException('Invalid or unknown signing link.');
    if (tokenDoc.expiresAt < new Date()) {
      throw new BadRequestException(
        'This signing link has expired. Ask the sender to resend it.',
      );
    }
    if (tokenDoc.consumedAt) {
      throw new ConflictException('This signing link has already been used.');
    }

    const contract = await this.model.findById(tokenDoc.contractId);
    if (!contract) throw new NotFoundException('Contract not found.');
    const drafterOnly = this.isDrafterOnly(contract);
    const asSecond = tokenDoc.party === 'second';
    if (asSecond && !drafterOnly) {
      throw new ConflictException('This signing link is no longer valid.');
    }
    // Normally one signature ends the signing; on a contract the firm only
    // drafted each party signs for itself and the contract is executed when
    // both have.
    const alreadySigned = drafterOnly
      ? asSecond
        ? !!contract.tenantSignature
        : !!contract.signature
      : contract.signatureStatus === SignatureStatus.SIGNED ||
        contract.signatureStatus === SignatureStatus.COUNTERSIGNED;
    if (
      alreadySigned ||
      contract.signatureStatus === SignatureStatus.COUNTERSIGNED
    ) {
      throw new ConflictException('This contract has already been signed.');
    }
    if (contract.signatureStatus === SignatureStatus.DECLINED) {
      throw new ConflictException(
        'This contract was declined and can no longer be signed.',
      );
    }

    const signedAt = new Date();
    if (asSecond) {
      contract.tenantSignature = {
        signedAt,
        signerName: dto.signerName,
        signedByUserId: null,
        signatureImageData: dto.signatureImageData ?? null,
        stampImageData: null,
        ipAddress,
        userAgent,
      } as any;
    } else {
      contract.signature = {
        signedAt,
        signerName: dto.signerName,
        signatureImageData: dto.signatureImageData ?? null,
        ipAddress,
        userAgent,
      } as any;
    }
    contract.interactions.push({
      type: ToolContractInteractionType.SIGNED,
      occurredAt: signedAt,
      actor: 'signer',
      message: asSecond ? 'Signed by the second party' : null,
      tenantUserId: null,
    } as any);
    const bothSigned =
      drafterOnly && !!contract.signature && !!contract.tenantSignature;
    if (bothSigned) {
      this.markExecuted(contract, signedAt);
    } else if (!asSecond) {
      // the first party's signature: "signed" (awaiting the other side)
      contract.signatureStatus = SignatureStatus.SIGNED;
    }
    await contract.save();

    tokenDoc.consumedAt = signedAt;
    await tokenDoc.save();

    if (bothSigned) {
      await this.activateVendor(String(contract.tenantId), contract, signedAt);
      if (contract.clientId) {
        this.eventEmitter.emit('client.document.countersigned', {
          tenantId: String(contract.tenantId),
          clientUserId: String(contract.clientId),
          contractId: String(contract._id),
          title: contract.title,
        });
      }
    }

    try {
      await this.emailService.sendContractSignedConfirmation({
        to: asSecond ? contract.secondParty!.email : contract.counterpartyEmail,
        signerName: asSecond
          ? contract.secondParty!.name
          : contract.counterparty,
      });
    } catch (err) {
      console.error(
        `Failed to send signed-confirmation email for contract ${contract._id}:`,
        err,
      );
    }

    this.eventEmitter.emit('tenant.document.signed_by_counterparty', {
      tenantId: String(contract.tenantId),
      clientUserId: contract.clientId ? String(contract.clientId) : null,
      contractId: String(contract._id),
      title: contract.title,
      signerName: dto.signerName,
      origin: contract.origin,
    });

    return contract;
  }

  async decline(
    token: string,
    reason: string | undefined,
  ): Promise<ToolContractDocument_> {
    const contract = await this.getContractByToken(token);
    if (
      contract.signatureStatus === SignatureStatus.SIGNED ||
      contract.signatureStatus === SignatureStatus.COUNTERSIGNED
    ) {
      throw new ConflictException('This contract has already been signed.');
    }
    contract.signatureStatus = SignatureStatus.DECLINED;
    contract.declinedAt = new Date();
    contract.declineReason = reason ?? null;
    contract.interactions.push({
      type: ToolContractInteractionType.DECLINED,
      occurredAt: new Date(),
      actor: 'signer',
      message: reason ?? null,
      tenantUserId: null,
    } as any);
    await contract.save();
    return contract;
  }
}

// Same real conversion PlatformContractTemplateService and
// EngagementLetterService already use — filePath may be absolute or
// relative, so only the part from 'uploads/' onwards is kept, then
// prefixed with the real configured APP_URL.
function toFileUrl(filePath: string): string {
  const rawPath = filePath.replace(/\\/g, '/');
  const uploadsIndex = rawPath.indexOf('uploads/');
  const relativePath =
    uploadsIndex !== -1 ? rawPath.slice(uploadsIndex) : rawPath;
  return `${process.env.APP_URL}/${relativePath}`;
}

// ── Tenant's own contract templates — template CREATION was
// retired for tenants (see below); this schema/model is kept only
// so contracts already generated from a tenant-authored template
// built before that change stay fully readable. ───────────────────

// Template creation was retired for tenants — every template a
// tenant can pick from now comes from the super admin's real,
// folder-organized library. getAll/getById are kept, read-only, so
// contracts already generated from a tenant-authored template built
// before this change stay fully readable — no data is deleted, the
// ability to create more is just gone.
@Injectable()
export class TenantContractTemplateService {
  constructor(
    @InjectModel(TenantContractTemplate.name)
    private readonly model: Model<TenantContractTemplateDocument>,
    private readonly platformTemplateService: PlatformContractTemplateService,
    private readonly platformFolderService: PlatformTemplateFolderService,
  ) {}

  async getAll(tenantId: string) {
    return this.model
      .find({ tenantId: new Types.ObjectId(tenantId) })
      .sort({ createdAt: -1 })
      .lean();
  }

  async getById(tenantId: string, id: string) {
    const t = await this.model
      .findOne({ _id: id, tenantId: new Types.ObjectId(tenantId) })
      .lean();
    if (!t) throw new NotFoundException('Template not found');
    return t;
  }

  // The real picker for generating a new contract — published
  // platform templates only, each carrying its real folderId so the
  // tenant UI can group them exactly the way the super admin
  // organized them. Legacy tenant-authored templates (from before
  // creation was retired) are deliberately left out of this list —
  // they still exist and remain readable via getAll/getById for any
  // contract already generated from one, but a tenant can no longer
  // start a new contract from one going forward. moduleKey narrows
  // to templates tagged for a specific real use — e.g. 'kyc_aml'
  // for the client-onboarding contract flow — leaving it unset
  // returns every published platform template, matching this
  // method's original, general-purpose behaviour.
  async getAvailableTemplates(
    _tenantId: string,
    moduleKey?: string,
    areaKey?: string,
  ) {
    const platform = await this.platformTemplateService.getAll(
      undefined,
      moduleKey,
      areaKey,
    );
    return (platform as any[])
      .filter((t) => t.status === 'Published')
      .map((t) => ({ ...t, source: 'platform' as const }));
  }

  async getAvailableFolders() {
    return this.platformFolderService.getAll();
  }
}

// ── Client-facing — a registered client viewing, signing, and
// commenting on contracts sent to them, through their own
// authenticated client-portal session. No token involved at all:
// identity comes from the real, logged-in clientId, matching the
// established crm/client-* pattern (ClientInvoiceService,
// ClientNewsletterService). This is the counterpart to the public,
// token-gated signing controller — that one exists specifically
// because an external party (vendor, consultant) has no platform
// account to log into; a registered client always does. ───────────

@Injectable()
export class ClientToolContractService {
  constructor(
    @InjectModel(ToolContract.name)
    private readonly model: Model<ToolContractDocument_>,
    private readonly emailService: EmailService,
  ) {}

  private sanitizeForClient(c: any) {
    return {
      _id: c._id,
      ref: c.ref,
      title: c.title,
      type: c.type,
      renderedBody: c.renderedBody,
      signatureStatus: c.signatureStatus,
      interactions: c.interactions,
      signature: c.signature,
      tenantSignature: c.tenantSignature,
      expiresOn: c.expiresOn,
      declinedAt: c.declinedAt,
      declineReason: c.declineReason,
    };
  }

  // Real ownership check on every call — a client only ever sees
  // their own real contracts, and only once the tenant has actually
  // sent it (a draft they haven't received yet stays invisible).
  private async getOwnedContract(
    tenantId: string,
    clientUserId: string,
    contractId: string,
  ): Promise<ToolContractDocument_> {
    const contract = await this.model.findOne({
      _id: contractId,
      tenantId: new Types.ObjectId(tenantId),
      clientId: new Types.ObjectId(clientUserId),
    });
    if (!contract) throw new NotFoundException('Contract not found');
    if (contract.signatureStatus === SignatureStatus.NOT_SENT) {
      throw new ForbiddenException(
        'This contract has not been sent to you yet.',
      );
    }
    return contract;
  }

  async getMyContracts(tenantId: string, clientUserId: string) {
    const contracts = await this.model
      .find({
        tenantId: new Types.ObjectId(tenantId),
        clientId: new Types.ObjectId(clientUserId),
        signatureStatus: { $ne: SignatureStatus.NOT_SENT },
      })
      .sort({ updatedAt: -1 })
      .lean();
    return contracts.map((c) => this.sanitizeForClient(c));
  }

  async getMyContract(tenantId: string, clientUserId: string, id: string) {
    const contract = await this.getOwnedContract(tenantId, clientUserId, id);
    contract.interactions.push({
      type: ToolContractInteractionType.VIEWED,
      occurredAt: new Date(),
      actor: 'signer',
      message: null,
      tenantUserId: null,
    } as any);
    await contract.save();
    return this.sanitizeForClient(contract.toObject());
  }

  async submitComment(
    tenantId: string,
    clientUserId: string,
    id: string,
    message: string,
  ) {
    const contract = await this.getOwnedContract(tenantId, clientUserId, id);
    if (
      contract.signatureStatus === SignatureStatus.SIGNED ||
      contract.signatureStatus === SignatureStatus.COUNTERSIGNED ||
      contract.signatureStatus === SignatureStatus.DECLINED
    ) {
      throw new ConflictException(
        'This contract is already finalized and can no longer receive comments.',
      );
    }
    contract.interactions.push({
      type: ToolContractInteractionType.COMMENT,
      occurredAt: new Date(),
      actor: 'signer',
      message,
      tenantUserId: null,
    } as any);
    await contract.save();
    return this.sanitizeForClient(contract.toObject());
  }

  async sign(
    tenantId: string,
    clientUserId: string,
    id: string,
    dto: SubmitContractSignatureDto,
    ipAddress: string | null,
    userAgent: string | null,
  ) {
    const contract = await this.getOwnedContract(tenantId, clientUserId, id);
    const drafterOnly = contract.tenantIsParty === false;
    if (
      drafterOnly
        ? !!contract.signature ||
          contract.signatureStatus === SignatureStatus.COUNTERSIGNED
        : contract.signatureStatus === SignatureStatus.SIGNED ||
          contract.signatureStatus === SignatureStatus.COUNTERSIGNED
    ) {
      throw new ConflictException('This contract has already been signed.');
    }
    if (contract.signatureStatus === SignatureStatus.DECLINED) {
      throw new ConflictException(
        'This contract was declined and can no longer be signed.',
      );
    }

    const signedAt = new Date();
    contract.signatureStatus = SignatureStatus.SIGNED;
    contract.signature = {
      signedAt,
      signerName: dto.signerName,
      signatureImageData: dto.signatureImageData ?? null,
      ipAddress,
      userAgent,
    } as any;
    contract.interactions.push({
      type: ToolContractInteractionType.SIGNED,
      occurredAt: signedAt,
      actor: 'signer',
      message: null,
      tenantUserId: null,
    } as any);
    // the firm only drafted it and the other party has already signed
    if (drafterOnly && contract.tenantSignature) {
      contract.signatureStatus = SignatureStatus.COUNTERSIGNED;
      contract.interactions.push({
        type: ToolContractInteractionType.COUNTERSIGNED,
        occurredAt: signedAt,
        actor: 'signer',
        message: 'Both parties have signed',
        tenantUserId: null,
      } as any);
      if (!contract.executedOn) contract.executedOn = signedAt;
      if (!contract.effectiveOn) contract.effectiveOn = signedAt;
      contract.stage = ContractStage.ACTIVE;
    }
    await contract.save();

    try {
      await this.emailService.sendContractSignedConfirmation({
        to: contract.counterpartyEmail,
        signerName: contract.counterparty,
      });
    } catch (err) {
      console.error(
        `Failed to send signed-confirmation email for contract ${id}:`,
        err,
      );
    }
    return this.sanitizeForClient(contract.toObject());
  }

  async decline(
    tenantId: string,
    clientUserId: string,
    id: string,
    reason: string | undefined,
  ) {
    const contract = await this.getOwnedContract(tenantId, clientUserId, id);
    if (
      contract.signatureStatus === SignatureStatus.SIGNED ||
      contract.signatureStatus === SignatureStatus.COUNTERSIGNED
    ) {
      throw new ConflictException('This contract has already been signed.');
    }
    contract.signatureStatus = SignatureStatus.DECLINED;
    contract.declinedAt = new Date();
    contract.declineReason = reason ?? null;
    contract.interactions.push({
      type: ToolContractInteractionType.DECLINED,
      occurredAt: new Date(),
      actor: 'signer',
      message: reason ?? null,
      tenantUserId: null,
    } as any);
    await contract.save();
    return this.sanitizeForClient(contract.toObject());
  }
}
