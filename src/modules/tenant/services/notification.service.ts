import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { OnEvent } from '@nestjs/event-emitter';
import {
  TenantNotification,
  TenantNotificationDocument,
  TenantNotificationType,
  ClientProfileRecord,
  ClientProfileDocument,
} from '../schemas';
import { User, UserDocument } from '../../auth/schemas/user.schema';
import { Employee, EmployeeDocument } from '../../hr/schemas';
import { EmailService } from '../../../common/utils/mailing/email.service';

interface InvoicePaidEvent {
  tenantId: string;
  clientUserId: string;
  clientName: string;
  invoiceId: string;
  ref: string;
  amount: number;
  currency: string;
}
interface TicketClientRepliedEvent {
  tenantId: string;
  clientUserId: string;
  clientName: string;
  ticketId: string;
  ref: string;
  subject: string;
}
interface PlatformSupportUpdatedEvent {
  tenantId: string;
  recipientUserId: string;
  ticketId: string;
  ref: string;
  subject: string;
  status: string;
  escalated: boolean;
  kind: 'replied' | 'status';
}
interface TicketCreatedEvent {
  tenantId: string;
  clientUserId: string;
  clientName: string;
  ticketId: string;
  ref: string;
  subject: string;
}
interface ComplianceAlertEvent {
  tenantId: string;
  clientUserId: string | null;
  alertId: string;
  title: string;
  severity: string;
}
interface DocumentSignedEvent {
  tenantId: string;
  clientUserId: string | null;
  contractId: string;
  title: string;
  signerName: string;
  origin?: 'crm' | 'kyc_onboarding';
}
interface ContractCommentedEvent {
  tenantId: string;
  clientUserId: string;
  contractId: string;
  title: string;
  message: string;
  origin?: 'crm' | 'kyc_onboarding';
}
interface OnboardingSubmittedEvent {
  tenantId: string;
  clientUserId: string;
  clientName: string;
}
interface ProbationStartedEvent {
  tenantId: string;
  employeeId: string;
  probationEndDate: Date;
}
interface EmployeeResignationSubmittedEvent {
  tenantId: string;
  employeeId: string;
  employeeName: string;
  lastWorkingDay: Date;
}
interface AuditDocumentRequestedEvent {
  tenantId: string;
  employeeUserId: string;
  auditName: string;
  description: string;
  dueDate: string;
}
interface AuditDocumentSubmittedEvent {
  tenantId: string;
  recipientUserId: string;
  auditName: string;
  requestDescription: string;
  submittedBy: string;
}
interface AuditDocumentDisputedEvent {
  tenantId: string;
  recipientUserId: string;
  auditName: string;
  requestDescription: string;
  reason: string;
}
interface AuditDocumentResolvedEvent {
  tenantId: string;
  employeeUserId: string;
  auditName: string;
  requestDescription: string;
}
interface BoardPackDocumentRequestedEvent {
  tenantId: string;
  employeeUserId: string;
  meetingTitle: string;
  docName: string;
  dueDate: string | null;
}
interface BoardPackDocumentSubmittedEvent {
  tenantId: string;
  recipientUserId: string;
  meetingTitle: string;
  docName: string;
  uploadedBy: string;
}

@Injectable()
export class TenantNotificationService {
  constructor(
    @InjectModel(TenantNotification.name)
    private readonly model: Model<TenantNotificationDocument>,
    @InjectModel(ClientProfileRecord.name)
    private readonly profileModel: Model<ClientProfileDocument>,
    @InjectModel(User.name)
    private readonly userModel: Model<UserDocument>,
    @InjectModel(Employee.name)
    private readonly employeeModel: Model<EmployeeDocument>,
    private readonly mailService: EmailService,
  ) {}

  // ── Real recipient resolution — the client's actual assigned
  // relationship owner where one is set, falling back to the real
  // tenant owner account. Never a broadcast-to-everyone default. ──
  private async resolveRecipient(
    tenantId: string,
    clientUserId: string | null,
  ): Promise<string> {
    if (clientUserId) {
      const profile = await this.profileModel
        .findOne({ userId: new Types.ObjectId(clientUserId) })
        .select('assignedTo')
        .lean();
      if (profile?.assignedTo) return String(profile.assignedTo);
    }
    return tenantId;
  }

