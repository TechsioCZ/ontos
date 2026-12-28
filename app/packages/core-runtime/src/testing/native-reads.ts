import { bootstrapScopesOf, writeBootstrapScopes } from '../access/bootstrap/persistence.ts';
import { LegalEntityIdSchema, TenantIdSchema } from '../access/ids.ts';
import { decodeActionPayload, getActionOwnerPermissionTargetResolver } from '../actions/definition.ts';
import type { ActionRegistration, AnyActionRegistration } from '../actions/definition.ts';
import type { DomainEventContractMap } from '../actions/events.ts';
import { makeActionRepository } from '../actions/repository.ts';
import { ActionRuntime, makeActionRuntime } from '../actions/runtime.ts';
import { ActiveApplicationCompositionService } from '../modules/active-application-composition.ts';
import { OntosDeploymentIdentitySchema } from '../modules/manifest.ts';
import { getVerticalRuntimeActions, getVerticalRuntimeReads } from '../modules/runtime-registration.ts';
import type { VerticalRuntimeRegistration } from '../modules/runtime-registration.ts';
import { OwnerAuthorizationOverlay } from '../access/enforcement/owner-overlay.ts';
import { makeActionPermissionLive, toSpiceDbActionObjectId } from '../permissions/service.ts';
import { getReadPermissionTargetResolver } from '../reads/definition.ts';
import type { ReadRegistration } from '../reads/definition.ts';
import { v1 } from '@authzed/authzed-node';
import { and, eq, sql } from 'drizzle-orm';
import type { EffectDrizzleQueryError } from 'drizzle-orm/effect-core';
import { Effect, Layer, Option, Predicate, Redacted, Schema, Scope, Struct } from 'effect';
import { SecureRandom } from 'effect/crypto';
import type { SqlError } from 'effect/sql/SqlError';

import { TrustedPrincipalContextSchema } from '../actions/principal-context.ts';
import type { TrustedPrincipalContext } from '../actions/principal-context.ts';
import { transportIdentifier } from '../actions/string-schemas.ts';
import {
  isVerifiedGatewayPrincipalContext,
  readVerifiedGatewayCompositionRevision,
  readVerifiedGatewayScopeAssertion,
} from '../auth/system-principal-context-provenance.ts';
import {
  STAFF_AUTHENTICATION_NAMESPACE_ID,
  staffAuthenticationNamespaceRegistryLayer,
} from '../auth/staff-authentication-namespace.ts';
import { AuthenticationNamespaceRegistry } from '../auth/external-identity/verifier.ts';
import { DATABASE_POOLS, makeCoreDatabase } from '../db/client.ts';
import { NativeReadTestOwnerRegistration } from './native-read-owner-registration.ts';
import {
  SHARED_RUNTIME_IDENTITY,
  DatabaseIdentityEnrollmentContext,
  defineDatabaseIdentityEnrollment,
} from '../db/database-identities.ts';
import type { DatabaseIdentityEnrollment } from '../db/database-identities.ts';
import { loadDatabaseConfig, loadDatabaseConnectionPair, parseDatabaseConnectionPair } from '../db/config.ts';
import {
  dataAccessEvents,
  legalEntities,
  outboxMessages,
  principalAuthBindings,
  principals,
  tenantModuleStates,
  tenants,
} from '../db/schema.ts';
import { installOperationalScope } from '../db/scoped-transaction.ts';
import type { ScopedTransactionExecutor } from '../db/scoped-transaction.ts';
import type { CoreDatabaseExecutor, CoreTransaction } from '../db/types.ts';
import type { ApplicationCompositionAuthorityError } from '../modules/application-composition-authority.ts';
import type { ModuleStateGateError } from '../modules/module-state-gate-errors.ts';
import { lockApplicationCompositionAuthority } from '../modules/application-composition-authority.ts';
import { ModuleEntrypointSchema } from '../modules/module-entrypoint.ts';
import type { ModuleEntrypointDescriptor } from '../modules/module-entrypoint.ts';
import { makeModuleEntrypointGateway } from '../modules/module-entrypoint-gateway.ts';
import { makeModuleStateGate } from '../modules/module-state-gate.ts';
import { makeTenantModuleStateService } from '../modules/tenant-module-state-service.ts';
import { makeOperationalScopeRepository, makeOperationalScopeResolver } from '../operations/context.ts';
import type { BoundAccessGate } from '../operations/access-gate.ts';
import { makeScriptedBoundAccessGate, makeTestOperationalScopeAccess } from './access-gate.ts';
import type { OperationalScope, OperationalScopeRequest } from '../operations/context.ts';
import type { OperationContextError } from '../operations/errors.ts';
import {
  ContextAccess,
  isOwnerPermissionAccessTargetValid,
  makeContextAccessLive,
  toContextPermissionAccessObjectId,
  toLegalEntityAccessObjectId,
  toModuleAccessObjectId,
  toResourceAccessObjectId,
} from '../permissions/context-access.ts';
import type { OwnerPermissionAccessTarget, ResourceAccessTarget } from '../permissions/context-access.ts';
import { loadSpiceDbConfig } from '../permissions/config.ts';
import { openSpiceDbGrpcRpc } from '../permissions/spicedb-grpc-rpc.ts';
import { ReadRuntime, makeReadRuntime } from '../reads/runtime.ts';
import type { CoreSearchStaffWriters } from '../search/foundation/contracts.ts';
import { withFixtureStaffWriters } from './staff-writers.ts';

