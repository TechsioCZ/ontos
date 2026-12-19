import { randomUUID } from 'node:crypto';

import type { ActiveApplicationCompositionSnapshot } from '@app/core-runtime';
import { provisionFixtureStaffSearch } from '@app/core-runtime/testing/actions';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { makeApiKeyGatewayNativeFixture } from '@app/shell-super-app/testing/api-key-gateway-native';
import { PgClient } from '@effect/sql-pg';
import { Effect, Redacted, Schema } from 'effect';

import {
  bindCustomerFixtureProviderKey,
  seedCustomerFixtureProviderPrincipal,
} from './symmy-c14-customer-native-authority.mts';
import { encodeProductComposition, SymmyC14ProductFixtureUnavailable } from './symmy-c14-product-runtime.mts';

export const internalSyncJobKey = 'integration.symmy.execute-symmy-job';
const groupAudience = 'commerce-customer-context';
const groupModule = 'commerce.customer-context';
const groupWrite = `${groupModule}.source-write`;
const groupRead = `${groupModule}.source-read`;
const inventoryWrite = 'commerce.inventory.source-write';
const inventoryRead = 'commerce.inventory.source-read';
const productWorkloads = [
  'integration.symmy-poll',
  'commerce.catalog.symmy-product-import',
  'commerce.catalog.symmy-product-read',
  'commerce.inventory.source-provision',
  'commerce.pricing.source-write',
  'commerce.pricing.source-read',
  'commerce.market-catalog.source-read',
  'pricing.price-group-catalog.source-write',
  'pricing.price-group-catalog.source-read',
] as const;

type OwnedSyncDatabase = Effect.Success<ReturnType<typeof makeIsolatedNativeDatabaseFixture>>;

