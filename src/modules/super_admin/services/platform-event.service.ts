import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { EmailService } from 'src/common/utils/mailing/email.service';
import {
  PlatformEvent,
  PlatformEventDocument,
  PlatformEventRegistration,
  PlatformEventRegistrationDocument,
  PlatformEventStatus,
} from '../schemas/platform-event.schema';
import {
  SubmitEventRegistrationDto,
  UpsertPlatformEventDto,
} from '../dtos/platform-event.dto';
import { NewsletterSubscriberService } from './newsletter-subscriber.service';

const slugify = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'event';

@Injectable()
export class PlatformEventService {
  private readonly logger = new Logger(PlatformEventService.name);

  constructor(
    @InjectModel(PlatformEvent.name)
    private readonly model: Model<PlatformEventDocument>,
    @InjectModel(PlatformEventRegistration.name)
    private readonly regModel: Model<PlatformEventRegistrationDocument>,
    private readonly emailService: EmailService,
    private readonly newsletter: NewsletterSubscriberService,
  ) {}

  // ── Public ───────────────────────────────────────────────────

  async getPublic() {
    const events = await this.model
      .find({
        status: {
          $in: [PlatformEventStatus.OPEN, PlatformEventStatus.CLOSED],
        },
      })
      .sort({ startsAt: 1, createdAt: -1 })
      .lean();
    const counts = await this.counts(events.map((e) => e._id));
    return events.map((e) => ({
      _id: e._id,
      title: e.title,
      slug: e.slug,
      format: e.format,
      audience: e.audience,
      description: e.description,
      startsAt: e.startsAt,
      venue: e.venue,
      dateNote: e.dateNote,
      status: e.status,
      // Never expose who registered — only whether there is room.
      full: !!e.capacity && (counts.get(String(e._id)) ?? 0) >= e.capacity,
    }));
  }

  async register(dto: SubmitEventRegistrationDto) {
    let event: PlatformEventDocument | null = null;
    if (dto.eventId) {
      event = await this.model.findById(dto.eventId);
      if (!event || event.status === PlatformEventStatus.DRAFT) {
        throw new NotFoundException('Event not found');
      }
      if (event.status !== PlatformEventStatus.OPEN) {
        throw new BadRequestException(
          'Registration for this event is closed. Choose general interest instead.',
        );
      }
      const email = dto.email.toLowerCase().trim();
      const dup = await this.regModel.findOne({
        eventId: event._id,
        email,
        status: { $ne: 'Cancelled' },
      });
      if (dup) {
        throw new ConflictException(
          'This email is already registered for this event.',
        );
      }
      if (event.capacity) {
        const taken = await this.regModel.countDocuments({
          eventId: event._id,
          status: { $ne: 'Cancelled' },
        });
        if (taken >= event.capacity) {
          throw new BadRequestException('This event is full.');
        }
      }
    }

    const created = await this.regModel.create({
      eventId: event?._id ?? null,
      eventTitle: event?.title ?? 'General interest — Lexora Africa events',
      firstName: dto.firstName.trim(),
      lastName: dto.lastName.trim(),
      email: dto.email.toLowerCase().trim(),
      phone: dto.phone ?? '',
      company: dto.company ?? '',
      jobTitle: dto.jobTitle ?? '',
      country: dto.country ?? '',
      attendeeType: dto.attendeeType ?? '',
      guests: dto.guests ?? 1,
      message: dto.message ?? '',
      subscribeNewsletter: !!dto.subscribeNewsletter,
    });

    if (dto.subscribeNewsletter) {
      try {
        await this.newsletter.subscribe({
          email: created.email,
          source: 'event-registration',
        } as any);
      } catch (e) {
        this.logger.warn(`Newsletter opt-in failed: ${(e as Error).message}`);
      }
    }

    // A failed email must never lose the registration itself.
    try {
      await this.emailService.sendPlatformEventRegistration({
        to: created.email,
        firstName: created.firstName,
        eventTitle: created.eventTitle,
        whenLabel: event?.startsAt
          ? new Date(event.startsAt).toLocaleDateString('en-US', {
              weekday: 'long',
              year: 'numeric',
              month: 'long',
              day: 'numeric',
            })
          : event?.dateNote || 'Date to be announced',
        venue: event?.venue ?? '',
      });
    } catch (e) {
      this.logger.warn(
        `Event registration email failed: ${(e as Error).message}`,
      );
    }
    return { registered: true, event: created.eventTitle };
  }