export class NativeReadTestError extends Schema.TaggedError<NativeReadTestError>()('NativeReadTestError', {
  cause: Schema.Defect().pipe(Schema.Redacted, Schema.optionalKey),
  code: Schema.Literal('native_read_test_failed'),
  reason: Schema.String,
}) {}

const unavailable = (cause?: unknown, reason = 'The isolated native Read test fixture is unavailable') =>
  new NativeReadTestError({
    cause: Redacted.make(cause),
    code: 'native_read_test_failed',
    reason,
  });
const requiredObjectId = (id: string | undefined) =>
  id === undefined ? Effect.fail(unavailable()) : Effect.succeed(id);

/**
 * The one access gate this native harness binds: a protected Read is decided here and nowhere else
 * (CUTOVER-PLAN §3.1). The harness carries only the legacy SpiceDB graph, so a suite states its
 * authority explicitly; the default is a denial, never an implicit allow.
 */
export const nativeReadAccessDecision = (
  access?: 'allowed' | 'denied' | 'needs_approval' | 'unavailable',
): BoundAccessGate => makeScriptedBoundAccessGate(access ?? 'denied').bound;

/**
 * The one gate a native Read context binds: a suite's prebuilt, controllable gate when it passes one
 * (C1: allow → revoke → deny mid-run), otherwise the scripted answer. Pure, so the precedence is
 * unit-testable without a database; an unstated authority stays a denial.
 */
export const nativeReadAccessGate = (
  options: Pick<NativeReadTestContextOptions, 'access' | 'accessDecision'>,
): BoundAccessGate => options.accessDecision ?? nativeReadAccessDecision(options.access);

export { NativeReadTestOwnerRegistration } from './native-read-owner-registration.ts';

export interface NativeReadTestContextOptions {
  /** The one access gate's scripted answer for every protected Read (CUTOVER-PLAN §3.1). */
  readonly access?: 'allowed' | 'denied' | 'needs_approval' | 'unavailable';
  /**
   * A prebuilt, controllable gate instead of the scripted answer. A suite that must revoke and
   * re-grant authority mid-run (C1: allow → revoke → deny) passes its own mutable `BoundAccessGate`,
   * so the one seam a protected Read is decided at stays real while its answer changes. When given it
   * replaces `access`; the default behaviour is unchanged (an unstated authority is a denial).
   */
  readonly accessDecision?: BoundAccessGate;
  readonly authMethod?: 'session' | 'api_key';
  /** Only the disposable localhost database created by the isolated-native-database fixture. */
  readonly connections?: {
    readonly admin: { readonly connectionString: Redacted.Redacted };
    readonly runtime: { readonly connectionString: Redacted.Redacted };
  };
  readonly contextPermissions: readonly string[];
  /** Serialized fixture metadata; the canonical Core deployment schema validates it before use. */
  readonly expectedDeployment?: { readonly appId: string; readonly buildMarker: string };
  readonly moduleId: string;
  /** Dedicated disposable sandbox only: owner append-only history and its complete Core context stay together. */
  readonly ownerFixtureRetention: 'retain-complete-context';
}

const loadNativeOwnerRuntimeOptions = Effect.fn('NativeReadTestContext.ownerRuntimeOptions')(
  function* loadNativeOwnerRuntimeOptions(
    deploymentInput: NativeReadTestContextOptions['expectedDeployment'],
    ownerRegistration: VerticalRuntimeRegistration | undefined,
    moduleId: string,
  ) {
    if (ownerRegistration === undefined && deploymentInput === undefined) {
      return Option.none();
    }
    if (ownerRegistration === undefined || deploymentInput === undefined) {
      return yield* unavailable(undefined, 'Native owner runtime requires both its deployment and owner registration');
    }
    const expectedDeployment = yield* Schema.decodeUnknownEffect(OntosDeploymentIdentitySchema)(deploymentInput).pipe(
      Effect.mapError(unavailable),
    );
    const [composition, overlay] = yield* Effect.try({
      catch: unavailable,
      try: () => getVerticalRuntimeActions(ownerRegistration),
    }).pipe(
      Effect.andThen(
        Effect.all(
          [Effect.serviceOption(ActiveApplicationCompositionService), Effect.serviceOption(OwnerAuthorizationOverlay)],
          { concurrency: 2 },
        ),
      ),
    );
    if (ownerRegistration.moduleId !== moduleId || Option.isNone(composition) || Option.isNone(overlay)) {
      return yield* unavailable(
        undefined,
        'Native owner runtime requires its exact owner registration, installed Composition and authorization overlay',
      );
    }
    return Option.some({
      applicationComposition: composition.value,
      expectedDeployment,
      ownerAuthorizationOverlay: overlay.value,
      ownerRegistration,
    });
  },
);

type NativeReadTestResource = ResourceAccessTarget & { readonly tenantId: string };

const relation = (resourceType: string, resourceId: string, name: string, subjectType: string, subjectId: string) =>
  v1.Relationship.create({
    relation: name,
    resource: { objectId: resourceId, objectType: resourceType },
    subject: { object: { objectId: subjectId, objectType: subjectType } },
  });