  // ── Real creation — only ever called internally, by the event
  // listeners below reacting to something that actually happened.
  // skipEmail is only true for events that already send their own
  // real email elsewhere, to avoid a duplicate. ──
  private async create(
    tenantId: string,
    recipientUserId: string,
    type: TenantNotificationType,
    title: string,
    description = '',
    link: string | null = null,
    skipEmail = false,
  ) {
    let emailSent = false;

    if (!skipEmail) {
      try {
        const recipient = await this.userModel
          .findById(recipientUserId)
          .select('email firstName')
          .lean();
        if (recipient?.email) {
          await this.mailService.sendTenantNotification({
            to: recipient.email,
            firstName: recipient.firstName ?? 'there',
            title,
            description,
            link,
            appUrl: process.env.TENANT_APP_URL || '',
          });
          emailSent = true;
        }
      } catch (err) {
        // Log but never let email failure stop the in-app record
        // from being created — the person should still see it here.
        console.error('Failed to send tenant notification email:', err);
      }
    }

    return this.model.create({
      tenantId: new Types.ObjectId(tenantId),
      recipientUserId: new Types.ObjectId(recipientUserId),
      type,
      title,
      description,
      link,
      emailSent,
    });
  }

  // ── Tenant-facing reads/actions ──────────────────────────────
  async getMyNotifications(recipientUserId: string) {
    return this.model
      .find({ recipientUserId: new Types.ObjectId(recipientUserId) })
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();
  }

  async getUnreadCount(recipientUserId: string) {
    const count = await this.model.countDocuments({
      recipientUserId: new Types.ObjectId(recipientUserId),
      read: false,
    });
    return { count };
  }

  async markRead(recipientUserId: string, id: string) {
    const notif = await this.model.findOne({
      _id: id,
      recipientUserId: new Types.ObjectId(recipientUserId),
    });
    if (!notif) throw new NotFoundException('Notification not found');
    if (!notif.read) {
      notif.read = true;
      notif.readAt = new Date();
      await notif.save();
    }
    return notif.toObject();
  }

  async markAllRead(recipientUserId: string) {
    const now = new Date();
    await this.model.updateMany(
      { recipientUserId: new Types.ObjectId(recipientUserId), read: false },
      { $set: { read: true, readAt: now } },
    );
    return { marked: true };
  }

  // ═══════════════════════════════════════════════════════════
  // EVENT LISTENERS — the only place notifications get created.
  // Each one reacts to a real action already happening elsewhere
  // in the app; none of this is speculative or invented data.
  // ═══════════════════════════════════════════════════════════

  @OnEvent('tenant.invoice.paid')
  async onInvoicePaid(e: InvoicePaidEvent) {
    const recipient = await this.resolveRecipient(e.tenantId, e.clientUserId);
    await this.create(
      e.tenantId,
      recipient,
      TenantNotificationType.INVOICE,
      `Payment received — Invoice ${e.ref}`,
      `${e.clientName} paid ${e.currency} ${e.amount.toLocaleString()} for Invoice ${e.ref}.`,
      '/finance/invoicing',
    );
  }

  @OnEvent('tenant.ticket.client_replied')
  async onTicketClientReplied(e: TicketClientRepliedEvent) {
    const recipient = await this.resolveRecipient(e.tenantId, e.clientUserId);
    await this.create(
      e.tenantId,
      recipient,
      TenantNotificationType.TICKET,
      `${e.clientName} replied — Ticket ${e.ref}`,
      e.subject,
      '/crm/service-desk',
    );
  }

  // The platform team (Super Admin) answered, or moved, a ticket the tenant
  // raised — tell the person who raised it. An escalated client ticket links
  // to the service desk, where the thread sits beside the client's ticket.
  @OnEvent('platform.support.updated')
  async onPlatformSupportUpdated(e: PlatformSupportUpdatedEvent) {
    await this.create(
      e.tenantId,
      e.recipientUserId,
      TenantNotificationType.TICKET,
      e.kind === 'replied'
        ? `Platform support replied — ${e.ref}`
        : `Platform support: ${e.ref} is now ${e.status}`,
      e.subject,
      e.escalated ? '/crm/service-desk' : '/support',
    );
  }

  @OnEvent('tenant.ticket.created')
  async onTicketCreated(e: TicketCreatedEvent) {
    const recipient = await this.resolveRecipient(e.tenantId, e.clientUserId);
    await this.create(
      e.tenantId,
      recipient,
      TenantNotificationType.TICKET,
      `New ticket from ${e.clientName} — ${e.ref}`,
      e.subject,
      '/crm/service-desk',
    );
  }

