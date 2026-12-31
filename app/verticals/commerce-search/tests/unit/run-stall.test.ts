/**
 * The stall of a projection run (#1697 section D) on its real path: the live lane build records it through the run
 * state routines into an in-memory `slice_runs` table that keeps each routine's fence, and the staff status read and
 * the Retail released-population check read that same table.
 */
import { CounterpartyCoverageBuildResponseSchema } from '@app/assortment-contracts/counterparty-discovery-coverage';
import { GuestCoverageBuildResponseSchema } from '@app/assortment-contracts/guest-discovery-coverage';
import { catalogSearchBasisStamp } from '@app/catalog-selection-contracts/catalog-search-basis';
import { CatalogSearchSourceResponseSchema } from '@app/catalog-selection-contracts/catalog-search-source';
import {
  TrustedPrincipalContextSchema,
  makeInMemoryCoreSearchProjectionStore,
  scopedRoutineInvokerFromTransaction,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime';
import type { CoreSearchGenerationState, CoreSearchProjectionStoreService } from '@app/core-runtime';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { coreSearchStableJson } from '@app/core-runtime/search/structured/contracts';
import { defineRelations } from 'drizzle-orm';
import { EffectDrizzleQueryError } from 'drizzle-orm/effect-core';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Context, DateTime, Effect, Layer, Logger, Option, Predicate, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { Reactivity } from 'effect/reactivity';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import {
  CommerceSearchCapabilities,
  commerceSearchCapabilitiesLayer,
  commerceSearchCapabilityStates,
} from '../../src/capabilities/registry.ts';
import { makeProjectionStatusReads } from '../../src/configuration/lifecycle/status.ts';
import { BUSINESS_DEFAULTS_VERSION } from '../../src/configuration/policy/defaults.ts';
import type { ClaimedLane } from '../../src/projection/lane-build/build.ts';
import { decodeLaneWork } from '../../src/projection/lane-build/descriptor.ts';
import { deliveryLaneBuildPorts } from '../../src/projection/lane-build/live.ts';
import type { DeliveryLanes } from '../../src/projection/lane-build/live.ts';
import { makeDiscoveryBuildSources } from '../../src/projection/owner-sources/clients.ts';
import { discoveryProjectionUnit } from '../../src/projection/run/registration.ts';
import { runRoutines } from '../../src/projection/run/routines.sql.ts';
import { makeRunState } from '../../src/projection/run/run-state.ts';
import type { RunnerStore } from '../../src/projection/runner/run.ts';
import { makeReleasedPopulationReader } from '../../src/query/released-population.ts';
import type { RunStallOwner } from '../../src/database/run-stall.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const FIXTURE_DATABASE_IDENTITY_ENROLLMENT = defineDatabaseIdentityEnrollment([]);

const tenantId = 'c3948390-5bbc-464c-9d52-2507709eba16';
const seller = 'dbcf043e-eca2-43fa-9ac7-d2fd07481001';
const sliceId = '00000000-0000-4000-8000-000000000001';
const laneId = '00000000-0000-4000-8000-0000000000a1';
const runId = '00000000-0000-4000-8000-0000000000d1';
const generationKey = '00000000-0000-4000-8000-0000000000c1';
const counterpartyId = '00000000-0000-4000-8000-0000000000e1';
const runnerId = 'runner';
const startedAt = '2026-12-20T08:00:00.000Z';
const now = '2026-12-20T09:00:00.000Z';
const nowMs = DateTime.toEpochMillis(DateTime.makeUnsafe(now));
const tuple = { languageTag: 'cs-CZ', marketId: 'cz', storefrontAppId: 'cz-shop' };
const running = 'RUNNING';
const activated = 'ACTIVATED';
const catalogOutage = { failure: 'UNAVAILABLE', owner: 'catalog' } as const;

const ref = <const Kind extends string>(kind: Kind, digit: string) => ({
  moduleId: 'commerce.catalog' as const,
  resourceId: `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`,
  resourceType: `commerce.catalog.${kind}` as const,
  tenantId,
});
const productRef = ref('product', '2');
const family = { digest: 'a'.repeat(64), state: 'PRESENT' };
const empty = { ...family, state: 'ESTABLISHED_EMPTY' };
const candidate = {
  _tag: 'CANDIDATE',
  brand: { kind: 'UNKNOWN' },
  categories: { ancestors: [], direct: [] },
  docDigest: 'b'.repeat(64),
  lifecycle: 'ACTIVE',
  locale: tuple.languageTag,
  productRef,
  productValues: [],
  title: { locale: tuple.languageTag, revision: 1, text: 'Nářadí', uses: ['DISPLAY', 'MATCH'] },
  validUntil: { kind: 'UNBOUNDED' },
  variants: [
    {
      axes: [],
      codes: [],
      effectiveValues: [],
      identityUses: ['DISPLAY'],
      lifecycle: 'ACTIVE',
      packages: [],
      productRef,
      revision: 1,
      variantRef: ref('variant', '3'),
    },
  ],
  vector: {
    attributes: empty,
    brand: empty,
    classification: empty,
    codes: empty,
    localized: { revision: 1, state: 'PRESENT' },
    measurementUnits: empty,
    members: family,
    packages: empty,
    product: 1,
    publicFields: family,
  },
};
const basis = {
  incarnation: sliceId,
  inventoryEpoch: '1',
  locale: tuple.languageTag,
  schemaVersion: '1',
  sourceEpoch: '1',
  tenantId,
} as const;
const catalogPage = Schema.decodeUnknownSync(CatalogSearchSourceResponseSchema)({
  _tag: 'PAGE',
  basis,
  interval: { _tag: 'ROOT', throughProductId: productRef.resourceId },
  position: { _tag: 'SUFFIX_EXHAUSTED' },
  rows: [candidate],
});
const seal = {
  catalogBasis: catalogSearchBasisStamp(basis),
  classificationBasis: 'classification-1',
  digest: `v1-${'a'.repeat(64)}`,
  policyEpoch: 'policy-1',
  setId: runId,
  sliceBasisKey: 'slice-1',
  validFrom: '1970-01-01T00:00:00.000Z',
  validUntil: '2099-01-01T00:00:00.000Z',
};

const AudienceSchema = Schema.Literals(['company', 'guest']);
type Audience = typeof AudienceSchema.Type;
const workOf = (audience: Audience) => ({
  activeGeneration: 0,
  configuration: null,
  initialDefaultsVersion: BUSINESS_DEFAULTS_VERSION,
  slices: [
    {
      ...tuple,
      channel: audience === 'guest' ? 'B2C' : 'B2B',
      counterpartyId: audience === 'guest' ? null : counterpartyId,
      lanes: [
        {
          attributeRoleBindings: {},
          catalogBasis: null,
          coreActiveRevision: null,
          coreInvalidationRevision: null,
          coverageDigest: null,
          coverageSetId: null,
          laneId,
          profileFingerprint: 'fingerprint',
          run: { generationKey, rebuildVersion: '1', runId },
          sealRevision: '0',
          sliceBasisKey: null,
          state: 'REQUESTED',
          validFromMs: null,
          validUntilMs: null,
        },
      ],
      servingLaneId: null,
      sliceId,
      state: 'PLANNED',
      storefrontApplicationId: null,
    },
  ],
});

/** One coverage answer of either audience: the same steps, under the Guest or the Counterparty contract. */
const coverageAnswer = (request: {
  readonly buildId?: string;
  readonly pageOrdinal?: number;
  readonly step: string;
}) => {
  if (request.step === 'BEGIN') {
    return { buildId: request.buildId, outcome: 'STARTED', sliceBasisKey: seal.sliceBasisKey, step: 'BEGIN' };
  }
  if (request.step === 'PAGE') {
    const { buildId, pageOrdinal } = request;
    return { buildId, includedProductRefs: [productRef], outcome: 'STAGED', pageOrdinal, step: 'PAGE' };
  }
  return request.step === 'SEAL'
    ? { outcome: 'SEALED', seal, step: 'SEAL' }
    : { outcome: 'CURRENT', seal, step: 'STATUS' };
};

interface Stall {
  readonly at: DateTime.Utc;
  readonly attempts: number;
  readonly code: string;
  readonly owner: string | null;
}
interface PageRow {
  readonly cursorAfter: Schema.Json | null;
  readonly documentCount: number;
  readonly fingerprint: string;
  readonly pageIndex: number;
}
/** The one run of the lane as `slice_runs` and `slice_run_pages` hold it. */
interface RunRow {
  readonly cursor: Map<string, Schema.Json>;
  leaseOwner: string;
  readonly pages: Map<number, PageRow>;
  stall: Stall | null;
  status: string;
  updated: DateTime.Utc;
}
interface LaneRow {
  sealed: readonly unknown[];
  successor: Schema.Json | null;
}

const decodeJson = Schema.decodeUnknownSync(Schema.Json);
const decodeText = Schema.decodeUnknownSync(Schema.String);
const decodeCount = Schema.decodeUnknownSync(Schema.Number);
const decodeOptionalText = Schema.decodeUnknownSync(Schema.OptionFromNullOr(Schema.String));
const decodeOptionalCount = Schema.decodeUnknownSync(Schema.OptionFromNullOr(Schema.Number));
/** A JSON document parameter as the invoker binds it, wrapped in its jsonb binding; SQL NULL stays null. */
const jsonAt = (params: readonly unknown[], index: number) => {
  const bound = params[index];
  return Predicate.hasProperty(bound, 'value') ? decodeJson(bound.value) : null;
};
const same = (left: Schema.Json | null, right: Schema.Json | null) =>
  coreSearchStableJson(left) === coreSearchStableJson(right);
const applied = [{ applied: true }];
const routineName = (sql: string) =>
  Object.values(runRoutines).find((routine) => new RegExp(`\\b${routine.name}\\b`, 'u').test(sql))?.name ?? 'unknown';
const nowInstant = DateTime.makeUnsafe(now);

/** The writes of the run, each behind its routine's fence: a RUNNING run of the live lease owner named at `index`. */
const runWrites = (run: RunRow, lane: LaneRow) => {
  const live = (params: readonly unknown[], index: number) =>
    run.status === running && run.leaseOwner === decodeText(params[index]);
  return new Map<string, (params: readonly unknown[]) => readonly object[]>([
    [
      runRoutines.finishRun.name,
      (params) => {
        if (!live(params, 3)) {
          return [];
        }
        run.status = decodeText(params[4]);
        run.stall = null;
        run.updated = nowInstant;
        return applied;
      },
    ],
    [
      runRoutines.recordRunPage.name,
      (params) => {
        const pageIndex = decodeCount(params[3]);
        if (!live(params, 7) || run.pages.has(pageIndex)) {
          return [];
        }
        run.pages.set(pageIndex, {
          cursorAfter: jsonAt(params, 4),
          documentCount: decodeCount(params[6]),
          fingerprint: decodeText(params[5]),
          pageIndex,
        });
        run.stall = null;
        return applied;
      },
    ],
    [
      runRoutines.recordRunStall.name,
      (params) => {
        const expected = Option.getOrNull(decodeOptionalCount(params[4]));
        if (!live(params, 2) || (run.stall?.attempts ?? null) !== expected) {
          return [];
        }
        run.stall = {
          at: nowInstant,
          attempts: (expected ?? 0) + 1,
          code: decodeText(params[5]),
          owner: Option.getOrNull(decodeOptionalText(params[6])),
        };
        return applied;
      },
    ],
    [
      runRoutines.sealLane.name,
      (params) => {
        lane.sealed = params;
        return applied;
      },
    ],
    [
      runRoutines.stageLaneSuccessor.name,
      (params) => {
        lane.successor = jsonAt(params, 3);
        return applied;
      },
    ],
    [
      runRoutines.writeRunRecord.name,
      (params) => {
        const section = decodeText(params[4]);
        const stored = run.cursor.get(section) ?? null;
        const value = jsonAt(params, 6);
        if (!live(params, 2) || value === null || !(same(stored, jsonAt(params, 5)) || same(stored, value))) {
          return [];
        }
        run.cursor.set(section, value);
        return applied;
      },
    ],
  ]);
};

/** The in-memory run table of one lane, read and written only through the run-state routines. */
const runStore = (audience: Audience) => {
  const run: RunRow = {
    cursor: new Map(),
    leaseOwner: runnerId,
    pages: new Map(),
    stall: null,
    status: running,
    updated: DateTime.makeUnsafe(startedAt),
  };
  const lane: LaneRow = { sealed: [], successor: null };
  const writes = runWrites(run, lane);
  const reads = new Map<string, () => readonly object[]>([
    [runRoutines.readClaimStatus.name, () => [{ claimStatus: run.status }]],
    [runRoutines.readLaneWork.name, () => [{ work: workOf(audience) }]],
    [
      runRoutines.readRunPages.name,
      () => [...run.pages.values()].map(({ fingerprint, ...page }) => ({ ...page, pageFingerprint: fingerprint })),
    ],
    [
      runRoutines.readRunRecord.name,
      () => [
        { current: true, laneId, records: Object.fromEntries(run.cursor), recoveryEpoch: '0', status: run.status },
      ],
    ],
    [runRoutines.readRunStall.name, () => [{ failedAttempts: run.stall?.attempts ?? null }]],
  ]);
  const dialect = new PgDialect();
  const invoker = (down: ReadonlySet<string> = new Set()) =>
    scopedRoutineInvokerFromTransaction(
      (statement) => {
        const { params, sql } = dialect.sqlToQuery(statement);
        const name = routineName(sql);
        return down.has(name)
          ? Effect.fail(new EffectDrizzleQueryError({ cause: new Error(`${name} is down`), params: [], query: sql }))
          : Effect.succeed(writes.get(name)?.(params) ?? reads.get(name)?.() ?? []);
      },
      { legalEntityId: seller, tenantId },
    );
  return { invoker, lane, run };
};
type Store = ReturnType<typeof runStore>;

const context = attestOutboxWorkerHandlerContext({
  attemptNumber: 1,
  claimId: 'claim',
  compositionRevision: '0'.repeat(64),
  consumerModuleKey: 'commerce.search',
  deliveryId: 'delivery',
  domainEventId: 'event',
  legalEntityScope: 'required',
  messageId: 'message',
  producerModuleKey: 'commerce.search',
  tenantId,
  tenantSequenceNo: 1n,
  topic: 'commerce.search.projection-work-requested.v1',
  workerKey: 'commerce.search.run-search-projection-work',
});

/** The governed owner clients: an outage reaches the build exactly as the owner client returns it. */
const governedOwners = makeDiscoveryBuildSources({ context, legalEntityId: seller }, () =>
  Effect.succeed({
    apiBaseUrl: 'https://owner.example.test/owner-api',
    authorization: 'Bearer delegated' as const,
    compositionRevision: 'resolved-release',
    expiresAt: 1_800_000_000,
  }),
);
const catalogDown: typeof globalThis.fetch = () =>
  Promise.resolve(
    Response.json(
      {
        _tag: 'CatalogSearchSourceUnavailableProblem',
        detail: 'Catalog is restarting',
        retryable: true,
        status: 503,
        title: 'Unavailable',
        type: 'https://owner.example.test/problems/unavailable',
      },
      { headers: { 'content-type': 'application/problem+json' }, status: 503 },
    ),
  );
const gatewayTimeout: typeof globalThis.fetch = () => Promise.resolve(new Response('timeout', { status: 504 }));

/** The scripted owner outages, consumed in order: Catalog fails its next read, or Assortment its next SEAL. */
const OutageSchema = Schema.Literals(['catalog', 'seal']);
type Outage = typeof OutageSchema.Type;
const outageQueue = (outages: Outage[]) => (owner: Outage) => {
  const due = outages[0] === owner;
  if (due) {
    outages.shift();
  }
  return due;
};

const unusedStore: RunnerStore = {
  acknowledge: () => Effect.die('unused'),
  claimLease: () => Effect.die('unused'),
  readRequests: () => Effect.die('unused'),
  release: () => Effect.die('unused'),
  rotateEnrollment: () => Effect.die('unused'),
};

/** The one Core store the attempts share, bound by the first attempt's registration. */
interface CoreHolder {
  store?: CoreSearchProjectionStoreService;
}

const deliveryOf = (
  capabilities: DeliveryLanes['capabilities'],
  takeOutage: (owner: Outage) => boolean,
  core: CoreHolder,
): DeliveryLanes => ({
  capabilities,
  companies: {
    coverage: (request) =>
      Effect.suspend(() =>
        Schema.decodeUnknownEffect(CounterpartyCoverageBuildResponseSchema)(coverageAnswer(request)).pipe(Effect.orDie),
      ),
    enrolledCounterparties: () => Effect.die('unused'),
    sliceBasis: () => Effect.die('unused'),
  },
  context,
  leaseDurationMs: 300_000,
  owners: {
    catalog: (request) =>
      takeOutage('catalog')
        ? governedOwners.catalog(request).pipe(Effect.provideService(FetchHttpClient.Fetch, catalogDown))
        : Effect.succeed(catalogPage),
    coverage: (request) =>
      request.step === 'SEAL' && takeOutage('seal')
        ? governedOwners.coverage(request).pipe(Effect.provideService(FetchHttpClient.Fetch, gatewayTimeout))
        : Effect.suspend(() =>
            Schema.decodeUnknownEffect(GuestCoverageBuildResponseSchema)(coverageAnswer(request)).pipe(Effect.orDie),
          ),
    sliceBasis: () => Effect.die('unused'),
  },
  runState: { forScope: makeRunState },
  seller: { legalEntityId: seller, tenantId },
  stores: {
    // One Core store across the attempts, as the database keeps it.
    forRegistration: (registration) =>
      Effect.sync(() => {
        core.store ??= makeInMemoryCoreSearchProjectionStore([registration]);
        return core.store;
      }),
    forRetirement: () => Effect.die('unused'),
  },
});

const buildFixture = (store: Store, audience: Audience, outages: Outage[]) =>
  Effect.gen(function* fixture() {
    const capabilities = Context.get(
      yield* Layer.build(commerceSearchCapabilitiesLayer(commerceSearchCapabilityStates)),
      CommerceSearchCapabilities,
    );
    const core: CoreHolder = {};
    const delivery = deliveryOf(capabilities, outageQueue(outages), core);
    const decoded = yield* decodeLaneWork(workOf(audience));
    const [slice] = decoded.slices;
    const [lane] = slice?.lanes ?? [];
    const run = lane === undefined ? undefined : Option.getOrUndefined(lane.run);
    if (slice === undefined || lane === undefined || run === undefined) {
      return yield* Effect.die('The work has one requested lane with its run');
    }
    const claimed = { kind: 'BUILD', lane, run, sliceId, sliceState: 'PLANNED' } satisfies ClaimedLane;
    /** One delivery's attempt at the lane; `down` names run-state routines that fail in it. */
    const attempt = (down?: ReadonlySet<string>) => {
      const scope = { legalEntityId: seller, routineInvoker: store.invoker(down), tenantId };
      const ports = deliveryLaneBuildPorts(delivery, {
        deadlineMs: nowMs + 60_000,
        runnerId,
        withLease: (work) => work(scope, unusedStore),
      });
      return ports.describe(decoded, slice).pipe(Effect.flatMap((descriptor) => ports.build(claimed, descriptor)));
    };
    const generation = discoveryProjectionUnit({ laneId, tenantId }).pipe(
      Effect.flatMap((unit) =>
        core.store === undefined
          ? Effect.die('No Core store was bound')
          : core.store.readGenerationForWorker(unit, context),
      ),
    );
    return { attempt, generation };
  });

const principal = trustVerifiedGatewayPrincipalContext(
  {
    ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
      authBindingId: '5584903d-2331-4832-9070-027242943585',
      authContextRef: 'run-stall-test',
      authMethod: 'session',
      legalEntityId: seller,
      principalId: 'b7aef147-023e-450e-889b-df0650604500',
      tenantId,
    }),
    correlationId: 'run-stall-test',
  },
  'a'.repeat(64),
);
const relations = defineRelations({});
const scripted = Effect.fnUntraced(function* scripted(respond: (sql: string) => readonly object[]) {
  const connection = testSqlConnection((sql) => Effect.succeed(respond(sql)));
  const database = yield* Layer.build(
    scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provideMerge(Reactivity.layer)),
  );
  return yield* makeWithDefaults({ relations }).pipe(Effect.provideContext(database));
});