  // ── Super Admin ──────────────────────────────────────────────

  private async counts(ids: any[]) {
    const rows = await this.regModel.aggregate([
      { $match: { eventId: { $in: ids }, status: { $ne: 'Cancelled' } } },
      { $group: { _id: '$eventId', n: { $sum: 1 } } },
    ]);
    return new Map<string, number>(rows.map((r) => [String(r._id), r.n]));
  }

  async getAllForAdmin() {
    const events = await this.model
      .find()
      .sort({ startsAt: -1, createdAt: -1 })
      .lean();
    const counts = await this.counts(events.map((e) => e._id));
    const general = await this.regModel.countDocuments({
      eventId: null,
      status: { $ne: 'Cancelled' },
    });
    return {
      events: events.map((e) => ({
        ...e,
        registrations: counts.get(String(e._id)) ?? 0,
      })),
      generalInterest: general,
    };
  }

  private async uniqueSlug(base: string, ignoreId?: string) {
    let slug = slugify(base);
    let n = 1;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const clash = await this.model.findOne({ slug });
      if (!clash || String(clash._id) === ignoreId) return slug;
      n += 1;
      slug = `${slugify(base)}-${n}`;
    }
  }

  async create(dto: UpsertPlatformEventDto) {
    const slug = await this.uniqueSlug(dto.slug || dto.title);
    return this.model.create({
      title: dto.title.trim(),
      slug,
      format: dto.format ?? '',
      audience: dto.audience ?? '',
      description: dto.description ?? '',
      startsAt: dto.startsAt ? new Date(dto.startsAt) : null,
      venue: dto.venue ?? '',
      dateNote: dto.dateNote ?? '',
      capacity: dto.capacity ?? 0,
      status: dto.status ?? PlatformEventStatus.DRAFT,
    });
  }

  async update(id: string, dto: UpsertPlatformEventDto) {
    const e = await this.model.findById(id);
    if (!e) throw new NotFoundException('Event not found');
    e.title = dto.title.trim();
    if (dto.slug && dto.slug !== e.slug) {
      e.slug = await this.uniqueSlug(dto.slug, id);
    }
    if (dto.format !== undefined) e.format = dto.format;
    if (dto.audience !== undefined) e.audience = dto.audience;
    if (dto.description !== undefined) e.description = dto.description;
    if (dto.startsAt !== undefined) {
      e.startsAt = dto.startsAt ? new Date(dto.startsAt) : null;
    }
    if (dto.venue !== undefined) e.venue = dto.venue;
    if (dto.dateNote !== undefined) e.dateNote = dto.dateNote;
    if (dto.capacity !== undefined) e.capacity = dto.capacity;
    if (dto.status) e.status = dto.status;
    await e.save();
    return e;
  }

  async delete(id: string) {
    const e = await this.model.findById(id);
    if (!e) throw new NotFoundException('Event not found');
    // Registrations keep their title snapshot; they just lose the link.
    await this.regModel.updateMany({ eventId: e._id }, { eventId: null });
    await e.deleteOne();
    return { deleted: true };
  }

  // `eventId` = a Mongo id, or "general" for the not-tied-to-an-event list.
  async registrations(eventId: string) {
    const filter =
      eventId === 'general'
        ? { eventId: null }
        : { eventId: new Types.ObjectId(eventId) };
    return this.regModel.find(filter).sort({ createdAt: -1 }).lean();
  }

  async setRegistrationStatus(
    id: string,
    status: 'Registered' | 'Confirmed' | 'Attended' | 'Cancelled',
  ) {
    const r = await this.regModel.findById(id);
    if (!r) throw new NotFoundException('Registration not found');
    r.status = status;
    await r.save();
    return r;
  }
}
