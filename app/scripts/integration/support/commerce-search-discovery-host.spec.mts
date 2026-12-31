import { randomUUID } from 'node:crypto';

import type { CatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import { CATALOG_GUEST_SEARCH_FENCE_FUNCTION } from '@app/catalog-selection-contracts/guest-search-fence';
import { executeRequestSearchProjectionWorkWithAuthorization } from '@app/commerce-search/api/client';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { OutboxWake, OutboxWakeLive } from '@app/core-runtime/outbox/worker';
import { CoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { sql } from 'drizzle-orm';
import { Config, Context, DateTime, Effect, Layer, Option, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Base64Url } from 'effect/encoding';

import { customerConfigurationId } from '../../../apps/shell-super-app/tests/support/commerce-storefront-availability.ts';
import { duringDiscoveryOutage } from './commerce-search-discovery-outage.mts';
import { discoveryFailureOwners, discoveryFailureSummary } from './commerce-search-discovery-failure.mts';
import { installOperationalScope } from '../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { withTrustedClock } from '../../../packages/core-runtime/src/operations/transaction-time.ts';
import { guestVisibilityFixture } from '../../../verticals/assortment/tests/support/guest-visibility-fixture.ts';
import {
  RequestSearchProjectionWorkPayloadSchema,
  RequestSearchProjectionWorkResultSchema,
} from '../../../verticals/commerce-search/shared/actions/request-search-projection-work.ts';
import { observeMarketCatalogMarketSuspendedWorker } from '../../../verticals/commerce-search/src/workers/observe-market-catalog-market-suspended.worker.ts';
import {
  RegisterStorefrontApplicationPayloadSchema,
  RegisterStorefrontApplicationResultSchema,
} from '../../../verticals/storefront-registry/shared/actions/register-storefront-application.ts';
import {
  RegisterStorefrontClientBindingPayloadSchema,
  RegisterStorefrontClientBindingResultSchema,
} from '../../../verticals/storefront-registry/shared/actions/register-storefront-client-binding.ts';
import {
  executeRegisterStorefrontApplicationWithAuthorization,
  executeRegisterStorefrontClientBindingWithAuthorization,
} from '../../../verticals/storefront-registry/src/api/storefront-registry-client.ts';
import { InitializePopulationAuthorityResultSchema } from '../../../verticals/commerce-cart/shared/actions/initialize-population-authority.ts';
import { executeInitializePopulationAuthorityWithAuthorization } from '../../../verticals/commerce-cart/src/api/initialize-population-authority-action-client.ts';
import { localStorefrontValues } from '../../local-environment-values.mts';
import {
  discoveryLimitDescription,
  discoveryPackageGtin,
  renameDiscoveryProduct,
  seedDiscoveryCatalog,
  classifyDiscoveryRetail,
  seedDiscoveryCategories,
  seedDiscoveryDeniedProduct,
  seedDiscoveryInventoryProduct,
  seedDiscoveryLimitProducts,
  seedDiscoveryMaximumProducts,
  seedDiscoveryPackage,
  seedDiscoveryPrivateDefinition,
  seedDiscoveryRankingProducts,
  seedDiscoverySecondCatalog,
} from './commerce-search-discovery-catalog.mts';
import {
  activateDiscoveryContentField,
  activateDiscoveryLexicon,
  activateDiscoveryProductsOnly,
  discoveryMetricPolicies,
  discoveryRelevanceOrder,
  discoveryLexiconAddChanges,
  rejectDiscoveryPrivatePolicy,
} from './commerce-search-discovery-configuration.mts';
import { runDiscoveryCategoryMove } from './commerce-search-discovery-category-move.mts';
import { startDiscoveryCompatibility } from './commerce-search-discovery-compatibility.mts';
import { verifyDiscoveryFieldset } from './commerce-search-discovery-fieldset.mts';
import {
  seedDiscoveryContent,
  seedDiscoverySecondPage,
  startDiscoveryPublication,
} from './commerce-search-discovery-content.mts';
import {
  startDiscoveryCursor,
  startDiscoveryOrder,
  verifyDiscoveryLocaleChange,
  verifyDiscoveryOmissions,
  verifyDiscoveryRevocation,
} from './commerce-search-discovery-cursor.mts';
import { runDiscoveryDetail } from './commerce-search-discovery-detail.mts';
import {
  runDiscoveryGroups,
  runDiscoveryProductsOnly,
  verifyDiscoveryPolicyIsolation,
} from './commerce-search-discovery-groups.mts';
import { observeDiscoveryGroupLexical } from './commerce-search-discovery-group-lexical.mts';
import { discoveryEnglish, discoveryExpectedFacts } from './commerce-search-discovery-expected.mts';
import { runDiscoveryDiagnostics } from './commerce-search-discovery-diagnostics.mts';
import { runDiscoveryPackage, verifyDiscoveryCodeAttribution } from './commerce-search-discovery-code-evidence.mts';
import {
  makeDiscoveryMetricClient,
  mintDiscoveryGuestClient,
  startDiscoveryGuest,
} from './commerce-search-discovery-guest.mts';
import { runDiscoveryHidden } from './commerce-search-discovery-hidden.mts';
import { discoveryCatalogBasis } from './commerce-search-discovery-host-assertions.mts';
import { makeDiscoveryAuthority } from './commerce-search-discovery-host-authority.spec.mts';
import { holdDiscoveryReplacement, interruptDiscoveryReplacement } from './commerce-search-discovery-barrier.mts';
import { runDiscoveryInterruption } from './commerce-search-discovery-interruption.mts';
import { startDiscoveryInventory } from './commerce-search-discovery-inventory.mts';
import { startDiscoveryLexical } from './commerce-search-discovery-lexical.mts';
import { verifyDiscoveryMaximum } from './commerce-search-discovery-maximum.mts';
import { startDiscoveryLoss } from './commerce-search-discovery-loss.mts';
import { runDiscoveryNotice } from './commerce-search-discovery-notice.mts';
import { runDiscoveryOwnerAction } from './commerce-search-discovery-owner-facts.mts';
import { observeDiscoveryGuestVisibility, observeDiscoveryOmissions } from './commerce-search-discovery-omissions.mts';
import {
  seedDiscoveryMetricPolicy,
  seedDiscoveryPolicy,
  seedDiscoverySecondPolicy,
} from './commerce-search-discovery-policy.mts';
import { verifyDiscoveryPublication } from './commerce-search-discovery-publication.mts';
import { runDiscoveryQuestions } from './commerce-search-discovery-questions.mts';
import { verifyDiscoveryRanking } from './commerce-search-discovery-ranking.mts';
import { startDiscoveryNoHistory } from './commerce-search-discovery-no-history.mts';
import { verifyDiscoveryReadAudit } from './commerce-search-discovery-read-audit.mts';
import {
  checkForeignTenantRebuild,
  requestDiscoveryRebuild,
  requestOtherSellerRebuild,
} from './commerce-search-discovery-rebuild.mts';
import { runDiscoveryStaffRefusal } from './commerce-search-discovery-staff-refusal.mts';
import { verifyDiscoveryRetailDisclosure } from './commerce-search-discovery-retail-evidence.mts';
import type { MetricScenario } from './commerce-search-discovery-metrics.mts';
import { runDiscoveryMetrics } from './commerce-search-discovery-metrics.mts';
import { runDiscoveryRetail, openDiscoveryMetrics } from './commerce-search-discovery-retail.mts';
import { startDiscoveryTenants } from './commerce-search-discovery-tenants.mts';
import { runDiscoveryRecovery } from './commerce-search-discovery-recovery.mts';
import { runDiscoveryRestriction } from './commerce-search-discovery-restriction.mts';
import { runDiscoveryScheduledChange } from './commerce-search-discovery-scheduled.mts';
import { runDiscoverySynonymRetirement } from './commerce-search-discovery-synonym.mts';
import {
  activateDiscoveryMerchandising,
  activateDiscoveryOptions,
  readDiscoveryActivations,
  rollbackDiscoveryStorefront,
  saveDiscoveryLexiconDraft,
  saveDiscoveryMerchandisingDraft,
} from './commerce-search-discovery-governance.mts';
import type { DiscoveryActivation } from './commerce-search-discovery-governance.mts';
import { runDiscoveryLayering } from './commerce-search-discovery-layering.mts';
import { runDiscoveryProspective } from './commerce-search-discovery-prospective.mts';
import { runDiscoveryMerchandising } from './commerce-search-discovery-merchandising.mts';
import { startDiscoveryUnverified } from './commerce-search-discovery-unverified.mts';
import { startDiscoveryUnaffected, observeDiscoveryRecovered } from './commerce-search-discovery-unaffected.mts';
import {
  discoveryContentUnitsCurrent,
  runDiscoveryCycleUntil,
  runDiscoveryEnrollmentPair,
  runDiscoveryNoticeCycle,
  runDiscoveryRunnerCycle,
  runDiscoveryUnservedCycle,
} from './commerce-search-discovery-runner-cycle.mts';
import { nativePorts } from './native-fixture-ports.mts';
import {
  buildProductOwner,
  publishedComposition,
  logOwnerDiagnostics,
  publishedOwnerContracts,
  startProductOwner,
} from './symmy-c14-product-runtime.mts';
import { prepareDiscoveryWorker } from './commerce-search-discovery-worker.mts';

/** The discovery fixture's transactions install their scope with no owner database identity enrolled. */
const FIXTURE_DATABASE_IDENTITY_ENROLLMENT = defineDatabaseIdentityEnrollment([]);

const registry = 'storefront-registry';
const search = 'commerce-search';
const edge = 'commerce-storefront-api';
const customerContext = 'commerce-customer-context';
const cart = 'commerce-cart';
const owners = [
  registry,
  cart,
  'catalog',
  'content',
  'commerce-market-catalog',
  customerContext,
  'assortment',
  search,
  edge,
] as const;
/** Party Registry answers whether a company is a Current Counterparty: only the business-buyer host needs it. */
const parties = 'party-registry';
const metricOwners = ['pricing', 'price-group-catalog', 'availability', 'inventory'] as const;
const audienceOwners = { companies: [parties], guest: [], metrics: metricOwners } as const;
const outageOwners = ['pricing', 'availability'] as const;
type MetricOwner = (typeof outageOwners)[number];
type Owner = (typeof owners)[number] | typeof parties | (typeof metricOwners)[number];
const { 1: facts } = discoveryExpectedFacts['guest-czech-mug'];
const { languageTag } = facts.intent;

const discoveryPreviewKeys = Effect.acquireRelease(
  Effect.acquireUseRelease(
    SecureRandom.SecureRandom.use((random) => random.randomBytes(32)),
    (bytes) => Effect.sync(() => Redacted.make(JSON.stringify([{ id: 'discovery', key: Base64Url.encode(bytes) }]))),
    (bytes) =>
      Effect.sync(() => {
        bytes.fill(0);
      }),
  ),
  (keys) =>
    Effect.sync(() => {
      Redacted.wipeUnsafe(keys);
    }),
);

/** Share only immutable release inputs. Ports, Composition, authority, receivers and the worker
 * all belong to one host. The worker's contract is derived separately from the receiver's. */
export const prepareDiscoveryRelease = Effect.fn('Discovery.prepareRelease')(function* prepareRelease(
  audience: keyof typeof audienceOwners,
) {
  const extraOwners = audienceOwners[audience];
  const hostOwners: readonly Owner[] = [...owners, ...extraOwners];
  const contracts = yield* Effect.cached(publishedOwnerContracts(hostOwners));
  const build = yield* Effect.cached(
    contracts.pipe(
      Effect.flatMap((published) =>
        Effect.forEach(published, (contract) => buildProductOwner(contract), { concurrency: 3 }),
      ),
    ),
  );
  const worker = yield* Effect.cached(publishedOwnerContracts([search]));
  return { audience, build, contracts, extraOwners, hostOwners, worker };
});

type DiscoveryRelease = Effect.Success<ReturnType<typeof prepareDiscoveryRelease>>;

export class GuestDiscoveryRelease extends Context.Service<GuestDiscoveryRelease, DiscoveryRelease>()(
  '@app/scripts/integration/GuestDiscoveryRelease',
) {
  static readonly layer = Layer.effect(GuestDiscoveryRelease, prepareDiscoveryRelease('guest'));
}

export const startDiscoveryHost = Effect.fn('Discovery.startHost')(function* startHost(
  release: DiscoveryRelease,
  options: { readonly links?: boolean; readonly secondTenant?: boolean } = {},
) {
  const { hostOwners } = release;
  // Native children inherit the parent environment, including workers and unrelated owners.
  if (Option.isSome(yield* Config.option(Config.Redacted('COMMERCE_SEARCH_PREVIEW_KEYS')))) {
    return yield* Effect.fail(new Error('Discovery fixture: inherited preview keys are not allowed'));
  }
  const ports = yield* nativePorts(hostOwners);
  const backends = Object.fromEntries([...ports].map(([owner, port]) => [owner, `http://127.0.0.1:${port}/`]));
  const { contracts, snapshot } = yield* publishedComposition(yield* release.contracts, backends);
  const ownerBaseUrl = (owner: Owner) => `${backends[owner]}${owner}-api`;
  // Building reads only the published contracts and local source. It does not need the database,
  // the Shell or any credential. Do not start a receiver until the authority is complete.
  const [authority, artifacts] = yield* Effect.all(
    [
      makeDiscoveryAuthority(snapshot, new URL(ownerBaseUrl(customerContext)).origin, release.extraOwners, {
        links: options.links === true,
      }),
      release.build,
    ],
    { concurrency: 2 },
  );
  const storefront = localStorefrontValues([]);
  const contextSettings = yield* Schema.decodeUnknownEffect(
    Schema.Struct({
      ONTOS_GUEST_SESSION_LIFETIME: Schema.String,
      ONTOS_PURCHASING_CONTEXT_KEY: Schema.String,
    }),
  )(storefront).pipe(Effect.mapError(() => new Error('Discovery fixture: missing Customer Context settings')));
  const localEdge = yield* Schema.decodeUnknownEffect(
    Schema.Struct({
      ONTOS_STOREFRONT_CURSOR_KEY: Schema.String,
      ONTOS_STOREFRONT_ROUTE_LIMITS: Schema.String,
    }),
  )(storefront).pipe(Effect.mapError(() => new Error('Discovery fixture: missing Storefront settings')));
  const transcripts = new Map<string, Effect.Effect<string>>();
  // Each owner's own log, redacted: an owner's refusal reason is printed only from here.
  const ownerDiagnostics = new Map<string, Effect.Effect<string>>();
  const receivers = new Map<MetricOwner, Effect.Success<ReturnType<typeof startProductOwner>>['child']>();
  const start = Effect.fnUntraced(function* start(owner: Owner, index: number) {
    const contract = contracts[index];
    const built = artifacts[index];
    const port = ports.get(owner);
    const key = authority.credentials.get(owner);
    // Cart and Registry only receive requests here. Neither needs an outbound relay credential.
    if (
      contract?.deployment.appId !== owner ||
      built === undefined ||
      port === undefined ||
      (owner !== registry && owner !== cart && owner !== 'inventory' && key === undefined)
    ) {
      return yield* Effect.fail(new Error(`Discovery fixture: incomplete deployment for ${owner}`));
    }
    const configured =
      owner === customerContext
        ? { ...authority.environment, ...contextSettings, ...authority.portalEnvironment }
        : authority.environment;
    const environment =
      owner === edge
        ? {
            ...configured,
            ...localEdge,
            ONTOS_COMMERCE_CUSTOMER_CONTEXT_API_BASE_URL: ownerBaseUrl(customerContext),
          }
        : configured;
    const ownerSettings: Record<string, string> = {};
    if (owner === search) {
      ownerSettings['COMMERCE_SEARCH_PREVIEW_KEYS'] = Redacted.value(yield* discoveryPreviewKeys);
    }
    if (owner === search && authority.searchAddressReader !== undefined) {
      ownerSettings['ONTOS_SEARCH_ADDRESS_CONSUMER_CREDENTIALS'] = JSON.stringify([authority.searchAddressReader]);
    }
    if (owner === 'availability') {
      ownerSettings['ONTOS_AVAILABILITY_CUSTOMER_CONFIGURATIONS'] = JSON.stringify([
        { customerConfigurationId, tenantId: authority.tenantId },
      ]);
    }
    // The metrics fixture has 13 receivers on one database. Bound its downstream pools, not Search:
    // parallel page reads can each hold a Search connection while acquiring another to confirm the page.
    if (release.audience === 'metrics' && owner !== search) {
      ownerSettings['ONTOS_DATABASE_POOL_MAX_CONNECTIONS'] = '3';
      ownerSettings['ONTOS_DATABASE_POOL_SHARED'] = 'true';
    }
    const { child, diagnostic, transcript } = yield* startProductOwner({
      artifacts: built,
      contract,
      environment: { ...environment, ...ownerSettings },
      // An owner's module key reaches it only on its private handover channel, never through the environment.
      moduleKey: key,
      port,
      portalAuthRealm: owner === customerContext,
      prefix: `/${owner}-api`,
    });
    if (owner === 'pricing' || owner === 'availability') {
      receivers.set(owner, child);
    }
    if (discoveryFailureOwners.has(owner)) {
      transcripts.set(owner, transcript);
    }
    ownerDiagnostics.set(owner, diagnostic);
    return {
      buildMarker: contract.deployment.buildMarker,
      child,
      diagnostic,
      environment,
      moduleKey: key,
      owner,
      transcript,
    };
  });
  const requireRunning = Effect.fnUntraced(function* requireRunning(owner: MetricOwner) {
    const child = receivers.get(owner);
    if (child === undefined || !(yield* child.isRunning)) {
      return yield* Effect.fail(new Error(`Discovery: ${owner} is not running`));
    }
    return yield* Effect.void;
  });
  const withOwnerStopped = <A, E, R>(owner: MetricOwner, request: Effect.Effect<A, E, R>) =>
    Effect.suspend(() => {
      const child = receivers.get(owner);
      if (child === undefined) {
        return Effect.fail(new Error(`Discovery: ${owner} is not installed`));
      }
      return duringDiscoveryOutage(
        child,
        start(owner, hostOwners.indexOf(owner)).pipe(Effect.map((receiver) => receiver.child)),
        request,
      );
    });
  // Ports and credentials are already assigned; keep the result order independent of readiness order.
  // Every cycle checks the marker and subscription and starts a fresh worker against its own watermark.
  // These cached authorities require the Shell and their own database, not the owner
  // listeners. Finish both before the journey makes its first business request.
  const prepareAudience = Effect.gen(function* prepareAudience() {
    if (release.audience === 'companies') {
      yield* authority.companyPeople;
    }
    if (options.secondTenant === true) {
      yield* authority.second;
    }
  });
  const [started, [workerContract]] = yield* Effect.all(
    [Effect.forEach(hostOwners, start, { concurrency: 3 }), release.worker, prepareAudience],
    { concurrency: 3 },
  );
  const searchOwner = started.find(({ owner }) => owner === search);
  const edgeOwner = started.find(({ owner }) => owner === edge);
  if (searchOwner?.moduleKey === undefined || edgeOwner === undefined || workerContract === undefined) {
    return yield* Effect.fail(new Error('Discovery fixture: incomplete deployment for the projection worker or edge'));
  }
  const worker = {
    prepare: prepareDiscoveryWorker({
      admin: authority.admin,
      buildMarker: searchOwner.buildMarker,
      environment: searchOwner.environment,
      moduleKey: searchOwner.moduleKey,
      workerContract,
    }),
  };
  const wake = Context.get(
    yield* Layer.build(
      OutboxWakeLive.pipe(Layer.provide(Layer.succeed(CoreDatabase, { executor: authority.executor }))),
    ),
    OutboxWake,
  );
  return {
    ...authority,
    composition: snapshot.composition,
    edgeTranscript: edgeOwner.transcript,
    failureSummary: (correlation: string) =>
      Effect.gen(function* failureSummary() {
        const logs = new Map<string, string>();
        for (const [owner, transcript] of transcripts) {
          logs.set(owner, yield* transcript);
        }
        return discoveryFailureSummary(logs, correlation);
      }),
    metrics: { customerConfigurationId, requireRunning, withOwnerStopped },
    searchTranscript: searchOwner.transcript,
    /** Prints the Shell gateway's and every owner's redacted log, for a failure that only they explain. */
    logDiagnostics: logOwnerDiagnostics(authority.gatewayDiagnostics(), ownerDiagnostics).pipe(Effect.ignore),
    ownerBaseUrl,
    wake,
    worker,
  };
});
export type Host = Effect.Success<ReturnType<typeof startDiscoveryHost>>;

export const registerStorefront = Effect.fn('Discovery.registerStorefront')(function* registerStorefront(
  host: Host,
  appId: string,
  allowedChannels: readonly ('B2C' | 'B2B')[] = ['B2C'],
) {
  const { compositionRevision, legalEntityId, ownerBaseUrl, signBuyer, storefront, tenantId } = host;
  const authorization = Effect.gen(function* authorize() {
    const bearer = yield* signBuyer(registry, false);
    return [
      Redacted.value(bearer),
      randomUUID(),
      { baseUrl: ownerBaseUrl(registry), compositionRevision, idempotencyKey: randomUUID() },
    ] as const;
  });
  const reason = 'D24 Czech Guest and Retail discovery';
  const application = yield* Schema.decodeEffect(RegisterStorefrontApplicationPayloadSchema)({
    allowedChannels,
    allowedOrigins: [],
    effectiveInterval: { effectiveFrom: DateTime.formatIso(yield* DateTime.now) },
    lifecycle: 'ACTIVE',
    reason,
    storefrontAppId: appId,
  });
  const result = yield* runDiscoveryOwnerAction(
    'register-storefront-application',
    RegisterStorefrontApplicationResultSchema,
    executeRegisterStorefrontApplicationWithAuthorization(application, ...(yield* authorization)),
  );
  if (!result.created || result.storefrontApplicationRef.tenantId !== tenantId) {
    return yield* Effect.fail(new Error('Discovery fixture: unexpected Storefront registration'));
  }
  const { storefrontAppId } = application;
  const storefrontRegistrationId = result.storefrontApplicationRef.resourceId;
  const payload = yield* Schema.decodeEffect(RegisterStorefrontClientBindingPayloadSchema)({
    clientPrincipalId: storefront.principalId,
    reason,
    sellingLegalEntityIds: [legalEntityId],
    storefrontAppId,
  });
  const binding = yield* runDiscoveryOwnerAction(
    'register-storefront-client-binding',
    RegisterStorefrontClientBindingResultSchema,
    executeRegisterStorefrontClientBindingWithAuthorization(payload, ...(yield* authorization)),
  );
  if (
    !binding.created ||
    binding.clientPrincipalId !== storefront.principalId ||
    binding.storefrontApplicationRef.resourceId !== storefrontRegistrationId ||
    binding.storefrontApplicationRef.tenantId !== tenantId
  ) {
    return yield* Effect.fail(new Error('Discovery fixture: unexpected Storefront Client binding'));
  }
  return { storefrontAppId, storefrontRegistrationId };
});

/** Catalog's published read, through the runtime role and a Tenant-scoped transaction, before Search sees the request. */
export const observeCatalog = (
  { runtime, scope }: Host,
  suffix?: { readonly productId: string; readonly sourceEpoch: string },
) =>
  runtime.transaction((transaction) =>
    Effect.gen(function* observe() {
      yield* installOperationalScope(transaction, scope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT);
      const args =
        suffix === undefined
          ? sql`null::bigint, null::uuid[]`
          : sql`${suffix.sourceEpoch}::bigint, array[${suffix.productId}::uuid]`;
      const [row] = yield* transaction.execute<{ readonly observation: Schema.Json }>(
        sql`select ${sql.raw(CATALOG_GUEST_SEARCH_FENCE_FUNCTION)}(${args}) as observation`,
        'objects',
      );
      return row?.observation ?? null;
    }).pipe(withTrustedClock(transaction)),
  );

export interface Slice {
  readonly languageTag: Parameters<typeof discoveryCatalogBasis>[2];
  readonly marketId: string;
  readonly storefrontAppId: string;
}
export const runSlice = Effect.fnUntraced(function* runSlice(
  host: Host,
  slice: Slice,
  expectedCatalogBasis: Effect.Success<ReturnType<typeof discoveryCatalogBasis>>,
  requestId: string,
  kind?: 'ENROLL' | 'RECONCILE',
) {
  const { admin, legalEntityId, tenantId, worker } = host;
  const { projectionRevision } = yield* runDiscoveryRunnerCycle(
    {
      ...worker,
      ...slice,
      admin,
      expectedCatalogBasis,
      legalEntityId,
      requestId,
      tenantId,
    },
    kind === 'ENROLL' ? host.wake : undefined,
  );
  return { expectedCatalogBasis, projectionRevision };
});

export const requestSlice = Effect.fn('Discovery.requestSlice')(function* requestSlice(
  host: Host,
  kind: 'ENROLL' | 'RECONCILE' | 'RECOVER' | 'REBUILD',
  slice: Slice,
) {
  const { compositionRevision, ownerBaseUrl, tenantId } = host;
  const expectedCatalogBasis = yield* discoveryCatalogBasis(tenantId, yield* observeCatalog(host), slice.languageTag);
  const payload = yield* Schema.decodeEffect(RequestSearchProjectionWorkPayloadSchema)({ kind, ...slice });
  const { requestId } = yield* runDiscoveryOwnerAction(
    'request-search-projection-work',
    RequestSearchProjectionWorkResultSchema,
    executeRequestSearchProjectionWorkWithAuthorization(
      payload,
      Redacted.value(yield* host.signRequester),
      randomUUID(),
      { baseUrl: ownerBaseUrl(search), compositionRevision, idempotencyKey: randomUUID() },
    ),
  );
  return { expectedCatalogBasis, requestId };
});
export const publishSlice = Effect.fn('Discovery.publishSlice')(function* publishSlice(
  host: Host,
  kind: 'ENROLL' | 'RECONCILE',
  slice: Slice,
) {
  const { expectedCatalogBasis, requestId } = yield* requestSlice(host, kind, slice);
  return yield* runSlice(host, slice, expectedCatalogBasis, requestId, kind);
});

const requestEnrollment = Effect.fnUntraced(function* requestEnrollment(host: Host, slice: Slice) {
  const { admin, legalEntityId, tenantId } = host;
  const request = yield* requestSlice(host, 'ENROLL', slice);
  return { ...slice, ...request, admin, legalEntityId, tenantId };
});

// A sealed Product lane can wait for the next idle wake while its group indexes build. Admit both
// slices in order before starting the worker so the two publications can share that wait.
export const enrollSlicePair = Effect.fn('Discovery.enrollSlicePair')(function* enrollSlicePair(
  host: Host,
  first: Slice,
  second: Slice,
  secondHost: Host = host,
) {
  if (host.worker !== secondHost.worker) {
    return yield* Effect.fail(new Error('Discovery fixture: paired enrollments require the same worker deployment'));
  }
  const firstRequest = yield* requestEnrollment(host, first);
  const secondRequest = yield* requestEnrollment(secondHost, second);
  const [a, b] = yield* runDiscoveryEnrollmentPair({ ...host.worker, ...firstRequest }, secondRequest, host.wake);
  return [
    { ...first, catalogBasis: firstRequest.expectedCatalogBasis, projectionRevision: a.projectionRevision },
    { ...second, catalogBasis: secondRequest.expectedCatalogBasis, projectionRevision: b.projectionRevision },
  ] as const;
});

const enrollBilingual = (host: Host, slice: Pick<Slice, 'marketId' | 'storefrontAppId'>) =>
  enrollSlicePair(host, { ...slice, languageTag }, { ...slice, languageTag: discoveryEnglish.languageTag });

export const initializePopulation = Effect.fn('Discovery.initializePopulation')(function* initializePopulation(
  host: Host,
) {
  const { compositionRevision, ownerBaseUrl, signBuyer, tenantId } = host;
  // Catalog must check Cart's complete open-selection population even for non-selectable packaging.
  const population = yield* runDiscoveryOwnerAction(
    'initialize-population-authority',
    InitializePopulationAuthorityResultSchema,
    executeInitializePopulationAuthorityWithAuthorization(
      {},
      Redacted.value(yield* signBuyer(cart, false)),
      randomUUID(),
      {
        baseUrl: ownerBaseUrl(cart),
        compositionRevision,
        idempotencyKey: randomUUID(),
      },
    ),
  );
  if (population.tenantId !== tenantId || population.generation !== '0') {
    return yield* Effect.fail(new Error('Discovery fixture: unexpected Cart population authority'));
  }
  return population;
});

// Keep the deployment and the public app identifier fixed. Enroll a different operator, client and seller.
const prepareSecondStorefront = Effect.fn('Discovery.prepareSecondStorefront')(function* prepareSecondStorefront(
  primary: Host,
  storefrontAppId: string,
) {
  const host = { ...primary, ...(yield* primary.second) };
  const { admin, compositionRevision, legalEntityId, ownerBaseUrl, signBuyer, storefront, tenantId } = host;
  if (
    tenantId === primary.tenantId ||
    legalEntityId === primary.legalEntityId ||
    host.staffPrincipalId === primary.staffPrincipalId ||
    storefront.principalId === primary.storefront.principalId
  ) {
    return yield* Effect.fail(new Error('Discovery fixture: second storefront requires independent authority'));
  }
  const access = { compositionRevision, ownerBaseUrl, signBuyer, tenantId };
  const { storefrontRegistrationId } = yield* registerStorefront(host, storefrontAppId);
  yield* initializePopulation(host);
  const { productIds, variantIds } = yield* seedDiscoverySecondCatalog(access);
  const secondPage = yield* seedDiscoverySecondPage(access);
  const { commercialScope, marketId, suspendMarket } = yield* seedDiscoverySecondPolicy({
    ...access,
    legalEntityId,
    productIds,
    storefrontAppId,
    storefrontRegistrationId,
  });
  const slice = { marketId, storefrontAppId };
  const [cs, en] = yield* enrollBilingual(host, slice);
  const verify = (lane: typeof cs) =>
    verifyDiscoveryCodeAttribution({
      ...lane,
      admin,
      kind: 'currentSku',
      legalEntityId,
      productId: productIds[0],
      tenantId,
      variantId: variantIds[0],
    });
  return {
    activate: activateDiscoveryContentField({ ...access, storefrontAppId }),
    commercialScope,
    principalId: host.staffPrincipalId,
    second: {
      ...slice,
      clientId: storefront.principalId,
      englishProjectionRevision: en.projectionRevision,
      legalEntityId,
      productIds,
      projectionRevision: cs.projectionRevision,
      storefrontRegistrationId,
      tenantId,
      variantIds,
    },
    secondPage,
    // Suspend through the owner only after the last Guest read, then fence B without retiring its slices.
    // Search observes the suspension as B's own notice: B is quiescent only after that notice is consumed, B's runner turned after it and every superseded wake of B ran.
    interrupt: Effect.gen(function* interrupt() {
      yield* host.grantRecoveryAccess;
      yield* suspendMarket;
      const target = { ...slice, languageTag };
      const request = yield* requestSlice(host, 'RECOVER', target);
      yield* runDiscoveryUnservedCycle({
        ...host.worker,
        ...request,
        ...target,
        admin,
        awaitedNoticeWorkerKey: observeMarketCatalogMarketSuspendedWorker.descriptor.workerKey,
        legalEntityId,
        tenantId,
      });
      return request.requestId;
    }),
    signOperator: signBuyer(search, true),
    storefront,
    verify: verify(cs).pipe(Effect.andThen(verify(en))),
  };
});

// The four-lane rebuild and facet checks need the bilingual Products, not the recovery journey's
// ranking and maximum-page corpora. Give both storefronts a single independent seller and policy.
const runLayeringJourney = Effect.fn('Discovery.layering')(function* runLayeringJourney(
  host: Host,
  { access, guest, policy }: Effect.Success<ReturnType<typeof seedRetailShop>>,
) {
  const { admin, compositionRevision, legalEntityId, ownerBaseUrl, signBuyer, tenantId } = host;
  const { limitProductIds, storefrontAppId } = policy;
  const { 3: pinnedProductId, 4: secondProductId } = limitProductIds;
  if (pinnedProductId === undefined || secondProductId === undefined) {
    return yield* Effect.fail(new Error('Discovery fixture: missing the second storefront Products'));
  }
  const { marketId: firstMarketId, probe, withdrawProbe } = yield* seedDiscoveryMetricPolicy({ ...access, ...policy });
  const current = { languageTag, storefrontAppId };
  const slice = { ...current, marketId: firstMarketId };
  yield* enrollBilingual(host, slice);
  const governance = { compositionRevision, current, ownerBaseUrl, signBuyer };
  // Recreate A's own lexicon and products-only relevance override before changing the Tenant default.
  yield* saveDiscoveryLexiconDraft({ ...governance, storefrontAppId }, discoveryLexiconAddChanges);
  yield* activateDiscoveryOptions(governance, { kind: 'STOREFRONT', storefrontAppId }, discoveryRelevanceOrder);

  // A second Guest-only storefront of the same seller, with its own client, Market and Czech and English lanes.
  yield* Effect.logInfo('D26 scenario I1/I8 and G5: second storefront, Tenant layering, activation during rebuild');
  const extra = yield* host.extraStorefront;
  const secondAppId = randomUUID();
  const { storefrontRegistrationId } = yield* registerStorefront({ ...host, storefront: extra }, secondAppId);
  const { marketId, withdraw } = yield* seedDiscoverySecondPolicy({
    compositionRevision,
    legalEntityId,
    ownerBaseUrl,
    probe,
    productIds: [pinnedProductId, secondProductId],
    signBuyer,
    storefrontAppId: secondAppId,
    storefrontRegistrationId,
    tenantId,
  });
  yield* enrollBilingual(host, { marketId, storefrontAppId: secondAppId });
  const firstGuest = yield* mintDiscoveryGuestClient(guest);
  const secondGuest = yield* mintDiscoveryGuestClient({ ...guest, storefront: extra });
  const second = { kind: 'STOREFRONT', storefrontAppId: secondAppId } as const;
  if (!withdraw) {
    return yield* Effect.fail(new Error('Missing second race withdrawal'));
  }
  yield* runDiscoveryLayering(
    {
      first: firstGuest,
      probe,
      second: secondGuest,
      synonymProductId: pinnedProductId,
      withdraw: Effect.andThen(withdrawProbe, withdraw),
    },
    {
      activateSecond: activateDiscoveryOptions(governance, second, { defaultSort: 'RELEVANCE' }),
      activateTenant: activateDiscoveryOptions(governance, { kind: 'TENANT' }, { defaultSort: 'TITLE_ASC' }),
      prepareSecond: activateDiscoveryOptions(governance, second, { defaultSort: 'TITLE_ASC' }),
      rebuildFirst: (during, rolledBack) =>
        Effect.gen(function* rebuildFirst() {
          const reconciled = yield* requestSlice(host, 'RECONCILE', slice);
          const { projectionRevision } = yield* runSlice(
            host,
            slice,
            reconciled.expectedCatalogBasis,
            reconciled.requestId,
          );
          const request = yield* requestSlice(host, 'REBUILD', slice);
          return yield* holdDiscoveryReplacement(
            { ...host.worker, ...slice, ...request, admin, legalEntityId, projectionRevision, tenantId },
            during,
            rolledBack,
          );
        }),
      reseal: Effect.forEach(
        [
          slice,
          { ...slice, languageTag: discoveryEnglish.languageTag },
          { languageTag: slice.languageTag, marketId, storefrontAppId: secondAppId },
          { languageTag: discoveryEnglish.languageTag, marketId, storefrontAppId: secondAppId },
        ],
        (lane) => publishSlice(host, 'RECONCILE', lane),
        { discard: true },
      ),
      rollbackSecond: (source) => rollbackDiscoveryStorefront({ ...governance, storefrontAppId: secondAppId }, source),
    },
  );
  return yield* runDiscoveryProspective(
    {
      access: { compositionRevision, ownerBaseUrl, signBuyer, tenantId },
      firstOnlyCandidates: limitProductIds,
      selectedProductId: secondProductId,
      sharedProductId: pinnedProductId,
    },
    {
      first: mintDiscoveryGuestClient(guest),
      reconcile: Effect.all([
        publishSlice(host, 'RECONCILE', slice),
        publishSlice(host, 'RECONCILE', { languageTag: slice.languageTag, marketId, storefrontAppId: secondAppId }),
      ]),
      second: mintDiscoveryGuestClient({ ...guest, storefront: extra }),
    },
  );
});

// Each journey creates its own storefront and Catalog, with the same bilingual Products.
const seedRetailShop = Effect.fnUntraced(function* seedRetailShop(host: Host) {
  const { compositionRevision, legalEntityId, ownerBaseUrl, signBuyer, tenantId } = host;
  const access = { compositionRevision, ownerBaseUrl, signBuyer, tenantId };
  const { storefrontAppId, storefrontRegistrationId } = yield* registerStorefront(host, randomUUID());
  const population = yield* initializePopulation(host);
  const { catalog, permittedSources, pricingCategory, revokeSkuLookup } = yield* seedDiscoveryCatalog(access);
  const { deniedProductId, deniedVariantId } = yield* seedDiscoveryDeniedProduct(access);
  const definitionRef = yield* seedDiscoveryPrivateDefinition(access);
  const { axis, dualVariantId, gtinVariantId, limitProductIds, pieceUnit, unpricedVariantId } =
    yield* seedDiscoveryLimitProducts(access, definitionRef, population.generation);
  const policy = {
    deniedProductId,
    hiddenProductId: catalog.hidden,
    legalEntityId,
    limitProductIds,
    permittedProductId: catalog.permitted,
    retailProfileId: host.retail.profileId,
    storefrontAppId,
    storefrontRegistrationId,
    tenantId,
  };
  const guest = {
    catalog,
    d24BaseUrl: ownerBaseUrl(edge),
    shellBaseUrl: host.environment.ONTOS_SHELL_GATEWAY_BASE_URL,
    storefront: host.storefront,
  };
  const retailInput = {
    catalog,
    cccBaseUrl: ownerBaseUrl(customerContext),
    deniedProductId,
    deniedVariantId,
    dualVariantId,
    failureSummary: host.failureSummary,
    limitProductIds,
    retail: host.retail,
    searchTranscript: host.searchTranscript,
  };
  return {
    access,
    axis,
    definitionRef,
    gtinVariantId,
    guest,
    permittedSources,
    pieceUnit,
    policy,
    pricingCategory,
    retailInput,
    revokeSkuLookup,
    unpricedVariantId,
  };
});

export const runDiscoveryLayeringHost = Effect.gen(function* runDiscoveryLayeringHost() {
  const host = yield* startDiscoveryHost(yield* GuestDiscoveryRelease);
  yield* seedRetailShop(host).pipe(
    Effect.flatMap((shop) => runLayeringJourney(host, shop)),
    Effect.tapCause(() => host.logDiagnostics),
  );
});

const bindMetricPurchases = Effect.fnUntraced(function* bindMetricPurchases(
  host: Host,
  bindings: Effect.Success<ReturnType<typeof seedDiscoveryPolicy>>,
) {
  const { legalEntityId, tenantId } = host;
  // Test setup only: the Product administration API proves VISIBILITY, not PURCHASE.
  // Use Assortment's fixture before publication so the slice includes the new policy generation.
  const purchases = guestVisibilityFixture(host.assortment, { legalEntityId, tenantId });
  for (const binding of bindings.metricPurchases) {
    yield* purchases.bind(binding);
  }
});

const runMetricJourney = Effect.fnUntraced(function* runMetricJourney(host: Host, scenario: MetricScenario) {
  const { access, axis, gtinVariantId, guest, pieceUnit, policy, pricingCategory, retailInput, unpricedVariantId } =
    yield* seedRetailShop(host);
  const { limitProductIds, storefrontAppId } = policy;
  const unitId = pieceUnit.unit.resourceId;
  yield* classifyDiscoveryRetail(access, pricingCategory, limitProductIds);
  const bindings = yield* seedDiscoveryMetricPolicy({ ...access, ...policy });
  yield* bindMetricPurchases(host, bindings);
  const { marketId } = bindings;
  const current = { languageTag, storefrontAppId };
  const { projectionRevision } = yield* publishSlice(host, 'ENROLL', { ...current, marketId });
  const activate = (options: (typeof discoveryMetricPolicies)[keyof typeof discoveryMetricPolicies]) =>
    activateDiscoveryOptions({ ...access, current }, { kind: 'STOREFRONT', storefrontAppId }, options);
  yield* activate(discoveryMetricPolicies.matching);
  const client = yield* makeDiscoveryMetricClient(guest);
  const read = yield* openDiscoveryMetrics({ ...client, ...retailInput, marketId, projectionRevision });
  yield* runDiscoveryMetrics(
    host,
    { axis, client, gtinVariantId, limitProductIds, marketId, storefrontAppId, unitId, unpricedVariantId },
    read,
    activate(discoveryMetricPolicies.product),
    scenario,
  );
});

export const runDiscoveryMetricHost = Effect.fnUntraced(function* runDiscoveryMetricHost(scenario: MetricScenario) {
  const host = yield* startDiscoveryHost(yield* prepareDiscoveryRelease('metrics'));
  yield* runMetricJourney(host, scenario).pipe(Effect.tapCause(() => host.logDiagnostics));
});

const runNoticeJourney = Effect.fnUntraced(function* runNoticeJourney(host: Host) {
  const { admin, legalEntityId, tenantId } = host;
  const { access, guest, policy } = yield* seedRetailShop(host);
  const { limitProductIds, storefrontAppId, storefrontRegistrationId } = policy;
  const { rankingProductIds } = yield* seedDiscoveryRankingProducts(access);
  const { maximumProductIds } = yield* seedDiscoveryMaximumProducts(access);
  const { commercialScope, marketId } = yield* seedDiscoveryPolicy({
    ...access,
    ...policy,
    maximumProductIds,
    rankingProductIds,
  });
  const slice = { languageTag, marketId, storefrontAppId };
  yield* publishSlice(host, 'ENROLL', slice);
  // G2 and G3 (#1698, #1699): only Catalog's notice tells Search about a later rename. No request follows it,
  // and the same notice delivered again, or an older one, changes no public answer or count.
  const { 3: renamedProductId } = limitProductIds;
  if (renamedProductId === undefined) {
    return yield* Effect.fail(new Error('Discovery fixture: missing the notice Product'));
  }
  yield* Effect.logInfo('D26 scenario G2/G3: owner notice intake and redelivery');
  const { bearer: noticeBearer } = yield* mintDiscoveryGuestClient(guest);
  const ownerNotice = {
    cycle: (requestId: string, basis: CatalogSearchBasis, acknowledged: Effect.Effect<boolean, Error>) =>
      runDiscoveryNoticeCycle(
        { ...host.worker, ...slice, admin, expectedCatalogBasis: basis, legalEntityId, requestId, tenantId },
        acknowledged,
      ),
    observeBasis: Effect.gen(function* observeBasis() {
      return yield* discoveryCatalogBasis(tenantId, yield* observeCatalog(host), languageTag);
    }),
    reconcile: Effect.gen(function* reconcile() {
      const request = yield* requestSlice(host, 'RECONCILE', slice);
      const { projectionRevision: reconciledRevision } = yield* runSlice(
        host,
        slice,
        request.expectedCatalogBasis,
        request.requestId,
      );
      return { ...request, projectionRevision: reconciledRevision };
    }),
  };
  const { renamedName } = yield* runDiscoveryNotice(
    {
      admin,
      bearer: noticeBearer,
      d24BaseUrl: guest.d24BaseUrl,
      legalEntityId,
      productId: renamedProductId,
      tenantId,
    },
    {
      ...ownerNotice,
      rename: (name) =>
        renameDiscoveryProduct(access, {
          description: discoveryLimitDescription(3),
          expectedRevision: 1,
          name,
          productId: renamedProductId,
        }),
    },
  );
  // E2 and G2 (#1684, #1698): Catalog moves, then renames, a Category. Only its notices tell Search, and the
  // SUBTREE filter, the hits and the Category counts follow the Current hierarchy without a Product edit.
  yield* Effect.logInfo('D26 scenario E2/G2: Category move and rename reach hits, filters and counts');
  const { bearer: categoryBearer } = yield* mintDiscoveryGuestClient(guest);
  yield* runDiscoveryCategoryMove(
    {
      access,
      admin,
      bearer: categoryBearer,
      d24BaseUrl: guest.d24BaseUrl,
      legalEntityId,
      productId: renamedProductId,
      productName: renamedName,
    },
    ownerNotice,
  );
  // G4 (#1700): a scheduled Assortment change ends a hit at its instant, by time alone. Runs last: it hides a Product.
  yield* Effect.logInfo('D26 scenario G4: scheduled Assortment change');
  return yield* runDiscoveryScheduledChange({
    ...access,
    ...slice,
    admin,
    bearer: (yield* mintDiscoveryGuestClient(guest)).bearer,
    commercialScope,
    d24BaseUrl: guest.d24BaseUrl,
    legalEntityId,
    rankingProductIds,
    storefrontRegistrationId,
  });
});

export const runDiscoveryNoticeHost = Effect.gen(function* runDiscoveryNoticeHost() {
  const host = yield* startDiscoveryHost(yield* GuestDiscoveryRelease);
  yield* runNoticeJourney(host).pipe(Effect.tapCause(() => host.logDiagnostics));
});

const runDiscoveryJourney = Effect.fnUntraced(function* runDiscoveryJourney(host: Host) {
  const { admin, compositionRevision, legalEntityId, ownerBaseUrl, signBuyer, tenantId } = host;
  const {
    access,
    axis,
    definitionRef,
    gtinVariantId,
    guest,
    permittedSources,
    pieceUnit,
    policy: basePolicy,
    pricingCategory,
    retailInput,
    revokeSkuLookup,
  } = yield* seedRetailShop(host);
  const { catalog, deniedProductId, deniedVariantId, dualVariantId, limitProductIds } = retailInput;
  const { storefrontAppId, storefrontRegistrationId } = basePolicy;
  const { knownVariantId, rankingProductIds, revokeKnownLookup } = yield* seedDiscoveryRankingProducts(access);
  const { maximumProductIds } = yield* seedDiscoveryMaximumProducts(access);
  const packaging = yield* seedDiscoveryPackage(access, permittedSources, pieceUnit);
  const categories = yield* seedDiscoveryCategories(access, catalog, 'limits');
  yield* classifyDiscoveryRetail(access, pricingCategory, limitProductIds);
  const content = yield* seedDiscoveryContent(access, 'limits');
  const policy = { ...basePolicy, maximumProductIds, rankingProductIds };
  const bindings = yield* seedDiscoveryPolicy({ ...access, ...policy });
  yield* bindMetricPurchases(host, bindings);
  const { allowInventoryProduct, commercialScope, conflictFirst, conflictSecond, marketId, revokeVisibility } =
    bindings;
  // The market and policy already admit this Guest. Only the mandatory Search publication is missing.
  const finishGuest = yield* startDiscoveryGuest(guest);
  const existing = yield* admin`
    select 1 from commerce_search.discovery_slices
    where tenant_id = ${tenantId} and selling_legal_entity_id = ${legalEntityId}
      and storefront_app_id = ${storefrontAppId} and language_tag = ${languageTag}
      and channel = 'B2C' and subject_class = 'GUEST' limit 1
  `;
  if (existing.length !== 0) {
    return yield* Effect.fail(new Error('Discovery fixture: Guest slice already enrolled before recovery'));
  }
  // One seller owns both slices. Finish and stop each worker before starting another.
  const slice = { languageTag, marketId, storefrontAppId };
  const firstPublication = yield* publishSlice(host, 'ENROLL', slice);
  // Interrupt a fully staged rebuild before activation. Do not repair or enqueue another request:
  // the worker must resume the same generation on its own durable continuation.
  const interruption = yield* runDiscoveryInterruption(
    {
      ...(yield* mintDiscoveryGuestClient(guest)),
      catalog,
      projectionRevision: firstPublication.projectionRevision,
    },
    (probe) =>
      Effect.gen(function* replace() {
        const request = yield* requestSlice(host, 'REBUILD', slice);
        return yield* interruptDiscoveryReplacement(
          {
            ...host.worker,
            ...slice,
            ...request,
            admin,
            legalEntityId,
            projectionRevision: firstPublication.projectionRevision,
            tenantId,
          },
          probe,
        );
      }),
  );
  const enrolled = { ...firstPublication, projectionRevision: interruption.inventoryStartRevision };
  const fenceProbe = {
    ...slice,
    admin,
    catalog,
    legalEntityId,
    observeFence: (sourceEpoch: string, productId: string) =>
      observeCatalog(host, { productId, sourceEpoch }).pipe(
        Effect.mapError(() => new Error('Discovery fixture: Catalog fence unavailable')),
      ),
    tenantId,
  };
  // Starting from a stopped worker, remove a known lookup and introduce an entirely new Product.
  const finishInventory = yield* startDiscoveryInventory({
    ...(yield* mintDiscoveryGuestClient(guest)),
    ...enrolled,
    ...fenceProbe,
    createInventoryProduct: seedDiscoveryInventoryProduct(access).pipe(
      Effect.tap(({ productId }) => allowInventoryProduct(productId)),
    ),
    knownVariantId,
    limitProductIds,
    rankingProductIds,
    revokeKnownLookup,
  });
  const initial = yield* publishSlice(host, 'RECONCILE', slice);
  const inventory = yield* finishInventory(initial);
  // Enroll the unrelated seller while A is current, before the next stopped-worker window.
  const other = yield* prepareSecondStorefront(host, storefrontAppId);
  const tenants = {
    first: {
      clientId: host.storefront.principalId,
      deniedProductId,
      deniedVariantId,
      legalEntityId,
      marketId,
      storefrontAppId,
      storefrontRegistrationId,
      tenantId,
    },
    second: other.second,
  };
  // Independently exercise a reversible grant gap with the now-complete inventory held constant.
  const finishLoss = yield* startDiscoveryLoss({
    ...(yield* mintDiscoveryGuestClient(guest)),
    ...initial,
    ...fenceProbe,
    revokeSkuLookup,
  });
  const expectedCatalogBasis = yield* discoveryCatalogBasis(tenantId, yield* observeCatalog(host), languageTag);
  yield* other.verify;
  const verifyUnaffected = yield* startDiscoveryUnaffected({ admin, second: tenants.second });
  const rebuild = yield* requestDiscoveryRebuild({
    admin,
    baseUrl: ownerBaseUrl(search),
    catalog,
    compositionRevision,
    initialProjectionRevision: initial.projectionRevision,
    requesterId: host.requesterId,
    scope: { legalEntityId, marketId, storefrontAppId, tenantId },
    signRequester: host.signRequester,
    signStaff: signBuyer(search, true),
    staffPrincipalId: host.staffPrincipalId,
  });
  const secondary = yield* host.secondarySeller;
  if (
    secondary.legalEntityId === legalEntityId ||
    secondary.requesterId === host.requesterId ||
    tenants.second.tenantId === tenantId
  ) {
    return yield* Effect.fail(new Error('Discovery REBUILD: missing a distinct other seller and foreign Tenant'));
  }
  const otherScope = {
    admin,
    admitted: { legalEntityId, tenantId },
    issueRequesterFor: host.issueRequesterFor,
    requesterId: host.requesterId,
  };
  // Each requester acts only for its registered company. The second seller's own REBUILD must not change the first
  // seller's queue, and the original requester cannot select the foreign Tenant (#1709 H, G).
  yield* requestOtherSellerRebuild({
    admin,
    admitted: otherScope.admitted,
    baseUrl: ownerBaseUrl(search),
    compositionRevision,
    issueRequesterFor: secondary.issueRequesterFor,
    requesterId: secondary.requesterId,
    target: { ...tenants.first, legalEntityId: secondary.legalEntityId },
  });
  yield* checkForeignTenantRebuild({ ...otherScope, target: tenants.second });
  const reconciled = yield* runSlice(host, slice, expectedCatalogBasis, rebuild.requestId);
  const lossProof = yield* finishLoss(reconciled);
  const { projectionRevision } = reconciled;
  yield* verifyUnaffected;
  yield* other.verify;
  const rebuildProof = yield* rebuild.finish({ lossProof, projectionRevision });
  const { projectionRevision: englishProjectionRevision } = yield* publishSlice(host, 'ENROLL', {
    ...slice,
    languageTag: discoveryEnglish.languageTag,
  });
  // The English enrollment must not change the recovered Czech publication.
  yield* verifyDiscoveryCodeAttribution({
    ...slice,
    admin,
    catalogBasis: reconciled.expectedCatalogBasis,
    kind: 'currentSku',
    legalEntityId,
    productId: catalog.permitted,
    projectionRevision,
    tenantId,
    variantId: catalog.permittedVariant,
  });
  const diagnosticsProof = yield* runDiscoveryDiagnostics({
    baseUrl: ownerBaseUrl(search),
    composition: host.composition,
    englishProjectionRevision,
    projectionRevision,
    signDenied: other.signOperator,
    signOperator: signBuyer(search, true),
    tenants,
  });
  const verifyNoHistory = yield* startDiscoveryNoHistory({ admin, clientId: tenants.first.clientId, tenantId });
  const offset = (yield* host.edgeTranscript).length;
  const { client, guestProof } = yield* finishGuest(projectionRevision);
  const readAuditProof = yield* verifyDiscoveryReadAudit({
    catalog,
    composition: host.composition,
    guestProof,
    projectionRevision,
    tenants,
    transcript: host.edgeTranscript.pipe(Effect.map((text) => text.slice(offset))),
    verifyNoHistory,
  });
  // The runner's promotion already pointed this slice at the serving Category and Content units of the shipped
  // defaults (promote_lane waits for them), so groups are asked before activation; no pointers answers SEARCH_UNAVAILABLE (#1639 #1769).
  const groups = { ...client, ...categories, catalog, content, limitProductIds, projectionRevision };
  const groupsProof = yield* runDiscoveryGroups(groups);
  yield* Effect.logInfo('D26 scenario H3-LEXICAL: Category and Content typo');
  yield* observeDiscoveryGroupLexical({ bearer: client.bearer, d24BaseUrl: groups.d24BaseUrl });
  const staffRefusalProof = yield* runDiscoveryStaffRefusal({
    ...client,
    catalog,
    projectionRevision,
    staffPrincipalId: host.staffPrincipalId,
  });
  const gtin = {
    ...client,
    ...packaging,
    ...slice,
    admin,
    catalog,
    gtin: discoveryPackageGtin,
    legalEntityId,
    projectionRevision,
    tenantId,
  };
  // Pin both locales before and after the query-only configuration change.
  const attribution = {
    ...gtin,
    kind: 'gtin' as const,
    productId: catalog.permitted,
    variantId: catalog.permittedVariant,
  };
  const englishAttribution = verifyDiscoveryCodeAttribution({
    ...attribution,
    languageTag: discoveryEnglish.languageTag,
    projectionRevision: englishProjectionRevision,
  });
  yield* englishAttribution;
  const publicationProof = yield* verifyDiscoveryPublication({
    ...client,
    catalog,
    englishProjectionRevision,
    groupsProof,
    projectionRevision,
    publication: yield* startDiscoveryPublication(access),
    settle: Effect.gen(function* settleContent() {
      const basis = yield* discoveryCatalogBasis(tenantId, yield* observeCatalog(host), languageTag);
      const settledLane = yield* runDiscoveryCycleUntil(
        {
          ...host.worker,
          ...slice,
          admin,
          expectedCatalogBasis: basis,
          legalEntityId,
          requestId: rebuild.requestId,
          tenantId,
        },
        discoveryContentUnitsCurrent({ admin, legalEntityId, tenantId }),
        'the Content group units covering the latest Content change',
      );
      return settledLane.projectionRevision;
    }),
  });
  const gtinProof = yield* runDiscoveryPackage(gtin);
  const questionInput = {
    compositionRevision,
    draftRevisionId: content.draftRevisionId,
    ...groups,
    admin,
    dualVariantId,
    gtinVariantId,
    legalEntityId,
    marketId,
    redVariantId: axis.redVariantId,
    storefrontAppId,
    tenantId,
  };
  const { privateFactsProof, questionsProof } = yield* runDiscoveryQuestions(questionInput);
  const { authBindingId, bindingId, partyId, principalId, profileId } = host.retail;
  const { bearer: secondBearer } = yield* mintDiscoveryGuestClient({
    d24BaseUrl: guest.d24BaseUrl,
    shellBaseUrl: guest.shellBaseUrl,
    storefront: other.storefront,
  });
  yield* other.verify;
  // B keeps the PAGE published. Disable title matching before either tenant opens a cursor.
  const fieldsetProof = yield* verifyDiscoveryFieldset({
    ...client,
    activate: other.activate,
    catalog,
    composition: host.composition,
    englishProjectionRevision,
    groupsProof,
    page: content.page,
    projectionRevision,
    secondBearer,
    secondPage: other.secondPage,
    tenants,
  });
  yield* verifyUnaffected;
  const observeGuestVisibility = Effect.gen(function* observeVisibility() {
    const first = yield* observeDiscoveryGuestVisibility({
      ...tenants.first,
      admin,
      assortment: host.assortment,
      commercialScope,
      deniedProductIds: [catalog.hidden, deniedProductId],
      eligibleProductIds: [catalog.permitted],
      languageTag,
      principalId: host.staffPrincipalId,
      projectionRevision,
    });
    const second = yield* observeDiscoveryGuestVisibility({
      ...tenants.second,
      admin,
      assortment: host.assortment,
      commercialScope: other.commercialScope,
      deniedProductIds: [],
      eligibleProductIds: tenants.second.productIds,
      languageTag: discoveryEnglish.languageTag,
      principalId: other.principalId,
      projectionRevision: tenants.second.englishProjectionRevision,
    });
    return [first, second] as const;
  });
  const finishCompatibility = yield* startDiscoveryCompatibility({ ...groups, axis, groupsProof });
  // Restore lexical defaults before issuing cursors for the later products-only transition.
  const configuration = { ...access, groupsProof, storefrontAppId };
  const { maximumPolicyProof, restoredProof } = yield* verifyDiscoveryMaximum({
    ...groups,
    axis,
    composition: host.composition,
    configuration,
    dualVariantId,
    groupsProof,
    gtinVariantId,
    maximumProductIds,
    questionsProof,
    rankingProductIds,
    repeatQuestions: (maximumProof) =>
      runDiscoveryQuestions(questionInput, maximumProof).pipe(Effect.map(({ questionsProof: repeated }) => repeated)),
    tenants,
  });
  const finishTenants = yield* startDiscoveryTenants({
    ...groups,
    englishProjectionRevision,
    groupsProof,
    observeGuestVisibility,
    secondBearer,
    tenants,
  });
  const cursor = yield* startDiscoveryCursor({ ...groups, axis });
  const finishLexical = yield* startDiscoveryLexical({ ...groups, englishProjectionRevision, groupsProof });
  const moduleApiKey = host.credentials.get(edge);
  if (moduleApiKey === undefined) {
    return yield* Effect.fail(new Error('Discovery fixture: missing storefront delegation authority'));
  }
  const activateProducts = activateDiscoveryProductsOnly({
    ...configuration,
    preview: {
      bearer: client.bearer,
      hiddenProductId: catalog.hidden,
      moduleApiKey,
      productId: catalog.permitted,
      rankingProductIds,
      shellBaseUrl: guest.shellBaseUrl,
      signPreviewStaff: host.signPreviewStaff,
    },
    restoredProof,
  });
  const { activation: configurationProof, proof: retailProof } = yield* runDiscoveryRetail(
    {
      ...client,
      ...retailInput,
      marketId,
      projectionRevision,
      verifyDisclosure: verifyDiscoveryRetailDisclosure({
        admin,
        authBindingId,
        bindingId,
        catalog,
        deniedProductId,
        inventoryProductId: inventory.inventoryProductId,
        legalEntityId,
        limitProductIds,
        marketId,
        maximumProductIds,
        partyId,
        principalId,
        profileId,
        rankingProductIds,
        storefrontAppId,
        tenantId,
      }),
    },
    activateProducts,
  );
  const cursorProof = yield* cursor.afterActivation(configurationProof);
  const compatibilityProof = yield* finishCompatibility(configurationProof);
  const productsOnlyProof = yield* runDiscoveryProductsOnly({ ...groups, configurationProof, groupsProof });
  const lexicalProof = yield* finishLexical({ configurationProof, productsOnlyProof });
  const tenantsProof = yield* finishTenants({ configurationProof, productsOnlyProof });
  yield* other.verify;
  const localeProof = yield* verifyDiscoveryLocaleChange(cursorProof, englishProjectionRevision);
  const refusedPolicyProof = yield* rejectDiscoveryPrivatePolicy({
    ...configuration,
    configurationProof,
    definitionRef,
  });
  const policyIsolationProof = yield* verifyDiscoveryPolicyIsolation({
    ...groups,
    configurationProof,
    productsOnlyProof,
    refusedPolicyProof,
  });
  const ranking = {
    ...groups,
    configurationProof,
    englishProjectionRevision,
    groupsProof,
    productsOnlyProof,
    rankingConfiguration: configuration,
    rankingProductIds,
    refusedPolicyProof,
    tenants,
    tenantsProof,
  };
  const rankingProof = yield* verifyDiscoveryRanking(ranking);
  // Signed Retail requires exact Catalog epochs. Only Guest can serve the sealed lane across a draft insert.
  const hiddenProof = yield* runDiscoveryHidden({
    ...access,
    ...groups,
    ...fenceProbe,
    ...reconciled,
    ...(yield* mintDiscoveryGuestClient(guest)),
    axis,
    composition: host.composition,
    groupsProof,
    ranking,
    rankingProof,
    tenants,
  });
  const finishOrder = yield* startDiscoveryOrder(cursorProof);
  // Query-only settings must not swap or invalidate the serving publication underneath these observations.
  yield* verifyDiscoveryCodeAttribution(attribution);
  yield* englishAttribution;
  // Replacing the Allow invalidates the search population. Do it only after every positive Search read.
  const detailProof = yield* runDiscoveryDetail({
    ...client,
    catalog,
    marketId,
    projectionRevision,
    restricted: Redacted.make([
      ...Object.values(tenants.first),
      packaging.packageDefinitionId,
      definitionRef.resourceId,
      Redacted.value(host.storefront.secret),
      Redacted.value(moduleApiKey),
      host.staffPrincipalId,
      authBindingId,
      bindingId,
      partyId,
      principalId,
      profileId,
      host.retail.email,
      Redacted.value(host.retail.password),
      categories.hiddenCategory,
      ...Object.values(content.hidden),
      content.draftRevisionId,
      other.secondPage.contentId,
      other.secondPage.revisionId,
      other.secondPage.variantId,
      dualVariantId,
      gtinVariantId,
      ...limitProductIds,
      tenants.second.clientId,
      tenants.second.tenantId,
      tenants.second.legalEntityId,
      tenants.second.marketId,
      tenants.second.storefrontRegistrationId,
      ...tenants.second.productIds,
      ...tenants.second.variantIds,
      Redacted.value(secondBearer),
      Redacted.value(other.storefront.secret),
    ]),
    revokeVisibility: Effect.asVoid(revokeVisibility),
  });
  const revocationProof = yield* verifyDiscoveryRevocation(cursorProof, detailProof);
  const orderProof = yield* finishOrder(revocationProof);
  const observe = observeDiscoveryOmissions({
    ...policy,
    ...slice,
    admin,
    assortment: host.assortment,
    commercialScope,
    principalId: host.staffPrincipalId,
    projectionRevision,
  });
  const omissionProof = yield* verifyDiscoveryOmissions(orderProof, { conflictFirst, conflictSecond, observe });
  // RECOVER fences the whole seller. Check both locales and B's unchanged abandoned work, not the enqueue ACK.
  const recover = runDiscoveryRecovery({
    baseUrl: ownerBaseUrl(search),
    composition: host.composition,
    englishProjectionRevision,
    projectionRevision,
    recoverFirst: Effect.gen(function* recoverFirst() {
      const { expectedCatalogBasis: basis, requestId } = yield* requestSlice(host, 'RECOVER', slice);
      const recovered = yield* runSlice(host, slice, basis, requestId);
      return yield* observeDiscoveryRecovered({
        admin,
        first: tenants.first,
        projectionRevision: recovered.projectionRevision,
        requestId,
      });
    }),
    signFirst: signBuyer(search, true),
    signSecond: other.signOperator,
    startUnverified: other.interrupt.pipe(
      Effect.flatMap((requestId) => startDiscoveryUnverified({ admin, requestId, second: tenants.second })),
    ),
    tenants,
  });
  const { rejectLateAllow } = yield* revokeVisibility;
  const recovery = yield* runDiscoveryRestriction(
    {
      catalog,
      composition: host.composition,
      configurationProof,
      cursorProof,
      detailProof,
      englishProjectionRevision,
      groupsProof,
      lexicalProof,
      limitProductIds,
      productsOnlyProof,
      projectionRevision,
      revocationProof,
      tenants,
    },
    {
      guest: mintDiscoveryGuestClient(guest),
      observeDenied: observe(2),
      observeRecovered: ({ recoveredEnglishRevision, recoveredRevision }) =>
        Effect.gen(function* observeRecovered() {
          const { 3: csProduct, 4: enProduct } = limitProductIds;
          if (csProduct === undefined || enProduct === undefined) {
            return yield* Effect.fail(new Error('Discovery fixture: missing recovery controls'));
          }
          const common = {
            ...tenants.first,
            admin,
            assortment: host.assortment,
            commercialScope,
            deniedProductIds: [catalog.permitted, catalog.hidden],
            principalId: host.staffPrincipalId,
          };
          const cs = yield* observeDiscoveryGuestVisibility({
            ...common,
            eligibleProductIds: [csProduct],
            languageTag,
            projectionRevision: recoveredRevision,
          });
          const en = yield* observeDiscoveryGuestVisibility({
            ...common,
            eligibleProductIds: [enProduct],
            languageTag: discoveryEnglish.languageTag,
            projectionRevision: recoveredEnglishRevision,
          });
          return [cs, en] as const;
        }),
      recover,
      rejectLateAllow,
    },
  );
  const { 3: synonymProductId } = limitProductIds;
  if (synonymProductId === undefined) {
    return yield* Effect.fail(new Error('Discovery fixture: missing the synonym Product'));
  }
  // G4 (#1700): retiring an active synonym ends its matches and its continuations at once.
  yield* Effect.logInfo('D26 scenario G4: synonym retirement');
  const { bearer: synonymBearer } = yield* mintDiscoveryGuestClient(guest);
  let synonymAdded: DiscoveryActivation | undefined;
  yield* runDiscoverySynonymRetirement(
    { bearer: synonymBearer, d24BaseUrl: guest.d24BaseUrl, synonymProductId },
    {
      activate: (step) =>
        activateDiscoveryLexicon({ ...access, storefrontAppId }, step).pipe(
          Effect.tap((activation) =>
            Effect.sync(() => {
              if (step === 'add') {
                synonymAdded = activation;
              }
            }),
          ),
          Effect.asVoid,
        ),
    },
  );
  if (synonymAdded === undefined) {
    return yield* Effect.fail(new Error('Discovery fixture: missing the synonym add activation'));
  }
  const governance = { compositionRevision, current: { languageTag, storefrontAppId }, ownerBaseUrl, signBuyer };
  const first = { ...governance, storefrontAppId };
  const { bearer: merchandisingBearer } = yield* mintDiscoveryGuestClient(guest);
  yield* Effect.logInfo('D26 scenario I7/I8: merchandising and rollback');
  yield* runDiscoveryMerchandising(
    { bearer: merchandisingBearer, d24BaseUrl: guest.d24BaseUrl, pinnedProductId: synonymProductId, tenantId },
    {
      activate: (rules) => activateDiscoveryMerchandising(first, rules),
      discardDraft: Effect.andThen(
        saveDiscoveryMerchandisingDraft(first, []),
        saveDiscoveryLexiconDraft(first, discoveryLexiconAddChanges),
      ),
      history: readDiscoveryActivations(governance),
      previous: synonymAdded,
      rollback: (source) => rollbackDiscoveryStorefront(first, source),
    },
  );

  return {
    ...recovery,
    ...inventory,
    axis,
    browseCategory: categories.browseCategory,
    browseChild: categories.browseChild,
    catalog,
    compatibilityProof,
    composition: host.composition,
    configurationProof,
    cursorProof,
    detailProof,
    diagnosticsProof,
    dualVariantId,
    englishProjectionRevision,
    fieldsetProof,
    groupsProof,
    gtinProof,
    gtinVariantId,
    guestProof,
    hiddenProof,
    initialProjectionRevision: initial.projectionRevision,
    ...interruption,
    knownVariantId,
    lexicalProof,
    limitProductIds,
    localeProof,
    lossProof,
    maximumPolicyProof,
    maximumProductIds,
    omissionProof,
    orderProof,
    policyIsolationProof,
    privateFactsProof,
    productsOnlyProof,
    projectionRevision,
    publicationProof,
    questionsProof,
    rankingProductIds,
    rankingProof,
    readAuditProof,
    rebuildProof,
    retailProfileId: profileId,
    retailProof,
    revocationProof,
    staffRefusalProof,
    tenants,
    tenantsProof,
  };
});

export const runDiscoveryHost = Effect.gen(function* runDiscoveryHost() {
  const host = yield* startDiscoveryHost(yield* prepareDiscoveryRelease('metrics'));
  // An owner answers a refusal with a code; its reason is in its own log, printed here on any failure.
  return yield* runDiscoveryJourney(host).pipe(Effect.tapCause(() => host.logDiagnostics));
});