/** Only Action-capable fixtures need append-only fences; unused Read contexts retain normal cleanup. */
const initializeNativeOwnerAccessScopes = (
  configured: boolean,
  executor: CoreDatabaseExecutor,
  enrollment: DatabaseIdentityEnrollment,
  principal: TrustedPrincipalContext,
  legalEntityId: string,
): Effect.Effect<void, NativeReadTestError> => {
  if (!configured) {
    return Effect.void;
  }
  const tenantId = TenantIdSchema.make(principal.tenantId);
  return writeBootstrapScopes(
    { enrollment, executor },
    { ...principal, correlationId: `native-read-access-bootstrap-${principal.principalId}` },
    { scopes: bootstrapScopesOf(tenantId, [LegalEntityIdSchema.make(legalEntityId)]), tenantId },
  ).pipe(Effect.mapError((cause) => unavailable(cause, 'Native Read access fence initialization failed')));
};

const fixtureBinding = (authMethod: NativeReadTestContextOptions['authMethod']) =>
  authMethod === 'api_key'
    ? ({ authMethod: 'api_key', kind: 'integration', prefix: 'api-key', subjectType: 'api_key' } as const)
    : ({ authMethod: 'session', kind: 'human', prefix: 'session', subjectType: 'user' } as const);

/**
 * Isolated Core fixture for native owner Read tests. Core owns all administrative identity writes;
 * owner producers receive only the usual verified runtime-role transaction capability. No
 * composition authority, authentication transport, service substitution or owner data is invented.
 * Once an owner producer starts, retain its complete Core context/evidence: an uncertain commit
 * must never leave immutable owner history orphaned. Revoke exact SpiceDB grants independently.
 * Disposal of the dedicated sandbox/database requires the operator's later explicit authorization.
 */
