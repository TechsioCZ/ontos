import { and, eq, isNull, or, sql } from 'drizzle-orm';
import { actionInvocations } from '../../db/schema.ts';
import { Effect, Option, Schema } from 'effect';

import type { ScopedTransactionExecutor } from '../../db/scoped-transaction.ts';
import type { CoreTransaction } from '../../db/types.ts';
import { defineScopedRoutine } from '../../db/scoped-routine.ts';
import { readVerifiedGatewayWorkload } from '../../auth/system-principal-context-provenance.ts';
import type { OperationalScope } from '../../operations/context.ts';
import { OperationContextUnavailable } from '../../operations/errors.ts';
import { isLiveScopedOperationTransaction, readScopedActionInvocationId } from '../enforcement/workload-admission.ts';

const unavailable = (cause?: unknown) => {
  const error = new OperationContextUnavailable({
    code: 'operation_context_unavailable',
    reason: 'The original admission execution fence is unavailable or cancelled',
  });
  if (cause !== undefined) {
    Object.defineProperty(error, 'cause', { value: cause });
  }
  return error;
};
const ownerModuleKey = 'core.shell';
const routine = (name: string) =>
  defineScopedRoutine({
    name,
    ownerModuleKey,
    parameters: [
      { source: 'tenantId', type: 'uuid' },
      { source: 'input', type: 'uuid' },
    ] as const,
    resultSchema: Schema.Struct({ allowed: Schema.Boolean }),
    routineKey: `core.source-execution.${name.replaceAll('_', '-')}`,
    schema: 'trust',
  });
const openRoutine = routine('open_source_execution_fence');
const openGatedRoutine = defineScopedRoutine({
  name: 'open_source_execution_fence',
  ownerModuleKey,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
  ] as const,
  resultSchema: Schema.Struct({ allowed: Schema.Boolean }),
  routineKey: 'core.source-execution.open-gated-fence',
  schema: 'trust',
});
const cancelRoutine = routine('cancel_source_execution_fence');
const lockRoutine = defineScopedRoutine({
  name: 'lock_source_execution_fence',
  ownerModuleKey,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
  ] as const,
  resultSchema: Schema.Struct({ lock_source_execution_fence: Schema.Boolean }),
  routineKey: 'core.source-execution.require-open',
  schema: 'trust',
});
type ScopedSourceExecutionFenceWitness = Pick<ScopedTransactionExecutor, 'invoke'>;
const uuid = Schema.String.check(Schema.isUUID());
const snapshotRoutine = defineScopedRoutine({
  name: 'read_source_execution_fence',
  ownerModuleKey,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
  ] as const,
  resultSchema: Schema.Struct({
    action_key: Schema.NonEmptyString,
    admission_invocation_id: uuid,
    fence_state: Schema.Literals(['open', 'cancelled']),
    legal_entity_id: uuid.pipe(Schema.OptionFromNullOr, Schema.toEncoded),
    original_principal_id: uuid,
  }),
  routineKey: 'core.source-execution.read-snapshot',
  schema: 'trust',
});

export interface SourceExecutionFenceFact {
  readonly actionKey: string;
  readonly admissionInvocationId: string;
  readonly legalEntityId: Option.Option<string>;
  readonly originalPrincipalId: string;
  readonly state: 'open' | 'cancelled';
}

