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

import { CrmStateSchema, withDefaultSlices } from '../../shared/domain/state.ts';
import type { CrmState } from '../../shared/domain/state.ts';
import { crmRelations, crmStates } from '../../src/database/schema.ts';
import { clientStaffIndexUnit } from '../../src/search/client.staff-index.ts';
import { contactStaffIndexUnit } from '../../src/search/contact.staff-index.ts';
import { writeCrmStaffEntries } from '../../src/services/crm-staff-index.service.ts';
import { crmManifest } from '../../vertical.manifest.ts';

/*
 * The CRM client and contact units of the OntOS Search staff corpus on real PostgreSQL: each CRM document revision is
 * written by the runtime role in its company-scoped transaction, and the client and contact entries are written in
 * that transaction from the document as stored. The staff corpus is Core's in-memory corpus (the oracle of the Core definer routines, whose
 * PostgreSQL behaviour Core tests), admitting exactly the manifest's units. A caller with the CRM list reads finds a
 * client and its contact right after the write; a salesperson with the `assigned` reach finds only its own clients'
 * records and loses them when it is deactivated, a caller without the units finds nothing, and hidden records are
 * never counted.
 */

const registrations = projectOntosStaffSearchRegistrations(crmManifest) ?? [];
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
const servingCorpus = Effect.fn('CrmStaffSearchPostgres.corpus')(function* servingCorpus(scope: OperationalScope) {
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
  const writer = corpus.writer(clientStaffIndexUnit.writerModuleKey);
  // A staff epoch changes tenant-wide, never in a company's scope.
  const tenantWide = Struct.omit(scope, ['legalEntityId']);
  for (const unit of [clientStaffIndexUnit, contactStaffIndexUnit]) {
    const opened = yield* writer.changeEpoch({ kind: 'begin-first', unit }, tenantWide);
    yield* writer.changeEpoch(
      { expectedEpoch: CORE_SEARCH_STAFF_NO_EPOCH, kind: 'flip', nextEpoch: opened.buildingEpoch ?? '', unit },
      tenantWide,
    );
  }
  return corpus;
});

