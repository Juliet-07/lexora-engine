import { Types } from 'mongoose';

jest.mock('uuid', () => ({ v4: () => 'uuid' }));
jest.mock('./offboarding.service', () => ({ OffboardingService: class {} }));

import { DisputeService } from './dispute.service';
import { EmployeeService } from './employee.service';

const oid = () => new Types.ObjectId();

describe('a Manager acting as HOD is treated as the HOD', () => {
  it('a complaint naming them goes to HR, not to a line manager', async () => {
    const svc: any = Object.create(DisputeService.prototype);
    const complainant: any = {
      _id: oid(),
      hierarchyRole: 'regular',
      reportsToManagerId: oid(),
    };
    svc.getSuperiorIds = jest.fn().mockResolvedValue([]);
    const exists = jest.fn().mockResolvedValue({ _id: 1 });
    svc.employeeModel = { exists };

    const level = await svc['determineResolverLevel'](complainant, [
      oid().toString(),
    ]);

    expect(level).toBe('tenant');
    // The lookup must match acting HODs, not only real ones.
    expect(exists.mock.calls[0][0].$or).toEqual(
      expect.arrayContaining([{ hierarchyRole: 'manager', actsAsHod: true }]),
    );
  });

  it('a complaint filed BY them goes to HR (nobody above them)', async () => {
    const svc: any = Object.create(DisputeService.prototype);
    const level = await svc['determineResolverLevel'](
      { _id: oid(), hierarchyRole: 'manager', actsAsHod: true },
      [oid().toString()],
    );
    expect(level).toBe('tenant');
  });

  it('they get a department tree of everyone who reports to them', async () => {
    const hod: any = {
      _id: oid(),
      tenantId: oid(),
      teamId: oid(),
      hierarchyRole: 'manager',
      actsAsHod: true,
    };
    const reportA = { _id: oid(), reportsToManagerId: hod._id };
    const chain = (rows: any[]) => ({
      populate: () => chain(rows),
      sort: () => chain(rows),
      lean: async () => rows,
    });
    const svc: any = Object.create(EmployeeService.prototype);
    svc.employeeModel = {
      findOne: jest.fn().mockResolvedValue(hod),
      find: jest
        .fn()
        .mockReturnValueOnce(chain([reportA]))
        .mockReturnValueOnce(chain([])),
    };
    const tree = await svc.getDepartmentTree(oid().toString());
    expect(tree.managers).toHaveLength(1);
    expect(tree.managers[0]._id).toBe(reportA._id);
  });

  it('an ordinary manager still has no department tree', async () => {
    const svc: any = Object.create(EmployeeService.prototype);
    svc.employeeModel = {
      findOne: jest
        .fn()
        .mockResolvedValue({ hierarchyRole: 'manager', actsAsHod: false }),
    };
    await expect(svc.getDepartmentTree(oid().toString())).rejects.toThrow(
      /Only a Head of Department/,
    );
  });
});
