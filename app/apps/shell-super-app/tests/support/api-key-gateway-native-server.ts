import { resolveEffectBffModuleHandler } from '@modern-js/bff-effect/effect';
import {
  ShellAuthenticationApiRuntime,
  ShellAuthenticationApiRuntimeConfiguration,
  ShellAuthenticationApiRuntimeLive,
  shellProductionRuntimeArguments,
} from '../../api/index.ts';
import {
  ChangeSystemWorkloadEnrollmentPayloadSchema,
  shellAuthenticationApiContract,
  SwitchLegalEntityPayloadSchema,
  SwitchLegalEntityResponseSchema,
  SystemWorkloadEnrollmentResponseSchema,
} from '../../shared/browser-api.ts';
import { issueGatewayContext } from '@app/shared-contracts';
import type { GatewayContextRequestSchema } from '@app/shared-contracts';
import { issueApiKeyGatewayContext } from '@app/shared-contracts/server/gateway-context-api-key';
import { Reactivity } from 'effect/reactivity';
import { dispatchEffectBffRequest } from '@modern-js/bff-effect/effect-edge';

import {
  CorePersistenceLive,
  GatewayScopeGrantRegistrarLive,
  DatabaseConfig,
  DatabaseConfigLive,
  ContextAccessLive,
  PrincipalResolverLive,
  PrincipalResolver,
  TenantModuleStateServiceLive,
  loadDatabaseConnectionPair,
  makeDatabaseIdentityEnrollmentLive,
  LegalEntityContextLive,
  DATABASE_POOLS,
  CoreDatabasePool,
} from '@app/core-runtime';
import { SHELL_DATABASE_IDENTITY_ENROLLMENT } from '../../api/database-identity-enrollment.ts';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { ActiveApplicationCompositionConfigLive } from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import { NodeHttpServer, NodeRuntime, NodeServices, NodeCrypto, NodeSocket } from '@effect/platform-node';
import {
  Config,
  Context,
  FileSystem,
  Path,
  Duration,
  Effect,
  Layer,
  Logger,
  Option,
  Redacted,
  Ref,
  Schema,
  Stream,
} from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Socket } from 'effect/socket';
import { FetchHttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';

import { AuthConfig, AuthConfigLive, loadAuthConfig } from '../../api/auth/config.ts';
import { AuthDatabase, makeAuthDatabase } from '../../api/auth/db/client.ts';
import { AuthenticationServiceLive, makeAuthenticationService } from '../../api/auth/service.ts';
import { shellAuthenticationFrameworkLive } from './shell-authentication.ts';
import { ApiKeyService, makeApiKeyService } from '../../api/auth/api-key-service.ts';
import { loadModuleCredentialEnrolment } from '@app/core-runtime/auth/module-credentials';
import { CoreDatabase } from '@app/core-runtime/db/client';
import { GatewayIssuerLive } from '../../api/auth/gateway-issuer.ts';
import type { SessionDiagnosticSchema } from '../../api/auth/gateway-session-diagnostic.ts';
import { SessionRefusalObserver } from '../../api/auth/gateway-session-diagnostic.ts';
import { ShellGatewayReleaseObserver } from '../../api/auth/gateway-release-diagnostic.ts';
import { StaffAuthenticationNamespaceRegistryLive } from '../../api/auth/authentication-namespace-registry.ts';
import { moduleCredentialReleaseOf } from '../../api/auth/module-credential-attestation.ts';
import { provisionModuleCredentials } from '../../api/auth/module-credential-provisioning.service.ts';
import { installedModuleCatalog, ShellInstalledModuleCatalogLive } from '../../api/modules/installed-module-catalog.ts';
import { AuthPersistenceLive } from '../../api/auth/runtime-infrastructure.ts';
import {
  ShellNativeBoundCommandSchema,
  ShellNativeSessionGatewayCommandSchema,
  ShellNativeIssueCommandSchema,
  ShellNativeChildCommandSchema,
  ShellNativeChildReadySchema,
  ShellNativeChildResponseSchema,
  ShellNativeRelaySourceSchema,
  ShellNativeRelaySourceProvisionCommandSchema,
  ShellNativeAdditionalRelaySourceSchema,
  ShellNativeModuleSourceProvisionCommandSchema,
  ShellNativeGatewayProblemSchema,
  ShellNativeGatewayDiagnosticsCommandSchema,
  ShellNativeIssuerDiagnosticsCommandSchema,
  ShellNativeRequestDiagnosticsCommandSchema,
  ShellNativeReleaseDiagnosticsCommandSchema,
  observeShellNativeRequestDispatch,
  observeProductionIssuer,
  ShellNativeStartupEventSchema,
  ShellNativeSetupKeyIssueCommandSchema,
  ShellNativeSetupKeyBoundCommandSchema,
  ShellNativeTenantSetupGatewayCommandSchema,
  ShellNativeSafeFailureSchema,
  ShellNativeSystemWorkloadEnrollmentCommandSchema,
  ShellNativeRefusalProblemSchema,
  ShellNativeRefusalSchema,
  ShellNativeHumanSessionCommandSchema,
  ShellNativeCreateSecondOperatorCommandSchema,
  ShellNativeSecondHumanSessionCommandSchema,
} from '../fixtures/api-key-gateway-native.ts';
import type {
  ShellNativeModuleAppIdSchema,
  ShellNativeGatewayDiagnosticSchema,
  ShellNativeIssuerDiagnosticSchema,
  ShellNativeRequestDiagnosticSchema,
  ShellNativeReleaseDiagnosticSchema,
  ShellNativeStartupStageSchema,
} from '../fixtures/api-key-gateway-native.ts';
import { nativeShellAccessGateLive } from './native-shell-access-gate.ts';

class ShellNativeChildUnavailable extends Schema.TaggedError<ShellNativeChildUnavailable>()(
  'ShellNativeChildUnavailable',
  {
    cause: Schema.optionalKey(Schema.Redacted(Schema.Defect())),
    reason: Schema.String,
    refusal: Schema.optionalKey(ShellNativeRefusalSchema),
  },
) {}
const unavailable = (cause?: unknown) =>
  new ShellNativeChildUnavailable({
    cause: Redacted.make(cause),
    reason: 'The owned Shell child is unavailable',
  });
/** The Shell refused a request: the failure carries its status and public problem fields back to the parent. */
const refusedBy = (response: Response) =>
  Effect.tryPromise(async () => await response.json()).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(ShellNativeRefusalProblemSchema)),
    Effect.orElseSucceed((): typeof ShellNativeRefusalProblemSchema.Type => ({})),
    Effect.flatMap((problem) =>
      Effect.fail(
        new ShellNativeChildUnavailable({
          reason: 'The Shell refused the request',
          refusal: { problem, status: response.status },
        }),
      ),
    ),
  );