export const makeNativeReadTestContext = Effect.fn('NativeReadTestContext.make')(function* nativeReadTestContext(
  options: NativeReadTestContextOptions,
  ownerRegistration?: VerticalRuntimeRegistration,
) {
  // pg accepts query parameters that override URL authority or read SSL files. The
  // optional disposable fixture seam accepts no query configuration; defaults stay unchanged.
  if (options.connections !== undefined) {
    const { admin, runtime } = options.connections;
    const hasQueryParameters = yield* Effect.try({
      catch: (cause) => unavailable(cause, 'Native Read isolated database configuration failed'),
      try: () =>
        [admin, runtime].some((connection) => new URL(Redacted.value(connection.connectionString)).search !== ''),
    });
    if (hasQueryParameters) {
      return yield* unavailable(undefined, 'Native Read fixture overrides require one isolated localhost database');
    }
  }
  const suppliedConfiguration =
    options.connections === undefined
      ? undefined
      : yield* parseDatabaseConnectionPair({
          DATABASE_ADMIN_URL: Redacted.value(options.connections.admin.connectionString),
          DATABASE_URL: Redacted.value(options.connections.runtime.connectionString),
        }).pipe(Effect.mapError((cause) => unavailable(cause, 'Native Read isolated database configuration failed')));
  if (suppliedConfiguration !== undefined) {
    const { admin, runtime } = suppliedConfiguration;
    if (
      !['localhost', '127.0.0.1'].includes(admin.host) ||
      admin.host !== runtime.host ||
      admin.port !== runtime.port ||
      admin.database !== runtime.database ||
      !admin.database.startsWith('ontos_test_party_gateway_')
    ) {
      return yield* unavailable(undefined, 'Native Read fixture overrides require one isolated localhost database');
    }
  }
  const owner = Option.getOrUndefined(
    yield* loadNativeOwnerRuntimeOptions(options.expectedDeployment, ownerRegistration, options.moduleId),
  );
  const ownedRuntimeOptions = owner;
  const { configuration, spiceConfiguration } = yield* Effect.all(
    {
      configuration: (suppliedConfiguration === undefined
        ? loadDatabaseConnectionPair()
        : Effect.succeed(suppliedConfiguration)
      ).pipe(Effect.mapError((cause) => unavailable(cause, 'Native Read database configuration failed'))),
      spiceConfiguration: loadSpiceDbConfig().pipe(
        Effect.mapError((cause) => unavailable(cause, 'Native Read SpiceDB configuration failed')),
      ),
    },
    { concurrency: 2 },
  );
  if (
    spiceConfiguration.deploymentEnvironment === 'stage' ||
    spiceConfiguration.deploymentEnvironment === 'production'
  ) {
    return yield* unavailable();
  }
  const crypto = yield* SecureRandom.SecureRandom;
  const nextId = () => crypto.uuidV4();
  const { authBindingId, legalEntityId, principalId, tenantId } = yield* Effect.all(
    {
      authBindingId: nextId(),
      legalEntityId: nextId(),
      principalId: nextId(),
      tenantId: nextId(),
    },
    { concurrency: 1 },
  );
  const binding = fixtureBinding(options.authMethod);
  const principal = yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
    authBindingId,
    authContextRef: `better-auth-${binding.prefix}:native-read-test-${principalId}`,
    authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
    authMethod: binding.authMethod,
    legalEntityId,
    principalId,
    tenantId,
  }).pipe(Effect.mapError(unavailable));
  const secondaryPrincipal =
    owner === undefined
      ? undefined
      : yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
          ...principal,
          authBindingId: yield* nextId(),
          principalId: yield* nextId(),
        }).pipe(Effect.mapError(unavailable));
  // The native pools must remain open while outer-scope cleanup runs.
  const resourcesScope = yield* Scope.make();
  yield* Effect.addFinalizer((exit) => Scope.close(resourcesScope, exit));
  const { admin, database } = yield* Effect.all(
    {
      admin: makeCoreDatabase(configuration.admin, DATABASE_POOLS.operator).pipe(
        Scope.provide(resourcesScope),
        Effect.mapError(unavailable),
      ),
      database: makeCoreDatabase(configuration.runtime, DATABASE_POOLS.ownerRequest).pipe(
        Scope.provide(resourcesScope),
        Effect.mapError(unavailable),
      ),
    },
    { concurrency: 2 },
  );
  const role = yield* database.executor
    .execute<{ readonly rolbypassrls: boolean; readonly rolsuper: boolean }>(
      sql`select rolbypassrls, rolsuper from pg_roles where rolname = current_user`,
      'objects',
    )
    .pipe(Effect.mapError((cause) => unavailable(cause, 'Native Read runtime PostgreSQL role probe failed')));
  const roleIsSafe = Schema.is(
    Schema.Tuple([Schema.Struct({ rolbypassrls: Schema.Literal(false), rolsuper: Schema.Literal(false) })]),
  );
  if (!roleIsSafe(role)) {
    return yield* unavailable();
  }
  const client = yield* Effect.acquireRelease(
    Effect.try({ catch: unavailable, try: () => openSpiceDbGrpcRpc(spiceConfiguration, 10_000) }),
    (connection) => Effect.sync(() => connection.close()),
  );
  const relationships = new Map<string, v1.Relationship>();
  let ownerProducerStarted = owner !== undefined;
  const remember = (values: readonly v1.Relationship[]) => {
    for (const value of values) {
      const key = `${value.resource?.objectType}:${value.resource?.objectId}:${value.relation}:${value.subject?.object?.objectType}:${value.subject?.object?.objectId}`;
      relationships.set(key, value);
    }
  };
  const write = (values: readonly v1.Relationship[], operation: v1.RelationshipUpdate_Operation) => {
    const request = v1.WriteRelationshipsRequest.create({
      updates: values.map((relationship) => ({ operation, relationship })),
    });
    return client.writeRelationships(request).pipe(Effect.mapError(unavailable), Effect.asVoid);
  };
  const cleanUnusedCoreContext = Effect.fn('NativeReadTestContext.cleanupUnused')(function* cleanUnusedCoreContext() {
    if (ownerProducerStarted && options.ownerFixtureRetention === 'retain-complete-context') {
      return;
    }
    yield* admin.executor.transaction(
      Effect.fn('NativeReadTestContext.cleanup')(function* cleanNativeContext(transaction: CoreTransaction) {
        yield* transaction.delete(dataAccessEvents).where(eq(dataAccessEvents.tenantId, tenantId));
        yield* transaction.delete(tenantModuleStates).where(eq(tenantModuleStates.tenantId, tenantId));
        yield* transaction.delete(principalAuthBindings).where(eq(principalAuthBindings.tenantId, tenantId));
        yield* transaction.delete(principals).where(eq(principals.tenantId, tenantId));
        yield* transaction.delete(legalEntities).where(eq(legalEntities.tenantId, tenantId));
        yield* transaction.delete(tenants).where(eq(tenants.tenantId, tenantId));
      }),
    );
  });
  yield* Effect.addFinalizer(() => {
    const revoke =
      relationships.size === 0
        ? Effect.void
        : write([...relationships.values()], v1.RelationshipUpdate_Operation.DELETE);
    return revoke.pipe(Effect.ensuring(cleanUnusedCoreContext().pipe(Effect.orDie)), Effect.orDie);
  });
  yield* admin.executor
    .transaction(
      Effect.fn('NativeReadTestContext.seed')(function* seedNativeContext(transaction: CoreTransaction) {
        yield* transaction.insert(tenants).values({
          defaultLocale: 'en',
          name: 'Isolated native Read test',
          slug: `native-read-${tenantId}`,
          status: 'active',
          tenantId,
        });
        yield* transaction.insert(legalEntities).values({
          legalEntityId,
          legalName: 'Native Read test entity',
          registrationCountry: 'CZ',
          registrationNumber: legalEntityId,
          status: 'active',
          tenantId,
        });
        yield* transaction.insert(principals).values({
          displayName: 'Native Read test principal',
          kind: binding.kind,
          principalId,
          status: 'active',
          tenantId,
        });
        yield* transaction.insert(principalAuthBindings).values({
          authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
          principalAuthBindingId: authBindingId,
          principalId,
          provider: 'better_auth',
          providerSubjectId: principalId,
          status: 'active',
          subjectType: binding.subjectType,
          tenantId,
        });
        if (secondaryPrincipal !== undefined) {
          yield* transaction.insert(principals).values({
            displayName: 'Unprivileged native owner test principal',
            kind: binding.kind,
            principalId: secondaryPrincipal.principalId,
            status: 'active',
            tenantId,
          });
          yield* transaction.insert(principalAuthBindings).values({
            authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
            principalAuthBindingId: secondaryPrincipal.authBindingId,
            principalId: secondaryPrincipal.principalId,
            provider: 'better_auth',
            providerSubjectId: secondaryPrincipal.principalId,
            status: 'active',
            subjectType: binding.subjectType,
            tenantId,
          });
        }
        yield* transaction
          .insert(tenantModuleStates)
          .values({ moduleKey: options.moduleId, state: 'active', tenantId });
      }),
    )
    .pipe(Effect.mapError(unavailable));
  // An owner with dedicated database identities supplies its enrollment; Core-only owners enroll none.
  const databaseIdentities = Option.getOrElse(yield* Effect.serviceOption(DatabaseIdentityEnrollmentContext), () =>
    defineDatabaseIdentityEnrollment([]),
  );
  // Core's bootstrap writer installs the tenant scope, which only an enrolled runtime role may do.
  yield* initializeNativeOwnerAccessScopes(
    owner !== undefined,
    database.executor,
    databaseIdentities,
    principal,
    legalEntityId,
  );
  const legalEntityObjectId = yield* requiredObjectId(toLegalEntityAccessObjectId(tenantId, legalEntityId));
  const moduleObjectId = yield* requiredObjectId(toModuleAccessObjectId(tenantId, legalEntityId, options.moduleId));
  remember([
    relation('tenant', tenantId, 'member', 'principal', principalId),
    relation('legal_entity', legalEntityObjectId, 'tenant', 'tenant', tenantId),
    relation('legal_entity', legalEntityObjectId, 'member', 'principal', principalId),
    relation('module_access', moduleObjectId, 'legal_entity', 'legal_entity', legalEntityObjectId),
    relation('module_access', moduleObjectId, 'accessor', 'principal', principalId),
  ]);
  if (secondaryPrincipal !== undefined) {
    remember([
      relation('tenant', tenantId, 'member', 'principal', secondaryPrincipal.principalId),
      relation('legal_entity', legalEntityObjectId, 'member', 'principal', secondaryPrincipal.principalId),
      relation('module_access', moduleObjectId, 'accessor', 'principal', secondaryPrincipal.principalId),
    ]);
  }
  yield* Effect.forEach(
    options.contextPermissions,
    Effect.fn('NativeReadTestContext.permission')(function* permissionRelations(permission) {
      const id = yield* requiredObjectId(
        toContextPermissionAccessObjectId(tenantId, legalEntityId, { moduleId: options.moduleId, permission }),
      );
      remember([
        relation('context_permission', id, 'tenant', 'tenant', tenantId),
        relation('context_permission', id, 'grantee', 'principal', principalId),
      ]);
    }),
    { concurrency: 1 },
  );
  yield* write([...relationships.values()], v1.RelationshipUpdate_Operation.TOUCH);
  // The scope's company check is the access gate's question; this harness builds the legacy SpiceDB
  // graph only, so its scope answers exactly the company the fixture resolved.
  const { contextAccess, scopeResolver } = yield* Effect.all(
    {
      contextAccess: makeContextAccessLive(),
      scopeResolver: makeOperationalScopeResolver(
        makeOperationalScopeRepository(database, databaseIdentities),
        makeTestOperationalScopeAccess(),
      ),
    },
    { concurrency: 1 },
  );
  const moduleStateGate = makeModuleStateGate(makeTenantModuleStateService(database));
  const gateway = makeModuleEntrypointGateway(moduleStateGate);
  const accessDecision = nativeReadAccessGate(options);
  const optionalOwnerRegistration = yield* Effect.serviceOption(NativeReadTestOwnerRegistration);
  const runtimeOptions =
    ownedRuntimeOptions ??
    Option.match(optionalOwnerRegistration, {
      onNone: () => ({}),
      onSome: (registration) => ({ ownerRegistration: registration }),
    });
  const runtime = makeReadRuntime(database, gateway, scopeResolver, contextAccess, {
    ...runtimeOptions,
    accessDecision,
    databaseIdentities,
  });
  const actionRuntime =
    ownedRuntimeOptions === undefined
      ? undefined
      : makeActionRuntime(database, makeActionRepository(crypto), yield* makeActionPermissionLive(), scopeResolver, {
          ...ownedRuntimeOptions,
          accessDecision,
          contextAccess,
          databaseIdentities,
          moduleEntrypointGateway: gateway,
          moduleStateGate,
        });
  const registry = staffAuthenticationNamespaceRegistryLayer(
    owner === undefined ? ['catalog'] : [owner.expectedDeployment.appId],
  );
  const layer = Layer.mergeAll(
    registry,
    Layer.succeed(ReadRuntime, runtime),
    Layer.succeed(ContextAccess, contextAccess),
    actionRuntime === undefined ? Layer.empty : Layer.succeed(ActionRuntime, actionRuntime),
  );
  const fixtureScope = (legalEntityScope: 'forbidden' | 'optional' | 'required' = 'required') => {
    const operationPrincipal = legalEntityScope === 'forbidden' ? Struct.omit(principal, ['legalEntityId']) : principal;
    return scopeResolver.resolve(
      owner === undefined
        ? {
            correlationId: `native-read-producer-${principalId}`,
            legalEntityScope,
            principal: operationPrincipal,
          }
        : {
            audience: owner.expectedDeployment.appId,
            correlationId: `native-owner-test-${principalId}`,
            legalEntityScope,
            principal: operationPrincipal,
          },
    );
  };
  const prepareOwner = Effect.fn('NativeReadTestContext.prepareOwner')(function* prepareOwner<
    Value,
    Failure,
    Requirements,
  >(
    producer: (
      transaction: ScopedTransactionExecutor,
      scope: OperationalScope,
    ) => Effect.Effect<Value, Failure, Requirements>,
  ): Effect.fn.Return<
    Value,
    Failure | OperationContextError | SqlError,
    Exclude<Requirements, CoreSearchStaffWriters>
  > {
    const scope = yield* fixtureScope();
    const produce = Effect.fn('NativeReadTestContext.produce')(function* produce(
      transaction: CoreTransaction,
    ): Effect.fn.Return<Value, Failure | OperationContextError, Exclude<Requirements, CoreSearchStaffWriters>> {
      const scoped = yield* installOperationalScope(transaction, scope, databaseIdentities);
      return yield* withFixtureStaffWriters(producer(scoped, scope));
    });
    ownerProducerStarted = true;
    return yield* database.executor.transaction(produce);
  });
  const resourceRelations = Effect.fn('NativeReadTestContext.resourceRelations')(function* exactResourceRelations(
    resource: NativeReadTestResource,
  ) {
    if (resource.tenantId !== tenantId || resource.moduleId !== options.moduleId) {
      return yield* unavailable();
    }
    const id = yield* requiredObjectId(toResourceAccessObjectId(tenantId, legalEntityId, resource));
    return [
      relation('resource', id, 'module', 'module_access', moduleObjectId),
      relation('resource', id, 'reader', 'principal', principalId),
    ];
  });
  const grantResource = (resource: NativeReadTestResource) =>
    resourceRelations(resource).pipe(
      Effect.flatMap((values) => {
        remember(values);
        return write(values, v1.RelationshipUpdate_Operation.TOUCH);
      }),
    );
  const revokeResource = (resource: NativeReadTestResource) =>
    resourceRelations(resource).pipe(
      Effect.flatMap((values) => write(values.slice(1), v1.RelationshipUpdate_Operation.DELETE)),
    );
  const mutateOwnerTarget = Effect.fn('NativeReadTestContext.mutateOwnerTarget')(function* mutateExactOwnerTarget(
    target: OwnerPermissionAccessTarget,
    scope: OperationalScope,
    operation: v1.RelationshipUpdate_Operation,
  ) {
    if (
      owner === undefined ||
      !isOwnerPermissionAccessTargetValid(target, scope, options.moduleId) ||
      scope.principalId !== principalId ||
      scope.tenantId !== tenantId ||
      (scope.legalEntityId !== legalEntityId && !(target.scope.kind === 'tenant' && scope.legalEntityId === undefined))
    ) {
      return yield* unavailable(
        undefined,
        'Native owner grants require the exact fixture actor, scope and bound owner target',
      );
    }
    const scopeRelation =
      target.scope.kind === 'tenant'
        ? relation('business_permission', target.objectId, 'tenant', 'tenant', tenantId)
        : relation('business_permission', target.objectId, 'legal_entity', 'legal_entity', legalEntityObjectId);
    const grantee = relation('business_permission', target.objectId, 'grantee', 'principal', principalId);
    const values = [scopeRelation, grantee];
    remember(values);
    return yield* write(operation === v1.RelationshipUpdate_Operation.DELETE ? [grantee] : values, operation);
  });
  const mutateActionExecution = (operation: v1.RelationshipUpdate_Operation) =>
    Effect.fn('NativeReadTestContext.actionExecution')(function* mutateExactActionExecution(
      registration: AnyActionRegistration,
    ) {
      if (
        owner === undefined ||
        !getVerticalRuntimeActions(owner.ownerRegistration).includes(registration) ||
        registration.descriptor.owningModuleKey !== options.moduleId
      ) {
        return yield* unavailable(undefined, 'Native executor grants require an exact registered owner Action');
      }
      const values = [
        relation(
          'action',
          toSpiceDbActionObjectId({
            actionKey: registration.descriptor.actionKey,
            legalEntityId,
            tenantId,
          }),
          'executor',
          'principal',
          principalId,
        ),
      ];
      remember(values);
      return yield* write(values, operation);
    });
  const mutateActionOwnerPermission = (operation: v1.RelationshipUpdate_Operation) =>
    Effect.fn('NativeReadTestContext.actionOwnerPermission')(function* mutateExactActionOwnerPermission<
      PayloadSchema extends Schema.ConstraintDecoder<unknown>,
      ResultSchema extends Schema.ConstraintDecoder<unknown>,
      DomainErrorSchema extends Schema.ConstraintDecoder<{ readonly _tag: string }>,
      DomainEvents extends DomainEventContractMap,
      Owner extends string,
      Services,
      Requirements,
    >(
      registration: ActionRegistration<
        PayloadSchema,
        ResultSchema,
        DomainErrorSchema,
        DomainEvents,
        Owner,
        Services,
        Requirements
      >,
      payload: Schema.Codec.Encoded<PayloadSchema>,
      targetIndex = 0,
    ) {
      if (owner === undefined || !getVerticalRuntimeActions(owner.ownerRegistration).includes(registration)) {
        return yield* unavailable(undefined, 'Native owner grants require an exact registered owner Action');
      }
      const { decoded, scope } = yield* Effect.all(
        {
          decoded: decodeActionPayload(registration.descriptor.payloadSchema, payload),
          scope: fixtureScope(registration.descriptor.legalEntityScope),
        },
        { concurrency: 2 },
      );
      const targets = yield* Effect.try({
        catch: unavailable,
        try: () => getActionOwnerPermissionTargetResolver(registration)?.(decoded, scope),
      });
      const target = targets?.[targetIndex];
      if (target === undefined) {
        return yield* unavailable(undefined, 'Native owner grant target is not declared by the Action');
      }
      return yield* mutateOwnerTarget(target, scope, operation);
    });
  const mutateReadOwnerPermission = (operation: v1.RelationshipUpdate_Operation) =>
    Effect.fn('NativeReadTestContext.readOwnerPermission')(function* mutateExactReadOwnerPermission<
      InputSchema extends Schema.ConstraintDecoder<unknown>,
      ResultSchema extends Schema.ConstraintDecoder<unknown>,
      Owner extends string,
      Services,
      Failure,
      Requirements,
      DomainErrorSchema extends Schema.ConstraintDecoder<{ readonly _tag: string }>,
    >(
      registration: ReadRegistration<
        InputSchema,
        ResultSchema,
        Owner,
        Services,
        Failure,
        Requirements,
        DomainErrorSchema
      >,
      input: Schema.Codec.Encoded<InputSchema>,
    ) {
      if (owner === undefined || !getVerticalRuntimeReads(owner.ownerRegistration).includes(registration)) {
        return yield* unavailable(undefined, 'Native owner grants require an exact registered owner Read');
      }
      const scope = yield* fixtureScope(registration.descriptor.legalEntityScope);
      const decoded = yield* Schema.decodeUnknownEffect(registration.descriptor.inputSchema, {
        onExcessProperty: 'error',
      })(input).pipe(Effect.mapError(unavailable));
      const resolver = getReadPermissionTargetResolver(registration);
      if (!Predicate.isFunction(resolver)) {
        return yield* unavailable(undefined, 'Native owner Read grant requires its exact owner target declaration');
      }
      const target = yield* Effect.try({ catch: unavailable, try: () => resolver(decoded, scope) });
      if (target.kind !== 'owner_permission') {
        return yield* unavailable(undefined, 'Native owner Read grant requires its exact owner target declaration');
      }
      return yield* mutateOwnerTarget(target.ownerPermission, scope, operation);
    });
  const ownerOutboxCount = () =>
    database.executor.transaction(
      Effect.fn('NativeReadTestContext.ownerOutboxCount')(function* countOwnerOutbox(transaction: CoreTransaction) {
        yield* installOperationalScope(transaction, yield* fixtureScope(), databaseIdentities);
        const rows = yield* transaction
          .select({ id: outboxMessages.outboxMessageId })
          .from(outboxMessages)
          .where(and(eq(outboxMessages.tenantId, tenantId), eq(outboxMessages.producerModuleKey, options.moduleId)));
        return rows.length;
      }),
    );
  const evidenceCount = () =>
    database.executor.transaction(
      Effect.fn('NativeReadTestContext.evidence')(function* nativeEvidenceCount(transaction: CoreTransaction) {
        yield* transaction.execute(
          sql`select set_config('ontos.tenant_id', ${tenantId}, true), set_config('ontos.legal_entity_id', ${legalEntityId}, true)`,
          'objects',
        );
        const rows = yield* transaction
          .select({ id: dataAccessEvents.dataAccessEventId })
          .from(dataAccessEvents)
          .where(and(eq(dataAccessEvents.tenantId, tenantId), eq(dataAccessEvents.principalId, principalId)));
        return rows.length;
      }),
    );
  return {
    actionRuntime,
    contextAccess,
    evidenceCount,
    grantActionExecution: mutateActionExecution(v1.RelationshipUpdate_Operation.TOUCH),
    grantActionOwnerPermission: mutateActionOwnerPermission(v1.RelationshipUpdate_Operation.TOUCH),
    grantReadOwnerPermission: mutateReadOwnerPermission(v1.RelationshipUpdate_Operation.TOUCH),
    grantResource,
    layer,
    ownerOutboxCount,
    prepareOwner,
    principal,
    revokeActionExecution: mutateActionExecution(v1.RelationshipUpdate_Operation.DELETE),
    revokeActionOwnerPermission: mutateActionOwnerPermission(v1.RelationshipUpdate_Operation.DELETE),
    revokeReadOwnerPermission: mutateReadOwnerPermission(v1.RelationshipUpdate_Operation.DELETE),
    revokeResource,
    runtime,
    secondaryPrincipal,
  };
});

