import {
  PartyContactPointDetailForbiddenProblemSchema,
  PartyContactPointDetailInvalidProblemSchema,
  PartyContactPointDetailNotFoundProblemSchema,
  PartyContactPointDetailPolicyConflictProblemSchema,
  PartyContactPointDetailPolicyProblemSchema,
  PartyContactPointDetailResponseSchema,
  PartyContactPointDetailUnavailableProblemSchema,
} from '@app/party-registry/api/client';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { CounterpartyAccessContractViolation } from '../../shared/domain/counterparty-access-contract-violation.ts';
import { CounterpartyAccessUnavailable } from '../../shared/domain/counterparty-access-unavailable.ts';
import { requireReadableInvitationContact } from '../../src/integrations/invitation-contact-access.ts';

const tenantId = '20000000-0000-4000-8000-000000000001';
const contactPointId = '7c000000-0000-4000-8000-0000000000c1';
const named = { contactPointId, revision: 2 };
const ADDRESS = 'fictional.invitee@example.test';
const at = '2026-11-01T00:00:00.000Z';

const partyRef = {
  moduleId: 'party.registry',
  resourceId: '7c000000-0000-4000-8000-0000000000a1',
  resourceType: 'party.registry.party',
  tenantId,
};
const view = {
  contactPointRef: {
    moduleId: 'party.registry',
    resourceId: contactPointId,
    resourceType: 'party.registry.party-contact-point',
    tenantId,
  },
  current: true,
  end: null,
  partyRef,
  privacyClassification: 'PERSONAL',
  provenance: { authoritative: false, method: 'MANUAL_CONFIRMATION', source: 'USER_ASSERTION' },
  recordedAt: at,
  revision: 2,
  state: 'ACTIVE',
  storedPartyRef: partyRef,
  validFrom: at,
  validTo: null,
  value: { displayValue: ADDRESS, lookupValue: ADDRESS, preferred: false, type: 'EMAIL' },
};
const decodeAnswer = Schema.decodeUnknownEffect(PartyContactPointDetailResponseSchema);

const problemOf = (tag: string, status: number) => ({
  _tag: tag,
  detail: 'FICTIONAL',
  status,
  title: 'FICTIONAL',
  type: 'https://ontos.dev/problems/fictional',
});

const refusalOf = <Failure>(read: Parameters<typeof requireReadableInvitationContact<Failure, never>>[2]) =>
  requireReadableInvitationContact(tenantId, named, read).pipe(Effect.flip);

const refusal = new CounterpartyAccessContractViolation({
  code: 'invitation_invalid',
  reason: 'The delivery reference is not a Current e-mail Contact Point revision you may read',
});

it.effect('accepts the Current e-mail revision the inviter may read, asking only about that contact', () =>
  Effect.gen(function* readableContact() {
    const asked: unknown[] = [];
    const answer = yield* decodeAnswer(view);
    yield* requireReadableInvitationContact(tenantId, named, (request) => {
      asked.push(request);
      return Effect.succeed(answer);
    });
    expect(asked).toStrictEqual([{ contactPointRef: view.contactPointRef }]);
  }),
);

it.effect('answers every refusal the same way, so none says whether the contact exists', () =>
  Effect.gen(function* oneRefusal() {
    for (const [schema, tag, status] of [
      [PartyContactPointDetailForbiddenProblemSchema, 'PartyContactPointDetailForbiddenProblem', 403],
      [PartyContactPointDetailNotFoundProblemSchema, 'PartyContactPointDetailNotFoundProblem', 404],
      [PartyContactPointDetailInvalidProblemSchema, 'PartyContactPointDetailInvalidProblem', 400],
      [PartyContactPointDetailPolicyProblemSchema, 'PartyContactPointDetailPolicyProblem', 422],
      [PartyContactPointDetailPolicyConflictProblemSchema, 'PartyContactPointDetailPolicyConflictProblem', 409],
    ] as const) {
      const problem = yield* Schema.decodeUnknownEffect(schema)(problemOf(tag, status));
      expect(yield* refusalOf(() => Effect.fail(problem))).toStrictEqual(refusal);
    }
    const { value: _unread, ...withoutValue } = view;
    for (const unusable of [
      { ...view, current: false },
      { ...view, state: 'ENDED' },
      { ...view, revision: 3 },
      { ...view, contactPointRef: { ...view.contactPointRef, resourceId: '7c000000-0000-4000-8000-0000000000c2' } },
      // the inviter reads the record but not contact values
      withoutValue,
      {
        ...view,
        value: {
          countryCode: 'CZ',
          displayValue: '+420600000000',
          extension: null,
          lookupValue: '+420600000000',
          preferred: false,
          type: 'PHONE',
        },
      },
    ]) {
      const answer = yield* decodeAnswer(unusable);
      expect(yield* refusalOf(() => Effect.succeed(answer))).toStrictEqual(refusal);
    }
  }),
);

it.effect('says unavailable, not refused, when Party Registry gave no answer about the caller or the contact', () =>
  Effect.gen(function* noAnswer() {
    const outage = yield* Schema.decodeUnknownEffect(PartyContactPointDetailUnavailableProblemSchema)({
      ...problemOf('PartyContactPointDetailUnavailableProblem', 503),
      retryable: true,
    });
    for (const failure of [outage, { reason: `FICTIONAL transport failure about ${ADDRESS}` }]) {
      const outcome = yield* requireReadableInvitationContact(tenantId, named, () => Effect.fail(failure)).pipe(
        Effect.flip,
      );
      expect(Schema.is(CounterpartyAccessUnavailable)(outcome)).toBe(true);
      // the failure that carried the address is not kept
      expect(JSON.stringify(outcome)).not.toContain(ADDRESS);
    }
  }),
);
