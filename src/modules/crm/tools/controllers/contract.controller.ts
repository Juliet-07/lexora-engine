import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  Req,
  Res,
  UseInterceptors,
  UploadedFile,
  UseGuards,
  BadRequestException,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { FileInterceptor } from '@nestjs/platform-express';
import { diskStorage } from 'multer';
import { extname, join } from 'path';
import { existsSync, mkdirSync } from 'fs';
import { v4 as uuidv4 } from 'uuid';
import {
  ApiTags,
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiConsumes,
  ApiBody,
} from '@nestjs/swagger';
import { CommentService } from '../services';
import { AddCommentDto, EditCommentDto, ToggleReactionDto } from '../dtos';
import { CommentSubjectType } from '../schemas';
import { CurrentUser, UserTypes, Public } from 'src/common/decorators';
import {
  PlatformModuleKey,
  UserType,
} from 'src/common/interfaces/user-role.enum';
import { RequiresModule } from 'src/common/decorators/requires-module.decorator';
import { EnforceModule } from '../../../../common/decorators/enforce-module.decorator';
import { getMergeFieldRegistry } from 'src/common/utils/contract-merge-registry';
import {
  ContractService,
  TenantContractTemplateService,
  TenantLetterheadService,
  ClientToolContractService,
} from '../services';
import {
  CreateContractDto,
  AddNegotiationRoundDto,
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
  SubmitContractCommentDto,
  SubmitContractSignatureDto,
  DeclineContractSigningDto,
  UpdateClauseChangeStatusDto,
  UpdateContractGovernanceDto,
  UpdateContractSetupDto,
  UpdateContractStructureDto,
  AddConditionPrecedentDto,
  SetConditionPrecedentSatisfiedDto,
} from '../dtos';
import {
  DecideApprovalDto,
  SubmitApprovalDto,
} from 'src/modules/approvals/dtos/approval.dto';
import { RequestUser } from 'src/modules/approvals/services/approval-workflow.service';
import {
  AllowWithoutDrafter,
  WorkflowDrafterGuard,
  WorkflowModule,
} from 'src/modules/approvals/guards/workflow-drafter.guard';

import { uploadsPath } from '../../../../common/upload/storage-paths';
@ApiTags('CRM — Tools — Contracts')
@ApiBearerAuth()
@UserTypes(UserType.TENANT, UserType.EMPLOYEE)
@EnforceModule(PlatformModuleKey.CRM)
@Controller('tools/comments')
export class CommentController {
  constructor(private readonly service: CommentService) {}

  @Get(':subjectType/:subjectId')
  @ApiOperation({
    summary:
      'Real threaded comments for a subject, reconstructed as a tree from flat storage',
  })
  getThread(
    @Param('subjectType') subjectType: CommentSubjectType,
    @Param('subjectId') subjectId: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.getThread(t || u, subjectType, subjectId);
  }

  @Post(':subjectType/:subjectId')
  @ApiOperation({ summary: 'Add a comment or, with parentId, a real reply' })
  addComment(
    @Param('subjectType') subjectType: CommentSubjectType,
    @Param('subjectId') subjectId: string,
    @Body() dto: AddCommentDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.addComment(t || u, subjectType, subjectId, dto);
  }

  @Patch(':commentId')
  @ApiOperation({ summary: 'Edit a comment' })
  editComment(
    @Param('commentId') commentId: string,
    @Body() dto: EditCommentDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.editComment(t || u, commentId, dto);
  }

  @Delete(':commentId')
  @ApiOperation({ summary: 'Soft-delete a comment — replies stay intact' })
  deleteComment(
    @Param('commentId') commentId: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.deleteComment(t || u, commentId);
  }

  @Post(':commentId/react')
  @ApiOperation({ summary: 'Toggle a real reaction on a comment' })
  toggleReaction(
    @Param('commentId') commentId: string,
    @Body() dto: ToggleReactionDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.toggleReaction(t || u, commentId, dto);
  }

  @Get('mention-directory')
  @ApiOperation({
    summary: 'Real employee directory for @mention autocomplete',
  })
  getMentionDirectory(
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.getMentionDirectory(t || u);
  }
}

