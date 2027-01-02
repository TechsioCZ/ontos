import { RetailPartyDetailExecutor } from '../../src/integrations/retail-party-detail-executor.ts';
import { PrincipalIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { RetailPortalProfileBindingReadRequestSchema } from '../../shared/apis/retail-portal-profile-binding-read.ts';
import { CommerceEnrollmentAttemptUnavailable } from '../../src/enrollment/attempts/errors.ts';
import type { ActiveApplicationCompositionLoad } from '@app/core-runtime/modules/active-application-composition';
import {
  ActiveApplicationCompositionConfigLive,
  ActiveApplicationCompositionService,
  loadActiveApplicationComposition,
} from '@app/core-runtime/modules/active-application-composition';
import { partyRegistryApiContract } from '@app/party-registry/api';
import { executePartyDetailWithAuthorization } from '@app/party-registry/api/client';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import {
  ResendEmailDeliveryConfigLive,
  ResendEmailDeliveryLive,
  RESEND_EMAILS_ENDPOINT,
} from '@app/email-delivery/resend';
import {
  ProfilePersistenceDependencyFailure,
  profilePersistenceServicesForTransaction,
} from '../../src/persistence/profile-persistence.ts';
import {
  CorePersistenceLive,
  ContextAccessLive,
  DatabaseConfigLive,
  loadDatabaseConnectionPair,
  loadDatabaseConfig,
  SHARED_RUNTIME_IDENTITY,
  DATABASE_POOLS,
  CoreDatabasePool,
} from '@app/core-runtime';
import { extractOutboxWorkerSubscriptions } from '@app/core-runtime/outbox/worker';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import { NodeCrypto, NodeHttpServer, NodeRuntime, NodeServices, NodeSocket } from '@effect/platform-node';
import { HttpApiBuilder, createEffectBffTestHandler, defineEffectBff } from '@modern-js/bff-effect/effect-edge';
import {
  Array as EffectArray,
  Clock,
  Config,
  Context,
  FileSystem,
  Path,
  Effect,
  Layer,
  Logger,
  Option,
  Order,
  Redacted,
  Ref,
  References,
  Result,
  Schema,
  Stream,
} from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Socket } from 'effect/socket';
import { ChildProcess } from 'effect/process';
import { FetchHttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';

import { CommerceCustomerContextApiRuntime } from '../../api/commerce-customer-context-api-runtime.ts';
import {
  commerceCustomerContextApiRuntimeLayer,
  productionActionRuntimeLive,
  productionReadRuntimeLive,
  commercePortalAuthRealmLive,
  commercePortalAuthVerificationHttpExecutorLive,
  commercePortalAuthVerificationProviderLive,
} from '../../api/index.ts';
import { bindGatewayPrincipalVerifier } from '@app/gateway-principal-verifier/server';
import { ActionPrincipalVerifierLive } from '../../api/auth/action-principal.ts';
import {
  GatewayAssertionRedemptionDatabaseLive,
  GatewayAssertionRedemptionLive,
  gatewayAssertionRedemptionPgClient,
} from '../../api/auth/gateway-assertion-redemption.ts';
import { CommercePortalAuthConfigLive } from '../../api/portal-auth/provider/config.ts';
import { CommercePortalAuthSessionPossessionLive } from '../../api/portal-auth/provider/session-possession.ts';
import { commercePortalAuthVerificationApiLive } from '../../api/portal-auth/verification-http/server.ts';
import { commercePortalAuthVerificationWorkloadAuthorizationLive } from '../../api/portal-auth/verification-http/workload-authorization.ts';
import {
  CommercePortalAuthVerificationWorkloadGrantConfiguration,
  CommercePortalAuthVerificationWorkloadGrantsSchema,
} from '../../api/portal-auth/verification-http/workload-grants.ts';
import { CommerceEnrollmentProofServiceLive } from '../../src/enrollment/attempts/enrollment-proof-service.ts';
import {
  commerceEnrollmentOwnerAttemptStoreForRun,
  CommerceEnrollmentOwnerTransactionRunner,
} from '../../src/enrollment/orchestration/owner-transition-production.ts';
import type { JourneyTransitionSpec } from '../../src/enrollment/journeys/journey-contracts.ts';
import { retailSelfEnrollmentJourneyDefinition } from '../../src/enrollment/journeys/retail-self-enrollment-contracts.ts';
import { CommerceEnrollmentOwnerTransactionRunnerLive } from '../../src/enrollment/orchestration/owner-transaction-runner.ts';
import { CommercePortalAuthDatabaseLive } from '../../src/portal-auth/persistence/portal-auth-database.ts';
import { CommercePortalAuthSessionReaderLive } from '../../src/portal-auth/persistence/portal-auth-session-reader.ts';
import {
  CommercePortalAuthVerificationApi,
  commercePortalAuthVerificationProblems,
} from '../../shared/portal-auth-verification.ts';
import { PgClient } from '@effect/sql-pg';
import { Reactivity } from 'effect/reactivity';
import { getTableName } from 'drizzle-orm';
import { commercePortalAuthRuntimeTableGrants } from '../../scripts/bootstrap-portal-auth-runtime-role.mts';
import { COMMERCE_PORTAL_AUTH_TABLES } from '../../src/portal-auth/persistence/portal-auth-tables.ts';
import {
  EnrollmentAttemptIdSchema,
  EnrollmentLegalEntityIdSchema,
  EnrollmentTenantIdSchema,
  EnrollmentResourceIdSchema,
  ReadEnrollmentAttemptInputSchema,
  ReadEnrollmentOwnerOperationInputSchema,
} from '../../shared/enrollment-contracts.ts';
import {
  CommercePortalAuthEnrollmentInvalidProblemSchema,
  CommercePortalAuthEnrollmentAuthenticationProblemSchema,
  CommercePortalAuthEnrollmentForbiddenProblemSchema,
  CommercePortalAuthEnrollmentNotFoundProblemSchema,
  CommercePortalAuthEnrollmentJourneyUnavailableProblemSchema,
  CommercePortalAuthEnrollmentConflictProblemSchema,
  CommercePortalAuthEnrollmentIdempotencyConflictProblemSchema,
  CommercePortalAuthEnrollmentRateLimitedProblemSchema,
  CommercePortalAuthEnrollmentUnavailableProblemSchema,
} from '../../shared/portal-auth/enrollment-api.ts';
import { CommercePortalAuthEnrollmentAttemptProjectionSchema } from '../../api/portal-auth/enrollment/contracts.ts';
import { COMMERCE_CUSTOMER_CONTEXT_API_PREFIX } from '../../shared/deployment-paths.ts';
import { CommercePortalAuthProviderSubjectIdSchema } from '../../api/portal-auth/session/contracts.ts';
import {
  CommerceSessionReferenceSchema,
  VerifyExternalAuthenticationResultSchema,
} from '../../shared/portal-auth-contracts.ts';
import {
  externalIdentityProblems,
  ExternalIdentityUnauthorizedProblemSchema,
} from '@app/shared-contracts/external-identity';
import { outboxWorkers } from '../../src/workers/index.ts';
import { ultramodernApiMarker, ultramodernDeliveryUnit } from '../../shared/ultramodern-build.ts';
import { holdOwnStoreCopy, receiveModuleCredentialHandover } from '../../../../scripts/zerops/module-credentials.mts';
import { fixturePreflightDatabaseLive } from './database-identities.ts';

class RetainedConsentOwnerFixtureError extends Schema.TaggedError<RetainedConsentOwnerFixtureError>()(
  'RetainedConsentOwnerFixtureError',
  { stage: Schema.String },
) {}
const CUSTOMER_CONTEXT_APP_ID = 'commerce-customer-context';
const failed = (stage: string) => new RetainedConsentOwnerFixtureError({ stage });
const bindingObservationStage = 'retail-binding-observation';
const observeBindingTag = 'observe-binding';
interface OwnedVerificationInbox {
  expectedAddress?: string;
  link?: Redacted.Redacted;
}
const invalidDeliveryMessage = 'Invalid owned delivery';
const providerSchemaInventory = 'provider-schema-inventory';
const providerAdminDatabase = 'provider-admin-database';
const providerRuntimeRole = 'provider-runtime-role';
const enrollCommand = Schema.TaggedStruct('enroll', {
  authorization: Schema.RedactedFromValue(Schema.String),
  partyRef: EnrollmentResourceIdSchema,
  sellingLegalEntityId: EnrollmentLegalEntityIdSchema,
});
const observeEnrollmentCommand = Schema.TaggedStruct('observe-enrollment', {
  attemptId: EnrollmentAttemptIdSchema,
  authorization: Schema.RedactedFromValue(Schema.String),
});
const observePartyCommand = Schema.TaggedStruct('observe-party', {});
const observeBindingCommand = Schema.TaggedStruct(observeBindingTag, {
  authorization: Schema.RedactedFromValue(Schema.String),
  bindingId: RetailPortalProfileBindingReadRequestSchema.fields.bindingRef.fields.resourceId,
  principalId: PrincipalIdSchema,
  profileId: RetailPortalProfileBindingReadRequestSchema.fields.profileRef.fields.resourceId,
});
const commandSchema = Schema.Union([
  observeBindingCommand,
  enrollCommand,
  observeEnrollmentCommand,
  observePartyCommand,
  Schema.TaggedStruct('sign-out', {}),
]);
const startedSchema = Schema.Struct({
  attempt: CommercePortalAuthEnrollmentAttemptProjectionSchema,
  outcome: Schema.Literals(['CREATED', 'EXISTING']),
});
const sessionSchema = Schema.Struct({
  session: Schema.Struct({
    providerSubjectId: CommercePortalAuthProviderSubjectIdSchema,
    sessionRef: CommerceSessionReferenceSchema,
  }),
  state: Schema.Literal('authenticated'),
});
const emailSchema = Schema.Struct({
  subject: Schema.String,
  text: Schema.RedactedFromValue(Schema.String),
  to: Schema.Tuple([Schema.String]),
});
const bounded = Effect.timeoutOrElse({ duration: '20 seconds', orElse: () => Effect.fail(failed('deadline')) });
const enrollmentBodyStage = 'enrollment-body';
const publishedEnrollmentProblemSchema = Schema.Union([
  CommercePortalAuthEnrollmentInvalidProblemSchema,
  CommercePortalAuthEnrollmentAuthenticationProblemSchema,
  CommercePortalAuthEnrollmentForbiddenProblemSchema,
  CommercePortalAuthEnrollmentNotFoundProblemSchema,
  CommercePortalAuthEnrollmentJourneyUnavailableProblemSchema,
  CommercePortalAuthEnrollmentConflictProblemSchema,
  CommercePortalAuthEnrollmentIdempotencyConflictProblemSchema,
  CommercePortalAuthEnrollmentRateLimitedProblemSchema,
  CommercePortalAuthEnrollmentUnavailableProblemSchema,
]);
const enrollmentObservationStage = 'enrollment-observation';
const ownerHandlerStage = 'owner-handler';
const coreTransportResultSchema = Schema.Literals([
  'NOT_OBSERVED',
  'SUCCESS',
  'UNPUBLISHED_PROBLEM',
  'ExternalIdentityInvalidProblem',
  'ExternalIdentityUnauthorizedProblem',
  'ExternalIdentityForbiddenProblem',
  'ExternalIdentityNotFoundProblem',
  'ExternalIdentityConflictProblem',
  'ExternalIdentityIneligibleProblem',
  'ExternalIdentityThrottledProblem',
  'ExternalIdentityInternalProblem',
  'ExternalIdentityUnavailableProblem',
  'GatewayReloadRequiredProblem',
]);
const enrollmentObservationSchema = Schema.TaggedStruct(enrollmentObservationStage, {
  attemptStatus: Schema.Literals([
    'FAILED',
    'IN_PROGRESS',
    'VERIFICATION_REQUIRED',
    'COMPLETE',
    'RECONCILIATION_REQUIRED',
    'TERMINATED',
  ]),
  continuation: Schema.Literals([
    'NOT_OBSERVED',
    'FAILURE_LOGGED',
    'UNKNOWN_HALT',
    'ATTEMPT_TERMINAL',
    'IN_FLIGHT',
    'NO_OWNER_EFFECT',
    'OWNER_REJECTED',
    'RECONCILIATION_REQUIRED',
    'VERIFICATION_REQUIRED',
  ]),
  coreReadAuthentication: Schema.Literals(['NOT_OBSERVED', 'MISSING', 'INVALID', 'UNUSABLE', 'OTHER']),
  coreReadCredential: Schema.Struct({ matchesConfigured: Schema.Boolean, present: Schema.Boolean }),
  coreTransport: Schema.Struct({
    activate: coreTransportResultSchema,
    read: coreTransportResultSchema,
    reserve: coreTransportResultSchema,
  }),
  phases: Schema.Array(
    Schema.Struct({
      phase: Schema.Literals([
        'provider.account.create',
        'party.candidate.submit',
        'commerce.customer-context.ensure-retail-customer-profile',
        'commerce.customer-context.bind-retail-portal-profile',
      ]),
      status: Schema.Literals([
        'NOT_STARTED',
        'IN_PROGRESS',
        'SUCCEEDED',
        'FAILED',
        'INDETERMINATE',
        'RECONCILIATION_REQUIRED',
      ]),
    }),
  ),
  providerVerification: Schema.Struct({
    authorizationPresent: Schema.Boolean,
    received: Schema.Boolean,
    result: Schema.Literals([
      'NOT_OBSERVED',
      'INVALID_RESPONSE',
      'ALLOWED',
      'REJECTED',
      'UNAVAILABLE',
      'CommercePortalAuthVerificationInvalidProblem',
      'CommercePortalAuthVerificationUnauthorizedProblem',
      'CommercePortalAuthVerificationForbiddenProblem',
      'CommercePortalAuthVerificationUnavailableProblem',
    ]),
    status: Schema.Literals([0, 200, 400, 401, 403, 404, 500, 503]),
  }),
});
// Mutable private transport observation; no owner or authority facts are changed.
interface ContinuationObservation {
  continuation: typeof enrollmentObservationSchema.Type.continuation;
  coreReadAuthentication: typeof enrollmentObservationSchema.Type.coreReadAuthentication;
  coreReadCredential: { matchesConfigured: boolean; present: boolean };
  coreTransport: {
    activate: typeof coreTransportResultSchema.Type;
    read: typeof coreTransportResultSchema.Type;
    reserve: typeof coreTransportResultSchema.Type;
  };
  providerVerification: typeof enrollmentObservationSchema.Type.providerVerification;
}
const commandFailureStageSchema = Schema.Literals([
  bindingObservationStage,
  'deadline',
  enrollmentObservationStage,
  'duplicate-enrollment',
  enrollmentBodyStage,
  'enrollment-identity',
  'public-enrollment',
  'public-request',
  'public-session',
  'public-sign-in',
  'public-verification',
  'session-body',
  'session-cookie',
  'sign-out',
  'verification-body',
  'verification-not-delivered',
  'verification-required',
  'verification-required-body',
]);
const commandOperationSchema = Schema.Literals([
  'CLAIM_COMMAND',
  'OBSERVE_ENROLLMENT',
  'START_ENROLLMENT',
  'REQUIRE_VERIFICATION',
  'VERIFY_EMAIL',
  'SIGN_IN',
  'READ_SESSION',
  'SIGN_OUT',
]);
const failureHttpStatusSchema = Schema.Literals([400, 401, 403, 404, 409, 422, 429, 503]);
const failureProblemCodeSchema = Schema.Literals([
  'invalid_request',
  'authentication_required',
  'session_required',
  'enrollment_rejected',
  'origin_not_trusted',
  'attempt_not_found',
  'enrollment_journey_unavailable',
  'idempotency_key_reused',
  'enrollment_binding_pending',
  'rate_limited',
  'enrollment_unavailable',
  'UNKNOWN_PROBLEM',
]);
const commandFailureSchema = Schema.TaggedStruct('command-failed', {
  code: Schema.Literal('retained_consent_fixture_failure'),
  command: Schema.Literals(['enroll', 'sign-out', 'observe-enrollment', 'observe-party', observeBindingTag]),
  httpStatus: Schema.optionalKey(failureHttpStatusSchema),
  operation: commandOperationSchema,
  problemCode: Schema.optionalKey(failureProblemCodeSchema),
  stage: commandFailureStageSchema,
});
const serverPartyObservationSchema = Schema.TaggedStruct('server-party-observation', {
  failure: Schema.Literals(['NONE', 'HTTP_STATUS', 'OTHER']),
  httpStatus: Schema.Literals([0, 400, 401, 403, 404, 409, 422, 429, 500, 503]),
  stage: Schema.Literals([
    'NOT_ENTERED',
    'FACTORY_BUILT',
    'FACTORY_MADE',
    'ENTERED',
    'COMPOSITION_LOADED',
    'GATEWAY_ISSUED',
    'PUBLIC_DETAIL_RETURNED',
    'RESOLVED',
  ]),
});
const BindingObservationStateSchema = Schema.Literals(['ACTIVE', 'REVOKED']);
const bindingObservationSchema = Schema.TaggedStruct(bindingObservationStage, {
  authorizationState: BindingObservationStateSchema,
  bindingState: BindingObservationStateSchema,
  current: Schema.Boolean,
  manageAllowed: Schema.Boolean,
  profileReadAllowed: Schema.Boolean,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});
const replySchema = Schema.Union([
  bindingObservationSchema,
  serverPartyObservationSchema,
  commandFailureSchema,
  enrollmentObservationSchema,
  Schema.TaggedStruct('enrolled', {
    attemptId: EnrollmentAttemptIdSchema,
    providerSubjectId: CommercePortalAuthProviderSubjectIdSchema,
    // The sign-in cookie the account holds: the possession proof an external gateway context requires.
    sessionCredential: Schema.RedactedFromValue(Schema.String),
    sessionRef: CommerceSessionReferenceSchema,
  }),
  Schema.TaggedStruct('signed-out', {}),
]);
const privateReply = Effect.fn('RetainedConsentOwner.privateReply')(function* privateReply(
  writer: Socket.Writer,
  reply: typeof replySchema.Encoded,
) {
  const line = yield* Schema.decodeUnknownEffect(replySchema)(reply).pipe(
    Effect.flatMap(Schema.encodeEffect(Schema.fromJsonString(replySchema))),
  );
  yield* writer.write(`${line}\n`).pipe(Effect.mapError(() => failed('private-reply')));
});

const openPrivateCommandSocket = Effect.fn('RetainedConsentOwner.privateSocket')(function* openPrivateCommandSocket() {
  const socketPath = yield* Config.String('ONTOS_RETAINED_CONSENT_SOCKET').pipe(
    Effect.mapError(() => failed('private-socket-config')),
  );
  const fs = yield* FileSystem.FileSystem;
  const socketPaths = yield* Path.Path;
  if (
    !socketPaths.isAbsolute(socketPath) ||
    socketPath.includes('\0') ||
    new TextEncoder().encode(socketPath).length > 96 ||
    socketPaths.basename(socketPath) !== 'native.sock'
  ) {
    return yield* failed('private-socket-path');
  }
  const directory = socketPaths.dirname(socketPath);
  const parent = yield* fs.stat(directory);
  if (parent.type !== 'Directory' || parent.mode % 0o1000 !== 0o700 || (yield* fs.realPath(directory)) !== directory) {
    return yield* failed('private-socket-parent');
  }
  const socket = yield* NodeSocket.makeNet({ openTimeout: '2 seconds', path: socketPath });
  const pull = yield* Socket.readerBytes(socket);
  const writer = yield* socket.writer;
  return { pull, writer };
});

const quoteIdentifier = (value: string) => `"${value.replaceAll('"', '""')}"`;
const grantOwnedPortalAuthTables = Effect.fn('RetainedConsentOwner.grantOwnedPortalAuthTables')(
  function* grantOwnedPortalAuthTables(
    creator: { readonly connectionString: string; readonly database: string; readonly user: string },
    runtimeRole: string,
  ) {
    if (!/^[a-z_][a-z0-9_]*$/u.test(runtimeRole)) {
      return yield* failed(providerRuntimeRole);
    }
    const admin = yield* PgClient.make({ maxConnections: 1, url: Redacted.make(creator.connectionString) }).pipe(
      Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
    );
    const identity = yield* admin
      .unsafe(`select current_database() as database, current_user as role`)
      .pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ database: Schema.String, role: Schema.String })])),
        ),
      );
    if (
      identity[0].database !== creator.database ||
      identity[0].role !== creator.user ||
      !/^ontos_test_party_gateway_[a-f0-9]{32}$/u.test(identity[0].database)
    ) {
      return yield* failed(providerAdminDatabase);
    }
    const role = yield* admin
      .unsafe(
        `select not rolsuper and not rolbypassrls and not rolcreatedb
      and not rolcreaterole and rolcanlogin as safe from pg_catalog.pg_roles where rolname=$1`,
        [runtimeRole],
      )
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ safe: Schema.Boolean })]))));
    if (!role[0].safe) {
      return yield* failed(providerRuntimeRole);
    }
    const expected = EffectArray.sort(COMMERCE_PORTAL_AUTH_TABLES.map(getTableName), Order.String);
    const actual = yield* admin
      .unsafe(`select tablename as name from pg_catalog.pg_tables
      where schemaname='commerce_auth' order by tablename`)
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ name: Schema.String })))));
    if (actual.length !== expected.length || actual.some((row, index) => row.name !== expected[index])) {
      return yield* failed(providerSchemaInventory);
    }
    // Database-local privileges only. The creator does not own the cluster role; inspect it
    // above and never CREATE/ALTER it, its password, or any default/global privilege.
    yield* admin.unsafe(`grant usage on schema commerce_auth to ${quoteIdentifier(runtimeRole)}`);
    for (const statement of commercePortalAuthRuntimeTableGrants(runtimeRole)) {
      yield* admin.unsafe(statement);
    }
    return yield* Effect.void;
  },
);
const migrateOwnedPortalAuth = Effect.fn('RetainedConsentOwner.migrateOwnedPortalAuth')(
  function* migrateOwnedPortalAuth(
    creator: { readonly connectionString: string; readonly database: string; readonly user: string },
    runtimeRole: string,
  ) {
    const configuredAdmin = yield* Config.Redacted('COMMERCE_PORTAL_AUTH_DATABASE_ADMIN_URL');
    if (Redacted.value(configuredAdmin) !== creator.connectionString) {
      return yield* failed(providerAdminDatabase);
    }
    for (const script of ['db:portal-auth:migrate', 'db:portal-auth:verify']) {
      if (script === 'db:portal-auth:verify') {
        yield* grantOwnedPortalAuthTables(creator, runtimeRole);
      }
      const child = yield* ChildProcess.make('mise', ['exec', '--', 'pnpm', script], {
        cwd: new URL('../../', import.meta.url).pathname,
        env: { APP_ENV_PATH: '/dev/null' },
        extendEnv: true,
        stderr: 'pipe',
        stdout: 'pipe',
      });
      const [code] = yield* Effect.all([child.exitCode, Stream.runDrain(child.stdout), Stream.runDrain(child.stderr)], {
        concurrency: 3,
      });
      if (Number(code) !== 0) {
        return yield* failed('provider-owner-migration');
      }
    }
    return yield* Effect.void;
  },
);

