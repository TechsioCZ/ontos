import { Context, Effect, Layer, Schema } from 'effect';

import { preserveSystemPrincipalContextTrust } from '../auth/system-principal-context-provenance.ts';
import { CoreDatabase } from '../db/client.ts';
import { installOperationalScope } from '../db/scoped-transaction.ts';
import { decodeActionPayload } from './definition.ts';
import { ActionCommitIndeterminate, ActionInvocationPersistenceError } from './errors.ts';
import type {
  ActionAlreadyCommitted,
  ActionInvocationNotFound,
  ActionInvocationStateError,
  ActionPayloadValidationError,
  ActionTrustedContextValidationError,
} from './errors.ts';
import { ActionRepository, computeActionRequestHash } from './repository.ts';
import type { ActionInvocationScopeExecutor } from './repository.ts';
import {
  commitStateOf,
  invocationNotFound,
  logInvocationPersistenceFailure,
  normalizeActionPayload,
  unnormalizablePayload,
  validateInvocationId,
  validatePrincipal,
  validateTransport,
} from './runtime.ts';
import type { ActionCommitOpen } from './runtime.ts';

/**
 * A lookup of one change by the identity Core keeps it idempotent under, for a caller that never learned its
 * invocation identifier. It states the change again, so only the same canonical business hash finds it.
 */
export interface ResolveActionCommitByKeyInput {
  /** The exact Action whose change is looked up; the owner pins it, never the caller. */
  readonly action: {
    readonly actionKey: string;
    readonly owningModuleKey: string;
    readonly payloadSchema: Schema.ConstraintDecoder<unknown>;
    readonly schemaVersion: string;
  };
  readonly idempotencyKey: unknown;
  readonly payload: unknown;
  readonly principal: unknown;
}

export interface ActionCommitLookupService {
  /**
   * The commit state of one change of the same Tenant, Principal and Action, found by its Idempotency-Key. A key whose
   * recorded request differs in content or company is not found. It waits for the change's transaction, never runs the
   * Action and needs no permission of its own. A change parked for approval is indeterminate: it may still commit.
   */
  readonly resolveByKey: (
    input: ResolveActionCommitByKeyInput,
  ) => Effect.Effect<
    ActionCommitOpen,
    | ActionAlreadyCommitted
    | ActionCommitIndeterminate
    | ActionInvocationNotFound
    | ActionInvocationPersistenceError
    | ActionInvocationStateError
    | ActionPayloadValidationError
    | ActionTrustedContextValidationError
  >;
}

export class ActionCommitLookup extends Context.Service<ActionCommitLookup, ActionCommitLookupService>()(
  '@app/core-runtime/actions/commit-lookup/ActionCommitLookup',
) {}

/** The same scoped transaction the runner records an invocation in. */
const lookupExecutor = (
  database: CoreDatabase['Service'],
  scope: Parameters<typeof installOperationalScope>[1],
): ActionInvocationScopeExecutor => ({
  transaction: (body) =>
    database.executor.transaction((transaction) =>
      installOperationalScope(transaction, scope).pipe(Effect.andThen(() => body(transaction))),
    ),
});

export const actionCommitLookup = Effect.gen(function* makeActionCommitLookup() {
  const database = yield* CoreDatabase;
  const repository = yield* ActionRepository;
  const resolveByKey: ActionCommitLookupService['resolveByKey'] = Effect.fn('ActionCommitLookup.resolveByKey')(
    function* resolveByKeyEffect({ action, idempotencyKey, payload, principal }: ResolveActionCommitByKeyInput) {
      const trusted = yield* validatePrincipal(principal);
      const transport = yield* validateTransport({ correlationId: 'commit-resolution', idempotencyKey });
      if (transport.idempotencyKey === undefined) {
        return yield* invocationNotFound();
      }
      const normalizedPayload = yield* normalizeActionPayload(
        action.payloadSchema,
        yield* decodeActionPayload(action.payloadSchema, payload),
      );
      const scope = preserveSystemPrincipalContextTrust(trusted, { ...trusted, correlationId: '' });
      const invocation = yield* repository
        .resolveInvocation(lookupExecutor(database, scope), {
          expectedActionKey: action.actionKey,
          idempotencyKey: transport.idempotencyKey,
          principal: trusted,
        })
        .pipe(
          Effect.tapError((error) =>
            Schema.is(ActionInvocationPersistenceError)(error)
              ? logInvocationPersistenceFailure(error, {
                  actionKey: action.actionKey,
                  principalId: trusted.principalId,
                  tenantId: trusted.tenantId,
                })
              : Effect.void,
          ),
        );
      // The recorded target is the one the invocation was hashed with; a null column was never part of the hash.
      const target = Object.fromEntries(
        Object.entries({
          targetModuleKey: invocation.targetModuleKey,
          targetResourceId: invocation.targetResourceId,
          targetResourceType: invocation.targetResourceType,
        }).filter(([, value]) => value !== null && value !== undefined),
      );
      const requestHash = yield* Effect.try({
        catch: (cause) => unnormalizablePayload(cause),
        try: () =>
          computeActionRequestHash({
            actionKey: action.actionKey,
            normalizedPayload,
            owningModuleKey: action.owningModuleKey,
            principal: trusted,
            schemaVersion: action.schemaVersion,
            target,
          }),
      });
      if (invocation.requestHash !== requestHash) {
        return yield* invocationNotFound();
      }
      const invocationId = yield* validateInvocationId(invocation.actionInvocationId);
      // An approval runs the parked command under another invocation, so this one never proves a refusal.
      if (invocation.status === 'proposed') {
        return yield* new ActionCommitIndeterminate({
          code: 'action_commit_indeterminate',
          invocationId,
          reason: 'This change is parked for approval and may still be committed',
        });
      }
      return yield* commitStateOf(invocation, invocationId);
    },
  );
  return Object.freeze({ resolveByKey }) satisfies ActionCommitLookupService;
});

export const ActionCommitLookupLive = Layer.effect(ActionCommitLookup, actionCommitLookup);

/** `OPEN`: nothing committed and the same request may be sent again. `REJECTED` is terminal and changed nothing. */
export interface ActionChangeCommit {
  readonly invocationId?: string;
  readonly state: 'COMMITTED' | 'OPEN' | 'REJECTED';
}

/** The same lookup, with every resolved invocation stated as one commit state. */
export const resolveActionChangeCommit = (
  input: ResolveActionCommitByKeyInput,
): Effect.Effect<
  ActionChangeCommit,
  | ActionCommitIndeterminate
  | ActionInvocationNotFound
  | ActionInvocationPersistenceError
  | ActionPayloadValidationError
  | ActionTrustedContextValidationError,
  ActionCommitLookup
> =>
  ActionCommitLookup.pipe(
    Effect.flatMap((lookup) => lookup.resolveByKey(input)),
    Effect.map(({ invocationId }): ActionChangeCommit => ({ invocationId, state: 'OPEN' })),
    Effect.catchTags({
      ActionAlreadyCommitted: ({ invocationId }) =>
        Effect.succeed<ActionChangeCommit>({ invocationId, state: 'COMMITTED' }),
      ActionInvocationStateError: () => Effect.succeed<ActionChangeCommit>({ state: 'REJECTED' }),
    }),
  );
