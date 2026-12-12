import { DATABASE_POOLS, loadDatabaseConnectionPair, TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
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
import { sql } from 'drizzle-orm';
import { Effect, Layer, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { provisionOntosSearchStaffCorpus } from '../../../../packages/core-runtime/src/search/foundation/staff-provisioning.ts';
import { OccupancyStateSchema } from '../../shared/apis/records.ts';
import type { OccupancyState } from '../../shared/apis/records.ts';
import { occupancyStaffIndexUnit } from '../../src/search/occupancy.staff-index.ts';
import { writeLeasingStaffEntries } from '../../src/services/leasing-staff-index.service.ts';
import { persistenceService } from '../../src/services/persistence.service.ts';
import { propertyLeasingManifest } from '../../vertical.manifest.ts';

/*
 * The Occupancy unit of the OntOS Search staff corpus on native PostgreSQL: Core's staff store and the Leasing
 * aggregate in one database. Every change runs the module's own write path in a company-scoped runtime-role
 * transaction: it loads the company's leasing state, saves the new state at the next revision and writes the staff
 * entries the change made in that transaction, through Core's production staff writers. Every search is Core's
 * production staff page, asked as OntOS Search asks it. A staff member granted `property.leasing.occupancy.read` in the
 * company finds the Occupancy by its title, its state and the first letters of its booking code as soon as the change
 * commits, finds its new state in the commit that cancels it and loses it in the commit that removes it; a change that
 * rolls back leaves nothing to find. Without the grant, or with another company selected, the page has no hit and a
 * zero total.
 */

const ENROLLMENT = defineDatabaseIdentityEnrollment([]);
const registrations = projectOntosStaffSearchRegistrations(propertyLeasingManifest) ?? [];
const foundOccupancyRegistration = registrations.find(
  ({ unit }) => unit.resourceType === occupancyStaffIndexUnit.resourceType,
);
if (foundOccupancyRegistration === undefined) {
  throw new Error('Property Leasing registers no staff search unit for an Occupancy');
}
const occupancyRegistration = foundOccupancyRegistration;
const staffWriters = makeCoreSearchStaffWriters({
  registrations,
  writerModuleKey: occupancyStaffIndexUnit.writerModuleKey,
});
const services = Layer.mergeAll(NodeCrypto.layer, NodeServices.layer, Reactivity.layer);
const nextId = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());

class RolledBack extends Schema.TaggedError<RolledBack>()('RolledBack', {}) {}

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

/** What a page shows a caller: the hits and the count. */
const shown = (page: CoreSearchStaffPage) => ({
  hits: page.hits.map(({ document }) => document.ref.resourceId),
  total: page.total,
});

/** A Tenant with two companies on native PostgreSQL, the Leasing units serving, and its change and search. */
const makeLeasingDatabase = Effect.fn('OccupancyStaffSearchPostgres.database')(function* leasingDatabase() {
  const connections = yield* loadDatabaseConnectionPair();
  const runtime = yield* makeCoreDatabase(connections.runtime, DATABASE_POOLS.ownerRequest);
  const owner = yield* makeCoreDatabase(connections.admin, DATABASE_POOLS.operator);
  const [tenantId, legalEntityId, otherCompanyId, principalId] = yield* Effect.all([nextId, nextId, nextId, nextId], {
    concurrency: 1,
  });
  const slug = ['occupancy-staff', tenantId].join('-');
  yield* owner.executor.execute(
    sql`insert into core.tenants (tenant_id, slug, name, status, default_locale)
        values (${tenantId}::uuid, ${slug}, 'Occupancy staff search', 'active', 'cs')`,
  );
  for (const companyId of [legalEntityId, otherCompanyId]) {
    yield* owner.executor.execute(
      sql`insert into core.legal_entities
            (legal_entity_id, tenant_id, legal_name, registration_country, registration_number, status)
          values (${companyId}::uuid, ${tenantId}::uuid, 'Pronájmy s.r.o.', 'CZ', ${companyId}, 'active')`,
    );
  }
  // What Core does when Property Leasing is activated: the Tenant's corpus and the module's units.
  yield* owner.executor.transaction((transaction) =>
    provisionOntosSearchStaffCorpus(transaction, {
      moduleKey: occupancyStaffIndexUnit.moduleId,
      registrations,
      tenantId,
    }),
  );
  const principal = yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
    authContextRef: 'job:occupancy-staff-search-postgres:run:1',
    authMethod: 'system',
    principalId,
    tenantId,
  });
  const tenant: OperationalScope = { ...principal, correlationId: 'occupancy-staff-search-postgres' };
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

  // The units serve before any Occupancy: the first build of an empty Tenant.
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

  /** One Leasing change in the company: the module's load, save and staff write in one transaction. */
  const change = (changed: (state: OccupancyState) => OccupancyState, fail = false) =>
    inScope(company, (transaction) =>
      Effect.gen(function* leasingChange() {
        const persistence = yield* persistenceService(transaction, company);
        const current = yield* persistence.load();
        const after = changed(current.snapshot);
        const revision = yield* persistence.save(after, current.revision);
        yield* writeLeasingStaffEntries(transaction, company, current.snapshot, after, revision);
        return yield* fail ? Effect.fail(new RolledBack()) : Effect.void;
      }),
    );

  const deployment = yield* ontosSearchCorpusDeployment(tenantId);
  const corpus = makePostgresCoreSearchStaffCorpus(runtime, { ...deployment, enrollment: ENROLLMENT });
  /** A staff member whose Occupancy read admits every Occupancy of the company. */
  const granted: CoreSearchStaffAuthorization = {
    units: [
      {
        hiddenTitle: false,
        hiddenWeightClasses: [],
        legalEntityIds: [legalEntityId],
        predicate: { groups: [{ clauses: [{ conditions: [{ _tag: 'AllInScope' }] }] }] },
        registrationFingerprint: coreSearchStaffRegistrationFingerprint(
          occupancyRegistration,
          deployment.binding.fingerprint,
        ),
        tenantWide: false,
        unit: occupancyStaffIndexUnit,
      },
    ],
  };
  /** What a staff member finds for `text` with company `selected` selected. */
  const search = (text: string, authorization: CoreSearchStaffAuthorization, selected = legalEntityId) =>
    corpus
      .queryPage(pageRequest(tenantId, deployment.binding.fingerprint, text), authorization, {
        ...tenant,
        legalEntityId: selected,
      })
      .pipe(Effect.map(shown));
  return { change, granted, otherCompanyId, search, tenantId };
});

