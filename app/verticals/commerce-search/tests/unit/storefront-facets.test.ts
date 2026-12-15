import {
  GuestCoverageBuildIdSchema,
  GuestCoverageBuildResponseSchema,
} from '@app/assortment-contracts/guest-discovery-coverage';
import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { formatDiscoveryClassificationBasis } from '@app/catalog-selection-contracts/discovery-classifications-contract';
import {
  GuestStorefrontDiscoveryContextSchema,
  guestDiscoveryEvidenceType,
  guestDiscoveryOwner,
} from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import { storefrontProductSearchOperation } from '@app/commerce-search-contracts/storefront-product-search';
import type { StorefrontProductSearchRequest } from '@app/commerce-search-contracts/storefront-product-search';
import {
  CoreSearchProjectionStore,
  ReadHandlerUnavailable,
  makeInMemoryCoreSearchProjectionStore,
  resolveCoreSearchStructuredProfile,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { coreSearchStableJson } from '@app/core-runtime/search/structured/contracts';
import { makeInMemoryCoreSearchStructuredSearch } from '@app/core-runtime/search/structured/in-memory';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { DateTime, Effect, Option, Redacted, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';
import type { DiscoveryQueryServices } from '../../api/query-live.ts';
import type { SearchOptionsPatch } from '../../shared/configuration/policy.ts';
import { runStorefrontProductSearch } from '../../src/api/storefront-product-search.read.ts';
import { CommerceSearchCapabilities, CommerceSearchCapabilitiesLive } from '../../src/capabilities/registry.ts';
import { BUSINESS_DEFAULTS_VERSION } from '../../src/configuration/policy/defaults.ts';
import { facetMappingBinding } from '../../src/facets/evidence.ts';
import { buildDiscoveryDocument } from '../../src/projection/document/build.ts';
import { decodeLaneWork, resolveLaneDescriptor } from '../../src/projection/lane-build/descriptor.ts';
import {
  discoveryGenerationReadRegistration,
  discoveryProjectionUnit,
  discoveryProjectionWorker,
} from '../../src/projection/run/registration.ts';
import { EffectiveConfigurationCacheLive } from '../../src/query/configuration.ts';
import { cursorKeyringLayer } from '../../src/query/cursor-keyring.ts';
import { DiscoveryReadStores } from '../../src/query/lane-store.ts';
import { discoveryQueryCalls } from '../../src/requirements/query-calls.ts';

const id = (digit: string) =>
  `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;
const tenantId = id('a');
const legalEntityId = id('b');
const principalId = id('c');
const laneId = id('d');
const storefrontApplicationId = id('0');
const storefrontAppId = 'shop-test';
const languageTag = 'en';
const basisKey = `v1:${'a'.repeat(64)}`;
const strict = { onExcessProperty: 'error' } as const;
const scope = trustVerifiedGatewayPrincipalContext(
  {
    authBindingId: id('e'),
    authContextRef: 'unit:shop',
    authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
    authMethod: 'api_key',
    correlationId: id('f'),
    legalEntityId,
    principalId,
    tenantId,
    trustedStorefrontId: storefrontAppId,
  },
  'a'.repeat(64),
  undefined,
  { appId: 'commerce-storefront-api', buildMarker: 'storefront-read-test', principalId },
);
const tuple = {
  channel: 'B2C',
  languageTag,
  marketId: 'online',
  sellingLegalEntityId: legalEntityId,
  storefrontAppId,
  tenantId,
} as const;
const catalogRef = <Kind extends string>(kind: Kind, digit: string) => ({
  moduleId: 'commerce.catalog' as const,
  resourceId: id(digit),
  resourceType: `commerce.catalog.${kind}` as const,
  tenantId,
});
const categories = [catalogRef('product-category', '2'), catalogRef('product-category', '3')] as const;
const displayAndMatch = ['DISPLAY', 'MATCH'];
const colorAxis = catalogRef('attribute-definition', '6');
const lengthAxis = catalogRef('attribute-definition', '7');
const lengthUnit = catalogRef('unit', '8');
const red = { kind: 'text', text: 'red' } as const;
const blue = { kind: 'text', text: 'blue' } as const;
const variants = (productRef: ReturnType<typeof catalogRef<'product'>>, index: number) =>
  (index === 0 ? ['10', '20'] : ['30']).map((amount, ordinal) => ({
    axes: [
      {
        definitionRef: colorAxis,
        definitionRevision: 1,
        values: [
          {
            uses: ['FACET'],
            value: { kind: 'TEXT', language: { kind: 'NONLINGUISTIC' }, text: ordinal === 0 ? red.text : blue.text },
          },
        ],
      },
      {
        definitionRef: lengthAxis,
        definitionRevision: 1,
        values: [
          {
            uses: ['FACET'],
            value: { amount, dimension: 'length', kind: 'MEASUREMENT', unit: { revision: 3, unitRef: lengthUnit } },
          },
        ],
      },
    ],
    codes: [],
    effectiveValues: [
      {
        definitionRef: colorAxis,
        definitionRevision: 1,
        scope: 'B2C_GUEST_DISCOVERY',
        sourceLevel: 'VARIANT',
        sourceRevision: 1,
        uses: ['FACET'],
        value: { kind: 'TEXT', language: { kind: 'NONLINGUISTIC' }, text: red.text },
      },
    ],
    identityUses: ['DISPLAY'],
    lifecycle: 'ACTIVE',
    packages: [],
    productRef,
    revision: 1,
    variantRef: catalogRef('variant', String(1 + index * 2 + ordinal)),
  }));
const present = { digest: 'c'.repeat(64), state: 'PRESENT' };
const empty = { ...present, state: 'ESTABLISHED_EMPTY' };

const catalogRow = (categoryRef: (typeof categories)[number], index: number, withAxes: boolean) => {
  const productRef = catalogRef('product', String(index + 4));
  return {
    _tag: 'CANDIDATE',
    brand: {
      brandRef: catalogRef('brand', '9'),
      kind: 'ASSIGNED',
      label: { locale: languageTag, revision: 1, text: 'table', uses: displayAndMatch },
      revision: 1,
      uses: displayAndMatch,
    },
    categories: {
      ancestors: [],
      direct: [
        {
          categoryRef,
          label: { locale: languageTag, revision: 1, text: `Category ${index}`, uses: ['FACET'] },
          uses: ['FACET'],
        },
      ],
      revision: { assignments: 1, hierarchy: 1 },
    },
    docDigest: 'b'.repeat(64),
    lifecycle: 'ACTIVE',
    locale: languageTag,
    productRef,
    productValues: [],
    title: { locale: languageTag, revision: 1, text: `Table ${index}`, uses: displayAndMatch },
    validUntil: { kind: 'UNBOUNDED' },
    variants: withAxes ? variants(productRef, index) : [],
    vector: {
      attributes: withAxes ? present : empty,
      brand: present,
      classification: { assignments: 1, hierarchy: 1 },
      codes: empty,
      localized: { revision: 1, state: 'PRESENT' },
      measurementUnits: withAxes ? present : empty,
      members: withAxes ? present : empty,
      packages: empty,
      product: 1,
      publicFields: present,
    },
  };
};

const emptySection = { layers: [], schemaVersion: 1 } as const;
const buildIndex = Effect.fnUntraced(function* buildIndex(
  legacy: boolean,
  withAxes: boolean,
  patch?: SearchOptionsPatch,
) {
  const options =
    patch === undefined ? emptySection : ({ layers: [{ kind: 'TENANT', options: patch }], schemaVersion: 1 } as const);
  const work = yield* decodeLaneWork({
    activeGeneration: Number(patch !== undefined),
    configuration:
      patch === undefined
        ? null
        : { businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION, options, revisionId: 'options' },
    slices: [
      {
        lanes: [],
        languageTag,
        marketId: tuple.marketId,
        servingLaneId: laneId,
        sliceId: id('6'),
        state: 'ACTIVE',
        storefrontAppId,
      },
    ],
  });
  const [slice] = work.slices;
  if (slice === undefined) {
    return yield* Effect.die('Missing discovery slice');
  }
  const descriptor = yield* resolveLaneDescriptor(yield* CommerceSearchCapabilities, { slice, tenantId, work });
  const unit = yield* discoveryProjectionUnit({ laneId, tenantId });
  const laneProfile = descriptor.structuredFor(laneId);
  const { facetDictionaryBinding: _binding, ...legacyProfile } = laneProfile;
  const registration = {
    ...discoveryGenerationReadRegistration,
    structured: legacy ? legacyProfile : laneProfile,
    validateCoverage: () => Effect.void,
  };
  const binding = yield* Effect.fromResult(resolveCoreSearchStructuredProfile(registration, unit));
  if (binding === undefined) {
    return yield* Effect.die('Missing structured binding');
  }
  const memory = yield* makeInMemoryCoreSearchStructuredSearch([registration]).pipe(
    Effect.provideService(CoreSearchProjectionStore, makeInMemoryCoreSearchProjectionStore([registration])),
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
  const fence = { expectedActiveRevision: '0', expectedInvalidationRevision: '0' };
  const generation = { ...unit, generationKey: id('1') };
  yield* memory.projectionStore.rebuildGeneration(
    { ...generation, ...fence, kind: 'begin', rebuildVersion: '1' },
    worker,
  );
  const buildId = yield* Schema.decodeUnknownEffect(GuestCoverageBuildIdSchema)(laneId);
  const documents = yield* Effect.forEach(
    categories,
    (categoryRef, index) =>
      Effect.gen(function* buildPipelineDocument() {
        const row = catalogRow(categoryRef, index, withAxes);
        const document = yield* buildDiscoveryDocument({
          ...descriptor.document,
          binding,
          coverage: {
            buildId,
            pageOrdinal: 0,
            receipt: yield* Schema.decodeUnknownEffect(GuestCoverageBuildResponseSchema)({
              buildId,
              includedProductRefs: [row.productRef],
              outcome: 'STAGED',
              pageOrdinal: 0,
              step: 'PAGE',
            }),
            step: 'PAGE',
          },
          languageTag,
          projectionVersion: '1',
          row,
        });
        if (document?.structured === undefined) {
          return yield* Effect.die('Fixture must build a structured Product');
        }
        if (legacy && index === 0) {
          const { facetDictionary: _dictionary, ...structured } = document.structured;
          return { ...document, structured };
        }
        return document;
      }),
    { concurrency: 1 },
  );
  const staged = yield* memory.projectionStore.rebuildGeneration(
    { ...generation, documents, kind: 'stage', page: 0 },
    worker,
  );
  yield* memory.projectionStore.rebuildGeneration(
    {
      ...generation,
      ...fence,
      coverage: { current: true },
      expectedDigest: staged.digest,
      expectedDocumentCount: staged.documentCount,
      kind: 'activate',
    },
    worker,
  );
  const publication = yield* memory.projectionStore.readGeneration(unit, scope);
  return { descriptor, memory, options, publication, unit, worker };
});

const calls = discoveryQueryCalls('commerce.search.api.storefront-product-search');
const keyring = cursorKeyringLayer({
  activeKeyId: 'facets',
  credentials: [{ credential: Redacted.make('synthetic-storefront-facets-test-credential'), id: 'facets' }],
});
const storefrontPipeline = Effect.fnUntraced(function* storefrontPipeline({
  catchingUp = false,
  legacy = false,
  patch,
  withAxes = false,
}: {
  readonly catchingUp?: boolean;
  readonly legacy?: boolean;
  readonly patch?: SearchOptionsPatch;
  readonly withAxes?: boolean;
} = {}) {
  yield* TestClock.setTime(1_800_000_000_000);
  const now = yield* DateTime.now;
  const until = DateTime.add(now, { minutes: 1 });
  const index = yield* buildIndex(legacy, withAxes, patch).pipe(Effect.provide(CommerceSearchCapabilitiesLive));
  const { descriptor, memory, options, publication } = index;
  const guest = yield* Schema.decodeUnknownEffect(
    GuestStorefrontDiscoveryContextSchema,
    strict,
  )({
    ...tuple,
    evaluatedAt: DateTime.formatIso(now),
    guestEvidence: {
      evidenceRef: {
        moduleId: guestDiscoveryOwner,
        resourceId: basisKey,
        resourceType: guestDiscoveryEvidenceType,
        tenantId,
      },
      ownerModuleId: guestDiscoveryOwner,
    },
    materialBasis: {
      basisKey,
      interval: { validUntil: DateTime.formatIso(until) },
      revisions: {
        marketAssociationId: laneId,
        marketAssociationRevision: 1,
        marketDefinitionRevisionId: laneId,
        registryOwnerRevision: '1',
      },
      storefrontApplicationId,
      tuple,
    },
    nextApplicabilityBoundary: DateTime.formatIso(until),
    subject: { kind: 'GUEST', subjectRef: basisKey },
  });
  const catalogBasis = yield* Schema.decodeUnknownEffect(
    CatalogSearchBasisSchema,
    strict,
  )({
    incarnation: laneId,
    inventoryEpoch: '1',
    locale: languageTag,
    schemaVersion: '1',
    sourceEpoch: '2',
    tenantId,
  });
  const standIn = makeExecutionStandIn<DiscoveryQueryServices, typeof calls>(calls, {
    answers: {
      coverage: () =>
        Effect.succeed({
          _tag: 'Ok',
          value: catchingUp
            ? { rejectedProductRefs: [], status: 'CATCHING_UP', validFrom: now, validUntil: until }
            : { status: 'CURRENT', validFrom: now, validUntil: until },
        }),
      guest: () => Effect.succeed({ _tag: 'Ok', value: { context: guest, outcome: 'ADMITTED' } }),
    },
    operationAt: now,
    services: () => ({
      configuration: {
        loadActive: () =>
          Effect.succeed(
            patch === undefined
              ? Option.none()
              : Option.some({ generation: descriptor.configurationGeneration, revisionId: 'options' }),
          ),
        loadHead: () => Effect.succeed({ activeGeneration: descriptor.configurationGeneration }),
        loadRetirements: () => Effect.succeed([]),
        loadRevision: () => Effect.succeed({ businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION }),
        loadSections: () => Effect.succeed({ lexicon: emptySection, merchandising: emptySection, options }),
      },
      directory: {
        lookup: () =>
          Effect.succeed(
            Option.some({
              configurationGeneration: descriptor.configurationGeneration,
              lane: {
                analyzerIdentity: descriptor.analyzerIdentity,
                attributeRoleBindings: descriptor.attributeRoleBindings,
                catalogBasis,
                classificationBasis: formatDiscoveryClassificationBasis({ assignments: 1, hierarchy: 1 }),
                coreActiveRevision: BigInt(publication.activeRevision),
                coreInvalidationRevision: BigInt(publication.invalidationRevision),
                coverageDigest: `v1-${'a'.repeat(64)}`,
                coverageSetId: id('5'),
                laneId,
                policyEpoch: '1',
                profileFingerprint: descriptor.profileFingerprint,
                releaseDeadline: null,
                sealRevision: 1n,
                sliceBasisKey: basisKey,
                sliceId: id('6'),
                state: 'SERVING',
                successor: null,
                tenantId,
                validFrom: DateTime.toDateUtc(DateTime.subtract(now, { seconds: 1 })),
                validUntil: DateTime.toDateUtc(until),
              },
              marketId: tuple.marketId,
              sliceState: 'ACTIVE',
            }),
          ),
      },
    }),
  });
  return {
    calls: () => standIn.steps.flatMap((step) => (step.kind === 'call' ? [step.name] : [])),
    index,
    read: (request: StorefrontProductSearchRequest) =>
      runStorefrontProductSearch(request, { call: standIn.call, scope, transaction: standIn.transaction }).pipe(
        Effect.provideService(CoreSearchProjectionStore, memory.projectionStore),
        Effect.provideService(
          DiscoveryReadStores,
          DiscoveryReadStores.of({ forLane: () => Effect.succeed(memory.structuredStore) }),
        ),
        Effect.provide([CommerceSearchCapabilitiesLive, EffectiveConfigurationCacheLive, keyring]),
      ),
  };
});

const tableQuery = { languageTag, query: 'table' };
const isListingResponse = Schema.is(storefrontProductSearchOperation.response);

describe('storefront listing facets and filters', () => {
  it.effect('returns products but marks requested facets unavailable on a legacy lane', () =>
    Effect.gen(function* enabledFacetCounts() {
      const pipeline = yield* storefrontPipeline({ legacy: true });
      const { memory, unit, worker } = pipeline.index;
      expect(
        (yield* memory.projectionStore.readGenerationForWorker(unit, worker)).facetDictionaryBinding,
      ).toBeUndefined();
      const { evidence, result } = yield* pipeline.read({ ...tableQuery, facets: 'include' });
      expect(isListingResponse(result)).toBe(true);
      expect(result).toMatchObject({
        facets: { state: 'unavailable' },
        products: { total: { value: 2 } },
        state: 'results',
      });
      expect(evidence).toEqual({ resultCount: 2 });
      expect(pipeline.calls()).toEqual(['coverage']);
    }),
  );

  it.effect('counts off-page FACET grants and prospective OR additions, never the MATCH-only Brand', () =>
    Effect.gen(function* prospectiveCounts() {
      const pipeline = yield* storefrontPipeline();
      const listing = { ...tableQuery, facets: 'include', pageSize: 1 } as const;
      const { evidence, result } = yield* pipeline.read(listing);
      expect(evidence).toEqual({ resultCount: 1 });
      expect(result).toHaveProperty('products.next', expect.any(String));
      const categoryValues = categories.map((categoryRef) => ({
        count: 1,
        value: { categoryRef, kind: 'category' },
      }));
      expect(result).toMatchObject({
        facets: {
          groups: [{ key: { kind: 'category' }, kind: 'values', values: expect.arrayContaining(categoryValues) }],
          state: 'ready',
        },
        products: { total: { value: 2 } },
      });
      const selected = yield* pipeline.read({ ...listing, filters: { categories: [categories[0]] } });
      expect(selected.result).toMatchObject({
        facets: { groups: [{ values: [{ ...categoryValues[1], count: 2 }, categoryValues[0]] }], state: 'ready' },
        products: { total: { value: 1 } },
      });
    }),
  );

  it.effect('does not answer a guessed MATCH-only Brand filter with a fabricated zero', () =>
    Effect.gen(function* hiddenBrandFilter() {
      const pipeline = yield* storefrontPipeline();
      const filters = { brands: [catalogRef('brand', '9')] };
      const failure = yield* Effect.flip(pipeline.read({ ...tableQuery, filters }));
      expect(failure).toBeInstanceOf(ReadHandlerUnavailable);
    }),
  );

  it.effect('keeps Products but refuses ambiguous facets and filters when an axis is also descriptive', () =>
    Effect.gen(function* ambiguousFacetRoles() {
      const pipeline = yield* storefrontPipeline({
        patch: {
          facetSelections: [
            { enabled: true, key: { definitionRef: colorAxis, kind: 'DESCRIPTIVE_ATTRIBUTE' }, order: 5 },
          ],
        },
        withAxes: true,
      });
      const listing = { ...tableQuery, facets: 'include' } as const;
      const { result } = yield* pipeline.read(listing);
      expect(result).toMatchObject({
        facets: { state: 'unavailable' },
        products: { hits: [expect.anything(), expect.anything()], total: { value: 2 } },
        state: 'results',
      });
      expect(result).not.toHaveProperty('facets.groups');
      // The second Product has only red in both roles. Equal counts still cannot identify the role.
      const selected = yield* pipeline.read({ ...listing, filters: { categories: [categories[1]] } });
      expect(selected.result).toMatchObject({ facets: { state: 'unavailable' }, products: { total: { value: 1 } } });
      const filters = { attributes: [{ definitionRef: colorAxis, values: [red] }] };
      const failure = yield* Effect.flip(pipeline.read({ ...tableQuery, filters }));
      expect(failure).toBeInstanceOf(ReadHandlerUnavailable);
    }),
  );

  it.effect('binds exact units and coherent member paths, counting each Product only once', () =>
    Effect.gen(function* typedFacets() {
      const pipeline = yield* storefrontPipeline({ withAxes: true });
      const color = { definitionRef: colorAxis, values: [red] };
      const length = { definitionRef: lengthAxis, range: { max: '20.00', min: '20', unitRef: lengthUnit } };
      const { result } = yield* pipeline.read({
        ...tableQuery,
        facets: 'include',
        filters: { attributes: [color, length] },
      });
      expect(result).toMatchObject({
        facets: {
          groups: expect.arrayContaining([
            {
              key: { definitionRef: colorAxis, kind: 'attribute' },
              kind: 'values',
              values: [{ count: 1, value: blue }],
            },
            {
              key: { definitionRef: lengthAxis, kind: 'attribute' },
              kind: 'range',
              max: '30',
              min: '10',
              unitRef: lengthUnit,
            },
          ]),
          state: 'ready',
        },
        products: { hits: [], total: { value: 0 } },
      });
      const or = yield* pipeline.read({
        ...tableQuery,
        facets: 'include',
        filters: { attributes: [color, { ...color, values: [blue] }] },
      });
      expect(or.result).toMatchObject({
        facets: {
          groups: expect.arrayContaining([
            {
              key: { definitionRef: colorAxis, kind: 'attribute' },
              kind: 'values',
              values: expect.arrayContaining([
                { count: 2, value: red },
                { count: 2, value: blue },
              ]),
            },
          ]),
        },
        products: { total: { value: 2 } },
      });
      const measured = { amount: '20.0', kind: 'measurement', unitRef: lengthUnit } as const;
      const exact = yield* pipeline.read({
        ...tableQuery,
        filters: { attributes: [{ definitionRef: lengthAxis, values: [measured] }] },
      });
      expect(exact.result).toMatchObject({ products: { total: { value: 1 } } });
      expect(exact.result).not.toHaveProperty('facets');
    }),
  );

  it.effect('withholds counts, total and continuation while catching up even if no on-page Product was rejected', () =>
    Effect.gen(function* pendingCounts() {
      const pipeline = yield* storefrontPipeline({ catchingUp: true });
      const { result } = yield* pipeline.read({ ...tableQuery, facets: 'include', pageSize: 1 });
      expect(result).toMatchObject({ facets: { state: 'unavailable' }, products: { hits: [expect.anything()] } });
      expect(result).not.toHaveProperty('products.total');
      expect(result).not.toHaveProperty('products.next');
      expect(result).not.toHaveProperty('facets.groups');
    }),
  );

  it.effect('reads only live dictionary entries and refuses a publication that moved past the lane', () =>
    Effect.gen(function* withdrawnFacet() {
      const pipeline = yield* storefrontPipeline();
      const { descriptor, memory, unit, worker } = pipeline.index;
      const {
        document: { facetOptions },
        profileFingerprint,
      } = descriptor;
      const request = { binding: facetMappingBinding(facetOptions), profileFingerprint, unit };
      expect((yield* memory.projectionStore.readGenerationForWorker(unit, worker)).facetDictionaryBinding).toBe(
        request.binding,
      );
      const read = memory.structuredStore.readFacetDictionary(request, scope);
      expect((yield* read).entries).toHaveLength(2);
      const mismatch = yield* memory.structuredStore.readFacetDictionary(
        { ...request, binding: facetMappingBinding({ ...facetOptions, brand: false }) },
        scope,
      );
      expect(mismatch.entries).toBeNull();
      yield* memory.projectionStore.applyChange(
        {
          changeKey: 'remove-category-product',
          mutation: {
            kind: 'delete',
            projection: unit.projection,
            projectionVersion: '2',
            ref: catalogRef('product', '4'),
          },
        },
        worker,
      );
      expect(yield* Effect.flip(read)).toMatchObject({ code: 'core_search_projection_unavailable' });
      yield* memory.projectionStore.checkpoint(
        { ...unit, coverage: { current: true }, expectedActiveRevision: '2', expectedInvalidationRevision: '1' },
        worker,
      );
      expect((yield* read).entries).toMatchObject([
        { facet: 'category', payload: coreSearchStableJson({ categoryRef: categories[1], kind: 'category' }) },
      ]);
      const failure = yield* Effect.flip(pipeline.read({ ...tableQuery, facets: 'include' }));
      expect(failure).toBeInstanceOf(ReadHandlerUnavailable);
    }),
  );

  it.effect('serves ordinary listings without facets on a legacy lane', () =>
    Effect.gen(function* facetsLeftOut() {
      const pipeline = yield* storefrontPipeline({ legacy: true });
      const { result } = yield* pipeline.read(tableQuery);
      expect(result).toMatchObject({ products: { total: { value: 2 } }, state: 'results' });
      expect(result).not.toHaveProperty('facets');
    }),
  );
});
