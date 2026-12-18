import { NodeCrypto } from '@effect/platform-node';
import { Effect, Predicate, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { ConstraintError } from 'effect/sql/SqlError';
import { expect, it } from 'effect-rstest';

import { PrincipalIdSchema } from '../../src/access/ids.ts';
import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { coreRelations } from '../../src/db/schema.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import { attestOutboxWorkerHandlerContext } from '../../src/outbox/definition.ts';
import { makeCoreSearchIngestion } from '../../src/search/ingestion.ts';
import { OwnerReadAccess } from '../../src/search/owner-coverage/access.ts';
import type { OwnerReadRow } from '../../src/search/owner-coverage/contract.ts';
import { makeOwnerCoverageReader } from '../../src/search/owner-coverage/runtime.ts';
import type { OwnerReadPageInput } from '../../src/search/owner-coverage/runtime.ts';
import { makePostgresCoreSearchProjectionStore } from '../../src/search/persistence.ts';
import {
  CORE_SEARCH_EMPTY_GENERATION_DIGEST,
  CoreSearchQuerySchema,
  CoreSearchProjectionInvalid,
  CoreSearchProjectionStore,
  createCoreSearchQueryRuntime,
  makeInMemoryCoreSearchProjectionStore,
} from '../../src/search/projection.ts';
import type { CoreSearchProjectionRegistration, CoreSearchTextField } from '../../src/search/projection.ts';
import { makeTestDatabaseFromClient, testDatabaseClients } from '../support/database.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../support/database-identities.ts';
import { assignedOwner } from '../support/search-assigned-owner.ts';
import { installSearchTestAuthority } from '../support/search-authority.ts';

const projection = {
  projectionKey: 'test.items',
  sliceKey: 'store-one/cs',
  writerModuleKey: 'test.discovery',
};
const moduleId = 'test.catalog';
const resourceType = 'test.catalog.item';
const generationKey = '20000000-0000-4000-8000-000000000001';
const CoverageSchema = Schema.Struct({
  basis: Schema.Literal('owner-current'),
  digest: Schema.String,
  documentCount: Schema.Number,
});
const registration: CoreSearchProjectionRegistration = {
  ...projection,
  sources: [
    {
      moduleId,
      resourceType,
    },
  ],
  validateCoverage: (input) =>
    Schema.decodeUnknownEffect(CoverageSchema)(input.coverage).pipe(
      Effect.mapError(
        () =>
          new CoreSearchProjectionInvalid({
            code: 'core_search_projection_invalid',
            reason: 'Missing test-owner evidence',
          }),
      ),
      Effect.flatMap((proof) =>
        proof.digest === input.expectedDigest && proof.documentCount === input.documentCount
          ? Effect.void
          : Effect.fail(
              new CoreSearchProjectionInvalid({
                code: 'core_search_projection_invalid',
                reason: 'Mismatched test-owner evidence',
              }),
            ),
      ),
    ),
  workers: [
    {
      producerModuleKey: moduleId,
      topic: 'test.catalog.changed.v1',
      workerKey: 'test.discovery.project-items',
    },
  ],
};

const fixture = Effect.fn('SearchGenerationsTest.fixture')(function* makeGenerationFixture() {
  const { admin, runtime } = yield* testDatabaseClients;
  yield* installSearchTestAuthority();
  const tenantId = yield* (yield* SecureRandom.SecureRandom).uuidV4();
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* cleanGenerationFixture() {
      yield* admin.unsafe('delete from core.search_projection_invalidations where tenant_id = $1', [tenantId]);
      yield* admin.unsafe('delete from core.search_index_entries where tenant_id = $1', [tenantId]);
      yield* admin.unsafe('delete from core.search_projection_rebuilds where tenant_id = $1', [tenantId]);
      yield* admin.unsafe('delete from core.tenants where tenant_id = $1', [tenantId]);
    }).pipe(Effect.orDie),
  );
  yield* admin.unsafe(
    "insert into core.tenants (tenant_id, slug, name, status, default_locale) values ($1, $2, 'Registered search test', 'active', 'cs')",
    [tenantId, `registered-search-${tenantId}`],
  );
  const executor = yield* makeTestDatabaseFromClient(runtime, coreRelations);
  const store = makePostgresCoreSearchProjectionStore(
    { executor },
    { enrollment: FIXTURE_DATABASE_IDENTITY_ENROLLMENT, registrations: [registration] },
  );
  const context = attestOutboxWorkerHandlerContext({
    attemptNumber: 1,
    claimId: 'claim-1',
    compositionRevision: 'a'.repeat(64),
    consumerModuleKey: projection.writerModuleKey,
    deliveryId: 'delivery-1',
    domainEventId: 'event-1',
    legalEntityScope: 'forbidden',
    messageId: 'message-1',
    producerModuleKey: moduleId,
    tenantId,
    tenantSequenceNo: 1n,
    topic: 'test.catalog.changed.v1',
    workerKey: 'test.discovery.project-items',
  });
  const scope: OperationalScope = {
    ...(yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
      authBindingId: '40000000-0000-4000-8000-000000000009',
      authContextRef: 'better-auth-session:registered-search-test',
      authMethod: 'session',
      principalId: '40000000-0000-4000-8000-000000000008',
      tenantId,
    })),
    correlationId: 'registered-search-test',
  };
  const unit = {
    moduleId,
    projection,
    resourceType,
    tenantId,
  };
  const document = (id: string, title: string) => ({
    aliases: [
      {
        kind: 'resource',
        ref: {
          moduleId,
          resourceId: `${id}-alias`,
          resourceType,
          tenantId,
        },
        searchableText: ['Alias token'],
        temporalSearchableText: [
          {
            validFrom: '2026-01-01T00:00:00Z',
            validTo: '2026-03-01T00:00:00Z',
            value: 'Current alias token',
          },
        ],
      },
    ],
    archived: false,
    facets: [
      {
        key: 'test.colour',
        values: ['blue'],
      },
    ],
    metadata: [],
    projectionVersion: '1',
    ref: {
      moduleId,
      resourceId: id,
      resourceType,
      tenantId,
    },
    searchableText: ['ＦＯＯ', 'Cafe\u0301', 'ΟΣ', 'SKU-ONLY-15000'],
    temporalFacets: [
      {
        key: 'test.colour',
        validFrom: '2026-01-01T00:00:00Z',
        validTo: '2027-01-01T00:00:00Z',
        value: 'red',
      },
    ],
    temporalSearchableText: [
      {
        validFrom: '2026-01-01T00:00:00Z',
        validTo: '2026-03-01T00:00:00Z',
        value: 'Current canonical token',
      },
    ],
    title,
  });
  const query = {
    ...unit,
    effectiveAt: '2026-02-01T00:00:00Z',
    includeArchived: false,
    query: 'foo',
  };
  return {
    admin,
    context,
    document,
    executor,
    query,
    scope,
    store,
    unit,
  };
});

