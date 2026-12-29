import { CoreSearchResourceRefSchema, TrustedPrincipalContextSchema } from '@app/core-runtime';
import { catalogSearchRefKey } from '@app/catalog-selection-contracts/catalog-search-member';
import { coreSearchStableJson } from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchResourceRef } from '@app/core-runtime';
import {
  defaultOrdinaryPriority,
  RetrievalBatchSchema,
  RetrievalGroupSchema,
  RetrievalRequestSchema,
  RetrievalSourceBasisSchema,
} from '@app/core-runtime/search/retrieval/contracts';
import type { RetrievalBatch } from '@app/core-runtime/search/retrieval/contracts';
import { CoreRetrievalCurrentAuthorityRead } from '@app/core-runtime/search/retrieval/current-authority-read';
import { RetrievalSessionLive } from '@app/core-runtime/search/retrieval/session';
import type { CoreSearchStructuredHit } from '@app/core-runtime/search/structured/contracts';
import { Layer, Effect, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  CommerceSearchCatalogTargetSchema,
  DiscoveryCatalogProductRefSchema,
} from '@app/commerce-search-contracts/domain/target-hint';
import { commerceSearchCapabilityStates } from '../../src/capabilities/registry.ts';
import { discoveryDefaultsV1 } from '../../src/configuration/policy/defaults.ts';
import {
  discoveryRefKey,
  structuredMatchEvidence,
  toPublicMatchEvidence,
} from '../../src/query/j-consumer/evidence.ts';
import type { StructuredSourceWitness } from '../../src/query/j-consumer/evidence.ts';
import {
  mergeDiscoveryCandidates,
  resolveMembershipMode,
  toRetrievalBatch,
} from '../../src/query/j-consumer/retrieval.ts';
import { QUERY_PARSE_OPTIONS } from '../../src/query/request.ts';
import { discoveryCodeTarget } from '../../src/projection/document/evidence.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const scope = {
  ...Schema.decodeUnknownSync(
    TrustedPrincipalContextSchema,
    QUERY_PARSE_OPTIONS,
  )({
    authBindingId: '40000000-0000-4000-8000-000000000009',
    authContextRef: 'better-auth-session:discovery-retrieval-test',
    authMethod: 'session',
    principalId: '40000000-0000-4000-8000-000000000008',
    tenantId,
  }),
  correlationId: 'discovery-retrieval-test',
};
const request = Schema.decodeUnknownSync(
  RetrievalRequestSchema,
  QUERY_PARSE_OPTIONS,
)({
  consumer: 'commerce-search.discovery',
  groups: ['PRODUCTS'],
  hardPredicates: [],
  mode: 'RANK_ONLY',
  paths: ['lexical', 'semantic'],
  requestBinding: 'active-storefront-query-policy',
  requiredTextSlots: ['slot-0'],
  tenantId,
});
const [group] = request.groups;
const product = (resourceId: string) =>
  Schema.decodeUnknownSync(
    DiscoveryCatalogProductRefSchema,
    QUERY_PARSE_OPTIONS,
  )({
    moduleId: 'commerce.catalog',
    resourceId,
    resourceType: 'commerce.catalog.product',
    tenantId,
  });
const firstProduct = product('20000000-0000-4000-8000-000000000001');
const secondProduct = product('20000000-0000-4000-8000-000000000002');
const thirdProduct = product('20000000-0000-4000-8000-000000000003');
const source = (ref: typeof firstProduct) =>
  Schema.decodeUnknownSync(
    RetrievalSourceBasisSchema,
    QUERY_PARSE_OPTIONS,
  )({
    field: 'PRODUCT_TITLE',
    locale: 'cs-CZ',
    origin: 'owner-source',
    ref,
    representationId: 'catalog-title-internal',
    representationRevision: 'projection-v3',
    revision: 'title-v8',
    use: 'MATCH',
  });
