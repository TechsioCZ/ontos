import {
  ActionAlreadyCommitted,
  ActionCommitIndeterminate,
  ActionCommitLookup,
  ActionInvocationNotFound,
  ActionInvocationStateError,
} from '@app/core-runtime';
import type { ActionCommitLookupService } from '@app/core-runtime';
import { makeReadTestHarness } from '@app/core-runtime/testing/reads';
import type { TestAccessOutcome } from '@app/core-runtime/testing/access-gate';
import { CustomerChangeCommitViewApi } from '@app/commerce-customer-context-contracts/customer-change-commits';
import { NodeCrypto } from '@effect/platform-node';
import { Layer, DateTime, Effect, Predicate, Schema } from 'effect';
import { OpenApi } from 'effect/http-api';
import { describe, expect, it } from 'effect-rstest';

import { CustomerChangeCommitApi, customerChangeCommitOperation } from '../../shared/apis/customer-change-commit.ts';
import { customerChangeCommitRead } from '../../src/api/customer-change-commit.read.ts';
import { commerceCustomerContextRegistration } from '../../vertical.registration.ts';

/*
 * What happened to a change the customer sent and got no answer for (#1423): a governed Read that asks Core about the
 * caller's own invocation of one pinned Action and never runs it.
 */

const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const profileId = '33333333-3333-4333-8333-333333333333';
const principalId = '66666666-6666-4666-8666-666666666666';
const invocationId = '77777777-7777-4777-8777-777777777777';
const idempotencyKey = 'storefront intent #1';
const principal = {
  authBindingId: '55555555-5555-4555-8555-555555555555',
  authContextRef: 'better-auth-session:change-lookup',
  authMethod: 'session' as const,
  legalEntityId,
  principalId,
  tenantId,
};
const scope = { ...principal, correlationId: 'change-lookup' };
const ref = (resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.customer-context' as const,
  resourceId,
  resourceType: `commerce.customer-context.${resourceType}`,
  tenantId,
});
const payload = {
  expectedDefaultsRevision: 1,
  profile: { kind: 'RETAIL' as const, profileRef: ref('retail-customer-profile', profileId) },
  reason: 'storefront-customer-request',
};

type Answer = ActionCommitLookupService['resolveByKey'];
const openInvocationId = Schema.String.pipe(Schema.brand('ActionInvocationId')).make(invocationId);
const open: Answer = () => Effect.succeed({ _tag: 'ActionCommitOpen', invocationId: openInvocationId });
const reason = 'scripted';
const answers = {
  COMMITTED: () => Effect.fail(new ActionAlreadyCommitted({ code: 'action_already_committed', invocationId, reason })),
  OPEN: open,
  REJECTED: () => Effect.fail(new ActionInvocationStateError({ code: 'action_invocation_state_invalid', reason })),
} satisfies Record<string, Answer>;

/** Runs the owner's Read in Core's own Read lifecycle, with a scripted commit lookup. */
const ask = Effect.fn(function* ask(input: {
  readonly access?: TestAccessOutcome;
  readonly action?: 'clear-default-billing-address' | 'clear-default-delivery-destination';
  readonly answer?: Answer;
}) {
  const asked: Parameters<Answer>[0][] = [];
  const harness = yield* makeReadTestHarness({
    access: input.access ?? 'allowed',
    compositionRevision: 'a'.repeat(64),
    executeOwnerQuery: () => Effect.die('The lookup reads no owner state'),
    onOwnerAuthorization: () => 'allowed',
    operationTime: DateTime.toDateUtc(DateTime.makeUnsafe('2026-12-01T10:00:00.000Z')),
    ownerRegistration: commerceCustomerContextRegistration,
    scope,
  });
  const run = harness.runtime
    .runRead({
      input: { change: { action: input.action ?? 'clear-default-billing-address', payload }, idempotencyKey },
      principal,
      registration: customerChangeCommitRead,
      transport: { correlationId: scope.correlationId },
    })
    .pipe(Effect.provideContext(yield* Layer.build(harness.layer)));
  const { answer } = input;
  const exit = yield* (
    answer === undefined
      ? run
      : run.pipe(
          Effect.provideService(ActionCommitLookup, {
            committedInvocationOfKey: () => Effect.die('The change lookup never asks for a key alone'),
            resolveByKey: (request) => {
              asked.push(request);
              return answer(request);
            },
          }),
        )
  ).pipe(Effect.match({ onFailure: (failure) => ({ failure }), onSuccess: (result) => ({ result }) }));
  return { asked, exit, snapshot: harness.snapshot() };
});