/** A nonlocking snapshot of a succeeded admission in the exact live operation's Tenant/Legal Entity. It grants no execution authority. */
export const readScopedSourceExecutionFence = Effect.fn('SourceExecutionFence.readSnapshot')(
  function* readScopedSourceExecutionFence(
    transaction: ScopedSourceExecutionFenceWitness,
    originalAdmissionInvocationId: string,
  ) {
    if (!isLiveScopedOperationTransaction(transaction) || !Schema.is(uuid)(originalAdmissionInvocationId)) {
      return yield* unavailable();
    }
    const rows = yield* transaction
      .invoke(snapshotRoutine, [originalAdmissionInvocationId])
      .pipe(Effect.mapError(unavailable));
    if (!isLiveScopedOperationTransaction(transaction) || rows.length > 1) {
      return yield* unavailable();
    }
    return Option.map(Option.fromUndefinedOr(rows[0]), (row): SourceExecutionFenceFact =>
      Object.freeze({
        actionKey: row.action_key,
        admissionInvocationId: row.admission_invocation_id,
        legalEntityId: row.legal_entity_id === null ? Option.none() : Option.some(row.legal_entity_id),
        originalPrincipalId: row.original_principal_id,
        state: row.fence_state,
      }),
    );
  },
);

/** The one succeeded invocation, with a committed result, that this fence stands for. */
const admissionReceipt = (transaction: Pick<ScopedTransactionExecutor, 'scope'>, fence: SourceExecutionFenceFact) =>
  and(
    eq(actionInvocations.tenantId, transaction.scope.tenantId),
    eq(actionInvocations.actionInvocationId, fence.admissionInvocationId),
    eq(actionInvocations.actionKey, fence.actionKey),
    eq(actionInvocations.principalId, fence.originalPrincipalId),
    Option.isSome(fence.legalEntityId)
      ? eq(actionInvocations.legalEntityId, fence.legalEntityId.value)
      : isNull(actionInvocations.legalEntityId),
    eq(actionInvocations.status, 'succeeded'),
    sql`${actionInvocations.committedReplyJson}->>'kind' = 'result'`,
  );

/** The native admission accepted this exact preparation, not merely a concurrent attempt at the same invocation.
 * A cancelled fence is still historical proof. This never grants authority to execute or to process a new use. */
export const readScopedPreparedSourceExecutionFence = Effect.fn('SourceExecutionFence.readPreparedSnapshot')(
  function* readPrepared(
    transaction: ScopedTransactionExecutor,
    invocationId: string,
    preparationId: string,
    bindingCommitment: string,
  ) {
    const fence = yield* readScopedSourceExecutionFence(transaction, invocationId);
    if (Option.isNone(fence)) {
      return fence;
    }
    const [receipt] = yield* transaction
      .select({ id: actionInvocations.actionInvocationId })
      .from(actionInvocations)
      .where(
        and(
          admissionReceipt(transaction, fence.value),
          sql`${actionInvocations.committedReplyJson}->'encoded'->>'sourcePreparationId' = ${preparationId} and ${actionInvocations.committedReplyJson}->'encoded'->'sourceBindingCommitments' @> to_jsonb(array[${bindingCommitment}::text])`,
        ),
      )
      .limit(1)
      .pipe(Effect.mapError(unavailable));
    if (!isLiveScopedOperationTransaction(transaction)) {
      return yield* unavailable();
    }
    return receipt === undefined ? Option.none<SourceExecutionFenceFact>() : fence;
  },
);

export interface PreparedSourceExecutionProof {
  readonly bindingCommitment: string;
  readonly invocationId: string;
  readonly originalPrincipalId: string;
  readonly preparationId: string;
}
interface PreparedAdmissionReceipt {
  readonly commitments: ReadonlySet<unknown>;
  readonly fence: SourceExecutionFenceFact;
  readonly preparationId: string | null;
}

/**
 * For each history of alternative proofs, in the order given, the fence of the first one its native admission accepted:
 * the same proof as `readScopedPreparedSourceExecutionFence`, for the named Action in this transaction's Legal Entity.
 * Each distinct invocation is fenced once and its receipt read once, however many proofs name it. A history advances to
 * an older invocation only when its newer ones proved nothing, so a long proven history costs its newest receipt alone.
 */
