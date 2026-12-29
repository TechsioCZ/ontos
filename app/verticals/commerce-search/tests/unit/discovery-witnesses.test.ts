import { CatalogSearchCodeSchema } from '@app/catalog-selection-contracts/catalog-search-member';
import {
  DiscoveryProductHitsSchema,
  discoveryExactTarget,
} from '@app/commerce-search-contracts/domain/discovery-result';
import { CoreSearchProjectionStore, makeInMemoryCoreSearchProjectionStore } from '@app/core-runtime';
import type { CoreSearchProjectionRegistration } from '@app/core-runtime';
import { LexicalScopeSchema } from '@app/core-runtime/search/lexical/contracts';
import { coreSearchStructuredProfileFingerprint } from '@app/core-runtime/search/structured/contracts';
import { makeInMemoryCoreSearchStructuredSearch } from '@app/core-runtime/search/structured/in-memory';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import {
  searchGateScope,
  storefrontListing,
} from '../../../../packages/core-runtime/tests/support/search-gates/requests.ts';
import { discoveryDefaultsV1 } from '../../src/configuration/policy/defaults.ts';
import { discoveryFieldRole, discoveryStructuredProfile } from '../../src/configuration/policy/profile.ts';
import {
  discoveryCodeFactSource,
  discoveryCodeTarget,
  discoveryMemberKey,
  discoveryTextFactSource,
} from '../../src/projection/document/evidence.ts';
import { discoveryProjectionUnit, discoveryProjectionWorker } from '../../src/projection/run/registration.ts';
import { publicReasons } from '../../src/query/listing.ts';
import { memberPolicy } from '../../src/query/variant-policy.ts';

const { tenantId } = searchGateScope;
const id = (digit: string) => `d2600000-0000-4000-8000-00000000000${digit}`;
const laneId = id('2');
const ref = <const Kind extends string>(kind: Kind, digit: string) => ({
  moduleId: 'commerce.catalog' as const,
  resourceId: id(digit),
  resourceType: `commerce.catalog.${kind}` as const,
  tenantId,
});
const productRef = ref('product', '3');
const red = ref('variant', '4');
const blue = ref('variant', '5');
const price = 'listing-price';
const member = (variant: typeof red, colour: string, value: string) =>
  ({
    facets: [{ facet: 'colour', values: [{ kind: 'term', value: colour }] }],
    fields: [],
    key: discoveryMemberKey(variant, ['DISPLAY', 'MATCH']),
    metrics: [{ key: price, value: { kind: 'known', value } }],
  }) as const;
const redMember = member(red, 'red', '100');
const blueMember = member(blue, 'blue', '500');
const sku = 'RED-01';
const code = Schema.decodeUnknownSync(CatalogSearchCodeSchema)({
  _tag: 'CURRENT_SKU',
  comparisonKey: sku,
  displayCode: sku,
  sourceRevision: 1,
  target: { kind: 'VARIANT', variantRef: red },
  uses: ['DISPLAY', 'MATCH', 'LOOKUP'],
});
const target = { kind: 'variant', variantRef: red } as const;
const current = { codeKind: 'sku', kind: 'current_code', target } as const;
const filter = (variantRef: typeof red) => ({ filter: 'attribute', kind: 'applied_filter', variantRef }) as const;
const product = { identity: { kind: 'product', productRef }, title: 'Table' } as const;
const decode = Schema.decodeUnknownSync(DiscoveryProductHitsSchema, { onExcessProperty: 'error' });

