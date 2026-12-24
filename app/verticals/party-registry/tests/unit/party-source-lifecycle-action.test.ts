import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { bindActionTestServices, makeActionTestHarness } from '@app/core-runtime/testing/actions';
import { Effect, Exit, Schema } from 'effect';
import { assert, expect, it } from 'effect-rstest';

import { AddContactPointPayloadSchema } from '../../shared/actions/add-contact-point.ts';
import { UpdateContactPointPayloadSchema } from '../../shared/actions/update-contact-point.ts';
import {
  CounterpartyCustomerOnboardPayloadSchema,
  CounterpartyCustomerOnboardResultSchema,
} from '../../shared/actions/counterparty-customer-onboard.ts';
import { PartyContactPointSchema } from '../../shared/domain/contact-point.ts';
import { addContactPointAction } from '../../src/actions/add-contact-point.action.ts';
import { updateContactPointAction } from '../../src/actions/update-contact-point.action.ts';
import { replacePartyOfficialIdentifierAction } from '../../src/actions/replace-party-official-identifier.action.ts';
import {
  ReplacePartyOfficialIdentifierPayloadSchema,
  ReplacePartyOfficialIdentifierResultSchema,
} from '../../shared/actions/replace-party-official-identifier.ts';
import { counterpartyCustomerOnboardAction } from '../../src/actions/counterparty-customer-onboard.action.ts';
import { SourceOnboardReplaySchema } from '../../src/services/party-source-lifecycle.service.ts';
import { OrganizationBusinessOnboardedSchema } from '../../src/services/organization-business-onboard.service.ts';
import { OrganizationBusinessCounterpartyContextReason } from '../../shared/apis/organization-record-facts.ts';
import { partyRegistryBackendRegistration } from '../../vertical.runtime-declaration.ts';
import { withStubbedPersistenceStaffWriters } from '../support/party-staff-writers.ts';

const tenantId = 'ac110000-0000-4000-8000-000000000001';
const legalEntityId = 'ac120000-0000-4000-8000-000000000001';
const partyRef = {
  moduleId: 'party.registry',
  resourceType: 'party.registry.party',
  tenantId,
  resourceId: 'ac130000-0000-4000-8000-000000000001',
} as const;
const sourceReference = {
  source: { issuer: 'internal-lifecycle', namespace: 'customers', recordType: 'customer', routeRef: 'internal-route' },
  recordId: 'customer-1',
  occurrenceId: 'revision-1',
};
const provenance = { authoritative: false, source: 'PARTY_DECLARATION', method: 'DECLARED_BY_PARTY' } as const;
const instant = '2020-01-01T00:00:00.000Z';
const principal = Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
  authMethod: 'session',
  authBindingId: 'ac140000-0000-4000-8000-000000000001',
  principalId: 'ac150000-0000-4000-8000-000000000001',
  tenantId,
  legalEntityId,
  authContextRef: 'better-auth-session:source-lifecycle-action',
});

const pointFixture = Schema.decodeUnknownSync(PartyContactPointSchema)({
  contactPointRef: {
    moduleId: 'party.registry',
    resourceType: 'party.registry.party-contact-point',
    tenantId,
    resourceId: 'ac160000-0000-4000-8000-000000000001',
  },
  partyRef,
  storedPartyRef: partyRef,
  current: true,
  end: null,
  privacyClassification: 'PERSONAL',
  provenance,
  recordedAt: instant,
  revision: 1,
  state: 'ACTIVE',
  validFrom: instant,
  validTo: null,
  value: {
    type: 'EMAIL',
    displayValue: 'fixture@example.invalid',
    lookupValue: 'fixture@example.invalid',
    preferred: false,
  },
});

