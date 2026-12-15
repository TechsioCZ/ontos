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
import { AgreementsStateSchema } from '../../shared/apis/records.ts';
import type { AgreementsState } from '../../shared/apis/records.ts';
import { contractStaffIndexUnit } from '../../src/search/contract.staff-index.ts';
import { writeAgreementsStaffEntries } from '../../src/services/agreements-staff-index.service.ts';
import { persistenceService } from '../../src/services/persistence.service.ts';
import { legalAgreementsManifest } from '../../vertical.manifest.ts';

/*
 * The Contract unit of the OntOS Search staff corpus on native PostgreSQL: Core's staff store and the Agreements
 * aggregate in one database. Every change runs the module's own write path in a company-scoped runtime-role
 * transaction: it loads the company's agreements, saves the new state at the next revision and writes the staff entries
 * the change made in that transaction, through Core's production staff writers. Every search is Core's production
 * staff page, asked as OntOS Search asks it. A staff member granted `legal.agreements.contract.read` in the company
 * finds the Contract by its subject, its state and the first letters of its id as soon as the change commits, finds its
 * new state in the commit that activates it and loses it in the commit that removes it; a change that rolls back leaves
 * nothing to find. Without the grant, or with another company selected, the page has no hit and a zero total.
 */

const ENROLLMENT = defineDatabaseIdentityEnrollment([]);
const registrations = projectOntosStaffSearchRegistrations(legalAgreementsManifest) ?? [];
const foundContractRegistration = registrations.find(
  ({ unit }) => unit.resourceType === contractStaffIndexUnit.resourceType,
);
if (foundContractRegistration === undefined) {
  throw new Error('Legal Agreements registers no staff search unit for a Contract');
}
const contractRegistration = foundContractRegistration;
const staffWriters = makeCoreSearchStaffWriters({
  registrations,
  writerModuleKey: contractStaffIndexUnit.writerModuleKey,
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

/** A Tenant with two companies on native PostgreSQL, the Agreements units serving, and its change and search. */
const makeAgreementsDatabase = Effect.fn('ContractStaffSearchPostgres.database')(function* agreementsDatabase() {
  const connections = yield* loadDatabaseConnectionPair();
  const runtime = yield* makeCoreDatabase(connections.runtime, DATABASE_POOLS.ownerRequest);
  const owner = yield* makeCoreDatabase(connections.admin, DATABASE_POOLS.operator);
  const [tenantId, legalEntityId, otherCompanyId, principalId] = yield* Effect.all([nextId, nextId, nextId, nextId], {
    concurrency: 1,
  });
  const slug = ['contract-staff', tenantId].join('-');
  yield* owner.executor.execute(
    sql`insert into core.tenants (tenant_id, slug, name, status, default_locale)
        values (${tenantId}::uuid, ${slug}, 'Contract staff search', 'active', 'cs')`,
  );
  for (const companyId of [legalEntityId, otherCompanyId]) {
    yield* owner.executor.execute(
      sql`insert into core.legal_entities
            (legal_entity_id, tenant_id, legal_name, registration_country, registration_number, status)
          values (${companyId}::uuid, ${tenantId}::uuid, 'Smlouvy s.r.o.', 'CZ', ${companyId}, 'active')`,
    );
  }
  // What Core does when Legal Agreements is activated: the Tenant's corpus and the module's units.
  yield* owner.executor.transaction((transaction) =>
    provisionOntosSearchStaffCorpus(transaction, {
      moduleKey: contractStaffIndexUnit.moduleId,
      registrations,
      tenantId,
    }),
  );
  const principal = yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
    authContextRef: 'job:contract-staff-search-postgres:run:1',
    authMethod: 'system',
    principalId,
    tenantId,
  });
  const tenant: OperationalScope = { ...principal, correlationId: 'contract-staff-search-postgres' };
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

  // The units serve before any Contract: the first build of an empty Tenant.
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

  /** One Agreements change in the company: the module's load, save and staff write in one transaction. */
  const change = (changed: (state: AgreementsState) => AgreementsState, fail = false) =>
    inScope(company, (transaction) =>
      Effect.gen(function* agreementsChange() {
        const persistence = yield* persistenceService(transaction, company);
        const current = yield* persistence.load();
        const after = changed(current.snapshot);
        const revision = yield* persistence.save(after, current.revision);
        yield* writeAgreementsStaffEntries(transaction, company, current.snapshot, after, revision);
        return yield* fail ? Effect.fail(new RolledBack()) : Effect.void;
      }),
    );

  const deployment = yield* ontosSearchCorpusDeployment(tenantId);
  const corpus = makePostgresCoreSearchStaffCorpus(runtime, { ...deployment, enrollment: ENROLLMENT });
  /** A staff member whose Contract read admits every Contract of the company. */
  const granted: CoreSearchStaffAuthorization = {
    units: [
      {
        hiddenTitle: false,
        hiddenWeightClasses: [],
        legalEntityIds: [legalEntityId],
        predicate: { groups: [{ clauses: [{ conditions: [{ _tag: 'AllInScope' }] }] }] },
        registrationFingerprint: coreSearchStaffRegistrationFingerprint(
          contractRegistration,
          deployment.binding.fingerprint,
        ),
        tenantWide: false,
        unit: contractStaffIndexUnit,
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

/** A staff member without the Contract read: Core is asked with no Contract unit at all. */
const ungranted: CoreSearchStaffAuthorization = { units: [] };

/** The company's agreements with one Contract `contractId` about `subject` in `lifecycleState`. */
const agreementsOf = (
  tenantId: string,
  contractId: string,
  subject: string,
  lifecycleState: 'DRAFT' | 'ACTIVE',
): Effect.Effect<AgreementsState, Schema.SchemaError> =>
  Schema.decodeUnknownEffect(AgreementsStateSchema)({
    contracts: [
      {
        contractRef: {
          moduleId: 'legal.agreements',
          resourceId: contractId,
          resourceType: 'legal.agreements.contract',
          tenantId,
        },
        counterpartyRef: {
          moduleId: 'party.registry',
          resourceId: contractId,
          resourceType: 'party.registry.counterparty',
          tenantId,
        },
        endDate: null,
        kind: 'OTHER',
        lifecycleState,
        note: 'Interní poznámka k zakázce',
        occupancyRef: null,
        propertyRef: null,
        renewalNoticeDate: null,
        signatureState: 'NOT_SENT',
        startDate: '2027-01-01',
        subject,
        supersedesContractRef: null,
        unitRef: null,
      },
    ],
    documents: [],
  });

const contractStaffSearch = Effect.fn('ContractStaffSearchPostgres.run')(function* contractStaffSearch() {
  const { change, granted, otherCompanyId, search, tenantId } = yield* makeAgreementsDatabase();
  const contractId = yield* nextId;
  const found = { hits: [contractId], total: 1 };
  const nothing = { hits: [], total: 0 };
  const idPrefix = contractId.slice(0, 8);
  const draft = yield* agreementsOf(tenantId, contractId, 'Servis výtahů Karlín', 'DRAFT');

  // Nothing is found before the change; the change's commit serves the entry. Its note is never indexed.
  expect(yield* search('výtahů', granted)).toEqual(nothing);
  yield* change(() => draft);
  expect(yield* search('výtahů', granted)).toEqual(found);
  expect(yield* search(idPrefix, granted)).toEqual(found);
  expect(yield* search('Návrh', granted)).toEqual(found);
  expect(yield* search('zakázce', granted)).toEqual(nothing);

  // A change that rolls back leaves its Contract unwritten and nothing to find.
  const lostId = yield* nextId;
  const lost = yield* agreementsOf(tenantId, lostId, 'Úklid schodiště Vršovice', 'DRAFT');
  yield* Effect.flip(change((state) => ({ ...state, contracts: [...state.contracts, ...lost.contracts] }), true));
  expect(yield* search('schodiště', granted)).toEqual(nothing);
  expect(yield* search(lostId.slice(0, 8), granted)).toEqual(nothing);

  // Without the grant, or with another company selected, nothing is found and nothing is counted.
  for (const text of ['výtahů', idPrefix, 'Návrh']) {
    expect(yield* search(text, ungranted)).toEqual(nothing);
    expect(yield* search(text, granted, otherCompanyId)).toEqual(nothing);
  }

  // Activating the Contract is searched by the next page; removing it leaves the corpus in its commit.
  const active = yield* agreementsOf(tenantId, contractId, 'Servis výtahů Karlín', 'ACTIVE');
  yield* change(() => active);
  expect(yield* search('Aktivní', granted)).toEqual(found);
  expect(yield* search('Návrh', granted)).toEqual(nothing);
  yield* change((state) => ({ ...state, contracts: [] }));
  expect(yield* search('výtahů', granted)).toEqual(nothing);
  expect(yield* search(idPrefix, granted)).toEqual(nothing);
});

it.layer(services, { excludeTestServices: true })('Contract staff search on native PostgreSQL', (suite) => {
  suite.effect(
    'finds a Contract in the commit that drafts or activates it, only for staff granted its read, and loses it removed',
    () => contractStaffSearch().pipe(Effect.scoped),
  );
});