const productRevision = 'verified-catalog-document-digest';
const row = (ref: typeof firstProduct) => {
  const basis = source(ref);
  const hit: CoreSearchStructuredHit = {
    codeMatches: [],
    document: {
      archived: false,
      facets: [],
      metadata: [],
      ref: basis.ref,
      sourceRevision: productRevision,
      title: 'Vrtačka',
    },
    key: { rowId: ref.resourceId },
    matchedMembers: [],
    pinned: false,
    protected: false,
    slots: [{ mechanism: 'direct', roles: ['t'] }],
    tier: 'exact_title',
  };
  const witness: StructuredSourceWitness = {
    basis: { ...basis, origin: 'owner-source' },
    coherentSubject: basis.ref,
    documentRevision: productRevision,
    match: { kind: 'lexical', role: 't', slot: 0 },
    productRef: basis.ref,
  };
  return { hit, witnesses: [witness] as const };
};

type AuthorityGrantFilter = (
  evidence: RetrievalBatch['candidates'][number]['evidence'][number],
  coherentSubject: CoreSearchResourceRef,
) => boolean;

const fixtureAuthority = (
  lexicalBatch: RetrievalBatch,
  semanticBatch: RetrievalBatch,
  grantsEvidence?: AuthorityGrantFilter,
) => {
  const entries = [...lexicalBatch.candidates, ...semanticBatch.candidates];
  const reads = new Map<
    string,
    {
      coherentSubject: CoreSearchResourceRef;
      evidenceGrants: readonly { evidence: RetrievalBatch['candidates'][number]['evidence'][number] }[];
      group: typeof group;
      predicateResults: readonly [];
      ref: CoreSearchResourceRef;
      revision: string;
    }
  >();
  for (const { coherentSubject, evidence, group: candidateGroup, ref, revision } of entries) {
    const key = coreSearchStableJson([
      candidateGroup,
      discoveryRefKey(ref),
      revision,
      discoveryRefKey(coherentSubject),
    ]);
    const prior = reads.get(key);
    const grants = evidence
      .filter((item) => grantsEvidence?.(item, coherentSubject) ?? true)
      .map((item) => ({ evidence: item }));
    const evidenceGrants = [
      ...new Map(
        [...(prior?.evidenceGrants ?? []), ...grants].map(
          (grant) => [coreSearchStableJson(grant.evidence), grant] as const,
        ),
      ).values(),
    ];
    reads.set(key, { coherentSubject, evidenceGrants, group: candidateGroup, predicateResults: [], ref, revision });
  }
  return {
    readCurrentAuthority: () =>
      Effect.succeed({
        consumer: request.consumer,
        reads: [...reads.values()],
        requestBinding: request.requestBinding,
        tenantId,
      }),
  };
};

const entityLocator = { kind: 'entity' } as const;
const providersBatch = (
  ref: typeof firstProduct,
  locator: RetrievalBatch['candidates'][number]['evidence'][number]['locator'] = entityLocator,
) =>
  Schema.decodeUnknownSync(
    RetrievalBatchSchema,
    QUERY_PARSE_OPTIONS,
  )({
    candidates: [
      {
        coherentSubject: ref,
        evidence: [{ basis: source(ref), kind: 'semantic', locator }],
        group,
        ref,
        revision: productRevision,
      },
    ],
    coverage: { kind: 'ann-top-k', limit: 1 },
    requestBinding: request.requestBinding,
  });

type MergeInput = Parameters<typeof mergeDiscoveryCandidates>[1];
const mergeFixture = Effect.fnUntraced(function* mergeFixture(
  lexicalBatch: MergeInput['lexicalBatch'],
  semanticBatch: RetrievalBatch,
  mode: 'RANK_ONLY' | 'EXPAND',
  overrides: Partial<Pick<MergeInput, 'order' | 'policies' | 'request'>> = {},
  grantsEvidence?: AuthorityGrantFilter,
) {
  const session = yield* Layer.build(RetrievalSessionLive);
  return yield* mergeDiscoveryCandidates(scope, {
    lexicalBatch,
    order: { adjustments: [], kind: 'relevance' },
    policies: [],
    request: { ...request, mode },
    semanticBatch,
    ...overrides,
  }).pipe(
    Effect.provideService(
      CoreRetrievalCurrentAuthorityRead,
      fixtureAuthority(lexicalBatch, semanticBatch, grantsEvidence),
    ),
    Effect.provideContext(session),
  );
}, Effect.scoped);