for (const { label, outcome } of [
  { label: 'replay of a recorded change', outcome: { sourceChanged: true, sourceReplayed: true } },
  { label: 'replay of a no-change', outcome: { sourceChanged: false, sourceReplayed: true } },
  { label: 'first no-change', outcome: { sourceChanged: false } },
] as const) {
  it.effect(`source Contact ${label} answers its recorded effect and commits no further event`, () =>
    Effect.gen(function* replayContactAction() {
      const point = pointFixture;
      const harness = yield* makeActionTestHarness({
        access: 'allowed',
        ownerRegistration: partyRegistryBackendRegistration,
        services: [
          bindActionTestServices(addContactPointAction, {
            add: () => Effect.succeed({ ...point, ...outcome }),
          }),
        ],
      });
      const payload = yield* Schema.decodeUnknownEffect(AddContactPointPayloadSchema)({
        sourceReference,
        partyRef,
        contactPoint: { type: 'EMAIL', value: 'fixture@example.invalid', preferred: false },
        privacyClassification: 'PERSONAL',
        provenance,
        validFrom: instant,
      });
      const result = yield* harness.runtime.runAction({
        payload: yield* Schema.encodeEffect(AddContactPointPayloadSchema)(payload),
        principal,
        registration: addContactPointAction,
        transport: { correlationId: 'source-contact-replay', idempotencyKey: 'source-contact-replay' },
      });
      expect(result).toEqual({ ...point, sourceChanged: outcome.sourceChanged });
      const [commit] = harness.snapshot().committed;
      assert.isOk(commit !== undefined);
      expect(commit.evidence.domainEvents).toEqual([]);
      expect(commit.evidence.outboxMessages).toEqual([]);
      expect(commit.evidence.dataAccessEvents).toHaveLength(1);
    }).pipe(withStubbedPersistenceStaffWriters),
  );
}

it.effect('source no-change update answers that nothing changed and commits no update event', () =>
  Effect.gen(function* unchangedContactAction() {
    const point = yield* Schema.decodeUnknownEffect(PartyContactPointSchema)({
      ...(yield* Schema.encodeEffect(PartyContactPointSchema)(pointFixture)),
      value: {
        type: 'ADDRESS',
        address: {
          addressLine1: null,
          addressLine2: null,
          city: 'Praha',
          countryCode: 'CZ',
          postalCode: null,
          region: null,
        },
        purposes: [
          {
            purpose: 'CORRESPONDENCE',
            preferred: false,
            current: true,
            end: null,
            provenance,
            recordedAt: instant,
            revision: 1,
            state: 'ACTIVE',
            validFrom: instant,
            validTo: null,
          },
        ],
      },
    });
    const harness = yield* makeActionTestHarness({
      access: 'allowed',
      ownerRegistration: partyRegistryBackendRegistration,
      services: [
        bindActionTestServices(updateContactPointAction, {
          update: () => Effect.succeed({ ...point, sourceChanged: false }),
        }),
      ],
    });
    const payload = yield* Schema.decodeUnknownEffect(UpdateContactPointPayloadSchema)({
      sourceReference,
      contactPointRef: point.contactPointRef,
      expectedRevision: point.revision,
      provenance,
      change: {
        type: 'END_ADDRESS_PURPOSE',
        effectiveEnd: instant,
        reason: 'Already ended source purpose',
        target: { purpose: 'BILLING' },
      },
    });
    const result = yield* harness.runtime.runAction({
      payload: yield* Schema.encodeEffect(UpdateContactPointPayloadSchema)(payload),
      principal,
      registration: updateContactPointAction,
      transport: { correlationId: 'source-contact-noop', idempotencyKey: 'source-contact-noop' },
    });
    expect(result).toEqual({ ...point, sourceChanged: false });
    const [commit] = harness.snapshot().committed;
    assert.isOk(commit !== undefined);
    expect(commit.evidence.domainEvents).toEqual([]);
    expect(commit.evidence.outboxMessages).toEqual([]);
  }).pipe(withStubbedPersistenceStaffWriters),
);

