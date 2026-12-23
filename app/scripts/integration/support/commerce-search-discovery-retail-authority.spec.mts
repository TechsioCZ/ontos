import { randomUUID } from 'node:crypto';

import type { DatabaseConnectionPair } from '@app/core-runtime';
import type { PgClient } from '@effect/sql-pg';
import { migrate } from 'drizzle-orm/effect-postgres/migrator';
import { Effect, Redacted } from 'effect';

import {
  externalIdentityDeployment,
  externalIdentityGrant,
  PORTAL_PASSWORD,
  PORTAL_TRUSTED_ORIGIN,
  portalRealmEnvironment,
  revokeRetailPermission,
  seedPortalIdentity,
  seedRetailProfile,
} from '../../../apps/shell-super-app/tests/support/commerce-storefront-customer.ts';
import { PrincipalIdSchema } from '../../../packages/core-runtime/src/access/ids.ts';
import type { CoreDatabaseExecutor } from '../../../packages/core-runtime/src/db/types.ts';
import { grantCommercePortalAuthRuntimePrivileges } from '../../../verticals/commerce-customer-context/scripts/bootstrap-portal-auth-runtime-role.mts';
import { parseCommercePortalAuthDatabaseConfig } from '../../../verticals/commerce-customer-context/scripts/portal-auth-database-config.mts';

export const seedDiscoveryClient = Effect.fn('Discovery.seedClient')(function* seedClient(
  admin: PgClient.PgClient,
  tenantId: string,
) {
  const clientId = PrincipalIdSchema.make(randomUUID());
  yield* admin`insert into core.principals (principal_id, tenant_id, kind, display_name, status)
    values (${clientId}, ${tenantId}, 'service', 'D26 discovery storefront', 'active')`;
  return clientId;
});

/** Shell fixes its workload grants at startup. The client's token-only key cannot recheck a Core binding for CCC. */
export const prepareDiscoveryRetail = Effect.fn('Discovery.prepareRetail')(function* prepareRetail(input: {
  readonly admin: PgClient.PgClient;
  readonly connections: DatabaseConnectionPair;
  readonly executor: CoreDatabaseExecutor;
  readonly legalEntityId: string;
  readonly metrics: boolean;
  readonly providerOrigin: string;
  readonly tenantId: string;
}) {
  const { admin, connections, legalEntityId, providerOrigin, tenantId } = input;
  const databaseUrl = connections.runtime.connectionString;
  // A colocated realm has its schema but no journal rows in the clone. Otherwise migrate into this clone only.
  const [realm] = yield* admin<{
    readonly missing: boolean;
  }>`select to_regnamespace('commerce_auth') is null as missing`;
  if (realm?.missing === true) {
    yield* Effect.suspend(() =>
      migrate(input.executor, {
        migrationsFolder: new URL('../../../verticals/commerce-customer-context/drizzle-portal-auth/', import.meta.url)
          .pathname,
        migrationsSchema: 'drizzle',
        migrationsTable: '__drizzle_migrations_commerce_portal_auth',
      }),
    );
  }
  yield* grantCommercePortalAuthRuntimePrivileges(
    admin,
    yield* parseCommercePortalAuthDatabaseConfig({
      COMMERCE_PORTAL_AUTH_DATABASE_ADMIN_URL: connections.admin.connectionString,
      COMMERCE_PORTAL_AUTH_DATABASE_URL: databaseUrl,
    }),
  );

  const clientId = yield* seedDiscoveryClient(admin, tenantId);
  const bindingReaderId = PrincipalIdSchema.make(randomUUID());
  yield* admin`insert into core.principals (principal_id, tenant_id, kind, display_name, status)
    values (${bindingReaderId}, ${tenantId}, 'service', 'D26 Customer Context binding reader', 'active')`;
  // Shell refuses session revalidation by a Principal that also reads identity bindings.
  const revalidatorId = input.metrics ? PrincipalIdSchema.make(randomUUID()) : undefined;
  if (revalidatorId !== undefined) {
    yield* admin`insert into core.principals (principal_id, tenant_id, kind, display_name, status)
      values (${revalidatorId}, ${tenantId}, 'service', 'D26 customer session revalidator', 'active')`;
  }
  const workloads = [{ principalId: clientId, tenantId }];
  const company = { legalEntityId, tenantId };
  const customer = yield* seedPortalIdentity({ admin }, company);
  const profile = yield* seedRetailProfile({ admin }, company, customer.principalId, customer);
  const revokeAccess = revokeRetailPermission(
    { admin },
    {
      ...company,
      actorPrincipalId: customer.principalId,
      bindingId: profile.bindingId,
      permissionCode: 'retail.profile.read',
    },
  ).pipe(
    Effect.filterOrFail(
      (outcome) => outcome === 'PERMISSION_REVOKED',
      () => new Error('Discovery fixture: Retail profile permission was not revoked'),
    ),
    Effect.asVoid,
  );
  return {
    bindingReaderId,
    clientId,
    commerceExternalIdentityDeployment: externalIdentityDeployment({
      additionalGrants: [
        externalIdentityGrant('read', bindingReaderId, tenantId),
        ...(revalidatorId === undefined
          ? []
          : [
              externalIdentityGrant('gateway-context', clientId, tenantId, 'pricing'),
              {
                ...externalIdentityGrant('delegation-revalidate', revalidatorId, tenantId, 'price-group-catalog'),
                sourceAudience: 'commerce-customer-context',
              },
              ...['commerce-customer-context', 'catalog', 'commerce-market-catalog', 'price-group-catalog'].map(
                (destination) => ({
                  ...externalIdentityGrant('delegation-revalidate', revalidatorId, tenantId, destination),
                  sourceAudience: 'pricing',
                }),
              ),
            ]),
      ],
      providerOrigin,
      workloads,
    }),
    portalEnvironment: {
      ...portalRealmEnvironment({
        databaseUrl,
        origin: providerOrigin,
        workloads: revalidatorId === undefined ? workloads : [...workloads, { principalId: revalidatorId, tenantId }],
      }),
      COMMERCE_PORTAL_AUTH_TRUSTED_TENANT_ID: tenantId,
    },
    retail: {
      ...customer,
      ...profile,
      password: Redacted.make(PORTAL_PASSWORD),
      revokeAccess,
      trustedOrigin: PORTAL_TRUSTED_ORIGIN,
    },
    revalidatorId,
  };
});

/** One signed-out Commerce Portal person of the seller: an account, its Principal and its Auth Binding, no access. */
export const seedDiscoveryPortalPerson = Effect.fn('Discovery.seedPortalPerson')(function* seedPortalPerson(
  admin: PgClient.PgClient,
  company: { readonly legalEntityId: string; readonly tenantId: string },
) {
  const person = yield* seedPortalIdentity({ admin }, company);
  return {
    ...person,
    password: Redacted.make(PORTAL_PASSWORD),
    trustedOrigin: PORTAL_TRUSTED_ORIGIN,
  };
});
