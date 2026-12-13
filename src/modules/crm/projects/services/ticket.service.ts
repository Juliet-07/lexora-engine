import {
  Injectable,
  NotFoundException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { TicketAttachmentInput } from '../ticket-attachments';
import { Cron } from '@nestjs/schedule';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  Ticket,
  TicketDocument,
  TicketStatus,
  SLA_TARGET_HRS_BY_PRIORITY,
  SlaSettings,
  SlaSettingsDocument,
} from '../schemas';
import {
  CreateTicketDto,
  AssignTicketDto,
  UpdateTicketStatusDto,
  AddTicketNoteDto,
  RateTicketDto,
} from '../dtos';

@Injectable()
export class TicketService {
  private readonly logger = new Logger(TicketService.name);

  constructor(
    @InjectModel(Ticket.name) private readonly model: Model<TicketDocument>,
    @InjectModel(SlaSettings.name)
    private readonly slaSettingsModel: Model<SlaSettingsDocument>,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  private async nextRef(tenantId: Types.ObjectId): Promise<string> {
    const count = await this.model.countDocuments({ tenantId });
    return `TCK-${String(count + 101)}`;
  }

  // Live, pause-aware elapsed hours — never stored, always computed
  // from createdAt / pausedAt / totalPausedMs / slaStoppedAt at read
  // time, so it's correct the instant you look at it rather than
  // however stale the last write happened to be.
  private computeElapsedHrs(t: any): number {
    const now = Date.now();
    const created = new Date(t.createdAt).getTime();
    const end = t.slaStoppedAt ? new Date(t.slaStoppedAt).getTime() : now;
    const currentPauseMs =
      t.pausedAt && !t.slaStoppedAt ? now - new Date(t.pausedAt).getTime() : 0;
    const elapsedMs = end - created - (t.totalPausedMs ?? 0) - currentPauseMs;
    return Math.max(0, elapsedMs / 3600000);
  }

  private normalize(t: any) {
    return { ...t, slaElapsedHrs: this.computeElapsedHrs(t) };
  }

  async getAll(
    tenantId: string,
    filters: {
      status?: TicketStatus;
      agentUserId?: string;
      clientUserId?: string;
    } = {},
  ) {
    const query: any = { tenantId: new Types.ObjectId(tenantId) };
    if (filters.status) query.status = filters.status;
    if (filters.agentUserId)
      query.agentUserId = new Types.ObjectId(filters.agentUserId);
    if (filters.clientUserId)
      query.clientUserId = new Types.ObjectId(filters.clientUserId);
    const rows = await this.model.find(query).sort({ createdAt: -1 }).lean();
    return rows.map((t) => this.normalize(t));
  }

  async getById(tenantId: string, id: string) {
    const t = await this.model
      .findOne({ _id: id, tenantId: new Types.ObjectId(tenantId) })
      .lean();
    if (!t) throw new NotFoundException('Ticket not found');
    return this.normalize(t);
  }

  private async getRawDoc(tenantId: string, id: string) {
    const t = await this.model.findOne({
      _id: id,
      tenantId: new Types.ObjectId(tenantId),
    });
    if (!t) throw new NotFoundException('Ticket not found');
    return t;
  }

  // The only creation path — always the client, always Portal,
  // always starts at New with an SLA target derived from priority.
  async create(
    tenantId: string,
    clientUserId: string,
    clientName: string,
    dto: CreateTicketDto,
    attachments: TicketAttachmentInput[] = [],
  ) {
    const tId = new Types.ObjectId(tenantId);
    const ref = await this.nextRef(tId);
    const created = await this.model.create({
      tenantId: tId,
      ref,
      subject: dto.subject,
      description: dto.description,
      attachments,
      clientUserId: new Types.ObjectId(clientUserId),
      clientName,
      category: dto.category,
      priority: dto.priority,
      slaTargetHrs: SLA_TARGET_HRS_BY_PRIORITY[dto.priority],
    });
    return this.normalize(created.toObject());
  }

  // Sets the agent. Only bumps status New → Assigned — reassigning a
  // ticket that's already further along (In Progress, etc.) changes
  // who owns it without regressing the status, which is more useful
  // than blindly resetting progress every time ownership changes.
  async assign(tenantId: string, id: string, dto: AssignTicketDto) {
    const t = await this.getRawDoc(tenantId, id);
    t.agentUserId = new Types.ObjectId(dto.agentUserId);
    t.agent = dto.agentName;
    if (t.status === TicketStatus.NEW) t.status = TicketStatus.ASSIGNED;
    await t.save();
    return this.normalize(t.toObject());
  }

  // Owns the SLA pause/resume/freeze rules — the one place that
  // logic lives, so every caller (tenant, employee, and the client's
  // own "close my ticket" if that's ever added) goes through it
  // rather than each reimplementing when the clock should move.
  async setStatus(tenantId: string, id: string, dto: UpdateTicketStatusDto) {
    const t = await this.getRawDoc(tenantId, id);
    const wasPaused = t.status === TicketStatus.PENDING_CLIENT;
    const willPause = dto.status === TicketStatus.PENDING_CLIENT;
    const willStop =
      !t.slaStoppedAt &&
      [TicketStatus.RESOLVED, TicketStatus.CLOSED].includes(dto.status);

    if (wasPaused && !willPause && t.pausedAt) {
      t.totalPausedMs += Date.now() - t.pausedAt.getTime();
      t.pausedAt = null;
    }
    if (willPause && !wasPaused) {
      t.pausedAt = new Date();
    }
    if (willStop) {
      // If it was paused right up to the moment it's marked
      // resolved/closed, fold that final pause in before freezing.
      if (t.pausedAt) {
        t.totalPausedMs += Date.now() - t.pausedAt.getTime();
        t.pausedAt = null;
      }
      t.slaStoppedAt = new Date();
    }

    t.status = dto.status;
    await t.save();
    return this.normalize(t.toObject());
  }

  // ═══════════════════════════════════════════════════════════
  // SLA ESCALATION — real, per-tenant settings plus a periodic
  // check that actually notifies when a ticket crosses a threshold,
  // replacing the old "notifications go live once Service Desk is
  // built" placeholder now that Service Desk is real.
  // ═══════════════════════════════════════════════════════════

  async getSlaSettings(tenantId: string) {
    const existing = await this.slaSettingsModel
      .findOne({ tenantId: new Types.ObjectId(tenantId) })
      .lean();
    if (existing) return existing;
    // Real defaults — every threshold on — rather than requiring an
    // explicit first save before any escalation ever fires.
    return {
      tenantId,
      notifyAt75: true,
      notifyAt90: true,
      notifyAt100: true,
    };
  }

  async updateSlaSettings(
    tenantId: string,
    dto: { notifyAt75?: boolean; notifyAt90?: boolean; notifyAt100?: boolean },
  ) {
    return this.slaSettingsModel.findOneAndUpdate(
      { tenantId: new Types.ObjectId(tenantId) },
      { $set: dto },
      { upsert: true, new: true },
    );
  }

  // Runs every 15 minutes — frequent enough that a breach is caught
  // promptly, infrequent enough not to hammer the database. Checks
  // every still-open ticket across every tenant, computes its real,
  // live elapsed percentage, and emits one notification the first
  // time it crosses each threshold — never repeats for the same
  // threshold on the same ticket, via lastNotifiedThreshold.
  @Cron('*/15 * * * *', { name: 'sla-breach-check' })
  async checkSlaBreaches() {
    const openTickets = await this.model
      .find({
        slaStoppedAt: null,
        status: { $ne: TicketStatus.PENDING_CLIENT },
      })
      .lean();

    if (!openTickets.length) return;

    const tenantIds = [...new Set(openTickets.map((t) => String(t.tenantId)))];
    const settingsByTenant = new Map<string, SlaSettingsDocument | null>();
    for (const tid of tenantIds) {
      settingsByTenant.set(
        tid,
        await this.slaSettingsModel
          .findOne({ tenantId: new Types.ObjectId(tid) })
          .lean(),
      );
    }

    for (const t of openTickets) {
      const pct = Math.round(
        (this.computeElapsedHrs(t) / t.slaTargetHrs) * 100,
      );
      const settings = settingsByTenant.get(String(t.tenantId));
      const notifyAt75 = settings?.notifyAt75 ?? true;
      const notifyAt90 = settings?.notifyAt90 ?? true;
      const notifyAt100 = settings?.notifyAt100 ?? true;

      let crossedThreshold: number | null = null;
      if (pct >= 100 && notifyAt100 && t.lastNotifiedThreshold < 100) {
        crossedThreshold = 100;
      } else if (pct >= 90 && notifyAt90 && t.lastNotifiedThreshold < 90) {
        crossedThreshold = 90;
      } else if (pct >= 75 && notifyAt75 && t.lastNotifiedThreshold < 75) {
        crossedThreshold = 75;
      }

      if (crossedThreshold === null) continue;

      try {
        await this.model.updateOne(
          { _id: t._id },
          { $set: { lastNotifiedThreshold: crossedThreshold } },
        );
        this.eventEmitter.emit('tenant.sla.threshold_crossed', {
          tenantId: String(t.tenantId),
          ticketId: String(t._id),
          ticketRef: t.ref,
          subject: t.subject,
          clientName: t.clientName,
          agentUserId: t.agentUserId ? String(t.agentUserId) : null,
          threshold: crossedThreshold,
          pctElapsed: pct,
        });
      } catch (err) {
        this.logger.error(
          `Failed to emit SLA breach notification for ticket ${t._id}: ${err}`,
        );
      }
    }
  }

  // Called by TicketController.convertToMandate once the real Mandate
  // (and, where there's logged time to carry over, its TimeEntry)
  // already exist — this just stores the link and guards against
  // doing it twice. Deliberately doesn't create the Mandate itself:
  // TicketService stays a leaf with no knowledge of Mandate/
  // TimeEntry, matching every other service in this module (see
  // ProjectsModule's docstring) — the controller composes the three
  // leaf services instead.
  async markConverted(
    tenantId: string,
    id: string,
    mandateId: string,
    mandateRef: string,
  ) {
    const t = await this.getRawDoc(tenantId, id);
    if (t.convertedToMandateId) {
      throw new BadRequestException(
        `This ticket was already converted to mandate ${t.convertedToMandateRef}`,
      );
    }
    t.convertedToMandateId = new Types.ObjectId(mandateId);
    t.convertedToMandateRef = mandateRef;
    await t.save();
    return this.normalize(t.toObject());
  }

  async addNote(
    tenantId: string,
    id: string,
    dto: AddTicketNoteDto,
    attachments: TicketAttachmentInput[] = [],
  ) {
    const body = (dto.body ?? '').trim();
    if (!body && attachments.length === 0) {
      throw new BadRequestException('Write a message or attach a file');
    }
    const t = await this.getRawDoc(tenantId, id);
    t.notes.push({
      author: dto.author,
      internal: dto.internal ?? true,
      body,
      attachments,
      at: new Date(),
    } as any);
    await t.save();

    // Only a real, client-visible reply notifies the client — an
    // internal staff note must never leak to them.
    if (dto.internal === false) {
      this.eventEmitter.emit('client.ticket.replied', {
        tenantId,
        clientUserId: String(t.clientUserId),
        ticketId: String(t._id),
        ref: t.ref,
        subject: t.subject,
      });
    }

    return this.normalize(t.toObject());
  }

  // Client-only, and only once the ticket is genuinely Closed —
  // matches the confirmed prototype's gate exactly (Resolved isn't
  // enough; the tenant has to formally close it first).
  async rate(
    tenantId: string,
    id: string,
    clientUserId: string,
    dto: RateTicketDto,
  ) {
    const t = await this.getRawDoc(tenantId, id);
    if (String(t.clientUserId) !== String(clientUserId)) {
      throw new BadRequestException('This ticket is not yours to rate');
    }
    if (t.status !== TicketStatus.CLOSED) {
      throw new BadRequestException('Only closed tickets can be rated');
    }
    t.rating = dto.rating;
    t.ratingComment = dto.comment ?? null;
    await t.save();
    return this.normalize(t.toObject());
  }
}