export const readScopedPreparedSourceExecutionFences = Effect.fn('SourceExecutionFence.readPreparedSnapshots')(
  function* readPreparedSet(
    transaction: ScopedTransactionExecutor,
    actionKey: string,
    histories: readonly (readonly PreparedSourceExecutionProof[])[],
  ) {
    const observed = new Map<string, Option.Option<PreparedAdmissionReceipt>>();
    const proves = (receipt: Option.Option<PreparedAdmissionReceipt>, proof: PreparedSourceExecutionProof) =>
      Option.exists(
        receipt,
        ({ commitments, fence, preparationId }) =>
          fence.originalPrincipalId === proof.originalPrincipalId &&
          preparationId === proof.preparationId &&
          commitments.has(proof.bindingCommitment),
      );
    /** Drops the leading proofs already refuted; what remains starts with a proven or a not yet observed one. */
    const advance = (history: readonly PreparedSourceExecutionProof[]) => {
      const next = history.findIndex((proof) => {
        const receipt = observed.get(proof.invocationId);
        return receipt === undefined || proves(receipt, proof);
      });
      return next === -1 ? [] : history.slice(next);
    };
    const unobserved = (remaining: readonly (readonly PreparedSourceExecutionProof[])[]) => [
      ...new Set(
        remaining.flatMap(([proof]) =>
          proof === undefined || observed.has(proof.invocationId) ? [] : [proof.invocationId],
        ),
      ),
    ];
    const observe = Effect.fnUntraced(function* observeReceipts(invocationIds: readonly string[]) {
      const fences = yield* Effect.forEach(
        invocationIds,
        (invocationId) => readScopedSourceExecutionFence(transaction, invocationId),
        { concurrency: 1 },
      );
      const admitted = fences.flatMap((fence, index) => {
        const invocationId = invocationIds[index];
        return invocationId !== undefined &&
          Option.isSome(fence) &&
          fence.value.actionKey === actionKey &&
          Option.getOrUndefined(fence.value.legalEntityId) === transaction.scope.legalEntityId
          ? [{ fence: fence.value, invocationId }]
          : [];
      });
      const rows =
        admitted.length === 0
          ? []
          : yield* transaction
              .select({
                commitments: sql<unknown>`${actionInvocations.committedReplyJson}->'encoded'->'sourceBindingCommitments'`,
                id: actionInvocations.actionInvocationId,
                preparationId: sql<
                  string | null
                >`${actionInvocations.committedReplyJson}->'encoded'->>'sourcePreparationId'`,
              })
              .from(actionInvocations)
              .where(or(...admitted.map(({ fence }) => admissionReceipt(transaction, fence))))
              .pipe(Effect.mapError(unavailable));
      if (!isLiveScopedOperationTransaction(transaction)) {
        return yield* unavailable();
      }
      const receipts = new Map(rows.map((row) => [row.id, row]));
      for (const invocationId of invocationIds) {
        observed.set(invocationId, Option.none());
      }
      for (const { fence, invocationId } of admitted) {
        const receipt = receipts.get(fence.admissionInvocationId);
        if (receipt !== undefined) {
          observed.set(
            invocationId,
            Option.some({
              commitments: new Set<unknown>(Array.isArray(receipt.commitments) ? receipt.commitments : []),
              fence,
              preparationId: receipt.preparationId,
            }),
          );
        }
      }
      return yield* Effect.void;
    });
    const settle = (
      pending: readonly (readonly PreparedSourceExecutionProof[])[],
    ): Effect.Effect<readonly (readonly PreparedSourceExecutionProof[])[], OperationContextUnavailable> => {
      const remaining = pending.map((history) => advance(history));
      const invocationIds = unobserved(remaining);
      return invocationIds.length === 0
        ? Effect.succeed(remaining)
        : observe(invocationIds).pipe(Effect.flatMap(() => settle(remaining)));
    };
    const settled = yield* settle(histories);
    return settled.map(([proof]) =>
      proof === undefined
        ? Option.none<SourceExecutionFenceFact>()
        : (observed.get(proof.invocationId) ?? Option.none<PreparedAdmissionReceipt>()).pipe(
            Option.map(({ fence }) => fence),
          ),
    );
  },
);

