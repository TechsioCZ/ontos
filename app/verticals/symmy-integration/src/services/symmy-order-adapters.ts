import { ImportOrderInvoicesPayloadSchema } from '@app/commerce-order-contracts/import-order-invoices';
import { executeImportOrderInvoicesWithAuthorization } from '@app/commerce-order-contracts/import-order-invoices/client';
import { computeActionRequestHash } from '@app/core-runtime/access/enforcement';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import { Context, Effect, Layer, Match, Result, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { SymmyOrderInvoiceImportIntentSchema } from '../../shared/domain/symmy-invoices.ts';
import type { SymmyOrderInvoiceImportIntent } from '../../shared/domain/symmy-invoices.ts';
import type { SymmyExecutionOutcome } from '../../shared/domain/symmy-job-execution.ts';
import { symmyOwnerOperationRequirementKey } from '../../shared/domain/symmy-owner-operation-requirements.ts';
import { orderInvoiceImportOperation } from '../persistence/symmy-invoices-plan.ts';
import type {
  SymmyEffectAdapter,
  SymmyEffectAdapterInput,
  SymmyOriginalEffectRecovery,
} from './symmy-effect-adapters.service.ts';
import { symmyJobWorkerInvalid, symmyJobWorkerUnavailable } from './symmy-job-worker-error.ts';
import type { SymmyJobWorkerError } from './symmy-job-worker-error.ts';
import { readOriginalOwnerAttempt } from './symmy-owner-request-recovery.ts';

const orderModule = 'commerce.order';
const orderAudience = 'commerce-order';
const invoiceImportDeclaration = 'commerce.order.order-invoices.import';
const problemStatus = Schema.Struct({ status: Schema.Int });

interface OriginalPrincipalFacts {
  readonly legalEntityId?: string;
  readonly principalId: string;
  readonly tenantId: string;
}

/** The request hash Core computes for the import, pinned at admission so a replay sends the same command. */
export const prepareSymmyOrderInvoiceRequestHash = Effect.fn('SymmyOrderAdapters.prepareOriginalRequestHash')(
  function* prepareHash(intent: SymmyOrderInvoiceImportIntent, principal: OriginalPrincipalFacts) {
    const normalizedPayload = yield* Schema.encodeEffect(ImportOrderInvoicesPayloadSchema)(intent.payload);
    return computeActionRequestHash({
      actionKey: orderInvoiceImportOperation.entrypointKey,
      normalizedPayload,
      owningModuleKey: orderModule,
      principal,
      schemaVersion: orderInvoiceImportOperation.schemaVersion,
      target: {},
    });
  },
);

const outcomeFor = (
  input: SymmyEffectAdapterInput,
  status: 'accepted_change' | 'accepted_no_change' | 'conflict' | 'denied' | 'invalid' | 'unresolved',
): SymmyExecutionOutcome => ({
  effectId: input.effect.ref.effectId,
  owner: input.effect.ref.operation.moduleId,
  status,
});

const makeInvoiceImportAdapter = (crypto: SecureRandom.SecureRandom['Service']): SymmyEffectAdapter => {
  const invoke = Effect.fn('SymmyOrderAdapters.importInvoice')(function* importInvoice(input: SymmyEffectAdapterInput) {
    const { admission, effect, legalEntityId } = input;
    const { intent } = effect;
    if (
      admission === undefined ||
      !input.canExecuteNewEffects ||
      legalEntityId === undefined ||
      !Schema.is(SymmyOrderInvoiceImportIntentSchema)(intent)
    ) {
      return yield* symmyJobWorkerInvalid();
    }
    const [row] = intent.payload.invoices;
    if (row === undefined || intent.payload.invoices.length !== 1) {
      return yield* symmyJobWorkerInvalid();
    }
    const requestCorrelation = yield* crypto.uuidV4();
    const subject = {
      ...admission,
      _tag: 'RegisteredAdmission' as const,
      declarationKey: invoiceImportDeclaration,
      legalEntityId,
      operationRequirementKey: symmyOwnerOperationRequirementKey('admission', effect.ref.operation.entrypointKey),
    };
    const gateway = yield* acquireDelegatedGatewayContext(
      {
        audience: orderAudience,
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
    const requestHash = yield* prepareSymmyOrderInvoiceRequestHash(intent, {
      legalEntityId,
      principalId: machine.principalId,
      tenantId: effect.ref.occurrence.record.route.tenantId,
    }).pipe(Effect.mapError(symmyJobWorkerInvalid));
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
    // A same-key resend of a committed import is answered with Core's saved reply, so it names the original outcome.
    const result = yield* executeImportOrderInvoicesWithAuthorization(
      intent.payload,
      gateway.authorization,
      requestCorrelation,
      {
        baseUrl: gateway.apiBaseUrl,
        compositionRevision: gateway.compositionRevision,
        idempotencyKey: effect.ref.effectId,
      },
    ).pipe(
      // Both say the command may have committed without saying what it did: the outcome stays unresolved.
      Effect.catchTag(
        ['ImportOrderInvoicesActionAlreadyCommittedProblem', 'ImportOrderInvoicesActionCommitIndeterminateProblem'],
        (cause) => Effect.fail(symmyJobWorkerUnavailable(cause)),
      ),
    );
    const [item] = result.items;
    if (
      item === undefined ||
      result.items.length !== 1 ||
      item.orderNumber !== row.orderNumber ||
      item.invoiceNumber !== row.invoiceNumber
    ) {
      return yield* symmyJobWorkerUnavailable();
    }
    return Match.value(item.outcome).pipe(
      Match.whenOr('CREATED', 'UPDATED', () => outcomeFor(input, 'accepted_change')),
      Match.when('UNCHANGED', () => outcomeFor(input, 'accepted_no_change')),
      // Nothing was stored: no committed Order of this company has the number.
      Match.when('ORDER_NOT_FOUND', () => outcomeFor(input, 'unresolved')),
      Match.exhaustive,
    );
  });

  const execute = Effect.fn('SymmyOrderAdapters.execute')(function* execute(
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
    operation: orderInvoiceImportOperation,
    recover: Effect.fn('SymmyOrderAdapters.recover')(function* recover(
      input: SymmyEffectAdapterInput,
    ): Effect.fn.Return<SymmyOriginalEffectRecovery, SymmyJobWorkerError> {
      const original = yield* readOriginalOwnerAttempt(input);
      if (original.status !== 'committed') {
        return original;
      }
      // Order keeps no receipt read of an import; only the saved reply of the same command states what it did.
      return input.canExecuteNewEffects
        ? { outcome: yield* execute(input), status: 'settled' }
        : { status: 'unavailable' };
    }),
  };
};

export class SymmyOrderAdapters extends Context.Service<
  SymmyOrderAdapters,
  { readonly adapters: readonly SymmyEffectAdapter[] }
>()('@app/symmy-integration/services/symmy-order-adapters/SymmyOrderAdapters') {}

export const SymmyOrderAdaptersLive = Layer.effect(
  SymmyOrderAdapters,
  Effect.gen(function* makeOrderAdapters() {
    const crypto = yield* SecureRandom.SecureRandom;
    return { adapters: [makeInvoiceImportAdapter(crypto)] };
  }),
);
