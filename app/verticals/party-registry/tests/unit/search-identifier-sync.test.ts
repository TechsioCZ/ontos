import { partyRegistryBackendRegistration } from '../../vertical.runtime-declaration.ts';
import {
  CoreSearchProjectionStore,
  makeCoreSearchIngestion,
  createCoreSearchQueryRuntime,
  makeInMemoryCoreSearchProjectionStore,
} from '@app/core-runtime';
import type { OutboxMessage, OutboxWorkerHandlerContext } from '@app/core-runtime';
import { PARTY_REGISTRY_DATABASE_IDENTITY_ENROLLMENT } from '@app/party-registry-identity-contracts';
import { bindActionTestServices, makeActionTestHarness } from '@app/core-runtime/testing/actions';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { DateTime, Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { derivePartyDisplayName, PartySchema } from '../../shared/domain/identity-contracts.ts';
import { updatePartyAction } from '../../src/actions/update-party.action.ts';
import { projectPartyUpdatedToSearchWorker } from '../../src/workers/project-party-updated-to-search.worker.ts';

import { createPartyAction } from '../../src/actions/create-party.action.ts';
import { resolveDuplicateCandidateMatchAction } from '../../src/actions/resolve-duplicate-candidate-match.action.ts';
import { updatePartyOfficialIdentifierAction } from '../../src/actions/update-party-official-identifier.action.ts';
import { makePartySearchProjector, PartySearchProjector } from '../../src/services/party-search-projection.service.ts';
import type {
  PartySearchSourceSnapshot,
  PartySearchSourceValue,
} from '../../src/services/party-search-projection.service.ts';
import {
  handleProjectOfficialIdentifierAddedToSearch,
  projectOfficialIdentifierAddedToSearchWorker,
} from '../../src/workers/project-official-identifier-added-to-search.worker.ts';
import {
  handleProjectOfficialIdentifierUpdatedToSearch,
  projectOfficialIdentifierUpdatedToSearchWorker,
} from '../../src/workers/project-official-identifier-updated-to-search.worker.ts';
import { partySearchIngestionRegistrations } from '../../src/worker-host/search-ingestion-registrations.ts';
import { withStubbedPersistenceStaffWriters } from '../support/party-staff-writers.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const partyRef = {
  moduleId: 'party.registry',
  resourceId: '20000000-0000-4000-8000-000000000001',
  resourceType: 'party.registry.party',
  tenantId,
} as const;
const officialIdentifierRef = {
  moduleId: 'party.registry',
  resourceId: '30000000-0000-4000-8000-000000000001',
  resourceType: 'party.registry.party-official-identifier',
  tenantId,
} as const;
const decisionRef = {
  moduleId: 'party.registry',
  resourceId: '40000000-0000-4000-8000-000000000001',
  resourceType: 'party.registry.party-match-decision',
  tenantId,
} as const;
const caseRef = {
  moduleId: 'party.registry',
  resourceId: '70000000-0000-4000-8000-000000000001',
  resourceType: 'party.registry.duplicate-candidate-case',
  tenantId,
} as const;
const principal = {
  authBindingId: '60000000-0000-4000-8000-000000000001',
  authContextRef: 'better-auth-session:identifier-sync-test',
  authMethod: 'session',
  principalId: '50000000-0000-4000-8000-000000000001',
  tenantId,
} as const;
const identifier: PartySearchSourceValue = {
  state: 'ACTIVE',
  validFrom: '2026-01-01T00:00:00.000Z',
  value: 'CZ12345678',
};
const baseContextInput: OutboxWorkerHandlerContext = {
  attemptNumber: 1,
  claimId: 'claim-1',
  compositionRevision: 'a'.repeat(64),
  consumerModuleKey: 'party.registry',
  deliveryId: 'delivery-1',
  domainEventId: 'event-1',
  messageId: 'message-1',
  producerModuleKey: 'party.registry',
  tenantId,
  tenantSequenceNo: 1n,
  topic: 'party.registry.party-updated.v1',
  workerKey: 'party.registry.project-party-updated-to-search',
};
const baseContext = attestOutboxWorkerHandlerContext(baseContextInput);

