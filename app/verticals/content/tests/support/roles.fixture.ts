import { environmentTestAccessTarget, grantTestTenantRoleAccess } from '@app/core-runtime/testing/tenant-access';
import type { TestTenantAccessHolder } from '@app/core-runtime/testing/tenant-access';
import { Effect } from 'effect';

import type { ContentTenant } from './production-http.fixture.ts';

/** Every capability Content declares, one per entrypoint. */
export const CONTENT_CAPABILITIES = [
  'commerce.content.content.create',
  'commerce.content.content.list',
  'commerce.content.content.read',
  'commerce.content.content.rename',
  'commerce.content.external-domain.read',
  'commerce.content.history.read',
  'commerce.content.publication.publish',
  'commerce.content.publication.withdraw',
  'commerce.content.revision.preview',
  'commerce.content.revision.save',
  'commerce.content.selection.change',
  'commerce.content.selection.read',
  'commerce.content.variant.create',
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
