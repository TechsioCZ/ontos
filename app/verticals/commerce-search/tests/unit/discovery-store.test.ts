import { outboxTopic as enrolmentTopic } from '@app/commerce-customer-context-contracts/outbox/commerce-customer-context-b2b-discovery-enrolment-changed';
import { observeCustomerContextB2bDiscoveryEnrolmentChangedWorker } from '../../src/workers/observe-customer-context-b2b-discovery-enrolment-changed.worker.ts';
import { observeStorefrontRegistryStorefrontApplicationChangedWorker } from '../../src/workers/observe-storefront-registry-storefront-application-changed.worker.ts';
import { outboxTopic as applicationChangedTopic } from '@app/storefront-registry-contracts/outbox/commerce-storefront-registry-storefront-application-changed-v1';
import { observeMarketCatalogStorefrontAssociatedWorker } from '../../src/workers/observe-market-catalog-storefront-associated.worker.ts';
import { outboxTopic as StorefrontAssociatedTopic } from '@app/commerce-market-catalog-contracts/outbox/commerce-market-catalog-storefront-associated-v1';
import { observeMarketCatalogStorefrontAssociationRemovedWorker } from '../../src/workers/observe-market-catalog-storefront-association-removed.worker.ts';
import { outboxTopic as StorefrontAssociationRemovedTopic } from '@app/commerce-market-catalog-contracts/outbox/commerce-market-catalog-storefront-association-removed-v1';
import { observeMarketCatalogStorefrontAssociationRevisedWorker } from '../../src/workers/observe-market-catalog-storefront-association-revised.worker.ts';
import { outboxTopic as StorefrontAssociationRevisedTopic } from '@app/commerce-market-catalog-contracts/outbox/commerce-market-catalog-storefront-association-revised-v1';
import { observeMarketCatalogMarketActivatedWorker } from '../../src/workers/observe-market-catalog-market-activated.worker.ts';
import {
  outboxProducerModuleKey as marketProducerModuleKey,
  outboxTopic as MarketActivatedTopic,
} from '@app/commerce-market-catalog-contracts/outbox/commerce-market-catalog-market-activated-v1';
import { observeMarketCatalogMarketCreatedWorker } from '../../src/workers/observe-market-catalog-market-created.worker.ts';
import { outboxTopic as MarketCreatedTopic } from '@app/commerce-market-catalog-contracts/outbox/commerce-market-catalog-market-created-v1';
import { observeMarketCatalogMarketDefinitionRevisedWorker } from '../../src/workers/observe-market-catalog-market-definition-revised.worker.ts';
import { outboxTopic as MarketDefinitionRevisedTopic } from '@app/commerce-market-catalog-contracts/outbox/commerce-market-catalog-market-definition-revised-v1';
import { observeMarketCatalogMarketRetiredWorker } from '../../src/workers/observe-market-catalog-market-retired.worker.ts';
import { outboxTopic as MarketRetiredTopic } from '@app/commerce-market-catalog-contracts/outbox/commerce-market-catalog-market-retired-v1';
import { observeMarketCatalogMarketSuspendedWorker } from '../../src/workers/observe-market-catalog-market-suspended.worker.ts';
import { outboxTopic as MarketSuspendedTopic } from '@app/commerce-market-catalog-contracts/outbox/commerce-market-catalog-market-suspended-v1';
import { observeCatalogProductCategoryChangedWorker } from '../../src/workers/observe-catalog-product-category-changed.worker.ts';
import { observeCatalogProductDescriptionChangedWorker } from '../../src/workers/observe-catalog-product-description-changed.worker.ts';
import { observeCatalogProductLifecycleChangedWorker } from '../../src/workers/observe-catalog-product-lifecycle-changed.worker.ts';
import { outboxWorkers } from '../../src/workers/index.ts';
import {
  outboxProducerModuleKey as catalogProducerModuleKey,
  outboxTopic as productDescriptionChangedTopic,
} from '@app/catalog-selection-contracts/outbox/commerce-catalog-product-description-changed-v1';
import { outboxTopic as productCategoryChangedTopic } from '@app/catalog-selection-contracts/outbox/commerce-catalog-product-category-changed-v2';
import { outboxTopic as productLifecycleChangedTopic } from '@app/catalog-selection-contracts/outbox/commerce-catalog-product-lifecycle-changed-v1';
import { CoreSearchProjectionUnavailable, scopedRoutineInvokerFromTransaction } from '@app/core-runtime';
import type {
  OutboxWorkerHandlerContext,
  OutboxWorkerLegalEntityScopeFanoutService,
} from '@app/core-runtime/outbox/worker';
import { OutboxWake, OutboxWorkerLegalEntityScopeFanout } from '@app/core-runtime/outbox/worker';
import { GuestDiscoverySliceBasisResponseSchema } from '@app/commerce-customer-context-contracts/guest-discovery-slice-basis';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Context, DateTime, Effect, Layer, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { expect, it } from 'effect-rstest';

