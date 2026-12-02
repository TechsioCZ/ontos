import {
  PartyContactPointDetailForbiddenProblemSchema,
  PartyContactPointDetailInvalidProblemSchema,
  PartyContactPointDetailNotFoundProblemSchema,
  PartyContactPointDetailPolicyConflictProblemSchema,
  PartyContactPointDetailPolicyProblemSchema,
  PartyContactPointDetailResponseSchema,
  PartyContactPointDetailUnavailableProblemSchema,
} from '@app/party-registry/api/client';
import {
  ContactPointCounterpartyLinkForbiddenProblemSchema,
  ContactPointCounterpartyLinkInvalidProblemSchema,
  ContactPointCounterpartyLinkNotFoundProblemSchema,
  ContactPointCounterpartyLinkPolicyConflictProblemSchema,
  ContactPointCounterpartyLinkPolicyProblemSchema,
  ContactPointCounterpartyLinkResponseSchema,
  ContactPointCounterpartyLinkUnavailableProblemSchema,
} from '@app/party-registry/apis/contact-point-counterparty-link';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { CounterpartyAccessContractViolation } from '../../shared/domain/counterparty-access-contract-violation.ts';
import { CounterpartyAccessUnavailable } from '../../shared/domain/counterparty-access-unavailable.ts';
import {
  inviterManagesCounterpartyOver,
  requireInvitationContactUsing,
  requireReadableInvitationContact,
  requireTiedInvitationContact,
} from '../../src/integrations/invitation-contact-access.ts';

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
  reason: 'The delivery reference is not a Current e-mail Contact Point revision you may use',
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

const counterpartyRef = {
  moduleId: 'party.registry',
  resourceId: '7c000000-0000-4000-8000-0000000000b1',
  resourceType: 'party.registry.counterparty',
  tenantId,
} as const;
const question = { contactPoint: named, counterpartyRef };
const decodeLink = Schema.decodeUnknownEffect(ContactPointCounterpartyLinkResponseSchema);
const tied = { current: true, outcome: 'TIED', revision: 2, state: 'ACTIVE', type: 'EMAIL' };
const linkRefusalOf = <Failure>(read: Parameters<typeof requireTiedInvitationContact<Failure, never>>[2]) =>
  requireTiedInvitationContact(tenantId, question, read).pipe(Effect.flip);

it.effect('accepts the contact Party Registry ties to the Counterparty, asking about that pair only', () =>
  Effect.gen(function* tiedContact() {
    const asked: unknown[] = [];
    const answer = yield* decodeLink(tied);
    yield* requireTiedInvitationContact(tenantId, question, (request) => {
      asked.push(request);
      return Effect.succeed(answer);
    });
    expect(asked).toStrictEqual([{ contactPointRef: view.contactPointRef, counterpartyRef }]);
  }),
);

it.effect('refuses every other answer about a company contact exactly like an untied one', () =>
  Effect.gen(function* untiedContact() {
    for (const [schema, tag, status] of [
      [ContactPointCounterpartyLinkForbiddenProblemSchema, 'ContactPointCounterpartyLinkForbiddenProblem', 403],
      [ContactPointCounterpartyLinkInvalidProblemSchema, 'ContactPointCounterpartyLinkInvalidProblem', 400],
      [ContactPointCounterpartyLinkNotFoundProblemSchema, 'ContactPointCounterpartyLinkNotFoundProblem', 404],
      [
        ContactPointCounterpartyLinkPolicyConflictProblemSchema,
        'ContactPointCounterpartyLinkPolicyConflictProblem',
        409,
      ],
      [ContactPointCounterpartyLinkPolicyProblemSchema, 'ContactPointCounterpartyLinkPolicyProblem', 422],
    ] as const) {
      const problem = yield* Schema.decodeUnknownEffect(schema)(problemOf(tag, status));
      expect(yield* linkRefusalOf(() => Effect.fail(problem))).toStrictEqual(refusal);
    }
    for (const unusable of [
      { outcome: 'NOT_TIED' },
      // tied, but not the revision the invitation names, or not an e-mail
      { ...tied, revision: 3 },
      { ...tied, type: 'PHONE' },
    ]) {
      const answer = yield* decodeLink(unusable);
      expect(yield* linkRefusalOf(() => Effect.succeed(answer))).toStrictEqual(refusal);
    }
  }),
);

it.effect(
  'says unavailable, not refused, when Party Registry could not say whether the contact is the Counterparty’s',
  () =>
    Effect.gen(function* noLinkAnswer() {
      const outage = yield* Schema.decodeUnknownEffect(ContactPointCounterpartyLinkUnavailableProblemSchema)({
        ...problemOf('ContactPointCounterpartyLinkUnavailableProblem', 503),
        retryable: true,
      });
      for (const failure of [outage, { reason: `FICTIONAL transport failure about ${ADDRESS}` }]) {
        const outcome = yield* linkRefusalOf(() => Effect.fail(failure));
        expect(Schema.is(CounterpartyAccessUnavailable)(outcome)).toBe(true);
        expect(JSON.stringify(outcome)).not.toContain(ADDRESS);
      }
    }),
);

it.effect('tells a customer administrator from anyone else by the Counterparty access grant alone', () =>
  Effect.gen(function* administrator() {
    const asked: unknown[] = [];
    const manages = (decision: 'ALLOWED' | 'DENIED' | 'UNAVAILABLE') =>
      inviterManagesCounterpartyOver((input) => {
        asked.push(input);
        return Effect.succeed(decision);
      })({
        ...question,
        inviter: { principalId: '30000000-0000-4000-8000-000000000001', tenantId },
        scope: { kind: 'counterparty' },
      });
    expect(yield* manages('ALLOWED')).toBe(true);
    expect(yield* manages('DENIED')).toBe(false);
    expect(Schema.is(CounterpartyAccessUnavailable)(yield* Effect.flip(manages('UNAVAILABLE')))).toBe(true);
    expect(asked).toStrictEqual(
      Array.from({ length: 3 }, () => ({
        counterpartyRef,
        permission: 'counterparty.access.manage',
        principal: { principalId: '30000000-0000-4000-8000-000000000001', tenantId },
        scope: { kind: 'counterparty' },
      })),
    );
  }),
);

it.effect(
  'asks only the one Read that applies: the company rule to an administrator, the read rule to anyone else',
  () =>
    Effect.gen(function* oneRule() {
      const asked: string[] = [];
      const inviter = { principalId: '30000000-0000-4000-8000-000000000001', tenantId };
      const detail = yield* decodeAnswer(view);
      const link = yield* decodeLink(tied);
      const ask = (administers: boolean) => {
        asked.length = 0;
        return requireInvitationContactUsing({
          manages: () => Effect.succeed(administers),
          readContact: () => {
            asked.push('contact');
            return Effect.succeed(detail);
          },
          readLink: () => {
            asked.push('link');
            return Effect.succeed(link);
          },
          tenantId,
        })({ ...question, inviter, scope: { kind: 'counterparty' } }).pipe(Effect.map(() => [...asked]));
      };
      expect(yield* ask(true)).toStrictEqual(['link']);
      expect(yield* ask(false)).toStrictEqual(['contact']);
    }),
);
