import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import * as fs from 'fs';
import {
  Invoice,
  InvoiceDocument,
  InvoiceStage,
  Payment,
  PaymentDocument,
  PaymentMatchStatus,
  PaymentPlan,
  PaymentPlanDocument,
  WriteOffStage,
  ClientInvoiceAction,
  RemittanceAccount,
  RemittanceAccountDocument,
  BankAccount,
  BankAccountDocument,
  BankAccountType,
  BankTransaction,
  BankTransactionDocument,
  TxStatus,
  TxLinkType,
} from '../schemas';
import {
  CreateInvoiceDto,
  CreateInvoiceFromWipDto,
  AddDunningEventDto,
  RecordPaymentDto,
  CreatePaymentPlanDto,
  CreateRemittanceAccountDto,
  SetClientInvoiceStatusDto,
} from '../dtos';
import {
  MandateService,
  TimeEntryService,
} from 'src/modules/crm/projects/services';
import { WriteOffService } from './write-off.service';
import { WipBillingStatus } from 'src/modules/crm/projects/schemas';
import { FinanceSettingsService } from './finance-settings.service';
import { EmailService } from 'src/common/utils/mailing/email.service';
import { User, UserDocument } from 'src/modules/auth/schemas/user.schema';
import { ExpenseClaimService } from './purchases.service';
import { WhtService } from './wht.service';
import { WhtDirection, EbmStatus } from '../schemas';
import { GlPostingService, GL_ACCOUNTS } from './gl-posting.service';
import { GlSource } from '../schemas';
import { buildInvoicePdf } from 'src/common/utils/pdf/invoice.util';
import { EventEmitter2 } from '@nestjs/event-emitter';

import { resolveStoredPath } from '../../../../common/upload/storage-paths';
// Same real conversion used across the app's other upload
// features — filePath may be absolute or relative, so only the
// part from 'uploads/' onwards is kept, then prefixed with the
// real configured APP_URL.
function toFileUrl(filePath: string): string {
  const rawPath = filePath.replace(/\\/g, '/');
  const uploadsIndex = rawPath.indexOf('uploads/');
  const relativePath =
    uploadsIndex !== -1 ? rawPath.slice(uploadsIndex) : rawPath;
  return `${process.env.APP_URL}/${relativePath}`;
}

@Injectable()
export class InvoiceService {
  constructor(
    @InjectModel(Invoice.name)
    private readonly model: Model<InvoiceDocument>,
    @InjectModel(User.name)
    private readonly userModel: Model<UserDocument>,
    @InjectModel(RemittanceAccount.name)
    private readonly remittanceModel: Model<RemittanceAccountDocument>,
    @InjectModel(BankAccount.name)
    private readonly bankAccountModel: Model<BankAccountDocument>,
    @InjectModel(BankTransaction.name)
    private readonly bankTransactionModel: Model<BankTransactionDocument>,
    private readonly mandateService: MandateService,
    private readonly timeEntryService: TimeEntryService,
    private readonly writeOffService: WriteOffService,
    private readonly emailService: EmailService,
    private readonly expenseClaimService: ExpenseClaimService,
    private readonly whtService: WhtService,
    private readonly glPostingService: GlPostingService,
    private readonly eventEmitter: EventEmitter2,
    private readonly settingsService: FinanceSettingsService,
  ) {}

  // The tenant's default VAT rate (Finance Settings → Tax). A tenant not
  // registered for VAT defaults new invoices to 0%.
  private async defaultVatRate(tenantId: string): Promise<number> {
    const tax = await this.settingsService.getSection(tenantId, 'tax');
    return tax.vatRegistered ? tax.standardVatRate : 0;
  }

  // A client can't be told where to send money if the tenant hasn't
  // said where money goes — real guard, not a UI-only nudge, since
  // an invoice created via any path (manual or from WIP) needs this
  // to actually be payable.
  private async requirePaymentDetails(tenantId: string) {
    const hasActive = await this.remittanceModel.exists({
      tenantId: new Types.ObjectId(tenantId),
      active: true,
    });
    if (!hasActive) {
      throw new BadRequestException(
        'Add a bank account in Finance Settings → Bank Accounts before creating invoices, so clients know where to send payment.',
      );
    }
  }

  // Real accounts matching the invoice's own currency come first —
  // a client paying a USD invoice needs the USD account, not a RWF
  // one buried in the same list. Falls back to every active account
  // if none match, rather than showing nothing. Shared by both
  // generatePdf and ClientInvoiceService (via injected InvoiceService),
  // so the PDF and the portal view never disagree about which
  // accounts to show.
  async getRemittanceAccountsFor(tenantId: string, currency: string) {
    const all = await this.remittanceModel
      .find({ tenantId: new Types.ObjectId(tenantId), active: true })
      .lean();
    const primaryFirst = (list: typeof all) =>
      [...list].sort((a, b) => Number(!!b.isPrimary) - Number(!!a.isPrimary));
    const matching = all.filter((a) => a.currency === currency);
    return primaryFirst(matching.length ? matching : all);
  }

  // Which of the tenant's real bank accounts a payment actually
  // landed in — used by applyPayment to record a real BankTransaction
  // rather than an invisible GL-only figure. Unlike
  // getRemittanceAccountsFor above (which is fine falling back to a
  // mismatched currency — it's only ever choosing what to *display*
  // to a client), this one is choosing what to *credit*: crediting a
  // RWF account for a USD payment would quietly misstate that
  // account's real balance, so a currency match is required rather
  // than a soft fallback. bankAccountId lets the tenant override the
  // auto-pick for the genuine edge case (e.g. a payment deliberately
  // deposited somewhere other than its "natural" currency account).
  private async pickBankAccount(
    tenantId: string,
    currency: string,
    bankAccountId?: string,
  ) {
    const tId = new Types.ObjectId(tenantId);

    if (bankAccountId) {
      const account = await this.bankAccountModel
        .findOne({ _id: bankAccountId, tenantId: tId })
        .lean();
      if (!account) {
        throw new BadRequestException('That bank account was not found');
      }
      return account;
    }

    const all = await this.bankAccountModel.find({ tenantId: tId }).lean();
    if (!all.length) {
      throw new BadRequestException(
        'Add a bank account in Banking before recording payments, so this payment has somewhere real to land.',
      );
    }
    const matching = all.filter((a) => a.currency === currency);
    if (!matching.length) {
      throw new BadRequestException(
        `No ${currency} bank account exists yet — add one in Banking, or pass bankAccountId to record this against a specific account.`,
      );
    }
    return matching[0];
  }

  // Public so PaymentService can confirm the money has somewhere to land
  // BEFORE it writes anything — otherwise a missing bank account would
  // fail the request after the payment record and the paid status were
  // already saved, leaving the invoice settled with no cash movement and
  // no "Record payment" action left to retry from.
  async assertPaymentAccount(
    tenantId: string,
    currency: string,
    bankAccountId?: string,
  ) {
    await this.pickBankAccount(tenantId, currency, bankAccountId);
  }