const checkRefs = (hits: readonly { readonly ref: CoreSearchResourceRef }[]) => hits.map(({ ref }) => ref.resourceId);

const catalogRef = (resourceType: string, resourceId: string) =>
  Schema.decodeUnknownSync(
    CoreSearchResourceRefSchema,
    QUERY_PARSE_OPTIONS,
  )({ moduleId: 'commerce.catalog', resourceId, resourceType, tenantId });
const variant = 'commerce.catalog.variant';
const variantA = catalogRef(variant, '30000000-0000-4000-8000-000000000001');
const variantB = catalogRef(variant, '30000000-0000-4000-8000-000000000002');
const packageRef = catalogRef('commerce.catalog.package-definition', '30000000-0000-4000-8000-000000000003');
const variantTarget = { kind: 'VARIANT' as const, variantRef: variantA };
const optionTarget = {
  contentRevision: 3,
  definitionRef: packageRef,
  kind: 'PACKAGE_OPTION' as const,
  roleRevision: 2,
};
const levelTarget = { contentRevision: 3, definitionRef: packageRef, kind: 'PACKAGE_LEVEL' as const };
const codeRow = (
  sourceRow: ReturnType<typeof row>,
  options: {
    readonly attributedRef: CoreSearchResourceRef;
    readonly display: boolean;
    readonly kind: string;
    readonly state: 'current' | 'historical';
    readonly target: typeof variantTarget | typeof optionTarget | typeof levelTarget;
  },
) => {
  const { attributedRef, display, kind, state, target } = options;
  const code = {
    kind,
    member: `display/${catalogSearchRefKey(variantA)}`,
    state,
    target: discoveryCodeTarget(display, target),
  };
  const [title] = sourceRow.witnesses;
  const witness: StructuredSourceWitness & { match: Extract<StructuredSourceWitness['match'], { kind: 'code' }> } = {
    ...title,
    coherentSubject: variantA,
    match: { attributedRef, code, kind: 'code' },
  };
  const hit = {
    ...sourceRow.hit,
    codeMatches: [code],
    protected: state === 'current',
  };
  return { hit, witness, witnesses: [...sourceRow.witnesses, witness] as const };
};
const currentSku = {
  attributedRef: variantA,
  display: true,
  kind: 'sku',
  state: 'current',
  target: variantTarget,
} as const;
const ids = (outcome: Effect.Success<ReturnType<typeof mergeFixture>>) =>
  outcome.kind === 'ready' ? checkRefs(outcome.groups[0]?.hits ?? []) : [];

const verifyProtectedAlternative = (
  lexicalBatch: MergeInput['lexicalBatch'],
  semanticBatch: RetrievalBatch,
  codeKind: 'sku' | 'gtin',
) =>
  Effect.gen(function* verifyAlternative() {
    const result = yield* mergeFixture(
      lexicalBatch,
      semanticBatch,
      'RANK_ONLY',
      {},
      (entry) => entry.kind === 'lexical' || (entry.kind === 'current-exact-code' && entry.codeKind === codeKind),
    );
    expect(ids(result)).toEqual([secondProduct.resourceId, firstProduct.resourceId]);
    const hit = result.kind === 'ready' ? result.groups[0]?.hits[0] : undefined;
    if (hit !== undefined) {
      const grants = lexicalBatch.candidates
        .filter(({ ref }) => ref.resourceId === hit.ref.resourceId)
        .flatMap(({ evidence }) => evidence.map((item) => ({ evidence: item, productRef: hit.ref, productRevision })));
      expect(toPublicMatchEvidence(hit, grants)).toMatchObject({
        entries: expect.arrayContaining([expect.objectContaining({ codeKind })]),
        kind: 'explained',
      });
      expect(toPublicMatchEvidence(hit, grants)).not.toMatchObject({
        entries: expect.arrayContaining([expect.objectContaining({ codeKind: codeKind === 'sku' ? 'gtin' : 'sku' })]),
      });
    }
  });

