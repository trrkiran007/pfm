import type { ModuleCode, TenancyQueries } from '@propsquare/application-tenancy/public';
import { ApiError } from './api-error';

/**
 * ORG-04: a disabled module rejects its API calls with 403 MODULE_DISABLED. Module controllers from
 * I2 on call this first for property-scoped routes (after authentication, before the use case).
 */
export async function requireModule(
  tenancy: TenancyQueries,
  tenantId: string | null,
  propertyId: string,
  module: ModuleCode,
): Promise<void> {
  if (!tenantId || !(await tenancy.isModuleEnabled(tenantId, propertyId, module))) {
    throw new ApiError(403, 'MODULE_DISABLED', `The ${module} module is not enabled for this property`, [{ module }]);
  }
}
