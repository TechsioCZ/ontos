import { column, queryPlan } from '../support/query-contract.ts';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { NodeCrypto } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { and, eq } from 'drizzle-orm';
import { EffectLogger } from 'drizzle-orm/effect-core';
import { DefaultServices, make } from 'drizzle-orm/effect-postgres';
import { ConfigProvider, DateTime, Effect, Layer, Match, Option, Result, Schema, Struct } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { assert, expect, it } from 'effect-rstest';

import { UpdatePartyPayloadSchema } from '../../shared/actions/update-party.ts';
import type { PartySourceNameAssertionSelector } from '../../shared/actions/update-party.ts';
import {
  IdentityCorrectionCommandSchema,
  PartyCorrectionPolicyVersion,
} from '../../shared/domain/correction-contracts.ts';
import { correctPartyFactRecord } from '../../src/services/party-correction.service.ts';
import { updatePartyIdentityRecord } from '../../src/services/party-identity-persistence.service.ts';
import {
  OrganizationBusinessSourceStatement,
  OrganizationBusinessPartyUpdatedSchema,
  OrganizationBusinessUpdateInputSchema,
} from '../../shared/apis/organization-record-facts.ts';
import { PartyCandidateSchema } from '../../shared/domain/identity-contracts.ts';
import {
  parties,
  partyCreateSourceReceipts,
  partyFactAssertions,
  partyRelations,
  partySourceEffectReceipts,
} from '../../src/db/schema.ts';
import { PartyClientSourcePrivacy } from '../../src/services/party-client-source-evidence.service.ts';
import { lockTenantIdentityWrites } from '../../src/services/party-identifier-claim.service.ts';
import {
  createOrMatchParty,
  recordSourceCreateReceipt,
} from '../../src/services/party-matching-persistence.service.ts';
import {
  updateOrganizationBusinessRecord,
  OrganizationBusinessUpdateOutcomeSchema,
} from '../../src/services/organization-business-update.service.ts';
import { preparePartySourceEffect } from '../../src/services/party-source-effect.service.ts';
import { resolveOrganizationSourceName } from '../../src/services/organization-source-name-ownership.service.ts';
import {
  openPartyBoundaryClients,
  openBoundaryDatabases,
  registerPartyGatewayScope,
  establishPartyGatewayScope,
} from '../support/database-boundary.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = 'bb110000-0000-4000-8000-000000000001';
const legalEntityId = 'bb120000-0000-4000-8000-000000000001';
const principalId = 'bb130000-0000-4000-8000-000000000001';
const createInvocation = 'bb140000-0000-4000-8000-000000000001';
const updateInvocation = 'bb140000-0000-4000-8000-000000000002';
const sentinelFirst = 'PRIVATE LEGACY FIRST SENTINEL';
const sentinelLast = 'PRIVATE LEGACY LAST SENTINEL';
const source = {
  issuer: 'internal-org-update',
  namespace: 'organizations',
  recordType: 'customer',
  routeRef: 'internal-org-route',
};
const assertion = {
  kind: 'CLIENT_SOURCE_ASSERTION' as const,
  source,
  recordId: 'organization-1',
  subjectKey: 'organization-1',
  observedSubject: 'ORGANIZATION' as const,
  statement: OrganizationBusinessSourceStatement,
  sourceObservedAt: '2020-01-01T00:00:00.000Z',
  occurrenceId: 'create-1',
};
const services = NodeCrypto.layer.pipe(Layer.provideMerge(DefaultServices));

