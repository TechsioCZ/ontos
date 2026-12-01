import { ActionAlreadyCommitted, ActionCommitLookup, ActionInvocationNotFound } from '@app/core-runtime';
import type { ActionCommitLookupService } from '@app/core-runtime';
import type { TestAccessOutcome } from '@app/core-runtime/testing/access-gate';
import { makeReadTestHarness } from '@app/core-runtime/testing/reads';
import { OwnChangeCommitViewApi } from '@app/privacy-contracts/own-consent';
import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Effect, Predicate } from 'effect';
import { OpenApi } from 'effect/http-api';
import { describe, expect, it } from 'effect-rstest';

import { OwnChangeCommitApi, ownChangeCommitOperation } from '../../shared/apis/own-change-commit.ts';
import { ownChangeCommitRead } from '../../src/api/own-change-commit.read.ts';
import { privacyRegistration } from '../../vertical.registration.ts';

/*
 * What happened to a Consent withdrawal the customer sent and got no answer for (#1423): a governed Read that asks Core
 * about the caller's own invocation of the withdrawal and never runs it.
 */

const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const principalId = '66666666-6666-4666-8666-666666666666';
const invocationId = '77777777-7777-4777-8777-777777777777';
const idempotencyKey = 'storefront consent intent #1';
const principal = {
  authBindingId: '55555555-5555-4555-8555-555555555555',
  authContextRef: 'better-auth-session:own-change-lookup',
  authMethod: 'session' as const,
  legalEntityId,
  principalId,
  tenantId,
};
const scope = { ...principal, correlationId: 'own-change-lookup' };
const payload = {
  expectedDecisionId: 'decision:granted',
  retailProfileId: '33333333-3333-4333-8333-333333333333',
  scopeRef: 'scope:newsletter',
};

type Answer = ActionCommitLookupService['resolveByKey'];

/** Runs Privacy's Read in Core's own Read lifecycle, with a scripted commit lookup. */
const ask = Effect.fn(function* ask(answer: Answer, access: TestAccessOutcome = 'allowed') {
  const asked: Parameters<Answer>[0][] = [];
  const harness = yield* makeReadTestHarness({
    access,
    compositionRevision: 'a'.repeat(64),
    executeOwnerQuery: () => Effect.die('The lookup reads no owner state'),
    onOwnerAuthorization: () => 'allowed',
    operationTime: DateTime.toDateUtc(DateTime.makeUnsafe('2026-12-01T10:00:00.000Z')),
    ownerRegistration: privacyRegistration,
    scope,
  });
  const exit = yield* harness.runtime
    .runRead({
      input: { change: { action: 'own-consent-withdraw', payload }, idempotencyKey },
      principal,
      registration: ownChangeCommitRead,
      transport: { correlationId: scope.correlationId },
    })
    .pipe(
      Effect.provide(harness.layer),
      Effect.provideService(ActionCommitLookup, {
        resolveByKey: (request) => {
          asked.push(request);
          return answer(request);
        },
      }),
      Effect.match({ onFailure: (failure) => ({ failure }), onSuccess: (result) => ({ result }) }),
    );
  return { asked, exit, snapshot: harness.snapshot() };
});

const committed: Answer = () =>
  Effect.fail(new ActionAlreadyCommitted({ code: 'action_already_committed', invocationId, reason: 'scripted' }));

describe('own change commit Read', () => {
  it('publishes in the contract package exactly the Read Privacy serves', () => {
    expect(OpenApi.fromApi(OwnChangeCommitViewApi).paths).toEqual(OpenApi.fromApi(OwnChangeCommitApi).paths);
  });

  it('is open to no calling module', () => {
    expect(ownChangeCommitRead.descriptor.entrypoint.authorization).toEqual({ kind: 'protected' });
    expect(ownChangeCommitRead.descriptor.accessActor).toBeUndefined();
  });

  it.layer(NodeCrypto.layer)((suite) => {
    suite.effect('states the caller’s own withdrawal after the module check, with Read evidence', () =>
      Effect.gen(function* states() {
        const { asked, exit, snapshot } = yield* ask(committed);

        expect(exit).toEqual({ result: { invocationId, state: 'COMMITTED' } });
        expect(asked).toEqual([
          expect.objectContaining({
            action: expect.objectContaining({ actionKey: 'privacy.core.own-consent-withdraw' }),
            idempotencyKey,
            payload,
            principal: expect.objectContaining({ legalEntityId, principalId, tenantId }),
          }),
        ]);
        expect(snapshot.stages).toEqual(
          expect.arrayContaining(['module_state_checked', 'permission_checked', 'evidence_persisted']),
        );
        expect(snapshot.evidenceWrites).toBe(1);
      }),
    );

    suite.effect('answers a change it does not know as not found, and asks nothing without the capability', () =>
      Effect.gen(function* refuses() {
        const unknown = yield* ask(() =>
          Effect.fail(new ActionInvocationNotFound({ code: 'action_invocation_not_found', reason: 'scripted' })),
        );
        expect(
          Predicate.isTagged('failure' in unknown.exit ? unknown.exit.failure : undefined, 'ReadHandlerNotFound'),
        ).toBe(true);

        const denied = yield* ask(committed, 'denied');
        expect(
          Predicate.isTagged('failure' in denied.exit ? denied.exit.failure : undefined, 'ReadPermissionDenied'),
        ).toBe(true);
        expect(denied.asked).toEqual([]);
        expect(denied.snapshot.evidenceWrites).toBe(1);
      }),
    );
  });
});

it('publishes own-change-commit as a typed Core SDK operation on the route it serves', () => {
  expect(ownChangeCommitOperation).toMatchObject({
    kind: 'read',
    provider: { entrypointKey: 'privacy.core.api.own-change-commit', moduleId: 'privacy.core', schemaVersion: '1' },
    route: { path: '/reads/own-change-commit' },
  });
});