  // Trust and Fund accounts each need their own ring-fenced GL code;
  // everything else (Office, Special purpose) posts to the ordinary
  // operating account — same mapping BankTransactionService.create
  // already uses for a manually-entered bank transaction, so an
  // invoice payment and a bank-feed entry into the same account
  // always land on the same GL line.
  private bankGlAccountFor(account: { type?: string }) {
    if (account.type === BankAccountType.TRUST) return GL_ACCOUNTS.BANK_TRUST;
    if (account.type === BankAccountType.FUND) return GL_ACCOUNTS.BANK_FUND;
    return GL_ACCOUNTS.BANK_OPERATING;
  }

  private async nextRef(tenantId: Types.ObjectId): Promise<string> {
    const year = new Date().getFullYear();
    const count = await this.model.countDocuments({
      tenantId,
      ref: new RegExp(`^INV-${year}-`),
    });
    return `INV-${year}-${String(count + 100)}`;
  }

  // subtotal is always derived from lines — never trusted as a
  // separately-entered number that could disagree with what the
  // lines actually add up to.
  computeTotals(inv: any) {
    const subtotal = inv.lines.reduce(
      (s: number, l: any) => s + l.qty * l.unit,
      0,
    );
    const net = subtotal - inv.discount;
    const vat = (net * inv.vatRate) / 100;
    const wht = (net * inv.whtRate) / 100;
    return {
      subtotal,
      net,
      vat,
      wht,
      gross: net + vat,
      payable: net + vat - wht,
    };
  }

  private normalize(inv: any) {
    return { ...inv, ...this.computeTotals(inv) };
  }

  async getAll(
    tenantId: string,
    filters: {
      mandateId?: string;
      clientUserId?: string;
      stage?: InvoiceStage;
    } = {},
  ) {
    const query: any = { tenantId: new Types.ObjectId(tenantId) };
    if (filters.mandateId)
      query.mandateId = new Types.ObjectId(filters.mandateId);
    if (filters.clientUserId)
      query.clientUserId = new Types.ObjectId(filters.clientUserId);
    if (filters.stage) query.stage = filters.stage;
    const rows = await this.model.find(query).sort({ createdAt: -1 }).lean();
    return rows.map((i) => this.normalize(i));
  }

  async getById(tenantId: string, id: string) {
    const i = await this.model
      .findOne({ _id: id, tenantId: new Types.ObjectId(tenantId) })
      .lean();
    if (!i) throw new NotFoundException('Invoice not found');
    return this.normalize(i);
  }

  private async getRawDoc(tenantId: string, id: string) {
    const i = await this.model.findOne({
      _id: id,
      tenantId: new Types.ObjectId(tenantId),
    });
    if (!i) throw new NotFoundException('Invoice not found');
    return i;
  }

  // Client and mandate are always resolved from the real Mandate
  // record, not trusted from the caller — an invoice is a financial
  // document, and getting the billed party wrong is a meaningfully
  // worse failure mode here than it is on, say, a Task's denormalized
  // mandate name.
  async create(tenantId: string, dto: CreateInvoiceDto) {
    await this.requirePaymentDetails(tenantId);
    const mandate: any = await this.mandateService.getById(
      tenantId,
      dto.mandateId,
    );
    const tId = new Types.ObjectId(tenantId);
    const ref = await this.nextRef(tId);
    const created = await this.model.create({
      tenantId: tId,
      ref,
      clientUserId: new Types.ObjectId(mandate.clientUserId),
      clientName: mandate.clientName,
      mandateId: new Types.ObjectId(dto.mandateId),
      mandateName: mandate.name,
      currency: dto.currency ?? 'USD',
      vatRate: dto.vatRate ?? (await this.defaultVatRate(tenantId)),
      whtRate: dto.whtRate ?? 0,
      discount: dto.discount ?? 0,
      model: dto.model,
      issuedOn: new Date(),
      dueOn: new Date(dto.dueOn),
      proforma: dto.proforma ?? false,
      lines: dto.lines,
    });
    return this.normalize(created.toObject());
  }

  // The real WIP → invoice connection. Only Unbilled or Approved-for-
  // billing entries are invoiceable — Written off entries are worth
  // nothing and Held entries are deliberately paused, so both are
  // rejected here rather than silently invoiced anyway. A written-
  // down entry is billed at its reduced value, not its original
  // hours*rate, since that's what billing actually decided it's worth.
  // The real WIP → invoice connection, for both halves of what "work
  // in progress" means: time entries and rechargeable disbursements.
  // Only Unbilled or Approved-for-billing time entries are
  // invoiceable — Written off entries are worth nothing and Held
  // entries are deliberately paused, so both are rejected here
  // rather than silently invoiced anyway. A written-down entry is
  // billed at its reduced value, not its original hours*rate, since
  // that's what billing actually decided it's worth. Disbursements
  // need no such review stage — an approved, rechargeable claim is
  // simply invoiced at its real amount.
  async createFromWip(tenantId: string, dto: CreateInvoiceFromWipDto) {
    await this.requirePaymentDetails(tenantId);
    const mandate: any = await this.mandateService.getById(
      tenantId,
      dto.mandateId,
    );
    const timeEntryIds = dto.timeEntryIds ?? [];
    const disbursementIds = dto.expenseClaimIds ?? [];

    const entries = await Promise.all(
      timeEntryIds.map((id) => this.timeEntryService.getById(tenantId, id)),
    );
    const notInvoiceable = entries.filter(
      (e: any) =>
        String(e.mandateId) !== dto.mandateId ||
        e.invoiceId ||
        [WipBillingStatus.WRITTEN_OFF, WipBillingStatus.HELD].includes(
          e.billingStatus,
        ),
    );
    if (notInvoiceable.length) {
      throw new BadRequestException(
        'One or more selected time entries are not invoiceable (wrong mandate, already invoiced, written off, or held)',
      );
    }

    const disbursements = disbursementIds.length
      ? await this.expenseClaimService.getRechargeableRegister(
          tenantId,
          dto.mandateId,
        )
      : [];
    const selectedDisbursements = disbursements.filter((d: any) =>
      disbursementIds.includes(String(d._id)),
    );
    if (selectedDisbursements.length !== disbursementIds.length) {
      throw new BadRequestException(
        'One or more selected disbursements are not invoiceable (wrong mandate, already invoiced, or not an approved rechargeable claim)',
      );
    }

    if (!timeEntryIds.length && !disbursementIds.length) {
      throw new BadRequestException(
        'Select at least one time entry or disbursement',
      );
    }

    // Multi-currency rate cards mean selected WIP entries can each
    // carry their own real currency (set from the employee's rate
    // card at the time the hours were logged). An invoice is still
    // one document in one currency (matching Invoice.currency /
    // Quote.currency elsewhere in Finance), so a mixed-currency
    // selection is rejected outright rather than silently summing
    // incompatible numbers together — the tenant re-selects per
    // currency and issues one invoice per currency instead.
    const selectionCurrencies = new Set<string>([
      ...entries.map((e: any) => (e.currency || 'USD').toUpperCase()),
      ...selectedDisbursements.map((d: any) =>
        (d.currency || 'USD').toUpperCase(),
      ),
    ]);
    if (selectionCurrencies.size > 1) {
      throw new BadRequestException(
        `Selected WIP entries span more than one currency (${[...selectionCurrencies].join(', ')}) — invoice each currency separately.`,
      );
    }
    const wipCurrency = [...selectionCurrencies][0];
    if (
      dto.currency &&
      wipCurrency &&
      dto.currency.toUpperCase() !== wipCurrency
    ) {
      throw new BadRequestException(
        `Requested invoice currency (${dto.currency}) doesn't match the selected WIP entries' currency (${wipCurrency}).`,
      );
    }
    const invoiceCurrency = wipCurrency || dto.currency || 'USD';

    const timeLines = entries.map((e: any) => {
      const isWrittenDown = e.billingStatus === WipBillingStatus.WRITTEN_DOWN;
      return {
        description: `${e.taskTitle}${e.narrative ? ` — ${e.narrative}` : ''} (${e.member}, ${e.hours}h)`,
        qty: 1,
        unit: isWrittenDown ? e.writtenDownAmount : e.hours * e.rate,
        timeEntryId: e._id,
      };
    });
    const disbursementLines = selectedDisbursements.map((d: any) => ({
      description: `Disbursement — ${d.description}`,
      qty: 1,
      unit: d.amount,
      timeEntryId: null,
    }));

    const tId = new Types.ObjectId(tenantId);
    const ref = await this.nextRef(tId);
    const created = await this.model.create({
      tenantId: tId,
      ref,
      clientUserId: new Types.ObjectId(mandate.clientUserId),
      clientName: mandate.clientName,
      mandateId: new Types.ObjectId(dto.mandateId),
      mandateName: mandate.name,
      currency: invoiceCurrency,
      vatRate: dto.vatRate ?? (await this.defaultVatRate(tenantId)),
      whtRate: dto.whtRate ?? 0,
      discount: 0,
      model: 'Time & materials',
      issuedOn: new Date(),
      dueOn: new Date(dto.dueOn),
      lines: [...timeLines, ...disbursementLines],
    });

    if (timeEntryIds.length) {
      await this.timeEntryService.markInvoiced(
        tenantId,
        timeEntryIds,
        String(created._id),
      );
    }
    if (disbursementIds.length) {
      await this.expenseClaimService.markInvoiced(
        tenantId,
        disbursementIds,
        String(created._id),
      );
    }

    return this.normalize(created.toObject());
  }

