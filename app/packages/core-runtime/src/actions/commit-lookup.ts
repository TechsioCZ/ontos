import { Context, Effect, Layer, Option, Schema } from 'effect';

import { preserveSystemPrincipalContextTrust } from '../auth/system-principal-context-provenance.ts';
import { CoreDatabase } from '../db/client.ts';
import { DatabaseIdentityEnrollmentContext } from '../db/database-identities.ts';
import type { DatabaseIdentityEnrollment } from '../db/database-identities.ts';
import {
  ReadHandlerNotFound,
  ReadHandlerUnavailable,
  ReadInputValidationError,
  ReadPermissionDenied,
} from '../reads/errors.ts';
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
import { computeActionRequestHash } from './canonical-value-hash.ts';
import { ActionRepository } from './repository.ts';
import { requestIdentityOf } from './request-identity.ts';
import type { ActionInvocationScopeExecutor } from './repository.ts';
import {
  actionReplayPayload,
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
    readonly responseConstraintKey?: string;
    readonly schemaVersion: string;
  };
  readonly idempotencyKey: unknown;
  readonly payload: unknown;
  readonly principal: unknown;
}

export interface ActionCommitLookupService {
  /**
   * The committed invocation of one Action that the same Tenant and Principal sent under this Idempotency-Key, whatever
   * it carried; `None` for a key it never sent, or one that did not commit. It states no change, so it only tells an
   * owner whether an answer it already holds came from this very request again: the owner compares the invocation with
   * the one its own record names. It never runs the Action and needs no permission of its own.
   */
  readonly committedInvocationOfKey: (input: {
    readonly actionKey: string;
    readonly idempotencyKey: unknown;
    readonly principal: unknown;
  }) => Effect.Effect<
    Option.Option<string>,
    ActionInvocationPersistenceError | ActionPayloadValidationError | ActionTrustedContextValidationError
  >;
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
  enrollment: DatabaseIdentityEnrollment,
  scope: Parameters<typeof installOperationalScope>[1],
): ActionInvocationScopeExecutor => ({
  transaction: (body) =>
    database.executor.transaction((transaction) =>
      installOperationalScope(transaction, scope, enrollment).pipe(Effect.andThen(() => body(transaction))),
    ),
});

export const actionCommitLookup = Effect.gen(function* makeActionCommitLookup() {
  const database = yield* CoreDatabase;
  const enrollment = yield* DatabaseIdentityEnrollmentContext;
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
        .resolveInvocation(lookupExecutor(database, enrollment, scope), {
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
            normalizedPayload: actionReplayPayload(
              requestIdentityOf(action.payloadSchema, normalizedPayload),
              action.responseConstraintKey,
            ),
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
  const committedInvocationOfKey: ActionCommitLookupService['committedInvocationOfKey'] = Effect.fn(
    'ActionCommitLookup.committedInvocationOfKey',
  )(function* committedInvocationOfKeyEffect({ actionKey, idempotencyKey, principal }) {
    const trusted = yield* validatePrincipal(principal);
    const transport = yield* validateTransport({ correlationId: 'commit-resolution', idempotencyKey });
    if (transport.idempotencyKey === undefined) {
      return Option.none();
    }
    const scope = preserveSystemPrincipalContextTrust(trusted, { ...trusted, correlationId: '' });
    return yield* repository
      .resolveInvocation(lookupExecutor(database, enrollment, scope), {
        expectedActionKey: actionKey,
        idempotencyKey: transport.idempotencyKey,
        principal: trusted,
      })
      .pipe(
        Effect.map((invocation) =>
          invocation.status === 'succeeded' ? Option.some(invocation.actionInvocationId) : Option.none<string>(),
        ),
        Effect.catchTag('ActionInvocationNotFound', () => Effect.succeed(Option.none<string>())),
      );
  });
  return Object.freeze({ committedInvocationOfKey, resolveByKey }) satisfies ActionCommitLookupService;
});

export const ActionCommitLookupLive = Layer.effect(ActionCommitLookup, actionCommitLookup);

/** `OPEN`: no commit is recorded yet and the same request may be sent again under the same key. `REJECTED` is terminal and changed nothing. */
export interface ActionChangeCommit {
  readonly invocationId?: string;
  readonly state: 'COMMITTED' | 'OPEN' | 'REJECTED';
}

/** The services of the governed Read an owner publishes for its change lookup. */
export interface ActionChangeCommitReadServices {
  /** Installed beside the Read runtime; without one the state is unknown, never "not found". */
  readonly lookup: Option.Option<ActionCommitLookupService>;
}

/** The service factory of that Read. */
export const actionChangeCommitReadServices = () =>
  ActionCommitLookup.pipe(
    Effect.serviceOption,
    Effect.map((lookup): ActionChangeCommitReadServices => ({ lookup })),
  );

const unreadableCommit = () =>
  new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason: 'The change state cannot be read now' });

/**
 * The handler of that Read: it asks about the caller's own invocation and never dispatches the Action. A commit that
 * cannot be read is unavailable, never answered as open or as unknown.
 */
export const readActionChangeCommit = (
  input: ResolveActionCommitByKeyInput,
  { lookup }: ActionChangeCommitReadServices,
): Effect.Effect<
  ActionChangeCommit,
  ReadHandlerNotFound | ReadHandlerUnavailable | ReadInputValidationError | ReadPermissionDenied
> =>
  Option.match(lookup, {
    onNone: () => Effect.fail(unreadableCommit()),
    onSome: (service) =>
      service.resolveByKey(input).pipe(
        Effect.map(({ invocationId }): ActionChangeCommit => ({ invocationId, state: 'OPEN' })),
        Effect.catchTags({
          ActionAlreadyCommitted: ({ invocationId }) =>
            Effect.succeed<ActionChangeCommit>({ invocationId, state: 'COMMITTED' }),
          ActionCommitIndeterminate: () => Effect.fail(unreadableCommit()),
          ActionInvocationNotFound: () =>
            Effect.fail(
              new ReadHandlerNotFound({ code: 'read_handler_not_found', reason: 'No such change was found' }),
            ),
          ActionInvocationPersistenceError: () => Effect.fail(unreadableCommit()),
          ActionInvocationStateError: () => Effect.succeed<ActionChangeCommit>({ state: 'REJECTED' }),
          ActionPayloadValidationError: () =>
            Effect.fail(
              new ReadInputValidationError({ code: 'read_input_invalid', reason: 'The change to look up is invalid' }),
            ),
          ActionTrustedContextValidationError: () =>
            Effect.fail(
              new ReadPermissionDenied({
                code: 'read_permission_denied',
                reason: 'This caller cannot ask about the change',
              }),
            ),
        }),
      ),
  });