// Runtime-only observation: missing storage is reported, never created by an HTTP process.
const ownedDatabaseStage = 'owned-database';
const ownedProviderStorageIsReady = Effect.fn('RetainedConsentOwner.ownedProviderStorageIsReady')(
  function* ownedProviderStorageIsReady(runtime: Effect.Success<ReturnType<typeof loadDatabaseConfig>>) {
    const databaseName = new URL(runtime.connectionString).pathname.slice(1);
    if (!/^ontos_test_party_gateway_[a-f0-9]{32}$/u.test(databaseName)) {
      return yield* failed(ownedDatabaseStage);
    }
    const providerConnection = yield* Config.Redacted('COMMERCE_PORTAL_AUTH_DATABASE_URL');
    if (Redacted.value(providerConnection) !== runtime.connectionString) {
      return yield* failed('provider-database');
    }
    const observed = yield* PgClient.make({ maxConnections: 1, url: providerConnection }).pipe(
      Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
    );
    const identities = yield* observed
      .unsafe(`select current_database() as database, current_user as role,
      rolsuper as superuser, rolbypassrls as bypass from pg_catalog.pg_roles where rolname=current_user`)
      .pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(
            Schema.Tuple([
              Schema.Struct({
                bypass: Schema.Boolean,
                database: Schema.String,
                role: Schema.String,
                superuser: Schema.Boolean,
              }),
            ]),
          ),
        ),
      );
    if (
      identities[0].database !== databaseName ||
      identities[0].role !== runtime.expectedRole ||
      identities[0].superuser ||
      identities[0].bypass
    ) {
      return yield* failed(providerRuntimeRole);
    }
    const requiredTables = COMMERCE_PORTAL_AUTH_TABLES.map(getTableName);
    const readInventory = () =>
      observed
        .unsafe(`select c.relname as name,
      has_table_privilege(current_user,c.oid,'SELECT') and has_table_privilege(current_user,c.oid,'INSERT') and has_table_privilege(current_user,c.oid,'UPDATE') and has_table_privilege(current_user,c.oid,'DELETE') as usable
      from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace
      where n.nspname='commerce_auth' and c.relkind='r' order by c.relname`)
        .pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ name: Schema.String, usable: Schema.Boolean }))),
          ),
        );
    const inventory = yield* readInventory();
    if (inventory.length === 0) {
      const schema = yield* observed
        .unsafe(`select to_regnamespace('commerce_auth') is null as absent`)
        .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ absent: Schema.Boolean })]))));
      if (!schema[0].absent) {
        return yield* failed(providerSchemaInventory);
      }
      return false;
    }
    if (
      inventory.length !== requiredTables.length ||
      requiredTables.some((name) => !inventory.some((table) => table.name === name && table.usable))
    ) {
      return yield* failed(providerSchemaInventory);
    }
    return true;
  },
);