/** What the status statement answers for the stored run: its stall columns and, while stalled, its page count. */
const statusRows = ({ run }: Store) => [
  {
    groupUnits: [],
    lanes: [],
    runners: [],
    runs: [
      {
        laneId,
        pagesStaged: run.stall === null ? null : run.pages.size,
        runId,
        sliceId,
        stallAttempts: run.stall?.attempts ?? null,
        stallCode: run.stall?.code ?? null,
        stalledAt: run.stall === null ? null : DateTime.formatIso(run.stall.at),
        stallOwner: run.stall?.owner ?? null,
        startedAt,
        status: run.status,
        updatedAt: DateTime.formatIso(run.updated),
      },
    ],
    slices: [{ ...tuple, categoryUnitId: null, contentUnitId: null, servingLaneId: null, sliceId, state: 'PLANNED' }],
  },
];

/** The staff projection status read of the stored run, through the real read and its decoder. */
const readStatus = (store: Store) =>
  Effect.gen(function* status() {
    const db = yield* scripted((sql) => {
      if (sql === 'select current_user::text as role') {
        return [{ role: 'ontos_runtime' }];
      }
      if (sql.includes("set_config('ontos.tenant_id'")) {
        return [{ legal_entity_id: seller, role: 'ontos_runtime', tenant_id: tenantId }];
      }
      return sql.includes('"commerce_search"') ? statusRows(store) : [];
    });
    const read = yield* db.transaction((transaction) =>
      installOperationalScope(transaction, principal, FIXTURE_DATABASE_IDENTITY_ENROLLMENT).pipe(
        Effect.flatMap((executor) => makeProjectionStatusReads(executor, principal, 'run-stall-composition')),
        Effect.flatMap(({ readProjectionStatus }) => readProjectionStatus()),
      ),
    );
    return read.slices[0]?.runs[0];
  });