it.effect(
  'source Counterparty replay retains its original flags and required success audit without duplicate events',
  () =>
    Effect.gen(function* replayOnboardingAction() {
      const original = yield* Schema.decodeUnknownEffect(CounterpartyCustomerOnboardResultSchema)({
        counterpartyCreated: true,
        rolePeriodCreated: true,
        partyRef,
        counterpartyRef: {
          moduleId: 'party.registry',
          resourceType: 'party.registry.counterparty',
          tenantId,
          resourceId: 'ac170000-0000-4000-8000-000000000001',
        },
        rolePeriodRef: {
          moduleId: 'party.registry',
          resourceType: 'party.registry.counterparty-role-period',
          tenantId,
          resourceId: 'ac180000-0000-4000-8000-000000000001',
        },
        legalEntityRef: {
          moduleId: 'core.identity',
          resourceType: 'core.identity.legal-entity',
          tenantId,
          resourceId: legalEntityId,
        },
        roleType: 'CUSTOMER',
        validFrom: instant,
        validTo: null,
      });
      const harness = yield* makeActionTestHarness({
        access: 'allowed',
        ownerRegistration: partyRegistryBackendRegistration,
        services: [
          bindActionTestServices(counterpartyCustomerOnboardAction, {
            aliasCounterparty: () => Effect.void,
            onboard: () => Effect.succeed(SourceOnboardReplaySchema.make({ result: original })),
          }),
        ],
      });
      const payload = yield* Schema.decodeUnknownEffect(CounterpartyCustomerOnboardPayloadSchema)({
        sourceReference,
        partyRef,
        validFrom: instant,
        counterpartyProvenance: {
          method: 'SIGNED_CONTRACT',
          source: 'internal-source',
          evidenceReference: 'fixture:commercial-contract',
          reason: 'Fixture commercial agreement',
        },
        customerEvidence: { method: 'BINDING_ORDER', source: 'internal-source', evidenceReference: 'fixture:order' },
      });
      const result = yield* harness.runtime.runAction({
        payload,
        principal,
        registration: counterpartyCustomerOnboardAction,
        transport: { correlationId: 'source-counterparty-replay', idempotencyKey: 'source-counterparty-replay' },
      });
      expect(result).toEqual(original);
      const [commit] = harness.snapshot().committed;
      assert.isOk(commit !== undefined);
      expect(commit.evidence.domainEvents).toEqual([]);
      expect(commit.evidence.outboxMessages).toEqual([]);
      expect(commit.evidence.dataAccessEvents).toHaveLength(1);
    }).pipe(withStubbedPersistenceStaffWriters),
);

it.effect(
  'bounded organization Onboard handler retains native minimal acknowledgement, audit and reference-only events',
  () =>
    Effect.gen(function* boundedOrganizationOnboardAction() {
      const result = yield* Schema.decodeUnknownEffect(CounterpartyCustomerOnboardResultSchema)({
        counterpartyCreated: true,
        rolePeriodCreated: true,
        partyRef,
        counterpartyRef: {
          moduleId: 'party.registry',
          resourceType: 'party.registry.counterparty',
          tenantId,
          resourceId: 'ac170000-0000-4000-8000-000000000001',
        },
        rolePeriodRef: {
          moduleId: 'party.registry',
          resourceType: 'party.registry.counterparty-role-period',
          tenantId,
          resourceId: 'ac180000-0000-4000-8000-000000000001',
        },
        legalEntityRef: {
          moduleId: 'core.identity',
          resourceType: 'core.identity.legal-entity',
          tenantId,
          resourceId: legalEntityId,
        },
        roleType: 'CUSTOMER',
        validFrom: instant,
        validTo: null,
      });
      const harness = yield* makeActionTestHarness({
        access: 'allowed',
        ownerRegistration: partyRegistryBackendRegistration,
        services: [
          bindActionTestServices(counterpartyCustomerOnboardAction, {
            aliasCounterparty: () => Effect.void,
            onboard: () => Effect.succeed(OrganizationBusinessOnboardedSchema.make({ result, replayed: false })),
          }),
        ],
      });
      const payload = yield* Schema.decodeUnknownEffect(CounterpartyCustomerOnboardPayloadSchema)({
        sourceReference,
        partyRef,
        validFrom: instant,
        counterpartyProvenance: {
          method: 'APPROVED_COMMERCIAL_RELATIONSHIP',
          source: sourceReference.source.routeRef,
          evidenceReference: sourceReference.recordId,
          reason: OrganizationBusinessCounterpartyContextReason,
        },
        customerEvidence: {
          method: 'APPROVED_PURCHASING_RELATIONSHIP',
          source: sourceReference.source.routeRef,
          evidenceReference: sourceReference.recordId,
        },
      });
      const actual = yield* harness.runtime.runAction({
        payload,
        principal,
        registration: counterpartyCustomerOnboardAction,
        transport: { correlationId: 'organization-minimal-onboard', idempotencyKey: 'organization-minimal-onboard' },
      });
      expect(actual).toEqual(result);
      const [commit] = harness.snapshot().committed;
      assert.isOk(commit !== undefined);
      expect(commit.evidence.domainEvents).toHaveLength(2);
      expect(commit.evidence.outboxMessages).toHaveLength(2);
      expect(commit.evidence.dataAccessEvents).toHaveLength(1);
      const [created, roleAdded] = commit.evidence.domainEvents;
      expect(created?.payloadJson).toEqual({
        counterpartyRef: result.counterpartyRef,
        legalEntityRef: result.legalEntityRef,
        partyRef,
      });
      expect(roleAdded?.payloadJson).toEqual({
        counterpartyRef: result.counterpartyRef,
        rolePeriodRef: result.rolePeriodRef,
        roleType: 'CUSTOMER',
        validFrom: instant,
        validTo: null,
      });
    }).pipe(withStubbedPersistenceStaffWriters),
);

