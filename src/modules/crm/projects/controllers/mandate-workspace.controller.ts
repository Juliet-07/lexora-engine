import {
  Controller,
  Get,
  Post,
  Delete,
  Body,
  Param,
  Query,
  UseInterceptors,
  UploadedFile,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { diskStorage } from 'multer';
import { extname, join } from 'path';
import { existsSync, mkdirSync } from 'fs';
import { v4 as uuidv4 } from 'uuid';
import {
  ApiTags,
  ApiBearerAuth,
  ApiOperation,
  ApiConsumes,
  ApiQuery,
} from '@nestjs/swagger';
import { MandateWorkspaceService } from '../services';
import {
  CreateMessageDto,
  CreateEmployeeMessageDto,
  CreateGroupMessageDto,
  CreateNoteDto,
  CreateFolderDto,
  FileClientDocumentDto,
} from '../dtos';
import { EmployeeMessageDirection, MessageDirection } from '../schemas';
import { CurrentUser, UserTypes } from 'src/common/decorators';
import {
  PlatformModuleKey,
  UserType,
} from 'src/common/interfaces/user-role.enum';
import { EnforceModule } from '../../../../common/decorators/enforce-module.decorator';

import { uploadsPath } from '../../../../common/upload/storage-paths';
const documentStorage = diskStorage({
  destination: (_req, _file, cb) => {
    const p = uploadsPath('crm', 'mandates');
    if (!existsSync(p)) mkdirSync(p, { recursive: true });
    cb(null, p);
  },
  filename: (_req, file, cb) =>
    cb(null, `${uuidv4()}${extname(file.originalname)}`),
});

@ApiTags('CRM — Projects — Mandate workspace (Tenant)')
@ApiBearerAuth()
@UserTypes(UserType.TENANT, UserType.EMPLOYEE)
@EnforceModule(PlatformModuleKey.CRM)
@Controller('crm/mandates/:mandateId')
export class MandateWorkspaceController {
  constructor(private readonly service: MandateWorkspaceService) {}

  @Get('overview')
  @ApiOperation({
    summary:
      'Everything on this mandate at a glance: all tasks and all communication threads',
  })
  overview(
    @Param('mandateId') mandateId: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.getOverview(t || u, mandateId);
  }

  // ── Messages ─────────────────────────────────────────────────

  @Get('messages')
  @ApiOperation({ summary: 'Client communications thread for this mandate' })
  getMessages(
    @Param('mandateId') mandateId: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.getMessages(t || u, mandateId);
  }

  @Post('messages')
  @ApiOperation({ summary: 'Send a message to the client' })
  addMessage(
    @Param('mandateId') mandateId: string,
    @Body() dto: CreateMessageDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.addMessage(
      t || u,
      mandateId,
      MessageDirection.TENANT,
      dto,
    );
  }

  // ── Messages (tenant ↔ a specific employee) ─────────────────────

  @Get('group-messages')
  @ApiQuery({
    name: 'recipients',
    description: 'Comma-separated employee ids that make up the group',
  })
  @ApiOperation({
    summary: 'The shared thread with exactly this group of team members',
  })
  getGroupMessages(
    @Param('mandateId') mandateId: string,
    @Query('recipients') recipients: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    const ids = (recipients ?? '').split(',').filter(Boolean);
    return this.service.getGroupMessages(t || u, mandateId, ids);
  }

  @Post('group-messages')
  @ApiOperation({
    summary:
      'Message several team members (or all of them) at once — everyone sees it and can reply',
  })
  addGroupMessage(
    @Param('mandateId') mandateId: string,
    @Body() dto: CreateGroupMessageDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.addGroupMessage(t || u, mandateId, dto);
  }

  @Get('employee-messages/unread-summary')
  @ApiOperation({
    summary: 'Unread count per employee thread on this mandate',
  })
  getEmployeeThreadUnreadSummary(
    @Param('mandateId') mandateId: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.getEmployeeThreadUnreadSummary(t || u, mandateId);
  }

  @Get('employee-messages/:employeeUserId')
  @ApiOperation({ summary: 'Message thread with one employee on this mandate' })
  getEmployeeMessages(
    @Param('mandateId') mandateId: string,
    @Param('employeeUserId') employeeUserId: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.getEmployeeMessages(t || u, mandateId, employeeUserId);
  }

  @Post('employee-messages/:employeeUserId')
  @ApiOperation({ summary: 'Send a message to that employee' })
  addEmployeeMessage(
    @Param('mandateId') mandateId: string,
    @Param('employeeUserId') employeeUserId: string,
    @Body() dto: CreateEmployeeMessageDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.addEmployeeMessage(
      t || u,
      mandateId,
      employeeUserId,
      EmployeeMessageDirection.TENANT,
      dto,
    );
  }

  @Post('employee-messages/:employeeUserId/read')
  @ApiOperation({ summary: "Mark this employee's thread read (tenant side)" })
  markEmployeeThreadReadByTenant(
    @Param('mandateId') mandateId: string,
    @Param('employeeUserId') employeeUserId: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.markEmployeeThreadReadByTenant(
      t || u,
      mandateId,
      employeeUserId,
    );
  }

  // ── Notes ────────────────────────────────────────────────────

  @Get('notes')
  @ApiOperation({ summary: 'Internal notes for this mandate' })
  getNotes(
    @Param('mandateId') mandateId: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.getNotes(t || u, mandateId);
  }

  @Post('notes')
  @ApiOperation({ summary: 'Add an internal note' })
  addNote(
    @Param('mandateId') mandateId: string,
    @Body() dto: CreateNoteDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.addNote(t || u, mandateId, dto);
  }

  @Delete('notes/:noteId')
  @ApiOperation({ summary: 'Delete a note' })
  deleteNote(
    @Param('mandateId') mandateId: string,
    @Param('noteId') noteId: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.deleteNote(t || u, mandateId, noteId);
  }

  // ── Documents & folders ──────────────────────────────────────

  @Get('folders')
  @ApiOperation({
    summary: 'Folders for this mandate (default + custom + in use)',
  })
  getFolders(
    @Param('mandateId') mandateId: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.getFolders(t || u, mandateId);
  }

  @Post('folders')
  @ApiOperation({ summary: 'Create a new (initially empty) folder' })
  addFolder(
    @Param('mandateId') mandateId: string,
    @Body() dto: CreateFolderDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.addFolder(t || u, mandateId, dto.folder);
  }

  @Get('documents')
  @ApiOperation({ summary: 'Documents, optionally filtered to one folder' })
  getDocuments(
    @Param('mandateId') mandateId: string,
    @Query('folder') folder: string | undefined,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.getDocuments(t || u, mandateId, folder);
  }

  @Get('documents/received')
  @ApiOperation({
    summary: 'Documents received from the client, pending filing',
  })
  getReceivedFromClient(
    @Param('mandateId') mandateId: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.getReceivedFromClient(t || u, mandateId);
  }

  @Post('documents')
  @UseInterceptors(FileInterceptor('file', { storage: documentStorage }))
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Upload a document into a folder' })
  uploadDocument(
    @Param('mandateId') mandateId: string,
    @Query('folder') folder: string,
    @UploadedFile() file: Express.Multer.File,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.uploadDocument(t || u, mandateId, folder, 'You', file);
  }

  @Post('documents/:documentId/file')
  @ApiOperation({
    summary: 'Accept & file a document received from the client',
  })
  fileClientDocument(
    @Param('mandateId') mandateId: string,
    @Param('documentId') documentId: string,
    @Body() dto: FileClientDocumentDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.fileClientDocument(
      t || u,
      mandateId,
      documentId,
      dto.folder,
    );
  }
}
