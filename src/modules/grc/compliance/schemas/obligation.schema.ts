import { BadRequestException } from '@nestjs/common';
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type ComplianceObligationDocument = ComplianceObligation & Document;
export type FilingDocument = Filing & Document;

export enum Regulator {
  BNR = 'BNR',
  RRA = 'RRA',
  RSSB = 'RSSB',
  CMA = 'CMA',
  FIU = 'FIU',
  NCSA = 'NCSA',
  MIFOTRA = 'MIFOTRA',
  RDB = 'RDB',
  SECTOR_SPECIFIC = 'Sector-specific',
  OTHER = 'Other',
}

/**
 * The stored `regulator` value is a stable code (it is what filters, the
 * readiness scoring and existing records rely on). What the user sees is the
 * generic, country-neutral name below. "Other" and "Sector-specific" have no
 * fixed name: the user types it into `regulatorName`.
 */
export const REGULATOR_LABELS: Record<Regulator, string> = {
  [Regulator.BNR]: 'Central Bank',
  [Regulator.RRA]: 'Revenue Authority',
  [Regulator.RSSB]: 'Pension & Social Security',
  [Regulator.CMA]: 'Capital Markets Authority',
  [Regulator.FIU]: 'Financial Intelligence Authority',
  [Regulator.NCSA]: 'Data Protection Authority',
  [Regulator.MIFOTRA]: 'Labour Authority',
  [Regulator.RDB]: 'Companies Registry',
  [Regulator.SECTOR_SPECIFIC]: 'Sector-specific',
  [Regulator.OTHER]: 'Other',
};

/** Regulators whose name the user types in. */
export const REGULATORS_NEEDING_NAME: Regulator[] = [
  Regulator.SECTOR_SPECIFIC,
  Regulator.OTHER,
];

/**
 * Validates and normalises the typed regulator name: required (and kept) for
 * Other / Sector-specific, dropped for every other regulator.
 */
export function resolveRegulatorName(
  regulator: Regulator,
  regulatorName?: string | null,
): string {
  if (!REGULATORS_NEEDING_NAME.includes(regulator)) return '';
  const typed = (regulatorName ?? '').trim();
  if (!typed) {
    throw new BadRequestException(
      `Enter the regulator's name when "${regulator}" is selected.`,
    );
  }
  return typed;
}

/** Name to show for a record: the typed name for Other / Sector-specific, else the generic label. */
export function regulatorDisplayName(
  regulator: string | undefined | null,
  regulatorName?: string | null,
): string {
  const typed = (regulatorName ?? '').trim();
  if (typed && REGULATORS_NEEDING_NAME.includes(regulator as Regulator)) {
    return typed;
  }
  return REGULATOR_LABELS[regulator as Regulator] ?? regulator ?? '';
}

export enum Frequency {
  ANNUAL = 'Annual',
  SEMI_ANNUAL = 'Semi-annual',
  QUARTERLY = 'Quarterly',
  MONTHLY = 'Monthly',
  AD_HOC = 'Ad hoc',
  EVENT_DRIVEN = 'Event-driven',
}

export enum ObligationStatus {
  COMPLIANT = 'Compliant',
  DUE = 'Due',
  OVERDUE = 'Overdue',
  NOT_APPLICABLE = 'Not Applicable',
}

export enum FilingStage {
  NOT_STARTED = 'Not started',
  IN_PREPARATION = 'In preparation',
  EVIDENCE_COLLECTED = 'Evidence collected',
  CERTIFIED = 'Certified',
  COMPLETED = 'Completed',
}

export const FILING_STAGE_ORDER: FilingStage[] = [
  FilingStage.NOT_STARTED,
  FilingStage.IN_PREPARATION,
  FilingStage.EVIDENCE_COLLECTED,
  FilingStage.CERTIFIED,
  FilingStage.COMPLETED,
];

export enum EvidenceCategory {
  DOCUMENT = 'Document',
  DECLARATION = 'Declaration',
  PROOF_OF_PAYMENT = 'Proof of payment',
  OTHER = 'Other',
}

@Schema({ _id: false })
export class FilingEvidence {
  @Prop({ required: true }) name: string;
  @Prop({ enum: EvidenceCategory, default: EvidenceCategory.DOCUMENT })
  category: EvidenceCategory;
  @Prop({ default: null }) fileUrl: string | null;
  @Prop({ default: null }) mimeType: string | null;
  @Prop({ default: 0 }) size: number;
  @Prop({ default: () => new Date() }) uploadedAt: Date;
  @Prop({ default: '' }) uploadedBy: string;
}
export const FilingEvidenceSchema =
  SchemaFactory.createForClass(FilingEvidence);

@Schema({ timestamps: true, collection: 'compliance_obligations' })
export class ComplianceObligation {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true, index: true })
  tenantId: Types.ObjectId;

  @Prop({ required: true }) reference: string;
  @Prop({ required: true, trim: true }) title: string;
  @Prop({ enum: Regulator, required: true }) regulator: Regulator;
  // typed name when regulator is Other / Sector-specific; '' otherwise
  @Prop({ default: '', trim: true }) regulatorName: string;
  @Prop({ required: true }) entity: string;
  @Prop({ default: '' }) description: string;
  @Prop({ default: '' }) legalBasis: string;
  @Prop({ enum: Frequency, required: true }) frequency: Frequency;
  @Prop({ required: true }) nextDueDate: Date;
  @Prop({ default: '' }) evidenceRequirements: string;
  @Prop({ default: '' }) owner: string;
  @Prop({ default: '' }) ownerEmail: string;
  @Prop({ default: '' }) certifier: string;
  // Set at creation and re-derived on every read/reminder pass from
  // ComplianceObligationService.reminderLadderFor(frequency) — this
  // stored value is a cache, not the source of truth, so it's safe
  // to leave the schema-level default generic.
  @Prop({ type: [Number], default: [30, 14, 7, 3] })
  reminderDays: number[];
  // Nothing is due the moment an obligation is created — it only
  // becomes Due once within its frequency's reminder window (see
  // ComplianceObligationService.computeStatus). Compliant is the
  // correct starting point.
  @Prop({ enum: ObligationStatus, default: ObligationStatus.COMPLIANT })
  status: ObligationStatus;
  @Prop({ default: null }) lastReminderMilestone: number | null;
}
export const ComplianceObligationSchema =
  SchemaFactory.createForClass(ComplianceObligation);

@Schema({ timestamps: true, collection: 'compliance_filings' })
export class Filing {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true, index: true })
  tenantId: Types.ObjectId;

  @Prop({
    type: Types.ObjectId,
    ref: 'ComplianceObligation',
    required: true,
    index: true,
  })
  obligationId: Types.ObjectId;

  @Prop({ required: true }) periodLabel: string;
  @Prop({ required: true }) dueDate: Date;
  @Prop({ enum: FilingStage, default: FilingStage.NOT_STARTED })
  stage: FilingStage;
  @Prop({ type: [FilingEvidenceSchema], default: [] })
  evidence: FilingEvidence[];

  @Prop({ default: null }) certifiedBy: string | null;
  @Prop({ default: null }) certifiedAt: Date | null;
  @Prop({ default: null }) completedBy: string | null;
  @Prop({ default: null }) completedAt: Date | null;
  @Prop({ default: '' }) notes: string;
}
export const FilingSchema = SchemaFactory.createForClass(Filing);
