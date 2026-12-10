import { randomUUID } from 'node:crypto';

import {
  OntosModuleDeploymentContractSchema,
  OntosShellRuntimeContractSchema,
  applicationCompositionContentRevision,
  validateActiveApplicationCompositionSnapshot,
} from '@app/core-runtime';
import { provisionFixtureStaffSearch } from '@app/core-runtime/testing/actions';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { makePublishedApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { makeApiKeyGatewayNativeFixture } from '@app/shell-super-app/testing/api-key-gateway-native';
import { Effect, FileSystem, Redacted, Schema } from 'effect';

import {
  buildProductOwner,
  c14AppRoot,
  encodeProductComposition,
  nativePorts,
  startProductOwner,
} from './symmy-c14-product-runtime.mts';
import type { PgClient } from '@effect/sql-pg';
import type { DatabaseConnectionPair } from '../../../packages/core-runtime/src/db/config.ts';

const searchApp = 'commerce-search';
const customerContextApp = 'commerce-customer-context';
const ownerPrefixes = {
  assortment: '/assortment-api',
  catalog: '/catalog-api',
  'commerce-market-catalog': '/commerce-market-catalog-api',
  'commerce-search': '/commerce-search-api',
  [customerContextApp]: '/commerce-customer-context-api',
  'storefront-registry': '/storefront-registry-api',
} as const;
const ownerApps = [
  ...Object.keys(ownerPrefixes),
  'party-registry',
  'inventory',
  'price-group-catalog',
  'privacy',
  'pricing',
];

export const makeNativeSearchIngress = Effect.fn('CommerceSearchStorefrontOAuth.nativeIngress')(
  function* makeNativeSearchIngress<
    Realm extends { readonly admin: PgClient.PgClient; readonly tenantId: string },
    Failure,
    Requirements,
  >(openRealm: (connections: DatabaseConnectionPair) => Effect.Effect<Realm, Failure, Requirements>) {
    const fs = yield* FileSystem.FileSystem;
    const contracts: (typeof OntosModuleDeploymentContractSchema.Type)[] = [];
    for (const appId of ownerApps) {
      const document = yield* fs.readFileString(
        `${c14AppRoot}/verticals/${appId}/dist/public/.well-known/ontos-module-manifest.json`,
      );
      contracts.push(
        yield* Schema.decodeUnknownEffect(Schema.fromJsonString(OntosModuleDeploymentContractSchema))(document),
      );
    }
    const shellContract = yield* fs.readFileString(
      `${c14AppRoot}/apps/shell-super-app/dist/public/.well-known/ontos-shell-runtime.json`,
    );
    const { deployment: shellDeployment } = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(OntosShellRuntimeContractSchema),
    )(shellContract);
    const base = yield* makePublishedApplicationCompositionSnapshotFixture({
      contractInputs: contracts,
      publishedShellRuntime: { document: shellContract, receiverDeployment: shellDeployment },
      validityMs: 300_000,
    });
    const backends = yield* nativePorts(Object.keys(ownerPrefixes));
    const composition = {
      ...base.composition,
      modules: base.composition.modules.map((module) => {
        const port = backends.get(module.deployment.appId);
        return port === undefined
          ? module
          : {
              ...module,
              backend: { baseUrl: `http://127.0.0.1:${port}/`, transport: 'node-http' as const },
            };
      }),
    };
    const snapshot = yield* validateActiveApplicationCompositionSnapshot({
      ...base,
      composition: { ...composition, revision: yield* applicationCompositionContentRevision(composition) },
    });
    const isolated = yield* makeIsolatedNativeDatabaseFixture({
      compositionSnapshot: snapshot,
      mode: 'schema-only',
      purpose: 'implementation-1096-registered-workload-gateway',
    });
    const shell = yield* makeApiKeyGatewayNativeFixture({
      additionalRelaySources: [
        { sourceAppId: searchApp },
        { sourceAppId: 'assortment' },
        { sourceAppId: 'commerce-market-catalog' },
      ],
      ownedDatabase: isolated,
      productionGate: true,
      relaySource: { sourceAppId: customerContextApp },
      snapshotJson: yield* encodeProductComposition(snapshot),
    });
    const realm = yield* openRealm(isolated.connections);
    const { admin, tenantId } = realm;
    for (const { moduleId } of snapshot.composition.modules) {
      yield* admin`insert into core.tenant_module_states (tenant_id, module_key, state)
        values (${tenantId}, ${moduleId}, 'active')`;
    }
    const actor = Effect.fn('CommerceSearchStorefrontOAuth.actor')(function* addActor(
      kind: 'human' | 'service' | 'integration',
    ) {
      const principalId = randomUUID();
      yield* admin`insert into core.principals (tenant_id, principal_id, kind, status, display_name)
        values (${tenantId}, ${principalId}, ${kind}, 'active', 'Search storefront acceptance')`;
      return { principalId, tenantId };
    });
    const bind = (subjectType: 'user' | 'api_key', providerSubjectId: string, principalId: string) =>
      admin`insert into core.principal_auth_bindings
        (tenant_id, principal_id, authentication_namespace_id, provider, subject_type, provider_subject_id, status)
        values (${tenantId}, ${principalId}, ${STAFF_AUTHENTICATION_NAMESPACE_ID}, 'better_auth',
          ${subjectType}, ${providerSubjectId}, 'active')`;
    const staff = yield* actor('human');
    // The modules are active, so the tenant's staff corpus is provisioned as an activation leaves it.
    yield* provisionFixtureStaffSearch({
      adminConnectionString: Redacted.make(isolated.connections.admin.connectionString),
      principalId: staff.principalId,
      snapshot,
      tenantId,
    });
    yield* bind('user', shell.providerUserId, staff.principalId);
    const integration = yield* actor('integration');
    const legacy = yield* shell.issueFixtureProviderKey({ ...integration, issuerPrincipalId: staff.principalId });
    yield* bind('api_key', legacy.providerKeyId, integration.principalId);
    yield* legacy.acknowledgeBinding;

    const relayUser = shell.relaySourceProviderUserId;
    if (relayUser === undefined) {
      return yield* Effect.die(new Error('Native Shell did not allocate the CCC relay operator'));
    }
    const relayStaff = yield* actor('human');
    const relay = yield* actor('service');
    yield* bind('user', relayUser, relayStaff.principalId);
    const cccKey = yield* shell.issueFixtureRelaySourceProviderKey({
      ...relay,
      issuerPrincipalId: relayStaff.principalId,
    });
    yield* bind('api_key', cccKey.providerKeyId, relay.principalId);
    yield* cccKey.acknowledgeBinding;
    const moduleKeys = new Map<string, Redacted.Redacted>([[customerContextApp, cccKey.secret]]);
    for (const { providerUserId, sourceAppId } of shell.additionalRelaySourceProviderUsers) {
      const issuer = yield* actor('human');
      const source = yield* actor('service');
      yield* bind('user', providerUserId, issuer.principalId);
      const credential = yield* shell.issueFixtureModuleProviderKey({
        ...source,
        issuerPrincipalId: issuer.principalId,
        sourceAppId,
      });
      yield* bind('api_key', credential.providerKeyId, source.principalId);
      yield* credential.acknowledgeBinding;
      moduleKeys.set(sourceAppId, credential.secret);
    }

    const environment = {
      APP_ENV_PATH: '/dev/null',
      DATABASE_ADMIN_URL: isolated.connections.admin.connectionString,
      DATABASE_URL: isolated.connections.runtime.connectionString,
      ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: shell.compositionSourceUrl,
      ONTOS_GATEWAY_ISSUER: shell.issuer,
      ONTOS_GATEWAY_PUBLIC_JWKS: shell.publicJwks,
      ONTOS_SHELL_GATEWAY_BASE_URL: `${shell.baseUrl}/shell-super-app-api`,
    };
    const owners = yield* Effect.forEach(
      Object.entries(ownerPrefixes),
      ([appId, prefix]) =>
        Effect.gen(function* startActualOwner() {
          const contract = contracts.find(({ deployment }) => deployment.appId === appId);
          const port = backends.get(appId);
          if (contract === undefined || port === undefined) {
            return yield* Effect.die(new Error(`Missing approved fixture owner ${appId}`));
          }
          const key = moduleKeys.get(appId);
          const owner = yield* startProductOwner({
            artifacts: yield* buildProductOwner(contract),
            contract,
            environment:
              key === undefined ? environment : { ...environment, ONTOS_GATEWAY_MODULE_API_KEY: Redacted.value(key) },
            port,
            prefix,
          });
          return [appId, owner] as const;
        }),
      { concurrency: 2 },
    );
    const projectionKey = moduleKeys.get(searchApp);
    const searchDeployment = contracts.find(({ deployment }) => deployment.appId === searchApp)?.deployment;
    if (projectionKey === undefined || searchDeployment === undefined) {
      return yield* Effect.die(new Error('The approved Search owner has no native module credential'));
    }
    return {
      compositionRevision: snapshot.composition.revision,
      database: isolated.connections,
      integration,
      legacyKey: legacy.secret,
      ownerDiagnostics: new Map(owners.map(([appId, owner]) => [appId, owner.diagnostic])),
      ownerOrigins: new Map(owners.map(([appId, owner]) => [appId, owner.origin])),
      projectionWorker: {
        buildMarker: searchDeployment.buildMarker,
        environment: { ...environment, ONTOS_GATEWAY_MODULE_API_KEY: Redacted.value(projectionKey) },
      },
      realm,
      shell,
      staff,
    };
  },
);