import {
  PROJECTION_WORK_PARSE_OPTIONS,
  RequestSearchProjectionWorkPayloadSchema,
} from '../../shared/actions/request-search-projection-work.ts';
import { commerceSearchCapabilitiesLayer, commerceSearchCapabilityStates } from '../../src/capabilities/registry.ts';
import { discoveryRunnerSteps } from '../../src/projection/discovery-store.ts';
import { GroupUnitStores } from '../../src/projection/groups/runner.ts';
import { DiscoveryLaneStores } from '../../src/projection/lane-build/core-store.ts';
import { DiscoveryBuildSourcesService } from '../../src/projection/owner-sources/clients.ts';
import {
  CounterpartyDiscoverySourcesService,
  makeCounterpartyDiscoverySources,
} from '../../src/projection/owner-sources/counterparty.ts';
import type { CounterpartyDiscoverySources } from '../../src/projection/owner-sources/counterparty.ts';
import { runRoutines } from '../../src/projection/run/routines.sql.ts';
import { RunStateLive } from '../../src/projection/run/run-state.ts';
import { ProjectionContinuationWakeLive } from '../../src/projection/runner/continuation-wake.ts';
import { ProjectionContinuationWake, recordDiscoveryNotice } from '../../src/projection/runner/notice.ts';
import type { RunnerRequest, RunnerSteps, RunnerStore } from '../../src/projection/runner/run.ts';

const tenantId = 'c3948390-5bbc-464c-9d52-2507709eba16';
const seller = 'DBCF043E-ECA2-43FA-9AC7-D2FD07481001';
const sellerKey = seller.toLowerCase();
const storedSliceId = '00000000-0000-4000-8000-000000000004';
const requestId = 'c5b94cfd-0313-42cb-8b10-00c50c217d67';
const tuple = { languageTag: 'cs-CZ', marketId: 'cz', storefrontAppId: 'cz-shop' };
const sliceKey = {
  channel: 'B2C',
  ...tuple,
  sellingLegalEntityId: sellerKey,
  subjectClass: 'GUEST',
  tenantId,
};
const request = (kind: RunnerRequest['request']['kind']): RunnerRequest => ({
  request: Schema.decodeUnknownSync(RequestSearchProjectionWorkPayloadSchema)(
    { ...tuple, kind },
    PROJECTION_WORK_PARSE_OPTIONS,
  ),
  requestId,
});
const eligible = Schema.decodeUnknownSync(GuestDiscoverySliceBasisResponseSchema)(
  {
    basis: {
      basisKey: `v1:${'a'.repeat(64)}`,
      interval: {},
      revisions: {
        marketAssociationId: 'association',
        marketAssociationRevision: 1,
        marketDefinitionRevisionId: 'definition',
        registryOwnerRevision: '1',
      },
      storefrontApplicationId: '7d7506dd-70d8-47e5-be2a-65615d8af230',
      tuple: { channel: 'B2C', ...tuple, sellingLegalEntityId: sellerKey, tenantId },
    },
    outcome: 'ELIGIBLE_PROJECTION_BASIS',
  },
  PROJECTION_WORK_PARSE_OPTIONS,
);

type SliceBasis = typeof GuestDiscoverySliceBasisResponseSchema.Type;
const discoveryOwners = (answer: Effect.Effect<SliceBasis, InstanceType<typeof CoreSearchProjectionUnavailable>>) => ({
  catalog: () => Effect.die('Unexpected Catalog read'),
  catalogPricing: () => Effect.die('Guest projection requested pricing'),
  catalogSelections: () => Effect.die('Guest projection requested purchasing selections'),
  coverage: () => Effect.die('Unexpected coverage call'),
  sliceBasis: () => answer,
});

const companyA = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const companyB = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const ownerDown = new CoreSearchProjectionUnavailable({
  code: 'core_search_projection_unavailable',
  reason: 'Customer Context cannot answer for companies',
});
/** The deployed state: no company owner answers, so no company slice is ever planned or retired. */
const unavailableCompanies: CounterpartyDiscoverySources = {
  coverage: () => Effect.die('Planning never builds coverage'),
  enrolledCounterparties: () => Effect.fail(ownerDown),
  sliceBasis: () => Effect.fail(ownerDown),
};
const enrolledCompanies = (...counterpartyIds: string[]): CounterpartyDiscoverySources => ({
  ...unavailableCompanies,
  enrolledCounterparties: () => Effect.succeed({ counterpartyIds, generation: 'v1:g', outcome: 'ENROLLED' }),
  sliceBasis: () =>
    Effect.succeed({
      basis: {
        basisKey: `v1:${'b'.repeat(64)}`,
        storefrontApplicationId: '5e000000-0000-4000-8000-000000000002',
        tuple: { channel: 'B2B', ...tuple, sellingLegalEntityId: sellerKey, tenantId },
      },
      outcome: 'ELIGIBLE_PROJECTION_BASIS',
    }),
});

const unusedStore: RunnerStore = {
  acknowledge: () => Effect.die('unused'),
  claimLease: () => Effect.die('unused'),
  readRequests: () => Effect.die('unused'),
  release: () => Effect.die('unused'),
  rotateEnrollment: () => Effect.die('unused'),
};

type StepInput = Parameters<RunnerSteps<never>['plan']>[0];
type LeaseScope = Parameters<Parameters<StepInput['withLease']>[0]>[0];

