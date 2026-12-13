import { Effect, Schema, Predicate } from 'effect';
import { expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import type { ListAccessPredicate } from '../../src/access/decision/list-access.ts';
import { AccessTeamIdSchema } from '../../src/access/decision/authority.ts';
import { AgentIdSchema, PrincipalIdSchema, RecordKeySchema } from '../../src/access/ids.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import { attestOutboxWorkerHandlerContext } from '../../src/outbox/definition.ts';
import type { OutboxWorkerHandlerContext } from '../../src/outbox/definition.ts';

import {
  CoreSearchProjectionInvalid,
  CoreSearchProjectionUnavailable,
  CoreSearchQueryRuntime,
  CoreSearchQuerySchema,
  CoreSearchProjectionStore,
  createCoreSearchQueryRuntime,
  makeInMemoryCoreSearchProjectionStore,
} from '../../src/search/projection.ts';
import type {
  CoreSearchAuthorization,
  CoreSearchProjectionHit,
  CoreSearchProjectionStoreService,
  CoreSearchTextField,
} from '../../src/search/projection.ts';

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Any));

const tenantId = '10000000-0000-4000-8000-000000000001';
const searchScope = (scopeTenantId: string, scopeLegalEntityId?: string): OperationalScope => {
  const principal = {
    authBindingId: '40000000-0000-4000-8000-000000000009',
    authContextRef: 'better-auth-session:core-search-test',
    authMethod: 'session' as const,
    principalId: '40000000-0000-4000-8000-000000000008',
    tenantId: scopeTenantId,
  };
  const context = Schema.decodeSync(TrustedPrincipalContextSchema)(
    scopeLegalEntityId === undefined ? principal : { ...principal, legalEntityId: scopeLegalEntityId },
  );
  return { ...context, correlationId: 'core-search-test' };
};
const workerContext = (overrides: Partial<OutboxWorkerHandlerContext> = {}): OutboxWorkerHandlerContext =>
  attestOutboxWorkerHandlerContext({
    attemptNumber: 1,
    claimId: '50000000-0000-4000-8000-000000000001',
    compositionRevision: 'a'.repeat(64),
    consumerModuleKey: 'party.registry',
    deliveryId: '50000000-0000-4000-8000-000000000002',
    domainEventId: '50000000-0000-4000-8000-000000000003',
    legalEntityScope: 'forbidden',
    messageId: '50000000-0000-4000-8000-000000000004',
    producerModuleKey: 'party.registry',
    tenantId,
    tenantSequenceNo: 1n,
    topic: 'party.registry.party-updated.v1',
    workerKey: 'party.registry.project-party-updated-to-search',
    ...overrides,
  });
const otherTenantId = '10000000-0000-4000-8000-000000000002';
const legalEntityId = '20000000-0000-4000-8000-000000000001';
const partyRef = {
  moduleId: 'party.registry',
  resourceId: '30000000-0000-4000-8000-000000000001',
  resourceType: 'party.registry.party',
  tenantId,
} as const;
const aliasRef = {
  ...partyRef,
  resourceId: '30000000-0000-4000-8000-000000000002',
} as const;

type PartyOverrides = Partial<{
  readonly aliases: readonly object[];
  readonly archived: boolean;
  readonly matchedRef: typeof aliasRef;
  readonly projectionVersion: string;
  readonly ref: {
    readonly moduleId: string;
    readonly resourceId: string;
    readonly resourceType: string;
    readonly tenantId: string;
  };
  readonly temporalSearchableText: readonly {
    readonly validFrom: string;
    readonly validTo?: string;
    readonly value: string;
  }[];
  readonly title: string;
}>;

const party = (overrides: PartyOverrides = {}) => ({
  archived: false,
  facets: [],
  metadata: [{ key: 'party-kind', kind: 'string', value: 'ORGANIZATION' }],
  projectionVersion: '1',
  ref: partyRef,
  searchableText: ['Acme, s.r.o.', 'CZ12345678', 'private@example.test'],
  title: 'Acme, s.r.o.',
  ...overrides,
});

