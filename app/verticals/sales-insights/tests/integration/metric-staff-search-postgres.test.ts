import { DATABASE_POOLS, loadDatabaseConnectionPair, TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { ListAccessConditionSchema } from '@app/core-runtime/access/decision/list-access';
import type { ListAccessPredicate } from '@app/core-runtime/access/decision/list-access';
import { makeCoreDatabase } from '@app/core-runtime/db/client';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { projectOntosStaffSearchRegistrations } from '@app/core-runtime/modules/manifest';
import {
  CORE_SEARCH_STAFF_NO_EPOCH,
  coreSearchStaffRegistrationFingerprint,
  CoreSearchStaffWriters,
} from '@app/core-runtime/search/foundation/contracts';
import type { CoreSearchStaffAuthorization, CoreSearchStaffPage } from '@app/core-runtime/search/foundation/contracts';
import {
  ontosSearchCorpusDeployment,
  ontosSearchCorpusUnit,
  ontosSearchLexicalScope,
} from '@app/core-runtime/search/foundation/staff-corpus';
import type { CoreSearchStructuredPageRequestInput } from '@app/core-runtime/search/structured/contracts';
import { makePostgresCoreSearchStaffCorpus } from '@app/core-runtime/search/structured/live';
import { makeCoreSearchStaffWriters } from '@app/core-runtime/search/structured/persistence-write';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { and, eq, sql } from 'drizzle-orm';
import { Effect, Layer, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { provisionOntosSearchStaffCorpus } from '../../../../packages/core-runtime/src/search/foundation/staff-provisioning.ts';
import { SalesInsightsStateSchema } from '../../shared/apis/records.ts';
import type { SalesInsightsState } from '../../shared/apis/records.ts';
import { salesInsightsStates } from '../../src/database/schema.ts';
import { metricStaffIndexUnit } from '../../src/search/metric.staff-index.ts';
import { writeMetricStaffEntries } from '../../src/services/metric-staff-index.service.ts';
import { salesInsightsManifest } from '../../vertical.manifest.ts';

/*
 * The Metric unit of the OntOS Search staff corpus on native PostgreSQL: Core's staff store and the Sales Insights
 * document in one database. Each Sales Insights document revision is written by the runtime role in its
 * company-scoped transaction, and the Metric entries are written in that transaction from the document as stored,
 * through Core's production staff writers. Every search is Core's production staff page, asked as OntOS Search asks
 * it. A caller with the Metric read finds a Metric in the commit that writes it and by its new title in the commit
 * that renames it; an owner-only caller finds only its own Metrics; a removed Metric leaves the corpus in its commit;
 * a revision that rolls back leaves nothing to find. A caller without the unit, or with another company selected,
 * finds nothing and learns no count.
 */

const ENROLLMENT = defineDatabaseIdentityEnrollment([]);
const registrations = projectOntosStaffSearchRegistrations(salesInsightsManifest) ?? [];
const staffWriters = makeCoreSearchStaffWriters({
  registrations,
  writerModuleKey: metricStaffIndexUnit.writerModuleKey,
});
const services = Layer.mergeAll(NodeCrypto.layer, NodeServices.layer, Reactivity.layer);
const nextId = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());

class RolledBack extends Schema.TaggedError<RolledBack>()('RolledBack', {}) {}

/** A list predicate of one condition. */
const only = (condition: typeof ListAccessConditionSchema.Encoded): ListAccessPredicate => ({
  groups: [{ clauses: [{ conditions: [Schema.decodeSync(ListAccessConditionSchema)(condition)] }] }],
});

/** The discovery page request of one search word, as OntOS Search asks it: text and code by prefix. */
const pageRequest = (tenantId: string, fingerprint: string, text: string): CoreSearchStructuredPageRequestInput => ({
  binding: 'ontos-search.discovery',
  codes: { compatibility: 'strict', prefix: true, probes: [text] },
  counts: [],
  filters: [],
  include: { matchedMembers: 0, total: true },
  lexical: {
    query: text,
    request: {
      policy: { morphology: { kind: 'disabled' }, prefix: true, synonyms: false, typo: { kind: 'disabled' } },
      rules: [],
      scope: ontosSearchLexicalScope(tenantId),
      slots: [{ alternatives: [{ kind: 'token', text }], id: 'slot-0' }],
    },
  },
  order: { kind: 'name' },
  pageSize: 10,
  profileFingerprint: fingerprint,
  unit: ontosSearchCorpusUnit(tenantId),
});

/** What a page shows a caller: the record ids it finds, in id order, and the count. */
const shown = (page: CoreSearchStaffPage) => ({
  ids: page.hits.map(({ document }) => document.ref.resourceId).toSorted(),
  total: page.total,
});

/** A Tenant with two companies on native PostgreSQL, the Sales Insights units serving, and its document commits and search. */
const makeInsightsDatabase = Effect.fn('MetricStaffSearchPostgres.database')(function* metricDatabase() {
  const connections = yield* loadDatabaseConnectionPair();
  const runtime = yield* makeCoreDatabase(connections.runtime, DATABASE_POOLS.ownerRequest);
  const owner = yield* makeCoreDatabase(connections.admin, DATABASE_POOLS.operator);
  const [tenantId, legalEntityId, otherCompanyId, principalId] = yield* Effect.all([nextId, nextId, nextId, nextId], {
    concurrency: 1,
  });
  const slug = ['metric-staff', tenantId].join('-');
  yield* owner.executor.execute(
    sql`insert into core.tenants (tenant_id, slug, name, status, default_locale)
        values (${tenantId}::uuid, ${slug}, 'Metric staff search', 'active', 'cs')`,
  );
  for (const companyId of [legalEntityId, otherCompanyId]) {
    yield* owner.executor.execute(
      sql`insert into core.legal_entities
            (legal_entity_id, tenant_id, legal_name, registration_country, registration_number, status)
          values (${companyId}::uuid, ${tenantId}::uuid, 'Obchod s.r.o.', 'CZ', ${companyId}, 'active')`,
    );
  }
  // What Core does when Sales Insights is activated: the Tenant's corpus and the module's units.
  yield* owner.executor.transaction((transaction) =>
    provisionOntosSearchStaffCorpus(transaction, { moduleKey: metricStaffIndexUnit.moduleId, registrations, tenantId }),
  );
  const principal = yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
    authContextRef: 'job:metric-staff-search-postgres:run:1',
    authMethod: 'system',
    principalId,
    tenantId,
  });
  const tenant: OperationalScope = { ...principal, correlationId: 'metric-staff-search-postgres' };
  const company: OperationalScope = { ...tenant, legalEntityId };
  const writers = yield* staffWriters;
  /** One runtime-role transaction in `scope`; it commits when `work` succeeds and rolls back otherwise. */
  const inScope = <Value, Failure>(
    scope: OperationalScope,
    work: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure, CoreSearchStaffWriters>,
  ) =>
    runtime.executor
      .transaction((raw) => installOperationalScope(raw, scope, ENROLLMENT).pipe(Effect.orDie, Effect.flatMap(work)))
      .pipe(Effect.provideService(CoreSearchStaffWriters, writers));

  // The units serve before any record: the first build of an empty Tenant.
  yield* inScope(tenant, (transaction) =>
    Effect.gen(function* firstBuild() {
      const writer = yield* (yield* CoreSearchStaffWriters).forTransaction(transaction);
      for (const { unit } of registrations) {
        const { buildingEpoch } = yield* writer.changeEpoch({ kind: 'begin-first', unit }, tenant);
        yield* writer.changeEpoch(
          { expectedEpoch: CORE_SEARCH_STAFF_NO_EPOCH, kind: 'flip', nextEpoch: buildingEpoch ?? '', unit },
          tenant,
        );
      }
    }),
  );

  const companyRow = and(
    eq(salesInsightsStates.tenantId, tenantId),
    eq(salesInsightsStates.legalEntityId, legalEntityId),
  );
  /**
   * Stores revision `revision` of the company's document and writes its changed entries in that same transaction, as
   * the module's persistence does; `fail` rolls the transaction back.
   */
  const commitRevision = (
    documents: { readonly next: SalesInsightsState; readonly previous: SalesInsightsState },
    revision: number,
    fail = false,
  ) =>
    inScope(company, (transaction) =>
      Effect.gen(function* commitDocument() {
        const state = yield* Schema.encodeEffect(SalesInsightsStateSchema)(documents.next);
        yield* revision === 1
          ? transaction.insert(salesInsightsStates).values({ legalEntityId, revision, state, tenantId })
          : transaction.update(salesInsightsStates).set({ revision, state }).where(companyRow);
        const [stored] = yield* transaction.select().from(salesInsightsStates).where(companyRow);
        const decoded = yield* Schema.decodeUnknownEffect(SalesInsightsStateSchema)(stored?.state);
        yield* writeMetricStaffEntries(transaction, company, legalEntityId, documents.previous, decoded, revision);
        return yield* fail ? Effect.fail(new RolledBack()) : Effect.void;
      }),
    );

  const deployment = yield* ontosSearchCorpusDeployment(tenantId);
  const corpus = makePostgresCoreSearchStaffCorpus(runtime, { ...deployment, enrollment: ENROLLMENT });
  /** The caller's authorization: the module's units in the company under `predicate`, or no unit at all. */
  const authorized = (predicate?: ListAccessPredicate): CoreSearchStaffAuthorization => ({
    units:
      predicate === undefined
        ? []
        : registrations.map((registration) => ({
            hiddenTitle: false,
            hiddenWeightClasses: [],
            legalEntityIds: [legalEntityId],
            predicate,
            registrationFingerprint: coreSearchStaffRegistrationFingerprint(
              registration,
              deployment.binding.fingerprint,
            ),
            tenantWide: false,
            unit: registration.unit,
          })),
  });
  /** What a staff member finds for `text` with company `selected` selected. */
  const search = (text: string, authorization: CoreSearchStaffAuthorization, selected = legalEntityId) =>
    corpus
      .queryPage(pageRequest(tenantId, deployment.binding.fingerprint, text), authorization, {
        ...tenant,
        legalEntityId: selected,
      })
      .pipe(Effect.map(shown));
  return { authorized, commitRevision, legalEntityId, otherCompanyId, principalId, search, tenantId };
});

