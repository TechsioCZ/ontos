import { readVerifiedGatewayRecovery } from '../auth/system-principal-context-provenance.ts';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { and, eq, gte, inArray, isNull, sql } from 'drizzle-orm';
import { EffectDrizzleQueryError } from 'drizzle-orm/effect-core';
import { Cause, Context, DateTime, Effect, Layer, Option, Predicate, Result, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Hex } from 'effect/encoding';
import { isSqlError } from 'effect/sql/SqlError';
import type { SqlError } from 'effect/sql/SqlError';

import type { ActionInvocationStatus } from '../db/schema.ts';
import {
  actionInvocations,
  auditEvents,
  dataAccessEvents,
  domainEvents,
  outboxMessages,
  tenants,
} from '../db/schema.ts';
import type { CoreDatabaseExecutor, CoreTransaction } from '../db/types.ts';
import type { ActionTransportMetadata, TrustedPrincipalContext } from './context.ts';
import type { ActionAuditProfile } from './definition.ts';
import {
  ActionAlreadyCommitted,
  ActionInvocationNotFound,
  ActionInvocationPersistenceError,
  ActionInvocationStateError,
  createActionInvocationPersistenceErrorWithCause,
  getActionInvocationPersistenceErrorCause,
} from './errors.ts';
import type { ActionEvidenceSnapshot } from './events.ts';
import { OperationContextUnavailable } from '../operations/operation-context-unavailable.ts';
import { ReadEvidencePersistenceError } from '../reads/read-evidence-persistence-error.ts';
import {
  ActionTransactionError,
  createActionTransactionErrorWithCause,
  getActionTransactionErrorCause,
} from './transaction-error.ts';

const withOptionalProperty = <Base extends object, Key extends PropertyKey, Value, Trailing extends object>(
  base: Base,
  condition: boolean,
  key: Key,
  value: Value,
  trailing: Trailing,
) => (condition ? { ...base, [key]: value, ...trailing } : { ...base, ...trailing });

export interface ActionRequestHashInput {
  readonly actionKey: string;
  readonly normalizedPayload: unknown;
  readonly owningModuleKey: string;
  readonly principal: Pick<TrustedPrincipalContext, 'legalEntityId' | 'principalId' | 'tenantId'>;
  readonly schemaVersion: string;
  readonly target: Pick<ActionTransportMetadata, 'targetModuleKey' | 'targetResourceId' | 'targetResourceType'>;
}

type CanonicalValue =
  | readonly ['array', readonly CanonicalValue[]]
  | readonly ['bigint', string]
  | readonly ['boolean', boolean]
  | readonly ['date', string]
  | readonly ['dateTimeUtc', string]
  | readonly ['null']
  | readonly ['number', string]
  | readonly ['object', readonly (readonly [string, CanonicalValue])[]]
  | readonly ['string', string]
  | readonly ['undefined'];

const CanonicalValueError = Schema.TaggedError<unknown>()('CanonicalValueError', {
  reason: Schema.String,
});

const RepositoryInvariantError = Schema.TaggedError<unknown>()('RepositoryInvariantError', {
  reason: Schema.String,
});

const canonicalValueCodec = Schema.fromJsonString(Schema.Any);

const encodeCanonicalValue = (value: CanonicalValue): string =>
  Result.getOrThrow(Schema.encodeResult(canonicalValueCodec)(value));

const compareCodeUnits = (left: string, right: string): number => {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
};

const normalizeObjectForHash = <Value extends object>(
  value: Value,
  seen: WeakSet<object>,
  normalize: <Item>(value: Item, seen: WeakSet<object>) => CanonicalValue,
): CanonicalValue => {
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      throw new CanonicalValueError({
        reason: 'Action payloads must not contain cyclic values',
      });
    }
    seen.add(value);
    const normalized = value.map((item) => normalize(item, seen));
    seen.delete(value);
    return ['array', normalized];
  }
  if (seen.has(value)) {
    throw new CanonicalValueError({
      reason: 'Action payloads must not contain cyclic values',
    });
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new CanonicalValueError({
      reason: 'Action payloads must contain only canonical data values',
    });
  }
  seen.add(value);
  const entries = Object.entries(value)
    .toSorted(([left], [right]) => compareCodeUnits(left, right))
    .map(([key, item]) => [key, normalize(item, seen)] as const);
  seen.delete(value);
  return ['object', entries];
};

const normalizeNumberForHash = (value: number): CanonicalValue => [
  'number',
  Object.is(value, -0) ? '-0' : String(value),
];

const normalizeForHash = <Value>(value: Value, seen: WeakSet<object>): CanonicalValue => {
  if (value === undefined) {
    return ['undefined'];
  }
  if (value === null) {
    return ['null'];
  }
  if (Predicate.isBoolean(value)) {
    return ['boolean', value];
  }
  if (Predicate.isString(value)) {
    return ['string', value];
  }
  if (Predicate.isNumber(value)) {
    return normalizeNumberForHash(value);
  }
  if (Predicate.isBigInt(value)) {
    return ['bigint', value.toString(10)];
  }
  if (DateTime.isDateTime(value) && DateTime.isUtc(value)) {
    return ['dateTimeUtc', DateTime.formatIso(value)];
  }
  if (Predicate.isDate(value)) {
    return ['date', value.toISOString()];
  }
  if (Predicate.isObjectKeyword(value)) {
    return normalizeObjectForHash(value, seen, normalizeForHash);
  }
  const unsupportedKind = Predicate.isFunction(value) ? 'function' : 'symbol';
  throw new CanonicalValueError({
    reason: `Action payloads cannot contain ${unsupportedKind} values`,
  });
};

