import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  UseInterceptors,
  UploadedFile,
  BadRequestException,
  Res,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiConsumes } from '@nestjs/swagger';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Request, Response } from 'express';
import { diskStorage } from 'multer';
import { extname, join } from 'path';
import { existsSync, mkdirSync } from 'fs';
import { v4 as uuidv4 } from 'uuid';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { DealService, DealSigningService, signKind } from '../services';
import {
  CreateDealDto,
  SetStageDto,
  SetStatusDto,
  UpdateTermSheetDto,
  AddDDItemDto,
  UpdateDDItemDto,
  RenameContractDto,
  UpdateContractSectionBodyDto,
  AddContractCommentDto,
  AddCommentReplyDto,
  SendContractReviewDto,
  RemindContractReviewDto,
  SetContractVariableDto,
  AddCPDto,
  UpdateCPDto,
  AddSigningChecklistDto,
  SendForSigningDto,
  RemindSignatoryDto,
  SendExecutedCopiesDto,
  PublicSignDto,
  UpdateSigningDetailsDto,
  AddPostCompletionDto,
  CreateFolderDto,
  AddPartyDto,
  UpdatePartyDto,
  SubmitReviewDto,
  AddRedlineDto,
  UpdateCommercialTermsDto,
} from '../dtos';
import {
  AllowWithoutDrafter,
  WorkflowDrafterGuard,
  WorkflowModule,
} from 'src/modules/approvals/guards/workflow-drafter.guard';
import { RequestUser } from 'src/modules/approvals/services/approval-workflow.service';
import {
  DecideApprovalDto,
  SubmitApprovalDto,
} from 'src/modules/approvals/dtos/approval.dto';
import { CurrentUser, Public, UserTypes } from 'src/common/decorators';
import { RequiresModule } from 'src/common/decorators/requires-module.decorator';
import {
  UserType,
  PlatformModuleKey,
} from 'src/common/interfaces/user-role.enum';
import { User, UserDocument } from 'src/modules/auth/schemas/user.schema';
import { resolveBusinessName } from 'src/common/utils/resolve-business-name.util';
import { MAX_UPLOAD_BYTES } from 'src/common/upload/upload-limits';

import { uploadsPath } from '../../../../common/upload/storage-paths';
const dataRoomStorage = diskStorage({
  destination: (_req, _file, cb) => {
    const p = uploadsPath('deals', 'data-room');
    if (!existsSync(p)) mkdirSync(p, { recursive: true });
    cb(null, p);
  },
  filename: (_req, file, cb) =>
    cb(null, `${uuidv4()}${extname(file.originalname)}`),
});

@ApiTags('Deals & Transactions')
@ApiBearerAuth()
// Employees with GRC access are let in only if the account owner has put
// them in the deals approval chain; only drafters can change things.
@UserTypes(UserType.TENANT, UserType.EMPLOYEE)
@RequiresModule(PlatformModuleKey.GRC, PlatformModuleKey.DEALS)
@UseGuards(WorkflowDrafterGuard)
@WorkflowModule('grc_deals')
@Controller('deals')
export class DealController {
  constructor(
    private readonly service: DealService,
    private readonly signing: DealSigningService,
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
  ) {}

  private async actorName(userId: string): Promise<string> {
    const me = await this.userModel
      .findById(userId)
      .select('firstName lastName')
      .lean();
    return (
      `${me?.firstName ?? ''} ${me?.lastName ?? ''}`.trim() || 'A team member'
    );
  }

  // ── Core ─────────────────────────────────────────────────────
  @Post()
  create(
    @Body() dto: CreateDealDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.create(t || u, dto);
  }

  @Get()
  getAll(@CurrentUser('sub') u: string, @CurrentUser('tenantId') t: string) {
    return this.service.getAll(t || u);
  }

  @Get(':id')
  getOne(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.getById(t || u, id);
  }

  @Patch(':id/stage')
  setStage(
    @Param('id') id: string,
    @Body() dto: SetStageDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.setStage(t || u, id, dto);
  }