  private async transition(
    tenantId: string,
    id: string,
    from: InvoiceStage[],
    to: InvoiceStage,
  ) {
    const i = await this.getRawDoc(tenantId, id);
    if (!from.includes(i.stage)) {
      throw new BadRequestException(
        `Can't move from ${i.stage} to ${to} directly`,
      );
    }
    i.stage = to;
    await i.save();
    return this.normalize(i.toObject());
  }

  async submitForReview(tenantId: string, id: string) {
    return this.transition(
      tenantId,
      id,
      [InvoiceStage.DRAFT],
      InvoiceStage.IN_REVIEW,
    );
  }

  async approve(tenantId: string, id: string) {
    return this.transition(
      tenantId,
      id,
      [InvoiceStage.IN_REVIEW],
      InvoiceStage.APPROVED,
    );
  }

  // This is the actual delivery to the client — a real email, not
  // just a stage flip. Self-contained with line items and totals in
  // the email body, since there's no client-facing invoice view in
  // the portal yet to link to. If the send fails the stage change
  // still stands; the tenant sees the invoice at Sent and can
  // manually follow up rather than the whole action failing silently.
  async send(tenantId: string, id: string) {
    const invoice = await this.transition(
      tenantId,
      id,
      [InvoiceStage.APPROVED],
      InvoiceStage.SENT,
    );

    // Real double-entry posting — this is the actual "Sales" source
    // in the general ledger, not a separate figure the ledger
    // trusts on faith. Dr AR for the full payable, Cr Revenue for
    // net, Cr VAT payable for the VAT component if any.
    const glLines: Parameters<GlPostingService['post']>[1] = [
      {
        date: new Date(invoice.issuedOn),
        ref: invoice.ref,
        description: `${invoice.clientName} — ${invoice.mandateName}`,
        accountCode: GL_ACCOUNTS.ACCOUNTS_RECEIVABLE.code,
        accountName: GL_ACCOUNTS.ACCOUNTS_RECEIVABLE.name,
        source: GlSource.SALES,
        debit: invoice.payable,
        sourceId: invoice._id,
      },
      {
        date: new Date(invoice.issuedOn),
        ref: invoice.ref,
        description: `${invoice.clientName} — accounts receivable`,
        accountCode: GL_ACCOUNTS.REVENUE.code,
        accountName: GL_ACCOUNTS.REVENUE.name,
        source: GlSource.SALES,
        credit: invoice.net,
        sourceId: invoice._id,
      },
    ];
    if (invoice.vat > 0) {
      glLines.push({
        date: new Date(invoice.issuedOn),
        ref: invoice.ref,
        description: `${invoice.clientName} — VAT`,
        accountCode: GL_ACCOUNTS.VAT_PAYABLE.code,
        accountName: GL_ACCOUNTS.VAT_PAYABLE.name,
        source: GlSource.SALES,
        credit: invoice.vat,
        sourceId: invoice._id,
      });
    }
    await this.glPostingService.post(tenantId, glLines, invoice.currency);

    // The client-receipt side of the single WHT source of truth —
    // this invoice doesn't compute its own separate WHT figure
    // beyond what's already in computeTotals; it just records that
    // real event in the one real register.
    if (invoice.whtRate > 0) {
      await this.whtService.record(tenantId, {
        direction: WhtDirection.CLIENT_RECEIPT,
        counterparty: invoice.clientName,
        sourceRef: invoice.ref,
        sourceId: invoice._id,
        gross: invoice.net,
        rate: invoice.whtRate,
      });
    }

    const client = await this.userModel.findById(invoice.clientUserId).lean();
    if (client?.email) {
      await this.emailService
        .sendInvoiceEmail({
          to: client.email,
          clientName: invoice.clientName,
          ref: invoice.ref,
          mandateName: invoice.mandateName,
          lines: invoice.lines.map((l: any) => ({
            description: l.description,
            qty: l.qty,
            unit: l.unit,
          })),
          currency: invoice.currency,
          net: invoice.net,
          vat: invoice.vat,
          vatRate: invoice.vatRate,
          wht: invoice.wht,
          whtRate: invoice.whtRate,
          payable: invoice.payable,
          dueOn: new Date(invoice.dueOn),
          issuedOn: new Date(invoice.issuedOn),
        })
        .catch(() => undefined);
    }

    this.eventEmitter.emit('client.invoice.sent', {
      tenantId,
      clientUserId: String(invoice.clientUserId),
      invoiceId: String(invoice._id),
      ref: invoice.ref,
      amount: invoice.payable,
      currency: invoice.currency,
    });

    return invoice;
  }

