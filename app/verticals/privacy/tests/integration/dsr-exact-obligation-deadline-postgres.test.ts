import {
  defineDatabaseIdentityEnrollment,
  makeDatabaseIdentityEnrollmentLive,
  ActiveApplicationCompositionSnapshotSchema,
  ActionAuthorizationPreflightDatabaseLive,
  ActionRuntime,
  bindAccessGate,
  ContextAccess,
  ContextAccessLive,
  DatabaseIdentityEnrollmentContext,
  ModuleEntrypointGateway,
  ModuleStateGate,
  OperationalScopeResolver,
  OwnerAuthorizationOverlay,
  CorePersistenceLive,
  DatabaseConfig,
  InstalledModuleCatalogService,
  ActiveApplicationCompositionService,
  makeReadRuntimeLive,
  TenantModuleStateServiceLive,
  buildInstalledModuleCatalog,
  changeTenantModuleStateAction,
  parseDatabaseConfig,
  runAction,
  ReadRuntime,
  TrustedPrincipalContextSchema,
  OntosModuleDeploymentContractSchema,
  makeActiveApplicationCompositionService,
  DATABASE_POOLS,
  CoreDatabasePool,
} from '@app/core-runtime';
import {
  ActionPermission,
  ActionPermissionLive,
  ActionRepositoryLive,
  ModuleEntrypointGatewayLive,
  ModuleStateGateLive,
  OperationalScopeResolverLive,
} from '@app/core-runtime/actions/runtime-wiring';
import { makeOwnerActionApprovalsLive } from '@app/core-runtime/access/approvals/owner-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { CoreDatabase } from '@app/core-runtime/db/client';
import { ActionRepository, makeActionRuntime, makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { UnrecordedStaffWritersLive } from '@app/core-runtime/testing/staff-writers';
import { testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { PgClient } from '@effect/sql-pg';
import { Reactivity } from 'effect/reactivity';
import { createPrivacyDeniedAccess } from '../support/live-access-authority.ts';
import { NodeChildProcessSpawner, NodeCrypto, NodeHttpServer, NodeServices } from '@effect/platform-node';
import {
  Array as EffectArray,
  ConfigProvider,
  Context,
  DateTime,
  Effect,
  Layer,
  Option,
  Redacted,
  Ref,
  Schema,
} from 'effect';
import { SecureRandom } from 'effect/crypto';
import { assert, expect, it } from 'effect-rstest';
import { createHttpApiHandler } from '@modern-js/bff-effect/effect-edge';
import { asc, sql } from 'drizzle-orm';
import { EXTERNAL_GATEWAY_ASSERTION_VERSION, GATEWAY_ASSERTION_TTL_SECONDS } from '@app/shared-contracts';
import { FetchHttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import {
  AccessDecisionGate,
  AccessDecisionLog,
  AccessIntent,
  AccessPrincipalKindSource,
  LegalEntityCandidates,
  makeAccessDecisionService,
} from '@app/core-runtime/access/enforcement';
import type { AccessLegalEntityCandidates, AccessPrincipalKinds } from '@app/core-runtime/access/enforcement';
import { LegalEntityIdSchema } from '@app/core-runtime/access/ids';
import { inertAccessEnforcementPorts } from '@app/core-runtime/testing/access-gate';
import { DecisionCheck } from '../../../../packages/core-runtime/src/access/decision/engine.ts';
import type { DecisionCheckPort } from '../../../../packages/core-runtime/src/access/decision/engine.ts';
import { accessDecisionUnavailable } from '../../../../packages/core-runtime/src/access/decision/errors.ts';
import { makePrivacyApiRuntime } from '../../api/index.ts';
import {
  makeDsrObligationNative,
  makePrivacyDsrCompositionSnapshot,
  privacyModuleCallRouteLive,
} from '../support/dsr-obligation-native.ts';
import { privacyRegistration } from '../../vertical.registration.ts';
import { executeDsrCasesWithAuthorization } from '../../src/api/dsr-cases-client.ts';
import { executeCreateDsrCaseWithAuthorization } from '../../src/api/create-dsr-case-action-client.ts';
import { executeRecordDsrDeadlineWithAuthorization } from '../../src/api/record-dsr-deadline-action-client.ts';
import {
  DsrCaseRequestSchema,
  DsrIntakeReceiptSchema,
  DsrDeadlinePolicySchema,
} from '../../shared/domain/privacy-dsr.ts';
import { ultramodernApiMarker, ultramodernDeliveryUnit } from '../../shared/ultramodern-build.ts';
import { createDsrCaseAction, DsrIntakeReceiptAuthority } from '../../src/actions/create-dsr-case.action.ts';
import { recordDsrDeadlineAction, DsrDeadlineAuthority } from '../../src/actions/record-dsr-deadline.action.ts';
import { dsrCases, dsrDeadlines } from '../../src/database/schema.ts';
import { privacyOperationRepositoryForScope } from '../../src/persistence/privacy-operation-postgres-repository.ts';
import { PrivacyOperationPersistenceError } from '../../src/persistence/privacy-operation-repository.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

const nextId = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
const nativeServices = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);

const makeDsrIsolation = Effect.fn('DsrExactDeadline.makeIsolation')(function* makeDsrIsolation() {
  const snapshot = yield* makePrivacyDsrCompositionSnapshot();
  const owned = yield* makeDsrObligationNative(snapshot, 'stabilization-1271-exact-obligation-deadline');
  return { ...owned, snapshot };
});

const testController = 'TEST.controller';
const authorityFailure = () =>
  new PrivacyOperationPersistenceError({
    code: 'privacy_operation_persistence_unavailable',
    reason: 'Exact TEST DSR deadline precondition was not satisfied',
  });

const makeDsrNative = Effect.fn('DsrExactDeadline.makeNative')(function* makeDsrNative(
  reverse: boolean,
  distinctTimes: boolean,
  count: 1 | 2 = 2,
  owned?: Effect.Success<ReturnType<typeof makeDsrIsolation>>,
) {
  const { isolated, makeRedemption, snapshot } = owned ?? (yield* makeDsrIsolation());
  const fixture = yield* Effect.acquireRelease(
    makeLiveOperationFixture({
      access: 'allowed',
      actionExecutor: 'manager-only',
      actionKeys: [
        createDsrCaseAction.descriptor.actionKey,
        recordDsrDeadlineAction.descriptor.actionKey,
        changeTenantModuleStateAction.descriptor.actionKey,
      ],
      adminConnectionString: Redacted.make(isolated.connections.admin.connectionString),
      allowedAudiences: ['privacy'],
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      compositionRevision: snapshot.composition.revision,
      managerIdentityAdmin: true,
      moduleAccess: 'configured-modules',
      moduleKeys: ['privacy.core'],
      runtimeConnectionString: Redacted.make(isolated.connections.runtime.connectionString),
    }),
    (value) => value.close().pipe(Effect.orDie),
  );
  const coreEvidenceServices = yield* Layer.build(
    PgClient.layer({ url: Redacted.make(isolated.connections.admin.connectionString) }).pipe(
      Layer.provideMerge(Reactivity.layer),
    ),
  );
  const coreEvidenceExecutor = yield* testCoreDatabase.pipe(Effect.provideContext(coreEvidenceServices));
  const principal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
    ...fixture.manager,
    legalEntityId: fixture.legalEntityId,
  });
  const caseRef = `dsr:${yield* nextId}`;
  const receivedAt = DateTime.formatIso(yield* DateTime.now);
  const secondReceivedAt = distinctTimes
    ? DateTime.formatIso(DateTime.subtract(DateTime.makeUnsafe(receivedAt), { hours: 1 }))
    : receivedAt;
  // These are explicit TEST intake claims, not production legal-policy decisions.
  const receipts = Array.from({ length: count }, (_, index) => ({
    controllerRef: testController,
    exactScopeRefs: [`TEST.scope:${caseRef}:${index}`],
    obligationRef: `TEST.obligation:${caseRef}:${index}`,
    receiptBasisRef: `TEST.receipt:${caseRef}:${index}`,
    receivedAt: index === 0 ? receivedAt : secondReceivedAt,
    requestedRights: ['ACCESS'],
  }));
  const ordered = reverse ? EffectArray.reverse(receipts) : receipts;
  const request = yield* Schema.decodeUnknownEffect(DsrCaseRequestSchema)({
    caseRef,
    controllerObligations: ordered.map(({ receiptBasisRef: _basis, receivedAt: _time, ...obligation }) => obligation),
    intakeClaimRef: `TEST.intake:${caseRef}`,
    requestedRights: ['ACCESS'],
    requester: { kind: 'RESOLVED', subjectRef: `TEST.subject:${caseRef}` },
    subjectRefs: [],
    unresolvedParts: [],
  });
  const mode = yield* Ref.make<
    'valid' | 'wrong-case' | 'wrong-controller' | 'wrong-obligation' | 'wrong-basis' | 'wrong-time' | 'unavailable'
  >('valid');
  const policy = yield* Schema.decodeUnknownEffect(DsrDeadlinePolicySchema)({
    calendar: 'UTC_CALENDAR_MONTH',
    months: 1,
    policyRef: 'TEST.deadline-policy',
    policyVersion: 'TEST.v1',
  });
  const deadlineAuthorityCalls = yield* Ref.make(0);
  const authorities = Layer.mergeAll(
    Layer.succeed(DsrIntakeReceiptAuthority, {
      resolve: Effect.fn('DsrExactDeadline.TEST.intake')(function* intake(value, scope) {
        if (
          scope.tenantId !== fixture.tenantId ||
          scope.legalEntityId !== fixture.legalEntityId ||
          scope.principalId !== principal.principalId ||
          value.caseRef !== caseRef ||
          value.intakeClaimRef !== request.intakeClaimRef
        ) {
          return yield* Effect.fail(authorityFailure());
        }
        return yield* Schema.decodeUnknownEffect(DsrIntakeReceiptSchema)({
          caseRef,
          controllerReceipts: ordered,
          intakeClaimRef: request.intakeClaimRef,
          originalReceivedAt: distinctTimes && count === 2 ? secondReceivedAt : receivedAt,
          requestedRights: request.requestedRights,
        }).pipe(Effect.mapError(authorityFailure));
      }),
    }),
    Layer.succeed(DsrDeadlineAuthority, {
      resolve: Effect.fn('DsrExactDeadline.TEST.deadline')(function* deadline(value) {
        yield* Ref.update(deadlineAuthorityCalls, (calls) => calls + 1);
        const expected = receipts.find((receipt) => receipt.obligationRef === value.obligationRef);
        if (
          expected === undefined ||
          value.caseRef !== caseRef ||
          value.controllerRef !== expected.controllerRef ||
          value.receiptBasisRef !== expected.receiptBasisRef ||
          value.receivedAt !== expected.receivedAt
        ) {
          return yield* Effect.fail(authorityFailure());
        }
        const current = yield* Ref.get(mode);
        if (current === 'unavailable') {
          return yield* Effect.fail(authorityFailure());
        }
        return {
          ...value,
          caseRef: current === 'wrong-case' ? 'TEST.foreign' : value.caseRef,
          controllerRef: current === 'wrong-controller' ? 'TEST.foreign' : value.controllerRef,
          obligationRef: current === 'wrong-obligation' ? 'TEST.foreign' : value.obligationRef,
          policy,
          receiptBasisRef: current === 'wrong-basis' ? 'TEST.foreign' : value.receiptBasisRef,
          receivedAt:
            current === 'wrong-time'
              ? DateTime.formatIso(DateTime.subtract(DateTime.makeUnsafe(value.receivedAt), { days: 1 }))
              : value.receivedAt,
        };
      }),
    }),
  );
  const contracts = yield* Effect.all(
    snapshot.composition.modules.map((entry) =>
      Schema.decodeUnknownEffect(Schema.fromJsonString(OntosModuleDeploymentContractSchema))(entry.contractDocument),
    ),
  );
  const catalog = yield* Effect.try({
    catch: authorityFailure,
    try: () =>
      buildInstalledModuleCatalog(
        contracts.map((contract) => ({ contract, expectedAppId: contract.deployment.appId })),
      ),
  });
  // The one access gate this suite scripts (the native database carries no v2 access intent and
  // reaches no engine), plus the per-principal refusal it names (see `live-access-authority`).
  const deniedAccess = createPrivacyDeniedAccess();
  const accessLayer = fixture.layer.pipe(Layer.provide(deniedAccess.layer));
  // The catalog is the same validated TEST composition contract, not an allow-all lifecycle service.
  const fixtureContext = yield* Layer.build(
    Layer.mergeAll(
      accessLayer,
      NodeCrypto.layer,
      authorities,
      Layer.succeed(InstalledModuleCatalogService, {
        loadForRevision: (_compositionRevision) => Effect.succeed(catalog),
      }),
    ),
  );
  const owners = snapshot.composition.modules.filter(
    ({ deployment, moduleId }) =>
      moduleId === privacyRegistration.moduleId && deployment.appId === ultramodernDeliveryUnit.appId,
  );
  const [owner] = owners;
  if (owners.length !== 1 || owner === undefined) {
    return yield* Effect.fail(authorityFailure());
  }
  // Reuse the fixture's captured resolver and gate, not another allowing gate or another pool.
  const fixtureServices = Layer.succeedContext(fixtureContext);
  const moduleState = TenantModuleStateServiceLive.pipe(Layer.provide(fixtureServices));
  const moduleGate = ModuleStateGateLive.pipe(Layer.provide(moduleState));
  const entrypoint = ModuleEntrypointGatewayLive.pipe(Layer.provide(moduleGate));
  const ownerDependencies = Layer.mergeAll(
    fixtureServices,
    deniedAccess.layer,
    ActionAuthorizationPreflightDatabaseLive.pipe(Layer.provide(fixtureServices)),
    ActionPermissionLive,
    ActionRepositoryLive,
    moduleGate,
    entrypoint,
    Layer.succeed(
      ActiveApplicationCompositionService,
      makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
    ),
  ).pipe(Layer.provide(fixtureServices));
  const ownerApprovals = makeOwnerActionApprovalsLive(owner.deployment, privacyRegistration).pipe(
    Layer.provide(ownerDependencies),
  );
  // The fixture's scripted gate cannot prepare persisted authority. Bind its declared answers once;
  // the native runner still owns composition locking, module admission, transactions and access fences.
  const ownerActions = Layer.effect(
    ActionRuntime,
    Effect.gen(function* exactDeadlineActionRuntime() {
      return makeActionRuntime(
        yield* CoreDatabase,
        yield* ActionRepository,
        yield* ActionPermission,
        yield* OperationalScopeResolver,
        {
          accessDecision: bindAccessGate(yield* AccessDecisionGate, inertAccessEnforcementPorts()),
          applicationComposition: yield* ActiveApplicationCompositionService,
          contextAccess: yield* ContextAccess,
          databaseIdentities: yield* DatabaseIdentityEnrollmentContext,
          expectedDeployment: owner.deployment,
          moduleEntrypointGateway: yield* ModuleEntrypointGateway,
          moduleStateGate: yield* ModuleStateGate,
          ownerAuthorizationOverlay: yield* OwnerAuthorizationOverlay,
          ownerRegistration: privacyRegistration,
        },
      );
    }),
  );
  const ownerRuntimeContext = yield* Layer.build(
    Layer.merge(
      ownerActions.pipe(Layer.provideMerge(ownerApprovals)),
      makeReadRuntimeLive(owner.deployment, privacyRegistration).pipe(Layer.provide(privacyModuleCallRouteLive)),
    ).pipe(Layer.provide(ownerDependencies)),
  );
  const context = Context.merge(fixtureContext, ownerRuntimeContext);
  // HTTP runs later under this exported context, independently of setup's ambient services.
  const exportedContextCrypto = Context.get(context, SecureRandom.SecureRandom);
  const exportedContextId = yield* exportedContextCrypto.uuidV4();
  expect(Schema.is(Schema.String.check(Schema.isUUID()))(exportedContextId)).toBe(true);
  // v2: one access gate decides every protected read (O62); the removed context permission no
  // longer refuses anyone, so "grant"/"revoke" flip the fixture's own gate answer for this capability.
  const readCapabilityKey = 'privacy.core.dsr-case.read';
  const changeReadPermission = (operation: 'grant' | 'revoke') =>
    Effect.sync(() => {
      if (operation === 'grant') {
        deniedAccess.allow(principal.principalId, readCapabilityKey);
      } else {
        deniedAccess.deny(principal.principalId, readCapabilityKey);
      }
    });
  const changeModuleState = Effect.fn('DsrExactDeadline.registeredModuleLifecycle')(function* changeModuleState(
    expectedState: 'active' | 'inactive',
    newState: 'active' | 'inactive',
  ) {
    return yield* runAction({
      payload: {
        expectedState,
        moduleKey: 'privacy.core',
        newState,
        reason: 'TEST exact-obligation module-state boundary',
      },
      principal: fixture.manager,
      registration: changeTenantModuleStateAction,
      transport: { correlationId: yield* nextId, idempotencyKey: yield* nextId, targetModuleKey: 'core.modules' },
    }).pipe(Effect.provideContext(fixtureContext));
  });
  return {
    caseRef,
    changeModuleState,
    changeReadPermission,
    context,
    coreEvidenceExecutor,
    deadlineAuthorityCalls,
    deniedAccess,
    fixture,
    isolated,
    makeRedemption,
    mode,
    policy,
    principal,
    receipts,
    request,
    snapshot,
  };
});