/** The enrollment commit callback of one planning turn; the test clock starts at zero, so the deadline is a minute. */
const planInput = (
  requests: readonly RunnerRequest[],
  scope: LeaseScope,
  completed: (readonly string[])[],
): StepInput => ({
  completeEnrollment: (requestIds, apply) =>
    Effect.sync(() => completed.push(requestIds)).pipe(Effect.andThen(apply(scope))),
  completeRebuild: () => Effect.die('unused'),
  deadlineMs: 60_000,
  requests,
  runnerId: 'runner',
  withLease: (work) => work(scope, unusedStore),
});

const fixture = (
  answer: Effect.Effect<SliceBasis, InstanceType<typeof CoreSearchProjectionUnavailable>>,
  stored: readonly object[] = [],
  companies: CounterpartyDiscoverySources = unavailableCompanies,
) => {
  const dialect = new PgDialect();
  const writes: { readonly name: string; readonly params: readonly unknown[] }[] = [];
  const recorded: (readonly unknown[])[] = [];
  const rowsFor = (sql: string): readonly object[] => {
    if (sql.includes(runRoutines.readSlices.name)) {
      return stored;
    }
    if (sql.includes(runRoutines.recordDiscoveryTuple.name)) {
      return [{ applied: true }];
    }
    if (sql.includes(runRoutines.upsertSlicePlan.name)) {
      return [{ sliceId: storedSliceId }];
    }
    return sql.includes(runRoutines.retireSlice.name) ? [{ applied: true }] : [];
  };
  const routineInvoker = scopedRoutineInvokerFromTransaction(
    (statement) => {
      const query = dialect.sqlToQuery(statement);
      const name = [runRoutines.upsertSlicePlan.name, runRoutines.retireSlice.name].find((candidate) =>
        query.sql.includes(candidate),
      );
      if (name !== undefined) {
        writes.push({ name, params: query.params });
      }
      if (query.sql.includes(runRoutines.recordDiscoveryTuple.name)) {
        recorded.push(query.params);
      }
      return Effect.succeed(rowsFor(query.sql));
    },
    { legalEntityId: sellerKey, tenantId },
  );
  const scope = { legalEntityId: sellerKey, routineInvoker, tenantId };
  const completed: (readonly string[])[] = [];
  const input = (requests: readonly RunnerRequest[]) => Effect.succeed(planInput(requests, scope, completed));
  const steps = Effect.gen(function* stepsOfOneDelivery() {
    const context: OutboxWorkerHandlerContext = {
      attemptNumber: 1,
      claimId: 'claim',
      compositionRevision: '0'.repeat(64),
      deliveryId: 'delivery',
      domainEventId: 'event',
      messageId: 'message',
      producerModuleKey: 'commerce.search',
      tenantId,
      tenantSequenceNo: 1n,
      topic: 'commerce.search.projection-work-requested.v1',
      workerKey: 'commerce.search.run-search-projection-work',
    };
    return (yield* discoveryRunnerSteps(context, { leaseDurationMs: 300_000 }))({ legalEntityId: sellerKey, tenantId });
  }).pipe(
    Effect.provideService(DiscoveryBuildSourcesService, { forDelivery: () => discoveryOwners(answer) }),
    Effect.provideService(CounterpartyDiscoverySourcesService, { forDelivery: () => companies }),
    Effect.provideService(DiscoveryLaneStores, {
      forRegistration: () => Effect.die('unused'),
      forRetirement: () => Effect.die('no retired lane is reclaimed here'),
    }),
    Effect.provideService(GroupUnitStores, { forRegistration: () => Effect.die('no group unit is stored here') }),
  );
  return { completed, input, recorded, steps, writes };
};

/** A stored company slice of the tuple. */
const storedCompanySlice = (counterpartyId: string, sliceId: string) => ({
  basisKey: `v1:${'b'.repeat(64)}`,
  key: { ...sliceKey, channel: 'B2B', counterpartyId, subjectClass: 'COUNTERPARTY' },
  retired: false,
  sliceId,
});