const prepareOwnedProviderStorage = Effect.fn('RetainedConsentOwner.prepareOwnedProviderStorage')(
  function* prepareOwnedProviderStorage() {
    const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
    if (
      connections.admin.database !== connections.runtime.database ||
      connections.admin.host !== connections.runtime.host ||
      connections.admin.port !== connections.runtime.port ||
      connections.admin.user === connections.runtime.user
    ) {
      return yield* failed(ownedDatabaseStage);
    }
    if (!(yield* ownedProviderStorageIsReady(connections.runtime))) {
      yield* migrateOwnedPortalAuth(connections.admin, connections.runtime.user);
      if (!(yield* ownedProviderStorageIsReady(connections.runtime))) {
        return yield* failed(providerSchemaInventory);
      }
    }
    return yield* Effect.void;
  },
);

const verifyPreparedProviderStorage = Effect.fn('RetainedConsentOwner.verifyPreparedProviderStorage')(
  function* verifyPreparedProviderStorage() {
    const runtime = yield* loadDatabaseConfig({ envPath: '/dev/null', identity: SHARED_RUNTIME_IDENTITY });
    if (!(yield* ownedProviderStorageIsReady(runtime))) {
      return yield* failed(providerSchemaInventory);
    }
    return yield* Effect.void;
  },
);

