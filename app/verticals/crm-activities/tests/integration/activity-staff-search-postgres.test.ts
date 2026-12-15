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
import { RelationshipsStateSchema } from '../../shared/apis/records.ts';
import type { RelationshipsState } from '../../shared/apis/records.ts';
import { relationshipsStates } from '../../src/database/schema.ts';
import { activityStaffIndexUnit } from '../../src/search/activity.staff-index.ts';
import { writeActivityStaffEntries } from '../../src/services/activity-staff-index.service.ts';
import { crmActivitiesManifest } from '../../vertical.manifest.ts';

/*
 * The Activity unit of the OntOS Search staff corpus on native PostgreSQL: Core's staff store and the Activities
 * document in one database. Each Activities document revision is written by the runtime role in its company-scoped
 * transaction, and the Activity entries are written in that transaction from the document as stored, through Core's
 * production staff writers. Every search is Core's production staff page, asked as OntOS Search asks it. A caller with
 * the Activity read finds an Activity in the commit that writes it and its new summary in the commit that changes it;
 * an owner-only caller finds only its own Activities and loses one in the commit that reassigns it; a removed Activity
 * leaves the corpus in its commit; a revision that rolls back leaves nothing to find. A caller without the unit, or with
 * another company selected, finds nothing and learns no count.
 */

