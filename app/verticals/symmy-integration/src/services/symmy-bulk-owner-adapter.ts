import { Effect, Option, Redacted, Result, Schema } from 'effect';
import type { SecureRandom } from 'effect/crypto';

import { BULK_OWNER_ACTION_ITEM_LIMIT } from '@app/shared-contracts/bulk-owner-action';
import type { SymmyBulkOwnerOperation } from '../../shared/domain/symmy-bulk-owner-operations.ts';
import {
  symmyBulkOwnerCall,
  symmyBulkOwnerItems,
  symmyBulkOwnerRequestHash,
} from '../../shared/domain/symmy-bulk-owner-request.ts';
import type { SymmyPinnedEffect } from '../../shared/domain/symmy-job-execution.ts';
import { sendSymmyBulkOwnerCall } from './symmy-bulk-owner-calls.ts';
import type { SymmyBulkOwnerItemAnswer } from './symmy-bulk-owner-calls.ts';
import { delegatedOwnerContext } from './symmy-delegated-owner-context.ts';
import type {
  SymmyBulkCallRecovery,
  SymmyBulkEffectAdapter,
  SymmyBulkOwnerAnswer,
  SymmyBulkOwnerCallInput,
  SymmyBulkOwnerReply,
} from './symmy-effect-adapters.service.ts';
import { symmyJobWorkerUnavailable } from './symmy-job-worker-error.ts';
import type { SymmyJobWorkerError } from './symmy-job-worker-error.ts';
import { ownerRefused } from './symmy-owner-answer-settles.ts';

type SettledItemAnswer = Extract<SymmyBulkOwnerItemAnswer, { readonly status: 'settled' }>;
type SettledAnswer = Extract<SymmyBulkOwnerAnswer, { readonly status: 'settled' }>;
/** What the adapters of an owner add to a bulk call: what its answer to one effect settles as. */
export interface SymmyBulkOwnerCommand {
  readonly bulk: SymmyBulkOwnerOperation;
  readonly settle: (
    effect: SymmyPinnedEffect,
    answer: SettledItemAnswer,
  ) => Effect.Effect<Pick<SettledAnswer, 'outcome' | 'receipt'>, SymmyJobWorkerError>;
}

const isBulkCallRefused = Schema.is(Schema.Struct({ status: Schema.Literals([401, 403]) }));
const isReplyLost = Schema.is(Schema.Struct({ code: Schema.Literal('action_already_committed') }));
/**
 * How a bulk call failed as a whole. A refusal of the call itself denies its effects, as the same refusal denies a
 * single call. Every other failure, a conflict over the key included, says nothing of the effects and stays open.
 */
const bulkCallFailure = (cause: unknown): Effect.Effect<SymmyBulkOwnerReply, SymmyJobWorkerError> => {
  if (isReplyLost(cause)) {
    return Effect.succeed({ status: 'reply_lost' });
  }
  return isBulkCallRefused(cause) || ownerRefused(cause)
    ? Effect.succeed({ status: 'refused' })
    : Effect.fail(symmyJobWorkerUnavailable(cause));
};

/** One owner answer as the settled effect the single call would have ended as. */
const bulkAnswerOf = Effect.fn('SymmyBulkOwnerAdapter.answer')(function* bulkAnswerOf(
  effect: SymmyPinnedEffect,
  answer: SymmyBulkOwnerItemAnswer | undefined,
  settle: SymmyBulkOwnerCommand['settle'],
): Effect.fn.Return<SymmyBulkOwnerAnswer, SymmyJobWorkerError> {
  const { effectId } = effect.ref;
  if (answer === undefined || answer.itemKey !== effectId) {
    return yield* symmyJobWorkerUnavailable();
  }
  if (answer.status === 'unavailable') {
    return { effectId, status: 'unavailable' };
  }
  return { ...(yield* settle(effect, answer)), completed: answer.completed, effectId, status: 'settled' };
});

const sendBulkCall = Effect.fn('SymmyBulkOwnerAdapter.send')(function* sendBulkCall(
  crypto: SecureRandom.SecureRandom['Service'],
  bulk: SymmyBulkOwnerOperation,
  input: SymmyBulkOwnerCallInput,
  settle: SymmyBulkOwnerCommand['settle'],
): Effect.fn.Return<SymmyBulkOwnerReply, SymmyJobWorkerError> {
  const { context, effects, idempotencyKey, legalEntityId, original } = input;
  const items = symmyBulkOwnerItems(bulk, effects);
  if (Option.isNone(items)) {
    return yield* symmyJobWorkerUnavailable();
  }
  const { granted, machineContext, requestCorrelation } = yield* delegatedOwnerContext(
    crypto,
    legalEntityId === undefined ? { context } : { context, legalEntityId },
    { declarationKey: bulk.declarationKey, entrypointKey: bulk.actionKey, moduleId: bulk.moduleId },
    original?.executorPrincipalId,
  );
  const { authContextRef, principalId } = machineContext;
  const principal = { principalId, tenantId: context.tenantId };
  const requestHash = Option.getOrUndefined(
    yield* symmyBulkOwnerRequestHash(
      bulk,
      items.value,
      legalEntityId === undefined ? principal : { ...principal, legalEntityId },
    ),
  );
  if (
    requestHash === undefined ||
    (original !== undefined &&
      (original.requestHash !== requestHash ||
        original.authContextRef !== authContextRef ||
        original.executorPrincipalId !== principalId))
  ) {
    return yield* symmyJobWorkerUnavailable();
  }
  yield* input.recordOwnerRequest({ authContextRef, executorPrincipalId: principalId, requestHash });
  const sent = yield* Effect.result(
    sendSymmyBulkOwnerCall(bulk, items.value, {
      authorization: Redacted.make(granted.authorization),
      baseUrl: granted.apiBaseUrl,
      compositionRevision: granted.compositionRevision,
      idempotencyKey,
      requestCorrelation,
    }),
  );
  if (Result.isFailure(sent)) {
    return yield* bulkCallFailure(sent.failure);
  }
  const answers = sent.success;
  if (Option.isNone(answers)) {
    return { status: 'refused' };
  }
  if (answers.value.length !== effects.length) {
    return yield* symmyJobWorkerUnavailable();
  }
  return {
    answers: yield* Effect.forEach(effects, (effect, index) => bulkAnswerOf(effect, answers.value[index], settle), {
      concurrency: 1,
    }),
    status: 'answered',
  };
});

/** Sends the bulk calls of an owner operation; enough to recover one that is pinned, and not to start one. */
export const symmyBulkRecoveryOf = (
  crypto: SecureRandom.SecureRandom['Service'],
  { bulk, settle }: SymmyBulkOwnerCommand,
): SymmyBulkCallRecovery => ({
  actionKey: bulk.actionKey,
  send: (input) => sendBulkCall(crypto, bulk, input, settle),
});

/** The bulk form of an owner operation: one pinned, recoverable call whose effects each keep their own end. */
export const symmyBulkAdapterOf = (
  crypto: SecureRandom.SecureRandom['Service'],
  { resolve, ...command }: SymmyBulkOwnerCommand & Pick<SymmyBulkEffectAdapter, 'resolve'>,
): SymmyBulkEffectAdapter => ({
  ...symmyBulkRecoveryOf(crypto, command),
  call: (claimed) => symmyBulkOwnerCall(command.bulk, claimed).pipe(Effect.mapError(symmyJobWorkerUnavailable)),
  itemLimit: BULK_OWNER_ACTION_ITEM_LIMIT,
  resolve,
});