  @OnEvent('tenant.compliance.alert_created')
  async onComplianceAlertCreated(e: ComplianceAlertEvent) {
    const recipient = await this.resolveRecipient(e.tenantId, e.clientUserId);
    await this.create(
      e.tenantId,
      recipient,
      TenantNotificationType.COMPLIANCE,
      `New compliance alert (${e.severity})`,
      e.title,
      '/aml/transaction-monitoring',
    );
  }

  @OnEvent('tenant.document.signed_by_counterparty')
  async onDocumentSigned(e: DocumentSignedEvent) {
    const recipient = await this.resolveRecipient(e.tenantId, e.clientUserId);
    await this.create(
      e.tenantId,
      recipient,
      TenantNotificationType.DOCUMENT,
      `${e.signerName} signed — ${e.title}`,
      `Ready for your countersignature to finalise the document.`,
      e.origin === 'kyc_onboarding' ? '/clients/onboarding' : '/crm/contracts',
    );
  }

  @OnEvent('tenant.contract.client_commented')
  async onContractClientCommented(e: ContractCommentedEvent) {
    const recipient = await this.resolveRecipient(e.tenantId, e.clientUserId);
    await this.create(
      e.tenantId,
      recipient,
      TenantNotificationType.DOCUMENT,
      `New comment on ${e.title}`,
      e.message,
      e.origin === 'kyc_onboarding' ? '/clients/onboarding' : '/crm/contracts',
    );
  }

  @OnEvent('tenant.onboarding.submitted')
  async onOnboardingSubmitted(e: OnboardingSubmittedEvent) {
    const recipient = await this.resolveRecipient(e.tenantId, e.clientUserId);
    // Real email for this one already sent directly from
    // OnboardingService — skip a second email here.
    await this.create(
      e.tenantId,
      recipient,
      TenantNotificationType.ONBOARDING,
      'New KYC form submitted',
      `${e.clientName} submitted their onboarding form and is ready for review.`,
      `/clients/onboarding/${e.clientUserId}`,
      true,
    );
  }

  @OnEvent('tenant.kyc_update.submitted')
  async onKycUpdateSubmitted(e: {
    tenantId: string;
    clientUserId: string;
    requestId: string;
  }) {
    const recipient = await this.resolveRecipient(e.tenantId, e.clientUserId);
    await this.create(
      e.tenantId,
      recipient,
      TenantNotificationType.ONBOARDING,
      'KYC update submitted',
      'A client has submitted their periodic KYC update and is ready for review.',
      '/clients/kyc-updates',
    );
  }

  @OnEvent('tenant.case.client_replied')
  async onCaseClientReplied(e: {
    tenantId: string;
    caseId: string;
    caseType: 'ADR' | 'Litigation';
    caseTitle: string;
    caseRef: string;
  }) {
    await this.create(
      e.tenantId,
      e.tenantId,
      TenantNotificationType.TICKET,
      `Client replied — ${e.caseRef}`,
      `New message on "${e.caseTitle}".`,
      `/crm/${e.caseType.toLowerCase()}?case=${e.caseId}`,
    );
  }

  // ── A settlement / award / consent judgment / judgment was recorded on
  // a case, or one of its payments or deadlines is coming up. ──
  @OnEvent('tenant.case.outcome_recorded')
  async onCaseOutcomeRecorded(e: {
    tenantId: string;
    caseKind: 'adr' | 'litigation';
    caseId: string;
    caseRef: string;
    caseTitle: string;
    kind: string;
    summary: string;
    isUpdate: boolean;
    recipientUserIds: string[];
  }) {
    for (const userId of e.recipientUserIds ?? []) {
      await this.create(
        e.tenantId,
        userId,
        TenantNotificationType.GENERAL,
        `${e.kind} ${e.isUpdate ? 'updated' : 'recorded'} — ${e.caseRef}`,
        `${e.caseTitle}: ${e.summary}`,
        `/crm/${e.caseKind}?case=${e.caseId}`,
      );
    }
  }