const bounded = Effect.timeoutOrElse({ duration: Duration.seconds(20), orElse: () => Effect.fail(unavailable()) });
const startupStage = (stage: typeof ShellNativeStartupStageSchema.Type) =>
  Schema.encodeEffect(Schema.fromJsonString(ShellNativeStartupEventSchema))({ stage }).pipe(
    Effect.flatMap((line) => Effect.sync(() => process.stderr.write(`${line}\n`))),
    Effect.asVoid,
  );

const sendPrivate = Effect.fn('ShellNativeChild.sendPrivate')(function* sendPrivate(
  writer: Socket.Writer,
  response: typeof ShellNativeChildResponseSchema.Encoded,
) {
  const line = yield* Schema.decodeUnknownEffect(ShellNativeChildResponseSchema)(response).pipe(
    Effect.flatMap(Schema.encodeEffect(Schema.fromJsonString(ShellNativeChildResponseSchema))),
  );
  yield* writer.write(`${line}\n`).pipe(Effect.mapError(unavailable));
});
const serve = Effect.scoped(
  Effect.gen(function* serveOwnedShellGateway() {
    yield* startupStage('connecting_private_channel');
    const socketPath = yield* Config.String('ONTOS_SHELL_NATIVE_SOCKET').pipe(Effect.mapError(unavailable));
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (
      !path.isAbsolute(socketPath) ||
      socketPath.includes('\0') ||
      new TextEncoder().encode(socketPath).length > 96 ||
      path.basename(socketPath) !== 'native.sock'
    ) {
      return yield* unavailable();
    }
    const directory = path.dirname(socketPath);
    const parent = yield* fs.stat(directory).pipe(Effect.mapError(unavailable));
    if (
      parent.type !== 'Directory' ||
      parent.mode % 0o1000 !== 0o700 ||
      (yield* fs.realPath(directory)) !== directory
    ) {
      return yield* unavailable();
    }
    const socket = yield* NodeSocket.makeNet({ openTimeout: '2 seconds', path: socketPath });
    const writer = yield* socket.writer;
    yield* startupStage('loading_database');
    const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
    if (
      !connections.admin.database.startsWith('ontos_test_party_gateway_') ||
      connections.admin.database !== connections.runtime.database
    ) {
      return yield* unavailable();
    }
    const configuration = yield* loadAuthConfig({ envPath: '/dev/null' });
    yield* startupStage('creating_authentication');
    const database = yield* makeAuthDatabase({
      connectionString: configuration.connectionString,
      expectedRole: connections.runtime.expectedRole,
    });
    const core = CorePersistenceLive.pipe(
      Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.ownerRequest)),
      Layer.provide(Layer.succeed(DatabaseConfig, connections.runtime)),
    );
    const authenticationContext = yield* Layer.build(
      shellAuthenticationFrameworkLive({ allowFixtureSignUp: true }).pipe(
        Layer.provideMerge(PrincipalResolverLive({ authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID })),
        Layer.provideMerge(core),
        Layer.provideMerge(
          Layer.mergeAll(Layer.succeed(AuthConfig, configuration), Layer.succeed(AuthDatabase, database)),
        ),
      ),
    );
    const authentication = yield* makeAuthenticationService().pipe(Effect.provideContext(authenticationContext));
    const crypto = yield* SecureRandom.SecureRandom;
    const suffix = yield* crypto.uuidV4();
    const email = `native-${suffix}@fixture.invalid`;
    const password = Redacted.make(`${yield* crypto.uuidV4()}${yield* crypto.uuidV4()}`);
    yield* startupStage('creating_provider_users');
    const providerUserId = yield* authentication.createFixtureUser(email, 'Owned native gateway fixture', password);
    const relaySource = yield* Config.schema(
      Schema.fromJsonString(Schema.OptionFromNullOr(ShellNativeRelaySourceSchema)),
      'ONTOS_SHELL_NATIVE_RELAY_SOURCE',
    ).pipe(Config.withDefault(Option.none()), Effect.mapError(unavailable));
    const additionalSources = yield* Config.schema(
      Schema.fromJsonString(Schema.Array(ShellNativeAdditionalRelaySourceSchema)),
      'ONTOS_SHELL_NATIVE_ADDITIONAL_RELAY_SOURCES',
    ).pipe(Config.withDefault([]), Effect.mapError(unavailable));
    const productionGate = yield* Config.Boolean('ONTOS_SHELL_NATIVE_PRODUCTION_GATE').pipe(Config.withDefault(false));
    const requestDeadline = Duration.seconds(
      yield* Config.Int('ONTOS_SHELL_NATIVE_REQUEST_DEADLINE_SECONDS').pipe(Config.withDefault(20)),
    );
    if (
      additionalSources.length > 0 &&
      (!productionGate ||
        Option.isNone(relaySource) ||
        new Set([...additionalSources.map(({ sourceAppId }) => sourceAppId), relaySource.value.sourceAppId]).size !==
          additionalSources.length + 1)
    ) {
      return yield* unavailable();
    }
    const provisionedSources = new Set<typeof ShellNativeModuleAppIdSchema.Type>();
    const sessionFailures = yield* Ref.make<readonly (typeof SessionDiagnosticSchema.Type)[]>([]);
    const gatewayOutcomes = yield* Ref.make<readonly (typeof ShellNativeGatewayDiagnosticSchema.Type)[]>([]);
    const gatewayTotal = yield* Ref.make(0);
    const issuerOutcomes = yield* Ref.make<readonly (typeof ShellNativeIssuerDiagnosticSchema.Type)[]>([]);
    const requestOutcomes = yield* Ref.make<readonly (typeof ShellNativeRequestDiagnosticSchema.Type)[]>([]);
    const releaseOutcomes = yield* Ref.make<readonly (typeof ShellNativeReleaseDiagnosticSchema.Type)[]>([]);
    // Relay scenarios also have a reader: a second person who holds no credential of the relay source.
    const readerUser = yield* Effect.gen(function* createReaderUser() {
      if (Option.isNone(relaySource)) {
        return Option.none();
      }
      const sourceEmail = `native-source-${suffix}@fixture.invalid`;
      const sourcePassword = Redacted.make(`${yield* crypto.uuidV4()}${yield* crypto.uuidV4()}`);
      return Option.some({
        email: sourceEmail,
        password: sourcePassword,
        providerUserId: yield* authentication.createFixtureUser(
          sourceEmail,
          'Owned native relay source fixture',
          sourcePassword,
        ),
      });
    });
    const keys = yield* makeApiKeyService().pipe(
      Effect.provideService(AuthConfig, configuration),
      Effect.provideService(AuthDatabase, database),
    );
    const issuedKey = yield* Ref.make(Option.none<string>());
    const issueAttempted = yield* Ref.make(false);
    const sourceIssueAttempted = yield* Ref.make(false);
    const sessionCookie = yield* Ref.make(Option.none<string>());
    const sessionPrincipal = yield* Ref.make(
      Option.none<{ readonly principalId: string; readonly tenantId: string }>(),
    );
    const originalTarget = yield* Ref.make(Option.none<{ readonly principalId: string; readonly tenantId: string }>());
    const originalBindingAcknowledged = yield* Ref.make(false);
    const setupKey = yield* Ref.make(
      Option.none<{ readonly providerKeyId: string; readonly secret: Redacted.Redacted }>(),
    );
    const setupKeyAttempted = yield* Ref.make(false);
    const setupKeyBound = yield* Ref.make(false);
    const selectedCookies = new Map<string, string>();
    yield* startupStage('composing_runtime');
    const runtimeCore = CorePersistenceLive.pipe(
      Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.shellRuntime)),
      Layer.provide(DatabaseConfigLive),
    );
    const coreDatabase = Context.get(yield* Layer.build(runtimeCore), CoreDatabase);
    const runtimeResolver = PrincipalResolverLive({
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
    }).pipe(Layer.provide(runtimeCore));
    // The runtime composition does not admit fixture sign-up, exactly as production composes it.
    const runtimeAuthentication = AuthenticationServiceLive.pipe(
      Layer.provide(
        shellAuthenticationFrameworkLive({ allowFixtureSignUp: false }).pipe(
          Layer.provideMerge(
            Layer.mergeAll(AuthPersistenceLive.pipe(Layer.provide(AuthConfigLive)), runtimeResolver, runtimeCore),
          ),
        ),
      ),
      Layer.provide(NodeCrypto.layer),
    );
    const composition = ActiveApplicationCompositionConfigLive.pipe(
      Layer.provide(ActiveApplicationCompositionSourceLive.pipe(Layer.provide(FetchHttpClient.layer))),
    );
    // Provision each owner against a fresh authority read, using one process-scoped
    // validator. Identical bytes still have to pass the lease check on every read.
    const catalog = yield* Layer.build(ShellInstalledModuleCatalogLive.pipe(Layer.provide(composition)));
    const issuer = GatewayIssuerLive.pipe(
      Layer.provide(Layer.succeedContext(catalog)),
      Layer.provide(GatewayScopeGrantRegistrarLive.pipe(Layer.provide(Reactivity.layer))),
      // The Shell's production enrollment: Party Registry gateway grants target its dedicated identity.
      Layer.provide(makeDatabaseIdentityEnrollmentLive(SHELL_DATABASE_IDENTITY_ENROLLMENT)),
    );
    // The child scripts one access gate for the fixture's own manager journey: a scripted ALLOW, and the
    // tenant's own companies for the company question.
    const accessGate = nativeShellAccessGateLive.pipe(
      Layer.provide(LegalEntityContextLive.pipe(Layer.provide(runtimeCore))),
    );
    const [productionAuthentication, productionIssuer, ...productionArguments] = shellProductionRuntimeArguments;
    // provideMerge keeps the production issuer's signing configuration, which the runtime verifies with; the observed
    // issuer still replaces the production issuer, because a layer's own services win over the ones it is given.
    const observedProductionIssuer = observeProductionIssuer(issuerOutcomes).pipe(Layer.provideMerge(productionIssuer));
    const runtimeConfiguration = ShellAuthenticationApiRuntimeConfiguration.of(
      productionGate
        ? [productionAuthentication, observedProductionIssuer, ...productionArguments]
        : [
            runtimeAuthentication,
            issuer,
            TenantModuleStateServiceLive.pipe(Layer.provide(runtimeCore)),
            undefined,
            false,
            // Production context access: gateway issuance revalidates the staff principal through its namespace registry.
            Layer.mergeAll(ContextAccessLive, StaffAuthenticationNamespaceRegistryLive),
            undefined,
            undefined,
            undefined,
            accessGate,
          ],
    );
    const runtime = Context.get(
      yield* Layer.build(ShellAuthenticationApiRuntimeLive).pipe(
        Effect.provideService(ShellAuthenticationApiRuntimeConfiguration, runtimeConfiguration),
      ),
      ShellAuthenticationApiRuntime,
    );
    const gatewayClient = yield* Layer.build(FetchHttpClient.layer);
    const observedRuntime = productionGate
      ? {
          api: runtime.api,
          layer: runtime.layer.pipe(
            Layer.provideMerge(
              Layer.merge(
                Layer.succeed(SessionRefusalObserver, (event) =>
                  Ref.update(sessionFailures, (previous) => [...previous, event].slice(-8)),
                ),
                Layer.succeed(ShellGatewayReleaseObserver, (reason) =>
                  Ref.update(releaseOutcomes, (previous) =>
                    [...previous, { reason, stage: 'release' as const }].slice(-32),
                  ),
                ),
              ),
            ),
          ),
        }
      : runtime;
    yield* startupStage('binding_server');
    const server = Context.get(yield* Layer.build(NodeHttpServer.layerTest), HttpServer.HttpServer);
    if (!Schema.is(Schema.Struct({ port: Schema.Int }))(server.address)) {
      return yield* unavailable();
    }
    const mounted = yield* Ref.make(false);
    // The Shell derives its module bindings from the platform enrolment and the installed release, so it mounts at
    // once; a relay source credential the platform provisions later binds without remounting.
    const mountRuntime = Effect.fn('ShellNativeChild.mountRuntime')(function* mountRuntime() {
      if (yield* Ref.getAndSet(mounted, true)) {
        return yield* unavailable();
      }
      const module = { default: observedRuntime };
      const handler = yield* Effect.acquireRelease(
        Effect.promise(resolveEffectBffModuleHandler.bind(undefined, module, {})).pipe(
          Effect.flatMap((value) => (value === null ? Effect.fail(unavailable()) : Effect.succeed(value))),
        ),
        (value) => (value.dispose === undefined ? Effect.void : Effect.promise(value.dispose).pipe(Effect.orDie)),
      );
      return yield* server.serve(
        Effect.gen(function* forwardActualShellRequest() {
          const request = yield* HttpServerRequest.toWeb(yield* HttpServerRequest.HttpServerRequest);
          const { pathname } = new URL(request.url);
          const dispatchOptions: NonNullable<Parameters<typeof dispatchEffectBffRequest>[2]> = {};
          if (productionGate && pathname.startsWith('/api/symmy/v1/')) {
            dispatchOptions.prefix = '/api/symmy/v1';
          } else if (pathname.startsWith(`${shellAuthenticationApiContract.apiPrefix}/`)) {
            dispatchOptions.prefix = shellAuthenticationApiContract.apiPrefix;
          }
          const dispatch = Effect.tryPromise({
            catch: unavailable,
            try: dispatchEffectBffRequest.bind(undefined, handler.handler, request, dispatchOptions),
          });
          let surface: typeof ShellNativeRequestDiagnosticSchema.Type.surface = 'other';
          if (pathname.startsWith('/api/symmy/v1/')) {
            surface = 'symmy';
          } else if (pathname.startsWith(`${shellAuthenticationApiContract.apiPrefix}/`)) {
            surface = 'gateway';
          }
          const response = yield* productionGate
            ? observeShellNativeRequestDispatch(
                dispatch,
                Effect.fail(unavailable()),
                requestOutcomes,
                surface,
                requestDeadline,
              )
            : dispatch.pipe(bounded);
          if (
            productionGate &&
            pathname === `${shellAuthenticationApiContract.apiPrefix}/auth/delegated/gateway-context`
          ) {
            const problem = response.ok
              ? Effect.succeed({ problem: 'success' as const })
              : Effect.tryPromise({
                  catch: unavailable,
                  try: async () => await response.clone().json(),
                }).pipe(
                  Effect.flatMap(Schema.decodeUnknownEffect(ShellNativeGatewayProblemSchema)),
                  // The reason the Shell states in its problem body (`withRefusalReason`), when it states one.
                  Effect.map((error) =>
                    'reason' in error && error.reason !== undefined
                      ? { problem: error._tag, reason: error.reason }
                      : { problem: error._tag },
                  ),
                  Effect.catch(() => Effect.succeed({ problem: 'unclassified' as const })),
                );
            const outcome = { ...(yield* problem), status: response.status };
            yield* Ref.update(gatewayOutcomes, (previous) => [...previous, outcome].slice(-32));
            yield* Ref.update(gatewayTotal, (count) => count + 1);
          }
          return HttpServerResponse.fromWeb(response);
        }),
      );
    });
    const acknowledgeOriginalBinding = Effect.fn('ShellNativeChild.acknowledgeOriginalBinding')(
      function* acknowledgeOriginalBinding() {
        const key = yield* Ref.get(issuedKey);
        const target = yield* Ref.get(originalTarget);
        if (Option.isNone(key) || Option.isNone(target)) {
          return yield* unavailable();
        }
        if (productionGate) {
          const identity = yield* Context.get(authenticationContext, PrincipalResolver).resolveBetterAuthApiKey(
            key.value,
          );
          // An integration, or a storefront client, which is a service Principal.
          if (
            (identity.principalKind !== 'integration' && identity.principalKind !== 'service') ||
            identity.principalId !== target.value.principalId ||
            identity.tenantId !== target.value.tenantId
          ) {
            return yield* unavailable();
          }
        }
        yield* keys.clearPendingCleanup(key.value);
        yield* Ref.set(originalBindingAcknowledged, true);
        return yield* sendPrivate(writer, { _tag: 'ack' });
      },
    );
    // The same provisioning every environment runs: platform tenant, module principal, key and binding, attested for
    // the release this Shell serves, read exactly as the Shell reads it. The Shell derives the binding per request.
    const provisionSource = Effect.fn('ShellNativeChild.provisionSource')(function* provisionSource(
      sourceAppId: typeof ShellNativeModuleAppIdSchema.Type,
    ) {
      const installed = yield* Effect.provide(installedModuleCatalog, catalog);
      const provisioned = yield* provisionModuleCredentials({
        appIds: [sourceAppId],
        bootId: yield* crypto.uuidV4(),
        hostId: 'api-key-gateway-native-child',
        operationId: yield* crypto.uuidV4(),
        release: moduleCredentialReleaseOf(installed),
      }).pipe(
        Effect.provideService(ApiKeyService, keys),
        Effect.provideService(AuthDatabase, database),
        Effect.provideService(CoreDatabase, coreDatabase),
      );
      const secret = provisioned.credentials.get(sourceAppId);
      const enrolled = (yield* loadModuleCredentialEnrolment(coreDatabase.executor)).find(
        (credential) => credential.appId === sourceAppId && provisioned.providerKeyIds.has(credential.providerKeyId),
      );
      if (secret === undefined || enrolled === undefined) {
        return yield* unavailable();
      }
      return yield* sendPrivate(writer, {
        _tag: 'provisioned',
        principalId: enrolled.principalId,
        providerKeyId: enrolled.providerKeyId,
        secret: Redacted.value(secret),
      });
    });
    const provisionModuleSource = Effect.fn('ShellNativeChild.provisionModuleSource')(function* provisionModuleSource(
      command: typeof ShellNativeModuleSourceProvisionCommandSchema.Type,
    ) {
      if (
        !additionalSources.some(({ sourceAppId }) => sourceAppId === command.sourceAppId) ||
        provisionedSources.has(command.sourceAppId)
      ) {
        return yield* unavailable();
      }
      provisionedSources.add(command.sourceAppId);
      return yield* provisionSource(command.sourceAppId);
    });
    yield* mountRuntime();
    const baseUrl = `http://127.0.0.1:${server.address.port}`;
    const sessionGateway = Effect.fn('ShellNativeChild.sessionGateway')(function* sessionGateway(
      request: typeof GatewayContextRequestSchema.Type,
    ) {
      if (!(yield* Ref.get(mounted))) {
        yield* startupStage('awaiting_module_bindings');
        return yield* unavailable();
      }
      const retained = yield* Ref.get(sessionCookie);
      const actor = yield* Ref.get(sessionPrincipal);
      if (Option.isNone(retained) || Option.isNone(actor)) {
        return yield* unavailable();
      }
      let cookie = retained.value;
      if (request.legalEntityId !== undefined) {
        const selected = selectedCookies.get(request.legalEntityId);
        if (selected === undefined) {
          const scoped = yield* authentication.signIn(email, password, new Headers({ origin: configuration.baseUrl }));
          if (
            scoped.identity.principalId !== actor.value.principalId ||
            scoped.identity.tenantId !== actor.value.tenantId
          ) {
            return yield* unavailable();
          }
          const originalCookie = scoped.setCookieHeaders.map((value) => value.split(';')[0]).join('; ');
          const body = yield* Schema.encodeEffect(Schema.fromJsonString(SwitchLegalEntityPayloadSchema))({
            legalEntityId: request.legalEntityId,
          });
          const response = yield* Effect.tryPromise({
            catch: unavailable,
            try: async () =>
              await fetch(`${baseUrl}${shellAuthenticationApiContract.apiPrefix}/auth/legal-entity/switch`, {
                body,
                headers: { 'content-type': 'application/json', cookie: originalCookie, origin: configuration.baseUrl },
                method: 'POST',
              }),
          }).pipe(bounded);
          if (!response.ok) {
            return yield* refusedBy(response);
          }
          const switched = yield* Effect.tryPromise({
            catch: unavailable,
            try: async () => await response.json(),
          }).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(SwitchLegalEntityResponseSchema)),
            Effect.mapError(unavailable),
          );
          if (switched.selectedLegalEntityId !== request.legalEntityId) {
            return yield* unavailable();
          }
          const cookies = new Map<string, string>();
          for (const header of [...scoped.setCookieHeaders, ...response.headers.getSetCookie()]) {
            const [pair] = header.split(';');
            if (pair !== undefined) {
              cookies.set(pair.split('=')[0] ?? '', pair);
            }
          }
          cookie = [...cookies.values()].join('; ');
          selectedCookies.set(request.legalEntityId, cookie);
        } else {
          cookie = selected;
        }
      }
      const gateway = yield* issueGatewayContext(request, {
        baseUrl: `${baseUrl}${shellAuthenticationApiContract.apiPrefix}`,
        cookie,
      }).pipe(Effect.provideContext(gatewayClient));
      return yield* sendPrivate(writer, { _tag: 'session-gateway', gateway });
    });
    // The signed-in human runs Core's system workload enrollment Action through the Shell's own HTTP endpoint.
    const changeSystemWorkloadEnrollment = Effect.fn('ShellNativeChild.changeSystemWorkloadEnrollment')(
      function* changeSystemWorkloadEnrollment(command: typeof ShellNativeSystemWorkloadEnrollmentCommandSchema.Type) {
        if (!(yield* Ref.get(mounted))) {
          yield* startupStage('awaiting_module_bindings');
          return yield* unavailable();
        }
        const cookie = yield* Ref.get(sessionCookie);
        if (Option.isNone(cookie)) {
          return yield* unavailable();
        }
        const body = yield* Schema.encodeEffect(Schema.fromJsonString(ChangeSystemWorkloadEnrollmentPayloadSchema))(
          command.payload,
        ).pipe(Effect.mapError(unavailable));
        const response = yield* Effect.tryPromise({
          catch: unavailable,
          try: async () =>
            await fetch(
              `${baseUrl}${shellAuthenticationApiContract.apiPrefix}/auth/identity/system-workload-enrollments`,
              {
                body,
                headers: {
                  'content-type': 'application/json',
                  cookie: cookie.value,
                  'idempotency-key': command.idempotencyKey,
                  origin: configuration.baseUrl,
                },
                method: 'POST',
              },
            ),
        }).pipe(bounded);
        if (!response.ok) {
          return yield* refusedBy(response);
        }
        const enrollment = yield* Effect.tryPromise({
          catch: unavailable,
          try: async () => await response.json(),
        }).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(SystemWorkloadEnrollmentResponseSchema)),
          Effect.mapError(unavailable),
        );
        return yield* sendPrivate(writer, { _tag: 'system-workload-enrollment', enrollment });
      },
    );
    const issueSetupKey = Effect.fn('ShellNativeChild.issueSetupKey')(function* issueSetupKey() {
      const actor = yield* Ref.get(sessionPrincipal);
      const cookie = yield* Ref.get(sessionCookie);
      if (
        !productionGate ||
        Option.isNone(actor) ||
        Option.isNone(cookie) ||
        !(yield* Ref.get(originalBindingAcknowledged)) ||
        (yield* Ref.getAndSet(setupKeyAttempted, true))
      ) {
        return yield* unavailable();
      }
      const session = yield* authentication.signIn(email, password, new Headers({ origin: configuration.baseUrl }));
      if (
        session.identity.principalId !== actor.value.principalId ||
        session.identity.tenantId !== actor.value.tenantId
      ) {
        return yield* unavailable();
      }
      const currentCookie = session.setCookieHeaders.map((value) => value.split(';')[0]).join('; ');
      yield* Ref.set(sessionCookie, Option.some(currentCookie));
      const issued = yield* keys.issue(new Headers({ cookie: currentCookie, origin: configuration.baseUrl }), {
        issuerPrincipalId: actor.value.principalId,
        lifecycleOperationId: yield* crypto.uuidV4(),
        name: 'Native human setup proof',
        tenantId: actor.value.tenantId,
      });
      yield* Ref.set(setupKey, Option.some({ providerKeyId: issued.providerKeyId, secret: issued.secret }));
      return yield* sendPrivate(writer, { _tag: 'setup-key-issued', providerKeyId: issued.providerKeyId });
    });
    const verifySetupKey = Effect.fn('ShellNativeChild.verifySetupKey')(function* verifySetupKey() {
      const key = yield* Ref.get(setupKey);
      const actor = yield* Ref.get(sessionPrincipal);
      if (!productionGate || Option.isNone(key) || Option.isNone(actor)) {
        return yield* unavailable();
      }
      const identity = yield* Context.get(authenticationContext, PrincipalResolver).resolveBetterAuthApiKey(
        key.value.providerKeyId,
      );
      if (
        identity.principalKind !== 'human' ||
        identity.principalId !== actor.value.principalId ||
        identity.tenantId !== actor.value.tenantId
      ) {
        return yield* unavailable();
      }
      return key.value;
    });
    const acknowledgeSetupKey = Effect.fn('ShellNativeChild.acknowledgeSetupKey')(function* acknowledgeSetupKey() {
      const key = yield* verifySetupKey();
      yield* keys.clearPendingCleanup(key.providerKeyId);
      yield* Ref.set(setupKeyBound, true);
      return yield* sendPrivate(writer, { _tag: 'ack' });
    });
    const tenantSetupGateway = Effect.fn('ShellNativeChild.tenantSetupGateway')(function* tenantSetupGateway(
      command: typeof ShellNativeTenantSetupGatewayCommandSchema.Type,
    ) {
      if (!(yield* Ref.get(mounted))) {
        yield* startupStage('awaiting_module_bindings');
        return yield* unavailable();
      }
      if (!(yield* Ref.get(setupKeyBound))) {
        return yield* unavailable();
      }
      const key = yield* verifySetupKey();
      const gateway = yield* issueApiKeyGatewayContext(command.request, {
        apiKey: key.secret,
        baseUrl: new URL(`${baseUrl}${shellAuthenticationApiContract.apiPrefix}`),
        requestCorrelation: 'native-human-tenant-setup',
      }).pipe(Effect.provideContext(gatewayClient));
      return yield* sendPrivate(writer, { _tag: 'setup-gateway', gateway });
    });
    const issueOriginalKey = Effect.fn('ShellNativeChild.issueOriginalKey')(function* issueOriginalKey(
      command: typeof ShellNativeIssueCommandSchema.Type,
    ) {
      if (yield* Ref.getAndSet(issueAttempted, true)) {
        return yield* unavailable();
      }
      const session = yield* authentication.signIn(email, password, new Headers({ origin: configuration.baseUrl }));
      if (
        session.identity.principalId !== (command.issuerPrincipalId ?? command.principalId) ||
        session.identity.tenantId !== command.tenantId
      ) {
        return yield* unavailable();
      }
      const cookie = session.setCookieHeaders.map((value) => value.split(';')[0]).join('; ');
      yield* Ref.set(sessionCookie, Option.some(cookie));
      yield* Ref.set(
        sessionPrincipal,
        Option.some({ principalId: session.identity.principalId, tenantId: command.tenantId }),
      );
      const headers = new Headers({
        cookie,
        origin: configuration.baseUrl,
      });
      const issued = yield* keys.issue(headers, {
        issuerPrincipalId: session.identity.principalId,
        lifecycleOperationId: suffix,
        name: 'Owned Market Registry proof',
        tenantId: command.tenantId,
      });
      yield* Ref.set(issuedKey, Option.some(issued.providerKeyId));
      yield* Ref.set(originalTarget, Option.some({ principalId: command.principalId, tenantId: command.tenantId }));
      return yield* sendPrivate(writer, {
        _tag: 'issued',
        providerKeyId: issued.providerKeyId,
        secret: Redacted.value(issued.secret),
      });
    });
    // A second person for suites that need a second Tenant's operator: signed up here, its Principal seeded by the parent.
    const secondOperator = yield* Ref.make(
      Option.none<{ readonly email: string; readonly password: Redacted.Redacted }>(),
    );
    const createSecondOperator = Effect.fn('ShellNativeChild.createSecondOperator')(function* createSecondOperator() {
      if (
        !productionGate ||
        !(yield* Ref.get(mounted)) ||
        Option.isNone(yield* Ref.get(sessionPrincipal)) ||
        Option.isSome(yield* Ref.get(secondOperator))
      ) {
        return yield* unavailable();
      }
      const operator = {
        email: `native-second-${yield* crypto.uuidV4()}@fixture.invalid`,
        password: Redacted.make(`${yield* crypto.uuidV4()}${yield* crypto.uuidV4()}`),
      };
      const id = yield* authentication.createFixtureUser(
        operator.email,
        'Second native gateway fixture',
        operator.password,
      );
      if (id === providerUserId) {
        return yield* unavailable();
      }
      yield* Ref.set(secondOperator, Option.some(operator));
      return yield* sendPrivate(writer, { _tag: 'second-operator', providerUserId: id });
    });
    const secondHumanSession = Effect.fn('ShellNativeChild.secondHumanSession')(function* secondHumanSession(
      command: typeof ShellNativeSecondHumanSessionCommandSchema.Type,
    ) {
      const original = yield* Ref.get(sessionPrincipal);
      const operator = yield* Ref.get(secondOperator);
      if (!productionGate || !(yield* Ref.get(mounted)) || Option.isNone(original) || Option.isNone(operator)) {
        return yield* unavailable();
      }
      const origin = configuration.baseUrl;
      const session = yield* authentication.signIn(
        operator.value.email,
        operator.value.password,
        new Headers({ origin }),
      );
      const { principalId, tenantId } = session.identity;
      if (
        principalId !== command.principalId ||
        tenantId !== command.tenantId ||
        principalId === original.value.principalId ||
        tenantId === original.value.tenantId
      ) {
        return yield* unavailable();
      }
      const cookie = session.setCookieHeaders.map((value) => value.split(';')[0]).join('; ');
      if (cookie.length === 0 || Option.contains(yield* Ref.get(sessionCookie), cookie)) {
        return yield* unavailable();
      }
      return yield* sendPrivate(writer, { _tag: 'human-session', cookie, origin });
    });
    const humanSession = Effect.fn('ShellNativeChild.humanSession')(function* humanSession() {
      const cookie = yield* Ref.get(sessionCookie);
      if (!productionGate || !(yield* Ref.get(mounted)) || Option.isNone(cookie)) {
        return yield* unavailable();
      }
      return yield* sendPrivate(writer, { _tag: 'human-session', cookie: cookie.value, origin: configuration.baseUrl });
    });
    const readiness = Option.isNone(readerUser)
      ? { baseUrl, providerUserId }
      : { baseUrl, providerUserId, readerProviderUserId: readerUser.value.providerUserId };
    const encoded = yield* Schema.decodeUnknownEffect(ShellNativeChildReadySchema)(readiness).pipe(
      Effect.flatMap(Schema.encodeEffect(Schema.fromJsonString(ShellNativeChildReadySchema))),
    );
    yield* startupStage('publishing_readiness');
    yield* Effect.sync(() => process.stdout.write(`${encoded}\n`));
    yield* startupStage('ready');
    // Consuming this stream acquires the reader/open latch before any response is written.
    const diagnosticCommands = Schema.Union([
      ShellNativeGatewayDiagnosticsCommandSchema,
      ShellNativeIssuerDiagnosticsCommandSchema,
      ShellNativeRequestDiagnosticsCommandSchema,
      ShellNativeReleaseDiagnosticsCommandSchema,
    ]);
    const replyDiagnostics = Effect.fn('ShellNativeChild.replyDiagnostics')(function* replyDiagnostics(
      command: typeof diagnosticCommands.Type,
    ) {
      if (!productionGate) {
        return yield* unavailable();
      }
      if (Schema.is(ShellNativeGatewayDiagnosticsCommandSchema)(command)) {
        return yield* sendPrivate(writer, {
          _tag: 'gateway-diagnostics',
          outcomes: yield* Ref.get(gatewayOutcomes),
          sessions: yield* Ref.get(sessionFailures),
          total: yield* Ref.get(gatewayTotal),
        });
      }
      if (Schema.is(ShellNativeIssuerDiagnosticsCommandSchema)(command)) {
        return yield* sendPrivate(writer, {
          _tag: 'issuer-diagnostics',
          outcomes: yield* Ref.get(issuerOutcomes),
        });
      }
      if (Schema.is(ShellNativeReleaseDiagnosticsCommandSchema)(command)) {
        return yield* sendPrivate(writer, {
          _tag: 'release-diagnostics',
          outcomes: yield* Ref.get(releaseOutcomes),
        });
      }
      return yield* sendPrivate(writer, {
        _tag: 'request-diagnostics',
        outcomes: yield* Ref.get(requestOutcomes),
      });
    });
    const commands = Socket.toStream(socket).pipe(Stream.decodeText(), Stream.splitLines);
    yield* commands.pipe(
      Stream.mapEffect((line) =>
        new TextEncoder().encode(line).length > 65_536
          ? Effect.fail(unavailable())
          : Schema.decodeUnknownEffect(Schema.fromJsonString(ShellNativeChildCommandSchema), {
              onExcessProperty: 'error',
            })(line).pipe(Effect.mapError(unavailable)),
      ),
      Stream.runForEach((command) =>
        Effect.gen(function* executeClosedCommand() {
          if (Schema.is(ShellNativeSetupKeyIssueCommandSchema)(command)) {
            return yield* issueSetupKey();
          }
          if (Schema.is(ShellNativeSetupKeyBoundCommandSchema)(command)) {
            return yield* acknowledgeSetupKey();
          }
          if (Schema.is(ShellNativeTenantSetupGatewayCommandSchema)(command)) {
            return yield* tenantSetupGateway(command);
          }
          if (Schema.is(diagnosticCommands)(command)) {
            return yield* replyDiagnostics(command);
          }
          if (Schema.is(ShellNativeIssueCommandSchema)(command)) {
            return yield* issueOriginalKey(command);
          }
          if (Schema.is(ShellNativeSessionGatewayCommandSchema)(command)) {
            return yield* sessionGateway(command.request);
          }
          if (Schema.is(ShellNativeSystemWorkloadEnrollmentCommandSchema)(command)) {
            return yield* changeSystemWorkloadEnrollment(command);
          }
          if (Schema.is(ShellNativeHumanSessionCommandSchema)(command)) {
            return yield* humanSession();
          }
          if (Schema.is(ShellNativeCreateSecondOperatorCommandSchema)(command)) {
            return yield* createSecondOperator();
          }
          if (Schema.is(ShellNativeSecondHumanSessionCommandSchema)(command)) {
            return yield* secondHumanSession(command);
          }
          if (Schema.is(ShellNativeModuleSourceProvisionCommandSchema)(command)) {
            return yield* provisionModuleSource(command);
          }
          if (Schema.is(ShellNativeRelaySourceProvisionCommandSchema)(command)) {
            if (Option.isNone(relaySource) || (yield* Ref.getAndSet(sourceIssueAttempted, true))) {
              return yield* unavailable();
            }
            return yield* provisionSource(relaySource.value.sourceAppId);
          }
          if (Schema.is(ShellNativeBoundCommandSchema)(command)) {
            return yield* acknowledgeOriginalBinding();
          }
          const key = yield* Ref.get(issuedKey);
          if (Option.isNone(key)) {
            return yield* unavailable();
          }
          yield* keys.setEnabled(key.value, command.enabled);
          return yield* sendPrivate(writer, { _tag: 'ack' });
        }).pipe(
          Effect.catch((error) =>
            Schema.decodeUnknownEffect(ShellNativeSafeFailureSchema)(error._tag).pipe(
              Effect.orElseSucceed(() => 'unclassified' as const),
              Effect.flatMap((failure) =>
                sendPrivate(
                  writer,
                  Schema.is(ShellNativeChildUnavailable)(error) && error.refusal !== undefined
                    ? { _tag: 'unavailable', failure, refusal: error.refusal }
                    : { _tag: 'unavailable', failure },
                ),
              ),
            ),
          ),
        ),
      ),
    );
    return yield* Effect.void;
  }),
);

NodeRuntime.runMain(
  Effect.scoped(
    Effect.gen(function* childEntry() {
      yield* startupStage('entry');
      const services = yield* Layer.build(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, Logger.layer([])));
      return yield* serve.pipe(
        Effect.provideContext(services),
        Effect.tapError(() => startupStage('typed_failure')),
        Effect.tapDefect(() => startupStage('defect')),
      );
    }),
  ),
  { disableErrorReporting: true },
);