/** A staff member without the Occupancy read: Core is asked with no Occupancy unit at all. */
const ungranted: CoreSearchStaffAuthorization = { units: [] };

/** The company's leasing state with one short stay `occupancyId` booked as `booking` in `state`. */
const stayOf = (
  tenantId: string,
  occupancyId: string,
  booking: string,
  state: 'CONFIRMED' | 'CANCELLED',
): Effect.Effect<OccupancyState, Schema.SchemaError> =>
  Schema.decodeUnknownEffect(OccupancyStateSchema)({
    occupancies: [
      {
        contractRef: null,
        customerCounterpartyRef: null,
        endDate: '2027-03-14',
        externalBookingCorrelation: booking,
        guestPartyRef: null,
        kind: 'SHORT_STAY',
        note: 'Pozdní příjezd',
        occupancyRef: {
          moduleId: 'property.leasing',
          resourceId: occupancyId,
          resourceType: 'property.leasing.occupancy',
          tenantId,
        },
        peopleCount: 2,
        startDate: '2027-03-10',
        state,
        unitRef: {
          moduleId: 'property.portfolio',
          resourceId: occupancyId,
          resourceType: 'property.portfolio.unit',
          tenantId,
        },
      },
    ],
  });

const occupancyStaffSearch = Effect.fn('OccupancyStaffSearchPostgres.run')(function* occupancyStaffSearch() {
  const { change, granted, otherCompanyId, search, tenantId } = yield* makeLeasingDatabase();
  const occupancyId = yield* nextId;
  const found = { hits: [occupancyId], total: 1 };
  const nothing = { hits: [], total: 0 };
  const confirmed = yield* stayOf(tenantId, occupancyId, 'BKG77310', 'CONFIRMED');

  // Nothing is found before the change; the change's commit serves the entry. Its note is never indexed.
  expect(yield* search('Pobyt', granted)).toEqual(nothing);
  yield* change(() => confirmed);
  expect(yield* search('Pobyt', granted)).toEqual(found);
  expect(yield* search('BKG773', granted)).toEqual(found);
  expect(yield* search('Potvrzeno', granted)).toEqual(found);
  expect(yield* search('příjezd', granted)).toEqual(nothing);

  // A change that rolls back leaves its stay unbooked and nothing to find.
  const lost = yield* stayOf(tenantId, yield* nextId, 'ZTR40917', 'CONFIRMED');
  yield* Effect.flip(change((state) => ({ ...state, occupancies: [...state.occupancies, ...lost.occupancies] }), true));
  expect(yield* search('ZTR409', granted)).toEqual(nothing);
  expect(yield* search('Pobyt', granted)).toEqual(found);

  // Without the grant, or with another company selected, nothing is found and nothing is counted.
  for (const text of ['Pobyt', 'BKG773', 'Potvrzeno']) {
    expect(yield* search(text, ungranted)).toEqual(nothing);
    expect(yield* search(text, granted, otherCompanyId)).toEqual(nothing);
  }

  // Cancelling the stay is searched by the next page; removing it leaves the corpus in its commit.
  const cancelled = yield* stayOf(tenantId, occupancyId, 'BKG77310', 'CANCELLED');
  yield* change(() => cancelled);
  expect(yield* search('Zrušeno', granted)).toEqual(found);
  expect(yield* search('Potvrzeno', granted)).toEqual(nothing);
  yield* change((state) => ({ ...state, occupancies: [] }));
  expect(yield* search('Pobyt', granted)).toEqual(nothing);
  expect(yield* search('BKG773', granted)).toEqual(nothing);
});

it.layer(services, { excludeTestServices: true })('Occupancy staff search on native PostgreSQL', (suite) => {
  suite.effect(
    'finds an Occupancy in the commit that books or cancels it, only for staff granted its read, and loses it removed',
    () => occupancyStaffSearch().pipe(Effect.scoped),
  );
});