const ENROLLMENT = defineDatabaseIdentityEnrollment([]);
const registrations = projectOntosStaffSearchRegistrations(crmActivitiesManifest) ?? [];
const staffWriters = makeCoreSearchStaffWriters({
  registrations,
  writerModuleKey: activityStaffIndexUnit.writerModuleKey,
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

/** A Tenant with two companies on native PostgreSQL, the CRM Activities units serving, and its document commits and search. */
const makeActivitiesDatabase = Effect.fn('ActivityStaffSearchPostgres.database')(function* activityDatabase() {
  const connections = yield* loadDatabaseConnectionPair();
  const runtime = yield* makeCoreDatabase(connections.runtime, DATABASE_POOLS.ownerRequest);
  const owner = yield* makeCoreDatabase(connections.admin, DATABASE_POOLS.operator);
  const [tenantId, legalEntityId, otherCompanyId, principalId] = yield* Effect.all([nextId, nextId, nextId, nextId], {
    concurrency: 1,
  });
  const slug = ['activity-staff', tenantId].join('-');
  yield* owner.executor.execute(
    sql`insert into core.tenants (tenant_id, slug, name, status, default_locale)
        values (${tenantId}::uuid, ${slug}, 'Activity staff search', 'active', 'cs')`,
  );
  for (const companyId of [legalEntityId, otherCompanyId]) {
    yield* owner.executor.execute(
      sql`insert into core.legal_entities
            (legal_entity_id, tenant_id, legal_name, registration_country, registration_number, status)
          values (${companyId}::uuid, ${tenantId}::uuid, 'Obchod s.r.o.', 'CZ', ${companyId}, 'active')`,
    );
  }
  // What Core does when CRM Activities is activated: the Tenant's corpus and the module's units.
  yield* owner.executor.transaction((transaction) =>
    provisionOntosSearchStaffCorpus(transaction, {
      moduleKey: activityStaffIndexUnit.moduleId,
      registrations,
      tenantId,
    }),
  );
  const principal = yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
    authContextRef: 'job:activity-staff-search-postgres:run:1',
    authMethod: 'system',
    principalId,
    tenantId,
  });
  const tenant: OperationalScope = { ...principal, correlationId: 'activity-staff-search-postgres' };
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
    eq(relationshipsStates.tenantId, tenantId),
    eq(relationshipsStates.legalEntityId, legalEntityId),
  );
  /**
   * Stores revision `revision` of the company's document and writes its changed entries in that same transaction, as
   * the module's persistence does; `fail` rolls the transaction back.
   */
  const commitRevision = (
    documents: { readonly next: RelationshipsState; readonly previous: RelationshipsState },
    revision: number,
    fail = false,
  ) =>
    inScope(company, (transaction) =>
      Effect.gen(function* commitDocument() {
        const state = yield* Schema.encodeEffect(RelationshipsStateSchema)(documents.next);
        yield* revision === 1
          ? transaction.insert(relationshipsStates).values({ legalEntityId, revision, state, tenantId })
          : transaction.update(relationshipsStates).set({ revision, state }).where(companyRow);
        const [stored] = yield* transaction.select().from(relationshipsStates).where(companyRow);
        const decoded = yield* Schema.decodeUnknownEffect(RelationshipsStateSchema)(stored?.state);
        yield* writeActivityStaffEntries(transaction, company, legalEntityId, documents.previous, decoded, revision);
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

/** A document of Activities, each a CALL on a Party, as `[resourceId, owner Principal, summary]`. */
const documentOf = (tenantId: string, activities: readonly (readonly [string, string, string])[]) =>
  Schema.decodeUnknownEffect(RelationshipsStateSchema)({
    activities: activities.map(([resourceId, owner, summary]) => ({
      contextRefs: [],
      createdAt: '2026-12-01T09:00:00.000Z',
      kind: 'CALL',
      occurredAt: '2026-12-01T09:00:00.000Z',
      ownerPrincipalRef: { principalId: owner, tenantId },
      partyRef: { moduleId: 'party.registry', resourceId, resourceType: 'party.registry.party', tenantId },
      ref: { moduleId: 'crm.activities', resourceId, resourceType: 'crm.activities.activity', tenantId },
      summary,
    })),
  });

const activityStaffSearch = Effect.fn('ActivityStaffSearchPostgres.run')(function* activityStaffSearch() {
  expect(registrations.map(({ listRead }) => listRead?.accessDeclaration.key ?? '')).toStrictEqual([
    'crm.activities.activity.list',
  ]);
  const { authorized, commitRevision, otherCompanyId, principalId, search, tenantId } = yield* makeActivitiesDatabase();
  const otherId = yield* nextId;
  const own = yield* nextId;
  const foreign = yield* nextId;
  const every = authorized(only({ _tag: 'AllInScope' }));
  const reach = authorized(only({ _tag: 'AssignedTo', holder: { _tag: 'Principal', principalId } }));
  const none = authorized();
  const nothing = { ids: [], total: 0 };

  const empty = yield* documentOf(tenantId, []);
  const first = yield* documentOf(tenantId, [
    [own, principalId, 'Hovor s Pekárnou Vlnka o jarní nabídce'],
    [foreign, otherId, 'Hovor s Pekárnou Vlnka o reklamaci'],
  ]);
  yield* commitRevision({ next: first, previous: empty }, 1);

  // Found right after the write by a caller the Activity read admits; the owner-only caller finds its own.
  expect(yield* search('Vlnka', every)).toStrictEqual({ ids: [own, foreign].toSorted(), total: 2 });
  expect(yield* search('Vlnka', reach)).toStrictEqual({ ids: [own], total: 1 });
  // The hidden Activity is neither found nor counted; a caller without the read, or in another company, finds nothing.
  expect(yield* search('reklamaci', reach)).toStrictEqual(nothing);
  for (const text of ['Vlnka', 'jarní', 'reklamaci']) {
    expect(yield* search(text, none)).toStrictEqual(nothing);
    expect(yield* search(text, every, otherCompanyId)).toStrictEqual(nothing);
  }

  // A revision that rolls back leaves its Activity unwritten and nothing to find.
  const lost = yield* documentOf(tenantId, [
    [own, principalId, 'Hovor s Pekárnou Vlnka o jarní nabídce'],
    [foreign, otherId, 'Hovor s Pekárnou Vlnka o reklamaci'],
    [yield* nextId, principalId, 'Hovor s Kovošrotem o odvozu'],
  ]);
  yield* Effect.flip(commitRevision({ next: lost, previous: first }, 2, true));
  expect(yield* search('Kovošrotem', every)).toStrictEqual(nothing);

  // A reassigned Activity with a new summary leaves its former owner's reach and is found by its new summary at once.
  const second = yield* documentOf(tenantId, [
    [own, otherId, 'Hovor s Pekárnou Vlnka o letní nabídce'],
    [foreign, otherId, 'Hovor s Pekárnou Vlnka o reklamaci'],
  ]);
  yield* commitRevision({ next: second, previous: first }, 2);
  expect(yield* search('Vlnka', reach)).toStrictEqual(nothing);
  expect(yield* search('letní', every)).toStrictEqual({ ids: [own], total: 1 });
  expect(yield* search('jarní', every)).toStrictEqual(nothing);

  // A removed Activity leaves the corpus in the commit that removes it.
  const third = yield* documentOf(tenantId, [[foreign, otherId, 'Hovor s Pekárnou Vlnka o reklamaci']]);
  yield* commitRevision({ next: third, previous: second }, 3);
  expect(yield* search('letní', every)).toStrictEqual(nothing);
  expect(yield* search('Vlnka', every)).toStrictEqual({ ids: [foreign], total: 1 });
});

it.layer(services, { excludeTestServices: true })('Activity staff search on native PostgreSQL', (suite) => {
  suite.effect('an Activity is found in the commit that writes it, only by a caller its reach admits', () =>
    activityStaffSearch().pipe(Effect.scoped),
  );
});