it.effect('Core Search rejects unattested, malformed revision, and cross-tenant write contexts', () => {
  const store = makeInMemoryCoreSearchProjectionStore();
  const contexts = [
    { ...workerContext() },
    workerContext({ compositionRevision: 'not-a-release' }),
    workerContext({ tenantId: otherTenantId }),
    workerContext({ producerModuleKey: 'foreign.module' }),
  ];
  return Effect.gen(function* rejectInvalidWriteContexts() {
    for (const context of contexts) {
      const mutationFailure = yield* Effect.flip(store.apply({ document: party(), kind: 'upsert' }, context));
      expect(Predicate.isTagged(mutationFailure, 'CoreSearchProjectionInvalid')).toBe(true);
      const rebuildFailure = yield* Effect.flip(
        store.replace(
          {
            documents: [party()],
            moduleId: partyRef.moduleId,
            rebuildVersion: '1',
            resourceType: partyRef.resourceType,
            tenantId,
          },
          context,
        ),
      );
      expect(Predicate.isTagged(rebuildFailure, 'CoreSearchProjectionInvalid')).toBe(true);
    }
    const runtime = yield* createCoreSearchQueryRuntime.pipe(Effect.provideService(CoreSearchProjectionStore, store));
    expect(
      yield* runtime.search(
        {
          includeArchived: false,
          moduleId: partyRef.moduleId,
          query: 'acme',
          resourceType: partyRef.resourceType,
          tenantId,
        },
        searchScope(tenantId),
      ),
    ).toEqual([]);
  });
});

it.effect(
  'a projection rebuild floor prevents unseen stale resources and rejects divergent equal-version rebuilds',
  () => {
    const store = makeInMemoryCoreSearchProjectionStore();
    const rebuild = {
      documents: [],
      moduleId: partyRef.moduleId,
      rebuildVersion: '2',
      resourceType: partyRef.resourceType,
      tenantId,
    };
    return Effect.gen(function* testProjectionRebuildFloor() {
      const runtime = yield* createCoreSearchQueryRuntime.pipe(Effect.provideService(CoreSearchProjectionStore, store));
      yield* store.replace(rebuild, workerContext());
      yield* store.apply({ document: party(), kind: 'upsert' }, workerContext());
      yield* store.replace(
        {
          ...rebuild,
          documents: [party()],
          rebuildVersion: '1',
        },
        workerContext(),
      );
      expect(
        yield* runtime.search(
          {
            includeArchived: false,
            moduleId: partyRef.moduleId,
            query: 'acme',
            resourceType: partyRef.resourceType,
            tenantId,
          },
          searchScope(tenantId),
        ),
      ).toEqual([]);
      yield* store.replace(rebuild, workerContext());
      const divergent = yield* Effect.flip(store.replace({ ...rebuild, documents: [party()] }, workerContext()));
      expect(Predicate.isTagged(divergent, 'CoreSearchProjectionInvalid')).toBe(true);
      yield* store.apply(
        {
          document: party({ projectionVersion: '3' }),
          kind: 'upsert',
        },
        workerContext(),
      );
      yield* store.replace(rebuild, workerContext());
      const searchResults = yield* runtime.search(
        {
          includeArchived: false,
          moduleId: partyRef.moduleId,
          query: 'acme',
          resourceType: partyRef.resourceType,
          tenantId,
        },
        searchScope(tenantId),
      );
      expect(searchResults.length).toBe(1);
    });
  },
);

it.effect('Core Search identifies alias-only matches while canonical evidence takes precedence', () => {
  const store = makeInMemoryCoreSearchProjectionStore();
  return Effect.gen(function* testAliasMatches() {
    const runtime = yield* createCoreSearchQueryRuntime.pipe(Effect.provideService(CoreSearchProjectionStore, store));
    yield* store.apply(
      {
        document: party({
          aliases: [
            {
              kind: 'resource',
              ref: aliasRef,
              searchableText: ['Former Company', 'Acme'],
            },
          ],
          matchedRef: aliasRef,
        }),
        kind: 'upsert',
      },
      workerContext(),
    );
    const search = (query: string) =>
      runtime.search(
        {
          includeArchived: false,
          moduleId: partyRef.moduleId,
          query,
          resourceType: partyRef.resourceType,
          tenantId,
        },
        searchScope(tenantId),
      );
    const aliasHits = yield* search('former');
    expect(aliasHits.length).toBe(1);
    expect(aliasHits[0]?.ref).toEqual(partyRef);
    expect(aliasHits[0]?.matchedRef).toEqual(aliasRef);
    expect(aliasHits[0]?.matchedSubjectRef).toBe(undefined);
    expect(encodeJson(aliasHits)).not.toMatch(/Former Company|searchableText|aliases/u);
    const canonicalHits = yield* search('acme');
    expect(canonicalHits[0]?.matchedRef).toBe(undefined);
  });
});

