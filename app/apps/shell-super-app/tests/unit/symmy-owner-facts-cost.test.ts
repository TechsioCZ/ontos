import { CustomerGroupDefinitionSourceRequestSchema } from '@app/commerce-customer-context/api/customer-group-definition-source';
import type { CustomerGroupDefinitionFurtherResultSchema } from '@app/commerce-customer-context/api/customer-group-definition-source';
import { CustomerProfileSourceRequestSchema } from '@app/commerce-customer-context/api/customer-profile-source';
import {
  SourceStockPositionResolutionRequestSchema,
  SourceStockPositionResolutionResponseSchema,
} from '@app/inventory/api/source-stock-position-resolution';
import { PriceGroupSourceAssociationsRequestSchema } from '@app/price-group-catalog/apis/price-group-source-associations';
import {
  PriceGroupSourcePricesRequestSchema,
  PriceGroupSourcePricesResponseSchema,
} from '@app/pricing/apis/price-group-source-prices';
import { PriceScheduleRequestSchema, PriceScheduleResponseSchema } from '@app/pricing/apis/price-schedule';
import { SymmyRouteContextResponseSchema } from '@app/symmy-integration/api/symmy-route-context';
import {
  SymmyCustomerGroupRowsSchema,
  SymmyGroupCustomerRowsSchema,
  SymmyPriceBatchSchema,
  SymmyProductRowsSchema,
  SymmyStockRowsSchema,
} from '@app/symmy-integration/symmy-internal-contracts';
import { Effect, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';

import { readSymmyCustomerGroupDefinitionFacts } from '../../api/symmy/customer-group-batch-facts.ts';
import { readSymmyMembershipCustomerFacts } from '../../api/symmy/membership-customer-facts.ts';
import { findInOwnerPages } from '../../api/symmy/owner-pages.ts';
import { readSymmyPriceBatchFacts } from '../../api/symmy/price-batch-facts.ts';
import type { SymmySourceReadScope } from '../../api/symmy/source-read-projections.ts';
import { namedPriceGroupCodes, readSymmyPriceGroupFacts } from '../../api/symmy/product-batch-facts.ts';
import { readSymmyStockBatchFacts } from '../../api/symmy/stock-batch-facts.ts';
import type { SymmyIngressAdmission } from '../../api/symmy/transport.ts';

const UNIT = 128;
const unit = Array.from({ length: UNIT }, (_, index) => index);
const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const routeId = '66666666-6666-4666-8666-666666666666';
const at = '2026-01-01T00:00:00.000Z';
const id = (index: number, family = '4') => `${family.repeat(8)}-4444-4444-8444-${String(index).padStart(12, '0')}`;
const ref = (moduleId: string, kind: string, resourceId: string) => ({
  moduleId,
  resourceId,
  resourceType: `${moduleId}.${kind}`,
  tenantId,
});
const listRef = (index: number) => ref('pricing.price-group-catalog', 'price-group', id(index, '5'));
const unitRef = ref('commerce.catalog', 'product-unit', id(1, '3'));
const read = (moduleId: string, name: string) => ({
  entrypointKey: `${moduleId}.api.${name}`,
  moduleId,
  schemaVersion: '1',
});
const inventoryRef = (kind: string, resourceId: string) => ref('commerce.inventory', kind, resourceId);
const inventorySource = {
  customerConfigurationId: 'configuration',
  externalScope: 'erp-stock',
  issuer: { backendId: 'erp-backend', backendKind: 'external_business_system' },
  locations: [{ locationKey: 'warehouse-1', stockLocationRef: inventoryRef('stock-location', id(1, '6')) }],
  namespace: 'erp-items',
  policyRef: inventoryRef('source-provisioning-policy', id(1, '7')),
  unitRef,
};
const sourceSystem = { ownerModuleId: 'external.symmy', sourceSystemRef: 'SYMMY_PRICES' };
const route = Schema.decodeUnknownSync(SymmyRouteContextResponseSchema)({
  allowedOwnerOperations: [
    read('commerce.inventory', 'source-stock-position-resolution'),
    read('pricing.price-group-catalog', 'price-group-source-associations'),
    read('commerce.pricing', 'price-schedule'),
    read('commerce.pricing', 'price-group-source-prices'),
    read('commerce.customer-context', 'customer-group-definition-source'),
    read('commerce.customer-context', 'customer-profile-source'),
  ],
  inventorySource,
  issuerId: 'erp',
  legalEntityId,
  mappingVersion: 'v1',
  priceReadSourceSystem: sourceSystem,
  routeId,
  routeRevision: 'r1',
  sourceEntityKind: 'CUSTOMER',
  sourceMappingVersion: 'v1',
  sourceNamespace: 'erp',
  sourceRouteId: routeId,
  sourceRouteRevision: 'r1',
  tenantId,
});

type Answer = (path: string, body: Schema.Json) => Response;
/** Counts the requests each owner read costs and how many are open at once. */
const owners = (answer: Answer) => {
  const requests: string[] = [];
  let open = 0;
  let widest = 0;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname.split('/').at(-1) ?? '';
    requests.push(path);
    open += 1;
    widest = Math.max(widest, open);
    const body = Schema.decodeUnknownSync(Schema.Json)(await request.json());
    open -= 1;
    return answer(path, body);
  };
  const admission: SymmyIngressAdmission = {
    acquireOwnerAssertion: ({ audience }) =>
      Effect.succeed({
        apiBaseUrl: `/shell-super-app-api/module-api/${audience}/release/${audience}-api`,
        assertion: Redacted.make('test-assertion'),
        compositionRevision: 'a'.repeat(64),
      }),
    apiBaseUrl: '/shell-super-app-api/module-api/symmy-integration/release/symmy-integration-api',
    assertion: Redacted.make('test-assertion'),
    compositionRevision: 'a'.repeat(64),
  };
  return {
    admission,
    cost: (path: string) => requests.filter((requested) => requested === path).length,
    provide: Effect.provideService(FetchHttpClient.Fetch, fetch),
    requests,
    widest: () => widest,
  };
};
const requestIdentifier = Effect.succeed('facts-cost');

