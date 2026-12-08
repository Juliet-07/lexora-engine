import { Injectable, UnauthorizedException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  TenantSubscription,
  TenantSubscriptionDocument,
} from '../../super_admin/schemas/subscription.schema';
import { UserType } from '../../../common/interfaces/user-role.enum';
import {
  SUBSCRIPTION_ENDED_MESSAGE,
  TRIAL_ENDED_MESSAGE,
  subscriptionAccess,
} from '../../../common/utils/subscription-expiry.util';

/**
 * Real-time "has this tenant's trial/subscription run out?" gate.
 *
 * Read-only on purpose: it never changes data (the nightly job in
 * SubscriptionExpiryService does the formal deactivation + email), it only
 * refuses entry the moment the end date passes — at login and on every
 * authenticated request — so an expired tenant is locked out immediately
 * instead of whenever a scheduled job next runs.
 */
@Injectable()
export class SubscriptionAccessService {
  /** tenantId → instant until which a *positive* decision stays valid. */
  private readonly allowedUntil = new Map<string, number>();
  private static readonly MAX_CACHE_MS = 60_000;

  constructor(
    @InjectModel(TenantSubscription.name)
    private readonly subscriptionModel: Model<TenantSubscriptionDocument>,
  ) {}

  /** The tenant a user belongs to: the owner is their own tenant. */
  resolveTenantId(user: {
    _id?: any;
    sub?: string;
    userType?: string;
    tenantId?: any;
  }): string | null {
    if (user.userType === UserType.SUPER_ADMIN) return null;
    if (user.userType === UserType.TENANT) {
      return (user._id ?? user.sub)?.toString() ?? null;
    }
    return user.tenantId?.toString() ?? null;
  }

  /** Throws UnauthorizedException (401, so the apps end the session) when the tenant's access has lapsed. */
  async assertAccess(tenantId: string | null | undefined): Promise<void> {
    if (!tenantId || !Types.ObjectId.isValid(tenantId)) return;

    const now = Date.now();
    const cachedUntil = this.allowedUntil.get(tenantId);
    if (cachedUntil && cachedUntil > now) return;

    const sub = await this.subscriptionModel
      .findOne({ tenantId: new Types.ObjectId(tenantId) })
      .select('status trialEndsAt currentPeriodEnd')
      .lean();

    const access = subscriptionAccess(sub as any, new Date(now));

    if (!access.allowed) {
      this.allowedUntil.delete(tenantId); // never cache a refusal
      throw new UnauthorizedException(
        access.reason === 'trial_ended'
          ? TRIAL_ENDED_MESSAGE
          : SUBSCRIPTION_ENDED_MESSAGE,
      );
    }

    // Cache briefly, never past the end date itself.
    const ttlEnd = Math.min(
      now + SubscriptionAccessService.MAX_CACHE_MS,
      access.validUntil ? access.validUntil.getTime() : Infinity,
    );
    this.allowedUntil.set(tenantId, ttlEnd);
    if (this.allowedUntil.size > 5000) this.allowedUntil.clear();
  }

  /** Forget a cached decision (e.g. right after a renewal). */
  invalidate(tenantId: string): void {
    this.allowedUntil.delete(tenantId);
  }
}
