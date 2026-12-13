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
  UploadedFiles,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import {
  ApiTags,
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiConsumes,
} from '@nestjs/swagger';
import {
  MAX_TICKET_ATTACHMENTS,
  ticketAttachmentOptions,
  toTicketAttachments,
} from '../ticket-attachments';
import { MyKbService, MyProjectsService, MyTicketsService } from '../services';
import {
  UpdateMyTaskDto,
  CreateManagerTaskDto,
  UpdateManagerTaskDto,
  CreateEmployeeMessageDto,
  ReplyGroupMessageDto,
  CreateMyTimeEntryDto,
  VoteKbArticleDto,
  UpdateTicketStatusDto,
  AddTicketNoteDto,
} from '../dtos';
import { CurrentUser, UserTypes } from 'src/common/decorators';
import { UserType } from 'src/common/interfaces/user-role.enum';
import { TicketStatus } from '../schemas';

@ApiTags('CRM — Employee Projects Controllers')
@ApiBearerAuth()
// Employees AND tenant owners — a tenant's own account can have a
// real, linked HR Employee record too (e.g. role "Owner"), and
// resolveEmployee() in the service already requires that real link
// to exist before returning anything. Restricting this to
// UserType.EMPLOYEE alone locked out exactly that case: an owner
// with real assigned work who should see it the same way any other
// employee does. Which of the two they are also changes what they're
// authorized to see once inside — see userType passed through below.
@UserTypes(UserType.EMPLOYEE, UserType.TENANT)
@Controller('crm')
export class MyProjectsController {
  constructor(private readonly service: MyProjectsService) {}

  @Get('my-mandates')
  @ApiOperation({
    summary:
      "Mandates the caller is involved in — every mandate for a tenant-type caller, or the employee's own team/task links for a genuine employee",
  })
  getMyMandates(
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
    @CurrentUser('userType') userType: string,
  ) {
    return this.service.getMyMandates(t || u, u, userType);
  }

  @Get('my-mandates/:id')
  @ApiOperation({
    summary:
      'One mandate — unrestricted for a tenant-type caller, team/task-gated for a genuine employee',
  })
  getMandateDetail(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
    @CurrentUser('userType') userType: string,
  ) {
    return this.service.getMandateDetail(t || u, u, id, userType);
  }

  @Get('my-mandates/:id/tasks')
  @ApiOperation({
    summary: 'All tasks on the mandate (any assignee) — the Board view',
  })
  getMandateTasks(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
    @CurrentUser('userType') userType: string,
  ) {
    return this.service.getMandateTasks(t || u, u, id, userType);
  }

  @Get('my-mandates/:id/team-members')
  @ApiOperation({
    summary:
      "Members of the mandate's team — only for its manager (the team's Head of Department)",
  })
  getManagerTeamMembers(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
    @CurrentUser('userType') userType: string,
  ) {
    return this.service.getManagerTeamMembers(t || u, u, id, userType);
  }

  @Post('my-mandates/:id/tasks')
  @ApiOperation({
    summary: "Assign a new task to a member of the mandate's team (HOD only)",
  })
  createTaskAsManager(
    @Param('id') id: string,
    @Body() dto: CreateManagerTaskDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
    @CurrentUser('userType') userType: string,
  ) {
    return this.service.createTaskAsManager(t || u, u, id, userType, dto);
  }

  @Patch('my-mandates/:id/tasks/:taskId')
  @ApiOperation({
    summary: 'Edit or reassign a task on the mandate (HOD only)',
  })
  updateTaskAsManager(
    @Param('id') id: string,
    @Param('taskId') taskId: string,
    @Body() dto: UpdateManagerTaskDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
    @CurrentUser('userType') userType: string,
  ) {
    return this.service.updateTaskAsManager(
      t || u,
      u,
      id,
      taskId,
      userType,
      dto,
    );
  }

  @Delete('my-mandates/:id/tasks/:taskId')
  @ApiOperation({ summary: 'Remove a task from the mandate (HOD only)' })
  deleteTaskAsManager(
    @Param('id') id: string,
    @Param('taskId') taskId: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
    @CurrentUser('userType') userType: string,
  ) {
    return this.service.deleteTaskAsManager(t || u, u, id, taskId, userType);
  }

