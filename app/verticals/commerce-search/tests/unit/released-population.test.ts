import {
  CatalogSearchBasisSchema,
  catalogSearchBasisStamp,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import {
  CORE_SEARCH_EMPTY_GENERATION_DIGEST,
  CoreSearchGenerationProgressSchema,
  CoreSearchProjectionUnavailable,
  coreSearchGenerationDigest,
} from '@app/core-runtime';
import { CoreSearchStructuredStore } from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredReadConstraint } from '@app/core-runtime/search/structured/contracts';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { defineRelations } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Context, DateTime, Effect, Layer, Option, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { discoveryProjectionUnit } from '../../src/projection/run/registration.ts';
import { laneReadsOutsideTransaction } from '../../src/query/lane-store.ts';
import { makeReleasedPopulationReader } from '../../src/query/released-population.ts';
import type { ReleasedPopulationReader } from '../../src/query/released-population.ts';

const tenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const legalEntityId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const laneId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const runId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const sliceId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const activeGenerationKey = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const slice = { channel: 'B2C', languageTag: 'cs', marketId: 'online', storefrontAppId: 'shop' };
const scope = { legalEntityId, tenantId };
const catalogBasis = Schema.decodeUnknownSync(CatalogSearchBasisSchema)({
  incarnation: '00000000-0000-4000-8000-000000000001',
  inventoryEpoch: '3',
  locale: slice.languageTag,
  schemaVersion: '1',
  sourceEpoch: '4',
  tenantId,
});
const proof = {
  catalogBasis: catalogSearchBasisStamp(catalogBasis),
  classificationBasis: 'classifications',
  digest: `v1-${'a'.repeat(64)}`,
  policyEpoch: '11',
  setId: '00000000-0000-4000-8000-000000000002',
  sliceBasisKey: 'scope',
  validFrom: '2026-12-01T00:00:00.000Z',
  validUntil: '2026-12-31T00:00:00.000Z',
};
const fence = { activeRevision: '9007199254740992', invalidationRevision: '7', sealRevision: '1' };
const fingerprint = 'b'.repeat(64);
const digest = coreSearchGenerationDigest(CORE_SEARCH_EMPTY_GENERATION_DIGEST, fingerprint);
const generation = {
  activeGenerationKey,
  activeRevision: '9007199254740993',
  coverageVerified: true,
  coveredInvalidationRevision: fence.invalidationRevision,
  invalidationRevision: fence.invalidationRevision,
  latestProjectionVersion: '8',
  rebuildVersion: '8',
  stage: Schema.decodeUnknownSync(CoreSearchGenerationProgressSchema)({
    activeRevision: '9007199254740993',
    digest,
    documentCount: 2,
    generationKey: activeGenerationKey,
    nextPage: 1,
    status: 'active',
  }),
};
const publication = {
  catalogBasis,
  coreActiveRevision: generation.activeRevision,
  coreInvalidationRevision: generation.invalidationRevision,
  releaseDeadline: null,
};
const successor = {
  ...publication,
  analyzerIdentity: 'none',
  classificationBasis: proof.classificationBasis,
  coverageDigest: proof.digest,
  coverageSetId: proof.setId,
  generationKey: activeGenerationKey,
  policyEpoch: proof.policyEpoch,
  sealRevision: '2',
  sliceBasisKey: proof.sliceBasisKey,
  validFrom: proof.validFrom,
  validUntil: proof.validUntil,
};
const lane = {
  ...successor,
  attributeRoleBindings: {},
  laneId,
  profileFingerprint: 'd'.repeat(64),
  reclaimFailedAttempts: 0,
  reclaimFailure: null,
  reclaimRetryAt: null,
  reclamation: null,
  sealRevision: 2n,
  sliceId,
  state: 'SERVING',
  successor,
  tenantId,
  validFrom: DateTime.makeUnsafe(proof.validFrom),
  validUntil: DateTime.makeUnsafe(proof.validUntil),
};
const request = { catalogBasis, generation, lane };
const withCount = (documentCount: number) => ({
  ...request,
  generation: { ...generation, stage: { ...generation.stage, documentCount } },
});
const observation = (index: number) => ({
  meaningFingerprint: 'c'.repeat(64),
  ref: {
    moduleId: 'commerce.catalog',
    resourceId: `12345678-9abc-4def-8abc-${String(index).padStart(12, '0')}`,
    resourceType: 'commerce.catalog.product',
    tenantId,
  },
  revision: `${catalogBasis.incarnation}:${catalogBasis.sourceEpoch}`,
});