const publish = Effect.gen(function* publishVariants() {
  const unit = yield* discoveryProjectionUnit({ laneId, tenantId });
  const {
    moduleId,
    projection: { projectionKey, writerModuleKey },
    resourceType,
  } = unit;
  const { topic, workerKey } = discoveryProjectionWorker;
  const profile = yield* discoveryStructuredProfile({
    analyzer: { kind: 'none' },
    group: 'PRODUCTS',
    language: 'en',
    metrics: [price],
    options: discoveryDefaultsV1.options,
  });
  const scope = yield* Schema.decodeUnknownEffect(LexicalScopeSchema)({
    actualLanguage: 'en',
    consumer: 'commerce-search',
    storefrontId: 'store-one',
    tenantId,
  });
  const registrations: CoreSearchProjectionRegistration[] = [
    {
      projectionKey,
      sources: [{ moduleId, resourceType }],
      structured: { lexicalScope: () => scope, profile: () => profile },
      validateCoverage: () => Effect.void,
      workers: [{ producerModuleKey: moduleId, topic, workerKey }],
      writerModuleKey,
    },
  ];
  const { projectionStore, structuredStore } = yield* makeInMemoryCoreSearchStructuredSearch(registrations).pipe(
    Effect.provideService(CoreSearchProjectionStore, makeInMemoryCoreSearchProjectionStore(registrations)),
  );
  const worker = attestOutboxWorkerHandlerContext({
    attemptNumber: 1,
    claimId: laneId,
    compositionRevision: 'a'.repeat(64),
    consumerModuleKey: writerModuleKey,
    deliveryId: laneId,
    domainEventId: laneId,
    legalEntityScope: 'required',
    messageId: laneId,
    producerModuleKey: moduleId,
    tenantId,
    tenantSequenceNo: 1n,
    topic,
    workerKey,
  });
  const generation = { ...unit, generationKey: id('6') };
  const fence = { expectedActiveRevision: '0', expectedInvalidationRevision: '0' };
  const document = {
    archived: false,
    facets: [],
    metadata: [],
    projectionVersion: '1',
    ref: productRef,
    searchableText: [],
    sourceRevision: 'b'.repeat(64),
    structured: {
      codes: [
        {
          kind: 'sku',
          member: redMember.key,
          source: discoveryCodeFactSource(code, redMember.key),
          state: 'current',
          target: discoveryCodeTarget(true, code.target),
          value: sku,
        },
      ],
      facets: [],
      fields: [
        {
          role: discoveryFieldRole({ kind: 'PRODUCT_TITLE' }),
          source: discoveryTextFactSource({
            field: 'PRODUCT_TITLE',
            grants: [['DISPLAY', 'MATCH']],
            locale: 'en',
            owner: productRef,
            revision: 1,
          }),
          text: product.title,
        },
      ],
      members: [redMember, blueMember],
      metrics: [],
    },
    title: product.title,
  } as const;
  yield* projectionStore.rebuildGeneration({ ...generation, ...fence, kind: 'begin', rebuildVersion: '1' }, worker);
  const staged = yield* projectionStore.rebuildGeneration(
    { ...generation, documents: [document], kind: 'stage', page: 0 },
    worker,
  );
  yield* projectionStore.rebuildGeneration(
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
  return (options: Parameters<typeof memberPolicy>[0], colour: string, probe: boolean) => {
    const { compatibility, members } = memberPolicy(options);
    const selection = {
      filters: [{ facet: 'colour', kind: 'terms', values: [colour] }],
      order: { direction: 'asc', kind: 'metric', members, metric: price },
    } as const;
    return structuredStore.queryPage(
      {
        ...storefrontListing(
          probe ? { ...selection, codes: { compatibility, prefix: false, probes: [sku] } } : selection,
        ),
        profileFingerprint: coreSearchStructuredProfileFingerprint(profile),
        unit,
      },
      searchGateScope,
    );
  };
});

const alternatives = [
  ['STRICT_COMPATIBILITY', 'MATCHING_SELECTIONS', '500', false],
  ['STRICT_COMPATIBILITY', 'PRODUCT_LEVEL', '100', false],
  ['BROAD_PRODUCT', 'MATCHING_SELECTIONS', '500', true],
  ['BROAD_PRODUCT', 'PRODUCT_LEVEL', '100', true],
] as const;

describe('#1706 discovery witnesses', () => {
  it('H3-04 retains distinct safe matches on one Product and selects only a unique compatible Current target', () => {
    const axis = { field: 'VARIANT_AXIS_VALUE', kind: 'text', mechanism: 'direct', variantRef: red } as const;
    const compatible = [current, axis, filter(red)];
    for (const matchReasons of [compatible, compatible.toReversed()]) {
      const exactTarget = discoveryExactTarget(matchReasons);
      expect(exactTarget).toEqual(target);
      expect(decode([{ ...product, exactTarget, matchReasons }])).toEqual([
        { ...product, exactTarget: target, matchReasons },
      ]);
    }
    const historical = { codeKind: 'sku', kind: 'historical_code', originalTarget: target } as const;
    for (const matchReasons of [
      [historical, axis],
      [current, { ...current, target: { kind: 'variant', variantRef: blue } }],
      [current, axis, { ...axis, variantRef: blue }],
      [current, { codeKind: 'gtin', kind: 'current_code' }],
    ] as const) {
      const hits = decode([{ ...product, matchReasons }]);
      expect(hits).toEqual([{ ...product, matchReasons }]);
      for (const hit of hits) {
        expect(discoveryExactTarget(hit.matchReasons)).toBeUndefined();
        expect(discoveryExactTarget(hit.matchReasons.toReversed())).toBeUndefined();
      }
      expect(() => decode([{ ...product, exactTarget: target, matchReasons }])).toThrow();
    }
    expect(() => decode([{ ...product, matchReasons: [current, current] }])).toThrow();
    expect(() =>
      decode([
        { ...product, matchReasons: [current] },
        { ...product, matchReasons: [filter(blue)] },
      ]),
    ).toThrow();
  });

  it.effect('H3-08 and H5-R07 keep code compatibility independent of the minimum and selection witness', () =>
    Effect.gen(function* verifyAlternatives() {
      const query = yield* publish;
      for (const [variantPolicy, priceAvailabilityPolicy, minimum, acceptsConflict] of alternatives) {
        const options = { priceAvailabilityPolicy, variantPolicy };
        const listing = yield* query(options, 'blue', false);
        expect(listing.total).toBe(1);
        expect(
          listing.hits.map(({ document, matchedMembers, metric }) => [document.ref, matchedMembers, metric]),
        ).toEqual([[productRef, [blueMember.key], { key: price, value: minimum }]]);
        for (const [colour, witness, variant, value, hint] of [
          ['red', redMember, red, '100', target],
          ['blue', blueMember, blue, minimum, undefined],
        ] as const) {
          const page = yield* query(options, colour, true);
          if (colour === 'blue' && !acceptsConflict) {
            expect(page).toMatchObject({ hits: [], total: 0 });
            continue;
          }
          expect(page.total).toBe(1);
          expect(page.hits).toHaveLength(1);
          for (const hit of page.hits) {
            expect(hit.document.ref).toEqual(productRef);
            expect(hit.matchedMembers).toEqual([witness.key]);
            expect(hit.metric).toEqual({ key: price, value });
            expect(hit.codeMatches).toEqual([
              { kind: 'sku', member: redMember.key, state: 'current', target: discoveryCodeTarget(true, code.target) },
            ]);
            const disclosed = publicReasons(hit, []);
            expect(disclosed).toEqual({ reasons: [current], undisclosed: false });
            const matchReasons = [...disclosed.reasons, filter(variant)];
            expect(discoveryExactTarget(matchReasons)).toEqual(hint);
            expect(discoveryExactTarget(matchReasons.toReversed())).toEqual(hint);
            if (hint === undefined) {
              expect(() => decode([{ ...product, exactTarget: target, matchReasons }])).toThrow();
            }
          }
        }
      }
    }),
  );
});
