import { CreateProductCategoryPayloadSchema } from '@app/catalog/api/create-product-category-action';
import { executeCreateProductCategoryWithAuthorization } from '@app/catalog/api/create-product-category-action-client';
import { CreateProductCategoryRecoveryRequestSchema } from '@app/catalog/api/create-product-category-recovery';
import { executeCreateProductCategoryRecoveryWithAuthorization } from '@app/catalog/api/create-product-category-recovery-client';
import { MoveProductCategoryPayloadSchema } from '@app/catalog/api/move-product-category-action';
import { executeMoveProductCategoryWithAuthorization } from '@app/catalog/api/move-product-category-action-client';
import { executeMoveProductCategoryRecoveryWithAuthorization } from '@app/catalog/api/move-product-category-recovery-client';
import { ReactivateProductCategoryPayloadSchema } from '@app/catalog/api/reactivate-product-category-action';
import { executeReactivateProductCategoryWithAuthorization } from '@app/catalog/api/reactivate-product-category-action-client';
import { executeReactivateProductCategoryRecoveryWithAuthorization } from '@app/catalog/api/reactivate-product-category-recovery-client';
import { RenameProductCategoryPayloadSchema } from '@app/catalog/api/rename-product-category-action';
import { executeRenameProductCategoryWithAuthorization } from '@app/catalog/api/rename-product-category-action-client';
import { executeRenameProductCategoryRecoveryWithAuthorization } from '@app/catalog/api/rename-product-category-recovery-client';
import type { ProductCategoryRef } from '@app/catalog-selection-contracts/resources/product-category';
import { computeActionRequestHash, computeCanonicalValueHash } from '@app/core-runtime/access/enforcement';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import type { GatewayDelegationSubject } from '@app/shared-contracts/gateway-context-server';
import { Context, Effect, Layer, Match, Option, Result, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { SymmyCategoryIntentSchema, SymmyCategoryReceiptSchema } from '../../shared/domain/symmy-category-intents.ts';
import type { SymmyCategoryIntent } from '../../shared/domain/symmy-category-intents.ts';
import { SymmyPinnedEffectSchema } from '../../shared/domain/symmy-job-execution.ts';
import type { SymmyExecutionOutcome } from '../../shared/domain/symmy-job-execution.ts';
import { symmyOwnerOperationRequirementKey } from '../../shared/domain/symmy-owner-operation-requirements.ts';
import {
  createCategoryOperation,
  moveCategoryOperation,
  reactivateCategoryOperation,
  renameCategoryOperation,
} from '../persistence/symmy-category-plan.ts';
import type {
  SymmyEffectAdapter,
  SymmyEffectAdapterInput,
  SymmyOriginalEffectRecovery,
} from './symmy-effect-adapters.service.ts';
import { symmyJobWorkerInvalid, symmyJobWorkerUnavailable } from './symmy-job-worker-error.ts';
import type { SymmyJobWorkerError } from './symmy-job-worker-error.ts';
import { readOriginalOwnerAttempt } from './symmy-owner-request-recovery.ts';

const catalogModule = 'commerce.catalog';
const catalogAudience = 'catalog';

const problemStatus = Schema.Struct({ status: Schema.Int });
/** The category recovery reads take the same request, and a committed command's problem names it. */
const recoveryRequestSchema = CreateProductCategoryRecoveryRequestSchema;

interface CategoryResult {
  readonly category: { readonly categoryRef: ProductCategoryRef };
  readonly changed: boolean;
}
type CategoryCommand = Extract<
  SymmyCategoryIntent,
  {
    readonly _tag:
      | 'CatalogCategoryCreate'
      | 'CatalogCategoryMove'
      | 'CatalogCategoryReactivate'
      | 'CatalogCategoryRename';
  }
>;

/** The owner declarations of one category write and of the read that recovers its committed result. */
interface CategoryContract {
  /** The plain command this operation sends. */
  readonly command: Schema.Codec<CategoryCommand, unknown>;
  readonly declarationKey: string;
  readonly operation: SymmyEffectAdapter['operation'];
  readonly recoveryDeclarationKey: string;
  readonly recoveryEntrypointKey: string;
  readonly tag: CategoryCommand['_tag'];
}

const contracts: readonly CategoryContract[] = [
  {
    command: SymmyCategoryIntentSchema.members[0],
    declarationKey: 'commerce.catalog.product-category.create',
    operation: createCategoryOperation,
    recoveryDeclarationKey: 'commerce.catalog.create-product-category-recovery.read',
    recoveryEntrypointKey: 'commerce.catalog.api.create-product-category-recovery',
    tag: 'CatalogCategoryCreate',
  },
  {
    command: SymmyCategoryIntentSchema.members[1],
    declarationKey: 'commerce.catalog.product-category.rename',
    operation: renameCategoryOperation,
    recoveryDeclarationKey: 'commerce.catalog.rename-product-category-recovery.read',
    recoveryEntrypointKey: 'commerce.catalog.api.rename-product-category-recovery',
    tag: 'CatalogCategoryRename',
  },
  {
    command: SymmyCategoryIntentSchema.members[2],
    declarationKey: 'commerce.catalog.product-category.move',
    operation: moveCategoryOperation,
    recoveryDeclarationKey: 'commerce.catalog.move-product-category-recovery.read',
    recoveryEntrypointKey: 'commerce.catalog.api.move-product-category-recovery',
    tag: 'CatalogCategoryMove',
  },
  {
    command: SymmyCategoryIntentSchema.members[6],
    declarationKey: 'commerce.catalog.product-category.reactivate',
    operation: reactivateCategoryOperation,
    recoveryDeclarationKey: 'commerce.catalog.reactivate-product-category-recovery.read',
    recoveryEntrypointKey: 'commerce.catalog.api.reactivate-product-category-recovery',
    tag: 'CatalogCategoryReactivate',
  },
];

const safeOutcome = (
  input: SymmyEffectAdapterInput,
  status: 'accepted_change' | 'accepted_no_change' | 'conflict' | 'denied' | 'invalid' | 'unresolved',
): SymmyExecutionOutcome => ({
  effectId: input.effect.ref.effectId,
  owner: input.effect.ref.operation.moduleId,
  status,
});

const changeOutcome = (input: SymmyEffectAdapterInput, { changed }: CategoryResult) =>
  safeOutcome(input, changed ? 'accepted_change' : 'accepted_no_change');

const tenantOf = (input: SymmyEffectAdapterInput) => input.effect.ref.occurrence.record.route.tenantId;

/** The category ref the create effect of the parent named by this effect answered. */
const createdParentRef = Effect.fn('SymmyCategoryAdapters.createdParent')(function* createdParent(
  input: SymmyEffectAdapterInput,
  parent: { readonly effectKey: string; readonly itemKey: string },
) {
  const dependency = input.dependencies.find(
    (candidate) => candidate.itemKey === parent.itemKey && candidate.effect.effectKey === parent.effectKey,
  );
  if (
    dependency === undefined ||
    dependency.state !== 'settled' ||
    dependency.effect.ref.operation.moduleId !== catalogModule ||
    dependency.effect.ref.operation.entrypointKey !== createCategoryOperation.entrypointKey
  ) {
    return yield* symmyJobWorkerInvalid();
  }
  const receipt = yield* Option.fromUndefinedOr(dependency.ownerReceipt).pipe(
    Option.flatten,
    Option.getOrUndefined,
    Schema.decodeUnknownEffect(SymmyCategoryReceiptSchema),
    Effect.mapError(symmyJobWorkerInvalid),
  );
  return receipt.categoryRef.tenantId === tenantOf(input) ? receipt.categoryRef : yield* symmyJobWorkerInvalid();
});

type PendingIntent = Extract<
  SymmyCategoryIntent,
  { readonly _tag: 'CatalogCategoryCreateUnderParent' | 'CatalogCategoryMoveUnderParent' }
>;

/**
 * A command under a parent this job creates is completed with that parent's ref and recorded before any owner call,
 * so a resumed effect carries the plain command.
 */
const resolveUnderParent = Effect.fn('SymmyCategoryAdapters.resolve')(function* resolveUnderParent(
  input: SymmyEffectAdapterInput,
  pending: PendingIntent,
  tag: CategoryCommand['_tag'],
) {
  if (input.originalExecutorPrincipalId !== undefined || !input.canExecuteNewEffects) {
    return yield* symmyJobWorkerInvalid();
  }
  const parentRef = yield* createdParentRef(input, pending.parent);
  const resolved = yield* Schema.decodeUnknownEffect(SymmyCategoryIntentSchema)({
    _tag: tag,
    payload: { ...pending.payload, parentRef },
  }).pipe(Effect.mapError(symmyJobWorkerInvalid));
  const effect = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)({
    ...input.effect,
    intent: resolved,
  }).pipe(Effect.mapError(symmyJobWorkerInvalid));
  yield* input.recordResolvedEffect(effect);
  return { input: { ...input, effect }, intent: resolved };
});