it.layer(Layer.mergeAll(RunStateLive, commerceSearchCapabilitiesLayer(commerceSearchCapabilityStates)))((suite) => {
  suite.effect(
    'plans an enrolled tuple from the owner basis under the verified seller and commits exactly its request',
    () =>
      Effect.gen(function* plansFromTheOwnerBasis() {
        const { completed, input, steps, writes } = fixture(Effect.succeed(eligible));
        const result = yield* (yield* steps).plan(yield* input([request('ENROLL')]));
        expect(result).toEqual({ pending: false });
        expect(completed).toEqual([[requestId]]);
        expect(writes).toHaveLength(1);
        expect(writes[0]?.name).toBe(runRoutines.upsertSlicePlan.name);
        expect(writes[0]?.params).toEqual(expect.arrayContaining(['cz-shop', 'cz', 'cs-CZ']));
        expect(JSON.stringify(writes[0]?.params)).toContain(`v1:${'a'.repeat(64)}`);
      }),
  );

  suite.effect('plans one slice per enrolled company beside the Guest slice of the tuple', () =>
    Effect.gen(function* plansCompanies() {
      const { completed, input, steps, writes } = fixture(
        Effect.succeed(eligible),
        [],
        enrolledCompanies(companyA, companyB),
      );
      expect(yield* (yield* steps).plan(yield* input([request('ENROLL')]))).toEqual({ pending: false });
      expect(completed).toEqual([[requestId]]);
      expect(writes.map(({ name }) => name)).toEqual([
        runRoutines.upsertSlicePlan.name,
        runRoutines.upsertSlicePlan.name,
        runRoutines.upsertSlicePlan.name,
      ]);
      // The Guest slice names no company; each company slice names exactly its own Counterparty.
      expect(writes.map(({ params }) => params.at(-1))).toEqual([null, companyA, companyB]);
    }),
  );

  /**
   * The production company sources over the owners' wire: Customer Context answers its B2B basis and enrolment pages, as
   * scripted, through the real clients and contracts.
   */
  /** One enrolment page as Customer Context answers it: the listed companies, or an owner answer of its own. */
  type EnrolmentAnswer = readonly string[] | { readonly ids: readonly string[]; readonly next: string } | 'UNAVAILABLE';

  const enrolmentWire = (answer: EnrolmentAnswer) => {
    if (answer === 'UNAVAILABLE') {
      return { outcome: 'UNAVAILABLE', retryable: true };
    }
    const ids = 'ids' in answer ? answer.ids : answer;
    const generation = `v1:${'e'.repeat(64)}`;
    const page = {
      counterparties: ids.map((counterpartyId) => ({ counterpartyId, profileId: storedSliceId })),
      generation: 'ids' in answer ? generation : `v1:${String(ids.length).repeat(64)}`,
      outcome: 'ENROLLED_COUNTERPARTIES',
    };
    return 'next' in answer ? { ...page, next: { counterpartyId: answer.next, generation } } : page;
  };

  const companiesOverTheWire = (enrolment: (page: number) => EnrolmentAnswer) => {
    let pages = 0;
    const context = attestOutboxWorkerHandlerContext({
      attemptNumber: 1,
      claimId: tenantId,
      compositionRevision: 'admitted-release',
      consumerModuleKey: 'commerce.search',
      deliveryId: requestId,
      domainEventId: storedSliceId,
      legalEntityScope: 'required',
      messageId: requestId,
      producerModuleKey: 'commerce.search',
      tenantId,
      tenantSequenceNo: 1n,
      topic: 'commerce.search.projection-work-requested.v1',
      workerKey: 'commerce.search.run-search-projection-work',
    } as const);
    const sources = makeCounterpartyDiscoverySources({ context, legalEntityId: sellerKey }, (delegation) =>
      Effect.succeed({
        apiBaseUrl: `https://${delegation.audience}.example.test/owner-api`,
        authorization: 'Bearer delegated' as const,
        compositionRevision: 'resolved-release',
        expiresAt: 1_800_000_000,
      }),
    );
    const fetch: typeof globalThis.fetch = (input) => {
      const read = new URL(new Request(input).url).pathname.replace('/owner-api/reads/', '');
      const enrolled = read === 'b2b-discovery-slice-basis' ? undefined : enrolment(pages);
      pages += read === 'b2b-discovery-slice-basis' ? 0 : 1;
      return Promise.resolve(
        Response.json(
          read === 'b2b-discovery-slice-basis'
            ? {
                basis: {
                  basisKey: `v1:${'b'.repeat(64)}`,
                  interval: {},
                  revisions: {
                    marketAssociationId: 'association',
                    marketAssociationRevision: 1,
                    marketDefinitionRevisionId: 'definition',
                    registryOwnerRevision: '1',
                  },
                  storefrontApplicationId: '7d7506dd-70d8-47e5-be2a-65615d8af230',
                  tuple: { channel: 'B2B', ...tuple, sellingLegalEntityId: sellerKey, tenantId },
                },
                outcome: 'ELIGIBLE_PROJECTION_BASIS',
              }
            : enrolmentWire(enrolled ?? 'UNAVAILABLE'),
        ),
      );
    };
    return { fetch, sources };
  };

  suite.effect(
    'plans a slice for each company Customer Context enrols, and retires a company once its grant is revoked',
    () =>
      Effect.gen(function* wiredCompanies() {
        let enrolled: readonly string[] = [companyA, companyB];
        const wire = companiesOverTheWire(() => enrolled);
        const planned = fixture(Effect.succeed(eligible), [], wire.sources);
        const first = (yield* planned.steps).plan(yield* planned.input([request('ENROLL')]));
        expect(yield* first.pipe(Effect.provideService(FetchHttpClient.Fetch, wire.fetch))).toEqual({ pending: false });
        expect(planned.writes.map(({ params }) => params.at(-1))).toEqual([null, companyA, companyB]);
        // Company B's last grant is revoked: the next pass finds it no longer enrolled and retires only its slice.
        enrolled = [companyA];
        const revokedSlice = '00000000-0000-4000-8000-0000000000c2';
        const next = fixture(
          Effect.succeed(eligible),
          [
            { basisKey: `v1:${'a'.repeat(64)}`, key: sliceKey, retired: false, sliceId: storedSliceId },
            storedCompanySlice(companyA, '00000000-0000-4000-8000-0000000000c1'),
            storedCompanySlice(companyB, revokedSlice),
          ],
          wire.sources,
        );
        const second = (yield* next.steps).plan(yield* next.input([request('ENROLL')]));
        expect(yield* second.pipe(Effect.provideService(FetchHttpClient.Fetch, wire.fetch))).toEqual({
          pending: false,
        });
        expect(next.writes.map(({ name }) => name)).toEqual([runRoutines.retireSlice.name]);
        expect(next.writes[0]?.params).toContain(revokedSlice);
      }),
  );

  suite.effect('keeps every stored company slice when the enrolment fails after its first page', () =>
    Effect.gen(function* partialEnrolment() {
      // Page 1 lists company A and promises more; page 2 is unavailable, so B's absence is never proven.
      const wire = companiesOverTheWire((page) => (page === 0 ? { ids: [companyA], next: companyA } : 'UNAVAILABLE'));
      const next = fixture(
        Effect.succeed(eligible),
        [
          { basisKey: `v1:${'a'.repeat(64)}`, key: sliceKey, retired: false, sliceId: storedSliceId },
          storedCompanySlice(companyA, '00000000-0000-4000-8000-0000000000c1'),
          storedCompanySlice(companyB, '00000000-0000-4000-8000-0000000000c2'),
        ],
        wire.sources,
      );
      const plan = (yield* next.steps).plan(yield* next.input([request('ENROLL')]));
      expect(yield* plan.pipe(Effect.provideService(FetchHttpClient.Fetch, wire.fetch))).toEqual({ pending: false });
      expect(next.writes).toEqual([]);
    }),
  );

  suite.effect('an unavailable company owner neither holds the enrollment nor touches any company slice', () =>
    Effect.gen(function* keepsCompanies() {
      const companySlice = {
        basisKey: `v1:${'b'.repeat(64)}`,
        key: { ...sliceKey, channel: 'B2B', counterpartyId: companyA, subjectClass: 'COUNTERPARTY' },
        retired: false,
        sliceId: '00000000-0000-4000-8000-0000000000c1',
      };
      const { completed, input, steps, writes } = fixture(Effect.succeed(eligible), [companySlice]);
      expect(yield* (yield* steps).plan(yield* input([request('ENROLL')]))).toEqual({ pending: false });
      expect(completed).toEqual([[requestId]]);
      expect(writes.map(({ params }) => params.at(-1))).toEqual([null]);
    }),
  );

  suite.effect('remembers a B2B-only tuple whose companies are unknown at the ENROLL, without planning any slice', () =>
    Effect.gen(function* remembersTheTuple() {
      // No Guest basis applies to a storefront that serves only business buyers, so no Guest slice anchors the tuple.
      const { completed, input, recorded, steps, writes } = fixture(Effect.succeed({ outcome: 'NOT_APPLICABLE' }));
      expect(yield* (yield* steps).plan(yield* input([request('ENROLL')]))).toEqual({ pending: false });
      expect(completed).toEqual([[requestId]]);
      expect(writes).toEqual([]);
      expect(recorded).toEqual([[tenantId, sellerKey, 'cz-shop', 'cz', 'cs-CZ']]);
    }),
  );

  suite.effect('an unavailable Guest owner records no tuple, because the ENROLL stays queued', () =>
    Effect.gen(function* keepsTheTupleUnrecorded() {
      const { completed, input, recorded, steps } = fixture(Effect.fail(ownerDown));
      expect(yield* (yield* steps).plan(yield* input([request('ENROLL')]))).toEqual({ pending: true });
      expect(completed).toEqual([]);
      expect(recorded).toEqual([]);
    }),
  );

  suite.effect('a company the enrolment no longer lists loses its slice, and only that company', () =>
    Effect.gen(function* retiresALeavingCompany() {
      const leaving = '00000000-0000-4000-8000-0000000000c1';
      const staying = '00000000-0000-4000-8000-0000000000c2';
      const { input, steps, writes } = fixture(
        Effect.succeed(eligible),
        [
          { basisKey: `v1:${'a'.repeat(64)}`, key: sliceKey, retired: false, sliceId: storedSliceId },
          storedCompanySlice(companyA, leaving),
          storedCompanySlice(companyB, staying),
        ],
        enrolledCompanies(companyB),
      );
      expect(yield* (yield* steps).plan(yield* input([request('ENROLL')]))).toEqual({ pending: false });
      expect(writes.map(({ name }) => name)).toEqual([runRoutines.retireSlice.name]);
      expect(writes[0]?.params).toContain(leaving);
      expect(writes[0]?.params).not.toContain(staying);
      expect(writes[0]?.params).not.toContain(storedSliceId);
    }),
  );

  suite.effect('retires the stored slice when the owner proves the tuple no longer applies', () =>
    Effect.gen(function* retiresWhenNotApplicable() {
      const { completed, input, steps, writes } = fixture(Effect.succeed({ outcome: 'NOT_APPLICABLE' }), [
        { basisKey: 'v1', key: sliceKey, retired: false, sliceId: storedSliceId },
      ]);
      const result = yield* (yield* steps).plan(yield* input([request('ENROLL')]));
      expect(result).toEqual({ pending: false });
      expect(completed).toEqual([[requestId]]);
      expect(writes.map(({ name }) => name)).toEqual([runRoutines.retireSlice.name]);
      expect(writes[0]?.params).toContain(storedSliceId);
    }),
  );

  suite.effect('an unavailable owner proves nothing: the enrollment stays queued and nothing is written', () =>
    Effect.gen(function* keepsTheEnrollment() {
      const failure = new CoreSearchProjectionUnavailable({
        code: 'core_search_projection_unavailable',
        reason: 'Customer Context is down',
      });
      const { completed, input, steps, writes } = fixture(Effect.fail(failure));
      const result = yield* (yield* steps).plan(yield* input([request('ENROLL')]));
      expect(result).toEqual({ pending: true });
      expect(completed).toEqual([]);
      expect(writes).toEqual([]);
    }),
  );

  suite.effect('catch-up, recovery and retirement are idle without their requests', () =>
    Effect.gen(function* idleWithoutWork() {
      const { input, steps, writes } = fixture(Effect.die('unused'));
      const delivery = yield* steps;
      expect(yield* delivery.catchUp(yield* input([]))).toEqual({ pending: false });
      expect(yield* delivery.recover(yield* input([]))).toEqual({ pending: false });
      expect(yield* delivery.retire(yield* input([]))).toEqual({ pending: false });
      expect(writes).toEqual([]);
    }),
  );
});
it.effect('a Catalog notice wakes only the continuation of the seller it names, in canonical spelling', () =>
  Effect.gen(function* wakesTheNamedSeller() {
    const requests: unknown[] = [];
    const wakeAt = DateTime.makeUnsafe('2026-12-09T10:00:00.000Z');
    const services = yield* Layer.build(ProjectionContinuationWakeLive).pipe(
      Effect.provideService(OutboxWake, {
        advance: (wake) =>
          Effect.sync(() => {
            requests.push(wake);
            return 1;
          }),
      }),
    );
    const continuation = Context.get(services, ProjectionContinuationWake);
    yield* continuation.advance({ legalEntityId: seller, tenantId, wakeAtMs: DateTime.toEpochMillis(wakeAt) });
    expect(requests).toEqual([
      {
        consumerModuleKey: 'commerce.search',
        payloadEquals: { sellingLegalEntityId: sellerKey },
        producerModuleKey: 'commerce.search',
        tenantId,
        topic: 'commerce.search.projection-work-requested.v1',
        wakeAt: DateTime.toDateUtc(wakeAt),
        workerKey: 'commerce.search.run-search-projection-work',
      },
    ]);
  }),
);