const readDeclaredEnrollmentPhases = Effect.fn('RetainedConsentOwner.readDeclaredEnrollmentPhases')(
  function* readDeclaredEnrollmentPhases(
    command: typeof observeEnrollmentCommand.Type,
    observation: Pick<
      typeof enrollmentObservationSchema.Type,
      'continuation' | 'coreReadAuthentication' | 'coreReadCredential' | 'coreTransport' | 'providerVerification'
    >,
  ) {
    const principal = yield* bindGatewayPrincipalVerifier(CUSTOMER_CONTEXT_APP_ID, ultramodernApiMarker).verify(
      command.authorization,
      { databaseTimeSeconds: Clock.currentTimeMillis.pipe(Effect.map((millis) => millis / 1000)) },
    );
    const input = yield* Schema.decodeUnknownEffect(ReadEnrollmentAttemptInputSchema)({
      portalEnrollmentAttemptId: command.attemptId,
      tenantId: principal.tenantId,
    });
    const runner = yield* CommerceEnrollmentOwnerTransactionRunner;
    const store = commerceEnrollmentOwnerAttemptStoreForRun({ tenantId: principal.tenantId }, runner.run);
    const attempt = yield* store.read(input);
    if (attempt.createdByPrincipalId !== principal.principalId || attempt.journey !== 'RETAIL_SELF_ENROLLMENT') {
      return yield* failed(enrollmentObservationStage);
    }
    const phases = yield* Effect.forEach((transition: JourneyTransitionSpec) =>
      Effect.gen(function* readDeclaredTransition() {
        const operationInput = yield* Schema.decodeUnknownEffect(ReadEnrollmentOwnerOperationInputSchema)({
          ...input,
          ownerModuleKey: transition.ownerModuleKey,
          transitionKey: transition.transitionKey,
        });
        const operation = yield* store.readOwnerOperation(operationInput).pipe(
          Effect.map(Option.some),
          Effect.catchTag('CommerceEnrollmentAttemptNotFound', () => Effect.succeed(Option.none())),
        );
        return yield* Schema.decodeUnknownEffect(enrollmentObservationSchema.fields.phases.value)({
          phase: transition.transitionKey,
          status: Option.isSome(operation) ? operation.value.status : 'NOT_STARTED',
        });
      }),
    )(retailSelfEnrollmentJourneyDefinition.requiredTransitions);
    return enrollmentObservationSchema.make({
      _tag: enrollmentObservationStage,
      ...observation,
      attemptStatus: attempt.state,
      phases,
    });
  },
);
interface ServerPartyObservation {
  _tag: typeof serverPartyObservationSchema.Type._tag;
  failure: typeof serverPartyObservationSchema.Type.failure;
  httpStatus: typeof serverPartyObservationSchema.Type.httpStatus;
  stage: typeof serverPartyObservationSchema.Type.stage;
}
const serverPartyObservation: ServerPartyObservation = {
  _tag: 'server-party-observation',
  failure: 'NONE',
  httpStatus: 0,
  stage: 'NOT_ENTERED',
};
const retainedServerScopeSchema = Schema.Struct({
  compositionRevision: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  legalEntityId: EnrollmentLegalEntityIdSchema,
  managerPrincipalId: PrincipalIdSchema,
  tenantId: EnrollmentTenantIdSchema,
});
const retainedPartyAppId = partyRegistryApiContract.ownerId;
const actualPartyModule = (entry: { readonly deployment: { readonly appId: string } }) =>
  entry.deployment.appId === retainedPartyAppId;
type RetainedServerPartyFailure =
  | Effect.Error<ReturnType<typeof acquireDelegatedGatewayContext>>
  | Effect.Error<ReturnType<typeof executePartyDetailWithAuthorization>>
  | Effect.Error<ActiveApplicationCompositionLoad>
  | ProfilePersistenceDependencyFailure;
const observeServerPartyFailure = (error: RetainedServerPartyFailure) =>
  Effect.sync(() => {
    if (serverPartyObservation.failure !== 'NONE') {
      return;
    }
    const problem = Schema.decodeUnknownResult(
      Schema.Struct({ status: serverPartyObservationSchema.fields.httpStatus }),
    )(error);
    serverPartyObservation.failure = Result.isSuccess(problem) ? 'HTTP_STATUS' : 'OTHER';
    serverPartyObservation.httpStatus = Result.isSuccess(problem) ? problem.success.status : 0;
  });
