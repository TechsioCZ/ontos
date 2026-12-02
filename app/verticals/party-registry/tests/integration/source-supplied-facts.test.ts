import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { NodeCrypto } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { and, eq } from 'drizzle-orm';
import { EffectLogger } from 'drizzle-orm/effect-core';
import { DefaultServices, make } from 'drizzle-orm/effect-postgres';
import { ConfigProvider, Effect, Layer, Result, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { assert, expect, it } from 'effect-rstest';

import { AddContactPointPayloadSchema } from '../../shared/actions/add-contact-point.ts';
import { OrganizationBusinessSourceStatement } from '../../shared/apis/organization-record-facts.ts';
import type { PartyRefSchema } from '../../shared/resources/party.ts';
import { PartyCandidateSchema } from '../../shared/domain/identity-contracts.ts';
import type { PartyCandidate } from '../../shared/domain/identity-contracts.ts';
import { parties, partyRelations } from '../../src/db/schema.ts';
import { PartyClientSourcePrivacy } from '../../src/services/party-client-source-evidence.service.ts';
import { addContactPointSourceRecord } from '../../src/services/party-source-lifecycle.service.ts';
import {
  createOrMatchParty,
  recordSourceCreateReceipt,
  recoverPartySourceEffectReceipt,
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

const person = (
  chosen: typeof source,
  names: { readonly firstName: string; readonly lastName: string },
  recordId: string,
  occurrenceId: string,
) =>
  Schema.decodeUnknownEffect(PartyCandidateSchema)({
    partyType: 'PERSON',
    ...names,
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
  readonly create: (
    candidate: PartyCandidate,
  ) => Effect.Effect<Effect.Success<Created>, Effect.Error<Created> | Effect.Error<Receipted>>;
  /** The Party's names as rows: one when it exists. */
  readonly current: (partyId: string) => Effect.Effect<readonly PartyNames[]>;
  readonly recover: (candidate: PartyCandidate) => Recovered;
  readonly addEmail: (
    partyRef: typeof PartyRefSchema.Type,
    chosen: typeof contactSource,
    recordId: string,
    value: string,
  ) => Effect.Effect<Effect.Success<AddedContact>, Effect.Error<AddedContact> | Schema.SchemaError>;
}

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
          yield* run({
            addEmail,
            create,
            current,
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
});