/** The progress pinned by an ordinary activation. A smaller documentCount models an omitted Catalog Product. */
const activated = (size: number, documentCount = size) => {
  const observations = Array.from({ length: size }, (_, index) => observation(index));
  const coverage = {
    basis: catalogBasis,
    interval: { _tag: 'ROOT', throughProductId: observations.at(-1)?.ref.resourceId },
    position: { _tag: 'SUFFIX_EXHAUSTED' },
  };
  const progress = {
    activeRevision: fence.activeRevision,
    digest,
    documentCount,
    generationKey: activeGenerationKey,
    nextPage: 1,
    status: 'staging',
  };
  const base = {
    build: { buildId: runId, result: { outcome: 'SEALED', seal: proof, step: 'SEAL' } },
    catalogTraversal: { ...coverage, pageCount: 1 },
    scope: { sellingLegalEntityId: legalEntityId, tenantId },
    slice,
    stage: {
      acknowledgedFingerprint: digest,
      expectedDocumentCount: documentCount,
      expectedFingerprint: digest,
      expectedPageCount: 1,
      progress,
    },
  };
  return {
    ownerCursor: { base, publication: { ...publication, expectedSealRevision: fence.sealRevision, proof } },
    page: { cursorAfter: { coverage, fence, observations }, documentCount, fingerprint, pageIndex: 0 },
    rebuildVersion: generation.rebuildVersion,
    runId,
    slice,
    status: 'ACTIVATED',
    successor,
  };
};

const row = activated(2);
const { ownerCursor, page } = row;
const { base } = ownerCursor;
const { cursorAfter } = page;
const { coverage } = cursorAfter;
const { stage } = base;
const first = observation(0);
const last = observation(1);
const withIndex = (source: typeof row, indexedResourceIds: readonly string[]) => ({
  ...source,
  page: { ...source.page, cursorAfter: { ...source.page.cursorAfter, indexedResourceIds } },
});
const indexed = [last.ref.resourceId, observation(3).ref.resourceId];
const mixed = withIndex(activated(5, 2), indexed);
const relations = defineRelations({});

type Input = Parameters<ReleasedPopulationReader['read']>[0];
type Scope = Parameters<typeof makeReleasedPopulationReader>[0]['scope'];
interface Statement {
  readonly params: readonly unknown[];
  readonly sql: string;
}

interface StoredRow extends Omit<typeof row, 'ownerCursor' | 'page' | 'successor'> {
  readonly ownerCursor: unknown;
  readonly page: (Omit<typeof page, 'cursorAfter'> & { readonly cursorAfter: unknown }) | null;
  readonly successor: unknown;
}

const fields = (stored: StoredRow) => [
  stored.ownerCursor,
  stored.page?.cursorAfter ?? null,
  stored.page?.documentCount ?? null,
  stored.page?.fingerprint ?? null,
  stored.page?.pageIndex ?? null,
  stored.rebuildVersion,
  stored.runId,
  ...Object.values(stored.slice),
  stored.status,
  stored.successor,
];

/** Drive the production selector and Drizzle row decoder, with no database or owner calls. */
const read = Effect.fnUntraced(function* read(
  rows: readonly StoredRow[],
  input: Input = request,
  installed: Scope = scope,
  statements: Statement[] = [],
) {
  const connection = testSqlConnection((sql, params) => {
    statements.push({ params, sql });
    return Effect.succeed(rows.map(fields));
  });
  const db = yield* makeWithDefaults({ relations }).pipe(
    Effect.provideContext(
      yield* Layer.build(scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer))),
    ),
  );
  return yield* makeReleasedPopulationReader({ scope: installed, select: db.select.bind(db) }).read(input);
});