it.effect('Core Search ignores letter case and Czech accents in both directions', () => {
  const store = makeInMemoryCoreSearchProjectionStore();
  return Effect.gen(function* testAccentFolding() {
    const runtime = yield* createCoreSearchQueryRuntime.pipe(Effect.provideService(CoreSearchProjectionStore, store));
    yield* store.apply({ document: party({ title: 'Jana Novák' }), kind: 'upsert' }, workerContext());
    yield* store.apply(
      { document: party({ ref: aliasRef, title: 'TISKÁRNA NOVAK' }), kind: 'upsert' },
      workerContext(),
    );
    const titles = (query: string) =>
      runtime
        .search(
          { includeArchived: false, moduleId: partyRef.moduleId, query, resourceType: partyRef.resourceType, tenantId },
          searchScope(tenantId),
        )
        .pipe(Effect.map((hits) => hits.map(({ title }) => title)));
    for (const query of ['Novak', 'novák', 'NOVÁK']) {
      expect(yield* titles(query), query).toEqual(['Jana Novák', 'TISKÁRNA NOVAK']);
    }
    expect(yield* titles('tiskarna')).toEqual(['TISKÁRNA NOVAK']);
    expect(yield* titles('novacek')).toEqual([]);
  });
});

it.effect('Core Search rejects cross-tenant aliases and malformed or oversized temporal evidence', () => {
  const store = makeInMemoryCoreSearchProjectionStore();
  const invalidEvidence = [
    {
      aliases: [
        {
          kind: 'resource',
          ref: { ...aliasRef, tenantId: otherTenantId },
          searchableText: ['foreign'],
        },
      ],
    },
    {
      temporalSearchableText: [{ validFrom: 'not-a-date', value: 'private' }],
    },
    {
      temporalSearchableText: [{ validFrom: '2026-02-01', validTo: '2026-02-01', value: 'private' }],
    },
    {
      aliases: [
        {
          kind: 'subject',
          ref: aliasRef,
          searchableText: [],
          temporalSearchableText: [
            {
              validFrom: '2026-02-01',
              validTo: '2026-01-01',
              value: 'private',
            },
          ],
        },
      ],
    },
    {
      aliases: Array.from({ length: 101 }, () => ({
        kind: 'resource',
        ref: aliasRef,
        searchableText: ['private'],
      })),
    },
    {
      temporalSearchableText: Array.from({ length: 101 }, () => ({
        validFrom: '2026-01-01',
        value: 'private',
      })),
    },
  ];
  return Effect.gen(function* testInvalidEvidence() {
    const failures = yield* Effect.forEach(
      invalidEvidence,
      (evidence) => Effect.flip(store.apply({ document: party(evidence), kind: 'upsert' }, workerContext())),
      { concurrency: 'unbounded' },
    );
    for (const failure of failures) {
      expect(Predicate.isTagged(failure, 'CoreSearchProjectionInvalid')).toBe(true);
    }
  });
});

it.effect('Core Search honors half-open evidence periods for canonical and subject aliases', () => {
  const store = makeInMemoryCoreSearchProjectionStore();
  return Effect.gen(function* testHalfOpenEvidencePeriods() {
    const runtime = yield* createCoreSearchQueryRuntime.pipe(Effect.provideService(CoreSearchProjectionStore, store));
    yield* TestClock.setTime(Date.parse('2026-09-03T00:00:00Z'));
    yield* store.apply(
      {
        document: party({
          aliases: [
            {
              kind: 'subject',
              ref: aliasRef,
              searchableText: [],
              temporalSearchableText: [
                {
                  validFrom: '2026-01-01T00:00:00Z',
                  validTo: '2026-02-01T00:00:00Z',
                  value: 'old-private@example.test',
                },
              ],
            },
          ],
          temporalSearchableText: [
            {
              validFrom: '2026-02-01T00:00:00Z',
              value: 'current-private@example.test',
            },
            {
              validFrom: '2000-01-01T00:00:00Z',
              validTo: '2100-01-01T00:00:00Z',
              value: 'long-lived@example.test',
            },
          ],
        }),
        kind: 'upsert',
      },
      workerContext(),
    );
    const search = (query: string, effectiveAt?: string) => {
      const request = {
        includeArchived: false,
        moduleId: partyRef.moduleId,
        query,
        resourceType: partyRef.resourceType,
        tenantId,
      };
      return runtime.search(effectiveAt === undefined ? request : { ...request, effectiveAt }, searchScope(tenantId));
    };
    const historicalHits = yield* search('old-private', '2026-01-01T00:00:00Z');
    expect(historicalHits[0]?.matchedSubjectRef).toEqual(aliasRef);
    expect(yield* search('old-private', '2026-02-01T00:00:00Z')).toEqual([]);
    expect(yield* search('current-private', '2026-01-31T23:59:59Z')).toEqual([]);
    const current = yield* search('current-private', '2026-02-01T00:00:00Z');
    expect(current.length).toBe(1);
    expect(current[0]?.matchedSubjectRef).toBe(undefined);
    expect(encodeJson(current)).not.toMatch(/private@example|temporalSearchableText/u);
    const longLivedHits = yield* search('long-lived');
    expect(longLivedHits.length).toBe(1);
  });
});