export interface VerifiedNativeReadScopeInput extends Pick<OperationalScopeRequest, 'correlationId'> {
  readonly audience: string;
  readonly entrypoint: ModuleEntrypointDescriptor;
  /** Exact production verifier.verifyAndRedeem result; plain decoded/copied contexts are refused. */
  readonly principal: TrustedPrincipalContext;
}

const verifiedNativeReadRevision = (input: VerifiedNativeReadScopeInput) => {
  const { principal } = input;
  const revision = readVerifiedGatewayCompositionRevision(principal);
  const assertion = readVerifiedGatewayScopeAssertion(principal);
  if (
    !isVerifiedGatewayPrincipalContext(principal) ||
    !Schema.is(TrustedPrincipalContextSchema)(principal) ||
    principal.authenticationNamespaceId !== STAFF_AUTHENTICATION_NAMESPACE_ID ||
    principal.legalEntityId === undefined ||
    revision === undefined ||
    assertion === undefined ||
    assertion.audience !== input.audience ||
    !Schema.is(transportIdentifier)(input.correlationId) ||
    !Schema.is(ModuleEntrypointSchema)(input.entrypoint) ||
    input.entrypoint.scope !== 'tenant' ||
    input.entrypoint.access !== 'read' ||
    input.entrypoint.authorization.kind !== 'protected'
  ) {
    return Option.none();
  }
  return Option.some(revision);
};

