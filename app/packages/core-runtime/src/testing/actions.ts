// @effect-diagnostics strictEffectProvide:off multipleEffectProvide:off -- Test-owned scripted database entrypoint for Action fixtures; Reactivity feeds both the scripted client and the executor. expires: 2026-12-31.
import { NodeCrypto } from '@effect/platform-node';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { DateTime, Deferred, Effect, Layer, Option, Predicate, Schema, Stream } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import type { Connection } from 'effect/sql/SqlConnection';
import { ConnectionError, SqlError } from 'effect/sql/SqlError';

import type { ActionRegistration, ActionServiceFactory, AnyActionRegistration } from '../actions/definition.ts';
import { getActionServiceFactory } from '../actions/definition.ts';
import {
  ActionAlreadyCommitted,
  ActionInvocationNotFound,
  ActionInvocationPersistenceError,
  ActionPermissionCheckError,
} from '../actions/errors.ts';
import type { DomainEventContractMap } from '../actions/events.ts';
import type {
  ActionInvocationRecord,
  ActionRecordedRejection,
  ActionRepositoryService,
  FinalizeActionPolicyDenialInput,
  FlushActionSuccessInput,
  PrepareActionInvocationInput,
  RejectPermissionDeniedInput,
} from '../actions/repository.ts';
import { ActionRepository } from '../actions/repository.ts';
import type { ActionRuntimeOptions, ActionRuntimeStage } from '../actions/runtime.ts';
import type { ActionMandateDispatch } from '../access/approvals/action-mandate-dispatch.ts';
import { ActionRuntime, makeActionRuntime } from '../actions/runtime.ts';
import { actionCommitLookup } from '../actions/commit-lookup.ts';
import type { ActionCommitLookupService } from '../actions/commit-lookup.ts';
import { DatabaseCommitAcknowledgementAmbiguous } from '../database/driver-failure.ts';
import { CoreDatabase } from '../db/client.ts';
import { PARTY_REGISTRY_REQUEST_IDENTITY, SHARED_RUNTIME_IDENTITY } from '../db/database-identity-manifest.ts';
import { coreRelations } from '../db/schema.ts';
import { openGovernedTransaction } from '../modules/application-composition-authority.ts';
import { makeModuleEntrypointGateway } from '../modules/module-entrypoint-gateway.ts';
import type { ModuleStateGateService } from '../modules/module-state-gate.ts';
import { checkModuleEntrypoint, makeModuleStateSnapshot } from '../modules/module-state-gate.ts';
import { ModuleStateCheckUnavailableError } from '../modules/module-state-gate-errors.ts';
import type { TenantModuleState } from '../modules/tenant-module-state-service.ts';
import type { BoundAccessGate } from '../operations/access-gate.ts';
import { makeOperationalScopeResolver } from '../operations/context.ts';
import { OperationContextUnavailable } from '../operations/errors.ts';
import type {
  ContextAccessDecision,
  ContextAccessService,
  OwnerPermissionAccessTarget,
} from '../permissions/context-access.ts';
import { failClosedOwnerAuthorizationOverlay } from '../access/enforcement/owner-overlay.ts';
import type {
  OwnerAuthorizationDecision,
  OwnerAuthorizationInput,
  OwnerAuthorizationOverlayService,
} from '../access/enforcement/owner-overlay.ts';
import { makeScriptedBoundAccessGate, makeTestOperationalScopeAccess } from './access-gate.ts';
import type { TestAccessOutcome } from './access-gate.ts';
import { scriptedPgClientLayer } from './scripted-pg-client.ts';

/** Test-only: bind the existing issuer registrar to an explicitly scoped fixture pool. */
export { makeGatewayScopeGrantRegistrar } from '../auth/gateway-scope-grant.ts';

/** Test-only: owner fixtures bind routines to the package's single scoped-transaction implementation. */
export { installOperationalScope } from '../db/scoped-transaction.ts';

