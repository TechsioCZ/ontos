import { randomUUID } from 'node:crypto';

import { ProviderObservationInputSchema } from '@app/communications-contracts/message-handoff';
import {
  ActionAlreadyCommitted,
  ActionCommitIndeterminate,
  ActionPermissionDenied,
  ActionRequestHashConflict,
  ActionRuntime,
  ActionTransactionError,
  SystemPrincipalContextDeniedError,
  SystemPrincipalContextResolver,
} from '@app/core-runtime';
import type { ActionCoreError, ActionRuntimeService } from '@app/core-runtime';
import { NodeCrypto } from '@effect/platform-node';
import { Context, Effect, Layer, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  ProviderEvidenceIngest,
  ProviderEvidenceIngestLive,
} from '../../src/integrations/resend/resend-evidence-ingest.ts';

/**
 * [#1655, #1622] What the in-process ingest says of every answer Core can give, with Core's Action runtime and
 * enrolment resolver as LABELLED DOUBLES: only a committed invocation may be acknowledged, and a refusal Core keeps for
 * the Principal is told apart. The real runtime and enrolment are in `provider-callback-handoff.test.ts`.
 */

const TENANT = '0b0f0f5e-8f0a-4d7b-9a55-1f6f1b6b0a01';
const KEY = '0b0f0f5e-8f0a-4d7b-9a55-1f6f1b6b0a02';
const observation = Schema.decodeUnknownSync(ProviderObservationInputSchema)({
  attemptId: randomUUID(),
  evidence: { basis: 'PROVIDER_EVENT', kind: 'DELIVERY_PROVEN' },
  intentId: randomUUID(),
  observationKey: 'msg_fictional',
  observedAt: '2026-11-30T10:00:00.000Z',
  providerKey: 'resend:account-x:production',
  providerRef: 'email-1',
  tenantId: TENANT,
});

/** What Core's runtime answers; it records every run asked of it. */
const coreDouble = (failure: ActionCoreError, enrolled = true) => {
  let runs = 0;
  const runtime: ActionRuntimeService = {
    resolveActionCommit: () => Effect.die('unused'),
    resolveActionExecution: () => Effect.die('unused'),
    runAction: () => {
      runs += 1;
      return Effect.fail(failure);
    },
  };
  const principals = Layer.mock(SystemPrincipalContextResolver, {
    resolveEnrolled: ({ tenantId }) =>
      enrolled
        ? Effect.succeed({ authContextRef: 'job:fictional', authMethod: 'system', principalId: KEY, tenantId })
        : Effect.fail(
            new SystemPrincipalContextDeniedError({
              code: 'system_principal_context_denied',
              reason: 'fictional: not enrolled',
            }),
          ),
  });
  return { layer: Layer.mergeAll(Layer.succeed(ActionRuntime, runtime), principals), runs: () => runs };
};

const answerOf = (core: ReturnType<typeof coreDouble>) =>
  Effect.gen(function* ingest() {
    const evidence = Context.get(
      yield* Layer.build(ProviderEvidenceIngestLive.pipe(Layer.provide(core.layer))),
      ProviderEvidenceIngest,
    );
    return yield* evidence.ingest(observation, { idempotencyKey: KEY, tenantId: TENANT }).pipe(
      Effect.result,
      Effect.map(
        Result.match({
          onFailure: ({ failure, refusedForPrincipal, step }) => [step, failure, refusedForPrincipal === true],
          onSuccess: ({ kind }) => [kind],
        }),
      ),
    );
  });

const invocationId = 'fictional-invocation';
const reason = 'fictional';

it.layer(NodeCrypto.layer)('only a committed ingest is acknowledged (#1655)', (suite) => {
  suite.effect.each([
    [new ActionAlreadyCommitted({ code: 'action_already_committed', invocationId, reason }), ['ALREADY_COMMITTED']],
    [
      new ActionPermissionDenied({ code: 'action_permission_denied', reason }),
      ['INGEST', 'ActionPermissionDenied', true],
    ],
    [
      new ActionCommitIndeterminate({ code: 'action_commit_indeterminate', invocationId, reason }),
      ['INGEST', 'ActionCommitIndeterminate', false],
    ],
    [
      new ActionRequestHashConflict({ code: 'action_request_hash_conflict', reason }),
      ['INGEST', 'ActionRequestHashConflict', false],
    ],
    [
      new ActionTransactionError({ code: 'action_transaction_failed', reason }),
      ['INGEST', 'ActionTransactionError', false],
    ],
  ] as const)('answers %s truthfully', ([failure, expected]) =>
    Effect.gen(function* answered() {
      const core = coreDouble(failure);
      expect(yield* answerOf(core)).toStrictEqual(expected);
      expect(core.runs()).toBe(1);
    }),
  );

  suite.effect('asks Core nothing while the Tenant has no enrolled Principal', () =>
    Effect.gen(function* unenrolled() {
      const core = coreDouble(new ActionPermissionDenied({ code: 'action_permission_denied', reason }), false);
      expect(yield* answerOf(core)).toStrictEqual(['PRINCIPAL', 'SystemPrincipalContextDeniedError', false]);
      expect(core.runs()).toBe(0);
    }),
  );
});