const otherTenantId = '0b9f5c1e-7d2a-4c3b-9e8f-1a2b3c4d5e6f';
const idleSeller = '6f1c2a0e-3b4d-4e5f-8a9b-0c1d2e3f4a5b';
const noticeWakeAt = DateTime.makeUnsafe('2026-12-09T10:00:00.000Z');

/**
 * Delivers one notice of the worker's own topic to a Tenant whose seller has a due runner and whose
 * other seller is idle. Core's fanout opens only the delivered Tenant's verified sellers.
 */
const deliverNotice = Effect.fn('test.deliverNotice')(function* deliverNotice(
  worker: { readonly descriptor: Pick<OutboxWorkerHandlerContext, 'producerModuleKey' | 'topic' | 'workerKey'> },
  deliveredTenantId: string,
) {
  const due = String(DateTime.toEpochMillis(noticeWakeAt));
  const sellersOf = (deliveredTenant: string) => {
    if (deliveredTenant === tenantId) {
      return [
        { due, legalEntityId: seller },
        { due: null, legalEntityId: idleSeller },
      ];
    }
    return deliveredTenant === otherTenantId ? [{ due, legalEntityId: idleSeller }] : [];
  };
  const noted: string[] = [];
  const advanced: unknown[] = [];
  const fanout: OutboxWorkerLegalEntityScopeFanoutService = {
    forEachScope: (workerContext, observe) =>
      Effect.forEach(
        sellersOf(workerContext.tenantId),
        ({ due: dueAtMs, legalEntityId }) =>
          observe({
            completionPublisher: { publish: () => Effect.die('A notice publishes no worker completion') },
            legalEntityId,
            routineInvoker: {
              invoke: (routine) => {
                noted.push(`${workerContext.tenantId}:${legalEntityId}:${routine.routineKey}`);
                return Schema.decodeUnknownEffect(Schema.Array(Schema.toType(routine.resultSchema)))([
                  { dueAtMs },
                ]).pipe(Effect.orDie);
              },
            },
            tenantId: workerContext.tenantId,
          }),
        { concurrency: 1, discard: true },
      ),
  };
  const { descriptor } = worker;
  const context: OutboxWorkerHandlerContext = {
    attemptNumber: 1,
    claimId: 'claim',
    compositionRevision: '0'.repeat(64),
    deliveryId: 'delivery',
    domainEventId: 'event',
    messageId: 'message',
    producerModuleKey: descriptor.producerModuleKey,
    tenantId: deliveredTenantId,
    tenantSequenceNo: 1n,
    topic: descriptor.topic,
    workerKey: descriptor.workerKey,
  };
  const services = yield* Layer.build(ProjectionContinuationWakeLive).pipe(
    Effect.provideService(OutboxWake, {
      advance: (wake) =>
        Effect.sync(() => {
          advanced.push(wake);
          return 1;
        }),
    }),
  );
  yield* recordDiscoveryNotice(context).pipe(
    Effect.provideService(OutboxWorkerLegalEntityScopeFanout, fanout),
    Effect.provideContext(services),
  );
  return { advanced, noted };
});