const actionTestServiceBinding: unique symbol = Symbol('test-action-service-binding');
const querySchema = Schema.Union([Schema.String, Schema.Struct({ text: Schema.String })]);
const scopeValuesSchema = Schema.Tuple([Schema.String, Schema.String]);
const gatewayAssertionValuesSchema = Schema.Tuple([Schema.String]);
/** The principal claim Shell registers as the gateway scope grant for an issued assertion. */
const gatewayAssertionClaimsSchema = Schema.Struct({
  principal: Schema.Struct({
    legalEntityId: Schema.optional(Schema.String.pipe(Schema.brand('LegalEntityId'))),
    tenantId: Schema.String.pipe(Schema.brand('TenantId')),
  }),
});
const decodeGatewayAssertionClaims = Schema.decodeUnknownEffect(
  Schema.StringFromBase64Url.pipe(Schema.decodeTo(Schema.fromJsonString(gatewayAssertionClaimsSchema))),
);
const ESTABLISH_GATEWAY_SCOPE_SQL =
  "select established_tenant_id::text as tenant_id, coalesce(established_legal_entity_id::text, '') as legal_entity_id from trust.establish_gateway_scope($1)";
const READ_GATEWAY_SCOPE_SQL =
  "select current_user::text as role, coalesce(trust.current_tenant_id()::text, '') as tenant_id, coalesce(trust.current_legal_entity_id()::text, '') as legal_entity_id";
const idempotencyScopeSchema = Schema.Tuple([Schema.String, Schema.String, Schema.String, Schema.String]);
const encodeIdempotencyScope = Schema.encodeEffect(Schema.fromJsonString(idempotencyScopeSchema));
const testCommitAcknowledgementSqlState = ['0', '8007'].join('');
const completionTime = () => DateTime.toDateUtc(DateTime.makeUnsafe(0));

/** Test-only service substitution; the registration's real private handler remains unchanged. */
export interface ActionTestServiceBinding {
  readonly [actionTestServiceBinding]: true;
}

interface ActionTestServiceBindingPayload {
  readonly registration: AnyActionRegistration;
  readonly services: unknown;
}

interface ActionTestConnectionScope {
  legalEntityId: string;
  /** The connected role: the shared runtime until a gateway scope is established. */
  role: string;
  tenantId: string;
}

class ActionTestServiceBindingValue implements ActionTestServiceBinding {
  readonly [actionTestServiceBinding] = true;
  readonly #payload: ActionTestServiceBindingPayload;

  constructor(payload: ActionTestServiceBindingPayload) {
    this.#payload = payload;
  }

  resolve(): ActionTestServiceBindingPayload {
    return this.#payload;
  }
}

const isActionTestServiceBindingValue = Schema.is(Schema.instanceOf(ActionTestServiceBindingValue));

export const bindActionTestServices = <
  Payload extends Schema.ConstraintDecoder<unknown>,
  Result extends Schema.ConstraintDecoder<unknown>,
  DomainError extends Schema.ConstraintDecoder<{ readonly _tag: string }>,
  Events extends DomainEventContractMap,
  Owner extends string,
  Services,
  Requirements,
>(
  registration: ActionRegistration<Payload, Result, DomainError, Events, Owner, Services, Requirements>,
  services: NoInfer<Services>,
): ActionTestServiceBinding => Object.freeze(new ActionTestServiceBindingValue({ registration, services }));

export interface ActionTestHarnessOptions extends Pick<
  ActionRuntimeOptions,
  'applicationComposition' | 'expectedDeployment' | 'ownerRegistration'
