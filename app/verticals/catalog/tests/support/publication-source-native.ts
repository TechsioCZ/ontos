import { PgClient } from '@effect/sql-pg';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import {
  ONTOS_MODULE_DEPENDENCY_CONTRACT_CAPABILITY,
  ONTOS_SHELL_CONTRIBUTION_ABI,
  ReadRuntime,
  makeActiveApplicationCompositionService,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { makePublishedApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import type { CatalogPublicationSourceRequest } from '@app/catalog-selection-contracts/catalog-publication-source';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { migrate } from 'drizzle-orm/effect-postgres/migrator';
import { Effect, Layer, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';

import { grantSharedRuntimeRole, legacySharedEntries } from '../../../../scripts/postgres/runtime-role-bootstrap.mts';
import { catalogPublicationSourceRead } from '../../src/api/catalog-publication-source.read.ts';
import { catalogRelations } from '../../src/database/schema.ts';
import { ultramodernDeliveryUnit } from '../../shared/ultramodern-build.ts';
import { catalogRegistration } from '../../vertical.registration.ts';
import { readCatalogSourceContract } from './actual-catalog-composition.fixture.ts';
import { createCatalogDeniedAccess } from './live-access-authority.ts';

export const publicationSourceServices = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);
export const publicationSourceUuid = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
const purpose = 'implementation-1692-catalog-product-inventory';
export const publicationSourceReason = 'Catalog publication source evidence';
export const publicationSourceEvidenceRefs = ['fixture:1710:publication-source'] as const;

/** A migrated Catalog database with the real publication-source Read run by the Core Read runtime. */
export const makePublicationSourceNative = Effect.fn('PublicationSourceNative.make')(function* makeNative() {
  // The contract the current source publishes, so the Read's declared Core call resolves in its lease.
  const { contract } = yield* readCatalogSourceContract(new URL('../../../../', import.meta.url).pathname);
  const receiverDeployment = { appId: 'shell-super-app', buildMarker: ultramodernDeliveryUnit.buildMarker } as const;
  const composition = yield* makePublishedApplicationCompositionSnapshotFixture({
    contractInputs: [contract],
    publishedShellRuntime: {
      document: yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
        contributionAbi: ONTOS_SHELL_CONTRIBUTION_ABI,
        coreCapabilities: [ONTOS_MODULE_DEPENDENCY_CONTRACT_CAPABILITY],
        deployment: receiverDeployment,
        schemaVersion: '2',
      }),
      receiverDeployment,
    },
    validityMs: 3_600_000,
  });
  const isolated = yield* makeIsolatedNativeDatabaseFixture({ mode: 'empty', purpose });
  yield* isolated.migrateCoreSchema();
  const reactivity = yield* Reactivity.make;
  const admin = yield* PgClient.make({
    maxConnections: 1,
    url: Redacted.make(isolated.connections.admin.connectionString),
  }).pipe(Effect.provideService(Reactivity.Reactivity, reactivity));
  const database = yield* makeWithDefaults({ relations: catalogRelations }).pipe(
    Effect.provideService(PgClient.PgClient, admin),
  );
  yield* migrate(database, {
    migrationsFolder: new URL('../../drizzle/', import.meta.url).pathname,
    migrationsSchema: 'drizzle',
    migrationsTable: '__drizzle_migrations_catalog',
  });
  for (const entry of legacySharedEntries) {
    yield* grantSharedRuntimeRole(admin, entry);
  }
  yield* isolated.publishInitialComposition(composition);
  const fixture = yield* Effect.acquireRelease(
    makeLiveOperationFixture({
      access: 'allowed',
      actionKeys: [],
      adminConnectionString: Redacted.make(isolated.connections.admin.connectionString),
      allowedAudiences: ['catalog'],
      applicationComposition: makeActiveApplicationCompositionService(Effect.succeed(composition)),
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      compositionRevision: composition.composition.revision,
      expectedDeployment: ultramodernDeliveryUnit,
      moduleKeys: ['commerce.catalog'],
      ownerRegistration: catalogRegistration,
      runtimeConnectionString: Redacted.make(isolated.connections.runtime.connectionString),
    }),
    (value) => value.close().pipe(Effect.orDie),
  );
  const runtimeLayer = fixture.layer.pipe(Layer.provide(createCatalogDeniedAccess().layer));
  const context = yield* Layer.build(runtimeLayer);
  const owner = <Value, Failure, Requirements>(
    producer: (
      transaction: ScopedTransactionExecutor,
      scope: OperationalScope,
    ) => Effect.Effect<Value, Failure, Requirements>,
  ) => fixture.prepareOwner(producer).pipe(Effect.provideContext(context));
  // A Core call is admitted only for a gateway-verified principal of the composition the Read runs in.
  const principal = trustVerifiedGatewayPrincipalContext({ ...fixture.manager }, composition.composition.revision);
  const read = (input: CatalogPublicationSourceRequest) =>
    ReadRuntime.pipe(
      Effect.flatMap((runtime) =>
        runtime.runRead({
          input,
          principal,
          registration: catalogPublicationSourceRead,
          transport: { correlationId: 'native-publication-source' },
        }),
      ),
      Effect.provideContext(context),
    );
  return { admin, fixture, observedAt: composition.observedAt, owner, read };
});