const sellerWake = {
  consumerModuleKey: 'commerce.search',
  payloadEquals: { sellingLegalEntityId: sellerKey },
  producerModuleKey: 'commerce.search',
  tenantId,
  topic: 'commerce.search.projection-work-requested.v1',
  wakeAt: DateTime.toDateUtc(noticeWakeAt),
  workerKey: 'commerce.search.run-search-projection-work',
};

it.effect('a company enrolment notice wakes the runner of every verified seller whose runner it latched', () =>
  Effect.gen(function* enrolmentWakesTheRunner() {
    const worker = observeCustomerContextB2bDiscoveryEnrolmentChangedWorker;
    expect(outboxWorkers).toContain(worker);
    const { descriptor } = worker;
    expect([descriptor.producerModuleKey, descriptor.topic, descriptor.legalEntityScope]).toEqual([
      'commerce.customer-context',
      enrolmentTopic,
      'required',
    ]);
    const delivered = yield* deliverNotice(worker, tenantId);
    expect(delivered.noted).toEqual([
      `${tenantId}:${seller}:${runRoutines.noteRunnerWake.routineKey}`,
      `${tenantId}:${idleSeller}:${runRoutines.noteRunnerWake.routineKey}`,
    ]);
    expect(delivered.advanced).toEqual([sellerWake]);
    const other = yield* deliverNotice(worker, otherTenantId);
    expect(other.noted).toEqual([`${otherTenantId}:${idleSeller}:${runRoutines.noteRunnerWake.routineKey}`]);
  }),
);