@ApiTags('CRM — Tools — Contracts')
@ApiBearerAuth()
// Employees with CRM access can open contracts; they can only change one if
// the account owner made them a drafter (see approvals/workflows/crm_contracts).
@UserTypes(UserType.TENANT, UserType.EMPLOYEE)
@RequiresModule(PlatformModuleKey.CRM)
@UseGuards(WorkflowDrafterGuard)
@WorkflowModule('crm_contracts')
@Controller('tools/contracts')
export class ContractController {
  constructor(private readonly service: ContractService) {}

  @Get()
  @ApiOperation({ summary: 'All contracts' })
  getAll(@CurrentUser('sub') u: string, @CurrentUser('tenantId') t: string) {
    return this.service.getAll(t || u);
  }

  @Get('expiring')
  @ApiQuery({ name: 'withinDays', required: false })
  @ApiOperation({
    summary: 'Real, live-computed contracts expiring within a window',
  })
  getExpiring(
    @Query('withinDays') withinDays: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.getExpiring(
      t || u,
      withinDays ? Number(withinDays) : undefined,
    );
  }

  @Get('obligations-due')
  @ApiQuery({ name: 'withinDays', required: false })
  @ApiOperation({
    summary: 'Real, live-computed obligations due across all contracts',
  })
  getObligationsDue(
    @Query('withinDays') withinDays: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.getObligationsDue(
      t || u,
      withinDays ? Number(withinDays) : undefined,
    );
  }

  @Get('vendor/:vendorId')
  @ApiOperation({ summary: "One vendor's own contracts" })
  getVendorContracts(
    @Param('vendorId') vendorId: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.getVendorContracts(t || u, vendorId);
  }

  @Get(':id')
  @ApiOperation({ summary: 'One contract' })
  getById(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.getById(t || u, id);
  }

  @Post()
  @ApiOperation({ summary: 'Create a contract, starting at Draft' })
  create(
    @Body() dto: CreateContractDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.create(t || u, dto);
  }

  @Post(':id/advance')
  @ApiOperation({ summary: 'Advance to the next real stage in sequence' })
  advanceStage(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.advanceStage(t || u, id);
  }

  @Post(':id/initiate-renewal')
  @ApiOperation({ summary: 'Move a contract into Renewal' })
  initiateRenewal(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.initiateRenewal(t || u, id);
  }

  @Post(':id/toggle-auto-renew')
  @ApiOperation({ summary: 'Toggle auto-renewal' })
  toggleAutoRenew(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.toggleAutoRenew(t || u, id);
  }

  @Post(':id/rounds')
  @ApiOperation({
    summary: 'Add a negotiation round, optionally with clause-level changes',
  })
  addNegotiationRound(
    @Param('id') id: string,
    @Body() dto: AddNegotiationRoundDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.addNegotiationRound(t || u, id, dto);
  }

  @Patch(':id/rounds/:roundId/changes/:changeId')
  @ApiOperation({ summary: 'Accept, reject, or reset a single clause change' })
  updateClauseChangeStatus(
    @Param('id') id: string,
    @Param('roundId') roundId: string,
    @Param('changeId') changeId: string,
    @Body() dto: UpdateClauseChangeStatusDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.updateClauseChangeStatus(
      t || u,
      id,
      roundId,
      changeId,
      dto,
    );
  }

  // ── Variations: amendments, addenda, side letters, waivers, extensions ──

  @Get(':id/clauses')
  @ApiOperation({ summary: 'Clauses of the contract as it reads now' })
  getClauses(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.getClauses(t || u, id);
  }

  @Get(':id/variations/document')
  @ApiOperation({ summary: 'Contract text: current, original or redline' })
  @ApiQuery({
    name: 'mode',
    enum: ['current', 'original', 'redline'],
    required: false,
  })
  getVariationDocument(
    @Param('id') id: string,
    @Query('mode') mode: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    const m = mode === 'original' || mode === 'redline' ? mode : 'current';
    return this.service.getVariationDocument(t || u, id, m);
  }

  @Post(':id/variations')
  @ApiOperation({
    summary: 'Create a variation (draft, or straight to review)',
  })
  createVariation(
    @Param('id') id: string,
    @Body() dto: CreateVariationDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.createVariation(t || u, u, id, dto);
  }

  @Patch(':id/variations/:ref')
  @ApiOperation({ summary: 'Edit a draft variation' })
  updateVariation(
    @Param('id') id: string,
    @Param('ref') ref: string,
    @Body() dto: UpdateVariationDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.updateVariation(t || u, u, id, ref, dto);
  }