it.effect('Core Search rebuilds one owned projection atomically and isolates tenants', () => {
  const store = makeInMemoryCoreSearchProjectionStore();

  return Effect.gen(function* testOwnedProjectionRebuild() {
    const runtime = yield* createCoreSearchQueryRuntime.pipe(Effect.provideService(CoreSearchProjectionStore, store));
    yield* store.replace(
      {
        documents: [party()],
        moduleId: 'party.registry',
        rebuildVersion: '1',
        resourceType: 'party.registry.party',
        tenantId,
      },
      workerContext(),
    );
    yield* store.replace(
      {
        documents: [
          party({
            ref: { ...partyRef, tenantId: otherTenantId },
            title: 'Other tenant',
          }),
        ],
        moduleId: 'party.registry',
        rebuildVersion: '1',
        resourceType: 'party.registry.party',
        tenantId: otherTenantId,
      },
      workerContext({ tenantId: otherTenantId }),
    );

    const result = yield* runtime.search(
      {
        includeArchived: false,
        moduleId: 'party.registry',
        query: 'acme',
        resourceType: 'party.registry.party',
        tenantId,
      },
      searchScope(tenantId),
    );
    expect(result).toEqual([
      {
        archived: false,
        facets: [],
        metadata: [{ key: 'party-kind', kind: 'string', value: 'ORGANIZATION' }],
        ref: partyRef,
        title: 'Acme, s.r.o.',
      },
    ]);
    expect(encodeJson(result)).not.toMatch(/private@example\.test/u);

    yield* store.replace(
      {
        documents: [
          party({
            archived: true,
            projectionVersion: '2',
            title: 'Replacement',
          }),
        ],
        moduleId: 'party.registry',
        rebuildVersion: '2',
        resourceType: 'party.registry.party',
        tenantId,
      },
      workerContext(),
    );
    const hits = yield* runtime.search(
      {
        includeArchived: false,
        moduleId: 'party.registry',
        query: 'acme',
        resourceType: 'party.registry.party',
        tenantId,
      },
      searchScope(tenantId),
    );
    expect(hits).toEqual([]);
  });
});

it.effect('Core Search applies typed Legal Entity and role facets without returning match evidence', () => {
  const store = makeInMemoryCoreSearchProjectionStore();
  const counterpartyRef = {
    moduleId: 'party.registry',
    resourceId: '40000000-0000-4000-8000-000000000001',
    resourceType: 'party.registry.counterparty',
    tenantId,
  } as const;
  return Effect.gen(function* testTypedLegalEntityAndRoleFacets() {
    const runtime = yield* createCoreSearchQueryRuntime.pipe(Effect.provideService(CoreSearchProjectionStore, store));
    yield* store.replace(
      {
        documents: [
          {
            archived: false,
            facets: [],
            matchedSubjectRef: aliasRef,
            metadata: [
              {
                key: 'current-roles',
                kind: 'strings',
                value: ['CUSTOMER', 'SUPPLIER'],
              },
            ],
            projectionVersion: '1',
            ref: counterpartyRef,
            searchableText: ['Acme', 'private@example.test'],
            selectedLegalEntityId: legalEntityId,
            subjectRef: partyRef,
            temporalFacets: [
              {
                key: 'current-role',
                validFrom: '2026-01-01T00:00:00.000Z',
                value: 'CUSTOMER',
              },
              {
                key: 'current-role',
                validFrom: '2026-02-01T00:00:00.000Z',
                value: 'SUPPLIER',
              },
            ],
            title: 'Acme',
          },
        ],
        moduleId: 'party.registry',
        rebuildVersion: '1',
        resourceType: 'party.registry.counterparty',
        tenantId,
      },
      workerContext(),
    );

    const result = yield* runtime.search(
      {
        effectiveAt: '2026-09-03T00:00:00.000Z',
        facets: [{ key: 'current-role', values: ['SUPPLIER'] }],
        includeArchived: false,
        moduleId: 'party.registry',
        query: 'private@example.test',
        resourceType: 'party.registry.counterparty',
        selectedLegalEntityId: legalEntityId,
        tenantId,
      },
      searchScope(tenantId, legalEntityId),
    );
    expect(result).toEqual([
      {
        archived: false,
        facets: [],
        matchedSubjectRef: aliasRef,
        metadata: [
          {
            key: 'current-roles',
            kind: 'strings',
            value: ['CUSTOMER', 'SUPPLIER'],
          },
        ],
        ref: counterpartyRef,
        selectedLegalEntityId: legalEntityId,
        subjectRef: partyRef,
        temporalFacets: [
          {
            key: 'current-role',
            validFrom: '2026-01-01T00:00:00.000Z',
            value: 'CUSTOMER',
          },
          {
            key: 'current-role',
            validFrom: '2026-02-01T00:00:00.000Z',
            value: 'SUPPLIER',
          },
        ],
        title: 'Acme',
      },
    ]);
    expect(encodeJson(result)).not.toMatch(/private@example\.test/u);
    expect(
      yield* runtime.search(
        {
          includeArchived: false,
          moduleId: 'party.registry',
          query: 'acme',
          resourceType: 'party.registry.counterparty',
          tenantId,
        },
        searchScope(tenantId),
      ),
    ).toEqual([]);
  });
});

