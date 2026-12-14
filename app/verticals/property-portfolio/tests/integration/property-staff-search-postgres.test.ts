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

import { ApplyCommandPayloadSchema } from '../../shared/actions/apply-command.ts';
import type { ApplyCommandPayload } from '../../shared/actions/apply-command.ts';
import { propertyStaffIndexUnit } from '../../src/search/property.staff-index.ts';
import { persistenceService } from '../../src/services/persistence.service.ts';
import { writePortfolioStaffEntries } from '../../src/services/portfolio-staff-index.service.ts';
import { propertyPortfolioManifest } from '../../vertical.manifest.ts';

/*
 * The Property unit of the OntOS Search staff corpus over the Portfolio aggregate on native PostgreSQL. Every command
 * runs the module's own write path in a company-scoped runtime-role transaction: the persistence service applies the
 * command to the company's portfolio at its next revision and the Action writes the staff entries the command changed
 * in that transaction. The staff writer is Core's in-memory staff corpus (the oracle of Core's page routines, whose
 * PostgreSQL behaviour Core tests), admitting exactly the units the manifest publishes. A staff member granted
 * `property.portfolio.property.read` in the company finds the Property by its name and by the first letters of its
 * code as soon as the command commits; without the grant, or with another company selected, the page has no hit and a
 * zero total. Archiving the Property takes it out of staff search in the archive's commit.
 */

const ENROLLMENT = defineDatabaseIdentityEnrollment([]);
const CONSUMER = 'ontos-search';