/** The price lists `list-0` to `list-<lists - 1>` the route's source created, as the owner pages them. */
const associationsOf =
  (lists: number): Answer =>
  (_path, body) => {
    const request = Schema.decodeUnknownSync(PriceGroupSourceAssociationsRequestSchema)(body);
    const all = Array.from({ length: lists }, (_, index) => ({
      priceGroupRef: listRef(index),
      sourceCorrelation: {
        issuer: request.issuer,
        mappingVersion: 'v1',
        namespace: request.namespace,
        recordKey: `list-${index}`,
        routeId: request.routeId,
      },
    })).filter(({ sourceCorrelation: { recordKey } }) => [undefined, recordKey].includes(request.recordKey));
    return Response.json({
      associations: all.slice(request.offset, request.offset + request.limit),
      count: all.length,
      limit: request.limit,
      offset: request.offset,
    });
  };
const productsNaming = (codes: readonly string[]) =>
  Schema.decodeUnknownSync(SymmyProductRowsSchema)(
    codes.map((priceGroupCode, index) => ({
      identifier: { type: 'erpId', value: `P-${index}` },
      name: 'Chair',
      unsupported: [],
      variants: [
        {
          identifier: { type: 'variantId', value: `V-${index}` },
          localized: [],
          prices: [{ amount: '1', currencyCode: 'CZK', priceGroupCode }],
        },
      ],
    })),
  );
const listScope = { ...route, sourceRouteId: '55555555-5555-4555-8555-555555555555' };
const priceGroupFacts = (codes: readonly string[], lists: number, scope: SymmySourceReadScope = listScope) => {
  const owner = owners((path, body) => {
    expect(body).toMatchObject({ routeId: listScope.sourceRouteId });
    return associationsOf(lists)(path, body);
  });
  return readSymmyPriceGroupFacts(
    {
      admission: owner.admission,
      listScope: scope,
      named: namedPriceGroupCodes(productsNaming(codes)),
      routeScope: route,
    },
    requestIdentifier,
  ).pipe(
    owner.provide,
    Effect.map((facts) => ({ facts, requests: owner.requests.length })),
  );
};

