import {
  TrustedPrincipalContextSchema,
  defineDatabaseIdentityEnrollment,
  loadDatabaseConnectionPair,
} from '@app/core-runtime';
import type { CoreSearchStructuredBinding, OperationalScope } from '@app/core-runtime';
import type { ListAccessPredicate } from '@app/core-runtime/access/decision/list-access';
import { PrincipalIdSchema } from '@app/core-runtime/access/ids';
import { projectOntosStaffSearchRegistrations } from '@app/core-runtime/modules/manifest';
import {
  CORE_SEARCH_STAFF_NO_EPOCH,
  CoreSearchStaffWriters,
  coreSearchStaffRegistrationFingerprint,
} from '@app/core-runtime/search/foundation/contracts';
import type {
  CoreSearchStaffAuthorization,
  CoreSearchStaffUnitRegistration,
} from '@app/core-runtime/search/foundation/contracts';
import { LexicalScopeSchema } from '@app/core-runtime/search/lexical/contracts';
import type { LexicalRequestInput } from '@app/core-runtime/search/lexical/contracts';
import {
  CoreSearchProjectionUnitSchema,
  CoreSearchStructuredProfileSchema,
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
} from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredPage } from '@app/core-runtime/search/structured/contracts';
import { makeInMemoryCoreSearchStaffCorpus } from '@app/core-runtime/search/structured/in-memory';
import type { InMemoryCoreSearchStaffCorpus } from '@app/core-runtime/search/structured/in-memory';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { NodeCrypto } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { and, eq } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Effect, Redacted, Schema, Struct } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { SalesInsightsStateSchema } from '../../shared/apis/records.ts';
import type { SalesInsightsState } from '../../shared/apis/records.ts';
import { salesInsightsRelations, salesInsightsStates } from '../../src/database/schema.ts';
import { metricStaffIndexUnit } from '../../src/search/metric.staff-index.ts';
import { writeMetricStaffEntries } from '../../src/services/metric-staff-index.service.ts';
import { salesInsightsManifest } from '../../vertical.manifest.ts';

/*
 * The Metric unit of the OntOS Search staff corpus on real PostgreSQL: each Sales Insights document revision is
 * written by the runtime role in its company-scoped transaction, and the Metric entries are written in that
 * transaction from the document as stored. The staff corpus is Core's in-memory corpus (the oracle of the Core definer routines, whose
 * PostgreSQL behaviour Core tests), admitting exactly the manifest's units. A caller with the Metric read finds the
 * Metric right after the write; an owner-only caller finds only its own Metrics, a caller without the unit finds
 * nothing, and the hidden Metrics are never counted.
 */

const registrations = projectOntosStaffSearchRegistrations(salesInsightsManifest) ?? [];
const registration = registrations.find(({ unit }) => unit.resourceType === metricStaffIndexUnit.resourceType);
const ENROLLMENT = defineDatabaseIdentityEnrollment([]);

const profile = Schema.decodeSync(CoreSearchStructuredProfileSchema)({
  analyzer: { kind: 'none' },
  exactTitle: true,
  formatVersion: 2,
  language: 'cs',
  metrics: [],
  roles: [
    { key: 'title', typo: true, weightClass: 'A' },
    { key: 'secondary', typo: true, weightClass: 'B' },
    { key: 'body', typo: false, weightClass: 'C' },
  ],
});
const profileFingerprint = coreSearchStructuredProfileFingerprint(profile);
const corpusOf = (tenantId: string) =>
  ({
    moduleId: 'ontos-search',
    projection: { projectionKey: 'ontos-search.staff', sliceKey: 'corpus-1', writerModuleKey: 'ontos-search' },
    resourceType: 'ontos-search.entry',
    tenantId,
  }) as const;
const lexicalScopeOf = (tenantId: string) =>
  ({ actualLanguage: 'cs', consumer: 'ontos-search', consumerScope: 'staff-corpus', tenantId }) as const;

/** Core's staff corpus of one tenant with the module's units, the unit serving its first epoch. */
const servingCorpus = Effect.fn('MetricStaffSearchPostgres.corpus')(function* servingCorpus(scope: OperationalScope) {
  const lexicalScope = Schema.decodeSync(LexicalScopeSchema)(lexicalScopeOf(scope.tenantId));
  const binding: CoreSearchStructuredBinding = {
    fingerprint: profileFingerprint,
    lexicalScope,
    profile,
    slicePin: coreSearchStableJson(lexicalScope),
  };
  const corpus = yield* makeInMemoryCoreSearchStaffCorpus({
    binding,
    corpus: Schema.decodeSync(CoreSearchProjectionUnitSchema)(corpusOf(scope.tenantId)),
    units: registrations,
  });
  const writer = corpus.writer(metricStaffIndexUnit.writerModuleKey);
  // A staff epoch changes tenant-wide, never in a company's scope.
  const tenantWide = Struct.omit(scope, ['legalEntityId']);
  const opened = yield* writer.changeEpoch({ kind: 'begin-first', unit: metricStaffIndexUnit }, tenantWide);
  yield* writer.changeEpoch(
    {
      expectedEpoch: CORE_SEARCH_STAFF_NO_EPOCH,
      kind: 'flip',
      nextEpoch: opened.buildingEpoch ?? '',
      unit: metricStaffIndexUnit,
    },
    tenantWide,
  );
  return corpus;
});

