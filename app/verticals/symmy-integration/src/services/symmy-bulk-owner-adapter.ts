import { Effect, Option, Redacted, Result, Schema } from 'effect';
import type { SecureRandom } from 'effect/crypto';

import { BULK_OWNER_ACTION_ITEM_LIMIT } from '@app/shared-contracts/bulk-owner-action';
import { bulkOwnerActionItemInvocationId } from '@app/shared-contracts/bulk-owner-action-items';
import type { SymmyBulkOwnerOperation } from '../../shared/domain/symmy-bulk-owner-operations.ts';
import {
  symmyBulkOwnerCall,
  symmyBulkOwnerItems,
  symmyBulkOwnerRequestHash,
} from '../../shared/domain/symmy-bulk-owner-request.ts';
import type { SymmyPinnedEffect } from '../../shared/domain/symmy-job-execution.ts';
import { sendSymmyBulkOwnerCall } from './symmy-bulk-owner-calls.ts';
import type { SymmyBulkOwnerItemAnswer } from './symmy-bulk-owner-calls.ts';
import type { SymmyBulkCreatedProduct } from './symmy-catalog-inventory-bulk-answers.ts';
import { delegatedOwnerContext } from './symmy-delegated-owner-context.ts';
import type {
  SymmyBulkCallRecovery,
  SymmyBulkEffectAdapter,
  SymmyBulkOwnerAnswer,
  SymmyBulkOwnerCallInput,
  SymmyBulkOwnerReply,
} from './symmy-effect-adapters.service.ts';
import { isWorkloadUnboundRefusal, symmyJobWorkerUnavailable } from './symmy-job-worker-error.ts';
import type { SymmyJobWorkerError } from './symmy-job-worker-error.ts';
import { awaitsWorkloadBinding, ownerRefused } from './symmy-owner-answer-settles.ts';

type SettledItemAnswer = Extract<SymmyBulkOwnerItemAnswer, { readonly status: 'settled' }>;
type SettledAnswer = Extract<SymmyBulkOwnerAnswer, { readonly status: 'settled' }>;
/** The committed call a created Product was answered in, and the id its owner wrote this item under. */
export interface SymmyBulkCreationCall extends Pick<SymmyBulkOwnerCallInput, 'acceptedPlan' | 'context'> {
  readonly itemInvocationId: string;
}
/** What the adapters of an owner add to a bulk call: what its answer to one effect settles as. */
export interface SymmyBulkOwnerCommand {
  readonly bulk: SymmyBulkOwnerOperation;
  readonly settle: (
    effect: SymmyPinnedEffect,
    answer: SettledItemAnswer,
  ) => Effect.Effect<Pick<SettledAnswer, 'outcome' | 'receipt'>, SymmyJobWorkerError>;
  /** What a Product the call created or found settles as; only the owner of a creation answers with one. */
  readonly settleCreated?: (
    effect: SymmyPinnedEffect,
    created: SymmyBulkCreatedProduct,
    call: SymmyBulkCreationCall,
  ) => Effect.Effect<Pick<SettledAnswer, 'outcome' | 'receipt'>, SymmyJobWorkerError>;
}

const isBulkCallRefused = Schema.is(Schema.Struct({ status: Schema.Literals([401, 403]) }));
/**
 * How a bulk call failed as a whole. A refusal of the call itself denies its effects, as the same refusal denies a
 * single call. Every other failure says nothing of the effects and stays open, a conflict over the key included and a
 * committed call whose saved reply Core no longer answers with. A missing workload binding is waited for.
 */
const bulkCallFailure = (
  context: SymmyBulkOwnerCallInput['context'],
  cause: unknown,
): Effect.Effect<SymmyBulkOwnerReply, SymmyJobWorkerError> => {
  if (isWorkloadUnboundRefusal(cause)) {
    return awaitsWorkloadBinding(context)(cause)
      ? Effect.fail(symmyJobWorkerUnavailable(cause))
      : Effect.succeed({ status: 'unbound' });
  }
  return isBulkCallRefused(cause) || ownerRefused(cause)
    ? Effect.succeed({ status: 'refused' })
    : Effect.fail(symmyJobWorkerUnavailable(cause));
};

