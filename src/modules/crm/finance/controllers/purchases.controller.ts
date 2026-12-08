import {
  Controller,
  Get,
  Post,
  Patch,
  Body,
  Param,
  Query,
  Res,
  UseInterceptors,
  UploadedFile,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { Response } from 'express';
import {
  ApiTags,
  ApiBearerAuth,
  ApiOperation,
  ApiConsumes,
  ApiBody,
  ApiQuery,
} from '@nestjs/swagger';
import { FileInterceptor } from '@nestjs/platform-express';
import { diskStorage } from 'multer';
import { extname, join } from 'path';
import { existsSync, mkdirSync } from 'fs';
import { v4 as uuidv4 } from 'uuid';
import { FinanceApprovalService } from '../services/finance-approval.service';
import {
  VendorService,
  PurchaseOrderService,
  BillService,
  ExpenseClaimService,
  ExpensePolicyService,
  PurchasesOverviewService,
} from '../services';
import {
  CreatePurchaseOrderDto,
  UpdatePurchaseOrderDto,
  CreateBillDto,
  SchedulePaymentDto,
  CreateExpenseClaimDto,
  UpsertExpensePolicyDto,
} from '../dtos';
import { CurrentUser, UserTypes } from 'src/common/decorators';
import {
  PlatformModuleKey,
  UserType,
} from 'src/common/interfaces/user-role.enum';
import { RequiresModule } from 'src/common/decorators/requires-module.decorator';
import { MAX_UPLOAD_BYTES } from 'src/common/upload/upload-limits';

import { uploadsPath } from '../../../../common/upload/storage-paths';
const expenseReceiptStorage = diskStorage({
  destination: (_req, _file, cb) => {
    const uploadPath = uploadsPath('finance', 'expense-claims');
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

const billReceiptStorage = diskStorage({
  destination: (_req, _file, cb) => {
    const uploadPath = uploadsPath('finance', 'bills');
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

const expenseReceiptFileFilter = (
  _req: any,
  file: Express.Multer.File,
  cb: any,
) => {
  const allowed = [
    'application/pdf',
    'image/jpeg',
    'image/jpg',
    'image/png',
    'image/heic',
    'image/webp',
  ];
  if (allowed.includes(file.mimetype)) {
    cb(null, true);
  } else {
    cb(new Error('Only PDF or image receipts are allowed'), false);
  }
};

@ApiTags('CRM — Finance — Purchases')
@ApiBearerAuth()
@UserTypes(UserType.TENANT, UserType.EMPLOYEE)
@RequiresModule(PlatformModuleKey.FINANCE)
@Controller('finance/vendors')
export class VendorController {
  constructor(private readonly service: VendorService) {}

  @Get()
  @ApiOperation({
    summary:
      'Vendor register — outstanding and age band computed live from real bills',
  })
  getAll(@CurrentUser('sub') u: string, @CurrentUser('tenantId') t: string) {
    return this.service.getAll(t || u);
  }
}

@ApiTags('CRM — Finance — Purchases')
@ApiBearerAuth()
@UserTypes(UserType.TENANT, UserType.EMPLOYEE)
@RequiresModule(PlatformModuleKey.FINANCE)
@Controller('finance/purchase-orders')
export class PurchaseOrderController {
  constructor(
    private readonly service: PurchaseOrderService,
    private readonly vendorService: VendorService,
  ) {}

  @Post()
  @ApiOperation({ summary: 'Create a draft purchase order' })
  async create(
    @Body() dto: CreatePurchaseOrderDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    const vendors = await this.vendorService.getAll(t || u);
    const vendor = vendors.find((v: any) => String(v._id) === dto.vendorId);
    return this.service.create(
      t || u,
      dto,
      vendor?.name ?? '',
      vendor?.tin ?? '',
    );
  }

  @Get()
  @ApiOperation({ summary: 'All purchase orders' })
  getAll(@CurrentUser('sub') u: string, @CurrentUser('tenantId') t: string) {
    return this.service.getAll(t || u);
  }

  @Get(':id')
  @ApiOperation({ summary: 'One purchase order' })
  getOne(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.getById(t || u, id);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Edit a draft or issued purchase order' })
  async update(
    @Param('id') id: string,
    @Body() dto: UpdatePurchaseOrderDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    let vendorName: string | undefined;
    let vendorTin: string | undefined;
    if (dto.vendorId) {
      const vendors = await this.vendorService.getAll(t || u);
      const vendor = vendors.find((v: any) => String(v._id) === dto.vendorId);
      vendorName = vendor?.name ?? undefined;
      vendorTin = vendor?.tin ?? undefined;
    }
    return this.service.update(t || u, id, dto, vendorName, vendorTin);
  }

  @Post(':id/issue')
  @ApiOperation({ summary: 'Issue to the vendor — the real "sent" moment' })
  issue(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.issue(t || u, id);
  }

  @Post(':id/fulfill')
  @ApiOperation({ summary: 'Mark fulfilled' })
  markFulfilled(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.markFulfilled(t || u, id);
  }

  @Post(':id/cancel')
  @ApiOperation({ summary: 'Cancel' })
  cancel(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.cancel(t || u, id);
  }

  @Get(':id/pdf')
  @ApiOperation({
    summary: 'Download as PDF — the document actually issued to the vendor',
  })
  async downloadPdf(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
    @Res() res: Response,
  ) {
    const po: any = await this.service.getById(t || u, id);
    const buffer = await this.service.generatePdf(t || u, id);
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${po.ref}.pdf"`,
      'Content-Length': buffer.length,
    });
    res.send(buffer);
  }
}

@ApiTags('CRM — Finance — Purchases')
@ApiBearerAuth()
@UserTypes(UserType.TENANT, UserType.EMPLOYEE)
@RequiresModule(PlatformModuleKey.FINANCE)
@Controller('finance/bills')
export class BillController {
  constructor(
    private readonly service: BillService,
    private readonly vendorService: VendorService,
    private readonly approvals: FinanceApprovalService,
  ) {}

  @Post()
  @UseInterceptors(
    FileInterceptor('file', {
      storage: billReceiptStorage,
      fileFilter: expenseReceiptFileFilter,
      limits: { fileSize: MAX_UPLOAD_BYTES },
    }),
  )
  @ApiConsumes('multipart/form-data')
  @ApiOperation({
    summary:
      'Capture a bill — a real vendor invoice, or a general expense with no vendor at all. The vendor receipt/invoice (image or PDF) is required.',
  })
  async create(
    @Body() dto: CreateBillDto,
    @UploadedFile() file: Express.Multer.File | undefined,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
    @CurrentUser('userType') userType: string,
  ) {
    let resolvedVendorName: string | null = null;
    if (dto.vendorId) {
      const vendors = await this.vendorService.getAll(t || u);
      const vendor = vendors.find((v: any) => String(v._id) === dto.vendorId);
      resolvedVendorName = vendor?.name ?? null;
    }
    const actor = await this.approvals.actorFor(u, t || u, userType);
    return this.service.create(t || u, dto, resolvedVendorName, file, actor);
  }

  @Post(':id/receipt')
  @HttpCode(HttpStatus.CREATED)
  @UseInterceptors(
    FileInterceptor('file', {
      storage: billReceiptStorage,
      fileFilter: expenseReceiptFileFilter,
      limits: { fileSize: MAX_UPLOAD_BYTES },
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
  @ApiOperation({
    summary: 'Replace the receipt/invoice document attached to this bill',
  })
  attachReceipt(
    @Param('id') id: string,
    @UploadedFile() file: Express.Multer.File,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.attachReceipt(t || u, id, file);
  }

  @Get()
  @ApiOperation({ summary: 'All bills' })
  getAll(@CurrentUser('sub') u: string, @CurrentUser('tenantId') t: string) {
    return this.service.getAll(t || u);
  }

  @Get(':id')
  @ApiOperation({
    summary: 'One bill — used by the Banking matched-transaction popup',
  })
  getOne(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.getById(t || u, id);
  }

  @Post(':id/approve')
  @ApiOperation({ summary: 'Approve for payment' })
  async approve(
    @Param('id') id: string,
    @Body() body: { approvedBy?: string },
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
    @CurrentUser('userType') userType: string,
  ) {
    const actor = await this.approvals.actorFor(u, t || u, userType);
    return this.service.approve(t || u, id, body?.approvedBy ?? '', actor);
  }

  @Post(':id/reject')
  @ApiOperation({ summary: 'Reject' })
  async reject(
    @Param('id') id: string,
    @Body() body: { reason?: string },
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
    @CurrentUser('userType') userType: string,
  ) {
    const actor = await this.approvals.actorFor(u, t || u, userType);
    return this.service.reject(t || u, id, actor, body?.reason ?? '');
  }

  @Post(':id/schedule-payment')
  @ApiOperation({
    summary:
      'Schedule a real payment date/time — records a calendar event and starts real reminders',
  })
  schedulePayment(
    @Param('id') id: string,
    @Body() dto: SchedulePaymentDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.schedulePayment(t || u, id, dto.date, dto.time);
  }

  @Post(':id/mark-paid')
  @ApiOperation({ summary: 'Mark paid' })
  markPaid(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.markPaid(t || u, id);
  }
}

@ApiTags('CRM — Finance — Purchases')
@ApiBearerAuth()
@UserTypes(UserType.TENANT, UserType.EMPLOYEE)
@RequiresModule(PlatformModuleKey.FINANCE)
@Controller('finance/expense-claims')
export class ExpenseClaimController {
  constructor(
    private readonly service: ExpenseClaimService,
    private readonly approvals: FinanceApprovalService,
  ) {}

  @Post()
  @UseInterceptors(
    FileInterceptor('file', {
      storage: expenseReceiptStorage,
      fileFilter: expenseReceiptFileFilter,
      limits: { fileSize: MAX_UPLOAD_BYTES },
    }),
  )
  @ApiConsumes('multipart/form-data')
  @ApiOperation({
    summary:
      'Record an expense claim for an employee — proof of the claim (receipt image or PDF) can be attached in the same request, or added later',
  })
  create(
    @Body()
    body: CreateExpenseClaimDto & {
      employeeUserId: string;
      employee: string;
      mandateName?: string;
    },
    @UploadedFile() file: Express.Multer.File | undefined,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.create(
      t || u,
      body.employeeUserId,
      body.employee,
      body,
      body.mandateName,
      file,
    );
  }

  @Get()
  @ApiOperation({ summary: 'All expense claims' })
  getAll(@CurrentUser('sub') u: string, @CurrentUser('tenantId') t: string) {
    return this.service.getAll(t || u);
  }

  @Post(':id/approve')
  @ApiOperation({
    summary:
      'Approve for reimbursement — rechargeable claims join the WIP disbursement register',
  })
  async approve(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
    @CurrentUser('userType') userType: string,
  ) {
    const actor = await this.approvals.actorFor(u, t || u, userType);
    return this.service.approve(t || u, id, actor.name);
  }

  @Post(':id/reject')
  @ApiOperation({ summary: 'Reject' })
  async reject(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
    @CurrentUser('userType') userType: string,
  ) {
    const actor = await this.approvals.actorFor(u, t || u, userType);
    return this.service.reject(t || u, id, actor.name);
  }

  @Post(':id/mark-paid')
  @ApiOperation({ summary: 'Mark reimbursed' })
  markPaid(
    @Param('id') id: string,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.markPaid(t || u, id);
  }

  @Post(':id/receipt')
  @HttpCode(HttpStatus.CREATED)
  @UseInterceptors(
    FileInterceptor('file', {
      storage: expenseReceiptStorage,
      fileFilter: expenseReceiptFileFilter,
      limits: { fileSize: MAX_UPLOAD_BYTES },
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
  @ApiOperation({ summary: 'Attach the receipt/proof for this claim' })
  attachReceipt(
    @Param('id') id: string,
    @UploadedFile() file: Express.Multer.File,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.attachReceipt(t || u, id, file);
  }
}

@ApiTags('CRM — Finance — Purchases')
@ApiBearerAuth()
@UserTypes(UserType.TENANT, UserType.EMPLOYEE)
@RequiresModule(PlatformModuleKey.FINANCE)
@Controller('finance/expense-policies')
export class ExpensePolicyController {
  constructor(private readonly service: ExpensePolicyService) {}

  @Get()
  @ApiOperation({ summary: 'Real, tenant-configurable expense policy lines' })
  getAll(@CurrentUser('sub') u: string, @CurrentUser('tenantId') t: string) {
    return this.service.getAll(t || u);
  }

  @Patch()
  @ApiOperation({
    summary:
      'Set (create or update) a policy line, e.g. "Mileage" → "RWF 650 / km"',
  })
  upsert(
    @Body() dto: UpsertExpensePolicyDto,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.upsert(t || u, dto);
  }
}

@ApiTags('CRM — Finance — Purchases')
@ApiBearerAuth()
@UserTypes(UserType.TENANT, UserType.EMPLOYEE)
@RequiresModule(PlatformModuleKey.FINANCE)
@Controller('finance/purchases-overview')
export class PurchasesOverviewController {
  constructor(private readonly service: PurchasesOverviewService) {}

  @Get()
  @ApiOperation({
    summary:
      'Total payables and claims awaiting payment — real figures direct from bills and claims, converted to base currency',
  })
  @ApiQuery({ name: 'displayCurrency', required: false })
  getOverview(
    @Query('displayCurrency') displayCurrency: string | undefined,
    @CurrentUser('sub') u: string,
    @CurrentUser('tenantId') t: string,
  ) {
    return this.service.getOverview(t || u, displayCurrency);
  }
}