  // Real PDF, same tenant-branding convention Quote and Purchase
  // Order PDFs already use — the firm's own logo/name, never the
  // platform's. Called both by the tenant-facing download endpoint
  // and by ClientInvoiceService.downloadMyInvoicePdf for the client
  // portal — one real PDF, not two separately maintained renderers.
  // Includes real payment details matching the invoice's currency,
  // so a client reading the PDF alone (not just the portal) still
  // knows where to send money.
  async generatePdf(tenantId: string, id: string): Promise<Buffer> {
    const i = await this.getRawDoc(tenantId, id);
    const totals = this.computeTotals(i.toObject());
    const branding = await this.settingsService.getBranding(tenantId);
    const invoicing = await this.settingsService.getSection(
      tenantId,
      'invoicing',
    );
    const remittanceAccounts = await this.getRemittanceAccountsFor(
      tenantId,
      i.currency,
    );

    return buildInvoicePdf({
      ref: i.ref,
      clientName: i.clientName,
      mandateName: i.mandateName,
      isPaid: i.stage === 'Paid',
      lines: i.lines.map((l: any) => ({
        description: l.description,
        qty: l.qty,
        unit: l.unit,
      })),
      currency: i.currency,
      net: totals.net,
      vat: totals.vat,
      vatRate: i.vatRate,
      wht: totals.wht,
      whtRate: i.whtRate,
      payable: totals.payable,
      issuedOn: i.issuedOn,
      dueOn: i.dueOn,
      firmName: branding.companyName,
      firmAddressLines: branding.addressLines,
      logoDataUrl: branding.logoDataUrl,
      branding,
      footerNote: invoicing.invoiceFooter || undefined,
      isDraft: i.stage === 'Draft',
      remittanceAccounts: remittanceAccounts.map((a: any) => ({
        accountName: a.accountName,
        bankName: a.bankName,
        accountNumber: a.accountNumber,
        currency: a.currency,
        branchCode: a.branchCode || undefined,
        swiftCode: a.swiftCode || undefined,
      })),
    });
  }

  // The actual writer of the client's claim — called by
  // ClientInvoiceService.markStatus after it's confirmed the client
  // genuinely owns this invoice. Records the claim and nothing more:
  // no stage change, no paidAmount change, no GL posting. Those only
  // happen when the tenant takes their own real confirming action.
  async setClientAction(
    tenantId: string,
    id: string,
    action: ClientInvoiceAction,
    note: string | null,
    proofOfPaymentFile?: Express.Multer.File | null,
  ) {
    const i = await this.getRawDoc(tenantId, id);
    i.clientAction = action;
    i.clientActionAt = new Date();
    i.clientActionNote = note;
    if (proofOfPaymentFile) {
      // Real file, real proof — replaces any earlier attempt's
      // file on disk rather than leaving orphaned uploads behind.
      if (
        i.proofOfPaymentFilePath &&
        fs.existsSync(resolveStoredPath(i.proofOfPaymentFilePath))
      ) {
        fs.unlinkSync(resolveStoredPath(i.proofOfPaymentFilePath));
      }
      i.proofOfPaymentUrl = toFileUrl(proofOfPaymentFile.path);
      i.proofOfPaymentFileName = proofOfPaymentFile.originalname;
      i.proofOfPaymentMimeType = proofOfPaymentFile.mimetype;
      i.proofOfPaymentFilePath = proofOfPaymentFile.path;
    }
    await i.save();
    return this.normalize(i.toObject());
  }

  // Tenant clears a client's claim without it having been a real
  // payment — the claim was premature, mistaken, or already
  // resolved another way (e.g. a written-off dispute). A real,
  // separate action from applyPayment's own automatic clearing.
  async dismissClientAction(tenantId: string, id: string) {
    const i = await this.getRawDoc(tenantId, id);
    i.clientAction = null;
    i.clientActionAt = null;
    i.clientActionNote = null;
    if (
      i.proofOfPaymentFilePath &&
      fs.existsSync(resolveStoredPath(i.proofOfPaymentFilePath))
    ) {
      fs.unlinkSync(resolveStoredPath(i.proofOfPaymentFilePath));
    }
    i.proofOfPaymentUrl = null;
    i.proofOfPaymentFileName = null;
    i.proofOfPaymentMimeType = null;
    i.proofOfPaymentFilePath = null;
    await i.save();
    return this.normalize(i.toObject());
  }

  // Called by EbmService.resync — the only writer of this field, so
  // the real sync state lives in one place. No receipt number here
  // any more: that's only ever captured manually, via setEbmReceipt,
  // against the real physical/EBM receipt once the tenant has it.
  async setEbmStatus(tenantId: string, id: string, status: EbmStatus) {
    const i = await this.getRawDoc(tenantId, id);
    i.ebmStatus = status;
    await i.save();
    return this.normalize(i.toObject());
  }

  // Called by EbmService.updateReceipt — the real receipt number the
  // tenant reads off the physical EBM device/slip, optionally with a
  // photo or scan of it as evidence. Recording a real receipt number
  // is itself confirmation the document was actually issued, so this
  // also marks the invoice Synced.
  async setEbmReceipt(
    tenantId: string,
    id: string,
    receiptNumber: string,
    file?: Express.Multer.File | null,
  ) {
    const i = await this.getRawDoc(tenantId, id);
    i.ebmReceiptNumber = receiptNumber;
    i.ebmStatus = EbmStatus.SYNCED;
    if (file) {
      if (
        i.ebmReceiptFilePath &&
        fs.existsSync(resolveStoredPath(i.ebmReceiptFilePath))
      ) {
        fs.unlinkSync(resolveStoredPath(i.ebmReceiptFilePath));
      }
      i.ebmReceiptFileUrl = toFileUrl(file.path);
      i.ebmReceiptFileName = file.originalname;
      i.ebmReceiptMimeType = file.mimetype;
      i.ebmReceiptFilePath = file.path;
    }
    await i.save();
    return this.normalize(i.toObject());
  }

  // Called by EbmService.deleteReceipt. There's no standalone EBM
  // record to delete — the reconciliation row is derived live off this
  // invoice — so "delete" clears the manually-recorded receipt number
  // and attached file/evidence, removes the file from disk if present,
  // and reverts the document back to Pending so it can be re-entered.
  async clearEbmReceipt(tenantId: string, id: string) {
    const i = await this.getRawDoc(tenantId, id);
    if (
      i.ebmReceiptFilePath &&
      fs.existsSync(resolveStoredPath(i.ebmReceiptFilePath))
    ) {
      fs.unlinkSync(resolveStoredPath(i.ebmReceiptFilePath));
    }
    i.ebmReceiptNumber = '';
    i.ebmReceiptFileUrl = null;
    i.ebmReceiptFileName = null;
    i.ebmReceiptMimeType = null;
    i.ebmReceiptFilePath = null;
    i.ebmStatus = EbmStatus.PENDING;
    await i.save();
    return this.normalize(i.toObject());
  }

