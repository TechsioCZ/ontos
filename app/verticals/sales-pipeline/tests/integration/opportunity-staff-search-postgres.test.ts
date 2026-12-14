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

import { SalesPipelineStateSchema } from '../../shared/apis/records.ts';
import type { SalesPipelineState } from '../../shared/apis/records.ts';
import { salesPipelineRelations, salesPipelineStates } from '../../src/database/schema.ts';
import { opportunityStaffIndexUnit } from '../../src/search/opportunity.staff-index.ts';
import { writeOpportunityStaffEntries } from '../../src/services/opportunity-staff-index.service.ts';
import { salesPipelineManifest } from '../../vertical.manifest.ts';

/*
 * The Opportunity unit of the OntOS Search staff corpus on real PostgreSQL: each pipeline document revision is written
 * by the runtime role in its company-scoped transaction, and the Opportunity entries are written in that transaction
 * from the document as stored. The staff corpus is Core's in-memory corpus (the oracle of the Core definer routines, whose
 * PostgreSQL behaviour Core tests), admitting exactly the manifest's units. A caller with the Opportunity read finds
 * the Opportunity right after the write; an entrusted-only caller finds only the Opportunities entrusted to it, a
 * caller without the unit finds nothing, and the hidden Opportunities are never counted.
 */

const registrations = projectOntosStaffSearchRegistrations(salesPipelineManifest) ?? [];
const registration = registrations.find(({ unit }) => unit.resourceType === opportunityStaffIndexUnit.resourceType);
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
const servingCorpus = Effect.fn('OpportunityStaffSearchPostgres.corpus')(function* servingCorpus(
  scope: OperationalScope,
) {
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
  const writer = corpus.writer(opportunityStaffIndexUnit.writerModuleKey);
  // A staff epoch changes tenant-wide, never in a company's scope.
  const tenantWide = Struct.omit(scope, ['legalEntityId']);
  const opened = yield* writer.changeEpoch({ kind: 'begin-first', unit: opportunityStaffIndexUnit }, tenantWide);
  yield* writer.changeEpoch(
    {
      expectedEpoch: CORE_SEARCH_STAFF_NO_EPOCH,
      kind: 'flip',
      nextEpoch: opened.buildingEpoch ?? '',
      unit: opportunityStaffIndexUnit,
    },
    tenantWide,
  );
  return corpus;
});

/** The caller's authorization: the Opportunity unit in the company under `predicate`, or no unit at all. */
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
            unit: opportunityStaffIndexUnit,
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
        binding: 'opportunity-staff-search-postgres',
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

/** The pipeline documents on the runtime role. */
const openDocuments = Effect.fn('OpportunityStaffSearchPostgres.documents')(function* openDocuments() {
  const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
  const reactivity = yield* Reactivity.make;
  const client = yield* PgClient.make({ url: Redacted.make(connections.runtime.connectionString) }).pipe(
    Effect.provideService(Reactivity.Reactivity, reactivity),
  );
  return yield* makeWithDefaults({ relations: salesPipelineRelations }).pipe(
    Effect.provideService(PgClient.PgClient, client),
  );
});
type Documents = Effect.Success<ReturnType<typeof openDocuments>>;

const companyOf = (scope: OperationalScope) =>
  and(
    eq(salesPipelineStates.tenantId, scope.tenantId),
    eq(salesPipelineStates.legalEntityId, scope.legalEntityId ?? scope.tenantId),
  );

/** Stores revision `revision` of the company's document and writes its changed entries in that same transaction. */
const commitRevision = (
  documents: Documents,
  corpus: InMemoryCoreSearchStaffCorpus,
  scope: OperationalScope,
  documentsOf: { readonly next: SalesPipelineState; readonly previous: SalesPipelineState },
  revision: number,
) =>
  documents
    .transaction((raw) =>
      Effect.gen(function* commitDocument() {
        const transaction = yield* installOperationalScope(raw, scope, ENROLLMENT);
        const state = yield* Schema.encodeEffect(SalesPipelineStateSchema)(documentsOf.next);
        const legalEntityId = scope.legalEntityId ?? '';
        yield* revision === 1
          ? transaction.insert(salesPipelineStates).values({ legalEntityId, revision, state, tenantId: scope.tenantId })
          : transaction.update(salesPipelineStates).set({ revision, state }).where(companyOf(scope));
        const [stored] = yield* transaction.select().from(salesPipelineStates).where(companyOf(scope));
        const decoded = yield* Schema.decodeUnknownEffect(SalesPipelineStateSchema)(stored?.state);
        yield* writeOpportunityStaffEntries(transaction, scope, legalEntityId, documentsOf.previous, decoded, revision);
      }),
    )
    .pipe(
      Effect.provideService(CoreSearchStaffWriters, {
        forTransaction: () => Effect.succeed(corpus.writer(opportunityStaffIndexUnit.writerModuleKey)),
      }),
    );