describe('the price lists the products of a unit name', () => {
  it.effect('never looks up a list in a foreign source scope', () =>
    Effect.gen(function* foreignScope() {
      for (const foreign of [
        { issuerId: 'other' },
        { sourceNamespace: 'other' },
        { tenantId: listScope.sourceRouteId },
      ]) {
        expect(yield* priceGroupFacts(['list-0'], 1, { ...listScope, ...foreign })).toEqual({ facts: [], requests: 0 });
      }
    }),
  );
  it.effect('takes one read for 128 codes of a page of lists, and one per page beyond it', () =>
    Effect.gen(function* pages() {
      const codes = unit.map((index) => `list-${index % 100}`);
      const onePage = yield* priceGroupFacts(codes, 100);
      expect(onePage.requests).toBe(1);
      expect(onePage.facts).toEqual(
        Array.from({ length: 100 }, (_, index) => ({ code: `list-${index}`, priceGroupRef: listRef(index) })),
      );
      const all = unit.map((index) => `list-${index}`);
      const twoPages = yield* priceGroupFacts(all, UNIT);
      expect(twoPages.requests).toBe(2);
      expect(twoPages.facts.map(({ code }) => code)).toEqual(all);
    }),
  );

  it.effect('reads the few codes a long catalogue does not show first by their own key', () =>
    Effect.gen(function* fewCodes() {
      const { facts, requests } = yield* priceGroupFacts(['list-4999', 'list-0', 'missing'], 5000);
      expect(requests).toBe(3);
      expect(facts).toEqual([
        { code: 'list-4999', priceGroupRef: listRef(4999) },
        { code: 'list-0', priceGroupRef: listRef(0) },
      ]);
    }),
  );

  it.effect('answers a small request as before: its one code by its key, an unknown or padded one by nothing', () =>
    Effect.gen(function* small() {
      expect(yield* priceGroupFacts(['list-2'], 5000)).toEqual({
        facts: [{ code: 'list-2', priceGroupRef: listRef(2) }],
        requests: 1,
      });
      expect(yield* priceGroupFacts(['missing'], 3)).toEqual({ facts: [], requests: 1 });
      expect(yield* priceGroupFacts([' list-1 '], 3)).toEqual({ facts: [], requests: 0 });
      expect((yield* priceGroupFacts(['list-1', 'missing', 'list-0'], 3)).facts).toEqual([
        { code: 'list-1', priceGroupRef: listRef(1) },
        { code: 'list-0', priceGroupRef: listRef(0) },
      ]);
    }),
  );
});