const observePartyDetailReturned = Effect.sync(() => {
  serverPartyObservation.stage = 'PUBLIC_DETAIL_RETURNED';
});
const retainedPartyDetailTransportLive = Layer.effect(
  RetailPartyDetailExecutor,
  Effect.gen(function* makeRetainedServerPartyTransport() {
    const expected = yield* Config.schema(
      Schema.fromJsonString(retainedServerScopeSchema),
      'ONTOS_RETAINED_CONSENT_SERVER_SCOPE',
    );
    const compositions = yield* ActiveApplicationCompositionService;
    const crypto = yield* SecureRandom.SecureRandom;
    return RetailPartyDetailExecutor.of({
      execute: Effect.fn('RetainedConsentOwner.readParty')(
        function* execute(payload, requestCorrelation, authority) {
          serverPartyObservation.stage = 'ENTERED';
          const snapshot = yield* loadActiveApplicationComposition(compositions);
          const party = snapshot.composition.modules.find(actualPartyModule);
          serverPartyObservation.stage = 'COMPOSITION_LOADED';
          if (
            authority.scope.tenantId !== expected.tenantId ||
            authority.scope.legalEntityId !== expected.legalEntityId ||
            payload.partyRef.tenantId !== expected.tenantId ||
            authority.compositionRevision !== expected.compositionRevision ||
            snapshot.composition.revision !== expected.compositionRevision ||
            party === undefined
          ) {
            return yield* new ProfilePersistenceDependencyFailure({
              reason: 'The exact server Party preparation scope is unavailable',
            });
          }
          const gateway = yield* acquireDelegatedGatewayContext(
            {
              audience: retainedPartyAppId,
              callingAppId: CUSTOMER_CONTEXT_APP_ID,
              legalEntityScope: 'subject',
              requestCorrelation,
              subject: { _tag: 'Assertion', scope: authority.scope },
            },
            crypto,
          );
          serverPartyObservation.stage = 'GATEWAY_ISSUED';
          // Delegation addresses the approved owner backend, not the Shell's document relay.
          if (
            gateway.compositionRevision !== expected.compositionRevision ||
            gateway.apiBaseUrl !== new URL(partyRegistryApiContract.apiPrefix, party.backend.baseUrl).href
          ) {
            return yield* new ProfilePersistenceDependencyFailure({
              reason: 'The actual Party gateway release does not match the owner preparation',
            });
          }
          const detail = yield* executePartyDetailWithAuthorization(
            payload,
            gateway.authorization,
            requestCorrelation,
            {
              baseUrl: new URL(gateway.apiBaseUrl),
              compositionRevision: expected.compositionRevision,
            },
          ).pipe(Effect.tap(observePartyDetailReturned));
          serverPartyObservation.stage = 'RESOLVED';
          return detail;
        },
        Effect.tapError(observeServerPartyFailure),
        Effect.mapError(
          () =>
            new ProfilePersistenceDependencyFailure({
              reason: 'The actual Party preparation transport is unavailable',
            }),
        ),
      ),
    });
  }),
);
const readOwnedBinding = Effect.fn('RetainedConsentOwner.readOwnedBinding')(function* readOwnedBinding(
  command: typeof observeBindingCommand.Type,
) {
  const expected = yield* Config.schema(
    Schema.fromJsonString(retainedServerScopeSchema),
    'ONTOS_RETAINED_CONSENT_SERVER_SCOPE',
  );
  const principal = yield* bindGatewayPrincipalVerifier(CUSTOMER_CONTEXT_APP_ID, ultramodernApiMarker).verify(
    command.authorization,
    { databaseTimeSeconds: Clock.currentTimeMillis.pipe(Effect.map((millis) => millis / 1000)) },
  );
  if (
    principal.principalId !== expected.managerPrincipalId ||
    principal.tenantId !== expected.tenantId ||
    principal.legalEntityId !== expected.legalEntityId ||
    principal.authenticationNamespaceId !== STAFF_AUTHENTICATION_NAMESPACE_ID ||
    principal.impersonatedByPrincipalId !== undefined
  ) {
    return yield* failed(bindingObservationStage);
  }
  const request = yield* Schema.decodeUnknownEffect(RetailPortalProfileBindingReadRequestSchema)({
    bindingRef: {
      moduleId: 'commerce.customer-context',
      resourceId: command.bindingId,
      resourceType: 'commerce.customer-context.retail-portal-profile-binding',
      tenantId: principal.tenantId,
    },
    profileRef: {
      moduleId: 'commerce.customer-context',
      resourceId: command.profileId,
      resourceType: 'commerce.customer-context.retail-customer-profile',
      tenantId: principal.tenantId,
    },
  });
  const runner = yield* CommerceEnrollmentOwnerTransactionRunner;
  const result = yield* runner.run(
    { legalEntityId: expected.legalEntityId, tenantId: principal.tenantId },
    (transaction) =>
      profilePersistenceServicesForTransaction(transaction, {
        legalEntityId: expected.legalEntityId,
        principalId: principal.principalId,
        tenantId: principal.tenantId,
      })
        .retailPortalProfileBindingRead.readBinding(request, command.principalId, principal.tenantId)
        .pipe(
          Effect.mapError(
            () =>
              new CommerceEnrollmentAttemptUnavailable({
                code: 'attempt_unavailable',
                reason: 'The owned binding observation is unavailable',
                retryable: true,
              }),
          ),
        ),
  );
  if (!Schema.is(Schema.Struct({ _tag: Schema.Literal('BINDING_AVAILABLE') }))(result) || !('binding' in result)) {
    return yield* failed(bindingObservationStage);
  }
  if (
    result.binding.bindingRef.resourceId !== command.bindingId ||
    result.binding.profileRef.resourceId !== command.profileId ||
    result.binding.principalRef.resourceId !== command.principalId ||
    result.binding.sellingLegalEntityRef.resourceId !== expected.legalEntityId
  ) {
    return yield* failed(bindingObservationStage);
  }
  return yield* Schema.decodeUnknownEffect(bindingObservationSchema)({
    _tag: bindingObservationStage,
    authorizationState: result.binding.authorizationState,
    bindingState: result.binding.state,
    current: result.authorizationFreshness.status === 'CURRENT' && result.permissionsFreshness.status === 'CURRENT',
    manageAllowed: result.grantedPermissions.includes('retail.consent.manage'),
    profileReadAllowed: result.grantedPermissions.includes('retail.profile.read'),
    revision: result.binding.revision,
  });
});
const serve = Effect.scoped(
  Effect.gen(function* retainedConsentOwnerServer() {
    // Commerce's own module key arrives only over this process's private channel, as a host hands it over.
    const credentials = yield* receiveModuleCredentialHandover([CUSTOMER_CONTEXT_APP_ID]);
    yield* holdOwnStoreCopy(credentials, [CUSTOMER_CONTEXT_APP_ID]);
    const { pull, writer } = yield* openPrivateCommandSocket();
    yield* verifyPreparedProviderStorage();
    const configuredOrigin = yield* Config.String('COMMERCE_PORTAL_AUTH_URL');
    const portalOrigin = yield* Schema.decodeUnknownEffect(Schema.URLFromString)(configuredOrigin).pipe(
      Effect.mapError(() => failed('portal-origin')),
    );
    if (portalOrigin.username !== '' || portalOrigin.password !== '' || portalOrigin.pathname !== '/') {
      return yield* failed('portal-origin');
    }
    const emailEndpoint = yield* Config.String('RESEND_API_URL').pipe(Config.withDefault(RESEND_EMAILS_ENDPOINT));
    if (emailEndpoint !== RESEND_EMAILS_ENDPOINT) {
      return yield* failed('email-endpoint');
    }
    const mailbox: OwnedVerificationInbox = {};
    const continuationObservation: ContinuationObservation = {
      continuation: 'NOT_OBSERVED',
      coreReadAuthentication: 'NOT_OBSERVED',
      coreReadCredential: { matchesConfigured: false, present: false },
      coreTransport: { activate: 'NOT_OBSERVED', read: 'NOT_OBSERVED', reserve: 'NOT_OBSERVED' },
      providerVerification: { authorizationPresent: false, received: false, result: 'NOT_OBSERVED', status: 0 },
    };
    const continuationLogger = Logger.make((options) => {
      const message = Schema.decodeUnknownResult(Schema.Tuple([Schema.String]))(options.message);
      if (Result.isFailure(message)) {
        return;
      }
      if (message.success[0] === 'The Commerce enrollment continuation did not advance this Attempt') {
        continuationObservation.continuation = 'FAILURE_LOGGED';
      } else if (message.success[0] === 'The Commerce enrollment journey halted before completion') {
        const reason = Schema.decodeUnknownResult(
          Schema.Literals([
            'ATTEMPT_TERMINAL',
            'IN_FLIGHT',
            'NO_OWNER_EFFECT',
            'OWNER_REJECTED',
            'RECONCILIATION_REQUIRED',
            'VERIFICATION_REQUIRED',
          ]),
        )(options.fiber.getRef(References.CurrentLogAnnotations)['reason']);
        continuationObservation.continuation = Result.isSuccess(reason) ? reason.success : 'UNKNOWN_HALT';
      }
    });
    const claimed = yield* Ref.make(false);
    const commandOperation = yield* Ref.make<typeof commandOperationSchema.Type>('CLAIM_COMMAND');
    const commandObservation = yield* Ref.make<
      Option.Option<{
        readonly httpStatus?: typeof failureHttpStatusSchema.Type;
        readonly problemCode: typeof failureProblemCodeSchema.Type;
      }>
    >(Option.none());
    const cookies = yield* Ref.make(Redacted.make(''));
    const actualFetch = globalThis.fetch;
    // A private foreign Fetch callback owns only transport inbox state. It runs no nested Effect
    // runtime and makes no authority decision. Invalid delivery is a typed Resend HTTP refusal.
    const coreOperations = new Map<string, keyof typeof enrollmentObservationSchema.Type.coreTransport>([
      ['/auth/identity/external/bindings/read', 'read'],
      ['/auth/identity/external/bindings/reserve', 'reserve'],
      ['/auth/identity/external/bindings/activate', 'activate'],
    ]);
    const expectedCoreKey = yield* Config.Redacted('COMMERCE_CORE_IDENTITY_API_KEY');
    const authenticationDetails = new Map<string, typeof enrollmentObservationSchema.Type.coreReadAuthentication>([
      ['A workload API key is required', 'MISSING'],
      ['The workload API key is invalid', 'INVALID'],
      ['The workload API key is not usable', 'UNUSABLE'],
    ]);
    const observeCoreResponse = async (url: URL, response: Response) => {
      const operation = coreOperations.get(url.pathname);
      if (operation !== undefined) {
        if (response.ok) {
          continuationObservation.coreTransport[operation] = 'SUCCESS';
        } else {
          continuationObservation.coreTransport[operation] = 'UNPUBLISHED_PROBLEM';
          try {
            const problem = Schema.decodeUnknownResult(Schema.Union(externalIdentityProblems))(
              await response.clone().json(),
            );
            if (Result.isSuccess(problem) && problem.success.status === response.status) {
              continuationObservation.coreTransport[operation] = problem.success._tag;
              if (operation === 'read' && Schema.is(ExternalIdentityUnauthorizedProblemSchema)(problem.success)) {
                continuationObservation.coreReadAuthentication =
                  authenticationDetails.get(problem.success.detail) ?? 'OTHER';
              }
            }
          } catch {
            // Observation failure never replaces the real response or reveals its contents.
          }
        }
      }
    };
    const localInboxFetch: typeof globalThis.fetch = async (input, init) => {
      const inputUrl = Schema.is(Schema.Struct({ url: Schema.String }))(input) ? input.url : String(input);
      const parsedUrl = Schema.decodeUnknownResult(Schema.URLFromString)(inputUrl);
      if (Result.isFailure(parsedUrl)) {
        return Response.json({ message: 'Unsupported owned transport' }, { status: 503 });
      }
      const url = parsedUrl.success;
      if (url.href !== RESEND_EMAILS_ENDPOINT) {
        if (
          !['http:', 'https:'].includes(url.protocol) ||
          !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
          url.username !== '' ||
          url.password !== ''
        ) {
          return Response.json({ message: 'Unsupported owned transport' }, { status: 503 });
        }
        if (url.pathname === '/auth/identity/external/bindings/read') {
          let headers = new Headers(init?.headers);
          if (init?.headers === undefined && Schema.is(Schema.Struct({ headers: Schema.instanceOf(Headers) }))(input)) {
            ({ headers } = input);
          }
          const suppliedKey = headers.get('x-api-key');
          continuationObservation.coreReadCredential = {
            matchesConfigured: suppliedKey === Redacted.value(expectedCoreKey),
            present: suppliedKey !== null && suppliedKey.trim().length > 0,
          };
        }
        const response = await actualFetch(input, init);
        await observeCoreResponse(url, response);
        return response;
      }
      // FetchHttpClient forwards real encoded bytes. Read the request with normal
      // Fetch semantics before applying the same closed owner delivery contract.
      const deliveredRequest = new Request(input, init);
      const body = await deliveredRequest.text();
      const envelope = Schema.decodeUnknownResult(
        Schema.Struct({
          body: Schema.fromJsonString(emailSchema),
          method: Schema.Literal('POST'),
        }),
      )({ body, method: deliveredRequest.method });
      if (Result.isFailure(envelope) || mailbox.expectedAddress === undefined || mailbox.link !== undefined) {
        return Response.json({ message: invalidDeliveryMessage }, { status: 503 });
      }
      const delivered = envelope.success.body;
      if (delivered.to[0] !== mailbox.expectedAddress) {
        return Response.json({ message: invalidDeliveryMessage }, { status: 503 });
      }
      const candidates = Redacted.value(delivered.text).match(/https?:\/\/[^\s<>]+/gu) ?? [];
      const link = candidates.find((candidate) => {
        if (!URL.canParse(candidate)) {
          return false;
        }
        const parsed = new URL(candidate);
        return (
          parsed.origin === portalOrigin.origin &&
          parsed.pathname === `${COMMERCE_CUSTOMER_CONTEXT_API_PREFIX}/api/portal-auth/verify-email` &&
          parsed.searchParams.has('token')
        );
      });
      if (link === undefined) {
        return Response.json({ message: invalidDeliveryMessage }, { status: 503 });
      }
      mailbox.link = Redacted.make(link);
      return Response.json({ id: 'owned-native-verification-delivery' });
    };
    const compositionSource = ActiveApplicationCompositionSourceLive.pipe(Layer.provide(FetchHttpClient.layer));
    const core = CorePersistenceLive.pipe(
      Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.ownerRequest)),
      Layer.provide(DatabaseConfigLive),
    );
    const ownerTransactions = CommerceEnrollmentOwnerTransactionRunnerLive.pipe(
      Layer.provide(fixturePreflightDatabaseLive.pipe(Layer.provide(core))),
    );
    const observationServices = ownerTransactions.pipe(
      Layer.provideMerge(ActionPrincipalVerifierLive.pipe(Layer.provide(compositionSource))),
    );
    // Each observation command owns its scope, separate from the realm with its private inbox transport.
    const observationContext = Layer.build(observationServices);
    const configuredRealmContext = yield* Layer.build(
      commercePortalAuthRealmLive.pipe(
        Layer.provide(
          ResendEmailDeliveryLive.pipe(
            Layer.provide(ResendEmailDeliveryConfigLive),
            Layer.provide(FetchHttpClient.layer),
          ),
        ),
        Layer.provideMerge(Layer.mergeAll(CommercePortalAuthConfigLive, ResendEmailDeliveryConfigLive)),
        // The realm captures its context here and sends every verification mail with it, so the owned inbox
        // must be in it: without it, mail would leave for the real provider API.
        Layer.provideMerge(Layer.succeed(FetchHttpClient.Fetch, localInboxFetch)),
      ),
    ).pipe(Effect.mapError((cause) => Object.assign(failed('portal-realm'), { cause })));
    const configuredRealm = Layer.succeedContext(configuredRealmContext);
    const provider = commercePortalAuthVerificationProviderLive.pipe(
      Layer.provide(CommercePortalAuthSessionPossessionLive.pipe(Layer.provide(configuredRealm))),
      Layer.provide(
        Layer.mergeAll(
          CommercePortalAuthSessionReaderLive.pipe(Layer.provide(CommercePortalAuthDatabaseLive)),
          CommerceEnrollmentProofServiceLive.pipe(Layer.provide(ownerTransactions)),
        ),
      ),
      Layer.provide(CommercePortalAuthConfigLive),
    );
    const replay = GatewayAssertionRedemptionLive.pipe(
      Layer.provide(
        GatewayAssertionRedemptionDatabaseLive.pipe(
          Layer.provide(PgClient.layerFrom(gatewayAssertionRedemptionPgClient)),
          Layer.provide(Reactivity.layer),
          Layer.provide(DatabaseConfigLive),
        ),
      ),
    );
    const grants = yield* Config.schema(
      Schema.fromJsonString(CommercePortalAuthVerificationWorkloadGrantsSchema),
      'ONTOS_RETAINED_CONSENT_VERIFICATION_WORKLOAD_GRANTS',
    );
    const verificationLayer = HttpApiBuilder.layer(CommercePortalAuthVerificationApi).pipe(
      Layer.provide(commercePortalAuthVerificationApiLive),
      Layer.provide(commercePortalAuthVerificationHttpExecutorLive),
      Layer.provide(provider),
      Layer.provide(commercePortalAuthVerificationWorkloadAuthorizationLive),
      Layer.provide(Layer.succeed(CommercePortalAuthVerificationWorkloadGrantConfiguration, grants)),
      Layer.provide(ActionPrincipalVerifierLive.pipe(Layer.provide(compositionSource))),
      Layer.provide(replay),
      Layer.provide(HttpServer.layerServices),
      Layer.orDie,
    );
    const verificationHandler = yield* Effect.acquireRelease(
      Effect.tryPromise({
        catch: () => failed(ownerHandlerStage),
        try: async () =>
          await createEffectBffTestHandler({
            module: { default: defineEffectBff({ api: CommercePortalAuthVerificationApi, layer: verificationLayer }) },
            prefix: COMMERCE_CUSTOMER_CONTEXT_API_PREFIX,
          }),
      }),
      (value) => Effect.promise(value.dispose.bind(value)),
    );
    const serverPartyContext = yield* Layer.build(
      retainedPartyDetailTransportLive.pipe(
        Layer.provide(ActiveApplicationCompositionConfigLive.pipe(Layer.provide(compositionSource))),
      ),
    );
    const serverParty = Layer.succeed(
      RetailPartyDetailExecutor,
      Context.get(serverPartyContext, RetailPartyDetailExecutor),
    );
    const configuredRuntime = Context.get(
      yield* Layer.build(
        commerceCustomerContextApiRuntimeLayer(
          productionReadRuntimeLive.pipe(Layer.merge(serverParty)),
          productionActionRuntimeLive.pipe(Layer.merge(serverParty)),
          replay,
          configuredRealm,
          Layer.empty,
          DatabaseConfigLive,
          ContextAccessLive,
        ),
      ),
      CommerceCustomerContextApiRuntime,
    );
    const runtimeLayer = configuredRuntime.layer.pipe(
      Layer.merge(Logger.layer([continuationLogger])),
      Layer.provide(Layer.succeed(FetchHttpClient.Fetch, localInboxFetch)),
      Layer.provide(HttpServer.layerServices),
    );
    const handler = yield* Effect.acquireRelease(
      Effect.tryPromise({
        catch: () => failed(ownerHandlerStage),
        try: async () =>
          await createEffectBffTestHandler({
            module: { default: defineEffectBff({ ...configuredRuntime, layer: runtimeLayer }) },
            prefix: COMMERCE_CUSTOMER_CONTEXT_API_PREFIX,
          }),
      }),
      (value) => Effect.promise(value.dispose.bind(value)),
    );
    const server = yield* HttpServer.HttpServer;
    if (!Schema.is(Schema.Struct({ port: Schema.Int }))(server.address)) {
      return yield* failed('listener');
    }
    const baseUrl = `http://127.0.0.1:${server.address.port}`;
    yield* server.serve(
      Effect.gen(function* forwardActualOwnerRequest() {
        const request = yield* HttpServerRequest.toWeb(yield* HttpServerRequest.HttpServerRequest);
        const response = yield* Effect.tryPromise({
          catch: () => failed(ownerHandlerStage),
          try: async () => {
            if (
              new URL(request.url).pathname !== `${COMMERCE_CUSTOMER_CONTEXT_API_PREFIX}/portal-auth/internal/verify`
            ) {
              return await handler.handler(request);
            }
            continuationObservation.providerVerification = {
              authorizationPresent: request.headers.has('authorization'),
              received: true,
              result: 'NOT_OBSERVED',
              status: 0,
            };
            const verifiedResponse = await verificationHandler.handler(request);
            const observed = continuationObservation.providerVerification;
            const status = Schema.decodeUnknownResult(
              enrollmentObservationSchema.fields.providerVerification.fields.status,
            )(verifiedResponse.status);
            let observedResult: typeof enrollmentObservationSchema.Type.providerVerification.result =
              'INVALID_RESPONSE';
            try {
              const body = await verifiedResponse.clone().json();
              if (verifiedResponse.status === 200) {
                const result = Schema.decodeUnknownResult(Schema.toCodecJson(VerifyExternalAuthenticationResultSchema))(
                  body,
                );
                if (Result.isSuccess(result)) {
                  observedResult = result.success.outcome;
                }
              } else {
                const problem = Schema.decodeUnknownResult(Schema.Union(commercePortalAuthVerificationProblems))(body);
                if (Result.isSuccess(problem) && problem.success.status === verifiedResponse.status) {
                  observedResult = problem.success._tag;
                }
              }
            } catch {
              // Observation failure cannot replace the genuine verifiedResponse.
            }
            continuationObservation.providerVerification = {
              ...observed,
              result: observedResult,
              status: Result.isSuccess(status) ? status.success : 0,
            };
            return verifiedResponse;
          },
        }).pipe(bounded);
        return HttpServerResponse.fromWeb(response);
      }),
    );
    const request = Effect.fn('RetainedConsentOwner.request')(function* request(
      path: string,
      init: Omit<RequestInit, 'headers'> & { readonly headers?: Readonly<Record<string, string>> },
    ) {
      return yield* Effect.tryPromise({
        catch: () => failed('public-request'),
        try: async () =>
          await actualFetch(`${baseUrl}${COMMERCE_CUSTOMER_CONTEXT_API_PREFIX}${path}`, {
            ...init,
            headers: { origin: portalOrigin.origin, ...init.headers },
            redirect: 'manual',
          }),
      }).pipe(bounded);
    });
    yield* Effect.addFinalizer(() =>
      Effect.all(
        [
          Ref.set(cookies, Redacted.make('')),
          Effect.sync(() => {
            delete mailbox.link;
            delete mailbox.expectedAddress;
          }),
        ],
        { discard: true },
      ),
    );
    yield* Effect.sync(() =>
      process.stdout.write(`${JSON.stringify({ baseUrl, marker: ultramodernDeliveryUnit, type: 'ready' })}\n`),
    );
    return yield* Stream.fromPull(Effect.succeed(pull)).pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.mapEffect((line) =>
        line.length <= 65_536 ? Effect.succeed(line) : Effect.fail(failed('private-frame-bound')),
      ),
      Stream.mapEffect((line) =>
        Schema.decodeUnknownEffect(Schema.fromJsonString(commandSchema), { onExcessProperty: 'error' })(line),
      ),
      Stream.runForEach((command) => {
        if (Schema.is(observePartyCommand)(command)) {
          return privateReply(writer, serverPartyObservationSchema.make(serverPartyObservation));
        }
        if (Schema.is(observeBindingCommand)(command)) {
          return observationContext.pipe(
            Effect.flatMap((context) => readOwnedBinding(command).pipe(Effect.provideContext(context))),
            Effect.scoped,
            Effect.flatMap((value) => privateReply(writer, value)),
            Effect.catch(() =>
              privateReply(writer, {
                _tag: 'command-failed',
                code: 'retained_consent_fixture_failure',
                command: observeBindingTag,
                operation: 'CLAIM_COMMAND',
                stage: bindingObservationStage,
              }),
            ),
          );
        }
        return Effect.gen(function* executeClosedOwnerCommand() {
          yield* Ref.set(commandOperation, 'CLAIM_COMMAND');
          yield* Ref.set(commandObservation, Option.none());
          if (Schema.is(observeEnrollmentCommand)(command)) {
            yield* Ref.set(commandOperation, 'OBSERVE_ENROLLMENT');
            const observation = yield* observationContext.pipe(
              Effect.flatMap((context) =>
                readDeclaredEnrollmentPhases(command, continuationObservation).pipe(Effect.provideContext(context)),
              ),
              Effect.scoped,
              Effect.mapError(() => failed(enrollmentObservationStage)),
            );
            return yield* privateReply(writer, observation);
          }
          if (Schema.is(Schema.TaggedStruct('sign-out', {}))(command)) {
            yield* Ref.set(commandOperation, 'SIGN_OUT');
            const response = yield* request('/api/portal-auth/sign-out', {
              body: '{}',
              headers: { 'content-type': 'application/json', cookie: Redacted.value(yield* Ref.get(cookies)) },
              method: 'POST',
            });
            if (!response.ok) {
              return yield* failed('sign-out');
            }
            yield* Ref.set(cookies, Redacted.make(''));
            return yield* privateReply(writer, { _tag: 'signed-out' });
          }
          if (yield* Ref.getAndSet(claimed, true)) {
            return yield* failed('duplicate-enrollment');
          }
          const crypto = yield* SecureRandom.SecureRandom;
          const email = `retained-${yield* crypto.uuidV4()}@example.test`;
          const password = Redacted.make(`${yield* crypto.uuidV4()}${yield* crypto.uuidV4()}`);
          yield* Effect.sync(() => {
            mailbox.expectedAddress = email;
          });
          yield* Ref.set(commandOperation, 'START_ENROLLMENT');
          const start = yield* request('/api/portal-auth/enrollment/start', {
            body: JSON.stringify({
              displayName: 'Retained Consent native proof',
              email,
              journey: 'RETAIL_SELF_ENROLLMENT',
              partyRef: command.partyRef,
              password: Redacted.value(password),
              sellingLegalEntityId: command.sellingLegalEntityId,
            }),
            headers: {
              authorization: Redacted.value(command.authorization),
              'content-type': 'application/json',
              'idempotency-key': yield* crypto.uuidV4(),
              'x-correlation-id': yield* crypto.uuidV4(),
            },
            method: 'POST',
          });
          if (!start.ok) {
            const body = yield* Effect.tryPromise({
              catch: () => failed(enrollmentBodyStage),
              try: async () => await start.json(),
            }).pipe(Effect.result);
            let problemCode: typeof failureProblemCodeSchema.Type = 'UNKNOWN_PROBLEM';
            if (Result.isSuccess(body)) {
              const published = Schema.decodeUnknownResult(publishedEnrollmentProblemSchema, {
                onExcessProperty: 'error',
              })(body.success);
              if (Result.isSuccess(published) && published.success.status === start.status) {
                problemCode = published.success.code;
              }
            }
            const status = Schema.decodeUnknownResult(failureHttpStatusSchema)(start.status);
            const observation = Result.isSuccess(status)
              ? { httpStatus: status.success, problemCode }
              : { problemCode };
            yield* Ref.set(commandObservation, Option.some(observation));
            return yield* failed('public-enrollment');
          }
          const started = yield* Effect.tryPromise({
            catch: () => failed(enrollmentBodyStage),
            try: async () => await start.json(),
          }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(startedSchema)));
          if (
            started.outcome !== 'CREATED' ||
            started.attempt.journey !== 'RETAIL_SELF_ENROLLMENT' ||
            started.attempt.targetLegalEntityId !== command.sellingLegalEntityId
          ) {
            return yield* failed('enrollment-identity');
          }
          const signInInput = JSON.stringify({ email, password: Redacted.value(password) });
          yield* Ref.set(commandOperation, 'REQUIRE_VERIFICATION');
          const before = yield* request('/api/portal-auth/sign-in/email', {
            body: signInInput,
            headers: { 'content-type': 'application/json' },
            method: 'POST',
          });
          if (before.status !== 403 || before.headers.getSetCookie().length !== 0) {
            return yield* failed('verification-required');
          }
          yield* Effect.tryPromise({
            catch: () => failed('verification-required-body'),
            try: async () => await before.json(),
          }).pipe(
            Effect.flatMap(
              Schema.decodeUnknownEffect(Schema.Struct({ code: Schema.Literal('verification_required') })),
            ),
          );
          const delivered = yield* Effect.sync(() => Option.fromUndefinedOr(mailbox.link));
          if (Option.isNone(delivered)) {
            return yield* failed('verification-not-delivered');
          }
          const link = new URL(Redacted.value(delivered.value));
          yield* Ref.set(commandOperation, 'VERIFY_EMAIL');
          const verify = yield* request(
            `${link.pathname.replace(COMMERCE_CUSTOMER_CONTEXT_API_PREFIX, '')}${link.search}`,
            { method: 'GET' },
          );
          if (!verify.ok) {
            return yield* failed('public-verification');
          }
          yield* Effect.tryPromise({
            catch: () => failed('verification-body'),
            try: async () => await verify.json(),
          }).pipe(
            Effect.flatMap(
              Schema.decodeUnknownEffect(
                Schema.Struct({ outcome: Schema.Literal('EMAIL_VERIFICATION_COMPLETED_SAME_SUBJECT') }),
              ),
            ),
          );
          yield* Effect.sync(() => {
            delete mailbox.link;
          });
          yield* Ref.set(commandOperation, 'SIGN_IN');
          const signedIn = yield* request('/api/portal-auth/sign-in/email', {
            body: signInInput,
            headers: { 'content-type': 'application/json' },
            method: 'POST',
          });
          if (!signedIn.ok) {
            return yield* failed('public-sign-in');
          }
          const cookie = signedIn.headers
            .getSetCookie()
            .map((value) => value.split(';')[0])
            .join('; ');
          if (cookie === '') {
            return yield* failed('session-cookie');
          }
          yield* Ref.set(cookies, Redacted.make(cookie));
          yield* Ref.set(commandOperation, 'READ_SESSION');
          const current = yield* request('/api/portal-auth/get-session', { headers: { cookie }, method: 'GET' });
          if (!current.ok) {
            return yield* failed('public-session');
          }
          const session = yield* Effect.tryPromise({
            catch: () => failed('session-body'),
            try: async () => await current.json(),
          }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(sessionSchema)));
          return yield* privateReply(writer, {
            _tag: 'enrolled',
            attemptId: started.attempt.portalEnrollmentAttemptId,
            providerSubjectId: session.session.providerSubjectId,
            sessionCredential: cookie,
            sessionRef: session.session.sessionRef,
          });
        }).pipe(
          bounded,
          Effect.catchTag('RetainedConsentOwnerFixtureError', (failure) => {
            const known = Schema.decodeUnknownResult(commandFailureStageSchema)(failure.stage);
            if (Result.isFailure(known)) {
              return Effect.fail(failure);
            }
            return Effect.gen(function* reportKnownCommandFailure() {
              const operation = yield* Ref.get(commandOperation);
              const observation = yield* Ref.get(commandObservation);
              const reply = commandFailureSchema.make({
                code: 'retained_consent_fixture_failure',
                command: command._tag,
                operation,
                stage: known.success,
              });
              if (Option.isSome(observation)) {
                return yield* privateReply(writer, { ...reply, ...observation.value });
              }
              return yield* privateReply(writer, reply);
            });
          }),
        );
      }),
    );
  }),
);