  // Internal — used by PaymentService after recording a real payment,
  // so the stage always reflects the real running paidAmount. Also
  // where the money side of that payment becomes real: a
  // BankTransaction is created against whichever of the tenant's own
  // bank accounts matches the invoice's currency (or bankAccountId,
  // if the tenant is overriding that), so the payment shows up in
  // Banking's transaction feed and that account's live balance —
  // not just a GL line no other screen in the app ever surfaces.
  async applyPayment(
    tenantId: string,
    id: string,
    amount: number,
    bankAccountId?: string,
  ) {
    const i = await this.getRawDoc(tenantId, id);
    // Resolve the destination account first: if there isn't one, the
    // request fails here with the invoice untouched.
    const account = await this.pickBankAccount(
      tenantId,
      i.currency,
      bankAccountId,
    );
    const totals = this.computeTotals(i.toObject());
    i.paidAmount = i.paidAmount + amount;
    i.stage =
      i.paidAmount >= totals.payable
        ? InvoiceStage.PAID
        : InvoiceStage.PART_PAID;
    // The client's "I've paid" claim has now been genuinely verified
    // by a real recorded payment — clear it rather than leave a
    // stale flag sitting on an invoice that's actually settled.
    if (
      i.stage === InvoiceStage.PAID &&
      i.clientAction === ClientInvoiceAction.PAID
    ) {
      i.clientAction = null;
      i.clientActionAt = null;
      i.clientActionNote = null;
    }
    await i.save();

    const bankGlAccount = this.bankGlAccountFor(account);

    const bankTx = await this.bankTransactionModel.create({
      tenantId: new Types.ObjectId(tenantId),
      accountId: account._id,
      date: new Date(),
      description: `${i.clientName} — ${i.ref} payment received`,
      // Positive = inflow, matching every other BankTransaction —
      // this is real money landing in a real account, not a GL-only
      // figure the Banking screen would never otherwise see.
      amount,
      currency: account.currency,
      status: TxStatus.MATCHED,
      linkType: TxLinkType.INVOICE_PAYMENT,
      linkId: i._id,
      linkLabel: i.ref,
    });

    await this.glPostingService.post(
      tenantId,
      [
        {
          date: new Date(),
          ref: i.ref,
          description: `${i.clientName} — payment received`,
          accountCode: bankGlAccount.code,
          accountName: bankGlAccount.name,
          source: GlSource.BANKING,
          debit: amount,
          sourceId: bankTx._id,
        },
        {
          date: new Date(),
          ref: i.ref,
          description: `${i.clientName} — AR cleared`,
          accountCode: GL_ACCOUNTS.ACCOUNTS_RECEIVABLE.code,
          accountName: GL_ACCOUNTS.ACCOUNTS_RECEIVABLE.name,
          source: GlSource.BANKING,
          credit: amount,
          sourceId: i._id,
        },
      ],
      i.currency,
    );

    this.eventEmitter.emit('client.invoice.paid', {
      tenantId,
      clientUserId: String(i.clientUserId),
      invoiceId: String(i._id),
      ref: i.ref,
      amount,
      currency: i.currency,
    });
    this.eventEmitter.emit('tenant.invoice.paid', {
      tenantId,
      clientUserId: String(i.clientUserId),
      clientName: i.clientName,
      invoiceId: String(i._id),
      ref: i.ref,
      amount,
      currency: i.currency,
    });

    return this.normalize(i.toObject());
  }

  // Real settlement path for a bank-feed transaction matched directly
  // to an invoice (BankTransactionService.match) — the counterpart to
  // applyPayment() for the "Record payment" button. The difference:
  // that bank transaction already exists and already posted its own
  // cash-side GL entry the moment it was recorded, so this doesn't
  // create a second BankTransaction or post a fresh Dr Bank/Cr AR
  // pair (that would double the cash movement). BankTransactionService
  // handles correcting the GL after calling this, by reclassifying
  // that transaction's contra leg onto Accounts receivable — this
  // method only updates the invoice's own paid state, same
  // paidAmount/stage logic as applyPayment.
  async markPaidViaBankMatch(tenantId: string, id: string, amount: number) {
    const i = await this.getRawDoc(tenantId, id);
    const totals = this.computeTotals(i.toObject());
    i.paidAmount = i.paidAmount + amount;
    i.stage =
      i.paidAmount >= totals.payable
        ? InvoiceStage.PAID
        : InvoiceStage.PART_PAID;
    if (
      i.stage === InvoiceStage.PAID &&
      i.clientAction === ClientInvoiceAction.PAID
    ) {
      i.clientAction = null;
      i.clientActionAt = null;
      i.clientActionNote = null;
    }
    await i.save();

    this.eventEmitter.emit('client.invoice.paid', {
      tenantId,
      clientUserId: String(i.clientUserId),
      invoiceId: String(i._id),
      ref: i.ref,
      amount,
      currency: i.currency,
    });
    this.eventEmitter.emit('tenant.invoice.paid', {
      tenantId,
      clientUserId: String(i.clientUserId),
      clientName: i.clientName,
      invoiceId: String(i._id),
      ref: i.ref,
      amount,
      currency: i.currency,
    });

    return this.normalize(i.toObject());
  }

  // Same shape as getAll, but by a specific set of ids rather than
  // filters — one round trip for PaymentPlanService to resolve every
  // instalment invoice a plan (or a page of plans) points to, instead
  // of one query per instalment.
  async getByIds(tenantId: string, ids: string[]) {
    // Tolerant of a bad/missing id in the list (stale data, an
    // instalment created before invoiceId was populated, etc.) — one
    // malformed id shouldn't take down the whole lookup and crash
    // every caller (e.g. the payment plans list) with a BSONError.
    const validIds = ids.filter((id) => Types.ObjectId.isValid(id));
    if (!validIds.length) return [];
    const rows = await this.model
      .find({
        tenantId: new Types.ObjectId(tenantId),
        _id: { $in: validIds.map((id) => new Types.ObjectId(id)) },
      })
      .lean();
    return rows.map((i) => this.normalize(i));
  }

