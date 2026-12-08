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