const reportKnownStartupFailure = Effect.fn('RetainedConsentOwner.reportKnownStartupFailure')(
  function* reportKnownStartupFailure(failure: RetainedConsentOwnerFixtureError) {
    if (
      [
        ownedDatabaseStage,
        'provider-database',
        providerRuntimeRole,
        providerSchemaInventory,
        providerAdminDatabase,
        'provider-owner-migration',
      ].includes(failure.stage)
    ) {
      yield* Effect.sync(() =>
        process.stdout.write(`${JSON.stringify({ stage: failure.stage, type: 'fixture-failed' })}\n`),
      );
    }
  },
);

const runFixtureMode = Effect.fn('RetainedConsentOwner.runFixtureMode')(function* runFixtureMode() {
  if (process.argv.includes('--describe')) {
    return yield* Effect.sync(() =>
      process.stdout.write(
        `${JSON.stringify({ marker: ultramodernDeliveryUnit, subscriptions: extractOutboxWorkerSubscriptions(outboxWorkers) })}\n`,
      ),
    );
  }
  if (process.argv.includes('--prepare-owned-provider')) {
    yield* Effect.scoped(prepareOwnedProviderStorage());
    return yield* Effect.sync(() => process.stdout.write(`${JSON.stringify({ type: 'provider-prepared' })}\n`));
  }
  const server = yield* Layer.build(NodeHttpServer.layerTest);
  return yield* serve.pipe(
    Effect.tapErrorTag('RetainedConsentOwnerFixtureError', reportKnownStartupFailure),
    Effect.provideContext(server),
  );
});

NodeRuntime.runMain(
  Effect.scoped(runFixtureMode()).pipe(
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, Logger.layer([]))),
  ),
  { disableErrorReporting: true },
);