interface CallInvocation {
  readonly invocationId: string;
}
/** One owner answer as the settled effect the single call would have ended as. */
const bulkAnswerOf = Effect.fn('SymmyBulkOwnerAdapter.answer')(function* bulkAnswerOf(
  effect: SymmyPinnedEffect,
  answer: SymmyBulkOwnerItemAnswer | undefined,
  { settle, settleCreated }: SymmyBulkOwnerCommand,
  creationCall: Effect.Effect<Omit<SymmyBulkCreationCall, 'itemInvocationId'> & CallInvocation, SymmyJobWorkerError>,
): Effect.fn.Return<SymmyBulkOwnerAnswer, SymmyJobWorkerError> {
  const { effectId } = effect.ref;
  if (answer === undefined || answer.itemKey !== effectId) {
    return yield* symmyJobWorkerUnavailable();
  }
  if (answer.status === 'unavailable') {
    return { effectId, status: 'unavailable' };
  }
  if (answer.status === 'created') {
    if (settleCreated === undefined) {
      return yield* symmyJobWorkerUnavailable();
    }
    const { invocationId, ...call } = yield* creationCall;
    const itemInvocationId = bulkOwnerActionItemInvocationId(invocationId, effectId);
    const settled = yield* settleCreated(effect, answer.created, { ...call, itemInvocationId });
    return { ...settled, completed: true, effectId, status: 'settled' };
  }
  return { ...(yield* settle(effect, answer)), completed: answer.completed, effectId, status: 'settled' };
});

const tenantOwners: ReadonlySet<string> = new Set(['commerce.catalog', 'commerce.inventory']);
const sendBulkCall = Effect.fn('SymmyBulkOwnerAdapter.send')(function* sendBulkCall(
  crypto: SecureRandom.SecureRandom['Service'],
  command: SymmyBulkOwnerCommand,
  input: SymmyBulkOwnerCallInput,
): Effect.fn.Return<SymmyBulkOwnerReply, SymmyJobWorkerError> {
  const { bulk } = command;
  const { acceptedPlan, context, effects, idempotencyKey, original } = input;
  // Catalog and Inventory take these commands for the Tenant, with no company, as their single commands are sent.
  const legalEntityId = tenantOwners.has(bulk.moduleId) ? undefined : input.legalEntityId;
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
  const identity = { authContextRef, executorPrincipalId: principalId, requestHash };
  yield* input.recordOwnerRequest(identity);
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
    return yield* bulkCallFailure(context, sent.failure);
  }
  const answers = sent.success;
  if (Option.isNone(answers)) {
    return { status: 'refused' };
  }
  if (answers.value.length !== effects.length) {
    return yield* symmyJobWorkerUnavailable();
  }
  // Asked once for the call, and only when it answers a creation.
  const creationCall = yield* Effect.cached(
    input.readInvocationId(identity).pipe(Effect.map((invocationId) => ({ acceptedPlan, context, invocationId }))),
  );
  return {
    answers: yield* Effect.forEach(
      effects,
      (effect, index) => bulkAnswerOf(effect, answers.value[index], command, creationCall),
      { concurrency: 1 },
    ),
    status: 'answered',
  };
});

/** Sends the bulk calls of an owner operation; enough to recover one that is pinned, and not to start one. */
export const symmyBulkRecoveryOf = (
  crypto: SecureRandom.SecureRandom['Service'],
  command: SymmyBulkOwnerCommand,
): SymmyBulkCallRecovery => ({
  actionKey: command.bulk.actionKey,
  send: (input) => sendBulkCall(crypto, command, input),
});

/** The bulk form of an owner operation: one pinned, recoverable call whose effects each keep their own end. */
export const symmyBulkAdapterOf = (
  crypto: SecureRandom.SecureRandom['Service'],
  {
    resolve,
    settleUnsent,
    ...command
  }: SymmyBulkOwnerCommand & Pick<SymmyBulkEffectAdapter, 'resolve' | 'settleUnsent'>,
): SymmyBulkEffectAdapter => ({
  ...symmyBulkRecoveryOf(crypto, command),
  call: (claimed) => symmyBulkOwnerCall(command.bulk, claimed).pipe(Effect.mapError(symmyJobWorkerUnavailable)),
  itemLimit: BULK_OWNER_ACTION_ITEM_LIMIT,
  resolve,
  ...(settleUnsent && { settleUnsent }),
});