const makeDsrHttp = Effect.fn('DsrExactDeadline.makeHttp')(function* makeDsrHttp(
  native: Effect.Success<ReturnType<typeof makeDsrNative>>,
  readFault: 'none' | 'context-transport' | 'permission-transport' = 'none',
) {
  const sourceContext = yield* Layer.build(NodeHttpServer.layerTest);
  const source = Context.get(sourceContext, HttpServer.HttpServer);
  const snapshotJson = yield* Schema.encodeEffect(Schema.fromJsonString(ActiveApplicationCompositionSnapshotSchema))(
    native.snapshot,
  );
  yield* source.serve(Effect.succeed(HttpServerResponse.text(snapshotJson, { contentType: 'application/json' })));
  const sourceAddress = source.address;
  if (!Schema.is(Schema.Struct({ port: Schema.Number }))(sourceAddress)) {
    return yield* Effect.fail(authorityFailure());
  }
  const pair = yield* Effect.tryPromise({ catch: authorityFailure, try: async () => await generateKeyPair('EdDSA') });
  const publicKey = yield* Effect.tryPromise({
    catch: authorityFailure,
    try: async () => await exportJWK(pair.publicKey),
  });
  const kid = 'TEST.dsr-key';
  const issuer = 'https://TEST.dsr-issuer.example';
  const configuration = Layer.succeed(
    ConfigProvider.ConfigProvider,
    ConfigProvider.fromUnknown({
      ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: `http://127.0.0.1:${sourceAddress.port}/active`,
      ONTOS_GATEWAY_ISSUER: issuer,
      ONTOS_GATEWAY_PUBLIC_JWKS: JSON.stringify({ keys: [{ ...publicKey, alg: 'EdDSA', kid, use: 'sig' }] }),
    }),
  );
  const redemption = yield* native.makeRedemption();
  const readPermissionTransportCalls = yield* Ref.make(0);
  let readRuntime: Parameters<typeof makePrivacyApiRuntime>[0] = Layer.succeed(
    ReadRuntime,
    Context.get(native.context, ReadRuntime),
  );
  if (readFault !== 'none') {
    // TEST transport fault injected at the one access gate's own ports (O48): the company-context
    // read or the SpiceDB check is unavailable, so the runtime answers a retryable 503 and never
    // presents an empty workflow or an implicit allow. Shared SpiceDB stays intact.
    const inert = inertAccessEnforcementPorts();
    const candidates: AccessLegalEntityCandidates =
      readFault === 'context-transport'
        ? {
            listCandidateIds: () =>
              Effect.fail(accessDecisionUnavailable('TEST company context transport is unavailable')),
          }
        : {
            // Echo exactly the company the request selected, as the fixture's scope authority does.
            listCandidateIds: ({ legalEntityId }) =>
              Effect.succeed({
                legalEntityIds: legalEntityId === undefined ? [] : [LegalEntityIdSchema.make(legalEntityId)],
              }),
          };
    const check: DecisionCheckPort =
      readFault === 'permission-transport'
        ? {
            checkBulk: () =>
              Ref.update(readPermissionTransportCalls, (calls) => calls + 1).pipe(
                Effect.andThen(Effect.fail(accessDecisionUnavailable('TEST SpiceDB check transport is unavailable'))),
              ),
          }
        : inert.check;
    const principalKinds: AccessPrincipalKinds = { readKind: () => Effect.succeed(Option.some('human' as const)) };
    const accessGate = makeAccessDecisionService({
      authorityFor: inert.intent.authorityFor,
      check,
      decisionLog: inert.decisionLog,
      legalEntities: candidates,
      principalKinds,
    });
    const accessLayer = Layer.mergeAll(
      Layer.succeed(AccessDecisionGate, accessGate),
      Layer.succeed(AccessIntent, inert.intent),
      Layer.succeed(AccessDecisionLog, inert.decisionLog),
      Layer.succeed(AccessPrincipalKindSource, principalKinds),
      Layer.succeed(DecisionCheck, check),
      Layer.succeed(LegalEntityCandidates, candidates),
    );
    const persistence = CorePersistenceLive.pipe(
      Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.ownerRequest)),
      Layer.provide(
        Layer.effect(
          DatabaseConfig,
          parseDatabaseConfig({ DATABASE_URL: native.isolated.connections.runtime.connectionString }),
        ),
      ),
    );
    const state = TenantModuleStateServiceLive.pipe(Layer.provide(persistence));
    const gateway = ModuleEntrypointGatewayLive.pipe(Layer.provide(ModuleStateGateLive.pipe(Layer.provide(state))));
    const resolver = OperationalScopeResolverLive.pipe(
      Layer.provide(Layer.mergeAll(persistence, ContextAccessLive, accessLayer)),
    );
    readRuntime = makeReadRuntimeLive(ultramodernDeliveryUnit, privacyRegistration).pipe(
      Layer.provide(
        Layer.succeed(
          ActiveApplicationCompositionService,
          makeActiveApplicationCompositionService(Effect.succeed(native.snapshot)),
        ),
      ),
      Layer.provide(Layer.mergeAll(persistence, ContextAccessLive, gateway, resolver, accessLayer)),
      Layer.provide(makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([]))),
      Layer.provide(NodeCrypto.layer),
      Layer.provide(privacyModuleCallRouteLive),
    );
  }
  // The Privacy Actions write their staff search entries; this suite's tenant has no provisioned staff corpus.
  const runtime = makePrivacyApiRuntime(
    readRuntime,
    Layer.merge(Layer.succeedContext(native.context), UnrecordedStaffWritersLive),
    redemption,
  );
  const handler = yield* Effect.acquireRelease(
    Effect.sync(() =>
      createHttpApiHandler({ api: runtime.api, layer: runtime.layer.pipe(Layer.provide(configuration)) }),
    ),
    (value) => Effect.promise(async () => await value.dispose()),
  );
  const serverContext = yield* Layer.build(NodeHttpServer.layerTest);
  const server = Context.get(serverContext, HttpServer.HttpServer);
  yield* server.serve(
    Effect.gen(function* serveRequest() {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const webRequest = yield* HttpServerRequest.toWeb(request);
      const response = yield* Effect.tryPromise({
        catch: authorityFailure,
        try: async () => await handler.handler(webRequest),
      });
      return HttpServerResponse.fromWeb(response);
    }),
  );
  const { address } = server;
  if (!Schema.is(Schema.Struct({ port: Schema.Number }))(address)) {
    return yield* Effect.fail(authorityFailure());
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const authorize = Effect.fn('DsrExactDeadline.freshGatewayAssertion')(function* authorize(
    principal = native.principal,
  ) {
    const jti = yield* nextId;
    const issuedAt = Math.floor((yield* DateTime.nowAsDate).getTime() / 1000);
    const token = yield* Effect.tryPromise({
      catch: authorityFailure,
      try: async () =>
        await new SignJWT({
          compositionRevision: native.snapshot.composition.revision,
          principal,
          targetBuildMarker: ultramodernApiMarker.buildMarker,
          ver: EXTERNAL_GATEWAY_ASSERTION_VERSION,
        })
          .setProtectedHeader({ alg: 'EdDSA', kid, typ: 'JWT' })
          .setIssuer(issuer)
          .setAudience('privacy')
          .setSubject(principal.principalId)
          .setIssuedAt(issuedAt)
          .setExpirationTime(issuedAt + GATEWAY_ASSERTION_TTL_SECONDS)
          .setJti(jti)
          .sign(pair.privateKey),
    });
    return `Bearer ${token}`;
  });
  const read = Effect.fn('DsrExactDeadline.mountedWorkflow')(function* read() {
    return yield* executeDsrCasesWithAuthorization({ caseRefs: [native.caseRef] }, yield* authorize(), yield* nextId, {
      baseUrl,
      compositionRevision: native.snapshot.composition.revision,
    });
  });
  const options = (idempotencyKey: string) => ({
    baseUrl,
    compositionRevision: native.snapshot.composition.revision,
    idempotencyKey,
  });
  const create = Effect.fn('DsrExactDeadline.mountedCreate')(function* create() {
    return yield* executeCreateDsrCaseWithAuthorization(
      { request: native.request },
      yield* authorize(),
      yield* nextId,
      options(yield* nextId),
    );
  });
  const deadline = Effect.fn('DsrExactDeadline.mountedDeadline')(function* deadline(
    obligationRef: string,
    idempotencyKey: string,
    controllerRef = testController,
  ) {
    return yield* executeRecordDsrDeadlineWithAuthorization(
      { caseRef: native.caseRef, controllerRef, obligationRef },
      yield* authorize(),
      yield* nextId,
      options(idempotencyKey),
    );
  });
  const deniedDeadline = Effect.fn('DsrExactDeadline.mountedDeniedDeadline')(function* deniedDeadline(
    principal: typeof native.principal,
    invalidCredential: boolean,
  ) {
    assert(native.receipts[0] !== undefined);
    return yield* executeRecordDsrDeadlineWithAuthorization(
      { caseRef: native.caseRef, controllerRef: testController, obligationRef: native.receipts[0].obligationRef },
      invalidCredential ? 'Bearer TEST.invalid' : yield* authorize(principal),
      yield* nextId,
      options(yield* nextId),
    );
  });
  return { create, deadline, deniedDeadline, read, readPermissionTransportCalls };
});

