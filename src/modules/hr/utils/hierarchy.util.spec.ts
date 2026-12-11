import {
  HOD_FILTER,
  isHeadOfDepartment,
  reportsToOwner,
} from './hierarchy.util';

describe('isHeadOfDepartment', () => {
  it('counts a real Head of Department', () => {
    expect(isHeadOfDepartment({ hierarchyRole: 'head_of_department' })).toBe(
      true,
    );
  });
  it('counts a Manager acting as Head of Department', () => {
    expect(
      isHeadOfDepartment({ hierarchyRole: 'manager', actsAsHod: true }),
    ).toBe(true);
  });
  it('does not count an ordinary manager, a regular, or nobody', () => {
    expect(isHeadOfDepartment({ hierarchyRole: 'manager' })).toBe(false);
    expect(
      isHeadOfDepartment({ hierarchyRole: 'manager', actsAsHod: false }),
    ).toBe(false);
    expect(
      isHeadOfDepartment({ hierarchyRole: 'regular', actsAsHod: true }),
    ).toBe(false);
    expect(isHeadOfDepartment(null)).toBe(false);
  });
  it('exposes a Mongo filter for both kinds', () => {
    expect(HOD_FILTER.$or).toEqual([
      { hierarchyRole: 'head_of_department' },
      { hierarchyRole: 'manager', actsAsHod: true },
    ]);
  });
});

describe('reportsToOwner', () => {
  const owner = new (require('mongoose').Types.ObjectId)();
  it('counts Heads of Department and acting HODs', () => {
    expect(reportsToOwner({ hierarchyRole: 'head_of_department' })).toBe(true);
    expect(reportsToOwner({ hierarchyRole: 'manager', actsAsHod: true })).toBe(
      true,
    );
  });
  it('counts a regular employee set to report straight to the owner', () => {
    expect(
      reportsToOwner({ hierarchyRole: 'regular', reportsToTenantId: owner }),
    ).toBe(true);
  });
  it('does not count someone under a manager, or the owner themself', () => {
    expect(
      reportsToOwner({ hierarchyRole: 'regular', reportsToTenantId: null }),
    ).toBe(false);
    expect(
      reportsToOwner({ hierarchyRole: 'owner', reportsToTenantId: owner }),
    ).toBe(false);
    expect(reportsToOwner(null)).toBe(false);
  });
});