> {
  /** The access gate's scripted answer for every protected Action (a v2 carrier decides here). */
  readonly access?: TestAccessOutcome | Readonly<Record<string, TestAccessOutcome>>;
  /** A fully bound gate (the real seam with faked ports) instead of a scripted answer. */
  readonly accessDecision?: BoundAccessGate;
  readonly actionPermission?: ContextAccessDecision;
  /** Persist the first commit, then simulate a database connection losing its acknowledgement. */
  readonly commitAcknowledgement?: 'indeterminate-once';
  readonly legalEntityAccess?: ContextAccessDecision;
  readonly legalEntityPermission?: ContextAccessDecision;
  /** Test-only fence lock; defaults to an in-memory no-op because this database has no fence SQL. */
  readonly lockAccessExecutionFence?: NonNullable<ActionRuntimeOptions['lockAccessExecutionFence']>;
  readonly mandateDispatch?: ActionMandateDispatch;
  /**
   * The tenant's state of every owning module, or a function the harness asks at each module-state read
   * (`'unavailable'` fails that read as an unreadable state would).
   */
  readonly moduleState?: TenantModuleState | (() => TenantModuleState | 'unavailable');
  /**
   * Observes the owner overlay input the runner builds inside the transaction and answers it (O70).
   * Omitting it keeps the fail-closed owner-neutral overlay.
   */
  readonly onOwnerAuthorization?: (input: OwnerAuthorizationInput) => OwnerAuthorizationDecision;
  /** Opts the scripted owner overlay in to the replay recheck (`authorizeReplay`) with this decision. */
  readonly onOwnerReplayAuthorization?: (input: OwnerAuthorizationInput) => OwnerAuthorizationDecision;
  /** Scripted Current decisions in exact target order; omitted positions remain unavailable. */
  readonly ownerPermissionDecisions?: readonly ContextAccessDecision[];
  readonly resourcePermission?: ContextAccessDecision;
  readonly scope?: 'active' | 'denied' | 'unavailable';
  readonly services?: readonly ActionTestServiceBinding[];
  readonly tenantPermission?: ContextAccessDecision;
  /**
   * PostgreSQL's trusted operation time: the `statement_timestamp()` the governed opener's scope read-back
   * returns, a clock apart from the Effect clock. Defaults to the epoch.
   */
  readonly transactionTime?: () => Date;
}

export interface ActionTestInvocation extends ActionInvocationRecord {
  readonly actionKey: string;
  readonly idempotencyKey: string | undefined;
  readonly principalId: string;
  readonly tenantId: string;
}

export interface ActionTestSnapshot {
  readonly committed: readonly FlushActionSuccessInput[];
  readonly invocations: readonly ActionTestInvocation[];
  readonly ownerPermissionTargets: readonly OwnerPermissionAccessTarget[];
  readonly permissionDenials: readonly RejectPermissionDeniedInput[];
  readonly policyDenials: readonly FinalizeActionPolicyDenialInput[];
  readonly stages: readonly ActionRuntimeStage[];
  readonly transactionCount: number;
}

const persistenceFailure = () =>
  new ActionInvocationPersistenceError({
    code: 'action_invocation_persistence_failed',
    reason: 'The test invocation does not exist',
  });

/**
 * Runs the real Action runtime against in-memory boundary fakes. It deliberately rejects owner
 * SQL: bind typed owner services explicitly. This proves lifecycle behavior, not database/RLS.
 * Authorization defaults to denied; only the test scope's ordinary LE access defaults allowed.
 */
const queryRows = (result: { readonly rows: readonly object[] }) => result.rows;
const sqlFailure = (cause: unknown) => new SqlError({ reason: new ConnectionError({ cause }) });