/** The caller's authorization: both CRM units in the company under `predicate`, or no unit at all. */
const authorizationOf = (legalEntityId: string, predicate?: ListAccessPredicate): CoreSearchStaffAuthorization => ({
  units:
    predicate === undefined
      ? []
      : registrations.map((unitRegistration: CoreSearchStaffUnitRegistration) => ({
          hiddenTitle: false,
          hiddenWeightClasses: [],
          legalEntityIds: [legalEntityId],
          predicate,
          registrationFingerprint: coreSearchStaffRegistrationFingerprint(unitRegistration, profileFingerprint),
          tenantWide: false,
          unit: unitRegistration.unit,
        })),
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
        binding: 'crm-staff-search-postgres',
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

/** The CRM documents on the runtime role. */
const openDocuments = Effect.fn('CrmStaffSearchPostgres.documents')(function* openDocuments() {
  const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
  const reactivity = yield* Reactivity.make;
  const client = yield* PgClient.make({ url: Redacted.make(connections.runtime.connectionString) }).pipe(
    Effect.provideService(Reactivity.Reactivity, reactivity),
  );
  return yield* makeWithDefaults({ relations: crmRelations }).pipe(Effect.provideService(PgClient.PgClient, client));
});
type Documents = Effect.Success<ReturnType<typeof openDocuments>>;

const companyOf = (scope: OperationalScope) =>
  and(eq(crmStates.tenantId, scope.tenantId), eq(crmStates.legalEntityId, scope.legalEntityId ?? scope.tenantId));

/** Stores revision `revision` of the company's document and writes its changed entries in that same transaction. */
const commitRevision = (
  documents: Documents,
  corpus: InMemoryCoreSearchStaffCorpus,
  scope: OperationalScope,
  documentsOf: { readonly next: CrmState; readonly previous: CrmState },
  revision: number,
) =>
  documents
    .transaction((raw) =>
      Effect.gen(function* commitDocument() {
        const transaction = yield* installOperationalScope(raw, scope, ENROLLMENT);
        const state = yield* Schema.encodeEffect(CrmStateSchema)(documentsOf.next);
        const legalEntityId = scope.legalEntityId ?? '';
        yield* revision === 1
          ? transaction.insert(crmStates).values({ legalEntityId, revision, state, tenantId: scope.tenantId })
          : transaction.update(crmStates).set({ revision, state }).where(companyOf(scope));
        const [stored] = yield* transaction.select().from(crmStates).where(companyOf(scope));
        const decoded = yield* Schema.decodeUnknownEffect(CrmStateSchema)(withDefaultSlices(stored?.state));
        yield* writeCrmStaffEntries(transaction, scope, legalEntityId, documentsOf.previous, decoded, revision);
      }),
    )
    .pipe(
      Effect.provideService(CoreSearchStaffWriters, {
        forTransaction: () => Effect.succeed(corpus.writer(clientStaffIndexUnit.writerModuleKey)),
      }),
    );

const removeDocument = (documents: Documents, scope: OperationalScope) =>
  documents.transaction((raw) =>
    installOperationalScope(raw, scope, ENROLLMENT).pipe(
      Effect.flatMap((transaction) => transaction.delete(crmStates).where(companyOf(scope))),
    ),
  );

/** The record ids of one CRM document: a salesperson, its client with a contact, and another client. */
interface CrmIds {
  readonly contact: string;
  readonly other: string;
  readonly own: string;
  readonly salesperson: string;
}

/** A CRM document of one salesperson of Principal `repId` and two clients, the first owned by that salesperson. */
const documentOf = (repId: string, active: boolean, ids: CrmIds) => {
  const stamps = { createdAt: '2026-12-01T09:00:00.000Z', createdBy: repId, updatedAt: '2026-12-01T09:00:00.000Z' };
  return Schema.decodeUnknownSync(CrmStateSchema)(
    withDefaultSlices({
      clients: {
        assignmentHistory: [],
        contacts: [
          { ...stamps, clientId: ids.own, id: ids.contact, name: 'Jana Dvořáková', role: 'Nákupčí', status: 'active' },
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
        ],
      },
      salespeople: [{ active, id: ids.salesperson, name: 'Petra Obchodní', principalId: repId }],
    }),
  );
};

const crmStaffSearch = Effect.fn('CrmStaffSearchPostgres.run')(function* crmStaffSearch() {
  const crypto = yield* SecureRandom.SecureRandom;
  const tenantId = yield* crypto.uuidV4();
  const legalEntityId = yield* crypto.uuidV4();
  const repId = yield* crypto.uuidV4();
  const ids: CrmIds = {
    contact: yield* crypto.uuidV4(),
    other: yield* crypto.uuidV4(),
    own: yield* crypto.uuidV4(),
    salesperson: yield* crypto.uuidV4(),
  };
  const scope: OperationalScope = {
    ...Schema.decodeSync(TrustedPrincipalContextSchema)({
      authBindingId: yield* crypto.uuidV4(),
      authContextRef: 'session:crm-staff-search-postgres',
      authMethod: 'session',
      legalEntityId,
      principalId: repId,
      tenantId,
    }),
    correlationId: 'crm-staff-search-postgres',
  };
  expect(registrations.map(({ listRead }) => listRead?.accessDeclaration.key ?? '').toSorted()).toStrictEqual([
    'demo.crm.client.list',
    'demo.crm.contact.list',
  ]);
  const corpus = yield* servingCorpus(scope);
  const documents = yield* openDocuments();
  yield* Effect.addFinalizer(() => removeDocument(documents, scope).pipe(Effect.orDie));

  const empty = Schema.decodeUnknownSync(CrmStateSchema)(withDefaultSlices({}));
  const first = documentOf(repId, true, ids);
  yield* commitRevision(documents, corpus, scope, { next: first, previous: empty }, 1);

  const every = authorizationOf(legalEntityId, { groups: [] });
  const assigned = authorizationOf(legalEntityId, {
    groups: [
      {
        clauses: [
          {
            conditions: [
              { _tag: 'AssignedTo', holder: { _tag: 'Principal', principalId: PrincipalIdSchema.make(repId) } },
            ],
          },
        ],
      },
    ],
  });
  const none = authorizationOf(legalEntityId);
  // Found right after the write: the clients by their names, the contact by its own name and by its client's name.
  expect(yield* searchAs(corpus, scope, every, 'Pekárna')).toStrictEqual({
    ids: [ids.contact, ids.other, ids.own].toSorted(),
    total: 3,
  });
  expect(yield* searchAs(corpus, scope, every, 'Dvořáková')).toStrictEqual({ ids: [ids.contact], total: 1 });
  // The salesperson finds only its own client's records; the other client is neither found nor counted.
  expect(yield* searchAs(corpus, scope, assigned, 'Pekárna')).toStrictEqual({
    ids: [ids.contact, ids.own].toSorted(),
    total: 2,
  });
  expect(yield* searchAs(corpus, scope, assigned, 'Kopec')).toStrictEqual({ ids: [], total: 0 });
  // A caller without the CRM list reads finds nothing.
  expect(yield* searchAs(corpus, scope, none, 'Pekárna')).toStrictEqual({ ids: [], total: 0 });

  // Deactivating the salesperson takes its clients out of its reach in the commit that deactivates it.
  const second = documentOf(repId, false, ids);
  yield* commitRevision(documents, corpus, scope, { next: second, previous: first }, 2);
  expect(yield* searchAs(corpus, scope, assigned, 'Pekárna')).toStrictEqual({ ids: [], total: 0 });
  expect((yield* searchAs(corpus, scope, every, 'Vlnka')).total).toBe(2);
});

it.layer(NodeCrypto.layer, { excludeTestServices: true })((suite) => {
  suite.effect('CRM clients and contacts are found in the commit that writes them, only within the reach', () =>
    crmStaffSearch().pipe(Effect.scoped),
  );
});