it.effect('reads a full legacy inventory and its exact Core pins from one seller-scoped statement', () =>
  Effect.gen(function* checkRoster() {
    const statements: Statement[] = [];
    const result = yield* read([row], request, scope, statements);
    expect(result).toEqual(
      Option.some({
        indexedResourceIds: [first.ref.resourceId, last.ref.resourceId],
        pin: {
          activeGenerationKey,
          activeRevision: generation.activeRevision,
          digest,
          documentCount: 2,
          invalidationRevision: generation.invalidationRevision,
          rebuildVersion: generation.rebuildVersion,
        },
        productRefs: [first.ref, last.ref],
      }),
    );
    expect(statements).toHaveLength(1);
    const [statement] = statements;
    expect(statement?.sql).toContain('left join "commerce_search"."slice_run_pages"');
    expect(statement?.sql).toContain('"serving_lane_id"');
    expect(statement?.sql).toContain('"selling_legal_entity_id" =');
    expect(statement?.sql).toContain('"generation_key" =');
    // No group unit or pointer reaches a storefront population until D26 step 8.
    expect(statement?.sql).not.toMatch(/discovery_group_units|category_unit_id|content_unit_id/u);
    expect(statement?.params).toEqual(
      expect.arrayContaining([tenantId, legalEntityId, sliceId, laneId, activeGenerationKey, 2]),
    );
    expect(Option.getOrThrow(yield* read([activated(30)], withCount(30))).productRefs).toHaveLength(30);
    expect(Option.getOrThrow(yield* read([activated(1)], withCount(1))).productRefs).toHaveLength(1);
  }),
);

it.effect('retains the entire Catalog inventory separately from the ordered Products actually staged', () =>
  Effect.gen(function* checkMixed() {
    const result = Option.getOrThrow(yield* read([mixed]));
    expect(result.productRefs).toEqual(mixed.page.cursorAfter.observations.map(({ ref }) => ref));
    expect(result.indexedResourceIds).toEqual(indexed);
    expect(result.pin).toMatchObject({ digest, documentCount: 2 });
    const single = withIndex(activated(30, 1), [observation(29).ref.resourceId]);
    expect(Option.getOrThrow(yield* read([single], withCount(1))).indexedResourceIds).toEqual(
      single.page.cursorAfter.indexedResourceIds,
    );
    const full = withIndex(
      activated(30),
      Array.from({ length: 30 }, (_, index) => observation(index).ref.resourceId),
    );
    expect(Option.getOrThrow(yield* read([full], withCount(30))).indexedResourceIds).toHaveLength(30);
  }),
);

it.effect('rejects missing scope, a different seller, non-current Core state and foreign Catalog stamps', () =>
  Effect.gen(function* checkScope() {
    const statements: Statement[] = [];
    expect(yield* read([row], request, { tenantId }, statements)).toEqual(Option.none());
    expect(yield* read([row], request, { ...scope, tenantId: laneId }, statements)).toEqual(Option.none());
    expect(yield* read([row], { ...request, lane: { ...lane, state: 'VERIFIED' } }, scope, statements)).toEqual(
      Option.none(),
    );
    expect(
      yield* read([row], { ...request, catalogBasis: { ...catalogBasis, inventoryEpoch: '4' } }, scope, statements),
    ).toEqual(Option.none());
    yield* Effect.forEach(
      [
        { activeGenerationKey: 'live' },
        { activeRevision: '9007199254740992' },
        { coverageVerified: false },
        { coveredInvalidationRevision: '6' },
        { invalidationRevision: '8' },
        { latestProjectionVersion: '9' },
      ],
      (change) =>
        read([row], { ...request, generation: { ...generation, ...change } }, scope, statements).pipe(
          Effect.map((answer) => expect(answer).toEqual(Option.none())),
        ),
    );
    expect(statements).toHaveLength(0);
    expect(yield* read([row], request, { ...scope, legalEntityId: laneId })).toEqual(Option.none());
  }),
);