  @Patch(':id/status')
  setStatus(
    @Param('id') id: string,
    @Body() dto: SetStatusDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.setStatus(t || u, id, dto);
  }

  // ── Parties ──────────────────────────────────────────────────
  @Post(':id/parties')
  addParty(
    @Param('id') id: string,
    @Body() dto: AddPartyDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.addParty(t || u, id, dto);
  }

  @Patch(':id/parties/:index')
  updateParty(
    @Param('id') id: string,
    @Param('index') index: string,
    @Body() dto: UpdatePartyDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.updateParty(t || u, id, Number(index), dto);
  }

  @Delete(':id/parties/:index')
  removeParty(
    @Param('id') id: string,
    @Param('index') index: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.removeParty(t || u, id, Number(index));
  }

  // ── Term Sheet ───────────────────────────────────────────────
  @Patch(':id/term-sheet')
  updateTermSheet(
    @Param('id') id: string,
    @Body() dto: UpdateTermSheetDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.updateTermSheet(t || u, id, dto);
  }

  @Post(':id/review/offer/send')
  async sendOfferForReview(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    const tenantId = t || u;
    const businessName = await resolveBusinessName(this.userModel, tenantId);
    return this.service.sendOfferForReview(tenantId, id, businessName);
  }

  @Public()
  @Get('review/offer/:token')
  getOfferReviewSnapshot(@Param('token') token: string) {
    return this.service.getOfferReviewSnapshot(token);
  }

  @Public()
  @Post('review/offer/:token')
  submitOfferReview(
    @Param('token') token: string,
    @Body() dto: SubmitReviewDto,
  ) {
    return this.service.submitOfferReview(token, dto);
  }