const markInvocationRejected = Effect.fnUntraced(function* markInvocationRejected(
  transaction: CoreTransaction,
  actionInvocationId: string,
) {
  const completedAt = yield* DateTime.nowAsDate;
  const rejected = yield* transaction
    .update(actionInvocations)
    .set({ completedAt, status: 'rejected' })
    .where(
      and(
        eq(actionInvocations.actionInvocationId, actionInvocationId),
        eq(actionInvocations.status, 'received'),
        isNull(actionInvocations.completedAt),
      ),
    )
    .returning({ actionInvocationId: actionInvocations.actionInvocationId });
  if (rejected.length !== 1) {
    return yield* new RepositoryInvariantError({
      reason: 'The Action invocation could not be marked rejected',
    });
  }
  return yield* Effect.void;
});

export const computeActionRequestHash = (input: ActionRequestHashInput): string => {
  const canonicalEnvelope = normalizeForHash(
    {
      actionKey: input.actionKey,
      normalizedPayload: input.normalizedPayload,
      owningModuleKey: input.owningModuleKey,
      principal: {
        legalEntityId: input.principal.legalEntityId,
        principalId: input.principal.principalId,
        tenantId: input.principal.tenantId,
      },
      schemaVersion: input.schemaVersion,
      target: input.target,
    },
    new WeakSet(),
  );

  return Hex.encode(sha256(utf8ToBytes(encodeCanonicalValue(canonicalEnvelope))));
};

export const computeCanonicalValueHash = <Value>(value?: Value): string =>
  Hex.encode(sha256(utf8ToBytes(encodeCanonicalValue(normalizeForHash(value, new WeakSet())))));

export interface PrepareActionInvocationInput {
  readonly actionKey: string;
  readonly idempotencyKey: string | undefined;
  readonly principal: TrustedPrincipalContext;
  readonly requestHash: string;
  readonly transport: ActionTransportMetadata;
}

/** One invocation of the principal: by its identifier, or by the idempotency identity its Action recorded it under. */
type ResolveActionInvocationInput = {
  readonly legalEntityScope?: 'required' | undefined;
  readonly principal: TrustedPrincipalContext;
} & (
  | { readonly expectedActionKey?: string | undefined; readonly invocationId: string }
  | { readonly expectedActionKey: string; readonly idempotencyKey: string }
);

export interface ActionInvocationRecord {
  readonly actionInvocationId: string;
  readonly completedAt: Date | null;
  readonly requestHash: string;
  readonly status: ActionInvocationStatus;
  /** The target recorded with the invocation; its request hash covers it. */
  readonly targetModuleKey?: string | null;
  readonly targetResourceId?: string | null;
  readonly targetResourceType?: string | null;
}

/** The recorded reason a terminal `rejected` invocation was refused. */
export type ActionRecordedRejection =
  | { readonly stage: 'authz' }
  | { readonly policyReasonCode: string; readonly stage: 'policy' };

export interface ActionPolicyEvidence {
  readonly owningModuleKey?: string;
  readonly policyKey: string;
  readonly scope: 'global' | 'microvertical';
}

export interface FinalizeActionPolicyDenialInput {
  readonly actionInvocationId: string;
  readonly actionKey: string;
  readonly auditProfile: ActionAuditProfile;
  readonly deniedAuditEvidence?: Readonly<Record<string, Schema.Schema.Type<typeof Schema.Json>>>;
  readonly policy: ActionPolicyEvidence;
  readonly principal: TrustedPrincipalContext;
  readonly reasonCode: string;
  readonly transport: ActionTransportMetadata;
}

/** The reply a succeeded invocation saved: its encoded result or its committed domain rejection. */
type ActionCommittedReplyJson = NonNullable<(typeof actionInvocations.$inferSelect)['committedReplyJson']>;

export interface FlushActionSuccessInput {
  readonly actionInvocationId: string;
  readonly actionKey: string;
  readonly allowedPolicies: readonly ActionPolicyEvidence[];
  readonly auditProfile: ActionAuditProfile;
  /**
   * Saved by the same UPDATE that marks the invocation succeeded, so it commits with it or not at all.
   * `null` for an invocation without an idempotency key: nothing can ever replay it.
   */
  readonly committedReply: ActionCommittedReplyJson | null;
  readonly evidence: ActionEvidenceSnapshot;
  readonly principal: TrustedPrincipalContext;
  readonly resultHash: string;
  readonly transport: ActionTransportMetadata;
}

/**
 * Exactly the invocation a same-key retry already resolved and hash-verified. Every field is matched
 * again in SQL, so a saved reply leaves its tenant, principal and request only for that same request.
 */
export interface LoadActionCommittedReplyInput {
  readonly actionInvocationId: string;
  /** The earliest completion time whose reply is still answered (the recovery window's start). */
  readonly committedSince: Date;
  readonly principal: Pick<TrustedPrincipalContext, 'principalId' | 'tenantId'>;
  readonly requestHash: string;
}

export interface RejectPermissionDeniedInput {
  readonly actionInvocationId: string;
  readonly actionKey: string;
  readonly auditProfile: ActionAuditProfile;
  readonly deniedAuditEvidence?: Readonly<Record<string, Schema.Schema.Type<typeof Schema.Json>>>;
  readonly principal: TrustedPrincipalContext;
  readonly transport: ActionTransportMetadata;
}

type ActionInvocationStateExecutor = Pick<CoreDatabaseExecutor, 'select' | 'update'>;

/**
 * Opens a transaction that installs the invocation's trusted database scope before its body runs.
 * Invocation evidence is written only inside it, so tenant-bound row-level security on
 * `core.action_invocations` and `core.audit_events` admits the request role's own tenant alone.
 */