/** Native owner-factory probe only; does not execute or authorize the owning business Read handler. */
export const withVerifiedNativeReadScope = Effect.fn('NativeReadTestContext.withVerifiedScope')(
  function* withVerifiedNativeReadScopeEffect<Value, Failure, Requirements>(
    input: VerifiedNativeReadScopeInput,
    observe: (
      transaction: ScopedTransactionExecutor,
      scope: OperationalScope,
      compositionRevision: string,
    ) => Effect.Effect<Value, Failure, Requirements>,
  ): Effect.fn.Return<
    Value,
    | Failure
    | EffectDrizzleQueryError
    | NativeReadTestError
    | SqlError
    | OperationContextError
    | ModuleStateGateError
    | ApplicationCompositionAuthorityError,
    Requirements | SecureRandom.SecureRandom | Scope.Scope | AuthenticationNamespaceRegistry
  > {
    const { principal } = input;
    const admittedRevision = verifiedNativeReadRevision(input);
    if (Option.isNone(admittedRevision)) {
      return yield* unavailable(undefined, 'A genuine redeemed Staff gateway principal and Tenant Read are required');
    }
    const revision = admittedRevision.value;
    const namespaceRegistry = yield* AuthenticationNamespaceRegistry;
    const namespace = yield* namespaceRegistry
      .lookup(STAFF_AUTHENTICATION_NAMESPACE_ID)
      .pipe(Effect.mapError(unavailable));
    if (Option.isNone(namespace) || namespace.value.provider !== 'better_auth') {
      return yield* unavailable(undefined, 'The production Staff authentication namespace is required');
    }
    const configuration = yield* loadDatabaseConfig({ envPath: '/dev/null', identity: SHARED_RUNTIME_IDENTITY }).pipe(
      Effect.mapError((cause) => unavailable(cause, 'Native verified Read runtime configuration failed')),
    );
    const database = yield* makeCoreDatabase(configuration, DATABASE_POOLS.ownerRequest).pipe(
      Effect.mapError(unavailable),
    );
    const role = yield* database.executor.execute<{
      readonly rolbypassrls: boolean;
      readonly role_name: string;
      readonly rolsuper: boolean;
    }>(
      sql`select current_user as role_name, rolbypassrls, rolsuper from pg_roles where rolname = current_user`,
      'objects',
    );
    if (
      !Schema.is(
        Schema.Tuple([
          Schema.Struct({
            rolbypassrls: Schema.Literal(false),
            role_name: Schema.Literal('ontos_runtime'),
            rolsuper: Schema.Literal(false),
          }),
        ]),
      )(role)
    ) {
      return yield* unavailable(undefined, 'Native verified Read requires the restricted runtime database role');
    }
    const resolver = yield* makeOperationalScopeResolver(
      makeOperationalScopeRepository(database, defineDatabaseIdentityEnrollment([])),
      makeTestOperationalScopeAccess(),
    );
    const scope = yield* resolver.resolve({
      audience: input.audience,
      correlationId: input.correlationId,
      legalEntityScope: 'required',
      principal,
    });
    if (
      scope.legalEntityId === undefined ||
      !isVerifiedGatewayPrincipalContext(scope) ||
      readVerifiedGatewayCompositionRevision(scope) !== revision ||
      readVerifiedGatewayScopeAssertion(scope)?.audience !== input.audience
    ) {
      return yield* unavailable(undefined, 'Native verified Read scope provenance was not preserved');
    }
    const gateway = makeModuleEntrypointGateway(makeModuleStateGate(makeTenantModuleStateService(database)));
    const snapshot = yield* gateway.prepareSnapshot(scope, [input.entrypoint]);
    yield* gateway.check(snapshot, input.entrypoint);
    return yield* database.executor.transaction(
      Effect.fn('NativeReadTestContext.withVerifiedScopeTransaction')(
        function* verifiedScopeTransaction(
          transaction,
        ): Effect.fn.Return<
          Value,
          Failure | EffectDrizzleQueryError | OperationContextError | ApplicationCompositionAuthorityError | SqlError,
          Requirements
        > {
          yield* lockApplicationCompositionAuthority(transaction, revision, 'read');
          const scoped = yield* installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([]));
          return yield* observe(scoped, scope, revision);
        },
      ),
    );
  },
);
