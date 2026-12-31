import { evidence } from '../support/abra-ares.ts';
import { applyRegisterEvidence } from '../../src/services/register-enrichment.service.ts';
import type { ApplyRegisterEnrichmentPayload } from '../../shared/actions/apply-register-enrichment.ts';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { NodeCrypto } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { and, eq, sql } from 'drizzle-orm';
import { EffectLogger } from 'drizzle-orm/effect-core';
import { DefaultServices, make } from 'drizzle-orm/effect-postgres';
import { ConfigProvider, Effect, Layer, Match, Result, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { assert, expect, it } from 'effect-rstest';

import { AddContactPointPayloadSchema } from '../../shared/actions/add-contact-point.ts';
import type { PartyContactPointRefSchema } from '../../shared/resources/party-contact-point.ts';
import { ReplacePartyOfficialIdentifierPayloadSchema } from '../../shared/actions/replace-party-official-identifier.ts';
import { OrganizationBusinessSourceStatement } from '../../shared/apis/organization-record-facts.ts';
import type { PartyRefSchema } from '../../shared/resources/party.ts';
import { PartyCandidateSchema } from '../../shared/domain/identity-contracts.ts';
import type { PartyCandidate } from '../../shared/domain/identity-contracts.ts';
import {
  duplicateCandidateCases,
  parties,
  partyFactAssertions,
  partyOfficialIdentifiers,
  partyRegisterEnrichment,
  partyContactPoints,
  partyRelations,
} from '../../src/db/schema.ts';
import { PartyMatchDecisionResponseSchema } from '../../shared/apis/party-match-decision.ts';
import { PartyCorrectionCommandSchema } from '../../shared/domain/correction-contracts.ts';
import { correctPartyFactRecord } from '../../src/services/party-correction.service.ts';
import { updatePartyIdentityRecord } from '../../src/services/party-identity-persistence.service.ts';
import {
  addOfficialIdentifierRecord,
  listOfficialIdentifierHistory,
} from '../../src/services/party-official-identifier-persistence.service.ts';
import { normalizeOfficialIdentifier } from '../../shared/domain/identifier-contracts.ts';
import { readSourceProfileExport } from '../../src/services/source-profile-export.service.ts';
import { PartyClientSourcePrivacy } from '../../src/services/party-client-source-evidence.service.ts';
import { updateContactPointRecord } from '../../src/services/party-contact-point-persistence.service.ts';
import {
  addContactPointSourceRecord,
  endContactPointSourceRecord,
  updateContactPointSourceRecord,
  readSourceContactPoints,
  replaceOfficialIdentifierSourceRecord,
} from '../../src/services/party-source-lifecycle.service.ts';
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
import { standInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = 'bc110000-0000-4000-8000-0000000000a1';
const legalEntityId = 'bc120000-0000-4000-8000-0000000000a1';
const principalId = 'bc130000-0000-4000-8000-0000000000a1';
const source = {
  issuer: 'internal-supplied-facts',
  namespace: 'customer-register',
  recordType: 'customer',
  routeRef: 'internal-supplied-facts-route',
};
const abraSource = { ...source, issuer: 'symmy-akros', namespace: 'akros-erp', recordType: 'CUSTOMER' };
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
const organization = (
  chosen: typeof source,
  businessName: string,
  recordId: string,
  occurrenceId: string,
  officialIdentifiers: PartyCandidate['officialIdentifiers'] = [],
) =>
  Schema.decodeUnknownEffect(PartyCandidateSchema)({
    partyType: 'ORGANIZATION',
    businessName,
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
        observedSubject: 'ORGANIZATION',
        statement: OrganizationBusinessSourceStatement,
        sourceObservedAt: instant,
      },
    ],
  });

const icoCandidate = (record: string, occurrence: string, value: string) =>
  organization(source, 'Example  Organization', record, occurrence, [{ identifierType: 'ICO', value }]);

type Created = ReturnType<typeof createOrMatchParty>;
type Receipted = ReturnType<typeof recordSourceCreateReceipt>;
type Recovered = ReturnType<typeof recoverPartySourceEffectReceipt>;
type AddedContact = ReturnType<typeof addContactPointSourceRecord>;
type UpdatedContact = ReturnType<typeof updateContactPointSourceRecord>;
type EndedContact = ReturnType<typeof endContactPointSourceRecord>;
/** A contact as a change names it: the point and the revision the change expects. */
interface ContactTarget {
  readonly contactPointRef: typeof PartyContactPointRefSchema.Type;
  readonly revision: number;
}
interface PartyNames {
  readonly businessName: string | null;
  readonly firstName: string | null;
  readonly lastName: string | null;
  readonly revision: number;
}
interface Harness {
  readonly registerHistory: (partyId: string) => ReturnType<typeof listOfficialIdentifierHistory>;
  readonly viesDelay: (partyId: string) => Effect.Effect<readonly { readonly seconds: number }[]>;
  readonly makeDue: (partyId: string) => Effect.Effect<void>;
  readonly addresses: (partyId: string) => Effect.Effect<readonly { readonly line: string | null }[]>;