it.effect('Core Search rejects malformed or cross-owner rebuild documents without partial replacement', () => {
  const store = makeInMemoryCoreSearchProjectionStore();
  return Effect.gen(function* testMalformedRebuildDocuments() {
    const runtime = yield* createCoreSearchQueryRuntime.pipe(Effect.provideService(CoreSearchProjectionStore, store));
    yield* store.replace(
      {
        documents: [party()],
        moduleId: 'party.registry',
        rebuildVersion: '1',
        resourceType: 'party.registry.party',
        tenantId,
      },
      workerContext(),
    );

    const failure = yield* Effect.flip(
      store.replace(
        {
          documents: [party({ ref: { ...partyRef, moduleId: 'foreign.module' } })],
          moduleId: 'party.registry',
          rebuildVersion: '1',
          resourceType: 'party.registry.party',
          tenantId,
        },
        workerContext(),
      ),
    );
    expect(Predicate.isTagged(failure, 'CoreSearchProjectionInvalid')).toBe(true);
    const result = yield* runtime.search(
      {
        includeArchived: false,
        moduleId: 'party.registry',
        query: 'acme',
        resourceType: 'party.registry.party',
        tenantId,
      },
      searchScope(tenantId),
    );
    expect(result.length).toBe(1);
  });
});

it.effect('Core Search makes duplicate and out-of-order lifecycle observations harmless', () => {
  const store = makeInMemoryCoreSearchProjectionStore();
  const versionTwo = party({
    projectionVersion: '2',
    title: 'Current title',
  });
  return Effect.gen(function* testDuplicateLifecycleObservations() {
    const runtime = yield* createCoreSearchQueryRuntime.pipe(Effect.provideService(CoreSearchProjectionStore, store));
    yield* store.apply({ document: versionTwo, kind: 'upsert' }, workerContext());
    yield* store.apply({ document: versionTwo, kind: 'upsert' }, workerContext());
    yield* store.apply(
      {
        document: party({ projectionVersion: '1', title: 'Stale title' }),
        kind: 'upsert',
      },
      workerContext(),
    );
    yield* store.apply(
      {
        kind: 'delete',
        projectionVersion: '3',
        ref: partyRef,
      },
      workerContext(),
    );
    yield* store.apply({ document: versionTwo, kind: 'upsert' }, workerContext());

    expect(
      yield* runtime.search(
        {
          includeArchived: true,
          moduleId: 'party.registry',
          query: 'current',
          resourceType: 'party.registry.party',
          tenantId,
        },
        searchScope(tenantId),
      ),
    ).toEqual([]);
  });
});

it.effect('native projection services preserve keys and provided identity', () => {
  const store = makeInMemoryCoreSearchProjectionStore();
  return Effect.gen(function* testNativeServiceIdentity() {
    const runtime = yield* createCoreSearchQueryRuntime;
    expect(CoreSearchProjectionStore.key).toBe('@app/core-runtime/search/projection-store/CoreSearchProjectionStore');
    expect(CoreSearchQueryRuntime.key).toBe('@app/core-runtime/search/query-runtime/CoreSearchQueryRuntime');
    expect(yield* CoreSearchProjectionStore).toBe(store);
    expect(yield* CoreSearchQueryRuntime.pipe(Effect.provideService(CoreSearchQueryRuntime, runtime))).toBe(runtime);
  }).pipe(Effect.provideService(CoreSearchProjectionStore, store));
});

it.effect('native projection services compose store writes with query reads', () => {
  const store = makeInMemoryCoreSearchProjectionStore();
  return Effect.gen(function* testNativeProjectionComposition() {
    const providedStore = yield* CoreSearchProjectionStore;
    const runtime = yield* CoreSearchQueryRuntime;
    yield* providedStore.apply({ document: party(), kind: 'upsert' }, workerContext());
    const hits = yield* runtime.search(
      {
        includeArchived: false,
        moduleId: partyRef.moduleId,
        query: 'acme',
        resourceType: partyRef.resourceType,
        tenantId,
      },
      searchScope(tenantId),
    );
    expect(hits.length).toBe(1);
    expect(hits[0]?.ref).toEqual(partyRef);
  }).pipe(
    Effect.provideServiceEffect(CoreSearchQueryRuntime, createCoreSearchQueryRuntime),
    Effect.provideService(CoreSearchProjectionStore, store),
  );
});

