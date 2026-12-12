import { DATABASE_POOLS, loadDatabaseConnectionPair, TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { CoreSearchStructuredBinding, OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { makeCoreDatabase } from '@app/core-runtime/db/client';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { projectOntosStaffSearchRegistrations } from '@app/core-runtime/modules/manifest';
import {
  CORE_SEARCH_STAFF_NO_EPOCH,
  coreSearchStaffRegistrationFingerprint,
  CoreSearchStaffWriters,
} from '@app/core-runtime/search/foundation/contracts';
import type {
  CoreSearchStaffAuthorization,
  CoreSearchStaffWritersService,
} from '@app/core-runtime/search/foundation/contracts';
import { LexicalScopeSchema } from '@app/core-runtime/search/lexical/contracts';
import {
  CoreSearchProjectionUnitSchema,
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
  CoreSearchStructuredProfileSchema,
} from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredPageRequestInput } from '@app/core-runtime/search/structured/contracts';
import { makeInMemoryCoreSearchStaffCorpus } from '@app/core-runtime/search/structured/in-memory';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { Effect, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { NodeCrypto } from '@effect/platform-node';
import { expect, it } from 'effect-rstest';

import { OccupancyStateSchema } from '../../shared/apis/records.ts';
import type { OccupancyState } from '../../shared/apis/records.ts';
import { occupancyStaffIndexUnit } from '../../src/search/occupancy.staff-index.ts';
import { writeLeasingStaffEntries } from '../../src/services/leasing-staff-index.service.ts';
import { persistenceService } from '../../src/services/persistence.service.ts';
import { propertyLeasingManifest } from '../../vertical.manifest.ts';

/*
 * The Occupancy unit of the OntOS Search staff corpus over the Leasing aggregate on native PostgreSQL. Every change
 * runs the module's own write path in a company-scoped runtime-role transaction: it loads the company's leasing state,
 * saves the new state at the next revision and writes the staff entries the change made in that transaction. The
 * staff writer is Core's in-memory staff corpus (the oracle of Core's page routines, whose PostgreSQL behaviour Core
 * tests), admitting exactly the units the manifest publishes. A staff member granted `property.leasing.occupancy.read`
 * in the company finds the Occupancy by its title and by the first letters of its booking code as soon as the change
 * commits; without the grant, or with another company selected, the page has no hit and a zero total.
 */

const ENROLLMENT = defineDatabaseIdentityEnrollment([]);
const CONSUMER = 'ontos-search';

const registrations = projectOntosStaffSearchRegistrations(propertyLeasingManifest) ?? [];
const occupancyRegistration = registrations.find(
  ({ unit }) => unit.resourceType === occupancyStaffIndexUnit.resourceType,
);
if (occupancyRegistration === undefined) {
  throw new Error('Property Leasing registers no staff search unit for an Occupancy');
}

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

const searchHarness = (tenantId: string) => {
  const lexicalScopeInput = {
    actualLanguage: 'cs',
    consumer: CONSUMER,
    consumerScope: 'staff-corpus',
    tenantId,
  } as const;
  const lexicalScope = Schema.decodeSync(LexicalScopeSchema)(lexicalScopeInput);
  const binding: CoreSearchStructuredBinding = {
    fingerprint: profileFingerprint,
    lexicalScope,
    profile,
    slicePin: coreSearchStableJson(lexicalScope),
  };
  const corpusInput = {
    moduleId: CONSUMER,
    projection: { projectionKey: 'ontos-search.staff', sliceKey: 'corpus-1', writerModuleKey: CONSUMER },
    resourceType: 'ontos-search.entry',
    tenantId,
  } as const;
  const textQuery = (text: string): CoreSearchStructuredPageRequestInput => ({
    binding: 'occupancy-staff-search-postgres',
    // Identifiers are looked up by prefix as they are typed, as OntOS Search asks (e6afe193a2).
    codes: { compatibility: 'strict', prefix: true, probes: [text] },
    counts: [],
    filters: [],
    include: { matchedMembers: 0, total: true },
    lexical: {
      query: text,
      request: {
        policy: { morphology: { kind: 'disabled' }, prefix: true, synonyms: false, typo: { kind: 'disabled' } },
        rules: [],
        scope: lexicalScopeInput,
        slots: [{ alternatives: [{ kind: 'token', text }], id: 'slot-0' }],
      },
    },
    order: { kind: 'name' },
    pageSize: 10,
    profileFingerprint,
    unit: corpusInput,
  });
  return { binding, corpus: Schema.decodeSync(CoreSearchProjectionUnitSchema)(corpusInput), textQuery };
};

/** A staff member whose `property.leasing.occupancy.read` decision admits every Occupancy of `legalEntityIds`. */
const grantedIn = (...legalEntityIds: readonly string[]): CoreSearchStaffAuthorization => ({
  units: [
    {
      hiddenTitle: false,
      hiddenWeightClasses: [],
      legalEntityIds,
      predicate: { groups: [{ clauses: [{ conditions: [{ _tag: 'AllInScope' }] }] }] },
      registrationFingerprint: coreSearchStaffRegistrationFingerprint(occupancyRegistration, profileFingerprint),
      tenantWide: false,
      unit: occupancyStaffIndexUnit,
    },
  ],
});
/** A staff member without the Occupancy read: Core is asked with no Occupancy unit at all. */
const ungranted: CoreSearchStaffAuthorization = { units: [] };

type RawTransaction = Parameters<
  Parameters<Effect.Success<ReturnType<typeof makeCoreDatabase>>['executor']['transaction']>[0]
>[0];

type CoreDatabaseOf = Effect.Success<ReturnType<typeof makeCoreDatabase>>;

/** One runtime-role transaction in `scope` with the staff writers bound; it commits when `work` succeeds. */
const inScope = <Value, Failure>(
  runtime: CoreDatabaseOf,
  scope: OperationalScope,
  writers: CoreSearchStaffWritersService,
  work: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure, CoreSearchStaffWriters>,
) =>
  runtime.executor
    .transaction((raw: RawTransaction) =>
      installOperationalScope(raw, scope, ENROLLMENT).pipe(Effect.orDie, Effect.flatMap(work)),
    )
    .pipe(Effect.provideService(CoreSearchStaffWriters, writers));

const occupancyStaffSearch = Effect.gen(function* occupancyStaffSearchScenario() {
  const crypto = yield* SecureRandom.SecureRandom;
  const tenantId = yield* crypto.uuidV4();
  const companyA = yield* crypto.uuidV4();
  const companyB = yield* crypto.uuidV4();
  const occupancyId = yield* crypto.uuidV4();
  const connections = yield* loadDatabaseConnectionPair();
  const runtime = yield* makeCoreDatabase(connections.runtime, DATABASE_POOLS.ownerRequest);
  const principal = yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
    authBindingId: yield* crypto.uuidV4(),
    authContextRef: 'better-auth-session:occupancy-staff-search-postgres',
    authMethod: 'session',
    principalId: yield* crypto.uuidV4(),
    tenantId,
  });
  const tenantScope: OperationalScope = { ...principal, correlationId: 'occupancy-staff-search-postgres' };
  const scopeOf = (legalEntityId: string): OperationalScope => ({ ...tenantScope, legalEntityId });

  const { binding, corpus: corpusUnit, textQuery } = searchHarness(tenantId);
  const corpus = yield* makeInMemoryCoreSearchStaffCorpus({ binding, corpus: corpusUnit, units: registrations });
  const writer = corpus.writer(occupancyStaffIndexUnit.writerModuleKey);
  const writers: CoreSearchStaffWritersService = { forTransaction: () => Effect.succeed(writer) };
  // The unit serves: the first build of a Tenant without Occupancies.
  const { buildingEpoch } = yield* writer.changeEpoch(
    { kind: 'begin-first', unit: occupancyStaffIndexUnit },
    tenantScope,
  );
  yield* writer.changeEpoch(
    {
      expectedEpoch: CORE_SEARCH_STAFF_NO_EPOCH,
      kind: 'flip',
      nextEpoch: buildingEpoch ?? '',
      unit: occupancyStaffIndexUnit,
    },
    tenantScope,
  );

  /** One Leasing command in company A: the module's own load, save and staff write in one transaction. */
  const command = (change: (state: OccupancyState) => OccupancyState) =>
    inScope(runtime, scopeOf(companyA), writers, (transaction) =>
      Effect.gen(function* leasingCommand() {
        const persistence = yield* persistenceService(transaction, scopeOf(companyA));
        const current = yield* persistence.load();
        const after = change(current.snapshot);
        const revision = yield* persistence.save(after, current.revision);
        yield* writeLeasingStaffEntries(transaction, scopeOf(companyA), current.snapshot, after, revision);
      }),
    );
  const stay = (state: 'CONFIRMED' | 'CANCELLED') =>
    Schema.decodeUnknownSync(OccupancyStateSchema)({
      occupancies: [
        {
          contractRef: null,
          customerCounterpartyRef: null,
          endDate: '2027-03-14',
          externalBookingCorrelation: 'BKG77310',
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
  const search = (text: string, authorization: CoreSearchStaffAuthorization, legalEntityId = companyA) =>
    corpus.queryPage(textQuery(text), authorization, scopeOf(legalEntityId)).pipe(
      Effect.map((page) => ({
        hits: page.hits.map(({ document }) => document.ref.resourceId),
        total: page.total,
      })),
    );
  const found = { hits: [occupancyId], total: 1 };
  const nothing = { hits: [], total: 0 };

  // Nothing is found before the command; the command's commit serves the entry.
  expect(yield* search('Pobyt', grantedIn(companyA))).toEqual(nothing);
  yield* command(() => stay('CONFIRMED'));
  expect(yield* search('Pobyt', grantedIn(companyA))).toEqual(found);
  expect(yield* search('BKG773', grantedIn(companyA))).toEqual(found);
  expect(yield* search('Potvrzeno', grantedIn(companyA))).toEqual(found);
  // The note is not indexed.
  expect(yield* search('příjezd', grantedIn(companyA))).toEqual(nothing);
  // Without the grant nothing is found and nothing is counted, though the Occupancy is indexed.
  expect(yield* search('Pobyt', ungranted)).toEqual(nothing);
  expect(yield* search('BKG773', ungranted)).toEqual(nothing);
  // A grant in company A admits nothing while company B is selected, nor does company B's own grant.
  expect(yield* search('Pobyt', grantedIn(companyA), companyB)).toEqual(nothing);
  expect(yield* search('Pobyt', grantedIn(companyB), companyB)).toEqual(nothing);

  // Cancelling the stay is searched by the next page; removing it leaves the corpus in its commit.
  yield* command(() => stay('CANCELLED'));
  expect(yield* search('Zrušeno', grantedIn(companyA))).toEqual(found);
  expect(yield* search('Potvrzeno', grantedIn(companyA))).toEqual(nothing);
  yield* command((state) => ({ ...state, occupancies: [] }));
  expect(yield* search('Pobyt', grantedIn(companyA))).toEqual(nothing);
  expect(yield* search('BKG773', grantedIn(companyA))).toEqual(nothing);
});

it.layer(NodeCrypto.layer, { excludeTestServices: true })('Occupancy staff search on PostgreSQL', (suite) => {
  suite.effect(
    'finds an Occupancy right after its command commits, only for staff granted the Occupancy read in its company',
    () => occupancyStaffSearch,
  );
});
