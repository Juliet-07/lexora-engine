import { HOD_FILTER, isHeadOfDepartment } from './hierarchy.util';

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