  @OnEvent('tenant.case.outcome_reminder')
  async onCaseOutcomeReminder(e: {
    tenantId: string;
    caseKind: 'adr' | 'litigation';
    caseId: string;
    caseRef: string;
    caseTitle: string;
    title: string;
    recipientUserIds: string[];
  }) {
    for (const userId of e.recipientUserIds ?? []) {
      await this.create(
        e.tenantId,
        userId,
        TenantNotificationType.GENERAL,
        `Reminder — ${e.caseRef}`,
        `${e.title} (${e.caseTitle}).`,
        `/crm/${e.caseKind}?case=${e.caseId}`,
      );
    }
  }

  // ── Mandate collaboration — real notification in both
  // directions, matching the same "whoever didn't send it gets
  // notified" rule as every other thread in this service. ──
  @OnEvent('employee.mandate_message.received')
  async onEmployeeMandateMessageReceived(e: {
    tenantId: string;
    employeeUserId: string;
    mandateId: string;
    mandateName: string;
    author: string;
  }) {
    await this.create(
      e.tenantId,
      e.employeeUserId,
      TenantNotificationType.GENERAL,
      `New message from ${e.author}`,
      `On "${e.mandateName}".`,
      `/projects/${e.mandateId}`,
    );
  }

  @OnEvent('tenant.mandate_message.received')
  async onTenantMandateMessageReceived(e: {
    tenantId: string;
    mandateId: string;
    mandateName: string;
    author: string;
  }) {
    await this.create(
      e.tenantId,
      e.tenantId,
      TenantNotificationType.GENERAL,
      `New message from ${e.author}`,
      `On "${e.mandateName}".`,
      `/crm/mandates`,
    );
  }

  // ── Client ↔ firm project communication ──────────────────────────
  // The client wrote on a project or filed a document into it. Everyone
  // answerable for the project hears about it: the firm owner, the client's
  // assigned relationship manager and the project's manager (the team's
  // Head of Department) — each once, even if they are the same person.
  // Like every tenant notification it is emailed as well as shown in the
  // bell.
  private async projectRecipients(e: {
    tenantId: string;
    clientUserId: string;
    managerUserId?: string | null;
  }): Promise<string[]> {
    const rm = await this.resolveRecipient(e.tenantId, e.clientUserId);
    return [
      ...new Set([e.tenantId, rm, e.managerUserId].filter(Boolean) as string[]),
    ];
  }

  @OnEvent('tenant.project.client_message')
  async onProjectClientMessage(e: {
    tenantId: string;
    clientUserId: string;
    managerUserId?: string | null;
    mandateName: string;
    author: string;
    preview: string;
  }) {
    for (const recipient of await this.projectRecipients(e)) {
      await this.create(
        e.tenantId,
        recipient,
        TenantNotificationType.PROJECT,
        `New message from ${e.author}`,
        e.preview
          ? `On "${e.mandateName}": ${e.preview}`
          : `On "${e.mandateName}".`,
        '/crm/mandates',
      );
    }
  }

  @OnEvent('tenant.project.client_document')
  async onProjectClientDocument(e: {
    tenantId: string;
    clientUserId: string;
    managerUserId?: string | null;
    clientName: string;
    mandateName: string;
    fileName: string;
  }) {
    for (const recipient of await this.projectRecipients(e)) {
      await this.create(
        e.tenantId,
        recipient,
        TenantNotificationType.PROJECT,
        `${e.clientName} sent a document`,
        `"${e.fileName}" was uploaded to "${e.mandateName}" and is waiting to be filed.`,
        '/crm/mandates',
      );
    }
  }

  // ── Vendor approval — real notification in both directions. ──
  @OnEvent('employee.vendor_approval.assigned')
  async onVendorApprovalAssigned(e: {
    tenantId: string;
    employeeUserId: string;
    vendorId: string;
    vendorName: string;
  }) {
    await this.create(
      e.tenantId,
      e.employeeUserId,
      TenantNotificationType.GENERAL,
      `Vendor approval needed — ${e.vendorName}`,
      `You've been assigned to approve or reject this vendor.`,
      `/clients`,
    );
  }

  @OnEvent('employee.vendor_approval.replied')
  async onVendorApprovalReplied(e: {
    tenantId: string;
    employeeUserId: string;
    vendorId: string;
    vendorName: string;
    text: string;
  }) {
    await this.create(
      e.tenantId,
      e.employeeUserId,
      TenantNotificationType.GENERAL,
      `Reply on vendor approval — ${e.vendorName}`,
      e.text.length > 160 ? `${e.text.slice(0, 157)}…` : e.text,
      `/clients`,
    );
  }

