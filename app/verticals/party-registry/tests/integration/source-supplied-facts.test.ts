import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { NodeCrypto } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { and, eq } from 'drizzle-orm';
import { EffectLogger } from 'drizzle-orm/effect-core';
import { DefaultServices, make } from 'drizzle-orm/effect-postgres';
import { ConfigProvider, Effect, Layer, Match, Result, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { assert, expect, it } from 'effect-rstest';

import { AddContactPointPayloadSchema } from '../../shared/actions/add-contact-point.ts';
import { OrganizationBusinessSourceStatement } from '../../shared/apis/organization-record-facts.ts';
import type { PartyRefSchema } from '../../shared/resources/party.ts';
import { PartyCandidateSchema } from '../../shared/domain/identity-contracts.ts';
import type { PartyCandidate } from '../../shared/domain/identity-contracts.ts';
import {
  duplicateCandidateCases,
  parties,
  partyFactAssertions,
  partyOfficialIdentifiers,
  partyRelations,
} from '../../src/db/schema.ts';
import { PartyMatchDecisionResponseSchema } from '../../shared/apis/party-match-decision.ts';
import { PartyCorrectionCommandSchema } from '../../shared/domain/correction-contracts.ts';
import { correctPartyFactRecord } from '../../src/services/party-correction.service.ts';
import { updatePartyIdentityRecord } from '../../src/services/party-identity-persistence.service.ts';
import { PartyClientSourcePrivacy } from '../../src/services/party-client-source-evidence.service.ts';
import { addContactPointSourceRecord } from '../../src/services/party-source-lifecycle.service.ts';
import {
  createOrMatchParty,
  findMatchDecision,
  recordSourceCreateReceipt,
  recoverPartySourceEffectReceipt,
  resolveDuplicateCandidateCreate,
  resolveDuplicateCandidateMatch,
} from '../../src/services/party-matching-persistence.service.ts';
import {
  openPartyBoundaryClients,
  openBoundaryDatabases,
  registerPartyGatewayScope,
  establishPartyGatewayScope,
} from '../support/database-boundary.ts';

const tenantId = 'bc110000-0000-4000-8000-0000000000a1';
const legalEntityId = 'bc120000-0000-4000-8000-0000000000a1';
const principalId = 'bc130000-0000-4000-8000-0000000000a1';
const source = {
  issuer: 'internal-supplied-facts',
  namespace: 'customer-register',
  recordType: 'customer',
  routeRef: 'internal-supplied-facts-route',
};
const otherSource = { ...source, issuer: 'internal-other-issuer', routeRef: 'internal-other-issuer-route' };
const contactSource = { ...source, namespace: 'contact-register', recordType: 'contact' };
const otherContactSource = { ...otherSource, namespace: 'contact-register', recordType: 'contact' };
const instant = '2020-01-01T00:00:00.000Z';
const services = NodeCrypto.layer.pipe(Layer.provideMerge(DefaultServices));

const dic = (value: string) => [{ identifierType: 'CZ_DIC' as const, value }];
const person = (
  chosen: typeof source,
  names: { readonly firstName?: string; readonly lastName?: string },
  recordId: string,
  occurrenceId: string,
  officialIdentifiers: readonly { readonly identifierType: 'CZ_DIC'; readonly value: string }[] = [],
) =>
  Schema.decodeUnknownEffect(PartyCandidateSchema)({
    partyType: 'PERSON',
    ...names,
    officialIdentifiers,
    evidenceRefs: [],
    validFrom: instant,
    provenance: { source: chosen.routeRef, method: 'CLIENT_SOURCE_ASSERTION' },
    subjectEvidence: [
      {
        source: chosen,
        recordId,
        occurrenceId,
        kind: 'CLIENT_SOURCE_ASSERTION',
        subjectKey: recordId,
        observedSubject: 'PERSON',
        statement: 'INTERNAL explicit person source declaration',
        sourceObservedAt: instant,
      },
    ],
  });
const organization = (chosen: typeof source, businessName: string, recordId: string, occurrenceId: string) =>
  Schema.decodeUnknownEffect(PartyCandidateSchema)({
    partyType: 'ORGANIZATION',
    businessName,
    officialIdentifiers: [],
    evidenceRefs: [],
    validFrom: instant,
    provenance: { source: chosen.routeRef, method: 'CLIENT_SOURCE_ASSERTION' },
    subjectEvidence: [
      {
        source: chosen,
        recordId,
        occurrenceId,
        kind: 'CLIENT_SOURCE_ASSERTION',
        subjectKey: recordId,
        observedSubject: 'ORGANIZATION',
        statement: OrganizationBusinessSourceStatement,
        sourceObservedAt: instant,
      },
    ],
  });

type Created = ReturnType<typeof createOrMatchParty>;
type Receipted = ReturnType<typeof recordSourceCreateReceipt>;
type Recovered = ReturnType<typeof recoverPartySourceEffectReceipt>;
type AddedContact = ReturnType<typeof addContactPointSourceRecord>;
interface PartyNames {
  readonly businessName: string | null;
  readonly firstName: string | null;
  readonly lastName: string | null;
  readonly revision: number;
}
interface Harness {
  /** The states of the tenant's duplicate cases that hold a candidate with this last name. */
  readonly caseStates: (lastName: string) => Effect.Effect<readonly string[]>;
  /** An operator's decision on an open case: it is this existing Party, or a new one is created. */
  readonly resolveMatch: (
    caseId: string,
    partyId: string,
  ) => Effect.Effect<
    Effect.Success<ReturnType<typeof resolveDuplicateCandidateMatch>>,
    Effect.Error<ReturnType<typeof resolveDuplicateCandidateMatch>>
  >;
  readonly resolveCreate: (
    caseId: string,
  ) => Effect.Effect<
    Effect.Success<ReturnType<typeof resolveDuplicateCandidateCreate>>,
    Effect.Error<ReturnType<typeof resolveDuplicateCandidateCreate>>
  >;
  readonly create: (
    candidate: PartyCandidate,
  ) => Effect.Effect<Effect.Success<Created>, Effect.Error<Created> | Effect.Error<Receipted>>;
  /** The Party's names as rows: one when it exists. */
  readonly current: (partyId: string) => Effect.Effect<readonly PartyNames[]>;
  /** The Party's current official identifiers as `type:value`. */
  readonly identifiers: (partyId: string) => Effect.Effect<readonly string[]>;
  readonly recover: (candidate: PartyCandidate) => Recovered;
  /** A staff identity update of the Party's last name (a new revision). */
  readonly updateLastName: (
    partyId: string,
    expectedRevision: number,
    lastName: string,
  ) => ReturnType<typeof updatePartyIdentityRecord>;
  /** A staff correction of the Party's current last name assertion. */
  readonly correctLastName: (
    partyId: string,
    lastName: string,
  ) => Effect.Effect<
    Effect.Success<ReturnType<typeof correctPartyFactRecord>>,
    Effect.Error<ReturnType<typeof correctPartyFactRecord>> | Schema.SchemaError
  >;
  /** The match-decision Read's record, as the Read decodes it. */
  readonly readDecision: (decisionId: string) => ReturnType<typeof findMatchDecision>;
  readonly addEmail: (
    partyRef: typeof PartyRefSchema.Type,
    chosen: typeof contactSource,
    recordId: string,
    value: string,
  ) => Effect.Effect<Effect.Success<AddedContact>, Effect.Error<AddedContact> | Schema.SchemaError>;
}

/** One operator decision on an open duplicate case, as the review Actions pass it to the owner. */
const reviewOf = (
  crypto: SecureRandom.SecureRandom['Service'],
  sourceScope: Parameters<typeof createOrMatchParty>[1]['sourceScope'] & object,
  candidateCaseId: string,
) =>
  Effect.map(crypto.uuidV4().pipe(Effect.orDie), (actionInvocationId) => ({
    actionInvocationId,
    candidateCaseId,
    expectedRevision: 1,
    legalEntityId,
    principalId,
    reason: 'Operator decision on the duplicate candidate',
    sourceScope,
    tenantId,
  }));

/** One rolled-back transaction on the real Party owner database with two bound issuers. */
const inRolledBackTransaction = <Failure>(
  privacy: 'ALLOWED' | 'ORGANIZATION_BUSINESS_ALLOWED',
  run: (harness: Harness) => Effect.Effect<void, Failure>,
) =>
  Effect.gen(function* suppliedFactsHarness() {
    const clients = yield* openPartyBoundaryClients();
    const crypto = yield* SecureRandom.SecureRandom;
    const { runtime } = yield* openBoundaryDatabases(
      (client) =>
        make({ relations: partyRelations }).pipe(
          Effect.provideService(PgClient.PgClient, client),
          Effect.provideService(EffectLogger, { logQuery: () => Effect.void }),
        ),
      clients,
    );
    const grant = yield* registerPartyGatewayScope(clients, { tenantId, legalEntityId });
    const scope = {
      ...(yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
        tenantId,
        legalEntityId,
        principalId,
        authMethod: 'api_key',
        authBindingId: principalId,
        authContextRef: 'api_key:internal-supplied-facts',
      })),
      correlationId: 'internal-supplied-facts',
    };
    const bindings = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Json))(
      [source, otherSource, contactSource, otherContactSource].map((bound) => ({
        ...bound,
        tenantId,
        principalId,
        authMethod: 'api_key',
      })),
    );
    const completed = yield* runtime
      .transaction((transaction) =>
        Effect.gen(function* suppliedFactsTransaction() {
          yield* establishPartyGatewayScope(transaction, grant);
          const create: Harness['create'] = (candidate) =>
            Effect.gen(function* createSource() {
              const invocation = yield* crypto.uuidV4();
              const result = yield* createOrMatchParty(transaction, {
                tenantId,
                principalId,
                actionInvocationId: invocation,
                candidate,
                sourceScope: scope,
                legalEntityId,
              });
              yield* recordSourceCreateReceipt(transaction, scope, invocation, result.decisionRef.resourceId);
              return result;
            });
          const current: Harness['current'] = (partyId) =>
            transaction
              .select({
                businessName: parties.businessName,
                firstName: parties.firstName,
                lastName: parties.lastName,
                revision: parties.revision,
              })
              .from(parties)
              .where(and(eq(parties.tenantId, tenantId), eq(parties.partyId, partyId)))
              .pipe(Effect.orDie);
          const identifiers: Harness['identifiers'] = (partyId) =>
            transaction
              .select({
                identifierTypeKey: partyOfficialIdentifiers.identifierTypeKey,
                normalizedValue: partyOfficialIdentifiers.normalizedValue,
              })
              .from(partyOfficialIdentifiers)
              .where(
                and(
                  eq(partyOfficialIdentifiers.tenantId, tenantId),
                  eq(partyOfficialIdentifiers.partyId, partyId),
                  eq(partyOfficialIdentifiers.state, 'ACTIVE'),
                  eq(partyOfficialIdentifiers.isCurrent, true),
                ),
              )
              .pipe(
                Effect.orDie,
                Effect.map((rows) => rows.map((row) => `${row.identifierTypeKey}:${row.normalizedValue}`)),
              );
          const addEmail: Harness['addEmail'] = (partyRef, chosen, recordId, value) =>
            Effect.gen(function* addSourceEmail() {
              const add = yield* Schema.decodeUnknownEffect(AddContactPointPayloadSchema)({
                sourceReference: { source: chosen, recordId, occurrenceId: `${recordId}-add` },
                partyRef,
                contactPoint: { type: 'EMAIL', value, preferred: false },
                privacyClassification: 'PERSONAL',
                provenance: { authoritative: false, method: 'DECLARED_BY_PARTY', source: 'PARTY_DECLARATION' },
                validFrom: instant,
              });
              return yield* addContactPointSourceRecord(transaction, scope, {
                ...add,
                acceptedByActionInvocationId: yield* crypto.uuidV4(),
                acceptedByPrincipalId: principalId,
                validFrom: instant,
              });
            });
          const updateLastName: Harness['updateLastName'] = (partyId, expectedRevision, lastName) =>
            Effect.gen(function* updateName() {
              return yield* updatePartyIdentityRecord(transaction, tenantId, {
                actionInvocationId: yield* crypto.uuidV4(),
                expectedRevision,
                lastName,
                partyId,
                principalId,
                provenanceMethod: 'MANUAL_REVIEW',
                provenanceSource: 'internal-supplied-facts',
                validFrom: '2021-01-01T00:00:00.000Z',
              });
            });
          const correctLastName: Harness['correctLastName'] = (partyId, lastName) =>
            Effect.gen(function* correctName() {
              const [assertion] = yield* transaction
                .select({ assertionId: partyFactAssertions.assertionId })
                .from(partyFactAssertions)
                .where(
                  and(
                    eq(partyFactAssertions.tenantId, tenantId),
                    eq(partyFactAssertions.partyId, partyId),
                    eq(partyFactAssertions.factKind, 'LAST_NAME'),
                    eq(partyFactAssertions.isCurrent, true),
                  ),
                )
                .pipe(Effect.orDie);
              assert.isOk(assertion !== undefined);
              const command = yield* Schema.decodeUnknownEffect(PartyCorrectionCommandSchema)({
                evidenceRefs: ['internal:supplied-facts'],
                evidenceSource: 'MANUAL_REVIEW',
                factKind: 'LAST_NAME',
                partyId,
                policyVersion: 'party-correction.v1',
                provenance: { method: 'MANUAL_REVIEW', source: 'internal:supplied-facts' },
                reasonCode: 'WRONG_IDENTITY_VALUE',
                replacementValue: lastName,
                targetAssertionId: assertion.assertionId,
              });
              return yield* correctPartyFactRecord(transaction, tenantId, command, {
                actionInvocationId: yield* crypto.uuidV4(),
                principalId,
              });
            });
          const caseStates: Harness['caseStates'] = (lastName) =>
            transaction
              .select({
                snapshot: duplicateCandidateCases.candidateSnapshot,
                state: duplicateCandidateCases.lifecycleState,
              })
              .from(duplicateCandidateCases)
              .where(eq(duplicateCandidateCases.tenantId, tenantId))
              .pipe(
                Effect.orDie,
                Effect.map((rows) =>
                  rows.filter(({ snapshot }) => snapshot.lastName === lastName).map(({ state }) => state),
                ),
              );
          const resolveMatch: Harness['resolveMatch'] = (caseId, partyId) =>
            reviewOf(crypto, scope, caseId).pipe(
              Effect.flatMap((decision) =>
                resolveDuplicateCandidateMatch(transaction, {
                  ...decision,
                  selectedPartyId: partyId,
                  selectedPartyTenantId: tenantId,
                }),
              ),
            );
          const resolveCreate: Harness['resolveCreate'] = (caseId) =>
            reviewOf(crypto, scope, caseId).pipe(
              Effect.flatMap((decision) => resolveDuplicateCandidateCreate(transaction, decision)),
            );
          yield* run({
            caseStates,
            resolveCreate,
            resolveMatch,
            addEmail,
            correctLastName,
            create,
            readDecision: (decisionId) => findMatchDecision(transaction, tenantId, { decisionId }, scope),
            updateLastName,
            current,
            identifiers,
            recover: (candidate) =>
              recoverPartySourceEffectReceipt(transaction, scope, { operation: 'CREATE', payload: { candidate } }),
          });
          return yield* Effect.fail('internal_supplied_facts_rollback' as const);
        }).pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({ ONTOS_PARTY_CLIENT_SOURCE_BINDINGS: bindings }),
          ),
          Effect.provideService(PartyClientSourcePrivacy, { checkImport: () => Effect.succeed(privacy) }),
        ),
      )
      .pipe(Effect.result);
    assert.isOk(Result.isFailure(completed));
    expect(completed.failure).toBe('internal_supplied_facts_rollback');
  });

