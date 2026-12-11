import type { ModuleEntrypointAccess } from './module-entrypoint.ts';
import type { TenantModuleState } from './tenant-module-state-service.ts';

const allowedAccessByState: Readonly<Record<TenantModuleState, ReadonlySet<ModuleEntrypointAccess>>> = Object.freeze({
  active: new Set<ModuleEntrypointAccess>(['background', 'historical_read', 'read', 'write']),
  archived: new Set<ModuleEntrypointAccess>(['historical_read']),
  deprecated: new Set<ModuleEntrypointAccess>(['historical_read', 'read']),
  inactive: new Set<ModuleEntrypointAccess>(['historical_read']),
  quarantined: new Set<ModuleEntrypointAccess>(),
  read_only: new Set<ModuleEntrypointAccess>(['historical_read', 'read']),
  suspended: new Set<ModuleEntrypointAccess>(['historical_read']),
});

/**
 * Whether a module in `state` admits entrypoints of `access`: the one table the module state gate, Shell
 * discovery and the OntOS Search staff reconciliation decide by.
 */
export const moduleStateAllowsAccess = (state: TenantModuleState, access: ModuleEntrypointAccess): boolean =>
  allowedAccessByState[state].has(access);
