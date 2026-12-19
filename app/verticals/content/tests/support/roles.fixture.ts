import { environmentTestAccessTarget, grantTestTenantRoleAccess } from '@app/core-runtime/testing/tenant-access';
import type { TestTenantAccessHolder } from '@app/core-runtime/testing/tenant-access';
import type { PgClient } from '@effect/sql-pg';
import { Effect } from 'effect';
import { randomUUID } from 'node:crypto';

import { RecordKeySchema, TenantIdSchema } from '../../../../packages/core-runtime/src/access/ids.ts';
import {
  insertAssignment,
  insertRoleWithCells,
  tenantScopeIdOf,
} from '../../../../packages/core-runtime/tests/support/access-scenarios/scenario.ts';

import type { ContentTenant } from './production-http.fixture.ts';

/** Every capability Content declares, one per entrypoint. */
export const CONTENT_CAPABILITIES = [
  'commerce.content.article-image.read',
  'commerce.content.content.create',
  'commerce.content.content.list',
  'commerce.content.content.read',
  'commerce.content.content.rename',
  'commerce.content.external-domain.change',
  'commerce.content.external-domain.read',
  'commerce.content.history.read',
  'commerce.content.media.read',
  'commerce.content.publication.publish',
  'commerce.content.publication.withdraw',
  'commerce.content.published-changes.read',
  'commerce.content.published-set.read',
  'commerce.content.published.read',
  'commerce.content.revision.preview',
  'commerce.content.revision.save',
  'commerce.content.selection.change',
  'commerce.content.selection.read',
  'commerce.content.variant.create',
  'commerce.content.wording.read',
] as const;

/** Grants each named Principal of the Tenant exactly the listed capabilities, through the access-admin writer. */
export const grantContentCapabilities = (
  tenant: ContentTenant,
  holders: readonly [TestTenantAccessHolder, ...TestTenantAccessHolder[]],
) =>
  environmentTestAccessTarget.pipe(
    Effect.flatMap((target) =>
      grantTestTenantRoleAccess({
        ...target,
        holders,
        legalEntityIds: [tenant.legalEntityId],
        tenantId: tenant.tenantId,
      }),
    ),
    Effect.orDie,
  );

/**
 * A role granting the capabilities on the named records only, written as the access-admin API stores a restricted one.
 * The next role change of the Tenant projects it into SpiceDB.
 */
export const insertRestrictedRole = Effect.fn('ContentTest.restrictedRole')(function* restrictedRole(
  administrator: PgClient.PgClient,
  input: {
    readonly capabilityKeys: readonly [string, ...string[]];
    readonly principalId: string;
    readonly recordKeys: readonly [string, ...string[]];
    readonly tenantId: string;
  },
) {
  const tenantId = TenantIdSchema.make(input.tenantId);
  const scopeId = yield* tenantScopeIdOf(administrator, tenantId);
  const [catalog] = yield* administrator<{ readonly catalog_snapshot_id: string }>`
    select catalog_snapshot_id from core.access_role_revisions where tenant_id = ${input.tenantId} limit 1`;
  const [roleId, roleRevisionId, incarnationId] = [randomUUID(), randomUUID(), randomUUID()];
  const [first, ...others] = input.recordKeys;
  yield* insertRoleWithCells(administrator, tenantId, {
    capabilityKeys: input.capabilityKeys,
    catalogSnapshotId: catalog?.catalog_snapshot_id ?? '',
    createdBy: input.principalId,
    roleId,
    roleRevisionId,
    scopeId,
    selector: {
      _tag: 'targets',
      recordKeys: [RecordKeySchema.make(first), ...others.map((key) => RecordKeySchema.make(key))],
    },
  });
  yield* insertAssignment(administrator, tenantId, {
    assignedBy: input.principalId,
    incarnationId,
    principalId: input.principalId,
    roleId,
    roleRevisionId,
    scopeId,
  });
}, Effect.orDie);
