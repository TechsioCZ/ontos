import { SetSourceProductVisibilityPayloadSchema } from '@app/assortment-contracts/set-source-product-visibility';
import { executeSetSourceProductVisibilityWithAuthorization } from '@app/assortment-contracts/set-source-product-visibility/client';
import { computeActionRequestHash } from '@app/core-runtime/access/enforcement';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import { Context, Effect, Layer, Result, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import type { SymmyExecutionOutcome } from '../../shared/domain/symmy-job-execution.ts';
import { symmyOwnerOperationRequirementKey } from '../../shared/domain/symmy-owner-operation-requirements.ts';
import { SymmyProductVisibilityIntentSchema } from '../../shared/domain/symmy-product-visibility.ts';
import { setSourceProductVisibilityOperation } from '../persistence/symmy-product-visibility-plan.ts';
import { requireCreatedProductParent } from './symmy-catalog-pricing-inventory-adapters.ts';
import type {
  SymmyEffectAdapter,
  SymmyEffectAdapterInput,
  SymmyOriginalEffectRecovery,
} from './symmy-effect-adapters.service.ts';
import { symmyJobWorkerInvalid, symmyJobWorkerUnavailable } from './symmy-job-worker-error.ts';
import type { SymmyJobWorkerError } from './symmy-job-worker-error.ts';
import { readOriginalOwnerAttempt } from './symmy-owner-request-recovery.ts';

const assortmentModule = 'commerce.assortment';
const assortmentAudience = 'assortment';
const visibilityDeclaration = 'commerce.assortment.source-product-visibility.set';
const reason = 'Symmy product visibility import';
const problemStatus = Schema.Struct({ status: Schema.Int });

const outcomeFor = (
  input: SymmyEffectAdapterInput,
  status: 'accepted_change' | 'accepted_no_change' | 'conflict' | 'denied' | 'invalid',
): SymmyExecutionOutcome => ({
  effectId: input.effect.ref.effectId,
  owner: input.effect.ref.operation.moduleId,
  status,
});

const changeOutcome = (input: SymmyEffectAdapterInput, changed: boolean) =>
  outcomeFor(input, changed ? 'accepted_change' : 'accepted_no_change');

const makeProductVisibilityAdapter = (crypto: SecureRandom.SecureRandom['Service']): SymmyEffectAdapter => {
  const invoke = Effect.fn('SymmyAssortmentAdapters.setProductVisibility')(function* setVisibility(
    input: SymmyEffectAdapterInput,
  ) {
    const { context, effect, legalEntityId } = input;
    if (
      context === undefined ||
      legalEntityId === undefined ||
      !input.canExecuteNewEffects ||
      !Schema.is(SymmyProductVisibilityIntentSchema)(effect.intent)
    ) {
      return yield* symmyJobWorkerInvalid();
    }
    const { parent, scopes, sourceRef } = effect.intent;
    const { productRef } = yield* requireCreatedProductParent(input, parent);
    const payload = yield* Schema.decodeUnknownEffect(SetSourceProductVisibilityPayloadSchema)({
      productId: productRef.resourceId,
      reason,
      scopes,
      sourceEffectId: effect.ref.effectId,
      sourceRef,
    }).pipe(Effect.mapError(symmyJobWorkerInvalid));
    const requestCorrelation = yield* crypto.uuidV4();
    const subject = {
      _tag: 'RegisteredWorkload' as const,
      context,
      declarationKey: visibilityDeclaration,
      legalEntityId,
      operationRequirementKey: symmyOwnerOperationRequirementKey('worker', effect.ref.operation.entrypointKey),
    };
    const gateway = yield* acquireDelegatedGatewayContext(
      {
        audience: assortmentAudience,
        legalEntityScope: 'subject',
        requestCorrelation,
        subject:
          input.originalExecutorPrincipalId === undefined
            ? subject
            : { ...subject, expectedPrincipalId: input.originalExecutorPrincipalId },
      },
      crypto,
    ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
    const machine = 'machineContext' in gateway ? gateway.machineContext : undefined;
    if (machine === undefined) {
      return yield* symmyJobWorkerUnavailable();
    }
    const normalizedPayload = yield* Schema.encodeEffect(SetSourceProductVisibilityPayloadSchema)(payload).pipe(
      Effect.mapError(symmyJobWorkerInvalid),
    );
    const requestHash = computeActionRequestHash({
      actionKey: setSourceProductVisibilityOperation.entrypointKey,
      normalizedPayload,
      owningModuleKey: assortmentModule,
      principal: {
        legalEntityId,
        principalId: machine.principalId,
        tenantId: effect.ref.occurrence.record.route.tenantId,
      },
      schemaVersion: setSourceProductVisibilityOperation.schemaVersion,
      target: {},
    });
    if (
      (input.originalExecutorPrincipalId !== undefined && input.originalExecutorPrincipalId !== machine.principalId) ||
      (input.originalRequestHash !== undefined && input.originalRequestHash !== requestHash) ||
      (input.originalAuthContextRef !== undefined && input.originalAuthContextRef !== machine.authContextRef)
    ) {
      return yield* symmyJobWorkerInvalid();
    }
    yield* input.recordOwnerRequest({
      authContextRef: machine.authContextRef,
      executorPrincipalId: machine.principalId,
      requestHash,
    });
    const result = yield* executeSetSourceProductVisibilityWithAuthorization(
      payload,
      gateway.authorization,
      requestCorrelation,
      {
        baseUrl: gateway.apiBaseUrl,
        compositionRevision: gateway.compositionRevision,
        idempotencyKey: effect.ref.effectId,
      },
    ).pipe(
      // Both say the command may have committed without saying what it did: recovery reads that from Core.
      Effect.catchTag(
        [
          'SetSourceProductVisibilityActionAlreadyCommittedProblem',
          'SetSourceProductVisibilityActionCommitIndeterminateProblem',
        ],
        (cause) => Effect.fail(symmyJobWorkerUnavailable(cause)),
      ),
    );
    return changeOutcome(input, result.sourceEffectSettlement.changed);
  });

  const execute = Effect.fn('SymmyAssortmentAdapters.execute')(function* execute(
    input: SymmyEffectAdapterInput,
  ): Effect.fn.Return<SymmyExecutionOutcome, SymmyJobWorkerError> {
    const attempted = yield* Effect.result(invoke(input));
    if (Result.isSuccess(attempted)) {
      return attempted.success;
    }
    const error = attempted.failure;
    if (Schema.is(problemStatus)(error)) {
      if (error.status === 401 || error.status === 403) {
        return outcomeFor(input, 'denied');
      }
      if (error.status === 409) {
        return outcomeFor(input, 'conflict');
      }
      if (error.status === 400 || error.status === 422) {
        return outcomeFor(input, 'invalid');
      }
    }
    return yield* symmyJobWorkerUnavailable(error);
  });

  return {
    execute,
    operation: setSourceProductVisibilityOperation,
    recover: Effect.fn('SymmyAssortmentAdapters.recover')(function* recover(
      input: SymmyEffectAdapterInput,
    ): Effect.fn.Return<SymmyOriginalEffectRecovery, SymmyJobWorkerError> {
      const original = yield* readOriginalOwnerAttempt(input);
      if (original.status !== 'committed') {
        return original;
      }
      // The committed reply states whether the call changed anything, so no Assortment read is needed.
      const settled = original.sourceEffectOutcome;
      if (settled === undefined || settled === 'rejected') {
        return { status: 'unavailable' };
      }
      if (input.originalInvocationId === undefined) {
        yield* input.recordInvocationId(original.invocationId);
      }
      return { outcome: changeOutcome(input, settled === 'changed'), status: 'settled' };
    }),
  };
};

export class SymmyAssortmentAdapters extends Context.Service<
  SymmyAssortmentAdapters,
  { readonly adapters: readonly SymmyEffectAdapter[] }
>()('@app/symmy-integration/services/symmy-assortment-adapters/SymmyAssortmentAdapters') {}

export const SymmyAssortmentAdaptersLive = Layer.effect(
  SymmyAssortmentAdapters,
  Effect.gen(function* makeAssortmentAdapters() {
    const crypto = yield* SecureRandom.SecureRandom;
    return { adapters: [makeProductVisibilityAdapter(crypto)] };
  }),
);
