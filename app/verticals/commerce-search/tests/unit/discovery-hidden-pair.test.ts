import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import {
  CoreSearchProjectionStore,
  CoreSearchProjectionUnavailable,
  makeInMemoryCoreSearchProjectionStore,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import {
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
} from '@app/core-runtime/search/structured/contracts';
import { makeInMemoryCoreSearchStructuredSearch } from '@app/core-runtime/search/structured/in-memory';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { discoveryDefaultsV1 } from '../../src/configuration/policy/defaults.ts';
import { discoveryStructuredProfile } from '../../src/configuration/policy/profile.ts';
import { facetMappingBinding } from '../../src/facets/evidence.ts';
import { facetKeyOf, facetTermOf } from '../../src/facets/model.ts';
import { discoveryLexicalScope, facetOptionsOf, laneStructured } from '../../src/projection/lane-build/descriptor.ts';
import {
  discoveryProjectionUnit,
  discoveryProjectionWorker,
  discoveryReadRegistration,
} from '../../src/projection/run/registration.ts';
import { ConfigurationScopeSchema, lexicalTierOrder } from '../../src/configuration/policy/schema.ts';
import { planLexical } from '../../src/query/lexical-plan.ts';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const tenantId = id(1);
const legalEntityId = id(2);
const principalId = id(3);
const laneId = id(4);
const storefrontAppId = 'shop-test';
const languageTag = 'en';
const scope = trustVerifiedGatewayPrincipalContext(
  {
    authBindingId: id(7),
    authContextRef: 'unit:shop',
    authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
    authMethod: 'api_key',
    correlationId: id(8),
    legalEntityId,
    principalId,
    tenantId,
    trustedStorefrontId: storefrontAppId,
  },
  'a'.repeat(64),
  undefined,
  { appId: 'commerce-storefront-api', buildMarker: 'retail-test', principalId },
);
const category = {
  categoryRef: {
    moduleId: 'commerce.catalog',
    resourceId: id(10),
    resourceType: 'commerce.catalog.product-category',
    tenantId,
  },
  kind: 'category',
} as const;
const product = (n: number): ProductRef => ({
  moduleId: 'commerce.catalog',
  resourceId: id(n),
  resourceType: 'commerce.catalog.product',
  tenantId,
});
const products = [product(11), product(12), product(13)];
const indexedResourceIds = products.map(({ resourceId }) => resourceId);

const observe = Effect.fnUntraced(function* observe(hiddenTitle: string, options: typeof discoveryDefaultsV1.options) {
  const profile = yield* discoveryStructuredProfile({
    analyzer: { kind: 'none' },
    group: 'PRODUCTS',
    language: languageTag,
    metrics: [],
    options,
  });
  const unit = yield* discoveryProjectionUnit({ laneId, tenantId });
  const lexical = yield* discoveryLexicalScope({ language: languageTag, storefrontAppId, tenantId });
  const binding = facetMappingBinding(yield* facetOptionsOf(options));
  const registration = discoveryReadRegistration({
    ...laneStructured({ laneId, tenantId }, profile, lexical),
    facetDictionaryBinding: binding,
  });
  const registrations = [{ ...registration, validateCoverage: () => Effect.void }];
  const memory = yield* makeInMemoryCoreSearchStructuredSearch(registrations).pipe(
    Effect.provideService(CoreSearchProjectionStore, makeInMemoryCoreSearchProjectionStore(registrations)),
  );
  const worker = attestOutboxWorkerHandlerContext({
    ...discoveryProjectionWorker,
    attemptNumber: 1,
    claimId: laneId,
    compositionRevision: 'a'.repeat(64),
    consumerModuleKey: unit.projection.writerModuleKey,
    deliveryId: laneId,
    domainEventId: laneId,
    legalEntityScope: 'required',
    messageId: laneId,
    tenantId,
    tenantSequenceNo: 1n,
  });
  const facet = facetKeyOf({ kind: category.kind });
  const term = facetTermOf(category);
  const documents = products.map((ref, index) => {
    const title = ['Table lamp', 'Table'][index] ?? hiddenTitle;
    return {
      archived: false,
      facets: [],
      metadata: [],
      projectionVersion: '1',
      ref,
      searchableText: [],
      sourceRevision: '1',
      structured: {
        codes: [],
        facetDictionary: { binding, entries: [{ facet, payload: coreSearchStableJson(category), term }] },
        facets: [{ facet, values: [{ kind: 'term', value: term }] }],
        fields: [{ role: 't', text: title }],
        members: [],
        metrics: [],
      },
      title,
    };
  });
  const target = { ...unit, generationKey: id(14) };
  const initial = { ...target, expectedActiveRevision: '0', expectedInvalidationRevision: '0' };
  const { readGeneration, rebuildGeneration } = memory.projectionStore;
  yield* rebuildGeneration({ ...initial, kind: 'begin', rebuildVersion: '1' }, worker);
  const { digest, documentCount } = yield* rebuildGeneration({ ...target, documents, kind: 'stage', page: 0 }, worker);
  yield* rebuildGeneration(
    {
      ...initial,
      coverage: { current: true },
      expectedDigest: digest,
      expectedDocumentCount: documentCount,
      kind: 'activate',
    },
    worker,
  );
  const generation = yield* readGeneration(unit, scope);
  const { activeGenerationKey, activeRevision, invalidationRevision } = generation;
  const constraint = {
    activeGenerationKey,
    activeRevision,
    invalidationRevision,
    publishedResourceIds: indexedResourceIds,
    resourceIds: indexedResourceIds.slice(0, 2),
  };
  const plan = yield* planLexical(
    'table',
    {
      lexicon: [],
      options,
      protectedIdentityTerms: [],
      scope: yield* Schema.decodeUnknownEffect(ConfigurationScopeSchema)({ languageTag, storefrontAppId, tenantId }),
    },
    { capability: { kind: 'not_installed' } },
  );
  if (plan.kind !== 'lexical') {
    return yield* Effect.die('Expected a lexical query');
  }
  const request = {
    binding: 'hidden-pair',
    counts: [{ facet, kind: 'terms', limit: 1 }],
    filters: [],
    include: { matchedMembers: 0, total: true },
    lexical: { query: plan.query, request: plan.request },
    order: {
      adjustments: [],
      classWeights: options.classWeights,
      kind: 'relevance',
      priorities: lexicalTierOrder(options.tierOrder),
    },
    pageSize: 1,
    profileFingerprint: coreSearchStructuredProfileFingerprint(profile),
    unit,
  } as const;
  const { queryPage } = memory.structuredStore;
  const control = yield* queryPage(request, scope);
  const first = yield* queryPage(request, scope, constraint);
  if (first.next === undefined) {
    return yield* Effect.die('Expected a second visible match');
  }
  const second = yield* queryPage({ ...request, after: first.next }, scope, constraint);
  const stale = yield* Effect.flip(queryPage(request, scope, { ...constraint, activeRevision: '0' }));
  expect(Schema.is(CoreSearchProjectionUnavailable)(stale)).toBe(true);
  return { control, visible: { first, second, stale } };
});

const defaults = discoveryDefaultsV1.options;
const individual: typeof defaults = {
  ...defaults,
  classWeights: { A: 100, B: 200, C: 400, D: 1000 },
  fields: defaults.fields.map((field) =>
    field.key.kind === 'PRODUCT_DESCRIPTION' ? { ...field, enabled: false } : field,
  ),
  tierOrder: ['exact_title', 'typo', 'synonym', 'morphology', 'direct', 'historical_code', 'semantic_only'],
};
for (const [name, options] of Object.entries({ defaults, individual })) {
  it.effect(
    `H2-03 UNIT_REFERENCE (${name}): hidden matches cannot change relevance, counts, page boundaries or stale-read errors`,
    () =>
      Effect.gen(function* hiddenPair() {
        const before = yield* observe('Chair', options);
        const after = yield* observe('Table', options);
        expect(before.control.total).toBe(2);
        expect(after.control.total).toBe(3);
        expect(after.visible).toStrictEqual(before.visible);
        const { first, second } = before.visible;
        for (const page of [first, second]) {
          expect(page.total).toBe(2);
          expect(page.hits).toHaveLength(1);
          expect(page.counts).toMatchObject([{ values: [{ count: 2 }] }]);
        }
        expect([...first.hits, ...second.hits].map(({ document }) => document.ref)).toEqual([products[1], products[0]]);
        expect(second.next).toBeUndefined();
      }),
  );
}
