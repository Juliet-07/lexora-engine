import { applyDecorators, SetMetadata, UseGuards } from '@nestjs/common';
import { MODULE_ACCESS_KEY } from './requires-module.decorator';
import { ModuleAccessGuard } from '../guards/module-access.guard';
import { PlatformModuleKey } from '../interfaces/user-role.enum';

/**
 * Same rule as `@RequiresModule` — the caller must be the account owner
 * (userType TENANT) or an employee whose staff role unlocks one of these
 * modules — but this one actually enforces it.
 *
 * `@RequiresModule` on its own only tags the route: `ModuleAccessGuard`
 * is not registered as a global guard, so the tag alone checks nothing.
 * Use this on any controller that admits `UserType.EMPLOYEE`, otherwise
 * every employee in the tenant gets in, not just the module's staff.
 *
 * (Kept out of decorators/index.ts on purpose: the guard imports that
 * barrel, so re-exporting from there would create an import cycle.)
 */
export const EnforceModule = (...modules: PlatformModuleKey[]) =>
  applyDecorators(
    SetMetadata(MODULE_ACCESS_KEY, modules),
    UseGuards(ModuleAccessGuard),
  );