  @OnEvent('employee.mandate_task_assigned')
  async onMandateTaskAssigned(e: {
    tenantId: string;
    employeeUserId: string;
    mandateId: string;
    mandateName: string;
    taskTitle: string;
    assignedBy: string;
  }) {
    await this.create(
      e.tenantId,
      e.employeeUserId,
      TenantNotificationType.GENERAL,
      `New task — ${e.taskTitle}`,
      `${e.assignedBy || 'Your Head of Department'} assigned you a task on "${e.mandateName}".`,
      `/projects/${e.mandateId}`,
    );
  }

  @OnEvent('employee.lead_assigned')
  async onLeadAssigned(e: {
    tenantId: string;
    employeeUserId: string;
    leadId: string;
    leadName: string;
  }) {
    await this.create(
      e.tenantId,
      e.employeeUserId,
      TenantNotificationType.GENERAL,
      `Lead assigned to you — ${e.leadName}`,
      `You now manage this lead through to conversion.`,
      `/clients`,
    );
  }

  @OnEvent('finance.bill_payment_reminder')
  async onBillPaymentReminder(e: {
    tenantId: string;
    billRef: string;
    vendorName: string;
    amountLabel: string;
    dueLabel: string;
  }) {
    // Recipient is the tenant itself — a payment reminder isn't
    // delegated to an employee the way a lead or vendor approval is.
    await this.create(
      e.tenantId,
      e.tenantId,
      TenantNotificationType.GENERAL,
      `Payment due — ${e.billRef} (${e.vendorName})`,
      `${e.amountLabel} due ${e.dueLabel}.`,
      `/finance/purchases`,
    );
  }

  @OnEvent('finance.tax_obligation_reminder')
  async onTaxObligationReminder(e: {
    tenantId: string;
    type: string;
    period: string;
    amountLabel: string;
    dueOn: Date;
  }) {
    // The branded reminder email is already sent directly by
    // TaxObligationReminderService — this only creates the in-app
    // portal record, so skipEmail avoids a duplicate send.
    await this.create(
      e.tenantId,
      e.tenantId,
      TenantNotificationType.GENERAL,
      `Tax obligation due — ${e.type} (${e.period})`,
      `${e.amountLabel} due ${new Date(e.dueOn).toLocaleDateString()}.`,
      '/finance/tax',
      true,
    );
  }

  // An employee recorded a tax filing — the owner has the final say, so
  // the owner is told it is waiting (in-app and email).
  @OnEvent('finance.tax_filing_submitted')
  async onTaxFilingSubmitted(e: {
    tenantId: string;
    obligationId: string;
    type: string;
    period: string;
    submittedBy: string;
  }) {
    await this.create(
      e.tenantId,
      e.tenantId,
      TenantNotificationType.GENERAL,
      `Tax filing awaiting your approval — ${e.type} (${e.period})`,
      `${e.submittedBy} recorded this filing with its return and proof of payment. Review and approve it to mark it filed.`,
      '/finance/tax',
    );
  }

  // The owner approved or sent back a filing — whoever recorded it is told.
  @OnEvent('finance.tax_filing_decided')
  async onTaxFilingDecided(e: {
    tenantId: string;
    recipientId: string;
    decision: string;
    type: string;
    period: string;
    reason: string;
  }) {
    if (!e.recipientId) return;
    await this.create(
      e.tenantId,
      e.recipientId,
      TenantNotificationType.GENERAL,
      `Tax filing ${e.decision} — ${e.type} (${e.period})`,
      e.reason
        ? `Reason: ${e.reason}`
        : 'The account owner approved this filing — it is now marked filed.',
      '/finance/tax',
    );
  }

  // An employee submitted a bill or quote — everyone who may approve it
  // (the owner always included) is told, in-app and by email.
  @OnEvent('finance.approval_requested')
  async onFinanceApprovalRequested(e: {
    tenantId: string;
    recipientId: string;
    kind: 'Bill' | 'Quote';
    ref: string;
    submittedBy: string;
    amountLabel: string;
    link: string;
  }) {
    await this.create(
      e.tenantId,
      e.recipientId,
      TenantNotificationType.GENERAL,
      `${e.kind} awaiting your approval — ${e.ref}`,
      `${e.submittedBy} submitted ${e.kind === 'Bill' ? 'a bill' : 'a quote'} for ${e.amountLabel}. Review it and approve or send it back.`,
      e.link,
    );
  }