  // Cancelling reverses whatever GL impact the invoice already had —
  // if it was never sent, nothing was posted yet, so this is just a
  // stage flip; if it was Sent/Part Paid/Overdue, the exact mirror of
  // the Dr AR / Cr Revenue / Cr VAT posting `send()` made is posted
  // back dated today, so the ledger nets to zero rather than carrying
  // a phantom receivable. Blocked once real money has already moved
  // against it (paidAmount > 0) — that has to be resolved (refunded,
  // or the invoice written off) before it can be voided, rather than
  // silently losing track of cash the client actually sent. Used both
  // for a direct cancellation and, via PaymentPlanService, to void a
  // bulk invoice the moment it's replaced by a payment plan.
  async cancel(tenantId: string, id: string, reason: string) {
    const i = await this.getRawDoc(tenantId, id);
    if (
      [
        InvoiceStage.CANCELLED,
        InvoiceStage.WRITTEN_OFF,
        InvoiceStage.PAID,
      ].includes(i.stage)
    ) {
      throw new BadRequestException(
        `Can't cancel an invoice that's already ${i.stage}`,
      );
    }
    if (i.paidAmount > 0) {
      throw new BadRequestException(
        'This invoice has payments recorded against it — resolve or refund those before cancelling it',
      );
    }

    const wasPosted = [
      InvoiceStage.SENT,
      InvoiceStage.PART_PAID,
      InvoiceStage.OVERDUE,
    ].includes(i.stage);

    if (wasPosted) {
      const totals = this.computeTotals(i.toObject());
      const glLines: Parameters<GlPostingService['post']>[1] = [
        {
          date: new Date(),
          ref: i.ref,
          description: `${i.clientName} — cancellation reversal`,
          accountCode: GL_ACCOUNTS.ACCOUNTS_RECEIVABLE.code,
          accountName: GL_ACCOUNTS.ACCOUNTS_RECEIVABLE.name,
          source: GlSource.SALES,
          credit: totals.payable,
          sourceId: i._id,
        },
        {
          date: new Date(),
          ref: i.ref,
          description: `${i.clientName} — cancellation reversal`,
          accountCode: GL_ACCOUNTS.REVENUE.code,
          accountName: GL_ACCOUNTS.REVENUE.name,
          source: GlSource.SALES,
          debit: totals.net,
          sourceId: i._id,
        },
      ];
      if (totals.vat > 0) {
        glLines.push({
          date: new Date(),
          ref: i.ref,
          description: `${i.clientName} — cancellation reversal (VAT)`,
          accountCode: GL_ACCOUNTS.VAT_PAYABLE.code,
          accountName: GL_ACCOUNTS.VAT_PAYABLE.name,
          source: GlSource.SALES,
          debit: totals.vat,
          sourceId: i._id,
        });
      }
      await this.glPostingService.post(tenantId, glLines, i.currency);
    }

    i.stage = InvoiceStage.CANCELLED;
    i.cancelledReason = reason;
    i.cancelledAt = new Date();
    await i.save();
    return this.normalize(i.toObject());
  }

  // One Draft invoice per instalment, billed to the exact same
  // client/mandate as the bulk invoice it's replacing — created by
  // PaymentPlanService.create() right after that original invoice is
  // cancelled. vatRate/whtRate are zeroed rather than copied from the
  // original: the instalment amount the tenant enters in the payment
  // plan dialog is the flat amount the client owes for that
  // instalment, so re-applying tax on top of it would double-tax
  // money that was already accounted for once on the original.
  async createInstalmentInvoice(
    tenantId: string,
    opts: {
      original: any;
      due: string;
      amount: number;
      planId: Types.ObjectId;
      index: number;
      count: number;
    },
  ) {
    const tId = new Types.ObjectId(tenantId);
    const ref = await this.nextRef(tId);
    const created = await this.model.create({
      tenantId: tId,
      ref,
      clientUserId: new Types.ObjectId(opts.original.clientUserId),
      clientName: opts.original.clientName,
      mandateId: new Types.ObjectId(opts.original.mandateId),
      mandateName: opts.original.mandateName,
      currency: opts.original.currency,
      vatRate: 0,
      whtRate: 0,
      discount: 0,
      model: opts.original.model,
      issuedOn: new Date(opts.due),
      dueOn: new Date(opts.due),
      lines: [
        {
          description: `Instalment ${opts.index} of ${opts.count} — ${opts.original.ref}`,
          qty: 1,
          unit: opts.amount,
        },
      ],
      instalmentPlanId: opts.planId,
      instalmentIndex: opts.index,
      instalmentCount: opts.count,
    });
    return this.normalize(created.toObject());
  }

  // Writing off an invoice creates the third checkpoint of the real
  // write-off lifecycle — same WriteOff record type as a WIP write-
  // down or a credit note, not a separate concept.
  //
  // Unlike cancel(), this doesn't reverse Revenue/VAT — the service
  // was genuinely delivered and billed, the client just isn't going
  // to pay the outstanding part. So only the still-unpaid receivable
  // is cleared, against Bad debt expense (Dr 6900 / Cr 1200,
  // standard direct write-off treatment) — the revenue already
  // recognised at send() stays recognised. Without this posting the
  // AR debit from send() would sit on the books forever with nothing
  // to clear it, which is exactly what was making the trial balance
  // permanently unbalanced.
  async writeOff(
    tenantId: string,
    id: string,
    reason: string,
    approvedBy: string,
  ) {
    const i = await this.getRawDoc(tenantId, id);
    const totals = this.computeTotals(i.toObject());
    const outstanding = totals.payable - i.paidAmount;
    const wasPosted = [
      InvoiceStage.SENT,
      InvoiceStage.PART_PAID,
      InvoiceStage.OVERDUE,
    ].includes(i.stage);

    if (wasPosted && outstanding > 0) {
      await this.glPostingService.post(
        tenantId,
        [
          {
            date: new Date(),
            ref: i.ref,
            description: `${i.clientName} — written off`,
            accountCode: GL_ACCOUNTS.BAD_DEBT_EXPENSE.code,
            accountName: GL_ACCOUNTS.BAD_DEBT_EXPENSE.name,
            source: GlSource.SALES,
            debit: outstanding,
            sourceId: i._id,
          },
          {
            date: new Date(),
            ref: i.ref,
            description: `${i.clientName} — written off`,
            accountCode: GL_ACCOUNTS.ACCOUNTS_RECEIVABLE.code,
            accountName: GL_ACCOUNTS.ACCOUNTS_RECEIVABLE.name,
            source: GlSource.SALES,
            credit: outstanding,
            sourceId: i._id,
          },
        ],
        i.currency,
      );
    }

    i.stage = InvoiceStage.WRITTEN_OFF;
    i.writeOffReason = reason;
    await i.save();
    await this.writeOffService.record(tenantId, {
      stage: WriteOffStage.BAD_DEBT_WRITE_OFF,
      reference: i.ref,
      clientName: i.clientName,
      mandateName: i.mandateName,
      amount: outstanding,
      reason,
      approvedBy,
    });
    return this.normalize(i.toObject());
  }

  async addDunningEvent(tenantId: string, id: string, dto: AddDunningEventDto) {
    const i = await this.getRawDoc(tenantId, id);
    i.dunningLog.push({
      action: dto.action,
      by: dto.by,
      at: new Date(),
      note: dto.note ?? null,
    } as any);
    await i.save();
    return this.normalize(i.toObject());
  }