const removeDocument = (documents: Documents, scope: OperationalScope) =>
  documents.transaction((raw) =>
    installOperationalScope(raw, scope, ENROLLMENT).pipe(
      Effect.flatMap((transaction) => transaction.delete(salesPipelineStates).where(companyOf(scope))),
    ),
  );

/** A pipeline document, as `[id, entrusted Principal, title, archived]`. */
const documentOf = (scope: OperationalScope, opportunities: readonly (readonly [string, string, string, boolean])[]) =>
  Schema.decodeUnknownSync(SalesPipelineStateSchema)({
    opportunities: opportunities.map(([id, entrusted, title, archived]) => {
      const opportunity = {
        amountMinor: 1_250_000,
        createdAt: '2026-12-01T09:00:00.000Z',
        currency: 'CZK',
        entrustedPrincipalRef: { principalId: entrusted, tenantId: scope.tenantId },
        expectedCloseDate: '2027-01-31',
        id,
        lines: [],
        partyId: id,
        probability: 50,
        stage: 'PROPOSAL',
        stageHistory: [],
        title,
        updatedAt: '2026-12-01T09:00:00.000Z',
      };
      return archived ? { ...opportunity, archivedAt: '2026-12-02T09:00:00.000Z' } : opportunity;
    }),
  });

const opportunityStaffSearch = Effect.fn('OpportunityStaffSearchPostgres.run')(function* opportunityStaffSearch() {
  const crypto = yield* SecureRandom.SecureRandom;
  const tenantId = yield* crypto.uuidV4();
  const legalEntityId = yield* crypto.uuidV4();
  const partnerId = yield* crypto.uuidV4();
  const otherId = yield* crypto.uuidV4();
  const own = yield* crypto.uuidV4();
  const foreign = yield* crypto.uuidV4();
  const scope: OperationalScope = {
    ...Schema.decodeSync(TrustedPrincipalContextSchema)({
      authBindingId: yield* crypto.uuidV4(),
      authContextRef: 'session:opportunity-staff-search-postgres',
      authMethod: 'session',
      legalEntityId,
      principalId: partnerId,
      tenantId,
    }),
    correlationId: 'opportunity-staff-search-postgres',
  };
  expect(registration?.listRead?.accessDeclaration.key).toBe('demo.sales-pipeline.opportunity.list');
  const corpus = yield* servingCorpus(scope);
  const documents = yield* openDocuments();
  yield* Effect.addFinalizer(() => removeDocument(documents, scope).pipe(Effect.orDie));

  const empty = documentOf(scope, []);
  const first = documentOf(scope, [
    [own, partnerId, 'Dodávka regálů Kovošrot', false],
    [foreign, otherId, 'Dodávka regálů Pekárna Vlnka', false],
  ]);
  yield* commitRevision(documents, corpus, scope, { next: first, previous: empty }, 1);

  const every = authorizationOf(registration, legalEntityId, { groups: [] });
  const entrustedOnly = authorizationOf(registration, legalEntityId, {
    groups: [
      {
        clauses: [
          {
            conditions: [
              { _tag: 'EntrustedTo', holder: { _tag: 'Principal', principalId: PrincipalIdSchema.make(partnerId) } },
            ],
          },
        ],
      },
    ],
  });
  const none = authorizationOf(registration, legalEntityId);
  // Found right after the write by a caller the Opportunity read admits; the entrusted-only caller finds its own.
  expect(yield* searchAs(corpus, scope, every, 'regálů')).toStrictEqual({ ids: [own, foreign].toSorted(), total: 2 });
  expect(yield* searchAs(corpus, scope, entrustedOnly, 'regálů')).toStrictEqual({ ids: [own], total: 1 });
  // A caller without the Opportunity read finds nothing, and the hidden Opportunities are not counted.
  expect(yield* searchAs(corpus, scope, none, 'regálů')).toStrictEqual({ ids: [], total: 0 });
  expect(yield* searchAs(corpus, scope, entrustedOnly, 'Vlnka')).toStrictEqual({ ids: [], total: 0 });

  // An archived Opportunity is listed nowhere and leaves the corpus in the commit that archives it.
  const second = documentOf(scope, [
    [own, partnerId, 'Dodávka regálů Kovošrot', true],
    [foreign, otherId, 'Dodávka regálů Pekárna Vlnka', false],
  ]);
  yield* commitRevision(documents, corpus, scope, { next: second, previous: first }, 2);
  expect(yield* searchAs(corpus, scope, every, 'Kovošrot')).toStrictEqual({ ids: [], total: 0 });
});

it.layer(NodeCrypto.layer, { excludeTestServices: true })((suite) => {
  suite.effect('an Opportunity is found in the commit that writes it, only by a caller its reach admits', () =>
    opportunityStaffSearch().pipe(Effect.scoped),
  );
});