  @Post(':id/variations/:ref/advance')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Move a variation along: draft → review → approved → executed (or back to draft)',
  })
  advanceVariation(
    @Param('id') id: string,
    @Param('ref') ref: string,
    @Body() dto: AdvanceVariationDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.advanceVariation(t || u, u, id, ref, dto);
  }

  @Delete(':id/variations/:ref')
  @ApiOperation({ summary: 'Delete a draft variation' })
  deleteVariation(
    @Param('id') id: string,
    @Param('ref') ref: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.deleteVariation(t || u, id, ref);
  }

  @Post(':id/obligations')
  @ApiOperation({ summary: 'Add an obligation' })
  addObligation(
    @Param('id') id: string,
    @Body() dto: AddObligationDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.addObligation(t || u, id, dto);
  }

  @Post(':id/obligations/:obligationId/done')
  @ApiOperation({ summary: 'Mark an obligation done or not done' })
  setObligationDone(
    @Param('id') id: string,
    @Param('obligationId') obligationId: string,
    @Body() dto: SetObligationDoneDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.setObligationDone(t || u, id, obligationId, dto);
  }

  // ── Setup tab ─────────────────────────────────────────────
  @Patch(':id/setup')
  @ApiOperation({
    summary:
      'Edit the contract setup — parties, value, currency, dates and the other details',
  })
  updateSetup(
    @Param('id') id: string,
    @Body() dto: UpdateContractSetupDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
    @CurrentUser() user: RequestUser,
  ) {
    return this.service.updateSetup(t || u, id, dto, user);
  }

  @Patch(':id/structure')
  @ApiOperation({
    summary:
      'Switch the cover page and the contents page of the contract document on or off, or replace the cover',
  })
  updateStructure(
    @Param('id') id: string,
    @Body() dto: UpdateContractStructureDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
    @CurrentUser() user: RequestUser,
  ) {
    return this.service.updateStructure(t || u, id, dto, user);
  }

  // ── Delete ────────────────────────────────────────────────
  @Get(':id/delete-impact')
  @UserTypes(UserType.TENANT)
  @ApiOperation({ summary: 'What deleting this contract would remove' })
  deleteImpact(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.getDeleteImpact(t || u, id);
  }

  // Account owner only (the method-level restriction overrides the
  // controller's, so employees get a 403) — deleting is permanent.
  @Delete(':id')
  @UserTypes(UserType.TENANT)
  @ApiOperation({
    summary:
      'Delete a contract and everything about it (account owner only, permanent)',
  })
  deleteContract(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.deleteContract(t || u, id);
  }

  // ── Governance panel ──────────────────────────────────────
  @Patch(':id/governance')
  @ApiOperation({
    summary: 'Update the governance panel — real, tenant-entered fields',
  })
  updateGovernance(
    @Param('id') id: string,
    @Body() dto: UpdateContractGovernanceDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.updateGovernance(t || u, id, dto);
  }

  // ── Conditions precedent ──────────────────────────────────
  @Post(':id/conditions-precedent')
  @ApiOperation({ summary: 'Add a condition precedent' })
  addConditionPrecedent(
    @Param('id') id: string,
    @Body() dto: AddConditionPrecedentDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.addConditionPrecedent(t || u, id, dto);
  }

  @Patch(':id/conditions-precedent/:conditionId')
  @ApiOperation({ summary: 'Mark a condition precedent satisfied or not' })
  setConditionPrecedentSatisfied(
    @Param('id') id: string,
    @Param('conditionId') conditionId: string,
    @Body() dto: SetConditionPrecedentSatisfiedDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.setConditionPrecedentSatisfied(
      t || u,
      id,
      conditionId,
      dto,
    );
  }

  // ── Approval chain ─────────────────────────────────────────
  // Who drafts / reviews / approves is set up once by the account owner
  // (approvals/workflows/crm_contracts). A drafter submits; each step is
  // then decided in turn, the owner last.
  @Post(':id/approval/submit')
  @ApiOperation({
    summary:
      'Submit (or resubmit after a send-back) the contract for approval — drafters and the owner only',
  })
  submitForApproval(
    @Param('id') id: string,
    @Body() dto: SubmitApprovalDto,
    @CurrentUser() user: RequestUser,
  ) {
    return this.service.submitForApproval(user, id, dto);
  }

  @AllowWithoutDrafter()
  @Post(':id/approval/decide')
  @ApiOperation({
    summary:
      'Approve, or send back with a reason, the step now in review — only the people on that step (or the owner) can',
  })
  decideApproval(
    @Param('id') id: string,
    @Body() dto: DecideApprovalDto,
    @CurrentUser() user: RequestUser,
  ) {
    return this.service.decideApproval(user, id, dto);
  }

  // ── E-signature workflow ─────────────────────────────────

  @Post('generate-from-template')
  @ApiOperation({
    summary:
      'Generate a real contract from a template — authored or uploaded, platform or my own',
  })
  generateFromTemplate(
    @Body() dto: GenerateFromTemplateDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.generateFromTemplate(t || u, dto);
  }

  @Post(':id/send-for-signature')
  @ApiOperation({ summary: 'Send (or re-send) a contract for signature' })
  sendForSignature(
    @Param('id') id: string,
    @Body() dto: SendForSignatureDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.sendForSignature(t || u, id, dto);
  }

  @Post(':id/respond')
  @ApiOperation({
    summary: "Respond to the counterparty's comment/negotiation",
  })
  respond(
    @Param('id') id: string,
    @Body() dto: TenantRespondToCommentDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.respondToComment(t || u, id, u, dto);
  }

  @Patch(':id/body')
  @ApiOperation({
    summary:
      'Edit the rendered body of a contract that has not yet been signed (Not Sent or Sent)',
  })
  editBody(
    @Param('id') id: string,
    @Body() dto: EditRenderedBodyDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
    @CurrentUser() user: RequestUser,
  ) {
    return this.service.editRenderedBody(t || u, id, dto, user);
  }

  @Post(':id/resync-merge-fields')
  @ApiOperation({
    summary:
      "Re-run merge-field substitution against this contract's own saved details — fixes a contract whose rendered body still shows a literal {{token}} for a field that was added to the merge-field list after this contract was generated. Not Sent or Sent only.",
  })
  resyncMergeFields(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
    @CurrentUser() user: RequestUser,
  ) {
    return this.service.resyncMergeFields(t || u, id, user);
  }

  // The account owner is the authorised signatory.
  @UserTypes(UserType.TENANT)
  @Post(':id/countersign')
  @ApiOperation({
    summary:
      'Countersign as the tenant — only after the counterparty has signed',
  })
  countersign(
    @Param('id') id: string,
    @Body() dto: CountersignToolContractDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
    @Req() req: Request,
  ) {
    const ipAddress =
      (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
      req.ip ||
      null;
    const userAgent = req.headers['user-agent'] || null;
    return this.service.countersign(t || u, id, u, dto, ipAddress, userAgent);
  }

  @Post(':id/send-signed-copy')
  @ApiOperation({
    summary: 'Email the fully executed copy to the counterparty',
  })
  sendSignedCopy(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.sendSignedCopy(t || u, id);
  }

  @Get(':id/pdf')
  @ApiOperation({ summary: 'Download the fully executed contract as PDF' })
  async downloadPdf(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
    @Res() res: Response,
  ) {
    const buffer = await this.service.getSignedContractPdf(t || u, id);
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="contract-${id}.pdf"`,
      'Content-Length': buffer.length,
    });
    res.send(buffer);
  }

  @Get(':id/export-pdf')
  @ApiOperation({
    summary:
      'Export the contract as a PDF at any stage — the executed copy once both sides have signed, otherwise the document as it stands',
  })
  async exportPdf(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
    @Res() res: Response,
  ) {
    const { buffer, filename } = await this.service.exportPdf(t || u, id);
    const ascii = filename.replace(/[^\x20-\x7e]/g, '').replace(/"/g, '');
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      'Content-Length': buffer.length,
    });
    res.send(buffer);
  }

  @Get(':id/signing-certificate')
  @ApiOperation({
    summary:
      'Download the signing certificate — available once both parties have signed',
  })
  async downloadSigningCertificate(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
    @Res() res: Response,
  ) {
    const buffer = await this.service.getSigningCertificate(t || u, id);
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="signing-certificate-${id}.pdf"`,
      'Content-Length': buffer.length,
    });
    res.send(buffer);
  }

  @Get(':id/preview-pdf')
  @ApiOperation({
    summary:
      'Preview the contract as a real document — works at any status, real letterhead, real current content',
  })
  async previewPdf(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
    @Res() res: Response,
  ) {
    const buffer = await this.service.getPreviewPdf(t || u, id);
    res.set({
      'Content-Type': 'application/pdf',
      // Inline, not attachment — opens in a new tab as a genuine
      // preview rather than forcing a download.
      'Content-Disposition': `inline; filename="contract-preview-${id}.pdf"`,
      'Content-Length': buffer.length,
    });
    res.send(buffer);
  }
}

