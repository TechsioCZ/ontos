import type {
  ActionCoreError,
  ActionRuntimeService,
  PrincipalManagementError,
  PrincipalResolutionError,
  PrincipalResolverService,
  TrustedPrincipalContext,
} from '@app/core-runtime';
import {
  ActionRuntime,
  bindManagedApiKeyAction,
  bindSelfApiKeyAction,
  changePrincipalStatusAction,
  changeSystemWorkloadEnrollmentAction,
  createNonHumanPrincipalAction,
  IdentityLifecycleConflictError,
  PrincipalResolver,
  setManagedApiKeyBindingStatusAction,
  setSelfApiKeyBindingStatusAction,
} from '@app/core-runtime';
import { Context, Effect, Layer, Match, Schema } from 'effect';
import type { Redacted } from 'effect';

import { ApiKeyService } from './api-key-service.ts';
import type {
  ApiKeyProviderError,
  ApiKeyServiceContract,
  IssuedApiKey,
  SafeApiKeyMetadata,
} from './api-key-service.ts';

const withOptionalProperty = <Base extends object, Key extends PropertyKey, Value, Trailing extends object>(
  base: Base,
  condition: boolean,
  key: Key,
  value: Value,
  trailing: Trailing,
) => (condition ? { ...base, [key]: value, ...trailing } : { ...base, ...trailing });

const identityLifecycleOperationErrorFields = {
  code: Schema.Literal('identity_lifecycle_operation_failed'),
  failureCause: Schema.Defect(),
  reason: Schema.String,
};
const IdentityLifecycleOperationErrorSchema = Schema.TaggedStruct(
  'IdentityLifecycleOperationError',
  identityLifecycleOperationErrorFields,
);
const IdentityLifecycleOperationError = Schema.TaggedError<
  Schema.Schema.Type<typeof IdentityLifecycleOperationErrorSchema>
>()('IdentityLifecycleOperationError', identityLifecycleOperationErrorFields);
export type IdentityLifecycleError =
  | ActionCoreError
  | ApiKeyProviderError
  | Schema.Schema.Type<typeof IdentityLifecycleOperationErrorSchema>
  | PrincipalManagementError
  | PrincipalResolutionError;
export interface ApiKeyLifecycleResult extends SafeApiKeyMetadata {
  readonly authBindingId: string;
  readonly cleanupPending: boolean;
}
export type ApiKeyIssueResult = ApiKeyLifecycleResult & Readonly<Record<'secret', Redacted.Redacted>>;

type RequestIdentity = Readonly<Record<'correlationId' | 'idempotencyKey', string>>;
interface ReplacedBinding {
  readonly authBindingId: string;
  readonly reason: string;
}

const lifecycleFailure = (cause: unknown = 'identity lifecycle reconciliation remained pending') =>
  new IdentityLifecycleOperationError({
    code: 'identity_lifecycle_operation_failed',
    failureCause: cause,
    reason: 'The identity lifecycle operation could not be completed',
  });
const transport = (identity: RequestIdentity) => ({
  correlationId: identity.correlationId,
  idempotencyKey: identity.idempotencyKey,
});
const publicMetadata = ({
  providerKeyId: _providerKeyId,
  ...metadata
}: SafeApiKeyMetadata & { readonly providerKeyId: string }): Omit<
  ApiKeyLifecycleResult,
  'authBindingId' | 'cleanupPending'
> => metadata;

