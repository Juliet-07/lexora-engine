import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

// ── Messages (client communications thread) ─────────────────────

export type MandateMessageDocument = MandateMessage & Document;

export enum MessageDirection {
  TENANT = 'tenant',
  CLIENT = 'client',
}

@Schema({ timestamps: true, collection: 'crm_mandate_messages' })
export class MandateMessage {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true, index: true })
  tenantId: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'Mandate', required: true, index: true })
  mandateId: Types.ObjectId;

  @Prop({ enum: MessageDirection, required: true })
  direction: MessageDirection;
  @Prop({ required: true }) author: string;
  @Prop({ required: true }) body: string;
}
export const MandateMessageSchema =
  SchemaFactory.createForClass(MandateMessage);

// ── Messages (tenant ↔ a specific employee, per mandate) ─────────
// Distinct from MandateMessage (that's tenant↔client) and from
// CommentThread (shared team discussion, still mock). This is a
// dedicated 1:1 thread between the tenant and one employee working
// on the mandate — same shape as the client thread, different
// audience. employeeUserId is the Employee document's own _id, same
// convention as Task.assigneeUserId, so "who has a thread" and "who
// has tasks" resolve the same way.

export type MandateEmployeeMessageDocument = MandateEmployeeMessage & Document;

export enum EmployeeMessageDirection {
  TENANT = 'tenant',
  EMPLOYEE = 'employee',
}

@Schema({ timestamps: true, collection: 'crm_mandate_employee_messages' })
export class MandateEmployeeMessage {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true, index: true })
  tenantId: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'Mandate', required: true, index: true })
  mandateId: Types.ObjectId;

  @Prop({ type: Types.ObjectId, required: true, index: true })
  employeeUserId: Types.ObjectId;

  @Prop({ enum: EmployeeMessageDirection, required: true })
  direction: EmployeeMessageDirection;
  @Prop({ required: true }) author: string;
  @Prop({ required: true }) body: string;

  // Group conversation: one message addressed to several people (or the
  // whole team) who all see it and can all answer in the same thread.
  // `groupId` is the shared thread id (null for a 1:1 message); the
  // recipient list is repeated on every message so membership is checked
  // without a join. `employeeUserId` stays set (it is required) — the
  // sender for an employee message, the first recipient for a tenant one.
  @Prop({ type: Types.ObjectId, default: null, index: true })
  groupId: Types.ObjectId | null;
  @Prop({ type: [Types.ObjectId], default: [] })
  recipientIds: Types.ObjectId[];
  @Prop({ type: [String], default: [] }) recipientNames: string[];
  @Prop({ default: '' }) groupKey: string;
}
export const MandateEmployeeMessageSchema = SchemaFactory.createForClass(
  MandateEmployeeMessage,
);

// ── Notes (internal only) ────────────────────────────────────────

export type MandateNoteDocument = MandateNote & Document;

@Schema({ timestamps: true, collection: 'crm_mandate_notes' })
export class MandateNote {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true, index: true })
  tenantId: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'Mandate', required: true, index: true })
  mandateId: Types.ObjectId;

  @Prop({ required: true }) author: string;
  @Prop({ required: true }) body: string;
}
export const MandateNoteSchema = SchemaFactory.createForClass(MandateNote);

// ── Documents (folder-first, real uploads) ───────────────────────

export type MandateDocumentDocument = MandateDocumentEntry & Document;

export enum ClientDocStatus {
  PENDING = 'pending',
  FILED = 'filed',
}

export const DEFAULT_MANDATE_FOLDERS = [
  'Engagement letter',
  'Filings',
  'Correspondence',
  'Client submissions',
];

// The firm's private filing folder. It is always there on every mandate, for
// the tenant's own people only: the client portal never lists what is in it
// and cannot upload into it (enforced in MandateWorkspaceService and
// ClientProjectsService, not only hidden in the UI).
export const INTERNAL_FOLDER = 'Internal filing';
export const isInternalFolder = (folder?: string | null) =>
  (folder ?? '').trim().toLowerCase() === INTERNAL_FOLDER.toLowerCase();

@Schema({ timestamps: true, collection: 'crm_mandate_documents' })
export class MandateDocumentEntry {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true, index: true })
  tenantId: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'Mandate', required: true, index: true })
  mandateId: Types.ObjectId;

  @Prop({ required: true }) folder: string;
  @Prop({ required: true }) name: string;
  @Prop({ required: true }) fileUrl: string;
  @Prop({ default: 0 }) size: number;
  @Prop({ default: '' }) mimeType: string;
  @Prop({ default: '' }) uploadedBy: string;

  // Set when a client uploads via the portal rather than a tenant
  // user uploading directly — drives the "Received from client"
  // inbox and Accept & file flow.
  @Prop({ default: false }) fromClient: boolean;
  @Prop({ enum: ClientDocStatus, default: null })
  status: ClientDocStatus | null;
}
export const MandateDocumentSchema =
  SchemaFactory.createForClass(MandateDocumentEntry);

// ── Read-tracking for the tenant↔employee message thread ─────────
// One record per (mandate, employee) pair — the thread is scoped
// that way, so read state is too. Both directions live on the same
// record since they're never touched by the same party at once.
export type MandateEmployeeThreadReadDocument = MandateEmployeeThreadRead &
  Document;

@Schema({ timestamps: true, collection: 'crm_mandate_employee_thread_reads' })
export class MandateEmployeeThreadRead {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true, index: true })
  tenantId: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'Mandate', required: true, index: true })
  mandateId: Types.ObjectId;

  @Prop({ type: Types.ObjectId, required: true, index: true })
  employeeUserId: Types.ObjectId;

  @Prop({ default: null }) lastReadByEmployeeAt: Date | null;
  @Prop({ default: null }) lastReadByTenantAt: Date | null;
}
export const MandateEmployeeThreadReadSchema = SchemaFactory.createForClass(
  MandateEmployeeThreadRead,
);