// ── Same real disk-storage convention already used for platform
// templates and engagement letters — /uploads/{feature}/ with a
// UUID filename, served back via main.ts's existing /uploads
// static prefix. ───────────────────────────────────────────────
const letterheadStorage = diskStorage({
  destination: (_req, _file, cb) => {
    const uploadPath = uploadsPath('letterheads');
    if (!existsSync(uploadPath)) {
      mkdirSync(uploadPath, { recursive: true });
    }
    cb(null, uploadPath);
  },
  filename: (_req, file, cb) => {
    const ext = extname(file.originalname);
    cb(null, `${uuidv4()}${ext}`);
  },
});

const templateFileFilter = (_req: any, file: Express.Multer.File, cb: any) => {
  const allowed = [
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ];
  if (allowed.includes(file.mimetype)) {
    cb(null, true);
  } else {
    cb(
      new BadRequestException(
        'Only Word documents (.doc, .docx) are accepted.',
      ),
      false,
    );
  }
};
const imageFileFilter = (_req: any, file: Express.Multer.File, cb: any) => {
  if (file.mimetype.startsWith('image/')) {
    cb(null, true);
  } else {
    cb(new BadRequestException('Only image files are accepted.'), false);
  }
};

@ApiTags('CRM — Tools — Contracts')
@ApiBearerAuth()
@UserTypes(UserType.TENANT, UserType.EMPLOYEE)
@EnforceModule(PlatformModuleKey.CRM)
@Controller('tools/contract-templates')
export class TenantContractTemplateController {
  constructor(private readonly service: TenantContractTemplateService) {}

