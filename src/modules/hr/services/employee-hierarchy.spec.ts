import { Types } from 'mongoose';

jest.mock('uuid', () => ({ v4: () => 'uuid' }));
// Offboarding pulls in the whole HR services barrel, some of which import
// with the `src/...` alias that this repo's jest config does not map. The
// hierarchy rules don't touch it, so stub it.
jest.mock('./offboarding.service', () => ({ OffboardingService: class {} }));
jest.mock('../utils/employee-number.util', () => ({
  createWithEmployeeNumber: jest.fn(),
}));

import { createWithEmployeeNumber } from '../utils/employee-number.util';
import { EmployeeService } from './employee.service';

const tenantId = new Types.ObjectId().toString();
const teamId = new Types.ObjectId().toString();
const oid = () => new Types.ObjectId();

type Emp = Record<string, any>;

/**
 * EmployeeService with only the models the hierarchy rules touch. `people`
 * is the set of employees in the tenant; findOne matches on _id and on the
 * HOD_FILTER ($or) the way Mongo would.
 */
function build(people: Emp[]) {
  const matches = (e: Emp, q: any): boolean => {
    for (const [k, v] of Object.entries(q)) {
      if (k === 'tenantId' || k === 'employmentStatus') continue;
      if (k === '$or') {
        if (!(v as any[]).some((c) => matches(e, c))) return false;
        continue;
      }
      if (k === '_id') {
        const id = (e._id as Types.ObjectId).toString();
        if (v && typeof v === 'object' && '$ne' in (v as any)) {
          if (id === (v as any).$ne.toString()) return false;
        } else if (id !== (v as any).toString()) return false;
        continue;
      }
      if (k === 'teamId') {
        if (e.teamId?.toString() !== (v as any).toString()) return false;
        continue;
      }
      if (typeof v !== 'object' || v === null) {
        if ((e[k] ?? false) !== v) return false;
      }
    }
    return true;
  };

  const employeeModel: any = {
    findOne: jest.fn((q: any) => {
      const hit = people.find((e) => matches(e, q)) ?? null;
      const p: any = Promise.resolve(hit);
      p.select = () => ({ lean: async () => hit });
      return p;
    }),
    countDocuments: jest.fn().mockResolvedValue(0),
    findOneAndUpdate: jest.fn((_f: any, u: any) => ({
      lean: async () => ({ ...u.$set, userId: oid() }),
    })),
  };
  const teamModel: any = {
    findOne: jest.fn().mockResolvedValue({ _id: oid() }),
  };
  const userModel: any = {
    findOne: jest.fn().mockResolvedValue(null),
    create: jest.fn().mockResolvedValue({ _id: oid() }),
  };

  const svc: any = Object.create(EmployeeService.prototype);
  Object.assign(svc, {
    employeeModel,
    teamModel,
    userModel,
    locationModel: { findOne: jest.fn() },
  });
  svc.enforceUserLimit = jest.fn().mockResolvedValue(undefined);
  return { svc: svc as EmployeeService, employeeModel };
}

const base = {
  firstName: 'A',
  lastName: 'B',
  email: 'a@b.com',
  jobTitle: 'Lead',
  startDate: '2026-01-01',
  teamId,
};

const hod = (extra: Emp = {}) => ({
  _id: oid(),
  firstName: 'Hod',
  lastName: 'One',
  teamId,
  hierarchyRole: 'head_of_department',
  ...extra,
});
const manager = (extra: Emp = {}) => ({
  _id: oid(),
  firstName: 'Man',
  lastName: 'Ager',
  teamId,
  hierarchyRole: 'manager',
  ...extra,
});

