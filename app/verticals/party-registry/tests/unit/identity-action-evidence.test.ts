import { partyRegistryBackendRegistration } from '../../vertical.runtime-declaration.ts';
import { PARTY_REGISTRY_DATABASE_IDENTITY_ENROLLMENT } from '@app/party-registry-identity-contracts';
import { bindActionTestServices, makeActionTestHarness } from '@app/core-runtime/testing/actions';
import { DateTime, Effect, Option, Schema, Predicate } from 'effect';
import { expect, it } from 'effect-rstest';

import { createActionCollector } from '../../../../packages/core-runtime/src/actions/collector.ts';
import { getActionHandler } from '../../../../packages/core-runtime/src/actions/definition.ts';
import { PrincipalIdSchema, TenantIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import { trustResolvedSystemPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import type { ActionEvidenceSnapshot } from '../../../../packages/core-runtime/src/actions/events.ts';
import { PartySchema, makePartyRef } from '../../shared/domain/identity-contracts.ts';
import { makeDuplicateCandidateCaseRef } from '../../shared/resources/duplicate-candidate-case.ts';
import { makePartyMatchDecisionRef } from '../../shared/resources/party-match-decision.ts';
import { archivePartyAction } from '../../src/actions/archive-party.action.ts';
import { unarchivePartyAction } from '../../src/actions/unarchive-party.action.ts';
import { updatePartyAction } from '../../src/actions/update-party.action.ts';
import { OrganizationBusinessPartyUpdatedSchema } from '../../shared/actions/update-party.ts';
import { withStubbedPersistenceStaffWriters } from '../support/party-staff-writers.ts';

const tenantId = Schema.decodeSync(TenantIdSchema)('11111111-1111-4111-8111-111111111111');
const partyId = '22222222-2222-4222-8222-222222222222';
const actionInvocationId = '33333333-3333-4333-8333-333333333333';
const principalId = Schema.decodeSync(PrincipalIdSchema)('44444444-4444-4444-8444-444444444444');
const scope = {
  authMethod: 'system' as const,
  correlationId: 'identity-invariant-evidence-test',
  principalId,
  tenantId,
};
const harnessPrincipal = trustResolvedSystemPrincipalContext({
  authContextRef: 'job:party-registry:run:unarchive-review-test',
  authMethod: 'system' as const,
  principalId,
  tenantId,
});
const party = Schema.decodeSync(PartySchema)({
  archivedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  businessName: 'Example organization',
  displayName: 'Example organization',
  firstName: null,
  lastName: null,
  partyRef: makePartyRef(tenantId, partyId),
  partyType: 'ORGANIZATION',
  revision: 2,
  updatedAt: '2026-01-01T00:00:00.000Z',
});

const assertInvariantEvidence = (snapshot: ActionEvidenceSnapshot) => {
  expect(snapshot.dataAccessEvents.length).toBe(1);
  const [access] = snapshot.dataAccessEvents;
  expect(access?.evidenceCaptureMode).toBe('metadata_only');
  expect(access?.targetResourceId).toBe(partyId);
  expect(access?.targetResourceType).toBe('party.registry.party');
  expect(access?.resultCount).toBe(1);
  expect(access?.evidencePayloadJson).toBe(undefined);
  expect(snapshot.domainEvents.length).toBe(1);
  expect(snapshot.outboxMessages.length).toBe(1);
};

it.effect('Update Party records metadata-only invariant evidence with its event and outbox', () =>
  Effect.gen(function* verifyUpdateEvidence() {
    const collector = createActionCollector(
      updatePartyAction.descriptor.domainEvents,
      'party.registry',
      updatePartyAction.descriptor.accessEvidencePolicy,
    );
    yield* getActionHandler(updatePartyAction)(
      {
        businessName: 'Example organization',
        expectedRevision: 1,
        partyRef: party.partyRef,
        provenanceMethod: 'MANUAL',
        provenanceSource: 'test',
        validFrom: DateTime.makeUnsafe('2026-01-01T00:00:00.000Z'),
      },
      {
        ...collector,
        actionInvocationId,
        compositionRevision: 'a'.repeat(64),
        scope,
        services: {
          update: () => Effect.succeed({ _tag: 'found', value: party }),
        },
      },
    );
    assertInvariantEvidence(collector.snapshot());
  }).pipe(withStubbedPersistenceStaffWriters),
);

it.effect('Archive Party records metadata-only invariant evidence with its event and outbox', () =>
  Effect.gen(function* verifyArchiveEvidence() {
    const collector = createActionCollector(
      archivePartyAction.descriptor.domainEvents,
      'party.registry',
      archivePartyAction.descriptor.accessEvidencePolicy,
    );
    yield* getActionHandler(archivePartyAction)(
      {
        expectedRevision: 1,
        partyRef: party.partyRef,
        reason: 'No longer active',
      },
      {
        ...collector,
        actionInvocationId,
        compositionRevision: 'a'.repeat(64),
        scope,
        services: {
          transition: () => Effect.succeed({ _tag: 'found', value: party }),
        },
      },
    );
    assertInvariantEvidence(collector.snapshot());
  }).pipe(withStubbedPersistenceStaffWriters),
);

it.effect('Unarchive Party records metadata-only invariant evidence with its event and outbox', () =>
  Effect.gen(function* verifyUnarchiveEvidence() {
    const collector = createActionCollector(
      unarchivePartyAction.descriptor.domainEvents,
      'party.registry',
      unarchivePartyAction.descriptor.accessEvidencePolicy,
    );
    yield* getActionHandler(unarchivePartyAction)(
      {
        expectedRevision: 1,
        partyRef: party.partyRef,
        reason: 'Active again',
      },
      {
        ...collector,
        actionInvocationId,
        compositionRevision: 'a'.repeat(64),
        scope,
        services: {
          unarchive: () => Effect.succeed({ _tag: 'found', value: party }),
        },
      },
    );
    assertInvariantEvidence(collector.snapshot());
  }).pipe(withStubbedPersistenceStaffWriters),
);

it.effect('Unarchive review outcome commits once and replays without an unarchive event or outbox', () =>
  Effect.gen(function* verifyUnarchiveConflictEvidence() {
    let calls = 0;
    const blocked = {
      caseRef: makeDuplicateCandidateCaseRef(tenantId, partyId),
      decisionRef: makePartyMatchDecisionRef(tenantId, actionInvocationId),
      outcome: 'BLOCKED' as const,
      party: {
        ...party,
        archivedAt: Option.some(DateTime.makeUnsafe('2026-01-01T00:00:00.000Z')),
      },
      reasonCode: 'OPEN_DUPLICATE_CASE' as const,
    };
    const harness = yield* makeActionTestHarness({
      access: 'allowed',
      databaseIdentities: PARTY_REGISTRY_DATABASE_IDENTITY_ENROLLMENT,
      ownerRegistration: partyRegistryBackendRegistration,
      services: [
        bindActionTestServices(unarchivePartyAction, {
          unarchive: () =>
            Effect.sync(() => {
              calls += 1;
              return { _tag: 'blocked' as const, value: blocked };
            }),
        }),
      ],
    });
    const request = {
      payload: {
        expectedRevision: 1,
        partyRef: party.partyRef,
        reason: 'Active again',
      },
      principal: harnessPrincipal,
      registration: unarchivePartyAction,
      transport: {
        correlationId: 'unarchive-review',
        idempotencyKey: 'unarchive-once',
      },
    };
    expect(yield* harness.runtime.runAction(request)).toEqual(blocked);
    const replay = yield* harness.runtime.runAction(request).pipe(Effect.flip);
    expect(Predicate.isTagged(replay, 'ActionAlreadyCommitted')).toBe(true);
    expect(calls).toBe(1);
    const snapshot = harness.snapshot();
    expect(snapshot.committed.length).toBe(1);
    expect(snapshot.invocations[0]?.status).toBe('succeeded');
    expect(snapshot.committed[0]?.evidence.dataAccessEvents.length).toBe(1);
    expect(snapshot.committed[0]?.evidence.domainEvents).toEqual([]);
    expect(snapshot.committed[0]?.evidence.outboxMessages).toEqual([]);
  }).pipe(withStubbedPersistenceStaffWriters),
);

it.effect(
  'governed organization update handler exposes only its minimal acknowledgement and reference-only events',
  () =>
    Effect.gen(function* boundedOrganizationUpdateEvidence() {
      for (const replayed of [false, true]) {
        const collector = createActionCollector(
          updatePartyAction.descriptor.domainEvents,
          'party.registry',
          updatePartyAction.descriptor.accessEvidencePolicy,
        );
        const minimal = OrganizationBusinessPartyUpdatedSchema.make({ partyRef: party.partyRef, revision: 2 });
        const result = yield* getActionHandler(updatePartyAction)(
          {
            businessName: 'Example organization',
            expectedRevision: 1,
            partyRef: party.partyRef,
            provenanceMethod: 'CLIENT_SOURCE_ASSERTION',
            provenanceSource: 'INTERNAL',
            validFrom: DateTime.makeUnsafe('2026-01-01T00:00:00.000Z'),
          },
          {
            ...collector,
            actionInvocationId,
            compositionRevision: 'a'.repeat(64),
            scope,
            services: {
              update: () =>
                Effect.succeed({ _tag: 'organization_business_updated', changed: true, result: minimal, replayed }),
            },
          },
        );
        expect(result).toEqual(minimal);
        expect(Object.keys(result).toSorted()).toEqual(['_tag', 'partyRef', 'revision']);
        const snapshot = collector.snapshot();
        expect(snapshot.dataAccessEvents.length).toBe(1);
        expect(snapshot.domainEvents.length).toBe(replayed ? 0 : 1);
        expect(snapshot.outboxMessages.length).toBe(replayed ? 0 : 1);
        if (!replayed) {
          const [event] = snapshot.domainEvents;
          expect(event?.payloadJson).toEqual({ partyRef: party.partyRef });
        }
      }
    }).pipe(withStubbedPersistenceStaffWriters),
);