/** The Retail released-population check of the stored run, its one page and the lane the build sealed. */
const retailInventory = ({ lane, run }: Store, generation: CoreSearchGenerationState) =>
  Effect.gen(function* released() {
    // The seal_lane parameters after the scope: lane, basis, set, digest, slice basis, policy, classification,
    // validity, analyzer, runner, predecessor, bindings, Core revisions and release deadline.
    const sealed = (index: number) => decodeText(lane.sealed[index]);
    const [page] = run.pages.values();
    const row = [
      Object.fromEntries(run.cursor),
      page?.cursorAfter ?? null,
      page?.documentCount ?? null,
      page?.fingerprint ?? null,
      page?.pageIndex ?? null,
      '1',
      runId,
      'B2C',
      tuple.languageTag,
      tuple.marketId,
      tuple.storefrontAppId,
      run.status,
      lane.successor,
    ];
    const db = yield* scripted(() => [row]);
    return yield* makeReleasedPopulationReader({
      scope: { legalEntityId: seller, tenantId },
      select: db.select.bind(db),
    }).read({
      catalogBasis: basis,
      generation,
      lane: {
        analyzerIdentity: sealed(11),
        attributeRoleBindings: {},
        catalogBasis: jsonAt(lane.sealed, 3),
        classificationBasis: sealed(8),
        coreActiveRevision: sealed(15),
        coreInvalidationRevision: sealed(16),
        coverageDigest: sealed(5),
        coverageSetId: sealed(4),
        laneId,
        policyEpoch: sealed(7),
        profileFingerprint: 'fingerprint',
        reclaimFailedAttempts: 0,
        reclaimFailure: null,
        reclaimRetryAt: null,
        reclamation: null,
        releaseDeadline: null,
        sealRevision: 1n,
        sliceBasisKey: sealed(6),
        sliceId,
        state: 'SERVING',
        successor: lane.successor,
        tenantId,
        validFrom: DateTime.makeUnsafe(sealed(9)),
        validUntil: DateTime.makeUnsafe(sealed(10)),
      },
    });
  });