/** Genuine independent provider issuers, bound machine keys and exact finite native workload enrollment. */
export const prepareInternalSyncAuthority = Effect.fn('InternalC14Sync.prepareAuthority')(function* prepareAuthority(
  ownedDatabase: OwnedSyncDatabase,
  snapshot: ActiveApplicationCompositionSnapshot,
) {
  const admin = yield* PgClient.make({ url: Redacted.make(ownedDatabase.connections.admin.connectionString) });
  const shell = yield* makeApiKeyGatewayNativeFixture({
    additionalRelaySources: [{ sourceAppId: groupAudience }, { sourceAppId: 'pricing' }],
    ownedDatabase,
    productionGate: true,
    relaySource: { sourceAppId: 'symmy-integration' },
    snapshotJson: yield* encodeProductComposition(snapshot),
  });
  const tenantId = randomUUID();
  const legalEntityId = randomUUID();
  const tenantSlug = `internal-sync-${tenantId}`;
  yield* admin`insert into core.tenants(tenant_id,name,slug,status,default_locale)
      values(${tenantId},'INTERNAL_C14 actual synchronous owner fixture',${tenantSlug},'active','en')`;
  yield* admin`insert into core.legal_entities(legal_entity_id,tenant_id,legal_name,registration_country,registration_number,status)
      values(${legalEntityId},${tenantId},'INTERNAL_C14 explicitly selected Group company','CZ','INTERNAL_C14_SYNC','active')`;
  const integration = yield* seedCustomerFixtureProviderPrincipal(admin, tenantId, 'integration', shell.providerUserId);
  if (shell.relaySourceProviderUserId === undefined) {
    return yield* new SymmyC14ProductFixtureUnavailable({ message: 'The actual Symmy module issuer was not prepared' });
  }
  const symmyModule = yield* seedCustomerFixtureProviderPrincipal(
    admin,
    tenantId,
    'service',
    shell.relaySourceProviderUserId,
  );
  const systemPrincipalId = randomUUID();
  yield* admin`insert into core.principals(principal_id,tenant_id,kind,status,display_name,system_workload_key)
      values(${systemPrincipalId},${tenantId},'system','active','INTERNAL_C14 exact synchronous owner executor',${internalSyncJobKey})`;
  for (const module of snapshot.composition.modules) {
    yield* admin`insert into core.tenant_module_states(tenant_id,module_key,state) values(${tenantId},${module.moduleId},'active')`;
  }
  // The modules are active, so the tenant's staff corpus is provisioned as an activation leaves it.
  yield* provisionFixtureStaffSearch({
    adminConnectionString: Redacted.make(ownedDatabase.connections.admin.connectionString),
    principalId: systemPrincipalId,
    snapshot,
    tenantId,
  });
  for (const [principalId, workloadKeys] of [
    [
      integration.principalId,
      ['integration.symmy-admit', groupWrite, groupRead, inventoryWrite, inventoryRead, ...productWorkloads],
    ],
    [
      systemPrincipalId,
      [internalSyncJobKey, groupWrite, groupRead, inventoryWrite, inventoryRead, ...productWorkloads],
    ],
  ] as const) {
    for (const workloadKey of workloadKeys) {
      yield* admin`insert into core.access_workload_bindings(binding_id,incarnation,tenant_id,principal_id,workload_key,status)
          values(${randomUUID()},${randomUUID()},${tenantId},${principalId},${workloadKey},'active')`;
    }
  }
  const ingressKey = yield* shell.issueFixtureProviderKey(integration);
  yield* bindCustomerFixtureProviderKey(admin, integration, ingressKey.providerKeyId);
  yield* ingressKey.acknowledgeBinding;
  const symmyKey = yield* shell.issueFixtureRelaySourceProviderKey(symmyModule);
  yield* bindCustomerFixtureProviderKey(admin, symmyModule, symmyKey.providerKeyId);
  yield* symmyKey.acknowledgeBinding;
  const moduleCredentials = yield* Effect.all(
    shell.additionalRelaySourceProviderUsers.map(
      Effect.fn('InternalC14Sync.moduleCredential')(function* moduleCredential(provider) {
        const issuer = yield* seedCustomerFixtureProviderPrincipal(admin, tenantId, 'service', provider.providerUserId);
        const key = yield* shell.issueFixtureModuleProviderKey({ ...issuer, sourceAppId: provider.sourceAppId });
        yield* bindCustomerFixtureProviderKey(admin, issuer, key.providerKeyId);
        yield* key.acknowledgeBinding;
        return [provider.sourceAppId, Redacted.value(key.secret)] as const;
      }),
    ),
    { concurrency: 1 },
  );
  const setupKey = yield* shell.issueFixtureSetupActorKey();
  const actualHuman = yield* Schema.decodeUnknownEffect(
    Schema.Struct({
      principalId: TrustedPrincipalContextSchema.fields.principalId,
      tenantId: TrustedPrincipalContextSchema.fields.tenantId,
    }),
  )({ principalId: integration.issuerPrincipalId, tenantId });
  yield* bindCustomerFixtureProviderKey(admin, actualHuman, setupKey.providerKeyId);
  yield* setupKey.acknowledgeBinding;
  return {
    admin,
    environment: {
      APP_ENV_PATH: '/dev/null',
      DATABASE_ADMIN_URL: ownedDatabase.connections.admin.connectionString,
      DATABASE_URL: ownedDatabase.connections.runtime.connectionString,
      ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: shell.compositionSourceUrl,
      ONTOS_C14_TRACE_PROBLEMS: 'true',
      ONTOS_GATEWAY_ISSUER: shell.issuer,
      ONTOS_GATEWAY_MODULE_API_KEY: Redacted.value(symmyKey.secret),
      ONTOS_GATEWAY_PUBLIC_JWKS: shell.publicJwks,
      ONTOS_SHELL_GATEWAY_BASE_URL: `${shell.baseUrl}/shell-super-app-api`,
    },
    ingressKey,
    integration,
    legalEntityId,
    moduleCredentials: new Map<string, string>(moduleCredentials),
    shell,
    systemPrincipalId,
    tenantId,
  };
});