const searchThroughNativeService = (
  input: Parameters<CoreSearchProjectionStoreService['apply']>[0],
): Effect.Effect<
  readonly CoreSearchProjectionHit[],
  CoreSearchProjectionInvalid | InstanceType<typeof CoreSearchProjectionUnavailable>,
  CoreSearchQueryRuntime
> =>
  Effect.gen(function* searchNativeProjection() {
    const runtime = yield* CoreSearchQueryRuntime;
    return yield* runtime.search(input, searchScope(tenantId));
  });

it.effect('native projection services retain invalid and unavailable failures', () => {
  const unavailable = new CoreSearchProjectionUnavailable({
    code: 'core_search_projection_unavailable',
    reason: 'Projection test store unavailable',
  });
  const store: CoreSearchProjectionStoreService = {
    ...makeInMemoryCoreSearchProjectionStore(),
    queryCandidates: () => Effect.fail(unavailable),
  };
  return Effect.gen(function* testNativeProjectionFailures() {
    const providedStore = yield* CoreSearchProjectionStore;
    const invalid = yield* Effect.flip(providedStore.apply({ kind: 'invalid' }, workerContext()));
    expect(Schema.is(CoreSearchProjectionInvalid)(invalid)).toBe(true);
    const invalidQuery = yield* Effect.flip(searchThroughNativeService({}));
    expect(Schema.is(CoreSearchProjectionInvalid)(invalidQuery)).toBe(true);
    const failedQuery = yield* Effect.flip(
      searchThroughNativeService({
        includeArchived: false,
        moduleId: partyRef.moduleId,
        query: 'acme',
        resourceType: partyRef.resourceType,
        tenantId,
      }),
    );
    expect(failedQuery).toBe(unavailable);
  }).pipe(
    Effect.provideServiceEffect(CoreSearchQueryRuntime, createCoreSearchQueryRuntime),
    Effect.provideService(CoreSearchProjectionStore, store),
  );
});

it.effect('rejects a query whose tenant differs from its operational scope', () => {
  const store = makeInMemoryCoreSearchProjectionStore();
  return Effect.gen(function* rejectForeignScopeQuery() {
    const runtime = yield* createCoreSearchQueryRuntime.pipe(Effect.provideService(CoreSearchProjectionStore, store));
    const failure = yield* Effect.flip(
      runtime.search(
        {
          includeArchived: false,
          moduleId: partyRef.moduleId,
          query: 'acme',
          resourceType: partyRef.resourceType,
          tenantId,
        },
        searchScope(otherTenantId),
      ),
    );
    expect(Schema.is(CoreSearchProjectionUnavailable)(failure)).toBe(true);
  });
});

it.effect('rejects a query whose selected Legal Entity differs from its operational scope', () => {
  const store = makeInMemoryCoreSearchProjectionStore();
  const otherLegalEntityId = '20000000-0000-4000-8000-000000000002';
  const query = {
    includeArchived: false,
    moduleId: 'party.registry',
    query: 'acme',
    resourceType: 'party.registry.counterparty',
    tenantId,
  };
  return Effect.gen(function* rejectForeignLegalEntityQuery() {
    const runtime = yield* createCoreSearchQueryRuntime.pipe(Effect.provideService(CoreSearchProjectionStore, store));
    for (const [input, scope] of [
      [{ ...query, selectedLegalEntityId: otherLegalEntityId }, searchScope(tenantId, legalEntityId)],
    ] as const) {
      const failure = yield* Effect.flip(runtime.search(input, scope));
      expect(Schema.is(CoreSearchProjectionUnavailable)(failure)).toBe(true);
    }
    for (const [input, scope] of [
      [{ ...query, selectedLegalEntityId: legalEntityId }, searchScope(tenantId, legalEntityId)],
      [{ ...query, selectedLegalEntityId: legalEntityId }, searchScope(tenantId)],
      [query, searchScope(tenantId, legalEntityId)],
      [query, searchScope(tenantId)],
    ] as const) {
      expect(yield* runtime.search(input, scope)).toEqual([]);
    }
  });
});

it.effect(
  'Party global candidates remain visible with a selected legal entity without exposing entity documents',
  () => {
    const store = makeInMemoryCoreSearchProjectionStore();
    return Effect.gen(function* globalSearchInSelectedScope() {
      yield* store.apply({ document: party(), kind: 'upsert' }, workerContext());
      yield* store.apply(
        {
          document: {
            ...party(),
            ref: { ...partyRef, resourceId: 'scoped-party' },
            selectedLegalEntityId: legalEntityId,
          },
          kind: 'upsert',
        },
        workerContext(),
      );
      const runtime = yield* createCoreSearchQueryRuntime.pipe(Effect.provideService(CoreSearchProjectionStore, store));
      const query = yield* Schema.decodeEffect(CoreSearchQuerySchema)({
        includeArchived: false,
        moduleId: partyRef.moduleId,
        query: 'acme',
        resourceType: partyRef.resourceType,
        tenantId,
      });
      const scope = searchScope(tenantId, legalEntityId);
      expect((yield* runtime.search(query, scope)).map(({ ref }) => ref.resourceId)).toEqual([partyRef.resourceId]);
      expect((yield* store.queryCandidates(query, scope)).map(({ ref }) => ref.resourceId)).toEqual([
        partyRef.resourceId,
      ]);
    });
  },
);