  @Get('my-mandates/:id/documents')
  @ApiOperation({ summary: "The mandate's real documents, read-only" })
  getMandateDocuments(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
    @CurrentUser('userType') userType: string,
  ) {
    return this.service.getMandateDocuments(t || u, u, id, userType);
  }

  @Get('my-mandates/:id/messages')
  @ApiOperation({
    summary: 'My own message thread with the tenant for this mandate',
  })
  getMyMessages(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
    @CurrentUser('userType') userType: string,
  ) {
    return this.service.getMyMessages(t || u, u, id, userType);
  }

  @Post('my-mandates/:id/messages')
  @ApiOperation({ summary: 'Reply to the tenant on this mandate' })
  sendMyMessage(
    @Param('id') id: string,
    @Body() dto: CreateEmployeeMessageDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
    @CurrentUser('userType') userType: string,
  ) {
    return this.service.sendMyMessage(t || u, u, id, userType, dto);
  }

  @Get('my-mandates/:id/group-messages')
  @ApiOperation({
    summary: 'Group conversations on this mandate that I am part of',
  })
  getMyGroupMessages(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
    @CurrentUser('userType') userType: string,
  ) {
    return this.service.getMyGroupMessages(t || u, u, id, userType);
  }

  @Post('my-mandates/:id/group-messages')
  @ApiOperation({ summary: 'Reply to a group conversation (everyone sees it)' })
  replyToMyGroup(
    @Param('id') id: string,
    @Body() dto: ReplyGroupMessageDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
    @CurrentUser('userType') userType: string,
  ) {
    return this.service.replyToMyGroup(t || u, u, id, userType, dto);
  }

  @Get('my-mandates/:id/messages/unread-count')
  @ApiOperation({ summary: 'My own unread count for this thread' })
  getMyThreadUnreadCount(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
    @CurrentUser('userType') userType: string,
  ) {
    return this.service.getMyThreadUnreadCount(t || u, u, id, userType);
  }

  @Post('my-mandates/:id/messages/read')
  @ApiOperation({ summary: 'Mark my own thread read' })
  markMyThreadRead(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
    @CurrentUser('userType') userType: string,
  ) {
    return this.service.markMyThreadRead(t || u, u, id, userType);
  }

  @Get('my-tasks')
  @ApiQuery({ name: 'mandateId', required: false })
  @ApiOperation({
    summary:
      'The caller\'s own tasks — always personal, even for a tenant-type caller, since "my tasks" means work assigned to them specifically, not everyone\'s',
  })
  getMyTasks(
    @Query('mandateId') mandateId: string | undefined,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.getMyTasks(t || u, u, mandateId);
  }

  @Patch('my-tasks/:id')
  @ApiOperation({
    summary: "Move status or log hours on the caller's own task",
  })
  updateMyTask(
    @Param('id') id: string,
    @Body() dto: UpdateMyTaskDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.updateMyTask(t || u, u, id, dto);
  }

  @Get('my-time-entries')
  @ApiQuery({ name: 'mandateId', required: false })
  @ApiOperation({ summary: "The caller's own time entries" })
  getMyTimeEntries(
    @Query('mandateId') mandateId: string | undefined,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.getMyTimeEntries(t || u, u, mandateId);
  }

  @Post('my-time-entries')
  @ApiOperation({
    summary:
      'Log time against a mandate the caller has real access to (starts as Draft)',
  })
  logMyTime(
    @Body() dto: CreateMyTimeEntryDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
    @CurrentUser('userType') userType: string,
  ) {
    return this.service.logMyTime(t || u, u, dto, userType);
  }

  @Post('my-time-entries/:id/submit')
  @ApiOperation({
    summary: "Submit one of the caller's own draft entries for approval",
  })
  submitMyTimeEntry(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.submitMyTimeEntry(t || u, u, id);
  }

  // ── My Cases — ADR only for now ─────────────────────────────
  @Get('my-cases')
  @ApiOperation({
    summary:
      "ADR and litigation cases the caller is involved in — every case for a tenant-type caller, or the employee's own team's cases for a genuine employee",
  })
  getMyCases(
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
    @CurrentUser('userType') userType: string,
  ) {
    return this.service.getMyCases(t || u, u, userType);
  }