it.effect(
  'a single-page rebuild that stalls on an owner, recovers and activates keeps no stall and its lane serves Retail',
  () =>
    Effect.gen(function* recoveredRebuild() {
      yield* TestClock.setTime(nowMs);
      const store = runStore('guest');
      const { attempt, generation } = yield* buildFixture(store, 'guest', ['catalog']);
      // The attempt fails with Catalog's own outage; the stall is in its own columns, the run's records stay empty.
      expect(yield* Effect.flip(attempt())).toMatchObject({ cause: catalogOutage });
      expect(store.run.stall).toEqual({ at: nowInstant, attempts: 1, code: 'UNAVAILABLE', owner: 'catalog' });
      expect(store.run.cursor.size).toBe(0);
      const stalled = { laneId, runId, startedAt: DateTime.makeUnsafe(startedAt) };
      expect(yield* readStatus(store)).toEqual({
        ...stalled,
        failure: {
          code: 'UNAVAILABLE',
          failedAttempts: 1,
          lastAttemptAt: DateTime.makeUnsafe(now),
          owner: 'catalog',
          pagesStaged: 0,
        },
        status: running,
      });

      expect(yield* attempt()).toBe(activated);
      expect(store.run.stall).toBeNull();
      expect([...store.run.cursor.keys()].toSorted()).toEqual(['base', 'publication']);
      expect(yield* readStatus(store)).toEqual({ ...stalled, finishedAt: DateTime.makeUnsafe(now), status: activated });
      // The activated generation serves Guest search, and the Retail check admits exactly this lane's inventory.
      const active = yield* generation;
      expect(active.stage).toMatchObject({ documentCount: 1, generationKey, status: 'active' });
      const released = yield* retailInventory(store, active);
      expect(released.pipe(Option.map(({ productRefs }) => productRefs))).toEqual(Option.some([productRef]));
    }).pipe(withStandInDatabaseClock),
);