const assignedPrincipalId = '40000000-0000-4000-8000-00000000000a';
const otherPrincipalId = '40000000-0000-4000-8000-00000000000b';
const otherTeamId = '60000000-0000-4000-8000-000000000001';
const otherAgentId = '70000000-0000-4000-8000-000000000001';

/** Owner predicates as the gate builds them: positive clauses only, never a negation. */
const ownerFilter = {
  all: { groups: [] } satisfies ListAccessPredicate,
  assignedTo: (principalId: string): ListAccessPredicate => ({
    groups: [
      {
        clauses: [
          {
            conditions: [
              { _tag: 'AssignedTo', holder: { _tag: 'Principal', principalId: PrincipalIdSchema.make(principalId) } },
            ],
          },
        ],
      },
    ],
  }),
  assignedToAgent: (agentId: string): ListAccessPredicate => ({
    groups: [
      {
        clauses: [
          { conditions: [{ _tag: 'AssignedTo', holder: { _tag: 'Agent', agentId: AgentIdSchema.make(agentId) } }] },
        ],
      },
    ],
  }),
  recordKeys: (first: string, ...rest: readonly string[]): ListAccessPredicate => ({
    groups: [
      {
        clauses: [
          {
            conditions: [
              {
                _tag: 'RecordKeyIn',
                recordKeys: [RecordKeySchema.make(first), ...rest.map((id) => RecordKeySchema.make(id))],
              },
            ],
          },
        ],
      },
    ],
  }),
  teamMemberOf: (first: string, ...rest: readonly string[]): ListAccessPredicate => ({
    groups: [
      {
        clauses: [
          {
            conditions: [
              {
                _tag: 'TeamMemberOf',
                teamIds: [AccessTeamIdSchema.make(first), ...rest.map((id) => AccessTeamIdSchema.make(id))],
              },
            ],
          },
        ],
      },
    ],
  }),
};

const assignedParty = (resourceId: string, assigned?: string) => {
  const document = { ...party(), ref: { ...partyRef, resourceId } };
  return assigned === undefined ? document : { ...document, assignedPrincipalId: assigned };
};

const partySearchRequest = (query: string) => ({
  includeArchived: false,
  moduleId: partyRef.moduleId,
  query,
  resourceType: partyRef.resourceType,
  tenantId,
});

it.effect('Core Search applies the owner row filter inside the candidate query', () => {
  const store = makeInMemoryCoreSearchProjectionStore();
  const assignedResourceId = '30000000-0000-4000-8000-000000000011';
  const foreignResourceId = '30000000-0000-4000-8000-000000000012';
  const request = {
    includeArchived: false,
    moduleId: partyRef.moduleId,
    query: 'acme',
    resourceType: partyRef.resourceType,
    tenantId,
  };
  return Effect.gen(function* filterCandidatesByListAccess() {
    const runtime = yield* createCoreSearchQueryRuntime.pipe(Effect.provideService(CoreSearchProjectionStore, store));
    yield* store.apply(
      { document: assignedParty(assignedResourceId, assignedPrincipalId), kind: 'upsert' },
      workerContext(),
    );
    yield* store.apply({ document: assignedParty(foreignResourceId), kind: 'upsert' }, workerContext());
    const visible = (authorization: CoreSearchAuthorization) =>
      runtime
        .search(request, searchScope(tenantId), authorization)
        .pipe(Effect.map((hits) => hits.map(({ ref }) => ref.resourceId)));
    // Every row of the scope, one assigned row, one named record.
    expect((yield* visible({ listAccess: ownerFilter.all })).toSorted()).toEqual(
      [assignedResourceId, foreignResourceId].toSorted(),
    );
    expect(yield* visible({ listAccess: ownerFilter.assignedTo(assignedPrincipalId) })).toEqual([assignedResourceId]);
    expect(yield* visible({ listAccess: ownerFilter.recordKeys(foreignResourceId) })).toEqual([foreignResourceId]);
    // Denial stays a denial: no assigned row, and an owner dimension the index cannot project,
    // never widen to "every row".
    expect(yield* visible({ listAccess: ownerFilter.assignedTo(otherPrincipalId) })).toEqual([]);
    expect(yield* visible({ listAccess: ownerFilter.assignedToAgent(otherAgentId) })).toEqual([]);
    expect(yield* visible({ listAccess: ownerFilter.teamMemberOf(otherTeamId) })).toEqual([]);
    // An unavailable projection is a failure, not an empty authorized result.
    const unavailableStore: CoreSearchProjectionStoreService = {
      ...store,
      queryCandidates: () =>
        Effect.fail(
          new CoreSearchProjectionUnavailable({
            code: 'core_search_projection_unavailable',
            reason: 'Projection test store unavailable',
          }),
        ),
    };
    const unavailableRuntime = yield* createCoreSearchQueryRuntime.pipe(
      Effect.provideService(CoreSearchProjectionStore, unavailableStore),
    );
    const failure = yield* Effect.flip(
      unavailableRuntime.search(request, searchScope(tenantId), { listAccess: ownerFilter.all }),
    );
    expect(Schema.is(CoreSearchProjectionUnavailable)(failure)).toBe(true);
  });
});