export interface ActionInvocationScopeExecutor {
  readonly transaction: <A, E, R>(
    body: (transaction: CoreTransaction) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | OperationContextUnavailable | SqlError, R>;
}

export interface ActionRepositoryService {
  readonly createOrResolveInvocation: (
    executor: ActionInvocationScopeExecutor,
    input: PrepareActionInvocationInput,
  ) => Effect.Effect<ActionInvocationRecord, ActionInvocationPersistenceError>;
  /**
   * Records a Policy denial on the still-open invocation. One a concurrent same-key attempt committed
   * while the Policies ran is not rejected: it fails with ActionAlreadyCommitted, so the request takes
   * the replay path instead.
   */
  readonly finalizePolicyDenial: (
    executor: ActionInvocationScopeExecutor,
    input: FinalizeActionPolicyDenialInput,
  ) => Effect.Effect<Option.Option<ActionRecordedRejection>, ActionAlreadyCommitted | ActionInvocationPersistenceError>;
  readonly flushSuccess: (
    transaction: CoreTransaction,
    input: FlushActionSuccessInput,
  ) => Effect.Effect<void, ActionTransactionError>;
  readonly loadCommittedReply: (
    executor: Pick<CoreDatabaseExecutor, 'select'>,
    input: LoadActionCommittedReplyInput,
  ) => Effect.Effect<Option.Option<ActionCommittedReplyJson>, ActionInvocationPersistenceError>;
  readonly loadRecordedRejection: (
    executor: Pick<CoreDatabaseExecutor, 'select'>,
    invocationId: string,
  ) => Effect.Effect<Option.Option<ActionRecordedRejection>, ActionInvocationPersistenceError>;
  readonly lockInvocation: (
    transaction: CoreTransaction,
    invocationId: string,
  ) => Effect.Effect<ActionInvocationRecord, ActionInvocationPersistenceError>;
  /**
   * Records a permission denial on the still-open invocation. One a concurrent same-key attempt
   * committed meanwhile is not rejected: it fails with ActionAlreadyCommitted, as a Policy denial does.
   */
  readonly rejectPermissionDenied: (
    executor: ActionInvocationScopeExecutor,
    input: RejectPermissionDeniedInput,
  ) => Effect.Effect<
    Option.Option<ActionRecordedRejection>,
    ActionAlreadyCommitted | ActionInvocationPersistenceError | ActionInvocationStateError | ActionTransactionError
  >;
  readonly resolveInvocation: (
    executor: ActionInvocationScopeExecutor,
    input: ResolveActionInvocationInput,
  ) => Effect.Effect<ActionInvocationRecord, ActionInvocationNotFound | ActionInvocationPersistenceError>;
  readonly transitionInvocationToRunning: (
    executor: ActionInvocationStateExecutor,
    invocationId: string,
  ) => Effect.Effect<ActionInvocationRecord, ActionInvocationPersistenceError>;
}

const invocationSelection = {
  actionInvocationId: actionInvocations.actionInvocationId,
  completedAt: actionInvocations.completedAt,
  requestHash: actionInvocations.requestHash,
  status: actionInvocations.status,
  targetModuleKey: actionInvocations.targetModuleKey,
  targetResourceId: actionInvocations.targetResourceId,
  targetResourceType: actionInvocations.targetResourceType,
} as const;

const persistenceFailure = <FailureCause>(reason: string, cause?: FailureCause) =>
  createActionInvocationPersistenceErrorWithCause(
    {
      code: 'action_invocation_persistence_failed',
      reason,
    },
    cause,
  );

/**
 * Bridge used by the transaction boundary to preserve the original defect.
 *
 * @internal
 */
export const getActionInvocationPersistenceFailureCause = (
  failure: ActionInvocationPersistenceError,
): Cause.Cause<never> | undefined => getActionInvocationPersistenceErrorCause(failure);

/**
 * Logs the privately retained persistence defect.
 *
 * @internal
 */
export const logActionInvocationPersistenceFailureCause = (
  failure: ActionInvocationPersistenceError,
  annotations: Readonly<Record<string, string>>,
): Effect.Effect<void> => {
  const cause = getActionInvocationPersistenceErrorCause(failure);
  return cause === undefined
    ? Effect.void
    : Effect.annotateLogs(Effect.logError('Unexpected Action invocation persistence failure', cause), annotations);
};

const transactionFailure = <FailureCause>(reason: string, cause?: FailureCause) =>
  createActionTransactionErrorWithCause(
    {
      code: 'action_transaction_failed',
      reason,
    },
    cause,
  );

/**
 * Bridge used by the transaction boundary to preserve the original defect.
 *
 * @internal
 */
export const getActionTransactionFailureCause = (failure: ActionTransactionError): Cause.Cause<never> | undefined =>
  getActionTransactionErrorCause(failure);

/**
 * Logs the privately retained transaction defect.
 *
 * @internal
 */
export const logActionTransactionFailureCause = (
  failure: ActionTransactionError,
  message: string,
  annotations: Readonly<Record<string, string>>,
): Effect.Effect<void> => {
  const cause = getActionTransactionErrorCause(failure);
  return cause === undefined ? Effect.void : Effect.annotateLogs(Effect.logError(message, cause), annotations);
};

/** Loads the invocation an idempotent retry of `input` already recorded, if any. */
const resolveIdempotentInvocation = (
  transaction: CoreTransaction,
  input: PrepareActionInvocationInput,
  idempotencyKey: string,
  failureReason: string,
) =>
  transaction
    .select(invocationSelection)
    .from(actionInvocations)
    .where(
      and(
        eq(actionInvocations.tenantId, input.principal.tenantId),
        eq(actionInvocations.actionKey, input.actionKey),
        eq(actionInvocations.principalId, input.principal.principalId),
        eq(actionInvocations.idempotencyKey, idempotencyKey),
      ),
    )
    .limit(1)
    .pipe(Effect.mapError((cause) => persistenceFailure(failureReason, cause)));

const isPromotedSqlFailure = Schema.is(
  Schema.Union([
    EffectDrizzleQueryError,
    ActionInvocationPersistenceError,
    ActionTransactionError,
    OperationContextUnavailable,
    ReadEvidencePersistenceError,
  ]),
);

/**
 * Effect promotes the body's typed failure to a defect when SQL settlement also defects. Recover
 * the settlement SqlError only when every defect is SQL or a structurally verified owner-mapped
 * persistence failure from a transaction body (including installation of its operational scope).
 * An unrelated defect or interruption keeps the complete cause in its original channel.
 */
export const recoverSqlTransactionError = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | SqlError, R> =>
  effect.pipe(
    Effect.catchCause((cause): Effect.Effect<never, E | SqlError> => {
      let settlementError: SqlError | undefined;
      for (const reason of cause.reasons) {
        if (Cause.isInterruptReason(reason)) {
          return Effect.failCause(cause);
        }
        if (Cause.isDieReason(reason)) {
          if (isSqlError(reason.defect)) {
            settlementError = reason.defect;
          } else if (!isPromotedSqlFailure(reason.defect)) {
            return Effect.failCause(cause);
          }
        }
      }
      return settlementError === undefined ? Effect.failCause(cause) : Effect.fail(settlementError);
    }),
  );

/** Without a selected Legal Entity a pinned resolution matches nothing. */
const selectedLegalEntityInvocation = ({ legalEntityId }: TrustedPrincipalContext) =>
  legalEntityId === undefined ? sql`false` : eq(actionInvocations.legalEntityId, legalEntityId);

const resolveInvocation: ActionRepositoryService['resolveInvocation'] = (executor, input) => {
  const failureReason = 'Unable to resolve the Action invocation commit state';
  const recovery = readVerifiedGatewayRecovery(input.principal);
  // A recovery authority names one exact invocation, so it never looks one up by key.
  if (
    recovery !== undefined &&
    (!('invocationId' in input) || input.invocationId !== recovery.originalActionInvocationId)
  ) {
    return Effect.fail(
      new ActionInvocationNotFound({
        code: 'action_invocation_not_found',
        reason: 'The Action invocation does not match the exact recovery authority',
      }),
    );
  }
  return executor
    .transaction((transaction) => {
      const query = transaction
        .select(invocationSelection)
        .from(actionInvocations)
        .where(
          and(
            'invocationId' in input
              ? eq(actionInvocations.actionInvocationId, input.invocationId)
              : eq(actionInvocations.idempotencyKey, input.idempotencyKey),
            input.expectedActionKey === undefined
              ? undefined
              : eq(actionInvocations.actionKey, input.expectedActionKey),
            eq(actionInvocations.tenantId, input.principal.tenantId),
            input.legalEntityScope === 'required' ? selectedLegalEntityInvocation(input.principal) : undefined,
            eq(actionInvocations.principalId, recovery?.originalPrincipalId ?? input.principal.principalId),
            ...(recovery === undefined
              ? []
              : [
                  eq(actionInvocations.actionKey, recovery.originalActionKey),
                  eq(actionInvocations.requestHash, recovery.originalRequestHash),
                  eq(actionInvocations.idempotencyKey, recovery.originalIdempotencyKey),
                  eq(actionInvocations.authContextRef, recovery.originalAuthContextRef),
                ]),
          ),
        )
        .limit(1);
      // A lookup by key only reads: locking the row would make a caller polling for its own change wait behind it.
      return (recovery === undefined && 'invocationId' in input ? query.for('update') : query).pipe(
        Effect.mapError((cause) => persistenceFailure(failureReason, cause)),
        Effect.flatMap(([invocation]) =>
          invocation === undefined
            ? Effect.fail(
                new ActionInvocationNotFound({
                  code: 'action_invocation_not_found',
                  reason: 'The Action invocation does not exist in this principal scope',
                }),
              )
            : Effect.succeed(invocation),
        ),
      );
    })
    .pipe(
      recoverSqlTransactionError,
      Effect.catchTags({
        OperationContextUnavailable: (failure) => Effect.fail(persistenceFailure(failureReason, failure)),
        SqlError: (failure) => Effect.fail(persistenceFailure(failureReason, failure)),
      }),
    );
};

export const makeActionRepository = (crypto: SecureRandom.SecureRandom['Service']): ActionRepositoryService => {
  const createOrResolveInvocation: ActionRepositoryService['createOrResolveInvocation'] = Effect.fn(
    'makeActionRepository.createOrResolveInvocation',
  )(function* createOrResolveInvocationEffect(
    executor: ActionInvocationScopeExecutor,
    input: PrepareActionInvocationInput,
  ) {
    const failureReason = 'Unable to create or resolve the Action invocation';
    const transactionBody = Effect.fn('createOrResolveInvocation.transactionBody')(function* createOrResolveTransaction(
      transaction: CoreTransaction,
    ) {
      const { idempotencyKey } = input;
      if (idempotencyKey !== undefined) {
        const [existing] = yield* resolveIdempotentInvocation(transaction, input, idempotencyKey, failureReason);
        if (existing !== undefined) {
          return existing;
        }
      }

      const inserted = yield* transaction
        .insert(actionInvocations)
        .values({
          actionKey: input.actionKey,
          authBindingId: input.principal.authBindingId,
          authContextRef: input.principal.authContextRef,
          authMethod: input.principal.authMethod,
          correlationId: input.transport.correlationId,
          idempotencyKey: input.idempotencyKey,
          impersonatedByPrincipalId: input.principal.impersonatedByPrincipalId,
          legalEntityId: input.principal.legalEntityId,
          principalId: input.principal.principalId,
          requestHash: input.requestHash,
          status: 'received',
          targetModuleKey: input.transport.targetModuleKey,
          targetResourceId: input.transport.targetResourceId,
          targetResourceType: input.transport.targetResourceType,
          tenantId: input.principal.tenantId,
          traceId: input.transport.traceId,
        })
        .onConflictDoNothing()
        .returning(invocationSelection)
        .pipe(Effect.mapError((cause) => persistenceFailure(failureReason, cause)));

      const [created] = inserted;
      if (created !== undefined) {
        return created;
      }

      if (idempotencyKey === undefined) {
        return yield* persistenceFailure(
          failureReason,
          new RepositoryInvariantError({
            reason: 'A non-idempotent invocation insert unexpectedly conflicted',
          }),
        );
      }

      const existing = yield* resolveIdempotentInvocation(transaction, input, idempotencyKey, failureReason);

      const [resolved] = existing;
      if (resolved === undefined) {
        return yield* persistenceFailure(
          failureReason,
          new RepositoryInvariantError({
            reason: 'The conflicting Action invocation could not be resolved',
          }),
        );
      }
      return resolved;
    });

    return yield* executor.transaction(transactionBody).pipe(
      recoverSqlTransactionError,
      Effect.catchTags({
        OperationContextUnavailable: (failure) => Effect.fail(persistenceFailure(failureReason, failure)),
        SqlError: (failure) => Effect.fail(persistenceFailure(failureReason, failure)),
      }),
    );
  });

  const lockInvocation: ActionRepositoryService['lockInvocation'] = Effect.fn('makeActionRepository.lockInvocation')(
    function* lockInvocationEffect(transaction: CoreTransaction, invocationId: string) {
      const failureReason = 'Unable to lock the Action invocation';
      const rows = yield* transaction
        .select(invocationSelection)
        .from(actionInvocations)
        .where(eq(actionInvocations.actionInvocationId, invocationId))
        .for('update')
        .limit(1)
        .pipe(Effect.mapError((cause) => persistenceFailure(failureReason, cause)));
      const [invocation] = rows;
      if (invocation === undefined) {
        return yield* persistenceFailure(
          failureReason,
          new RepositoryInvariantError({
            reason: 'The Action invocation no longer exists',
          }),
        );
      }
      return invocation;
    },
  );

  // The `action.rejected` Audit Event commits atomically with the `rejected` status, so any reader
  // that observed that status can read the recorded rejection reason without another lock.
  const loadRecordedRejection: ActionRepositoryService['loadRecordedRejection'] = Effect.fn(
    'makeActionRepository.loadRecordedRejection',
  )(function* loadRecordedRejectionEffect(executor: Pick<CoreDatabaseExecutor, 'select'>, invocationId: string) {
    const rows = yield* executor
      .select({ outcomeCode: auditEvents.outcomeCode, outcomeStage: auditEvents.outcomeStage })
      .from(auditEvents)
      .where(and(eq(auditEvents.actionInvocationId, invocationId), eq(auditEvents.eventType, 'action.rejected')))
      .limit(1)
      .pipe(Effect.mapError((cause) => persistenceFailure('Unable to load the recorded Action rejection', cause)));
    const [rejection] = rows;
    if (rejection?.outcomeStage === 'authz') {
      return Option.some<ActionRecordedRejection>({ stage: 'authz' });
    }
    if (rejection?.outcomeStage === 'policy') {
      return Option.some<ActionRecordedRejection>({ policyReasonCode: rejection.outcomeCode, stage: 'policy' });
    }
    return Option.none();
  });

  // The saved reply is read only after the caller resolved this invocation through the idempotency
  // index and compared its request hash. The SQL binds the same facts again, so it never answers for
  // another tenant, principal, request, a row that is not committed or one committed before the
  // recovery window.
  const loadCommittedReply: ActionRepositoryService['loadCommittedReply'] = Effect.fn(
    'makeActionRepository.loadCommittedReply',
  )(function* loadCommittedReplyEffect(
    executor: Pick<CoreDatabaseExecutor, 'select'>,
    input: LoadActionCommittedReplyInput,
  ) {
    const rows = yield* executor
      .select({ committedReplyJson: actionInvocations.committedReplyJson })
      .from(actionInvocations)
      .where(
        and(
          eq(actionInvocations.actionInvocationId, input.actionInvocationId),
          eq(actionInvocations.tenantId, input.principal.tenantId),
          eq(actionInvocations.principalId, input.principal.principalId),
          eq(actionInvocations.requestHash, input.requestHash),
          eq(actionInvocations.status, 'succeeded'),
          gte(actionInvocations.completedAt, input.committedSince),
        ),
      )
      .limit(1)
      .pipe(Effect.mapError((cause) => persistenceFailure('Unable to load the committed Action reply', cause)));
    const [row] = rows;
    return Option.fromNullishOr(row?.committedReplyJson);
  });

  // A denial finalizer that finds the invocation already rejected reports the rejection that won,
  // so a concurrent loser returns the durable outcome rather than its own decision.
  const earlierRejection = (transaction: CoreTransaction, invocationId: string) =>
    loadRecordedRejection(transaction, invocationId).pipe(
      Effect.filterOrFail(Option.isSome, () =>
        persistenceFailure(
          'The rejected Action invocation has no recorded rejection',
          new RepositoryInvariantError({ reason: 'The action.rejected Audit Event is missing' }),
        ),
      ),
    );

  const transitionInvocationToRunning: ActionRepositoryService['transitionInvocationToRunning'] = Effect.fn(
    'makeActionRepository.transitionInvocationToRunning',
  )(function* transitionInvocationToRunningEffect(executor: ActionInvocationStateExecutor, invocationId: string) {
    const failureReason = 'Unable to transition the Action invocation to running';
    const transitioned = yield* executor
      .update(actionInvocations)
      .set({ status: 'running' })
      .where(
        and(
          eq(actionInvocations.actionInvocationId, invocationId),
          inArray(actionInvocations.status, ['received', 'running']),
          isNull(actionInvocations.completedAt),
        ),
      )
      .returning(invocationSelection)
      .pipe(Effect.mapError((cause) => persistenceFailure(failureReason, cause)));
    const [invocation] = transitioned;
    if (invocation !== undefined) {
      return invocation;
    }
    const current = yield* executor
      .select(invocationSelection)
      .from(actionInvocations)
      .where(eq(actionInvocations.actionInvocationId, invocationId))
      .limit(1)
      .pipe(Effect.mapError((cause) => persistenceFailure(failureReason, cause)));
    const [resolved] = current;
    if (resolved === undefined) {
      return yield* persistenceFailure(
        failureReason,
        new RepositoryInvariantError({ reason: 'The Action invocation no longer exists' }),
      );
    }
    return resolved;
  });

  const rejectPermissionDenied: ActionRepositoryService['rejectPermissionDenied'] = Effect.fn(
    'makeActionRepository.rejectPermissionDenied',
  )(function* rejectPermissionDeniedEffect(
    executor: ActionInvocationScopeExecutor,
    input: RejectPermissionDeniedInput,
  ) {
    const failureReason = 'Unable to persist Action permission denial evidence';
    const transactionBody = Effect.fn('rejectPermissionDenied.transactionBody')(
      function* rejectPermissionDeniedTransaction(transaction: CoreTransaction) {
        const rows = yield* transaction
          .select(invocationSelection)
          .from(actionInvocations)
          .where(
            and(
              eq(actionInvocations.actionInvocationId, input.actionInvocationId),
              eq(actionInvocations.actionKey, input.actionKey),
              eq(actionInvocations.principalId, input.principal.principalId),
              eq(actionInvocations.tenantId, input.principal.tenantId),
            ),
          )
          .for('update')
          .limit(1)
          .pipe(Effect.mapError((cause) => transactionFailure(failureReason, cause)));
        const [invocation] = rows;
        if (invocation === undefined) {
          return yield* persistenceFailure('The denied Action invocation no longer exists');
        }

        if (invocation.status === 'rejected' && invocation.completedAt !== null) {
          return yield* earlierRejection(transaction, input.actionInvocationId);
        }
        // A same-key attempt that held the invocation lock committed while this request was denied
        // against the state before that commit: the write happened, so this is a replay.
        if (invocation.status === 'succeeded') {
          return yield* new ActionAlreadyCommitted({
            code: 'action_already_committed',
            invocationId: input.actionInvocationId,
            reason: 'This idempotency key already committed successfully',
          });
        }
        if (invocation.status !== 'received' || invocation.completedAt !== null) {
          return yield* new ActionInvocationStateError({
            code: 'action_invocation_state_invalid',
            reason: 'The Action invocation cannot be rejected from its current state',
          });
        }

        yield* transaction
          .insert(auditEvents)
          .values({
            actionInvocationId: input.actionInvocationId,
            auditProfile: input.auditProfile,
            authBindingId: input.principal.authBindingId,
            authContextRef: input.principal.authContextRef,
            authMethod: input.principal.authMethod,
            eventType: 'action.rejected',
            evidenceJson: { ...input.deniedAuditEvidence, actionKey: input.actionKey },
            impersonatedByPrincipalId: input.principal.impersonatedByPrincipalId,
            legalEntityId: input.principal.legalEntityId,
            outcome: 'denied',
            outcomeCode: 'spicedb_permission_denied',
            outcomeStage: 'authz',
            principalId: input.principal.principalId,
            targetModuleKey: input.transport.targetModuleKey,
            targetResourceId: input.transport.targetResourceId,
            targetResourceType: input.transport.targetResourceType,
            tenantId: input.principal.tenantId,
          })
          .pipe(Effect.mapError((cause) => transactionFailure(failureReason, cause)));

        yield* markInvocationRejected(transaction, input.actionInvocationId).pipe(
          Effect.mapError((cause) => transactionFailure(failureReason, cause)),
        );
        return Option.none<ActionRecordedRejection>();
      },
    );

    return yield* executor.transaction(transactionBody).pipe(
      recoverSqlTransactionError,
      Effect.catchTags({
        OperationContextUnavailable: (failure) => Effect.fail(transactionFailure(failureReason, failure)),
        SqlError: (failure) => Effect.fail(transactionFailure(failureReason, failure)),
      }),
    );
  });

  const finalizePolicyDenial: ActionRepositoryService['finalizePolicyDenial'] = Effect.fn(
    'makeActionRepository.finalizePolicyDenial',
  )(function* finalizePolicyDenialEffect(
    executor: ActionInvocationScopeExecutor,
    input: FinalizeActionPolicyDenialInput,
  ) {
    const failureReason = 'Unable to persist the rejected Action invocation';
    const transactionBody = Effect.fn('finalizePolicyDenial.transactionBody')(function* finalizePolicyDenialTransaction(
      transaction: CoreTransaction,
    ) {
      const rows = yield* transaction
        .select(invocationSelection)
        .from(actionInvocations)
        .where(eq(actionInvocations.actionInvocationId, input.actionInvocationId))
        .for('update')
        .limit(1)
        .pipe(Effect.mapError((cause) => persistenceFailure(failureReason, cause)));
      const [invocation] = rows;
      if (invocation === undefined) {
        return yield* persistenceFailure(
          failureReason,
          new RepositoryInvariantError({
            reason: 'The Action invocation no longer exists',
          }),
        );
      }
      if (invocation.status === 'rejected' && invocation.completedAt !== null) {
        return yield* earlierRejection(transaction, input.actionInvocationId);
      }
      // A same-key attempt that held the invocation lock committed while this request evaluated its
      // Policies against the state before that commit: the write happened, so this is a replay.
      if (invocation.status === 'succeeded') {
        return yield* new ActionAlreadyCommitted({
          code: 'action_already_committed',
          invocationId: input.actionInvocationId,
          reason: 'This idempotency key already committed successfully',
        });
      }
      if (invocation.status !== 'received' || invocation.completedAt !== null) {
        return yield* persistenceFailure(
          failureReason,
          new RepositoryInvariantError({
            reason: 'The Action invocation is no longer open for Policy rejection',
          }),
        );
      }

      const policyEvidence = withOptionalProperty(
        { ...input.deniedAuditEvidence, actionKey: input.actionKey },
        input.policy.owningModuleKey !== undefined,
        'owningModuleKey',
        input.policy.owningModuleKey,
        { policyKey: input.policy.policyKey, policyScope: input.policy.scope },
      );
      yield* transaction
        .insert(auditEvents)
        .values(
          ['action.policy_checked', 'action.rejected'].map((eventType) => ({
            actionInvocationId: input.actionInvocationId,
            auditProfile: input.auditProfile,
            authBindingId: input.principal.authBindingId,
            authContextRef: input.principal.authContextRef,
            authMethod: input.principal.authMethod,
            eventType,
            evidenceJson: policyEvidence,
            impersonatedByPrincipalId: input.principal.impersonatedByPrincipalId,
            legalEntityId: input.principal.legalEntityId,
            outcome: 'denied',
            outcomeCode: input.reasonCode,
            outcomeStage: 'policy',
            principalId: input.principal.principalId,
            targetModuleKey: input.transport.targetModuleKey,
            targetResourceId: input.transport.targetResourceId,
            targetResourceType: input.transport.targetResourceType,
            tenantId: input.principal.tenantId,
          })),
        )
        .pipe(Effect.mapError((cause) => persistenceFailure(failureReason, cause)));

      yield* markInvocationRejected(transaction, input.actionInvocationId).pipe(
        Effect.mapError((cause) => persistenceFailure(failureReason, cause)),
      );
      return Option.none<ActionRecordedRejection>();
    });

    return yield* executor.transaction(transactionBody).pipe(
      recoverSqlTransactionError,
      Effect.catchTags({
        OperationContextUnavailable: (failure) => Effect.fail(persistenceFailure(failureReason, failure)),
        SqlError: (failure) => Effect.fail(persistenceFailure(failureReason, failure)),
      }),
    );
  });

  const flushSuccess: ActionRepositoryService['flushSuccess'] = Effect.fn('makeActionRepository.flushSuccess')(
    function* flushSuccessEffect(transaction: CoreTransaction, input: FlushActionSuccessInput) {
      const failureReason = 'Unable to persist successful Action evidence';
      if (input.allowedPolicies.length > 0) {
        yield* transaction
          .insert(auditEvents)
          .values(
            input.allowedPolicies.map((policy) => ({
              actionInvocationId: input.actionInvocationId,
              auditProfile: input.auditProfile,
              authBindingId: input.principal.authBindingId,
              authContextRef: input.principal.authContextRef,
              authMethod: input.principal.authMethod,
              eventType: 'action.policy_checked',
              evidenceJson: withOptionalProperty(
                {
                  actionKey: input.actionKey,
                },
                policy.owningModuleKey !== undefined,
                'owningModuleKey',
                policy.owningModuleKey,
                {
                  policyKey: policy.policyKey,
                  policyScope: policy.scope,
                },
              ),
              impersonatedByPrincipalId: input.principal.impersonatedByPrincipalId,
              legalEntityId: input.principal.legalEntityId,
              outcome: 'allowed',
              outcomeCode: 'policy_allowed',
              outcomeStage: 'policy',
              principalId: input.principal.principalId,
              targetModuleKey: input.transport.targetModuleKey,
              targetResourceId: input.transport.targetResourceId,
              targetResourceType: input.transport.targetResourceType,
              tenantId: input.principal.tenantId,
            })),
          )
          .pipe(Effect.mapError((cause) => transactionFailure(failureReason, cause)));
      }

      yield* transaction
        .insert(auditEvents)
        .values({
          actionInvocationId: input.actionInvocationId,
          auditProfile: input.auditProfile,
          authBindingId: input.principal.authBindingId,
          authContextRef: input.principal.authContextRef,
          authMethod: input.principal.authMethod,
          eventType: 'action.executed',
          evidenceJson: {
            ...input.evidence.auditEvidence,
            actionKey: input.actionKey,
            resultHash: input.resultHash,
          },
          impersonatedByPrincipalId: input.principal.impersonatedByPrincipalId,
          legalEntityId: input.principal.legalEntityId,
          outcome: 'succeeded',
          outcomeCode: 'action_executed',
          outcomeStage: 'execution',
          principalId: input.principal.principalId,
          targetModuleKey: input.transport.targetModuleKey,
          targetResourceId: input.transport.targetResourceId,
          targetResourceType: input.transport.targetResourceType,
          tenantId: input.principal.tenantId,
        })
        .pipe(Effect.mapError((cause) => transactionFailure(failureReason, cause)));

      if (input.evidence.dataAccessEvents.length > 0) {
        yield* transaction
          .insert(dataAccessEvents)
          .values(
            input.evidence.dataAccessEvents.map((event) => ({
              accessKind: event.accessKind,
              actionInvocationId: input.actionInvocationId,
              authBindingId: input.principal.authBindingId,
              authContextRef: input.principal.authContextRef,
              authMethod: input.principal.authMethod,
              evidenceCaptureMode: event.evidenceCaptureMode,
              evidencePayloadJson: event.evidencePayloadJson,
              evidencePolicyKey: event.evidencePolicyKey,
              impersonatedByPrincipalId: input.principal.impersonatedByPrincipalId,
              legalEntityId: input.principal.legalEntityId,
              occurredAt: event.occurredAt,
              outcome: 'allowed',
              outcomeCode: 'action_read_allowed',
              outcomeStage: 'execution',
              principalId: input.principal.principalId,
              queryHash: event.queryHash,
              redactionProfile: event.redactionProfile,
              resultCount: event.resultCount,
              resultFingerprintHash: event.resultFingerprintHash,
              resultFingerprintSchema: event.resultFingerprintSchema,
              servingModuleKey: event.servingModuleKey,
              targetModuleKey: event.targetModuleKey,
              targetResourceId: event.targetResourceId,
              targetResourceType: event.targetResourceType,
              tenantId: input.principal.tenantId,
            })),
          )
          .pipe(Effect.mapError((cause) => transactionFailure(failureReason, cause)));
      }

      if (input.evidence.domainEvents.length > 0) {
        // The tenant row is the existing, typed per-tenant serialization
        // anchor. Holding this lock until commit ensures sequence allocation
        // order cannot overtake commit order for one tenant's event stream.
        const lockedTenant = yield* transaction
          .select({ tenantId: tenants.tenantId })
          .from(tenants)
          .where(eq(tenants.tenantId, input.principal.tenantId))
          .for('update')
          .limit(1)
          .pipe(Effect.mapError((cause) => transactionFailure(failureReason, cause)));
        if (lockedTenant.length !== 1) {
          return yield* transactionFailure(
            failureReason,
            new RepositoryInvariantError({
              reason: 'The Domain Event tenant does not exist',
            }),
          );
        }
      }

      const persistedDomainEvents = yield* Effect.forEach(
        input.evidence.domainEvents,
        (event) =>
          crypto.uuidV4().pipe(
            Effect.map((domainEventId) => ({
              actionInvocationId: input.actionInvocationId,
              domainEventId,
              eventType: event.eventType,
              legalEntityId: input.principal.legalEntityId,
              occurredAt: event.occurredAt,
              payloadJson: event.payloadJson,
              producerModuleKey: event.producerModuleKey,
              subjectModuleKey: event.subjectModuleKey,
              subjectResourceId: event.subjectResourceId,
              subjectResourceType: event.subjectResourceType,
              tenantId: input.principal.tenantId,
            })),
          ),
        { concurrency: 1 },
      );

      if (persistedDomainEvents.length > 0) {
        yield* transaction
          .insert(domainEvents)
          .values(persistedDomainEvents)
          .pipe(Effect.mapError((cause) => transactionFailure(failureReason, cause)));
      }

      if (input.evidence.outboxMessages.length > 0) {
        const persistedOutboxMessages = yield* Effect.forEach(
          input.evidence.outboxMessages,
          (collected) => {
            const persistedDomainEvent = persistedDomainEvents[collected.domainEventIndex];
            if (persistedDomainEvent === undefined) {
              return Effect.fail(
                transactionFailure(
                  failureReason,
                  new RepositoryInvariantError({
                    reason: 'An Outbox Message has no persisted Domain Event',
                  }),
                ),
              );
            }
            return Effect.succeed({
              completionConsumerModuleKey: collected.completion?.consumerModuleKey ?? null,
              completionOriginalRevision: collected.completion?.originalRevision ?? null,
              domainEventId: persistedDomainEvent.domainEventId,
              payloadJson: collected.message.payloadJson,
              producerModuleKey: collected.message.producerModuleKey,
              tenantId: input.principal.tenantId,
              topic: collected.message.topic,
            });
          },
          { concurrency: 1 },
        );
        yield* transaction
          .insert(outboxMessages)
          .values(persistedOutboxMessages)
          .pipe(
            Effect.mapError((cause) => transactionFailure(failureReason, cause)),
            Effect.withSpan('outbox.publish', { kind: 'producer' }),
          );
      }

      const completedAt = yield* DateTime.nowAsDate;
      const succeeded = yield* transaction
        .update(actionInvocations)
        .set({
          committedReplyJson: input.committedReply,
          completedAt,
          status: 'succeeded',
        })
        .where(
          and(
            eq(actionInvocations.actionInvocationId, input.actionInvocationId),
            eq(actionInvocations.status, 'running'),
          ),
        )
        .returning({ actionInvocationId: actionInvocations.actionInvocationId })
        .pipe(Effect.mapError((cause) => transactionFailure(failureReason, cause)));

      if (succeeded.length !== 1) {
        return yield* transactionFailure(
          failureReason,
          new RepositoryInvariantError({
            reason: 'The Action invocation could not be marked succeeded',
          }),
        );
      }
      return yield* Effect.void;
    },
  );

  return Object.freeze({
    createOrResolveInvocation,
    finalizePolicyDenial,
    flushSuccess,
    loadCommittedReply,
    loadRecordedRejection,
    lockInvocation,
    rejectPermissionDenied,
    resolveInvocation,
    transitionInvocationToRunning,
  });
};

export class ActionRepository extends Context.Service<ActionRepository, ActionRepositoryService>()(
  '@app/core-runtime/actions/repository/ActionRepository',
) {}

export const ActionRepositoryLive = Layer.effect(
  ActionRepository,
  Effect.gen(function* makeActionRepositoryService() {
    const crypto = yield* SecureRandom.SecureRandom;
    return makeActionRepository(crypto);
  }),
);
