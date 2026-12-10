import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import {
  KpiTemplateService,
  FrameworkService,
  ReviewCycleService,
  PerformanceReviewService,
  ProbationService,
} from '../services';
import {
  UpsertKpiTemplateDto,
  UpdateFrameworkDto,
  CreateReviewCycleDto,
  UpdateManagerReviewSectionDto,
} from '../dtos';
import { UserTypes, CurrentUser } from '../../../common/decorators/index';
import {
  UserType,
  PlatformModuleKey,
} from '../../../common/interfaces/user-role.enum';
import { RequiresModule } from '../../../common/decorators/requires-module.decorator';

@ApiTags('HR — KPI Templates (Tenant)')
@ApiBearerAuth('bearerAuth')
@UserTypes(UserType.TENANT, UserType.EMPLOYEE)
@RequiresModule(PlatformModuleKey.HR_PM)
@Controller('hr/performance/kpi-templates')
export class KpiTemplateController {
  constructor(private readonly templateService: KpiTemplateService) {}

  @Get()
  @ApiOperation({ summary: 'List all KPI templates for this tenant' })
  getAll(@CurrentUser('sub') u: string, @CurrentUser('tenantId') t: string) {
    return this.templateService.getAllTemplates(t || u);
  }

  @Get('for-job-title/:jobTitle')
  @ApiOperation({ summary: 'Get the KPI template for a specific job title' })
  getForJobTitle(
    @Param('jobTitle') jobTitle: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.templateService.getTemplateForJobTitle(
      t || u,
      decodeURIComponent(jobTitle),
    );
  }

  @Post()
  @ApiOperation({ summary: 'Create or update a KPI template for a job title' })
  upsert(
    @Body() dto: UpsertKpiTemplateDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.templateService.upsertTemplate(t || u, dto);
  }

  @Delete(':templateId')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Delete a KPI template' })
  async delete(
    @Param('templateId') templateId: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    await this.templateService.deleteTemplate(t || u, templateId);
    return { success: true };
  }
}

@ApiTags('HR — Performance Frameworks (Tenant)')
@ApiBearerAuth('bearerAuth')
@UserTypes(UserType.TENANT, UserType.EMPLOYEE)
@RequiresModule(PlatformModuleKey.HR_PM)
@Controller('hr/performance/frameworks')
export class FrameworkController {
  constructor(private readonly frameworkService: FrameworkService) {}

  @Get('competencies')
  @ApiOperation({
    summary:
      "Get this tenant's competency framework (seeds defaults on first access)",
  })
  getCompetencies(
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.frameworkService.getOrCreateCompetencies(t || u);
  }

  @Patch('competencies')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Update the competency framework' })
  updateCompetencies(
    @Body() dto: UpdateFrameworkDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.frameworkService.updateCompetencies(t || u, dto);
  }

  @Get('values')
  @ApiOperation({
    summary:
      "Get this tenant's values framework (seeds defaults on first access)",
  })
  getValues(@CurrentUser('sub') u: string, @CurrentUser('tenantId') t: string) {
    return this.frameworkService.getOrCreateValues(t || u);
  }

  @Patch('values')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Update the values framework' })
  updateValues(
    @Body() dto: UpdateFrameworkDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.frameworkService.updateValues(t || u, dto);
  }
}

@ApiTags('HR — Review Cycles (Tenant)')
@ApiBearerAuth('bearerAuth')
@UserTypes(UserType.TENANT, UserType.EMPLOYEE)
@RequiresModule(PlatformModuleKey.HR_PM)
@Controller('hr/performance/cycles')
export class ReviewCycleController {
  constructor(private readonly cycleService: ReviewCycleService) {}

  @Get()
  @ApiOperation({ summary: 'List all review cycles for this tenant' })
  getAll(@CurrentUser('sub') u: string, @CurrentUser('tenantId') t: string) {
    return this.cycleService.getAllCycles(t || u);
  }

  @Get(':cycleId')
  @ApiOperation({ summary: 'Get a cycle with all its performance reviews' })
  getDetail(
    @Param('cycleId') cycleId: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.cycleService.getCycleDetail(t || u, cycleId);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create a new draft review cycle' })
  create(
    @Body() dto: CreateReviewCycleDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.cycleService.createCycle(t || u, dto);
  }

  @Post(':cycleId/open')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Open a draft cycle so employees can begin their self-assessments',
  })
  open(
    @Param('cycleId') cycleId: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.cycleService.openCycle(t || u, cycleId);
  }

  @Post(':cycleId/close')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Close a cycle' })
  close(
    @Param('cycleId') cycleId: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.cycleService.closeCycle(t || u, cycleId);
  }

  @Delete(':cycleId')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Discard a draft cycle' })
  async discard(
    @Param('cycleId') cycleId: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    await this.cycleService.discardDraftCycle(t || u, cycleId);
    return { success: true };
  }

  @Delete(':cycleId/force')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Permanently delete a cycle and all its reviews, regardless of status — irreversible',
  })
  async forceDelete(
    @Param('cycleId') cycleId: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    await this.cycleService.deleteCycle(t || u, cycleId);
    return { success: true };
  }

  @Post(':cycleId/retry-skipped')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Retry generating reviews for employees previously skipped in this cycle',
  })
  retrySkipped(
    @Param('cycleId') cycleId: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.cycleService.retrySkippedEmployees(t || u, cycleId);
  }
}