/** The plain command of the effect. */
const resolveCommand = (input: SymmyEffectAdapterInput, intent: SymmyCategoryIntent) =>
  Match.value(intent).pipe(
    Match.tag('CatalogCategoryCreateUnderParent', (pending) =>
      resolveUnderParent(input, pending, 'CatalogCategoryCreate'),
    ),
    Match.tag('CatalogCategoryMoveUnderParent', (pending) => resolveUnderParent(input, pending, 'CatalogCategoryMove')),
    Match.orElse((plain) => Effect.succeed({ input, intent: plain })),
  );

/** What Core hashes for the command, pinned before the call so a resumed effect sends the same one. */
const requestHashOf = Effect.fn('SymmyCategoryAdapters.requestHash')(function* requestHashOf(
  command: CategoryCommand,
  contract: CategoryContract,
  principalId: string,
  tenantId: string,
) {
  const normalizedPayload = yield* Match.value(command).pipe(
    Match.tag('CatalogCategoryCreate', ({ payload }) =>
      Schema.encodeEffect(CreateProductCategoryPayloadSchema)(payload),
    ),
    Match.tag('CatalogCategoryRename', ({ payload }) =>
      Schema.encodeEffect(RenameProductCategoryPayloadSchema)(payload),
    ),
    Match.tag('CatalogCategoryMove', ({ payload }) => Schema.encodeEffect(MoveProductCategoryPayloadSchema)(payload)),
    Match.tag('CatalogCategoryReactivate', ({ payload }) =>
      Schema.encodeEffect(ReactivateProductCategoryPayloadSchema)(payload),
    ),
    Match.exhaustive,
    Effect.mapError(symmyJobWorkerInvalid),
  );
  return computeActionRequestHash({
    actionKey: contract.operation.entrypointKey,
    normalizedPayload,
    owningModuleKey: catalogModule,
    principal: { principalId, tenantId },
    schemaVersion: contract.operation.schemaVersion,
    target: {},
  });
});