/** A document of the company's Metrics, as `[resourceId, owner Principal, title]`. */
const documentOf = (
  company: { readonly legalEntityId: string; readonly tenantId: string },
  metrics: readonly (readonly [string, string, string])[],
) => {
  const { legalEntityId, tenantId } = company;
  const collectionRef = {
    moduleId: 'demo.sales-insights',
    resourceId: ['metrics', legalEntityId].join('-'),
    resourceType: 'demo.sales-insights.metric-collection',
    tenantId,
  };
  return Schema.decodeUnknownEffect(SalesInsightsStateSchema)({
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
  expect(registrations.map(({ listRead }) => listRead?.accessDeclaration.key ?? '')).toStrictEqual([
    'demo.sales-insights.metric.list',
  ]);
  const { authorized, commitRevision, legalEntityId, otherCompanyId, principalId, search, tenantId } =
    yield* makeInsightsDatabase();
  const otherId = yield* nextId;
  const own = yield* nextId;
  const foreign = yield* nextId;
  const every = authorized(only({ _tag: 'AllInScope' }));
  const reach = authorized(only({ _tag: 'AssignedTo', holder: { _tag: 'Principal', principalId } }));
  const none = authorized();
  const nothing = { ids: [], total: 0 };

  const company = { legalEntityId, tenantId };
  const empty = yield* documentOf(company, []);
  const first = yield* documentOf(company, [
    [own, principalId, 'Obrat pobočky Olomouc'],
    [foreign, otherId, 'Obrat pobočky Brno'],
  ]);
  yield* commitRevision({ next: first, previous: empty }, 1);

  // Found right after the write by a caller the Metric read admits; the owner-only caller finds its own.
  expect(yield* search('Obrat', every)).toStrictEqual({ ids: [own, foreign].toSorted(), total: 2 });
  expect(yield* search('Obrat', reach)).toStrictEqual({ ids: [own], total: 1 });
  // The hidden Metric is neither found nor counted; a caller without the read, or in another company, finds nothing.
  expect(yield* search('Brno', reach)).toStrictEqual(nothing);
  for (const text of ['Obrat', 'Olomouc', 'Brno']) {
    expect(yield* search(text, none)).toStrictEqual(nothing);
    expect(yield* search(text, every, otherCompanyId)).toStrictEqual(nothing);
  }

  // A revision that rolls back leaves its Metric unwritten and nothing to find.
  const lost = yield* documentOf(company, [
    [own, principalId, 'Obrat pobočky Olomouc'],
    [foreign, otherId, 'Obrat pobočky Brno'],
    [yield* nextId, principalId, 'Marže pobočky Zlín'],
  ]);
  yield* Effect.flip(commitRevision({ next: lost, previous: first }, 2, true));
  expect(yield* search('Zlín', every)).toStrictEqual(nothing);

  // A renamed Metric is found by its new title in the commit that renames it.
  const second = yield* documentOf(company, [
    [own, principalId, 'Tržby pobočky Olomouc'],
    [foreign, otherId, 'Obrat pobočky Brno'],
  ]);
  yield* commitRevision({ next: second, previous: first }, 2);
  expect(yield* search('Tržby', reach)).toStrictEqual({ ids: [own], total: 1 });
  expect(yield* search('Obrat', every)).toStrictEqual({ ids: [foreign], total: 1 });

  // A removed Metric leaves the corpus in the commit that removes it.
  const third = yield* documentOf(company, [[foreign, otherId, 'Obrat pobočky Brno']]);
  yield* commitRevision({ next: third, previous: second }, 3);
  expect(yield* search('Olomouc', every)).toStrictEqual(nothing);
  expect(yield* search('Tržby', reach)).toStrictEqual(nothing);
});

it.layer(services, { excludeTestServices: true })('Metric staff search on native PostgreSQL', (suite) => {
  suite.effect('a Metric is found in the commit that writes it, only by a caller its reach admits', () =>
    metricStaffSearch().pipe(Effect.scoped),
  );
});