  async setDunningPaused(tenantId: string, id: string, paused: boolean) {
    const i = await this.getRawDoc(tenantId, id);
    i.dunningPaused = paused;
    await i.save();
    return this.normalize(i.toObject());
  }

  async markOpenedByClient(tenantId: string, id: string) {
    const i = await this.getRawDoc(tenantId, id);
    i.openedByClient = true;
    await i.save();
    return this.normalize(i.toObject());
  }
}

@Injectable()
export class PaymentService {
  constructor(
    @InjectModel(Payment.name)
    private readonly model: Model<PaymentDocument>,
    private readonly invoiceService: InvoiceService,
  ) {}

  private async nextRef(tenantId: Types.ObjectId): Promise<string> {
    const count = await this.model.countDocuments({ tenantId });
    return `PMT-${String(count + 101)}`;
  }

  async getAll(tenantId: string, invoiceId?: string) {
    const query: any = { tenantId: new Types.ObjectId(tenantId) };
    if (invoiceId) query.invoiceId = new Types.ObjectId(invoiceId);
    return this.model.find(query).sort({ at: -1 }).lean();
  }

  // Defaults to the full remaining balance if no amount is given —
  // that's the common case (a client pays what they owe), with a
  // specific amount available for genuine partial payments.
  async record(tenantId: string, invoiceId: string, dto: RecordPaymentDto) {
    const invoice: any = await this.invoiceService.getById(tenantId, invoiceId);
    const remaining = invoice.payable - invoice.paidAmount;
    const amount = dto.amount ?? remaining;

    // Nothing is written until the payment has a real account to land in.
    await this.invoiceService.assertPaymentAccount(
      tenantId,
      invoice.currency,
      dto.bankAccountId,
    );

    const tId = new Types.ObjectId(tenantId);
    const ref = await this.nextRef(tId);
    const created = await this.model.create({
      tenantId: tId,
      ref,
      invoiceId: new Types.ObjectId(invoiceId),
      clientName: invoice.clientName,
      amount,
      currency: invoice.currency,
      method: dto.method,
      matched: PaymentMatchStatus.MANUAL,
      at: new Date(),
    });

    await this.invoiceService.applyPayment(
      tenantId,
      invoiceId,
      amount,
      dto.bankAccountId,
    );
    return created.toObject();
  }
}

@Injectable()
export class PaymentPlanService {
  constructor(
    @InjectModel(PaymentPlan.name)
    private readonly model: Model<PaymentPlanDocument>,
    private readonly invoiceService: InvoiceService,
  ) {}

  // Attaches each instalment's real invoice (ref/stage/payable/
  // paidAmount) so the UI can show live status without an extra
  // round trip per instalment — one bulk lookup covering every plan
  // in the list, not one query per instalment.
  private async withInstalmentInvoices(tenantId: string, plans: any[]) {
    const ids = plans.flatMap((p) =>
      p.instalments.map((inst: any) => String(inst.invoiceId)),
    );
    const invoices = await this.invoiceService.getByIds(tenantId, ids);
    const byId = new Map(invoices.map((inv: any) => [String(inv._id), inv]));
    return plans.map((p) => ({
      ...p,
      instalments: p.instalments.map((inst: any) => ({
        ...inst,
        invoice: byId.get(String(inst.invoiceId)) ?? null,
      })),
    }));
  }

  async getAll(tenantId: string) {
    const plans = await this.model
      .find({ tenantId: new Types.ObjectId(tenantId) })
      .sort({ createdAt: -1 })
      .lean();
    return this.withInstalmentInvoices(tenantId, plans);
  }

  // Agreeing a payment plan replaces the bulk invoice outright: it's
  // cancelled (GL-reversed if it had already been sent) and one Draft
  // invoice is generated per instalment, dated on that instalment's
  // due date. Nothing is sent to the client yet — that happens once
  // the tenant approves the batch (see approveAll) and, from then on,
  // automatically on each instalment's own due date (see the
  // InstalmentAutoSendService cron). The instalments must add up to
  // exactly the invoice's outstanding balance — a plan that under- or
  // over-bills the client relative to what they actually owe is
  // almost certainly a typo, not intent.
  async create(tenantId: string, dto: CreatePaymentPlanDto) {
    if (!dto.instalments.length) {
      throw new BadRequestException(
        'A payment plan needs at least one instalment',
      );
    }
    const original: any = await this.invoiceService.getById(
      tenantId,
      dto.invoiceId,
    );
    const outstanding = original.payable - original.paidAmount;
    const planTotal = dto.instalments.reduce((s, i) => s + i.amount, 0);
    if (Math.round(planTotal * 100) !== Math.round(outstanding * 100)) {
      throw new BadRequestException(
        `Instalments must add up to the outstanding balance (${original.currency} ${outstanding.toFixed(2)}), got ${original.currency} ${planTotal.toFixed(2)}`,
      );
    }

    await this.invoiceService.cancel(
      tenantId,
      dto.invoiceId,
      `Replaced by a ${dto.instalments.length}-instalment payment plan`,
    );

    const plan = await this.model.create({
      tenantId: new Types.ObjectId(tenantId),
      invoiceId: new Types.ObjectId(dto.invoiceId),
      invoiceRef: original.ref,
      clientName: original.clientName,
      instalments: [],
    });

    const instalments = [];
    for (let idx = 0; idx < dto.instalments.length; idx++) {
      const inst = dto.instalments[idx];
      const instalmentInvoice =
        await this.invoiceService.createInstalmentInvoice(tenantId, {
          original,
          due: inst.due,
          amount: inst.amount,
          planId: plan._id,
          index: idx + 1,
          count: dto.instalments.length,
        });
      instalments.push({
        due: new Date(inst.due),
        amount: inst.amount,
        invoiceId: instalmentInvoice._id,
      });
    }

    plan.instalments = instalments as any;
    await plan.save();
    const [withInvoices] = await this.withInstalmentInvoices(tenantId, [
      plan.toObject(),
    ]);
    return withInvoices;
  }

  // The one-time sign-off the tenant asked not to have to repeat per
  // instalment: every Draft instalment invoice under this plan is
  // pushed through the normal submit → approve steps in one call.
  // Once approved, an instalment is picked up and sent automatically
  // by the cron when its due date arrives — no further clicks.
  async approveAll(tenantId: string, planId: string) {
    const plan = await this.model
      .findOne({ _id: planId, tenantId: new Types.ObjectId(tenantId) })
      .lean();
    if (!plan) throw new NotFoundException('Payment plan not found');

    for (const inst of plan.instalments as any[]) {
      const invoice: any = await this.invoiceService.getById(
        tenantId,
        String(inst.invoiceId),
      );
      if (invoice.stage === InvoiceStage.DRAFT) {
        await this.invoiceService.submitForReview(
          tenantId,
          String(inst.invoiceId),
        );
        await this.invoiceService.approve(tenantId, String(inst.invoiceId));
      }
    }

    const [withInvoices] = await this.withInstalmentInvoices(tenantId, [plan]);
    return withInvoices;
  }
}