/** Factual current-open check within the exact live owner Read/Action transaction; the SHARE lock lasts through commit. */
export const requireScopedSourceExecutionFenceOpen = Effect.fn('SourceExecutionFence.requireOpen')(
  function* requireScopedSourceExecutionFenceOpen(
    transaction: ScopedSourceExecutionFenceWitness,
    originalAdmissionInvocationId: string,
  ) {
    if (
      !isLiveScopedOperationTransaction(transaction) ||
      !Schema.is(Schema.String.check(Schema.isUUID()))(originalAdmissionInvocationId)
    ) {
      return yield* unavailable();
    }
    const rows = yield* transaction
      .invoke(lockRoutine, [originalAdmissionInvocationId])
      .pipe(Effect.mapError(unavailable));
    if (rows.length !== 1 || rows[0]?.lock_source_execution_fence !== true) {
      return yield* unavailable();
    }
    return yield* Effect.void;
  },
);

/** Must join the live native admission Action transaction and can only open that exact invocation. */
export const openScopedSourceExecutionFence = Effect.fn('SourceExecutionFence.open')(
  function* openScopedSourceExecutionFence(
    transaction: ScopedTransactionExecutor,
    originalAdmissionInvocationId: string,
    gate?: { readonly gateId: string; readonly mappingVersion: string; readonly revision: string },
  ) {
    if (
      readScopedActionInvocationId(transaction) !== originalAdmissionInvocationId ||
      !Schema.is(Schema.String.check(Schema.isUUID()))(originalAdmissionInvocationId)
    ) {
      return yield* unavailable();
    }
    const rows = yield* (
      gate === undefined
        ? transaction.invoke(openRoutine, [originalAdmissionInvocationId])
        : transaction.invoke(openGatedRoutine, [
            originalAdmissionInvocationId,
            gate.gateId,
            gate.revision,
            gate.mappingVersion,
          ])
    ).pipe(Effect.mapError(unavailable));
    if (rows.length !== 1 || rows[0]?.allowed !== true) {
      return yield* unavailable();
    }
    return yield* Effect.void;
  },
);

/** Cancels before source purge, waiting for all owner transactions already holding the fence. */
export const cancelScopedSourceExecutionFence = Effect.fn('SourceExecutionFence.cancel')(
  function* cancelScopedSourceExecutionFence(
    transaction: ScopedTransactionExecutor,
    originalAdmissionInvocationId: string,
  ) {
    if (
      readScopedActionInvocationId(transaction) === undefined ||
      !Schema.is(Schema.String.check(Schema.isUUID()))(originalAdmissionInvocationId)
    ) {
      return yield* unavailable();
    }
    const rows = yield* transaction
      .invoke(cancelRoutine, [originalAdmissionInvocationId])
      .pipe(Effect.mapError(unavailable));
    if (rows.length !== 1 || rows[0]?.allowed !== true) {
      return yield* unavailable();
    }
    return yield* Effect.void;
  },
);

/** Core-private: SHARE is held by the native owner transaction until commit, including handler work. */
export const lockRegisteredSourceExecutionFence = Effect.fn('SourceExecutionFence.lock')(
  function* lockRegisteredSourceExecutionFence(transaction: Pick<CoreTransaction, 'execute'>, scope: OperationalScope) {
    const workload = readVerifiedGatewayWorkload(scope);
    if (workload === undefined || workload.recovery !== undefined) {
      return yield* Effect.void;
    }
    const rows = yield* transaction
      .execute<{ readonly allowed: boolean }>(
        sql`select trust.lock_source_execution_fence(${scope.tenantId}::uuid, ${workload.admissionInvocationId}::uuid) as allowed`,
        'objects',
      )
      .pipe(Effect.mapError(unavailable));
    if (rows.length !== 1 || rows[0]?.allowed !== true) {
      return yield* unavailable();
    }
    return yield* Effect.void;
  },
);
