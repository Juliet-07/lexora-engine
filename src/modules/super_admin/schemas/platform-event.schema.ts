import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type PlatformEventDocument = PlatformEvent & Document;
export type PlatformEventRegistrationDocument = PlatformEventRegistration &
  Document;

export enum PlatformEventStatus {
  DRAFT = 'Draft',
  OPEN = 'Open for registration',
  CLOSED = 'Registration closed',
  COMPLETED = 'Completed',
}

// Lexora Africa's OWN events (GRC Forum, webinars, masterclasses),
// run from the Super Admin app and shown on the public website's
// Events page — not to be confused with a tenant's events (those live
// in the tenant's CRM tools). No tenantId: a global collection, same
// shape as Insight.
@Schema({ timestamps: true, collection: 'platform_events' })
export class PlatformEvent {
  @Prop({ required: true, trim: true, maxlength: 200 }) title: string;
  @Prop({ required: true, trim: true, lowercase: true, unique: true })
  slug: string;
  // e.g. "In-person executive forum", "Webinar", "Masterclass".
  @Prop({ default: '' }) format: string;
  @Prop({ default: '' }) audience: string;
  @Prop({ default: '', maxlength: 4000 }) description: string;
  @Prop({ default: null }) startsAt: Date | null;
  // Free text so "To be announced" / "Online" are valid.
  @Prop({ default: '' }) venue: string;
  @Prop({ default: '' }) dateNote: string;
  // 0 = no cap.
  @Prop({ default: 0 }) capacity: number;
  @Prop({
    enum: PlatformEventStatus,
    default: PlatformEventStatus.DRAFT,
    index: true,
  })
  status: PlatformEventStatus;
}
export const PlatformEventSchema = SchemaFactory.createForClass(PlatformEvent);

@Schema({ timestamps: true, collection: 'platform_event_registrations' })
export class PlatformEventRegistration {
  // null = a general "register my interest" entry not tied to one event.
  @Prop({
    type: Types.ObjectId,
    ref: 'PlatformEvent',
    default: null,
    index: true,
  })
  eventId: Types.ObjectId | null;
  // Snapshot so the list still reads right if the event is renamed/deleted.
  @Prop({ default: '' }) eventTitle: string;

  @Prop({ required: true, trim: true }) firstName: string;
  @Prop({ required: true, trim: true }) lastName: string;
  @Prop({ required: true, trim: true, lowercase: true }) email: string;
  @Prop({ default: '' }) phone: string;
  @Prop({ default: '' }) company: string;
  @Prop({ default: '' }) jobTitle: string;
  @Prop({ default: '' }) country: string;
  // Founder, Director, Investor, Regulator, Other …
  @Prop({ default: '' }) attendeeType: string;
  @Prop({ default: 1 }) guests: number;
  @Prop({ default: '', maxlength: 2000 }) message: string;
  @Prop({ default: false }) subscribeNewsletter: boolean;
  @Prop({
    enum: ['Registered', 'Confirmed', 'Attended', 'Cancelled'],
    default: 'Registered',
    index: true,
  })
  status: 'Registered' | 'Confirmed' | 'Attended' | 'Cancelled';
}
export const PlatformEventRegistrationSchema = SchemaFactory.createForClass(
  PlatformEventRegistration,
);