it.effect('a Catalog Product rename notice wakes the runner of every verified seller whose runner it latched', () =>
  Effect.gen(function* renameWakesTheRunner() {
    const { descriptor } = observeCatalogProductDescriptionChangedWorker;
    expect([descriptor.producerModuleKey, descriptor.topic]).toEqual([
      catalogProducerModuleKey,
      productDescriptionChangedTopic,
    ]);
    const delivered = yield* deliverNotice(observeCatalogProductDescriptionChangedWorker, tenantId);
    expect(delivered.noted).toEqual([
      `${tenantId}:${seller}:${runRoutines.noteRunnerWake.routineKey}`,
      `${tenantId}:${idleSeller}:${runRoutines.noteRunnerWake.routineKey}`,
    ]);
    expect(delivered.advanced).toEqual([sellerWake]);
  }),
);

it.effect('a Catalog Product lifecycle notice wakes the runner of every verified seller whose runner it latched', () =>
  Effect.gen(function* lifecycleWakesTheRunner() {
    const { descriptor } = observeCatalogProductLifecycleChangedWorker;
    expect([descriptor.producerModuleKey, descriptor.topic, descriptor.legalEntityScope]).toEqual([
      catalogProducerModuleKey,
      productLifecycleChangedTopic,
      'required',
    ]);
    const delivered = yield* deliverNotice(observeCatalogProductLifecycleChangedWorker, tenantId);
    expect(delivered.noted).toEqual([
      `${tenantId}:${seller}:${runRoutines.noteRunnerWake.routineKey}`,
      `${tenantId}:${idleSeller}:${runRoutines.noteRunnerWake.routineKey}`,
    ]);
    expect(delivered.advanced).toEqual([sellerWake]);
  }),
);

it.effect('a storefront application notice wakes the runner of every verified seller whose runner it latched', () =>
  Effect.gen(function* applicationWakesTheRunner() {
    const { descriptor } = observeStorefrontRegistryStorefrontApplicationChangedWorker;
    expect([descriptor.producerModuleKey, descriptor.topic, descriptor.legalEntityScope]).toEqual([
      'commerce.storefront-registry',
      applicationChangedTopic,
      'required',
    ]);
    expect(outboxWorkers).toContain(observeStorefrontRegistryStorefrontApplicationChangedWorker);
    const delivered = yield* deliverNotice(observeStorefrontRegistryStorefrontApplicationChangedWorker, tenantId);
    expect(delivered.noted).toEqual([
      `${tenantId}:${seller}:${runRoutines.noteRunnerWake.routineKey}`,
      `${tenantId}:${idleSeller}:${runRoutines.noteRunnerWake.routineKey}`,
    ]);
    expect(delivered.advanced).toEqual([sellerWake]);
    expect(yield* deliverNotice(observeStorefrontRegistryStorefrontApplicationChangedWorker, tenantId)).toEqual(
      delivered,
    );
  }),
);