it.effect(
  'requires the one-page active Core manifest, not a missing or replacement stage or a different digest or count',
  () =>
    Effect.gen(function* checkActive() {
      const { stage: active, ...missing } = generation;
      expect(yield* read([row], { ...request, generation: missing })).toEqual(Option.none());
      const wrong = [
        { activeRevision: '9007199254740994' },
        { digest: 'c'.repeat(64) },
        { documentCount: 3 },
        {
          generationKey: yield* Schema.decodeUnknownEffect(CoreSearchGenerationProgressSchema.fields.generationKey)(
            laneId,
          ),
        },
        { nextPage: 2 },
        { status: 'staging' },
      ] as const;
      yield* Effect.forEach(
        wrong,
        (change) =>
          read([row], { ...request, generation: { ...generation, stage: { ...active, ...change } } }).pipe(
            Effect.map((answer) => expect(answer).toEqual(Option.none())),
          ),
        { discard: true },
      );
      expect(yield* read([activated(2, 1)], withCount(1))).toEqual(Option.none());
      expect(yield* read([activated(31)], withCount(31))).toEqual(Option.none());
      expect(yield* read([activated(0)], withCount(0))).toEqual(Option.none());
    }),
);

const refuses = (rows: readonly StoredRow[]) =>
  read(rows).pipe(Effect.map((answer) => expect(answer).toEqual(Option.none())));

it.effect('refuses missing, empty, unordered, duplicate, foreign or count-only evidence of a mixed index', () =>
  Effect.gen(function* rejectBadIndexes() {
    const source = activated(5, 2);
    const { observations } = source.page.cursorAfter;
    const foreign = { ...first, ref: { ...first.ref, tenantId: laneId } };
    const cases = [
      source,
      withIndex(row, []),
      withIndex(row, indexed),
      withIndex(activated(31, 2), indexed),
      withIndex(source, []),
      withIndex(source, [first.ref.resourceId]),
      withIndex(source, [first.ref.resourceId, ...indexed]),
      withIndex(source, [last.ref.resourceId, last.ref.resourceId]),
      withIndex(source, indexed.toReversed()),
      withIndex(source, [first.ref.resourceId, observation(5).ref.resourceId]),
      withIndex(source, [first.ref.resourceId, last.ref.resourceId.toUpperCase()]),
      ...[
        { indexedResourceIds: null },
        { indexedResourceIds: [first.ref, last.ref] },
        { observations: [foreign, ...observations.slice(1)] },
        { observations: [{ ...first, revision: 'stale' }, ...observations.slice(1)] },
      ].map((change) => ({
        ...mixed,
        page: { ...mixed.page, cursorAfter: { ...mixed.page.cursorAfter, ...change } },
      })),
    ];
    yield* Effect.forEach(cases, (candidate) => refuses([candidate]), { discard: true });
    expect(yield* read([withIndex(activated(1, 0), [])], withCount(0))).toEqual(Option.none());
  }),
);

it.effect('refuses ambiguous or missing runs and pages, non-activations and non-ordinary write-ahead sections', () => {
  const noPage = { ...row, page: null };
  const cases = [
    [],
    [row, noPage],
    [row, { ...row, page: { ...page, pageIndex: 1 } }],
    [noPage],
    [{ ...row, status: 'RUNNING' }],
    [{ ...row, status: 'ABANDONED' }],
    [{ ...row, rebuildVersion: '7' }],
    [{ ...row, runId: laneId }],
    [{ ...row, ownerCursor: { base } }],
    [{ ...row, ownerCursor: { publication: ownerCursor.publication } }],
    ...['patches', 'promotion', 'retirement', 'serving'].map((section) => [
      { ...row, ownerCursor: { ...ownerCursor, [section]: [] } },
    ]),
  ];
  return Effect.forEach(cases, refuses, { discard: true });
});