const makeSearchFixture = (identifiers: readonly PartySearchSourceValue[]) => {
  let canonical: PartySearchSourceSnapshot = {
    counterparties: [],
    parties: [
      {
        aliases: [],
        archived: false,
        contacts: [],
        displayName: 'Acme',
        identifiers,
        ref: partyRef,
      },
    ],
    projectionVersion: '1',
    removedRefs: [],
    tenantId,
  };
  const store = makeInMemoryCoreSearchProjectionStore();
  const projector = makePartySearchProjector(
    {
      load: (context, target) =>
        Effect.sync(() => {
          expect(context.tenantId).toBe(tenantId);
          expect(target).toEqual({ partyId: partyRef.resourceId });
          return canonical;
        }),
    },
    makeCoreSearchIngestion(store, partySearchIngestionRegistrations),
    store,
  );
  const replaceIdentifiers = (values: readonly PartySearchSourceValue[]) =>
    Effect.sync(() => {
      canonical = {
        ...canonical,
        parties: canonical.parties.map((party) => ({
          ...party,
          identifiers: values,
        })),
        projectionVersion: '2',
      };
    });
  const deliver = (message: OutboxMessage) =>
    Effect.gen(function* deliverIdentifierMessage() {
      if (message.topic === 'party.registry.official-identifier-added.v1') {
        const { descriptor } = projectOfficialIdentifierAddedToSearchWorker;
        const payload = yield* Schema.decodeUnknownEffect(descriptor.payloadSchema)(message.payloadJson);
        yield* handleProjectOfficialIdentifierAddedToSearch(
          payload,
          attestOutboxWorkerHandlerContext({
            ...baseContextInput,
            topic: message.topic,
            workerKey: descriptor.workerKey,
          }),
        ).pipe(Effect.provideService(PartySearchProjector, projector));
      } else {
        expect(message.topic).toBe('party.registry.official-identifier-updated.v1');
        const { descriptor } = projectOfficialIdentifierUpdatedToSearchWorker;
        const payload = yield* Schema.decodeUnknownEffect(descriptor.payloadSchema)(message.payloadJson);
        yield* handleProjectOfficialIdentifierUpdatedToSearch(
          payload,
          attestOutboxWorkerHandlerContext({
            ...baseContextInput,
            topic: message.topic,
            workerKey: descriptor.workerKey,
          }),
        ).pipe(Effect.provideService(PartySearchProjector, projector));
      }
    });
  return {
    deliver,
    projector,
    replaceDisplayName: (displayName: string | null) =>
      Effect.sync(() => {
        canonical = {
          ...canonical,
          parties: canonical.parties.map((party) => ({ ...party, displayName })),
          projectionVersion: '2',
        };
      }),
    query: (query = identifier.value) =>
      Effect.gen(function* queryIdentifiers() {
        const search = yield* createCoreSearchQueryRuntime;
        return yield* search.search(
          {
            effectiveAt: '2026-09-03T00:00:00.000Z',
            includeArchived: false,
            moduleId: 'party.registry',
            query,
            resourceType: 'party.registry.party',
            tenantId,
          },
          { ...principal, correlationId: 'identifier-sync-search' },
        );
      }).pipe(Effect.provideService(CoreSearchProjectionStore, store)),
    replaceIdentifiers,
    seed: projector.project(baseContext, { partyId: partyRef.resourceId }),
  };
};

const assertIdentifierOutbox = (
  harness: Effect.Success<ReturnType<typeof makeActionTestHarness>>,
  eventType: string,
) => {
  const [commit] = harness.snapshot().committed;
  expect(commit).toBeTruthy();
  if (commit === undefined) {
    throw new Error('Expected value to be present');
  }
  expect(commit.evidence.outboxMessages.length).toBe(1);
  const [outbox] = commit.evidence.outboxMessages;
  expect(outbox).toBeTruthy();
  if (outbox === undefined) {
    throw new Error('Expected value to be present');
  }
  expect(commit.evidence.domainEvents[outbox.domainEventIndex]?.eventType).toBe(eventType);
  expect(outbox.message.payloadJson).toEqual({
    officialIdentifierRef,
    partyRef,
  });
  return outbox;
};

const assertAttachedIdentifierDelivery = (
  harness: Effect.Success<ReturnType<typeof makeActionTestHarness>>,
  search: ReturnType<typeof makeSearchFixture>,
) =>
  Effect.gen(function* verifyCommittedIdentifierDelivery() {
    const outbox = assertIdentifierOutbox(harness, 'party.registry.official-identifier-added.v1');
    expect(yield* search.query()).toEqual([]);
    yield* search.deliver(outbox.message);
    const hits = yield* search.query();
    expect(hits.map((hit) => hit.ref)).toEqual([partyRef]);
    yield* search.deliver(outbox.message);
    expect(yield* search.query()).toEqual(hits);
  });