/** The record the match-decision Read returns, with its boolean and its JSON (to prove no name leaves). */
const shownOf = (found: Effect.Success<ReturnType<typeof findMatchDecision>>) =>
  Match.value(found).pipe(
    Match.tag('found', ({ value }) =>
      Schema.decodeUnknownEffect(PartyMatchDecisionResponseSchema)(value).pipe(
        Effect.flatMap((record) =>
          Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(record).pipe(
            Effect.map((json) => ({ differs: record.evidenceEvaluation?.suppliedFactsDiffer, json })),
          ),
        ),
      ),
    ),
    Match.orElse(() => Effect.die('The decision must exist')),
  );

it.layer(services, { excludeTestServices: true })((suite) => {
  suite.effect(
    'a PERSON source record resent with a changed name is stated, remembered, and never merged across issuers',
    () =>
      inRolledBackTransaction('ALLOWED', ({ create, current, recover }) =>
        Effect.gen(function* person_() {
          const original = yield* person(source, { firstName: 'Ada', lastName: 'Lovelace' }, 'p-1', 'p-1-a');
          const created = yield* create(original);
          assert.isOk(created.outcome === 'CREATED');
          const partyId = created.partyRef.resourceId;
          const same = yield* create(yield* person(source, { firstName: 'Ada', lastName: 'Lovelace' }, 'p-1', 'p-1-b'));
          expect(same).toMatchObject({ outcome: 'MATCHED_EXISTING', partyRef: created.partyRef });
          expect(same).not.toHaveProperty('suppliedFactsDiffer');
          const changedCandidate = yield* person(source, { firstName: 'Ada', lastName: 'Byron' }, 'p-1', 'p-1-c');
          const changed = yield* create(changedCandidate);
          expect(changed).toMatchObject({
            outcome: 'MATCHED_EXISTING',
            partyRef: created.partyRef,
            suppliedFactsDiffer: true,
          });
          // The Party fact is untouched: this route is not an update.
          expect(yield* current(partyId)).toMatchObject([{ firstName: 'Ada', lastName: 'Lovelace', revision: 1 }]);
          expect(yield* create(changedCandidate)).toMatchObject({ replayed: true, suppliedFactsDiffer: true });
          expect(yield* recover(changedCandidate)).toMatchObject({
            outcome: 'COMMITTED',
            operation: 'CREATE',
            result: { outcome: 'MATCHED_EXISTING', suppliedFactsDiffer: true },
          });
          // A different input under an occurrence that already decided stays a conflict.
          expect(
            yield* create(yield* person(source, { firstName: 'Ada', lastName: 'Other' }, 'p-1', 'p-1-c')).pipe(
              Effect.flip,
            ),
          ).toMatchObject({ reason: 'client_source_occurrence_conflict' });

          // Another issuer using the same record id is a different source: it never reaches the first Party.
          const crossSameName = yield* create(
            yield* person(otherSource, { firstName: 'Ada', lastName: 'Lovelace' }, 'p-1', 'p-1-x'),
          );
          expect(crossSameName.outcome).not.toBe('MATCHED_EXISTING');
          const crossOtherName = yield* create(
            yield* person(otherSource, { firstName: 'Grace', lastName: 'Hopper' }, 'p-1', 'p-1-y'),
          );
          assert.isOk(crossOtherName.outcome === 'CREATED');
          expect(crossOtherName.partyRef).not.toEqual(created.partyRef);
        }),
      ),
  );
  suite.effect(
    'compares against the names the Party has now: after a staff update or correction the source name conflicts',
    () =>
      inRolledBackTransaction('ALLOWED', ({ correctLastName, create, current, updateLastName }) =>
        Effect.gen(function* afterPartyChange() {
          const created = yield* create(
            yield* person(source, { firstName: 'Ada', lastName: 'Lovelace' }, 'c-1', 'c-1-a'),
          );
          assert.isOk(created.outcome === 'CREATED');
          const partyId = created.partyRef.resourceId;
          const resend = (lastName: string, occurrence: string) =>
            Effect.gen(function* resendName() {
              return yield* create(yield* person(source, { firstName: 'Ada', lastName }, 'c-1', occurrence));
            });
          // Staff changed the name: the source's unchanged name now differs from the Party's.
          yield* updateLastName(partyId, 1, 'Byron');
          expect(yield* current(partyId)).toMatchObject([{ lastName: 'Byron', revision: 2 }]);
          expect(yield* resend('Lovelace', 'c-1-b')).toMatchObject({
            outcome: 'MATCHED_EXISTING',
            suppliedFactsDiffer: true,
          });
          expect(yield* resend('Byron', 'c-1-c')).not.toHaveProperty('suppliedFactsDiffer');
          // The same holds after a staff correction of the current name assertion.
          yield* correctLastName(partyId, 'Hopper');
          expect(yield* current(partyId)).toMatchObject([{ lastName: 'Hopper' }]);
          expect(yield* resend('Byron', 'c-1-d')).toMatchObject({ suppliedFactsDiffer: true });
          expect(yield* resend('Lovelace', 'c-1-e')).toMatchObject({ suppliedFactsDiffer: true });
          expect(yield* resend('Hopper', 'c-1-f')).not.toHaveProperty('suppliedFactsDiffer');
        }),
      ),
  );
  suite.effect('compares names byte for byte after trim and ignores a name the source does not supply', () =>
    inRolledBackTransaction('ALLOWED', ({ create }) =>
      Effect.gen(function* exactNames() {
        const nfc = 'Čapek'.normalize('NFC');
        const created = yield* create(yield* person(source, { firstName: 'Zoë', lastName: nfc }, 'n-1', 'n-1-a'));
        assert.isOk(created.outcome === 'CREATED');
        const resend = (names: { readonly firstName?: string; readonly lastName?: string }, occurrence: string) =>
          Effect.gen(function* resendNames() {
            return yield* create(yield* person(source, names, 'n-1', occurrence));
          });
        expect(yield* resend({ firstName: 'Zoë', lastName: nfc }, 'n-1-b')).not.toHaveProperty('suppliedFactsDiffer');
        // Case, canonical decomposition and diacritics are not normalized: each reports a difference.
        for (const [index, names] of [
          { firstName: 'Zoë', lastName: 'čapek' },
          { firstName: 'Zoë', lastName: nfc.normalize('NFD') },
          { firstName: 'Zoe', lastName: nfc },
          { firstName: 'zoë', lastName: nfc },
        ].entries()) {
          expect(yield* resend(names, `n-1-x${index}`), `variant ${index}`).toMatchObject({
            outcome: 'MATCHED_EXISTING',
            suppliedFactsDiffer: true,
          });
        }
        // Surrounding blanks are trimmed by the contract before comparison.
        expect(yield* resend({ firstName: ' Zoë ', lastName: nfc }, 'n-1-trim')).not.toHaveProperty(
          'suppliedFactsDiffer',
        );
        // A name the candidate does not supply is not compared.
        expect(yield* resend({ lastName: nfc }, 'n-1-last')).not.toHaveProperty('suppliedFactsDiffer');
        expect(yield* resend({ firstName: 'Zoë' }, 'n-1-first')).not.toHaveProperty('suppliedFactsDiffer');
      }),
    ),
  );
  suite.effect(
    'a PERSON source record resent with an official identifier the Party does not carry is stated, never applied',
    () =>
      inRolledBackTransaction('ALLOWED', ({ create, current, identifiers, recover }) =>
        Effect.gen(function* officialIdentifiers() {
          const resend = (ids: ReturnType<typeof dic>, occurrence: string) =>
            Effect.gen(function* resendIdentifiers() {
              return yield* create(
                yield* person(source, { firstName: 'Ada', lastName: 'Lovelace' }, 'i-1', occurrence, ids),
              );
            });
          const created = yield* resend(dic('CZ12345678'), 'i-1-a');
          assert.isOk(created.outcome === 'CREATED');
          const partyId = created.partyRef.resourceId;
          expect(yield* identifiers(partyId)).toEqual(['CZ_DIC:CZ12345678']);
          // The same identifier (in another spelling), or none supplied, is no difference.
          expect(yield* resend(dic(' cz12345678 '), 'i-1-b')).not.toHaveProperty('suppliedFactsDiffer');
          expect(yield* resend([], 'i-1-c')).not.toHaveProperty('suppliedFactsDiffer');
          // A changed identifier is a difference; the Party keeps the one it has.
          const changed = yield* person(
            source,
            { firstName: 'Ada', lastName: 'Lovelace' },
            'i-1',
            'i-1-d',
            dic('CZ87654321'),
          );
          expect(yield* create(changed)).toMatchObject({
            outcome: 'MATCHED_EXISTING',
            partyRef: created.partyRef,
            suppliedFactsDiffer: true,
          });
          expect(yield* identifiers(partyId)).toEqual(['CZ_DIC:CZ12345678']);
          expect(yield* current(partyId)).toMatchObject([{ revision: 1 }]);
          expect(yield* create(changed)).toMatchObject({ replayed: true, suppliedFactsDiffer: true });
          expect(yield* recover(changed)).toMatchObject({
            outcome: 'COMMITTED',
            result: { outcome: 'MATCHED_EXISTING', suppliedFactsDiffer: true },
          });
          // An identifier supplied for a Party that has none is also not applied.
          const bare = yield* create(yield* person(source, { firstName: 'Grace', lastName: 'Hopper' }, 'i-2', 'i-2-a'));
          assert.isOk(bare.outcome === 'CREATED');
          const added = yield* create(
            yield* person(source, { firstName: 'Grace', lastName: 'Hopper' }, 'i-2', 'i-2-b', dic('CZ12345678')),
          );
          expect(added).toMatchObject({ outcome: 'MATCHED_EXISTING', suppliedFactsDiffer: true });
          expect(yield* identifiers(bare.partyRef.resourceId)).toEqual([]);
        }),
      ),
  );
  suite.effect('shows the remembered answer on the match-decision Read record', () =>
    inRolledBackTransaction('ALLOWED', ({ create, readDecision }) =>
      Effect.gen(function* decisionRead() {
        const created = yield* create(
          yield* person(source, { firstName: 'Ada', lastName: 'Lovelace' }, 'd-1', 'd-1-a'),
        );
        const agrees = yield* create(yield* person(source, { firstName: 'Ada', lastName: 'Lovelace' }, 'd-1', 'd-1-b'));
        const differs = yield* create(yield* person(source, { firstName: 'Ada', lastName: 'Byron' }, 'd-1', 'd-1-c'));
        const shown = yield* Effect.forEach([created, agrees, differs], (result) =>
          readDecision(result.decisionRef.resourceId).pipe(Effect.flatMap(shownOf)),
        );
        expect(shown.map(({ differs: flag }) => flag)).toEqual([undefined, undefined, true]);
        // Nothing but that boolean is added, and no name leaves the decision.
        expect(shown[2]?.json).not.toContain('Byron');
      }),
    ),
  );
  suite.effect('the same e-mail from two issuers on two Parties stays two contact points and never merges them', () =>
    inRolledBackTransaction('ALLOWED', ({ addEmail, create }) =>
      Effect.gen(function* sharedEmail() {
        const first = yield* create(yield* person(source, { firstName: 'Ada', lastName: 'Lovelace' }, 'e-1', 'e-1-a'));
        const second = yield* create(
          yield* person(otherSource, { firstName: 'Grace', lastName: 'Hopper' }, 'e-1', 'e-1-b'),
        );
        assert.isOk(first.outcome === 'CREATED');
        assert.isOk(second.outcome === 'CREATED');
        expect(second.partyRef).not.toEqual(first.partyRef);
        const shared = 'shared.mailbox@example.invalid';
        const firstPoint = yield* addEmail(first.partyRef, contactSource, 'mail-1', shared);
        const secondPoint = yield* addEmail(second.partyRef, otherContactSource, 'mail-1', shared);
        expect(firstPoint.partyRef).toEqual(first.partyRef);
        expect(secondPoint.partyRef).toEqual(second.partyRef);
        expect(secondPoint.contactPointRef).not.toEqual(firstPoint.contactPointRef);
        expect([firstPoint.revision, secondPoint.revision]).toEqual([1, 1]);
      }),
    ),
  );
  suite.effect(
    'an ORGANIZATION source record resent with a changed name is stated, remembered, and never merged across issuers',
    () =>
      inRolledBackTransaction('ORGANIZATION_BUSINESS_ALLOWED', ({ create, current, recover }) =>
        Effect.gen(function* organization_() {
          const org = yield* create(yield* organization(source, 'Source Corporation', 'o-1', 'o-1-a'));
          assert.isOk(org.outcome === 'CREATED');
          const orgSame = yield* create(yield* organization(source, 'Source Corporation', 'o-1', 'o-1-b'));
          expect(orgSame).toMatchObject({ outcome: 'MATCHED_EXISTING', partyRef: org.partyRef });
          expect(orgSame).not.toHaveProperty('suppliedFactsDiffer');
          const changedCandidate = yield* organization(source, 'Renamed Corporation', 'o-1', 'o-1-c');
          expect(yield* create(changedCandidate)).toMatchObject({
            outcome: 'MATCHED_EXISTING',
            partyRef: org.partyRef,
            suppliedFactsDiffer: true,
          });
          expect(yield* current(org.partyRef.resourceId)).toMatchObject([
            { businessName: 'Source Corporation', revision: 1 },
          ]);
          expect(yield* create(changedCandidate)).toMatchObject({ replayed: true, suppliedFactsDiffer: true });
          expect(yield* recover(changedCandidate)).toMatchObject({
            outcome: 'COMMITTED',
            operation: 'CREATE',
            result: { outcome: 'MATCHED_EXISTING', suppliedFactsDiffer: true },
          });
          expect(
            yield* create(yield* organization(source, 'Another Corporation', 'o-1', 'o-1-c')).pipe(Effect.flip),
          ).toMatchObject({ reason: 'client_source_effect_identity_conflict' });

          // Another issuer using the same record id is a different source: it never reaches the first Party.
          const otherIssuer = yield* create(yield* organization(otherSource, 'Unrelated Corporation', 'o-1', 'o-1-x'));
          assert.isOk(otherIssuer.outcome === 'CREATED');
          expect(otherIssuer.partyRef).not.toEqual(org.partyRef);
          expect(
            yield* create(yield* organization(otherSource, 'Source Corporation', 'o-2', 'o-2-x')).pipe(Effect.flip),
          ).toMatchObject({ reason: 'organization_business_review_required' });
        }),
      ),
  );
  suite.effect.each(['match', 'create'] as const)(
    'applies an operator %s decision to the next import of the same source record, without a second case',
    (decision) =>
      inRolledBackTransaction('ALLOWED', ({ caseStates, create, current, resolveCreate, resolveMatch }) =>
        Effect.gen(function* reviewedRecord() {
          const lastName = `Reviewed-${decision}`;
          const names = { firstName: 'Ada', lastName };
          const existing = yield* create(yield* person(otherSource, names, 'r-0', `r-0-${decision}`));
          assert.isOk(existing.outcome === 'CREATED');
          // Each import of the ERP record is a new occurrence.
          const imported = (occurrence: string) =>
            Effect.gen(function* importRecord() {
              return yield* create(yield* person(source, names, `r-${decision}`, `${occurrence}-${decision}`));
            });
          const ambiguous = yield* imported('first');
          assert.isOk(ambiguous.outcome === 'AMBIGUOUS');
          let decided = existing.partyRef;
          if (decision === 'match') {
            yield* resolveMatch(ambiguous.caseRef.resourceId, existing.partyRef.resourceId);
          } else {
            const resolved = yield* resolveCreate(ambiguous.caseRef.resourceId);
            assert.isOk(resolved.partyRef !== null);
            decided = resolved.partyRef;
            expect(decided).not.toEqual(existing.partyRef);
          }
          const next = yield* imported('second');
          expect(next).toMatchObject({ outcome: 'MATCHED_EXISTING', partyRef: decided });
          expect(next).not.toHaveProperty('suppliedFactsDiffer');
          expect(yield* caseStates(lastName)).toEqual(['RESOLVED']);
          // A later rename by the ERP still reaches the decided Party, stated as a difference.
          const renamed = yield* create(
            yield* person(source, { firstName: 'Augusta', lastName }, `r-${decision}`, `third-${decision}`),
          );
          expect(renamed).toMatchObject({
            outcome: 'MATCHED_EXISTING',
            partyRef: decided,
            suppliedFactsDiffer: true,
          });
          expect(yield* current(decided.resourceId)).toMatchObject([{ firstName: 'Ada' }]);
        }),
      ),
  );
  suite.effect('opens a further case for each import of a record whose case is still unresolved', () =>
    inRolledBackTransaction('ALLOWED', ({ caseStates, create }) =>
      Effect.gen(function* unresolvedRecord() {
        const names = { firstName: 'Ada', lastName: 'Unresolved' };
        yield* create(yield* person(otherSource, names, 'u-0', 'u-0-a'));
        const first = yield* create(yield* person(source, names, 'u-1', 'u-1-a'));
        const second = yield* create(yield* person(source, names, 'u-1', 'u-1-b'));
        assert.isOk(first.outcome === 'AMBIGUOUS');
        assert.isOk(second.outcome === 'AMBIGUOUS');
        expect(second.caseRef).not.toEqual(first.caseRef);
        expect(yield* caseStates('Unresolved')).toEqual(['OPEN', 'OPEN']);
      }),
    ),
  );
});