  // Approved or sent back — whoever submitted it is told.
  @OnEvent('finance.approval_decided')
  async onFinanceApprovalDecided(e: {
    tenantId: string;
    recipientId: string;
    kind: 'Bill' | 'Quote';
    ref: string;
    decision: 'approved' | 'rejected';
    decidedBy: string;
    reason?: string;
  }) {
    if (!e.recipientId) return;
    await this.create(
      e.tenantId,
      e.recipientId,
      TenantNotificationType.GENERAL,
      `Your ${e.kind.toLowerCase()} ${e.ref} was ${e.decision}`,
      e.reason
        ? `${e.decidedBy}: ${e.reason}`
        : `${e.decidedBy} ${e.decision} it.`,
      '/my/finance',
    );
  }

  // Contract approval chain (CRM contracts and GRC deal contracts): someone's
  // turn to review, a final approval, or a send-back — one event per person.
  @OnEvent('approval.notify')
  async onApprovalNotify(e: {
    tenantId: string;
    recipientId: string;
    title: string;
    description: string;
    link: string;
  }) {
    await this.create(
      e.tenantId,
      e.recipientId,
      TenantNotificationType.GENERAL,
      e.title,
      e.description,
      e.link,
    );
  }

  @OnEvent('tenant.vendor_approval.decided')
  async onVendorApprovalDecided(e: {
    tenantId: string;
    vendorId: string;
    vendorName: string;
    decision: 'approved' | 'rejected';
    decidedBy: string;
  }) {
    await this.create(
      e.tenantId,
      e.tenantId,
      TenantNotificationType.GENERAL,
      `Vendor ${e.decision} — ${e.vendorName}`,
      `${e.decidedBy} has ${e.decision} this vendor.`,
      `/crm/vendors`,
    );
  }

  @OnEvent('tenant.vendor_approval.commented')
  async onVendorApprovalCommented(e: {
    tenantId: string;
    vendorId: string;
    vendorName: string;
    commentedBy: string;
    text: string;
  }) {
    await this.create(
      e.tenantId,
      e.tenantId,
      TenantNotificationType.GENERAL,
      `Comment on vendor approval — ${e.vendorName}`,
      `${e.commentedBy}: ${e.text.length > 160 ? `${e.text.slice(0, 157)}…` : e.text}`,
      `/crm/vendors`,
    );
  }

  @OnEvent('tenant.sla.threshold_crossed')
  async onSlaThresholdCrossed(e: {
    tenantId: string;
    ticketId: string;
    ticketRef: string;
    subject: string;
    clientName: string;
    agentUserId: string | null;
    threshold: number;
    pctElapsed: number;
  }) {
    // Real ticket owner if assigned, otherwise the tenant owner —
    // never a client, since this is purely an internal escalation.
    const recipient = e.agentUserId ?? e.tenantId;
    const label =
      e.threshold >= 100
        ? 'SLA breached'
        : `SLA at ${e.threshold}% — escalating`;
    await this.create(
      e.tenantId,
      recipient,
      TenantNotificationType.TICKET,
      `${label}: ${e.ticketRef}`,
      `"${e.subject}" for ${e.clientName} is at ${e.pctElapsed}% of its SLA target.`,
      `/crm/tickets/${e.ticketId}`,
    );
  }

  // Succession-planning alerts (no successor, role holder exiting, a
  // review or milestone coming due…). SuccessionAlertService decides
  // what is genuinely new; this just delivers it — portal record plus
  // the standard tenant notification email.
  @OnEvent('hr.succession.alert')
  async onSuccessionAlert(e: {
    tenantId: string;
    title: string;
    detail: string;
  }) {
    await this.create(
      e.tenantId,
      e.tenantId,
      TenantNotificationType.HR,
      e.title,
      e.detail,
      '/hr/recruitment?tab=succession',
    );
  }

  // HR Notices: a notice reached an employee, a reminder or escalation
  // went out, or an employee asked a question. NoticeService already
  // sends the branded email where one is wanted, so this only creates
  // the in-app record (skipEmail) — except for tenant staff, who get
  // no other email when a question lands.
  @OnEvent('hr.notice.employee')
  async onHrNoticeEmployee(e: {
    tenantId: string;
    userId: string;
    title: string;
    description: string;
    link: string;
  }) {
    await this.create(
      e.tenantId,
      e.userId,
      TenantNotificationType.HR,
      e.title,
      e.description,
      e.link,
      true,
    );
  }