it.layer(Layer.merge(Layer.mergeAll(nativeServices, FetchHttpClient.layer), standInDatabaseClock), {
  excludeTestServices: true,
})((suite) => {
  for (const reverse of [false, true]) {
    for (const distinctTimes of [false, true]) {
      suite.effect(
        `records exact same-Controller obligations and restarted history (reverse=${reverse}, distinctTimes=${distinctTimes})`,
        () =>
          Effect.gen(function* exactObligations() {
            const native = yield* makeDsrNative(reverse, distinctTimes);
            const http = yield* makeDsrHttp(native);
            yield* http.create();
            const before = yield* http.read();
            assert(before.items[0] !== undefined);
            expect(before.items[0].caseRecord.controllerObligations.map(({ obligationRef }) => obligationRef)).toEqual(
              native.request.controllerObligations.map(({ obligationRef }) => obligationRef),
            );
            for (const receipt of native.receipts) {
              const result = yield* http.deadline(receipt.obligationRef, yield* nextId);
              expect(result).toMatchObject({
                caseRef: native.caseRef,
                controllerRef: testController,
                obligationRef: receipt.obligationRef,
                policyRef: native.policy.policyRef,
                policyVersion: native.policy.policyVersion,
                receiptBasisRef: receipt.receiptBasisRef,
                receivedAt: receipt.receivedAt,
                version: 2,
              });
            }
            const retained = yield* http.read();
            assert(retained.items[0] !== undefined);
            expect(retained.items[0].deadlines).toHaveLength(2);
            expect(
              new Set(
                retained.items[0].deadlines.map((deadline) =>
                  deadline.identityStatus === 'EXACT' ? deadline.obligationRef : 'unresolved',
                ),
              ),
            ).toEqual(new Set(native.receipts.map(({ obligationRef }) => obligationRef)));
            const restarted = yield* makeDsrHttp(native);
            const [restartedCase] = (yield* restarted.read()).items;
            assert(restartedCase !== undefined);
            expect(restartedCase.deadlines).toEqual(retained.items[0].deadlines);
          }),
        120_000,
      );
    }
  }

  suite.effect(
    'reads a retained historical Deadline without obligationRef as LEGACY_UNRESOLVED, leaves it and its receipts byte-identical, and writes a later exact Deadline for O2 only',
    () =>
      Effect.gen(function* legacyHistoricalDeadline() {
        // Two admissible obligations of ONE Controller with different receipt bases and times, so the
        // legacy facts below could be mistaken for either one by a first-match or receipt-basis guess.
        const native = yield* makeDsrNative(false, true);
        const http = yield* makeDsrHttp(native);
        yield* http.create();
        const [first, second] = native.receipts;
        assert(first !== undefined && second !== undefined);
        expect(first.controllerRef).toBe(second.controllerRef);
        expect(first.obligationRef).not.toBe(second.obligationRef);
        expect(first.receivedAt).not.toBe(second.receivedAt);

        // The retained row an older writer produced with the Controller-only first match (O1's receipt
        // facts): no obligationRef and no version. No supported producer can create it any more, so it
        // is seeded through the runtime role under the real Tenant/Legal Entity scope and forced RLS.
        const legacyRecord = {
          calendar: native.policy.calendar,
          caseRef: native.caseRef,
          controllerRef: testController,
          deadlineAt: DateTime.formatIso(DateTime.add(DateTime.makeUnsafe(first.receivedAt), { months: 1 })),
          months: native.policy.months,
          policyRef: native.policy.policyRef,
          policyVersion: native.policy.policyVersion,
          receiptBasisRef: first.receiptBasisRef,
          receivedAt: first.receivedAt,
        };
        yield* native.fixture
          .prepareOwner(
            Effect.fn('DsrExactDeadline.seedRetainedLegacyDeadline')(function* seed(transaction, scope) {
              return yield* transaction.insert(dsrDeadlines).values({
                actionInvocationId: yield* nextId,
                caseRef: native.caseRef,
                controllerRef: testController,
                deadlineAt: new Date(legacyRecord.deadlineAt),
                deadlineRecord: legacyRecord,
                legalEntityId: scope.legalEntityId ?? native.fixture.legalEntityId,
                tenantId: scope.tenantId,
              });
            }),
            'required',
          )
          .pipe(Effect.provideContext(native.context));

        // Stored bytes: canonical jsonb text of every retained Deadline and the Case with its retained
        // obligation receipts, read as the scoped runtime role (never the admin role).
        const storedBytes = Effect.fn('DsrExactDeadline.storedBytes')(function* storedBytes() {
          return yield* native.fixture
            .prepareOwner(
              (transaction) =>
                Effect.all({
                  cases: transaction
                    .select({
                      caseRef: dsrCases.caseRef,
                      caseStatus: dsrCases.caseStatus,
                      record: sql<string>`${dsrCases.caseRecord}::text`,
                      updatedAt: dsrCases.updatedAt,
                    })
                    .from(dsrCases)
                    .orderBy(asc(dsrCases.caseRef)),
                  deadlines: transaction
                    .select({
                      actionInvocationId: dsrDeadlines.actionInvocationId,
                      deadlineAt: dsrDeadlines.deadlineAt,
                      deadlineId: dsrDeadlines.deadlineId,
                      record: sql<string>`${dsrDeadlines.deadlineRecord}::text`,
                      recordedAt: dsrDeadlines.recordedAt,
                    })
                    .from(dsrDeadlines)
                    .orderBy(asc(dsrDeadlines.recordedAt), asc(dsrDeadlines.deadlineId)),
                }),
              'required',
            )
            .pipe(Effect.provideContext(native.context));
        });
        const coreEvidence = native.fixture.evidence(native.coreEvidenceExecutor);
        const storedBefore = yield* storedBytes();
        const evidenceBefore = yield* coreEvidence;
        expect(storedBefore.deadlines).toHaveLength(1);
        const [originalDeadline] = storedBefore.deadlines;
        assert(originalDeadline !== undefined);
        const seeded = JSON.parse(originalDeadline.record);
        expect(seeded).toEqual(legacyRecord);
        expect(seeded).not.toHaveProperty('obligationRef');
        expect(seeded).not.toHaveProperty('version');

        // Read through the mounted, registered public workflow route, twice: repeated reads are stable.
        const legacyView = { ...legacyRecord, identityStatus: 'LEGACY_UNRESOLVED', version: 1 };
        const calls = yield* Ref.get(native.deadlineAuthorityCalls);
        const readLegacyOnly = Effect.fn('DsrExactDeadline.readRetainedLegacy')(function* readLegacyOnly() {
          const [item] = (yield* http.read()).items;
          assert(item !== undefined);
          expect(item.caseRecord.controllerObligations.map(({ obligationRef }) => obligationRef)).toEqual(
            native.receipts.map(({ obligationRef }) => obligationRef),
          );
          expect(item.deadlines).toEqual([legacyView]);
          // The unresolved identity is explicit: neither O1 nor O2 is chosen for it.
          expect(item.deadlines[0]).not.toHaveProperty('obligationRef');
          for (const receipt of native.receipts) {
            expect(JSON.stringify(item.deadlines)).not.toContain(receipt.obligationRef);
          }
        });
        yield* readLegacyOnly();
        yield* readLegacyOnly();
        expect(yield* Ref.get(native.deadlineAuthorityCalls)).toBe(calls);
        const storedAfterRead = yield* storedBytes();
        const evidenceAfterRead = yield* coreEvidence;
        expect(storedAfterRead).toEqual(storedBefore);
        expect(evidenceAfterRead.invocations).toEqual(evidenceBefore.invocations);
        expect(evidenceAfterRead.audits).toEqual(evidenceBefore.audits);
        expect(evidenceAfterRead.events).toEqual(evidenceBefore.events);
        expect(evidenceAfterRead.outbox).toEqual(evidenceBefore.outbox);

        // The row is immutable history: the runtime role holds no UPDATE grant, so it cannot be rewritten
        // into an exact identity (the native grant, not the handler, refuses).
        const rewrite = yield* native.fixture
          .prepareOwner(
            (transaction) =>
              transaction
                .update(dsrDeadlines)
                .set({ deadlineRecord: { ...legacyRecord, obligationRef: second.obligationRef, version: 2 } }),
            'required',
          )
          .pipe(Effect.provideContext(native.context), Effect.flip);
        expect(String(rewrite.cause)).toContain('permission denied for table dsr_deadlines');
        expect(yield* storedBytes()).toEqual(storedBefore);

        // A later exact write for O2 only.
        const recordedSecond = yield* http.deadline(second.obligationRef, yield* nextId);
        expect(recordedSecond).toMatchObject({
          caseRef: native.caseRef,
          controllerRef: testController,
          obligationRef: second.obligationRef,
          receiptBasisRef: second.receiptBasisRef,
          receivedAt: second.receivedAt,
          version: 2,
        });
        const afterWrite = yield* http.read();
        const [updatedCase] = afterWrite.items;
        assert(updatedCase !== undefined);
        const history = updatedCase.deadlines;
        expect(history).toHaveLength(2);
        expect(history.filter(({ identityStatus }) => identityStatus === 'LEGACY_UNRESOLVED')).toEqual([legacyView]);
        expect(
          history.flatMap((deadline) => (deadline.identityStatus === 'EXACT' ? [deadline.obligationRef] : [])),
        ).toEqual([second.obligationRef]);
        const storedAfterWrite = yield* storedBytes();
        // Case, retained receipts and the legacy Deadline row are unchanged; the only addition is O2's row.
        expect(storedAfterWrite.cases).toEqual(storedBefore.cases);
        expect(storedAfterWrite.deadlines).toHaveLength(2);
        expect(storedAfterWrite.deadlines).toContainEqual(originalDeadline);
        const added = storedAfterWrite.deadlines.filter(({ deadlineId }) => deadlineId !== originalDeadline.deadlineId);
        expect(added.map(({ record }) => JSON.parse(record).obligationRef)).toEqual([second.obligationRef]);

        // O1 is unaffected by the O2 write: it still has no exact Deadline, and its later exact write
        // is its own row beside the untouched legacy history and O2.
        yield* http.deadline(first.obligationRef, yield* nextId);
        const [finalCase] = (yield* http.read()).items;
        assert(finalCase !== undefined);
        const final = finalCase.deadlines;
        expect(final).toHaveLength(3);
        expect(final.filter(({ identityStatus }) => identityStatus === 'LEGACY_UNRESOLVED')).toEqual([legacyView]);
        expect(
          new Set(final.flatMap((deadline) => (deadline.identityStatus === 'EXACT' ? [deadline.obligationRef] : []))),
        ).toEqual(new Set(native.receipts.map(({ obligationRef }) => obligationRef)));
        const storedFinal = yield* storedBytes();
        expect(storedFinal.cases).toEqual(storedBefore.cases);
        expect(storedFinal.deadlines).toContainEqual(originalDeadline);
      }),
    180_000,
  );

  suite.effect(
    'preserves single-obligation replay and append-only history while rejecting foreign selectors and mismatched authorities',
    () =>
      Effect.gen(function* exactNegativeControls() {
        const native = yield* makeDsrNative(false, false, 1);
        const http = yield* makeDsrHttp(native);
        yield* http.create();
        const [receipt] = native.receipts;
        assert(receipt !== undefined);
        const deniedPrincipal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
          ...native.fixture.denied,
          legalEntityId: native.fixture.legalEntityId,
        });
        const missingLegalEntity = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)(
          native.fixture.manager,
        );
        // v2: the one access gate decides this Action (O62), so the principal with no assignment is
        // named on the fixture's own per-request owner seam (see `live-access-authority`).
        native.deniedAccess.deny(native.fixture.denied.principalId, 'privacy.core.dsr-deadline.record');
        for (const denied of [deniedPrincipal, missingLegalEntity]) {
          const failure = yield* http.deniedDeadline(denied, false).pipe(Effect.flip);
          expect(failure).toMatchObject({ status: 403 });
          const [afterDenial] = (yield* http.read()).items;
          assert(afterDenial !== undefined);
          expect(afterDenial.deadlines).toEqual([]);
        }
        const invalid = yield* http.deniedDeadline(native.principal, true).pipe(Effect.flip);
        expect(invalid).toMatchObject({ status: 401 });

        const key = yield* nextId;
        const recorded = yield* http.deadline(receipt.obligationRef, key);
        const [recordedCase] = (yield* http.read()).items;
        assert(recordedCase !== undefined);
        const retained = recordedCase.deadlines;
        // The same request with its committed key answers the original deadline and writes nothing:
        // the authority is not asked again, and invocations, audits, events and outbox stay as they were.
        const beforeReplay = yield* native.fixture.evidence(native.coreEvidenceExecutor);
        const callsBeforeReplay = yield* Ref.get(native.deadlineAuthorityCalls);
        const replay = yield* http.deadline(receipt.obligationRef, key);
        expect(replay).toEqual(recorded);
        const afterReplay = yield* native.fixture.evidence(native.coreEvidenceExecutor);
        expect(afterReplay.invocations).toEqual(beforeReplay.invocations);
        expect(afterReplay.audits).toEqual(beforeReplay.audits);
        expect(afterReplay.events).toEqual(beforeReplay.events);
        expect(afterReplay.outbox).toEqual(beforeReplay.outbox);
        expect(yield* Ref.get(native.deadlineAuthorityCalls)).toBe(callsBeforeReplay);
        const [afterReplayCase] = (yield* http.read()).items;
        assert(afterReplayCase !== undefined);
        expect(afterReplayCase.deadlines).toEqual(retained);
        const changed = yield* http.deadline('TEST.foreign', key).pipe(Effect.flip);
        expect(changed).toMatchObject({ status: 409 });
        for (const selector of [
          { controllerRef: testController, obligationRef: 'TEST.foreign' },
          { controllerRef: 'TEST.foreign', obligationRef: receipt.obligationRef },
        ]) {
          const failure = yield* http
            .deadline(selector.obligationRef, yield* nextId, selector.controllerRef)
            .pipe(Effect.flip);
          expect(failure).toMatchObject({ status: 422 });
          const [afterForeignSelector] = (yield* http.read()).items;
          assert(afterForeignSelector !== undefined);
          expect(afterForeignSelector.deadlines).toEqual(retained);
        }
        for (const mode of [
          'wrong-case',
          'wrong-controller',
          'wrong-obligation',
          'wrong-basis',
          'wrong-time',
          'unavailable',
        ] as const) {
          yield* Ref.set(native.mode, mode);
          const failure = yield* http.deadline(receipt.obligationRef, yield* nextId).pipe(Effect.flip);
          expect(failure).toMatchObject({ status: mode === 'unavailable' ? 503 : 422 });
          const [afterAuthorityFailure] = (yield* http.read()).items;
          assert(afterAuthorityFailure !== undefined);
          expect(afterAuthorityFailure.deadlines).toEqual(retained);
        }
        yield* Ref.set(native.mode, 'valid');
        yield* http.deadline(receipt.obligationRef, yield* nextId);
        const [afterAppend] = (yield* http.read()).items;
        assert(afterAppend !== undefined);
        expect(afterAppend.deadlines).toHaveLength(2);
        // Native guard controls bypass only the handler for a failing attempt, never create success rows.
        for (const mismatch of [
          { receiptBasisRef: 'TEST.foreign' },
          { obligationRef: 'TEST.foreign' },
          { controllerRef: 'TEST.foreign' },
          { receivedAt: DateTime.formatIso(DateTime.subtract(DateTime.makeUnsafe(receipt.receivedAt), { days: 1 })) },
        ]) {
          const failure = yield* native.fixture
            .prepareOwner(
              Effect.fn('DsrExactDeadline.nativeReceiptGuard')(function* guard(transaction, scope) {
                const repository = yield* privacyOperationRepositoryForScope(transaction, scope);
                return yield* repository.recordDsrDeadline(
                  scope.tenantId,
                  native.fixture.legalEntityId,
                  yield* nextId,
                  {
                    calendar: native.policy.calendar,
                    caseRef: native.caseRef,
                    controllerRef: testController,
                    deadlineAt: DateTime.formatIso(
                      DateTime.add(DateTime.makeUnsafe(receipt.receivedAt), { months: 1 }),
                    ),
                    months: native.policy.months,
                    obligationRef: receipt.obligationRef,
                    policyRef: native.policy.policyRef,
                    policyVersion: native.policy.policyVersion,
                    receiptBasisRef: receipt.receiptBasisRef,
                    receivedAt: receipt.receivedAt,
                    version: 2,
                    ...mismatch,
                  },
                );
              }),
              'required',
            )
            .pipe(Effect.provideContext(native.context), Effect.flip);
          expect(failure).toMatchObject({ code: 'privacy_operation_conflict' });
        }
        const [afterGuardFailures] = (yield* http.read()).items;
        assert(afterGuardFailures !== undefined);
        expect(afterGuardFailures.deadlines).toHaveLength(2);
      }),
    120_000,
  );

  suite.effect('isolates a real foreign Tenant and foreign Legal Entity without leaking deadline authority facts', () =>
    Effect.gen(function* foreignScopeControls() {
      const native = yield* makeDsrNative(false, false, 1);
      assert(native.receipts[0] !== undefined);
      const foreign = yield* makeDsrNative(false, false, 1, native);
      assert(foreign.receipts[0] !== undefined);
      const http = yield* makeDsrHttp(native);
      const foreignHttp = yield* makeDsrHttp(foreign);
      yield* http.create();
      yield* foreignHttp.create();
      yield* http.deadline(native.receipts[0].obligationRef, yield* nextId);
      yield* foreignHttp.deadline(foreign.receipts[0].obligationRef, yield* nextId);
      const [nativeCase] = (yield* http.read()).items;
      assert(nativeCase !== undefined);
      const retained = nativeCase.deadlines;
      const [foreignCase] = (yield* foreignHttp.read()).items;
      assert(foreignCase !== undefined);
      const foreignRetained = foreignCase.deadlines;
      const calls = yield* Ref.get(native.deadlineAuthorityCalls);
      // This Principal has a genuine independent Tenant, LE, binding and positive native write.
      const foreignTenant = yield* http.deniedDeadline(foreign.principal, false).pipe(Effect.flip);
      expect(foreignTenant).toMatchObject({ status: 422 });
      const foreignLegalEntity = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
        ...native.principal,
        legalEntityId: foreign.fixture.legalEntityId,
      });
      const wrongLegalEntity = yield* http.deniedDeadline(foreignLegalEntity, false).pipe(Effect.flip);
      expect(wrongLegalEntity).toMatchObject({ status: 403 });
      const missingTenant = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
        ...native.principal,
        tenantId: yield* nextId,
      });
      const absentContext = yield* http.deniedDeadline(missingTenant, false).pipe(Effect.flip);
      expect(absentContext).toMatchObject({ status: 403 });
      expect(yield* Ref.get(native.deadlineAuthorityCalls)).toBe(calls);
      const [nativeAfterDenials] = (yield* http.read()).items;
      assert(nativeAfterDenials !== undefined);
      expect(nativeAfterDenials.deadlines).toEqual(retained);
      const [foreignAfterDenials] = (yield* foreignHttp.read()).items;
      assert(foreignAfterDenials !== undefined);
      expect(foreignAfterDenials.deadlines).toEqual(foreignRetained);
    }),
  );

  suite.effect(
    'uses the registered Core lifecycle Action to block inactive Privacy writes and preserve committed history',
    () =>
      Effect.gen(function* inactiveModuleControl() {
        const native = yield* makeDsrNative(false, false, 1);
        assert(native.receipts[0] !== undefined);
        const http = yield* makeDsrHttp(native);
        yield* http.create();
        yield* http.deadline(native.receipts[0].obligationRef, yield* nextId);
        const [activeCase] = (yield* http.read()).items;
        assert(activeCase !== undefined);
        const retained = activeCase.deadlines;
        const calls = yield* Ref.get(native.deadlineAuthorityCalls);
        const state = yield* native.changeModuleState('active', 'inactive');
        expect(state).toMatchObject({ newState: 'inactive', previousState: 'active' });
        const failure = yield* http.deadline(native.receipts[0].obligationRef, yield* nextId).pipe(Effect.flip);
        expect(failure).toMatchObject({ status: 403 });
        expect(yield* Ref.get(native.deadlineAuthorityCalls)).toBe(calls);
        const deniedRead = yield* http.read().pipe(Effect.flip);
        expect(deniedRead).toMatchObject({ status: 403 });
        yield* native.changeModuleState('inactive', 'active');
        const [reactivatedCase] = (yield* http.read()).items;
        assert(reactivatedCase !== undefined);
        expect(reactivatedCase.deadlines).toEqual(retained);
        yield* http.deadline(native.receipts[0].obligationRef, yield* nextId);
        const [afterSecondDeadline] = (yield* http.read()).items;
        assert(afterSecondDeadline !== undefined);
        expect(afterSecondDeadline.deadlines).toHaveLength(2);
      }),
  );

  for (const fault of ['context-transport', 'permission-transport'] as const) {
    suite.effect(`fails closed on actual ${fault} unavailability without presenting an empty workflow`, () =>
      Effect.gen(function* indeterminateReadControl() {
        const native = yield* makeDsrNative(false, false, 1);
        assert(native.receipts[0] !== undefined);
        const http = yield* makeDsrHttp(native);
        yield* http.create();
        yield* http.deadline(native.receipts[0].obligationRef, yield* nextId);
        const [beforeTransportFailure] = (yield* http.read()).items;
        assert(beforeTransportFailure !== undefined);
        const retained = beforeTransportFailure.deadlines;
        const calls = yield* Ref.get(native.deadlineAuthorityCalls);
        const failed = yield* makeDsrHttp(native, fault);
        const failure = yield* failed.read().pipe(Effect.flip);
        expect(failure).toMatchObject({ status: 503 });
        expect(yield* Ref.get(failed.readPermissionTransportCalls)).toBe(fault === 'permission-transport' ? 1 : 0);
        expect(yield* Ref.get(native.deadlineAuthorityCalls)).toBe(calls);
        const [afterTransportFailure] = (yield* http.read()).items;
        assert(afterTransportFailure !== undefined);
        expect(afterTransportFailure.deadlines).toEqual(retained);
      }),
    );
  }

  suite.effect('rejects definite executor and workflow permission denials after a truthful positive context', () =>
    Effect.gen(function* definitePermissionControls() {
      const native = yield* makeDsrNative(false, false, 1);
      assert(native.receipts[0] !== undefined);
      const http = yield* makeDsrHttp(native);
      yield* http.create();
      yield* http.deadline(native.receipts[0].obligationRef, yield* nextId);
      const [beforePermissionDenial] = (yield* http.read()).items;
      assert(beforePermissionDenial !== undefined);
      const retained = beforePermissionDenial.deadlines;
      const calls = yield* Ref.get(native.deadlineAuthorityCalls);
      // Core fixture's legalEntityOnly actor has valid Tenant/LE/module access but no manager-only executor grant.
      const executorDenied = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)(
        native.fixture.legalEntityOnly,
      );
      // v2: the one access gate decides this Action (O62); a principal without the executor
      // assignment is refused by the gate, named on the fixture's own per-request owner seam.
      native.deniedAccess.deny(executorDenied.principalId, 'privacy.core.dsr-deadline.record');
      const execution = yield* http.deniedDeadline(executorDenied, false).pipe(Effect.flip);
      expect(execution).toMatchObject({ code: 'action_permission_denied', status: 403 });
      yield* native.changeReadPermission('revoke');
      const readDenial = yield* http.read().pipe(Effect.flip);
      yield* native.changeReadPermission('grant');
      expect(readDenial).toMatchObject({ status: 403 });
      expect(yield* Ref.get(native.deadlineAuthorityCalls)).toBe(calls);
      const [afterPermissionDenial] = (yield* http.read()).items;
      assert(afterPermissionDenial !== undefined);
      expect(afterPermissionDenial.deadlines).toEqual(retained);
    }),
  );
});
