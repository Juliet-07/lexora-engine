// One definition of "a subscription is about to expire", shared by the
// reminder emails (SubscriptionExpiryService) and the tenant dashboard
// indicator, so the two can never disagree about when a warning starts.

/** Length of the free trial, in days. */
export const TRIAL_DAYS = 14;

/** End of a trial that starts at `from`. */
export function trialEndDate(from: Date = new Date()): Date {
  const end = new Date(from);
  end.setDate(end.getDate() + TRIAL_DAYS);
  return end;
}

/** Days before expiry on which a reminder email goes out. */
export const EXPIRY_WARNING_DAYS = [7, 3, 1];

export type ExpiryStage = 'notice' | 'important' | 'urgent';

export interface SubscriptionExpiry {
  expiresAt: Date;
  /** Whole days left, rounded up; 0 once the end date has passed. */
  daysLeft: number;
  /** null while the subscription is further from expiry than the first reminder. */
  stage: ExpiryStage | null;
  isTrial: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** notice ≤ first reminder (7 days), important ≤ 3 days, urgent ≤ 1 day. */
export function expiryStage(daysLeft: number): ExpiryStage | null {
  const [first, second, last] = EXPIRY_WARNING_DAYS;
  if (daysLeft <= last) return 'urgent';
  if (daysLeft <= second) return 'important';
  if (daysLeft <= first) return 'notice';
  return null;
}

/**
 * Where a tenant's subscription stands against its end date. Null when there
 * is nothing to count down to (no subscription, no end date) or the
 * subscription is already cancelled/expired — those have their own screens.
 */
export function subscriptionExpiry(
  sub:
    | {
        status?: string | null;
        currentPeriodEnd?: Date | string | null;
        trialEndsAt?: Date | string | null;
      }
    | null
    | undefined,
  now: Date = new Date(),
): SubscriptionExpiry | null {
  if (!sub) return null;
  const isTrial = sub.status === 'trial';
  if (!isTrial && sub.status !== 'active') return null;
  const end = isTrial
    ? (sub.trialEndsAt ?? sub.currentPeriodEnd)
    : sub.currentPeriodEnd;
  if (!end) return null;
  const expiresAt = new Date(end);
  const daysLeft = Math.max(
    0,
    Math.ceil((expiresAt.getTime() - now.getTime()) / DAY_MS),
  );
  return { expiresAt, daysLeft, stage: expiryStage(daysLeft), isTrial };
}

// ─────────────────────────────────────────────────────────────
// Access decision — the single rule for "may this tenant be in the
// app right now?". Used at login, on every authenticated request and
// by the nightly deactivation job, so they can never disagree.
// ─────────────────────────────────────────────────────────────

export interface SubscriptionAccess {
  allowed: boolean;
  /** Why access is blocked (undefined while allowed). */
  reason?: 'trial_ended' | 'subscription_ended';
  /**
   * While allowed: the instant access ends (null = no end date, never
   * lapses by date). Lets callers cache the decision safely.
   */
  validUntil: Date | null;
}

export const TRIAL_ENDED_MESSAGE =
  'Your free trial has ended. Please upgrade your plan to regain access.';
export const SUBSCRIPTION_ENDED_MESSAGE =
  'Your subscription has ended. Please renew your plan to regain access.';

/** The date a trial/active subscription runs out, or null if it has none. */
export function subscriptionEndDate(
  sub:
    | {
        status?: string | null;
        currentPeriodEnd?: Date | string | null;
        trialEndsAt?: Date | string | null;
      }
    | null
    | undefined,
): Date | null {
  if (!sub) return null;
  const end =
    sub.status === 'trial'
      ? (sub.trialEndsAt ?? sub.currentPeriodEnd)
      : sub.currentPeriodEnd;
  return end ? new Date(end) : null;
}

/**
 * Decide whether a tenant's subscription still grants access.
 *
 *  - no subscription record  → allowed (never lock out a legacy tenant by guess)
 *  - status `expired`        → blocked, whatever the dates say
 *  - status `trial`/`active` → blocked once its end date has passed
 *  - anything else           → allowed (cancelled/suspended are handled by the
 *                              super admin through account status)
 */
export function subscriptionAccess(
  sub:
    | {
        status?: string | null;
        currentPeriodEnd?: Date | string | null;
        trialEndsAt?: Date | string | null;
      }
    | null
    | undefined,
  now: Date = new Date(),
): SubscriptionAccess {
  if (!sub) return { allowed: true, validUntil: null };

  const wasTrial =
    sub.status === 'trial' || (sub.status === 'expired' && !!sub.trialEndsAt);

  if (sub.status === 'expired') {
    return {
      allowed: false,
      reason: wasTrial ? 'trial_ended' : 'subscription_ended',
      validUntil: null,
    };
  }

  if (sub.status !== 'trial' && sub.status !== 'active') {
    return { allowed: true, validUntil: null };
  }

  const end = subscriptionEndDate(sub);
  if (!end) return { allowed: true, validUntil: null };
  if (end.getTime() <= now.getTime()) {
    return {
      allowed: false,
      reason: sub.status === 'trial' ? 'trial_ended' : 'subscription_ended',
      validUntil: null,
    };
  }
  return { allowed: true, validUntil: end };
}