it.effect('CreateParty MATCHED_EXISTING publishes an attached identifier and indexes it after delivery only', () =>
  Effect.gen(function* matchedExistingCreateScenario() {
    const search = makeSearchFixture([]);
    yield* search.seed;
    const harness = yield* makeActionTestHarness({
      access: 'allowed',
      databaseIdentities: PARTY_REGISTRY_DATABASE_IDENTITY_ENROLLMENT,
      ownerRegistration: partyRegistryBackendRegistration,
      services: [
        bindActionTestServices(createPartyAction, {
          createOrMatch: () =>
            search.replaceIdentifiers([identifier]).pipe(
              Effect.as({
                addedOfficialIdentifierRefs: [officialIdentifierRef],
                decisionRef,
                outcome: 'MATCHED_EXISTING' as const,
                partyRef,
              }),
            ),
        }),
      ],
    });
    const result = yield* harness.runtime.runAction({
      payload: {
        candidate: {
          businessName: 'Acme',
          evidenceRefs: ['evidence:confirmed-tax-registration'],
          officialIdentifiers: [
            {
              identifierType: 'CZ_DIC',
              value: identifier.value,
            },
          ],
          partyType: 'ORGANIZATION',
          provenance: { method: 'DOCUMENT_REVIEW', source: 'USER_ASSERTION' },
          validFrom: identifier.validFrom,
        },
      },
      principal,
      registration: createPartyAction,
      transport: {
        correlationId: 'identifier-sync',
        idempotencyKey: 'match-identifier-1',
      },
    });
    expect(result).toEqual({
      decisionRef,
      outcome: 'MATCHED_EXISTING',
      partyRef,
    });
    yield* assertAttachedIdentifierDelivery(harness, search);
  }).pipe(withStubbedPersistenceStaffWriters),
);

it.effect('reviewed MATCH_EXISTING publishes an attached identifier and indexes it after delivery only', () =>
  Effect.gen(function* reviewedMatchScenario() {
    const search = makeSearchFixture([]);
    yield* search.seed;
    const harness = yield* makeActionTestHarness({
      access: 'allowed',
      databaseIdentities: PARTY_REGISTRY_DATABASE_IDENTITY_ENROLLMENT,
      ownerRegistration: partyRegistryBackendRegistration,
      services: [
        bindActionTestServices(resolveDuplicateCandidateMatchAction, {
          resolve: () =>
            search.replaceIdentifiers([identifier]).pipe(
              Effect.as({
                addedOfficialIdentifierRefs: [officialIdentifierRef],
                caseRef,
                decisionRef,
                lifecycleState: 'RESOLVED' as const,
                outcome: 'MATCH_EXISTING' as const,
                partyRef,
              }),
            ),
        }),
      ],
    });
    const result = yield* harness.runtime.runAction({
      payload: {
        caseRef,
        expectedRevision: 1,
        reason: 'Confirmed existing Party from source evidence',
        selectedPartyRef: partyRef,
      },
      principal,
      registration: resolveDuplicateCandidateMatchAction,
      transport: {
        correlationId: 'identifier-sync',
        idempotencyKey: 'review-match-identifier-1',
      },
    });
    expect(result).toEqual({
      caseRef,
      decisionRef,
      lifecycleState: 'RESOLVED',
      outcome: 'MATCH_EXISTING',
      partyRef,
    });
    yield* assertAttachedIdentifierDelivery(harness, search);
  }).pipe(withStubbedPersistenceStaffWriters),
);

