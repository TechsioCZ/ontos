import type { OutboxWorkerHandlerContext } from '@app/core-runtime';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { NodeCrypto } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { EffectLogger } from 'drizzle-orm/effect-core';
import { DefaultServices, make } from 'drizzle-orm/effect-postgres';
import { ConfigProvider, Effect, Layer, Result, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { assert, expect, it } from 'effect-rstest';

import { AddContactPointPayloadSchema } from '../../shared/actions/add-contact-point.ts';
import { CounterpartyCustomerOnboardPayloadSchema } from '../../shared/actions/counterparty-customer-onboard.ts';
import {
  OrganizationBusinessCounterpartyContextReason,
  OrganizationBusinessSourceStatement,
} from '../../shared/apis/organization-record-facts.ts';
import { PartyCandidateSchema } from '../../shared/domain/identity-contracts.ts';
import { parties, partyAliases, partyMerges, partyRelations } from '../../src/db/schema.ts';
import { makePartySearchProjectionSource } from '../../src/services/party-search-projection-source.service.ts';
import { buildPartySearchDocuments } from '../../src/services/party-search-projection.service.ts';
import { readOrganizationRecordFacts } from '../../src/services/organization-record-facts.service.ts';
import { PartyClientSourcePrivacy } from '../../src/services/party-client-source-evidence.service.ts';
import { updatePartyIdentityRecord } from '../../src/services/party-identity-persistence.service.ts';
import {
  createOrMatchParty,
  recordSourceCreateReceipt,
} from '../../src/services/party-matching-persistence.service.ts';
import {
  addContactPointSourceRecord,
  onboardCounterpartyCustomerSourceRecord,
} from '../../src/services/party-source-lifecycle.service.ts';
import type { SourceContactPoint } from '../../src/services/party-source-lifecycle.service.ts';
import {
  establishPartyGatewayScope,
  openBoundaryDatabases,
  openPartyBoundaryClients,
  registerPartyGatewayScope,
} from '../support/database-boundary.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = 'bd110000-0000-4000-8000-0000000000a1';
const legalEntityId = 'bd120000-0000-4000-8000-0000000000a1';
const principalId = 'bd130000-0000-4000-8000-0000000000a1';
const source = {
  issuer: 'internal-customer-cost',
  namespace: 'customer-register',
  recordType: 'customer',
  routeRef: 'internal-customer-cost-route',
};
const contactSource = { ...source, namespace: 'contact-register', recordType: 'contact' };
const instant = '2020-01-01T00:00:00.000Z';
const services = NodeCrypto.layer.pipe(Layer.provideMerge(DefaultServices));

const PRIVACY = 'privacy';
const LOCK = 'lock';
interface EffectCost {
  /** Privacy answers awaited; each is a Gateway credential and an owner read. */
  readonly privacy: number;
  /** Privacy answers awaited while every other identity write of the tenant waits for this one. */
  readonly privacyUnderLock: number;
  readonly statements: number;
}
const costOf = (events: readonly string[]): EffectCost => {
  const locked = events.indexOf(LOCK);
  return {
    privacy: events.filter((event) => event === PRIVACY).length,
    privacyUnderLock: locked === -1 ? 0 : events.slice(locked).filter((event) => event === PRIVACY).length,
    statements: events.filter((event) => event !== PRIVACY).length,
  };
};

/** The Party statements of one organization with a company number, a tax number and two contacts, and of its resend. */
const before = {
  create: { privacy: 1, privacyUnderLock: 0, statements: 24 },
  name: { privacy: 1, privacyUnderLock: 1, statements: 16 },
  onboard: { privacy: 3, privacyUnderLock: 2, statements: 17 },
  contact: { privacy: 2, privacyUnderLock: 1, statements: 15 },
  contactResent: { privacy: 2, privacyUnderLock: 1, statements: 12 },
};
const after = {
  create: { privacy: 1, privacyUnderLock: 0, statements: 14 },
  name: { privacy: 1, privacyUnderLock: 0, statements: 12 },
  onboard: { privacy: 2, privacyUnderLock: 0, statements: 15 },
  contact: { privacy: 2, privacyUnderLock: 0, statements: 8 },
  contactResent: { privacy: 2, privacyUnderLock: 0, statements: 9 },
};

it.layer(Layer.merge(services, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect('one source customer waits for no HTTP answer under the tenant lock and repeats no statement', () =>
    Effect.gen(function* customerCost() {
      const events: string[] = [];
      const projectionReads: { readonly statement: string; readonly params: unknown[] }[] = [];
      let captureProjection = false;
      const clients = yield* openPartyBoundaryClients();
      const crypto = yield* SecureRandom.SecureRandom;
      const { runtime } = yield* openBoundaryDatabases(
        (client) =>
          make({ relations: partyRelations }).pipe(
            Effect.provideService(PgClient.PgClient, client),
            Effect.provideService(EffectLogger, {
              logQuery: (query, params) =>
                Effect.sync(() => {
                  if (captureProjection) {
                    projectionReads.push({ statement: query, params });
                  }
                  events.push(query.includes('pg_advisory_xact_lock') ? LOCK : query);
                }),
            }),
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
          authContextRef: 'api_key:internal-customer-cost',
        })),
        correlationId: 'internal-customer-cost',
      };
      const bindings = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Json))(
        [source, contactSource].map((bound) => ({ ...bound, tenantId, principalId, authMethod: 'api_key' })),
      );
      const measure = <Value, Failure, Requirements>(effect: Effect.Effect<Value, Failure, Requirements>) =>
        Effect.gen(function* measured() {
          events.length = 0;
          const value = yield* effect;
          return { cost: costOf(events), value };
        });
      const completed = yield* runtime
        .transaction((transaction) =>
          Effect.gen(function* customerTransaction() {
            yield* establishPartyGatewayScope(transaction, grant);
            const assertion = {
              source,
              recordId: 'cost-1',
              occurrenceId: 'cost-1-a',
              kind: 'CLIENT_SOURCE_ASSERTION',
              subjectKey: 'cost-1',
              observedSubject: 'ORGANIZATION',
              statement: OrganizationBusinessSourceStatement,
              sourceObservedAt: instant,
            } as const;
            const candidate = yield* Schema.decodeUnknownEffect(PartyCandidateSchema)({
              partyType: 'ORGANIZATION',
              businessName: 'Internal Customer Cost',
              officialIdentifiers: [
                { identifierType: 'ICO', value: '27074358' },
                { identifierType: 'CZ_DIC', value: 'CZ27074358' },
              ],
              evidenceRefs: [],
              validFrom: instant,
              provenance: { source: source.routeRef, method: 'CLIENT_SOURCE_ASSERTION' },
              subjectEvidence: [assertion],
            });
            const create = yield* measure(
              Effect.gen(function* createCustomer() {
                const actionInvocationId = yield* crypto.uuidV4();
                const created = yield* createOrMatchParty(transaction, {
                  tenantId,
                  principalId,
                  actionInvocationId,
                  candidate,
                  sourceScope: scope,
                  legalEntityId,
                });
                yield* recordSourceCreateReceipt(
                  transaction,
                  scope,
                  actionInvocationId,
                  created.decisionRef.resourceId,
                );
                return created;
              }),
            );
            assert.isOk(create.value.outcome === 'CREATED');
            const { partyRef } = create.value;
            const facts = yield* readOrganizationRecordFacts(transaction, scope, {
              target: 'PARTY',
              partyRef,
              includeSourceNameOwnership: true,
              sourceRecord: { source, recordId: 'cost-1' },
            });
            assert.isOk(facts.outcome === 'CURRENT_ORGANIZATION');
            assert.isOk(facts.sourceNameOwnership?.outcome === 'SOURCE_OWNED');
            const { assertionId, assertionRevision } = facts.sourceNameOwnership;
            const name = yield* measure(
              Effect.gen(function* updateName() {
                return yield* updatePartyIdentityRecord(transaction, tenantId, {
                  actionInvocationId: yield* crypto.uuidV4(),
                  businessName: 'Internal Customer Cost',
                  expectedRevision: facts.partyRevision,
                  expectedSourceNameAssertion: { assertionId, assertionRevision },
                  partyId: partyRef.resourceId,
                  principalId,
                  provenanceMethod: 'CLIENT_SOURCE_ASSERTION',
                  provenanceSource: source.routeRef,
                  sourceScope: scope,
                  subjectEvidence: (candidate.subjectEvidence ?? []).map((evidence) => ({
                    ...evidence,
                    occurrenceId: 'cost-1-name',
                  })),
                  validFrom: instant,
                });
              }),
            );
            expect(name.value).toMatchObject({ changed: false, value: { partyRef } });
            const relationship = yield* Schema.decodeUnknownEffect(CounterpartyCustomerOnboardPayloadSchema)({
              partyRef,
              sourceReference: { source, recordId: 'cost-1', occurrenceId: 'cost-1-a' },
              validFrom: instant,
              counterpartyProvenance: {
                method: 'APPROVED_COMMERCIAL_RELATIONSHIP',
                source: source.routeRef,
                evidenceReference: 'cost-1',
                reason: OrganizationBusinessCounterpartyContextReason,
              },
              customerEvidence: {
                method: 'APPROVED_PURCHASING_RELATIONSHIP',
                source: source.routeRef,
                evidenceReference: 'cost-1',
              },
            });
            const onboard = yield* measure(
              Effect.gen(function* onboardCustomer() {
                return yield* onboardCounterpartyCustomerSourceRecord(transaction, scope, relationship, {
                  tenantId,
                  legalEntityId,
                  principalId,
                  actionInvocationId: yield* crypto.uuidV4(),
                  partyId: partyRef.resourceId,
                  counterpartyProvenance: relationship.counterpartyProvenance,
                  provenance: relationship.counterpartyProvenance,
                  customerEvidence: relationship.customerEvidence,
                  policyVersion: 'counterparty-customer-onboard.v1',
                  validFrom: relationship.validFrom,
                  validTo: null,
                });
              }),
            );
            expect(onboard.value).toMatchObject({ result: { counterpartyCreated: true, rolePeriodCreated: true } });
            const addContact = (recordId: string, occurrenceId: string, value: string) =>
              measure(
                Effect.gen(function* addCustomerContact() {
                  const payload = yield* Schema.decodeUnknownEffect(AddContactPointPayloadSchema)({
                    sourceReference: { source: contactSource, recordId, occurrenceId },
                    partyRef,
                    contactPoint: { type: 'EMAIL', value, preferred: false },
                    privacyClassification: 'PERSONAL',
                    provenance: { authoritative: false, method: 'DECLARED_BY_PARTY', source: 'PARTY_DECLARATION' },
                    validFrom: instant,
                  });
                  return yield* addContactPointSourceRecord(transaction, scope, {
                    ...payload,
                    acceptedByActionInvocationId: yield* crypto.uuidV4(),
                    acceptedByPrincipalId: principalId,
                    validFrom: instant,
                  });
                }),
              );
            const first = yield* addContact('mail-1', 'mail-1-a', 'first@example.invalid');
            const second = yield* addContact('mail-2', 'mail-2-a', 'second@example.invalid');
            const resent = yield* addContact('mail-1', 'mail-1-b', 'first@example.invalid');
            expect(resent.value.contactPointRef).toEqual(first.value.contactPointRef);
            const replies: readonly SourceContactPoint[] = [first.value, second.value, resent.value];
            expect(replies.map((reply) => reply.sourceChanged)).toEqual([true, true, false]);
            expect(second.cost).toEqual(first.cost);
            expect({
              create: create.cost,
              name: name.cost,
              onboard: onboard.cost,
              contact: first.cost,
              contactResent: resent.cost,
            }).toEqual(after);
            const customer = (costs: typeof after, part: keyof EffectCost) =>
              costs.create[part] + costs.name[part] + costs.onboard[part] + 2 * costs.contact[part];
            expect([customer(before, 'statements'), customer(after, 'statements')]).toEqual([87, 57]);
            expect([customer(before, 'privacy'), customer(after, 'privacy')]).toEqual([9, 8]);
            expect([customer(before, 'privacyUnderLock'), customer(after, 'privacyUnderLock')]).toEqual([5, 0]);

            // A merge that replaced this Party refuses its next contact for good; no retry of the request can pass.
            const [survivor] = yield* transaction
              .insert(parties)
              .values({ currentType: 'ORGANIZATION', tenantId })
              .returning();
            assert.isOk(survivor !== undefined);
            const survivorRef = { ...partyRef, resourceId: survivor.partyId };
            const candidateSnapshots = [survivorRef, partyRef].map((snapshotRef) => ({
              candidate: {
                partyRef: snapshotRef,
                authoritativeEvidenceRank: 1,
                blockingAuthoritativeConflict: false,
                completenessRank: 1,
                createdAt: instant,
                lifecycle: 'ACTIVE' as const,
                referenceStabilityRank: 1,
              },
              criterionValue: true,
              eligibleBefore: true,
              retainedAfter: true,
            }));
            const [merge] = yield* transaction
              .insert(partyMerges)
              .values({
                policyVersion: 'party.merge-readiness.v1',
                readinessEvidence: {
                  absorbedPartyRefs: [partyRef],
                  blockingReasons: ['Consumer dry-run is required'],
                  confirmedDuplicateDecisionId: 'confirmed-duplicate:internal-merged-customer',
                  consumerStatuses: [{ consumerKey: 'contacts', status: 'BLOCKED' }],
                  decisionActorPrincipalId: principalId,
                  selectionEvidenceChain: (
                    ['CONFIRMED_DUPLICATE_SET', 'IDENTITY_SAFETY', 'STABLE_RESOURCE_IDENTITY'] as const
                  ).map((criterion) => ({
                    candidatePartyRefs: [survivorRef, partyRef],
                    candidateSnapshots,
                    criterion,
                    evidenceRefs: ['integration:merged-customer'],
                    explanation: 'Prepared-only merged customer fixture',
                    winnerPartyRef: criterion === 'STABLE_RESOURCE_IDENTITY' ? survivorRef : null,
                  })),
                  selectionPolicyVersion: 'party-merge-survivor-selection.v1',
                  selectionReason: 'STABLE_RESOURCE_IDENTITY',
                  version: 1,
                },
                status: 'BLOCKED',
                survivorPartyId: survivor.partyId,
                tenantId,
              })
              .returning();
            assert.isOk(merge !== undefined);
            yield* transaction.insert(partyAliases).values({
              aliasPartyId: partyRef.resourceId,
              canonicalPartyId: survivor.partyId,
              mergeId: merge.mergeId,
              tenantId,
            });
            expect(yield* Effect.flip(addContact('mail-3', 'mail-3-a', 'third@example.invalid'))).toMatchObject({
              code: 'party_evidence_insufficient',
              reason: 'client_source_current_target_required',
            });
            // A second merge branch and a chain below the event's Party must both be projected, but
            // never the unrelated Party. Both paths use the same PostgreSQL transaction and generation.
            const [leaf, sibling] = yield* transaction
              .insert(parties)
              .values(
                ['Leaf', 'Sibling', 'Unrelated'].map((currentDisplayName) => ({
                  currentDisplayName,
                  currentType: 'ORGANIZATION',
                  tenantId,
                })),
              )
              .returning();
            assert.isOk(leaf !== undefined && sibling !== undefined);
            yield* transaction.insert(partyAliases).values([
              { aliasPartyId: leaf.partyId, canonicalPartyId: partyRef.resourceId, mergeId: merge.mergeId, tenantId },
              { aliasPartyId: sibling.partyId, canonicalPartyId: survivor.partyId, mergeId: merge.mergeId, tenantId },
            ]);
            const projector = makePartySearchProjectionSource({
              read: (_context, read) =>
                read({
                  eventWatermark: '1',
                  forLegalEntity: (_company, run) => run(transaction),
                  legalEntityIds: [legalEntityId],
                  projectionVersion: '1',
                  tenant: (run) => run(transaction),
                  tenantId,
                }),
            });
            const context: OutboxWorkerHandlerContext = {
              attemptNumber: 1,
              claimId: 'claim',
              compositionRevision: 'a'.repeat(64),
              deliveryId: 'delivery',
              domainEventId: 'event',
              messageId: 'message',
              producerModuleKey: 'party.registry',
              tenantId,
              tenantSequenceNo: 1n,
              topic: 'party.registry.party-updated.v1',
              workerKey: 'party.registry.project-party-updated-to-search',
            };
            const full = yield* measure(projector.load(context, { rebuild: true }));
            captureProjection = true;
            const targeted = yield* measure(projector.load(context, { partyId: leaf.partyId }));
            captureProjection = false;
            // Count the rows of the exact parameterized Drizzle selects on this still-open fixture transaction.
            // Aliases, Parties, Counterparty, role period, official identifiers, public contacts (both are private).
            const rowCounts = yield* Effect.forEach(
              projectionReads,
              ({ statement, params }) =>
                clients.runtime.unsafe(statement, params).values.pipe(Effect.map((rows) => rows.length)),
              { concurrency: 1 },
            );
            expect(rowCounts).toEqual([3, 4, 1, 1, 2, 0]);
            expect(full.cost.statements).toBe(6);
            expect(targeted.cost.statements).toBe(6);
            expect(full.value.parties).toHaveLength(2);
            expect(targeted.value.parties).toHaveLength(1);
            expect(targeted.value.parties[0]?.aliases).toHaveLength(3);
            expect(targeted.value.removedRefs).toEqual(expect.arrayContaining([...full.value.removedRefs]));
            expect(yield* buildPartySearchDocuments(targeted.value)).toEqual(
              yield* buildPartySearchDocuments({
                ...full.value,
                parties: full.value.parties.filter(({ ref }) => ref.resourceId === survivor.partyId),
              }),
            );
            return yield* Effect.fail('internal_customer_cost_rollback' as const);
          }).pipe(
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromUnknown({ ONTOS_PARTY_CLIENT_SOURCE_BINDINGS: bindings }),
            ),
            Effect.provideService(PartyClientSourcePrivacy, {
              // Source-sync processing updates a name on the same ordinary path; the rest is organization business.
              checkImport: ({ intent }) =>
                Effect.sync(() => {
                  events.push(PRIVACY);
                  return intent.operation === 'UPDATE' ? 'ALLOWED' : 'ORGANIZATION_BUSINESS_ALLOWED';
                }),
            }),
          ),
        )
        .pipe(Effect.result);
      assert.isOk(Result.isFailure(completed));
      expect(completed.failure).toBe('internal_customer_cost_rollback');
    }),
  );
});