const priceRef = (index: number) => ref('commerce.pricing', 'price', id(index, '8'));
const priceDefinition = (index: number) => ({
  identityKey: {
    catalogSelection: {
      productRef: ref('commerce.catalog', 'product', id(index, '1')),
      variantRef: ref('commerce.catalog', 'variant', id(index, '2')),
    },
    commercialScope: { channelId: 'B2B', marketId: 'cz-market', sellingLegalEntityId: legalEntityId },
    currencyCode: 'CZK',
    priceGroupSelector: { kind: 'PRICE_GROUP', priceGroupRef: listRef(0) },
    unitBasis: { quantity: '1', unitRef },
  },
  priceRef: priceRef(index),
  revision: {
    effectiveFrom: at,
    monetaryAmount: { amount: '10', currencyCode: 'CZK' },
    monetaryBoundary: 'PRE_TAX',
    revision: 1,
    revisionId: id(index, '9'),
  },
});
const sourcePrice = (index: number) => {
  const definition = priceDefinition(index);
  const { identityKey, revision } = definition;
  return {
    price: {
      currentEvidence: {
        observedAt: at,
        priceRef: priceRef(index),
        revision: revision.revision,
        revisionId: revision.revisionId,
      },
      definition,
      outcome: 'PRICE_DEFINITION_CURRENT',
    },
    provenance: {
      canonicalLink: { ...revision, identityKey, priceRef: priceRef(index) },
      evidence: {
        lineage: { kind: 'INITIAL' },
        recordedAt: at,
        sourceAssertion: {
          lineage: { kind: 'INITIAL' },
          mapping: { mappingContractRef: 'MAPPING', mappingContractVersion: 'v1' },
          originalAssertion: {
            monetaryAmount: revision.monetaryAmount,
            monetaryBoundary: 'PRE_TAX',
            unitBasis: identityKey.unitBasis,
          },
          sourceAssertionId: id(index, 'a'),
          sourceAuthority: { sourceAuthorityRef: 'AUTHORITY', sourceAuthorityVersion: '1' },
          sourceRecord: {
            sourceChangeCorrelation: `change-${index}`,
            sourceRecordRef: `record-${index}`,
            sourceRecordVersion: '1',
            sourceSystem,
          },
          timing: { importedAt: at, ownerBusinessEffectiveAt: at, sourceEffectiveAt: at },
        },
        sourceFactFingerprint: 'b'.repeat(64),
        tenantId,
      },
      provenanceRef: id(index, 'c'),
    },
  };
};
/** A price list of `listed` prices. A price outside it has no schedule. */
const pricingOf =
  (listed: number): Answer =>
  (path, body) => {
    if (path === 'price-group-source-associations') {
      return associationsOf(3)(path, body);
    }
    if (path === 'price-group-source-prices') {
      const { limit, offset } = Schema.decodeUnknownSync(PriceGroupSourcePricesRequestSchema)(body);
      const page = Array.from({ length: Math.max(0, Math.min(limit, listed - offset)) }, (_, index) =>
        sourcePrice(offset + index),
      );
      return Response.json(
        Schema.encodeSync(PriceGroupSourcePricesResponseSchema)(
          Schema.decodeUnknownSync(PriceGroupSourcePricesResponseSchema)({
            count: listed,
            limit,
            offset,
            prices: page,
          }),
        ),
      );
    }
    const asked = Schema.decodeUnknownSync(PriceScheduleRequestSchema)(body).priceRef;
    const index = Number(asked.resourceId.slice(-12));
    if (index >= listed) {
      return Response.json({ outcome: 'PRICE_SCHEDULE_ABSENT', priceRef: asked });
    }
    const current = {
      definition: priceDefinition(index),
      effectivePeriod: { effectiveFrom: at, effectiveTo: null },
      lineage: { correctedRevisionId: null, kind: 'INITIAL', previousRevisionId: null },
    };
    return Response.json(
      Schema.encodeSync(PriceScheduleResponseSchema)(
        Schema.decodeUnknownSync(PriceScheduleResponseSchema)({
          outcome: 'PRICE_SCHEDULE_CURRENT',
          schedule: {
            current,
            future: [],
            observedAt: '2026-06-01T00:00:00.000Z',
            priceRef: asked,
            revisions: [current],
            scheduleRevision: 1,
          },
        }),
      ),
    );
  };
const reviseFacts = (prices: readonly number[], listed: number) => {
  const owner = owners(pricingOf(listed));
  return readSymmyPriceBatchFacts(
    {
      admission: owner.admission,
      batch: Schema.decodeUnknownSync(SymmyPriceBatchSchema)({
        priceGroupRef: listRef(0),
        prices: prices.map((index) => ({
          amount: '11',
          currencyCode: 'CZK',
          expectedRevision: { revision: 1, revisionId: id(index, '9') },
          operation: 'REVISE',
          priceRef: priceRef(index),
        })),
      }),
      priceReadScope: Effect.succeed(route),
      routeScope: route,
    },
    requestIdentifier,
  ).pipe(
    owner.provide,
    Effect.map((facts) => ({ facts, owner })),
  );
};
const reviseFact = (index: number) => ({
  currentSourceAssertionId: id(index, 'a'),
  effectivePeriod: { effectiveFrom: at, effectiveTo: null },
  priceRef: priceRef(index),
  scheduleRevision: 1,
  sourceRecordRef: `record-${index}`,
  unitBasis: { quantity: '1', unitRef },
});

describe('what the owner holds about the REVISE prices of a unit', () => {
  it.effect('pages a list only as far as its 128 prices reach, at most four reads at once', () =>
    Effect.gen(function* revises() {
      const { facts, owner } = yield* reviseFacts(unit, 3000);
      expect(facts).toEqual(unit.map(reviseFact));
      expect(owner.cost('price-group-source-associations')).toBe(1);
      // Two of the thirty pages hold them; the pages read beside the second one are the only waste.
      expect(owner.cost('price-group-source-prices')).toBeLessThanOrEqual(6);
      // Pricing answers one schedule per request.
      expect(owner.cost('price-schedule')).toBe(UNIT);
      expect(owner.widest()).toBeLessThanOrEqual(4);
    }),
  );

  it.effect('answers a small request as before and reads no source price for prices without a schedule', () =>
    Effect.gen(function* small() {
      const known = yield* reviseFacts([2, 7, 1], 5);
      expect(known.facts).toEqual([reviseFact(2), reviseFact(1)]);
      expect(known.owner.cost('price-group-source-prices')).toBe(1);
      const unknown = yield* reviseFacts([7], 5);
      expect(unknown.facts).toEqual([]);
      expect(unknown.owner.cost('price-group-source-prices')).toBe(0);
    }),
  );
});