it.effect('a company rebuild that stalls on an owner, recovers and activates keeps no stall either', () =>
  Effect.gen(function* recoveredCompanyRebuild() {
    yield* TestClock.setTime(nowMs);
    const store = runStore('company');
    const { attempt, generation } = yield* buildFixture(store, 'company', ['catalog']);
    expect(yield* Effect.flip(attempt())).toMatchObject({ cause: catalogOutage });
    expect(store.run.stall).toMatchObject({ attempts: 1, code: 'UNAVAILABLE', owner: 'catalog' });
    expect(yield* attempt()).toBe(activated);
    expect(store.run.stall).toBeNull();
    expect([...store.run.cursor.keys()].toSorted()).toEqual(['base', 'publication']);
    expect((yield* generation).stage).toMatchObject({ documentCount: 1, generationKey, status: 'active' });
  }).pipe(withStandInDatabaseClock),
);

it.effect('counts the failed attempts of the current stall and restarts the count after a staged page', () =>
  Effect.gen(function* restartedCount() {
    yield* TestClock.setTime(nowMs);
    const store = runStore('guest');
    const { attempt } = yield* buildFixture(store, 'guest', ['catalog', 'catalog', 'seal']);
    yield* Effect.flip(attempt());
    yield* Effect.flip(attempt());
    expect(store.run.stall).toMatchObject({ attempts: 2, code: 'UNAVAILABLE', owner: 'catalog' });
    // The next attempt stages the page, which ends that stall; Assortment then times out at the seal: a new stall.
    expect(yield* Effect.flip(attempt())).toMatchObject({ cause: { failure: 'TIMEOUT', owner: 'assortment' } });
    expect(store.run.pages.size).toBe(1);
    expect(store.run.stall).toMatchObject({ attempts: 1, code: 'TIMEOUT', owner: 'assortment' });
    expect((yield* readStatus(store))?.failure).toEqual({
      code: 'TIMEOUT',
      failedAttempts: 1,
      lastAttemptAt: DateTime.makeUnsafe(now),
      owner: 'assortment',
      pagesStaged: 1,
    });
    expect(yield* attempt()).toBe(activated);
    expect(store.run.stall).toBeNull();
  }).pipe(withStandInDatabaseClock),
);