  readonly enrich: (command: ApplyRegisterEnrichmentPayload) => ReturnType<typeof applyRegisterEvidence>;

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
  /** The source states the Party's tax identifier, or none, as of 2021. */
  readonly replaceDic: (
    partyRef: typeof PartyRefSchema.Type,
    recordId: string,
    occurrenceId: string,
    value?: string,
  ) => Effect.Effect<
    Effect.Success<ReturnType<typeof replaceOfficialIdentifierSourceRecord>>,
    Effect.Error<ReturnType<typeof replaceOfficialIdentifierSourceRecord>> | Schema.SchemaError
  >;
  /** A staff member adds a tax identifier to the Party. */
  readonly staffDic: (partyId: string, value: string) => Effect.Effect<void>;
  /** The profile the source reads back for one of its own records. */
  readonly exported: (
    partyRef: typeof PartyRefSchema.Type,
    recordId: string,
    occurrenceId: string,
  ) => ReturnType<typeof readSourceProfileExport>;
  /** The source contacts read, named by one record of the source. */
  readonly contacts: (
    partyRef: typeof PartyRefSchema.Type,
    chosen: typeof source,
    recordId: string,
  ) => ReturnType<typeof readSourceContactPoints>;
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
    occurrenceId?: string,
    preferred?: boolean,
  ) => Effect.Effect<Effect.Success<AddedContact>, Effect.Error<AddedContact> | Schema.SchemaError>;
  /** A correction of an e-mail: by the named source record, or by staff when no record is named. */
  readonly correctEmail: (
    target: ContactTarget,
    value: string,
    byRecord?: { readonly recordId: string; readonly occurrenceId: string },
  ) => Effect.Effect<Effect.Success<UpdatedContact>, Effect.Error<UpdatedContact> | Schema.SchemaError>;
  readonly endContact: (
    target: ContactTarget,
    recordId: string,
    occurrenceId: string,
  ) => Effect.Effect<Effect.Success<EndedContact>, Effect.Error<EndedContact> | Schema.SchemaError>;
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
      [source, otherSource, contactSource, otherContactSource, abraSource].map((bound) => ({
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
          const staffProvenance = {
            authoritative: false,
            method: 'MANUAL_CONFIRMATION',
            source: 'USER_ASSERTION',
          } as const;
          const correctEmail: Harness['correctEmail'] = (target, value, byRecord) =>
            Effect.gen(function* correctContactEmail() {
              const stated = {
                acceptedByActionInvocationId: yield* crypto.uuidV4(),
                acceptedByPrincipalId: principalId,
                contactPointRef: target.contactPointRef,
                expectedRevision: target.revision,
                provenance: staffProvenance,
                change: {
                  type: 'CORRECT_CONTACT_POINT',
                  reason: 'Corrected address',
                  evidenceReferences: ['internal:supplied-facts'],
                  replacement: {
                    contactPoint: { type: 'EMAIL', value, preferred: false },
                    privacyClassification: 'PERSONAL',
                    provenance: staffProvenance,
                    validFrom: instant,
                  },
                },
              } as const;
              return byRecord === undefined
                ? yield* updateContactPointRecord(transaction, scope, stated)
                : yield* updateContactPointSourceRecord(transaction, scope, {
                    ...stated,
                    sourceReference: { source: contactSource, ...byRecord },
                  });
            });
          const endContact: Harness['endContact'] = (target, recordId, occurrenceId) =>
            Effect.gen(function* endSourceContact() {
              return yield* endContactPointSourceRecord(transaction, scope, {
                acceptedByActionInvocationId: yield* crypto.uuidV4(),
                acceptedByPrincipalId: principalId,
                sourceReference: { source: contactSource, recordId, occurrenceId },
                contactPointRef: target.contactPointRef,
                effectiveEnd: '2021-01-01T00:00:00.000Z',
                provenance: { ...staffProvenance, evidenceReference: 'internal:supplied-facts' },
                reason: 'The source dropped the value',
                target: { type: 'WHOLE_CONTACT_POINT' },
              });
            });
          const addEmail: Harness['addEmail'] = (
            partyRef,
            chosen,
            recordId,
            value,
            occurrenceId = `${recordId}-add`,
            preferred = false,
          ) =>
            Effect.gen(function* addSourceEmail() {
              const add = yield* Schema.decodeUnknownEffect(AddContactPointPayloadSchema)({
                sourceReference: { source: chosen, recordId, occurrenceId },
                partyRef,
                contactPoint: { type: 'EMAIL', value, preferred },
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
          const replaceDic: Harness['replaceDic'] = (partyRef, recordId, occurrenceId, value) =>
            Effect.gen(function* replaceSourceDic() {
              const stated = {
                sourceReference: { source, recordId, occurrenceId },
                partyRef,
                identifierType: 'CZ_DIC',
                effectiveAt: '2021-01-01T00:00:00.000Z',
                provenanceMethod: 'CLIENT_SOURCE_ASSERTION',
                provenanceSource: source.routeRef,
              };
              const payload = yield* Schema.decodeUnknownEffect(ReplacePartyOfficialIdentifierPayloadSchema)(
                value === undefined ? stated : { ...stated, value },
              );
              return yield* replaceOfficialIdentifierSourceRecord(transaction, scope, {
                actionInvocationId: yield* crypto.uuidV4(),
                payload,
                principalId,
              });
            });
          const staffDic: Harness['staffDic'] = (partyId, value) =>
            Effect.gen(function* addStaffDic() {
              yield* addOfficialIdentifierRecord(
                transaction,
                tenantId,
                partyId,
                normalizeOfficialIdentifier({ identifierType: 'CZ_DIC', value }),
                {
                  actionInvocationId: yield* crypto.uuidV4(),
                  principalId,
                  provenanceMethod: 'MANUAL_CONFIRMATION',
                  provenanceSource: 'USER_ASSERTION',
                  validFrom: instant,
                },
              );
            }).pipe(Effect.orDie);
          const exported: Harness['exported'] = (partyRef, recordId, occurrenceId) =>
            readSourceProfileExport(transaction, scope, {
              partyRef,
              sourceReference: { source, recordId, occurrenceId },
            });
          const contacts: Harness['contacts'] = (partyRef, chosen, recordId) =>
            readSourceContactPoints(transaction, scope, {
              partyRef,
              sourceReference: { source: chosen, recordId, occurrenceId: `${recordId}-read` },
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
            registerHistory: (partyId) => listOfficialIdentifierHistory(transaction, tenantId, partyId),
            addresses: (partyId) =>
              transaction
                .select({ line: partyContactPoints.addressLine1 })
                .from(partyContactPoints)
                .where(
                  and(
                    eq(partyContactPoints.tenantId, tenantId),
                    eq(partyContactPoints.partyId, partyId),
                    eq(partyContactPoints.contactPointType, 'ADDRESS'),
                  ),
                )
                .pipe(Effect.orDie),
            viesDelay: (partyId) =>
              transaction
                .select({
                  seconds: sql<number>`extract(epoch from ${partyRegisterEnrichment.nextAttempt} - now())::int`,
                })
                .from(partyRegisterEnrichment)
                .where(
                  and(
                    eq(partyRegisterEnrichment.tenantId, tenantId),
                    eq(partyRegisterEnrichment.partyId, partyId),
                    eq(partyRegisterEnrichment.register, 'VIES'),
                  ),
                )
                .pipe(Effect.orDie),
            makeDue: (partyId) =>
              transaction
                .update(partyRegisterEnrichment)
                .set({ nextAttempt: sql`now()` })
                .where(
                  and(eq(partyRegisterEnrichment.tenantId, tenantId), eq(partyRegisterEnrichment.partyId, partyId)),
                )
                .pipe(Effect.orDie, Effect.asVoid),
            enrich: (command) =>
              crypto.uuidV4().pipe(
                Effect.orDie,
                Effect.flatMap((id) => applyRegisterEvidence(transaction, scope, command, id)),
              ),
            caseStates,
            contacts,
            replaceDic,
            staffDic,
            exported,
            resolveCreate,
            resolveMatch,
            addEmail,
            correctEmail,
            endContact,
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

it.layer(Layer.merge(services, standInDatabaseClock), { excludeTestServices: true })((suite) => {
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
          const separate = yield* create(yield* organization(otherSource, 'Source Corporation', 'o-2', 'o-2-x'));
          assert.isOk(separate.outcome === 'CREATED');
          expect(separate.partyRef).not.toEqual(org.partyRef);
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
  suite.effect('keeps one open case for a record that is imported again while unresolved', () =>
    inRolledBackTransaction('ALLOWED', ({ caseStates, create }) =>
      Effect.gen(function* unresolvedRecord() {
        const names = { firstName: 'Ada', lastName: 'Unresolved' };
        yield* create(yield* person(otherSource, names, 'u-0', 'u-0-a'));
        const first = yield* create(yield* person(source, names, 'u-1', 'u-1-a'));
        const second = yield* create(yield* person(source, names, 'u-1', 'u-1-b'));
        assert.isOk(first.outcome === 'AMBIGUOUS');
        assert.isOk(second.outcome === 'AMBIGUOUS');
        expect(second.caseRef).toEqual(first.caseRef);
        expect(second.decisionRef).not.toEqual(first.decisionRef);
        // A changed record is still the same record under review.
        const third = yield* create(
          yield* person(source, { firstName: 'Augusta', lastName: 'Unresolved' }, 'u-1', 'u-1-c', dic('CZ12345678')),
        );
        expect(yield* caseStates('Unresolved')).toEqual(['OPEN']);
        expect(third.outcome).not.toBe('MATCHED_EXISTING');
        // Another record with the same names gets its own review.
        const other = yield* create(yield* person(source, names, 'u-2', 'u-2-a'));
        assert.isOk(other.outcome === 'AMBIGUOUS');
        expect(other.caseRef).not.toEqual(first.caseRef);
      }),
    ),
  );
  suite.effect(
    'replaces the tax identifier the source states, ends it when none, and never takes another Party’s',
    () =>
      inRolledBackTransaction('ALLOWED', ({ create, identifiers, replaceDic }) =>
        Effect.gen(function* replaceIdentifier() {
          const holder = yield* create(
            yield* person(otherSource, { firstName: 'Grace', lastName: 'Holder' }, 'd-0', 'd-0-a', dic('CZ11111111')),
          );
          assert.isOk(holder.outcome === 'CREATED');
          const created = yield* create(
            yield* person(source, { firstName: 'Ada', lastName: 'Replaced' }, 'd-1', 'd-1-a', dic('CZ22222222')),
          );
          assert.isOk(created.outcome === 'CREATED');
          const partyId = created.partyRef.resourceId;
          const unchanged = yield* replaceDic(created.partyRef, 'd-1', 'd-1-b', 'CZ22222222');
          expect(unchanged.result).toMatchObject({ changed: false, outcome: 'UNCHANGED' });
          const replaced = yield* replaceDic(created.partyRef, 'd-1', 'd-1-c', 'CZ33333333');
          expect(replaced.result).toMatchObject({ changed: true, outcome: 'REPLACED' });
          expect(replaced.ended).toHaveLength(1);
          expect(yield* identifiers(partyId)).toEqual(['CZ_DIC:CZ33333333']);
          // The same occurrence answers its original effect again and writes nothing.
          const replay = yield* replaceDic(created.partyRef, 'd-1', 'd-1-c', 'CZ33333333');
          expect(replay).toEqual({ added: null, ended: [], result: replaced.result });
          expect(yield* replaceDic(created.partyRef, 'd-1', 'd-1-d', 'CZ11111111').pipe(Effect.flip)).toMatchObject({
            code: 'party_identifier_claim_conflict',
          });
          expect(yield* identifiers(partyId)).toEqual(['CZ_DIC:CZ33333333']);
          const ended = yield* replaceDic(created.partyRef, 'd-1', 'd-1-e');
          expect(ended.result).toMatchObject({ changed: true, officialIdentifierRef: null, outcome: 'ENDED' });
          expect(yield* identifiers(partyId)).toEqual([]);
          const added = yield* replaceDic(created.partyRef, 'd-1', 'd-1-f', 'CZ22222222');
          expect(added.result.outcome).toBe('ADDED');
          // A record that never reached this Party cannot write to it.
          expect(yield* replaceDic(created.partyRef, 'd-9', 'd-9-a', 'CZ44444444').pipe(Effect.flip)).toMatchObject({
            reason: 'client_source_exact_target_correlation_required',
          });
        }),
      ),
  );
  suite.effect('a source record changes and ends only the tax identifier it wrote itself', () =>
    inRolledBackTransaction('ALLOWED', ({ create, contacts, identifiers, replaceDic, resolveMatch, staffDic }) =>
      Effect.gen(function* ownIdentifier() {
        const created = yield* create(yield* person(source, { firstName: 'Ada', lastName: 'Owner' }, 'o-1', 'o-1-a'));
        assert.isOk(created.outcome === 'CREATED');
        const { partyRef } = created;
        const partyId = partyRef.resourceId;
        const held = () => identifiers(partyId).pipe(Effect.map((values) => values.toSorted()));
        const owns = (recordId: string) =>
          contacts(partyRef, source, recordId).pipe(
            Effect.map((found) => found.outcome === 'AVAILABLE' && found.ownsTaxIdentifier),
          );
        yield* staffDic(partyId, 'CZ10000001');
        // The record states none: the value somebody else added stays.
        const nothing = yield* replaceDic(partyRef, 'o-1', 'o-1-b');
        expect(nothing.result).toMatchObject({ changed: false, outcome: 'UNCHANGED' });
        expect(yield* held()).toEqual(['CZ_DIC:CZ10000001']);
        expect(yield* owns('o-1')).toBe(false);
        // A different value is added beside the foreign one, then the record's own one is replaced and ended.
        const added = yield* replaceDic(partyRef, 'o-1', 'o-1-c', 'CZ20000002');
        expect(added.result.outcome).toBe('ADDED');
        expect(yield* owns('o-1')).toBe(true);
        const replaced = yield* replaceDic(partyRef, 'o-1', 'o-1-d', 'CZ30000003');
        expect(replaced.result.outcome).toBe('REPLACED');
        expect(yield* held()).toEqual(['CZ_DIC:CZ10000001', 'CZ_DIC:CZ30000003']);
        // A second record of the source on the same Party does not flip the first one's value.
        const second = yield* create(
          yield* person(source, { firstName: 'Ada', lastName: 'Owner' }, 'o-2', 'o-2-a', dic('CZ30000003')),
        );
        assert.isOk(second.outcome === 'AMBIGUOUS');
        yield* resolveMatch(second.caseRef.resourceId, partyId);
        expect((yield* replaceDic(partyRef, 'o-2', 'o-2-b')).result.outcome).toBe('UNCHANGED');
        expect((yield* replaceDic(partyRef, 'o-2', 'o-2-c', 'CZ40000004')).result.outcome).toBe('ADDED');
        expect((yield* replaceDic(partyRef, 'o-1', 'o-1-e', 'CZ30000003')).result.outcome).toBe('UNCHANGED');
        expect(yield* held()).toEqual(['CZ_DIC:CZ10000001', 'CZ_DIC:CZ30000003', 'CZ_DIC:CZ40000004']);
        expect((yield* replaceDic(partyRef, 'o-1', 'o-1-f')).result.outcome).toBe('ENDED');
        expect(yield* held()).toEqual(['CZ_DIC:CZ10000001', 'CZ_DIC:CZ40000004']);
      }),
    ),
  );
  suite.effect('never queues a source person and refuses a forged register result for that Party', () =>
    inRolledBackTransaction('ALLOWED', ({ create, enrich, registerHistory }) =>
      Effect.gen(function* personIsIneligible() {
        const created = yield* create(
          yield* person(abraSource, { lastName: 'Fixture' }, 'person-1', 'person-1-a', dic('CZ27082440')),
        );
        assert.isOk(created.outcome === 'CREATED');
        const history = yield* registerHistory(created.partyRef.resourceId);
        expect(history.every((row) => row.registerStatus === undefined)).toBe(true);
        expect(
          yield* enrich({
            partyRef: created.partyRef,
            register: 'VIES',
            identifier: 'CZ27082440',
            revision: 1,
            attempts: 0,
            result: { kind: 'VIES', observation: { status: 'VALID', checkedAt: instant } },
          }).pipe(Effect.flip),
        ).toMatchObject({ code: 'register_enrichment_rejected' });
      }),
    ),
  );
  suite.effect('refuses early retries, backs off up to six hours and fills pending observations after recovery', () =>
    inRolledBackTransaction(
      'ORGANIZATION_BUSINESS_ALLOWED',
      ({ create, enrich, makeDue, registerHistory, viesDelay }) =>
        Effect.gen(function* retry() {
          const created = yield* create(
            yield* organization(abraSource, 'Retry fixture', 'retry', 'retry-1', [
              { identifierType: 'ICO', value: '27082440' },
              ...dic('CZ00000019'),
            ]),
          );
          assert.isOk(created.outcome === 'CREATED');
          const job = {
            partyRef: created.partyRef,
            register: 'ARES',
            identifier: '27082440',
            revision: 1,
            attempts: 0,
            result: { kind: 'UNAVAILABLE' },
          } as const;
          expect(yield* enrich(job)).toEqual({ status: 'pending' });
          expect(yield* enrich({ ...job, attempts: 1 }).pipe(Effect.flip)).toMatchObject({
            code: 'register_enrichment_rejected',
          });
          yield* makeDue(created.partyRef.resourceId);
          expect(
            yield* enrich({ ...job, attempts: 1, result: { kind: 'ARES', evidence: yield* evidence('CZ27082440') } }),
          ).toEqual({ status: 'difference' });
          const vies = { ...job, register: 'VIES', identifier: 'CZ00000019' } as const;
          const minutes = [1, 2, 4, 8, 16, 32, 64, 128, 256, 360, 360];
          for (const [attempts, delay] of minutes.entries()) {
            yield* makeDue(created.partyRef.resourceId);
            expect(yield* enrich({ ...vies, attempts })).toEqual({ status: 'pending' });
            expect(yield* viesDelay(created.partyRef.resourceId)).toEqual([{ seconds: delay * 60 }]);
          }
          expect(yield* enrich({ ...vies, attempts: minutes.length }).pipe(Effect.flip)).toMatchObject({
            code: 'register_enrichment_rejected',
          });
          yield* makeDue(created.partyRef.resourceId);
          expect(
            yield* enrich({
              ...vies,
              attempts: minutes.length,
              result: { kind: 'VIES', observation: { status: 'VALID', checkedAt: instant } },
            }),
          ).toEqual({ status: 'filled' });
          const history = yield* registerHistory(created.partyRef.resourceId);
          expect(history.find((row) => row.identifierType === 'CZ_DIC')).toMatchObject({
            normalizedValue: 'CZ00000019',
            registerStatus: 'filled',
          });
        }),
    ),
  );
  suite.effect('commits ARES facts only on the queued ABRA organization and checks revision, tenant and replay', () =>
    inRolledBackTransaction(
      'ORGANIZATION_BUSINESS_ALLOWED',
      ({ create, identifiers, enrich, addresses, registerHistory }) =>
        Effect.gen(function* apply() {
          const created = yield* create(
            yield* organization(abraSource, 'Registry test', 'a1', 'a1-1', [
              { identifierType: 'ICO', value: '27082440' },
            ]),
          );
          assert.isOk(created.outcome === 'CREATED');
          const command = {
            partyRef: created.partyRef,
            register: 'ARES',
            identifier: '27082440',
            revision: 1,
            attempts: 0,
            result: { kind: 'ARES', evidence: yield* evidence('CZ27082440') },
          } as const;
          expect(yield* enrich({ ...command, revision: 2 }).pipe(Effect.flip)).toMatchObject({
            code: 'register_enrichment_rejected',
          });
          expect(
            yield* enrich({ ...command, partyRef: { ...created.partyRef, tenantId: legalEntityId } }).pipe(Effect.flip),
          ).toMatchObject({ code: 'register_enrichment_rejected' });
          expect(yield* enrich(command)).toEqual({ status: 'filled' });
          expect(yield* identifiers(created.partyRef.resourceId)).toContain('CZ_DIC:CZ27082440');
          expect(yield* addresses(created.partyRef.resourceId)).toEqual([{ line: 'Test 2/1' }]);
          expect(yield* enrich(command).pipe(Effect.flip)).toMatchObject({ code: 'register_enrichment_rejected' });
          expect(
            yield* enrich({
              ...command,
              register: 'VIES',
              identifier: 'CZ27082440',
              result: { kind: 'VIES', observation: { status: 'VALID', checkedAt: instant } },
            }),
          ).toEqual({ status: 'filled' });
          const revised = yield* create(
            yield* organization(abraSource, 'Registry test', 'a1', 'a1-2', [
              { identifierType: 'ICO', value: '27082440' },
              ...dic('CZ00000019'),
            ]),
          );
          expect(revised).toMatchObject({ outcome: 'MATCHED_EXISTING', partyRef: created.partyRef });
          expect(
            (yield* registerHistory(created.partyRef.resourceId)).find((row) => row.identifierType === 'ICO')
              ?.registerStatus,
          ).toBe('difference');
          expect((yield* identifiers(created.partyRef.resourceId)).toSorted()).toEqual([
            'CZ_DIC:CZ00000019',
            'ICO:27082440',
          ]);
        }),
    ),
  );
  suite.effect(
    'keeps same-name source records separate even with the same IČO and reuses only their own receipts',
    () =>
      inRolledBackTransaction('ORGANIZATION_BUSINESS_ALLOWED', ({ create, identifiers }) =>
        Effect.gen(function* separateRecords() {
          const first = yield* create(yield* icoCandidate('ico-a', 'ico-a-1', '27082440'));
          const second = yield* create(yield* icoCandidate('ico-b', 'ico-b-1', '27082440'));
          const third = yield* create(yield* icoCandidate('ico-c', 'ico-c-1', '00000019'));
          assert.isOk(first.outcome === 'CREATED' && second.outcome === 'CREATED' && third.outcome === 'CREATED');
          expect(new Set([first.partyRef.resourceId, second.partyRef.resourceId, third.partyRef.resourceId]).size).toBe(
            3,
          );
          expect(yield* identifiers(second.partyRef.resourceId)).toEqual(['ICO:27082440']);
          expect(yield* create(yield* icoCandidate('ico-b', 'ico-b-2', '27082440'))).toMatchObject({
            outcome: 'MATCHED_EXISTING',
            partyRef: second.partyRef,
          });
        }),
      ),
  );
  suite.effect('stores the tax identifier of a source organization and reviews one another Party already holds', () =>
    inRolledBackTransaction('ORGANIZATION_BUSINESS_ALLOWED', ({ create, identifiers }) =>
      Effect.gen(function* organizationIdentifier() {
        const created = yield* create(
          yield* organization(source, 'Taxed Corporation', 't-1', 't-1-a', dic('CZ55555555')),
        );
        assert.isOk(created.outcome === 'CREATED');
        expect(yield* identifiers(created.partyRef.resourceId)).toEqual(['CZ_DIC:CZ55555555']);
        const same = yield* create(yield* organization(source, 'Taxed Corporation', 't-1', 't-1-b', dic('CZ55555555')));
        expect(same).not.toHaveProperty('suppliedFactsDiffer');
        const changed = yield* create(
          yield* organization(source, 'Taxed Corporation', 't-1', 't-1-c', dic('CZ66666666')),
        );
        expect(changed).toMatchObject({ outcome: 'MATCHED_EXISTING', suppliedFactsDiffer: true });
        const separate = yield* create(
          yield* organization(source, 'Unrelated Name', 't-2', 't-2-a', dic('CZ55555555')),
        );
        assert.isOk(separate.outcome === 'CREATED');
        expect(separate.partyRef).not.toEqual(created.partyRef);
        expect(yield* identifiers(separate.partyRef.resourceId)).toEqual(['CZ_DIC:CZ55555555']);
      }),
    ),
  );
  suite.effect('exports every identifier an organization has when it has as many as an import states, and more', () =>
    inRolledBackTransaction('ALLOWED', ({ create, exported, identifiers, staffDic }) =>
      Effect.gen(function* manyIdentifiers() {
        const created = yield* create(
          yield* organization(source, 'Many Identifiers s.r.o.', 'x-1', 'x-1-a', dic('CZ30000000')),
        );
        assert.isOk(created.outcome === 'CREATED');
        const { resourceId: partyId } = created.partyRef;
        const stated = ['CZ30000000'];
        for (const count of [16, 17, 20, 21]) {
          while (stated.length < count) {
            const value = `CZ${30_000_000 + stated.length}`;
            yield* staffDic(partyId, value);
            stated.push(value);
          }
          expect(yield* identifiers(partyId)).toHaveLength(count);
          const profile = yield* exported(created.partyRef, 'x-1', 'x-1-a');
          assert.isOk(profile.outcome === 'AVAILABLE');
          expect(profile.officialIdentifiers.map(({ normalizedValue }) => normalizedValue)).toEqual(stated);
        }
      }),
    ),
  );
  suite.effect('lists only the current contacts that records of the source added, with their phone usage', () =>
    inRolledBackTransaction('ALLOWED', ({ addEmail, contacts, create }) =>
      Effect.gen(function* sourceContacts() {
        const created = yield* create(
          yield* person(source, { firstName: 'Ada', lastName: 'Contacts' }, 'l-1', 'l-1-a'),
        );
        assert.isOk(created.outcome === 'CREATED');
        const point = yield* addEmail(created.partyRef, contactSource, 'mail-9', 'listed@example.invalid');
        const listed = yield* contacts(created.partyRef, contactSource, 'mail-9');
        expect(listed).toMatchObject({
          outcome: 'AVAILABLE',
          contactPoints: [{ contactPointRef: point.contactPointRef, kind: 'EMAIL', recordId: 'mail-9', revision: 1 }],
        });
        expect(yield* contacts(created.partyRef, source, 'l-1')).toMatchObject({
          outcome: 'AVAILABLE',
          contactPoints: [],
        });
        expect(yield* contacts(created.partyRef, otherSource, 'unknown')).toEqual({ outcome: 'NOT_AVAILABLE' });
      }),
    ),
  );
  suite.effect('keeps a source contact reachable after a correction by hand, and the source value replaces it', () =>
    inRolledBackTransaction('ALLOWED', ({ addEmail, contacts, correctEmail, create, endContact }) =>
      Effect.gen(function* correctedByHand() {
        const created = yield* create(
          yield* person(source, { firstName: 'Ada', lastName: 'Corrected' }, 'h-1', 'h-1-a'),
        );
        assert.isOk(created.outcome === 'CREATED');
        const added = yield* addEmail(created.partyRef, contactSource, 'mail-h', 'erp@example.invalid');
        const byHand = yield* correctEmail(added, 'hand@example.invalid');
        const listed = yield* contacts(created.partyRef, contactSource, 'mail-h');
        expect(listed).toMatchObject({
          contactPoints: [
            { contactPointRef: byHand.contactPointRef, correctedOutsideSource: true, recordId: 'mail-h', revision: 1 },
          ],
        });
        // Another record of the same source does not become its owner.
        yield* addEmail(created.partyRef, contactSource, 'mail-other', 'other@example.invalid');
        expect(
          yield* correctEmail(byHand, 'stolen@example.invalid', {
            recordId: 'mail-other',
            occurrenceId: 'mail-other-b',
          }).pipe(Effect.flip),
        ).toMatchObject({ reason: 'client_source_exact_contact_target_required' });
        const overwritten = yield* correctEmail(byHand, 'erp@example.invalid', {
          recordId: 'mail-h',
          occurrenceId: 'mail-h-b',
        });
        const after = yield* contacts(created.partyRef, contactSource, 'mail-h');
        assert.isOk(after.outcome === 'AVAILABLE');
        expect(after.contactPoints.find(({ recordId }) => recordId === 'mail-h')).toMatchObject({
          contactPointRef: overwritten.contactPointRef,
          correctedOutsideSource: false,
          value: { lookupValue: 'erp@example.invalid' },
        });
        // A second correction by hand can be ended by the source as well.
        const again = yield* correctEmail(overwritten, 'hand-again@example.invalid');
        expect(yield* endContact(again, 'mail-h', 'mail-h-c')).toMatchObject({ changed: true });
      }),
    ),
  );
  suite.effect('acknowledges an unchanged contact after another one of its type became preferred', () =>
    inRolledBackTransaction('ALLOWED', ({ addEmail, create }) =>
      Effect.gen(function* preferredMoved() {
        const created = yield* create(yield* person(source, { firstName: 'Ada', lastName: 'Twice' }, 'p-1', 'p-1-a'));
        assert.isOk(created.outcome === 'CREATED');
        const add = (recordId: string, value: string, occurrenceId: string, preferred = true) =>
          addEmail(created.partyRef, contactSource, recordId, value, occurrenceId, preferred);
        const first = yield* add('mail-p1', 'one@example.invalid', 'p1-a');
        const second = yield* add('mail-p2', 'two@example.invalid', 'p2-a');
        expect(yield* add('mail-p1', 'one@example.invalid', 'p1-b')).toMatchObject({
          contactPointRef: first.contactPointRef,
          sourceChanged: false,
        });
        // The acknowledgement writes nothing: the later contact stays the preferred one.
        expect(yield* add('mail-p2', 'two@example.invalid', 'p2-b')).toMatchObject({
          contactPointRef: second.contactPointRef,
          revision: second.revision,
          sourceChanged: false,
        });
        // Another value, or another preference, of the same record is a change and still needs its own command.
        const changed = yield* Effect.forEach(
          [add('mail-p1', 'other@example.invalid', 'p1-c'), add('mail-p1', 'one@example.invalid', 'p1-d', false)],
          Effect.flip,
          { concurrency: 1 },
        );
        expect(changed).toMatchObject([
          { reason: 'client_source_contact_record_already_bound' },
          { reason: 'client_source_contact_record_already_bound' },
        ]);
      }),
    ),
  );
  suite.effect('binds a source record to a new contact once the contact it added is gone', () =>
    inRolledBackTransaction('ALLOWED', ({ addEmail, contacts, correctEmail, create, endContact }) =>
      Effect.gen(function* addedAgain() {
        const created = yield* create(yield* person(source, { firstName: 'Ada', lastName: 'Again' }, 'g-1', 'g-1-a'));
        assert.isOk(created.outcome === 'CREATED');
        const first = yield* addEmail(created.partyRef, contactSource, 'mail-g', 'first@example.invalid');
        const repeat = () =>
          addEmail(created.partyRef, contactSource, 'mail-g', 'first@example.invalid', 'mail-g-repeat');
        expect(yield* repeat()).toMatchObject({ contactPointRef: first.contactPointRef, sourceChanged: false });
        expect(yield* repeat()).toMatchObject({ contactPointRef: first.contactPointRef, sourceReplayed: true });
        const refused = () =>
          addEmail(created.partyRef, contactSource, 'mail-g', 'second@example.invalid', 'mail-g-refused').pipe(
            Effect.flip,
            Effect.map((error) =>
              expect(error).toMatchObject({ reason: 'client_source_contact_record_already_bound' }),
            ),
          );
        yield* refused();
        // The record still holds a contact after somebody else corrected it.
        const byHand = yield* correctEmail(first, 'hand@example.invalid');
        yield* refused();
        expect(
          yield* addEmail(created.partyRef, contactSource, 'mail-g', 'first@example.invalid', 'mail-g-stale').pipe(
            Effect.flip,
          ),
        ).toMatchObject({ reason: 'client_source_contact_record_already_bound' });
        yield* endContact(byHand, 'mail-g', 'mail-g-end');
        const second = yield* addEmail(
          created.partyRef,
          contactSource,
          'mail-g',
          'first@example.invalid',
          'mail-g-new',
        );
        expect(second.contactPointRef).not.toEqual(first.contactPointRef);
        expect(yield* contacts(created.partyRef, contactSource, 'mail-g')).toMatchObject({
          contactPoints: [{ contactPointRef: second.contactPointRef, correctedOutsideSource: false }],
        });
        expect(
          yield* correctEmail(second, 'third@example.invalid', { recordId: 'mail-g', occurrenceId: 'mail-g-third' }),
        ).toMatchObject({ value: { lookupValue: 'third@example.invalid' } });
      }),
    ),
  );
});