it.effect('rejects non-terminal traversals, malformed, duplicate or out-of-scope observations', () => {
  const cases = [
    { ...row, page: { ...page, pageIndex: 1 } },
    { ...row, page: { ...page, fingerprint: 'f'.repeat(64) } },
    ...[
      { coverage: { ...coverage, interval: { _tag: 'AFTER', afterProductId: tenantId } } },
      { coverage: { ...coverage, interval: { _tag: 'ROOT', throughProductId: first.ref.resourceId } } },
      {
        coverage: {
          ...coverage,
          position: { _tag: 'MORE', cursor: { afterProductId: last.ref.resourceId, basis: catalogBasis } },
        },
      },
      { coverage: { ...coverage, basis: { ...catalogBasis, sourceEpoch: '9' } } },
      { fence: { ...fence, activeRevision: '9007199254740991' } },
      { fence: { ...fence, sealRevision: '0' } },
      { fence: { ...fence, invalidationRevision: '6' } },
      { observations: [last, last] },
      { observations: [observation(2), last] },
      { observations: [{ ...first, revision: 'stale' }, last] },
      { observations: [{ ...first, ref: { ...first.ref, tenantId: laneId } }, last] },
      { observations: [{ ...first, ref: { ...first.ref, resourceType: 'commerce.catalog.brand' } }, last] },
      { observations: [{ ...first, ref: { ...first.ref, resourceId: first.ref.resourceId.toUpperCase() } }, last] },
      { observations: [{ ...first, ref: { ...first.ref, extra: true } }, last] },
    ].map((change) => ({ ...row, page: { ...page, cursorAfter: { ...cursorAfter, ...change } } })),
  ];
  return Effect.forEach(cases, (candidate) => refuses([candidate]), { discard: true });
});

it.effect('rejects a pending or divergent successor and any mismatch in the acknowledged base or publication', () => {
  const cases = [
    { ...row, successor: { ...successor, sealRevision: '3' } },
    { ...row, successor: { ...successor, generationKey: laneId } },
    { ...row, successor: {} },
    { ...row, ownerCursor: { ...ownerCursor, publication: { ...ownerCursor.publication, coreActiveRevision: '0' } } },
    {
      ...row,
      ownerCursor: {
        ...ownerCursor,
        publication: { ...ownerCursor.publication, proof: { ...proof, policyEpoch: '12' } },
      },
    },
    ...[
      { slice: { ...slice, marketId: 'other' } },
      { catalogTraversal: { ...base.catalogTraversal, pageCount: 2 } },
      { stage: { ...stage, acknowledgedFingerprint: 'e'.repeat(64) } },
      { stage: { ...stage, expectedDocumentCount: 1 } },
      { stage: { ...stage, progress: { ...stage.progress, generationKey: laneId } } },
      { stage: { ...stage, progress: { ...stage.progress, digest: 'c'.repeat(64) } } },
    ].map((change) => ({ ...row, ownerCursor: { ...ownerCursor, base: { ...base, ...change } } })),
  ];
  return Effect.forEach(cases, (candidate) => refuses([candidate]), { discard: true });
});

it.effect('forwards the inventory constraint across the transaction boundary for facets and matching alike', () =>
  Effect.gen(function* checkConstraint() {
    const input = Option.getOrThrow(yield* read([mixed]));
    const constraint = {
      ...input.pin,
      publishedResourceIds: input.indexedResourceIds,
      resourceIds: input.indexedResourceIds.slice(1),
    };
    const seen: (CoreSearchStructuredReadConstraint | undefined)[] = [];
    const refused = new CoreSearchProjectionUnavailable({
      code: 'core_search_projection_unavailable',
      reason: 'closed',
    });
    const capture = (received: CoreSearchStructuredReadConstraint | undefined) =>
      Effect.sync(() => seen.push(received)).pipe(Effect.andThen(Effect.fail(refused)));
    const store = laneReadsOutsideTransaction(
      Context.make(CoreSearchStructuredStore, {
        queryPage: (_request, _scope, received) => capture(received),
        readFacetDictionary: (_request, _scope, received) => capture(received),
        retireGenerations: () => Effect.die('Unexpected retirement'),
      }),
      (readOutside) => readOutside,
    );
    const actor = { ...scope, authMethod: 'api_key', correlationId: 'unit', principalId: runId } as const;
    const unit = yield* discoveryProjectionUnit(lane);
    const binding = { binding: digest, profileFingerprint: lane.profileFingerprint, unit };
    yield* Effect.flip(store.readFacetDictionary(binding, actor, constraint));
    yield* Effect.flip(
      store.queryPage(
        {
          ...binding,
          counts: [],
          filters: [],
          include: { matchedMembers: 0, total: true },
          order: { kind: 'name' },
          pageSize: 1,
        },
        actor,
        constraint,
      ),
    );
    expect(seen).toEqual([constraint, constraint]);
  }),
);