const registrations = projectOntosStaffSearchRegistrations(propertyPortfolioManifest) ?? [];
const propertyRegistration = registrations.find(
  ({ unit }) => unit.resourceType === propertyStaffIndexUnit.resourceType,
);
if (propertyRegistration === undefined) {
  throw new Error('Property Portfolio registers no staff search unit for a Property');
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
    binding: 'property-staff-search-postgres',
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

/** A staff member whose `property.portfolio.property.read` decision admits every Property of `legalEntityIds`. */
const grantedIn = (...legalEntityIds: readonly string[]): CoreSearchStaffAuthorization => ({
  units: [
    {
      hiddenTitle: false,
      hiddenWeightClasses: [],
      legalEntityIds,
      predicate: { groups: [{ clauses: [{ conditions: [{ _tag: 'AllInScope' }] }] }] },
      registrationFingerprint: coreSearchStaffRegistrationFingerprint(propertyRegistration, profileFingerprint),
      tenantWide: false,
      unit: propertyStaffIndexUnit,
    },
  ],
});
/** A staff member without the Property read: Core is asked with no Property unit at all. */
const ungranted: CoreSearchStaffAuthorization = { units: [] };

type RawTransaction = Parameters<
  Parameters<Effect.Success<ReturnType<typeof makeCoreDatabase>>['executor']['transaction']>[0]
>[0];

/** The command that creates the Property: its note is not a register label and is never indexed. */
const createPayload = Schema.decodeUnknownSync(ApplyCommandPayloadSchema)({
  command: {
    _tag: 'CreateProperty',
    address: 'Loretánská 7, Praha 1',
    code: 'VH2041',
    name: 'Vila Hradčany',
    note: 'Klíče u správce',
    propertyType: 'Rodinný dům',
  },
  expectedRevision: 0,
});

/** The command that archives the Property at the portfolio's second revision. */
const archivePayload = (tenantId: string, propertyId: string) =>
  Schema.decodeUnknownSync(ApplyCommandPayloadSchema)({
    command: {
      _tag: 'ArchiveProperty',
      propertyRef: {
        moduleId: 'property.portfolio',
        resourceId: propertyId,
        resourceType: 'property.portfolio.property',
        tenantId,
      },
      reason: 'Prodáno',
    },
    expectedRevision: 1,
  });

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

const propertyStaffSearch = Effect.gen(function* propertyStaffSearchScenario() {
  const crypto = yield* SecureRandom.SecureRandom;
  const tenantId = yield* crypto.uuidV4();
  const companyA = yield* crypto.uuidV4();
  const companyB = yield* crypto.uuidV4();
  const propertyId = yield* crypto.uuidV4();
  const connections = yield* loadDatabaseConnectionPair();
  const runtime = yield* makeCoreDatabase(connections.runtime, DATABASE_POOLS.ownerRequest);
  const principal = yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
    authBindingId: yield* crypto.uuidV4(),
    authContextRef: 'better-auth-session:property-staff-search-postgres',
    authMethod: 'session',
    principalId: yield* crypto.uuidV4(),
    tenantId,
  });
  const tenantScope: OperationalScope = { ...principal, correlationId: 'property-staff-search-postgres' };
  const scopeOf = (legalEntityId: string): OperationalScope => ({ ...tenantScope, legalEntityId });

  const { binding, corpus: corpusUnit, textQuery } = searchHarness(tenantId);
  const corpus = yield* makeInMemoryCoreSearchStaffCorpus({ binding, corpus: corpusUnit, units: registrations });
  const writer = corpus.writer(propertyStaffIndexUnit.writerModuleKey);
  const writers: CoreSearchStaffWritersService = { forTransaction: () => Effect.succeed(writer) };
  // The unit serves: the first build of a Tenant without Properties.
  const { buildingEpoch } = yield* writer.changeEpoch(
    { kind: 'begin-first', unit: propertyStaffIndexUnit },
    tenantScope,
  );
  yield* writer.changeEpoch(
    {
      expectedEpoch: CORE_SEARCH_STAFF_NO_EPOCH,
      kind: 'flip',
      nextEpoch: buildingEpoch ?? '',
      unit: propertyStaffIndexUnit,
    },
    tenantScope,
  );

  /** One Portfolio command in company A: the module's own apply and staff write in one transaction. */
  const command = (payload: ApplyCommandPayload, resourceId: string) =>
    inScope(runtime, scopeOf(companyA), writers, (transaction) =>
      Effect.gen(function* portfolioCommand() {
        const persistence = yield* persistenceService(transaction, scopeOf(companyA));
        const { after, before, revision } = yield* persistence.apply({
          ...payload,
          now: '2026-12-12T10:00:00.000Z',
          resourceId,
        });
        yield* writePortfolioStaffEntries(transaction, scopeOf(companyA), before, after, revision);
      }),
    );
  const search = (text: string, authorization: CoreSearchStaffAuthorization, legalEntityId = companyA) =>
    corpus.queryPage(textQuery(text), authorization, scopeOf(legalEntityId)).pipe(
      Effect.map((page) => ({
        hits: page.hits.map(({ document }) => document.ref.resourceId),
        total: page.total,
      })),
    );
  const found = { hits: [propertyId], total: 1 };
  const nothing = { hits: [], total: 0 };

  // Nothing is found before the command; the command's commit serves the entry.
  expect(yield* search('Hradčany', grantedIn(companyA))).toEqual(nothing);
  yield* command(createPayload, propertyId);
  expect(yield* search('Hradčany', grantedIn(companyA))).toEqual(found);
  expect(yield* search('VH20', grantedIn(companyA))).toEqual(found);
  expect(yield* search('Loretánská', grantedIn(companyA))).toEqual(found);
  // The note is not indexed.
  expect(yield* search('správce', grantedIn(companyA))).toEqual(nothing);
  // Without the grant nothing is found and nothing is counted, though the Property is indexed.
  expect(yield* search('Hradčany', ungranted)).toEqual(nothing);
  expect(yield* search('VH20', ungranted)).toEqual(nothing);
  // A grant in company A admits nothing while company B is selected, nor does company B's own grant.
  expect(yield* search('Hradčany', grantedIn(companyA), companyB)).toEqual(nothing);
  expect(yield* search('Hradčany', grantedIn(companyB), companyB)).toEqual(nothing);

  // Archiving the Property takes it out of every register, and out of staff search in the same commit.
  yield* command(archivePayload(tenantId, propertyId), yield* crypto.uuidV4());
  expect(yield* search('Hradčany', grantedIn(companyA))).toEqual(nothing);
  expect(yield* search('VH20', grantedIn(companyA))).toEqual(nothing);
});

it.layer(NodeCrypto.layer, { excludeTestServices: true })('Property staff search on PostgreSQL', (suite) => {
  suite.effect(
    'finds a Property right after its command commits, only for staff granted the Property read in its company',
    () => propertyStaffSearch,
  );
});
