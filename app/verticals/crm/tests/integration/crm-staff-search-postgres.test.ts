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
import { CrmStateSchema, withDefaultSlices } from '../../shared/domain/state.ts';
import type { CrmState } from '../../shared/domain/state.ts';
import { crmStates } from '../../src/database/schema.ts';
import { clientStaffIndexUnit } from '../../src/search/client.staff-index.ts';
import { writeCrmStaffEntries } from '../../src/services/crm-staff-index.service.ts';
import { crmManifest } from '../../vertical.manifest.ts';

/*
 * The CRM client and contact units of the OntOS Search staff corpus on native PostgreSQL: Core's staff store and the
 * CRM document in one database. Each CRM document revision is written by the runtime role in its company-scoped
 * transaction, and the client and contact entries are written in that transaction from the document as stored,
 * through Core's production staff writers. Every search is Core's production staff page, asked as OntOS Search asks
 * it. A caller with the CRM list reads finds a client and its contact in the commit that writes them; a salesperson
 * with the `assigned` reach finds only its own clients' records and loses them in the commit that deactivates it; an
 * archived contact leaves the corpus in the commit that archives it; a revision that rolls back leaves nothing to
 * find. A caller without the units, or with another company selected, finds nothing and learns no count.
 */

const ENROLLMENT = defineDatabaseIdentityEnrollment([]);
const registrations = projectOntosStaffSearchRegistrations(crmManifest) ?? [];
const staffWriters = makeCoreSearchStaffWriters({
  registrations,
  writerModuleKey: clientStaffIndexUnit.writerModuleKey,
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

/** The record ids of one CRM document: a salesperson, its client with a contact, and another client. */
interface CrmIds {
  readonly contact: string;
  readonly other: string;
  readonly own: string;
  readonly salesperson: string;
}

/**
 * A CRM document of one salesperson of Principal `repId` and two clients, the first owned by that salesperson and with
 * a contact in `contactStatus`; `extra` adds clients.
 */
const documentOf = (
  repId: string,
  active: boolean,
  ids: CrmIds,
  contactStatus: 'active' | 'archived' = 'active',
  extra: readonly { readonly id: string; readonly name: string }[] = [],
) => {
  const stamps = { createdAt: '2026-12-01T09:00:00.000Z', createdBy: repId, updatedAt: '2026-12-01T09:00:00.000Z' };
  return Schema.decodeUnknownEffect(CrmStateSchema)(
    withDefaultSlices({
      clients: {
        assignmentHistory: [],
        contacts: [
          {
            ...stamps,
            clientId: ids.own,
            id: ids.contact,
            name: 'Jana Dvořáková',
            role: 'Nákupčí',
            status: contactStatus,
          },
        ],
        items: [
          {
            ...stamps,
            id: ids.own,
            kind: 'organization',
            name: 'Pekárna Vlnka',
            ownerSalespersonId: ids.salesperson,
            regNo: '27074358',
            status: 'active',
          },
          { ...stamps, id: ids.other, kind: 'organization', name: 'Pekárna Kopec', status: 'active' },
          ...extra.map(({ id, name }) => ({ ...stamps, id, kind: 'organization', name, status: 'active' })),
        ],
      },
      salespeople: [{ active, id: ids.salesperson, name: 'Petra Obchodní', principalId: repId }],
    }),
  );
};

/** A Tenant with two companies on native PostgreSQL, the CRM units serving, and its document commits and search. */
const makeCrmDatabase = Effect.fn('CrmStaffSearchPostgres.database')(function* crmDatabase() {
  const connections = yield* loadDatabaseConnectionPair();
  const runtime = yield* makeCoreDatabase(connections.runtime, DATABASE_POOLS.ownerRequest);
  const owner = yield* makeCoreDatabase(connections.admin, DATABASE_POOLS.operator);
  const [tenantId, legalEntityId, otherCompanyId, repId] = yield* Effect.all([nextId, nextId, nextId, nextId], {
    concurrency: 1,
  });
  const slug = ['crm-staff', tenantId].join('-');
  yield* owner.executor.execute(
    sql`insert into core.tenants (tenant_id, slug, name, status, default_locale)
        values (${tenantId}::uuid, ${slug}, 'CRM staff search', 'active', 'cs')`,
  );
  for (const companyId of [legalEntityId, otherCompanyId]) {
    yield* owner.executor.execute(
      sql`insert into core.legal_entities
            (legal_entity_id, tenant_id, legal_name, registration_country, registration_number, status)
          values (${companyId}::uuid, ${tenantId}::uuid, 'Obchod s.r.o.', 'CZ', ${companyId}, 'active')`,
    );
  }
  // What Core does when CRM is activated: the Tenant's corpus and the module's units.
  yield* owner.executor.transaction((transaction) =>
    provisionOntosSearchStaffCorpus(transaction, { moduleKey: clientStaffIndexUnit.moduleId, registrations, tenantId }),
  );
  const principal = yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
    authContextRef: 'job:crm-staff-search-postgres:run:1',
    authMethod: 'system',
    principalId: repId,
    tenantId,
  });
  const tenant: OperationalScope = { ...principal, correlationId: 'crm-staff-search-postgres' };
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

  // The units serve before any client: the first build of an empty Tenant.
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

  const companyRow = and(eq(crmStates.tenantId, tenantId), eq(crmStates.legalEntityId, legalEntityId));
  /**
   * Stores revision `revision` of the company's document and writes its changed entries in that same transaction, as
   * CRM's persistence does; `fail` rolls the transaction back.
   */
  const commitRevision = (
    documents: { readonly next: CrmState; readonly previous: CrmState },
    revision: number,
    fail = false,
  ) =>
    inScope(company, (transaction) =>
      Effect.gen(function* commitDocument() {
        const state = yield* Schema.encodeEffect(CrmStateSchema)(documents.next);
        yield* revision === 1
          ? transaction.insert(crmStates).values({ legalEntityId, revision, state, tenantId })
          : transaction.update(crmStates).set({ revision, state }).where(companyRow);
        const [stored] = yield* transaction.select().from(crmStates).where(companyRow);
        const decoded = yield* Schema.decodeUnknownEffect(CrmStateSchema)(withDefaultSlices(stored?.state));
        yield* writeCrmStaffEntries(transaction, company, legalEntityId, documents.previous, decoded, revision);
        return yield* fail ? Effect.fail(new RolledBack()) : Effect.void;
      }),
    );

  const deployment = yield* ontosSearchCorpusDeployment(tenantId);
  const corpus = makePostgresCoreSearchStaffCorpus(runtime, { ...deployment, enrollment: ENROLLMENT });
  /** The caller's authorization: both CRM units in the company under `predicate`, or no unit at all. */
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
  /** What a staff member finds for `text` with company `selected` selected, in record id order. */
  const search = (text: string, authorization: CoreSearchStaffAuthorization, selected = legalEntityId) =>
    corpus
      .queryPage(pageRequest(tenantId, deployment.binding.fingerprint, text), authorization, {
        ...tenant,
        legalEntityId: selected,
      })
      .pipe(Effect.map(shown));
  return { authorized, commitRevision, otherCompanyId, repId, search };
});