const identifierRef = (suffix: string) =>
  ({
    moduleId: 'party.registry',
    resourceType: 'party.registry.party-official-identifier',
    tenantId,
    resourceId: `ac190000-0000-4000-8000-00000000000${suffix}`,
  }) as const;

it.effect('source identifier replacement publishes the ended and added values once and nothing on replay', () =>
  Effect.gen(function* replaceIdentifierAction() {
    const result = yield* Schema.decodeUnknownEffect(ReplacePartyOfficialIdentifierResultSchema)({
      changed: true,
      endedOfficialIdentifierRefs: [identifierRef('1')],
      identifierType: 'CZ_DIC',
      officialIdentifierRef: identifierRef('2'),
      outcome: 'REPLACED',
      partyRef,
    });
    const payload = yield* Schema.decodeUnknownEffect(ReplacePartyOfficialIdentifierPayloadSchema)({
      sourceReference,
      partyRef,
      identifierType: 'CZ_DIC',
      value: 'CZ27074358',
      effectiveAt: instant,
      provenanceMethod: 'CLIENT_SOURCE_ASSERTION',
      provenanceSource: 'internal-route',
    });
    for (const [key, effect, published] of [
      ['source-identifier-write', { added: identifierRef('2'), ended: [identifierRef('1')], result }, 2],
      ['source-identifier-replay', { added: null, ended: [], result }, 0],
    ] as const) {
      const harness = yield* makeActionTestHarness({
        access: 'allowed',
        ownerRegistration: partyRegistryBackendRegistration,
        services: [
          bindActionTestServices(replacePartyOfficialIdentifierAction, { replace: () => Effect.succeed(effect) }),
        ],
      });
      expect(
        yield* harness.runtime.runAction({
          payload: yield* Schema.encodeEffect(ReplacePartyOfficialIdentifierPayloadSchema)(payload),
          principal,
          registration: replacePartyOfficialIdentifierAction,
          transport: { correlationId: key, idempotencyKey: key },
        }),
      ).toEqual(result);
      const [commit] = harness.snapshot().committed;
      assert.isOk(commit !== undefined);
      expect(commit.evidence.domainEvents).toHaveLength(published);
      expect(commit.evidence.outboxMessages).toHaveLength(published);
      expect(commit.evidence.dataAccessEvents).toHaveLength(1);
    }
  }).pipe(withStubbedPersistenceStaffWriters),
);

it.effect('the replacement accepts only the tax identifier Party owns, in its valid form', () =>
  Effect.gen(function* refuseForeignIdentifiers() {
    const base = {
      sourceReference,
      partyRef,
      effectiveAt: instant,
      provenanceMethod: 'CLIENT_SOURCE_ASSERTION',
      provenanceSource: 'internal-route',
    };
    for (const invalid of [
      { ...base, identifierType: 'ICO', value: '27074358' },
      { ...base, identifierType: 'CZ_DIC', value: '27074358' },
      { identifierType: 'CZ_DIC', partyRef, effectiveAt: instant },
    ]) {
      const exit = yield* Schema.decodeUnknownEffect(ReplacePartyOfficialIdentifierPayloadSchema)(invalid).pipe(
        Effect.exit,
      );
      expect(Exit.isFailure(exit)).toBe(true);
    }
    const ending = yield* Schema.decodeUnknownEffect(ReplacePartyOfficialIdentifierPayloadSchema)({
      ...base,
      identifierType: 'CZ_DIC',
    });
    expect(ending.value).toBeUndefined();
  }),
);