  // BCP/DR stakeholder communications: an incident needs stakeholders
  // told, a deadline is close or missed, or the level changed. One
  // in-app record (and the standard notification email) per person.
  @OnEvent('grc.bcp.comms_alert')
  async onBcpCommsAlert(e: {
    tenantId: string;
    userIds: string[];
    title: string;
    description: string;
    link: string;
  }) {
    for (const userId of new Set(e.userIds)) {
      await this.create(
        e.tenantId,
        userId,
        TenantNotificationType.COMPLIANCE,
        e.title,
        e.description,
        e.link,
      ).catch(() => undefined);
    }
  }

  // A published policy is coming due for review (or is overdue). The
  // branded reminder email is already sent by PolicyReviewReminderService,
  // so this only creates the in-app record — skipEmail avoids a duplicate.
  @OnEvent('grc.policy.review_due')
  async onPolicyReviewDue(e: {
    tenantId: string;
    policyId: string;
    title: string;
    dueDate: Date;
    daysRemaining: number;
    overdue: boolean;
  }) {
    const due = new Date(e.dueDate).toLocaleDateString('en-GB', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    });
    await this.create(
      e.tenantId,
      e.tenantId,
      TenantNotificationType.COMPLIANCE,
      e.overdue
        ? `Policy review overdue — ${e.title}`
        : `Policy review due in ${e.daysRemaining} day${e.daysRemaining === 1 ? '' : 's'} — ${e.title}`,
      e.overdue
        ? `The review was due ${due} (${e.daysRemaining} day${e.daysRemaining === 1 ? '' : 's'} ago).`
        : `Review due ${due}.`,
      `/grc/compliance/policies/${e.policyId}`,
      true,
    );
  }

  // An employee appealed a disciplinary outcome — the appeal hearing and
  // the appeal outcome are HR's next steps, so HR is told right away.
  // Event Management's reminders to the organiser (the tenant): the
  // day before an event, and a nudge to record attendance once it's
  // over. Unlike the policy-review reminder there is no separate
  // branded email, so this sends the standard notification email too.
  @OnEvent('crm.event.organiser_notice')
  async onEventOrganiserNotice(e: {
    tenantId: string;
    eventId: string;
    title: string;
    description: string;
  }) {
    await this.create(
      e.tenantId,
      e.tenantId,
      TenantNotificationType.GENERAL,
      e.title,
      e.description,
      '/crm/events',
    );
  }

  @OnEvent('hr.dispute.appeal_filed')
  async onDisputeAppealFiled(e: {
    tenantId: string;
    caseNumber: string;
    employeeName: string;
  }) {
    await this.create(
      e.tenantId,
      e.tenantId,
      TenantNotificationType.HR,
      `Disciplinary appeal filed — ${e.caseNumber}`,
      `${e.employeeName} has appealed the outcome. Schedule the appeal hearing and record the appeal outcome.`,
      '/hr/disputes',
    );
  }

  @OnEvent('employee.probation.started')
  async onProbationStarted(e: ProbationStartedEvent) {
    const employee = await this.employeeModel
      .findById(e.employeeId)
      .select('firstName lastName')
      .lean();
    const name = employee
      ? `${employee.firstName} ${employee.lastName}`
      : 'An employee';
    await this.create(
      e.tenantId,
      e.tenantId,
      TenantNotificationType.HR,
      'Probation period started',
      `${name}'s probation ends ${new Date(e.probationEndDate).toLocaleDateString()}.`,
      '/hr/employees',
    );
  }

  // An employee submitting their own resignation starts a real
  // offboarding record with no tenant action required to kick it off —
  // unlike a tenant-initiated termination, which the tenant obviously
  // already knows about. So this is the one offboarding path that
  // needs its own "something happened" alert.
  @OnEvent('tenant.employee.resignation_submitted')
  async onEmployeeResignationSubmitted(e: EmployeeResignationSubmittedEvent) {
    await this.create(
      e.tenantId,
      e.tenantId,
      TenantNotificationType.HR,
      'Resignation submitted',
      `${e.employeeName} has submitted their resignation, with a last working day of ${new Date(e.lastWorkingDay).toLocaleDateString()}.`,
      '/hr/recruitment?tab=offboarding',
    );
  }

  // ── Audit Management document-request portal — real notification
  // to whichever side didn't just act, matching the same rule as
  // every other thread in this service. ──
  @OnEvent('grc.audit.document_requested')
  async onAuditDocumentRequested(e: AuditDocumentRequestedEvent) {
    await this.create(
      e.tenantId,
      e.employeeUserId,
      TenantNotificationType.DOCUMENT,
      `Document requested — ${e.auditName}`,
      `${e.description} (due ${new Date(e.dueDate).toLocaleDateString()}).`,
      '/my/audit-requests',
    );
  }

  @OnEvent('tenant.audit_document.submitted')
  async onAuditDocumentSubmitted(e: AuditDocumentSubmittedEvent) {
    await this.create(
      e.tenantId,
      e.recipientUserId,
      TenantNotificationType.DOCUMENT,
      `Documents submitted — ${e.auditName}`,
      `${e.submittedBy} uploaded files for "${e.requestDescription}".`,
      '/grc/compliance/audits',
    );
  }

  @OnEvent('tenant.audit_document.disputed')
  async onAuditDocumentDisputed(e: AuditDocumentDisputedEvent) {
    await this.create(
      e.tenantId,
      e.recipientUserId,
      TenantNotificationType.DOCUMENT,
      `Document request disputed — ${e.auditName}`,
      `"${e.requestDescription}": ${e.reason}`,
      '/grc/compliance/audits',
    );
  }

  @OnEvent('employee.audit_document.resolved')
  async onAuditDocumentResolved(e: AuditDocumentResolvedEvent) {
    await this.create(
      e.tenantId,
      e.employeeUserId,
      TenantNotificationType.DOCUMENT,
      `Request resolved — ${e.auditName}`,
      `"${e.requestDescription}" has been marked resolved.`,
      '/my/audit-requests',
    );
  }

  // ── Meetings — board pack document-request portal. Same "notify
  // whichever side didn't just act" rule as the audit thread above. ──
  @OnEvent('grc.board_pack.document_requested')
  async onBoardPackDocumentRequested(e: BoardPackDocumentRequestedEvent) {
    await this.create(
      e.tenantId,
      e.employeeUserId,
      TenantNotificationType.DOCUMENT,
      `Document requested — ${e.meetingTitle}`,
      e.dueDate
        ? `${e.docName} (due ${new Date(e.dueDate).toLocaleDateString()}).`
        : `${e.docName}.`,
      '/my/board-pack-requests',
    );
  }

  // A client was assigned to this employee as relationship manager —
  // in-app entry plus the standard notification email (create() sends
  // it), pointing at their workspace's Clients page.
  @OnEvent('tenant.client.assigned')
  async onClientAssigned(e: {
    tenantId: string;
    employeeUserId: string;
    clientUserId: string;
    clientName: string;
  }) {
    await this.create(
      e.tenantId,
      e.employeeUserId,
      TenantNotificationType.ONBOARDING,
      `New client assigned to you — ${e.clientName}`,
      `You are now the relationship manager for ${e.clientName}. You can find them under Clients in your workspace.`,
      '/clients',
    );
  }

  @OnEvent('tenant.board_pack_document.submitted')
  async onBoardPackDocumentSubmitted(e: BoardPackDocumentSubmittedEvent) {
    await this.create(
      e.tenantId,
      e.recipientUserId,
      TenantNotificationType.DOCUMENT,
      `Board pack document submitted — ${e.meetingTitle}`,
      `${e.uploadedBy} uploaded "${e.docName}".`,
      '/grc/governance/meetings',
    );
  }

  // ── Board Directory messaging — "create that connection from board
  // portal to tenant portal" (PO, Oct 2026). Recipient is the tenant
  // itself, same as every other tenant-is-the-recipient thread above
  // (tenant.mandate_message.received, finance.bill_payment_reminder) —
  // there's no assignee to resolve here, a director messaged the
  // account, not a specific employee. Emitted by
  // BoardMessagingService#sendMessage when the counterpart is the
  // synthetic tenant-owner directory entry.
  @OnEvent('board.message_to_tenant.received')
  async onBoardMessageToTenantReceived(e: {
    tenantId: string;
    boardMemberName: string;
    preview: string;
  }) {
    await this.create(
      e.tenantId,
      e.tenantId,
      TenantNotificationType.GENERAL,
      `New message from ${e.boardMemberName}`,
      e.preview,
      '/grc/governance/board-messaging',
    );
  }
}
