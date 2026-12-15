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
import { ApplyCommandPayloadSchema } from '../../shared/actions/apply-command.ts';
import { propertyStaffIndexUnit } from '../../src/search/property.staff-index.ts';
import { persistenceService } from '../../src/services/persistence.service.ts';
import { writePortfolioStaffEntries } from '../../src/services/portfolio-staff-index.service.ts';
import { propertyPortfolioManifest } from '../../vertical.manifest.ts';

/*
 * The Property unit of the OntOS Search staff corpus on native PostgreSQL: Core's staff store and the Portfolio
 * aggregate in one database. Every command runs the module's own write path in a company-scoped runtime-role
 * transaction: the persistence service applies the command at the portfolio's next revision and the Action writes the
 * staff entries the command changed in that transaction, through Core's production staff writers. Every search is
 * Core's production staff page, asked as OntOS Search asks it. A staff member granted
 * `property.portfolio.property.read` in the company finds the Property by its name, its address and the first letters
 * of its code as soon as the command commits, finds it under its new name in the commit that renames it and loses it
 * in the commit that archives it; a command that rolls back leaves nothing to find. Without the grant, or with another
 * company selected, the page has no hit and a zero total.
 */

const ENROLLMENT = defineDatabaseIdentityEnrollment([]);
const registrations = projectOntosStaffSearchRegistrations(propertyPortfolioManifest) ?? [];
const foundPropertyRegistration = registrations.find(
  ({ unit }) => unit.resourceType === propertyStaffIndexUnit.resourceType,
);
if (foundPropertyRegistration === undefined) {
  throw new Error('Property Portfolio registers no staff search unit for a Property');
}
const propertyRegistration = foundPropertyRegistration;
const staffWriters = makeCoreSearchStaffWriters({
  registrations,
  writerModuleKey: propertyStaffIndexUnit.writerModuleKey,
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

const propertyRefOf = (tenantId: string, propertyId: string) =>
  ({
    moduleId: 'property.portfolio',
    resourceId: propertyId,
    resourceType: 'property.portfolio.property',
    tenantId,
  }) as const;

/** A Tenant with two companies on native PostgreSQL, the Portfolio's units serving, and its command and search. */
const makePortfolioDatabase = Effect.fn('PropertyStaffSearchPostgres.database')(function* portfolioDatabase() {
  const connections = yield* loadDatabaseConnectionPair();
  const runtime = yield* makeCoreDatabase(connections.runtime, DATABASE_POOLS.ownerRequest);
  const owner = yield* makeCoreDatabase(connections.admin, DATABASE_POOLS.operator);
  const [tenantId, legalEntityId, otherCompanyId, principalId] = yield* Effect.all([nextId, nextId, nextId, nextId], {
    concurrency: 1,
  });
  const slug = ['property-staff', tenantId].join('-');
  yield* owner.executor.execute(
    sql`insert into core.tenants (tenant_id, slug, name, status, default_locale)
        values (${tenantId}::uuid, ${slug}, 'Property staff search', 'active', 'cs')`,
  );
  for (const companyId of [legalEntityId, otherCompanyId]) {
    yield* owner.executor.execute(
      sql`insert into core.legal_entities
            (legal_entity_id, tenant_id, legal_name, registration_country, registration_number, status)
          values (${companyId}::uuid, ${tenantId}::uuid, 'Reality s.r.o.', 'CZ', ${companyId}, 'active')`,
    );
  }
  // What Core does when Property Portfolio is activated: the Tenant's corpus and the module's units.
  yield* owner.executor.transaction((transaction) =>
    provisionOntosSearchStaffCorpus(transaction, {
      moduleKey: propertyStaffIndexUnit.moduleId,
      registrations,
      tenantId,
    }),
  );
  const principal = yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
    authContextRef: 'job:property-staff-search-postgres:run:1',
    authMethod: 'system',
    principalId,
    tenantId,
  });
  const tenant: OperationalScope = { ...principal, correlationId: 'property-staff-search-postgres' };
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

  // The units serve before any Property: the first build of an empty Tenant.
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

  /** One Portfolio command in the company: the module's apply and its staff write in one transaction. */
  const command = (encoded: typeof ApplyCommandPayloadSchema.Encoded, resourceId: string, fail = false) =>
    inScope(company, (transaction) =>
      Effect.gen(function* portfolioCommand() {
        const payload = yield* Schema.decodeUnknownEffect(ApplyCommandPayloadSchema)(encoded);
        const persistence = yield* persistenceService(transaction, company);
        const { after, before, revision } = yield* persistence.apply({
          ...payload,
          now: '2026-12-12T10:00:00.000Z',
          resourceId,
        });
        yield* writePortfolioStaffEntries(transaction, company, before, after, revision);
        return yield* fail ? Effect.fail(new RolledBack()) : Effect.void;
      }),
    );

  const deployment = yield* ontosSearchCorpusDeployment(tenantId);
  const corpus = makePostgresCoreSearchStaffCorpus(runtime, { ...deployment, enrollment: ENROLLMENT });
  /** A staff member whose Property read admits every Property of the company. */
  const granted: CoreSearchStaffAuthorization = {
    units: [
      {
        hiddenTitle: false,
        hiddenWeightClasses: [],
        legalEntityIds: [legalEntityId],
        predicate: { groups: [{ clauses: [{ conditions: [{ _tag: 'AllInScope' }] }] }] },
        registrationFingerprint: coreSearchStaffRegistrationFingerprint(
          propertyRegistration,
          deployment.binding.fingerprint,
        ),
        tenantWide: false,
        unit: propertyStaffIndexUnit,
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
  return { command, granted, otherCompanyId, search, tenantId };
});

/** A staff member without the Property read: Core is asked with no Property unit at all. */
const ungranted: CoreSearchStaffAuthorization = { units: [] };

const propertyStaffSearch = Effect.fn('PropertyStaffSearchPostgres.run')(function* propertyStaffSearch() {
  const { command, granted, otherCompanyId, search, tenantId } = yield* makePortfolioDatabase();
  const propertyId = yield* nextId;
  const found = { hits: [propertyId], total: 1 };
  const nothing = { hits: [], total: 0 };

  // Nothing is found before the command; the command's commit serves the entry. Its note is never indexed.
  expect(yield* search('Hradčany', granted)).toEqual(nothing);
  yield* command(
    {
      command: {
        _tag: 'CreateProperty',
        address: 'Loretánská 7, Praha 1',
        code: 'VH2041',
        name: 'Vila Hradčany',
        note: 'Klíče u správce',
        propertyType: 'Rodinný dům',
      },
      expectedRevision: 0,
    },
    propertyId,
  );
  expect(yield* search('Hradčany', granted)).toEqual(found);
  expect(yield* search('VH20', granted)).toEqual(found);
  expect(yield* search('Loretánská', granted)).toEqual(found);
  expect(yield* search('správce', granted)).toEqual(nothing);

  // A creation that rolls back leaves no Property and nothing to find.
  yield* Effect.flip(
    command(
      {
        command: {
          _tag: 'CreateProperty',
          address: 'Nerudova 3, Praha 1',
          code: 'ZT7001',
          name: 'Dům Ztracený',
          propertyType: 'Bytový dům',
        },
        expectedRevision: 1,
      },
      yield* nextId,
      true,
    ),
  );
  expect(yield* search('Ztracený', granted)).toEqual(nothing);
  expect(yield* search('ZT70', granted)).toEqual(nothing);

  // Without the grant, or with another company selected, nothing is found and nothing is counted.
  for (const text of ['Hradčany', 'VH20', 'Loretánská']) {
    expect(yield* search(text, ungranted)).toEqual(nothing);
    expect(yield* search(text, granted, otherCompanyId)).toEqual(nothing);
  }

  // Renaming the Property serves the new name in the commit that renames it; the old name finds nothing.
  yield* command(
    {
      command: {
        _tag: 'UpdateProperty',
        address: 'Loretánská 7, Praha 1',
        name: 'Vila Petřín',
        note: null,
        propertyRef: propertyRefOf(tenantId, propertyId),
      },
      expectedRevision: 1,
    },
    yield* nextId,
  );
  expect(yield* search('Petřín', granted)).toEqual(found);
  expect(yield* search('Hradčany', granted)).toEqual(nothing);

  // Archiving the Property takes it out of staff search in the archive's commit.
  yield* command(
    {
      command: { _tag: 'ArchiveProperty', propertyRef: propertyRefOf(tenantId, propertyId), reason: 'Prodáno' },
      expectedRevision: 2,
    },
    yield* nextId,
  );
  expect(yield* search('Petřín', granted)).toEqual(nothing);
  expect(yield* search('VH20', granted)).toEqual(nothing);
});

it.layer(services, { excludeTestServices: true })('Property staff search on native PostgreSQL', (suite) => {
  suite.effect(
    'finds a Property in the commit that creates or renames it, only for staff granted its read, and loses it archived',
    () => propertyStaffSearch().pipe(Effect.scoped),
  );
});