  @Get('my-cases/:id')
  @ApiOperation({ summary: 'One case — team-gated for a genuine employee' })
  getMyCaseDetail(
    @Param('id') id: string,
    @Query('caseType') caseType: 'adr' | 'litigation',
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
    @CurrentUser('userType') userType: string,
  ) {
    return this.service.getMyCaseDetail(t || u, u, id, userType, caseType);
  }

  @Post('my-cases/:id/time')
  @ApiOperation({ summary: 'Log billable time against this case' })
  logMyCaseTime(
    @Param('id') id: string,
    @Query('caseType') caseType: 'adr' | 'litigation',
    @Body()
    dto: {
      narrative?: string;
      date: string;
      hours: number;
      billable?: boolean;
    },
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.logMyCaseTime(t || u, u, {
      caseId: id,
      caseType,
      ...dto,
    });
  }

  @Post('my-cases/:id/call')
  @ApiOperation({
    summary: "Log a call to this case's timeline — not billable time",
  })
  logMyCaseCall(
    @Param('id') id: string,
    @Query('caseType') caseType: 'adr' | 'litigation',
    @Body() dto: { summary: string },
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.logMyCaseCall(t || u, u, id, dto, caseType);
  }

  @Post('my-cases/:id/notes')
  @ApiOperation({
    summary: "Add a note to this case's timeline — visible to the tenant",
  })
  addMyCaseNote(
    @Param('id') id: string,
    @Query('caseType') caseType: 'adr' | 'litigation',
    @Body() dto: { note: string },
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.addMyCaseNote(t || u, u, id, dto, caseType);
  }
}

@ApiTags('CRM — Employee Projects Controllers')
@ApiBearerAuth()
@UserTypes(UserType.EMPLOYEE, UserType.TENANT)
@Controller('crm/my-tickets')
export class MyTicketsController {
  constructor(private readonly service: MyTicketsService) {}

  @Get()
  @ApiQuery({ name: 'status', required: false, enum: TicketStatus })
  @ApiOperation({ summary: 'Tickets assigned to me' })
  getMyTickets(
    @Query('status') status: TicketStatus | undefined,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.getMyTickets(t || u, u, status);
  }

  @Get(':id')
  @ApiOperation({ summary: 'One ticket, only if assigned to me' })
  getMyTicket(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.getMyTicket(t || u, u, id);
  }

  @Patch(':id/status')
  @ApiOperation({ summary: 'Move status on my own assigned ticket' })
  setStatus(
    @Param('id') id: string,
    @Body() dto: UpdateTicketStatusDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.setStatus(t || u, u, id, dto);
  }

  @Post(':id/notes')
  @UseInterceptors(
    FilesInterceptor('files', MAX_TICKET_ATTACHMENTS, ticketAttachmentOptions),
  )
  @ApiConsumes('multipart/form-data', 'application/json')
  @ApiOperation({
    summary:
      'Add a note — internal or sent to the client — optionally with attachments',
  })
  addNote(
    @Param('id') id: string,
    @Body() dto: AddTicketNoteDto,
    @UploadedFiles() files: Express.Multer.File[],
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.addNote(t || u, u, id, dto, toTicketAttachments(files));
  }
}

@ApiTags('CRM — Employee Projects Controllers')
@ApiBearerAuth()
@UserTypes(UserType.EMPLOYEE, UserType.TENANT)
@Controller('crm/my-kb-articles')
export class MyKbController {
  constructor(private readonly service: MyKbService) {}

  @Get()
  @ApiOperation({ summary: 'Published internal articles' })
  getArticles(
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.getArticles(t || u);
  }

  @Get('suggest')
  @ApiQuery({ name: 'q', required: true })
  @ApiOperation({
    summary: 'Keyword-matched suggestions, e.g. for the current ticket',
  })
  suggest(
    @Query('q') q: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.suggest(t || u, q ?? '');
  }

  @Post(':id/view')
  @ApiOperation({ summary: 'Record a view' })
  recordView(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.recordView(t || u, id);
  }

  @Post(':id/vote')
  @ApiOperation({ summary: 'Vote helpful / not helpful' })
  vote(
    @Param('id') id: string,
    @Body() dto: VoteKbArticleDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.vote(t || u, id, dto);
  }
}