describe('customer change commit Read', () => {
  it('publishes in the contract package exactly the Read Customer Context serves', () => {
    expect(OpenApi.fromApi(CustomerChangeCommitViewApi).paths).toEqual(OpenApi.fromApi(CustomerChangeCommitApi).paths);
  });

  it('is open to no calling module', () => {
    expect(customerChangeCommitRead.descriptor.entrypoint.authorization).toEqual({ kind: 'protected' });
    expect(customerChangeCommitRead.descriptor.accessActor).toBeUndefined();
  });

  it.layer(NodeCrypto.layer)((suite) => {
    suite.effect('states each recorded outcome of the caller’s own invocation, after the module check', () =>
      Effect.gen(function* statesOutcomes() {
        for (const [state, answer] of Object.entries(answers)) {
          const { asked, exit, snapshot } = yield* ask({ answer });

          expect(exit).toMatchObject({
            result: { ...(state !== 'REJECTED' && { invocationId }), state },
          });
          expect(asked).toHaveLength(1);
          expect(asked[0]).toMatchObject({
            idempotencyKey,
            payload,
            principal: { legalEntityId, principalId, tenantId },
          });
          expect(snapshot.stages).toEqual(
            expect.arrayContaining(['module_state_checked', 'permission_checked', 'evidence_persisted']),
          );
          expect(snapshot.evidenceWrites).toBe(1);
        }
      }),
    );

    suite.effect('asks only about the one Action the change is recorded under', () =>
      Effect.gen(function* pinsTheAction() {
        for (const action of ['clear-default-billing-address', 'clear-default-delivery-destination'] as const) {
          const { asked } = yield* ask({ action, answer: open });

          expect(asked[0]?.action).toMatchObject({
            actionKey: `commerce.customer-context.${action}`,
            owningModuleKey: 'commerce.customer-context',
          });
        }
      }),
    );

    suite.effect('never answers an unknown or unreadable commit as open or as another customer’s', () =>
      Effect.gen(function* refuses() {
        const refusals: readonly (readonly [string, Answer | undefined])[] = [
          [
            'ReadHandlerNotFound',
            () => Effect.fail(new ActionInvocationNotFound({ code: 'action_invocation_not_found', reason })),
          ],
          [
            'ReadHandlerUnavailable',
            () =>
              Effect.fail(new ActionCommitIndeterminate({ code: 'action_commit_indeterminate', invocationId, reason })),
          ],
          ['ReadHandlerUnavailable', undefined],
        ];
        for (const [tag, answer] of refusals) {
          const { exit } = yield* ask(answer === undefined ? {} : { answer });

          expect(Predicate.isTagged('failure' in exit ? exit.failure : undefined, tag)).toBe(true);
        }
      }),
    );

    suite.effect('asks nothing for a caller without the capability, and records the refusal', () =>
      Effect.gen(function* denied() {
        const { asked, exit, snapshot } = yield* ask({ access: 'denied', answer: open });

        expect(Predicate.isTagged('failure' in exit ? exit.failure : undefined, 'ReadPermissionDenied')).toBe(true);
        expect(asked).toEqual([]);
        expect(snapshot.evidenceWrites).toBe(1);
      }),
    );
  });
});

it('publishes customer-change-commit as a typed Core SDK operation on the route it serves', () => {
  expect(customerChangeCommitOperation).toMatchObject({
    kind: 'read',
    provider: {
      entrypointKey: 'commerce.customer-context.api.customer-change-commit',
      moduleId: 'commerce.customer-context',
      schemaVersion: '1',
    },
    route: { path: '/reads/customer-change-commit' },
  });
});