it.effect('every Market fact notice wakes the runner of every verified seller whose runner it latched', () =>
  Effect.gen(function* marketWakesTheRunner() {
    expect(marketProducerModuleKey).toBe('commerce.market-catalog');
    for (const [worker, topic] of [
      [observeMarketCatalogMarketActivatedWorker, MarketActivatedTopic],
      [observeMarketCatalogMarketCreatedWorker, MarketCreatedTopic],
      [observeMarketCatalogMarketDefinitionRevisedWorker, MarketDefinitionRevisedTopic],
      [observeMarketCatalogMarketRetiredWorker, MarketRetiredTopic],
      [observeMarketCatalogMarketSuspendedWorker, MarketSuspendedTopic],
    ] as const) {
      expect(outboxWorkers).toContain(worker);
      const { descriptor } = worker;
      expect([descriptor.producerModuleKey, descriptor.topic, descriptor.legalEntityScope]).toEqual([
        marketProducerModuleKey,
        topic,
        'required',
      ]);
      const delivered = yield* deliverNotice(worker, tenantId);
      expect(delivered.noted).toEqual([
        `${tenantId}:${seller}:${runRoutines.noteRunnerWake.routineKey}`,
        `${tenantId}:${idleSeller}:${runRoutines.noteRunnerWake.routineKey}`,
      ]);
      expect(delivered.advanced).toEqual([sellerWake]);
    }
  }),
);

it.effect('every storefront association notice wakes the runner of every verified seller whose runner it latched', () =>
  Effect.gen(function* associationWakesTheRunner() {
    expect(marketProducerModuleKey).toBe('commerce.market-catalog');
    for (const [worker, topic] of [
      [observeMarketCatalogStorefrontAssociatedWorker, StorefrontAssociatedTopic],
      [observeMarketCatalogStorefrontAssociationRemovedWorker, StorefrontAssociationRemovedTopic],
      [observeMarketCatalogStorefrontAssociationRevisedWorker, StorefrontAssociationRevisedTopic],
    ] as const) {
      expect(outboxWorkers).toContain(worker);
      const { descriptor } = worker;
      expect([descriptor.producerModuleKey, descriptor.topic, descriptor.legalEntityScope]).toEqual([
        marketProducerModuleKey,
        topic,
        'required',
      ]);
      const delivered = yield* deliverNotice(worker, tenantId);
      expect(delivered.noted).toEqual([
        `${tenantId}:${seller}:${runRoutines.noteRunnerWake.routineKey}`,
        `${tenantId}:${idleSeller}:${runRoutines.noteRunnerWake.routineKey}`,
      ]);
      expect(delivered.advanced).toEqual([sellerWake]);
    }
    const other = yield* deliverNotice(observeMarketCatalogStorefrontAssociatedWorker, otherTenantId);
    expect(other.noted).toEqual([`${otherTenantId}:${idleSeller}:${runRoutines.noteRunnerWake.routineKey}`]);
  }),
);

it.effect(
  'a Catalog Category notice wakes the same runners at once, harmlessly again on redelivery, never another Tenant',
  () =>
    Effect.gen(function* categoryWakesTheRunner() {
      const { descriptor } = observeCatalogProductCategoryChangedWorker;
      expect([descriptor.producerModuleKey, descriptor.topic, descriptor.legalEntityScope]).toEqual([
        catalogProducerModuleKey,
        productCategoryChangedTopic,
        'required',
      ]);
      const first = yield* deliverNotice(observeCatalogProductCategoryChangedWorker, tenantId);
      expect(first.noted).toEqual([
        `${tenantId}:${seller}:${runRoutines.noteRunnerWake.routineKey}`,
        `${tenantId}:${idleSeller}:${runRoutines.noteRunnerWake.routineKey}`,
      ]);
      expect(first.advanced).toEqual([sellerWake]);
      // A redelivered or late notice only latches the same reread again; it carries no state to apply.
      const redelivered = yield* deliverNotice(observeCatalogProductCategoryChangedWorker, tenantId);
      expect(redelivered).toEqual(first);
      const other = yield* deliverNotice(observeCatalogProductCategoryChangedWorker, otherTenantId);
      expect(other.noted).toEqual([`${otherTenantId}:${idleSeller}:${runRoutines.noteRunnerWake.routineKey}`]);
      expect(other.advanced).toEqual([
        { ...sellerWake, payloadEquals: { sellingLegalEntityId: idleSeller }, tenantId: otherTenantId },
      ]);
    }),
);

it('registers Catalog description, lifecycle and Category, Assortment policy and Customer Context notices in the worker host', () => {
  expect(outboxWorkers.map(({ descriptor }) => descriptor.topic)).toEqual(
    expect.arrayContaining([
      'commerce.catalog.product-description-changed.v1',
      'commerce.catalog.product-lifecycle-changed.v1',
      'commerce.catalog.product-category-changed.v2',
      'commerce.assortment.binding-replaced.v1',
      'commerce.customer-context.b2b-discovery-enrolment.changed',
      'commerce.customer-context.market-bootstrap-policy.changed',
    ]),
  );
});
