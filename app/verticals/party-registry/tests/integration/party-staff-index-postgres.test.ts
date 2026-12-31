import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { CoreSearchStructuredBinding } from '@app/core-runtime';
import type { ListAccessPredicate } from '@app/core-runtime/access/decision/list-access';
import type { OperationalScope } from '@app/core-runtime/operations/context';
import {
  coreSearchStaffRegistrationFingerprint,
  CoreSearchStaffWriters,
} from '@app/core-runtime/search/foundation/contracts';
import type {
  CoreSearchStaffAuthorization,
  CoreSearchStaffWritersService,
} from '@app/core-runtime/search/foundation/contracts';
import { LexicalScopeSchema } from '@app/core-runtime/search/lexical/contracts';
import type { LexicalRequestInput } from '@app/core-runtime/search/lexical/contracts';
import { projectOntosStaffSearchRegistrations } from '@app/core-runtime/modules/manifest';
import {
  CoreSearchProjectionUnitSchema,
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
  CoreSearchStructuredProfileSchema,
} from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredPage } from '@app/core-runtime/search/structured/contracts';
import { makeInMemoryCoreSearchStaffCorpus } from '@app/core-runtime/search/structured/in-memory';
import { addTestGatewayScopeGrantCleanup } from '@app/core-runtime/testing/gateway-scope-grant';
import { NodeCrypto } from '@effect/platform-node';
import { and, eq } from 'drizzle-orm';
import { Layer, DateTime, Effect, Schema } from 'effect';
import type { SqlError } from 'effect/sql/SqlError';
import { expect, it } from 'effect-rstest';

import { makeTestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import { purgeFixtureRows } from '../../../../packages/core-runtime/tests/support/fixture-cleanup.ts';
import { partySubjectKeyFromString } from '../../shared/domain/identity-contracts.ts';
import {
  duplicateCandidateCaseParties,
  duplicateCandidateCases,
  parties,
  partyFactAssertionIdentities,
  partyFactAssertions,
  partyMatchDecisions,
  partyOfficialIdentifiers,
  partyRelations,
} from '../../src/db/schema.ts';
import type { PartyTransaction } from '../../src/db/types.ts';
import { transitionPartyRecord } from '../../src/services/party-identity-persistence.service.ts';
import { createOrMatchParty } from '../../src/services/party-matching-persistence.service.ts';
import {
  partyStaffIndexForTransaction,
  firstBuildPartyStaffIndex,
} from '../../src/services/party-staff-index.service.ts';
import type { PartyStaffIndexTransaction } from '../../src/services/party-staff-index.service.ts';
import { partyStaffIndexUnit } from '../../src/search/party.staff-index.ts';
import { partyRegistryManifest } from '../../vertical.manifest.ts';
import {
  establishPartyGatewayScope,
  openBoundaryDatabases,
  openPartyBoundaryClients,
  registerPartyGatewayScope,
} from '../support/database-boundary.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * The Party unit of the OntOS Search staff corpus on real PostgreSQL: every Party change below runs
 * through the real Party persistence in a Party Registry request transaction (`party_registry_runtime`
 * under the gateway scope) and refreshes the Party's entry in that same transaction with the real
 * owner statements (merge chain, row lock, entry revision allocation, Party names). The
 * staff writer is Core's in-memory staff corpus (the oracle of the Core definer routines, whose own
 * PostgreSQL behaviour Core tests), bound to Party Registry and admitting exactly the manifest's
 * units. The rebuild reads the owner in its own short transactions.
 */

const tenantId = 'bd100000-0000-4000-8000-000000000001';
const principalId = 'bd200000-0000-4000-8000-000000000001';
const STAFF_CONSUMER = 'ontos-search' as const;
const BUSINESS_NAME = 'Novák Strojírny';
const ICO = '27074358';

const scope: OperationalScope = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: 'bd200000-0000-4000-8000-000000000002',
    authContextRef: 'better-auth-session:party-staff-index-postgres',
    authMethod: 'session',
    principalId,
    tenantId,
  }),
  correlationId: 'party-staff-index-postgres',
};