  @Get()
  @ApiOperation({
    summary:
      'My own templates from before template creation was retired — read-only, kept for continuity with contracts already generated from one. No new ones can be created.',
  })
  getAll(@CurrentUser('sub') u: string, @CurrentUser('tenantId') t: string) {
    return this.service.getAll(t || u);
  }

  @Get('available')
  @ApiOperation({
    summary:
      "The real picker — every published platform template plus the tenant's own, optionally narrowed to a real moduleKey (e.g. 'kyc_aml' for client onboarding)",
  })
  getAvailable(
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
    @Query('moduleKey') moduleKey?: string,
    @Query('areaKey') areaKey?: string,
  ) {
    return this.service.getAvailableTemplates(t || u, moduleKey, areaKey);
  }

  // Before ':id' so "merge-fields" is not read as a template id.
  @Get('merge-fields')
  @ApiOperation({
    summary:
      "The merge-field registry — labels, groups and input kinds for every {{token}}, so the contract editor's Merge Fields panel names deal and engagement fields the same way the template editor does",
  })
  getMergeFields() {
    // Clause-level fields from the product owner's list (thousands of them)
    // have no system value and are labelled the same way from their name by
    // the tenant app, so they are left out to keep this response small.
    return getMergeFieldRegistry().filter((f) => f.source !== 'clause');
  }

  @Get('folders')
  @ApiOperation({
    summary:
      'Real folder structure for the template picker — same folders the super admin manages',
  })
  getFolders() {
    return this.service.getAvailableFolders();
  }

  @Get(':id')
  @ApiOperation({ summary: 'One of my own (legacy) templates' })
  getOne(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.getById(t || u, id);
  }
}

@ApiTags('CRM — Tools — Contracts')
@ApiBearerAuth()
@UserTypes(UserType.TENANT, UserType.EMPLOYEE)
@EnforceModule(PlatformModuleKey.CRM)
@Controller('tools/letterhead')
export class TenantLetterheadController {
  constructor(private readonly service: TenantLetterheadService) {}

  @Get()
  @ApiOperation({ summary: 'My real uploaded letterhead, if any' })
  getMine(@CurrentUser('sub') u: string, @CurrentUser('tenantId') t: string) {
    return this.service.getMine(t || u);
  }

