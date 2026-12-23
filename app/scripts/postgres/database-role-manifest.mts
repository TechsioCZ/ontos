/// <reference types="node" />

import {
  ASSORTMENT_REQUEST_DATABASE_GRANTS,
  ASSORTMENT_WORKER_DATABASE_GRANTS,
} from '../../verticals/assortment/src/db/database-grants.ts';
import {
  ASSORTMENT_REQUEST_IDENTITY,
  ASSORTMENT_WORKER_IDENTITY,
  databaseRoleSettings,
  PARTY_REGISTRY_REQUEST_IDENTITY,
  PARTY_REGISTRY_WORKER_IDENTITY,
  SHARED_RUNTIME_IDENTITY,
  SHELL_GATEWAY_ISSUER_IDENTITY,
  TRUST_ROUTINES,
} from '../../packages/core-runtime/src/db/database-identities.ts';
import type {
  DatabaseAcceptedFinding,
  DatabaseIdentity,
  DatabaseRoleGrants,
  DatabaseTableGrant,
} from '../../packages/core-runtime/src/db/database-identities.ts';
import {
  PARTY_REGISTRY_REQUEST_DATABASE_GRANTS,
  PARTY_REGISTRY_WORKER_DATABASE_GRANTS,
} from '../../verticals/party-registry/src/db/database-grants.ts';
import { SHARED_RUNTIME_OWNER_READ_FUNCTIONS, SHARED_RUNTIME_TABLE_GRANT_EXCEPTIONS } from './runtime-role-grants.mts';

export { TRUST_ROUTINES } from '../../packages/core-runtime/src/db/database-identities.ts';

const routinesExecutableBy = (role: string): readonly string[] =>
  TRUST_ROUTINES.flatMap(({ executableBy, signature }) => (executableBy.includes(role) ? [signature] : []));

export type DatabaseRoleGrantManifestEntry =
  | {
      readonly acceptedFindings: readonly DatabaseAcceptedFinding[];
      readonly databaseTemporary: true;
      readonly identity: DatabaseIdentity;
      readonly kind: 'legacy_shared';
      /** Owner-published read functions the owners' migrations grant to this role. */
      readonly ownerReadFunctions?: typeof SHARED_RUNTIME_OWNER_READ_FUNCTIONS;
      readonly revokedSchemas: readonly string[];
      readonly roleSettings: readonly string[];
      readonly tableGrantExceptions?: readonly DatabaseTableGrant[];
    }
  | {
      readonly databaseTemporary: false;
      readonly grants: DatabaseRoleGrants;
      readonly identity: DatabaseIdentity;
      readonly kind: 'explicit';
      readonly roleSettings: readonly string[];
    };

const SHARED_RUNTIME_BASELINE_REASON = 'pre-pilot shared-runtime baseline for non-pilot verticals';

export const DATABASE_ROLE_GRANT_MANIFEST: readonly DatabaseRoleGrantManifestEntry[] = [
  {
    acceptedFindings: [
      'runtime_role_has_cross_schema_dml',
      'runtime_role_can_forge_trusted_context',
      'runtime_role_can_execute_security_definer',
      'runtime_role_has_temporary_authority',
    ].map((code) => ({ code, objects: 'all', reason: SHARED_RUNTIME_BASELINE_REASON })),
    databaseTemporary: true,
    identity: SHARED_RUNTIME_IDENTITY,
    kind: 'legacy_shared',
    ownerReadFunctions: SHARED_RUNTIME_OWNER_READ_FUNCTIONS,
    revokedSchemas: ['party', 'contacts'],
    roleSettings: databaseRoleSettings(SHARED_RUNTIME_IDENTITY),
    tableGrantExceptions: SHARED_RUNTIME_TABLE_GRANT_EXCEPTIONS,
  },
  {
    databaseTemporary: false,
    grants: {
      acceptedFindings: [],
      routines: routinesExecutableBy(SHELL_GATEWAY_ISSUER_IDENTITY.role),
      schemas: ['trust'],
      sequences: [],
      tables: [],
    },
    identity: SHELL_GATEWAY_ISSUER_IDENTITY,
    kind: 'explicit',
    roleSettings: databaseRoleSettings(SHELL_GATEWAY_ISSUER_IDENTITY),
  },
  {
    databaseTemporary: false,
    grants: ASSORTMENT_REQUEST_DATABASE_GRANTS,
    identity: ASSORTMENT_REQUEST_IDENTITY,
    kind: 'explicit',
    roleSettings: databaseRoleSettings(ASSORTMENT_REQUEST_IDENTITY),
  },
  {
    databaseTemporary: false,
    grants: PARTY_REGISTRY_REQUEST_DATABASE_GRANTS,
    identity: PARTY_REGISTRY_REQUEST_IDENTITY,
    kind: 'explicit',
    roleSettings: databaseRoleSettings(PARTY_REGISTRY_REQUEST_IDENTITY),
  },
  {
    databaseTemporary: false,
    grants: PARTY_REGISTRY_WORKER_DATABASE_GRANTS,
    identity: PARTY_REGISTRY_WORKER_IDENTITY,
    kind: 'explicit',
    roleSettings: databaseRoleSettings(PARTY_REGISTRY_WORKER_IDENTITY),
  },
  {
    databaseTemporary: false,
    grants: ASSORTMENT_WORKER_DATABASE_GRANTS,
    identity: ASSORTMENT_WORKER_IDENTITY,
    kind: 'explicit',
    roleSettings: databaseRoleSettings(ASSORTMENT_WORKER_IDENTITY),
  },
];

export const manifestEntryForRole = (role: string): DatabaseRoleGrantManifestEntry | undefined =>
  DATABASE_ROLE_GRANT_MANIFEST.find((entry) => entry.identity.role === role);
