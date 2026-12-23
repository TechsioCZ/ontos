import {
  ActiveApplicationCompositionService,
  ActionRuntime,
  OntosModuleDeploymentContractSchema,
  OwnerAuthorizationOverlay,
  applicationCompositionContentRevision,
  failClosedOwnerAuthorizationOverlay,
  loadDatabaseConnectionPair,
  validateActiveApplicationCompositionSnapshot,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime';
import { loadSpiceDbConfig } from '@app/core-runtime/access/spicedb-config';
import type { ApplicationComposition } from '@app/core-runtime';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { makeNativeReadTestContext, NativeReadTestError } from '@app/core-runtime/testing/native-reads';
import { publishTestApplicationCompositionAuthority, testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { makeTestBoundAccessGate } from '@app/core-runtime/testing/access-gate';
import { PgClient } from '@effect/sql-pg';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { Effect, FileSystem, Layer, Option, Redacted, Schema } from 'effect';
import { Hex } from 'effect/encoding';
import { Reactivity } from 'effect/reactivity';
import { promotionRegistration } from '../../vertical.registration.ts';

const digest = (value: string) => Hex.encode(sha256(utf8ToBytes(value)));

const readPublishedModule = Effect.fn('PromotionTest.publishedModule')(function* publishedModule(
  manifestPath: URL,
  requiredShellAbi: ApplicationComposition['modules'][number]['requiredShellAbi'],
) {
  const fs = yield* FileSystem.FileSystem;
  const document = yield* fs.readFileString(manifestPath.pathname);
  const contract = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(OntosModuleDeploymentContractSchema))(
    document,
  );
  const origin = `https://${contract.deployment.appId}.native-tests.example`;
  const module: ApplicationComposition['modules'][number] = {
    allowedContributions: Object.values(contract.manifest.publicSurface.shellContributions).flatMap((items) =>
      items.map(({ contributionKey }) => contributionKey),
    ),
    backend: { baseUrl: `${origin}/`, transport: 'node-http' },
    contract: { sha256: digest(document), url: `${origin}/.well-known/ontos-module-manifest.json` },
    contractDocument: document,
    dependencies: [],
    deployment: contract.deployment,
    federation: { execution: 'server' },
    moduleId: contract.manifest.module.id,
    publicContract: { id: contract.manifest.module.id, sha256: digest(document), version: contract.schemaVersion },
    requiredCoreCapabilities: contract.manifest.requirements?.coreCapabilities ?? [],
    requiredShellAbi,
    sharedSingletons: [],
  };
  return { contract, module };
});

/**
 * Uses the actual Codesmith deployment artifact; never fabricates owner Actions or public descriptors.
 * Only immutable, read-only values: no test may mutate them, so one evaluation serves the whole module.
 */
const readPublishedComposition = Effect.fn('PromotionTest.publishedComposition')(function* composition() {
  const base = yield* makeApplicationCompositionSnapshotFixture([]);
  const { contributionAbi } = base.composition.shell;
  const promotion = yield* readPublishedModule(
    new URL('../../dist/public/.well-known/ontos-module-manifest.json', import.meta.url),
    contributionAbi,
  );
  // Pricing is Promotion's declared module caller, so a delegated call needs its approved release. Every suite
  // publishes this one composition: the authority row is shared, and a second shape would drain the first.
  const pricing = yield* readPublishedModule(
    new URL('../../../pricing/dist/public/.well-known/ontos-module-manifest.json', import.meta.url),
    contributionAbi,
  );
  const modules = [promotion.module, pricing.module];
  const coreCapabilities = [
    ...new Map(
      modules
        .flatMap(({ requiredCoreCapabilities }) => requiredCoreCapabilities)
        .map((entry) => [entry.id, entry] as const),
    ).values(),
  ];
  const input = { ...base.composition, modules, shell: { ...base.composition.shell, coreCapabilities } };
  const snapshot = yield* validateActiveApplicationCompositionSnapshot({
    composition: { ...input, revision: yield* applicationCompositionContentRevision(input) },
    observedAt: base.observedAt,
    validUntil: base.validUntil,
  });
  const spice = yield* loadSpiceDbConfig().pipe(
    Effect.mapError(
      (cause) =>
        new NativeReadTestError({
          cause: Redacted.make(cause),
          code: 'native_read_test_failed',
          reason: 'Promotion native fixture configuration is unavailable',
        }),
    ),
  );
  const spiceEnvironment = {
    SPICEDB_CA_CERT: spice.caCertificate,
    SPICEDB_ENDPOINT: spice.endpoint,
    SPICEDB_PRESHARED_KEY: Redacted.make(spice.preSharedKey),
    ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: spice.deploymentEnvironment,
  };
  const connections = yield* loadDatabaseConnectionPair();
  return { connections, contract: promotion.contract, pricing: pricing.contract, snapshot, spiceEnvironment };
});

/** Memoized for the whole test module; the first caller evaluates it, every later caller reads its result. */
let publishedComposition: ReturnType<typeof readPublishedComposition> | undefined;

/**
 * The manifest read, contract decode, digests, content revision, snapshot validation, connection pair and
 * SpiceDB configuration happen once per test module. The admin client stays per caller, so it is still
 * released with the caller's scope, and the composition authority is republished for every test in case a
 * concurrently running suite has overwritten the shared core row.
 */
export const loadPromotionTestComposition = Effect.fn('PromotionTest.composition')(function* composition() {
  const memoized = publishedComposition ?? (yield* Effect.cached(readPublishedComposition()));
  publishedComposition = memoized;
  const published = yield* memoized;
  const adminContext = yield* Layer.build(
    PgClient.layer({ url: Redacted.make(published.connections.admin.connectionString) }).pipe(
      Layer.provideMerge(Reactivity.layer),
    ),
  );
  const admin = yield* testCoreDatabase.pipe(Effect.provide(adminContext));
  yield* publishTestApplicationCompositionAuthority(admin, published.snapshot);
  return { ...published, admin };
});

interface PromotionTestAccessSpec {
  readonly defaultAnswer: { outcome: 'ALLOWED' | 'DENIED' | 'UNAVAILABLE' };
}

export const createNativeManagementFixture = Effect.fn('PromotionTest.nativeManagementFixture')(
  function* nativeManagementFixture() {
    const composition = yield* loadPromotionTestComposition();
    const access: PromotionTestAccessSpec = { defaultAnswer: { outcome: 'ALLOWED' } };
    const authority = { snapshot: composition.snapshot };
    const accessGate = makeTestBoundAccessGate(access);
    const fixture = yield* makeNativeReadTestContext(
      {
        accessDecision: accessGate.bound,
        contextPermissions: [],
        expectedDeployment: composition.contract.deployment,
        moduleId: 'commerce.promotion',
        ownerFixtureRetention: 'retain-complete-context',
      },
      promotionRegistration,
    ).pipe(
      Effect.provideService(
        ActiveApplicationCompositionService,
        makeActiveApplicationCompositionService(Effect.sync(() => authority.snapshot)),
      ),
      Effect.provideService(OwnerAuthorizationOverlay, failClosedOwnerAuthorizationOverlay),
    );
    const actionRuntime = yield* Effect.fromOption(Option.fromUndefinedOr(fixture.actionRuntime));
    const layer = Layer.merge(fixture.layer, Layer.succeed(ActionRuntime, actionRuntime));
    const context = yield* Layer.build(layer);
    return { ...composition, access, accessGate, authority, fixture: { ...fixture, actionRuntime, context, layer } };
  },
);