const countAssignedColour = (rows: readonly OwnerReadRow[], colour: string) =>
  rows.filter(({ fields }) => fields.some(({ key, value }) => key === colour && value === true)).length;

const readAssignedOwner = Effect.fn('SearchGenerationsTest.readAssignedOwner')(function* readAssignedOwner({
  admin,
  scope,
}: Effect.Success<ReturnType<typeof fixture>>) {
  return yield* admin.withTransaction(
    Effect.gen(function* assignedSnapshot() {
      const { calls, context, policy, request } = yield* assignedOwner(admin, scope);
      const reader = yield* makeOwnerCoverageReader();
      const read = (input: OwnerReadPageInput, truncate = false) =>
        reader
          .readPage(input)
          .pipe(Effect.provideService(OwnerReadAccess, { calls, context: context(truncate), policy }));
      const early = yield* read(request, true);
      const first = yield* read(request);
      if (first.kind !== 'incomplete' || first.next.kind !== 'continue') {
        return yield* Effect.die('Expected an owner continuation');
      }
      expect(first.rows).toHaveLength(3);
      expect(early).toEqual({ kind: 'incomplete', next: { kind: 'restart' }, rows: first.rows });
      const result = yield* read({ ...request, continuation: first.next.continuation });
      if (result.kind !== 'complete') {
        return yield* Effect.die('Owner did not certify the cumulative set');
      }
      return result.rows;
    }).pipe(Effect.scoped),
  );
});