/** The caller's authorization: the Metric unit in the company under `predicate`, or no unit at all. */
const authorizationOf = (
  unitRegistration: CoreSearchStaffUnitRegistration | undefined,
  legalEntityId: string,
  predicate?: ListAccessPredicate,
): CoreSearchStaffAuthorization => ({
  units:
    unitRegistration === undefined || predicate === undefined
      ? []
      : [
          {
            hiddenTitle: false,
            hiddenWeightClasses: [],
            legalEntityIds: [legalEntityId],
            predicate,
            registrationFingerprint: coreSearchStaffRegistrationFingerprint(unitRegistration, profileFingerprint),
            tenantWide: false,
            unit: metricStaffIndexUnit,
          },
        ],
});

const hitsOf = (page: CoreSearchStructuredPage) => ({
  ids: page.hits.map(({ document }) => document.ref.resourceId).toSorted(),
  total: page.total,
});

/** One staff text query of the corpus for the caller `authorization`. */
const searchAs = (
  corpus: InMemoryCoreSearchStaffCorpus,
  scope: OperationalScope,
  authorization: CoreSearchStaffAuthorization,
  text: string,
) =>
  corpus
    .queryPage(
      {
        binding: 'metric-staff-search-postgres',
        counts: [],
        filters: [],
        include: { matchedMembers: 0, total: true },
        lexical: {
          query: text,
          request: {
            policy: { morphology: { kind: 'disabled' }, prefix: false, synonyms: false, typo: { kind: 'disabled' } },
            rules: [],
            scope: lexicalScopeOf(scope.tenantId),
            slots: [{ alternatives: [{ kind: 'token', text }], id: 'slot-0' }],
          } satisfies LexicalRequestInput,
        },
        order: { kind: 'name' },
        pageSize: 10,
        profileFingerprint,
        unit: corpusOf(scope.tenantId),
      },
      authorization,
      scope,
    )
    .pipe(Effect.map(hitsOf));

/** The Sales Insights documents on the runtime role. */
const openDocuments = Effect.fn('MetricStaffSearchPostgres.documents')(function* openDocuments() {
  const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
  const reactivity = yield* Reactivity.make;
  const client = yield* PgClient.make({ url: Redacted.make(connections.runtime.connectionString) }).pipe(
    Effect.provideService(Reactivity.Reactivity, reactivity),
  );
  return yield* makeWithDefaults({ relations: salesInsightsRelations }).pipe(
    Effect.provideService(PgClient.PgClient, client),
  );
});
type Documents = Effect.Success<ReturnType<typeof openDocuments>>;

const companyOf = (scope: OperationalScope) =>
  and(
    eq(salesInsightsStates.tenantId, scope.tenantId),
    eq(salesInsightsStates.legalEntityId, scope.legalEntityId ?? scope.tenantId),
  );

/** Stores revision `revision` of the company's document and writes its changed entries in that same transaction. */
const commitRevision = (
  documents: Documents,
  corpus: InMemoryCoreSearchStaffCorpus,
  scope: OperationalScope,
  documentsOf: { readonly next: SalesInsightsState; readonly previous: SalesInsightsState },
  revision: number,
) =>
  documents
    .transaction((raw) =>
      Effect.gen(function* commitDocument() {
        const transaction = yield* installOperationalScope(raw, scope, ENROLLMENT);
        const state = yield* Schema.encodeEffect(SalesInsightsStateSchema)(documentsOf.next);
        const legalEntityId = scope.legalEntityId ?? '';
        yield* revision === 1
          ? transaction.insert(salesInsightsStates).values({ legalEntityId, revision, state, tenantId: scope.tenantId })
          : transaction.update(salesInsightsStates).set({ revision, state }).where(companyOf(scope));
        const [stored] = yield* transaction.select().from(salesInsightsStates).where(companyOf(scope));
        const decoded = yield* Schema.decodeUnknownEffect(SalesInsightsStateSchema)(stored?.state);
        yield* writeMetricStaffEntries(transaction, scope, legalEntityId, documentsOf.previous, decoded, revision);
      }),
    )
    .pipe(
      Effect.provideService(CoreSearchStaffWriters, {
        forTransaction: () => Effect.succeed(corpus.writer(metricStaffIndexUnit.writerModuleKey)),
      }),
    );

const removeDocument = (documents: Documents, scope: OperationalScope) =>
  documents.transaction((raw) =>
    installOperationalScope(raw, scope, ENROLLMENT).pipe(
      Effect.flatMap((transaction) => transaction.delete(salesInsightsStates).where(companyOf(scope))),
    ),
  );