it.effect("stores a failure that is no owner's declared one as UNKNOWN, without an owner and without its text", () =>
  Effect.gen(function* unknownStall() {
    yield* TestClock.setTime(nowMs);
    const store = runStore('guest');
    const { attempt } = yield* buildFixture(store, 'guest', []);
    // The run's own page receipts cannot be read: a failure of Search's own store, not of an owner.
    expect(yield* Effect.flip(attempt(new Set([runRoutines.readRunPages.name])))).toMatchObject({
      reason: 'Discovery lane build failed',
    });
    expect(store.run.stall).toEqual({ at: nowInstant, attempts: 1, code: 'UNKNOWN', owner: null });
    expect((yield* readStatus(store))?.failure).toStrictEqual({
      code: 'UNKNOWN',
      failedAttempts: 1,
      lastAttemptAt: DateTime.makeUnsafe(now),
      pagesStaged: 0,
    });
  }),
);

it.effect('a stall that cannot be recorded never replaces the owner failure of the attempt and is logged', () => {
  const logs: ReturnType<typeof Logger.formatStructured.log>[] = [];
  const capture = new Set([Logger.make((options) => logs.push(Logger.formatStructured.log(options)))]);
  return Effect.gen(function* unrecorded() {
    yield* TestClock.setTime(nowMs);
    const store = runStore('guest');
    const { attempt } = yield* buildFixture(store, 'guest', ['catalog', 'catalog']);
    // The stall routines are down: the attempt still fails with Catalog's outage.
    const down = new Set([runRoutines.readRunStall.name, runRoutines.recordRunStall.name]);
    expect(yield* Effect.flip(attempt(down))).toMatchObject({
      cause: { ...catalogOutage, reason: 'Governed discovery build source unavailable: catalog' },
    });
    expect(store.run.stall).toBeNull();
    // Another runner holds the run now: the stale runner's write is refused, and its failure is still Catalog's.
    store.run.leaseOwner = 'newer-runner';
    expect(yield* Effect.flip(attempt())).toMatchObject({ cause: catalogOutage });
    expect(store.run.stall).toBeNull();
    expect(store.run.cursor.size).toBe(0);
    expect(
      logs.flatMap(({ annotations, level }) =>
        Predicate.hasProperty(annotations, 'stall') ? [{ annotations, level }] : [],
      ),
    ).toMatchObject([
      { annotations: { code: 'run_stall_unavailable', runId, stall: 'UNAVAILABLE' }, level: 'WARN' },
      { annotations: { code: 'run_stall_refused', runId, stall: 'UNAVAILABLE' }, level: 'WARN' },
    ]);
  }).pipe(Effect.provideService(Logger.CurrentLoggers, capture));
});

it.effect('records a stall only for the live lease owner over the attempts it read, and moves nothing else', () =>
  Effect.gen(function* fencedWrite() {
    const store = runStore('guest');
    const stale = makeRunState(store.invoker(), { runnerId: 'stale-runner' });
    const owner = makeRunState(store.invoker(), { runnerId });
    const stall = { code: 'UNAVAILABLE', owner: Option.some<RunStallOwner>('catalog'), runId } as const;
    expect(yield* stale.recordRunStall({ ...stall, expected: Option.none() })).toBe(false);
    expect(store.run.stall).toBeNull();
    expect(yield* owner.recordRunStall({ ...stall, expected: Option.none() })).toBe(true);
    // A write over a count another write already moved is refused.
    expect(yield* owner.recordRunStall({ ...stall, expected: Option.none() })).toBe(false);
    expect(yield* owner.readRunStall({ runId })).toEqual(Option.some(1));
    expect(yield* owner.recordRunStall({ ...stall, expected: Option.some(1) })).toBe(true);
    expect(yield* owner.readRunStall({ runId })).toEqual(Option.some(2));
    expect(store.run).toMatchObject({ leaseOwner: runnerId, status: running });
    expect(store.run.cursor.size).toBe(0);
  }),
);
