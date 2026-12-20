import { inspect } from 'node:util';

import { expect, it } from 'effect-rstest';

import { expectRouteRecorded } from '../support/commerce-storefront-evidence.ts';

const request = { correlationId: 'followed', routeKey: 'invitation-acceptance.accept' };
const owner = 'commerce-customer-context';
const refusal = { code: 'invitation_not_found', tag: 'AcceptCounterpartyAccessInvitationActionNotFoundProblem' };
interface OwnerEvidence {
  readonly code?: string;
  readonly correlationId?: string;
  readonly failures?: readonly (typeof refusal)[];
  readonly invocationId?: string;
  readonly tag?: string;
}
const check = (evidence: OwnerEvidence, routeKey = request.routeKey) => {
  const edge = {
    ...request,
    outcomeClass: 'rejected',
    outcomeCode: 'INVITATION_NOT_FOUND',
    ownersCalled: [owner],
    routeKey,
    status: 404,
  };
  return expectRouteRecorded(
    [
      ['commerce-storefront-api', inspect(edge)],
      [owner, inspect({ correlationId: request.correlationId, ...evidence }, { depth: 5 })],
    ],
    { ...request, routeKey },
  );
};

it('links an unopened invitation only to the matching structured owner refusal', () => {
  expect(check({ failures: [refusal] })).toEqual([owner]);
  expect(() => check(refusal)).toThrow();
  expect(() => check({ failures: [{ ...refusal, tag: 'Unknown' }] })).toThrow();
  expect(() => check({ failures: [{ ...refusal, code: 'action_invocation_not_found' }] })).toThrow();
  expect(() => check({ failures: [refusal] }, 'me.read')).toThrow();
  expect(() => check({ correlationId: 'other', failures: [refusal] })).toThrow();
  const failures = [{ code: 'action_permission_denied', tag: 'ActionPermissionDenied' }];
  expect(() => check({ failures })).toThrow();
  expect(check({ failures, invocationId: 'invocation' })).toEqual([owner]);
});