describe('createEmployee — manager acting as Head of Department', () => {
  beforeEach(() => {
    (createWithEmployeeNumber as jest.Mock).mockReset();
    (createWithEmployeeNumber as jest.Mock).mockImplementation(
      async (_m: any, _t: any, build: (n: string) => any) => {
        throw Object.assign(new Error('STOP'), { built: build('EMP-0001') });
      },
    );
  });

  const create = (svc: EmployeeService, dto: any) =>
    svc.createEmployee({ ...base, ...dto } as any, tenantId, 'creator');

  it('lets a manager in a team with no head act as the HOD', async () => {
    const { svc } = build([]);
    const err: any = await create(svc, {
      hierarchyRole: 'manager',
      actsAsHod: true,
    }).catch((e) => e);
    expect(err.message).toBe('STOP');
    expect(err.built).toMatchObject({
      hierarchyRole: 'manager',
      actsAsHod: true,
      reportsToManagerId: null,
    });
    expect(err.built.reportsToTenantId.toString()).toBe(tenantId);
  });

  it('refuses when the team already has a real HOD, pointing at them', async () => {
    const { svc } = build([hod()]);
    await expect(
      create(svc, { hierarchyRole: 'manager', actsAsHod: true }),
    ).rejects.toThrow(/already the Head of Department/);
  });

  it('refuses a second acting HOD in the same team', async () => {
    const { svc } = build([manager({ actsAsHod: true })]);
    await expect(
      create(svc, { hierarchyRole: 'manager', actsAsHod: true }),
    ).rejects.toThrow(/already acting as Head of Department/);
  });

  it('refuses a real HOD where a manager is already acting as one', async () => {
    const { svc } = build([manager({ actsAsHod: true })]);
    await expect(
      create(svc, { hierarchyRole: 'head_of_department' }),
    ).rejects.toThrow(/already acting as Head of Department/);
  });

  it('only a Manager can act as HOD', async () => {
    const { svc } = build([]);
    await expect(
      create(svc, { hierarchyRole: 'regular', actsAsHod: true }),
    ).rejects.toThrow(/Only a Manager can act/);
  });

  it('an acting HOD does not report to anyone and needs a team', async () => {
    const { svc } = build([]);
    await expect(
      create(svc, {
        hierarchyRole: 'manager',
        actsAsHod: true,
        reportsToManagerId: oid().toString(),
      }),
    ).rejects.toThrow(/does not report to another employee/);
    await expect(
      create(svc, {
        hierarchyRole: 'manager',
        actsAsHod: true,
        teamId: undefined,
      }),
    ).rejects.toThrow(/must be assigned to a team/);
  });

  it('a regular can report to a manager who acts as HOD', async () => {
    const acting = manager({ actsAsHod: true });
    const { svc } = build([acting]);
    const err: any = await create(svc, {
      hierarchyRole: 'regular',
      reportsToManagerId: acting._id.toString(),
    }).catch((e) => e);
    expect(err.message).toBe('STOP');
    expect(err.built.reportsToManagerId.toString()).toBe(acting._id.toString());
  });

  it('another manager can report to the acting HOD', async () => {
    const acting = manager({ actsAsHod: true });
    const { svc } = build([acting]);
    const err: any = await create(svc, {
      hierarchyRole: 'manager',
      reportsToManagerId: acting._id.toString(),
    }).catch((e) => e);
    expect(err.message).toBe('STOP');
  });

  it('an ordinary manager still cannot be the HOD others report to', async () => {
    const plain = manager();
    const { svc } = build([plain]);
    await expect(
      create(svc, {
        hierarchyRole: 'manager',
        reportsToManagerId: plain._id.toString(),
      }),
    ).rejects.toThrow(/not a Head of Department/);
  });

  it('a manager with no HOD and no acting flag is told about the option', async () => {
    const { svc } = build([]);
    await expect(create(svc, { hierarchyRole: 'manager' })).rejects.toThrow(
      /Acts as Head of Department/,
    );
  });
});

describe('updateEmployee — toggling acting HOD', () => {
  const upd = (svc: EmployeeService, id: any, dto: any) =>
    svc.updateEmployee(id.toString(), tenantId, dto);

  it('turns a manager into the acting HOD when the team has no head', async () => {
    const m = manager({ reportsToManagerId: null });
    const { svc, employeeModel } = build([m]);
    await upd(svc, m._id, { actsAsHod: true });
    const set = employeeModel.findOneAndUpdate.mock.calls[0][1].$set;
    expect(set).toMatchObject({ actsAsHod: true, reportsToManagerId: null });
    expect(set.reportsToTenantId.toString()).toBe(tenantId);
  });

  it('refuses when the team already has a real HOD', async () => {
    const m = manager({ reportsToManagerId: oid() });
    const { svc } = build([m, hod()]);
    await expect(upd(svc, m._id, { actsAsHod: true })).rejects.toThrow(
      /already the Head of Department/,
    );
  });

  it('re-saving the acting HOD does not conflict with themself', async () => {
    const m = manager({ actsAsHod: true });
    const { svc } = build([m]);
    await expect(upd(svc, m._id, { actsAsHod: true })).resolves.toBeDefined();
  });

  it('turning it off needs a real HOD to report to', async () => {
    const m = manager({ actsAsHod: true });
    const { svc } = build([m]);
    await expect(upd(svc, m._id, { actsAsHod: false })).rejects.toThrow(
      /must report to a Head of Department/,
    );
  });

  it('turning it off and picking the HOD works', async () => {
    const m = manager({ actsAsHod: true });
    const h = hod();
    const { svc, employeeModel } = build([m, h]);
    await upd(svc, m._id, {
      actsAsHod: false,
      reportsToManagerId: h._id.toString(),
    });
    const set = employeeModel.findOneAndUpdate.mock.calls[0][1].$set;
    expect(set).toMatchObject({ actsAsHod: false, reportsToTenantId: null });
    expect(set.reportsToManagerId.toString()).toBe(h._id.toString());
  });

  it('only a Manager can be flagged', async () => {
    const r = {
      _id: oid(),
      teamId,
      hierarchyRole: 'regular',
      reportsToManagerId: oid(),
    };
    const { svc } = build([r]);
    await expect(upd(svc, r._id, { actsAsHod: true })).rejects.toThrow(
      /Only a Manager can act/,
    );
  });
});