/** The issued credential and the options of one owner call. */
const delegate = Effect.fn('SymmyCategoryAdapters.gateway')(function* delegate(
  input: SymmyEffectAdapterInput,
  subject: GatewayDelegationSubject,
  requestCorrelation: string,
  crypto: SecureRandom.SecureRandom['Service'],
) {
  const gateway = yield* acquireDelegatedGatewayContext(
    { audience: catalogAudience, legalEntityScope: 'tenant', requestCorrelation, subject },
    crypto,
  ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
  return {
    credential: gateway.authorization,
    machineContext: 'machineContext' in gateway ? gateway.machineContext : undefined,
    options: {
      baseUrl: gateway.apiBaseUrl,
      compositionRevision: gateway.compositionRevision,
      idempotencyKey: input.effect.ref.effectId,
    },
    requestCorrelation,
  };
});
type Wire = Effect.Success<ReturnType<typeof delegate>>;

const writeGateway = Effect.fn('SymmyCategoryAdapters.writeGateway')(function* writeGateway(
  input: SymmyEffectAdapterInput,
  contract: CategoryContract,
  crypto: SecureRandom.SecureRandom['Service'],
) {
  const { context, originalExecutorPrincipalId } = input;
  // Categories are written by the durable job only.
  if (context === undefined) {
    return yield* symmyJobWorkerInvalid();
  }
  const subject: GatewayDelegationSubject = {
    _tag: 'RegisteredWorkload',
    context,
    declarationKey: contract.declarationKey,
    operationRequirementKey: symmyOwnerOperationRequirementKey('worker', contract.operation.entrypointKey),
  };
  return yield* delegate(
    input,
    originalExecutorPrincipalId === undefined
      ? subject
      : { ...subject, expectedPrincipalId: originalExecutorPrincipalId },
    yield* crypto.uuidV4(),
    crypto,
  );
});

/** A committed command is read back under the credential that recovers exactly that original command. */
const recoveryGateway = Effect.fn('SymmyCategoryAdapters.recoveryGateway')(function* recoveryGateway(
  input: SymmyEffectAdapterInput,
  contract: CategoryContract,
  request: { readonly invocationId: string },
  crypto: SecureRandom.SecureRandom['Service'],
) {
  const { context, originalAuthContextRef, originalExecutorPrincipalId, originalRequestHash } = input;
  if (
    context === undefined ||
    originalAuthContextRef === undefined ||
    originalExecutorPrincipalId === undefined ||
    originalRequestHash === undefined
  ) {
    return yield* symmyJobWorkerUnavailable();
  }
  return yield* delegate(
    input,
    {
      _tag: 'RegisteredRecovery',
      declarationKey: contract.recoveryDeclarationKey,
      operationRequirementKey: symmyOwnerOperationRequirementKey('worker', contract.recoveryEntrypointKey),
      originalActionKey: contract.operation.entrypointKey,
      originalIdempotencyKey: input.effect.ref.effectId,
      originalPrincipalId: originalExecutorPrincipalId,
      originalRequestHash,
      requestHash: computeCanonicalValueHash(request),
      source: { _tag: 'Worker', context },
    },
    yield* crypto.uuidV4(),
    crypto,
  );
});

const send = (command: CategoryCommand, wire: Wire) =>
  Match.value(command).pipe(
    Match.tag('CatalogCategoryCreate', ({ payload }) =>
      executeCreateProductCategoryWithAuthorization(payload, wire.credential, wire.requestCorrelation, wire.options),
    ),
    Match.tag('CatalogCategoryRename', ({ payload }) =>
      executeRenameProductCategoryWithAuthorization(payload, wire.credential, wire.requestCorrelation, wire.options),
    ),
    Match.tag('CatalogCategoryMove', ({ payload }) =>
      executeMoveProductCategoryWithAuthorization(payload, wire.credential, wire.requestCorrelation, wire.options),
    ),
    Match.tag('CatalogCategoryReactivate', ({ payload }) =>
      executeReactivateProductCategoryWithAuthorization(
        payload,
        wire.credential,
        wire.requestCorrelation,
        wire.options,
      ),
    ),
    Match.exhaustive,
  );

const readCommitted = (contract: CategoryContract, request: typeof recoveryRequestSchema.Type, wire: Wire) =>
  Match.value(contract.tag).pipe(
    Match.when('CatalogCategoryCreate', () =>
      executeCreateProductCategoryRecoveryWithAuthorization(
        request,
        wire.credential,
        wire.requestCorrelation,
        wire.options,
      ),
    ),
    Match.when('CatalogCategoryRename', () =>
      executeRenameProductCategoryRecoveryWithAuthorization(
        request,
        wire.credential,
        wire.requestCorrelation,
        wire.options,
      ),
    ),
    Match.when('CatalogCategoryMove', () =>
      executeMoveProductCategoryRecoveryWithAuthorization(
        request,
        wire.credential,
        wire.requestCorrelation,
        wire.options,
      ),
    ),
    Match.when('CatalogCategoryReactivate', () =>
      executeReactivateProductCategoryRecoveryWithAuthorization(
        request,
        wire.credential,
        wire.requestCorrelation,
        wire.options,
      ),
    ),
    Match.exhaustive,
    Effect.mapError(symmyJobWorkerUnavailable),
  );

/** A create names its category for the effects of its children before it counts as settled. */
const settle = Effect.fn('SymmyCategoryAdapters.settle')(function* settle(
  input: SymmyEffectAdapterInput,
  contract: CategoryContract,
  result: CategoryResult,
) {
  if (contract.tag === 'CatalogCategoryCreate') {
    yield* input.recordOwnerReceipt({ _tag: 'CategoryCreated', categoryRef: result.category.categoryRef });
  }
  return changeOutcome(input, result);
});

const recoverCommitted = Effect.fn('SymmyCategoryAdapters.recoverCommitted')(function* recoverCommitted(
  input: SymmyEffectAdapterInput,
  contract: CategoryContract,
  invocationId: string,
  crypto: SecureRandom.SecureRandom['Service'],
) {
  const request = yield* Schema.decodeUnknownEffect(recoveryRequestSchema)({ invocationId }).pipe(
    Effect.mapError(symmyJobWorkerUnavailable),
  );
  const wire = yield* recoveryGateway(input, contract, request, crypto);
  return yield* settle(input, contract, yield* readCommitted(contract, request, wire));
});

const commandFailure = Effect.fn('SymmyCategoryAdapters.commandFailure')(function* commandFailure(
  input: SymmyEffectAdapterInput,
  contract: CategoryContract,
  crypto: SecureRandom.SecureRandom['Service'],
  error: Effect.Error<ReturnType<typeof send>>,
) {
  if (Schema.is(recoveryRequestSchema)(error)) {
    yield* input.recordInvocationId(error.invocationId);
    return yield* recoverCommitted(input, contract, error.invocationId, crypto);
  }
  if (Schema.is(problemStatus)(error)) {
    if (error.status === 401 || error.status === 403) {
      return safeOutcome(input, 'denied');
    }
    // A moved revision, a retired category or parent, and a cycle all conflict with what Catalog holds now.
    if (error.status === 409) {
      return safeOutcome(input, 'conflict');
    }
    if (error.status === 404) {
      return safeOutcome(input, 'unresolved');
    }
    if (error.status === 400 || error.status === 422) {
      return safeOutcome(input, 'invalid');
    }
  }
  return yield* symmyJobWorkerUnavailable(error);
});

/** The plain command the adapter's own operation sends. */
const commandOf = (contract: CategoryContract, intent: SymmyCategoryIntent) =>
  Schema.decodeUnknownEffect(contract.command)(intent).pipe(Effect.mapError(symmyJobWorkerInvalid));

const decodeIntent = (input: SymmyEffectAdapterInput) =>
  Schema.decodeUnknownEffect(SymmyCategoryIntentSchema)(input.effect.intent).pipe(
    Effect.mapError(symmyJobWorkerInvalid),
  );

const keptStatus = {
  CONFLICT: 'conflict',
  UNRESOLVED: 'unresolved',
} as const;

const makeAdapter = (contract: CategoryContract, crypto: SecureRandom.SecureRandom['Service']): SymmyEffectAdapter => {
  const execute = Effect.fn('SymmyCategoryAdapters.execute')(function* execute(
    originalInput: SymmyEffectAdapterInput,
  ): Effect.fn.Return<SymmyExecutionOutcome, SymmyJobWorkerError> {
    const intent = yield* decodeIntent(originalInput);
    if (!originalInput.canExecuteNewEffects) {
      return yield* symmyJobWorkerInvalid();
    }
    // Nothing can be written: the row was decided against what Catalog held when the request arrived.
    const kept = Match.value(intent).pipe(
      Match.tag('CatalogCategoryKeep', ({ verdict }) => Option.some(safeOutcome(originalInput, keptStatus[verdict]))),
      Match.orElse(() => Option.none<SymmyExecutionOutcome>()),
    );
    if (Option.isSome(kept)) {
      return kept.value;
    }
    const resolved = yield* resolveCommand(originalInput, intent);
    const { input } = resolved;
    const command = yield* commandOf(contract, resolved.intent);
    const wire = yield* writeGateway(input, contract, crypto);
    const { machineContext } = wire;
    if (machineContext === undefined) {
      return yield* symmyJobWorkerUnavailable();
    }
    const requestHash = yield* requestHashOf(command, contract, machineContext.principalId, tenantOf(input));
    if (
      (input.originalExecutorPrincipalId !== undefined &&
        input.originalExecutorPrincipalId !== machineContext.principalId) ||
      (input.originalAuthContextRef !== undefined && input.originalAuthContextRef !== machineContext.authContextRef) ||
      (input.originalRequestHash !== undefined && input.originalRequestHash !== requestHash)
    ) {
      return yield* symmyJobWorkerInvalid();
    }
    yield* input.recordOwnerRequest({
      authContextRef: machineContext.authContextRef,
      executorPrincipalId: machineContext.principalId,
      requestHash,
    });
    const pinned = {
      ...input,
      originalAuthContextRef: machineContext.authContextRef,
      originalExecutorPrincipalId: machineContext.principalId,
      originalRequestHash: requestHash,
    };
    const sent = yield* Effect.result(send(command, wire));
    if (Result.isFailure(sent)) {
      return yield* commandFailure(pinned, contract, crypto, sent.failure);
    }
    const result = sent.success;
    // A parked proposal wrote nothing; a command that asks for no proposal never gets one.
    if ('proposalId' in result) {
      return yield* symmyJobWorkerUnavailable();
    }
    const original = yield* input.readOriginalActionInvocation({
      actionKey: contract.operation.entrypointKey,
      idempotencyKey: input.effect.ref.effectId,
      originalPrincipalId: machineContext.principalId,
      requestHash,
    });
    if (Option.isSome(original)) {
      yield* input.recordInvocationId(original.value.actionInvocationId);
    }
    return yield* settle(input, contract, result);
  });

  return {
    execute,
    operation: contract.operation,
    recover: Effect.fn('SymmyCategoryAdapters.recover')(function* recover(
      input: SymmyEffectAdapterInput,
    ): Effect.fn.Return<SymmyOriginalEffectRecovery, SymmyJobWorkerError> {
      const original = yield* readOriginalOwnerAttempt(input);
      if (original.status !== 'committed') {
        return original;
      }
      yield* commandOf(contract, yield* decodeIntent(input));
      if (input.originalInvocationId === undefined) {
        yield* input.recordInvocationId(original.invocationId);
      }
      return { outcome: yield* recoverCommitted(input, contract, original.invocationId, crypto), status: 'settled' };
    }),
  };
};

export class SymmyCategoryAdapters extends Context.Service<
  SymmyCategoryAdapters,
  { readonly adapters: readonly SymmyEffectAdapter[] }
>()('@app/symmy-integration/services/symmy-category-adapters/SymmyCategoryAdapters') {}

export const SymmyCategoryAdaptersLive = Layer.effect(
  SymmyCategoryAdapters,
  Effect.gen(function* makeCategoryAdapters() {
    const crypto = yield* SecureRandom.SecureRandom;
    return { adapters: contracts.map((contract) => makeAdapter(contract, crypto)) };
  }),
);
