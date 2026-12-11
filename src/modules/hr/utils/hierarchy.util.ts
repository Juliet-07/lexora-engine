import { Types } from 'mongoose';
import { EmployeeHierarchyRole } from '../schemas/employee.schema';

/**
 * Lean organisations have no separate Head of Department. For them a Manager
 * can be marked "acts as Head of Department" (`actsAsHod`): they stay a
 * Manager — their own team still reports to them — but they sit at the top of
 * their team, report straight to the organisation, and everywhere the
 * platform looks for "the team's HOD" this person counts.
 *
 * Keep every "is this the HOD?" decision going through here so the two kinds
 * of head can never drift apart.
 */
export function isHeadOfDepartment(
  e:
    | { hierarchyRole?: string | null; actsAsHod?: boolean | null }
    | null
    | undefined,
): boolean {
  if (!e) return false;
  return (
    e.hierarchyRole === EmployeeHierarchyRole.HEAD_OF_DEPARTMENT ||
    (e.hierarchyRole === EmployeeHierarchyRole.MANAGER && !!e.actsAsHod)
  );
}

/**
 * True when this person reports straight to the organisation (the account
 * owner) rather than to a Manager or Head of Department: a Head of
 * Department, a Manager acting as one, or — in a lean organisation with no
 * managers at all — a regular employee set to "reports directly to the
 * owner". The owner's own record carries `reportsToTenantId` too, so it is
 * excluded: nobody reviews the owner.
 *
 * The owner is the reviewer / resolver for all of these people.
 */
export function reportsToOwner(
  e:
    | {
        hierarchyRole?: string | null;
        actsAsHod?: boolean | null;
        reportsToTenantId?: unknown;
      }
    | null
    | undefined,
): boolean {
  if (!e || e.hierarchyRole === EmployeeHierarchyRole.OWNER) return false;
  return isHeadOfDepartment(e) || !!e.reportsToTenantId;
}

/**
 * Mongo filter matching everyone who reports straight to the owner `tenantId`
 * (see reportsToOwner), excluding the owner's own record.
 */
export function reportsToOwnerFilter(tenantId: Types.ObjectId | string) {
  return {
    reportsToTenantId: new Types.ObjectId(tenantId.toString()),
    hierarchyRole: { $ne: EmployeeHierarchyRole.OWNER },
  };
}

/**
 * Mongo filter matching every Head of Department — a real one, or a Manager
 * acting as one. Spread it into a query: `{ tenantId, ...HOD_FILTER }`.
 * It uses `$or`, so don't spread it into a query that already has one — use
 * `{ $and: [HOD_FILTER, other] }` there.
 */
export const HOD_FILTER = {
  $or: [
    { hierarchyRole: EmployeeHierarchyRole.HEAD_OF_DEPARTMENT },
    { hierarchyRole: EmployeeHierarchyRole.MANAGER, actsAsHod: true },
  ],
};

// ─────────────────────────────────────────────────────────────
// One person leading several teams
//
// In a lean organisation one Manager (or Head of Department) can look after
// more than one team. They keep their own team (`teamId`) and list the other
// teams they also lead in `additionalTeamIds`. People in any of those teams
// can report to them, and they count as the head of each of those teams.
// ─────────────────────────────────────────────────────────────

type TeamLeaderLike =
  | {
      hierarchyRole?: string | null;
      teamId?: unknown;
      additionalTeamIds?: unknown[] | null;
    }
  | null
  | undefined;

const idStr = (v: unknown): string => String(v);

/**
 * Every team this person leads, as id strings: their own team plus any
 * additional ones. Only a Manager or Head of Department can lead extra teams,
 * so for anyone else this is just their own team (or nothing).
 */
export function ledTeamIds(e: TeamLeaderLike): string[] {
  if (!e) return [];
  const ids: string[] = [];
  if (e.teamId) ids.push(idStr(e.teamId));
  const canLeadMore =
    e.hierarchyRole === EmployeeHierarchyRole.MANAGER ||
    e.hierarchyRole === EmployeeHierarchyRole.HEAD_OF_DEPARTMENT;
  if (canLeadMore) {
    for (const t of e.additionalTeamIds ?? []) {
      if (t) ids.push(idStr(t));
    }
  }
  return [...new Set(ids)];
}

/** True when this person's own team, or one of their additional teams, is `teamId`. */
export function leadsTeam(
  e: TeamLeaderLike,
  teamId: unknown | null | undefined,
): boolean {
  if (!teamId) return false;
  return ledTeamIds(e).includes(idStr(teamId));
}

/** Mongo filter: employees whose own team or additional teams include any of `teamIds`. */
export function inAnyTeamFilter(teamIds: Array<Types.ObjectId | string>) {
  const ids = teamIds.map((t) => new Types.ObjectId(t.toString()));
  return {
    $or: [{ teamId: { $in: ids } }, { additionalTeamIds: { $in: ids } }],
  };
}

/**
 * Mongo filter: the heads (real HOD, or Manager acting as one) of any of
 * `teamIds` — including a head who leads that team as an additional team.
 * Spread into a query: `{ tenantId, ...headsOfTeamsFilter([teamId]) }`.
 */
export function headsOfTeamsFilter(teamIds: Array<Types.ObjectId | string>) {
  return { $and: [HOD_FILTER, inAnyTeamFilter(teamIds)] };
}