it.effect('END_VALIDITY refreshes search only after its committed identifier message and remains replay-safe', () =>
  Effect.gen(function* endIdentifierSearchScenario() {
    const search = makeSearchFixture([identifier]);
    yield* search.seed;
    const validTo = '2026-08-01T00:00:00.000Z';
    const before = {
      state: 'ACTIVE',
      validTo: null,
    } as const;
    const after = { ...before, state: 'ENDED', validTo } as const;
    const harness = yield* makeActionTestHarness({
      access: 'allowed',
      databaseIdentities: PARTY_REGISTRY_DATABASE_IDENTITY_ENROLLMENT,
      ownerRegistration: partyRegistryBackendRegistration,
      services: [
        bindActionTestServices(updatePartyOfficialIdentifierAction, {
          update: () =>
            search.replaceIdentifiers([{ ...identifier, state: 'ENDED', validTo }]).pipe(
              Effect.as({
                after,
                before,
                result: {
                  officialIdentifierRef,
                  partyRef,
                  state: 'ENDED',
                  validTo: Option.some(DateTime.makeUnsafe(validTo)),
                },
              }),
            ),
        }),
      ],
    });
    yield* harness.runtime.runAction({
      payload: {
        change: { type: 'END_VALIDITY', validTo },
        evidenceRefs: ['evidence:retired'],
        officialIdentifierRef,
        reason: 'Identifier validly retired',
      },
      principal,
      registration: updatePartyOfficialIdentifierAction,
      transport: {
        correlationId: 'identifier-sync',
        idempotencyKey: 'end-identifier-1',
      },
    });
    const outbox = assertIdentifierOutbox(harness, 'party.registry.official-identifier-updated.v1');
    expect((yield* search.query()).length).toBe(1);
    yield* search.deliver(outbox.message);
    expect(yield* search.query()).toEqual([]);
    yield* search.deliver(outbox.message);
    expect(yield* search.query()).toEqual([]);
  }).pipe(withStubbedPersistenceStaffWriters),
);

it.effect('a structured-name Update publishes only its reference and refreshes current search presentation', () =>
  Effect.gen(function* refreshNamePresentation() {
    const search = makeSearchFixture([]);
    yield* search.seed;
    const updated = yield* Schema.decodeEffect(PartySchema)({
      archivedAt: null,
      businessName: 'Renamed Engines',
      createdAt: '2026-01-01T00:00:00.000Z',
      displayName: 'Renamed Engines',
      firstName: null,
      lastName: null,
      partyRef,
      partyType: 'ORGANIZATION',
      revision: 2,
      updatedAt: '2026-09-03T00:00:00.000Z',
    });
    const harness = yield* makeActionTestHarness({
      databaseIdentities: PARTY_REGISTRY_DATABASE_IDENTITY_ENROLLMENT,
      ownerRegistration: partyRegistryBackendRegistration,
      actionPermission: 'allowed',
      services: [
        bindActionTestServices(updatePartyAction, {
          update: (payload) =>
            search
              .replaceDisplayName(
                derivePartyDisplayName({ partyType: 'ORGANIZATION', businessName: payload.businessName ?? null }),
              )
              .pipe(Effect.as({ _tag: 'found' as const, value: updated })),
        }),
      ],
      tenantPermission: 'allowed',
    });
    yield* harness.runtime.runAction({
      payload: {
        businessName: 'Renamed Engines',
        expectedRevision: 1,
        partyRef,
        provenanceMethod: 'MANUAL',
        provenanceSource: 'search-name-fixture',
        validFrom: '2026-09-03T00:00:00.000Z',
      },
      principal,
      registration: updatePartyAction,
      transport: { correlationId: 'name-sync', idempotencyKey: 'name-change-1' },
    });
    const [commit] = harness.snapshot().committed;
    expect(commit?.evidence.outboxMessages.length).toBe(1);
    const message = commit?.evidence.outboxMessages[0]?.message;
    expect(message?.payloadJson).toEqual({ partyRef });
    expect(message?.topic).toBe('party.registry.party-updated.v1');
    expect((yield* search.query('Acme')).length).toBe(1);
    expect(yield* search.query('Renamed Engines')).toEqual([]);

    const { descriptor } = projectPartyUpdatedToSearchWorker;
    const payload = yield* Schema.decodeUnknownEffect(descriptor.payloadSchema)(message?.payloadJson);
    const context = attestOutboxWorkerHandlerContext({
      ...baseContextInput,
      topic: descriptor.topic,
      workerKey: descriptor.workerKey,
    });
    yield* search.projector.project(context, { partyId: payload.partyRef.resourceId });
    const hits = yield* search.query('Renamed Engines');
    expect(hits.map((hit) => ({ ref: hit.ref, title: hit.title }))).toEqual([
      { ref: partyRef, title: 'Renamed Engines' },
    ]);
    expect(yield* search.query('Acme')).toEqual([]);
    yield* search.projector.project(context, { partyId: payload.partyRef.resourceId });
    expect(yield* search.query('Renamed Engines')).toEqual(hits);
  }).pipe(withStubbedPersistenceStaffWriters),
);
