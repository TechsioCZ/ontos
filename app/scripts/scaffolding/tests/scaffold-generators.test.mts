import workspacePackage from '../../../package.json' with { type: 'json' };
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { NodeServices } from '@effect/platform-node';
import {
  defineEffectBff,
  Effect,
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
  HttpEffect,
  HttpServerResponse,
  Layer,
  Schema,
} from '@modern-js/bff-effect/effect-edge';
import { Cause, ConfigProvider, Duration, Predicate, Redacted } from 'effect';
import { expect, it } from 'effect-rstest';
import { SignJWT, exportJWK, generateKeyPair, generateSecret, importJWK } from 'jose';
import type { JWK } from 'jose';

import type { GatewayIssuerConfigValue } from '../../../apps/shell-super-app/api/auth/gateway-issuer-config.ts';
import {
  issueGatewayContextAssertion,
  makeGatewayIssuerLayer,
} from '../../../apps/shell-super-app/api/auth/gateway-issuer.ts';
import { scopeGrantRegistrarLayer } from '../../../apps/shell-super-app/tests/support/gateway-issuer-layer.ts';
import { TrustedPrincipalContextSchema } from '../../../packages/core-runtime/src/actions/principal-context.ts';
import type { TrustedPrincipalContext } from '../../../packages/core-runtime/src/actions/principal-context.ts';
import {
  GatewayAssertionRedemptionService,
  GatewayAssertionReplayError,
} from '../../../packages/core-runtime/src/auth/gateway-assertion-redemption.ts';
import type { GatewayAssertionRedemption } from '../../../packages/core-runtime/src/auth/gateway-assertion-redemption.ts';
import {
  ActiveApplicationCompositionService,
  ActiveApplicationCompositionSnapshotSchema,
} from '../../../packages/core-runtime/src/modules/active-application-composition.ts';
import type {
  makeActiveApplicationCompositionService,
  ActiveApplicationCompositionConfigLive,
  ActiveApplicationCompositionServiceContract,
} from '../../../packages/core-runtime/src/modules/active-application-composition.ts';
import { ActiveApplicationCompositionSource } from '../../../packages/core-runtime/src/modules/active-application-composition-source-service.ts';
import type { makeActionTestHarness } from '../../../packages/core-runtime/src/testing/actions.ts';
import {
  makeApplicationCompositionSnapshotFixture,
  makeModuleContractFixture,
} from '../../../packages/core-runtime/src/testing/module-contract.ts';
import type { ActionRuntime } from '../../../packages/core-runtime/src/index.ts';
import {
  OntosModuleDeploymentContractSchema,
  OntosModuleIdSchema,
  OntosShellRuntimeContractSchema,
} from '../../../packages/core-runtime/src/index.ts';
import { deriveActiveApplicationCompositionSnapshot } from '../../active-application-composition.mts';
import { createSharedRuntimeConfig, resolveUiKitShare } from '../../../module-federation.shared.ts';
import type { staffAuthenticationNamespaceRegistryLayer } from '../../../packages/core-runtime/src/auth/staff-authentication-namespace.ts';
import { assertionTimeHolds } from '../../../packages/gateway-principal-verifier/src/server.ts';
import type { GatewayPrincipalVerifierLive } from '../../../packages/gateway-principal-verifier/src/server.ts';
import {
  GATEWAY_ASSERTION_CLOCK_SKEW_SECONDS,
  GATEWAY_ASSERTION_TTL_SECONDS,
} from '../../../packages/shared-contracts/src/gateway-context.ts';
import type { authenticateOperationPrincipal } from '../../../verticals/party-registry/api/auth/action-principal.ts';
import type { bindActionHttpRunner as ActionHttpRunnerBinding } from '../../../verticals/party-registry/api/action-http-runner.ts';
import {
  governedRedemptionRuntimeTarget,
  hasValidGovernedHttpCompositionRoot,
} from '../../generated-governed-http-boundary.mts';
import {
  assertPublishedOutboxDependencyUsage,
  publishedOutboxContractExports,
} from '../../published-outbox-contracts.mts';
import { getHelpText, runScaffoldEffect, ScaffoldingError } from '../cli.mts';
import type { ScaffoldCommand } from '../cli.mts';
import type { JsonValue } from '../shared.mts';
import {
  GOVERNED_HTTP_API_ADDITION_SLOT_END,
  GOVERNED_HTTP_API_ADDITION_SLOT_START,
  GOVERNED_HTTP_HANDLER_LAYER_SLOT_END,
  GOVERNED_HTTP_HANDLER_LAYER_SLOT_START,
  GOVERNED_HTTP_HANDLER_SUPPORT_IMPORT_SLOT_START,
  GOVERNED_HTTP_HANDLER_SUPPORT_IMPORT_SLOT_END,
  GOVERNED_HTTP_HANDLER_SUPPORT_LAYER_SLOT_START,
  GOVERNED_HTTP_HANDLER_SUPPORT_LAYER_SLOT_END,
  ScaffoldFailure,
  asJsonObject,
  createScaffoldErrorTools,
  insertSortedSlot,
  readGeneratedSlotEntries,
} from '../shared.mts';
import { snapshotTree, write } from './fixture-files.mts';
import { linkFixtureDependencies } from './fixture-ownership.mts';

const DEFAULT_RUNTIME_EXPORT = 'export default apiRuntime;';
const UNRELATED_RUNTIME_EXPORT = 'export default unrelatedRuntime;';
const PRIVACY_CONTRACT_PATH = 'verticals/privacy/shared/api.ts';
const PRIVACY_HANDLER_PATH = 'verticals/privacy/api/index.ts';
const SYMMY_CONTRACT_PATH = 'verticals/symmy-integration/shared/api.ts';
const SYMMY_HANDLER_PATH = 'verticals/symmy-integration/api/index.ts';
const LOCAL_GOVERNED_SUPPORT_DECLARATION = 'const governedReadApiHandlersLive =';
const EXPORTED_GOVERNED_SUPPORT_DECLARATION = 'export const governedReadApiHandlersLive =';
const CRYPTO_LAYER_IMPORT = "import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';";
const PRIVACY_CRYPTO_READ_MERGE = 'const governedReadRuntimeLive = Layer.merge(nodeCryptoLayer, readRuntimeLive);';
const INJECTED_READ_MERGE_SUFFIX = 'readRuntimeLive);';
const ASSEMBLED_HANDLER_PROPERTY = 'handlers: apiHandlersLive,';
const EMPTY_HANDLER_PROPERTY = 'handlers: Layer.empty,';
const RESOLVED_HANDLER_PROPERTY = 'handlers: resolvedApiHandlersLive,';
const ASSEMBLER_MODULE = "'@modern-js/bff-effect/assembly'";
const COUNTERFEIT_ASSEMBLER_MODULE = "'./counterfeit-assembler.ts'";
const ASSEMBLED_HANDLER_DECLARATION = 'const apiHandlersLive = Layer.mergeAll(';

const MODULE_CONTRACT_COMMAND = 'module-contract';
const STRIP_TYPES_FLAG = '--experimental-strip-types';
const SCAFFOLD_CLI_PATH = 'scripts/scaffolding/cli.mts';
const MISSING_OWNER = 'missing-owner';
const MISSING_MODULE = 'missing.owner';
const PLATFORM_NODE_PACKAGE = '@effect/platform-node';

const expectFailure = <A, E, R>(self: Effect.Effect<A, E, R>, check: (cause: unknown) => void) =>
  Effect.matchCauseEffect(self, {
    onFailure: (cause) => Effect.sync(() => check(Cause.squash(cause))),
    onSuccess: () =>
      Effect.sync(() => {
        throw new Error('Expected operation to fail');
      }),
  });

class FirstScaffoldTestError extends Schema.TaggedError<FirstScaffoldTestError>()('FirstScaffoldTestError', {
  cause: Schema.optionalKey(Schema.Unknown),
  message: Schema.String,
}) {}

const firstScaffoldErrors = createScaffoldErrorTools(
  FirstScaffoldTestError,
  Schema.is(FirstScaffoldTestError),
  'first update failed',
);
const secondScaffoldErrors = createScaffoldErrorTools(
  ScaffoldFailure,
  Schema.is(ScaffoldFailure),
  'second update failed',
);

it.effect(
  'scaffold error tools preserve success and own failure identity',
  Effect.fn(function* ownScaffoldFailure() {
    const value = { unchanged: true };
    expect(yield* firstScaffoldErrors.trySync(() => value)).toBe(value);
    const own = firstScaffoldErrors.scaffoldError('own failure');
    const failure = yield* firstScaffoldErrors
      .trySync(() => {
        throw own;
      })
      .pipe(Effect.flip);
    expect(failure).toBe(own);
  }),
);

it('scaffold error tools omit undefined causes and retain defined causes', () => {
  expect(Object.hasOwn(firstScaffoldErrors.scaffoldError('absent'), 'cause')).toBe(false);
  const absentCause = firstScaffoldErrors.scaffoldError('absent').cause;
  expect(Object.hasOwn(firstScaffoldErrors.scaffoldError('undefined', absentCause), 'cause')).toBe(false);
  for (const cause of [null, false, 0, '', { detail: 'retained' }]) {
    const failure = firstScaffoldErrors.scaffoldError('defined', cause);
    expect(Object.hasOwn(failure, 'cause')).toBe(true);
    expect(failure.cause).toBe(cause);
  }
});

it.effect(
  'scaffold error tools normalize foreign errors without accepting another owner',
  Effect.fn(function* foreignScaffoldFailure() {
    const foreign = secondScaffoldErrors.scaffoldError('foreign owner');
    expect(Schema.is(FirstScaffoldTestError)(foreign)).toBe(false);
    expect(Schema.is(ScaffoldFailure)(foreign)).toBe(true);
    const emptyMessageError = new Error('initial');
    emptyMessageError.message = '';
    yield* Effect.gen(function* foreignScaffoldErrors() {
      for (const cause of [new Error('foreign error'), emptyMessageError, foreign]) {
        const failure = yield* firstScaffoldErrors
          .trySync(() => {
            throw cause;
          })
          .pipe(Effect.flip);
        expect(failure).not.toBe(cause);
        expect(Schema.is(FirstScaffoldTestError)(failure)).toBe(true);
        expect(Schema.is(ScaffoldFailure)(failure)).toBe(false);
        expect(failure.message).toBe(cause.message);
        expect(failure.cause).toBe(cause);
      }
    });
  }),
);

for (const [index, cause] of [undefined, null, 'thrown string', { message: 'not an Error' }].entries()) {
  const operation = () => {
    const iterator = (function* thrownValue() {
      yield cause;
    })();
    iterator.next();
    return iterator.throw(cause);
  };

  it.effect(
    `scaffold error tools use owner fallback for non-error ${index}`,
    Effect.fn(function* nonErrorScaffoldFailure() {
      const first = yield* firstScaffoldErrors.trySync(operation).pipe(Effect.flip);
      const second = yield* secondScaffoldErrors.trySync(operation).pipe(Effect.flip);
      expect(first.message).toBe('first update failed');
      expect(second.message).toBe('second update failed');
      for (const failure of [first, second]) {
        expect(failure.cause).toBe(cause);
        expect(Object.hasOwn(failure, 'cause')).toBe(cause !== undefined);
      }
    }),
  );
}

interface Fixture {
  readonly root: string;
}

const GeneratedPrincipalErrorTagSchema = Schema.Literals([
  'ActionPrincipalConfigurationError',
  'ActionPrincipalExpiredError',
  'ActionPrincipalInvalidError',
  'ActionPrincipalMissingError',
  'ActionPrincipalScopeError',
  'ActionPrincipalUnavailableError',
]);
type GeneratedPrincipalErrorTag = typeof GeneratedPrincipalErrorTagSchema.Type;

const isGeneratedPrincipalError = (tag: GeneratedPrincipalErrorTag) =>
  Schema.is(Schema.Struct({ _tag: Schema.Literal(tag) }));

const coreRuntimePackagePath = 'packages/core-runtime';
const sharedContractsPackagePath = 'packages/shared-contracts';

const sharedContractsNodeModulePath = 'node_modules/@app/shared-contracts';

const partyGovernedContractPath = 'verticals/party-registry/shared/api.ts';
const partyGovernedHandlerPath = 'verticals/party-registry/api/index.ts';
const pricingGovernedContractPath = 'verticals/pricing/shared/api.ts';
const pricingGovernedHandlerPath = 'verticals/pricing/api/index.ts';

interface FixtureVertical {
  readonly appId: string;
  readonly mfBoundaryId: string;
  readonly moduleId: string;
  readonly namespace: string;
  readonly slug: string;
}

interface GeneratedPrincipalEnvironment {
  readonly ONTOS_GATEWAY_ISSUER?: string;
  readonly ONTOS_GATEWAY_PUBLIC_JWKS?: string;
}

type StaffAuthenticationNamespaceRegistryLayer = ReturnType<typeof staffAuthenticationNamespaceRegistryLayer>;
type GeneratedPrincipalRuntimeLayer =
  | typeof GatewayPrincipalVerifierLive
  | typeof ActiveApplicationCompositionConfigLive
  | StaffAuthenticationNamespaceRegistryLayer;

interface GeneratedPrincipalModule {
  readonly ActionPrincipalVerifierLive: Layer.Layer<
    Layer.Success<GeneratedPrincipalRuntimeLayer>,
    Layer.Error<GeneratedPrincipalRuntimeLayer>,
    Layer.Services<GeneratedPrincipalRuntimeLayer>
  >;
  readonly verifyActionPrincipal: (
    authorization: string | undefined,
    options: {
      readonly environment: GeneratedPrincipalEnvironment;
      readonly redemption: GatewayAssertionRedemption;
    },
  ) => Effect.Effect<TrustedPrincipalContext, { readonly _tag: GeneratedPrincipalErrorTag }>;
}

interface GeneratedActionHttpRunnerModule {
  readonly bindActionHttpRunner: typeof ActionHttpRunnerBinding;
}

// The ledger's part: it alone judges the time of an assertion, on its own database's clock.
const redemptionAt = (databaseSeconds: number): GatewayAssertionRedemption => ({
  consume: ({ expiresAtEpochSeconds, issuedAtEpochSeconds = expiresAtEpochSeconds - GATEWAY_ASSERTION_TTL_SECONDS }) =>
    assertionTimeHolds({ expiresAtEpochSeconds, issuedAtEpochSeconds }, databaseSeconds)
      ? Effect.void
      : Effect.fail(new GatewayAssertionReplayError({ reason: 'The test assertion is not usable now' })),
});

const GeneratedPrincipalModuleSchema = Schema.Struct({
  ActionPrincipalVerifierLive: Schema.declare<GeneratedPrincipalModule['ActionPrincipalVerifierLive']>(
    (value): value is GeneratedPrincipalModule['ActionPrincipalVerifierLive'] => Predicate.isObject(value),
  ),
  verifyActionPrincipal: Schema.declare<GeneratedPrincipalModule['verifyActionPrincipal']>(
    (value): value is GeneratedPrincipalModule['verifyActionPrincipal'] => Predicate.isFunction(value),
  ),
});

const GeneratedActionHttpRunnerModuleSchema = Schema.Struct({
  bindActionHttpRunner: Schema.declare<GeneratedActionHttpRunnerModule['bindActionHttpRunner']>(
    (value): value is GeneratedActionHttpRunnerModule['bindActionHttpRunner'] => Predicate.isFunction(value),
  ),
});

const StringRecordSchema = Schema.Record(Schema.String, Schema.String);
// Fixture package documents are rewritten by the tests, so undeclared owner fields must round-trip.
const FixturePackageSchema = Schema.StructWithRest(
  Schema.Struct({
    dependencies: StringRecordSchema,
    exports: StringRecordSchema,
    modernjs: Schema.Record(Schema.String, Schema.Json),
    scripts: StringRecordSchema,
  }),
  [Schema.Record(Schema.String, Schema.Json)],
);
const EsbuildMetafileSchema = Schema.Struct({
  inputs: Schema.Record(
    Schema.String,
    Schema.Struct({
      bytes: Schema.Number,
    }),
  ),
});
const RetryableProblemSchema = Schema.Struct({
  retryable: Schema.optional(Schema.Boolean),
});
const problemFields = {
  detail: Schema.String,
  status: Schema.Finite,
  title: Schema.String,
  type: Schema.String,
};
const asProblemDetails = HttpApiSchema.asJson({
  contentType: 'application/problem+json',
});
const ActionAuthenticationProblemSchema = Schema.TaggedStruct('ActionAuthenticationProblem', problemFields).pipe(
  asProblemDetails,
  HttpApiSchema.status(401),
);
const ActionVerificationUnavailableProblemSchema = Schema.TaggedStruct('ActionVerificationUnavailableProblem', {
  ...problemFields,
  retryable: Schema.Literal(true),
}).pipe(asProblemDetails, HttpApiSchema.status(503));
type EndpointProblem =
  | typeof ActionAuthenticationProblemSchema.Type
  | typeof ActionVerificationUnavailableProblemSchema.Type;
const bearerChallenge = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(HttpServerResponse.setHeader(response, 'www-authenticate', 'Bearer')),
);

const actionAuthenticationProblem = (): typeof ActionAuthenticationProblemSchema.Type => ({
  _tag: 'ActionAuthenticationProblem',
  detail: 'A valid Bearer assertion is required.',
  status: 401,
  title: 'Action authentication required',
  type: 'https://ontos.dev/problems/action-authentication-required',
});

const actionVerificationUnavailableProblem = (): typeof ActionVerificationUnavailableProblemSchema.Type => ({
  _tag: 'ActionVerificationUnavailableProblem',
  detail: 'Action identity verification is temporarily unavailable.',
  retryable: true,
  status: 503,
  title: 'Action verification unavailable',
  type: 'https://ontos.dev/problems/action-verification-unavailable',
});

const failActionAuthentication = () =>
  bearerChallenge.pipe(Effect.andThen(Effect.fail<EndpointProblem>(actionAuthenticationProblem())));
const failActionVerificationUnavailable = () => Effect.fail<EndpointProblem>(actionVerificationUnavailableProblem());
const generatedPrincipalErrorHandlers = {
  ActionPrincipalConfigurationError: failActionVerificationUnavailable,
  ActionPrincipalExpiredError: failActionAuthentication,
  ActionPrincipalInvalidError: failActionAuthentication,
  ActionPrincipalMissingError: failActionAuthentication,
  ActionPrincipalScopeError: failActionAuthentication,
  ActionPrincipalUnavailableError: failActionVerificationUnavailable,
};

const GeneratedBindingResultSchema = Schema.Struct({
  accepted: Schema.Literal(true),
});

type GeneratedOwnerHarnessFactory = (
  authority: ActiveApplicationCompositionServiceContract,
) => ReturnType<typeof makeActionTestHarness>;
type GeneratedOwnerActionHttp = (
  runner: ReturnType<typeof ActionHttpRunnerBinding>,
  input: Omit<Parameters<ReturnType<typeof ActionHttpRunnerBinding>>[0], 'registration'>,
) => Effect.Effect<
  typeof GeneratedBindingResultSchema.Type,
  EndpointProblem,
  ActionRuntime | Effect.Services<ReturnType<typeof authenticateOperationPrincipal>>
>;

type MakeCompositionService = typeof makeActiveApplicationCompositionService;

const GeneratedOwnerActionHarnessModuleSchema = Schema.Struct({
  // A composition service is read only by the module instance that built it. The generated code runs on the fixture's
  // own instance of Core Runtime, so the service it reads has to be built by that instance, not by this test's.
  makeCompositionService: Schema.declare<MakeCompositionService>((value): value is MakeCompositionService =>
    Predicate.isFunction(value),
  ),
  makeHarness: Schema.declare<GeneratedOwnerHarnessFactory>((value): value is GeneratedOwnerHarnessFactory =>
    Predicate.isFunction(value),
  ),
  moduleId: OntosModuleIdSchema,
  runWithOwnedAction: Schema.declare<GeneratedOwnerActionHttp>((value): value is GeneratedOwnerActionHttp =>
    Predicate.isFunction(value),
  ),
});

const FixtureTsconfigSchema = Schema.Struct({
  references: Schema.Array(Schema.Struct({ path: Schema.String })),
});
const InventoryLocaleSchema = Schema.Struct({
  inventory: Schema.Struct({
    existing: Schema.optional(Schema.String),
    pages: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String)),
  }),
});

const NodeConditionalPackageTargetSchema = Schema.Union([
  Schema.Struct({ default: Schema.String, workerd: Schema.String }),
  Schema.Struct({ node: Schema.String, workerd: Schema.String }),
]);
// Core's Node-only test exports (e.g. `./testing/native-action-v2`) declare just a `node` target.
const NodeOnlyPackageTargetSchema = Schema.Struct({ node: Schema.String });
const CorePackageTargetSchema = Schema.Union([
  Schema.String,
  NodeConditionalPackageTargetSchema,
  NodeOnlyPackageTargetSchema,
]);
const CorePackageExportsSchema = Schema.Struct({
  exports: Schema.Record(Schema.String, CorePackageTargetSchema),
  imports: Schema.Record(Schema.String, NodeConditionalPackageTargetSchema),
  name: Schema.String,
});
const declaredNodeTarget = (target: typeof CorePackageTargetSchema.Type): string => {
  if (Schema.is(Schema.String)(target)) {
    return target;
  }
  if ('node' in target) {
    return target.node;
  }
  return target.default;
};

const decodeCorePackageExports = (source: string) =>
  Schema.decodeUnknownEffect(CorePackageExportsSchema)(JSON.parse(source));
const decodeFixturePackage = (source: string) => Schema.decodeUnknownEffect(FixturePackageSchema)(JSON.parse(source));
const decodeInventoryLocale = (source: string) => Schema.decodeUnknownEffect(InventoryLocaleSchema)(JSON.parse(source));
const coreRuntimePackageEntryExport = './src/index.ts';
const coreRuntimePackageName = '@app/core-runtime';

it.effect(
  'generated contract proof selects declared Node targets and rejects Workerd-only declarations',
  Effect.fn(function* declaredNodeContractTargets() {
    const sourceExport = './source';
    const onlyWorkerdPath = './src/only.workerd.ts';
    const document = {
      exports: {
        '.': coreRuntimePackageEntryExport,
        [sourceExport]: { default: './src/source.node.ts', workerd: './src/source.workerd.ts' },
      },
      imports: {
        '#default': { default: './src/default.node.ts', workerd: './src/default.workerd.ts' },
        '#node': { node: './src/named.node.ts', workerd: './src/named.workerd.ts' },
      },
      name: coreRuntimePackageName,
    };
    const decoded = yield* decodeCorePackageExports(JSON.stringify(document));
    expect(Object.values(decoded.exports).map(declaredNodeTarget)).toEqual([
      coreRuntimePackageEntryExport,
      './src/source.node.ts',
    ]);
    expect(Object.values(decoded.imports).map(declaredNodeTarget)).toEqual([
      './src/default.node.ts',
      './src/named.node.ts',
    ]);
    for (const target of [
      { workerd: onlyWorkerdPath },
      { node: 1, workerd: onlyWorkerdPath },
      { default: 1, workerd: onlyWorkerdPath },
    ]) {
      for (const declaration of [
        { ...document, exports: { [sourceExport]: target } },
        { ...document, imports: { '#source': target } },
      ]) {
        yield* expectFailure(decodeCorePackageExports(JSON.stringify(declaration)), (error) =>
          expect(String(error)).toContain('SchemaError'),
        );
      }
    }
  }),
);

const inventorySlug = 'inventory-stock';
const inventoryApiBaseUrl = '/inventory-stock-api';
const shellAppId = 'shell-super-app';
const fixtureGatewayIssuer = 'https://shell.example.test';
const preservedFixtureValue = 'preserve-me';
const topologyFile = 'topology/reference-topology.json';
const inventoryPackageName = `@app/${inventorySlug}`;
const workspaceVersion = 'workspace:*';
const effectReleaseVersion = workspacePackage.devDependencies.effect;
const fixtureGatewayJti = '60000000-0000-4000-8000-000000000001';
const actionInvokeUrl = 'https://inventory.example.test/actions/invoke';
const generatedOutboxContractPath = './shared/outbox/orders-created.ts';
const workerStartScript = 'node --experimental-strip-types ./src/worker-host/main.ts';
const workerRegistryEntry = 'ordersCreatedProjectorWorker,';
const pagePlaceholder = 'This page is ready for implementation.';
const purchasingOrdersUrl = '/purchasing/orders';
const customerDetailUrl = '/inventory/customers/:id';
const customerEditUrl = '/inventory/customers/:id/edit';
const scaffoldCommand = {
  actionService: 'action-service',
  externalHttpAdapter: 'external-http-adapter',
  microverticalActionBoundary: 'microvertical-action-boundary',
  microverticalPage: 'microvertical-page',
  moduleApi: 'module-api',
  outboxMessage: 'outbox-message',
  outboxWorker: 'outbox-worker',
  publicComponent: 'public-component',
  searchProvider: 'search-provider',
  searchProviderAccess: 'search-provider-access',
} as const;
const selectionActionName = 'register-selection';
const accessRiskFailure = 'extreme';
const scaffoldFlag = {
  accessRisk: '--access-risk',
  accessSelectors: '--access-selectors',
  accessWorkload: '--access-workload',
  accessWorkloadKeys: '--access-workload-keys',
  authorization: '--authorization',
  legalEntityScope: '--legal-entity-scope',
  module: '--module',
  operation: '--operation',
  producer: '--producer',
  provider: '--provider',
  requestFilters: '--request-filters',
  resource: '--resource',
  scope: '--scope',
  vertical: '--vertical',
} as const;
const fixtureName = {
  action: 'create-order',
  actionModule: 'core.modules',
  coreIdentityAction: 'change-user-binding-status',
  coreIdentityModule: 'core.identity',
  coreIdentityTopic: 'core.identity.user-binding-status-changed.v1',
  customerDetailPage: 'customer-detail',
  customerEditPage: 'customer-edit',
  inventoryItems: 'inventory-items',
  ordersCreated: 'orders.created',
  ordersCreatedLogger: 'orders-created-logger',
  ordersLogger: 'orders-logger',
  ordersShipped: 'orders.shipped',
  policy: 'tenant-active',
  purchaseOrdersPage: 'purchase-orders',
  resourceDetail: 'resource-detail',
  stockLevels: 'stock-levels',
} as const;
const rootPackageFile = 'package.json';
const fixtureBuildMarker = 'scaffold-build';
const coreRuntimePackageFile = 'packages/core-runtime/package.json';
const coreRuntimeIndexFile = 'packages/core-runtime/src/index.ts';
const coreRuntimeModuleEntrypointFile = 'packages/core-runtime/src/modules/module-entrypoint.ts';
const coreActionCatalogFile = 'packages/core-runtime/src/modules/actions/catalog.ts';
const shellSentinelFile = 'apps/shell-super-app/src/sentinel.ts';
const inventoryManifestFile = 'verticals/inventory-stock/vertical.manifest.ts';
const inventoryRegistrationFile = 'verticals/inventory-stock/vertical.registration.ts';
const inventoryFederationConfigFile = 'verticals/inventory-stock/module-federation.config.ts';
const inventorySearchProviderFile = 'verticals/inventory-stock/src/search/inventory-items.provider.ts';
const inventorySearchContractFile = 'verticals/inventory-stock/shared/apis/inventory-items-search.ts';

const inventoryModuleApiContractFile = 'verticals/inventory-stock/shared/apis/resource-detail.ts';

const inventoryModuleApiReadFile = 'verticals/inventory-stock/src/api/resource-detail.read.ts';

const inventoryModuleApiClientFile = 'verticals/inventory-stock/src/api/resource-detail-client.ts';

const inventoryModuleApiServerFile = 'verticals/inventory-stock/api/resource-detail-read-server.ts';

const inventorySearchClientFile = 'verticals/inventory-stock/src/api/inventory-items-search-client.ts';

const inventorySearchServerFile = 'verticals/inventory-stock/api/inventory-items-search-server.ts';

const inventoryReportProviderFile = 'verticals/inventory-stock/src/reports/stock-levels.provider.ts';

const inventoryReportContractFile = 'verticals/inventory-stock/shared/apis/stock-levels-report.ts';

const inventoryReportClientFile = 'verticals/inventory-stock/src/api/stock-levels-report-client.ts';

const inventoryReportServerFile = 'verticals/inventory-stock/api/stock-levels-report-server.ts';

const inventoryActionPrincipalFile = 'verticals/inventory-stock/api/auth/action-principal.ts';

const inventoryActionHttpRunnerFile = 'verticals/inventory-stock/api/action-http-runner.ts';

const inventoryActionGatewayFile = 'verticals/inventory-stock/src/api/action-gateway.ts';
const inventoryPackageFile = 'verticals/inventory-stock/package.json';
const inventoryActionFile = 'verticals/inventory-stock/src/actions/create-order.action.ts';
const inventoryOutboxContractFile = 'verticals/inventory-stock/shared/outbox/orders-created.ts';
const billingApiIndexFile = 'verticals/billing/api/index.ts';
const billingWorkersIndexFile = 'verticals/billing/src/workers/index.ts';
const inventoryTsconfigFile = 'verticals/inventory-stock/tsconfig.json';
const inventoryEnglishLocaleFile = 'verticals/inventory-stock/locales/en/inventory.json';
const inventoryOrdersRouteFile = 'verticals/inventory-stock/src/routes/[lang]/orders/page.tsx';
const inventoryCustomerEditRouteFile =
  'verticals/inventory-stock/src/routes/[lang]/inventory/customers/[id]/edit/page.tsx';
const effectNodeModulePath = 'node_modules/effect';
const pluginBffNodeModulePath = 'node_modules/@modern-js/plugin-bff';
const bffEffectNodeModulePath = 'node_modules/@modern-js/bff-effect';

const inventoryVertical: FixtureVertical = {
  appId: inventorySlug,
  mfBoundaryId: 'verticalInventoryStock',
  moduleId: 'inventory.stock',
  namespace: 'inventory',
  slug: inventorySlug,
};

const billingVertical: FixtureVertical = {
  appId: 'billing',
  mfBoundaryId: 'verticalBilling',
  moduleId: 'billing.core',
  namespace: 'billing',
  slug: 'billing',
};

const hrVertical: FixtureVertical = {
  appId: 'hr',
  mfBoundaryId: 'verticalHr',
  moduleId: 'hr.core',
  namespace: 'hr',
  slug: 'hr',
};

const contactsVertical: FixtureVertical = {
  appId: 'contacts',
  mfBoundaryId: 'verticalContacts',
  moduleId: 'contacts.core',
  namespace: 'contacts',
  slug: 'contacts',
};

const json = (value: JsonValue): string => `${JSON.stringify(value, null, 2)}\n`;

const inventoryHandlerRootFile = 'verticals/inventory-stock/api/index.ts';

const appRoot = path.resolve(import.meta.dirname, '..', '..', '..');
/** Core source directories outside the explicitly linked set that the linked Core sources import. */
const LINKED_CORE_SOURCE_DIRECTORIES = [
  'crypto',
  'generated-reads',
  'http',
  'install',
  'live',
  'media',
  'observability',
  'people',
  'resources',
  'search',
] as const;

const pathExists = (target: string): Effect.Effect<boolean> =>
  Effect.promise(() => stat(target)).pipe(
    Effect.as(true),
    Effect.catchDefect(() => Effect.succeed(false)),
  );

const readPrivacyRootProof = Effect.fn('Fixture.privacyRootProof')(function* privacyRootProof() {
  const ownerPath = 'verticals/privacy';
  const facadeFile = `${ownerPath}/api/auth/gateway-assertion-redemption.ts`;
  const facade = yield* Effect.promise(() => readFile(path.join(appRoot, facadeFile), 'utf-8'));
  const target = governedRedemptionRuntimeTarget(facade, ownerPath);
  expect(target).toBeDefined();
  const sources = new Map([[facadeFile, facade]]);
  if (target !== undefined) {
    sources.set(target, yield* Effect.promise(() => readFile(path.join(appRoot, target), 'utf-8')));
  }
  const context = { ownerPath, sources };
  return {
    accepts: (sharedApi: string, handlerRoot: string) =>
      hasValidGovernedHttpCompositionRoot(sharedApi, handlerRoot, context),
    context,
  };
});

const require = createRequire(import.meta.url);
// The DOM implementation the Rstest happy-dom environment runs browser tests in.
const happyDomModuleUrl = pathToFileURL(createRequire(require.resolve('@rstest/core')).resolve('happy-dom')).href;

const observedPackageVersion = (packageName: string): string =>
  Schema.decodeUnknownSync(Schema.Struct({ version: Schema.String }))(
    require(require.resolve(`${packageName}/package.json`, { paths: [path.join(appRoot, 'apps/shell-super-app')] })),
  ).version;
const createEntry = require.resolve('@modern-js/ultramodern-create');
const esbuildPath = require.resolve('esbuild/bin/esbuild', {
  paths: [path.dirname(createEntry)],
});
const oxfmtPath = path.join(appRoot, 'node_modules', '.bin', 'oxfmt');
const effectCompilerPath = path.join(appRoot, 'node_modules', '.bin', 'effect-tsgo');
const modernAppEnvironmentTypes = require.resolve('@modern-js/app-tools/types');

const makeGatewayKey = (
  kid: string,
): Effect.Effect<{
  configuration: GatewayIssuerConfigValue;
  publicJwk: JWK;
}> =>
  Effect.gen(function* scenario1() {
    const pair = yield* Effect.promise(() => generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true }));
    const privateJwk = yield* Effect.promise(() => exportJWK(pair.privateKey));
    const publicJwk = yield* Effect.promise(() => exportJWK(pair.publicKey));
    return {
      configuration: {
        issuer: fixtureGatewayIssuer,
        privateJwk: {
          alg: 'EdDSA',
          crv: 'Ed25519',
          d: privateJwk.d ?? '',
          kid,
          kty: 'OKP',
          use: 'sig',
          x: privateJwk.x ?? '',
        },
      },
      publicJwk: { ...publicJwk, alg: 'EdDSA', kid, use: 'sig' },
    };
  });

const createVertical = (root: string, vertical: FixtureVertical) =>
  Effect.gen(function* mergedScenario15() {
    yield* write(root, `verticals/${vertical.slug}/module-federation.config.ts`, 'export default { exposes: {} };\n');
    yield* write(
      root,
      `verticals/${vertical.slug}/shared/ultramodern-build.ts`,
      `export const ultramodernApiMarker = { appId: '${vertical.appId}', buildMarker: '${fixtureBuildMarker}' } as const;\nexport const ultramodernDeliveryUnit = ultramodernApiMarker;\n`,
    );
    yield* write(
      root,
      `verticals/${vertical.slug}/tsconfig.json`,
      json({
        compilerOptions: { composite: true },
        include: ['src', 'shared'],
        references: [],
      }),
    );
    yield* write(
      root,
      `verticals/${vertical.slug}/package.json`,
      json({
        dependencies: { zeta: '1.0.0' },
        exports: {
          './locales/cs': `./locales/cs/${vertical.namespace}.json`,
          './locales/en': `./locales/en/${vertical.namespace}.json`,
        },
        modernjs: {
          apiRuntime: 'effect',
          appId: vertical.appId,
          preset: 'presetUltramodern',
          role: 'module-federation-remote',
          topology: '../../topology/reference-topology.json',
        },
        name: `@app/${vertical.slug}`,
        private: true,
        scripts: {
          build: 'modern build --deploy-target node && modern deploy --skip-build --deploy-target node',
          existing: preservedFixtureValue,
        },
        version: '0.1.0',
      }),
    );
    yield* write(
      root,
      `verticals/${vertical.slug}/api/index.ts`,
      `import { defineEffectBff, Effect, HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import type { EffectRuntimeLayer } from '@modern-js/bff-effect/effect-edge';
import { fixtureApi } from '../shared/api.ts';

const fixtureLayer = HttpApiBuilder.group(fixtureApi, 'fixture', (handlers) =>
  handlers.handle('readiness', () => Effect.succeed({ ok: true as const })),
);
const layer = HttpApiBuilder.layer(fixtureApi).pipe(
  Layer.provide(fixtureLayer),
) satisfies EffectRuntimeLayer;

export default defineEffectBff({ api: fixtureApi, layer });
`,
    );
    yield* write(
      root,
      `verticals/${vertical.slug}/shared/api.ts`,
      `import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

export const fixtureApi = HttpApi.make('FixtureApi').add(
  HttpApiGroup.make('fixture').add(
    HttpApiEndpoint.get('readiness', '/fixture/readiness', {
      success: Schema.Struct({ ok: Schema.Literal(true) }),
    }),
  ),
);
`,
    );
    yield* Effect.all(
      ['cs', 'en'].map(
        Effect.fn(function* mergedScenario14(locale) {
          return yield* write(
            root,
            `verticals/${vertical.slug}/locales/${locale}/${vertical.namespace}.json`,
            json({
              [vertical.namespace]: {
                existing: `${locale}-preserved`,
              },
            }),
          );
        }),
      ),
      { concurrency: 'unbounded' },
    );
    const resourcesName = `${vertical.slug
      .split('-')
      .map((segment, index) => (index === 0 ? segment : `${segment[0]?.toUpperCase() ?? ''}${segment.slice(1)}`))
      .join('')}I18nResources`;
    yield* write(
      root,
      `verticals/${vertical.slug}/src/i18n/resources.ts`,
      `import csResource from '../../locales/cs/${vertical.namespace}.json';
import enResource from '../../locales/en/${vertical.namespace}.json';

type LocaleResource = string | { readonly [key: string]: LocaleResource };

const flattenLocaleResource = (resource: LocaleResource, prefix = ''): Record<string, string> => {
  if (typeof resource === 'string') {
    return prefix.length > 0 ? { [prefix]: resource } : {};
  }

  return Object.fromEntries(
    Object.entries(resource).flatMap(([key, value]) => {
      const nextKey = prefix.length > 0 ? \`\${prefix}.\${key}\` : key;
      return typeof value === 'string'
        ? [[nextKey, value]]
        : Object.entries(flattenLocaleResource(value, nextKey));
    }),
  );
};

export const ${resourcesName} = {
  cs: { ${vertical.namespace}: flattenLocaleResource(csResource) },
  en: { ${vertical.namespace}: flattenLocaleResource(enResource) },
} as const;
`,
    );
    yield* write(
      root,
      `verticals/${vertical.slug}/src/routes/ultramodern-route-head.tsx`,
      'export const UltramodernRouteHead = () => null;\n',
    );
  });

const createFixture = () =>
  Effect.gen(function* scenario5() {
    const root = yield* Effect.promise(() => mkdtemp(path.join(tmpdir(), 'ontos-scaffolding-')));
    yield* write(root, rootPackageFile, json({ name: 'fixture', private: true }));
    yield* write(
      root,
      coreRuntimeIndexFile,
      `export const existingCoreSurface = true;\n\n// <generated-core-action-exports>\n// </generated-core-action-exports>\n\n// <generated-global-policy-exports>\n// </generated-global-policy-exports>\n`,
    );
    yield* write(
      root,
      coreActionCatalogFile,
      `export const existingCatalogSurface = true;

// <generated-core-action-catalog-imports>
// </generated-core-action-catalog-imports>

export const coreActionCatalog = [
  // <generated-core-action-catalog-values>
  // </generated-core-action-catalog-values>
];
`,
    );
    yield* write(root, shellSentinelFile, 'export const shell = true;\n');
    yield* createVertical(root, inventoryVertical);
    yield* createVertical(root, billingVertical);
    yield* createVertical(root, hrVertical);
    yield* createVertical(root, contactsVertical);
    yield* write(
      root,
      topologyFile,
      json({
        schemaVersion: 1,
        verticals: [inventoryVertical, billingVertical, hrVertical, contactsVertical].map((vertical) => ({
          domain: vertical.namespace,
          id: vertical.appId,
          kind: 'vertical',
          moduleFederation: {
            name: vertical.mfBoundaryId,
            role: 'remote',
          },
          package: `@app/${vertical.slug}`,
          path: `verticals/${vertical.slug}`,
        })),
      }),
    );
    yield* Effect.all(
      [inventoryVertical, billingVertical, hrVertical, contactsVertical].map(
        Effect.fn(function* scenario6(vertical) {
          return yield* runScaffoldEffect(
            MODULE_CONTRACT_COMMAND,
            [scaffoldFlag.vertical, vertical.slug, '--module', vertical.moduleId],
            {
              workspaceRoot: root,
            },
          );
        }),
      ),
      { concurrency: 'unbounded' },
    );
    return { root };
  });

const withFixture = <E, R>(run: (fixture: Fixture) => Effect.Effect<void, E, R>) =>
  Effect.gen(function* scenario7() {
    const fixture = yield* createFixture();
    yield* Effect.scoped(run(fixture)).pipe(
      Effect.ensuring(Effect.promise(() => rm(fixture.root, { force: true, recursive: true }))),
    );
  });

const readFixtureFile = (root: string, relativePath: string) =>
  Effect.gen(function* scenario11() {
    return yield* Effect.promise(() => readFile(path.join(root, relativePath), 'utf-8'));
  });

const contextPermissionCommands = new Set<ScaffoldCommand>([
  scaffoldCommand.microverticalPage,
  scaffoldCommand.moduleApi,
  scaffoldCommand.publicComponent,
  'report',
  scaffoldCommand.searchProvider,
]);

const run = Effect.fn(function* scenario12(
  fixture: Fixture,
  command: ScaffoldCommand,
  scaffoldArguments: readonly string[],
  routeRefresh?: (appId: string) => void,
) {
  return yield* runScaffoldEffect(
    command,
    (() => {
      let flags = [...scaffoldArguments];
      if (command === 'action' && flags.includes('--action') && !flags.includes(scaffoldFlag.legalEntityScope)) {
        flags = [...flags, scaffoldFlag.legalEntityScope, 'optional'];
      }
      if (!flags.includes(scaffoldFlag.authorization)) {
        if (command === 'action') {
          flags = [...flags, scaffoldFlag.authorization, 'protected'];
        } else if (command === scaffoldCommand.outboxWorker) {
          flags = [...flags, scaffoldFlag.authorization, 'owner_local_background'];
        } else if (contextPermissionCommands.has(command)) {
          flags = [...flags, scaffoldFlag.authorization, 'protected'];
        }
      }
      return flags;
    })(),
    {
      routeRefresh: ({ appId }) => Effect.sync(() => routeRefresh?.(appId)),
      workspaceRoot: fixture.root,
    },
  );
});

/** Refusal must preserve the fixture byte-for-byte. */
const assertScaffoldRefused = Effect.fn(function* assertScaffoldRefused(
  fixture: Fixture,
  command: ScaffoldCommand,
  commandArguments: readonly string[],
  expected: RegExp,
) {
  const before = yield* snapshotTree(fixture.root);
  yield* expectFailure(run(fixture, command, commandArguments), (error) => expect(String(error)).toMatch(expected));
  expect(yield* snapshotTree(fixture.root)).toEqual(before);
});

const addInventoryItemResourceType = (fixture: Fixture) =>
  Effect.gen(function* scenario13() {
    const manifestPath = path.join(fixture.root, inventoryManifestFile);
    const manifest = yield* Effect.promise(() => readFile(manifestPath, 'utf-8'));
    yield* Effect.promise(() =>
      writeFile(
        manifestPath,
        manifest.replace(
          '    resourceTypes: [',
          `    resourceTypes: [
      {
        capabilities: {
          graphVisible: false,
          linkable: true,
          mediaAttachable: false,
          searchable: true,
          timelineVisible: false,
        },
        description: 'Inventory item.',
        key: 'inventory.stock.item',
        label: 'Inventory item',
        owningModuleId: 'inventory.stock',
      },`,
        ),
        'utf-8',
      ),
    );
  });

it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
  suite.effect(
    'documents every command and treats --help as a write-free operation',
    Effect.fn(function* scenario14() {
      yield* Effect.all(
        (
          [
            'action',
            scaffoldCommand.actionService,
            scaffoldCommand.externalHttpAdapter,
            scaffoldCommand.microverticalActionBoundary,
            scaffoldCommand.microverticalPage,
            MODULE_CONTRACT_COMMAND,
            scaffoldCommand.moduleApi,
            scaffoldCommand.outboxMessage,
            scaffoldCommand.outboxWorker,
            'policy',
            scaffoldCommand.publicComponent,
            'report',
            scaffoldCommand.searchProviderAccess,
            scaffoldCommand.searchProvider,
          ] as const
        ).map(
          Effect.fn(function* scenario15(command) {
            const result = yield* runScaffoldEffect(command, ['--', '--help'], {
              workspaceRoot: path.join(tmpdir(), 'does-not-need-to-exist'),
            });
            expect(result).toEqual({ help: getHelpText(command), kind: 'help' });
            if (result.kind !== 'help') {
              throw new Error('Expected help result');
            }
            expect(result.help).toMatch(new RegExp(`scaffold:${command}`, 'u'));
          }),
        ),
        { concurrency: 'unbounded' },
      );
      expect(getHelpText('action')).toMatch(/--vertical <vertical>/u);
      expect(getHelpText('action')).toMatch(/--scope core --module <core\.module>/u);
      expect(getHelpText(scaffoldCommand.microverticalPage)).toMatch(/--url <url>/u);
      expect(getHelpText(scaffoldCommand.microverticalPage)).toMatch(/defaults to \/<vertical>\/<page>/u);
      expect(getHelpText(scaffoldCommand.microverticalPage)).toMatch(/:parameter/u);
      expect(getHelpText(scaffoldCommand.microverticalPage)).toMatch(/\/contacts\/customers\/:id\/edit/u);
      expect(getHelpText(scaffoldCommand.externalHttpAdapter)).toMatch(
        /scaffold:external-http-adapter -- --vertical <vertical> --provider <provider> --operation <operation>/u,
      );
      expect(getHelpText(scaffoldCommand.externalHttpAdapter)).toMatch(
        /--vertical contacts --provider ares --operation subject/u,
      );
      expect(getHelpText(scaffoldCommand.outboxMessage)).toMatch(
        /scaffold:outbox-message -- --scope core --module <core\.module>/u,
      );
      expect(getHelpText(scaffoldCommand.searchProviderAccess)).toMatch(/--legal-entity-scope <required\|optional>/u);
      expect(getHelpText('action')).toMatch(/--access-risk <risk>/u);
      expect(getHelpText('action')).toMatch(/--access-workload <reason>/u);
      expect(getHelpText('action')).toMatch(/--access-workload-keys <keys>/u);
      expect(getHelpText(scaffoldCommand.moduleApi)).toMatch(/--access-selectors/u);
    }),
  );

  suite.effect(
    'search-provider access updates only generated access metadata and fails atomically on drift',
    Effect.fn(function* mergedScenario18() {
      yield* withFixture(
        Effect.fn(function* mergedScenario17(fixture) {
          yield* Effect.promise(() =>
            mkdir(path.join(fixture.root, 'verticals/retired/node_modules'), {
              recursive: true,
            }),
          );
          yield* addInventoryItemResourceType(fixture);
          yield* run(fixture, scaffoldCommand.searchProvider, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--name',
            fixtureName.inventoryItems,
            scaffoldFlag.resource,
            'item',
          ]);
          yield* run(fixture, scaffoldCommand.searchProviderAccess, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--name',
            fixtureName.inventoryItems,
            scaffoldFlag.legalEntityScope,
            'optional',
            scaffoldFlag.requestFilters,
            'includeArchived',
          ]);

          const [manifest, provider, contract] = yield* Effect.all(
            [
              readFixtureFile(fixture.root, inventoryManifestFile),
              readFixtureFile(fixture.root, inventorySearchProviderFile),
              readFixtureFile(fixture.root, inventorySearchContractFile),
            ],
            { concurrency: 'unbounded' },
          );
          expect(manifest).toMatch(
            /accessKey: 'inventory\.stock\.inventory-items\.search'[\s\S]*?requestFilters: \['includeArchived'\]/u,
          );
          expect(provider).toMatch(/legalEntityScope: 'optional'/u);
          expect(contract).toMatch(/includeArchived: Schema\.optionalKey\(Schema\.Boolean\)/u);

          const beforeProviderRerun = yield* snapshotTree(fixture.root);
          yield* run(fixture, scaffoldCommand.searchProvider, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--name',
            fixtureName.inventoryItems,
            scaffoldFlag.resource,
            'item',
          ]);
          expect(yield* snapshotTree(fixture.root)).toEqual(beforeProviderRerun);

          const providerPath = path.join(fixture.root, inventorySearchProviderFile);
          yield* Effect.promise(() =>
            writeFile(providerPath, `${provider}\n// Owner-customized searchable semantics remain untouched.\n`),
          );
          const beforeIdempotentUpdate = yield* snapshotTree(fixture.root);
          yield* run(fixture, scaffoldCommand.searchProviderAccess, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--name',
            fixtureName.inventoryItems,
            scaffoldFlag.legalEntityScope,
            'optional',
            scaffoldFlag.requestFilters,
            'includeArchived',
          ]);
          expect(yield* snapshotTree(fixture.root)).toEqual(beforeIdempotentUpdate);
          yield* Effect.promise(() =>
            writeFile(providerPath, provider.replace('// @generated by OntOS Codesmith ', '// custom ')),
          );
          yield* assertScaffoldRefused(
            fixture,
            scaffoldCommand.searchProviderAccess,
            [
              scaffoldFlag.vertical,
              inventorySlug,
              '--name',
              fixtureName.inventoryItems,
              scaffoldFlag.legalEntityScope,
              'required',
              scaffoldFlag.requestFilters,
              'includeArchived,role',
            ],
            /Codesmith-owned provider/u,
          );
        }),
      );
    }),
  );

  suite.effect(
    'generated API owner slots sort property keys before suffix variants',
    Effect.fn(function* scenario18() {
      yield* withFixture(
        Effect.fn(function* scenario19(fixture) {
          yield* run(fixture, scaffoldCommand.moduleApi, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--name',
            'party-match-decision',
          ]);
          yield* run(fixture, scaffoldCommand.moduleApi, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--name',
            'party-match',
          ]);
          const sources = yield* Effect.all(
            [inventoryManifestFile, inventoryRegistrationFile].map(
              Effect.fn(function* scenario20(owner) {
                return yield* readFixtureFile(fixture.root, owner);
              }),
            ),
            { concurrency: 'unbounded' },
          );
          for (const source of sources) {
            expect(source.indexOf("'party-match':") < source.indexOf("'party-match-decision':")).toBe(true);
          }
        }),
      );
    }),
  );

  suite.effect(
    'generated read clients fetch mounted owner URLs and support separately deployed hosts',
    Effect.fn(function* mergedScenario21() {
      yield* withFixture(
        Effect.fn(function* mergedScenario20(fixture) {
          yield* addInventoryItemResourceType(fixture);
          yield* run(fixture, scaffoldCommand.moduleApi, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--name',
            fixtureName.resourceDetail,
          ]);
          yield* run(fixture, scaffoldCommand.searchProvider, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--name',
            fixtureName.inventoryItems,
            scaffoldFlag.resource,
            'item',
          ]);
          yield* run(fixture, 'report', [
            scaffoldFlag.vertical,
            inventorySlug,
            '--name',
            fixtureName.stockLevels,
            scaffoldFlag.resource,
            'item',
          ]);
          yield* linkFixtureDependencies(fixture.root, appRoot, {
            '@app/core-runtime': coreRuntimePackagePath,
            '@app/shared-contracts': sharedContractsPackagePath,
            '@modern-js/bff-effect': bffEffectNodeModulePath,
            '@modern-js/plugin-bff': pluginBffNodeModulePath,
            effect: effectNodeModulePath,
          });
          const result = spawnSync(
            process.execPath,
            [
              '--input-type=module',
              '--eval',
              `import { Effect, Match, Result } from 'effect';
import { pinDocumentCompositionRevision } from '@app/shared-contracts';
import { FetchHttpClient } from 'effect/http';
import { executeResourceDetail, executeResourceDetailWithAuthorization } from './verticals/inventory-stock/src/api/resource-detail-client.ts';
import { loadInventoryItemsClient, loadInventoryItemsClientWithAuthorization } from './verticals/inventory-stock/src/api/inventory-items-search-client.ts';
import { loadStockLevelsClient, loadStockLevelsClientWithAuthorization } from './verticals/inventory-stock/src/api/stock-levels-report-client.ts';
import { NodeRuntime } from '${pathToFileURL(require.resolve(PLATFORM_NODE_PACKAGE)).href}';
import { Window } from '${happyDomModuleUrl}';
Effect.gen(function* generatedHttpProof() {
const calls = [];
let gatewayAttempts = 0;
const compositionRevision = 'a'.repeat(64);
const cases = [
        [executeResourceDetailWithAuthorization, {}, { ok: true }, executeResourceDetail],
        [loadInventoryItemsClientWithAuthorization, { query: 'chair' }, [], loadInventoryItemsClient],
        [loadStockLevelsClientWithAuthorization, { parameters: {} }, { rows: [] }, loadStockLevelsClient],
      ];
for (const [invoke, payload, response] of cases) {
        const fetch = (url, init) => {
          calls.push({ url: String(url), method: init.method, authorization: new Headers(init.headers).get('authorization'), correlationId: new Headers(init.headers).get('x-correlation-id'), compositionRevision: new Headers(init.headers).get('x-ontos-composition-revision') });
          return Promise.resolve(Response.json(response));
        };
        (yield* invoke(payload, 'Bearer proof', 'correlation-proof', { baseUrl: new URL('https://inventory.example.test/custom/inventory-stock-api'), compositionRevision }).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch)));
      }
globalThis.location = { origin: 'https://shell.example.test', pathname: '/cs/inventory' };
for (const [invoke, payload, response] of cases) {
        (yield* invoke(payload, 'Bearer proof', 'correlation-proof', { compositionRevision }).pipe(Effect.provideService(FetchHttpClient.Fetch, (url, init) => {
          calls.push({ url: String(url), method: init.method, authorization: new Headers(init.headers).get('authorization'), correlationId: new Headers(init.headers).get('x-correlation-id'), compositionRevision: new Headers(init.headers).get('x-ontos-composition-revision') });
          return Promise.resolve(Response.json(response));
        })));
      }
let requestsWithoutDocument = 0;
const missingDocument = yield* executeResourceDetail({}, 'missing-document').pipe(
  Effect.provideService(FetchHttpClient.Fetch, () => {
    requestsWithoutDocument += 1;
    return Promise.resolve(Response.json({ ok: true }));
  }),
  Effect.flip,
);
const documentUnavailable = Match.value(missingDocument).pipe(
  Match.tag('DocumentCompositionRevisionError', ({ reason }) => reason === 'document-unavailable'),
  Match.orElse(() => false),
);
// The browser now has its real document, so the generated clients can admit one release.
globalThis.document = new Window({ url: 'https://shell.example.test/cs/inventory' }).document;
yield* pinDocumentCompositionRevision(compositionRevision);
for (const [, payload, response, invoke] of cases) {
        (yield* invoke(payload, 'correlation-proof', { baseUrl: 'https://inventory.example.test/custom/inventory-stock-api' }).pipe(Effect.provideService(FetchHttpClient.Fetch, (url, init) => {
          if (String(url) === 'https://shell.example.test/shell-super-app-api/auth/gateway-context') {
            gatewayAttempts += 1;
            const request = JSON.parse(String(init.body));
            if (request.compositionRevision !== compositionRevision) throw new Error('Gateway did not request the pinned composition');
            return Promise.resolve(Response.json({ apiBaseUrl: '/release/inventory-stock-api', compositionRevision, expiresAt: 2_000_000_000, token: 'proof' }));
          }
          calls.push({ url: String(url), method: init.method, authorization: new Headers(init.headers).get('authorization'), correlationId: new Headers(init.headers).get('x-correlation-id'), compositionRevision: new Headers(init.headers).get('x-ontos-composition-revision') });
          return Promise.resolve(Response.json(response));
        })));
      }
const generatedProblem = {
        _tag: 'ResourceDetailUnavailableProblem',
        detail: 'Temporarily unavailable.',
        retryable: true,
        status: 503,
        title: 'Unavailable',
        type: 'urn:ontos:test:generated-problem',
      };
const generatedFailure = (yield* executeResourceDetailWithAuthorization(
          {},
          'Bearer proof',
          'correlation-proof',
          { baseUrl: 'https://inventory.example.test/custom/inventory-stock-api' },
        ).pipe(
          Effect.result,
          Effect.provideService(FetchHttpClient.Fetch, () => Promise.resolve(Response.json(generatedProblem, {
              headers: { 'content-type': 'application/problem+json' },
              status: 503,
            })),
          ),
        ));
if (!Result.isFailure(generatedFailure)) throw new Error('Expected generated client failure');
const preservesProblemDetails = Match.value(generatedFailure.failure).pipe(
        Match.tag('ResourceDetailUnavailableProblem', ({ status, retryable }) =>
          status === generatedProblem.status && retryable === true,
        ),
        Match.orElse(() => false),
      );
if (!preservesProblemDetails) {
        throw new Error('Generated client did not preserve the concrete Problem Details error');
      }
let endpointRequestsAfterGatewayFailure = 0;
const gatewayFailure = (yield* executeResourceDetail({}, 'failed-gateway-correlation', {
          baseUrl: 'https://inventory.example.test/custom/inventory-stock-api',
        }).pipe(
          Effect.provideService(FetchHttpClient.Fetch, (url) => {
            if (String(url) === 'https://shell.example.test/shell-super-app-api/auth/gateway-context') {
              gatewayAttempts += 1;
              return Promise.resolve(Response.json(
                {
                  _tag: 'GatewayUnavailableProblem',
                  detail: 'Gateway unavailable for generated-client proof.',
                  retryable: true,
                  status: 503,
                  title: 'Gateway unavailable',
                  type: 'https://ontos.dev/problems/gateway-unavailable',
                },
                { status: 503 },
              ));
            }
            endpointRequestsAfterGatewayFailure += 1;
            return Promise.resolve(Response.json({ ok: true }));
          }),
          Effect.flip,
        ));
const gatewayUnavailable = Match.value(gatewayFailure).pipe(
        Match.tag('GatewayUnavailableProblem', () => true),
        Match.orElse(() => false),
      );
let endpointRequestsAfterRevisionMismatch = 0;
let releaseReadsAfterRevisionMismatch = 0;
const mismatch = yield* executeResourceDetail({}, 'revision-mismatch').pipe(
  Effect.provideService(FetchHttpClient.Fetch, (url) => {
    if (String(url) === 'https://shell.example.test/shell-super-app-api/auth/gateway-context') {
      gatewayAttempts += 1;
      return Promise.resolve(Response.json({ apiBaseUrl: '/release/inventory-stock-api', compositionRevision: 'b'.repeat(64), expiresAt: 2_000_000_000, token: 'proof' }));
    }
    if (!String(url).includes('/inventory-stock-api/')) {
      // Each recovery round re-reads the page for the release the Shell serves now (15b9d091e0).
      releaseReadsAfterRevisionMismatch += 1;
      return Promise.resolve(new Response('', { status: 200 }));
    }
    endpointRequestsAfterRevisionMismatch += 1;
    return Promise.resolve(Response.json({ ok: true }));
  }),
  Effect.flip,
);
const revisionMismatch = Match.value(mismatch).pipe(
  Match.tag('DocumentCompositionRevisionError', ({ reason }) => reason === 'revision-mismatch'),
  Match.orElse(() => false),
);
console.log(JSON.stringify({ calls, documentUnavailable, endpointRequestsAfterGatewayFailure, endpointRequestsAfterRevisionMismatch, gatewayAttempts, gatewayUnavailable, releaseReadsAfterRevisionMismatch, requestsWithoutDocument, revisionMismatch }));
}).pipe(Effect.scoped, NodeRuntime.runMain);
`,
            ],
            { cwd: fixture.root, encoding: 'utf-8' },
          );
          expect(result.error).toBeUndefined();
          expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
          const proof = yield* Schema.decodeUnknownEffect(
            Schema.fromJsonString(
              Schema.Struct({
                calls: Schema.Array(Schema.Record(Schema.String, Schema.String)),
                documentUnavailable: Schema.Boolean,
                endpointRequestsAfterGatewayFailure: Schema.Number,
                endpointRequestsAfterRevisionMismatch: Schema.Number,
                gatewayAttempts: Schema.Number,
                gatewayUnavailable: Schema.Boolean,
                releaseReadsAfterRevisionMismatch: Schema.Number,
                requestsWithoutDocument: Schema.Number,
                revisionMismatch: Schema.Boolean,
              }),
            ),
          )(result.stdout);
          expect(proof.calls).toEqual(
            [
              'https://inventory.example.test/custom/inventory-stock-api/reads/resource-detail',
              'https://inventory.example.test/custom/inventory-stock-api/inventory.stock/search/inventory-items',
              'https://inventory.example.test/custom/inventory-stock-api/inventory.stock/reports/stock-levels',
              'https://shell.example.test/inventory-stock-api/reads/resource-detail',
              'https://shell.example.test/inventory-stock-api/inventory.stock/search/inventory-items',
              'https://shell.example.test/inventory-stock-api/inventory.stock/reports/stock-levels',
              'https://shell.example.test/release/inventory-stock-api/reads/resource-detail',
              'https://shell.example.test/release/inventory-stock-api/inventory.stock/search/inventory-items',
              'https://shell.example.test/release/inventory-stock-api/inventory.stock/reports/stock-levels',
            ].map((url) => ({
              authorization: 'Bearer proof',
              compositionRevision: 'a'.repeat(64),
              correlationId: 'correlation-proof',
              method: 'POST',
              url,
            })),
          );
          expect(proof.documentUnavailable).toBe(true);
          expect(proof.requestsWithoutDocument).toBe(0);
          // 3 issued calls, then the unavailable issuer and the other release each run 1 + 6 recovery rounds (15b9d091e0).
          expect(proof.gatewayAttempts).toBe(17);
          expect(proof.gatewayUnavailable).toBe(true);
          expect(proof.endpointRequestsAfterGatewayFailure).toBe(0);
          expect(proof.revisionMismatch).toBe(true);
          expect(proof.endpointRequestsAfterRevisionMismatch).toBe(0);
          expect(proof.releaseReadsAfterRevisionMismatch).toBe(6);
        }),
      );
    }),
  );
});

const compactGovernedSource = (source: string): string =>
  source.replaceAll(/\s+/gu, '').replaceAll(/,(?=[)}\]])/gu, '');
const governedProblemsSource = (source: string): string =>
  /const problems = makeGovernedReadProblems\([\s\S]*?\n\}\);/u.exec(source)?.[0] ?? '';
const inventorySharedApiFile = 'verticals/inventory-stock/shared/api.ts';

const scaffoldInventorySearch = Effect.fn(function* scaffoldInventorySearch(fixture: Fixture) {
  yield* run(fixture, scaffoldCommand.searchProvider, [
    scaffoldFlag.vertical,
    inventorySlug,
    '--name',
    fixtureName.inventoryItems,
    scaffoldFlag.resource,
    'item',
  ]);
});

const regenerateSearchWithOptionalHeaderCodec = Effect.fn(function* regenerateSearchWithOptionalHeaderCodec(
  fixture: Fixture,
) {
  const original = yield* readFixtureFile(fixture.root, inventorySearchContractFile);
  const contract = original.replace(
    'payload: InventoryItemsProviderRequestSchema,',
    'headers: Schema.Struct({ authorization: Schema.optionalKey(Schema.String) }),\n      payload: InventoryItemsProviderRequestSchema,',
  );
  expect(contract).not.toBe(original);
  yield* write(fixture.root, inventorySearchContractFile, contract);
  yield* Effect.promise(() => rm(path.join(fixture.root, inventorySearchClientFile)));
  yield* scaffoldInventorySearch(fixture);
  expect(yield* readFixtureFile(fixture.root, inventorySearchContractFile)).toBe(contract);
});

const livePartyTransportsCase = Effect.fn(function* livePartyTransports() {
  yield* withFixture(
    Effect.fn(function* generatedTransportFixture(fixture) {
      yield* addInventoryItemResourceType(fixture);
      yield* run(fixture, scaffoldCommand.moduleApi, [
        scaffoldFlag.vertical,
        inventorySlug,
        '--name',
        fixtureName.resourceDetail,
      ]);
      yield* scaffoldInventorySearch(fixture);
      yield* regenerateSearchWithOptionalHeaderCodec(fixture);
      const owner = path.join(appRoot, 'verticals/party-registry');
      const ownerFiles = yield* Effect.promise(() => readdir(path.join(owner, 'api')));
      const serverNames = ownerFiles.filter((name) => /-(?:read|search)-server\.ts$/u.test(name));
      expect(serverNames.toSorted()).toEqual([
        'ares-lookup-read-server.ts',
        'contact-point-counterparty-link-read-server.ts',
        'contact-point-original-email-read-server.ts',
        'counterparties-search-server.ts',
        'counterparty-current-read-server.ts',
        'counterparty-identities-read-server.ts',
        'counterparty-migration-correlation-read-server.ts',
        'counterparty-organization-ico-facts-read-server.ts',
        'counterparty-read-read-server.ts',
        'counterparty-role-history-read-server.ts',
        'crm-client-intake-review-read-server.ts',
        'customer-list-read-server.ts',
        'customer-profile-export-read-server.ts',
        'duplicate-candidate-detail-read-server.ts',
        'duplicate-candidate-list-read-server.ts',
        'guest-party-resolution-read-server.ts',
        'legacy-ico-inventory-read-server.ts',
        'organization-business-name-export-read-server.ts',
        'organization-engagement-profile-read-server.ts',
        'organization-ico-facts-read-server.ts',
        'organization-record-facts-read-server.ts',
        'owned-retail-party-result-read-server.ts',
        'parties-search-server.ts',
        'party-contact-point-detail-read-server.ts',
        'party-contact-points-read-server.ts',
        'party-correction-read-server.ts',
        'party-detail-read-server.ts',
        'party-match-decision-read-server.ts',
        'party-match-read-server.ts',
        'party-merge-readiness-read-server.ts',
        'party-official-identifier-detail-read-server.ts',
        'party-official-identifier-history-read-server.ts',
        'party-relationship-detail-read-server.ts',
        'party-source-effect-receipt-read-server.ts',
        'person-engagement-profile-read-server.ts',
        'privacy-measure-execution-read-server.ts',
        'retail-customer-profile-read-server.ts',
        'search-labels-read-server.ts',
        'source-admission-set-read-server.ts',
        'source-contact-points-read-server.ts',
        'source-counterparty-admission-read-server.ts',
        'source-party-search-read-server.ts',
        'source-person-admission-read-server.ts',
        'source-profile-export-read-server.ts',
        'storefront-company-read-server.ts',
        'vies-lookup-read-server.ts',
      ]);
      // A read Party Registry publishes in its contracts package keeps its contract and client there, as Catalog's do.
      const publishedApis: unknown = JSON.parse(
        yield* Effect.promise(() =>
          readFile(path.join(appRoot, 'packages/party-registry-currentness-contracts/package.json'), 'utf-8'),
        ),
      );
      const published = new Set(
        (yield* Schema.decodeUnknownEffect(
          Schema.Struct({ ontosContractOwner: Schema.Struct({ moduleApis: Schema.Array(Schema.String) }) }),
        )(publishedApis)).ontosContractOwner.moduleApis.map((api) => `${api}-read-server.ts`),
      );
      yield* Effect.all(
        serverNames
          .filter((serverName) => !published.has(serverName))
          .map(
            Effect.fn(function* compareLiveTransport(serverName) {
              const search = serverName.endsWith('-search-server.ts');
              const suffix = search ? 'search' : 'read';
              const name = serverName.slice(0, -`-${suffix}-server.ts`.length);
              const camel = name.replaceAll(/-(?<letter>[a-z])/gu, (_, letter: string) => letter.toUpperCase());
              const pascal = `${camel.charAt(0).toUpperCase()}${camel.slice(1)}`;
              const fixtureNameValue = search ? 'inventory-items' : 'resource-detail';
              const fixtureCamel = search ? 'inventoryItems' : 'resourceDetail';
              const fixturePascal = search ? 'InventoryItems' : 'ResourceDetail';
              const clientName = `${name}${search ? '-search' : ''}-client.ts`;
              const normalize = (source: string): string =>
                compactGovernedSource(
                  source
                    .replaceAll(`/${name}`, `/${fixtureNameValue}`)
                    .replaceAll(pascal, fixturePascal)
                    .replaceAll(camel, fixtureCamel)
                    .replaceAll(`${fixturePascal}SearchClientOptions`, `${fixturePascal}ClientOptions`)
                    .replaceAll('partyRegistryApi', 'fixtureApi')
                    .replaceAll('/party-registry-api', inventoryApiBaseUrl),
                );
              const expectedServer = yield* readFixtureFile(
                fixture.root,
                `verticals/inventory-stock/api/${fixtureNameValue}-${suffix}-server.ts`,
              );
              const expectedClient = yield* readFixtureFile(
                fixture.root,
                `verticals/inventory-stock/src/api/${fixtureNameValue}${search ? '-search' : ''}-client.ts`,
              );
              const liveServer = yield* Effect.promise(() => readFile(path.join(owner, 'api', serverName), 'utf-8'));
              if (name === 'retail-customer-profile') {
                // Domain mapping is owner-adaptable; the generated authentication, problems,
                // registration and HTTP handler composition must still match the scaffold.
                expect(governedProblemsSource(expectedServer)).not.toBe('');
                expect(normalize(governedProblemsSource(liveServer))).toBe(
                  compactGovernedSource(governedProblemsSource(expectedServer)),
                );
                expect(liveServer).toContain('mapDomainError: mapRetailCustomerProfileDomainError,');
                expect(
                  normalize(
                    liveServer
                      .slice(liveServer.indexOf('export const '))
                      .replace('mapDomainError: mapRetailCustomerProfileDomainError,', ''),
                  ),
                  serverName,
                ).toBe(compactGovernedSource(expectedServer.slice(expectedServer.indexOf('export const '))));
              } else {
                expect(normalize(liveServer), serverName).toBe(compactGovernedSource(expectedServer));
              }
              expect(
                normalize(yield* Effect.promise(() => readFile(path.join(owner, 'src/api', clientName), 'utf-8'))),
                clientName,
              ).toBe(compactGovernedSource(expectedClient));
            }),
          ),
        { concurrency: 'unbounded' },
      );
      const sharedApi = yield* readFixtureFile(fixture.root, inventorySharedApiFile);
      expect(sharedApi).not.toMatch(/export const governedHttpApi\s*=/u);
    }),
  );
});

it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
  suite.effect(
    'client generation follows the authoritative optional header codec without adding headers to header-free contracts',
    Effect.fn(function* generatedHeaderCodecEnvelope() {
      yield* withFixture(
        Effect.fn(function* headerCodecFixture(fixture) {
          yield* addInventoryItemResourceType(fixture);
          yield* scaffoldInventorySearch(fixture);
          const headerFree = yield* readFixtureFile(fixture.root, inventorySearchClientFile);
          expect(compactGovernedSource(headerFree)).toContain('.execute({payload})');
          expect(headerFree).not.toContain('headers:');
          yield* regenerateSearchWithOptionalHeaderCodec(fixture);
          const withHeaders = yield* readFixtureFile(fixture.root, inventorySearchClientFile);
          expect(compactGovernedSource(withHeaders)).toContain('.execute({headers:{},payload})');
          yield* scaffoldInventorySearch(fixture);
          expect(yield* readFixtureFile(fixture.root, inventorySearchClientFile)).toBe(withHeaders);
        }),
      );
    }),
  );

  suite.effect('all live Party read and search transports match actual scaffold output', livePartyTransportsCase);
});

it.live(
  'the migrated Party governed API slot accepts future generated additions',
  Effect.fn(function* mergedScenario22() {
    const source = yield* Effect.promise(() => readFile(path.join(appRoot, partyGovernedContractPath), 'utf-8'));
    const next = insertSortedSlot(
      source,
      GOVERNED_HTTP_API_ADDITION_SLOT_START,
      GOVERNED_HTTP_API_ADDITION_SLOT_END,
      ['.addHttpApi(FutureReadApi)'],
      (candidate) => candidate.startsWith('.addHttpApi(') && candidate.endsWith(')'),
    );
    expect(next).toMatch(/\.addHttpApi\(FutureReadApi\)/u);
  }),
);

const requiredGeneratedSlot = (source: string, start: string, end: string): string => {
  const slot = new RegExp(`${start}[\\s\\S]*?${end}`, 'u').exec(source)?.[0];
  if (slot === undefined) {
    expect.unreachable(`expected the generated slot between ${start} and ${end}`);
  }
  return slot;
};

/**
 * Moving a generated composition slot into a string literal leaves the real binding missing, so
 * the generator must refuse rather than accept the relocated copy as the composition point.
 */
const assertRelocatedSlotRefused = Effect.fn(function* assertRelocatedSlotRefused(
  fixture: Fixture,
  file: string,
  validSource: string,
  [slotStart, slotEnd]: readonly [string, string],
) {
  const slot = requiredGeneratedSlot(validSource, slotStart, slotEnd);
  yield* Effect.promise(() =>
    writeFile(file, `${validSource.replace(slot, '')}\nconst relocatedSlot = String.raw\`${slot}\`;\n`, 'utf-8'),
  );
  yield* assertScaffoldRefused(
    fixture,
    scaffoldCommand.moduleApi,
    [scaffoldFlag.vertical, inventorySlug, '--name', fixtureName.resourceDetail],
    /composition slots are not bound/u,
  );
  yield* Effect.promise(() => writeFile(file, validSource, 'utf-8'));
});
const assertGovernedReadClients = (clients: readonly string[]): void => {
  for (const client of clients) {
    expect(client).toMatch(/from '@app\/shared-contracts\/client-runtime'/u);
    expect(client).toMatch(/makeGovernedEffectBffClient\(/u);
    expect(client).toMatch(/defaultApiPrefix: '\/inventory-stock-api'/u);
    expect(client).toMatch(/operationGateway\.invoke\(\(credential, \{ apiBaseUrl, compositionRevision \}\) =>/u);
    expect(client).toMatch(/\.\.\.options,\s+baseUrl: apiBaseUrl,\s+compositionRevision,/u);
    expect(client).toMatch(/WithAuthorization/u);
    expect(client).toMatch(/credential,\s+defaultApiPrefix: '\/inventory-stock-api',\s+requestCorrelation,/u);
    expect(client).not.toMatch(/makeEffectHttpApiClient|Context\.Reference|HttpClientRequest|HttpClient\.mapRequest/u);
  }
};
const assertGovernedReadProviders = (providers: readonly string[]): void => {
  for (const provider of providers) {
    expect(provider).toMatch(/defineRead\(/u);
    expect(provider).toMatch(/legalEntityScope: 'required'/u);
    expect(provider).toMatch(/accessDeclaration: \{/u);
    expect(provider).not.toMatch(/CoreDatabase|ScopedTransactionExecutor|from 'pg'/u);
  }
};
const assertGovernedReadServers = (servers: readonly string[]): void => {
  for (const server of servers) {
    expect(server).toMatch(/makeGovernedReadHttpHandler\(\{/u);
    expect(server).toMatch(/authenticatePrincipal: authenticateOperationPrincipal/u);
    expect(server).toMatch(/registration: \w+Read/u);
    expect(server).not.toMatch(/ReadRuntime|Match\.tags|catchTags|bearerChallenge/u);
    expect(server).not.toMatch(/tenantId|legalEntityId|principalId|CoreDatabase|from 'pg'/u);
  }
};
const assertComposedGovernedReads = (composedApi: string, composedHandlers: string): void => {
  for (const [contract, layer] of [
    ['InventoryItemsSearchApi', 'inventoryItemsReadApiLive'],
    ['ResourceDetailApi', 'resourceDetailReadApiLive'],
    ['StockLevelsReportApi', 'stockLevelsReadApiLive'],
  ] as const) {
    expect(composedApi).toMatch(new RegExp(`import \\{ ${contract} \\}`, 'u'));
    expect(composedApi).toMatch(new RegExp(`\\.addHttpApi\\(${contract}\\)`, 'u'));
    expect(composedHandlers).toMatch(new RegExp(`import \\{ ${layer} \\}`, 'u'));
    expect(composedHandlers).toMatch(
      new RegExp(`${layer}\\.pipe\\([\\s\\S]*?GovernedReadLayer\\.provide\\(governedReadRuntimeLive\\)`, 'u'),
    );
  }
};
const assertGovernedProblemDetailsContracts = (contracts: readonly string[]): void => {
  for (const contract of contracts) {
    expect(contract).toMatch(
      /import \{\s*makeProblemDetailsSchema,\s*makeRetryableProblemDetailsSchema,?\s*\} from '@app\/shared-contracts\/problem-details';/u,
    );
    expect(contract).toMatch(/makeProblemDetailsSchema\([^)]*,\s*409,?\s*\)/u);
    expect(contract).toMatch(/makeRetryableProblemDetailsSchema\([^)]*,\s*503,?\s*\)/u);
    expect(contract).not.toMatch(/application\/problem\+json|HttpApiSchema/u);
  }
};

const rejectSpoofedSlots = Effect.fn(function* mergedScenario34() {
  yield* withFixture(
    Effect.fn(function* mergedScenario33(fixture) {
      const scaffoldArguments = [scaffoldFlag.vertical, inventorySlug, '--name', fixtureName.resourceDetail] as const;
      yield* run(fixture, scaffoldCommand.moduleApi, scaffoldArguments);
      const apiContract = yield* readFixtureFile(fixture.root, inventoryModuleApiContractFile);
      const assertInvalidApiContractRerunRejected = (invalidApiContract: string) =>
        Effect.gen(function* mergedScenario32() {
          yield* write(fixture.root, inventoryModuleApiContractFile, invalidApiContract);
          yield* assertScaffoldRefused(
            fixture,
            scaffoldCommand.moduleApi,
            scaffoldArguments,
            /refusing to overwrite existing business file/u,
          );
        });
      // The endpoint path itself: the operation reference above the API names the same path.
      yield* assertInvalidApiContractRerunRejected(
        apiContract.replace("'execute', '/reads/resource-detail'", "'execute', '/reads/wrong'"),
      );
      yield* assertInvalidApiContractRerunRejected(
        apiContract.replace(
          "HttpApiEndpoint.post('execute', '/reads/resource-detail', {",
          "HttpApiEndpoint.post('wrong', '/reads/resource-detail', {",
        ),
      );
      yield* assertInvalidApiContractRerunRejected(
        apiContract.replace(
          /\.add\(\n {2}HttpApiGroup\.make\('resourceDetail'\)\.add\([\s\S]*?\n {2}\),\n\);\n$/u,
          ".add(HttpApiGroup.make('resourceDetail'));\n",
        ),
      );
      yield* write(fixture.root, inventoryModuleApiContractFile, apiContract);
      const manifest = yield* readFixtureFile(fixture.root, inventoryManifestFile);
      const ownerImport = "import { ResourceDetailApi } from './shared/apis/resource-detail.ts';";
      yield* write(fixture.root, inventoryManifestFile, `${manifest.replace(ownerImport, '')}\n/* ${ownerImport} */\n`);
      yield* run(fixture, scaffoldCommand.moduleApi, scaffoldArguments);
      const repairedManifest = yield* readFixtureFile(fixture.root, inventoryManifestFile);
      expect(repairedManifest.split(/\r?\n/u).filter((line) => line === ownerImport)).toHaveLength(1);

      const registration = yield* readFixtureFile(fixture.root, inventoryRegistrationFile);
      const entry = "'resource-detail': () => import('./src/api/resource-detail-client.ts'),";
      const corrupted = registration.replace(entry, `${entry}\n${entry}`);
      yield* write(fixture.root, inventoryRegistrationFile, corrupted);
      yield* assertScaffoldRefused(
        fixture,
        scaffoldCommand.moduleApi,
        scaffoldArguments,
        /generated export already exists|generated owner slot/u,
      );

      yield* write(fixture.root, inventoryRegistrationFile, registration);
      yield* write(
        fixture.root,
        inventoryRegistrationFile,
        registration.replace(entry, "'resource-detail': () => import('./src/api/evil-client.ts'),"),
      );
      yield* assertScaffoldRefused(
        fixture,
        scaffoldCommand.moduleApi,
        scaffoldArguments,
        /generated owner slot contains mismatched identity/u,
      );

      const wrongSlotRegistration = registration
        .replace(`${entry}\n`, '')
        .replace(
          '      // </generated-module-registration-search>',
          `      ${entry}\n      // </generated-module-registration-search>`,
        );
      yield* write(fixture.root, inventoryRegistrationFile, wrongSlotRegistration);
      yield* assertScaffoldRefused(
        fixture,
        scaffoldCommand.moduleApi,
        scaffoldArguments,
        /generated owner slot contains mismatched identity/u,
      );

      yield* write(
        fixture.root,
        inventoryRegistrationFile,
        registration.replace(
          entry,
          "'unrelated': () => import('./src/api/unrelated-client.ts') /* 'resource-detail': spoof */,",
        ),
      );
      yield* run(fixture, scaffoldCommand.moduleApi, scaffoldArguments);
      const commentSafeRegistration = yield* readFixtureFile(fixture.root, inventoryRegistrationFile);
      expect(commentSafeRegistration.split(entry).length - 1).toBe(1);

      yield* write(
        fixture.root,
        inventoryManifestFile,
        repairedManifest.replace(ownerImport, "import { ResourceDetailApi } from './shared/apis/evil.ts';"),
      );
      yield* assertScaffoldRefused(
        fixture,
        scaffoldCommand.moduleApi,
        scaffoldArguments,
        /generated owner import binding conflicts/u,
      );
    }),
  );
});

const requireExecutableIdentity = Effect.fn(function* mergedScenario41() {
  yield* withFixture(
    Effect.fn(function* mergedScenario40(fixture) {
      const assertSpoofsRejected = (
        spoofs: readonly (readonly [string, string])[],
        command: Parameters<typeof run>[1],
        commandArguments: readonly string[],
      ) =>
        Effect.gen(function* rejectSpoofs() {
          for (const [file, identity] of spoofs) {
            const current = yield* readFixtureFile(fixture.root, file);
            const removedIdentity = 'const removedIdentity = undefined;';
            yield* write(
              fixture.root,
              file,
              `${current.replace(identity, removedIdentity)}\n/* ${identity} */\nconst identitySpoof = ${JSON.stringify(identity)};\n`,
            );
            yield* assertScaffoldRefused(
              fixture,
              command,
              commandArguments,
              /refusing to overwrite existing business file/u,
            );
            yield* write(fixture.root, file, current);
          }
        });
      yield* addInventoryItemResourceType(fixture);
      const moduleArguments = [scaffoldFlag.vertical, inventorySlug, '--name', fixtureName.resourceDetail] as const;
      yield* run(fixture, scaffoldCommand.moduleApi, moduleArguments);
      const moduleSpoofs = [
        [inventoryModuleApiContractFile, "export const ResourceDetailApi = HttpApi.make('ResourceDetailApi')"],
        [inventoryModuleApiReadFile, 'export const resourceDetailRead = defineRead('],
        [inventoryModuleApiServerFile, 'export const resourceDetailReadApiLive = HttpApiBuilder.group('],
      ] as const;
      yield* assertSpoofsRejected(moduleSpoofs, scaffoldCommand.moduleApi, moduleArguments);

      const assertAdaptationRejected = (file: string, adapt: (source: string) => string) =>
        Effect.gen(function* mergedScenario39() {
          const current = yield* readFixtureFile(fixture.root, file);
          yield* write(fixture.root, file, adapt(current));
          yield* assertScaffoldRefused(
            fixture,
            scaffoldCommand.moduleApi,
            moduleArguments,
            /refusing to overwrite existing business file/u,
          );
          yield* write(fixture.root, file, current);
        });
      yield* assertAdaptationRejected(
        inventoryModuleApiContractFile,
        (source) =>
          `${source.replace(
            "export const ResourceDetailApi = HttpApi.make('ResourceDetailApi')",
            "namespace Decoy { export const ResourceDetailApi = HttpApi.make('ResourceDetailApi')",
          )}\n}`,
      );
      yield* assertAdaptationRejected(inventoryActionGatewayFile, (source) =>
        source.replace(
          'export const operationGateway = makeOperationGateway();',
          "namespace Decoy { export const operationGateway = makeOperationGateway(); }\nconst spoof = 'export const operationGateway = actionGateway';",
        ),
      );
      yield* assertAdaptationRejected(
        inventoryModuleApiServerFile,
        (source) =>
          `${source.replace(
            'authenticatePrincipal: authenticateOperationPrincipal',
            'authenticatePrincipal: unverifiedPrincipal',
          )}\nconst unverifiedPrincipal = authenticateOperationPrincipal;`,
      );
      yield* assertAdaptationRejected(
        inventoryModuleApiServerFile,
        (source) =>
          `${source.replace('registration: resourceDetailRead', 'registration: otherRead')}\nvoid ReadRuntime;`,
      );
      yield* assertAdaptationRejected(
        inventoryModuleApiServerFile,
        (source) =>
          `${source.replace('makeGovernedReadHttpHandler({', 'unsafeReadHandler({')}\nconst spoof = '.runRead({';`,
      );

      const searchArguments = [
        scaffoldFlag.vertical,
        inventorySlug,
        '--name',
        fixtureName.inventoryItems,
        scaffoldFlag.resource,
        'item',
      ] as const;
      yield* run(fixture, scaffoldCommand.searchProvider, searchArguments);
      const providerSpoofs = [
        [inventorySearchProviderFile, 'export const inventoryItemsRead = defineRead('],
        [inventorySearchContractFile, "export const InventoryItemsSearchApi = HttpApi.make('InventoryItemsSearchApi')"],
        [inventorySearchServerFile, 'export const inventoryItemsReadApiLive = HttpApiBuilder.group('],
      ] as const;
      yield* assertSpoofsRejected(providerSpoofs, scaffoldCommand.searchProvider, searchArguments);
    }),
  );
});

it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
  suite.effect(
    'governed contribution generators patch owner contracts and lazy adapters atomically',
    Effect.fn(function* mergedScenario29() {
      yield* withFixture(
        Effect.fn(function* mergedScenario28(fixture) {
          const manifestPath = path.join(fixture.root, inventoryManifestFile);
          yield* addInventoryItemResourceType(fixture);

          yield* run(fixture, scaffoldCommand.moduleApi, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--name',
            fixtureName.resourceDetail,
          ]);
          yield* run(fixture, scaffoldCommand.moduleApi, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--name',
            'resource-history',
          ]);
          yield* run(fixture, scaffoldCommand.publicComponent, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--name',
            'inventory-summary',
          ]);
          yield* run(fixture, scaffoldCommand.publicComponent, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--name',
            'inventory-alerts',
          ]);
          yield* run(fixture, scaffoldCommand.searchProvider, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--name',
            fixtureName.inventoryItems,
            scaffoldFlag.resource,
            'item',
          ]);
          yield* run(fixture, scaffoldCommand.searchProvider, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--name',
            'inventory-suppliers',
            scaffoldFlag.resource,
            'item',
          ]);
          yield* run(fixture, 'report', [
            scaffoldFlag.vertical,
            inventorySlug,
            '--name',
            fixtureName.stockLevels,
            scaffoldFlag.resource,
            'item',
          ]);

          const [nextManifest, registration, federation] = yield* Effect.all(
            [
              Effect.promise(() => readFile(manifestPath, 'utf-8')),
              readFixtureFile(fixture.root, inventoryRegistrationFile),
              readFixtureFile(fixture.root, inventoryFederationConfigFile),
            ],
            { concurrency: 'unbounded' },
          );
          expect(nextManifest).toMatch(/inventory\.stock\.component\.inventory-summary/u);
          expect(nextManifest).toMatch(/expose: '\.\/InventorySummary'/u);
          expect(nextManifest).toMatch(/expose: '\.\/InventoryAlerts'/u);
          expect(nextManifest).toMatch(/inventory\.stock\.search\.inventory-items/u);
          expect(nextManifest).toMatch(/inventory\.stock\.report\.stock-levels/u);
          expect(registration).toMatch(/import\('\.\/src\/api\/resource-detail-client\.ts'\)/u);
          expect(registration).toMatch(/import\('\.\/src\/api\/inventory-items-search-client\.ts'\)/u);
          expect(registration).toMatch(/import\('\.\/src\/api\/stock-levels-report-client\.ts'\)/u);
          expect(federation).toMatch(/\.\/InventoryAlerts/u);
          expect(federation).toMatch(/\.\/InventorySummary/u);
          expect(nextManifest).not.toMatch(/import\('/u);
          const searchClient = yield* readFixtureFile(
            fixture.root,
            'verticals/inventory-stock/src/api/inventory-items-search-client.ts',
          );
          const reportClient = yield* readFixtureFile(fixture.root, inventoryReportClientFile);
          expect(searchClient).toMatch(/export interface InventoryItemsClientOptions/u);
          expect(searchClient).not.toMatch(/export interface InventoryItemsSearchClientOptions/u);
          expect(reportClient).toMatch(/export interface StockLevelsClientOptions/u);
          expect(reportClient).not.toMatch(/export interface StockLevelsReportClientOptions/u);
          const moduleApiClient = yield* readFixtureFile(fixture.root, inventoryModuleApiClientFile);
          const moduleApiContract = yield* readFixtureFile(fixture.root, inventoryModuleApiContractFile);
          const secondModuleApiContract = yield* readFixtureFile(
            fixture.root,
            'verticals/inventory-stock/shared/apis/resource-history.ts',
          );
          const secondModuleApiClient = yield* readFixtureFile(
            fixture.root,
            'verticals/inventory-stock/src/api/resource-history-client.ts',
          );
          const searchProvider = yield* readFixtureFile(fixture.root, inventorySearchProviderFile);
          const reportProvider = yield* readFixtureFile(fixture.root, inventoryReportProviderFile);
          const moduleApiRead = yield* readFixtureFile(fixture.root, inventoryModuleApiReadFile);
          const searchServer = yield* readFixtureFile(fixture.root, inventorySearchServerFile);
          const reportServer = yield* readFixtureFile(fixture.root, inventoryReportServerFile);
          const moduleApiServer = yield* readFixtureFile(fixture.root, inventoryModuleApiServerFile);
          const operationBoundary = yield* readFixtureFile(fixture.root, inventoryActionPrincipalFile);
          const composedApi = yield* readFixtureFile(fixture.root, 'verticals/inventory-stock/shared/api.ts');
          const composedHandlers = yield* readFixtureFile(fixture.root, inventoryHandlerRootFile);
          expect(searchClient).toMatch(/api: InventoryItemsSearchApi,/u);
          expect(reportClient).toMatch(/api: StockLevelsReportApi,/u);
          expect(moduleApiContract).toMatch(
            /\],\s+payload: ResourceDetailRequestSchema,\s+success: ResourceDetailResponseSchema,/u,
          );
          expect(moduleApiContract).not.toMatch(/(?:headers|params|query): \{\}/u);
          expect(moduleApiContract).toContain(
            'export type ResourceDetailRequest = typeof ResourceDetailRequestSchema.Type;',
          );
          expect(moduleApiContract).toContain('export const ResourceDetailResponseSchema = Schema.Struct(');
          expect(moduleApiContract).not.toMatch(/export type ResourceDetailResponse\b/u);
          expect(moduleApiClient).toContain('client.resourceDetail.execute({ payload })');
          expect(moduleApiContract).toMatch(/HttpApiGroup\.make\('resourceDetail'\)/u);
          // Every public read carries the typed reference a consumer passes to the Core SDK's `call`.
          expect(moduleApiContract).toContain("import { moduleOperation } from '@app/core-runtime/sdk';");
          expect(moduleApiContract).toMatch(
            /export const resourceDetailOperation = moduleOperation\(\{\s+kind: 'read',\s+path: '\/reads\/resource-detail',\s+provider: \{ entrypointKey: 'inventory\.stock\.api\.resource-detail', moduleId: 'inventory\.stock', schemaVersion: '1' \},\s+request: ResourceDetailRequestSchema,\s+response: ResourceDetailResponseSchema,\s+\}\);/u,
          );
          expect(secondModuleApiContract).toMatch(/HttpApiGroup\.make\('resourceHistory'\)/u);
          expect(secondModuleApiClient).toMatch(/client\.resourceHistory\.execute\(/u);
          assertGovernedReadClients([moduleApiClient, searchClient, reportClient]);
          expect(searchClient).not.toMatch(/\.provider\.ts|import\(/u);
          expect(reportClient).not.toMatch(/\.provider\.ts|import\(/u);
          assertGovernedReadProviders([searchProvider, reportProvider]);
          expect(searchProvider).toMatch(/result\.map\(\(\{ ref \}\) => ref\)/u);
          for (const [source, entrypoint, read] of [
            [moduleApiRead, 'resourceDetail', 'resourceDetail'],
            [searchProvider, 'inventoryItems', 'inventoryItems'],
            [reportProvider, 'stockLevels', 'stockLevels'],
          ]) {
            expect(source).toMatch(
              new RegExp(`const ${entrypoint}Entrypoint = defineTenantModuleEntrypoint\\(\\{`, 'u'),
            );
            expect(source).not.toMatch(new RegExp(`export const ${entrypoint}Entrypoint`, 'u'));
            expect(source).toMatch(new RegExp(`export const ${read}Read = defineRead\\(`, 'u'));
          }
          expect(moduleApiRead).toMatch(/defineRead\(/u);
          expect(moduleApiRead).toMatch(/legalEntityScope: 'required'/u);
          assertGovernedReadServers([moduleApiServer, searchServer, reportServer]);
          expect(operationBoundary).toMatch(/export const authenticateOperationPrincipal/u);
          assertComposedGovernedReads(composedApi, composedHandlers);
          const searchContract = yield* readFixtureFile(fixture.root, inventorySearchContractFile);
          const reportContract = yield* readFixtureFile(
            fixture.root,
            'verticals/inventory-stock/shared/apis/stock-levels-report.ts',
          );
          assertGovernedProblemDetailsContracts([moduleApiContract, searchContract, reportContract]);
          expect(searchContract).toMatch(
            /HttpApiEndpoint\.post\('execute', '\/inventory\.stock\/search\/inventory-items'/u,
          );
          expect(searchContract).not.toMatch(/tenantId|legalEntityId|principalId/u);
          expect(searchContract).toMatch(/PolicyConflictProblem/u);
          expect(searchContract).toMatch(
            /makeProblemDetailsSchema\(\s*'InventoryItemsProviderPolicyConflictProblem',\s*409,?\s*\)/u,
          );
          expect(searchContract).toMatch(/HttpApiGroup\.make\('inventoryItemsSearch'\)/u);

          yield* linkFixtureDependencies(fixture.root, appRoot, {
            '@app/core-runtime': coreRuntimePackagePath,
            '@app/shared-contracts': sharedContractsPackagePath,
            '@effect/platform-node': 'packages/core-runtime/node_modules/@effect/platform-node',
            '@modern-js/bff-effect': bffEffectNodeModulePath,
            '@modern-js/plugin-bff': pluginBffNodeModulePath,
            effect: effectNodeModulePath,
          });
          yield* write(
            fixture.root,
            inventoryActionPrincipalFile,
            `import { Effect, Layer, Redacted } from 'effect';

const principal = {
  authContextRef: 'job:generated-fixture:run:governed-read',
  authMethod: 'system',
  principalId: '00000000-0000-4000-8000-000000000001',
  tenantId: '00000000-0000-4000-8000-000000000002',
};

export const ActionPrincipalVerifierLive = Layer.empty;

export const authenticateOperationPrincipal = (authorization, problems) =>
  Redacted.value(authorization) === 'Bearer proof'
    ? Effect.succeed(principal)
    : Effect.fail(problems.authentication());
`,
          );
          yield* write(
            fixture.root,
            'execute-generated-governed-reads.mts',
            `import { ReadRuntime } from '@app/core-runtime';
import {
  defineEffectBff,
  Effect,
  HttpApiBuilder,
  Layer,
} from '@modern-js/bff-effect/effect-edge';
import { resourceDetailReadApiLive } from './verticals/inventory-stock/api/resource-detail-read-server.ts';
import { resourceHistoryReadApiLive } from './verticals/inventory-stock/api/resource-history-read-server.ts';
import { inventoryItemsReadApiLive } from './verticals/inventory-stock/api/inventory-items-search-server.ts';
import { inventorySuppliersReadApiLive } from './verticals/inventory-stock/api/inventory-suppliers-search-server.ts';
import { stockLevelsReadApiLive } from './verticals/inventory-stock/api/stock-levels-report-server.ts';
import generatedRuntime from './verticals/inventory-stock/api/index.ts';
import { fixtureApi } from './verticals/inventory-stock/shared/api.ts';
import { NodeRuntime } from '${pathToFileURL(require.resolve(PLATFORM_NODE_PACKAGE)).href}';
Effect.gen(function* generatedHttpProof() {
const calls = [];
const readRuntime = {
  runRead: ({ input, principal, registration, transport }) =>
    Effect.sync(() => {
      calls.push({ input, principal, readKey: registration.descriptor.readKey, transport });
      if (registration.descriptor.readKey.endsWith('.resource-detail')) return { ok: true };
      if (registration.descriptor.accessKind === 'search') return [];
      return { rows: [] };
    }),
};
const readLayer = Layer.succeed(ReadRuntime, readRuntime);
const fixtureHandlersLive = HttpApiBuilder.group(fixtureApi, 'fixture', (handlers) =>
  handlers.handle('readiness', () => Effect.succeed({ ok: true })),
);
const handlers = Layer.mergeAll(
  fixtureHandlersLive,
  inventoryItemsReadApiLive,
  inventorySuppliersReadApiLive,
  resourceDetailReadApiLive,
  resourceHistoryReadApiLive,
  stockLevelsReadApiLive,
).pipe(Layer.provide(readLayer));
const runtime = defineEffectBff({
  api: fixtureApi,
  layer: HttpApiBuilder.layer(fixtureApi).pipe(Layer.provide(handlers)),
});
const server = runtime.createHandler();
const generatedServer = generatedRuntime.createHandler();
const requests = [
  ['/reads/resource-detail', {}],
  ['/inventory.stock/search/inventory-items', { query: 'chair' }],
  ['/inventory.stock/search/inventory-suppliers', { query: 'supplier' }],
  ['/inventory.stock/reports/stock-levels', { parameters: {} }],
];
yield* Effect.addFinalizer(() => Effect.gen(function* disposeGeneratedServers() {
  (yield* Effect.promise(() => generatedServer.dispose()));
  (yield* Effect.promise(() => server.dispose()));
}));
const successes = [];
for (const [route, payload] of requests) {
    const response = (yield* Effect.promise(() => server.handler(
      new Request('http://fixture.test' + route, {
        body: JSON.stringify(payload),
        headers: {
          authorization: 'Bearer proof',
          'content-type': 'application/json',
          'x-correlation-id': 'generated-correlation',
        },
        method: 'POST',
      }),
    )));
    successes.push({ body: (yield* Effect.promise(() => response.json())), status: response.status });
  }
const callsAfterSuccess = calls.length;
const missingCorrelationStatuses = [];
for (const [route, payload] of requests) {
    const response = (yield* Effect.promise(() => server.handler(
      new Request('http://fixture.test' + route, {
        body: JSON.stringify(payload),
        headers: { authorization: 'Bearer proof', 'content-type': 'application/json' },
        method: 'POST',
      }),
    )));
    missingCorrelationStatuses.push(response.status);
  }
const generatedRootResponse = (yield* Effect.promise(() => generatedServer.handler(
    new Request('http://fixture.test/reads/resource-detail', {
      body: JSON.stringify({}),
      headers: { authorization: 'Bearer proof', 'content-type': 'application/json' },
      method: 'POST',
    }),
  )));
console.log(
    JSON.stringify({
      calls,
      callsAfterSuccess,
      generatedRootStatus: generatedRootResponse.status,
      missingCorrelationStatuses,
      successes,
    }),
  );
}).pipe(Effect.scoped, NodeRuntime.runMain);
`,
          );
          const governedHttpBundle = spawnSync(
            esbuildPath,
            [
              'execute-generated-governed-reads.mts',
              '--bundle',
              '--format=esm',
              '--platform=node',
              '--packages=external',
              '--outfile=execute-generated-governed-reads.mjs',
            ],
            { cwd: fixture.root, encoding: 'utf-8' },
          );
          expect(governedHttpBundle.status, governedHttpBundle.stderr).toBe(0);
          const execution = spawnSync(process.execPath, ['execute-generated-governed-reads.mjs'], {
            cwd: fixture.root,
            encoding: 'utf-8',
            env: {
              DATABASE_ADMIN_URL: 'postgresql://ontos_admin:admin@localhost:5433/ontos',
              DATABASE_URL: 'postgresql://ontos_runtime:runtime@localhost:5433/ontos',
            },
          });
          expect(execution.status, execution.stderr).toBe(0);
          const expectedGeneratedPrincipal = {
            authContextRef: 'job:generated-fixture:run:governed-read',
            authMethod: 'system',
            principalId: '00000000-0000-4000-8000-000000000001',
            tenantId: '00000000-0000-4000-8000-000000000002',
          };
          const expectedGeneratedTransport = {
            correlationId: 'generated-correlation',
          };
          const lastGeneratedLine = execution.stdout.trim().split('\n').at(-1);
          if (lastGeneratedLine === undefined) {
            expect.unreachable('expected generated runtime output');
          }
          expect(JSON.parse(lastGeneratedLine)).toEqual({
            calls: [
              {
                input: {},
                principal: expectedGeneratedPrincipal,
                readKey: 'inventory.stock.api.resource-detail',
                transport: expectedGeneratedTransport,
              },
              {
                input: { query: 'chair' },
                principal: expectedGeneratedPrincipal,
                readKey: 'inventory.stock.search.inventory-items',
                transport: expectedGeneratedTransport,
              },
              {
                input: { query: 'supplier' },
                principal: expectedGeneratedPrincipal,
                readKey: 'inventory.stock.search.inventory-suppliers',
                transport: expectedGeneratedTransport,
              },
              {
                input: { parameters: {} },
                principal: expectedGeneratedPrincipal,
                readKey: 'inventory.stock.report.stock-levels',
                transport: expectedGeneratedTransport,
              },
            ],
            callsAfterSuccess: 4,
            generatedRootStatus: 400,
            missingCorrelationStatuses: [400, 400, 400, 400],
            successes: [
              { body: { ok: true }, status: 200 },
              { body: [], status: 200 },
              { body: [], status: 200 },
              { body: { rows: [] }, status: 200 },
            ],
          });

          // Restore the generated contract after the execution-only authentication stub. Reruns
          // must validate the real owned boundary, not silently accept handwritten fixture code.
          yield* write(fixture.root, inventoryActionPrincipalFile, operationBoundary);
          const packageJson = yield* decodeFixturePackage(yield* readFixtureFile(fixture.root, inventoryPackageFile));
          expect(packageJson.dependencies['@app/shared-contracts']).toBe(workspaceVersion);

          // Owner contracts, reads, and clients remain adaptable; thin HTTP adapters stay generator-owned.
          const adaptedGeneratedArtifacts = [
            [
              inventoryModuleApiContractFile,
              'export const ResourceDetailOwnerExtensionSchema = Schema.Struct({ note: Schema.String });',
            ],
            [inventoryModuleApiReadFile, 'export const resourceDetailOwnerProjection = (value: string) => value;'],
            [inventoryModuleApiClientFile, '// Owner-maintained client documentation.'],
            [inventorySearchProviderFile, 'export const inventoryItemsOwnerRanking = (score: number) => score;'],
            [
              inventorySearchContractFile,
              'export const InventoryItemsOwnerFilterSchema = Schema.Struct({ tag: Schema.String });',
            ],
            [inventorySearchClientFile, '// Owner-maintained search client documentation.'],
            [inventoryReportProviderFile, 'export const stockLevelsOwnerProjection = (column: string) => column;'],
            [
              inventoryReportContractFile,
              'export const StockLevelsOwnerColumnSchema = Schema.Struct({ column: Schema.String });',
            ],
            [inventoryReportClientFile, '// Owner-maintained report client documentation.'],
          ] as const;
          yield* Effect.all(
            adaptedGeneratedArtifacts.map(
              Effect.fn(function* mergedScenario27([relativePath, ownerAddition]) {
                const generated = yield* readFixtureFile(fixture.root, relativePath);
                yield* write(fixture.root, relativePath, `${generated}\n${ownerAddition}\n`);
              }),
            ),
            { concurrency: 'unbounded' },
          );

          const adaptedManifest = yield* readFixtureFile(fixture.root, inventoryManifestFile);
          expect(adaptedManifest).toMatch(/dimensions: \[\]/u);
          expect(adaptedManifest).toMatch(/label: 'Stock Levels'/u);
          yield* write(
            fixture.root,
            inventoryManifestFile,
            adaptedManifest
              .replace('dimensions: []', "dimensions: ['warehouse']")
              .replace("label: 'Stock Levels'", "label: 'Warehouse stock'"),
          );

          for (const [relativePath] of adaptedGeneratedArtifacts) {
            const filePath = path.join(fixture.root, relativePath);
            const formatted = spawnSync(oxfmtPath, [`--stdin-filepath=${relativePath}`], {
              cwd: appRoot,
              encoding: 'utf-8',
              input: yield* Effect.promise(() => readFile(filePath, 'utf-8')),
            });
            expect(formatted.status, formatted.stderr).toBe(0);
            yield* Effect.promise(() => writeFile(filePath, formatted.stdout, 'utf-8'));
          }

          const beforeRepeat = yield* snapshotTree(fixture.root);
          yield* run(fixture, scaffoldCommand.moduleApi, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--name',
            fixtureName.resourceDetail,
          ]);
          yield* run(fixture, scaffoldCommand.searchProvider, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--name',
            fixtureName.inventoryItems,
            scaffoldFlag.resource,
            'item',
          ]);
          yield* run(fixture, 'report', [
            scaffoldFlag.vertical,
            inventorySlug,
            '--name',
            fixtureName.stockLevels,
            scaffoldFlag.resource,
            'item',
          ]);
          expect(yield* snapshotTree(fixture.root)).toEqual(beforeRepeat);
          yield* expectFailure(
            run(fixture, scaffoldCommand.publicComponent, [
              scaffoldFlag.vertical,
              inventorySlug,
              '--name',
              'inventory-summary',
            ]),
            (error) => expect(String(error)).toMatch(/refusing to overwrite/u),
          );
          expect(yield* snapshotTree(fixture.root)).toEqual(beforeRepeat);
          for (const generated of [
            {
              command: scaffoldCommand.moduleApi,
              name: fixtureName.resourceDetail,
              resource: false,
              server: 'resource-detail-read-server.ts',
            },
            {
              command: scaffoldCommand.searchProvider,
              name: fixtureName.inventoryItems,
              resource: true,
              server: 'inventory-items-search-server.ts',
            },
            {
              command: 'report',
              name: fixtureName.stockLevels,
              resource: true,
              server: 'stock-levels-report-server.ts',
            },
          ] as const) {
            // Byte-identical owned output is a deterministic no-op for every governed read kind.
            yield* run(fixture, generated.command, [
              scaffoldFlag.vertical,
              inventorySlug,
              '--name',
              generated.name,
              ...(generated.resource ? [scaffoldFlag.resource, 'item'] : []),
            ]);
            expect(yield* snapshotTree(fixture.root)).toEqual(beforeRepeat);
            const serverPath = path.join(fixture.root, 'verticals/inventory-stock/api', generated.server);
            const ownedServer = yield* Effect.promise(() => readFile(serverPath, 'utf-8'));
            yield* Effect.promise(() => writeFile(serverPath, `${ownedServer}// owner customization\n`, 'utf-8'));
            yield* expectFailure(
              run(fixture, generated.command, [
                scaffoldFlag.vertical,
                inventorySlug,
                '--name',
                generated.name,
                ...(generated.resource ? [scaffoldFlag.resource, 'item'] : []),
              ]),
              (error) => expect(String(error)).toMatch(/refusing to overwrite/u),
            );
            yield* Effect.promise(() => writeFile(serverPath, ownedServer, 'utf-8'));
          }
          const sharedApiPath = path.join(fixture.root, inventorySharedApiFile);
          const validSharedApi = yield* Effect.promise(() => readFile(sharedApiPath, 'utf-8'));
          yield* Effect.promise(() =>
            writeFile(
              sharedApiPath,
              validSharedApi.replace(
                '// </generated-governed-http-api-additions>',
                'ownerCustomLayer()\n  // </generated-governed-http-api-additions>',
              ),
              'utf-8',
            ),
          );
          yield* assertScaffoldRefused(
            fixture,
            scaffoldCommand.moduleApi,
            [scaffoldFlag.vertical, inventorySlug, '--name', fixtureName.resourceDetail],
            /composition slots are not bound|unsupported developer content/u,
          );
          yield* Effect.promise(() => writeFile(sharedApiPath, validSharedApi, 'utf-8'));

          yield* assertRelocatedSlotRefused(fixture, sharedApiPath, validSharedApi, [
            GOVERNED_HTTP_API_ADDITION_SLOT_START,
            GOVERNED_HTTP_API_ADDITION_SLOT_END,
          ]);

          const registrationPath = path.join(fixture.root, 'verticals/inventory-stock/vertical.registration.ts');
          const validRegistration = yield* Effect.promise(() => readFile(registrationPath, 'utf-8'));
          const resourceDetailRegistration =
            "      'resource-detail': () => import('./src/api/resource-detail-client.ts'),\n";
          const wrongCategoryRegistration = validRegistration.replace(
            '// </generated-module-registration-search>',
            `${resourceDetailRegistration}      // </generated-module-registration-search>`,
          );
          for (const invalidRegistration of [
            wrongCategoryRegistration,
            wrongCategoryRegistration.replace(resourceDetailRegistration, ''),
          ]) {
            yield* Effect.promise(() => writeFile(registrationPath, invalidRegistration, 'utf-8'));
            yield* assertScaffoldRefused(
              fixture,
              scaffoldCommand.moduleApi,
              [scaffoldFlag.vertical, inventorySlug, '--name', fixtureName.resourceDetail],
              /wrong contribution category/u,
            );
          }
          yield* Effect.promise(() => writeFile(registrationPath, validRegistration, 'utf-8'));

          const handlerRootPath = path.join(fixture.root, inventoryHandlerRootFile);
          const validHandlerRoot = yield* Effect.promise(() => readFile(handlerRootPath, 'utf-8'));
          yield* Effect.promise(() =>
            writeFile(
              handlerRootPath,
              validHandlerRoot.replace(
                /resourceDetailReadApiLive\.pipe\(\s*GovernedReadLayer\.provide\(governedReadRuntimeLive\),?\s*\),/u,
                'resourceDetailReadApiLive.pipe(\n    GovernedReadLayer.provide(governedReadRuntimeLive),\n    GovernedReadLayer.provide(ownerCustomizedRuntime),\n  ),',
              ),
              'utf-8',
            ),
          );
          yield* assertScaffoldRefused(
            fixture,
            scaffoldCommand.moduleApi,
            [scaffoldFlag.vertical, inventorySlug, '--name', fixtureName.resourceDetail],
            /contains drift/u,
          );
          yield* Effect.promise(() => writeFile(handlerRootPath, validHandlerRoot, 'utf-8'));
          yield* assertRelocatedSlotRefused(fixture, handlerRootPath, validHandlerRoot, [
            GOVERNED_HTTP_HANDLER_LAYER_SLOT_START,
            GOVERNED_HTTP_HANDLER_LAYER_SLOT_END,
          ]);
          yield* expectFailure(
            run(fixture, scaffoldCommand.moduleApi, [scaffoldFlag.vertical, inventorySlug, '--name', '../unsafe']),
            (error) => expect(String(error)).toMatch(/lower-kebab-case/u),
          );
          expect(yield* snapshotTree(fixture.root)).toEqual(beforeRepeat);
          const billingFederationPath = path.join(fixture.root, 'verticals/billing/module-federation.config.ts');
          yield* Effect.promise(() =>
            writeFile(
              billingFederationPath,
              `const ignored = /exposes: \\{\\}/u;
// exposes: {}
export default {
  exposes: {},
  manifest: {
    additionalData: ({ stats }) => ({ exposes: stats.exposes.map(String) }),
  },
};
void ignored;
`,
              'utf-8',
            ),
          );
          yield* run(fixture, scaffoldCommand.publicComponent, [
            scaffoldFlag.vertical,
            'billing',
            '--name',
            'billing-summary',
          ]);
          const commentSafeFederation = yield* Effect.promise(() => readFile(billingFederationPath, 'utf-8'));
          expect(commentSafeFederation).toMatch(/\/exposes: \\\{\\\}\/u/u);
          expect(commentSafeFederation).toMatch(/\.\/BillingSummary/u);
          yield* Effect.promise(() => writeFile(billingFederationPath, 'export default {};\n', 'utf-8'));
          yield* assertScaffoldRefused(
            fixture,
            scaffoldCommand.publicComponent,
            [scaffoldFlag.vertical, 'billing', '--name', 'billing-details'],
            /exposes object is missing/u,
          );
        }),
      );
    }),
  );

  suite.effect('governed contribution reruns cannot be spoofed by comments or corrupt owner slots', rejectSpoofedSlots);

  suite.effect(
    'adapted governed artifacts require executable owner identity instead of comments or strings',
    requireExecutableIdentity,
  );

  suite.effect(
    'governed client generation rejects an incompatible shared runtime dependency atomically',
    Effect.fn(function* mergedScenario44() {
      yield* withFixture(
        Effect.fn(function* mergedScenario43(fixture) {
          yield* run(fixture, scaffoldCommand.microverticalActionBoundary, [scaffoldFlag.vertical, inventorySlug]);
          const packagePath = path.join(fixture.root, inventoryPackageFile);
          const packageJson = yield* decodeFixturePackage(yield* Effect.promise(() => readFile(packagePath, 'utf-8')));
          yield* Effect.promise(() =>
            writeFile(
              packagePath,
              json({
                ...packageJson,
                dependencies: {
                  ...packageJson.dependencies,
                  '@app/shared-contracts': '^1.0.0',
                },
              }),
              'utf-8',
            ),
          );
          yield* assertScaffoldRefused(
            fixture,
            scaffoldCommand.moduleApi,
            [scaffoldFlag.vertical, inventorySlug, '--name', fixtureName.resourceDetail],
            /incompatible @app\/shared-contracts dependency/u,
          );
        }),
      );
    }),
  );

  suite.effect(
    'governed client generation restores its missing owner-local operation gateway',
    Effect.fn(function* mergedScenario47() {
      yield* withFixture(
        Effect.fn(function* mergedScenario46(fixture) {
          yield* run(fixture, scaffoldCommand.microverticalActionBoundary, [scaffoldFlag.vertical, inventorySlug]);
          yield* Effect.promise(() => rm(path.join(fixture.root, inventoryActionGatewayFile)));

          yield* run(fixture, scaffoldCommand.moduleApi, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--name',
            fixtureName.resourceDetail,
          ]);

          const gateway = yield* readFixtureFile(fixture.root, inventoryActionGatewayFile);
          expect(gateway).toMatch(/@ontos-action-boundary-owner inventory-stock/u);
          expect(gateway).toMatch(/export const operationGateway = makeOperationGateway\(\)/u);
        }),
      );
    }),
  );
});

it('recognizes only exact schema-only Outbox package subpaths as cross-vertical contracts', () => {
  const producerPackage = {
    exports: {
      '.': coreRuntimePackageEntryExport,
      './outbox/orders-created': generatedOutboxContractPath,
      './workers': './src/workers/index.ts',
    },
  };
  expect(publishedOutboxContractExports(producerPackage)).toEqual(['./outbox/orders-created']);
  expect(() =>
    assertPublishedOutboxDependencyUsage({
      dependencyPackageJson: producerPackage,
      dependencyPackageName: inventoryPackageName,
      moduleSpecifiers: ['@app/inventory-stock/outbox/orders-created'],
    }),
  ).not.toThrow();
  expect(() =>
    assertPublishedOutboxDependencyUsage({
      dependencyPackageJson: producerPackage,
      dependencyPackageName: inventoryPackageName,
      moduleSpecifiers: ['@app/inventory-stock/workers'],
    }),
  ).toThrow(/not a published schema-only Outbox contract subpath/u);
  expect(() =>
    assertPublishedOutboxDependencyUsage({
      dependencyPackageJson: { exports: { '.': coreRuntimePackageEntryExport } },
      dependencyPackageName: inventoryPackageName,
      moduleSpecifiers: [inventoryPackageName],
    }),
  ).toThrow(/not a published schema-only Outbox contract dependency/u);
});

const rejectMalformedCommands = Effect.fn(function* scenario25() {
  yield* withFixture(
    Effect.fn(function* scenario26(fixture) {
      const before = yield* snapshotTree(fixture.root);
      yield* expectFailure(
        runScaffoldEffect(
          'action',
          [
            scaffoldFlag.vertical,
            inventorySlug,
            '--action',
            fixtureName.action,
            scaffoldFlag.authorization,
            'protected',
          ],
          { workspaceRoot: fixture.root },
        ),
        (error) => expect(String(error)).toMatch(/missing required flag --legal-entity-scope/u),
      );
      expect(yield* snapshotTree(fixture.root)).toEqual(before);
      const invalidCalls: readonly [ScaffoldCommand, readonly string[], RegExp][] = [
        ['action', [scaffoldFlag.vertical, inventorySlug], /missing required flag --action/u],
        [
          'action',
          [
            scaffoldFlag.vertical,
            inventorySlug,
            '--action',
            fixtureName.action,
            scaffoldFlag.legalEntityScope,
            'invalid',
          ],
          /must be required, optional, or forbidden/u,
        ],
        [
          'action',
          [scaffoldFlag.vertical, inventorySlug, '--action', fixtureName.action, '--unknown', 'x'],
          /unknown flag --unknown/u,
        ],
        [
          'action',
          [scaffoldFlag.vertical, inventorySlug, '--action', fixtureName.action, '--action', 'again'],
          /only once/u,
        ],
        ['action', [scaffoldFlag.vertical, '', '--action', fixtureName.action], /non-empty value/u],
        ['action', [scaffoldFlag.vertical, '../billing', '--action', fixtureName.action], /lower-kebab-case/u],
        ['action', [scaffoldFlag.vertical, '/absolute/billing', '--action', fixtureName.action], /lower-kebab-case/u],
        [
          'action',
          [
            scaffoldFlag.vertical,
            inventorySlug,
            '--scope',
            'core',
            '--module',
            fixtureName.actionModule,
            '--action',
            fixtureName.action,
          ],
          /mutually exclusive/u,
        ],
        ['action', ['--scope', 'core', '--action', fixtureName.action], /--module is required/u],
        [
          'action',
          ['--scope', 'other', '--module', fixtureName.actionModule, '--action', fixtureName.action],
          /--scope core is required/u,
        ],
        [
          'action',
          ['--scope', 'core', '--module', 'billing.modules', '--action', fixtureName.action],
          /stable lowercase core/u,
        ],
        [
          'action',
          ['--scope', 'core', '--module', 'core.../modules', '--action', fixtureName.action],
          /stable lowercase core/u,
        ],
        ['action', [scaffoldFlag.vertical, 'missing', '--action', fixtureName.action], /package metadata is missing/u],
        [
          scaffoldCommand.microverticalActionBoundary,
          [scaffoldFlag.vertical, inventorySlug, '--unknown', 'x'],
          /unknown flag --unknown/u,
        ],
        [scaffoldCommand.microverticalActionBoundary, [scaffoldFlag.vertical, '../billing'], /lower-kebab-case/u],
        [
          'policy',
          ['--scope', 'global', '--policy', fixtureName.policy, scaffoldFlag.vertical, inventorySlug],
          /forbidden/u,
        ],
        ['policy', ['--scope', 'microvertical', '--policy', fixtureName.policy], /required/u],
        ['policy', ['--scope', 'other', '--policy', fixtureName.policy], /global or microvertical/u],
        [
          scaffoldCommand.outboxMessage,
          [scaffoldFlag.vertical, inventorySlug, '--action', fixtureName.action, '--topic', 'Not.Safe'],
          /dot-separated/u,
        ],
        [
          scaffoldCommand.outboxWorker,
          [
            scaffoldFlag.vertical,
            'billing',
            '--worker',
            fixtureName.ordersLogger,
            scaffoldFlag.producer,
            inventorySlug,
            '--topic',
            '../orders.created',
          ],
          /dot-separated/u,
        ],
      ];
      yield* Effect.all(
        invalidCalls.map(
          Effect.fn(function* scenario27([command, generatorArguments, expected]) {
            yield* expectFailure(run(fixture, command, generatorArguments), (error) =>
              expect(String(error)).toMatch(expected),
            );
            expect(yield* snapshotTree(fixture.root)).toEqual(before);
          }),
        ),
        { concurrency: 'unbounded' },
      );
    }),
  );
});

const rejectLegacyPrincipals = Effect.fn(function* mergedScenario57() {
  yield* withFixture(
    Effect.fn(function* mergedScenario56(fixture) {
      yield* addInventoryItemResourceType(fixture);
      yield* run(fixture, scaffoldCommand.microverticalActionBoundary, [scaffoldFlag.vertical, inventorySlug]);
      const generated = yield* readFixtureFile(fixture.root, inventoryActionPrincipalFile);
      const legacy = generated.replace(
        /const verifyOperationPrincipal =[\s\S]*$/u,
        'export const verifyOperationPrincipal = verifyActionPrincipal;\n',
      );
      expect(legacy).not.toMatch(/export const authenticateOperationPrincipal/u);
      yield* write(fixture.root, inventoryActionPrincipalFile, legacy);
      const before = yield* snapshotTree(fixture.root);
      const calls: readonly [ScaffoldCommand, readonly string[]][] = [
        [scaffoldCommand.microverticalActionBoundary, []],
        [scaffoldCommand.moduleApi, ['--name', fixtureName.resourceDetail]],
        [scaffoldCommand.searchProvider, ['--name', fixtureName.inventoryItems, scaffoldFlag.resource, 'item']],
        ['report', ['--name', fixtureName.stockLevels, scaffoldFlag.resource, 'item']],
      ];
      yield* Effect.all(
        calls.map(
          Effect.fn(function* mergedScenario55([command, args]) {
            yield* expectFailure(run(fixture, command, [scaffoldFlag.vertical, inventorySlug, ...args]), (error) =>
              expect(String(error)).toMatch(
                /incompatible generated Action boundary:.*export authenticateOperationPrincipal.*provide ActionPrincipalVerifierLive|refusing to overwrite existing business file: operation boundary/u,
              ),
            );
            expect(yield* snapshotTree(fixture.root)).toEqual(before);
          }),
        ),
        { concurrency: 'unbounded' },
      );
    }),
  );
});

const verifyShellRotation = Effect.fn(function* mergedScenario68() {
  yield* withFixture(
    Effect.fn(function* mergedScenario67(fixture) {
      yield* run(fixture, scaffoldCommand.microverticalActionBoundary, [scaffoldFlag.vertical, inventorySlug]);
      yield* run(fixture, scaffoldCommand.microverticalActionBoundary, [scaffoldFlag.vertical, 'billing']);
      yield* Effect.promise(() =>
        mkdir(path.join(fixture.root, 'node_modules', '@app'), {
          recursive: true,
        }),
      );
      yield* Effect.promise(() =>
        symlink(
          path.join(appRoot, coreRuntimePackagePath),
          path.join(fixture.root, 'node_modules/@app/core-runtime'),
          'dir',
        ),
      );
      yield* Effect.promise(() =>
        symlink(
          path.join(appRoot, sharedContractsPackagePath),
          path.join(fixture.root, sharedContractsNodeModulePath),
          'dir',
        ),
      );
      yield* Effect.promise(() =>
        symlink(
          path.join(appRoot, 'packages/gateway-principal-verifier'),
          path.join(fixture.root, 'node_modules/@app/gateway-principal-verifier'),
          'dir',
        ),
      );
      yield* Effect.promise(() =>
        symlink(
          path.join(appRoot, 'packages/core-runtime/node_modules/effect'),
          path.join(fixture.root, effectNodeModulePath),
          'dir',
        ),
      );
      yield* Effect.promise(() =>
        symlink(
          path.join(appRoot, 'apps/shell-super-app/node_modules/jose'),
          path.join(fixture.root, 'node_modules/jose'),
          'dir',
        ),
      );
      const edgeBundleDirectory = path.join(fixture.root, 'edge-bundle');
      yield* Effect.promise(() => mkdir(edgeBundleDirectory, { recursive: true }));
      const edgeMetafile = path.join(edgeBundleDirectory, 'meta.json');
      const edgeBundle = spawnSync(
        esbuildPath,
        [
          path.join(fixture.root, inventoryActionPrincipalFile),
          '--bundle',
          '--format=esm',
          `--metafile=${edgeMetafile}`,
          `--outfile=${path.join(edgeBundleDirectory, 'action-principal.mjs')}`,
          '--platform=browser',
        ],
        { encoding: 'utf-8' },
      );
      const edgeBundleErrorMessage = edgeBundle.error?.message;
      let edgeBundleFailureMessage = 'edge bundle command did not start';
      if (edgeBundle.stderr.length > 0) {
        edgeBundleFailureMessage = edgeBundle.stderr;
      } else if (edgeBundleErrorMessage !== undefined && edgeBundleErrorMessage.length > 0) {
        edgeBundleFailureMessage = edgeBundleErrorMessage;
      }
      expect(edgeBundle.status, edgeBundleFailureMessage).toBe(0);
      const edgeInputs = Object.keys(
        (yield* Schema.decodeUnknownEffect(EsbuildMetafileSchema)(
          JSON.parse(yield* Effect.promise(() => readFile(edgeMetafile, 'utf-8'))),
        )).inputs,
      ).join('\n');
      expect(edgeInputs).toMatch(/core-runtime\/src\/auth\/gateway-assertion-redemption\.ts/u);
      expect(edgeInputs).not.toMatch(/core-runtime\/src\/db|node:(?:crypto|path)|\/pg\//u);
      const generatedModule = yield* Schema.decodeUnknownEffect(GeneratedPrincipalModuleSchema)(
        yield* Effect.promise(() => import(pathToFileURL(path.join(fixture.root, inventoryActionPrincipalFile)).href)),
      );
      const billingGeneratedModule = yield* Schema.decodeUnknownEffect(GeneratedPrincipalModuleSchema)(
        yield* Effect.promise(
          () => import(pathToFileURL(path.join(fixture.root, 'verticals/billing/api/auth/action-principal.ts')).href),
        ),
      );
      const generatedActionHttpRunnerModule = yield* Schema.decodeUnknownEffect(GeneratedActionHttpRunnerModuleSchema)(
        yield* Effect.promise(() => import(pathToFileURL(path.join(fixture.root, inventoryActionHttpRunnerFile)).href)),
      );
      const current = yield* makeGatewayKey('current');
      const retiring = yield* makeGatewayKey('retiring');
      yield* run(fixture, 'action', [
        scaffoldFlag.vertical,
        inventorySlug,
        '--action',
        'generated-binding',
        '--legal-entity-scope',
        'optional',
      ]);
      const generatedActionPath = path.join(
        fixture.root,
        'verticals/inventory-stock/src/actions/generated-binding.action.ts',
      );
      const generatedActionSource = yield* Effect.promise(() => readFile(generatedActionPath, 'utf-8'));
      const implementedAction = generatedActionSource
        .replace(
          'const GeneratedBindingResultSchema = Schema.Struct({});',
          'const GeneratedBindingResultSchema = Schema.Struct({ accepted: Schema.Literal(true) });',
        )
        .replace(
          /const handleGeneratedBinding = \(\) =>[\s\S]*?(?=export const generatedBindingAction)/u,
          'const handleGeneratedBinding = () => Effect.succeed({ accepted: true as const });\n\n',
        );
      expect(implementedAction).toContain('Effect.succeed({ accepted: true as const })');
      yield* Effect.promise(() => writeFile(generatedActionPath, implementedAction));
      yield* write(
        fixture.root,
        'generated-owner-action-harness.mts',
        `import { getVerticalRuntimeActions, isActionRegistration, makeActiveApplicationCompositionService } from '@app/core-runtime';
import { makeActionTestHarness } from '@app/core-runtime/testing/actions';
import { inventoryStockRegistration } from './verticals/inventory-stock/vertical.registration.ts';
import { ultramodernDeliveryUnit } from './verticals/inventory-stock/shared/ultramodern-build.ts';
const registration = getVerticalRuntimeActions(inventoryStockRegistration).find(({ descriptor }) => descriptor.actionKey === 'inventory.stock.generated-binding');
if (registration === undefined || !isActionRegistration(registration)) throw new Error('The generated owner Action is missing or invalid');
export const moduleId = inventoryStockRegistration.moduleId;
export const makeCompositionService = makeActiveApplicationCompositionService;
export const runWithOwnedAction = (runner, input) => runner({ ...input, registration });
export const makeHarness = (applicationComposition) => makeActionTestHarness({
  access: 'allowed', actionPermission: 'allowed', tenantPermission: 'allowed', applicationComposition,
  expectedDeployment: ultramodernDeliveryUnit, ownerRegistration: inventoryStockRegistration,
});
`,
      );
      const ownerHarnessModule = yield* Schema.decodeUnknownEffect(GeneratedOwnerActionHarnessModuleSchema)(
        yield* Effect.promise(
          () => import(pathToFileURL(path.join(fixture.root, 'generated-owner-action-harness.mts')).href),
        ),
      );
      const historicalSnapshot = yield* makeApplicationCompositionSnapshotFixture(
        [inventorySlug, 'billing'],
        fixtureBuildMarker,
      );
      const inventoryContract = yield* Schema.decodeUnknownEffect(OntosModuleDeploymentContractSchema)(
        makeModuleContractFixture({
          appId: inventorySlug,
          buildMarker: fixtureBuildMarker,
          moduleId: ownerHarnessModule.moduleId,
        }),
      );
      const inventoryContractDocument = yield* Schema.encodeEffect(
        Schema.fromJsonString(OntosModuleDeploymentContractSchema),
      )(inventoryContract);
      const sharedRuntimeConfig = createSharedRuntimeConfig(
        {
          '@modern-js/plugin-i18n/runtime': observedPackageVersion('@modern-js/plugin-i18n'),
          '@modern-js/runtime': observedPackageVersion('@modern-js/runtime'),
          '@tanstack/react-router': observedPackageVersion('@tanstack/react-router'),
          react: observedPackageVersion('react'),
          'react-dom': observedPackageVersion('react-dom'),
        },
        {
          role: 'host',
          uiKit: resolveUiKitShare(new URL('../../../apps/shell-super-app/package.json', import.meta.url).href),
        },
      );
      const observedShared = Object.entries(sharedRuntimeConfig).map(([name, shared]) => ({
        name,
        requiredVersion: shared.requiredVersion,
        singleton: shared.singleton,
      }));
      const shellRuntimeDocument = yield* Schema.encodeEffect(Schema.fromJsonString(OntosShellRuntimeContractSchema))({
        contributionAbi: historicalSnapshot.composition.shell.contributionAbi,
        coreCapabilities: historicalSnapshot.composition.shell.coreCapabilities,
        deployment: historicalSnapshot.composition.shell.deployment,
        schemaVersion: '2',
      });
      const encoder = new TextEncoder();
      const approvedSnapshot = yield* deriveActiveApplicationCompositionSnapshot({
        environment: 'development',
        modules: historicalSnapshot.composition.modules.map((module) => ({
          appId: module.deployment.appId,
          backend: module.backend,
          contract: {
            bytes: encoder.encode(
              module.deployment.appId === inventorySlug ? inventoryContractDocument : module.contractDocument,
            ),
            url: module.contract.url,
          },
        })),
        observedAt: historicalSnapshot.observedAt,
        shell: {
          federationManifest: {
            bytes: encoder.encode(JSON.stringify({ exposes: [], name: 'shell', shared: observedShared })),
            url: historicalSnapshot.composition.shell.federationManifest.url,
          },
          runtimeContract: {
            bytes: encoder.encode(shellRuntimeDocument),
            url: historicalSnapshot.composition.shell.runtimeContract.url,
          },
        },
        validity: Duration.hours(1),
      });
      const compositionService = ownerHarnessModule.makeCompositionService(Effect.succeed(approvedSnapshot));
      const encodedComposition = yield* Schema.encodeEffect(
        Schema.fromJsonString(ActiveApplicationCompositionSnapshotSchema),
      )(approvedSnapshot);
      const principal = {
        authBindingId: '30000000-0000-4000-8000-000000000001',
        authContextRef: 'better-auth-session:scaffold-test',
        authMethod: 'session' as const,
        principalId: '40000000-0000-4000-8000-000000000001',
        tenantId: '50000000-0000-4000-8000-000000000001',
      };
      const issue = Effect.fn(function* mergedScenario63(
        configuration: GatewayIssuerConfigValue,
        issuedAt: number,
        audience: string = inventorySlug,
      ) {
        return yield* issueGatewayContextAssertion({
          audience,
          compositionRevision: approvedSnapshot.composition.revision,
          principal,
        }).pipe(
          Effect.provideContext(
            yield* Layer.build(
              makeGatewayIssuerLayer({
                currentTimeSeconds: Effect.succeed(issuedAt),
                generateJti: Effect.succeed(fixtureGatewayJti),
                loadAdmission: Effect.succeed({
                  audiences: new Map([
                    [inventorySlug, fixtureBuildMarker],
                    ['billing', fixtureBuildMarker],
                  ]),
                  revision: approvedSnapshot.composition.revision,
                }),
                loadConfig: Effect.succeed(configuration),
              }).pipe(Layer.provide(scopeGrantRegistrarLayer())),
            ),
          ),
        );
      });
      const environment = {
        ONTOS_GATEWAY_ISSUER: fixtureGatewayIssuer,
        ONTOS_GATEWAY_PUBLIC_JWKS: JSON.stringify({
          keys: [current.publicJwk, retiring.publicJwk],
        }),
      };
      const currentAssertion = yield* issue(current.configuration, 1_700_000_000);
      const billingAssertion = yield* issue(current.configuration, 1_700_000_000, 'billing');
      const retiringAssertion = yield* issue(retiring.configuration, 1_700_000_000);
      const testRedemption = redemptionAt(1_700_000_001);
      const verify = (token: string, override: GeneratedPrincipalEnvironment = environment, now = 1_700_000_001) =>
        generatedModule
          .verifyActionPrincipal(`Bearer ${token}`, {
            environment: override,
            redemption: redemptionAt(now),
          })
          .pipe(Effect.provideService(ActiveApplicationCompositionService, compositionService));

      expect(yield* verify(currentAssertion.token)).toEqual(principal);
      expect(
        yield* billingGeneratedModule
          .verifyActionPrincipal(`Bearer ${billingAssertion.token}`, {
            environment,
            redemption: testRedemption,
          })
          .pipe(Effect.provideService(ActiveApplicationCompositionService, compositionService)),
      ).toEqual(principal);
      yield* expectFailure(
        generatedModule.verifyActionPrincipal(`Bearer ${billingAssertion.token}`, {
          environment,
          redemption: testRedemption,
        }),
        (error) => expect(isGeneratedPrincipalError('ActionPrincipalScopeError')(error)).toBe(true),
      );
      yield* expectFailure(
        billingGeneratedModule.verifyActionPrincipal(`Bearer ${currentAssertion.token}`, {
          environment,
          redemption: testRedemption,
        }),
        (error) => expect(isGeneratedPrincipalError('ActionPrincipalScopeError')(error)).toBe(true),
      );
      expect(yield* verify(retiringAssertion.token)).toEqual(principal);
      yield* expectFailure(verify('not-a-jwt'), (error) =>
        expect(isGeneratedPrincipalError('ActionPrincipalInvalidError')(error)).toBe(true),
      );
      yield* Effect.all(
        [
          { keys: [] },
          { keys: [current.publicJwk, current.publicJwk] },
          { keys: [{ ...current.publicJwk, d: 'private-material' }] },
          { keys: [{ ...current.publicJwk, key_ops: ['sign'] }] },
          { keys: [{ ...current.publicJwk, alg: 'HS256' }] },
          { keys: [{ ...current.publicJwk, x: '' }] },
        ].map(
          Effect.fn(function* mergedScenario66(jwks) {
            return yield* expectFailure(
              verify(currentAssertion.token, {
                ...environment,
                ONTOS_GATEWAY_PUBLIC_JWKS: JSON.stringify(jwks),
              }),
              (error) => expect(isGeneratedPrincipalError('ActionPrincipalConfigurationError')(error)).toBe(true),
            );
          }),
        ),
        { concurrency: 'unbounded' },
      );
      yield* expectFailure(
        verify(currentAssertion.token, {
          ...environment,
          ONTOS_GATEWAY_ISSUER: 'file:///not-an-http-issuer',
        }),
        (error) => expect(isGeneratedPrincipalError('ActionPrincipalConfigurationError')(error)).toBe(true),
      );
      yield* expectFailure(
        verify(
          retiringAssertion.token,
          {
            ...environment,
            ONTOS_GATEWAY_PUBLIC_JWKS: JSON.stringify({
              keys: [current.publicJwk],
            }),
          },
          1_700_000_000 + GATEWAY_ASSERTION_TTL_SECONDS + GATEWAY_ASSERTION_CLOCK_SKEW_SECONDS + 1,
        ),
        (error) => expect(isGeneratedPrincipalError('ActionPrincipalInvalidError')(error)).toBe(true),
      );
      const wrongAudience = yield* issue(current.configuration, 1_700_000_000, 'billing');
      yield* expectFailure(verify(wrongAudience.token), (error) =>
        expect(isGeneratedPrincipalError('ActionPrincipalScopeError')(error)).toBe(true),
      );
      const wrongIssuer = yield* issue(
        { ...current.configuration, issuer: 'https://other.example.test' },
        1_700_000_000,
      );
      yield* expectFailure(verify(wrongIssuer.token), (error) =>
        expect(isGeneratedPrincipalError('ActionPrincipalScopeError')(error)).toBe(true),
      );
      const unknownKid = yield* issue(
        {
          ...current.configuration,
          privateJwk: { ...current.configuration.privateJwk, kid: 'unknown' },
        },
        1_700_000_000,
      );
      yield* expectFailure(verify(unknownKid.token), (error) =>
        expect(isGeneratedPrincipalError('ActionPrincipalInvalidError')(error)).toBe(true),
      );
      const expired = yield* issue(current.configuration, 1_699_999_000);
      yield* expectFailure(verify(expired.token), (error) =>
        expect(isGeneratedPrincipalError('ActionPrincipalInvalidError')(error)).toBe(true),
      );
      const future = yield* issue(current.configuration, 1_700_000_032);
      yield* expectFailure(verify(future.token), (error) =>
        expect(isGeneratedPrincipalError('ActionPrincipalInvalidError')(error)).toBe(true),
      );
      const signingKey = yield* Effect.promise(() => importJWK(current.configuration.privateJwk, 'EdDSA'));
      const mismatchedSubject = yield* Effect.promise(() =>
        new SignJWT({ principal, ver: 1 })
          .setProtectedHeader({ alg: 'EdDSA', kid: 'current', typ: 'JWT' })
          .setIssuer(fixtureGatewayIssuer)
          .setAudience(inventorySlug)
          .setSubject('70000000-0000-4000-8000-000000000001')
          .setIssuedAt(1_700_000_000)
          .setExpirationTime(1_700_000_300)
          .setJti(fixtureGatewayJti)
          .sign(signingKey),
      );
      yield* expectFailure(verify(mismatchedSubject), (error) =>
        expect(isGeneratedPrincipalError('ActionPrincipalInvalidError')(error)).toBe(true),
      );
      const invalidContext = yield* Effect.promise(() =>
        new SignJWT({
          principal: { ...principal, principalId: 'not-a-uuid' },
          ver: 1,
        })
          .setProtectedHeader({ alg: 'EdDSA', kid: 'current', typ: 'JWT' })
          .setIssuer(fixtureGatewayIssuer)
          .setAudience(inventorySlug)
          .setSubject('not-a-uuid')
          .setIssuedAt(1_700_000_000)
          .setExpirationTime(1_700_000_300)
          .setJti(fixtureGatewayJti)
          .sign(signingKey),
      );
      yield* expectFailure(verify(invalidContext), (error) =>
        expect(isGeneratedPrincipalError('ActionPrincipalInvalidError')(error)).toBe(true),
      );
      const hmacSecret = yield* Effect.promise(() => generateSecret('HS256'));
      const hmacToken = yield* Effect.promise(() =>
        new SignJWT({ principal, ver: 1 })
          .setProtectedHeader({ alg: 'HS256', kid: 'current', typ: 'JWT' })
          .setIssuer(fixtureGatewayIssuer)
          .setAudience(inventorySlug)
          .setSubject(principal.principalId)
          .setIssuedAt(1_700_000_000)
          .setExpirationTime(1_700_000_300)
          .setJti(fixtureGatewayJti)
          .sign(hmacSecret),
      );
      yield* expectFailure(verify(hmacToken), (error) =>
        expect(isGeneratedPrincipalError('ActionPrincipalInvalidError')(error)).toBe(true),
      );
      const tokenParts = currentAssertion.token.split('.');
      const encodedPayload = tokenParts[1] ?? '';
      const tampered = `${tokenParts[0]}.${encodedPayload.startsWith('a') ? 'b' : 'a'}${encodedPayload.slice(1)}.${tokenParts[2]}`;
      yield* expectFailure(verify(tampered), (error) =>
        expect(isGeneratedPrincipalError('ActionPrincipalInvalidError')(error)).toBe(true),
      );
      yield* expectFailure(
        generatedModule.verifyActionPrincipal(undefined, {
          environment,
          redemption: testRedemption,
        }),
        (error) => expect(isGeneratedPrincipalError('ActionPrincipalMissingError')(error)).toBe(true),
      );
      yield* expectFailure(
        generatedModule.verifyActionPrincipal('bearer malformed', {
          environment,
          redemption: testRedemption,
        }),
        (error) => expect(isGeneratedPrincipalError('ActionPrincipalInvalidError')(error)).toBe(true),
      );
      yield* expectFailure(
        generatedModule.verifyActionPrincipal(`Bearer ${currentAssertion.token}`, {
          environment: {},
          redemption: testRedemption,
        }),
        (error) => expect(isGeneratedPrincipalError('ActionPrincipalConfigurationError')(error)).toBe(true),
      );
      const actionApi = HttpApi.make('generatedActionIdentityFixture').add(
        HttpApiGroup.make('action').add(
          HttpApiEndpoint.post('invoke', '/actions/invoke', {
            error: [ActionAuthenticationProblemSchema, ActionVerificationUnavailableProblemSchema],
            success: TrustedPrincipalContextSchema,
          }),
        ),
      );
      let actionReached = false;
      let endpointEnvironment: GeneratedPrincipalEnvironment = environment;
      const markActionReached = Effect.sync(() => {
        actionReached = true;
      });
      const actionGroupLive = HttpApiBuilder.group(actionApi, 'action', (handlers) =>
        handlers.handle('invoke', ({ request }) =>
          generatedModule
            .verifyActionPrincipal(request.headers['authorization'], {
              environment: endpointEnvironment,
              redemption: testRedemption,
            })
            .pipe(
              Effect.provideService(ActiveApplicationCompositionService, compositionService),
              Effect.tap(markActionReached),
              Effect.catchTags(generatedPrincipalErrorHandlers),
            ),
        ),
      );
      const actionRuntime = defineEffectBff({
        api: actionApi,
        layer: HttpApiBuilder.layer(actionApi).pipe(Layer.provide(actionGroupLive)),
      });
      const actionHandler = actionRuntime.createHandler();
      yield* Effect.addFinalizer(() => Effect.promise(() => actionHandler.dispose()));
      const missingResponse = yield* Effect.promise(() =>
        actionHandler.handler(new Request(actionInvokeUrl, { method: 'POST' })),
      );
      expect(missingResponse.status).toBe(401);
      expect(missingResponse.headers.get('www-authenticate')).toBe('Bearer');
      expect(missingResponse.headers.get('content-type') ?? '').toMatch(/application\/problem\+json/u);
      expect(actionReached).toBe(false);
      endpointEnvironment = {};
      const unavailableResponse = yield* Effect.promise(() =>
        actionHandler.handler(
          new Request(actionInvokeUrl, {
            headers: { authorization: `Bearer ${currentAssertion.token}` },
            method: 'POST',
          }),
        ),
      );
      expect(unavailableResponse.status).toBe(503);
      expect(
        (yield* Schema.decodeUnknownEffect(RetryableProblemSchema)(
          yield* Effect.promise(() => unavailableResponse.json()),
        )).retryable,
      ).toBe(true);
      expect(actionReached).toBe(false);
      endpointEnvironment = environment;
      const successResponse = yield* Effect.promise(() =>
        actionHandler.handler(
          new Request(actionInvokeUrl, {
            headers: { authorization: `Bearer ${currentAssertion.token}` },
            method: 'POST',
          }),
        ),
      );
      expect(successResponse.status).toBe(200);
      expect(yield* Effect.promise(() => successResponse.json())).toEqual(principal);
      expect(actionReached).toBe(true);

      const generatedBindingApi = HttpApi.make('generatedActionRunnerFixture').add(
        HttpApiGroup.make('action').add(
          HttpApiEndpoint.post('invoke', '/actions/generated-runner', {
            error: [ActionAuthenticationProblemSchema, ActionVerificationUnavailableProblemSchema],
            success: GeneratedBindingResultSchema,
          }),
        ),
      );
      const runGeneratedActionHttp = generatedActionHttpRunnerModule.bindActionHttpRunner({
        authentication: actionAuthenticationProblem,
        unavailable: actionVerificationUnavailableProblem,
      });
      const harness = yield* ownerHarnessModule.makeHarness(compositionService);
      const generatedBindingGroupLive = HttpApiBuilder.group(generatedBindingApi, 'action', (handlers) =>
        handlers.handle('invoke', ({ request }) =>
          ownerHarnessModule.runWithOwnedAction(runGeneratedActionHttp, {
            endpointHeaders: {
              idempotencyKey: request.headers['idempotency-key'],
              traceId: 'generated-trace',
            },
            internalProblem: actionVerificationUnavailableProblem,
            invalidCorrelationProblem: actionAuthenticationProblem,
            mapError: actionVerificationUnavailableProblem,
            payload: {},
            requestHeaders: {
              authorization: Redacted.make(request.headers['authorization']),
              'x-correlation-id': request.headers['x-correlation-id'],
            },
          }),
        ),
      ).pipe(
        Layer.provide(Layer.orDie(generatedModule.ActionPrincipalVerifierLive)),
        Layer.provide(Layer.succeed(GatewayAssertionRedemptionService, testRedemption)),
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(environment))),
        Layer.provide(Layer.succeed(ActiveApplicationCompositionSource, { load: Effect.succeed(encodedComposition) })),
        Layer.provide(harness.layer),
      );
      const generatedBindingRuntime = defineEffectBff({
        api: generatedBindingApi,
        layer: HttpApiBuilder.layer(generatedBindingApi).pipe(
          Layer.provide(generatedBindingGroupLive),
          Layer.provideMerge(harness.layer),
        ),
      });
      const generatedBindingHandler = generatedBindingRuntime.createHandler();
      yield* Effect.addFinalizer(() => Effect.promise(() => generatedBindingHandler.dispose()));
      const generatedBindingResponse = yield* Effect.promise(() =>
        generatedBindingHandler.handler(
          new Request('https://inventory.example.test/actions/generated-runner', {
            headers: {
              authorization: `Bearer ${currentAssertion.token}`,
              'idempotency-key': 'generated-owner-binding-fixture',
              'x-correlation-id': 'generated-runner-correlation',
            },
            method: 'POST',
          }),
        ),
      );
      const generatedBindingRawBody: unknown = yield* Effect.promise(() => generatedBindingResponse.json());
      expect(
        generatedBindingResponse.status,
        JSON.stringify({
          body: generatedBindingRawBody,
          snapshot: harness.snapshot(),
        }),
      ).toBe(200);
      const generatedBindingBody =
        yield* Schema.decodeUnknownEffect(GeneratedBindingResultSchema)(generatedBindingRawBody);
      expect(generatedBindingBody).toEqual({ accepted: true });
      expect(harness.snapshot().invocations).toHaveLength(1);
      expect(harness.snapshot().transactionCount).toBe(1);
    }),
  );
});

const renderLocalizedPage = Effect.fn(function* scenario82() {
  yield* withFixture(
    Effect.fn(function* scenario83(fixture) {
      yield* run(fixture, scaffoldCommand.microverticalPage, [
        scaffoldFlag.vertical,
        inventorySlug,
        '--page',
        'customers',
      ]);
      yield* Effect.promise(() =>
        mkdir(path.join(fixture.root, 'node_modules', '@modern-js'), {
          recursive: true,
        }),
      );
      yield* Effect.all(
        ['react', 'react-dom'].map(
          Effect.fn(function* scenario84(packageName) {
            return yield* Effect.promise(() =>
              symlink(
                path.join(appRoot, 'apps', shellAppId, 'node_modules', packageName),
                path.join(fixture.root, 'node_modules', packageName),
                'dir',
              ),
            );
          }),
        ),
        { concurrency: 'unbounded' },
      );
      yield* write(
        fixture.root,
        'node_modules/@modern-js/plugin-i18n/package.json',
        json({
          exports: { './runtime': './runtime.tsx', './runtime/consumer': './runtime.tsx' },
          name: '@modern-js/plugin-i18n',
          type: 'module',
        }),
      );
      yield* write(
        fixture.root,
        'node_modules/@modern-js/plugin-i18n/runtime.tsx',
        `import { createContext, useContext } from 'react';
import type { ReactNode } from 'react';

interface BoundaryValue {
  readonly defaultNamespace: string;
  readonly resources: Readonly<Record<string, Readonly<Record<string, Readonly<Record<string, string>>>>>>;
}

const BoundaryContext = createContext<BoundaryValue>({ defaultNamespace: '', resources: {} });

export const FederatedI18nBoundary = ({
  children,
  defaultNamespace,
  resources,
}: BoundaryValue & { readonly children: ReactNode }) => (
  <BoundaryContext.Provider value={{ defaultNamespace, resources }}>
    {children}
  </BoundaryContext.Provider>
);

export const useModernI18n = () => {
  const boundary = useContext(BoundaryContext);
  return {
    t: (key: string) =>
      boundary.resources[process.env['PAGE_LANGUAGE'] ?? 'en']?.[boundary.defaultNamespace]?.[key] ??
      key,
  };
};
`,
      );
      const runnerPath = path.join(fixture.root, 'render-generated-page.tsx');
      yield* Effect.promise(() =>
        writeFile(
          runnerPath,
          `import { renderToStaticMarkup } from 'react-dom/server';
import Page from './verticals/inventory-stock/src/routes/[lang]/inventory-stock/customers/page.tsx';

process.stdout.write(renderToStaticMarkup(<Page />));
`,
          'utf-8',
        ),
      );
      const bundlePath = path.join(fixture.root, 'render-generated-page.cjs');
      const bundle = spawnSync(
        esbuildPath,
        [runnerPath, '--bundle', '--format=cjs', '--jsx=automatic', '--platform=node', `--outfile=${bundlePath}`],
        { cwd: fixture.root, encoding: 'utf-8' },
      );
      expect(bundle.error).toBeUndefined();
      expect(bundle.status, bundle.stderr).toBe(0);
      // A generated page ships no CSS of its own: the kit stylesheet the Shell loads styles it.
      expect(existsSync(path.join(fixture.root, 'render-generated-page.css'))).toBe(false);
      const renderLanguage = (language: 'cs' | 'en') =>
        spawnSync(process.execPath, [bundlePath], {
          cwd: fixture.root,
          encoding: 'utf-8',
          env: { PAGE_LANGUAGE: language },
        });
      const english = renderLanguage('en');
      const czech = renderLanguage('cs');
      expect(english.status, english.stderr).toBe(0);
      expect(czech.status, czech.stderr).toBe(0);
      expect(english.stdout).toMatch(/>New Page<\/h1>/u);
      expect(czech.stdout).toMatch(/>Nová stránka<\/h1>/u);
    }),
  );
});

const extendFormattedOwner = Effect.fn(function* scenario85() {
  yield* withFixture(
    Effect.fn(function* scenario86(fixture) {
      const shellBefore = yield* snapshotTree(path.join(fixture.root, 'apps', shellAppId));
      const formattedOwnerPaths = [inventoryManifestFile, inventoryRegistrationFile] as const;
      const formatOwners = Effect.fn(function* scenario87() {
        for (const relativePath of formattedOwnerPaths) {
          const filePath = path.join(fixture.root, relativePath);
          const formatted = spawnSync(oxfmtPath, [`--stdin-filepath=${relativePath}`], {
            cwd: appRoot,
            encoding: 'utf-8',
            input: yield* Effect.promise(() => readFile(filePath, 'utf-8')),
          });
          expect(formatted.status, formatted.stderr).toBe(0);
          yield* Effect.promise(() => writeFile(filePath, formatted.stdout, 'utf-8'));
        }
      });

      yield* run(fixture, scaffoldCommand.microverticalPage, [
        scaffoldFlag.vertical,
        inventorySlug,
        '--page',
        fixtureName.purchaseOrdersPage,
      ]);
      yield* formatOwners();

      yield* run(fixture, scaffoldCommand.microverticalPage, [
        scaffoldFlag.vertical,
        inventorySlug,
        '--page',
        'customers',
      ]);
      yield* formatOwners();

      yield* run(fixture, scaffoldCommand.microverticalPage, [
        scaffoldFlag.vertical,
        inventorySlug,
        '--page',
        'customer-notes',
      ]);

      const manifest = yield* readFixtureFile(fixture.root, inventoryManifestFile);
      const registration = yield* readFixtureFile(fixture.root, inventoryRegistrationFile);
      yield* Effect.all(
        ['customer-notes', 'customers', fixtureName.purchaseOrdersPage].map(
          Effect.fn(function* scenario89(page) {
            expect(manifest).toMatch(new RegExp(`inventory\\.stock\\.page\\.${page}`, 'u'));
            expect(registration).toMatch(new RegExp(`'page-${page}'`, 'u'));
            yield* Effect.promise(() =>
              stat(
                path.join(fixture.root, `verticals/inventory-stock/src/routes/[lang]/inventory-stock/${page}/page.tsx`),
              ),
            );
          }),
        ),
        { concurrency: 'unbounded' },
      );
      expect(yield* snapshotTree(path.join(fixture.root, 'apps', shellAppId))).toEqual(shellBefore);
    }),
  );
});

const rejectObsoleteOutput = Effect.fn(function* mergedScenario78() {
  yield* withFixture(
    Effect.fn(function* mergedScenario77(fixture) {
      const generatorArguments = [scaffoldFlag.vertical, inventorySlug, '--page', 'orders', '--url', '/orders'];
      yield* run(fixture, scaffoldCommand.microverticalPage, generatorArguments);
      yield* write(
        fixture.root,
        inventoryOrdersRouteFile,
        `import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { UltramodernRouteHead } from '../../ultramodern-route-head';

export const OrdersPage = () => {
  const { t } = useModernI18n();
  const headingId = 'orders-heading';

  return (
    <>
      <UltramodernRouteHead />
      <main className="inventory:min-h-screen inventory:bg-(--color-page-bg) inventory:px-4 inventory:py-8 inventory:text-(--color-page-fg) inventory:sm:px-8 inventory:lg:px-12">
        <div className="inventory:mx-auto inventory:flex inventory:max-w-5xl inventory:flex-col inventory:gap-8">
          <header className="inventory:space-y-3">
            <h1
              className="inventory:text-3xl inventory:font-bold inventory:sm:text-4xl"
              id={headingId}
            >
              {t('inventory.pages.orders.title')}
            </h1>
            <p className="inventory:max-w-2xl inventory:text-base inventory:sm:text-lg">
              {t('inventory.pages.orders.description')}
            </p>
          </header>
          <section
            aria-labelledby={headingId}
            className="inventory:bg-(--color-surface) inventory:p-6 inventory:sm:p-8"
          >
            <p>{t('inventory.pages.orders.empty')}</p>
          </section>
        </div>
      </main>
    </>
  );
};

export default OrdersPage;
`,
      );
      yield* Effect.all(
        ['cs', 'en'].map(
          Effect.fn(function* mergedScenario76(locale) {
            const localePath = path.join(fixture.root, `verticals/inventory-stock/locales/${locale}/inventory.json`);
            const catalog = yield* decodeInventoryLocale(yield* Effect.promise(() => readFile(localePath, 'utf-8')));
            const ordersPage =
              locale === 'cs'
                ? {
                    description: 'Tato stránka je připravena k implementaci.',
                    empty: 'Zatím zde není žádný obsah.',
                    title: 'Nová stránka',
                  }
                : {
                    description: pagePlaceholder,
                    empty: 'No content has been added yet.',
                    title: 'New Page',
                  };
            const nextCatalog = yield* Schema.decodeUnknownEffect(Schema.Json)({
              ...catalog,
              inventory: {
                ...catalog.inventory,
                pages: { ...catalog.inventory.pages, orders: ordersPage },
              },
            });
            yield* Effect.promise(() => writeFile(localePath, json(nextCatalog), 'utf-8'));
          }),
        ),
        { concurrency: 'unbounded' },
      );

      yield* assertScaffoldRefused(
        fixture,
        scaffoldCommand.microverticalPage,
        generatorArguments,
        /page route already exists or collides/u,
      );
    }),
  );
});

it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
  suite.effect('rejects malformed command contracts and leaves the fixture unchanged', rejectMalformedCommands);

  suite.effect(
    'generates one immutable Action identity boundary and exact direct dependencies',
    Effect.fn(function* mergedScenario50() {
      yield* withFixture(
        Effect.fn(function* mergedScenario49(fixture) {
          const shellBefore = yield* readFixtureFile(fixture.root, shellSentinelFile);
          const topologyBefore = yield* readFixtureFile(fixture.root, topologyFile);
          const result = yield* run(fixture, scaffoldCommand.microverticalActionBoundary, [
            scaffoldFlag.vertical,
            inventorySlug,
          ]);
          expect(result.kind).toBe('generated');
          const server = yield* readFixtureFile(fixture.root, inventoryActionPrincipalFile);
          const actionHttpRunner = yield* readFixtureFile(fixture.root, inventoryActionHttpRunnerFile);
          const client = yield* readFixtureFile(fixture.root, inventoryActionGatewayFile);
          const redemption = yield* readFixtureFile(
            fixture.root,
            'verticals/inventory-stock/api/auth/gateway-assertion-redemption.ts',
          );
          for (const source of [server, client]) {
            expect(source).toMatch(/@ontos-action-boundary-owner inventory-stock/u);
            expect(source).toMatch(/@ontos-action-boundary-audience inventory-stock/u);
            expect(source).toMatch(/ACTION_GATEWAY_AUDIENCE = 'inventory-stock'/u);
          }
          expect(server).toMatch(/@app\/gateway-principal-verifier\/server/u);
          expect(server).toMatch(/bindGatewayPrincipalVerifier\(ACTION_GATEWAY_AUDIENCE, ultramodernApiMarker\)/u);
          expect(server).toMatch(/from '\.\.\/\.\.\/shared\/ultramodern-build\.ts'/u);
          expect(server).toMatch(/ActiveApplicationCompositionConfigLive/u);
          expect(server).not.toMatch(/createLocalJWKSet|decodeProtectedHeader|jwtVerify|PublicVerificationKeySchema/u);
          expect(client).toMatch(/makeOperationGateway as makeSharedOperationGateway/u);
          expect(client).toMatch(/makeSharedOperationGateway\(ACTION_GATEWAY_AUDIENCE, acquire\)/u);
          expect(client).toMatch(/export const operationGateway = makeOperationGateway\(\)/u);
          expect(client).not.toMatch(/ActionGatewayIssuer|ActionGatewayAttempt|makeActionGateway|\bactionGateway\b/u);
          expect(client).not.toMatch(/Effect\.flatMap|Bearer \$\{|acquire\(\{ audience/u);
          expect(client).not.toMatch(
            /api\/auth\/action-principal|gateway-assertion-redemption|GatewayContextProtectedHeader|verticals\//u,
          );
          expect(client).not.toMatch(/localStorage|sessionStorage/u);
          expect(server).toMatch(/verifyAndRedeem/u);
          expect(actionHttpRunner).toMatch(/bindGovernedActionHttp/u);
          expect(actionHttpRunner).toMatch(/bindActionHttpRunner/u);
          expect(actionHttpRunner).toMatch(/authenticateOperationPrincipal/u);
          expect(actionHttpRunner).not.toMatch(/ActionRuntime|ActionCoreError|HttpApiEndpoint/u);
          expect(redemption).toMatch(/GatewayAssertionRedemptionUnavailableError/u);
          const packageJson = yield* decodeFixturePackage(yield* readFixtureFile(fixture.root, inventoryPackageFile));
          expect(packageJson.dependencies).toEqual({
            '@app/core-runtime': workspaceVersion,
            '@app/gateway-principal-verifier': workspaceVersion,
            '@app/shared-contracts': workspaceVersion,
            '@effect/platform-node': effectReleaseVersion,
            effect: effectReleaseVersion,
            zeta: '1.0.0',
          });
          expect(packageJson.scripts['existing']).toBe(preservedFixtureValue);
          expect(yield* readFixtureFile(fixture.root, shellSentinelFile)).toBe(shellBefore);
          expect(yield* readFixtureFile(fixture.root, topologyFile)).toBe(topologyBefore);
        }),
      );
    }),
  );

  suite.effect(
    'Action identity boundary preflight refuses unsafe writes',
    Effect.fn(function* scenario30() {
      yield* withFixture(
        Effect.fn(function* scenario31(fixture) {
          yield* run(fixture, scaffoldCommand.microverticalActionBoundary, [scaffoldFlag.vertical, inventorySlug]);
          const afterFirstRun = yield* snapshotTree(fixture.root);
          yield* run(fixture, scaffoldCommand.microverticalActionBoundary, [scaffoldFlag.vertical, inventorySlug]);
          expect(yield* snapshotTree(fixture.root)).toEqual(afterFirstRun);
        }),
      );
      yield* withFixture(
        Effect.fn(function* scenario32(fixture) {
          yield* write(
            fixture.root,
            inventoryActionPrincipalFile,
            `// Owner-authored identity adapter
export const ownerCode = true;
`,
          );
          yield* assertScaffoldRefused(
            fixture,
            scaffoldCommand.microverticalActionBoundary,
            [scaffoldFlag.vertical, inventorySlug],
            /refusing to overwrite existing business file/u,
          );
        }),
      );
    }),
  );

  suite.effect('governed generators reject legacy principal boundaries before writing files', rejectLegacyPrincipals);

  suite.effect(
    'action boundary reruns reject a boundary without the staff namespace registration',
    Effect.fn(function* rejectBoundaryWithoutStaffNamespace() {
      yield* withFixture(
        Effect.fn(function* rejectBoundaryWithoutStaffNamespaceFixture(fixture) {
          yield* run(fixture, scaffoldCommand.microverticalActionBoundary, [scaffoldFlag.vertical, inventorySlug]);
          const generated = yield* readFixtureFile(fixture.root, inventoryActionPrincipalFile);
          const stale = generated
            .replace(/^import \{ staffAuthenticationNamespaceRegistryLayer \}.*\n/mu, '')
            .replaceAll(/(?<!\s)\s*\| ReturnType<typeof staffAuthenticationNamespaceRegistryLayer>/gu, '')
            .replace(/staffAuthenticationNamespaceRegistryLayer\(\[ACTION_GATEWAY_AUDIENCE\]\)/u, 'Layer.empty');
          expect(stale).not.toMatch(/AuthenticationNamespaceRegistry/u);
          yield* write(fixture.root, inventoryActionPrincipalFile, stale);
          const before = yield* snapshotTree(fixture.root);
          yield* expectFailure(
            run(fixture, scaffoldCommand.microverticalActionBoundary, [scaffoldFlag.vertical, inventorySlug]),
            (error) =>
              expect(String(error)).toMatch(
                /incompatible generated Action boundary:.*Register the staff authentication namespace for this audience/u,
              ),
          );
          expect(yield* snapshotTree(fixture.root)).toEqual(before);
        }),
      );
    }),
  );

  suite.effect(
    'governed generation preserves compatible owner principal adaptations',
    Effect.fn(function* preserveOwnerPrincipalAdaptations() {
      yield* withFixture(
        Effect.fn(function* preserveOwnerPrincipalFixture(fixture) {
          yield* run(fixture, scaffoldCommand.microverticalActionBoundary, [scaffoldFlag.vertical, inventorySlug]);
          const adapted = `${yield* readFixtureFile(fixture.root, inventoryActionPrincipalFile)}\n// Owner-specific diagnostics remain private to this adapter.\n`;
          yield* write(fixture.root, inventoryActionPrincipalFile, adapted);
          yield* run(fixture, scaffoldCommand.microverticalActionBoundary, [scaffoldFlag.vertical, inventorySlug]);
          yield* run(fixture, scaffoldCommand.moduleApi, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--name',
            fixtureName.resourceDetail,
          ]);
          expect(yield* readFixtureFile(fixture.root, inventoryActionPrincipalFile)).toBe(adapted);
        }),
      );
    }),
  );

  suite.effect(
    'generated verifier executes real Shell assertions and overlapping Ed25519 rotation',
    verifyShellRotation,
  );

  suite.effect(
    'generates one self-contained typed fail-closed Action and preserves package metadata',
    Effect.fn(function* scenario38() {
      yield* withFixture(
        Effect.fn(function* scenario39(fixture) {
          yield* run(fixture, 'action', [scaffoldFlag.vertical, inventorySlug, '--action', 'create-order2']);
          const action = yield* readFixtureFile(
            fixture.root,
            'verticals/inventory-stock/src/actions/create-order2.action.ts',
          );
          expect(action).toBe(`// @generated by OntOS Codesmith Action v1
// @ontos-action-owner inventory.stock
// @ontos-action-slug create-order2
import { Effect, Schema } from 'effect';
import { defineAction, defineTenantModuleEntrypoint } from '@app/core-runtime';

const CreateOrder2PayloadSchema = Schema.Struct({});

const CreateOrder2ResultSchema = Schema.Struct({});

class CreateOrder2NotImplemented extends Schema.TaggedError<CreateOrder2NotImplemented>()(
  'CreateOrder2NotImplemented',
  {
    code: Schema.Literal('action_not_implemented'),
    reason: Schema.String,
  },
) {}

const handleCreateOrder2 = () =>
  Effect.fail(
    new CreateOrder2NotImplemented({
      code: 'action_not_implemented',
      reason: 'The Create Order2 Action is not implemented',
    }),
  );

export const createOrder2Action = defineAction(
  {
    accessDeclaration: {
      key: 'inventory.stock.order2.create',
      kind: 'action',
      modes: ['run', 'propose', 'approve'],
      placement: { group: 'order2', level: 'extended' },
      risk: 'sensitive',
      selectors: [],
    },
    accessEvidencePolicy: {
      captureMode: 'metadata_only',
      policyKey: 'inventory.stock.create-order2.access.v1',
    },
    actionKey: 'inventory.stock.create-order2',
    auditProfile: 'standard',
    domainErrorSchema: CreateOrder2NotImplemented,
    domainEvents: {},
    entrypoint: defineTenantModuleEntrypoint({
      access: 'write',
      authorization: { kind: 'protected' },
      entrypointKey: 'inventory.stock.create-order2',
      moduleKey: 'inventory.stock',
      role: 'action',
    }),
    idempotency: 'required',
    legalEntityScope: 'optional',
    owningModuleKey: 'inventory.stock',
    payloadSchema: CreateOrder2PayloadSchema,
    policies: [],
    resultSchema: CreateOrder2ResultSchema,
    schemaVersion: '1',
  },
  handleCreateOrder2,
);

// <generated-outbox-message-exports>
// </generated-outbox-message-exports>
`);
          const packageJson = yield* decodeFixturePackage(yield* readFixtureFile(fixture.root, inventoryPackageFile));
          expect(packageJson.dependencies).toEqual({
            '@app/core-runtime': workspaceVersion,
            '@effect/platform-node': effectReleaseVersion,
            zeta: '1.0.0',
          });
          expect(packageJson.scripts['existing']).toBe(preservedFixtureValue);
          yield* assertScaffoldRefused(
            fixture,
            'action',
            [scaffoldFlag.vertical, inventorySlug, '--action', 'create-order2'],
            /refusing to overwrite/u,
          );
        }),
      );
    }),
  );

  suite.effect(
    'generates an owner-local Action service without overwriting business logic',
    Effect.fn(function* scenario40() {
      yield* withFixture(
        Effect.fn(function* scenario41(fixture) {
          yield* run(fixture, scaffoldCommand.actionService, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--service',
            'inventory-persistence',
          ]);
          const service = yield* readFixtureFile(
            fixture.root,
            'verticals/inventory-stock/src/services/inventory-persistence.service.ts',
          );
          expect(service).toBe(`// @generated by OntOS Codesmith Action Service v1
import { Effect } from 'effect';

export const inventoryPersistenceService = () => Effect.succeed({});
`);
          yield* assertScaffoldRefused(
            fixture,
            scaffoldCommand.actionService,
            [scaffoldFlag.vertical, inventorySlug, '--service', 'inventory-persistence'],
            /refusing to overwrite/u,
          );
        }),
      );
    }),
  );

  suite.effect(
    'generates exactly one private owner-local external HTTP adapter',
    Effect.fn(function* scenario42() {
      yield* withFixture(
        Effect.fn(function* scenario43(fixture) {
          const before = yield* snapshotTree(fixture.root);
          const result = yield* run(fixture, scaffoldCommand.externalHttpAdapter, [
            scaffoldFlag.vertical,
            'contacts',
            scaffoldFlag.provider,
            'ares',
            scaffoldFlag.operation,
            'subject',
          ]);
          const adapterPath = path.join(
            fixture.root,
            'verticals/contacts/src/integrations/ares/ares-subject.service.ts',
          );
          expect(result).toEqual({
            kind: 'generated',
            result: { adapterPath },
          });
          const after = yield* snapshotTree(fixture.root);
          const changedPaths = new Set([
            ...Object.keys(before).filter((file) => before[file] !== after[file]),
            ...Object.keys(after).filter((file) => before[file] !== after[file]),
          ]);
          expect([...changedPaths]).toEqual(['verticals/contacts/src/integrations/ares/ares-subject.service.ts']);
          expect(after['verticals/contacts/src/integrations/ares/ares-subject.service.ts'])
            .toBe(`// @generated by OntOS Codesmith External HTTP Adapter v1
import { Context, Effect, Layer, Schema } from 'effect';
import { HttpClient } from 'effect/http';

export class AresSubjectNotImplemented extends Schema.TaggedError<AresSubjectNotImplemented>()(
  'AresSubjectNotImplemented',
  {
    code: Schema.Literal('external_http_adapter_not_implemented'),
    reason: Schema.String,
  },
) {}

export interface AresSubjectServiceContract {
  readonly subject: () => Effect.Effect<never, AresSubjectNotImplemented>;
}

export class AresSubjectService extends Context.Service<AresSubjectService, AresSubjectServiceContract>()(
  '@app/contacts/integrations/ares/ares-subject/AresSubjectService',
) {}

const makeAresSubjectService = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;
  return {
    subject: () => {
      void httpClient;
      return Effect.fail(
        new AresSubjectNotImplemented({
          code: 'external_http_adapter_not_implemented',
          reason: 'The Ares Subject external HTTP adapter is not implemented',
        }),
      );
    },
  } satisfies AresSubjectServiceContract;
});

export const AresSubjectServiceLive = Layer.effect(AresSubjectService, makeAresSubjectService);
`);
          const source = after['verticals/contacts/src/integrations/ares/ares-subject.service.ts'] ?? '';
          expect(source).toMatch(/HttpClient\.HttpClient/u);
          expect(source).toMatch(/Layer\.effect/u);
          expect(source).not.toMatch(
            /fetch\(|httpClient\.(?:execute|get|head|post|patch|put|del|options)\(|https?:\/\//u,
          );

          yield* assertScaffoldRefused(
            fixture,
            scaffoldCommand.externalHttpAdapter,
            [scaffoldFlag.vertical, 'contacts', scaffoldFlag.provider, 'ares', scaffoldFlag.operation, 'subject'],
            /refusing to overwrite/u,
          );
        }),
      );
    }),
  );

  suite.effect(
    'rejects unsafe external HTTP adapter command input without writing',
    Effect.fn(function* scenario44() {
      yield* withFixture(
        Effect.fn(function* scenario45(fixture) {
          const before = yield* snapshotTree(fixture.root);
          const invalidCalls: readonly [readonly string[], RegExp][] = [
            [
              [scaffoldFlag.vertical, 'contacts', scaffoldFlag.operation, 'subject'],
              /missing required flag --provider/u,
            ],
            [[scaffoldFlag.vertical, 'contacts', scaffoldFlag.provider, 'ares'], /missing required flag --operation/u],
            [[scaffoldFlag.provider, 'ares', scaffoldFlag.operation, 'subject'], /missing required flag --vertical/u],
            [
              [
                scaffoldFlag.vertical,
                'contacts',
                scaffoldFlag.provider,
                'ares',
                scaffoldFlag.operation,
                'subject',
                '--unknown',
                'x',
              ],
              /unknown flag --unknown/u,
            ],
            [
              [
                scaffoldFlag.vertical,
                'contacts',
                scaffoldFlag.provider,
                'ares',
                scaffoldFlag.provider,
                'other',
                scaffoldFlag.operation,
                'subject',
              ],
              /only once/u,
            ],
            [
              [scaffoldFlag.vertical, 'contacts', scaffoldFlag.provider, 'Ares', scaffoldFlag.operation, 'subject'],
              /provider must be canonical lower-kebab-case/u,
            ],
            [
              [scaffoldFlag.vertical, 'contacts', scaffoldFlag.provider, 'ares', scaffoldFlag.operation, 'Subject'],
              /operation must be canonical lower-kebab-case/u,
            ],
            [
              [scaffoldFlag.vertical, 'contacts', scaffoldFlag.provider, 'src', scaffoldFlag.operation, 'subject'],
              /provider must be canonical lower-kebab-case/u,
            ],
            [
              [
                scaffoldFlag.vertical,
                'contacts',
                scaffoldFlag.provider,
                'ares',
                scaffoldFlag.operation,
                'node_modules',
              ],
              /operation must be canonical lower-kebab-case/u,
            ],
            [
              [scaffoldFlag.vertical, 'contacts', scaffoldFlag.provider, '../ares', scaffoldFlag.operation, 'subject'],
              /provider must be canonical lower-kebab-case/u,
            ],
            [
              [scaffoldFlag.vertical, 'contacts', scaffoldFlag.provider, 'ares', scaffoldFlag.operation, '../subject'],
              /operation must be canonical lower-kebab-case/u,
            ],
            [
              [scaffoldFlag.vertical, 'missing', scaffoldFlag.provider, 'ares', scaffoldFlag.operation, 'subject'],
              /package metadata is missing/u,
            ],
          ];
          for (const [generatorArguments, expected] of invalidCalls) {
            yield* expectFailure(run(fixture, scaffoldCommand.externalHttpAdapter, generatorArguments), (error) =>
              expect(String(error)).toMatch(expected),
            );
            expect(yield* snapshotTree(fixture.root)).toEqual(before);
          }
        }),
      );
    }),
  );

  suite.effect(
    'external HTTP adapter planner rejects malformed OntOS ownership atomically',
    Effect.fn(function* scenario47() {
      yield* withFixture(
        Effect.fn(function* scenario48(fixture) {
          const manifestPath = path.join(fixture.root, 'verticals/contacts/vertical.manifest.ts');
          const manifest = yield* Effect.promise(() => readFile(manifestPath, 'utf-8'));
          yield* Effect.promise(() =>
            writeFile(
              manifestPath,
              manifest.replace('// @generated by OntOS Codesmith Module Contract v1', '// developer-owned manifest'),
              'utf-8',
            ),
          );
          yield* assertScaffoldRefused(
            fixture,
            scaffoldCommand.externalHttpAdapter,
            [scaffoldFlag.vertical, 'contacts', scaffoldFlag.provider, 'ares', scaffoldFlag.operation, 'subject'],
            /is not a generated module owner/u,
          );
        }),
      );

      yield* withFixture(
        Effect.fn(function* scenario49(fixture) {
          yield* write(
            fixture.root,
            'verticals/contacts/src/integrations',
            'planner fixture blocks the required directory\n',
          );
          yield* assertScaffoldRefused(
            fixture,
            scaffoldCommand.externalHttpAdapter,
            [scaffoldFlag.vertical, 'contacts', scaffoldFlag.provider, 'ares', scaffoldFlag.operation, 'subject'],
            /ENOTDIR|not a directory/u,
          );
        }),
      );
    }),
  );

  suite.effect(
    'Action generation rejects unrelated imports in its governed owner slots',
    Effect.fn(function* scenario50() {
      yield* withFixture(
        Effect.fn(function* scenario51(fixture) {
          const manifestPath = path.join(fixture.root, inventoryManifestFile);
          const manifest = yield* Effect.promise(() => readFile(manifestPath, 'utf-8'));
          yield* Effect.promise(() =>
            writeFile(
              manifestPath,
              manifest.replace(
                '// <generated-module-manifest-imports>',
                `// <generated-module-manifest-imports>
import { fakeRead } from '../foreign/src/api/fake.read.ts';`,
              ),
              'utf-8',
            ),
          );
          yield* assertScaffoldRefused(
            fixture,
            'action',
            [scaffoldFlag.vertical, inventorySlug, '--action', 'create-order3'],
            /generated owner slot contains unsupported developer content/u,
          );
        }),
      );
    }),
  );

  suite.effect(
    'generates Core-owned Actions only through the Core owner slot with atomic preflight',
    Effect.fn(function* scenario52() {
      yield* withFixture(
        Effect.fn(function* scenario53(fixture) {
          yield* run(fixture, 'action', [
            '--scope',
            'core',
            '--module',
            fixtureName.actionModule,
            '--action',
            'z-last-change',
          ]);
          yield* run(fixture, 'action', [
            '--scope',
            'core',
            '--module',
            fixtureName.actionModule,
            '--action',
            'account-change',
          ]);

          const action = yield* readFixtureFile(
            fixture.root,
            'packages/core-runtime/src/modules/actions/account-change.action.ts',
          );
          expect(action).toMatch(/@ontos-action-owner core\.modules/u);
          expect(action).toMatch(/actionKey: 'core\.modules\.account-change'/u);
          expect(action).toMatch(/entrypoint: defineSystemModuleEntrypoint\(\{/u);
          expect(action).toMatch(/access: 'write'/u);
          expect(action).toMatch(/role: 'action'/u);
          expect(action).toMatch(/from '\.\.\/\.\.\/actions\/definition\.ts'/u);
          expect(action).not.toMatch(/verticals|fetch\(/u);

          const coreIndex = yield* readFixtureFile(fixture.root, coreRuntimeIndexFile);
          const accountExport = "export { accountChangeAction } from './modules/actions/account-change.action.ts';";
          const zExport = "export { zLastChangeAction } from './modules/actions/z-last-change.action.ts';";
          expect(coreIndex.includes(accountExport)).toBe(true);
          expect(coreIndex.includes(zExport)).toBe(true);
          expect(coreIndex.indexOf(accountExport) < coreIndex.indexOf(zExport)).toBe(true);
          expect(coreIndex).toMatch(/export const existingCoreSurface = true/u);

          const coreCatalog = yield* readFixtureFile(fixture.root, coreActionCatalogFile);
          const accountImport = "import { accountChangeAction } from './account-change.action.ts';";
          const zImport = "import { zLastChangeAction } from './z-last-change.action.ts';";
          expect(coreCatalog.includes(accountImport)).toBe(true);
          expect(coreCatalog.includes(zImport)).toBe(true);
          expect(coreCatalog.includes('accountChangeAction.descriptor,')).toBe(true);
          expect(coreCatalog.includes('zLastChangeAction.descriptor,')).toBe(true);
          expect(coreCatalog.indexOf(accountImport) < coreCatalog.indexOf(zImport)).toBe(true);
          expect(
            coreCatalog.indexOf('accountChangeAction.descriptor,') <
              coreCatalog.indexOf('zLastChangeAction.descriptor,'),
          ).toBe(true);
          expect(coreCatalog).toMatch(/export const existingCatalogSurface = true/u);

          yield* assertScaffoldRefused(
            fixture,
            'action',
            ['--scope', 'core', '--module', fixtureName.actionModule, '--action', 'account-change'],
            /refusing to overwrite/u,
          );
        }),
      );

      yield* withFixture(
        Effect.fn(function* scenario54(fixture) {
          const indexPath = path.join(fixture.root, coreRuntimeIndexFile);
          yield* Effect.promise(() =>
            writeFile(
              indexPath,
              `export const existingCoreSurface = true;\n\n// <generated-global-policy-exports>\n// </generated-global-policy-exports>\n`,
              'utf-8',
            ),
          );
          yield* assertScaffoldRefused(
            fixture,
            'action',
            ['--scope', 'core', '--module', fixtureName.actionModule, '--action', fixtureName.action],
            /generated owner file does not contain one valid/u,
          );
        }),
      );

      yield* withFixture(
        Effect.fn(function* scenario55(fixture) {
          const indexPath = path.join(fixture.root, coreRuntimeIndexFile);
          const index = yield* Effect.promise(() => readFile(indexPath, 'utf-8'));
          yield* Effect.promise(() =>
            writeFile(
              indexPath,
              index.replace(
                '// <generated-core-action-exports>\n',
                '// <generated-core-action-exports>\nexport const developerOwned = true;\n',
              ),
              'utf-8',
            ),
          );
          yield* assertScaffoldRefused(
            fixture,
            'action',
            ['--scope', 'core', '--module', fixtureName.actionModule, '--action', fixtureName.action],
            /unsupported developer content/u,
          );
        }),
      );

      yield* withFixture(
        Effect.fn(function* scenario56(fixture) {
          const catalogPath = path.join(fixture.root, coreActionCatalogFile);
          const catalog = yield* Effect.promise(() => readFile(catalogPath, 'utf-8'));
          yield* Effect.promise(() =>
            writeFile(
              catalogPath,
              catalog.replace(
                '// <generated-core-action-catalog-values>\n',
                '// <generated-core-action-catalog-values>\n  developerOwned.descriptor,\n',
              ),
              'utf-8',
            ),
          );
          yield* assertScaffoldRefused(
            fixture,
            'action',
            ['--scope', 'core', '--module', fixtureName.actionModule, '--action', fixtureName.action],
            /unsupported developer content/u,
          );
        }),
      );
    }),
  );

  suite.effect(
    'preflights the Action dependency patch before creating a file',
    Effect.fn(function* scenario57() {
      yield* withFixture(
        Effect.fn(function* scenario58(fixture) {
          const packagePath = path.join(fixture.root, inventoryPackageFile);
          const packageJson = yield* decodeFixturePackage(yield* Effect.promise(() => readFile(packagePath, 'utf-8')));
          yield* Effect.promise(() =>
            writeFile(
              packagePath,
              json({
                ...packageJson,
                dependencies: { '@app/core-runtime': '^1.0.0', zeta: '1.0.0' },
              }),
              'utf-8',
            ),
          );
          yield* assertScaffoldRefused(
            fixture,
            'action',
            [scaffoldFlag.vertical, inventorySlug, '--action', fixtureName.action],
            /incompatible/u,
          );
        }),
      );
    }),
  );

  suite.effect(
    'rejects Action generation when a vertical app identity is duplicated',
    Effect.fn(function* scenario59() {
      yield* withFixture(
        Effect.fn(function* scenario60(fixture) {
          const billingPackagePath = path.join(fixture.root, 'verticals/billing/package.json');
          const billingPackage = yield* decodeFixturePackage(
            yield* Effect.promise(() => readFile(billingPackagePath, 'utf-8')),
          );
          yield* Effect.promise(() =>
            writeFile(
              billingPackagePath,
              json({
                ...billingPackage,
                modernjs: {
                  ...billingPackage.modernjs,
                  appId: inventoryVertical.appId,
                },
              }),
              'utf-8',
            ),
          );
          yield* assertScaffoldRefused(
            fixture,
            'action',
            [scaffoldFlag.vertical, inventorySlug, '--action', fixtureName.action],
            /duplicate generated appId inventory-stock/u,
          );
        }),
      );
    }),
  );

  suite.effect(
    'rejects Action generation when the target identity is absent from topology',
    Effect.fn(function* scenario61() {
      yield* withFixture(
        Effect.fn(function* scenario62(fixture) {
          const packagePath = path.join(fixture.root, inventoryPackageFile);
          const packageJson = yield* decodeFixturePackage(yield* Effect.promise(() => readFile(packagePath, 'utf-8')));
          yield* Effect.promise(() =>
            writeFile(
              packagePath,
              json({
                ...packageJson,
                modernjs: { ...packageJson.modernjs, appId: 'inventory-shadow' },
              }),
              'utf-8',
            ),
          );
          yield* assertScaffoldRefused(
            fixture,
            'action',
            [scaffoldFlag.vertical, inventorySlug, '--action', fixtureName.action],
            /must have exactly one matching generated topology entry/u,
          );
        }),
      );
    }),
  );

  suite.effect(
    'preserves owner JSON document style while patching the Core dependency',
    Effect.fn(function* scenario63() {
      yield* withFixture(
        Effect.fn(function* scenario64(fixture) {
          const packagePath = path.join(fixture.root, inventoryPackageFile);
          const packageJson = yield* decodeFixturePackage(yield* Effect.promise(() => readFile(packagePath, 'utf-8')));
          const styledPackage = JSON.stringify(packageJson, null, 4).replaceAll('\n', '\r\n');
          yield* Effect.promise(() => writeFile(packagePath, styledPackage, 'utf-8'));

          yield* run(fixture, 'action', [scaffoldFlag.vertical, inventorySlug, '--action', fixtureName.action]);

          const patched = yield* Effect.promise(() => readFile(packagePath, 'utf-8'));
          expect(patched).toMatch(/\r\n {4}"dependencies": \{\r\n/u);
          expect(patched).toMatch(/\r\n {8}"existing": "preserve-me"/u);
          expect(patched).not.toMatch(/(?<!\r)\n/u);
          expect(patched.endsWith('\r\n')).toBe(false);
        }),
      );
    }),
  );

  suite.effect(
    'generates Action-owned Outbox Messages and sorts only the owned export slot',
    Effect.fn(function* scenario65() {
      yield* withFixture(
        Effect.fn(function* scenario66(fixture) {
          yield* run(fixture, 'action', [scaffoldFlag.vertical, inventorySlug, '--action', fixtureName.action]);
          const actionPath = path.join(fixture.root, inventoryActionFile);
          const generatedAction = yield* Effect.promise(() => readFile(actionPath, 'utf-8'));
          yield* Effect.promise(() =>
            writeFile(actionPath, `${generatedAction}\nexport const developerOwned = true;\n`, 'utf-8'),
          );
          yield* run(fixture, scaffoldCommand.outboxMessage, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--action',
            fixtureName.action,
            '--topic',
            fixtureName.ordersShipped,
          ]);
          yield* run(fixture, scaffoldCommand.outboxMessage, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--action',
            fixtureName.action,
            '--topic',
            fixtureName.ordersCreated,
          ]);
          const beforeRerun = yield* snapshotTree(fixture.root);
          yield* run(fixture, scaffoldCommand.outboxMessage, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--action',
            fixtureName.action,
            '--topic',
            fixtureName.ordersCreated,
          ]);
          expect(yield* snapshotTree(fixture.root)).toEqual(beforeRerun);
          const message = yield* readFixtureFile(
            fixture.root,
            'verticals/inventory-stock/src/actions/create-order-orders-created.outbox-message.ts',
          );
          expect(message).toBe(`// @generated by OntOS Codesmith Outbox Message v2
// @ontos-outbox-action inventory.stock.create-order
// @ontos-outbox-topic orders.created
import type { OutboxMessage } from '@app/core-runtime';
import { outboxProducerModuleKey, outboxTopic } from '@app/inventory-stock/outbox/orders-created';
import type { OutboxPayload } from '@app/inventory-stock/outbox/orders-created';

export {
  OutboxPayloadSchema as CreateOrderOrdersCreatedOutboxPayloadSchema,
  outboxProducerModuleKey as CreateOrderOrdersCreatedOutboxProducerModuleKey,
  outboxTopic as CreateOrderOrdersCreatedOutboxTopic,
} from '@app/inventory-stock/outbox/orders-created';
export type { OutboxPayload as CreateOrderOrdersCreatedOutboxPayload } from '@app/inventory-stock/outbox/orders-created';

export const createCreateOrderOrdersCreatedOutboxMessage = (payload: OutboxPayload): OutboxMessage => ({
  payloadJson: payload,
  producerModuleKey: outboxProducerModuleKey,
  topic: outboxTopic,
});
`);
          expect(yield* readFixtureFile(fixture.root, inventoryOutboxContractFile))
            .toBe(`// @generated by OntOS Codesmith Outbox Message Contract v1
// @ontos-outbox-producer inventory.stock
// @ontos-outbox-topic orders.created
import { Schema } from 'effect';

export const OutboxPayloadSchema = Schema.Struct({
  data: Schema.Json,
});
export type OutboxPayload = Schema.Schema.Type<typeof OutboxPayloadSchema>;

export const outboxTopic = 'orders.created' as const;
export const outboxProducerModuleKey = 'inventory.stock' as const;
`);
          const producerPackage = yield* decodeFixturePackage(
            yield* readFixtureFile(fixture.root, inventoryPackageFile),
          );
          expect(producerPackage.exports['./outbox/orders-created']).toBe(generatedOutboxContractPath);
          const action = yield* Effect.promise(() => readFile(actionPath, 'utf-8'));
          const createdExport =
            "export { CreateOrderOrdersCreatedOutboxPayloadSchema } from './create-order-orders-created.outbox-message.ts';";
          const shippedExport =
            "export { CreateOrderOrdersShippedOutboxPayloadSchema } from './create-order-orders-shipped.outbox-message.ts';";
          expect(action.indexOf(createdExport) < action.indexOf(shippedExport)).toBe(true);
          expect(action).toMatch(/export const developerOwned = true;/u);
          expect(message).not.toMatch(/addDomainEvent|addOutboxMessage|subjectResource|transport|worker/u);

          const canonicalShippedMessage =
            'verticals/inventory-stock/src/actions/create-order-orders-shipped.outbox-message.ts';
          const legacyShippedMessage =
            'verticals/inventory-stock/src/actions/create-order.orders-shipped.outbox-message.ts';
          yield* Effect.promise(() =>
            rename(path.join(fixture.root, canonicalShippedMessage), path.join(fixture.root, legacyShippedMessage)),
          );
          const legacyShippedPath = path.join(fixture.root, legacyShippedMessage);
          const legacyShippedContent = (yield* Effect.promise(() => readFile(legacyShippedPath, 'utf-8'))).replace(
            `// @generated by OntOS Codesmith Outbox Message v2
// @ontos-outbox-action inventory.stock.create-order
// @ontos-outbox-topic orders.shipped
`,
            '',
          );
          yield* Effect.promise(() => writeFile(legacyShippedPath, legacyShippedContent, 'utf-8'));
          const actionWithLegacyMessagePath = (yield* Effect.promise(() => readFile(actionPath, 'utf-8'))).replaceAll(
            './create-order-orders-shipped.outbox-message.ts',
            './create-order.orders-shipped.outbox-message.ts',
          );
          yield* Effect.promise(() => writeFile(actionPath, actionWithLegacyMessagePath, 'utf-8'));
          yield* run(fixture, scaffoldCommand.outboxMessage, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--action',
            fixtureName.action,
            '--topic',
            fixtureName.ordersShipped,
          ]);
          const migratedTree = yield* snapshotTree(fixture.root);
          expect(migratedTree[canonicalShippedMessage]).toBeDefined();
          expect(migratedTree[legacyShippedMessage]).toBeUndefined();

          yield* run(fixture, scaffoldCommand.outboxMessage, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--action',
            fixtureName.action,
            '--topic',
            'events.foo-1-bar',
          ]);
          yield* assertScaffoldRefused(
            fixture,
            scaffoldCommand.outboxMessage,
            [scaffoldFlag.vertical, inventorySlug, '--action', fixtureName.action, '--topic', 'events.foo1-bar'],
            /Outbox identifier CreateOrderEventsFoo1BarOutbox already exists/u,
          );
        }),
      );
    }),
  );

  suite.effect(
    'generates Core-owned Outbox Messages from system-scoped Actions and reruns atomically',
    Effect.fn(function* scenario67a() {
      yield* withFixture(
        Effect.fn(function* scenario67b(fixture) {
          yield* run(fixture, 'action', [
            scaffoldFlag.scope,
            'core',
            scaffoldFlag.module,
            fixtureName.coreIdentityModule,
            '--action',
            fixtureName.coreIdentityAction,
          ]);
          yield* write(
            fixture.root,
            coreRuntimePackageFile,
            json({
              dependencies: {},
              exports: { '.': coreRuntimePackageEntryExport },
              modernjs: {},
              name: coreRuntimePackageName,
              private: true,
              scripts: {},
            }),
          );
          const coreOutboxArguments = [
            scaffoldFlag.scope,
            'core',
            scaffoldFlag.module,
            fixtureName.coreIdentityModule,
            '--action',
            fixtureName.coreIdentityAction,
            '--topic',
            fixtureName.coreIdentityTopic,
          ];
          yield* run(fixture, scaffoldCommand.outboxMessage, coreOutboxArguments);

          const actionPath = 'packages/core-runtime/src/modules/actions/change-user-binding-status.action.ts';
          const messagePath =
            'packages/core-runtime/src/modules/actions/change-user-binding-status-core-identity-user-binding-status-changed-v1.outbox-message.ts';
          const contractPath = 'packages/core-runtime/src/outbox/core-identity-user-binding-status-changed-v1.ts';
          const beforeRerun = yield* snapshotTree(fixture.root);
          yield* run(fixture, scaffoldCommand.outboxMessage, coreOutboxArguments);
          expect(yield* snapshotTree(fixture.root)).toEqual(beforeRerun);

          const action = yield* readFixtureFile(fixture.root, actionPath);
          expect(action).toMatch(/entrypoint: defineSystemModuleEntrypoint\(\{/u);
          expect(action).toMatch(/<generated-outbox-message-exports>/u);
          expect(action).toMatch(
            /export \{ ChangeUserBindingStatusCoreIdentityUserBindingStatusChangedV1OutboxPayloadSchema \} from '\.\/change-user-binding-status-core-identity-user-binding-status-changed-v1\.outbox-message\.ts';/u,
          );
          const message = yield* readFixtureFile(fixture.root, messagePath);
          expect(message).toMatch(/@ontos-outbox-action core\.identity\.change-user-binding-status/u);
          expect(message).toMatch(/import type \{ OutboxMessage \} from '\.\.\/\.\.\/actions\/events\.ts';/u);
          expect(message).toMatch(/\.\.\/outbox\/core-identity-user-binding-status-changed-v1\.ts/u);
          expect(message).toMatch(/createChangeUserBindingStatusCoreIdentityUserBindingStatusChangedV1OutboxMessage/u);
          const contract = yield* readFixtureFile(fixture.root, contractPath);
          expect(contract).toMatch(/@ontos-outbox-producer core\.identity/u);
          expect(contract).toMatch(/outboxTopic = 'core\.identity\.user-binding-status-changed\.v1'/u);
          expect(contract).toMatch(/outboxProducerModuleKey = 'core\.identity'/u);
          const coreRuntimePackage = yield* decodeFixturePackage(
            yield* readFixtureFile(fixture.root, coreRuntimePackageFile),
          );
          expect(coreRuntimePackage.exports['./outbox/core-identity-user-binding-status-changed-v1']).toBe(
            './src/outbox/core-identity-user-binding-status-changed-v1.ts',
          );
        }),
      );

      yield* withFixture(
        Effect.fn(function* scenario67c(fixture) {
          yield* run(fixture, 'action', [
            scaffoldFlag.scope,
            'core',
            scaffoldFlag.module,
            fixtureName.coreIdentityModule,
            '--action',
            fixtureName.coreIdentityAction,
          ]);
          yield* write(
            fixture.root,
            coreRuntimePackageFile,
            json({
              dependencies: {},
              exports: { '.': coreRuntimePackageEntryExport },
              modernjs: {},
              name: coreRuntimePackageName,
              private: true,
              scripts: {},
            }),
          );
          yield* write(
            fixture.root,
            'packages/core-runtime/src/outbox/core-identity-user-binding-status-changed-v1.ts',
            'export const handwritten = true;\n',
          );
          yield* assertScaffoldRefused(
            fixture,
            scaffoldCommand.outboxMessage,
            [
              scaffoldFlag.scope,
              'core',
              scaffoldFlag.module,
              fixtureName.coreIdentityModule,
              '--action',
              fixtureName.coreIdentityAction,
              '--topic',
              fixtureName.coreIdentityTopic,
            ],
            /refusing to overwrite existing business file/u,
          );
        }),
      );

      yield* withFixture(
        Effect.fn(function* scenario67d(fixture) {
          yield* run(fixture, 'action', [
            scaffoldFlag.scope,
            'core',
            scaffoldFlag.module,
            fixtureName.actionModule,
            '--action',
            fixtureName.action,
          ]);
          yield* assertScaffoldRefused(
            fixture,
            scaffoldCommand.outboxMessage,
            [
              scaffoldFlag.scope,
              'core',
              scaffoldFlag.module,
              fixtureName.coreIdentityModule,
              '--action',
              fixtureName.action,
              '--topic',
              fixtureName.coreIdentityTopic,
            ],
            /matching generated Core Action with its governed write entrypoint/u,
          );
        }),
      );
    }),
  );

  suite.effect(
    'rejects missing, handwritten, duplicate, and normalized-collision Outbox targets without partial writes',
    Effect.fn(function* scenario67() {
      yield* withFixture(
        Effect.fn(function* scenario68(fixture) {
          yield* assertScaffoldRefused(
            fixture,
            scaffoldCommand.outboxMessage,
            [scaffoldFlag.vertical, inventorySlug, '--action', 'missing-action', '--topic', fixtureName.ordersCreated],
            /requires the generated Action/u,
          );

          yield* write(
            fixture.root,
            'verticals/inventory-stock/src/actions/handwritten.action.ts',
            `// <generated-outbox-message-exports>\n// </generated-outbox-message-exports>\n`,
          );
          yield* assertScaffoldRefused(
            fixture,
            scaffoldCommand.outboxMessage,
            [scaffoldFlag.vertical, inventorySlug, '--action', 'handwritten', '--topic', fixtureName.ordersCreated],
            /only the matching generated Action/u,
          );

          yield* run(fixture, 'action', [scaffoldFlag.vertical, inventorySlug, '--action', fixtureName.action]);
          const governedActionPath = inventoryActionFile;
          const governedAction = yield* readFixtureFile(fixture.root, governedActionPath);
          yield* write(
            fixture.root,
            governedActionPath,
            governedAction.replace("      access: 'write',", "      access: 'read',"),
          );
          yield* assertScaffoldRefused(
            fixture,
            scaffoldCommand.outboxMessage,
            [
              scaffoldFlag.vertical,
              inventorySlug,
              '--action',
              fixtureName.action,
              '--topic',
              fixtureName.ordersCreated,
            ],
            /matching generated Action with its governed write entrypoint/u,
          );
          yield* write(fixture.root, governedActionPath, governedAction);
          yield* run(fixture, scaffoldCommand.outboxMessage, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--action',
            fixtureName.action,
            '--topic',
            'orders.created-v2',
          ]);
          const beforeCollision = yield* snapshotTree(fixture.root);
          // Re-running the same generated topic is intentionally idempotent.
          yield* run(fixture, scaffoldCommand.outboxMessage, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--action',
            fixtureName.action,
            '--topic',
            'orders.created-v2',
          ]);
          expect(yield* snapshotTree(fixture.root)).toEqual(beforeCollision);

          // A topic that normalizes to the same path but has a different identity
          // must still be rejected without mutating the fixture.
          yield* expectFailure(
            run(fixture, scaffoldCommand.outboxMessage, [
              scaffoldFlag.vertical,
              inventorySlug,
              '--action',
              fixtureName.action,
              '--topic',
              'orders-created.v2',
            ]),
            (error) => expect(String(error)).toMatch(/refusing to overwrite existing business file/u),
          );
          expect(yield* snapshotTree(fixture.root)).toEqual(beforeCollision);
        }),
      );
    }),
  );

  suite.effect(
    'generates isolated Outbox Workers from published contracts and composes a stable registry',
    Effect.fn(function* mergedScenario71() {
      yield* withFixture(
        Effect.fn(function* mergedScenario70(fixture) {
          const billingApiBefore = yield* readFixtureFile(fixture.root, billingApiIndexFile);
          yield* run(fixture, 'action', [scaffoldFlag.vertical, inventorySlug, '--action', fixtureName.action]);
          yield* run(fixture, scaffoldCommand.outboxMessage, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--action',
            fixtureName.action,
            '--topic',
            fixtureName.ordersCreated,
          ]);
          const producerBefore = Object.fromEntries(
            Object.entries(yield* snapshotTree(fixture.root)).filter(([file]) =>
              file.startsWith('verticals/inventory-stock/'),
            ),
          );

          yield* run(fixture, scaffoldCommand.outboxWorker, [
            scaffoldFlag.vertical,
            'billing',
            '--worker',
            fixtureName.ordersCreatedLogger,
            scaffoldFlag.producer,
            inventorySlug,
            '--topic',
            fixtureName.ordersCreated,
          ]);
          const worker = yield* readFixtureFile(
            fixture.root,
            'verticals/billing/src/workers/orders-created-logger.worker.ts',
          );
          expect(worker).toBe(`// @generated by OntOS Codesmith Outbox Worker v1
// @ontos-outbox-worker-key billing.core.orders-created-logger
// @ontos-outbox-worker-owner billing.core
// @ontos-outbox-worker-producer inventory.stock
// @ontos-outbox-worker-topic orders.created
import { Effect, Schema } from 'effect';
import { defineOutboxWorker, defineTenantModuleEntrypoint } from '@app/core-runtime';
import { OutboxPayloadSchema, outboxProducerModuleKey, outboxTopic } from '@app/inventory-stock/outbox/orders-created';

export class OrdersCreatedLoggerNotImplemented extends Schema.TaggedError<OrdersCreatedLoggerNotImplemented>()(
  'OrdersCreatedLoggerNotImplemented',
  {
    code: Schema.Literal('outbox_worker_not_implemented'),
    reason: Schema.String,
  },
) {}

const handleOrdersCreatedLogger = () =>
  Effect.fail(
    new OrdersCreatedLoggerNotImplemented({
      code: 'outbox_worker_not_implemented',
      reason: 'The OrdersCreatedLogger Outbox Worker is not implemented',
    }),
  );

export const ordersCreatedLoggerWorker = defineOutboxWorker(
  {
    consumerModuleKey: 'billing.core',
    entrypoint: defineTenantModuleEntrypoint({
      access: 'background',
      authorization: { kind: 'owner_local_background' },
      entrypointKey: 'billing.core.orders-created-logger',
      moduleKey: 'billing.core',
      role: 'worker',
    }),
    leaseDurationMs: 30_000,
    legalEntityScope: 'required',
    payloadSchema: OutboxPayloadSchema,
    producerModuleKey: outboxProducerModuleKey,
    retryPolicy: {
      initialBackoffMs: 1000,
      maxAttempts: 5,
      maxBackoffMs: 60_000,
      multiplier: 2,
    },
    topic: outboxTopic,
    workerKey: 'billing.core.orders-created-logger',
  },
  handleOrdersCreatedLogger,
);
`);
          expect(yield* readFixtureFile(fixture.root, billingWorkersIndexFile))
            .toBe(`import type { AnyOutboxWorkerRegistration } from '@app/core-runtime';

// <generated-outbox-worker-imports>
import { ordersCreatedLoggerWorker } from './orders-created-logger.worker.ts';
// </generated-outbox-worker-imports>

export const outboxWorkers = Object.freeze([
  // <generated-outbox-worker-registrations>
  ordersCreatedLoggerWorker,
  // </generated-outbox-worker-registrations>
]) satisfies readonly AnyOutboxWorkerRegistration[];
`);
          expect(yield* readFixtureFile(fixture.root, 'verticals/billing/src/worker-host/layer.ts'))
            .toBe(`// @generated by scaffold:outbox-worker worker-host
// @ontos-outbox-worker-host-owner billing.core
import { Layer } from 'effect';
import { OutboxWorkerInfrastructureLive } from '@app/core-runtime/outbox/worker';

export { CorePersistenceLive as outboxWorkerCorePersistenceLive } from '@app/core-runtime/outbox/worker';
export { DatabaseConfigLive as outboxWorkerDatabaseConfigLive } from '@app/core-runtime/outbox/worker';
export { OutboxRepositoryLive as outboxWorkerRepositoryLive } from '@app/core-runtime/outbox/worker';

/** Add owner-local repositories and services required by worker handlers here. */
const outboxWorkerHandlerLayer = Layer.empty;

export const outboxWorkerLayer = Layer.merge(OutboxWorkerInfrastructureLive, outboxWorkerHandlerLayer);
`);
          expect(yield* readFixtureFile(fixture.root, 'verticals/billing/src/worker-host/entry.ts'))
            .toBe(`// @generated by scaffold:outbox-worker worker-host
// @ontos-outbox-worker-host-owner billing.core
import { NodeCrypto } from '@effect/platform-node';
import { Layer } from 'effect';
import { FetchHttpClient } from 'effect/http';
import {
  ActiveApplicationCompositionConfigLive,
  CoreDatabasePool,
  DATABASE_POOLS,
  defineOutboxWorkerEntry,
  extractOutboxWorkerSubscriptions,
} from '@app/core-runtime/outbox/worker';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { outboxWorkers } from '../workers/index.ts';
import { billingRegistration } from '../../vertical.registration.ts';
import {
  outboxWorkerCorePersistenceLive,
  outboxWorkerDatabaseConfigLive,
  outboxWorkerLayer as outboxWorkerDefinitionLayer,
  outboxWorkerRepositoryLive,
} from './layer.ts';

/** The combined Outbox Worker host polls this entry in its own runtime under its own claim owner. */
export const outboxWorkerEntry = defineOutboxWorkerEntry({
  claimOwnerPrefix: 'billing.core-outbox-worker',
  expectedDeployment: ultramodernApiMarker,
  ownerRegistration: billingRegistration,
  layer: Layer.merge(
    ActiveApplicationCompositionConfigLive.pipe(
      Layer.provide(
        ActiveApplicationCompositionSourceLive.pipe(
          Layer.provide(
            FetchHttpClient.layer.pipe(
              Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' })),
            ),
          ),
        ),
      ),
    ),
    outboxWorkerDefinitionLayer,
  ).pipe(
    Layer.provide(outboxWorkerRepositoryLive),
    Layer.provide(outboxWorkerCorePersistenceLive),
    Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.worker)),
    Layer.provide(outboxWorkerDatabaseConfigLive),
    Layer.provide(NodeCrypto.layer),
  ),
  registrations: outboxWorkers,
  subscriptions: extractOutboxWorkerSubscriptions(outboxWorkers),
});
`);
          expect(yield* readFixtureFile(fixture.root, billingApiIndexFile)).toBe(billingApiBefore);
          const consumerPackage = yield* decodeFixturePackage(
            yield* readFixtureFile(fixture.root, 'verticals/billing/package.json'),
          );
          expect(consumerPackage.dependencies['@app/core-runtime']).toBe(workspaceVersion);
          expect(consumerPackage.dependencies[PLATFORM_NODE_PACKAGE]).toBe(effectReleaseVersion);
          expect(consumerPackage.dependencies[inventoryPackageName]).toBe(workspaceVersion);
          expect(consumerPackage.exports['./workers']).toBeUndefined();
          expect(consumerPackage.exports['./outbox-worker-host']).toBe('./src/worker-host/entry.ts');
          expect(consumerPackage.scripts['dev:worker']).toBeUndefined();
          // The worker host imports the hosted entry from the workspace root, so the root depends on its owner.
          const rootPackage = yield* Schema.decodeUnknownEffect(
            Schema.Struct({ dependencies: StringRecordSchema, name: Schema.String }),
          )(JSON.parse(yield* readFixtureFile(fixture.root, rootPackageFile)));
          expect(rootPackage).toEqual({
            dependencies: {
              '@app/billing': workspaceVersion,
              '@app/core-runtime': workspaceVersion,
            },
            name: 'fixture',
          });
          expect(consumerPackage.scripts['worker:start']).toBe(workerStartScript);
          expect(yield* readFixtureFile(fixture.root, 'verticals/billing/src/worker-host/main.ts'))
            .toBe(`// @generated by scaffold:outbox-worker worker-host
// @ontos-outbox-worker-host-owner billing.core
import { startOutboxWorkerHost } from '@app/core-runtime/outbox/worker';
import { outboxWorkerEntry } from './entry.ts';

startOutboxWorkerHost({ entries: [outboxWorkerEntry], health: true });
`);
          const consumerTsconfig = yield* Schema.decodeUnknownEffect(FixtureTsconfigSchema)(
            JSON.parse(yield* readFixtureFile(fixture.root, 'verticals/billing/tsconfig.json')),
          );
          expect(consumerTsconfig.references).toEqual([{ path: '../inventory-stock' }]);
          const producerAfter = Object.fromEntries(
            Object.entries(yield* snapshotTree(fixture.root)).filter(([file]) =>
              file.startsWith('verticals/inventory-stock/'),
            ),
          );
          expect(producerAfter).toEqual(producerBefore);

          yield* run(fixture, scaffoldCommand.outboxMessage, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--action',
            fixtureName.action,
            '--topic',
            fixtureName.ordersShipped,
          ]);
          yield* run(fixture, scaffoldCommand.outboxWorker, [
            scaffoldFlag.vertical,
            'billing',
            '--worker',
            'orders-shipped-projector',
            scaffoldFlag.producer,
            inventorySlug,
            '--topic',
            fixtureName.ordersShipped,
          ]);
          const registry = yield* readFixtureFile(fixture.root, billingWorkersIndexFile);
          expect(
            registry.indexOf('ordersCreatedLoggerWorker') < registry.indexOf('ordersShippedProjectorWorker'),
          ).toBeTruthy();
          yield* assertScaffoldRefused(
            fixture,
            scaffoldCommand.outboxWorker,
            [
              scaffoldFlag.vertical,
              'billing',
              '--worker',
              fixtureName.ordersCreatedLogger,
              scaffoldFlag.producer,
              inventorySlug,
              '--topic',
              fixtureName.ordersCreated,
            ],
            /refusing to overwrite/u,
          );
        }),
      );
    }),
  );

  suite.effect(
    'generates self-consuming Outbox Workers without circular project or package dependencies',
    Effect.fn(function* scenario72() {
      yield* withFixture(
        Effect.fn(function* scenario73(fixture) {
          yield* run(fixture, 'action', [scaffoldFlag.vertical, inventorySlug, '--action', fixtureName.action]);
          yield* run(fixture, scaffoldCommand.outboxMessage, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--action',
            fixtureName.action,
            '--topic',
            fixtureName.ordersCreated,
          ]);
          const manifestBefore = yield* readFixtureFile(fixture.root, inventoryManifestFile);
          const tsconfigBefore = yield* readFixtureFile(fixture.root, inventoryTsconfigFile);
          const args = [
            scaffoldFlag.vertical,
            inventorySlug,
            '--worker',
            'orders-created-projector',
            scaffoldFlag.producer,
            inventorySlug,
            '--topic',
            fixtureName.ordersCreated,
          ];
          yield* run(fixture, scaffoldCommand.outboxWorker, args);
          const worker = yield* readFixtureFile(
            fixture.root,
            'verticals/inventory-stock/src/workers/orders-created-projector.worker.ts',
          );
          expect(worker.includes('// @ontos-outbox-worker-owner inventory.stock')).toBe(true);
          expect(worker.includes('// @ontos-outbox-worker-producer inventory.stock')).toBe(true);
          expect(worker.includes("from '@app/inventory-stock/outbox/orders-created'")).toBe(true);
          const registry = yield* readFixtureFile(fixture.root, 'verticals/inventory-stock/src/workers/index.ts');
          const hostLayer = yield* readFixtureFile(fixture.root, 'verticals/inventory-stock/src/worker-host/layer.ts');
          const hostEntry = yield* readFixtureFile(fixture.root, 'verticals/inventory-stock/src/worker-host/entry.ts');
          expect(registry.includes(workerRegistryEntry)).toBe(true);
          expect(hostLayer.includes('OutboxWorkerInfrastructureLive')).toBe(true);
          expect(hostEntry.includes('export const outboxWorkerEntry = defineOutboxWorkerEntry({')).toBe(true);
          expect(hostEntry.includes("claimOwnerPrefix: 'inventory.stock-outbox-worker',")).toBe(true);
          const registration = yield* readFixtureFile(fixture.root, inventoryRegistrationFile);
          expect(registration.includes('createOrderAction,')).toBe(true);
          expect(registration.includes(workerRegistryEntry)).toBe(true);
          expect(yield* readFixtureFile(fixture.root, inventoryManifestFile)).toBe(manifestBefore);
          expect(yield* readFixtureFile(fixture.root, inventoryTsconfigFile)).toBe(tsconfigBefore);
          const ownerPackage = yield* decodeFixturePackage(yield* readFixtureFile(fixture.root, inventoryPackageFile));
          expect(ownerPackage.dependencies['@app/core-runtime']).toBe(workspaceVersion);
          expect(ownerPackage.dependencies[inventoryPackageName]).toBeUndefined();
          expect(ownerPackage.exports['./outbox/orders-created']).toBe(generatedOutboxContractPath);
          expect(ownerPackage.exports['./outbox-worker-host']).toBe('./src/worker-host/entry.ts');
          expect(ownerPackage.scripts['dev:worker']).toBeUndefined();
          expect(ownerPackage.scripts['worker:start']).toBe(workerStartScript);
          const hostMain = yield* readFixtureFile(fixture.root, 'verticals/inventory-stock/src/worker-host/main.ts');
          expect(hostMain.includes('startOutboxWorkerHost({ entries: [outboxWorkerEntry], health: true });')).toBe(
            true,
          );
          yield* assertScaffoldRefused(fixture, scaffoldCommand.outboxWorker, args, /refusing to overwrite/u);
          yield* run(fixture, 'action', [scaffoldFlag.vertical, inventorySlug, '--action', 'request-rebuild']);
          const registrationAfterAction = yield* readFixtureFile(fixture.root, inventoryRegistrationFile);
          expect(registrationAfterAction.includes('requestRebuildAction,')).toBe(true);
          expect(registrationAfterAction.includes(workerRegistryEntry)).toBe(true);
          yield* write(
            fixture.root,
            inventoryTsconfigFile,
            JSON.stringify({ references: [{ path: '../inventory-stock' }] }),
          );
          yield* assertScaffoldRefused(
            fixture,
            scaffoldCommand.outboxWorker,
            [
              scaffoldFlag.vertical,
              inventorySlug,
              '--worker',
              'orders-created-audit',
              scaffoldFlag.producer,
              inventorySlug,
              '--topic',
              fixtureName.ordersCreated,
            ],
            /circular self project reference/u,
          );
        }),
      );
    }),
  );

  suite.effect(
    'refuses unpublished or malformed Outbox contracts without partial consumer writes',
    Effect.fn(function* scenario74() {
      yield* withFixture(
        Effect.fn(function* scenario75(fixture) {
          yield* assertScaffoldRefused(
            fixture,
            scaffoldCommand.outboxWorker,
            [
              scaffoldFlag.vertical,
              'billing',
              '--worker',
              fixtureName.ordersLogger,
              scaffoldFlag.producer,
              inventorySlug,
              '--topic',
              'orders.missing',
            ],
            /published producer Outbox contract is missing/u,
          );

          yield* run(fixture, 'action', [scaffoldFlag.vertical, inventorySlug, '--action', fixtureName.action]);
          yield* run(fixture, scaffoldCommand.outboxMessage, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--action',
            fixtureName.action,
            '--topic',
            fixtureName.ordersCreated,
          ]);
          const contractPath = path.join(fixture.root, inventoryOutboxContractFile);
          const validContract = yield* Effect.promise(() => readFile(contractPath, 'utf-8'));
          yield* Effect.promise(() =>
            writeFile(
              contractPath,
              validContract.replace('// @ontos-outbox-producer inventory.stock', '// @ontos-outbox-producer billing'),
              'utf-8',
            ),
          );
          yield* assertScaffoldRefused(
            fixture,
            scaffoldCommand.outboxWorker,
            [
              scaffoldFlag.vertical,
              'billing',
              '--worker',
              fixtureName.ordersLogger,
              scaffoldFlag.producer,
              inventorySlug,
              '--topic',
              fixtureName.ordersCreated,
            ],
            /owner\/topic\/schema mismatch/u,
          );
        }),
      );
    }),
  );

  suite.effect(
    'generates fail-closed global and owner-local Policies with narrow exports',
    Effect.fn(function* scenario76() {
      yield* withFixture(
        Effect.fn(function* scenario77(fixture) {
          yield* run(fixture, 'policy', ['--scope', 'global', '--policy', fixtureName.policy]);
          yield* run(fixture, 'policy', ['--scope', 'global', '--policy', 'account-open']);
          yield* run(fixture, 'policy', [
            '--scope',
            'microvertical',
            '--policy',
            'stock-available',
            scaffoldFlag.vertical,
            inventorySlug,
          ]);

          expect(yield* readFixtureFile(fixture.root, 'packages/core-runtime/src/policies/tenant-active.policy.ts'))
            .toBe(`import { Effect } from 'effect';
import { defineGlobalPolicy, denyPolicy } from '../actions/policy.ts';

export const tenantActivePolicy = defineGlobalPolicy<unknown>({
  evaluate: () => Effect.fail(denyPolicy('policy_not_implemented', 'The Tenant Active Policy is not implemented')),
  policyKey: 'global.tenant-active.v1',
});
`);
          expect(
            yield* readFixtureFile(fixture.root, 'verticals/inventory-stock/src/policies/stock-available.policy.ts'),
          ).toBe(`import { Effect } from 'effect';
import { defineMicroverticalPolicy, denyPolicy } from '@app/core-runtime';

export const stockAvailablePolicy = defineMicroverticalPolicy<unknown, 'inventory.stock'>({
  evaluate: () => Effect.fail(denyPolicy('policy_not_implemented', 'The Stock Available Policy is not implemented')),
  owningModuleKey: 'inventory.stock',
  policyKey: 'inventory.stock.stock-available.v1',
});
`);
          const coreIndex = yield* readFixtureFile(fixture.root, coreRuntimeIndexFile);
          expect(coreIndex).toBe(`export const existingCoreSurface = true;

// <generated-core-action-exports>
// </generated-core-action-exports>

// <generated-global-policy-exports>
export { accountOpenPolicy } from './policies/account-open.policy.ts';
export { tenantActivePolicy } from './policies/tenant-active.policy.ts';
// </generated-global-policy-exports>
`);
          expect(coreIndex).not.toMatch(/stockAvailablePolicy/u);
          expect(
            (yield* decodeFixturePackage(yield* readFixtureFile(fixture.root, inventoryPackageFile))).dependencies[
              '@app/core-runtime'
            ],
          ).toBe(workspaceVersion);
          yield* assertScaffoldRefused(
            fixture,
            'policy',
            ['--scope', 'global', '--policy', fixtureName.policy],
            /refusing to overwrite/u,
          );

          yield* run(fixture, 'policy', ['--scope', 'global', '--policy', 'foo-1-bar']);
          yield* assertScaffoldRefused(
            fixture,
            'policy',
            ['--scope', 'global', '--policy', 'foo1-bar'],
            /Policy identifier foo1BarPolicy already exists/u,
          );
        }),
      );
    }),
  );

  suite.effect(
    'generates a title-only authenticated page at the default MicroVertical URL',
    Effect.fn(function* scenario78() {
      yield* withFixture(
        Effect.fn(function* scenario79(fixture) {
          const shellBefore = yield* snapshotTree(path.join(fixture.root, 'apps', shellAppId));
          const englishLocalePath = path.join(fixture.root, inventoryEnglishLocaleFile);
          yield* Effect.promise(() =>
            writeFile(englishLocalePath, '{\r\n    "inventory": {"existing":"en-preserved"}\r\n}', 'utf-8'),
          );
          const refreshes: string[] = [];
          yield* run(
            fixture,
            scaffoldCommand.microverticalPage,
            [scaffoldFlag.vertical, inventorySlug, '--page', fixtureName.purchaseOrdersPage],
            (appId) => {
              refreshes.push(appId);
            },
          );
          expect(refreshes).toEqual([inventorySlug]);
          const page = yield* readFixtureFile(
            fixture.root,
            'verticals/inventory-stock/src/routes/[lang]/inventory-stock/purchase-orders/page.tsx',
          );
          expect(page)
            .toBe(`import { FederatedI18nBoundary, useModernI18n } from '@modern-js/plugin-i18n/runtime/consumer';
import { UltramodernRouteHead } from '../../../ultramodern-route-head';
import { inventoryStockI18nResources } from '../../../../i18n/resources';

const PurchaseOrdersPageContent = () => {
  const { t } = useModernI18n();
  const headingId = 'purchase-orders-heading';

  return (
    <>
      <UltramodernRouteHead />
      <section aria-labelledby={headingId} className="mx-auto w-full max-w-5xl px-200 py-400 sm:px-400 lg:px-550">
        <h1 className="text-3xl font-bold text-fg-primary sm:text-4xl" id={headingId}>
          {t('inventory.pages.purchaseOrders.title')}
        </h1>
      </section>
    </>
  );
};

export const PurchaseOrdersPage = () => (
  <FederatedI18nBoundary
    defaultNamespace="inventory"
    fallbackLanguage="en"
    resources={inventoryStockI18nResources}
    supportedLanguages={['en', 'cs']}
  >
    <PurchaseOrdersPageContent />
  </FederatedI18nBoundary>
);

export default PurchaseOrdersPage;
`);
          const manifest = yield* readFixtureFile(fixture.root, inventoryManifestFile);
          const registration = yield* readFixtureFile(fixture.root, inventoryRegistrationFile);
          const federation = yield* readFixtureFile(fixture.root, inventoryFederationConfigFile);
          expect(manifest).toMatch(/inventory\.stock\.navigation\.purchase-orders/u);
          expect(manifest).toMatch(/inventory\.stock\.page\.purchase-orders/u);
          expect(manifest).toMatch(/routePath: '\/inventory-stock\/purchase-orders'/u);
          expect(registration).toMatch(/page-purchase-orders/u);
          expect(federation).toMatch(
            /'\.\/PagePurchaseOrders': '\.\/src\/routes\/\[lang\]\/inventory-stock\/purchase-orders\/page\.tsx'/u,
          );
          expect(manifest).toMatch(/expose: '\.\/PagePurchaseOrders'/u);
          expect(page).toMatch(/<FederatedI18nBoundary/u);
          expect(page).toMatch(/resources=\{inventoryStockI18nResources\}/u);
          expect(Object.keys(yield* snapshotTree(fixture.root))).not.toContain(
            'verticals/inventory-stock/src/federation/page-purchase-orders.tsx',
          );
          expect(
            yield* readFixtureFile(
              fixture.root,
              'verticals/inventory-stock/src/routes/[lang]/inventory-stock/purchase-orders/route.meta.ts',
            ),
          ).toBe(`import { defineTenantModuleEntrypoint } from '@app/core-runtime/module-entrypoint';
import { defineRouteMeta } from '@app/core-runtime/route-meta';

const routeMeta = defineRouteMeta({
  accessDeclaration: {
    key: 'inventory.stock.purchase-orders.view',
    kind: 'read',
    modes: ['run'],
    placement: { group: 'purchase-orders', level: 'basic' },
    risk: 'sensitive',
    selectors: [],
  },
  canonicalPath: '/inventory-stock/purchase-orders',
  descriptionKey: 'inventory.pages.purchaseOrders.description',
  entrypoint: defineTenantModuleEntrypoint({
    access: 'read',
    authorization: { kind: 'protected' },
    entrypointKey: 'inventory.stock.page.purchase-orders',
    moduleKey: 'inventory.stock',
    role: 'page',
  }),
  id: 'inventory-stock-purchase-orders',
  indexable: false,
  localisedPaths: {
    cs: '/inventory-stock/purchase-orders',
    en: '/inventory-stock/purchase-orders',
  },
  mfBoundaryId: 'verticalInventoryStock',
  moduleId: 'inventory.stock',
  namespace: 'inventory',
  ownerAppId: 'inventory-stock',
  public: false,
  publicSurface: 'private-app-screen',
  titleKey: 'inventory.pages.purchaseOrders.title',
});

export default routeMeta;
export { routeMeta };
`);
          const englishContent = yield* Effect.promise(() => readFile(englishLocalePath, 'utf-8'));
          const english = yield* decodeInventoryLocale(englishContent);
          const czech = yield* decodeInventoryLocale(
            yield* readFixtureFile(fixture.root, 'verticals/inventory-stock/locales/cs/inventory.json'),
          );
          expect(english.inventory.existing).toBe('en-preserved');
          expect(englishContent).toMatch(/"inventory": \{"existing":"en-preserved", "pages":/u);
          expect(englishContent).not.toMatch(/(?<!\r)\n/u);
          expect(englishContent.endsWith('\r\n')).toBe(false);
          expect(english.inventory.pages['purchaseOrders']).toEqual({
            description: pagePlaceholder,
            title: 'New Page',
          });
          expect(czech.inventory.pages['purchaseOrders']).toEqual({
            description: 'Tato stránka je připravena k implementaci.',
            title: 'Nová stránka',
          });
          expect(yield* snapshotTree(path.join(fixture.root, 'apps', shellAppId))).toEqual(shellBefore);
          expect(page).not.toMatch(/fetch\(|useState|useEffect|<style|\.description|\.empty/u);
        }),
      );
    }),
  );

  suite.effect(
    'allows a two-letter MicroVertical slug in a derived default page URL',
    Effect.fn(function* scenario80() {
      yield* withFixture(
        Effect.fn(function* scenario81(fixture) {
          yield* run(fixture, scaffoldCommand.microverticalPage, [scaffoldFlag.vertical, 'hr', '--page', 'people']);
          yield* Effect.promise(() =>
            stat(path.join(fixture.root, 'verticals/hr/src/routes/[lang]/hr/people/page.tsx')),
          );
          expect(yield* readFixtureFile(fixture.root, 'verticals/hr/vertical.manifest.ts')).toMatch(
            /routePath: '\/hr\/people'/u,
          );
        }),
      );
    }),
  );

  suite.effect('renders a newly generated federated page with English and Czech owner resources', renderLocalizedPage);

  suite.effect('adds further pages after generated owner files have been formatted', extendFormattedOwner);

  suite.effect(
    'supports an explicit nested page URL and rejects unsafe URL inputs atomically',
    Effect.fn(function* scenario90() {
      yield* withFixture(
        Effect.fn(function* scenario91(fixture) {
          yield* run(fixture, scaffoldCommand.microverticalPage, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--page',
            fixtureName.purchaseOrdersPage,
            '--url',
            purchasingOrdersUrl,
          ]);
          const page = yield* readFixtureFile(
            fixture.root,
            'verticals/inventory-stock/src/routes/[lang]/purchasing/orders/page.tsx',
          );
          expect(page).toMatch(/from '\.\.\/\.\.\/\.\.\/ultramodern-route-head'/u);
          const manifest = yield* readFixtureFile(fixture.root, inventoryManifestFile);
          expect(manifest).toMatch(/routePath: '\/purchasing\/orders'/u);
          const beforeRerun = yield* snapshotTree(fixture.root);
          yield* run(fixture, scaffoldCommand.microverticalPage, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--page',
            fixtureName.purchaseOrdersPage,
            '--url',
            purchasingOrdersUrl,
          ]);
          expect(yield* snapshotTree(fixture.root)).toEqual(beforeRerun);
          yield* expectFailure(
            run(fixture, scaffoldCommand.microverticalPage, [
              scaffoldFlag.vertical,
              inventorySlug,
              '--page',
              fixtureName.purchaseOrdersPage,
              '--url',
              '/different/orders',
            ]),
            (error) => expect(String(error)).toMatch(/already exists at another URL/u),
          );
          yield* expectFailure(
            run(fixture, scaffoldCommand.microverticalPage, [
              scaffoldFlag.vertical,
              inventorySlug,
              '--page',
              'different-page',
              '--url',
              purchasingOrdersUrl,
            ]),
            (error) => expect(String(error)).toMatch(/already exists|collides/u),
          );
          expect(yield* snapshotTree(fixture.root)).toEqual(beforeRerun);
        }),
      );

      yield* withFixture(
        Effect.fn(function* scenario92(fixture) {
          yield* run(fixture, scaffoldCommand.microverticalPage, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--page',
            'orders',
            '--url',
            '/orders',
          ]);
          yield* Effect.promise(() => stat(path.join(fixture.root, inventoryOrdersRouteFile)));
          expect(yield* readFixtureFile(fixture.root, inventoryManifestFile)).toMatch(/routePath: '\/orders'/u);
        }),
      );

      yield* Effect.all(
        [
          '/cs/orders',
          '/de/orders',
          '/en-us/orders',
          '/orders/',
          '/Orders',
          '/orders?state=open',
          '/orders#open',
          '/%2e%2e/orders',
          'https://example.test/orders',
        ].map(
          Effect.fn(function* scenario93(url) {
            return yield* withFixture(
              Effect.fn(function* scenario94(fixture) {
                yield* assertScaffoldRefused(
                  fixture,
                  scaffoldCommand.microverticalPage,
                  [scaffoldFlag.vertical, inventorySlug, '--page', 'orders', '--url', url],
                  /--url/u,
                );
              }),
            );
          }),
        ),
        { concurrency: 'unbounded' },
      );
    }),
  );

  suite.effect(
    'generates a non-navigational dynamic page with canonical parameters and router directories',
    Effect.fn(function* scenario95() {
      yield* withFixture(
        Effect.fn(function* scenario96(fixture) {
          const shellBefore = yield* snapshotTree(path.join(fixture.root, 'apps', shellAppId));
          yield* write(
            fixture.root,
            inventoryFederationConfigFile,
            `export default {
  exposes: {
    './PageInventoryStock': './src/federation-entry.tsx',
  },
  manifest: {
    additionalData: ({ stats }) => ({ exposes: stats.exposes }),
  },
};
`,
          );
          const generatorArguments = [
            scaffoldFlag.vertical,
            inventorySlug,
            '--page',
            fixtureName.customerEditPage,
            '--url',
            '/contacts/customers/:id/edit',
          ];
          yield* run(fixture, scaffoldCommand.microverticalPage, generatorArguments);

          const ownerRoute = 'verticals/inventory-stock/src/routes/[lang]/contacts/customers/[id]/edit';
          const page = yield* readFixtureFile(fixture.root, `${ownerRoute}/page.tsx`);
          const ownerMetadata = yield* readFixtureFile(fixture.root, `${ownerRoute}/route.meta.ts`);
          const manifest = yield* readFixtureFile(fixture.root, inventoryManifestFile);
          const registration = yield* readFixtureFile(fixture.root, inventoryRegistrationFile);
          const federation = yield* readFixtureFile(fixture.root, inventoryFederationConfigFile);

          expect(page).toMatch(/export const CustomerEditPageRouteParams = Schema\.Struct/u);
          expect(page).toMatch(/id: Schema\.String\.pipe\(Schema\.brand\('CustomerEditPageIdRouteParameter'\)\)/u);
          expect(page).toMatch(/export type CustomerEditPageRouteParams = typeof CustomerEditPageRouteParams\.Type/u);
          expect(page).toMatch(/Schema\.toStandardSchemaV1\(\s*CustomerEditPageRouteParams,?\s*\)/u);
          expect(page).toMatch(/CustomerEditPage = \(\{ routeParams \}/u);
          expect(page).toMatch(/void routeParams;/u);
          expect(ownerMetadata).toMatch(/canonicalPath: '\/contacts\/customers\/:id\/edit'/u);
          expect(ownerMetadata).toMatch(/en: '\/contacts\/customers\/:id\/edit'/u);
          expect(manifest).toMatch(/routePath: '\/contacts\/customers\/:id\/edit'/u);
          expect(manifest).toMatch(/inventory\.stock\.page\.customer-edit/u);
          expect(manifest).not.toMatch(/inventory\.stock\.navigation\.customer-edit/u);
          expect(registration).toMatch(/'page-customer-edit'/u);
          expect(federation).toMatch(
            /'\.\/PageCustomerEdit': '\.\/src\/routes\/\[lang\]\/contacts\/customers\/\[id\]\/edit\/page\.tsx'/u,
          );
          expect(manifest).toMatch(/expose: '\.\/PageCustomerEdit'/u);
          expect(page).toMatch(/<FederatedI18nBoundary/u);
          expect(page).toMatch(/<CustomerEditPageContent routeParams=\{routeParams\} \/>/u);
          expect(yield* readFixtureFile(fixture.root, inventoryEnglishLocaleFile)).toMatch(/"customerEdit"/u);
          expect(yield* readFixtureFile(fixture.root, 'verticals/inventory-stock/locales/cs/inventory.json')).toMatch(
            /"customerEdit"/u,
          );

          const afterFirstRun = yield* snapshotTree(fixture.root);
          yield* run(fixture, scaffoldCommand.microverticalPage, generatorArguments);
          expect(yield* snapshotTree(fixture.root)).toEqual(afterFirstRun);
          expect(yield* snapshotTree(path.join(fixture.root, 'apps', shellAppId))).toEqual(shellBefore);
        }),
      );
    }),
  );

  suite.effect(
    'generates the Contacts Contact-detail two-parameter page atomically and safely reruns it',
    Effect.fn(function* scenario97() {
      const generatorArguments = [
        scaffoldFlag.vertical,
        inventorySlug,
        '--page',
        'contact-detail',
        '--url',
        '/contacts/customers/:id/contacts/:contactId',
      ];

      yield* withFixture(
        Effect.fn(function* scenario98(fixture) {
          const shellBefore = yield* snapshotTree(path.join(fixture.root, 'apps', shellAppId));
          const ownerRoute = 'verticals/inventory-stock/src/routes/[lang]/contacts/customers/[id]/contacts/[contactId]';

          yield* run(fixture, scaffoldCommand.microverticalPage, generatorArguments);

          const page = yield* readFixtureFile(fixture.root, `${ownerRoute}/page.tsx`);
          const ownerMetadata = yield* readFixtureFile(fixture.root, `${ownerRoute}/route.meta.ts`);
          const manifest = yield* readFixtureFile(fixture.root, inventoryManifestFile);

          expect(page).toMatch(/export const ContactDetailPageRouteParams = Schema\.Struct/u);
          expect(page).toMatch(/id: Schema\.String\.pipe\(Schema\.brand\('ContactDetailPageIdRouteParameter'\)\)/u);
          expect(page).toMatch(
            /contactId: Schema\.String\.pipe\(Schema\.brand\('ContactDetailPageContactIdRouteParameter'\)\)/u,
          );
          expect(page).toMatch(/export type ContactDetailPageRouteParams = typeof ContactDetailPageRouteParams\.Type/u);
          expect(page).toMatch(/Schema\.toStandardSchemaV1\(\s*ContactDetailPageRouteParams,?\s*\)/u);
          expect(ownerMetadata).toMatch(/canonicalPath: '\/contacts\/customers\/:id\/contacts\/:contactId'/u);
          expect(manifest).toMatch(/routePath: '\/contacts\/customers\/:id\/contacts\/:contactId'/u);
          expect(manifest).toMatch(/inventory\.stock\.page\.contact-detail/u);
          expect(manifest).not.toMatch(/inventory\.stock\.navigation\.contact-detail/u);
          yield* Effect.promise(() => stat(path.join(fixture.root, ownerRoute)));

          const afterFirstRun = yield* snapshotTree(fixture.root);
          yield* run(fixture, scaffoldCommand.microverticalPage, generatorArguments);
          expect(yield* snapshotTree(fixture.root)).toEqual(afterFirstRun);
          expect(yield* snapshotTree(path.join(fixture.root, 'apps', shellAppId))).toEqual(shellBefore);
        }),
      );

      yield* withFixture(
        Effect.fn(function* scenario99(fixture) {
          yield* write(
            fixture.root,
            'apps/shell-super-app/src/routes/[lang]/contacts/customers/[id]/contacts/[contactId]/page.tsx',
            'export default function DeveloperOwnedPage() { return null; }\n',
          );
          yield* assertScaffoldRefused(
            fixture,
            scaffoldCommand.microverticalPage,
            generatorArguments,
            /refusing to overwrite|already exists/u,
          );
        }),
      );
    }),
  );

  suite.effect(
    'rejects unsafe dynamic parameters and equivalent route collisions without writing',
    Effect.fn(function* scenario100() {
      yield* Effect.all(
        [
          '/inventory/customers/:1id/edit',
          '/inventory/customers/:customer-id/edit',
          '/inventory/customers/:id?/edit',
          '/inventory/customers/:id*/edit',
          '/inventory/customers/*id/edit',
          '/inventory/customers/[id]/edit',
          '/inventory/customers/:id/edit/:id',
          '/inventory/customers/%2e%2e/:id',
          '/cs/inventory/customers/:id',
        ].map(
          Effect.fn(function* scenario101(url) {
            return yield* withFixture(
              Effect.fn(function* scenario102(fixture) {
                yield* assertScaffoldRefused(
                  fixture,
                  scaffoldCommand.microverticalPage,
                  [scaffoldFlag.vertical, inventorySlug, '--page', fixtureName.customerEditPage, '--url', url],
                  /--url/u,
                );
              }),
            );
          }),
        ),
        { concurrency: 'unbounded' },
      );

      yield* Effect.all(
        [
          withFixture(
            Effect.fn(function* scenario103(fixture) {
              yield* run(fixture, scaffoldCommand.microverticalPage, [
                scaffoldFlag.vertical,
                inventorySlug,
                '--page',
                fixtureName.customerDetailPage,
                '--url',
                customerDetailUrl,
              ]);
              yield* assertScaffoldRefused(
                fixture,
                scaffoldCommand.microverticalPage,
                [
                  scaffoldFlag.vertical,
                  inventorySlug,
                  '--page',
                  fixtureName.customerEditPage,
                  '--url',
                  '/inventory/customers/:customerId',
                ],
                /routing collision|already registered|collides/u,
              );
            }),
          ),
          withFixture(
            Effect.fn(function* scenario104(fixture) {
              const generatorArguments = [
                scaffoldFlag.vertical,
                inventorySlug,
                '--page',
                fixtureName.customerEditPage,
                '--url',
                customerEditUrl,
              ];
              yield* run(fixture, scaffoldCommand.microverticalPage, generatorArguments);
              const pagePath = path.join(fixture.root, inventoryCustomerEditRouteFile);
              const pageSource = yield* Effect.promise(() => readFile(pagePath, 'utf-8'));
              yield* Effect.promise(() => writeFile(pagePath, `${pageSource}\n// developer edit\n`, 'utf-8'));
              yield* assertScaffoldRefused(fixture, scaffoldCommand.microverticalPage, generatorArguments, /collides/u);
            }),
          ),
          withFixture(
            Effect.fn(function* scenario105(fixture) {
              yield* write(
                fixture.root,
                inventoryCustomerEditRouteFile,
                'export default function PartialPage() { return null; }\n',
              );
              yield* assertScaffoldRefused(
                fixture,
                scaffoldCommand.microverticalPage,
                [
                  scaffoldFlag.vertical,
                  inventorySlug,
                  '--page',
                  fixtureName.customerEditPage,
                  '--url',
                  customerEditUrl,
                ],
                /collides with nested content/u,
              );
            }),
          ),
          withFixture(
            Effect.fn(function* scenario106(fixture) {
              const shellBefore = yield* snapshotTree(path.join(fixture.root, 'apps', shellAppId));
              yield* run(fixture, scaffoldCommand.microverticalPage, [
                scaffoldFlag.vertical,
                inventorySlug,
                '--page',
                'customer-new',
                '--url',
                '/inventory/customers/new',
              ]);
              yield* run(fixture, scaffoldCommand.microverticalPage, [
                scaffoldFlag.vertical,
                inventorySlug,
                '--page',
                fixtureName.customerEditPage,
                '--url',
                customerDetailUrl,
              ]);
              const manifest = yield* readFixtureFile(fixture.root, inventoryManifestFile);
              expect(manifest).toMatch(/routePath: '\/inventory\/customers\/new'/u);
              expect(manifest).toMatch(/routePath: '\/inventory\/customers\/:id'/u);
              expect(yield* snapshotTree(path.join(fixture.root, 'apps', shellAppId))).toEqual(shellBefore);
            }),
          ),
          withFixture(
            Effect.fn(function* scenario107(fixture) {
              yield* run(fixture, scaffoldCommand.microverticalPage, [
                scaffoldFlag.vertical,
                'billing',
                '--page',
                fixtureName.customerEditPage,
                '--url',
                '/shared/customers/:id/edit',
              ]);
              yield* assertScaffoldRefused(
                fixture,
                scaffoldCommand.microverticalPage,
                [
                  scaffoldFlag.vertical,
                  inventorySlug,
                  '--page',
                  fixtureName.customerEditPage,
                  '--url',
                  '/shared/customers/:id/edit',
                ],
                /already registered by billing/u,
              );
              yield* assertScaffoldRefused(
                fixture,
                scaffoldCommand.microverticalPage,
                [
                  scaffoldFlag.vertical,
                  inventorySlug,
                  '--page',
                  fixtureName.customerEditPage,
                  '--url',
                  '/shared/customers/:customerId/edit',
                ],
                /routing collision.*registered by billing/u,
              );
            }),
          ),
        ],
        { concurrency: 'unbounded' },
      );
    }),
  );

  suite.effect(
    'extends an existing dynamic route branch without reclassifying an existing static sibling',
    Effect.fn(function* scenario108() {
      yield* withFixture(
        Effect.fn(function* scenario109(fixture) {
          yield* run(fixture, scaffoldCommand.microverticalPage, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--page',
            fixtureName.customerDetailPage,
            '--url',
            customerDetailUrl,
          ]);
          yield* write(
            fixture.root,
            'apps/shell-super-app/src/routes/[lang]/inventory/customers/new/page.tsx',
            'export default function ExistingStaticSibling() { return null; }\n',
          );
          const shellBefore = yield* snapshotTree(path.join(fixture.root, 'apps', shellAppId));

          yield* run(fixture, scaffoldCommand.microverticalPage, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--page',
            fixtureName.customerEditPage,
            '--url',
            customerEditUrl,
          ]);

          yield* Effect.promise(() => stat(path.join(fixture.root, inventoryCustomerEditRouteFile)));
          expect(yield* snapshotTree(path.join(fixture.root, 'apps', shellAppId))).toEqual(shellBefore);
        }),
      );
    }),
  );

  suite.effect(
    'rejects reserved, dynamic, and cross-owner page URLs before writing',
    Effect.fn(function* scenario110() {
      yield* Effect.all(
        [
          ...['$', '[...tail]', '*tail'].map((catchAllSegment) =>
            withFixture(
              Effect.fn(function* nativeCatchAllBlocksDynamicSuffix(fixture) {
                yield* run(fixture, scaffoldCommand.microverticalPage, [
                  scaffoldFlag.vertical,
                  inventorySlug,
                  '--page',
                  fixtureName.customerDetailPage,
                  '--url',
                  customerDetailUrl,
                ]);
                yield* write(
                  fixture.root,
                  `apps/shell-super-app/src/routes/[lang]/inventory/customers/new/${catchAllSegment}/page.tsx`,
                  'export default function NativeCatchAllPage() { return null; }\n',
                );
                yield* assertScaffoldRefused(
                  fixture,
                  scaffoldCommand.microverticalPage,
                  [
                    scaffoldFlag.vertical,
                    inventorySlug,
                    '--page',
                    fixtureName.customerEditPage,
                    '--url',
                    '/inventory/customers/:id/edit/details',
                  ],
                  /reserved|collision|collides/u,
                );
              }),
            ),
          ),
          withFixture(
            Effect.fn(function* nativeRouteBlocksDynamicSuffix(fixture) {
              yield* run(fixture, scaffoldCommand.microverticalPage, [
                scaffoldFlag.vertical,
                inventorySlug,
                '--page',
                fixtureName.customerDetailPage,
                '--url',
                customerDetailUrl,
              ]);
              yield* write(
                fixture.root,
                'apps/shell-super-app/src/routes/[lang]/inventory/customers/new/edit/page.tsx',
                'export default function NativeEditPage() { return null; }\n',
              );
              yield* assertScaffoldRefused(
                fixture,
                scaffoldCommand.microverticalPage,
                [
                  scaffoldFlag.vertical,
                  inventorySlug,
                  '--page',
                  fixtureName.customerEditPage,
                  '--url',
                  customerEditUrl,
                ],
                /reserved|collision|collides/u,
              );
            }),
          ),
          withFixture(
            Effect.fn(function* scenario111(fixture) {
              yield* write(
                fixture.root,
                'apps/shell-super-app/src/routes/[lang]/modules/[moduleId]/page.tsx',
                'export default function ModulePage() { return null; }\n',
              );
              yield* assertScaffoldRefused(
                fixture,
                scaffoldCommand.microverticalPage,
                [scaffoldFlag.vertical, inventorySlug, '--page', 'customers', '--url', '/modules/customers'],
                /collides with dynamic route segment \[moduleId\]/u,
              );
            }),
          ),
          withFixture(
            Effect.fn(function* scenario112(fixture) {
              yield* write(
                fixture.root,
                'apps/shell-super-app/src/routes/[lang]/login/page.tsx',
                'export default function LoginPage() { return null; }\n',
              );
              yield* assertScaffoldRefused(
                fixture,
                scaffoldCommand.microverticalPage,
                [scaffoldFlag.vertical, inventorySlug, '--page', 'customers', '--url', '/login/customers'],
                /reserved route prefix \/login/u,
              );
            }),
          ),
          withFixture(
            Effect.fn(function* scenario113(fixture) {
              yield* run(fixture, scaffoldCommand.microverticalPage, [
                scaffoldFlag.vertical,
                'billing',
                '--page',
                'customers',
                '--url',
                '/shared/customers',
              ]);
              yield* assertScaffoldRefused(
                fixture,
                scaffoldCommand.microverticalPage,
                [scaffoldFlag.vertical, inventorySlug, '--page', 'customer-list', '--url', '/shared/customers'],
                /already registered by billing/u,
              );
            }),
          ),
        ],
        { concurrency: 'unbounded' },
      );
    }),
  );

  suite.effect(
    'uses exact page identities and rejects edited generated wiring',
    Effect.fn(function* scenario114() {
      yield* withFixture(
        Effect.fn(function* scenario115(fixture) {
          yield* run(fixture, scaffoldCommand.microverticalPage, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--page',
            'order-lines',
          ]);
          yield* run(fixture, scaffoldCommand.microverticalPage, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--page',
            'order',
          ]);
          yield* Effect.promise(() =>
            stat(path.join(fixture.root, 'verticals/inventory-stock/src/routes/[lang]/inventory-stock/order/page.tsx')),
          );
        }),
      );

      yield* Effect.all(
        [
          withFixture(
            Effect.fn(function* scenario116(fixture) {
              yield* run(fixture, scaffoldCommand.microverticalPage, [
                scaffoldFlag.vertical,
                inventorySlug,
                '--page',
                'orders',
                '--url',
                '/first/orders',
              ]);
              const manifestPath = path.join(fixture.root, inventoryManifestFile);
              const manifest = yield* Effect.promise(() => readFile(manifestPath, 'utf-8'));
              yield* Effect.promise(() =>
                writeFile(
                  manifestPath,
                  manifest
                    .replaceAll("'page-orders'", '"page-orders"')
                    .replaceAll("'inventory.stock.page.orders'", '"inventory.stock.page.orders"'),
                  'utf-8',
                ),
              );
              yield* assertScaffoldRefused(
                fixture,
                scaffoldCommand.microverticalPage,
                [scaffoldFlag.vertical, inventorySlug, '--page', 'orders', '--url', '/second/orders'],
                /page identity inventory\.stock\.page\.orders already exists/u,
              );
            }),
          ),
          withFixture(
            Effect.fn(function* scenario117(fixture) {
              const generatorArguments = [scaffoldFlag.vertical, inventorySlug, '--page', 'orders'];
              yield* run(fixture, scaffoldCommand.microverticalPage, generatorArguments);
              const manifestPath = path.join(fixture.root, inventoryManifestFile);
              const manifest = yield* Effect.promise(() => readFile(manifestPath, 'utf-8'));
              yield* Effect.promise(() =>
                writeFile(manifestPath, manifest.replace('order: 100', 'order: 101'), 'utf-8'),
              );
              yield* assertScaffoldRefused(
                fixture,
                scaffoldCommand.microverticalPage,
                generatorArguments,
                /already exists|collides/u,
              );
            }),
          ),
          withFixture(
            Effect.fn(function* scenario118(fixture) {
              const generatorArguments = [scaffoldFlag.vertical, inventorySlug, '--page', 'orders'];
              yield* run(fixture, scaffoldCommand.microverticalPage, generatorArguments);
              const manifestPath = path.join(fixture.root, inventoryManifestFile);
              const manifest = yield* Effect.promise(() => readFile(manifestPath, 'utf-8'));
              yield* Effect.promise(() =>
                writeFile(
                  manifestPath,
                  manifest.replace(
                    '// </generated-module-shell-navigation>',
                    `{ contributionKey : "inventory.stock.navigation.orders", entrypoint: { access: 'read', entrypointKey: 'inventory.stock.page.orders', moduleKey: 'inventory.stock', role: 'page', scope: 'tenant' }, groupKey: 'shell.navigation.modules', order: 101, pageKey: 'inventory.stock.page.orders' },
        // </generated-module-shell-navigation>`,
                  ),
                  'utf-8',
                ),
              );
              yield* assertScaffoldRefused(
                fixture,
                scaffoldCommand.microverticalPage,
                generatorArguments,
                /already exists|collides/u,
              );
            }),
          ),
          withFixture(
            Effect.fn(function* scenario119(fixture) {
              const generatorArguments = [scaffoldFlag.vertical, inventorySlug, '--page', 'orders'];
              yield* run(fixture, scaffoldCommand.microverticalPage, generatorArguments);
              const federationPath = path.join(fixture.root, inventoryFederationConfigFile);
              const federation = yield* Effect.promise(() => readFile(federationPath, 'utf-8'));
              yield* Effect.promise(() =>
                writeFile(
                  federationPath,
                  federation.replace(
                    "'./src/routes/[lang]/inventory-stock/orders/page.tsx'",
                    "'./src/routes/[lang]/inventory-stock/other/page.tsx'",
                  ),
                  'utf-8',
                ),
              );
              yield* assertScaffoldRefused(
                fixture,
                scaffoldCommand.microverticalPage,
                generatorArguments,
                /already exists|collides/u,
              );
            }),
          ),
        ],
        { concurrency: 'unbounded' },
      );
    }),
  );

  suite.effect(
    'generates and reruns owner pages without reading or changing the Shell page registry or runtime catchall',
    Effect.fn(function* ownerPageIgnoresShellRegistry() {
      yield* withFixture(
        Effect.fn(function* shellRemainsUnchanged(fixture) {
          yield* write(
            fixture.root,
            'apps/shell-super-app/src/api/vertical-clients.ts',
            'export const developerOwnedShellContent = true;\n',
          );
          yield* write(
            fixture.root,
            'apps/shell-super-app/src/routes/[lang]/$/route.meta.ts',
            'export default { id: "runtime-module-page", public: false, indexable: false };\n',
          );
          yield* write(
            fixture.root,
            'apps/shell-super-app/src/routes/[lang]/$.tsx',
            'export default function RuntimeModulePage() { return null; }\n',
          );
          const shellBefore = yield* snapshotTree(path.join(fixture.root, 'apps', shellAppId));
          const generatorArguments = [scaffoldFlag.vertical, inventorySlug, '--page', 'orders'];
          yield* run(fixture, scaffoldCommand.microverticalPage, generatorArguments);
          expect(yield* snapshotTree(path.join(fixture.root, 'apps', shellAppId))).toEqual(shellBefore);
          const afterFirstRun = yield* snapshotTree(fixture.root);
          yield* run(fixture, scaffoldCommand.microverticalPage, generatorArguments);
          expect(yield* snapshotTree(fixture.root)).toEqual(afterFirstRun);
        }),
      );
    }),
  );

  suite.effect('rejects obsolete generated page output without changing files', rejectObsoleteOutput);

  suite.effect(
    'rejects page generation when an owning locale has no truthful starter translation',
    Effect.fn(function* scenario124() {
      yield* withFixture(
        Effect.fn(function* scenario125(fixture) {
          const packagePath = path.join(fixture.root, inventoryPackageFile);
          const packageJson = yield* decodeFixturePackage(yield* Effect.promise(() => readFile(packagePath, 'utf-8')));
          yield* Effect.promise(() =>
            writeFile(
              packagePath,
              json({
                ...packageJson,
                exports: {
                  ...packageJson.exports,
                  './locales/de': './locales/de/inventory.json',
                },
              }),
              'utf-8',
            ),
          );
          yield* write(
            fixture.root,
            'verticals/inventory-stock/locales/de/inventory.json',
            json({ inventory: { existing: 'de-preserved' } }),
          );
          yield* assertScaffoldRefused(
            fixture,
            scaffoldCommand.microverticalPage,
            [scaffoldFlag.vertical, inventorySlug, '--page', fixtureName.purchaseOrdersPage],
            /no starter translation for locale de/u,
          );
        }),
      );
    }),
  );

  suite.effect(
    'page prerequisite and nested-route failures are preflighted, while refresh failure is safely rerunnable',
    Effect.fn(function* scenario126() {
      yield* withFixture(
        Effect.fn(function* scenario127(fixture) {
          yield* Effect.promise(() =>
            rm(path.join(fixture.root, 'verticals/inventory-stock/src/routes/ultramodern-route-head.tsx')),
          );
          yield* assertScaffoldRefused(
            fixture,
            scaffoldCommand.microverticalPage,
            [scaffoldFlag.vertical, inventorySlug, '--page', 'orders'],
            /UltramodernRouteHead is missing/u,
          );
        }),
      );

      yield* withFixture(
        Effect.fn(function* scenario128(fixture) {
          yield* write(
            fixture.root,
            'verticals/inventory-stock/src/routes/[lang]/inventory-stock/orders/nested.ts',
            'export {};\n',
          );
          yield* assertScaffoldRefused(
            fixture,
            scaffoldCommand.microverticalPage,
            [scaffoldFlag.vertical, inventorySlug, '--page', 'orders'],
            /collides with nested content/u,
          );
        }),
      );

      yield* withFixture(
        Effect.fn(function* scenario129(fixture) {
          yield* expectFailure(
            runScaffoldEffect(
              scaffoldCommand.microverticalPage,
              [scaffoldFlag.vertical, inventorySlug, '--page', 'orders', scaffoldFlag.authorization, 'protected'],
              {
                routeRefresh: () =>
                  Effect.fail(
                    new ScaffoldingError({
                      message: 'route refresh fixture failure',
                    }),
                  ),
                workspaceRoot: fixture.root,
              },
            ),
            (error) => expect(String(error)).toMatch(/route refresh fixture failure/u),
          );
          yield* Effect.promise(() =>
            stat(
              path.join(fixture.root, 'verticals/inventory-stock/src/routes/[lang]/inventory-stock/orders/page.tsx'),
            ),
          );
          const afterRefreshFailure = yield* snapshotTree(fixture.root);
          const refreshes: string[] = [];
          yield* run(
            fixture,
            scaffoldCommand.microverticalPage,
            [scaffoldFlag.vertical, inventorySlug, '--page', 'orders'],
            (appId) => {
              refreshes.push(appId);
            },
          );
          expect(refreshes).toEqual([inventorySlug]);
          expect(yield* snapshotTree(fixture.root)).toEqual(afterRefreshFailure);
        }),
      );
    }),
  );
});

const runCombinedScenario = (fixture: Fixture) =>
  Effect.gen(function* scenario130() {
    yield* addInventoryItemResourceType(fixture);
    yield* run(fixture, scaffoldCommand.microverticalActionBoundary, [scaffoldFlag.vertical, inventorySlug]);
    yield* run(fixture, scaffoldCommand.externalHttpAdapter, [
      scaffoldFlag.vertical,
      inventorySlug,
      scaffoldFlag.provider,
      'warehouse-api',
      scaffoldFlag.operation,
      'stock-level',
    ]);
    yield* run(fixture, 'action', [
      '--scope',
      'core',
      '--module',
      fixtureName.actionModule,
      '--action',
      'change-tenant-state',
    ]);
    yield* run(fixture, 'action', [scaffoldFlag.vertical, inventorySlug, '--action', fixtureName.action]);
    yield* run(fixture, scaffoldCommand.outboxMessage, [
      scaffoldFlag.vertical,
      inventorySlug,
      '--action',
      fixtureName.action,
      '--topic',
      fixtureName.ordersCreated,
    ]);
    yield* run(fixture, 'policy', ['--scope', 'global', '--policy', fixtureName.policy]);
    yield* run(fixture, 'policy', [
      '--scope',
      'microvertical',
      '--policy',
      'stock-available',
      scaffoldFlag.vertical,
      inventorySlug,
    ]);
    yield* run(fixture, scaffoldCommand.moduleApi, [
      scaffoldFlag.vertical,
      inventorySlug,
      '--name',
      fixtureName.resourceDetail,
    ]);
    yield* run(fixture, scaffoldCommand.searchProvider, [
      scaffoldFlag.vertical,
      inventorySlug,
      '--name',
      fixtureName.inventoryItems,
      scaffoldFlag.resource,
      'item',
    ]);
    yield* run(fixture, 'report', [
      scaffoldFlag.vertical,
      inventorySlug,
      '--name',
      fixtureName.stockLevels,
      scaffoldFlag.resource,
      'item',
    ]);
    yield* run(
      fixture,
      scaffoldCommand.microverticalPage,
      [scaffoldFlag.vertical, inventorySlug, '--page', 'orders'],
      (appId) => expect(appId).toBe(inventorySlug),
    );
    yield* run(fixture, scaffoldCommand.microverticalPage, [
      scaffoldFlag.vertical,
      inventorySlug,
      '--page',
      fixtureName.customerEditPage,
      '--url',
      '/contacts/customers/:id/edit',
    ]);
    return yield* snapshotTree(fixture.root);
  });

/**
 * The generated tree against the real workspace contracts: the fixture links exactly the modules the
 * shipped verticals resolve, so the proof is a real typecheck of every generated file. The caller owns
 * the tree, which lets the one expensive combined build serve both this proof and the determinism pair.
 */
const typecheckGeneratedWorkspace = (fixture: Fixture) =>
  Effect.gen(function* mergedScenario91() {
    yield* run(fixture, scaffoldCommand.outboxWorker, [
      scaffoldFlag.vertical,
      'billing',
      '--worker',
      fixtureName.ordersCreatedLogger,
      scaffoldFlag.producer,
      inventorySlug,
      '--topic',
      fixtureName.ordersCreated,
    ]);
    yield* Effect.promise(() =>
      mkdir(path.join(fixture.root, 'node_modules', '@authzed'), {
        recursive: true,
      }),
    );
    yield* Effect.promise(() =>
      mkdir(path.join(fixture.root, 'node_modules', '@effect'), {
        recursive: true,
      }),
    );
    yield* Effect.promise(() =>
      mkdir(path.join(fixture.root, 'node_modules', '@modern-js'), {
        recursive: true,
      }),
    );
    yield* Effect.promise(() =>
      mkdir(path.join(fixture.root, 'node_modules', '@noble'), {
        recursive: true,
      }),
    );
    yield* Effect.promise(() =>
      mkdir(path.join(fixture.root, 'node_modules', '@types'), {
        recursive: true,
      }),
    );
    yield* Effect.promise(() =>
      mkdir(path.join(fixture.root, 'node_modules', '@techsio'), {
        recursive: true,
      }),
    );
    // Every generated-runtime dependency is linked from the real workspace so the fixture
    // typechecks and runs against the same modules the shipped verticals resolve.
    yield* Effect.all(
      (
        [
          ['packages/core-runtime/node_modules/effect', effectNodeModulePath, 'dir'],
          ['packages/core-runtime/node_modules/@effect/sql-pg', 'node_modules/@effect/sql-pg', 'dir'],
          ['packages/core-runtime/node_modules/@effect/platform-node', 'node_modules/@effect/platform-node', 'dir'],
          ['packages/core-runtime/node_modules/@noble/hashes', 'node_modules/@noble/hashes', 'dir'],
          ['packages/core-runtime/node_modules/@techsio/ui-kit', 'node_modules/@techsio/ui-kit', 'dir'],
          ['apps/shell-super-app/node_modules/jose', 'node_modules/jose', 'dir'],
          ['packages/core-runtime/node_modules/drizzle-orm', 'node_modules/drizzle-orm', 'dir'],
          ['packages/core-runtime/node_modules/dotenv', 'node_modules/dotenv', 'dir'],
          ['packages/core-runtime/node_modules/pg', 'node_modules/pg', 'dir'],
          ['packages/core-runtime/node_modules/@authzed/authzed-node', 'node_modules/@authzed/authzed-node', 'dir'],
          ['apps/shell-super-app/node_modules/@modern-js/plugin-i18n', 'node_modules/@modern-js/plugin-i18n', 'dir'],
          ['apps/shell-super-app/node_modules/@modern-js/plugin-bff', pluginBffNodeModulePath, 'dir'],
          ['apps/shell-super-app/node_modules/@modern-js/bff-effect', bffEffectNodeModulePath, 'dir'],
          ['apps/shell-super-app/node_modules/@types/react', 'node_modules/@types/react', 'dir'],
          ['packages/core-runtime/node_modules/@types/pg', 'node_modules/@types/pg', 'dir'],
          ['node_modules/@types/node', 'node_modules/@types/node', 'dir'],
          ['packages/core-runtime/src/access', 'packages/core-runtime/src/access', 'dir'],
          ['packages/core-runtime/src/actions', 'packages/core-runtime/src/actions', 'dir'],
          ['packages/core-runtime/src/db', 'packages/core-runtime/src/db', 'dir'],
          ['packages/core-runtime/src/generated-reads', 'packages/core-runtime/src/generated-reads', 'dir'],
          ['packages/core-runtime/src/media', 'packages/core-runtime/src/media', 'dir'],
          ['packages/core-runtime/src/observability', 'packages/core-runtime/src/observability', 'dir'],
          ['packages/core-runtime/src/outbox', 'packages/core-runtime/src/outbox', 'dir'],
          ['packages/core-runtime/src/operations', 'packages/core-runtime/src/operations', 'dir'],
          ['packages/core-runtime/src/reads', 'packages/core-runtime/src/reads', 'dir'],
          ['packages/core-runtime/src/resources', 'packages/core-runtime/src/resources', 'dir'],
          ['packages/core-runtime/src/database', 'packages/core-runtime/src/database', 'dir'],
          ['packages/core-runtime/src/environment', 'packages/core-runtime/src/environment', 'dir'],
          ['packages/core-runtime/src/permissions', 'packages/core-runtime/src/permissions', 'dir'],
          ['packages/core-runtime/src/auth', 'packages/core-runtime/src/auth', 'dir'],
          ['packages/core-runtime/src/authorization', 'packages/core-runtime/src/authorization', 'dir'],
          ['packages/core-runtime/src/execution', 'packages/core-runtime/src/execution', 'dir'],
          ['packages/core-runtime/src/sdk', 'packages/core-runtime/src/sdk', 'dir'],
          // Module manifests validate staff search registrations against the Core Search contracts.
          ['packages/core-runtime/src/search', 'packages/core-runtime/src/search', 'dir'],
          ['packages/core-runtime/src/themes', 'packages/core-runtime/src/themes', 'dir'],
          [coreRuntimeModuleEntrypointFile, coreRuntimeModuleEntrypointFile, 'file'],
        ] as const
      ).map(([source, target, kind]) =>
        Effect.promise(() => symlink(path.join(appRoot, source), path.join(fixture.root, target), kind)),
      ),
      { concurrency: 'unbounded' },
    );
    // Every Core module file the generated composition root resolves, read from Core instead of a
    // frozen list: the fixture owns only the generated action catalog and generated core actions.
    const coreModulesRoot = path.join(appRoot, 'packages/core-runtime/src/modules');
    const coreModuleFiles = (yield* Effect.promise(() => readdir(coreModulesRoot, { withFileTypes: true })))
      .filter((entry) => entry.isFile() && entry.name !== 'module-entrypoint.ts')
      .map((entry) => entry.name);
    const coreActionFiles = (yield* Effect.promise(() =>
      readdir(path.join(coreModulesRoot, 'actions'), { withFileTypes: true }),
    ))
      .filter((entry) => entry.isFile() && entry.name !== 'catalog.ts')
      .map((entry) => path.join('actions', entry.name));
    yield* Effect.all(
      [...coreModuleFiles, ...coreActionFiles].map(
        Effect.fn(function* mergedScenario90(moduleFile) {
          return yield* Effect.promise(() =>
            symlink(
              path.join(coreModulesRoot, moduleFile),
              path.join(fixture.root, 'packages/core-runtime/src/modules', moduleFile),
              'file',
            ),
          );
        }),
      ),
      { concurrency: 'unbounded' },
    );
    // The remaining Core directories the linked Core sources import. A directory the fixture already owns keeps its
    // own files and only receives the missing Core files, so generated fixture output never reaches the workspace.
    const coreSourceRoot = path.join(appRoot, 'packages/core-runtime/src');
    for (const directory of LINKED_CORE_SOURCE_DIRECTORIES) {
      const source = path.join(coreSourceRoot, directory);
      const target = path.join(fixture.root, 'packages/core-runtime/src', directory);
      const sourceExists = yield* pathExists(source);
      const targetExists = yield* pathExists(target);
      if (sourceExists && !targetExists) {
        yield* Effect.promise(() => symlink(source, target, 'dir'));
      }
      const entries =
        sourceExists && targetExists
          ? yield* Effect.promise(() => readdir(source, { recursive: true, withFileTypes: true }))
          : [];
      for (const entry of entries) {
        const file = path.relative(source, path.join(entry.parentPath, entry.name));
        if (!entry.isFile() || (yield* pathExists(path.join(target, file)))) {
          continue;
        }
        yield* Effect.promise(() => mkdir(path.dirname(path.join(target, file)), { recursive: true }));
        yield* Effect.promise(() => symlink(path.join(source, file), path.join(target, file), 'file'));
      }
    }
    // Map every @app/core-runtime export exactly as the package declares it, so the fixture cannot drift.
    const coreRuntimeDirectory = path.join(appRoot, path.dirname(path.dirname(coreRuntimeIndexFile)));
    const corePackage = yield* decodeCorePackageExports(
      yield* Effect.promise(() => readFile(path.join(coreRuntimeDirectory, 'package.json'), 'utf-8')),
    );
    const coreRuntimeExportPaths: (readonly [string, readonly string[]])[] = Object.entries(corePackage.exports).map(
      ([subpath, target]) => [
        path.posix.join(corePackage.name, subpath),
        [path.join(coreRuntimeDirectory, declaredNodeTarget(target))],
      ],
    );
    // Core's own `#` package imports use their declared Node or default target, as in the workspace.
    const coreRuntimeImportPaths: (readonly [string, readonly string[]])[] = Object.entries(corePackage.imports).map(
      ([specifier, target]) => [specifier, [path.join(coreRuntimeDirectory, declaredNodeTarget(target))]],
    );
    const coreRuntimePaths = Object.fromEntries([...coreRuntimeExportPaths, ...coreRuntimeImportPaths]);
    const fixtureTsconfig = path.join(fixture.root, 'tsconfig.generated.json');
    yield* Effect.promise(() =>
      writeFile(
        fixtureTsconfig,
        json({
          compilerOptions: {
            allowImportingTsExtensions: true,
            jsx: 'preserve',
            module: 'preserve',
            moduleResolution: 'Bundler',
            noEmit: true,
            paths: {
              ...coreRuntimePaths,
              '@app/gateway-principal-verifier/server': [
                path.join(appRoot, 'packages/gateway-principal-verifier/src/server.ts'),
              ],
              '@app/inventory-stock/outbox/*': ['./verticals/inventory-stock/shared/outbox/*.ts'],
              '@app/shared-contracts': [path.join(appRoot, 'packages/shared-contracts/src/index.ts')],
              '@app/shared-contracts/client-runtime': [
                path.join(appRoot, 'packages/shared-contracts/src/client-runtime.ts'),
              ],
              '@app/shared-contracts/problem-details': [
                path.join(appRoot, 'packages/shared-contracts/src/problem-details.ts'),
              ],
              '@app/shared-contracts/server/effect-bff-runtime': [
                path.join(appRoot, 'packages/shared-contracts/src/effect-bff-runtime.ts'),
              ],
              '@app/shared-contracts/server/sdk-module-call-route': [
                path.join(appRoot, 'packages/shared-contracts/src/sdk-module-call-route.ts'),
              ],
            },
            resolveJsonModule: true,
            skipLibCheck: true,
            strict: true,
            target: 'ESNext',
            types: ['node', 'react'],
          },
          include: [
            modernAppEnvironmentTypes,
            'packages/core-runtime/src/modules/actions/**/*.ts',
            'packages/core-runtime/src/policies/**/*.ts',
            inventoryManifestFile,
            'verticals/inventory-stock/src/actions/**/*.ts',
            'verticals/inventory-stock/src/integrations/**/*.ts',
            'verticals/inventory-stock/shared/outbox/**/*.ts',
            'verticals/billing/src/workers/**/*.ts',
            'verticals/billing/src/worker-host/**/*.ts',
            billingApiIndexFile,
            'verticals/inventory-stock/src/policies/**/*.ts',
            'verticals/inventory-stock/src/routes/**/*.ts',
            'verticals/inventory-stock/src/routes/**/*.tsx',
            'verticals/inventory-stock/src/federation/**/*.tsx',
            'verticals/inventory-stock/src/i18n/**/*.ts',
            'verticals/inventory-stock/api/**/*.ts',
            'verticals/inventory-stock/src/api/**/*.ts',
            'verticals/inventory-stock/shared/apis/**/*.ts',
            'verticals/inventory-stock/src/search/**/*.ts',
            'verticals/inventory-stock/src/reports/**/*.ts',
          ],
        }),
        'utf-8',
      ),
    );

    const result = spawnSync(effectCompilerPath, ['tsrs@7.1.0', '-p', fixtureTsconfig], {
      cwd: fixture.root,
      encoding: 'utf-8',
    });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
  });

it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
  suite.effect(
    'all generators compose deterministically without crossing owner boundaries and the result typechecks',
    Effect.fn(function* scenario131() {
      // The combined scaffold scenario is the most expensive build in this suite, so the determinism
      // pair is the only pair built: the typecheck consumes the second tree after determinism is proven.
      const first = yield* createFixture();
      const second = yield* createFixture();
      yield* Effect.gen(function* useResource3() {
        const billingBefore = Object.fromEntries(
          Object.entries(yield* snapshotTree(first.root)).filter(([file]) => file.startsWith('verticals/billing/')),
        );
        const shellBefore = yield* readFixtureFile(first.root, shellSentinelFile);
        const topologyBefore = yield* readFixtureFile(first.root, topologyFile);
        const firstTree = yield* runCombinedScenario(first);
        const secondTree = yield* runCombinedScenario(second);
        expect(firstTree).toEqual(secondTree);
        const billingAfter = Object.fromEntries(
          Object.entries(firstTree).filter(([file]) => file.startsWith('verticals/billing/')),
        );
        expect(billingAfter).toEqual(billingBefore);
        expect(yield* readFixtureFile(first.root, shellSentinelFile)).toBe(shellBefore);
        expect(yield* readFixtureFile(first.root, topologyFile)).toBe(topologyBefore);
        const combinedSource = Object.values(firstTree).join('\n');
        expect(combinedSource).not.toMatch(/from ['"]\.\.\/\.\.\/billing|fetch\(/u);
        // `second` is byte-identical to `first` above, so typechecking it typechecks the generated tree.
        yield* typecheckGeneratedWorkspace(second);
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* releaseResources3() {
            yield* Effect.promise(() => rm(first.root, { force: true, recursive: true }));
            yield* Effect.promise(() => rm(second.root, { force: true, recursive: true }));
          }),
        ),
      );
    }),
    // Two scaffold builds plus a real typecheck: the sum of what the two separate tests each had.
    { timeout: 240_000 },
  );
});

it('generated fluent slots preserve nested chains beside independent top-level entries', () => {
  const nestedEntry = `.addHttpApi(
  FirstApi,
  (api) => api
    .addGroup(FirstGroup)
    .addGroup(SecondGroup),
)`;
  const neighborEntry = '.addHttpApi(SecondApi)';
  const addedEntry = '.addHttpApi(ThirdApi)';
  const source = `${GOVERNED_HTTP_API_ADDITION_SLOT_START}
${nestedEntry}
${neighborEntry}
${GOVERNED_HTTP_API_ADDITION_SLOT_END}`;
  expect(
    readGeneratedSlotEntries(source, GOVERNED_HTTP_API_ADDITION_SLOT_START, GOVERNED_HTTP_API_ADDITION_SLOT_END),
  ).toEqual([nestedEntry, neighborEntry]);
  const next = insertSortedSlot(
    source,
    GOVERNED_HTTP_API_ADDITION_SLOT_START,
    GOVERNED_HTTP_API_ADDITION_SLOT_END,
    [addedEntry],
    (entry) => entry === nestedEntry || entry === neighborEntry || entry === addedEntry,
  );
  expect(
    readGeneratedSlotEntries(next, GOVERNED_HTTP_API_ADDITION_SLOT_START, GOVERNED_HTTP_API_ADDITION_SLOT_END),
  ).toEqual([nestedEntry, neighborEntry, addedEntry]);
});

for (const protectedEntry of [
  '.addHttpApi(FirstApi) /*\n.addHttpApi(CommentOnly)\n*/',
  '.addHttpApi(FirstApi) // .addHttpApi(CommentOnly)',
  '.addHttpApi(`text )\n.addHttpApi(StringOnly)\n(`)',
  '.addHttpApi("text )", \'text ]\', /* ) ] }\n.addGroup(CommentOnly)\n*/ FirstApi)',
]) {
  it(`generated fluent slots shield protected text in ${protectedEntry}`, () => {
    const source = `${GOVERNED_HTTP_API_ADDITION_SLOT_START}
${protectedEntry}
.addHttpApi(SecondApi)
${GOVERNED_HTTP_API_ADDITION_SLOT_END}`;
    expect(
      readGeneratedSlotEntries(source, GOVERNED_HTTP_API_ADDITION_SLOT_START, GOVERNED_HTTP_API_ADDITION_SLOT_END),
    ).toEqual([protectedEntry, '.addHttpApi(SecondApi)']);
  });
}

it('generated fluent slots preserve terminated statements and reset tail boundaries', () => {
  const statement = '.addHttpApi(StatementApi)\n.addHttpApi(StatementNeighbor);';
  const tailEntries = ['.addHttpApi(TailApi)', '.addHttpApi(TailNeighbor)'];
  const source = `${GOVERNED_HTTP_API_ADDITION_SLOT_START}
${statement}
${tailEntries.join('\n')}
${GOVERNED_HTTP_API_ADDITION_SLOT_END}`;
  expect(
    readGeneratedSlotEntries(source, GOVERNED_HTTP_API_ADDITION_SLOT_START, GOVERNED_HTTP_API_ADDITION_SLOT_END),
  ).toEqual([statement, ...tailEntries]);
});

it('generated fluent slots preserve nonfluent multiline statement continuations', () => {
  const entries = ['const api = FirstApi\n  .addGroup(FirstGroup);', 'SecondApi,'];
  const source = `${GOVERNED_HTTP_API_ADDITION_SLOT_START}
${entries.join('\n')}
${GOVERNED_HTTP_API_ADDITION_SLOT_END}`;
  expect(
    readGeneratedSlotEntries(source, GOVERNED_HTTP_API_ADDITION_SLOT_START, GOVERNED_HTTP_API_ADDITION_SLOT_END),
  ).toEqual(entries);
});

for (const incompleteEntry of [
  '.addHttpApi(FirstApi',
  '.addHttpApi(FirstApi))',
  '.addHttpApi(FirstApi)\n.addHttpApi(SecondApi',
  '.addHttpApi("FirstApi)',
  '.addHttpApi(FirstApi) /* unclosed',
  'const api = FirstApi\n.addGroup(FirstGroup)',
]) {
  it(`generated fluent slots reject incomplete or unbalanced syntax in ${incompleteEntry}`, () => {
    const source = `${GOVERNED_HTTP_API_ADDITION_SLOT_START}
${incompleteEntry}
${GOVERNED_HTTP_API_ADDITION_SLOT_END}`;
    expect(() =>
      readGeneratedSlotEntries(source, GOVERNED_HTTP_API_ADDITION_SLOT_START, GOVERNED_HTTP_API_ADDITION_SLOT_END),
    ).toThrow(/generated owner slot contains unsupported developer content/u);
  });
}

it('generated fluent slots preserve multiline call entries', () => {
  const source = `${GOVERNED_HTTP_API_ADDITION_SLOT_START}
  .addHttpApi(
    FirstApi,
  )
  .addHttpApi(SecondApi)
  ${GOVERNED_HTTP_API_ADDITION_SLOT_END}`;
  const next = insertSortedSlot(
    source,
    GOVERNED_HTTP_API_ADDITION_SLOT_START,
    GOVERNED_HTTP_API_ADDITION_SLOT_END,
    ['.addHttpApi(ThirdApi)'],
    (entry) => entry.startsWith('.addHttpApi(') && entry.endsWith(')'),
  );
  const entries = readGeneratedSlotEntries(
    next,
    GOVERNED_HTTP_API_ADDITION_SLOT_START,
    GOVERNED_HTTP_API_ADDITION_SLOT_END,
  );
  expect(entries).toHaveLength(3);
  expect(entries[0] ?? '').toMatch(/FirstApi/u);
});

it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
  for (const [start, end] of [
    [GOVERNED_HTTP_HANDLER_SUPPORT_IMPORT_SLOT_START, GOVERNED_HTTP_HANDLER_SUPPORT_IMPORT_SLOT_END],
    [GOVERNED_HTTP_HANDLER_SUPPORT_LAYER_SLOT_START, GOVERNED_HTTP_HANDLER_SUPPORT_LAYER_SLOT_END],
  ] as const) {
    suite.effect(
      `governed generation accepts the independent support slot without ${start}`,
      Effect.fn(function* mergedScenario95() {
        yield* withFixture(
          Effect.fn(function* mergedScenario94(fixture) {
            const rootPath = path.join(fixture.root, inventoryHandlerRootFile);
            const source = yield* Effect.promise(() => readFile(rootPath, 'utf-8'));
            expect(source.includes(start)).toBeTruthy();
            yield* Effect.promise(() => writeFile(rootPath, source.replace(start, '').replace(end, ''), 'utf-8'));
            yield* run(fixture, scaffoldCommand.moduleApi, [
              scaffoldFlag.vertical,
              inventorySlug,
              '--name',
              fixtureName.resourceDetail,
            ]);
            const generated = yield* Effect.promise(() => readFile(rootPath, 'utf-8'));
            expect(generated).toMatch(/resourceDetailReadApiLive/u);
          }),
        );
      }),
    );
  }
});

const redemptionModule = './auth/gateway-assertion-redemption.ts';
const readRedemptionTestSupportEntries = (source: string) =>
  readGeneratedSlotEntries(
    source,
    GOVERNED_HTTP_HANDLER_SUPPORT_IMPORT_SLOT_START,
    GOVERNED_HTTP_HANDLER_SUPPORT_IMPORT_SLOT_END,
  );
const redemptionTestModuleArgs = (name: string) => [scaffoldFlag.vertical, inventorySlug, '--name', name];

const redemptionSupportImportOrderCase = Effect.fn(function* redemptionSupportImportOrder() {
  yield* withFixture(
    Effect.fn(function* checkRedemptionSupportImports(fixture) {
      const rootPath = path.join(fixture.root, inventoryHandlerRootFile);
      const readRoot = () => Effect.promise(() => readFile(rootPath, 'utf-8'));
      const writeRoot = (source: string) => Effect.promise(() => writeFile(rootPath, source, 'utf-8'));
      yield* run(fixture, scaffoldCommand.moduleApi, redemptionTestModuleArgs(fixtureName.resourceDetail));
      const source = yield* readRoot();
      const database = 'GatewayAssertionRedemptionDatabaseLive';
      const alias = 'GovernedGatewayAssertionRedemptionLive';
      const live = `GatewayAssertionRedemptionLive as ${alias}`;
      const single = `import { ${live} } from '${redemptionModule}';`;
      const pgClient = 'gatewayAssertionRedemptionPgClient';
      const triple = (first: string, second: string, third: string) =>
        `import {\n  ${first},\n  ${second},\n  ${third},\n} from '${redemptionModule}';`;
      const databaseFirst = triple(database, live, pgClient);
      const databaseFirstRoot = source.replace(single, databaseFirst);
      yield* writeRoot(databaseFirstRoot);
      const databaseLine = `${database},`;
      const invalidImports = [
        databaseFirst.replace(alias, 'OtherGatewayAssertionRedemptionLive'),
        databaseFirst.replace(database, `${database} as RedemptionDatabaseLive`),
        databaseFirst.replace(databaseLine, `${databaseLine}\n  ${database},`),
        databaseFirst.replace(redemptionModule, './auth/other-redemption.ts'),
        `${databaseFirst}\n${single}`,
      ];
      yield* Effect.all(
        invalidImports.map((invalid) =>
          writeRoot(databaseFirstRoot.replace(databaseFirst, invalid)).pipe(
            Effect.andThen(
              assertScaffoldRefused(
                fixture,
                scaffoldCommand.moduleApi,
                redemptionTestModuleArgs(fixtureName.stockLevels),
                /unsupported developer content/u,
              ),
            ),
            Effect.andThen(writeRoot(databaseFirstRoot)),
          ),
        ),
        { concurrency: 1, discard: true },
      );
      yield* run(fixture, scaffoldCommand.moduleApi, redemptionTestModuleArgs(fixtureName.stockLevels));
      const stockLevelsRoot = yield* readRoot();
      const entries = readRedemptionTestSupportEntries(stockLevelsRoot);
      expect(entries).toHaveLength(2);
      expect(entries.filter((entry) => entry.includes(redemptionModule))).toEqual([databaseFirst]);
      expect(stockLevelsRoot).toMatch(/stockLevelsReadApiLive/u);

      const liveFirstRoot = stockLevelsRoot.replace(databaseFirst, triple(live, database, pgClient));
      yield* writeRoot(liveFirstRoot);
      yield* run(fixture, scaffoldCommand.moduleApi, redemptionTestModuleArgs(fixtureName.inventoryItems));
      expect(readRedemptionTestSupportEntries(yield* readRoot())).toEqual(
        readRedemptionTestSupportEntries(liveFirstRoot),
      );
    }),
  );
});

it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
  suite.effect(
    'governed generation preserves either redemption support import order and rejects unsupported bindings',
    redemptionSupportImportOrderCase,
  );

  suite.effect(
    'Action identity boundary rejects an owned file without the authentication adapter',
    Effect.fn(function* mergedScenario98() {
      yield* withFixture(
        Effect.fn(function* mergedScenario97(fixture) {
          yield* run(fixture, scaffoldCommand.microverticalActionBoundary, [scaffoldFlag.vertical, inventorySlug]);
          const serverPath = path.join(fixture.root, inventoryActionPrincipalFile);
          const source = yield* Effect.promise(() => readFile(serverPath, 'utf-8'));
          yield* Effect.promise(() =>
            writeFile(
              serverPath,
              source.replaceAll('authenticateOperationPrincipal', 'removedAuthenticationAdapter'),
              'utf-8',
            ),
          );
          yield* assertScaffoldRefused(
            fixture,
            scaffoldCommand.microverticalActionBoundary,
            [scaffoldFlag.vertical, inventorySlug],
            /refusing|owned|boundary/u,
          );
        }),
      );
    }),
  );
});

it.live(
  'local immutable governed support layers stay bound to the actual Symmy owner runtime',
  Effect.fn(function* localSymmyGovernedSupport() {
    const shared = yield* Effect.promise(() => readFile(path.join(appRoot, SYMMY_CONTRACT_PATH), 'utf-8'));
    const handler = yield* Effect.promise(() => readFile(path.join(appRoot, SYMMY_HANDLER_PATH), 'utf-8'));
    expect(handler).toContain(LOCAL_GOVERNED_SUPPORT_DECLARATION);
    // Symmy's root binds its backend-only registration (2cd79df987), proved with its owner context.
    const symmyContext = { ownerPath: 'verticals/symmy-integration', sources: new Map<string, string>() };
    expect(hasValidGovernedHttpCompositionRoot(shared, handler, symmyContext)).toBe(true);
    const start = handler.indexOf(LOCAL_GOVERNED_SUPPORT_DECLARATION);
    const end = handler.indexOf('\nconst symmyIntegrationReadinessLayer', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const detached = `${handler.slice(0, start)}function detachedSupport() {\n${handler.slice(start, end)}\n}\n${handler.slice(end)}`;
    const variants = [
      handler.replace(LOCAL_GOVERNED_SUPPORT_DECLARATION, 'let governedReadApiHandlersLive ='),
      `${handler}\nconst governedReadApiHandlersLive = Layer.empty;\n`,
      handler.replace('handlers: apiHandlersLive', 'handlers: Layer.empty'),
      handler.replace(
        'symmyIntegrationReadinessLayer, governedReadApiHandlersLive',
        'symmyIntegrationReadinessLayer, Layer.empty',
      ),
      detached,
    ];
    for (const variant of variants) {
      expect(variant).not.toBe(handler);
      expect(hasValidGovernedHttpCompositionRoot(shared, variant, symmyContext)).toBe(false);
    }
  }),
);

it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
  suite.effect(
    'module API scaffolding accepts local generated support layer declarations',
    Effect.fn(function* scaffoldLocalGovernedSupport() {
      yield* withFixture(
        Effect.fn(function* localGovernedSupportFixture(fixture) {
          const file = path.join(fixture.root, inventoryHandlerRootFile);
          const handler = yield* Effect.promise(() => readFile(file, 'utf-8'));
          expect(handler).toContain(EXPORTED_GOVERNED_SUPPORT_DECLARATION);
          const local = handler.replace(EXPORTED_GOVERNED_SUPPORT_DECLARATION, LOCAL_GOVERNED_SUPPORT_DECLARATION);
          yield* Effect.promise(() => writeFile(file, local, 'utf-8'));
          yield* run(fixture, scaffoldCommand.moduleApi, [
            scaffoldFlag.vertical,
            inventorySlug,
            '--name',
            fixtureName.resourceDetail,
            '--authorization',
            'protected',
          ]);
          const generated = yield* Effect.promise(() => readFile(file, 'utf-8'));
          const shared = yield* readFixtureFile(fixture.root, inventorySharedApiFile);
          expect(generated).toContain(LOCAL_GOVERNED_SUPPORT_DECLARATION);
          expect(generated).not.toContain(EXPORTED_GOVERNED_SUPPORT_DECLARATION);
          expect(generated).toContain('resourceDetailReadApiLive');
          expect(hasValidGovernedHttpCompositionRoot(shared, generated)).toBe(true);
        }),
      );
    }),
  );
});

it.live(
  'typed injected governed runtime stays bound to the exported owner composition',
  Effect.fn(function* mergedScenario99() {
    const shared = yield* Effect.promise(() => readFile(path.join(appRoot, partyGovernedContractPath), 'utf-8'));
    const handler = yield* Effect.promise(() => readFile(path.join(appRoot, partyGovernedHandlerPath), 'utf-8'));
    expect(hasValidGovernedHttpCompositionRoot(shared, handler)).toBe(true);
    const typedShared = shared.replace(
      'export const partyRegistryApi = HttpApi.make(',
      'export const partyRegistryApi: PartyRegistryApi = HttpApi.make(',
    );
    expect(typedShared).not.toBe(shared);
    expect(hasValidGovernedHttpCompositionRoot(typedShared, handler)).toBe(true);
    const typedHandler = handler.replace(
      'const apiRuntime: PartyRegistryApiRuntime = makePartyRegistryApiRuntime(',
      'const apiRuntime: EffectBffDefinition<typeof partyRegistryApi> & EffectBffRuntime<typeof partyRegistryApi> = makePartyRegistryApiRuntime(',
    );
    expect(typedHandler).not.toBe(handler);
    expect(hasValidGovernedHttpCompositionRoot(shared, typedHandler)).toBe(true);
    expect(
      hasValidGovernedHttpCompositionRoot(
        shared,
        typedHandler.replace(DEFAULT_RUNTIME_EXPORT, UNRELATED_RUNTIME_EXPORT),
      ),
    ).toBe(false);
    expect(
      hasValidGovernedHttpCompositionRoot(
        shared,
        handler.replace(/readRuntime: Layer\.Layer<\s*ReadRuntime,/u, 'readRuntime: Layer.Layer<UnrelatedRuntime,'),
      ),
    ).toBe(false);
    expect(
      hasValidGovernedHttpCompositionRoot(
        shared,
        handler.replace('handlers: resolvedApiHandlersLive', 'handlers: Layer.empty'),
      ),
    ).toBe(false);
    expect(
      hasValidGovernedHttpCompositionRoot(shared, handler.replace('api: partyRegistryApi,', 'api: unrelatedApi,')),
    ).toBe(false);
    expect(
      hasValidGovernedHttpCompositionRoot(shared, handler.replace(DEFAULT_RUNTIME_EXPORT, UNRELATED_RUNTIME_EXPORT)),
    ).toBe(false);
  }),
);

it.live(
  'canonical Crypto merge preserves the actual Privacy injected read capability',
  Effect.fn(function* cryptoMergedPrivacyRuntime() {
    const { accepts: hasPrivacyRuntimeRoot } = yield* readPrivacyRootProof();
    const shared = yield* Effect.promise(() => readFile(path.join(appRoot, PRIVACY_CONTRACT_PATH), 'utf-8'));
    const handler = yield* Effect.promise(() => readFile(path.join(appRoot, PRIVACY_HANDLER_PATH), 'utf-8'));
    expect(handler).toContain(PRIVACY_CRYPTO_READ_MERGE);
    expect(hasPrivacyRuntimeRoot(shared, handler)).toBe(true);
    const quoted = handler.replace(
      PRIVACY_CRYPTO_READ_MERGE,
      `${PRIVACY_CRYPTO_READ_MERGE}\n  const displayLabel = 'Layer';`,
    );
    expect(quoted).not.toBe(handler);
    expect(hasPrivacyRuntimeRoot(shared, quoted)).toBe(true);
    const renamed = handler.replaceAll(/\breadRuntimeLive\b/gu, 'injectedOwnerRead');
    expect(renamed).not.toBe(handler);
    expect(hasPrivacyRuntimeRoot(shared, renamed)).toBe(true);
  }),
);

it.live(
  "owner context admits only that owner's own backend-only registration in the Privacy runtime",
  Effect.fn(function* privacyBackendRegistrationBinding() {
    const { accepts, context } = yield* readPrivacyRootProof();
    const shared = yield* Effect.promise(() => readFile(path.join(appRoot, PRIVACY_CONTRACT_PATH), 'utf-8'));
    const handler = yield* Effect.promise(() => readFile(path.join(appRoot, PRIVACY_HANDLER_PATH), 'utf-8'));
    const binding =
      "import { privacyBackendRegistration as privacyRegistration } from '../vertical.runtime-declaration.ts';";
    expect(handler).toContain(binding);
    expect(accepts(shared, handler)).toBe(true);
    for (const forged of [
      "import { privacyBackendRegistration as privacyRegistration } from '../vertical.registration.ts';",
      "import { partyRegistryBackendRegistration as privacyRegistration } from '../vertical.runtime-declaration.ts';",
      "import { privacyBackendRegistration as privacyRegistration } from '../foreign/vertical.runtime-declaration.ts';",
      "import { privacyBackendRegistration as privacyRegistration } from './vertical.runtime-declaration.ts';",
      "import { privacyRuntimeDeclaration as privacyRegistration } from '../vertical.runtime-declaration.ts';",
    ]) {
      expect(accepts(shared, handler.replace(binding, forged)), forged).toBe(false);
    }
    // Another owner's context never admits Privacy's backend registration.
    expect(
      hasValidGovernedHttpCompositionRoot(shared, handler, { ...context, ownerPath: 'verticals/party-registry' }),
    ).toBe(false);
  }),
);

it.live(
  'configured owner redemption remains bound to the actual Privacy runtime',
  Effect.fn(function* configuredPrivacyRedemptionRuntime() {
    const { accepts: hasPrivacyRuntimeRoot } = yield* readPrivacyRootProof();
    const shared = yield* Effect.promise(() => readFile(path.join(appRoot, PRIVACY_CONTRACT_PATH), 'utf-8'));
    const handler = yield* Effect.promise(() => readFile(path.join(appRoot, PRIVACY_HANDLER_PATH), 'utf-8'));
    expect(hasPrivacyRuntimeRoot(shared, handler)).toBe(true);
    const variants = [
      [
        'GatewayAssertionRedemptionDatabaseLive,',
        'CounterfeitRedemptionDatabaseLive as GatewayAssertionRedemptionDatabaseLive,',
      ],
      ['gatewayAssertionRedemptionPgClient', 'counterfeitPgClient as gatewayAssertionRedemptionPgClient'],
      ["from '@effect/sql-pg'", "from './counterfeit-pg.ts'"],
      ["from 'effect/reactivity'", "from './counterfeit-reactivity.ts'"],
      [
        'GatewayAssertionRedemptionLive as GovernedGatewayAssertionRedemptionLive',
        'CounterfeitRedemptionLive as GovernedGatewayAssertionRedemptionLive',
      ],
      ['Layer.provide(redemptionDatabaseLive)', 'Layer.provide(Layer.empty)'],
      ['PgClient.layerFrom(gatewayAssertionRedemptionPgClient)', 'PgClient.layerFrom(foreignPgClient)'],
      ['Layer.provide(Reactivity.layer)', 'Layer.provide(foreignReactivity)'],
      ['Layer.Error<typeof configuredGatewayAssertionRedemptionLive>', 'Layer.Error<typeof foreignRedemptionLive>'],
      ['const configuredGatewayAssertionRedemptionLive =', 'let configuredGatewayAssertionRedemptionLive ='],
      ['const redemptionDatabaseLive =', 'let redemptionDatabaseLive ='],
    ] as const;
    for (const [before, after] of variants) {
      expect(handler).toContain(before);
      expect(hasPrivacyRuntimeRoot(shared, handler.replace(before, after)), after).toBe(false);
    }
    for (const binding of [
      'configuredGatewayAssertionRedemptionLive',
      'redemptionDatabaseLive',
      'GovernedGatewayAssertionRedemptionLive',
      'GatewayAssertionRedemptionDatabaseLive',
      'gatewayAssertionRedemptionPgClient',
      'PgClient',
      'Reactivity',
      'DatabaseConfigLive',
    ]) {
      expect(hasPrivacyRuntimeRoot(shared, `${handler}\nmutate(${binding});`), binding).toBe(false);
    }
  }),
);

it.live(
  'configured redemption rejects alternate imported authority aliases and forged owner delegation',
  Effect.fn(function* configuredRedemptionImportCustody() {
    const { accepts, context } = yield* readPrivacyRootProof();
    const shared = yield* Effect.promise(() => readFile(path.join(appRoot, PRIVACY_CONTRACT_PATH), 'utf-8'));
    const handler = yield* Effect.promise(() => readFile(path.join(appRoot, PRIVACY_HANDLER_PATH), 'utf-8'));
    expect(accepts(shared, handler)).toBe(true);
    for (const [modulePath, imported] of [
      ['@effect/sql-pg', 'PgClient'],
      ['effect/reactivity', 'Reactivity'],
      ['@effect/sql-pg/PgClient', 'layerFrom'],
      ['effect/reactivity/Reactivity', 'layer'],
      ['@app/core-runtime', 'DatabaseConfigLive'],
      [redemptionModule, 'GatewayAssertionRedemptionDatabaseLive'],
      [redemptionModule, 'gatewayAssertionRedemptionPgClient'],
      ['../src/auth/gateway-assertion-redemption-runtime.ts', 'GatewayAssertionRedemptionDatabaseLive'],
      ['../src/auth/gateway-assertion-redemption-runtime.ts', 'gatewayAssertionRedemptionPgClient'],
    ]) {
      for (const extra of [
        `import { ${imported} as AlternateAuthority } from '${modulePath}';\nmutate(AlternateAuthority);`,
        `import * as AlternateAuthorityModule from '${modulePath}';\nmutate(AlternateAuthorityModule['${imported}']);`,
      ]) {
        expect(accepts(shared, `${handler}\n${extra}`), extra).toBe(false);
      }
    }
    expect(
      accepts(
        shared,
        `${handler}\nimport type { PgClient as ErasedClient } from '@effect/sql-pg';\ntype Client = typeof ErasedClient;`,
      ),
    ).toBe(true);
    expect(hasValidGovernedHttpCompositionRoot(shared, handler)).toBe(false);
    const facadeFile = `${context.ownerPath}/api/auth/gateway-assertion-redemption.ts`;
    const facade = context.sources.get(facadeFile) ?? '';
    const target = governedRedemptionRuntimeTarget(facade, context.ownerPath);
    expect(target).toBeDefined();
    for (const invalidFacade of [
      `${facade}\nexport const extraRuntime = true;`,
      facade.replace('GatewayAssertionRedemptionLive', 'CounterfeitRedemption as GatewayAssertionRedemptionLive'),
      facade.replace('../../src/', '../../../foreign/src/'),
    ]) {
      expect(invalidFacade).not.toBe(facade);
      expect(
        hasValidGovernedHttpCompositionRoot(shared, handler, {
          ...context,
          sources: new Map([...context.sources, [facadeFile, invalidFacade]]),
        }),
      ).toBe(false);
    }
    if (target !== undefined) {
      const implementation = context.sources.get(target) ?? '';
      const mutable = implementation.replace(
        'export const GatewayAssertionRedemptionDatabaseLive',
        'export let GatewayAssertionRedemptionDatabaseLive',
      );
      expect(mutable).not.toBe(implementation);
      expect(
        hasValidGovernedHttpCompositionRoot(shared, handler, {
          ...context,
          sources: new Map([...context.sources, [target, mutable]]),
        }),
      ).toBe(false);
    }
  }),
);

it.live(
  'canonical Crypto merge rejects counterfeit capability identities and escaped mutations',
  Effect.fn(function* cryptoMergedPrivacyIdentityGuards() {
    const { accepts: hasPrivacyRuntimeRoot } = yield* readPrivacyRootProof();
    const shared = yield* Effect.promise(() => readFile(path.join(appRoot, PRIVACY_CONTRACT_PATH), 'utf-8'));
    const handler = yield* Effect.promise(() => readFile(path.join(appRoot, PRIVACY_HANDLER_PATH), 'utf-8'));
    expect(hasPrivacyRuntimeRoot(shared, handler)).toBe(true);
    const tuple = 'const [readRuntimeLive, actionRuntimeLive, gatewayAssertionRedemption] = args;';
    const merge = PRIVACY_CRYPTO_READ_MERGE;
    const mutations: readonly (readonly [string, string])[] = [
      [
        "import type { ActionRuntime, GatewayAssertionRedemptionService, ReadRuntime } from '@app/core-runtime';",
        "import type { ActionRuntime, GatewayAssertionRedemptionService, ReadRuntime } from './counterfeit-core.ts';",
      ],
      [
        "import type { ActionRuntime, GatewayAssertionRedemptionService, ReadRuntime } from '@app/core-runtime';",
        "import type { ActionRuntime, GatewayAssertionRedemptionService } from '@app/core-runtime';",
      ],
      [
        'type PrivacyApiRuntimeArguments = readonly [',
        'type ReadRuntime = unknown;\ntype PrivacyApiRuntimeArguments = readonly [',
      ],
      ['readRuntime: Layer.Layer<ReadRuntime,', 'readRuntime: Layer.Layer<ActionRuntime,'],
      [
        'type PrivacyApiRuntimeArguments = readonly [',
        'interface PrivacyApiRuntimeArguments {}\ntype PrivacyApiRuntimeArguments = readonly [',
      ],
      [tuple, `${tuple}\n  const [decoyRead] = args;`],
      [tuple, `args[0] = Layer.empty;\n  ${tuple}`],
      [tuple, `${tuple}\n  mutate(args);`],
      [tuple, `${tuple}\n  readRuntimeLive = actionRuntimeLive;`],
      [tuple, `${tuple}\n  mutate(readRuntimeLive);`],
      [tuple, `${tuple}\n  const alias = readRuntimeLive; mutate(alias);`],
      [merge, merge.replace(INJECTED_READ_MERGE_SUFFIX, 'actionRuntimeLive);')],
      [merge, merge.replace(INJECTED_READ_MERGE_SUFFIX, 'unrelatedRead);')],
      [merge, merge.replace(INJECTED_READ_MERGE_SUFFIX, 'readRuntimeLive, otherLayer);')],
      [merge, 'const governedReadRuntimeLive = opaque(readRuntimeLive);'],
      [merge, 'const governedReadRuntimeLive = Layer.empty.pipe(Layer.provide(readRuntimeLive));'],
      [merge, merge.replace('Layer.merge(', "Layer['merge'](")],
      ['Layer.effect(Tracer.Tracer, Tracer.Tracer)', 'Layer.effect(Tracer.Tracer, otherTracer)'],
      ['Layer.effect(Tracer.Tracer, Tracer.Tracer)', 'Layer.effect(ReadRuntime, Tracer.Tracer)'],
      ['References, Tracer, Logger', 'References, Counterfeit as Tracer, Logger'],
      [merge, merge.replace('Layer.merge(', 'Layer?.merge(')],
      [merge, merge.replace('nodeCryptoLayer', "cryptoModule['layer']")],
      [merge, merge.replace('nodeCryptoLayer', 'cryptoModule?.layer')],
      [merge, `${merge}\n  ${merge}`],
      [merge, `function decoy() { ${merge} }`],
      [CRYPTO_LAYER_IMPORT, "import { layer as nodeCryptoLayer } from './counterfeit-crypto.ts';"],
      [CRYPTO_LAYER_IMPORT, "import { other as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';"],
      ["from '@modern-js/bff-effect/effect-edge';", "from './counterfeit-effect-edge.ts';"],
      [tuple, `${tuple}\n  const Layer = counterfeitLayer;`],
      [tuple, `${tuple}\n  const nodeCryptoLayer = counterfeitCrypto;`],
      [tuple, `${tuple}\n  const shadow = (Layer) => Layer;`],
      [tuple, `${tuple}\n  const shadow = (nodeCryptoLayer) => nodeCryptoLayer;`],
      [tuple, `${tuple}\n  const shadow = (ReadRuntime) => ReadRuntime;`],
      [merge, `${merge}\n  nodeCryptoLayer = evil;`],
      [merge, `${merge}\n  const displayLabel = 'Layer';\n  nodeCryptoLayer = evil;`],
      [merge, `${merge}\n  nodeCryptoLayer['service'] = evil;`],
      [merge, `${merge}\n  delete nodeCryptoLayer.service;`],
      [merge, `${merge}\n  nodeCryptoLayer.count++;`],
      [merge, `${merge}\n  Object.assign(nodeCryptoLayer, evil);`],
      [merge, `${merge}\n  Reflect.set(nodeCryptoLayer, 'service', evil);`],
      [merge, `${merge}\n  mutate(nodeCryptoLayer);`],
      [merge, `${merge}\n  const crypto = nodeCryptoLayer; mutate(crypto);`],
      [merge, `${merge}\n  const cryptoOwner = { nodeCryptoLayer }; mutate(cryptoOwner);`],
      [merge, `${merge}\n  Layer.merge = evil;`],
      [merge, `${merge}\n  Reflect.set(Layer, 'merge', evil);`],
      [merge, `${merge}\n  const merger = Layer.merge; mutate(merger);`],
      [merge, `${merge}\n  mutate(Layer.merge);`],
      [merge, `${merge}\n  foreign.Layer.merge(nodeCryptoLayer, other);`],
      [merge, `${merge}\n  const alias = governedReadRuntimeLive; mutate(alias);`],
      [merge, `${merge}\n  mutate(governedReadRuntimeLive);`],
      ["'./auth/gateway-assertion-redemption.ts'", "'./auth/counterfeit-redemption.ts'"],
      [
        'GatewayAssertionRedemptionLive as GovernedGatewayAssertionRedemptionLive',
        'CounterfeitRedemptionLive as GovernedGatewayAssertionRedemptionLive',
      ],
      [tuple, `${tuple}\n  const GovernedGatewayAssertionRedemptionLive = counterfeit;`],
      [tuple, `${tuple}\n  GovernedGatewayAssertionRedemptionLive = counterfeit;`],
      [tuple, `${tuple}\n  mutate(GovernedGatewayAssertionRedemptionLive);`],
      [tuple, `${tuple}\n  const alias = GovernedGatewayAssertionRedemptionLive; mutate(alias);`],
      [
        'ActionRuntime, GatewayAssertionRedemptionService, ReadRuntime',
        'ActionRuntime, CounterfeitRedemptionService as GatewayAssertionRedemptionService, ReadRuntime',
      ],

      [merge, `${merge}\n  governedReadRuntimeLive['service'] = evil;`],
    ];
    for (const [before, after] of mutations) {
      expect(handler).toContain(before);
      const changed = handler.replace(before, after);
      expect(changed).not.toBe(handler);
      expect(hasPrivacyRuntimeRoot(shared, changed), after).toBe(false);
    }
  }),
);

it.live(
  'canonical Crypto merge requires the executed factory and dominant mounted output',
  Effect.fn(function* cryptoMergedPrivacyRootGuards() {
    const { accepts: hasPrivacyRuntimeRoot } = yield* readPrivacyRootProof();
    const shared = yield* Effect.promise(() => readFile(path.join(appRoot, PRIVACY_CONTRACT_PATH), 'utf-8'));
    const handler = yield* Effect.promise(() => readFile(path.join(appRoot, PRIVACY_HANDLER_PATH), 'utf-8'));
    expect(hasPrivacyRuntimeRoot(shared, handler)).toBe(true);
    const tuple = 'const [readRuntimeLive, actionRuntimeLive, gatewayAssertionRedemption] = args;';
    const merge = PRIVACY_CRYPTO_READ_MERGE;
    const mutations: readonly (readonly [string, string])[] = [
      [DEFAULT_RUNTIME_EXPORT, UNRELATED_RUNTIME_EXPORT],
      ['const apiRuntime = makePrivacyApiRuntime(', 'const apiRuntime = makeOtherApiRuntime('],
      ['  productionReadRuntimeLive,\n  productionActionRuntimeLive,', '  productionActionRuntimeLive,'],
      [
        '  productionReadRuntimeLive,\n  productionActionRuntimeLive,',
        '  ...unknownArgs,\n  productionActionRuntimeLive,',
      ],
      ['const apiRuntime = makePrivacyApiRuntime(', 'const apiRuntime = choose ? makePrivacyApiRuntime('],
      [
        DEFAULT_RUNTIME_EXPORT,
        'makePrivacyApiRuntime(productionReadRuntimeLive, productionActionRuntimeLive, GovernedGatewayAssertionRedemptionLive);\nexport default apiRuntime;',
      ],
      [tuple, `if (condition) return unrelatedRuntime;\n  ${tuple}`],
      [tuple, `if (condition) { return unrelatedRuntime; }\n  ${tuple}`],
      [merge, `if (condition) { ${merge} }`],
      [merge, `${merge}\n  const [governedReadRuntimeLive] = otherArgs;`],
      ['api: privacyApi,', 'api: unrelatedApi,'],
      [ASSEMBLED_HANDLER_PROPERTY, EMPTY_HANDLER_PROPERTY],
      [ASSEMBLED_HANDLER_PROPERTY, 'handlers: unrelatedHandlers,'],
      [ASSEMBLED_HANDLER_PROPERTY, 'handlers: privacyReadinessLayer.pipe(Layer.provide(apiHandlersLive)),'],
      [ASSEMBLER_MODULE, COUNTERFEIT_ASSEMBLER_MODULE],
      [
        '// <generated-governed-http-handler-layers>',
        '// <generated-governed-http-handler-layers>\n// <generated-governed-http-handler-layers>',
      ],
      [ASSEMBLED_HANDLER_DECLARATION, 'function dead() { const apiHandlersLive = Layer.mergeAll('],
      [ASSEMBLED_HANDLER_DECLARATION, 'const apiHandlersLive = unrelatedLayer;\nconst unmounted = Layer.mergeAll('],
    ];
    for (const [before, after] of mutations) {
      expect(handler).toContain(before);
      const changed = handler.replace(before, after);
      expect(changed).not.toBe(handler);
      expect(hasPrivacyRuntimeRoot(shared, changed), after).toBe(false);
    }
    const legacyDecoy =
      '\nconst readRuntimeLive = ReadRuntimeLive.pipe(Layer.provide(readRuntimeDependenciesLive));\nconst governedReadRuntimeLive = readRuntimeLive;\n';
    for (const replacement of [tuple.replace('const [', 'let ['), '', 'let readRuntimeLive = unknownRead;']) {
      expect(handler).toContain(tuple);
      const changed = handler.replace(tuple, replacement) + legacyDecoy;
      expect(changed).not.toBe(handler);
      expect(hasPrivacyRuntimeRoot(shared, changed), replacement).toBe(false);
    }
    expect(shared).toContain('// <generated-governed-http-api-additions>');
    const decoyShared = shared.replace(
      '// <generated-governed-http-api-additions>',
      "// const decoy = '// <generated-governed-http-api-additions>';\n// <generated-governed-http-api-additions>",
    );
    expect(decoyShared).not.toBe(shared);
    expect(hasPrivacyRuntimeRoot(decoyShared, handler)).toBe(false);
  }),
);

it.live(
  'typed governed runtime factory stays bound to the actual Party owner composition',
  Effect.fn(function* typedGovernedRuntimeFactory() {
    const shared = yield* Effect.promise(() => readFile(path.join(appRoot, partyGovernedContractPath), 'utf-8'));
    const handler = yield* Effect.promise(() => readFile(path.join(appRoot, partyGovernedHandlerPath), 'utf-8'));
    expect(handler).toContain('export const makePartyRegistryApiRuntime:');
    expect(hasValidGovernedHttpCompositionRoot(shared, handler)).toBe(true);
    const changes = [
      ['export const makePartyRegistryApiRuntime:', 'const makePartyRegistryApiRuntime:'],
      ['...args: PartyRegistryApiRuntimeArguments', '...args: UnrelatedArguments'],
      ['  ...args\n) => {', '  ...foreignArgs\n) => {'],
      [
        'const apiRuntime: PartyRegistryApiRuntime = makePartyRegistryApiRuntime(',
        'const apiRuntime: PartyRegistryApiRuntime = unrelatedFactory(',
      ],
      [RESOLVED_HANDLER_PROPERTY, EMPTY_HANDLER_PROPERTY],
      [ASSEMBLER_MODULE, COUNTERFEIT_ASSEMBLER_MODULE],
    ] as const;
    for (const [before, after] of changes) {
      expect(handler).toContain(before);
      expect(hasValidGovernedHttpCompositionRoot(shared, handler.replace(before, after)), after).toBe(false);
    }
    const legacyDecoy =
      '\nconst readRuntimeLive = ReadRuntimeLive.pipe(Layer.provide(readRuntimeDependenciesLive));\nconst governedReadRuntimeLive = readRuntimeLive;\n';
    for (const [before, after] of changes.slice(1, 3)) {
      const detached = handler.replace(before, after) + legacyDecoy;
      expect(hasValidGovernedHttpCompositionRoot(shared, detached), after).toBe(false);
    }
  }),
);

it.live(
  'concise governed runtime factory stays bound to the exported owner composition',
  Effect.fn(function* conciseGovernedRuntimeFactory() {
    const shared = yield* Effect.promise(() => readFile(path.join(appRoot, pricingGovernedContractPath), 'utf-8'));
    const handler = yield* Effect.promise(() => readFile(path.join(appRoot, pricingGovernedHandlerPath), 'utf-8'));

    expect(handler).toMatch(/makePricingApiRuntime\s*=\s*\(\)[\s\S]*=>\s*assembleEffectBffRuntime\(/u);
    expect(hasValidGovernedHttpCompositionRoot(shared, handler)).toBe(true);
    expect(
      hasValidGovernedHttpCompositionRoot(shared, handler.replace(RESOLVED_HANDLER_PROPERTY, EMPTY_HANDLER_PROPERTY)),
    ).toBe(false);
  }),
);

it.live(
  'assembled governed runtime rejects disconnected handler pipelines and counterfeit assemblers',
  Effect.fn(function* mergedScenario100() {
    const shared = yield* Effect.promise(() => readFile(path.join(appRoot, partyGovernedContractPath), 'utf-8'));
    const handler = yield* Effect.promise(() => readFile(path.join(appRoot, partyGovernedHandlerPath), 'utf-8'));
    for (const [before, after] of [
      [
        'const resolvedApiHandlersLive = apiHandlersLive.pipe(',
        'const resolvedApiHandlersLive = unrelatedHandlers.pipe(',
      ],
      [ASSEMBLER_MODULE, COUNTERFEIT_ASSEMBLER_MODULE],
      [RESOLVED_HANDLER_PROPERTY, 'handlers: unrelatedHandlers,'],
    ] as const) {
      expect(handler.includes(before)).toBeTruthy();
      expect(hasValidGovernedHttpCompositionRoot(shared, handler.replace(before, after))).toBe(false);
    }
  }),
);

it.live(
  'assembled governed runtime follows output-bearing merges without accepting dependency-only handlers',
  Effect.fn(function* mergedScenario101() {
    const shared = yield* Effect.promise(() => readFile(path.join(appRoot, partyGovernedContractPath), 'utf-8'));
    const handler = yield* Effect.promise(() => readFile(path.join(appRoot, partyGovernedHandlerPath), 'utf-8'));
    const renamed = handler.replace(ASSEMBLED_HANDLER_DECLARATION, 'const apiHandlerGroupsLive = Layer.mergeAll(');
    const resolution = 'const resolvedApiHandlersLive = apiHandlersLive.pipe(';
    const outputBearingMerge = `const apiHandlersLive = Layer.mergeAll(
    partyRegistryFoundationLive.pipe(Layer.provide(apiHandlerGroupsLive)),
    apiHandlerGroupsLive,
  );
  ${resolution}`;
    const dependencyOnlyMerge = outputBearingMerge.replace('    apiHandlerGroupsLive,\n', '    Layer.empty,\n');
    const outputBearing = renamed.replace(resolution, outputBearingMerge);
    const dependencyOnly = renamed.replace(resolution, dependencyOnlyMerge);

    expect(outputBearing).not.toBe(handler);
    expect(hasValidGovernedHttpCompositionRoot(shared, outputBearing)).toBe(true);
    expect(hasValidGovernedHttpCompositionRoot(shared, dependencyOnly)).toBe(false);
  }),
);

const configureApiOnlyInventory = Effect.fn(function* configureApiOnlyInventory(fixture: Fixture) {
  const value = yield* Schema.decodeUnknownEffect(Schema.Json)(
    JSON.parse(yield* readFixtureFile(fixture.root, inventoryPackageFile)),
  );
  const owner = asJsonObject(value, 'fixture package');
  yield* write(
    fixture.root,
    inventoryPackageFile,
    json({
      ...owner,
      modernjs: { ...asJsonObject(owner['modernjs'], 'modernjs'), role: 'api-only' },
    }),
  );
  yield* write(
    fixture.root,
    topologyFile,
    json({
      schemaVersion: 1,
      verticals: [
        {
          deliveryUnit: { buildMarker: fixtureBuildMarker },
          domain: 'inventory',
          id: inventorySlug,
          kind: 'vertical',
          package: '@app/inventory-stock',
          path: 'verticals/inventory-stock',
          renderer: 'none',
          surfaceProfile: 'api-only',
        },
      ],
    }),
  );
  yield* Effect.promise(() => rm(path.join(fixture.root, inventoryFederationConfigFile)));
});

it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
  suite.effect(
    'API-only business generators preserve server ownership and rerun adaptations',
    Effect.fn(function* apiOnlyBusinessGenerators() {
      yield* withFixture(
        Effect.fn(function* apiOnlyBusinessFixture(fixture) {
          yield* configureApiOnlyInventory(fixture);
          const before = yield* snapshotTree(fixture.root);
          const commands: readonly (readonly [ScaffoldCommand, readonly string[]])[] = [
            ['resource', [scaffoldFlag.vertical, inventorySlug, scaffoldFlag.resource, 'selection']],
            ['action', [scaffoldFlag.vertical, inventorySlug, '--action', selectionActionName]],
            [scaffoldCommand.moduleApi, [scaffoldFlag.vertical, inventorySlug, '--name', 'open-selection-population']],
          ];
          yield* assertScaffoldRefused(
            fixture,
            'action',
            [
              scaffoldFlag.vertical,
              inventorySlug,
              '--action',
              selectionActionName,
              scaffoldFlag.accessRisk,
              accessRiskFailure,
            ],
            /--access-risk must be routine, sensitive, critical/u,
          );
          for (const [command, args] of commands) {
            expect((yield* run(fixture, command, args)).kind).toBe('generated');
          }
          const generated = yield* snapshotTree(fixture.root);
          const added = Object.keys(generated).filter((file) => !Object.hasOwn(before, file));
          expect(added.length).toBeGreaterThan(4);
          expect(added.filter((file) => /module-federation|src\/components|src\/routes|^apps\//u.test(file))).toEqual(
            [],
          );
          expect(generated[shellSentinelFile]).toBe(before[shellSentinelFile]);
          expect(generated[inventoryManifestFile]).toContain(
            "import { OpenSelectionPopulationApi } from './shared/apis/open-selection-population.ts';",
          );
          expect(generated[inventoryManifestFile]).toContain(
            "'open-selection-population': OpenSelectionPopulationApi,",
          );
          const readPath = 'verticals/inventory-stock/src/api/open-selection-population.read.ts';
          const originalRead = generated[readPath] ?? '';
          expect(originalRead).toContain('defineRead(');
          expect(originalRead).toContain("readKey: 'inventory.stock.api.open-selection-population'");
          yield* write(fixture.root, readPath, `${originalRead}\n// owner adaptation preserved\n`);
          const adapted = yield* snapshotTree(fixture.root);
          for (const [command, args] of commands) {
            yield* command === scaffoldCommand.moduleApi
              ? run(fixture, command, args)
              : assertScaffoldRefused(fixture, command, args, /refusing to overwrite/u);
          }
          expect(yield* snapshotTree(fixture.root)).toEqual(adapted);
        }),
      );
    }),
  );

  suite.effect(
    'API-only browser contributions fail before mutation even with a rogue browser config',
    Effect.fn(function* apiOnlyBrowserRefusal() {
      yield* withFixture(
        Effect.fn(function* apiOnlyBrowserFixture(fixture) {
          yield* configureApiOnlyInventory(fixture);
          for (const rogue of [false, true]) {
            if (rogue) {
              yield* write(fixture.root, inventoryFederationConfigFile, 'export default { exposes: {} };\n');
            }
            yield* assertScaffoldRefused(
              fixture,
              'public-component',
              [scaffoldFlag.vertical, inventorySlug, '--name', 'selection-card'],
              /public components require a browser/u,
            );
            yield* assertScaffoldRefused(
              fixture,
              'microvertical-page',
              [scaffoldFlag.vertical, inventorySlug, '--page', 'selections'],
              /Module Federation metadata/u,
            );
          }
        }),
      );
    }),
  );

  suite.effect(
    'access carriers scaffold a record scope, a workload marker and refuse the invalid combinations',
    Effect.fn(function* mergedScenarioAccessCarriers() {
      yield* withFixture(
        Effect.fn(function* mergedScenarioAccessCarrierFixture(fixture) {
          const recordScopedActionName = 'reserve-stock';
          const workloadActionName = 'apply-stock-hold';
          const actionPath = `verticals/inventory-stock/src/actions/${recordScopedActionName}.action.ts`;
          yield* run(fixture, 'action', [
            scaffoldFlag.vertical,
            inventorySlug,
            '--action',
            recordScopedActionName,
            scaffoldFlag.legalEntityScope,
            'required',
            scaffoldFlag.accessRisk,
            'critical',
            scaffoldFlag.accessSelectors,
            'assigned,team',
          ]);
          const recordScoped = yield* readFixtureFile(fixture.root, actionPath);
          expect(recordScoped).toMatch(/accessDeclaration: \{/u);
          expect(recordScoped).toMatch(/risk: 'critical',/u);
          expect(recordScoped).toMatch(/selectors: \['assigned', 'team'\],/u);
          expect(recordScoped).toMatch(/recordId: Schema\.String\.check\(Schema\.isUUID\(\)\),/u);
          expect(recordScoped).toMatch(
            /accessTarget: \(input\) => \(\{ moduleKey: 'inventory\.stock', recordKey: input\.recordId \}\),/u,
          );
          expect(recordScoped).toMatch(/authorization: \{ kind: 'protected' \},/u);
          expect(recordScoped).not.toMatch(/provisioning|permissionTarget|action_execution/u);

          const workloadPath = `verticals/inventory-stock/src/actions/${workloadActionName}.action.ts`;
          yield* run(fixture, 'action', [
            scaffoldFlag.vertical,
            inventorySlug,
            '--action',
            workloadActionName,
            scaffoldFlag.legalEntityScope,
            'required',
            scaffoldFlag.accessWorkload,
            'the stock projection worker reserves stock outside any human session',
            scaffoldFlag.accessWorkloadKeys,
            'inventory.stock-projection-worker',
          ]);
          const workload = yield* readFixtureFile(fixture.root, workloadPath);
          expect(workload).toMatch(
            /accessWorkload: \{\n\s+reason: 'the stock projection worker reserves stock outside any human session',\n\s+workloads: \['inventory\.stock-projection-worker'\],\n\s+\},/u,
          );
          expect(workload).not.toMatch(/accessDeclaration: \{/u);
          expect(workload).not.toMatch(/recordId: Schema/u);

          // O73: a workload marker without its registered keys is refused before anything is written.
          yield* assertScaffoldRefused(
            fixture,
            'action',
            [
              scaffoldFlag.vertical,
              inventorySlug,
              '--action',
              workloadActionName,
              scaffoldFlag.legalEntityScope,
              'required',
              scaffoldFlag.accessWorkload,
              'a machine writes here',
            ],
            /--access-workload requires --access-workload-keys/u,
          );

          yield* assertScaffoldRefused(
            fixture,
            'action',
            [
              scaffoldFlag.vertical,
              inventorySlug,
              '--action',
              workloadActionName,
              scaffoldFlag.legalEntityScope,
              'required',
              scaffoldFlag.accessWorkload,
              'a machine writes here',
              scaffoldFlag.accessWorkloadKeys,
              'inventory.machine-provisioner',
              scaffoldFlag.accessSelectors,
              'assigned',
            ],
            /a workload Action declares no access risk or selectors/u,
          );
          yield* assertScaffoldRefused(
            fixture,
            'action',
            [
              scaffoldFlag.vertical,
              inventorySlug,
              '--action',
              recordScopedActionName,
              scaffoldFlag.legalEntityScope,
              'required',
              scaffoldFlag.accessSelectors,
              'assigned,tenant',
            ],
            /--access-selectors may contain only all, assigned, entrusted, team/u,
          );
          yield* assertScaffoldRefused(
            fixture,
            'action',
            [
              scaffoldFlag.vertical,
              inventorySlug,
              '--action',
              recordScopedActionName,
              scaffoldFlag.legalEntityScope,
              'required',
              scaffoldFlag.authorization,
              'authenticated_principal',
            ],
            /--authorization must be protected for Actions/u,
          );
          yield* assertScaffoldRefused(
            fixture,
            scaffoldCommand.microverticalPage,
            [
              scaffoldFlag.vertical,
              inventorySlug,
              '--page',
              'selections',
              scaffoldFlag.authorization,
              'protected',
              scaffoldFlag.accessSelectors,
              'assigned',
            ],
            /--access-selectors require a single-record read/u,
          );
        }),
      );
    }),
  );
});

const runScaffoldCli = (fixture: Fixture, args: readonly string[]) =>
  spawnSync(process.execPath, [STRIP_TYPES_FLAG, path.join(appRoot, SCAFFOLD_CLI_PATH), ...args], {
    cwd: fixture.root,
    encoding: 'utf-8',
    timeout: 20_000,
  });

// Each refused argv is paired with the proof the refusal names its own cause where this
// generator owns the message, rather than the CLI framework's own argument reporting.
const refusedCommands: readonly (readonly [readonly string[], RegExp | null])[] = [
  [[MODULE_CONTRACT_COMMAND, '--unknown-flag', 'x'], null],
  [['unknown-command'], null],
  [
    [
      'action',
      scaffoldFlag.vertical,
      inventorySlug,
      '--action',
      selectionActionName,
      scaffoldFlag.accessRisk,
      accessRiskFailure,
    ],
    null,
  ],
  [
    [MODULE_CONTRACT_COMMAND, scaffoldFlag.vertical, MISSING_OWNER, scaffoldFlag.module, MISSING_MODULE],
    /missing-owner/u,
  ],
  // Existing owner files make this a controlled generator overwrite failure.
  [[MODULE_CONTRACT_COMMAND, scaffoldFlag.vertical, inventorySlug, scaffoldFlag.module, 'inventory.stock'], null],
];

// Each CLI invocation starts a real Node process; do not charge all seven starts to one test deadline.
it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
  for (const [args, named] of refusedCommands) {
    suite.effect(
      `scaffold executable rejects ${args.join(' ')} without writes`,
      Effect.fn(function* executableRefusal() {
        yield* withFixture(
          Effect.fn(function* refusalFixture(fixture) {
            yield* configureApiOnlyInventory(fixture);
            const before = yield* snapshotTree(fixture.root);
            const result = runScaffoldCli(fixture, args);
            const output = result.stderr + result.stdout;
            expect(result.error).toBeUndefined();
            expect(result.signal).toBeNull();
            expect(result.status, `${args.join(' ')}: ${output}`).not.toBe(0);
            expect(output, args.join(' ')).not.toBe('');
            if (named !== null) {
              expect(output, args.join(' ')).toMatch(named);
            }
            expect(yield* snapshotTree(fixture.root)).toEqual(before);
          }),
        );
      }),
      { timeout: 30_000 },
    );
  }

  suite.effect(
    'scaffold executable prints resource help without writes',
    Effect.fn(function* executableHelp() {
      yield* withFixture(
        Effect.fn(function* helpFixture(fixture) {
          yield* configureApiOnlyInventory(fixture);
          const beforeHelp = yield* snapshotTree(fixture.root);
          const help = runScaffoldCli(fixture, ['resource', '--help']);
          expect(help.error).toBeUndefined();
          expect(help.status, help.stderr).toBe(0);
          expect(help.stdout).toContain('scaffold:resource');
          expect(yield* snapshotTree(fixture.root)).toEqual(beforeHelp);
        }),
      );
    }),
    { timeout: 30_000 },
  );

  suite.effect(
    'scaffold executable creates a resource and a subsequent typed failure preserves it',
    Effect.fn(function* executableStatusControls() {
      yield* withFixture(
        Effect.fn(function* executableStatusFixture(fixture) {
          yield* configureApiOnlyInventory(fixture);
          const success = runScaffoldCli(fixture, [
            'resource',
            scaffoldFlag.vertical,
            inventorySlug,
            scaffoldFlag.resource,
            'selection',
          ]);
          expect(success.error).toBeUndefined();
          expect(success.status, success.stderr).toBe(0);
          expect(yield* readFixtureFile(fixture.root, inventoryManifestFile)).toContain('selection');
          const beforeTyped = yield* snapshotTree(fixture.root);
          yield* expectFailure(
            runScaffoldEffect(
              MODULE_CONTRACT_COMMAND,
              [scaffoldFlag.vertical, MISSING_OWNER, scaffoldFlag.module, MISSING_MODULE],
              {
                workspaceRoot: fixture.root,
              },
            ),
            (error) => expect(error).toBeInstanceOf(ScaffoldingError),
          );
          expect(yield* snapshotTree(fixture.root)).toEqual(beforeTyped);
        }),
      );
    }),
    { timeout: 30_000 },
  );

  suite.effect(
    'scaffold library failure reaches the Node CLI runtime after scoped finalizers complete',
    Effect.fn(function* executableFinalizerControl() {
      yield* withFixture(
        Effect.fn(function* executableFinalizerFixture(fixture) {
          const marker = path.join(fixture.root, 'failure-finalized.txt');
          const program = `import { Effect } from ${JSON.stringify(pathToFileURL(require.resolve('effect')).href)};
import { NodeRuntime, NodeServices } from ${JSON.stringify(pathToFileURL(require.resolve(PLATFORM_NODE_PACKAGE)).href)};
import { writeFile } from 'node:fs/promises';
import { runScaffoldEffect } from ${JSON.stringify(pathToFileURL(path.join(appRoot, SCAFFOLD_CLI_PATH)).href)};
NodeRuntime.runMain(runScaffoldEffect(${JSON.stringify(MODULE_CONTRACT_COMMAND)}, ${JSON.stringify([scaffoldFlag.vertical, MISSING_OWNER, scaffoldFlag.module, MISSING_MODULE])}).pipe(
  Effect.ensuring(Effect.promise(() => writeFile(${JSON.stringify(marker)}, 'finalized', 'utf-8'))),
  Effect.provide(NodeServices.layer),
), { disableErrorReporting: true });
`;
          const result = spawnSync(process.execPath, [STRIP_TYPES_FLAG, '--input-type=module', '--eval', program], {
            cwd: fixture.root,
            encoding: 'utf-8',
            timeout: 20_000,
          });
          expect(result.error).toBeUndefined();
          expect(result.signal).toBeNull();
          expect(result.status, result.stderr + result.stdout).not.toBe(0);
          expect(yield* Effect.promise(() => readFile(marker, 'utf-8'))).toBe('finalized');
        }),
      );
    }),
  );
});