/** A document of Metrics, as `[resourceId, owner Principal, title]`. */
const documentOf = (scope: OperationalScope, metrics: readonly (readonly [string, string, string])[]) => {
  const { tenantId } = scope;
  const collectionRef = {
    moduleId: 'demo.sales-insights',
    resourceId: `metrics-${scope.legalEntityId ?? ''}`,
    resourceType: 'demo.sales-insights.metric-collection',
    tenantId,
  };
  return Schema.decodeUnknownSync(SalesInsightsStateSchema)({
    collection: {
      properties: {
        dueDate: { locked: true, type: 'DATE' },
        ownerPrincipalRef: { locked: true, type: 'PRINCIPAL' },
        status: { groups: ['NOT_STARTED', 'IN_PROGRESS', 'DONE'], locked: true, type: 'STATUS' },
        title: { locked: true, type: 'TEXT' },
      },
      ref: collectionRef,
      title: 'Metriky',
    },
    metrics: metrics.map(([resourceId, owner, title]) => ({
      collectionRef,
      contextRefs: [],
      createdAt: '2026-12-01T09:00:00.000Z',
      ownerPrincipalRef: { principalId: owner, tenantId },
      priority: 'NORMAL',
      ref: { moduleId: 'demo.sales-insights', resourceId, resourceType: 'demo.sales-insights.metric', tenantId },
      state: 'NEW',
      title,
      updatedAt: '2026-12-01T09:00:00.000Z',
    })),
  });
};

const metricStaffSearch = Effect.fn('MetricStaffSearchPostgres.run')(function* metricStaffSearch() {
  const crypto = yield* SecureRandom.SecureRandom;
  const tenantId = yield* crypto.uuidV4();
  const legalEntityId = yield* crypto.uuidV4();
  const ownerId = yield* crypto.uuidV4();
  const otherId = yield* crypto.uuidV4();
  const own = yield* crypto.uuidV4();
  const foreign = yield* crypto.uuidV4();
  const scope: OperationalScope = {
    ...Schema.decodeSync(TrustedPrincipalContextSchema)({
      authBindingId: yield* crypto.uuidV4(),
      authContextRef: 'session:metric-staff-search-postgres',
      authMethod: 'session',
      legalEntityId,
      principalId: ownerId,
      tenantId,
    }),
    correlationId: 'metric-staff-search-postgres',
  };
  expect(registration?.listRead?.accessDeclaration.key).toBe('demo.sales-insights.metric.list');
  const corpus = yield* servingCorpus(scope);
  const documents = yield* openDocuments();
  yield* Effect.addFinalizer(() => removeDocument(documents, scope).pipe(Effect.orDie));

  const empty = documentOf(scope, []);
  const first = documentOf(scope, [
    [own, ownerId, 'Obrat pobočky Olomouc'],
    [foreign, otherId, 'Obrat pobočky Brno'],
  ]);
  yield* commitRevision(documents, corpus, scope, { next: first, previous: empty }, 1);

  const every = authorizationOf(registration, legalEntityId, { groups: [] });
  const ownOnly = authorizationOf(registration, legalEntityId, {
    groups: [
      {
        clauses: [
          {
            conditions: [
              { _tag: 'AssignedTo', holder: { _tag: 'Principal', principalId: PrincipalIdSchema.make(ownerId) } },
            ],
          },
        ],
      },
    ],
  });
  const none = authorizationOf(registration, legalEntityId);
  // Found right after the write by a caller the Metric read admits; the owner-only caller finds its own.
  expect(yield* searchAs(corpus, scope, every, 'Obrat')).toStrictEqual({ ids: [own, foreign].toSorted(), total: 2 });
  expect(yield* searchAs(corpus, scope, ownOnly, 'Obrat')).toStrictEqual({ ids: [own], total: 1 });
  // A caller without the Metric read finds nothing, and the hidden Metrics are not counted.
  expect(yield* searchAs(corpus, scope, none, 'Obrat')).toStrictEqual({ ids: [], total: 0 });
  expect(yield* searchAs(corpus, scope, ownOnly, 'Brno')).toStrictEqual({ ids: [], total: 0 });

  // A removed Metric leaves the corpus in the commit that removes it.
  const second = documentOf(scope, [[foreign, otherId, 'Obrat pobočky Brno']]);
  yield* commitRevision(documents, corpus, scope, { next: second, previous: first }, 2);
  expect(yield* searchAs(corpus, scope, every, 'Olomouc')).toStrictEqual({ ids: [], total: 0 });
});

it.layer(NodeCrypto.layer, { excludeTestServices: true })((suite) => {
  suite.effect('a Metric is found in the commit that writes it, only by a caller its reach admits', () =>
    metricStaffSearch().pipe(Effect.scoped),
  );
});