const crmStaffSearch = Effect.fn('CrmStaffSearchPostgres.run')(function* crmStaffSearch() {
  expect(registrations.map(({ listRead }) => listRead?.accessDeclaration.key ?? '').toSorted()).toStrictEqual([
    'demo.crm.client.list',
    'demo.crm.contact.list',
  ]);
  const { authorized, commitRevision, otherCompanyId, repId, search } = yield* makeCrmDatabase();
  const ids: CrmIds = { contact: yield* nextId, other: yield* nextId, own: yield* nextId, salesperson: yield* nextId };
  const every = authorized(only({ _tag: 'AllInScope' }));
  const assigned = authorized(only({ _tag: 'AssignedTo', holder: { _tag: 'Principal', principalId: repId } }));
  const none = authorized();
  const nothing = { ids: [], total: 0 };

  const empty = yield* Schema.decodeUnknownEffect(CrmStateSchema)(withDefaultSlices({}));
  const first = yield* documentOf(repId, true, ids);
  yield* commitRevision({ next: first, previous: empty }, 1);

  // Found right after the write: the clients by their names, the contact by its own name and by its client's name.
  expect(yield* search('Pekárna', every)).toStrictEqual({
    ids: [ids.contact, ids.other, ids.own].toSorted(),
    total: 3,
  });
  expect(yield* search('Dvořáková', every)).toStrictEqual({ ids: [ids.contact], total: 1 });
  // The salesperson finds only its own client's records; the other client is neither found nor counted.
  expect(yield* search('Pekárna', assigned)).toStrictEqual({ ids: [ids.contact, ids.own].toSorted(), total: 2 });
  expect(yield* search('Kopec', assigned)).toStrictEqual(nothing);
  // A caller without the CRM list reads, or with another company selected, finds nothing and counts nothing.
  for (const text of ['Pekárna', 'Dvořáková', 'Kopec']) {
    expect(yield* search(text, none)).toStrictEqual(nothing);
    expect(yield* search(text, every, otherCompanyId)).toStrictEqual(nothing);
  }

  // A revision that rolls back leaves its new client unwritten and nothing to find.
  const lost = yield* documentOf(repId, true, ids, 'active', [{ id: yield* nextId, name: 'Pekárna Ztracená' }]);
  yield* Effect.flip(commitRevision({ next: lost, previous: first }, 2, true));
  expect(yield* search('Ztracená', every)).toStrictEqual(nothing);
  expect((yield* search('Pekárna', every)).total).toBe(3);

  // Deactivating the salesperson takes its clients out of its reach in the commit that deactivates it.
  const second = yield* documentOf(repId, false, ids);
  yield* commitRevision({ next: second, previous: first }, 2);
  expect(yield* search('Pekárna', assigned)).toStrictEqual(nothing);
  expect((yield* search('Vlnka', every)).total).toBe(2);

  // Archiving the contact takes it out of staff search in the commit that archives it.
  const third = yield* documentOf(repId, false, ids, 'archived');
  yield* commitRevision({ next: third, previous: second }, 3);
  expect(yield* search('Dvořáková', every)).toStrictEqual(nothing);
  expect(yield* search('Vlnka', every)).toStrictEqual({ ids: [ids.own], total: 1 });
});

it.layer(services, { excludeTestServices: true })('CRM staff search on native PostgreSQL', (suite) => {
  suite.effect('CRM clients and contacts are found in the commit that writes them, only within the reach', () =>
    crmStaffSearch().pipe(Effect.scoped),
  );
});