it.layer(Layer.merge(services, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'bounded source organization update never reads or returns legacy personal fields and keeps original minimal receipts',
    () =>
      Effect.gen(function* nativeBusinessUpdate() {
        const clients = yield* openPartyBoundaryClients();
        let recording = false;
        const queries: { readonly query: string; readonly params: unknown[] }[] = [];
        const { runtime } = yield* openBoundaryDatabases(
          (client) =>
            make({ relations: partyRelations }).pipe(
              Effect.provideService(PgClient.PgClient, client),
              Effect.provideService(EffectLogger, {
                logQuery: (query, params) =>
                  Effect.sync(() => {
                    if (recording) {
                      queries.push({ query, params });
                    }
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
            authContextRef: 'api_key:internal-bounded-organization-update',
          })),
          correlationId: 'internal-bounded-organization-update',
        };
        const configured = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Json))([
          { ...source, tenantId, principalId, authMethod: 'api_key' },
        ]);
        const completed = yield* runtime
          .transaction((transaction) =>
            Effect.gen(function* boundedUpdateTransaction() {
              yield* establishPartyGatewayScope(transaction, grant);
              const candidate = yield* Schema.decodeUnknownEffect(PartyCandidateSchema)({
                partyType: 'ORGANIZATION',
                businessName: 'Internal original organization',
                officialIdentifiers: [],
                evidenceRefs: [],
                provenance: { method: 'CLIENT_SOURCE_ASSERTION', source: source.routeRef },
                validFrom: '2020-01-01T00:00:00.000Z',
                subjectEvidence: [assertion],
              });
              const created = yield* createOrMatchParty(transaction, {
                tenantId,
                principalId,
                legalEntityId,
                actionInvocationId: createInvocation,
                candidate,
                sourceScope: scope,
              });
              assert.isOk(created.outcome === 'CREATED');
              yield* recordSourceCreateReceipt(transaction, scope, createInvocation, created.decisionRef.resourceId);
              yield* transaction
                .update(parties)
                .set({
                  firstName: sentinelFirst,
                  lastName: sentinelLast,
                  currentDisplayName: `${sentinelFirst} ${sentinelLast}`,
                })
                .where(and(eq(parties.tenantId, tenantId), eq(parties.partyId, created.partyRef.resourceId)));
              const originalName = yield* resolveOrganizationSourceName(
                transaction,
                tenantId,
                created.partyRef.resourceId,
                { source, recordId: assertion.recordId },
                false,
              );
              assert.isOk(Option.isSome(originalName));
              expect(originalName.value.owned).toBe(true);
              const payload = yield* Schema.decodeUnknownEffect(OrganizationBusinessUpdateInputSchema)({
                partyRef: created.partyRef,
                businessName: 'Internal updated organization',
                expectedRevision: 1,
                expectedSourceNameAssertion: originalName.value.selector,
                provenanceMethod: 'CLIENT_SOURCE_ASSERTION',
                provenanceSource: source.routeRef,
                validFrom: '2021-01-01T00:00:00.000Z',
                subjectEvidence: [{ ...assertion, occurrenceId: 'update-1' }],
              });
              const request = yield* Schema.encodeEffect(UpdatePartyPayloadSchema)(payload);
              const input = {
                payload,
                tenantId,
                principalId,
                actionInvocationId: updateInvocation,
                sourceScope: scope,
                request,
              };
              yield* lockTenantIdentityWrites(transaction, tenantId);
              const prepared = yield* preparePartySourceEffect(transaction, {
                ...input,
                partyId: created.partyRef.resourceId,
                operation: 'UPDATE',
                subjectEvidence: payload.subjectEvidence,
              });
              assert.isOk(prepared !== undefined);
              recording = true;
              const updated = yield* updateOrganizationBusinessRecord(transaction, input, prepared);
              recording = false;
              assert.isOk(Schema.is(OrganizationBusinessUpdateOutcomeSchema.members[0])(updated));
              expect(updated.replayed).toBe(false);
              expect(updated.result).toEqual(
                OrganizationBusinessPartyUpdatedSchema.make({ partyRef: created.partyRef, revision: 2 }),
              );
              // Even an identical name needs its assertion selector on a new occurrence (unlike receipt replay).
              const unpinnedPayload = yield* Schema.decodeUnknownEffect(OrganizationBusinessUpdateInputSchema)({
                ...Struct.omit(request, ['expectedSourceNameAssertion']),
                expectedRevision: updated.result.revision,
                subjectEvidence: [{ ...assertion, occurrenceId: 'unpinned-noop' }],
              });
              const unpinned = {
                ...input,
                actionInvocationId: 'bb140000-0000-4000-8000-000000000003',
                payload: unpinnedPayload,
                request: yield* Schema.encodeEffect(UpdatePartyPayloadSchema)(unpinnedPayload),
              };
              const unpinnedPrepared = yield* preparePartySourceEffect(transaction, {
                ...unpinned,
                partyId: created.partyRef.resourceId,
                operation: 'UPDATE',
                subjectEvidence: unpinnedPayload.subjectEvidence,
              });
              assert.isOk(unpinnedPrepared !== undefined);
              expect(
                Schema.is(OrganizationBusinessUpdateOutcomeSchema.members[1])(
                  yield* updateOrganizationBusinessRecord(transaction, unpinned, unpinnedPrepared),
                ),
              ).toBe(true);
              const original = yield* preparePartySourceEffect(transaction, {
                ...input,
                partyId: created.partyRef.resourceId,
                operation: 'UPDATE',
                subjectEvidence: payload.subjectEvidence,
              });
              assert.isOk(original !== undefined);
              recording = true;
              const replay = yield* updateOrganizationBusinessRecord(
                transaction,
                { ...input, actionInvocationId: createInvocation },
                original,
              );
              recording = false;
              expect(replay).toEqual({ ...updated, replayed: true, changed: false });
              const latestName = yield* resolveOrganizationSourceName(
                transaction,
                tenantId,
                created.partyRef.resourceId,
                { source, recordId: assertion.recordId },
                false,
              );
              assert.isOk(Option.isSome(latestName));
              expect(latestName.value.owned).toBe(true);
              for (const [occurrenceId, validFrom, expectedRevision] of [
                ['wrong-revision', '2021-01-01T00:00:00.000Z', 99],
                ['future', '2099-01-01T00:00:00.000Z', 2],
                ['backdated', '2020-01-01T00:00:00.000Z', 2],
              ] as const) {
                const rejectedPayload = yield* Schema.decodeUnknownEffect(OrganizationBusinessUpdateInputSchema)({
                  ...(yield* Schema.encodeEffect(OrganizationBusinessUpdateInputSchema)(payload)),
                  businessName: 'Rejected replacement name',
                  expectedRevision,
                  expectedSourceNameAssertion: latestName.value.selector,
                  validFrom,
                  subjectEvidence: [{ ...assertion, occurrenceId }],
                });
                const rejectedInput = {
                  ...input,
                  payload: rejectedPayload,
                  request: yield* Schema.encodeEffect(UpdatePartyPayloadSchema)(rejectedPayload),
                };
                const checked = yield* preparePartySourceEffect(transaction, {
                  ...rejectedInput,
                  partyId: created.partyRef.resourceId,
                  operation: 'UPDATE',
                  subjectEvidence: rejectedPayload.subjectEvidence,
                });
                assert.isOk(checked !== undefined);
                recording = true;
                expect(
                  Schema.is(OrganizationBusinessUpdateOutcomeSchema.members[1])(
                    yield* updateOrganizationBusinessRecord(transaction, rejectedInput, checked),
                  ),
                ).toBe(true);
                recording = false;
              }
              const [stored] = yield* transaction
                .select({
                  firstName: parties.firstName,
                  lastName: parties.lastName,
                  displayName: parties.currentDisplayName,
                  businessName: parties.businessName,
                  revision: parties.revision,
                })
                .from(parties)
                .where(and(eq(parties.tenantId, tenantId), eq(parties.partyId, created.partyRef.resourceId)));
              expect(stored).toEqual({
                firstName: sentinelFirst,
                lastName: sentinelLast,
                displayName: payload.businessName,
                businessName: payload.businessName,
                revision: 2,
              });
              const facts = yield* transaction
                .select({
                  state: partyFactAssertions.state,
                  current: partyFactAssertions.isCurrent,
                  until: partyFactAssertions.validTo,
                  evaluation: partyFactAssertions.evidenceEvaluation,
                  method: partyFactAssertions.provenanceMethod,
                  principal: partyFactAssertions.acceptedByPrincipalId,
                  invocation: partyFactAssertions.acceptedByActionInvocationId,
                })
                .from(partyFactAssertions)
                .where(
                  and(
                    eq(partyFactAssertions.tenantId, tenantId),
                    eq(partyFactAssertions.partyId, created.partyRef.resourceId),
                    eq(partyFactAssertions.factKind, 'BUSINESS_NAME'),
                  ),
                );
              expect(facts).toHaveLength(2);
              expect(facts.find(({ current }) => !current)).toMatchObject({
                state: 'ENDED',
                until: DateTime.toDateUtc(payload.validFrom),
              });
              expect(facts.find(({ current }) => current)).toMatchObject({
                state: 'ACTIVE',
                until: null,
                method: 'CLIENT_SOURCE_ASSERTION',
                principal: principalId,
                invocation: updateInvocation,
                evaluation: { subjectEligible: true, typeSupported: true },
              });
              const receipts = yield* transaction
                .select({ result: partySourceEffectReceipts.result })
                .from(partySourceEffectReceipts)
                .where(eq(partySourceEffectReceipts.tenantId, tenantId));
              expect(receipts).toEqual([{ result: { partyRef: created.partyRef, revision: 2 } }]);
              let sawPartyRead = false;
              for (const command of queries) {
                const { select, targets } = yield* queryPlan(command.query);
                if (select === undefined) {
                  continue;
                }
                const columns = targets.map((target) => {
                  const expression = 'ResTarget' in target ? target.ResTarget.val : undefined;
                  return column(
                    expression !== undefined && 'TypeCast' in expression ? expression.TypeCast.arg : expression,
                  );
                });
                const readTable = select.fromClause?.[0];
                if (
                  columns.includes('business_name') ||
                  (readTable !== undefined && 'RangeVar' in readTable && readTable.RangeVar.relname === 'parties')
                ) {
                  sawPartyRead = true;
                  expect(select.fromClause).toMatchObject([{ RangeVar: { schemaname: 'party', relname: 'parties' } }]);
                  expect(select.lockingClause).toMatchObject([{ LockingClause: { strength: 'LCS_FORUPDATE' } }]);
                  expect(columns).toEqual(['party_id', 'current_type', 'business_name', 'revision', 'archived_at']);
                }
                for (const forbidden of [
                  'first_name',
                  'last_name',
                  'current_display_name',
                  'provenance_source',
                  'normalized_value',
                ]) {
                  expect(columns).not.toContain(forbidden);
                }
              }
              expect(sawPartyRead).toBe(true);
              const exposed = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
                updated,
                replay,
                receipts,
                queries,
              });
              expect(exposed).not.toContain(sentinelFirst);
              expect(exposed).not.toContain(sentinelLast);
              yield* transaction
                .update(parties)
                .set({ revision: 3 })
                .where(and(eq(parties.tenantId, tenantId), eq(parties.partyId, created.partyRef.resourceId)));
              expect(
                Schema.is(OrganizationBusinessUpdateOutcomeSchema.members[1])(
                  yield* updateOrganizationBusinessRecord(transaction, input, original),
                ),
              ).toBe(true);
              for (const changes of [
                { revision: 2, currentType: 'PERSON' },
                { revision: 2, currentType: 'ORGANIZATION', archivedAt: DateTime.toDateUtc(payload.validFrom) },
              ]) {
                yield* transaction
                  .update(parties)
                  .set(changes)
                  .where(and(eq(parties.tenantId, tenantId), eq(parties.partyId, created.partyRef.resourceId)));
                expect(
                  Schema.is(OrganizationBusinessUpdateOutcomeSchema.members[1])(
                    yield* updateOrganizationBusinessRecord(transaction, input, original),
                  ),
                ).toBe(true);
              }
              // All following cases use real stored owner receipts; no source citation/provenance is treated as ownership.
              yield* transaction
                .update(parties)
                .set({ archivedAt: null, currentType: 'ORGANIZATION', revision: 2 })
                .where(and(eq(parties.tenantId, tenantId), eq(parties.partyId, created.partyRef.resourceId)));
              const crypto = yield* SecureRandom.SecureRandom;
              const command = Effect.fn('OrganizationNameFixture.command')(function* command(options: {
                readonly name: string;
                readonly occurrenceId: string;
                readonly revision: number;
                readonly selector: PartySourceNameAssertionSelector;
              }) {
                const nextPayload = yield* Schema.decodeUnknownEffect(OrganizationBusinessUpdateInputSchema)({
                  ...(yield* Schema.encodeEffect(OrganizationBusinessUpdateInputSchema)(payload)),
                  businessName: options.name,
                  expectedRevision: options.revision,
                  expectedSourceNameAssertion: options.selector,
                  validFrom: '2022-01-01T00:00:00.000Z',
                  subjectEvidence: [{ ...assertion, occurrenceId: options.occurrenceId }],
                });
                const nextInput = {
                  ...input,
                  payload: nextPayload,
                  actionInvocationId: yield* crypto.uuidV4(),
                  request: yield* Schema.encodeEffect(UpdatePartyPayloadSchema)(nextPayload),
                };
                const nextPrepared = yield* preparePartySourceEffect(transaction, {
                  ...nextInput,
                  partyId: created.partyRef.resourceId,
                  operation: 'UPDATE',
                  subjectEvidence: nextPayload.subjectEvidence,
                });
                assert.isOk(nextPrepared !== undefined);
                return yield* updateOrganizationBusinessRecord(transaction, nextInput, nextPrepared);
              });
              const currentName = yield* resolveOrganizationSourceName(
                transaction,
                tenantId,
                created.partyRef.resourceId,
                { source, recordId: assertion.recordId },
                false,
              );
              assert.isOk(Option.isSome(currentName));
              expect(
                Option.isNone(
                  yield* resolveOrganizationSourceName(
                    transaction,
                    'bb110000-0000-4000-8000-000000000099',
                    created.partyRef.resourceId,
                    { source, recordId: assertion.recordId },
                    false,
                  ),
                ),
              ).toBe(true);
              const futureAssertionId = yield* crypto.uuidV4();
              yield* transaction.insert(partyFactAssertions).values({
                assertionId: futureAssertionId,
                tenantId,
                partyId: created.partyRef.resourceId,
                factKind: 'BUSINESS_NAME',
                normalizedValue: payload.businessName,
                validFrom: DateTime.toDateUtc(DateTime.makeUnsafe('2099-01-01T00:00:00.000Z')),
                provenanceMethod: 'DOCUMENT',
                provenanceSource: 'explicit-future-fixture',
                acceptedByActionInvocationId: yield* crypto.uuidV4(),
                acceptedByPrincipalId: principalId,
                policyVersion: 'party-identity.v1',
              });
              expect(
                Option.isNone(
                  yield* resolveOrganizationSourceName(
                    transaction,
                    tenantId,
                    created.partyRef.resourceId,
                    { source, recordId: assertion.recordId },
                    false,
                  ),
                ),
              ).toBe(true);
              const ambiguous = yield* command({
                name: payload.businessName,
                occurrenceId: 'no-op-with-ambiguous-future-fact',
                revision: 2,
                selector: currentName.value.selector,
              });
              expect(Schema.is(OrganizationBusinessUpdateOutcomeSchema.members[1])(ambiguous)).toBe(true);
              yield* transaction
                .update(partyFactAssertions)
                .set({ state: 'RETRACTED', isCurrent: false })
                .where(
                  and(
                    eq(partyFactAssertions.tenantId, tenantId),
                    eq(partyFactAssertions.assertionId, futureAssertionId),
                  ),
                );
              // Receipts are append-only. Roll back the injected collision, not a row in the owner ledger.
              const injected = yield* transaction
                .transaction((savepoint) =>
                  Effect.gen(function* ambiguousReceiptLineage() {
                    yield* savepoint.insert(partyCreateSourceReceipts).values({
                      tenantId,
                      principalId,
                      legalEntityId,
                      actionInvocationId: updateInvocation,
                      matchDecisionId: created.decisionRef.resourceId,
                    });
                    const ambiguousLineage = yield* resolveOrganizationSourceName(
                      savepoint,
                      tenantId,
                      created.partyRef.resourceId,
                      { source, recordId: assertion.recordId },
                      false,
                    );
                    assert.isOk(Option.isSome(ambiguousLineage));
                    expect(ambiguousLineage.value.owned).toBe(false);
                    return yield* Effect.fail('ambiguous_receipt_fixture_rollback');
                  }),
                )
                .pipe(Effect.result);
              assert.isOk(Result.isFailure(injected));
              expect(injected.failure).toBe('ambiguous_receipt_fixture_rollback');
              const stale = yield* command({
                name: 'Must not use old assertion',
                occurrenceId: 'stale-old-assertion',
                revision: 2,
                selector: originalName.value.selector,
              });
              expect(Schema.is(OrganizationBusinessUpdateOutcomeSchema.members[1])(stale)).toBe(true);
              const noop = yield* command({
                name: payload.businessName,
                occurrenceId: 'same-name-noop',
                revision: 2,
                selector: currentName.value.selector,
              });
              assert.isOk(Schema.is(OrganizationBusinessUpdateOutcomeSchema.members[0])(noop));
              expect(noop.changed).toBe(false);
              expect(noop.replayed).toBe(false);
              expect(noop.result.revision).toBe(2);
              const afterNoop = yield* resolveOrganizationSourceName(
                transaction,
                tenantId,
                created.partyRef.resourceId,
                { source, recordId: assertion.recordId },
                false,
              );
              expect(afterNoop).toEqual(currentName);
              const wrongSource = yield* resolveOrganizationSourceName(
                transaction,
                tenantId,
                created.partyRef.resourceId,
                { source: { ...source, namespace: 'another-namespace' }, recordId: assertion.recordId },
                false,
              );
              assert.isOk(Option.isSome(wrongSource));
              expect(wrongSource.value.owned).toBe(false);
              // A source CORRECTION is a separately governed native receipt, not inherited supersedes provenance.
              const correction = yield* Schema.decodeUnknownEffect(IdentityCorrectionCommandSchema)({
                partyId: created.partyRef.resourceId,
                factKind: 'BUSINESS_NAME',
                targetAssertionId: currentName.value.selector.assertionId,
                replacementValue: 'Native source correction',
                evidenceSource: 'SYSTEM_RECONCILIATION',
                evidenceRefs: ['organization-1'],
                policyVersion: PartyCorrectionPolicyVersion,
                reasonCode: 'WRONG_IDENTITY_VALUE',
                provenance: { method: 'CLIENT_SOURCE_ASSERTION', source: source.routeRef },
                subjectEvidence: [{ ...assertion, occurrenceId: 'source-correction-3' }],
              });
              yield* correctPartyFactRecord(transaction, tenantId, correction, {
                actionInvocationId: yield* crypto.uuidV4(),
                principalId,
                sourceScope: scope,
              });
              const corrected = yield* resolveOrganizationSourceName(
                transaction,
                tenantId,
                created.partyRef.resourceId,
                { source, recordId: assertion.recordId },
                false,
              );
              assert.isOk(Option.isSome(corrected));
              expect(corrected.value.owned).toBe(true);
              // Ordinary/source_sync share this generic native mutation path, not the organization-business projection.
              const genericPayload = yield* Schema.decodeUnknownEffect(UpdatePartyPayloadSchema)({
                ...(yield* Schema.encodeEffect(OrganizationBusinessUpdateInputSchema)(payload)),
                businessName: 'Generic source name',
                expectedRevision: corrected.value.partyRevision,
                expectedSourceNameAssertion: corrected.value.selector,
                validFrom: corrected.value.validFrom.toISOString(),
                subjectEvidence: [{ ...assertion, occurrenceId: 'generic-source-update-4' }],
              });
              const genericInput = {
                ...genericPayload,
                partyId: created.partyRef.resourceId,
                actionInvocationId: yield* crypto.uuidV4(),
                principalId,
                sourceScope: scope,
              };
              const unpinnedGeneric = yield* updatePartyIdentityRecord(transaction, tenantId, {
                ...Struct.omit(genericInput, ['expectedSourceNameAssertion']),
                businessName: 'Native source correction',
              });
              expect(
                Match.value(unpinnedGeneric).pipe(
                  Match.tag('conflict', () => true),
                  Match.orElse(() => false),
                ),
              ).toBe(true);
              const generic = yield* updatePartyIdentityRecord(transaction, tenantId, genericInput);
              expect(
                Match.value(generic).pipe(
                  Match.tag('found', (found) => found.changed === true),
                  Match.orElse(() => false),
                ),
              ).toBe(true);
              const sourceUpdated = yield* resolveOrganizationSourceName(
                transaction,
                tenantId,
                created.partyRef.resourceId,
                { source, recordId: assertion.recordId },
                false,
              );
              assert.isOk(Option.isSome(sourceUpdated));
              expect(sourceUpdated.value.owned).toBe(true);
              // A real native staff correction supersedes the imported name but does not inherit source ownership.
              const staffCorrection = yield* Schema.decodeUnknownEffect(IdentityCorrectionCommandSchema)({
                partyId: created.partyRef.resourceId,
                factKind: 'BUSINESS_NAME',
                targetAssertionId: sourceUpdated.value.selector.assertionId,
                replacementValue: 'Staff controlled name',
                evidenceSource: 'MANUAL_REVIEW',
                evidenceRefs: ['explicit-fixture-staff-review'],
                policyVersion: PartyCorrectionPolicyVersion,
                reasonCode: 'WRONG_IDENTITY_VALUE',
                provenance: { method: 'MANUAL_REVIEW', source: 'fixture-staff' },
              });
              yield* correctPartyFactRecord(transaction, tenantId, staffCorrection, {
                actionInvocationId: yield* crypto.uuidV4(),
                principalId,
              });
              const staff = yield* resolveOrganizationSourceName(
                transaction,
                tenantId,
                created.partyRef.resourceId,
                { source, recordId: assertion.recordId },
                false,
              );
              assert.isOk(Option.isSome(staff));
              expect(staff.value.owned).toBe(false);
              const refused = yield* command({
                name: 'Forbidden source overwrite',
                occurrenceId: 'refuse-staff-name',
                revision: staff.value.partyRevision,
                selector: staff.value.selector,
              });
              expect(Schema.is(OrganizationBusinessUpdateOutcomeSchema.members[1])(refused)).toBe(true);
              const staffNoop = yield* command({
                name: 'Staff controlled name',
                occurrenceId: 'staff-same-name-noop',
                revision: staff.value.partyRevision,
                selector: staff.value.selector,
              });
              assert.isOk(Schema.is(OrganizationBusinessUpdateOutcomeSchema.members[0])(staffNoop));
              expect(staffNoop.changed).toBe(false);
              expect(
                yield* resolveOrganizationSourceName(
                  transaction,
                  tenantId,
                  created.partyRef.resourceId,
                  { source, recordId: assertion.recordId },
                  false,
                ),
              ).toEqual(staff);
              const beforeRaceReceipts = yield* transaction
                .select({ id: partySourceEffectReceipts.actionInvocationId })
                .from(partySourceEffectReceipts)
                .where(eq(partySourceEffectReceipts.tenantId, tenantId));
              // Isolated fixture lifecycle transition only: public name correction currently requires replacement.
              // This intentionally proves assertion CAS even when a ledger transition does not bump Party.revision.
              yield* transaction
                .update(partyFactAssertions)
                .set({ state: 'RETRACTED', isCurrent: false, validTo: staff.value.validFrom })
                .where(
                  and(
                    eq(partyFactAssertions.tenantId, tenantId),
                    eq(partyFactAssertions.assertionId, staff.value.selector.assertionId),
                  ),
                );
              const raced = yield* command({
                name: 'Staff controlled name',
                occurrenceId: 'stale-selector-same-revision',
                revision: staff.value.partyRevision,
                selector: staff.value.selector,
              });
              expect(Schema.is(OrganizationBusinessUpdateOutcomeSchema.members[1])(raced)).toBe(true);
              expect(
                yield* transaction
                  .select({ id: partySourceEffectReceipts.actionInvocationId })
                  .from(partySourceEffectReceipts)
                  .where(eq(partySourceEffectReceipts.tenantId, tenantId)),
              ).toEqual(beforeRaceReceipts);
              const [unchanged] = yield* transaction
                .select({ revision: parties.revision, businessName: parties.businessName })
                .from(parties)
                .where(and(eq(parties.tenantId, tenantId), eq(parties.partyId, created.partyRef.resourceId)));
              expect(unchanged).toEqual({ revision: staff.value.partyRevision, businessName: 'Staff controlled name' });
              return yield* Effect.fail('internal_bounded_organization_update_rollback' as const);
            }).pipe(
              Effect.provideService(
                ConfigProvider.ConfigProvider,
                ConfigProvider.fromUnknown({ ONTOS_PARTY_CLIENT_SOURCE_BINDINGS: configured }),
              ),
              Effect.provideService(PartyClientSourcePrivacy, { checkImport: () => Effect.succeed('ALLOWED') }),
            ),
          )
          .pipe(Effect.result);
        assert.isOk(Result.isFailure(completed));
        expect(completed.failure).toBe('internal_bounded_organization_update_rollback');
      }),
  );
});