it.layer(NodeCrypto.layer, {
  excludeTestServices: true,
})('registered Core Search production relation', (suite) => {
  suite.effect('SQL matching/count/keyset preserve normalized, temporal, facet AND and hidden-field semantics', () =>
    Effect.gen(function* verifySearchGenerationScenario1() {
      const { context, document, query, scope, store, unit } = yield* fixture();
      const memory = makeInMemoryCoreSearchProjectionStore([registration]);
      const documents = [
        document('item-a', 'Z private title'),
        {
          ...document('item-b', 'A private title'),
          searchableText: ['Different safe text'],
        },
      ];
      for (const target of [store, memory]) {
        yield* target.rebuildGeneration(
          {
            ...unit,
            expectedActiveRevision: '0',
            expectedInvalidationRevision: '0',
            generationKey,
            kind: 'begin',
            rebuildVersion: '10',
          },
          context,
        );
        const progress = yield* target.rebuildGeneration(
          {
            ...unit,
            documents,
            generationKey,
            kind: 'stage',
            page: 0,
          },
          context,
        );
        yield* target.rebuildGeneration(
          {
            ...unit,
            coverage: {
              basis: 'owner-current',
              digest: progress.digest,
              documentCount: 2,
            },
            expectedActiveRevision: '0',
            expectedDigest: progress.digest,
            expectedDocumentCount: 2,
            expectedInvalidationRevision: '0',
            generationKey,
            kind: 'activate',
          },
          context,
        );
      }
      const postgresRuntime = yield* createCoreSearchQueryRuntime.pipe(
        Effect.provideService(CoreSearchProjectionStore, store),
      );
      const memoryRuntime = yield* createCoreSearchQueryRuntime.pipe(
        Effect.provideService(CoreSearchProjectionStore, memory),
      );
      for (const text of ['foo', 'Café', 'ΟΣ', 'alias token', 'Current canonical token', 'private title']) {
        const hiddenSets: readonly (readonly CoreSearchTextField[])[] = [
          [],
          ['title'],
          ['title', 'searchableText'],
          ['title', 'searchableText', 'temporalSearchableText'],
        ];
        for (const hidden of hiddenSets) {
          const input = {
            pageSize: 1,
            query: {
              ...query,
              facets: [
                {
                  key: 'test.colour',
                  values: ['blue', 'red'],
                },
              ],
              query: text,
            },
          };
          const db = yield* postgresRuntime.searchPage(input, scope, {
            hiddenTextFields: hidden,
          });
          const expected = yield* memoryRuntime.searchPage(input, scope, {
            hiddenTextFields: hidden,
          });
          expect(db.hits).toEqual(expected.hits);
          expect(db.total).toBe(expected.total);
          if (db.next !== undefined) {
            const next = yield* postgresRuntime.searchPage(
              {
                ...input,
                after: db.next,
              },
              scope,
              {
                hiddenTextFields: hidden,
              },
            );
            expect(next.hits).toHaveLength(db.total - 1);
            expect(next.hits[0]?.ref.resourceId).not.toBe(db.hits[0]?.ref.resourceId);
          }
        }
      }
      // ValidTo is exclusive in both SQL and the pre-existing runtime.
      const expired = yield* postgresRuntime.searchPage(
        {
          pageSize: 2,
          query: {
            ...query,
            effectiveAt: '2026-03-01T00:00:00Z',
            query: 'Current canonical token',
          },
        },
        scope,
      );
      expect(expired.total).toBe(0);
    }),
  );

  suite.effect('J9-OWNER-SET: SQL keysets, totals and colours match the independent assigned owner set', () =>
    Effect.gen(function* verifyFilteredGenerationPages() {
      const setup = yield* fixture();
      const { context, document, query, scope, store, unit } = setup;
      const assignedRows = yield* readAssignedOwner(setup);
      const principalId = PrincipalIdSchema.make(scope.principalId);
      const assigned = (id: string, title: string) => ({ ...document(id, title), assignedPrincipalId: principalId });
      const documents = [
        { ...assigned('item-z', 'Gamma'), temporalFacets: [] },
        document('unassigned-first', 'Aardvark'),
        { ...assigned('item-c', 'Beta'), facets: [] },
        assigned('item-d', 'Beta'),
        { ...assigned('item-b', 'Beta'), temporalFacets: [] },
        assigned('item-x', 'Alpha'),
        { ...document('other-assignee', 'Zulu'), assignedPrincipalId: '40000000-0000-4000-8000-000000000010' },
      ];
      const revisions = { expectedActiveRevision: '0', expectedInvalidationRevision: '0' };
      yield* store.rebuildGeneration(
        { ...unit, ...revisions, generationKey, kind: 'begin', rebuildVersion: '10' },
        context,
      );
      const progress = yield* store.rebuildGeneration(
        { ...unit, documents, generationKey, kind: 'stage', page: 0 },
        context,
      );
      yield* store.rebuildGeneration(
        {
          ...unit,
          ...revisions,
          coverage: { basis: 'owner-current', digest: progress.digest, documentCount: documents.length },
          expectedDigest: progress.digest,
          expectedDocumentCount: documents.length,
          generationKey,
          kind: 'activate',
        },
        context,
      );
      const runtime = yield* createCoreSearchQueryRuntime.pipe(Effect.provideService(CoreSearchProjectionStore, store));
      const blue = { key: 'test.colour', value: 'blue' };
      const red = { key: 'test.colour', value: 'red' };
      const input = { countFacets: [blue, red], pageSize: 2, query };
      const unrestricted = yield* runtime.searchPage({ ...input, pageSize: documents.length }, scope);
      expect(unrestricted.hits.map(({ ref }) => ref.resourceId)).toEqual([
        'unassigned-first',
        'item-x',
        'item-b',
        'item-c',
        'item-d',
        'item-z',
        'other-assignee',
      ]);
      const holder = { _tag: 'Principal', principalId } as const;
      const expected = assignedRows.map(({ ref }) => ref);
      expect(expected).toEqual(
        ['item-x', 'item-b', 'item-c', 'item-d', 'item-z'].map((resourceId) => ({
          moduleId,
          resourceId,
          resourceType,
          tenantId: unit.tenantId,
        })),
      );
      const counts = input.countFacets.map((facet) => ({
        ...facet,
        count: countAssignedColour(assignedRows, facet.value),
      }));
      expect(counts).toEqual([
        { ...blue, count: 4 },
        { ...red, count: 3 },
      ]);
      const fixtureRecordRefs: string[] = [];
      let pageCount = 0;
      let after: typeof unrestricted.next;
      for (let offset = 0; offset < expected.length; offset += input.pageSize) {
        const page: typeof unrestricted = yield* runtime.searchPage(
          after === undefined ? input : { ...input, after },
          scope,
          {
            listAccess: { groups: [{ clauses: [{ conditions: [{ _tag: 'AssignedTo', holder }] }] }] },
          },
        );
        expect(page.total).toBe(expected.length);
        expect(page.facetCounts).toEqual(counts);
        expect(page.hits.map(({ ref }) => ref)).toEqual(expected.slice(offset, offset + input.pageSize));
        expect(page.next === undefined).toBe(offset + input.pageSize >= expected.length);
        fixtureRecordRefs.push(...page.hits.map(({ ref }) => ref.resourceId));
        pageCount += 1;
        after = page.next;
      }
      yield* Effect.logInfo({
        event: 'search.generations.assigned-owner-set',
        facetCount: counts.length,
        fixtureRecordRefs,
        ownerSet: {
          blue: countAssignedColour(assignedRows, blue.value),
          red: countAssignedColour(assignedRows, red.value),
        },
        pageCount,
        total: expected.length,
      });
    }),
  );

  suite.effect(
    'exact lookup reaches beyond a broad 15000-row scope; failed mutations keep known invalidations across store restart',
    () =>
      Effect.gen(function* verifySearchGenerationScenario2() {
        const { admin, context, document, executor, query, scope, store, unit } = yield* fixture();
        yield* store.rebuildGeneration(
          {
            ...unit,
            expectedActiveRevision: '0',
            expectedInvalidationRevision: '0',
            generationKey,
            kind: 'begin',
            rebuildVersion: '10',
          },
          context,
        );
        const progress = yield* store.rebuildGeneration(
          {
            ...unit,
            documents: [{ ...document('last-match', 'ZZZ exact match'), sourceRevision: '14' }],
            generationKey,
            kind: 'stage',
            page: 0,
          },
          context,
        );
        yield* store.rebuildGeneration(
          {
            ...unit,
            coverage: {
              basis: 'owner-current',
              digest: progress.digest,
              documentCount: 1,
            },
            expectedActiveRevision: '0',
            expectedDigest: progress.digest,
            expectedDocumentCount: 1,
            expectedInvalidationRevision: '0',
            generationKey,
            kind: 'activate',
          },
          context,
        );
        // Capacity fixture only: these rows do not claim owner coverage or benchmark a rebuild.
        // The real runtime still performs matching/count/keyset over all 15_001 authorized rows.
        yield* admin.unsafe(
          `insert into core.search_index_entries
      (tenant_id, source_module_key, source_resource_type, source_resource_id, writer_module_key, projection_key, slice_key, generation_key,
       title, body_text, facets_json, projection_version)
      select $1, $2, $3, 'noise-' || n::text, $4, $5, $6, $7, 'AAA unrelated', 'unrelated',
        '{"schemaVersion":"1","archived":false,"facets":[],"metadata":[],"sourceSearchableText":["unrelated"],"normalizedText":{"title":"aaa unrelated","searchableText":["unrelated"],"temporalSearchableText":[],"aliases":[]},"lexicalTextV1":{"title":" 616161 756e72656c61746564 ","searchableText":[" 756e72656c61746564 "],"temporalSearchableText":[],"aliases":[]}}'::jsonb, 1
      from generate_series(1,15000) as n`,
          [
            unit.tenantId,
            moduleId,
            resourceType,
            projection.writerModuleKey,
            projection.projectionKey,
            projection.sliceKey,
            generationKey,
          ],
        );
        const runtime = yield* createCoreSearchQueryRuntime.pipe(
          Effect.provideService(CoreSearchProjectionStore, store),
        );
        const exact = yield* runtime.searchPage(
          {
            pageSize: 1,
            query: {
              ...query,
              query: 'SKU-ONLY-15000',
            },
          },
          scope,
        );
        expect(exact.total).toBe(1);
        expect(exact.hits[0]?.ref.resourceId).toBe('last-match');
        const browse = yield* runtime.searchPage(
          {
            pageSize: 2,
            query: {
              ...query,
              mode: 'browse',
              query: '',
            },
          },
          scope,
        );
        expect(browse.total).toBe(15_001);
        const lexicalRequest = {
          countFacets: [{ key: 'test.colour', value: 'blue' }],
          lexicalSlots: [
            {
              alternatives: [
                { kind: 'token', text: 'exact' },
                { kind: 'token', text: 'aaa' },
              ],
              id: 'label',
            },
            {
              alternatives: [
                { kind: 'token', text: 'unrelated' },
                { kind: 'token', text: 'SKU-ONLY-15000' },
              ],
              id: 'body',
            },
          ],
          pageSize: 1,
          query: { ...query, query: 'exact unrelated' },
        };
        const lexical = yield* runtime.searchPage(lexicalRequest, scope);
        expect(lexical.total).toBe(15_001);
        expect(lexical.hits.map(({ ref }) => ref.resourceId)).toEqual(['noise-1']);
        expect(lexical.facetCounts).toEqual([{ count: 1, key: 'test.colour', value: 'blue' }]);
        expect(lexical.next).toBeDefined();
        const nextLexical = yield* runtime.searchPage({ ...lexicalRequest, after: lexical.next }, scope);
        expect(nextLexical.total).toBe(15_001);
        expect(nextLexical.facetCounts).toEqual(lexical.facetCounts);
        expect(nextLexical.hits.map(({ ref }) => ref.resourceId)).toEqual(['noise-10']);
        expect((yield* runtime.searchPage(lexicalRequest, scope, { hiddenTextFields: ['title'] })).total).toBe(0);
        const titleRequest = {
          lexicalSlots: [{ alternatives: [{ kind: 'token', text: 'exact' }], id: 'label' }],
          pageSize: 1,
          query: { ...query, query: 'exact' },
        };
        const titleEvidence = [{ resourceId: 'last-match', sourceRevision: '14', title: 'ZZZ exact match' }];
        const titleOnly = yield* runtime.searchPage(titleRequest, scope, { titleEvidence });
        expect(titleOnly.total).toBe(1);
        expect(titleOnly.hits.map(({ ref, sourceRevision }) => [ref.resourceId, sourceRevision])).toEqual([
          ['last-match', '14'],
        ]);
        const requiredStore = makePostgresCoreSearchProjectionStore(
          { executor },
          {
            enrollment: FIXTURE_DATABASE_IDENTITY_ENROLLMENT,
            registrations: [{ ...registration, requiresTitleEvidence: true }],
          },
        );
        const requiredRuntime = yield* createCoreSearchQueryRuntime.pipe(
          Effect.provideService(CoreSearchProjectionStore, requiredStore),
        );
        expect((yield* requiredStore.readGenerationForWorker(unit, context)).activeGenerationKey).toBe(generationKey);
        const copiedContext = yield* Effect.flip(requiredStore.readGenerationForWorker(unit, { ...context }));
        expect(Predicate.isTagged(copiedContext, 'CoreSearchProjectionInvalid')).toBe(true);
        const noTitleEvidence = yield* Effect.flip(requiredRuntime.searchPage(titleRequest, scope));
        expect(Predicate.isTagged(noTitleEvidence, 'CoreSearchProjectionUnavailable')).toBe(true);
        expect((yield* requiredRuntime.searchPage(titleRequest, scope, { titleEvidence })).total).toBe(1);
        const staleTitle = yield* Effect.flip(
          runtime.searchPage(titleRequest, scope, {
            titleEvidence: [{ resourceId: 'last-match', sourceRevision: '15', title: 'ZZZ exact match' }],
          }),
        );
        expect(Predicate.isTagged(staleTitle, 'CoreSearchProjectionUnavailable')).toBe(true);
        yield* admin.unsafe(
          "update core.search_index_entries set facets_json = facets_json - 'lexicalTextV1' where tenant_id = $1 and source_resource_id = 'noise-15000'",
          [unit.tenantId],
        );
        const unmigrated = yield* Effect.flip(runtime.searchPage(lexicalRequest, scope));
        expect(Predicate.isTagged(unmigrated, 'CoreSearchProjectionUnavailable')).toBe(true);
        const bad = {
          ...document('last-match', 'x'.repeat(301)),
          facets: [
            {
              key: 'test.colour',
              values: ['blue'],
            },
            {
              key: 'test.colour',
              values: ['red'],
            },
          ],
          projectionVersion: '11',
        };
        const failed = yield* Effect.flip(
          store.applyChange(
            {
              changeKey: 'known-change-1',
              mutation: {
                document: bad,
                kind: 'upsert',
                projection,
              },
            },
            context,
          ),
        );
        expect(Predicate.isTagged(failed, 'CoreSearchProjectionInvalid')).toBe(true);
        const restarted = makePostgresCoreSearchProjectionStore(
          { executor },
          { enrollment: FIXTURE_DATABASE_IDENTITY_ENROLLMENT, registrations: [registration] },
        );
        const restartedRuntime = yield* createCoreSearchQueryRuntime.pipe(
          Effect.provideService(CoreSearchProjectionStore, restarted),
        );
        expect(
          Predicate.isTagged(
            yield* Effect.flip(
              restartedRuntime.searchPage(
                {
                  pageSize: 2,
                  query,
                },
                scope,
              ),
            ),
            'CoreSearchProjectionUnavailable',
          ),
        ).toBe(true);
        const before = yield* restarted.readGeneration(unit, scope);
        expect(before.invalidationRevision).toBe('1');
        yield* restarted.invalidate(
          {
            ...unit,
            changeKey: 'known-change-2',
          },
          context,
        );
        const late = yield* Effect.flip(
          restarted.checkpoint(
            {
              ...unit,
              coverage: {
                basis: 'owner-current',
                digest: progress.digest,
                documentCount: 15_001,
              },
              expectedActiveRevision: before.activeRevision,
              expectedInvalidationRevision: '1',
            },
            context,
          ),
        );
        expect(Predicate.isTagged(late, 'CoreSearchProjectionInvalid')).toBe(true);
        expect((yield* restarted.readGeneration(unit, scope)).coveredInvalidationRevision).toBe('0');
      }),
  );
  suite.effect('registered ingestion commits the identity fence before rejecting a 301-character title', () =>
    Effect.gen(function* verifyIngestionMalformedBodyFence() {
      const { context, document, executor, query, scope, store, unit } = yield* fixture();
      yield* store.rebuildGeneration(
        {
          ...unit,
          expectedActiveRevision: '0',
          expectedInvalidationRevision: '0',
          generationKey,
          kind: 'begin',
          rebuildVersion: '10',
        },
        context,
      );
      const progress = yield* store.rebuildGeneration(
        {
          ...unit,
          documents: [document('item-1', 'Covered old document')],
          generationKey,
          kind: 'stage',
          page: 0,
        },
        context,
      );
      yield* store.rebuildGeneration(
        {
          ...unit,
          coverage: {
            basis: 'owner-current',
            digest: progress.digest,
            documentCount: 1,
          },
          expectedActiveRevision: '0',
          expectedDigest: progress.digest,
          expectedDocumentCount: 1,
          expectedInvalidationRevision: '0',
          generationKey,
          kind: 'activate',
        },
        context,
      );
      const runtime = yield* createCoreSearchQueryRuntime.pipe(Effect.provideService(CoreSearchProjectionStore, store));
      expect(
        (yield* runtime.searchPage(
          {
            pageSize: 1,
            query,
          },
          scope,
        )).total,
      ).toBe(1);
      const ingestion = makeCoreSearchIngestion(store, [
        {
          consumerModuleKey: projection.writerModuleKey,
          producerModuleKey: moduleId,
          topic: 'test.catalog.changed.v1',
          workerKey: 'test.discovery.project-items',
        },
      ]);
      const failure = yield* Effect.flip(
        ingestion.ingest(
          {
            consumerModuleKey: projection.writerModuleKey,
            mutation: {
              document: {
                ...document('item-1', 'x'.repeat(301)),
                projectionVersion: '11',
              },
              kind: 'upsert',
              projection,
            },
            producerModuleKey: moduleId,
            projectionVersion: '11',
            tenantId: unit.tenantId,
            topic: 'test.catalog.changed.v1',
            workerKey: 'test.discovery.project-items',
          },
          context,
        ),
      );
      expect(Predicate.isTagged(failure, 'CoreSearchProjectionInvalid')).toBe(true);
      const restarted = makePostgresCoreSearchProjectionStore(
        { executor },
        { enrollment: FIXTURE_DATABASE_IDENTITY_ENROLLMENT, registrations: [registration] },
      );
      const state = yield* restarted.readGeneration(unit, scope);
      expect(state.invalidationRevision).toBe('1');
      expect(state.coveredInvalidationRevision).toBe('0');
      expect(state.latestProjectionVersion).toBe('10');
      const restartedRuntime = yield* createCoreSearchQueryRuntime.pipe(
        Effect.provideService(CoreSearchProjectionStore, restarted),
      );
      expect(
        Predicate.isTagged(
          yield* Effect.flip(
            restartedRuntime.searchPage(
              {
                pageSize: 1,
                query,
              },
              scope,
            ),
          ),
          'CoreSearchProjectionUnavailable',
        ),
      ).toBe(true);
    }),
  );

  suite.effect('outer rollback cannot erase a fence acknowledged by registered worker ingress', () =>
    Effect.gen(function* verifyTopLevelFenceOwnership() {
      const { context, document, executor, scope, store, unit } = yield* fixture();
      const malformed = yield* Effect.flip(
        store.applyChange(
          {
            changeKey: 'durable-before-outer',
            mutation: { document: { ...document('item-1', 'x'.repeat(301)) }, kind: 'upsert', projection },
          },
          context,
        ),
      );
      expect(Predicate.isTagged(malformed, 'CoreSearchProjectionInvalid')).toBe(true);
      let acknowledgedNestedFence = false;
      const acknowledgeNestedFence = Effect.sync(() => {
        acknowledgedNestedFence = true;
      });
      const failure = yield* Effect.flip(
        executor.transaction(() =>
          store
            .applyChange(
              {
                changeKey: 'unsafe-nested-fence',
                mutation: { document: document('item-1', 'Visible'), kind: 'upsert', projection },
              },
              context,
            )
            .pipe(
              Effect.andThen(acknowledgeNestedFence),
              Effect.andThen(
                Effect.fail(
                  new CoreSearchProjectionInvalid({
                    code: 'core_search_projection_invalid',
                    reason: 'Force outer rollback',
                  }),
                ),
              ),
            ),
        ),
      );
      expect(Predicate.isTagged(failure, 'CoreSearchProjectionUnavailable')).toBe(true);
      expect(acknowledgedNestedFence).toBe(false);
      const state = yield* store.readGeneration(unit, scope);
      expect(state.invalidationRevision).toBe('1');
      expect(state.activeRevision).toBe('0');
      const readFailure = yield* Effect.flip(executor.transaction(() => store.readGeneration(unit, scope)));
      expect(Predicate.isTagged(readFailure, 'CoreSearchProjectionUnavailable')).toBe(true);
    }),
  );

  suite.effect('uncloneable authenticated content leaves a committed fence after store reconstruction', () =>
    Effect.gen(function* verifyUncloneableBodyDurability() {
      const { context, document, executor, scope, store, unit } = yield* fixture();
      const failure = yield* Effect.flip(
        store.applyChange(
          {
            changeKey: 'uncloneable-body',
            mutation: {
              document: { ...document('item-1', 'Visible'), title: () => 'not transport data' },
              kind: 'upsert',
              projection,
            },
          },
          context,
        ),
      );
      expect(Predicate.isTagged(failure, 'CoreSearchProjectionInvalid')).toBe(true);
      const restarted = makePostgresCoreSearchProjectionStore(
        { executor },
        { enrollment: FIXTURE_DATABASE_IDENTITY_ENROLLMENT, registrations: [registration] },
      );
      const state = yield* restarted.readGeneration(unit, scope);
      expect(state.invalidationRevision).toBe('1');
      expect(state.activeRevision).toBe('0');
    }),
  );

  suite.effect('missing-unit checkpoints have identical SQL and memory preconditions', () =>
    Effect.gen(function* verifyMissingCheckpointParity() {
      const { context, scope, store, unit } = yield* fixture();
      const memory = makeInMemoryCoreSearchProjectionStore([registration]);
      for (const target of [store, memory]) {
        const failure = yield* Effect.flip(
          target.checkpoint(
            {
              ...unit,
              coverage: { basis: 'owner-current', digest: CORE_SEARCH_EMPTY_GENERATION_DIGEST, documentCount: 0 },
              expectedActiveRevision: '0',
              expectedInvalidationRevision: '0',
            },
            context,
          ),
        );
        expect(Predicate.isTagged(failure, 'CoreSearchProjectionInvalid')).toBe(true);
        expect((yield* target.readGeneration(unit, scope)).coverageVerified).toBe(false);
      }
    }),
  );

  suite.effect('storage constraints reject invalid titles and admitted corruption fails as typed unavailable', () =>
    Effect.gen(function* verifyCorruptProjectionBoundary() {
      const { admin, context, document, query, scope, store, unit } = yield* fixture();
      yield* store.applyChange(
        {
          changeKey: 'good-before-corruption',
          mutation: { document: document('item-1', 'Visible'), kind: 'upsert', projection },
        },
        context,
      );
      yield* store.checkpoint(
        {
          ...unit,
          coverage: { basis: 'owner-current', digest: CORE_SEARCH_EMPTY_GENERATION_DIGEST, documentCount: 1 },
          expectedActiveRevision: '1',
          expectedInvalidationRevision: '1',
        },
        context,
      );
      const decodedQuery = yield* Schema.decodeUnknownEffect(CoreSearchQuerySchema)(query);
      const candidates = yield* store.queryCandidates(decodedQuery, scope);
      expect(candidates.map(({ ref }) => ref.resourceId)).toEqual(['item-1']);
      // Remove a required decoder field, not archived or normalizedText: corrupt rows must
      // still match the unchanged SQL predicates to exercise the typed storage boundary.
      const corruptedPayload = yield* admin.unsafe<{
        archived: boolean;
        hasSchemaVersion: boolean;
        resourceId: string;
      }>(
        `update core.search_index_entries set facets_json = facets_json - 'schemaVersion'
         where tenant_id = $1 and source_resource_id = $2
         returning (facets_json->>'archived')::boolean as archived,
           facets_json ? 'schemaVersion' as "hasSchemaVersion", source_resource_id as "resourceId"`,
        [unit.tenantId, 'item-1'],
      );
      expect(corruptedPayload).toEqual([{ archived: false, hasSchemaVersion: false, resourceId: 'item-1' }]);
      const payloadFailure = yield* Effect.flip(store.queryCandidates(decodedQuery, scope));
      expect(Predicate.isTagged(payloadFailure, 'CoreSearchProjectionUnavailable')).toBe(true);
      // Restore valid payload through a newer technical version, then corrupt a non-JSON row field.
      yield* store.applyChange(
        {
          changeKey: 'restore-corruption',
          mutation: {
            document: { ...document('item-1', 'Visible'), projectionVersion: '2' },
            kind: 'upsert',
            projection,
          },
        },
        context,
      );
      yield* store.checkpoint(
        {
          ...unit,
          coverage: { basis: 'owner-current', digest: CORE_SEARCH_EMPTY_GENERATION_DIGEST, documentCount: 1 },
          expectedActiveRevision: '2',
          expectedInvalidationRevision: '2',
        },
        context,
      );
      const restored = yield* store.queryCandidates(decodedQuery, scope);
      expect(restored.map(({ ref }) => ref.resourceId)).toEqual(['item-1']);
      // The physical document check rejects oversized live titles before they can be stored.
      const titleFailure = yield* Effect.flip(
        admin.unsafe(
          'update core.search_index_entries set title = $1 where tenant_id = $2 and source_resource_id = $3',
          ['x'.repeat(301), unit.tenantId, 'item-1'],
        ),
      );
      expect(Schema.is(ConstraintError)(titleFailure.reason)).toBe(true);
      const constraint = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ code: Schema.String, constraint: Schema.String }),
      )(titleFailure.reason.cause);
      expect(constraint).toEqual({ code: '23514', constraint: 'core_search_index_entries_document_ck' });
      expect(yield* store.queryCandidates(decodedQuery, scope)).toEqual(restored);
      // PostgreSQL has no source_resource_id length check, but ResourceRef limits it to
      // 300 characters. This candidate query does not filter by resource ID.
      const corruptedRow = yield* admin.unsafe<{ resourceIdLength: number; title: string }>(
        `update core.search_index_entries set source_resource_id = $1
         where tenant_id = $2 and source_resource_id = $3
         returning length(source_resource_id) as "resourceIdLength", title`,
        ['x'.repeat(301), unit.tenantId, 'item-1'],
      );
      expect(corruptedRow).toEqual([{ resourceIdLength: 301, title: 'Visible' }]);
      const rowFailure = yield* Effect.flip(store.queryCandidates(decodedQuery, scope));
      expect(Predicate.isTagged(rowFailure, 'CoreSearchProjectionUnavailable')).toBe(true);
    }),
  );

  suite.effect('an incompatible persisted replacement fingerprint is never silently reinterpreted', () =>
    Effect.gen(function* verifyPersistedFingerprintMismatch() {
      const { admin, context, document, store, unit } = yield* fixture();
      const owner = attestOutboxWorkerHandlerContext({ ...context, consumerModuleKey: unit.moduleId });
      const replacement = {
        documents: [document('é', 'Visible'), document('e\u0301', 'Visible')],
        moduleId: unit.moduleId,
        rebuildVersion: '10',
        resourceType: unit.resourceType,
        tenantId: unit.tenantId,
      };
      yield* store.replace(replacement, owner);
      // Represents a persisted digest from another ordering contract. Never rewrite it on retry.
      const priorFingerprint = '0'.repeat(64);
      yield* admin.unsafe('update core.search_projection_rebuilds set fingerprint = $1 where tenant_id = $2', [
        priorFingerprint,
        unit.tenantId,
      ]);
      const failure = yield* Effect.flip(store.replace(replacement, owner));
      expect(Predicate.isTagged(failure, 'CoreSearchProjectionInvalid')).toBe(true);
      const [persisted] = yield* admin.unsafe<{ fingerprint: string }>(
        'select fingerprint from core.search_projection_rebuilds where tenant_id = $1',
        [unit.tenantId],
      );
      expect(persisted?.fingerprint).toBe(priorFingerprint);
      yield* store.replace({ ...replacement, rebuildVersion: '11' }, owner);
    }),
  );
});