const actionTestHarness = Effect.fn('ActionTestHarness.make')(
  function* actionTestHarness(options: ActionTestHarnessOptions = {}) {
    const crypto = yield* SecureRandom.SecureRandom;
    const transactionTime = options.transactionTime ?? completionTime;
    const invocations = new Map<string, ActionTestInvocation>();
    const invocationLegalEntities = new Map<string, string | undefined>();
    const idempotency = new Map<string, string>();
    const committed: FlushActionSuccessInput[] = [];
    const committedReplies = new Map<string, FlushActionSuccessInput['committedReply']>();
    const permissionDenials: RejectPermissionDeniedInput[] = [];
    const ownerPermissionTargets: OwnerPermissionAccessTarget[] = [];
    const policyDenials: FinalizeActionPolicyDenialInput[] = [];
    const stages: ActionRuntimeStage[] = [];
    let transactionCount = 0;
    let loseCommitAcknowledgement = options.commitAcknowledgement === 'indeterminate-once';
    let pendingCommit: Effect.Effect<void, ActionInvocationPersistenceError>[] = [];
    let connectionQueue = Effect.void;

    const find = (id: string): Effect.Effect<ActionTestInvocation, ActionInvocationPersistenceError> => {
      const invocation = invocations.get(id);
      return invocation === undefined ? Effect.fail(persistenceFailure()) : Effect.succeed(invocation);
    };
    const prepare = Effect.fn('ActionTestHarness.prepare')(function* prepareTestInvocation(
      input: PrepareActionInvocationInput,
    ) {
      const key =
        input.idempotencyKey === undefined
          ? undefined
          : yield* encodeIdempotencyScope([
              input.principal.tenantId,
              input.principal.principalId,
              input.actionKey,
              input.idempotencyKey,
            ]).pipe(Effect.orDie);
      const existing = key === undefined ? undefined : idempotency.get(key);
      if (existing !== undefined) {
        return yield* find(existing);
      }
      const actionInvocationId = yield* crypto.uuidV4();
      const invocation: ActionTestInvocation = {
        actionInvocationId,
        actionKey: input.actionKey,
        completedAt: null,
        idempotencyKey: input.idempotencyKey,
        principalId: input.principal.principalId,
        requestHash: input.requestHash,
        status: 'received',
        tenantId: input.principal.tenantId,
      };
      invocations.set(invocation.actionInvocationId, invocation);
      invocationLegalEntities.set(invocation.actionInvocationId, input.principal.legalEntityId);
      if (key !== undefined) {
        idempotency.set(key, invocation.actionInvocationId);
      }
      return invocation;
    });
    const commitSuccess = Effect.fn('ActionTestHarness.commitSuccess')(function* commitTestSuccess(
      input: FlushActionSuccessInput,
    ) {
      const invocation = yield* find(input.actionInvocationId);
      // Like the repository: the completion is stamped with the Effect clock.
      const completedAt = yield* DateTime.nowAsDate;
      committed.push(input);
      committedReplies.set(input.actionInvocationId, input.committedReply);
      invocations.set(input.actionInvocationId, {
        ...invocation,
        completedAt,
        status: 'succeeded',
      });
    });
    // Like the repository: a Policy or permission denial meeting an invocation a same-key attempt already
    // committed is not recorded; the request fails with ActionAlreadyCommitted.
    const recordRejection = Effect.fn('ActionTestHarness.recordRejection')(function* recordTestRejection<
      Input extends { readonly actionInvocationId: string },
    >(input: Input, denials: Input[]) {
      const invocation = yield* find(input.actionInvocationId);
      if (invocation.status === 'succeeded') {
        return yield* new ActionAlreadyCommitted({
          code: 'action_already_committed',
          invocationId: input.actionInvocationId,
          reason: 'This idempotency key already committed successfully',
        });
      }
      const completedAt = yield* DateTime.nowAsDate;
      denials.push(input);
      invocations.set(input.actionInvocationId, { ...invocation, completedAt, status: 'rejected' });
      return Option.none<ActionRecordedRejection>();
    });
    const repository: ActionRepositoryService = {
      createOrResolveInvocation: (_executor, input) => Effect.suspend(() => prepare(input)),
      finalizePolicyDenial: (_executor, input) => recordRejection(input, policyDenials),
      flushSuccess: (_transaction, input) =>
        Effect.sync(() => {
          pendingCommit.push(commitSuccess(input));
        }),
      loadCommittedReply: (_executor, input) =>
        Effect.sync(() => {
          const invocation = invocations.get(input.actionInvocationId);
          return invocation?.status === 'succeeded' &&
            invocation.completedAt !== null &&
            invocation.completedAt.getTime() >= input.committedSince.getTime() &&
            invocation.tenantId === input.principal.tenantId &&
            invocation.principalId === input.principal.principalId &&
            invocation.requestHash === input.requestHash
            ? Option.fromNullishOr(committedReplies.get(input.actionInvocationId))
            : Option.none();
        }),
      loadRecordedRejection: (_executor, id) =>
        Effect.sync(() => {
          const policyDenial = policyDenials.find((denial) => denial.actionInvocationId === id);
          if (policyDenial !== undefined) {
            return Option.some({ policyReasonCode: policyDenial.reasonCode, stage: 'policy' as const });
          }
          return permissionDenials.some((denial) => denial.actionInvocationId === id)
            ? Option.some({ stage: 'authz' as const })
            : Option.none();
        }),
      lockInvocation: (_transaction, id) => Effect.suspend(() => find(id)),
      rejectPermissionDenied: (_executor, input) => recordRejection(input, permissionDenials),
      resolveInvocation: (_executor, input) =>
        Effect.suspend(() => {
          const invocationId = Predicate.hasProperty(input, 'invocationId')
            ? input.invocationId
            : [...invocations].find(
                ([, candidate]) =>
                  candidate.actionKey === input.expectedActionKey &&
                  candidate.idempotencyKey === input.idempotencyKey &&
                  candidate.principalId === input.principal.principalId &&
                  candidate.tenantId === input.principal.tenantId,
              )?.[0];
          const invocation = invocationId === undefined ? undefined : invocations.get(invocationId);
          const { legalEntityId } = input.principal;
          // Like the repository: a pinned resolution matches only the selected Legal Entity's invocation.
          const inLegalEntity =
            input.legalEntityScope !== 'required' ||
            (legalEntityId !== undefined &&
              invocationId !== undefined &&
              invocationLegalEntities.get(invocationId) === legalEntityId);
          return inLegalEntity &&
            invocation?.tenantId === input.principal.tenantId &&
            invocation.principalId === input.principal.principalId
            ? Effect.succeed(invocation)
            : Effect.fail(
                new ActionInvocationNotFound({
                  code: 'action_invocation_not_found',
                  reason: 'The test invocation is outside this scope',
                }),
              );
        }),
      transitionInvocationToRunning: (_executor, id) =>
        find(id).pipe(
          Effect.map((invocation) => {
            if (invocation.completedAt !== null) {
              return invocation;
            }
            const running = { ...invocation, status: 'running' as const };
            invocations.set(id, running);
            return running;
          }),
        ),
    };

    const executeTestQuery = Effect.fn('ActionTestHarness.executeQuery')(function* executeTestQueryEffect<
      Query,
      Values,
    >(scope: ActionTestConnectionScope, query: Query, values?: Values) {
      const decoded = yield* Schema.decodeUnknownEffect(querySchema)(query);
      const sql = Schema.is(Schema.String)(decoded) ? decoded : decoded.text;
      if (sql === 'begin') {
        transactionCount += 1;
      } else if (sql === 'commit') {
        yield* Effect.all(pendingCommit, { concurrency: 1, discard: true });
        pendingCommit = [];
        if (loseCommitAcknowledgement) {
          loseCommitAcknowledgement = false;
          return yield* new DatabaseCommitAcknowledgementAmbiguous({
            code: testCommitAcknowledgementSqlState,
            kind: 'sqlstate',
          });
        }
      } else if (sql === 'rollback') {
        pendingCommit = [];
      } else if (sql === 'select current_user::text as role') {
        return { rows: [{ role: scope.role }] };
      } else if (sql.includes('set_config')) {
        const [tenantId, legalEntityId] = yield* Schema.decodeUnknownEffect(scopeValuesSchema)(values);
        scope.tenantId = tenantId;
        scope.legalEntityId = legalEntityId;
      } else if (sql === ESTABLISH_GATEWAY_SCOPE_SQL) {
        // Models the grant Shell registered for this assertion: the database derives the scope
        // from the redeemed assertion's principal claim, never from the request.
        const [assertion] = yield* Schema.decodeUnknownEffect(gatewayAssertionValuesSchema)(values);
        const { principal } = yield* decodeGatewayAssertionClaims(assertion.split('.')[1] ?? '');
        scope.tenantId = principal.tenantId;
        scope.legalEntityId = principal.legalEntityId ?? '';
        scope.role = PARTY_REGISTRY_REQUEST_IDENTITY.role;
        return {
          rows: [{ legal_entity_id: scope.legalEntityId, tenant_id: scope.tenantId }],
        };
      } else if (sql.includes('current_setting') || sql.startsWith(READ_GATEWAY_SCOPE_SQL)) {
        // The governed opener's read-back also carries the trusted statement time; a plain scope
        // verification ignores the extra column.
        return {
          rows: [
            {
              legal_entity_id: scope.legalEntityId,
              operation_at: transactionTime(),
              role: scope.role,
              tenant_id: scope.tenantId,
            },
          ],
        };
      } else {
        return yield* Effect.die('Owner SQL is unavailable in the Action test harness; bind typed services');
      }
      return { rows: [] };
    });

    const acquireConnection = Effect.suspend(() => {
      const previous = connectionQueue;
      const released = Deferred.makeUnsafe<null>();
      connectionQueue = Deferred.await(released).pipe(Effect.asVoid);
      return Effect.gen(function* acquireTestConnection() {
        yield* previous;
        yield* Effect.addFinalizer(() => Deferred.succeed(released, null));
        const scope: ActionTestConnectionScope = {
          legalEntityId: '',
          role: SHARED_RUNTIME_IDENTITY.role,
          tenantId: '',
        };
        pendingCommit = [];
        const execute = (query: string, values: readonly unknown[]) =>
          executeTestQuery(scope, query.toLowerCase(), values).pipe(Effect.map(queryRows), Effect.mapError(sqlFailure));
        const unsupported = Effect.die('Owner SQL is unavailable in the Action test harness');
        return {
          execute,
          executeRaw: execute,
          executeStream: () => Stream.fromEffect(unsupported),
          executeUnprepared: execute,
          executeValues: () => unsupported,
          executeValuesUnprepared: () => unsupported,
        } satisfies Connection;
      });
    });
    const database = yield* Effect.scoped(
      Effect.gen(function* makeTestDatabase() {
        return {
          executor: yield* makeWithDefaults({ relations: coreRelations }).pipe(
            Effect.provide(scriptedPgClientLayer(acquireConnection)),
            Effect.provide(Reactivity.layer),
          ),
        };
      }),
    );
    const contextAccess: ContextAccessService = {
      legalEntities: ({ legalEntityIds, permission }) =>
        Effect.succeed(
          legalEntityIds.map((key) => ({
            decision:
              permission === undefined || permission === 'access'
                ? (options.legalEntityAccess ?? 'allowed')
                : (options.legalEntityPermission ?? 'denied'),
            key,
          })),
        ),
      modules: ({ moduleIds }) => Effect.succeed(moduleIds.map((key) => ({ decision: 'allowed' as const, key }))),
      ownerPermissions: ({ targets }) => {
        ownerPermissionTargets.push(...targets.map(({ target }) => target));
        return Effect.succeed(
          targets.map(({ target }, index) => ({
            decision: options.ownerPermissionDecisions?.[index] ?? 'unavailable',
            key: target.key,
          })),
        );
      },
      resources: ({ resources }) =>
        Effect.succeed(
          resources.map((resource) => ({
            decision: options.resourcePermission ?? 'denied',
            key: `${resource.moduleId}:${resource.resourceType}:${resource.resourceId}`,
          })),
        ),
      tenants: ({ tenantIds }) =>
        Effect.succeed(
          tenantIds.map((key) => ({
            decision: options.tenantPermission ?? 'denied',
            key,
          })),
        ),
    };
    const scopeAccess = makeTestOperationalScopeAccess({ decision: options.legalEntityAccess ?? 'allowed' });
    // Transitional: a suite that still states the legacy executor decision describes the same
    // authority a v2 carrier asks for, until the codemod renames the option to `access` (C05).
    const boundAccess = makeScriptedBoundAccessGate(options.access ?? options.actionPermission ?? 'denied');
    const scopeResolver = yield* makeOperationalScopeResolver(
      {
        load: (principal) =>
          options.scope === 'unavailable'
            ? Effect.fail(
                new OperationContextUnavailable({
                  code: 'operation_context_unavailable',
                  reason: 'Test scope unavailable',
                }),
              )
            : Effect.succeed({
                // Fixture principals carry no authenticationNamespaceId, so the persisted
                // binding must claim none either, matching how the live repository always
                // reports the column explicitly instead of leaving it unset.
                bindingAuthenticationNamespaceId: principal.authenticationNamespaceId ?? null,
                bindingPrincipalId: principal.principalId,
                bindingRevokedAt: null,
                bindingStatus: 'active',
                bindingTenantId: principal.tenantId,
                legalEntityStatus: 'active',
                legalEntityTenantId: principal.tenantId,
                principalStatus: options.scope === 'denied' ? 'inactive' : 'active',
                principalTenantId: principal.tenantId,
                tenantStatus: 'active',
              }),
      },
      scopeAccess,
    );
    const moduleStateGate: ModuleStateGateService = {
      check: checkModuleEntrypoint,
      prepareSnapshot: (tenantId, entrypoints) => {
        const state = Predicate.isFunction(options.moduleState)
          ? options.moduleState()
          : (options.moduleState ?? 'active');
        return state === 'unavailable'
          ? Effect.fail(
              new ModuleStateCheckUnavailableError({
                code: 'module_state_check_unavailable',
                reason: 'Module state could not be checked safely',
              }),
            )
          : Effect.succeed(
              makeModuleStateSnapshot(
                tenantId,
                entrypoints,
                [
                  ...new Set(
                    entrypoints
                      .filter((entrypoint) => entrypoint.scope === 'tenant')
                      .map((entrypoint) => entrypoint.moduleKey),
                  ),
                ].map((moduleKey) => ({ moduleKey, state })),
              ),
            );
      },
      recheckWrite: () => Effect.void,
    };
    const bindings = new Map<object, unknown>();
    for (const binding of options.services ?? []) {
      if (isActionTestServiceBindingValue(binding)) {
        const stored = binding.resolve();
        bindings.set(stored.registration, stored.services);
      }
    }
    const resolveServiceFactory: typeof getActionServiceFactory = <
      PayloadSchema extends Schema.ConstraintDecoder<unknown>,
      ResultSchema extends Schema.ConstraintDecoder<unknown>,
      DomainErrorSchema extends Schema.ConstraintDecoder<{
        readonly _tag: string;
      }>,
      DomainEvents extends DomainEventContractMap,
      Owner extends string,
      Services,
      HandlerRequirements,
    >(
      registration: ActionRegistration<
        PayloadSchema,
        ResultSchema,
        DomainErrorSchema,
        DomainEvents,
        Owner,
        Services,
        HandlerRequirements
      >,
    ): ActionServiceFactory<Services, HandlerRequirements> => {
      if (!bindings.has(registration)) {
        return getActionServiceFactory(registration);
      }
      return () => Schema.decodeUnknownEffect(Schema.Any)(bindings.get(registration)).pipe(Effect.orDie);
    };
    const mandateOptions: Pick<ActionRuntimeOptions, 'mandateDispatch'> =
      options.mandateDispatch === undefined ? {} : { mandateDispatch: options.mandateDispatch };
    const { onOwnerAuthorization } = options;
    const { onOwnerReplayAuthorization } = options;
    let scriptedOwnerOverlay: OwnerAuthorizationOverlayService = failClosedOwnerAuthorizationOverlay;
    if (onOwnerAuthorization !== undefined) {
      scriptedOwnerOverlay = {
        authorize: (_transaction, input) => Effect.succeed(onOwnerAuthorization(input)),
      };
      if (onOwnerReplayAuthorization !== undefined) {
        scriptedOwnerOverlay = {
          ...scriptedOwnerOverlay,
          authorizeReplay: (_transaction, input) => Effect.succeed(onOwnerReplayAuthorization(input)),
        };
      }
    }
    let runtimeOptions: ActionRuntimeOptions = {
      accessDecision: options.accessDecision ?? boundAccess.bound,
      contextAccess,
      // This scripted harness rejects owner SQL and tests the Action lifecycle only.
      lockAccessExecutionFence: options.lockAccessExecutionFence ?? (() => Effect.void),
      ...mandateOptions,
      moduleEntrypointGateway: makeModuleEntrypointGateway(moduleStateGate),
      moduleStateGate,
      onStage: (stage) => {
        stages.push(stage);
      },
      // Unfenced: this scripted harness has no composition authority row.
      openGovernedTransaction: (transaction, operationalScope) =>
        openGovernedTransaction(transaction, operationalScope),
      ownerAuthorizationOverlay: scriptedOwnerOverlay,
      resolveServiceFactory,
    };
    if (options.applicationComposition !== undefined) {
      runtimeOptions = { ...runtimeOptions, applicationComposition: options.applicationComposition };
    }
    if (options.expectedDeployment !== undefined) {
      runtimeOptions = { ...runtimeOptions, expectedDeployment: options.expectedDeployment };
    }
    if (options.ownerRegistration !== undefined) {
      runtimeOptions = { ...runtimeOptions, ownerRegistration: options.ownerRegistration };
    }
    // Bound owners use the genuine runtime resolver; retain the historical synthetic R only when unbound.
    if (options.applicationComposition === undefined || options.expectedDeployment === undefined) {
      runtimeOptions = { ...runtimeOptions, resolveCompositionRevision: () => Effect.succeed('a'.repeat(64)) };
    }
    const runtime = makeActionRuntime(
      database,
      repository,
      {
        checkActionPermission: () =>
          options.actionPermission === 'unavailable'
            ? Effect.fail(
                new ActionPermissionCheckError({
                  code: 'action_permission_check_failed',
                  reason: 'Test authorization unavailable',
                }),
              )
            : Effect.succeed(options.actionPermission ?? 'denied'),
      },
      scopeResolver,
      runtimeOptions,
    );
    const commitLookup: ActionCommitLookupService = yield* actionCommitLookup.pipe(
      Effect.provideService(CoreDatabase, database),
      Effect.provideService(ActionRepository, repository),
    );
    return Object.freeze({
      commitLookup,
      layer: Layer.succeed(ActionRuntime, runtime),
      /** Like a parked proposal: the invocation ends `proposed`. The proposal itself is not modelled. */
      parkAsProposed: Effect.fn('ActionTestHarness.parkAsProposed')(function* parkTestInvocation(
        actionInvocationId: string,
      ) {
        const invocation = yield* find(actionInvocationId);
        const completedAt = yield* DateTime.nowAsDate;
        invocations.set(actionInvocationId, { ...invocation, completedAt, status: 'proposed' });
      }),
      runtime,
      snapshot: (): ActionTestSnapshot =>
        Object.freeze({
          committed: Object.freeze([...committed]),
          invocations: Object.freeze([...invocations.values()].map((value) => Object.freeze({ ...value }))),
          ownerPermissionTargets: Object.freeze([...ownerPermissionTargets]),
          permissionDenials: Object.freeze([...permissionDenials]),
          policyDenials: Object.freeze([...policyDenials]),
          stages: Object.freeze([...stages]),
          transactionCount,
        }),
    });
  },
  (harness, _options?: ActionTestHarnessOptions) => Effect.provide(harness, NodeCrypto.layer),
);

export const makeActionTestHarness: typeof actionTestHarness = actionTestHarness;

export {
  makeLiveOperationFixture,
  makeLiveOperationFixtureRuntime,
  makeLiveOperationFixtureBootstrap,
  LiveOperationFixtureRuntimeHandoffSchema,
  LiveOperationFixtureBootstrapRequestSchema,
  LiveOperationFixtureBootstrapResponseSchema,
} from './live-operations.ts';
export type { LiveOperationFixtureRuntimeHandoff, LiveOperationFixtureBootstrapRequest } from './live-operations.ts';
export { provisionFixtureStaffSearch, reconcileFixtureStaffSearch } from './staff-search-provisioning.ts';

/** Test-owned access to the original registration, without publishing private storage in production. */
export { createActionCollector } from '../actions/collector.ts';
export { getActionHandler, getActionServiceFactory } from '../actions/definition.ts';

export {
  getActionOwnerPermissionTargetResolver,
  getActionResourcePermissionTargetResolver,
} from '../actions/definition.ts';