  @Post('upload')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: letterheadStorage,
      fileFilter: imageFileFilter,
      limits: { fileSize: 5 * 1024 * 1024 },
    }),
  )
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file'],
      properties: { file: { type: 'string', format: 'binary' } },
    },
  })
  @ApiOperation({ summary: 'Upload (or replace) my letterhead' })
  upload(
    @UploadedFile() file: Express.Multer.File,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.upload(t || u, file);
  }

  @Delete()
  @ApiOperation({ summary: 'Remove my letterhead' })
  delete(@CurrentUser('sub') u: string, @CurrentUser('tenantId') t: string) {
    return this.service.delete(t || u);
  }
}

// ═══════════════════════════════════════════════════════════════
// PUBLIC, TOKEN-GATED — same reasoning HR's own ContractSigningController
// uses: not decorated with @UserTypes or any auth guard, since the
// counterparty is frequently not a registered platform user at all.
// Route path deliberately distinct from HR's own 'contracts/sign'.
// ═══════════════════════════════════════════════════════════════

@ApiTags('CRM — Tools — Contracts — Public Signing (no auth)')
@Public()
@Controller('tools/contracts/sign')
export class ToolContractSigningController {
  constructor(private readonly service: ContractService) {}

  @Get(':token')
  @ApiOperation({
    summary:
      'View a contract via its signing token; also records a "viewed" interaction',
  })
  async getByToken(@Param('token') token: string) {
    const contract = await this.service.getContractByToken(token);
    this.service.recordView(token).catch((err) => {
      console.error(`Failed to record view for token ${token}:`, err);
    });
    // which side of the contract this link is for (a contract the firm only
    // drafted has a separate link for each party)
    const signerParty = await this.service.getTokenParty(token);
    const plain =
      typeof (contract as any).toObject === 'function'
        ? (contract as any).toObject()
        : contract;
    return { ...plain, signerParty };
  }

  @Post(':token/comment')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Submit a comment or requested change before signing',
  })
  submitComment(
    @Param('token') token: string,
    @Body() dto: SubmitContractCommentDto,
  ) {
    return this.service.submitComment(token, dto.message);
  }

  @Post(':token/sign')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Sign the contract — consumes the token' })
  sign(
    @Param('token') token: string,
    @Body() dto: SubmitContractSignatureDto,
    @Req() req: Request,
  ) {
    const ipAddress =
      (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
      req.ip ||
      null;
    const userAgent = req.headers['user-agent'] || null;
    return this.service.sign(token, dto, ipAddress, userAgent);
  }

  @Post(':token/decline')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Decline the contract' })
  decline(
    @Param('token') token: string,
    @Body() dto: DeclineContractSigningDto,
  ) {
    return this.service.decline(token, dto.reason);
  }
}

// ═══════════════════════════════════════════════════════════════
// CLIENT-FACING — a registered client's own authenticated view of
// contracts sent to them. Same crm/client-* convention as
// ClientInvoiceController/ClientNewsletterController: no token
// involved, identity comes from the logged-in session. This is the
// counterpart to ToolContractSigningController above — that one is
// for external parties with no platform account at all.
// ═══════════════════════════════════════════════════════════════

@ApiTags('CRM — Client Contracts')
@ApiBearerAuth()
@UserTypes(UserType.CLIENT)
@Controller('crm/client-contracts')
export class ClientToolContractController {
  constructor(private readonly service: ClientToolContractService) {}

  @Get()
  @ApiOperation({ summary: 'My own real, sent contracts' })
  getMyContracts(
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.getMyContracts(t || u, u);
  }

  @Get(':id')
  @ApiOperation({
    summary:
      'One of my own contracts — marks it viewed, a real interaction on the audit trail',
  })
  getMyContract(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.getMyContract(t || u, u, id);
  }

  @Post(':id/comment')
  @ApiOperation({
    summary: 'Submit a comment or requested change before signing',
  })
  submitComment(
    @Param('id') id: string,
    @Body() dto: SubmitContractCommentDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.submitComment(t || u, u, id, dto.message);
  }

  @Post(':id/sign')
  @ApiOperation({ summary: 'Sign the contract' })
  sign(
    @Param('id') id: string,
    @Body() dto: SubmitContractSignatureDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
    @Req() req: Request,
  ) {
    const ipAddress =
      (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
      req.ip ||
      null;
    const userAgent = req.headers['user-agent'] || null;
    return this.service.sign(t || u, u, id, dto, ipAddress, userAgent);
  }

  @Post(':id/decline')
  @ApiOperation({ summary: 'Decline the contract' })
  decline(
    @Param('id') id: string,
    @Body() dto: DeclineContractSigningDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.decline(t || u, u, id, dto.reason);
  }
}