describe('Commerce discovery retrieval', () => {
  it('distinguishes inactive semantic retrieval from an installed adapter missing embeddings', () => {
    const policy = { options: { ...discoveryDefaultsV1.options, semanticEnabled: true } };
    const installed = {
      ...commerceSearchCapabilityStates,
      'semantic.text-embedding': { adapterRevision: 'approved-v1', kind: 'installed' } as const,
    };
    expect(resolveMembershipMode(discoveryDefaultsV1, installed, true)).toMatchObject({
      kind: 'lexical-only',
      paths: ['lexical'],
    });
    expect(resolveMembershipMode(policy, installed, false)).toEqual({ kind: 'unsupported' });
    expect(resolveMembershipMode(policy, commerceSearchCapabilityStates, true)).toEqual({ kind: 'unsupported' });
    expect(resolveMembershipMode(policy, installed, true)).toMatchObject({ kind: 'hybrid', mode: 'EXPAND' });
  });

  it.effect(
    'deduplicates by ProductRef, preserves Core order, and admits semantic-only membership only in EXPAND',
    () =>
      Effect.gen(function* verifyMerge() {
        const first = row(firstProduct);
        const second = row(secondProduct);
        const lexicalBatch = yield* toRetrievalBatch({ group, request, rows: [second, first, second] });
        const semanticBatch = providersBatch(thirdProduct);
        const rank = yield* mergeFixture(lexicalBatch, semanticBatch, 'RANK_ONLY');
        expect(rank.kind === 'ready' && checkRefs(rank.groups[0]?.hits ?? [])).toEqual([
          secondProduct.resourceId,
          firstProduct.resourceId,
        ]);
        const nameBatch = yield* toRetrievalBatch({ group, request, rows: [first, row(thirdProduct), second] });
        const name = yield* mergeFixture(nameBatch, semanticBatch, 'RANK_ONLY', { order: { kind: 'name' } });
        expect(name.kind === 'ready' && checkRefs(name.groups[0]?.hits ?? [])).toEqual([
          firstProduct.resourceId,
          thirdProduct.resourceId,
          secondProduct.resourceId,
        ]);
        const expand = yield* mergeFixture(lexicalBatch, semanticBatch, 'EXPAND');
        expect(expand.kind === 'ready' && checkRefs(expand.groups[0]?.hits ?? [])).toEqual([
          secondProduct.resourceId,
          firstProduct.resourceId,
          thirdProduct.resourceId,
        ]);
      }),
  );

  it.effect('rejects a stale source witness even if another row has the same ProductRef', () =>
    Effect.gen(function* verifyStaleWitness() {
      const current = row(firstProduct);
      const stale = {
        hit: current.hit,
        witnesses: current.witnesses.map((witness) => ({ ...witness, documentRevision: 'stale-revision' })),
      };
      const outcome = yield* Effect.result(toRetrievalBatch({ group, request, rows: [current, stale] }));
      expect(Result.isFailure(outcome)).toBe(true);
    }),
  );

  it.effect('maps verified source revision, actual locale, reason and target without disclosing internal trace', () =>
    Effect.gen(function* verifyEvidence() {
      const lexicalBatch = yield* toRetrievalBatch({ group, request, rows: [row(firstProduct)] });
      const result = yield* mergeFixture(lexicalBatch, providersBatch(secondProduct), 'RANK_ONLY');
      const hit = result.kind === 'ready' ? result.groups[0]?.hits[0] : undefined;
      expect(hit).toBeDefined();
      if (hit === undefined) {
        return;
      }
      const target = { kind: 'product', productRef: firstProduct } as const;
      expect(toPublicMatchEvidence(hit, [])).toEqual({ kind: 'no-explanation' });
      expect(
        toPublicMatchEvidence(hit, [{ evidence: hit.evidence[0], productRef: hit.ref, productRevision, target }]),
      ).toEqual({
        entries: [
          {
            field: 'PRODUCT_TITLE',
            locale: 'cs-CZ',
            locator: { kind: 'entity' },
            origin: 'owner-source',
            reason: 'exact-public-title',
            revision: 'title-v8',
            sourceRef: firstProduct,
            target,
            use: 'MATCH',
          },
        ],
        kind: 'explained',
      });
    }),
  );

  it.effect('requires at least one matched Current code for the protected position', () =>
    Effect.gen(function* verifyProtectedRank() {
      const ordinary = row(firstProduct);
      const base = row(secondProduct);
      const sku = codeRow(base, currentSku);
      const gtin = codeRow(base, { ...currentSku, kind: 'gtin' });
      const protectedRow = {
        hit: { ...sku.hit, codeMatches: [...sku.hit.codeMatches, ...gtin.hit.codeMatches] },
        witnesses: [...sku.witnesses, gtin.witness],
      };
      const lexicalBatch = yield* toRetrievalBatch({ group, request, rows: [protectedRow, ordinary] });
      const semanticBatch = providersBatch(thirdProduct);
      yield* verifyProtectedAlternative(lexicalBatch, semanticBatch, 'sku');
      yield* verifyProtectedAlternative(lexicalBatch, semanticBatch, 'gtin');
      expect(
        yield* mergeFixture(lexicalBatch, semanticBatch, 'RANK_ONLY', {}, ({ kind }) => kind === 'lexical'),
      ).toEqual({ kind: 'unavailable' });
      const omittedBatch = yield* toRetrievalBatch({
        group,
        request,
        rows: [{ hit: protectedRow.hit, witnesses: base.witnesses }, ordinary],
      });
      expect(yield* mergeFixture(omittedBatch, semanticBatch, 'RANK_ONLY')).toEqual({ kind: 'unavailable' });
    }),
  );

  it.effect('retains price order with Current SKU membership but no title grant', () =>
    Effect.gen(function* verifyPriceOrder() {
      const base = codeRow(row(secondProduct), currentSku);
      const priceSorted = { ...base, hit: { ...base.hit, metric: { key: 'price', value: '2' } } };
      const cheap = row(firstProduct);
      const lexicalBatch = yield* toRetrievalBatch({ group, request, rows: [cheap, priceSorted] });
      const semanticBatch = providersBatch(secondProduct);
      const overrides = { order: { kind: 'metric' } } as const;
      const result = yield* mergeFixture(
        lexicalBatch,
        semanticBatch,
        'RANK_ONLY',
        overrides,
        ({ basis, kind }) => basis.ref.resourceId !== secondProduct.resourceId || kind !== 'lexical',
      );
      expect(ids(result)).toEqual([firstProduct.resourceId, secondProduct.resourceId]);
      const hit = result.kind === 'ready' ? result.groups[0]?.hits[1] : undefined;
      if (hit !== undefined) {
        const evidence = structuredMatchEvidence(base.hit, base.witnesses[0], request.requiredTextSlots);
        expect(evidence).toBeDefined();
        if (evidence !== undefined) {
          expect(toPublicMatchEvidence(hit, [{ evidence, productRef: hit.ref, productRevision }])).toEqual({
            kind: 'no-explanation',
          });
        }
      }
      expect(
        yield* mergeFixture(
          lexicalBatch,
          semanticBatch,
          'RANK_ONLY',
          overrides,
          ({ basis, kind }) => basis.ref.resourceId !== secondProduct.resourceId || kind === 'semantic',
        ),
      ).toEqual({ kind: 'unavailable' });
    }),
  );

  it.effect('does not combine text slots across independently admitted historical-code paths', () =>
    Effect.gen(function* verifyCoherentRank() {
      const base = row(firstProduct);
      const historical = codeRow(base, { ...currentSku, state: 'historical' });
      const requiredTextSlots = ['slot-0', 'slot-1'] as const;
      const twoSlots = { ...request, requiredTextSlots };
      const witnesses = [base.hit.document.ref, variantA].flatMap((coherentSubject) => [
        { ...historical.witness, coherentSubject },
        ...requiredTextSlots.map((_, slot) => ({
          ...base.witnesses[0],
          coherentSubject,
          match: { kind: 'lexical', role: 't', slot } as const,
        })),
      ]);
      const direct = {
        hit: {
          ...historical.hit,
          slots: [
            { mechanism: 'direct', roles: ['t'] },
            { mechanism: 'direct', roles: ['t'] },
          ],
          tier: 'direct',
        },
        witnesses,
      } as const;
      const lexicalBatch = yield* toRetrievalBatch({ group, request: twoSlots, rows: [direct] });
      const semanticBatch = providersBatch(thirdProduct);
      const overrides = { request: twoSlots };
      expect(ids(yield* mergeFixture(lexicalBatch, semanticBatch, 'RANK_ONLY', overrides))).toEqual([
        firstProduct.resourceId,
      ]);
      const splitGrants: AuthorityGrantFilter = (entry, subject) =>
        entry.kind !== 'lexical' ||
        entry.slots.includes(
          subject.resourceId === firstProduct.resourceId ? requiredTextSlots[0] : requiredTextSlots[1],
        );
      expect(yield* mergeFixture(lexicalBatch, semanticBatch, 'RANK_ONLY', overrides, splitGrants)).toEqual({
        kind: 'unavailable',
      });
    }),
  );

  it.effect('inserts semantic-only membership at the policy cut without undoing a pin', () =>
    Effect.gen(function* verifySemanticPriority() {
      const protectedRow = codeRow(row(firstProduct), currentSku);
      const ordinary = row(secondProduct);
      const typo = {
        ...ordinary,
        hit: { ...ordinary.hit, slots: [{ mechanism: 'typo', roles: ['t'] }], tier: 'typo' },
      } as const;
      const lexicalBatch = yield* toRetrievalBatch({ group, request, rows: [protectedRow, typo] });
      const semanticBatch = providersBatch(thirdProduct);
      const policies = [
        { group, ordinaryPriority: ['semantic', ...defaultOrdinaryPriority.filter((reason) => reason !== 'semantic')] },
      ] as const;
      const reordered = { policies };
      expect(ids(yield* mergeFixture(lexicalBatch, semanticBatch, 'EXPAND'))).toEqual([
        firstProduct.resourceId,
        secondProduct.resourceId,
        thirdProduct.resourceId,
      ]);
      expect(ids(yield* mergeFixture(lexicalBatch, semanticBatch, 'EXPAND', reordered))).toEqual([
        firstProduct.resourceId,
        thirdProduct.resourceId,
        secondProduct.resourceId,
      ]);
      expect(
        yield* mergeFixture(lexicalBatch, semanticBatch, 'EXPAND', {
          order: {
            adjustments: [{ kind: 'pin', order: 0, resourceId: source(thirdProduct).ref.resourceId }],
            kind: 'relevance',
          },
        }),
      ).toEqual({ kind: 'unavailable' });
      const adjust = (kind: 'boost' | 'bury', resourceId: CoreSearchResourceRef['resourceId']) =>
        mergeFixture(lexicalBatch, semanticBatch, 'EXPAND', {
          ...reordered,
          order: {
            adjustments: [{ amount: 1, kind, selector: { kind: 'resources', resourceIds: [resourceId] } }],
            kind: 'relevance',
          },
        });
      const outside = source(product('20000000-0000-4000-8000-000000000004')).ref.resourceId;
      expect(ids(yield* adjust('boost', outside))).toEqual([
        firstProduct.resourceId,
        thirdProduct.resourceId,
        secondProduct.resourceId,
      ]);
      expect(ids(yield* adjust('bury', outside))).toEqual([
        firstProduct.resourceId,
        thirdProduct.resourceId,
        secondProduct.resourceId,
      ]);
      expect(yield* adjust('boost', source(secondProduct).ref.resourceId)).toEqual({ kind: 'unavailable' });
      expect(yield* adjust('bury', source(thirdProduct).ref.resourceId)).toEqual({ kind: 'unavailable' });
      const pinned = { ...typo, hit: { ...typo.hit, pinned: true } };
      const pinnedBatch = yield* toRetrievalBatch({ group, request, rows: [protectedRow, pinned] });
      expect(
        ids(
          yield* mergeFixture(pinnedBatch, semanticBatch, 'EXPAND', {
            ...reordered,
            order: {
              adjustments: [{ kind: 'pin', order: 0, resourceId: ordinary.hit.document.ref.resourceId }],
              kind: 'relevance',
            },
          }),
        ),
      ).toEqual([firstProduct.resourceId, secondProduct.resourceId, thirdProduct.resourceId]);
    }),
  );

  it.effect('binds historical, Option and packaging explanations to their original displayable targets', () =>
    Effect.gen(function* verifyCodeTargets() {
      const base = row(firstProduct);
      const historical = codeRow(base, { ...currentSku, state: 'historical' });
      const option = codeRow(base, { ...currentSku, attributedRef: packageRef, target: optionTarget });
      const level = codeRow(base, { ...currentSku, attributedRef: packageRef, kind: 'gtin', target: levelTarget });
      const hidden = codeRow(base, { ...currentSku, attributedRef: packageRef, display: false, target: optionTarget });
      expect(
        structuredMatchEvidence(
          historical.hit,
          { ...historical.witness, match: { ...historical.witness.match, attributedRef: variantB } },
          request.requiredTextSlots,
        ),
      ).toBeUndefined();
      const cases = [
        {
          entry: historical,
          granted: { kind: 'variant', variantRef: variantA },
          substituted: { kind: 'variant', variantRef: variantB },
        },
        {
          entry: option,
          granted: { kind: 'package_option', packageDefinitionRef: packageRef, variantRef: variantA },
          substituted: { kind: 'package_option', packageDefinitionRef: packageRef, variantRef: variantB },
        },
        {
          entry: level,
          granted: { kind: 'package_level', packageDefinitionRef: packageRef },
          substituted: { kind: 'package_option', packageDefinitionRef: packageRef, variantRef: variantA },
        },
        {
          entry: hidden,
          granted: { kind: 'package_option', packageDefinitionRef: packageRef, variantRef: variantA },
          substituted: { kind: 'package_level', packageDefinitionRef: packageRef },
        },
      ];
      const decode = Schema.decodeUnknownEffect(CommerceSearchCatalogTargetSchema, QUERY_PARSE_OPTIONS);
      const verifyTarget = ({ entry, granted, substituted }: (typeof cases)[number]) =>
        Effect.gen(function* verifyTargetGrant() {
          const lexicalBatch = yield* toRetrievalBatch({ group, request, rows: [entry] });
          const merged = yield* mergeFixture(lexicalBatch, providersBatch(thirdProduct), 'RANK_ONLY');
          const hit = merged.kind === 'ready' ? merged.groups[0]?.hits[0] : undefined;
          const evidence = hit?.evidence.find(({ kind }) => kind !== 'lexical');
          expect(evidence).toBeDefined();
          if (hit === undefined || evidence === undefined) {
            return;
          }
          const originalGrant = { evidence, productRef: hit.ref, productRevision };
          const original = toPublicMatchEvidence(hit, [{ ...originalGrant, target: yield* decode(granted) }]);
          const replacement = toPublicMatchEvidence(hit, [{ ...originalGrant, target: yield* decode(substituted) }]);
          expect(
            original.kind === 'explained' && 'target' in original.entries[0] ? original.entries[0].target : undefined,
          ).toEqual(entry === hidden ? undefined : granted);
          expect(
            replacement.kind === 'explained' &&
              ('target' in replacement.entries[0] ? replacement.entries[0].target : undefined),
          ).toBeUndefined();
        });
      yield* Effect.all(cases.map(verifyTarget));
      const crossedSku = codeRow(base, { ...currentSku, attributedRef: packageRef, target: levelTarget });
      const crossedGtin = codeRow(base, {
        ...currentSku,
        attributedRef: packageRef,
        kind: 'gtin',
        target: optionTarget,
      });
      expect(structuredMatchEvidence(crossedSku.hit, crossedSku.witness, request.requiredTextSlots)).toBeUndefined();
      expect(structuredMatchEvidence(crossedGtin.hit, crossedGtin.witness, request.requiredTextSlots)).toBeUndefined();
    }),
  );

  it.effect('publishes the precise authorized semantic span or reports no explanation', () =>
    Effect.gen(function* verifySpan() {
      const lexicalBatch = yield* toRetrievalBatch({ group, request, rows: [row(firstProduct)] });
      const locator = { kind: 'text-span', length: 5, offsetUnit: 'unicode-code-points', start: 2 } as const;
      const result = yield* mergeFixture(lexicalBatch, providersBatch(secondProduct, locator), 'EXPAND');
      const hit = result.kind === 'ready' ? result.groups[0]?.hits[1] : undefined;
      expect(hit?.membership).toBe('semantic');
      if (hit === undefined) {
        return;
      }
      const [evidence] = hit.evidence;
      const grant = { evidence, productRef: hit.ref, productRevision };
      expect(toPublicMatchEvidence(hit, [grant])).toEqual({
        entries: [
          {
            locale: 'cs-CZ',
            locator,
            origin: 'owner-source',
            reason: 'semantic',
            revision: 'title-v8',
            sourceRef: secondProduct,
            use: 'MATCH',
          },
        ],
        kind: 'explained',
      });
      const noExplanation = { kind: 'no-explanation' };
      expect(toPublicMatchEvidence(hit, [])).toEqual(noExplanation);
      expect(toPublicMatchEvidence(hit, [{ ...grant, productRevision: 'stale-revision' }])).toEqual(noExplanation);
      expect(
        toPublicMatchEvidence(hit, [
          { ...grant, evidence: { ...evidence, kind: 'semantic', locator: { ...locator, start: 3 } } },
        ]),
      ).toEqual(noExplanation);
    }),
  );

  it.effect('rejects a Product in CONTENT at conversion and on the semantic adapter boundary', () =>
    Effect.gen(function* verifyGroup() {
      const content = yield* Schema.decodeUnknownEffect(RetrievalGroupSchema, QUERY_PARSE_OPTIONS)('CONTENT');
      const multi = { ...request, groups: [group, content] } as const;
      const rows = [row(firstProduct)];
      expect(Result.isFailure(yield* Effect.result(toRetrievalBatch({ group: content, request: multi, rows })))).toBe(
        true,
      );
      const lexicalBatch = yield* toRetrievalBatch({ group, request: multi, rows });
      const valid = providersBatch(firstProduct);
      const mismatched = {
        ...valid,
        candidates: valid.candidates.map((candidate) => ({ ...candidate, group: content })),
      };
      expect(yield* mergeFixture(lexicalBatch, mismatched, 'RANK_ONLY', { request: multi })).toEqual({
        kind: 'unavailable',
      });
    }),
  );

  it.effect('deduplicates independently authorized retrieval paths by Product', () =>
    Effect.gen(function* verifyOverlap() {
      const base = row(firstProduct);
      const variantPath = {
        ...base.witnesses[0],
        coherentSubject: variantA,
      };
      const lexicalBatch = yield* toRetrievalBatch({
        group,
        request,
        rows: [{ ...base, witnesses: [...base.witnesses, variantPath] }],
      });
      const merged = yield* mergeFixture(lexicalBatch, providersBatch(firstProduct), 'EXPAND');
      expect(ids(merged)).toEqual([firstProduct.resourceId]);
      const hit = merged.kind === 'ready' ? merged.groups[0]?.hits[0] : undefined;
      expect(
        hit?.evidence.map((entry) => (entry.kind === 'lexical' ? entry.mechanism : entry.kind)).toSorted(),
      ).toEqual(['exact-public-title', 'semantic']);
      expect(hit?.paths.map(({ coherentSubject }) => coherentSubject.resourceId).toSorted()).toEqual([
        firstProduct.resourceId,
        variantA.resourceId,
      ]);
      expect(
        hit?.paths.find(({ coherentSubject }) => coherentSubject.resourceId === variantA.resourceId)?.evidence[0]?.basis
          .ref,
      ).toEqual(firstProduct);
    }),
  );
});
