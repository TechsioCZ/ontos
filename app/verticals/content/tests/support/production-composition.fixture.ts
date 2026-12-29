import { hash } from 'node:crypto';

import {
  ApplicationCompositionAuthorityError,
  applicationCompositionContentRevision,
  closeApplicationCompositionDurableAdmission,
  drainApplicationCompositionAuthority,
  lockApplicationCompositionPublication,
  OntosModuleDeploymentContractSchema,
  publishApplicationCompositionAuthority,
  ONTOS_MODULE_DEPENDENCY_CONTRACT_CAPABILITY,
  validateActiveApplicationCompositionSnapshot,
} from '@app/core-runtime';
import type { ApplicationComposition } from '@app/core-runtime';
import { ActiveApplicationCompositionSnapshotSchema } from '@app/core-runtime/modules/active-application-composition';
import {
  makeApplicationCompositionSnapshotFixture,
  makeModuleContractFixture,
} from '@app/core-runtime/testing/module-contract';
import { eq, sql } from 'drizzle-orm';
import { Context, Duration, Effect, FileSystem, Layer, Schedule, Schema } from 'effect';

import { applicationCompositionAuthority, coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import {
  layerTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import type { TestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import { ultramodernDeliveryUnit } from '../../shared/ultramodern-build.ts';

/** The Core database as the administrator role, the owner of composition publication in native suites. */
class AdministratorCore extends Context.Service<AdministratorCore, TestDatabaseFromClient<typeof coreRelations>>()(
  '@app/content/tests/support/AdministratorCore',
) {}

/**
 * The Commerce Storefront API edge, the one module that relays the storefront client into the published reads. Its
 * deployment is in the composition so that a delegated assertion naming it as the caller verifies.
 */
export const STOREFRONT_EDGE = 'commerce-storefront-api';
export const STOREFRONT_EDGE_BUILD = 'content-production-http-relay';

const ContractDocumentSchema = Schema.fromJsonString(OntosModuleDeploymentContractSchema);
const digest = (value: string) => hash('sha256', value, 'hex');

/**
 * A stand-in deployment of Storefront Registry that only states its Current read exists, so Content's declared call
 * resolves. Nothing answers it unless a suite configures a gateway for one (`storefront-owners.fixture.ts`). Every suite
 * composes it: sibling suites publish one authority, so all must publish the same composition.
 */
const storefrontRegistryStandIn = Effect.fnUntraced(function* storefrontRegistryStandIn() {
  const fixture = makeModuleContractFixture({
    appId: 'storefront-registry',
    buildMarker: 'content-production-http-registry',
    moduleId: 'commerce.storefront-registry',
  });
  const apiKey = 'commerce.storefront-registry.current-storefront-application';
  const operationKey = 'currentStorefrontApplication.execute';
  const entrypoint = {
    access: 'read',
    authorization: { kind: 'protected' },
    entrypointKey: 'commerce.storefront-registry.api.current-storefront-application',
    moduleKey: 'commerce.storefront-registry',
    role: 'api',
    scope: 'tenant',
  };
  return yield* Schema.decodeUnknownEffect(OntosModuleDeploymentContractSchema)({
    ...fixture,
    manifest: {
      ...fixture.manifest,
      publicSurface: {
        ...fixture.manifest.publicSurface,
        api: [{ key: apiKey, operationKeys: [operationKey] }],
        operationContracts: [{ apiKey, entrypoint, operationKey, schemaVersion: '1' }],
      },
    },
  });
});

/** One module of the composition, over exactly this deployment contract. */
const servedModule = Effect.fnUntraced(function* servedModule(
  contract: typeof OntosModuleDeploymentContractSchema.Type,
  requiredShellAbi: ApplicationComposition['shell']['contributionAbi'],
) {
  const document = yield* Schema.encodeEffect(ContractDocumentSchema)(contract);
  const origin = `https://${contract.deployment.appId}.native-tests.example`;
  const { components } = contract.manifest.publicSurface;
  const [component] = components;
  return {
    allowedContributions: Object.values(contract.manifest.publicSurface.shellContributions).flatMap((items) =>
      items.map(({ contributionKey }) => contributionKey),
    ),
    backend: { baseUrl: `${origin}/`, transport: 'node-http' },
    contract: { sha256: digest(document), url: `${origin}/.well-known/ontos-module-manifest.json` },
    contractDocument: document,
    dependencies: [],
    deployment: contract.deployment,
    // A module that publishes browser components ships the staff article editor as a browser remote, so the
    // composition pins its exposed surface; a module publishing none is server-only.
    federation:
      component === undefined
        ? { execution: 'server' }
        : {
            execution: 'browser',
            exposes: components.map(({ expose }) => expose),
            manifest: {
              sha256: digest(`${contract.deployment.buildMarker}-manifest`),
              url: `${origin}/releases/${contract.deployment.buildMarker}/mf-manifest.json`,
            },
            remoteName: component.mfBoundaryId,
          },
    moduleId: contract.manifest.module.id,
    publicContract: { id: contract.manifest.module.id, sha256: digest(document), version: contract.schemaVersion },
    requiredCoreCapabilities: contract.manifest.requirements?.coreCapabilities ?? [],
    requiredShellAbi,
    sharedSingletons: [],
  } satisfies ApplicationComposition['modules'][number];
});

/**
 * The active composition holding the deployment contract this package's `test:integration` script generates, published
 * as the Core authority and served. The source-mode runtime always runs as the workspace build marker, while the
 * generator stamps a release marker on a clean tree, so the approved release is pinned to the runtime's own.
 */
const publishOnce = Effect.fnUntraced(function* publishOnce() {
  const base = yield* makeApplicationCompositionSnapshotFixture([STOREFRONT_EDGE], STOREFRONT_EDGE_BUILD);
  const filesystem = yield* FileSystem.FileSystem;
  const generated = yield* Schema.decodeUnknownEffect(ContractDocumentSchema)(
    yield* filesystem.readFileString(
      new URL('../../dist/public/.well-known/ontos-module-manifest.json', import.meta.url).pathname,
    ),
  );
  const content = yield* servedModule(
    { ...generated, deployment: { ...generated.deployment, buildMarker: ultramodernDeliveryUnit.buildMarker } },
    base.composition.shell.contributionAbi,
  );
  const registry = yield* servedModule(yield* storefrontRegistryStandIn(), base.composition.shell.contributionAbi);
  // Content declares a dependency contract, which only a Shell that enforces them may compose, as the real Shell states.
  const shell = { ...base.composition.shell, coreCapabilities: [ONTOS_MODULE_DEPENDENCY_CONTRACT_CAPABILITY] };
  const input = { ...base.composition, modules: [...base.composition.modules, content, registry], shell };
  const snapshot = yield* validateActiveApplicationCompositionSnapshot({
    composition: { ...input, revision: yield* applicationCompositionContentRevision(input) },
    observedAt: base.observedAt,
    validUntil: base.validUntil,
  });
  const { admin } = yield* testDatabaseClients;
  const core = yield* Effect.scoped(
    Layer.build(layerTestDatabaseFromClient(AdministratorCore, admin, coreRelations)).pipe(
      Effect.map(Context.get(AdministratorCore)),
    ),
  );
  yield* core.transaction((transaction) =>
    Effect.gen(function* publish() {
      yield* lockApplicationCompositionPublication(transaction);
      // Promotion waits for every Outbox message to be matched. Content publishes and no deployment consumes, so the
      // messages sibling suites of this package left in their database are settled here, and no other owner's.
      yield* transaction.execute(sql`lock table core.outbox_messages in share row exclusive mode`, 'objects');
      yield* transaction.execute(
        sql`update core.outbox_messages set matched_at = clock_timestamp()
          where matched_at is null and producer_module_key = 'commerce.content'`,
        'objects',
      );
      const [predecessor] = yield* transaction
        .select({ revision: applicationCompositionAuthority.revision })
        .from(applicationCompositionAuthority)
        .where(eq(applicationCompositionAuthority.authorityKey, 'active'));
      if (predecessor !== undefined && predecessor.revision !== snapshot.composition.revision) {
        yield* closeApplicationCompositionDurableAdmission(transaction, predecessor.revision);
        yield* drainApplicationCompositionAuthority(transaction, predecessor.revision);
      }
      yield* publishApplicationCompositionAuthority(transaction, snapshot);
    }),
  );
  const served = yield* Schema.encodeEffect(Schema.fromJsonString(ActiveApplicationCompositionSnapshotSchema))(
    snapshot,
  );
  return { document: served, revision: snapshot.composition.revision };
});

/**
 * Sibling HTTP suites publish the same composition at the same time, and the authority never accepts an older
 * observation than it holds, so a suite that lost that race observes again.
 */
export const publishComposition = () =>
  publishOnce().pipe(
    Effect.retry({
      schedule: Schedule.spaced(Duration.millis(100)),
      times: 20,
      while: (error) => Schema.is(ApplicationCompositionAuthorityError)(error),
    }),
  );
