import {
  Injectable,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  TrustLedger,
  TrustLedgerDocument,
  TrustMovement,
  TrustMovementDocument,
  TrustMovementType,
  TrustMovementStatus,
  TrustAuditAction,
  TxLinkType,
} from '../schemas';
import { BankTransactionService } from './banking.service';
import { TrustAuditService, TrustActor } from './trust-support.service';

const round2 = (n: number) => Math.round(n * 100) / 100;
const fmt = (n: number, c: string) =>
  `${c} ${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// Mongo filter for the movements that belong on the trust BANK ACCOUNT's feed
// but are not there yet:
//  • deposits (money received into trust)
//  • interest credited to the client (the bank paid it into the trust account)
//  • approved drawdowns (money that has left trust)
// Interest the firm keeps is swept to the office account, drafts/rejected and
// awaiting drawdowns have not moved any money, so none of those are included.
export const UNPOSTED_FILTER = {
  bankPostedAt: null,
  $or: [
    { type: TrustMovementType.DEPOSIT, status: TrustMovementStatus.RECORDED },
    {
      type: TrustMovementType.INTEREST,
      status: TrustMovementStatus.RECORDED,
      firmRetained: { $ne: true },
    },
    { type: TrustMovementType.DRAWDOWN, status: TrustMovementStatus.APPROVED },
  ],
};

// +amount into the trust account, −amount out of it.
export const signedAmount = (m: { type: string; amount: number }) =>
  m.type === TrustMovementType.DRAWDOWN ? -m.amount : m.amount;

@Injectable()
export class TrustBankPostingService {
  constructor(
    @InjectModel(TrustMovement.name)
    private readonly movementModel: Model<TrustMovementDocument>,
    @InjectModel(TrustLedger.name)
    private readonly ledgerModel: Model<TrustLedgerDocument>,
    private readonly bankTx: BankTransactionService,
    private readonly audit: TrustAuditService,
  ) {}

  private describe(m: any, clientName: string) {
    if (m.type === TrustMovementType.DRAWDOWN) {
      return `${clientName} — trust drawdown ${m.ref}${m.payeeName ? ` to ${m.payeeName}` : ''}`;
    }
    if (m.type === TrustMovementType.INTEREST) {
      return `${clientName} — trust interest ${m.ref}`;
    }
    return `${clientName} — trust deposit ${m.ref}${m.reference ? ` (${m.reference})` : ''}`;
  }

  // Posts one movement to its trust bank account. Safe to call twice — a
  // movement that is already posted is returned untouched, never doubled.
  async post(tenantId: string, movementId: string, actor: TrustActor) {
    const m = await this.movementModel.findOne({
      _id: movementId,
      tenantId: new Types.ObjectId(tenantId),
    });
    if (!m) throw new NotFoundException('Movement not found');
    if (m.bankPostedAt) return m.toObject();
    const postable = await this.movementModel.exists({
      _id: m._id,
      ...UNPOSTED_FILTER,
    });
    if (!postable) {
      throw new BadRequestException(
        m.type === TrustMovementType.DRAWDOWN
          ? 'Only an approved drawdown can be posted to the bank — this one has not been authorised yet'
          : m.firmRetained
            ? 'Interest kept by the firm is not client money and does not go through the trust bank account'
            : 'This movement has no money to post to the bank',
      );
    }
    const ledger = await this.ledgerModel
      .findOne({ _id: m.ledgerId, tenantId: new Types.ObjectId(tenantId) })
      .lean();
    if (!ledger) throw new NotFoundException('Trust ledger not found');
    const when =
      m.type === TrustMovementType.DRAWDOWN && m.authorisedAt
        ? m.authorisedAt
        : m.date;
    const tx = await this.bankTx.recordLinkedEntry(tenantId, {
      accountId: String(ledger.bankAccountId),
      date: when,
      description: this.describe(m, ledger.clientName),
      amount: signedAmount(m),
      linkType: TxLinkType.TRUST,
      linkId: String(m._id),
      linkLabel: m.ref,
    });
    m.bankPostedAt = new Date();
    m.bankPostedBy = actor.name;
    m.bankTxId = tx._id as any;
    await m.save();
    await this.audit.log(tenantId, {
      action: TrustAuditAction.BANK_POSTED,
      ledger,
      movementId: m._id,
      details: `${m.ref} ${m.type.toLowerCase()} of ${fmt(m.amount, ledger.currency)} ${m.type === TrustMovementType.DRAWDOWN ? 'taken off' : 'added to'} the trust bank account`,
      amount: signedAmount(m),
      currency: ledger.currency,
      actor,
    });
    return m.toObject();
  }

  // Used right after a movement is created or approved. The movement itself
  // is already safe, so a failure here (for example a bank period that has
  // been signed off) must not undo it — it just stays "not posted" and can be
  // posted from the Reconciliation tab.
  async tryPost(tenantId: string, movementId: any, actor: TrustActor) {
    try {
      await this.post(tenantId, String(movementId), actor);
      return { posted: true as const, error: '' };
    } catch (e: any) {
      return { posted: false as const, error: e?.message ?? 'Could not post' };
    }
  }

  // Everything still waiting to be posted — for one trust account or all.
  async pending(tenantId: string, bankAccountId?: string) {
    const ledgers = await this.ledgerModel
      .find({
        tenantId: new Types.ObjectId(tenantId),
        ...(bankAccountId
          ? { bankAccountId: new Types.ObjectId(bankAccountId) }
          : {}),
      })
      .select('_id')
      .lean();
    const rows = await this.movementModel
      .find({
        tenantId: new Types.ObjectId(tenantId),
        ledgerId: { $in: ledgers.map((l) => l._id) },
        ...UNPOSTED_FILTER,
      })
      .lean();
    return {
      count: rows.length,
      net: round2(rows.reduce((s, r) => s + signedAmount(r), 0)),
      movements: rows,
    };
  }

  // One click: post every waiting movement, oldest first.
  async postAll(
    tenantId: string,
    bankAccountId: string | undefined,
    actor: TrustActor,
  ) {
    const { movements } = await this.pending(tenantId, bankAccountId);
    movements.sort((a: any, b: any) => +new Date(a.date) - +new Date(b.date));
    let posted = 0;
    let net = 0;
    const failed: { ref: string; error: string }[] = [];
    for (const m of movements as any[]) {
      const r = await this.tryPost(tenantId, m._id, actor);
      if (r.posted) {
        posted++;
        net += signedAmount(m);
      } else failed.push({ ref: m.ref, error: r.error });
    }
    return { posted, net: round2(net), failed };
  }
}
