jest.mock('uuid', () => ({ v4: () => 'test-id' }));

import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ContactService } from '../../modules/crm/crm/services';
import { Reflector } from '@nestjs/core';
import { RolesGuard } from './roles.guard';
import { ModuleAccessGuard } from './module-access.guard';
import { ContactController } from '../../modules/crm/crm/controllers/contact.controller';
import { MandateController } from '../../modules/crm/projects/controllers/mandate.controller';
import { KycController } from '../../modules/kyc/kyc.controller';
import { HrTenantController } from '../../modules/hr/controllers/hr.controller';
import { FinanceSettingsController } from '../../modules/crm/finance/controllers/finance-settings.controller';
import { HealthScoreController } from '../../modules/grc/health-score/health-score.controller';

// The access rule the app really runs: RolesGuard (global) then, on the
// controllers that use @EnforceModule, ModuleAccessGuard. Each persona is
// pushed through the same two guards the request pipeline uses.

const reflector = new Reflector();
const rolesGuard = new RolesGuard(reflector);
const moduleGuard = new ModuleAccessGuard(reflector);

type Persona = { userType: string; roles: string[] };
const owner: Persona = { userType: 'tenant', roles: ['tenant_owner'] };
const plain: Persona = { userType: 'employee', roles: [] };
const crm: Persona = { userType: 'employee', roles: ['crm_manager'] };
const aml: Persona = { userType: 'employee', roles: ['aml_compliance_officer'] };
const hr: Persona = { userType: 'employee', roles: ['hr_manager'] };
const fin: Persona = { userType: 'employee', roles: ['finance_manager'] };
const grc: Persona = { userType: 'employee', roles: ['grc_compliance_officer'] };
const client: Persona = { userType: 'client', roles: [] };

function ctx(controller: any, method: string, user: Persona) {
  return {
    getClass: () => controller,
    getHandler: () => controller.prototype[method],
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  } as unknown as ExecutionContext;
}

// Mirrors the guard order: global RolesGuard, then the route's own guards.
function allowed(controller: any, method: string, user: Persona): boolean {
  try {
    const c = ctx(controller, method, user);
    if (!rolesGuard.canActivate(c)) return false;
    const guards: any[] = Reflect.getMetadata('__guards__', controller) ?? [];
    return guards.every((g) =>
      g === ModuleAccessGuard ? moduleGuard.canActivate(c) : true,
    );
  } catch (e) {
    if (e instanceof ForbiddenException) return false;
    throw e;
  }
}

describe('staff role access to module controllers', () => {
  it('the guard resolves inside a real Nest module (Reflector injected)', async () => {
    const mod = await Test.createTestingModule({
      controllers: [ContactController],
      providers: [{ provide: ContactService, useValue: {} }],
    }).compile();
    expect(mod.get(ContactController)).toBeDefined();
  });

  describe('CRM', () => {
    it.each([['getAll'], ['create']])('contacts.%s', (m) => {
      expect(allowed(ContactController, m, owner)).toBe(true);
      expect(allowed(ContactController, m, crm)).toBe(true);
      expect(allowed(ContactController, m, plain)).toBe(false);
      expect(allowed(ContactController, m, hr)).toBe(false);
      expect(allowed(ContactController, m, aml)).toBe(false);
      expect(allowed(ContactController, m, client)).toBe(false);
    });

    it('mandates follow the same rule', () => {
      const m = Object.getOwnPropertyNames(MandateController.prototype).find(
        (n) => n !== 'constructor',
      )!;
      expect(allowed(MandateController, m, crm)).toBe(true);
      expect(allowed(MandateController, m, plain)).toBe(false);
    });
  });

  describe('KYC / AML', () => {
    it('lets the AML Compliance Officer read and act, blocks everyone else', () => {
      expect(allowed(KycController, 'getRiskDashboard', owner)).toBe(true);
      expect(allowed(KycController, 'getRiskDashboard', aml)).toBe(true);
      expect(allowed(KycController, 'createRule', aml)).toBe(true);
      expect(allowed(KycController, 'getRiskDashboard', plain)).toBe(false);
      expect(allowed(KycController, 'getRiskDashboard', crm)).toBe(false);
      expect(allowed(KycController, 'createRule', crm)).toBe(false);
    });
  });

  describe('HR (the module check now really runs)', () => {
    it('admits HR Manager, rejects plain employees and other staff roles', () => {
      const m = 'findAll' in HrTenantController.prototype ? 'findAll' : Object.getOwnPropertyNames(HrTenantController.prototype).find((n) => n !== 'constructor')!;
      expect(allowed(HrTenantController, m, owner)).toBe(true);
      expect(allowed(HrTenantController, m, hr)).toBe(true);
      expect(allowed(HrTenantController, m, plain)).toBe(false);
      expect(allowed(HrTenantController, m, fin)).toBe(false);
      expect(allowed(HrTenantController, m, crm)).toBe(false);
    });
  });

  describe('Finance settings', () => {
    it('is for the Finance Manager, not the CRM Manager', () => {
      const m = Object.getOwnPropertyNames(
        FinanceSettingsController.prototype,
      ).find((n) => n !== 'constructor')!;
      expect(allowed(FinanceSettingsController, m, fin)).toBe(true);
      expect(allowed(FinanceSettingsController, m, owner)).toBe(true);
      expect(allowed(FinanceSettingsController, m, crm)).toBe(false);
      expect(allowed(FinanceSettingsController, m, plain)).toBe(false);
    });
  });

  describe('GRC health score', () => {
    it('GRC officers can save settings and commentary', () => {
      expect(allowed(HealthScoreController, 'settings', grc)).toBe(true);
      expect(allowed(HealthScoreController, 'commentary', grc)).toBe(true);
      expect(allowed(HealthScoreController, 'settings', plain)).toBe(false);
    });
  });
});