const listOf = (entries: readonly string[], offset: number) => ({
  count: entries.length,
  entries: entries.slice(offset, offset + 2).map((key) => [key, key] as const),
  size: entries.slice(offset, offset + 2).length,
});

describe('entries of a paged owner list', () => {
  it.effect('finds an entry a growing list moved to a page already read', () =>
    Effect.gen(function* growing() {
      const before = ['a', 'b', 'c', 'd', 'e', 'f'];
      const after = ['0', ...before];
      const reads: number[] = [];
      // The third page is answered before the list grows and the second one after it: `d` is on neither.
      const found = yield* findInOwnerPages(
        listOf(before, 0),
        (offset) =>
          Effect.sync(() => {
            reads.push(offset);
            return listOf(offset === 4 && reads.length <= 2 ? before : after, offset);
          }),
        new Set(['d']),
      );
      expect([...found.keys()]).toEqual(['d']);
      expect(reads).toEqual([2, 4, 0, 2, 4]);
    }),
  );

  it.effect('reads a list that did not move once for an entry it does not hold', () =>
    Effect.gen(function* absent() {
      const entries = ['a', 'b', 'c', 'd', 'e'];
      let reads = 0;
      const found = yield* findInOwnerPages(
        listOf(entries, 0),
        (offset) =>
          Effect.sync(() => {
            reads += 1;
            return listOf(entries, offset);
          }),
        new Set(['e', 'missing']),
      );
      expect([...found.keys()]).toEqual(['e']);
      expect(reads).toBe(2);
    }),
  );
});

const resolvedRow = (itemKey: string) => ({
  _tag: 'RESOLVED',
  policyRef: inventorySource.policyRef,
  positionRef: inventoryRef('stock-position', id(Number(itemKey), 'd')),
  stockItemRef: inventoryRef('stock-item', id(Number(itemKey), 'e')),
  stockLocationRef: inventorySource.locations[0]?.stockLocationRef,
  unitRef,
});

const groupRow = (index: number) => ({
  businessCode: 'WHOLESALE_BUYERS',
  code: `group-${index}`,
  description: 'Wholesale buyers',
  meaningKey: 'symmy.wholesale-buyers',
  membershipCriteria: 'The source assigns each buyer',
  name: 'Wholesale buyers',
  purpose: 'Classification',
});
const groupRef = (index: number) => ({
  moduleId: 'commerce.customer-context' as const,
  resourceId: id(index, 'f'),
  resourceType: 'commerce.customer-context.customer-group' as const,
  tenantId,
});
const forbidden = () =>
  Response.json(
    {
      _tag: 'CustomerGroupDefinitionSourceForbiddenProblem',
      detail: 'Refused',
      status: 403,
      title: 'Refused',
      type: 'https://ontos.dev/problems/test-owner-read',
    },
    { headers: { 'content-type': 'application/problem+json' }, status: 403 },
  );