@ApiTags('HR — Performance Reviews (Tenant/Manager)')
@ApiBearerAuth('bearerAuth')
@UserTypes(UserType.TENANT, UserType.EMPLOYEE)
@RequiresModule(PlatformModuleKey.HR_PM)
@Controller('hr/performance/reviews')
export class PerformanceReviewController {
  constructor(private readonly reviewService: PerformanceReviewService) {}

  @Get(':reviewId')
  @ApiOperation({
    summary: 'Get a single performance review, with live-computed scores',
  })
  async getOne(
    @Param('reviewId') reviewId: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    const review = await this.reviewService.getReviewById(t || u, reviewId);
    const [enrichedReview, scores] = [
      await this.reviewService.enrichReviewWithSubjectContext(review),
      this.reviewService.getScoredView(review),
    ];
    return { review: enrichedReview, scores };
  }

  @Get('pending/hods')
  @ApiOperation({
    summary:
      "Pending HoD reviews awaiting this tenant's input or HoD self-assessment",
  })
  getPendingHodReviews(@CurrentUser('sub') u: string) {
    return this.reviewService.getPendingHodReviews(u);
  }

  @Patch(':reviewId/manager')
  @ApiOperation({
    summary:
      "Tenant fills in the manager/reviewer section of a Head of Department's review",
  })
  updateManagerSection(
    @Param('reviewId') reviewId: string,
    @Body() dto: UpdateManagerReviewSectionDto,
    @CurrentUser('sub') u: string,
  ) {
    return this.reviewService.updateManagerSection(u, reviewId, dto);
  }

  @Post(':reviewId/complete')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Tenant completes and signs off a Head of Department's review",
  })
  complete(
    @Param('reviewId') reviewId: string,
    @Body() dto: { probationRecommendationReasoning?: string },
    @CurrentUser('sub') u: string,
  ) {
    return this.reviewService.completeReview(
      u,
      reviewId,
      dto?.probationRecommendationReasoning,
    );
  }

  @Get(':employeeId/history')
  @ApiOperation({
    summary: "An employee's full completed review history (HR/tenant view)",
  })
  getReviewHistory(
    @Param('employeeId') employeeId: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.reviewService.getReviewHistoryForEmployee(t || u, employeeId);
  }
}

// =================================================================
// NEW — added in this same file, following the EXACT pattern every
// other controller class above already uses (UserTypes(TENANT),
// CurrentUser('sub')/CurrentUser('tenantId'), constructor injection
// of one service). This is the ONLY tenant-side probation
// controller now — read-only list/detail, PLUS the one real action
// the document actually assigns to HR: the Final Decision.
// =================================================================

@ApiTags('HR — Probation (Tenant / HR)')
@ApiBearerAuth('bearerAuth')
@UserTypes(UserType.TENANT, UserType.EMPLOYEE)
@RequiresModule(PlatformModuleKey.HR_PM)
@Controller('hr/probation')
export class ProbationTenantController {
  constructor(private readonly probationService: ProbationService) {}

  @Get()
  @ApiOperation({
    summary:
      'List all in-progress/extended probation records for this tenant, with employee details (view only)',
  })
  getAllInProgress(
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.probationService.getAllInProgressEnriched(t || u);
  }

  @Get('employee/:employeeId')
  @ApiOperation({
    summary:
      "Get one employee's probation record with live due-window info (view only)",
  })
  getForEmployee(
    @Param('employeeId') employeeId: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.probationService.getEnrichedRecord(t || u, employeeId);
  }

  @Post('employee/:employeeId/final-decision')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary:
      'HR records the final probation decision: confirm, extend, or terminate',
  })
  recordFinalDecision(
    @Param('employeeId') employeeId: string,
    @Body()
    dto: {
      outcome: 'confirm' | 'extend' | 'terminate';
      agreedWithRecommendation: boolean;
      extensionReason?: string;
      revisedObjectives?: string;
    },
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.probationService.recordFinalDecision(
      t || u,
      employeeId,
      u,
      dto as any,
    );
  }

  @Patch('employee/:employeeId/onboarding')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "Tenant completes a Head of Department's probation onboarding stage",
  })
  completeOnboarding(
    @Param('employeeId') employeeId: string,
    @Body() dto: { objectives: string; successMeasures?: string },
    @CurrentUser('sub') u: string,
  ) {
    return this.probationService.completeOnboarding(employeeId, u, dto);
  }

  @Patch('employee/:employeeId/month-1')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Tenant completes a Head of Department's Month 1 check-in",
  })
  completeMonth1(
    @Param('employeeId') employeeId: string,
    @Body() dto: { note?: string },
    @CurrentUser('sub') u: string,
  ) {
    return this.probationService.completeMonth1(employeeId, u, dto);
  }

  @Patch('employee/:employeeId/month-2')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "Tenant completes a Head of Department's Month 2 review — written progress note required",
  })
  completeMonth2(
    @Param('employeeId') employeeId: string,
    @Body() dto: { progressNote: string },
    @CurrentUser('sub') u: string,
  ) {
    return this.probationService.completeMonth2(employeeId, u, dto);
  }

  @Post('employee/:employeeId/month-3/start')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary:
      "Tenant starts a Head of Department's Month 3 evaluation — generates a review cycle",
  })
  startMonth3(
    @Param('employeeId') employeeId: string,
    @CurrentUser('sub') u: string,
  ) {
    return this.probationService.startMonth3Evaluation(employeeId, u);
  }
}