/** The Party Registry registrations exactly as the deployment contract publishes them. */
const registrations = projectOntosStaffSearchRegistrations(partyRegistryManifest) ?? [];
const partyRegistration = registrations.find(({ unit }) => unit.resourceType === partyStaffIndexUnit.resourceType);
if (partyRegistration?.listRead === undefined) {
  throw new Error('The installed Party registration binds no governed LIST read');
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
const lexicalScopeInput = {
  actualLanguage: 'cs',
  consumer: STAFF_CONSUMER,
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
  moduleId: STAFF_CONSUMER,
  projection: { projectionKey: 'ontos-search.staff', sliceKey: 'corpus-1', writerModuleKey: STAFF_CONSUMER },
  resourceType: 'ontos-search.entry',
  tenantId,
} as const;

const staffCorpusUnit = Schema.decodeSync(CoreSearchProjectionUnitSchema)(corpusInput);

const everyRow: ListAccessPredicate = { groups: [{ clauses: [{ conditions: [{ _tag: 'AllInScope' }] }] }] };
/** A staff caller whose Party LIST decision admits the tenant-wide context. */
const reader: CoreSearchStaffAuthorization = {
  units: [
    {
      hiddenTitle: false,
      hiddenWeightClasses: [],
      legalEntityIds: [],
      predicate: everyRow,
      registrationFingerprint: coreSearchStaffRegistrationFingerprint(partyRegistration, profileFingerprint),
      tenantWide: true,
      unit: partyStaffIndexUnit,
    },
  ],
};
const textQuery = (query: string) => ({
  binding: 'party-staff-index-postgres',
  counts: [],
  filters: [],
  include: { matchedMembers: 0, total: true },
  lexical: {
    query,
    request: {
      policy: { morphology: { kind: 'disabled' }, prefix: false, synonyms: false, typo: { kind: 'disabled' } },
      rules: [],
      scope: lexicalScopeInput,
      slots: [{ alternatives: [{ kind: 'token', text: query }], id: 'slot-0' }],
    } satisfies LexicalRequestInput,
  },
  order: { kind: 'name' as const },
  pageSize: 10,
  profileFingerprint,
  unit: corpusInput,
});
const hitIds = (page: CoreSearchStructuredPage): readonly string[] =>
  page.hits.map(({ document }) => document.ref.resourceId);

/** The owner transaction the staff index runs on: the Party request transaction under the gateway scope. */
const staffTransaction = (transaction: PartyTransaction): PartyStaffIndexTransaction => ({
  invoke: () => Effect.die('The Party staff index invokes no Core routine of its own'),
  scope: { tenantId },
  select: transaction.select.bind(transaction),
  update: transaction.update.bind(transaction),
});

it.layer(Layer.merge(NodeCrypto.layer, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'real PostgreSQL Party changes refresh the Party entry in their own transaction and a rebuild serves the owner',
    () =>
      Effect.gen(function* partyStaffIndexPostgres() {
        const clients = yield* openPartyBoundaryClients({ runtimeMaxConnections: 2 });
        const { admin, runtime } = yield* openBoundaryDatabases(
          (client) => makeTestDatabaseFromClient(client, partyRelations),
          clients,
        );
        const assertion = yield* registerPartyGatewayScope(clients, { tenantId });
        yield* addTestGatewayScopeGrantCleanup(clients.admin, [tenantId]);
        const cleanup = purgeFixtureRows(
          [
            partyMatchDecisions,
            duplicateCandidateCaseParties,
            duplicateCandidateCases,
            partyOfficialIdentifiers,
            partyFactAssertions,
            // The registry references parties with ON DELETE RESTRICT and survives the assertion it
            // was registered for, so it drops between the assertions and their Party.
            partyFactAssertionIdentities,
            parties,
          ].map((table) => admin.delete(table).where(eq(table.tenantId, tenantId))),
        );
        yield* Effect.acquireRelease(cleanup, () => cleanup.pipe(Effect.orDie));

        const corpus = yield* makeInMemoryCoreSearchStaffCorpus({
          binding,
          corpus: staffCorpusUnit,
          units: registrations,
        });
        const writers: CoreSearchStaffWritersService = {
          forTransaction: () => Effect.succeed(corpus.writer(partyStaffIndexUnit.writerModuleKey)),
        };
        /** One Party change in one request transaction, refreshing the Party's entry before it commits. */
        const change = <Value, Failure>(
          operation: (transaction: PartyTransaction) => Effect.Effect<Value, Failure>,
          partyIdOf: (value: Value) => string,
        ) =>
          runtime.transaction((transaction) =>
            Effect.gen(function* partyChange() {
              yield* establishPartyGatewayScope(transaction, assertion);
              const value = yield* operation(transaction);
              const indexParty = yield* partyStaffIndexForTransaction(staffTransaction(transaction), scope);
              yield* indexParty(partyIdOf(value));
              return value;
            }).pipe(Effect.provideService(CoreSearchStaffWriters, writers)),
          );
        const rebuild = firstBuildPartyStaffIndex<SqlError, never>({
          companies: Effect.succeed([]),
          scope,
          transaction: (_rebuildScope, use) =>
            runtime.transaction((transaction) =>
              establishPartyGatewayScope(transaction, assertion).pipe(
                Effect.orDie,
                Effect.andThen(use(staffTransaction(transaction))),
                Effect.provideService(CoreSearchStaffWriters, writers),
              ),
            ),
        });
        const search = (query: string) => corpus.queryPage(textQuery(query), reader, scope).pipe(Effect.map(hitIds));

        // The first rebuild of an empty tenant serves the unit; live refreshes reach it from then on.
        yield* rebuild;
        const created = yield* change(
          (transaction) =>
            createOrMatchParty(transaction, {
              actionInvocationId: 'bd300000-0000-4000-8000-000000000001',
              candidate: {
                businessName: BUSINESS_NAME,
                evidenceRefs: ['evidence-artifact:party-staff-index:registry'],
                officialIdentifiers: [{ identifierType: 'ICO', value: ICO }],
                partyType: 'ORGANIZATION',
                provenance: { method: 'REGISTRY', source: 'party-staff-index-test' },
                subjectEvidence: [
                  {
                    basis: 'REVIEWED_DOCUMENT',
                    evidenceRef: 'record/staff-index',
                    kind: 'ACTOR_ATTESTATION',
                    observedSubject: 'ORGANIZATION',
                    statement: 'Reviewed this external organization',
                    subjectKey: partySubjectKeyFromString('staff-index-subject'),
                  },
                ],
                validFrom: DateTime.makeUnsafe('2020-01-01T00:00:00.000Z'),
              },
              principalId,
              tenantId,
            }),
          (result) => (result.outcome === 'AMBIGUOUS' ? result.caseRef.resourceId : result.partyRef.resourceId),
        );
        if (created.outcome !== 'CREATED') {
          return yield* Effect.die(new Error('A new organization with a strong identifier must create one Party'));
        }
        const partyId = created.partyRef.resourceId;
        expect(yield* search('Strojírny')).toStrictEqual([partyId]);
        // The current official identifier is never a staff match: only the governed Party reads decide it.
        expect(yield* search(ICO)).toStrictEqual([]);
        const [revised] = yield* admin
          .select({ revision: parties.staffEntryRevision })
          .from(parties)
          .where(and(eq(parties.tenantId, tenantId), eq(parties.partyId, partyId)));
        // The refresh allocated the durable entry revision in the owner write: one more than the stored one.
        expect(revised?.revision).toBe(2n);

        // A first-build sweep leaves the serving epoch alone.
        expect(yield* rebuild).toEqual({ servingEpoch: expect.any(String) });

        // Archiving the Party tombstones its entry in the archiving transaction.
        const [stored] = yield* admin
          .select({ revision: parties.revision })
          .from(parties)
          .where(and(eq(parties.tenantId, tenantId), eq(parties.partyId, partyId)));
        yield* change(
          (transaction) => transitionPartyRecord(transaction, tenantId, partyId, stored?.revision ?? 0, 'ARCHIVED'),
          () => partyId,
        );
        expect(yield* search('Strojírny')).toStrictEqual([]);
      }).pipe(Effect.scoped),
  );
});