type SetAnswer = (recordId: string) => typeof CustomerGroupDefinitionFurtherResultSchema.Encoded;
/** Commerce binds every code but each fourth one, which is ABSENT. */
const boundGroup: SetAnswer = (recordId) => {
  const index = Number(recordId.split('-').at(-1));
  const revision = { activeFrom: at, archivedAt: null, reason: 'Created', recordedAt: at };
  return index % 4 === 3
    ? { _tag: 'ABSENT' }
    : {
        _tag: 'CURRENT',
        group: {
          businessCode: 'WHOLESALE_BUYERS',
          currentDefinition: {
            changeKind: 'CREATED',
            description: 'Wholesale buyers',
            membershipCriteria: 'The source assigns each buyer',
            name: 'Wholesale buyers',
            purpose: 'Classification',
            reason: 'Created',
            recordedAt: at,
            revision: 1,
          },
          currentState: 'ACTIVE',
          definitionHistory: [],
          groupRef: groupRef(index),
          lifecycleHistory: [revision],
          meaningKey: 'symmy.wholesale-buyers',
          revision: 1,
        },
        source: {
          definitionEvidence: { kind: 'SOURCE_RECORD', reference: recordId, revision: '1' },
          effectId: `effect-${index}`,
          issuer: 'erp',
          mappingRevision: 'v1',
          namespace: 'erp',
          order: index,
          recordId,
          revision: '1',
          route: { id: routeId, revision: 'r1' },
          sourceCode: recordId,
        },
      };
};
const groupFactsOf = (indexes: readonly number[], answer: SetAnswer, answersFurther = true) => {
  const owner = owners((_path, body) => {
    const request = Schema.decodeUnknownSync(CustomerGroupDefinitionSourceRequestSchema.members[0])(body);
    const furtherResults = answersFurther ? request.furtherRecordIds?.map(answer) : undefined;
    return Response.json({ ...answer(request.recordId), furtherResults });
  });
  return {
    facts: readSymmyCustomerGroupDefinitionFacts(
      {
        admission: owner.admission,
        groups: Schema.decodeUnknownSync(SymmyCustomerGroupRowsSchema)(indexes.map(groupRow)),
        routeScope: route,
      },
      requestIdentifier,
    ).pipe(owner.provide),
    owner,
  };
};

