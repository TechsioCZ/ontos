import type { DatabaseIdentity } from './database-identity-manifest.ts';

/** Static identity data must load in build configuration without an Effect runtime. */
export const freezeIdentity = (identity: DatabaseIdentity): DatabaseIdentity =>
  Object.freeze({
    ...identity,
    cloudflareHyperdrive:
      identity.cloudflareHyperdrive === null ? null : Object.freeze({ ...identity.cloudflareHyperdrive }),
    gatewayScopeAudiences: Object.freeze([...identity.gatewayScopeAudiences]),
  });

export const SHARED_RUNTIME_IDENTITY: DatabaseIdentity = freezeIdentity({
  cloudflareHyperdrive: { binding: 'HYPERDRIVE', idVariable: 'ULTRAMODERN_CLOUDFLARE_HYPERDRIVE_ID' },
  gatewayScopeAudiences: [],
  handlesBearerAssertions: false,
  id: 'shared_runtime',
  ownerModuleKey: null,
  registersGatewayScopeGrants: false,
  role: 'ontos_runtime',
  runsActions: true,
  scopeAuthority: 'session_setting',
  urlKey: 'DATABASE_URL',
});

export const SHELL_GATEWAY_ISSUER_IDENTITY: DatabaseIdentity = freezeIdentity({
  cloudflareHyperdrive: {
    binding: 'GATEWAY_ISSUER_HYPERDRIVE',
    idVariable: 'ULTRAMODERN_CLOUDFLARE_GATEWAY_ISSUER_HYPERDRIVE_ID',
  },
  gatewayScopeAudiences: [],
  handlesBearerAssertions: true,
  id: 'shell_gateway_issuer',
  ownerModuleKey: null,
  registersGatewayScopeGrants: true,
  role: 'shell_gateway_issuer',
  runsActions: false,
  scopeAuthority: 'none',
  urlKey: 'SHELL_GATEWAY_ISSUER_DATABASE_URL',
});

/**
 * Assortment's sealed request login. Core enrolls it with every application because the Commerce
 * Search guest coverage routines and policies name this role.
 */
export const ASSORTMENT_REQUEST_IDENTITY: DatabaseIdentity = freezeIdentity({
  cloudflareHyperdrive: {
    binding: 'ASSORTMENT_HYPERDRIVE',
    idVariable: 'ULTRAMODERN_CLOUDFLARE_ASSORTMENT_HYPERDRIVE_ID',
  },
  gatewayScopeAudiences: ['assortment'],
  handlesBearerAssertions: true,
  id: 'assortment_request',
  ownerModuleKey: 'commerce.assortment',
  registersGatewayScopeGrants: false,
  role: 'assortment_runtime',
  runsActions: true,
  scopeAuthority: 'gateway_grant',
  urlKey: 'ASSORTMENT_DATABASE_URL',
});

/**
 * Assortment's release identity: the first build of Assortment's OntOS Search staff units, run by the migrator's
 * release step under a session-set Tenant scope (the Assortment request identity takes its scope only from a gateway
 * grant). It reads Assortment records only through Assortment's staff search routines and writes only Assortment's
 * staff units.
 */
export const ASSORTMENT_WORKER_IDENTITY: DatabaseIdentity = freezeIdentity({
  cloudflareHyperdrive: null,
  gatewayScopeAudiences: [],
  handlesBearerAssertions: false,
  id: 'assortment_worker',
  ownerModuleKey: 'commerce.assortment',
  registersGatewayScopeGrants: false,
  role: 'assortment_worker',
  runsActions: false,
  scopeAuthority: 'session_setting',
  urlKey: 'ASSORTMENT_WORKER_DATABASE_URL',
});

/**
 * The Core routines through which the owner identities write their own structured staff search units
 * (migration search-foundation-storage). Executable by the shared runtime, the Party request identity,
 * the Party worker (the first build of the Party unit, migration search-staff-first-build) and the
 * Assortment request identity: an explicit identity keeps only the routines its manifest names, so each
 * of those grants lists exactly these.
 */
export const STRUCTURED_SEARCH_STAFF_ROUTINES: readonly string[] = Object.freeze([
  'core.search_structured_staff_scope(uuid,text,text,text)',
  'core.search_structured_staff_keys(uuid,bigint,text,text,text,text,jsonb)',
  'core.search_structured_staff_prepare(uuid,bigint,text,text,text,text,text,bigint,text,bigint,text,uuid)',
  'core.search_structured_staff_write(uuid,bigint,text,text,text,text,bigint,text,bigint,uuid,jsonb)',
  'core.search_structured_staff_change_epoch(uuid,bigint,text,text,text,text,text,bigint,bigint)',
  'core.search_structured_staff_alias(uuid,bigint,text,text,text,text,text[],text[],text,text,boolean)',
]);

export const BEARER_ASSERTION_ROLE_SETTINGS = Object.freeze([
  'log_parameter_max_length=0',
  'log_parameter_max_length_on_error=0',
] as const);