  // ── Data Room ────────────────────────────────────────────────
  @Post(':id/data-room/files')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: dataRoomStorage,
      limits: { fileSize: MAX_UPLOAD_BYTES },
    }),
  )
  @ApiConsumes('multipart/form-data')
  async addDataRoomFile(
    @Param('id') id: string,
    @UploadedFile() file: Express.Multer.File,
    @Body('folder') folder: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    if (!file) throw new BadRequestException('File is required.');
    const me = await this.userModel
      .findById(u)
      .select('firstName lastName')
      .lean();
    const uploadedBy =
      `${me?.firstName ?? ''} ${me?.lastName ?? ''}`.trim() || 'You';
    return this.service.addDataRoomFile(
      t || u,
      id,
      file,
      folder || '01 Corporate',
      uploadedBy,
    );
  }

  @Post(':id/data-room/folders')
  addFolder(
    @Param('id') id: string,
    @Body() dto: CreateFolderDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.addFolder(t || u, id, dto);
  }

  @Delete(':id/data-room/folders/:index')
  removeFolder(
    @Param('id') id: string,
    @Param('index') index: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.removeFolder(t || u, id, Number(index));
  }

  @Delete(':id/data-room/files/:index')
  removeDataRoomFile(
    @Param('id') id: string,
    @Param('index') index: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.removeDataRoomFile(t || u, id, Number(index));
  }

  @Post(':id/data-room/send/:partyIndex')
  async sendDataRoomEmail(
    @Param('id') id: string,
    @Param('partyIndex') partyIndex: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    const tenantId = t || u;
    const businessName = await resolveBusinessName(this.userModel, tenantId);
    return this.service.sendDataRoomEmail(
      tenantId,
      id,
      Number(partyIndex),
      businessName,
    );
  }

  // ── Due Diligence ────────────────────────────────────────────
  @Post(':id/dd')
  addDDItem(
    @Param('id') id: string,
    @Body() dto: AddDDItemDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.addDDItem(t || u, id, dto);
  }

  @Patch(':id/dd/:index')
  updateDDItem(
    @Param('id') id: string,
    @Param('index') index: string,
    @Body() dto: UpdateDDItemDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.updateDDItem(t || u, id, Number(index), dto);
  }

  // ── Contracts ────────────────────────────────────────────────
  @Patch(':id/contracts/:contractId')
  renameContract(
    @Param('id') id: string,
    @Param('contractId') contractId: string,
    @Body() dto: RenameContractDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.renameContract(t || u, id, contractId, dto);
  }

  @Delete(':id/contracts/:contractId')
  deleteContract(
    @Param('id') id: string,
    @Param('contractId') contractId: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.deleteContract(t || u, id, contractId);
  }

  @Delete(':id/contracts/:contractId/sections/:index')
  removeContractSection(
    @Param('id') id: string,
    @Param('contractId') contractId: string,
    @Param('index') index: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
    @CurrentUser() user: RequestUser,
  ) {
    return this.service.removeContractSection(
      t || u,
      id,
      contractId,
      Number(index),
      user,
    );
  }

  @Patch(':id/contracts/:contractId/sections/:index')
  updateContractSectionBody(
    @Param('id') id: string,
    @Param('contractId') contractId: string,
    @Param('index') index: string,
    @Body() dto: UpdateContractSectionBodyDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
    @CurrentUser() user: RequestUser,
  ) {
    return this.service.updateContractSectionBody(
      t || u,
      id,
      contractId,
      Number(index),
      dto,
      user,
    );
  }

  @Post(':id/contracts/:contractId/sections/:index/comments')
  addContractComment(
    @Param('id') id: string,
    @Param('contractId') contractId: string,
    @Param('index') index: string,
    @Body() dto: AddContractCommentDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.addContractComment(
      t || u,
      id,
      contractId,
      Number(index),
      dto,
    );
  }

  @Post(':id/contracts/:contractId/sections/:index/comments/:cIndex/replies')
  replyToContractComment(
    @Param('id') id: string,
    @Param('contractId') contractId: string,
    @Param('index') index: string,
    @Param('cIndex') cIndex: string,
    @Body() dto: AddCommentReplyDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.replyToContractComment(
      t || u,
      id,
      contractId,
      Number(index),
      Number(cIndex),
      dto,
    );
  }

  @Patch(':id/contracts/:contractId/sections/:index/comments/:cIndex/toggle')
  async toggleContractComment(
    @Param('id') id: string,
    @Param('contractId') contractId: string,
    @Param('index') index: string,
    @Param('cIndex') cIndex: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.toggleContractComment(
      t || u,
      id,
      contractId,
      Number(index),
      Number(cIndex),
      await this.actorName(u),
    );
  }

  @Post(':id/contracts/:contractId/sections/:index/redlines')
  async addRedline(
    @Param('id') id: string,
    @Param('contractId') contractId: string,
    @Param('index') index: string,
    @Body() dto: AddRedlineDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    const tenantId = t || u;
    const me = await this.userModel
      .findById(u)
      .select('firstName lastName email')
      .lean();
    const authorName =
      `${me?.firstName ?? ''} ${me?.lastName ?? ''}`.trim() || 'You';
    const authorEmail = (me as any)?.email ?? '';
    return this.service.addRedline(
      tenantId,
      id,
      contractId,
      Number(index),
      dto,
      authorName,
      authorEmail,
    );
  }

  @Get(':id/contracts/:contractId/pdf/redlined')
  async downloadRedlinedContractPdf(
    @Param('id') id: string,
    @Param('contractId') contractId: string,
    @Res() res: Response,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    const tenantId = t || u;
    const businessName = await resolveBusinessName(this.userModel, tenantId);
    const buffer = await this.service.getRedlinedContractPdf(
      tenantId,
      id,
      contractId,
      businessName,
    );
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': 'attachment; filename="Contract - Redlined.pdf"',
    });
    res.send(buffer);
  }

  @Patch(':id/contracts/:contractId/variables')
  setContractVariable(
    @Param('id') id: string,
    @Param('contractId') contractId: string,
    @Body() dto: SetContractVariableDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
    @CurrentUser() user: RequestUser,
  ) {
    return this.service.setContractVariable(t || u, id, contractId, dto, user);
  }

  // ── Approval chain ───────────────────────────────────────────
  // Who drafts / reviews / approves is set up once by the account owner
  // (approvals/workflows/grc_deals). A drafter submits; each step is then
  // decided in turn, the owner last.
  @Post(':id/contracts/:contractId/approval/submit')
  submitContractForApproval(
    @Param('id') id: string,
    @Param('contractId') contractId: string,
    @Body() dto: SubmitApprovalDto,
    @CurrentUser() user: RequestUser,
  ) {
    return this.service.submitContractForApproval(user, id, contractId, dto);
  }

  @AllowWithoutDrafter()
  @Post(':id/contracts/:contractId/approval/decide')
  decideContractApproval(
    @Param('id') id: string,
    @Param('contractId') contractId: string,
    @Body() dto: DecideApprovalDto,
    @CurrentUser() user: RequestUser,
  ) {
    return this.service.decideContractApproval(user, id, contractId, dto);
  }

  @Get(':id/contracts/:contractId/pdf')
  async downloadContractPdf(
    @Param('id') id: string,
    @Param('contractId') contractId: string,
    @Res() res: Response,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    const tenantId = t || u;
    const businessName = await resolveBusinessName(this.userModel, tenantId);
    const buffer = await this.service.getContractPdf(
      tenantId,
      id,
      contractId,
      businessName,
    );
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': 'attachment; filename="Contract.pdf"',
    });
    res.send(buffer);
  }

  @Post(':id/contracts/:contractId/review/send')
  async sendContractForReview(
    @Param('id') id: string,
    @Param('contractId') contractId: string,
    @Body() dto: SendContractReviewDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    const tenantId = t || u;
    const businessName = await resolveBusinessName(this.userModel, tenantId);
    return this.service.sendContractForReview(
      tenantId,
      id,
      contractId,
      businessName,
      dto,
      await this.actorName(u),
    );
  }

  // Nudge the reviewers who have not answered yet.
  @Post(':id/contracts/:contractId/review/remind')
  async remindContractReviewers(
    @Param('id') id: string,
    @Param('contractId') contractId: string,
    @Body() dto: RemindContractReviewDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    const tenantId = t || u;
    return this.service.remindContractReviewers(
      tenantId,
      id,
      contractId,
      await resolveBusinessName(this.userModel, tenantId),
      dto,
      await this.actorName(u),
    );
  }

  @Public()
  @Get('review/contract/:token')
  getContractReviewSnapshot(@Param('token') token: string) {
    return this.service.getContractReviewSnapshot(token);
  }

  @Public()
  @Post('review/contract/:token')
  submitContractReview(
    @Param('token') token: string,
    @Body() dto: SubmitReviewDto,
  ) {
    return this.service.submitContractReview(token, dto);
  }

  @Public()
  @Post('review/contract/:token/sections/:index/redlines')
  addExternalRedline(
    @Param('token') token: string,
    @Param('index') index: string,
    @Body() dto: AddRedlineDto,
  ) {
    return this.service.addExternalRedline(token, Number(index), dto);
  }

  // ── CPs ──────────────────────────────────────────────────────
  @Post(':id/cps')
  addCP(
    @Param('id') id: string,
    @Body() dto: AddCPDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.addCP(t || u, id, dto);
  }

  @Patch(':id/cps/:index')
  updateCP(
    @Param('id') id: string,
    @Param('index') index: string,
    @Body() dto: UpdateCPDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.updateCP(t || u, id, Number(index), dto);
  }

  // ── Signing ──────────────────────────────────────────────────
  @Post(':id/signing/checklist')
  addSigningChecklistItem(
    @Param('id') id: string,
    @Body() dto: AddSigningChecklistDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.addSigningChecklistItem(t || u, id, dto);
  }

  @Patch(':id/signing/checklist/:index/toggle')
  toggleSigningChecklistItem(
    @Param('id') id: string,
    @Param('index') index: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.toggleSigningChecklistItem(t || u, id, Number(index));
  }

  // Send the chosen contract — or, with ?kind=term_sheet, term sheet — to
  // the authorised signatory of each side.
  @Post(':id/signing/send')
  async sendForSigning(
    @Param('id') id: string,
    @Query('kind') kind: string | undefined,
    @Body() dto: SendForSigningDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    const tenantId = t || u;
    return this.signing.send(
      tenantId,
      id,
      dto,
      await this.actorName(u),
      await resolveBusinessName(this.userModel, tenantId),
      signKind(kind),
    );
  }

  @Post(':id/signing/remind')
  async remindSignatories(
    @Param('id') id: string,
    @Query('kind') kind: string | undefined,
    @Body() dto: RemindSignatoryDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    const tenantId = t || u;
    return this.signing.remind(
      tenantId,
      id,
      dto,
      await resolveBusinessName(this.userModel, tenantId),
      signKind(kind),
    );
  }

  @Post(':id/signing/reset')
  resetSigning(
    @Param('id') id: string,
    @Query('kind') kind: string | undefined,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.signing.reset(t || u, id, signKind(kind));
  }

  @Get(':id/signing/signed.pdf')
  async downloadSignedPdf(
    @Param('id') id: string,
    @Query('kind') kind: string | undefined,
    @Res() res: Response,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    const tenantId = t || u;
    const buffer = await this.signing.getSignedPdf(
      tenantId,
      id,
      await resolveBusinessName(this.userModel, tenantId),
      signKind(kind),
    );
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': 'attachment; filename="Signed document.pdf"',
    });
    res.send(buffer);
  }

  @Get(':id/signing/certificate.pdf')
  async downloadSigningCertificate(
    @Param('id') id: string,
    @Query('kind') kind: string | undefined,
    @Res() res: Response,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    const tenantId = t || u;
    const buffer = await this.signing.getCertificate(
      tenantId,
      id,
      await resolveBusinessName(this.userModel, tenantId),
      signKind(kind),
    );
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': 'attachment; filename="Signing certificate.pdf"',
    });
    res.send(buffer);
  }

  @Post(':id/signing/executed-copies')
  async sendExecutedCopies(
    @Param('id') id: string,
    @Query('kind') kind: string | undefined,
    @Body() dto: SendExecutedCopiesDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    const tenantId = t || u;
    return this.signing.sendExecutedCopies(
      tenantId,
      id,
      dto,
      await resolveBusinessName(this.userModel, tenantId),
      signKind(kind),
    );
  }

  // Everyone has signed: file the executed copy and move to CPs Tracking.
  @Post(':id/signing/advance')
  async advanceFromSigning(
    @Param('id') id: string,
    @Query('kind') kind: string | undefined,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.signing.advance(
      t || u,
      id,
      await this.actorName(u),
      signKind(kind),
    );
  }

  // ── Signing by link (the signatory, no login) ────────────────
  @Public()
  @Get('sign/:token')
  getSigningPage(@Param('token') token: string, @Req() req: Request) {
    return this.signing.getPublic(token, this.clientIp(req));
  }

  @Public()
  @Post('sign/:token')
  submitSignature(
    @Param('token') token: string,
    @Body() dto: PublicSignDto,
    @Req() req: Request,
  ) {
    return this.signing.submitPublic(
      token,
      dto,
      this.clientIp(req),
      (req.headers['user-agent'] as string) || null,
    );
  }

  private clientIp(req: Request): string | null {
    return (
      (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
      req.ip ||
      null
    );
  }

  @Patch(':id/signing/details')
  updateSigningDetails(
    @Param('id') id: string,
    @Body() dto: UpdateSigningDetailsDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.updateSigningDetails(t || u, id, dto);
  }

  // ── Post-Completion ──────────────────────────────────────────
  @Post(':id/post-completion')
  addPostCompletion(
    @Param('id') id: string,
    @Body() dto: AddPostCompletionDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.addPostCompletion(t || u, id, dto);
  }

  @Patch(':id/post-completion/:index/toggle')
  togglePostCompletion(
    @Param('id') id: string,
    @Param('index') index: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.togglePostCompletion(t || u, id, Number(index));
  }

  @Patch(':id/commercial-terms')
  updateCommercialTerms(
    @Param('id') id: string,
    @Body() dto: UpdateCommercialTermsDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.updateCommercialTerms(t || u, id, dto);
  }
}