describe('owner reads that answer a whole unit per request', () => {
  it.effect('resolves 128 stock rows with one read: before the set read it was one per row', () =>
    Effect.gen(function* stock() {
      const owner = owners((_path, body) => {
        const { furtherRows = [], itemKey } = Schema.decodeUnknownSync(SourceStockPositionResolutionRequestSchema)(
          body,
        );
        return Response.json(
          Schema.encodeSync(SourceStockPositionResolutionResponseSchema)(
            Schema.decodeUnknownSync(SourceStockPositionResolutionResponseSchema)({
              ...resolvedRow(itemKey),
              furtherResolutions: furtherRows.map((row) => resolvedRow(row.itemKey)),
            }),
          ),
        );
      });
      const { facts, refused } = yield* readSymmyStockBatchFacts(
        {
          admission: owner.admission,
          routeScope: route,
          rows: yield* Schema.decodeUnknownEffect(SymmyStockRowsSchema)(
            unit.map((index) => ({
              businessObservedAt: at,
              itemKey: String(index),
              locationKey: 'warehouse-1',
              quantity: { amount: '1', unitRef },
              revision: '1',
              sourceReference: 'erp',
            })),
          ),
        },
        requestIdentifier,
      ).pipe(owner.provide);
      expect(facts.map(({ request }) => request.itemKey)).toEqual(unit.map(String));
      expect(refused.size).toBe(0);
      expect(owner.cost('source-stock-position-resolution')).toBe(1);
    }),
  );

  it.effect('refuses an answer for fewer rows than it asked about, as an older Inventory release gives', () =>
    Effect.gen(function* olderInventory() {
      const owner = owners(() =>
        Response.json(
          Schema.encodeSync(SourceStockPositionResolutionResponseSchema)(
            Schema.decodeUnknownSync(SourceStockPositionResolutionResponseSchema)({
              _tag: 'RESOLVED',
              policyRef: inventorySource.policyRef,
              positionRef: inventoryRef('stock-position', id(1, 'd')),
              stockItemRef: inventoryRef('stock-item', id(1, 'e')),
              stockLocationRef: inventorySource.locations[0]?.stockLocationRef,
              unitRef,
            }),
          ),
        ),
      );
      const problem = yield* readSymmyStockBatchFacts(
        {
          admission: owner.admission,
          routeScope: route,
          rows: yield* Schema.decodeUnknownEffect(SymmyStockRowsSchema)(
            ['1', '2'].map((itemKey) => ({
              businessObservedAt: at,
              itemKey,
              locationKey: 'warehouse-1',
              quantity: { amount: '1', unitRef },
              revision: '1',
              sourceReference: 'erp',
            })),
          ),
        },
        requestIdentifier,
      ).pipe(owner.provide, Effect.flip);
      expect(problem).toMatchObject({ reason: 'OWNER_RESOLUTION_MISMATCH', status: 503 });
    }),
  );

  it.effect('reads 128 customer group codes with one read: before the set read it was one per code', () =>
    Effect.gen(function* groups() {
      const { facts, owner } = groupFactsOf(unit, boundGroup);
      expect((yield* facts).facts).toEqual(
        unit
          .filter((index) => index % 4 !== 3)
          .map((index) => ({
            businessCode: 'WHOLESALE_BUYERS',
            code: `group-${index}`,
            groupRef: groupRef(index),
            meaningKey: 'symmy.wholesale-buyers',
            revision: 1,
            sourceOrder: index,
          })),
      );
      expect(owner.cost('customer-group-definition-source')).toBe(1);
      expect(owner.requests).toHaveLength(1);
    }),
  );

  it.effect('refuses a group code another route owns alone, and an answer for fewer codes than it asked about', () =>
    Effect.gen(function* refusedGroups() {
      const denied = groupFactsOf([0, 1], (code) => (code === 'group-1' ? { _tag: 'DENIED' } : boundGroup(code)));
      const { facts, refused } = yield* denied.facts;
      expect(facts.map(({ code }) => code)).toEqual(['group-0']);
      expect([...refused]).toEqual([[1, { reason: 'GROUP_OF_ANOTHER_ROUTE', status: 'denied' }]]);
      expect(denied.owner.requests).toHaveLength(1);
      const older = groupFactsOf([0, 1], boundGroup, false);
      expect(yield* older.facts.pipe(Effect.flip)).toMatchObject({ status: 503 });
      // The answer of one code never passes for another's.
      const crossed = groupFactsOf([0, 1], () => boundGroup('group-0'));
      expect(yield* crossed.facts.pipe(Effect.flip)).toMatchObject({ status: 503 });
    }),
  );

  it.effect('tells a first code of another route from a route that may not read, in at most two more reads', () =>
    Effect.gen(function* forbiddenGroups() {
      const groups = yield* Schema.decodeUnknownEffect(SymmyCustomerGroupRowsSchema)(unit.map(groupRow));
      const factsFrom = (owner: ReturnType<typeof owners>) =>
        readSymmyCustomerGroupDefinitionFacts(
          { admission: owner.admission, groups, routeScope: route },
          requestIdentifier,
        ).pipe(owner.provide);
      const first = owners((_path, body) => {
        const { furtherRecordIds = [], recordId } = Schema.decodeUnknownSync(
          CustomerGroupDefinitionSourceRequestSchema.members[0],
        )(body);
        return recordId === 'group-0'
          ? forbidden()
          : Response.json({
              _tag: 'ABSENT',
              furtherResults: furtherRecordIds.map((code) => ({ _tag: code === 'group-0' ? 'DENIED' : 'ABSENT' })),
            });
      });
      const { facts, refused } = yield* factsFrom(first);
      expect(facts).toEqual([]);
      expect([...refused.keys()]).toEqual([0]);
      expect(first.requests).toHaveLength(3);
      const closed = owners(forbidden);
      expect(yield* factsFrom(closed).pipe(Effect.flip)).toMatchObject({ status: 403 });
      expect(closed.requests).toHaveLength(2);
    }),
  );

  it.effect('reads the profiles of 128 customers with one read: before the set read it was one per customer', () =>
    Effect.gen(function* customers() {
      const asked: string[] = [];
      const owner = owners((path, body) => {
        if (path === 'symmy-route-context') {
          return Response.json(Schema.encodeSync(SymmyRouteContextResponseSchema)(route));
        }
        const request = Schema.decodeUnknownSync(CustomerProfileSourceRequestSchema.members[0])(body);
        const further = request.furtherRecordIds ?? [];
        asked.push(request.recordId, ...further);
        return Response.json({ _tag: 'ABSENT', furtherResults: further.map(() => ({ _tag: 'ABSENT' })) });
      });
      const facts = yield* readSymmyMembershipCustomerFacts(
        {
          admission: owner.admission,
          membershipRoute: route,
          rows: yield* Schema.decodeUnknownEffect(SymmyGroupCustomerRowsSchema)(
            unit.map((index) => ({ customerId: `customer-${index}` })),
          ),
        },
        requestIdentifier,
      ).pipe(owner.provide);
      expect(facts.profiles).toEqual([]);
      expect(asked).toEqual(unit.map((index) => `customer-${index}`));
      expect(owner.cost('symmy-route-context')).toBe(1);
      expect(owner.cost('customer-profile-source')).toBe(1);
      expect(owner.requests).toHaveLength(2);
    }),
  );
});