it.effect('Core Search keeps a denied title out of matching, ordering and result metadata', () => {
  const store = makeInMemoryCoreSearchProjectionStore();
  const firstResourceId = '30000000-0000-4000-8000-000000000021';
  const secondResourceId = '30000000-0000-4000-8000-000000000022';
  return Effect.gen(function* hideDeniedTitle() {
    const runtime = yield* createCoreSearchQueryRuntime.pipe(Effect.provideService(CoreSearchProjectionStore, store));
    // The titles sort opposite to the resource keys, so the order proves which key ordered the hits.
    yield* store.apply(
      {
        document: {
          ...party(),
          ref: { ...partyRef, resourceId: firstResourceId },
          searchableText: ['public-alpha'],
          title: 'Zzz Private Person',
        },
        kind: 'upsert',
      },
      workerContext(),
    );
    yield* store.apply(
      {
        document: {
          ...party(),
          ref: { ...partyRef, resourceId: secondResourceId },
          searchableText: ['public-beta'],
          title: 'Aaa Other Person',
        },
        kind: 'upsert',
      },
      workerContext(),
    );
    const search = (query: string, hiddenTextFields?: readonly CoreSearchTextField[]) =>
      runtime.search(
        partySearchRequest(query),
        searchScope(tenantId),
        hiddenTextFields === undefined ? undefined : { hiddenTextFields },
      );
    const readable = yield* search('private person');
    expect(readable.map(({ ref }) => ref.resourceId)).toEqual([firstResourceId]);
    expect(readable[0]?.title).toBe('Zzz Private Person');
    // A denied title is unguessable: no match, no count and no hit-dependent difference.
    expect(yield* search('private person', ['title'])).toEqual([]);
    expect(yield* search('aaa other', ['title'])).toEqual([]);
    // Readable text still matches, and the hidden title no longer orders the hits.
    const byPublicText = yield* search('public-', ['title']);
    expect(byPublicText.map(({ ref }) => ref.resourceId)).toEqual([firstResourceId, secondResourceId]);
    expect(byPublicText.map(({ title }) => title)).toEqual(['[redacted]', '[redacted]']);
    expect((yield* search('public-')).map(({ ref }) => ref.resourceId)).toEqual([secondResourceId, firstResourceId]);
  });
});

it.effect('Core Search keeps denied searchable and alias text out of matching', () => {
  const store = makeInMemoryCoreSearchProjectionStore();
  return Effect.gen(function* hideDeniedSearchableText() {
    const runtime = yield* createCoreSearchQueryRuntime.pipe(Effect.provideService(CoreSearchProjectionStore, store));
    yield* store.apply(
      {
        document: {
          ...party(),
          aliases: [{ kind: 'resource', ref: aliasRef, searchableText: ['Former Private Name'] }],
          searchableText: ['public-alpha'],
          title: 'Acme, s.r.o.',
        },
        kind: 'upsert',
      },
      workerContext(),
    );
    const search = (query: string, hiddenTextFields?: readonly CoreSearchTextField[]) =>
      runtime.search(
        {
          includeArchived: false,
          moduleId: partyRef.moduleId,
          query,
          resourceType: partyRef.resourceType,
          tenantId,
        },
        searchScope(tenantId),
        hiddenTextFields === undefined ? undefined : { hiddenTextFields },
      );
    const aliasHit = yield* search('former private');
    expect(aliasHit.map(({ matchedRef }) => matchedRef)).toEqual([aliasRef]);
    // The alias name is a personal name too: denying searchable text removes it from the match.
    expect(yield* search('former private', ['searchableText'])).toEqual([]);
    expect(yield* search('public-alpha', ['searchableText'])).toEqual([]);
    // The title stays matchable when only searchable text is denied.
    expect((yield* search('acme', ['searchableText'])).length).toBe(1);
  });
});