// ── Client-facing — a thin layer over the real InvoiceService,
// scoped to exactly the invoices genuinely belonging to this
// client. Draft/In Review/Approved invoices aren't visible here —
// those are internal, not yet the client's business. Dunning log is
// stripped from what the client sees, same reasoning ticket
// internal notes are stripped for clients elsewhere in the app. ──

@Injectable()
export class ClientInvoiceService {
  constructor(private readonly invoiceService: InvoiceService) {}

  private readonly visibleStages = [
    'Sent',
    'Part Paid',
    'Paid',
    'Overdue',
    'Written Off',
  ];

  private sanitize(i: any) {
    const { dunningLog, ...rest } = i;
    return rest;
  }

  async getMyInvoices(tenantId: string, clientUserId: string) {
    const invoices = await this.invoiceService.getAll(tenantId, {
      clientUserId,
    });
    return invoices
      .filter((i: any) => this.visibleStages.includes(i.stage))
      .map((i) => this.sanitize(i));
  }

  private async getOwnedInvoice(
    tenantId: string,
    clientUserId: string,
    id: string,
  ) {
    const invoice: any = await this.invoiceService.getById(tenantId, id);
    if (String(invoice.clientUserId) !== clientUserId) {
      throw new ForbiddenException('This is not your invoice');
    }
    if (!this.visibleStages.includes(invoice.stage)) {
      throw new NotFoundException('Invoice not found');
    }
    return invoice;
  }

  async getMyInvoice(tenantId: string, clientUserId: string, id: string) {
    const invoice = await this.getOwnedInvoice(tenantId, clientUserId, id);
    // Real signal the tenant's credit control already relies on —
    // this is the one place it's genuinely set, when the client
    // actually opens their own invoice.
    if (!invoice.openedByClient) {
      await this.invoiceService.markOpenedByClient(tenantId, id);
    }
    // Same real accounts the PDF shows — one source, via the
    // injected InvoiceService, so the portal and the PDF never
    // disagree about which accounts to display.
    const remittanceAccounts =
      await this.invoiceService.getRemittanceAccountsFor(
        tenantId,
        invoice.currency,
      );
    return { ...this.sanitize(invoice), remittanceAccounts };
  }

  async downloadMyInvoicePdf(
    tenantId: string,
    clientUserId: string,
    id: string,
  ): Promise<{ buffer: Buffer; ref: string }> {
    const invoice = await this.getOwnedInvoice(tenantId, clientUserId, id);
    const buffer = await this.invoiceService.generatePdf(tenantId, id);
    return { buffer, ref: invoice.ref };
  }

  // The client's own claim — "I've paid" or "there's an issue" —
  // recorded as a real, timestamped signal the tenant sees and acts
  // on. Deliberately never touches stage, paidAmount, or the ledger;
  // only the tenant's own confirmation (via the real payment-
  // recording flow) does that.
  async markStatus(
    tenantId: string,
    clientUserId: string,
    id: string,
    dto: SetClientInvoiceStatusDto,
    proofOfPaymentFile?: Express.Multer.File | null,
  ) {
    await this.getOwnedInvoice(tenantId, clientUserId, id);
    return this.invoiceService.setClientAction(
      tenantId,
      id,
      dto.action,
      dto.note ?? null,
      proofOfPaymentFile,
    );
  }
}

// ── Remittance accounts — a small, real CRUD surface for the
// tenant's own bank details shown to clients on invoices and PDFs. ──

@Injectable()
export class RemittanceAccountService {
  constructor(
    @InjectModel(RemittanceAccount.name)
    private readonly model: Model<RemittanceAccountDocument>,
    private readonly settingsService: FinanceSettingsService,
  ) {}

  private log(
    tenantId: string,
    summary: string,
    actor?: { id: string; name: string },
  ) {
    if (!actor) return Promise.resolve();
    return this.settingsService.logEvent(tenantId, 'banking', summary, actor);
  }

  async getAll(tenantId: string) {
    return this.model
      .find({ tenantId: new Types.ObjectId(tenantId) })
      .sort({ isPrimary: -1, createdAt: -1 })
      .lean();
  }

  async create(
    tenantId: string,
    dto: CreateRemittanceAccountDto,
    actor?: { id: string; name: string },
  ) {
    const tid = new Types.ObjectId(tenantId);
    const hasAny = await this.model.exists({ tenantId: tid });
    const created = await this.model.create({
      tenantId: tid,
      accountName: dto.accountName,
      bankName: dto.bankName,
      accountNumber: dto.accountNumber,
      currency: dto.currency,
      branchCode: dto.branchCode ?? '',
      swiftCode: dto.swiftCode ?? '',
      description: dto.description ?? '',
      // The first account added is the primary one.
      isPrimary: !hasAny,
    });
    await this.log(
      tenantId,
      `added bank account: ${dto.bankName} (${dto.currency})`,
      actor,
    );
    return created.toObject();
  }

  private async getOwned(tenantId: string, id: string) {
    const a = await this.model.findOne({
      _id: id,
      tenantId: new Types.ObjectId(tenantId),
    });
    if (!a) throw new NotFoundException('Bank account not found');
    return a;
  }

  async update(
    tenantId: string,
    id: string,
    dto: Partial<CreateRemittanceAccountDto>,
    actor?: { id: string; name: string },
  ) {
    const a = await this.getOwned(tenantId, id);
    Object.assign(a, dto);
    await a.save();
    await this.log(
      tenantId,
      `updated bank account: ${a.bankName} (${a.currency})`,
      actor,
    );
    return a.toObject();
  }

  async setActive(
    tenantId: string,
    id: string,
    active: boolean,
    actor?: { id: string; name: string },
  ) {
    const a = await this.getOwned(tenantId, id);
    if (!active && a.isPrimary) {
      throw new BadRequestException(
        'This is the primary account. Make another account primary before deactivating it.',
      );
    }
    a.active = active;
    await a.save();
    await this.log(
      tenantId,
      `${active ? 'activated' : 'deactivated'} bank account: ${a.bankName} (${a.currency})`,
      actor,
    );
    return a.toObject();
  }

  // One primary per tenant — it is shown first on invoices and in the
  // client portal. An inactive account cannot be the primary one.
  async setPrimary(
    tenantId: string,
    id: string,
    actor?: { id: string; name: string },
  ) {
    const a = await this.getOwned(tenantId, id);
    if (!a.active)
      throw new BadRequestException(
        'Activate this account before making it the primary one.',
      );
    await this.model.updateMany(
      { tenantId: new Types.ObjectId(tenantId), _id: { $ne: a._id } },
      { $set: { isPrimary: false } },
    );
    a.isPrimary = true;
    await a.save();
    await this.log(
      tenantId,
      `set ${a.bankName} (${a.currency}) as the primary bank account`,
      actor,
    );
    return a.toObject();
  }
}