export const makeIdentityLifecycleService = (
  ...dependencies: readonly [ActionRuntimeService, ApiKeyServiceContract, PrincipalResolverService]
) => {
  const [actionRuntime, keys, resolver] = dependencies;
  const reconcileProviderKey = (providerKeyId: string): Effect.Effect<void, IdentityLifecycleError> =>
    resolver.resolveBetterAuthApiKey(providerKeyId).pipe(
      Effect.match({
        onFailure: (error) =>
          Match.value(error).pipe(
            Match.tag('PrincipalResolverUnavailableError', () => 'unavailable' as const),
            Match.orElse(() => 'orphan' as const),
          ),
        onSuccess: () => 'bound' as const,
      }),
      Effect.flatMap((classification): Effect.Effect<void, IdentityLifecycleError> => {
        if (classification === 'unavailable') {
          return Effect.fail(lifecycleFailure());
        }
        if (classification === 'bound') {
          return keys.clearPendingCleanup(providerKeyId);
        }
        return keys
          .setEnabled(providerKeyId, false)
          .pipe(Effect.flatMap(() => keys.clearPendingCleanup(providerKeyId)));
      }),
    );
  const reconcileProviderKeys = Effect.fn('makeIdentityLifecycleService.reconcileProviderKeys')(
    function* reconcileProviderKeySequence(providerKeyIds: readonly string[]) {
      yield* Effect.forEach(providerKeyIds, reconcileProviderKey, {
        concurrency: 1,
        discard: true,
      });
    },
  );
  const reconcilePendingCleanup = (input: {
    readonly lifecycleOperationId: string;
    readonly principal: TrustedPrincipalContext;
  }): Effect.Effect<void, IdentityLifecycleError> =>
    keys
      .pendingCleanup({
        issuerPrincipalId: input.principal.principalId,
        lifecycleOperationId: input.lifecycleOperationId,
        tenantId: input.principal.tenantId,
      })
      .pipe(
        Effect.flatMap((batch) =>
          reconcileProviderKeys(batch.providerKeyIds).pipe(
            Effect.flatMap(() => (batch.hasMore ? Effect.fail(lifecycleFailure()) : Effect.void)),
          ),
        ),
        Effect.mapError(lifecycleFailure),
      );
  const bindIssued = (
    input: RequestIdentity & {
      readonly issued: IssuedApiKey;
      readonly managedPrincipalId?: string;
      readonly principal: TrustedPrincipalContext;
      readonly replaces?: ReplacedBinding;
    },
  ): Effect.Effect<ApiKeyIssueResult, IdentityLifecycleError> => {
    const replaces = input.replaces === undefined ? {} : { replaces: input.replaces };
    const bindingEffect =
      input.managedPrincipalId === undefined
        ? actionRuntime.runAction({
            payload: { providerSubjectId: input.issued.providerKeyId, ...replaces },
            principal: input.principal,
            registration: bindSelfApiKeyAction,
            transport: transport(input),
          })
        : actionRuntime.runAction({
            payload: {
              principalId: input.managedPrincipalId,
              providerSubjectId: input.issued.providerKeyId,
              ...replaces,
            },
            principal: input.principal,
            registration: bindManagedApiKeyAction,
            transport: transport(input),
          });
    return bindingEffect.pipe(
      Effect.flatMap((binding) => {
        const result = (cleanupPending: boolean): ApiKeyIssueResult => ({
          ...publicMetadata(input.issued),
          authBindingId: binding.authBindingId,
          cleanupPending,
          secret: input.issued.secret,
        });
        return keys.clearPendingCleanup(input.issued.providerKeyId).pipe(
          Effect.as(result(false)),
          Effect.orElseSucceed(() => result(true)),
        );
      }),
      Effect.matchEffect({
        onFailure: (bindingError) =>
          keys.setEnabled(input.issued.providerKeyId, false).pipe(
            Effect.flatMap(() => keys.clearPendingCleanup(input.issued.providerKeyId)),
            Effect.ignore,
            Effect.andThen(Effect.fail(bindingError)),
          ),
        onSuccess: Effect.succeed,
      }),
    );
  };
  const issue = (
    input: RequestIdentity & {
      readonly managedPrincipalId?: string;
      readonly name?: string;
      readonly principal: TrustedPrincipalContext;
      readonly replaces?: ReplacedBinding;
      readonly requestHeaders: Headers;
    },
  ) =>
    reconcilePendingCleanup({
      lifecycleOperationId: input.idempotencyKey,
      principal: input.principal,
    }).pipe(
      Effect.flatMap(() =>
        keys.issue(
          input.requestHeaders,
          withOptionalProperty(
            {
              issuerPrincipalId: input.principal.principalId,
              lifecycleOperationId: input.idempotencyKey,
              tenantId: input.principal.tenantId,
            },
            input.name !== undefined,
            'name',
            input.name,
            {},
          ),
        ),
      ),
      Effect.flatMap((issued) =>
        bindIssued(
          withOptionalProperty(
            {
              correlationId: input.correlationId,
              idempotencyKey: input.idempotencyKey,
              issued,
            },
            input.managedPrincipalId !== undefined,
            'managedPrincipalId',
            input.managedPrincipalId,
            input.replaces === undefined
              ? { principal: input.principal }
              : { principal: input.principal, replaces: input.replaces },
          ),
        ),
      ),
    );
  const setStatus = (
    input: RequestIdentity & {
      readonly authBindingId: string;
      readonly expectedStatus: 'active' | 'disabled';
      readonly managedPrincipalId?: string;
      readonly newStatus: 'active' | 'disabled' | 'revoked';
      readonly principal: TrustedPrincipalContext;
      readonly reason?: string;
    },
  ): Effect.Effect<ApiKeyLifecycleResult, IdentityLifecycleError> => {
    const bindingPrincipalId = input.managedPrincipalId ?? input.principal.principalId;
    return resolver
      .loadApiKeyBindingForAdministration({
        authBindingId: input.authBindingId,
        principalId: bindingPrincipalId,
        tenantId: input.principal.tenantId,
      })
      .pipe(
        Effect.flatMap(({ providerSubjectId: keyId, status: currentStatus }) => {
          const core = () =>
            input.managedPrincipalId === undefined
              ? actionRuntime.runAction({
                  payload: withOptionalProperty(
                    {
                      authBindingId: input.authBindingId,
                      expectedStatus: input.expectedStatus,
                      newStatus: input.newStatus,
                    },
                    input.reason !== undefined,
                    'reason',
                    input.reason,
                    {},
                  ),
                  principal: input.principal,
                  registration: setSelfApiKeyBindingStatusAction,
                  transport: transport(input),
                })
              : actionRuntime.runAction({
                  payload: withOptionalProperty(
                    {
                      authBindingId: input.authBindingId,
                      expectedStatus: input.expectedStatus,
                      newStatus: input.newStatus,
                      principalId: input.managedPrincipalId,
                    },
                    input.reason !== undefined,
                    'reason',
                    input.reason,
                    {},
                  ),
                  principal: input.principal,
                  registration: setManagedApiKeyBindingStatusAction,
                  transport: transport(input),
                });
          const result = (metadata: SafeApiKeyMetadata & { readonly providerKeyId: string }) => ({
            ...publicMetadata(metadata),
            authBindingId: input.authBindingId,
            cleanupPending: metadata.enabled !== (input.newStatus === 'active'),
          });
          if (currentStatus !== input.expectedStatus && currentStatus !== input.newStatus) {
            return Effect.fail(
              new IdentityLifecycleConflictError({
                code: 'identity_lifecycle_conflict',
                reason: 'The API key binding changed before this lifecycle operation',
              }),
            );
          }
          const transition = currentStatus === input.newStatus ? Effect.void : core().pipe(Effect.asVoid);
          if (input.newStatus === 'active') {
            return keys.setEnabled(keyId, true).pipe(
              Effect.flatMap(() => transition),
              Effect.flatMap(() => keys.metadata(keyId)),
              Effect.map(result),
            );
          }
          return transition.pipe(
            Effect.flatMap(() =>
              keys.setEnabled(keyId, false).pipe(
                Effect.map(result),
                Effect.matchEffect({
                  onFailure: (providerError) =>
                    Effect.annotateLogs(Effect.logWarning('API key disable requires reconciliation'), {
                      failureTag: providerError._tag,
                    }).pipe(Effect.andThen(keys.metadata(keyId).pipe(Effect.map(result)))),
                  onSuccess: Effect.succeed,
                }),
              ),
            ),
          );
        }),
      );
  };
  return Object.freeze({
    changePrincipalStatus: (
      input: RequestIdentity & {
        readonly payload: unknown;
        readonly principal: TrustedPrincipalContext;
      },
    ) =>
      actionRuntime.runAction({
        payload: input.payload,
        principal: input.principal,
        registration: changePrincipalStatusAction,
        // Served as-is by the Shell's HTTP endpoint: its client's same-key retry gets the saved reply.
        savedReply: 'answer',
        transport: transport(input),
      }),
    changeSystemWorkloadEnrollment: (
      input: RequestIdentity & {
        readonly payload: unknown;
        readonly principal: TrustedPrincipalContext;
      },
    ) =>
      actionRuntime.runAction({
        payload: input.payload,
        principal: input.principal,
        registration: changeSystemWorkloadEnrollmentAction,
        // Served as-is by the Shell's HTTP endpoint: its client's same-key retry gets the saved reply.
        savedReply: 'answer',
        transport: transport(input),
      }),
    createNonHumanPrincipal: (
      input: RequestIdentity & {
        readonly payload: unknown;
        readonly principal: TrustedPrincipalContext;
      },
    ) =>
      actionRuntime.runAction({
        payload: input.payload,
        principal: input.principal,
        registration: createNonHumanPrincipalAction,
        // Served as-is by the Shell's HTTP endpoint: its client's same-key retry gets the saved reply.
        savedReply: 'answer',
        transport: transport(input),
      }),
    issue,
    /**
     * The replacement binding and the closure of the old one are one Core Action, so the replaced secret stops
     * authenticating in the transaction that installs the new one. Only the provider key of the old binding is left
     * to disable afterwards, which is reported as cleanup debt, never as a window in which the old secret works.
     */
    rotate: (
      input: Omit<Parameters<typeof issue>[0], 'replaces'> & {
        readonly oldAuthBindingId: string;
        readonly reason: string;
      },
    ) =>
      resolver
        .loadApiKeyBindingForAdministration({
          authBindingId: input.oldAuthBindingId,
          principalId: input.managedPrincipalId ?? input.principal.principalId,
          tenantId: input.principal.tenantId,
        })
        .pipe(
          Effect.flatMap(({ providerSubjectId: oldKeyId, status }) =>
            // The replacement is bound against an active binding only: a revoked or disabled one would fail the bind
            // after a provider key was already issued, so it is refused before any key exists.
            status === 'active'
              ? issue({ ...input, replaces: { authBindingId: input.oldAuthBindingId, reason: input.reason } }).pipe(
                  Effect.flatMap((replacement) =>
                    keys.setEnabled(oldKeyId, false).pipe(
                      Effect.matchEffect({
                        onFailure: (providerError) =>
                          Effect.annotateLogs(Effect.logWarning('Old API key disable requires reconciliation'), {
                            failureTag: providerError._tag,
                          }).pipe(Effect.as({ ...replacement, cleanupPending: true })),
                        onSuccess: () => Effect.succeed(replacement),
                      }),
                    ),
                  ),
                )
              : Effect.fail(
                  new IdentityLifecycleConflictError({
                    code: 'identity_lifecycle_conflict',
                    reason: 'The API key binding is no longer active and cannot be rotated',
                  }),
                ),
          ),
        ),
    setStatus,
  });
};

export type IdentityLifecycleService = ReturnType<typeof makeIdentityLifecycleService>;

export class IdentityLifecycle extends Context.Service<IdentityLifecycle, IdentityLifecycleService>()(
  '@app/shell-super-app/api/auth/identity-lifecycle/IdentityLifecycle',
) {}

export const IdentityLifecycleLive = Layer.effect(
  IdentityLifecycle,
  Effect.gen(function* createIdentityLifecycleService() {
    const actionRuntime = yield* ActionRuntime;
    const apiKeys = yield* ApiKeyService;
    const principalResolver = yield* PrincipalResolver;
    return makeIdentityLifecycleService(actionRuntime, apiKeys, principalResolver);
  }),
);
