import { CommunicationRequestScopeSchema } from '@app/communications-contracts/communication-request';
import type { CommunicationRequestScope } from '@app/communications-contracts/communication-request';
import type { OperationalScope } from '@app/core-runtime';
import type {
  CounterpartyInvitationHistoryVisibilityRequest,
  CounterpartyInvitationHistoryVisibilityResponse,
} from '@app/counterparty-invitation-contracts/counterparty-invitation-history-visibility';
import { Layer, Context, Effect, Fiber, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';

import { SourceScopeVisibility } from '../../src/domain/access/source-visibility.ts';
import {
  counterpartySourceScopeVisibilityOver,
  counterpartyVisibilityQuestionOf,
} from '../../src/integrations/counterparty-history-visibility.ts';
import type { CounterpartyHistoryVisibilityTransport } from '../../src/integrations/counterparty-history-visibility.ts';
import { operationalScopeOf } from '../support/access-reads.ts';

/**
 * [#1405 AC-09, HR-42] The Communications reading of the Customer Context visibility Read. The transport is a labelled
 * stand-in of the owner's Read; what is asked, of whom and how each answer is read is the production code.
 */

const TENANT = '10000000-0000-4000-8000-000000000001';
const COMPANY = '20000000-0000-4000-8000-000000000001';
const counterpartyRef = {
  moduleId: 'party.registry',
  resourceId: 'counterparty-one',
  resourceType: 'party.registry.counterparty',
} as const;
const invitationStorefront = {
  moduleId: 'commerce.customer-context',
  resourceId: 'storefront-one',
  resourceType: 'commerce.customer-context.counterparty-invitation-storefront',
} as const;
const decodeScope = Schema.decodeUnknownSync(CommunicationRequestScopeSchema, { onExcessProperty: 'error' });
const companyFields = { counterpartyRef, legalEntityId: COMPANY, tenantId: TENANT };
const companyScope = decodeScope(companyFields);
const scopeWith = (fields: Readonly<Record<string, typeof counterpartyRef | Readonly<Record<string, string>>>>) =>
  decodeScope({ ...companyFields, ...fields });

const forbidden = {
  _tag: 'CounterpartyInvitationHistoryVisibilityForbiddenProblem',
  detail: 'refused',
  status: 403,
  title: 'Forbidden',
  type: 'about:blank',
};
const unavailableProblem = {
  ...forbidden,
  _tag: 'CounterpartyInvitationHistoryVisibilityUnavailableProblem',
  status: 503,
};
type OwnerFailure = Error | { readonly status: number };

interface Asked {
  readonly caller: OperationalScope;
  readonly request: CounterpartyInvitationHistoryVisibilityRequest;
}

const ownerAnswering = (answer: Effect.Effect<CounterpartyInvitationHistoryVisibilityResponse, OwnerFailure>) => {
  const asked: Asked[] = [];
  const transport: CounterpartyHistoryVisibilityTransport = (request, caller) =>
    Effect.suspend(() => {
      asked.push({ caller, request });
      return answer;
    });
  return { asked, transport };
};

const checkWith = (transport: CounterpartyHistoryVisibilityTransport, scope: CommunicationRequestScope) =>
  Effect.gen(function* check() {
    const caller = yield* operationalScopeOf({ access: 'allowed', legalEntityId: COMPANY, tenantId: TENANT });
    const visibility = Context.get(
      yield* Layer.build(counterpartySourceScopeVisibilityOver({ checkTimeout: '10 seconds' }, transport)),
      SourceScopeVisibility,
    );
    return yield* visibility.check({ caller, principalId: caller.principalId, scope });
  });

const failureReasonOf = <Value, Requirements>(
  effect: Effect.Effect<Value, { readonly reason: string }, Requirements>,
) =>
  effect.pipe(
    Effect.flip,
    Effect.map(({ reason }) => reason),
  );

describe('The Counterparty scope of a message is answered by Customer Context (#1405 AC-09, HR-42)', () => {
  it('asks about exactly the Counterparty and the invitation Storefront of the scope, never a person', () => {
    expect(counterpartyVisibilityQuestionOf(companyScope)).toStrictEqual(
      Option.some({ counterpartyId: 'counterparty-one' }),
    );
    expect(counterpartyVisibilityQuestionOf(scopeWith({ storefrontRef: invitationStorefront }))).toStrictEqual(
      Option.some({ counterpartyId: 'counterparty-one', storefrontId: 'storefront-one' }),
    );
  });

  it('has no question for a scope this owner does not answer for', () => {
    const foreignStorefront = { ...invitationStorefront, moduleId: 'storefront.registry' };
    for (const scope of [
      scopeWith({ profileRef: { moduleId: 'commerce.customer-context', resourceId: 'p', resourceType: 'profile' } }),
      scopeWith({ counterpartyRef: { ...counterpartyRef, moduleId: 'commerce.customer-context' } }),
      scopeWith({ counterpartyRef: { ...counterpartyRef, resourceType: 'party.registry.party' } }),
      scopeWith({ storefrontRef: foreignStorefront }),
      scopeWith({ storefrontRef: { ...invitationStorefront, resourceType: 'commerce.customer-context.storefront' } }),
      decodeScope({ legalEntityId: COMPANY, storefrontRef: invitationStorefront, tenantId: TENANT }),
    ]) {
      expect(Option.isNone(counterpartyVisibilityQuestionOf(scope))).toBe(true);
    }
  });

  it.effect('asks the owner AS the reading person and reads its answer as it is', () =>
    Effect.gen(function* visible() {
      const owner = ownerAnswering(Effect.succeed({ visibility: 'VISIBLE' }));
      expect(yield* checkWith(owner.transport, companyScope)).toBe('VISIBLE');
      expect(owner.asked).toHaveLength(1);
      expect(owner.asked[0]?.request).toStrictEqual({ counterpartyId: 'counterparty-one' });
      expect(owner.asked[0]?.caller).toMatchObject({ legalEntityId: COMPANY, tenantId: TENANT });
      const hidden = ownerAnswering(Effect.succeed({ visibility: 'NOT_VISIBLE' }));
      expect(yield* checkWith(hidden.transport, companyScope)).toBe('NOT_VISIBLE');
    }),
  );

  it.effect('reads the owner refusing the caller as not visible, and nothing else as an answer', () =>
    Effect.gen(function* refusals() {
      const refused = ownerAnswering(Effect.fail(forbidden));
      expect(yield* checkWith(refused.transport, companyScope)).toBe('NOT_VISIBLE');
      for (const failure of [
        unavailableProblem,
        { ...forbidden, _tag: 'Authentication', status: 401 },
        new Error('x'),
      ]) {
        const owner = ownerAnswering(Effect.fail(failure));
        expect(yield* failureReasonOf(checkWith(owner.transport, companyScope))).toBe('OWNER_UNAVAILABLE');
      }
      const defective = ownerAnswering(Effect.die(new Error('defect with counterparty-one')));
      expect(yield* failureReasonOf(checkWith(defective.transport, companyScope))).toBe('OWNER_UNAVAILABLE');
    }),
  );

  it.effect('treats an owner that does not answer in time as unavailable', () =>
    Effect.gen(function* late() {
      const owner = ownerAnswering(Effect.never);
      const fiber = yield* Effect.forkChild(failureReasonOf(checkWith(owner.transport, companyScope)));
      yield* TestClock.adjust('11 seconds');
      expect(yield* Fiber.join(fiber)).toBe('OWNER_UNAVAILABLE');
    }),
  );

  it.effect('asks nobody about a scope it has no owner Read for: not composed, never shown on a guess', () =>
    Effect.gen(function* notComposed() {
      const owner = ownerAnswering(Effect.succeed({ visibility: 'VISIBLE' }));
      const profileScope = scopeWith({
        profileRef: { moduleId: 'commerce.customer-context', resourceId: 'p', resourceType: 'profile' },
      });
      expect(yield* failureReasonOf(checkWith(owner.transport, profileScope))).toBe('NOT_COMPOSED');
      expect(owner.asked).toHaveLength(0);
    }),
  );
});
