import { createRequire } from 'node:module';

import {
  PrincipalIdSchema,
  TenantIdSchema,
  ProviderSubjectIdSchema,
} from '@app/core-runtime/auth/external-identity-contracts';
import {
  ActionRuntime,
  ActiveApplicationCompositionSnapshotSchema,
  bindSelfApiKeyAction,
  parseDatabaseConnectionPair,
  validateActiveApplicationCompositionSnapshot,
} from '@app/core-runtime';
import type { TrustedPrincipalContext } from '@app/core-runtime';
import {
  GatewayContextRequestSchema,
  GatewayContextResponseSchema,
  GatewayAuthenticationRequiredProblemSchema,
  GatewayAudienceInvalidProblemSchema,
  GatewayReloadRequiredProblemSchema,
  GatewayForbiddenProblemSchema,
  GatewayRateLimitedProblemSchema,
  GatewayUnavailableProblemSchema,
  GatewayInternalProblemSchema,
  GatewayRefusalReasonSchema,
} from '@app/shared-contracts';
import { NodeHttpServer, NodeSocketServer } from '@effect/platform-node';
import {
  Context,
  Config,
  Clock,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Predicate,
  Path,
  Queue,
  Deferred,
  Redacted,
  Ref,
  Schema,
  Semaphore,
  Stream,
} from 'effect';
import { SecureRandom } from 'effect/crypto';
import { ChildProcess } from 'effect/process';
import { Socket } from 'effect/socket';
import { HttpServer, HttpServerResponse } from 'effect/http';
import { exportJWK, generateKeyPair } from 'jose';

import { readCompiledNodeShellIdentity } from '../../../../scripts/ontos-shell-runtime-contract.ts';
import { OwnedAuthRuntimeContract, OwnedAuthRuntimeContractLive } from '../support/api-key-gateway-auth-runtime.ts';
import type { ShellNativeOwnedDatabase } from '../support/api-key-gateway-auth-runtime.ts';
import { allocateLoopbackPort, startCompiledSymmyShell } from '../support/server-owner-relay-native-fixture.ts';
import type { ExternalIdentityProviderConfigurationSchema } from '../../api/auth/external-identity-provider.ts';
import { GatewayIssuerError } from '../../api/auth/gateway-issuer.ts';
import { GatewayIssuer } from '../../api/auth/gateway-issuer-service.ts';
import type { GatewayIssuerService } from '../../api/auth/gateway-issuer-service.ts';
import { SessionCheckSchema } from '../../api/auth/gateway-delegation-errors.ts';
import { ShellGatewayReleaseDiagnosticSchema } from '../../api/auth/gateway-release-diagnostic.ts';
import {
  ChangeSystemWorkloadEnrollmentPayloadSchema,
  SwitchLegalEntityPayloadSchema,
  SystemWorkloadEnrollmentResponseSchema,
} from '../../shared/browser-api.ts';
import { resolveOwnerReleaseIdentity } from '../../../../scripts/ci/kept-unit-identity.mts';
import { SymmyRegionsProjectionConfigurationSchema } from '../../api/symmy/regions-projection.ts';

export class ApiKeyGatewayNativeFixtureError extends Schema.TaggedError<ApiKeyGatewayNativeFixtureError>()(
  'ApiKeyGatewayNativeFixtureError',
  { cause: Schema.optionalKey(Schema.Redacted(Schema.Defect())), reason: Schema.String },
) {}
const unavailable = (cause?: unknown) =>
  new ApiKeyGatewayNativeFixtureError({
    cause: Redacted.make(cause),
    reason: 'The scoped Shell gateway test fixture is unavailable',
  });
const appRoot = new URL('../../../../', import.meta.url).pathname;
const sessionGatewayTag = 'session-gateway';
const humanSessionTag = 'human-session';
const gatewayDiagnosticsTag = 'gateway-diagnostics';
const issuerDiagnosticsTag = 'issuer-diagnostics';
const requestDiagnosticsTag = 'request-diagnostics';
const releaseDiagnosticsTag = 'release-diagnostics';
const systemWorkloadEnrollmentTag = 'system-workload-enrollment';
const searchAppId = 'commerce-search';
const marketAppId = 'commerce-market-catalog';
const customerContextAppId = 'commerce-customer-context';
export interface ApiKeyGatewayNativeFixtureOptions {
  readonly additionalRelaySources?: readonly Pick<typeof ShellNativeAdditionalRelaySourceSchema.Type, 'sourceAppId'>[];
  /**
   * The external identity provider deployment the production Shell decodes (`ONTOS_COMMERCE_EXTERNAL_IDENTITY_DEPLOYMENT`);
   * the module that declares its namespace in the fixture composition supplies the provider. Never an identity override.
   */
  readonly commerceExternalIdentityDeployment?: typeof ExternalIdentityProviderConfigurationSchema.Encoded;
  readonly ownedDatabase: ShellNativeOwnedDatabase;
  /** Exercise the actual Core/SpiceDB gate and both production Shell prefixes. */
  readonly productionGate?: true;
  readonly regionsProjectionJson?: string;
  readonly relaySource?: Pick<typeof ShellNativeRelaySourceSchema.Type, 'sourceAppId'>;
  /** Seconds one dispatched request may take under the production gate; 20 by default, 60 at most. */
  readonly requestDeadlineSeconds?: number;
  readonly snapshotJson: string;
}
export const ShellNativeRelaySourceSchema = Schema.Struct({
  compositionRevision: Schema.String.check(Schema.isPattern(/^[\da-f]{64}$/u)),
  sourceAppId: Schema.Literals([customerContextAppId, marketAppId, 'symmy-integration']),
  sourceBuildMarker: Schema.String.check(Schema.isMinLength(1)),
});
export const ShellNativeModuleAppIdSchema = Schema.Literals([
  'availability',
  'assortment',
  searchAppId,
  'party-registry',
  customerContextAppId,
  'privacy',
  'symmy-integration',
  'pricing',
  'price-group-catalog',
  'catalog',
  'commerce-storefront-api',
  'content',
  marketAppId,
]);
export const ShellNativeAdditionalRelaySourceSchema = Schema.Struct({
  ...ShellNativeRelaySourceSchema.fields,
  sourceAppId: ShellNativeModuleAppIdSchema,
});
export const ShellNativeChildReadySchema = Schema.Struct({
  baseUrl: Schema.String,
  providerUserId: ProviderSubjectIdSchema,
  /** A second fixture person, the reader of relay scenarios; it holds no credential of the relay source. */
  readerProviderUserId: Schema.optionalKey(ProviderSubjectIdSchema),
});
export const ShellNativeStartupStageSchema = Schema.Literals([
  'entry',
  'connecting_private_channel',
  'loading_database',
  'creating_authentication',
  'creating_provider_users',
  'composing_runtime',
  'binding_server',
  'publishing_readiness',
  'ready',
  'awaiting_module_bindings',
  'typed_failure',
  'defect',
]);
export const ShellNativeStartupEventSchema = Schema.Struct({ stage: ShellNativeStartupStageSchema });
const ShellNativeIssuerMethodSchema = Schema.Literals(['issue', 'issueDocument', 'issueSymmy']);
const ShellNativeIssuerAssemblyPhaseSchema = Schema.Literals(['production', 'observed']);
export const ShellNativeIssuerContractFailureSchema = Schema.TaggedStruct('issuer-contract-failure', {
  method: ShellNativeIssuerMethodSchema,
  phase: ShellNativeIssuerAssemblyPhaseSchema,
});
const ShellNativeChildDiagnosticSchema = Schema.Union([
  ShellNativeStartupEventSchema,
  ShellNativeIssuerContractFailureSchema,
]);
/** Decode only closed, bounded fixture events; arbitrary stderr is never diagnostic data. */
export const decodeShellNativeChildDiagnostic = (line: string) =>
  Schema.decodeUnknownEffect(Schema.String.check(Schema.isMaxLength(2048)))(line).pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(Schema.fromJsonString(ShellNativeChildDiagnosticSchema), {
        onExcessProperty: 'error',
      }),
    ),
  );
/** Inspect only required method capabilities, never issuer inputs, credentials or failure causes. */
export const inspectShellNativeIssuerContract = (
  issuer: Partial<GatewayIssuerService>,
  phase: typeof ShellNativeIssuerAssemblyPhaseSchema.Type,
) =>
  Option.fromUndefinedOr(
    ShellNativeIssuerMethodSchema.literals.find((method) => !Predicate.isFunction(issuer[method])),
  ).pipe(
    Option.map((method): typeof ShellNativeIssuerContractFailureSchema.Type => ({
      _tag: 'issuer-contract-failure',
      method,
      phase,
    })),
  );
const requireShellNativeIssuerContract = (
  issuer: Partial<GatewayIssuerService>,
  phase: typeof ShellNativeIssuerAssemblyPhaseSchema.Type,
) =>
  Effect.gen(function* requireIssuerContract() {
    const failure = inspectShellNativeIssuerContract(issuer, phase);
    if (Option.isSome(failure)) {
      const line = yield* Schema.encodeEffect(Schema.fromJsonString(ShellNativeIssuerContractFailureSchema))(
        failure.value,
      );
      yield* Effect.sync(() => process.stderr.write(`${line}\n`));
      return yield* Effect.die(new ApiKeyGatewayNativeFixtureError({ reason: 'Shell native issuer contract failure' }));
    }
    return yield* Effect.void;
  }).pipe(Effect.orDie);
export const ShellNativeIssueCommandSchema = Schema.TaggedStruct('issue', {
  issuerPrincipalId: Schema.optionalKey(PrincipalIdSchema),
  principalId: PrincipalIdSchema,
  tenantId: TenantIdSchema,
});
export const ShellNativeSessionGatewayCommandSchema = Schema.TaggedStruct(sessionGatewayTag, {
  request: GatewayContextRequestSchema,
});
export const ShellNativeSessionGatewayResponseSchema = Schema.TaggedStruct(sessionGatewayTag, {
  gateway: GatewayContextResponseSchema,
});
export const ShellNativeTenantSetupGatewayRequestSchema = Schema.Struct({
  audience: Schema.Literals(['assortment', 'catalog', searchAppId, 'inventory', 'pricing']),
  legalEntityId: Schema.optionalKey(Schema.Never),
});
export const ShellNativeSetupGatewayRequestSchema = Schema.Union([
  ShellNativeTenantSetupGatewayRequestSchema,
  Schema.Struct({
    audience: Schema.Literals([
      marketAppId,
      'assortment',
      'catalog',
      searchAppId,
      'pricing',
      'privacy',
      'party-registry',
      customerContextAppId,
      'commerce-order',
    ]),
    legalEntityId: SwitchLegalEntityPayloadSchema.fields.legalEntityId,
  }),
]);
export const ShellNativeSetupKeyIssueCommandSchema = Schema.TaggedStruct('setup-key-issue', {});
export const ShellNativeSetupKeyBoundCommandSchema = Schema.TaggedStruct('setup-key-bound', {});
export const ShellNativeSetupKeyIssuedResponseSchema = Schema.TaggedStruct('setup-key-issued', {
  providerKeyId: ProviderSubjectIdSchema,
});
export const ShellNativeTenantSetupGatewayCommandSchema = Schema.TaggedStruct('tenant-setup-gateway', {
  request: Schema.Struct({
    ...ShellNativeTenantSetupGatewayRequestSchema.fields,
    compositionRevision: GatewayContextRequestSchema.fields.compositionRevision,
  }),
});
export const ShellNativeSetupGatewayResponseSchema = Schema.TaggedStruct('setup-gateway', {
  gateway: GatewayContextResponseSchema,
});
export const ShellNativeBoundCommandSchema = Schema.TaggedStruct('bound', {});
/**
 * The signed-in Tenant administrator changes a system workload enrollment through the Shell's own HTTP endpoint of
 * `core.identity.change-system-workload-enrollment`, in the session the child holds for that human.
 */
export const ShellNativeSystemWorkloadEnrollmentCommandSchema = Schema.TaggedStruct(systemWorkloadEnrollmentTag, {
  idempotencyKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)).pipe(
    Schema.brand('IdempotencyKey'),
  ),
  payload: ChangeSystemWorkloadEnrollmentPayloadSchema,
});
export const ShellNativeSystemWorkloadEnrollmentResponseSchema = Schema.TaggedStruct(systemWorkloadEnrollmentTag, {
  enrollment: SystemWorkloadEnrollmentResponseSchema,
});
/** The signed-in fixture human's own session, for the Shell routes that accept only a browser session. */
export const ShellNativeHumanSessionCommandSchema = Schema.TaggedStruct(humanSessionTag, {});
/** A second fixture person, signed up in a Tenant of its own; the parent seeds its Principal and grants. */
export const ShellNativeCreateSecondOperatorCommandSchema = Schema.TaggedStruct('create-second-operator', {});
export const ShellNativeSecondOperatorResponseSchema = Schema.TaggedStruct('second-operator', {
  providerUserId: ProviderSubjectIdSchema,
});
/** The second person's own browser session, once it resolves to exactly the Principal the parent seeded for it. */
export const ShellNativeSecondHumanSessionCommandSchema = Schema.TaggedStruct('second-human-session', {
  principalId: PrincipalIdSchema,
  tenantId: TenantIdSchema,
});
export const ShellNativeHumanSessionResponseSchema = Schema.TaggedStruct(humanSessionTag, {
  cookie: Schema.String,
  origin: Schema.String,
});
/** The relay source module's credential, provisioned by the platform exactly as every environment provisions it. */
export const ShellNativeRelaySourceProvisionCommandSchema = Schema.TaggedStruct('relay-source-provision', {});
/** An additional source module's credential, provisioned the same way; the parent names only the configured module. */
export const ShellNativeModuleSourceProvisionCommandSchema = Schema.TaggedStruct('module-source-provision', {
  sourceAppId: ShellNativeModuleAppIdSchema,
});
export const ShellNativeGatewayProblemSchema = Schema.Union([
  GatewayAuthenticationRequiredProblemSchema,
  GatewayAudienceInvalidProblemSchema,
  GatewayReloadRequiredProblemSchema,
  GatewayForbiddenProblemSchema,
  GatewayRateLimitedProblemSchema,
  GatewayUnavailableProblemSchema,
  GatewayInternalProblemSchema,
]);
export const ShellNativeGatewayDiagnosticSchema = Schema.Struct({
  problem: Schema.Union([
    Schema.Literal('success'),
    Schema.Literal('unclassified'),
    ...ShellNativeGatewayProblemSchema.members.map((problem) => problem.fields._tag),
  ]),
  /** The Shell's stated refusal reason: a closed set of codes, never a credential. */
  reason: Schema.optionalKey(GatewayRefusalReasonSchema),
  status: Schema.Int.check(Schema.isGreaterThanOrEqualTo(100), Schema.isLessThanOrEqualTo(599)),
});
export const ShellNativeGatewayDiagnosticsCommandSchema = Schema.TaggedStruct(gatewayDiagnosticsTag, {});
export const ShellNativeGatewayDiagnosticsResponseSchema = Schema.TaggedStruct(gatewayDiagnosticsTag, {
  outcomes: Schema.Array(ShellNativeGatewayDiagnosticSchema).check(Schema.isMaxLength(32)),
  /** Every delegation outcome since the Shell started; the window above keeps only the last 32. */
  total: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});
export const ShellNativeIssuerCauseTagSchema = Schema.Literals([
  'InstalledModuleCatalogUnavailableError',
  'ActiveApplicationCompositionUnavailableError',
  'ActiveApplicationCompositionSourceReadError',
  'ApplicationCompositionValidationError',
  'GatewayIssuerConfigError',
  'GatewayScopeGrantUnavailableError',
  'SchemaError',
  'SqlError',
  'SqlTransactionError',
  'UnknownException',
  'HttpClientError',
  'RequestError',
  'ResponseError',
  'ConfigError',
  'other',
]);
export const ShellNativeIssuerDiagnosticSchema = Schema.Struct({
  audience: Schema.Union([ShellNativeModuleAppIdSchema, Schema.Literal('other')]),
  code: Schema.optionalKey(GatewayIssuerError.fields.code),
  failureCauseTag: Schema.optionalKey(ShellNativeIssuerCauseTagSchema),
  nestedCauseTag: Schema.optionalKey(ShellNativeIssuerCauseTagSchema),
  outcome: Schema.Literals([
    'success',
    'audience',
    'clock',
    'configuration',
    'principal',
    'scope_grant',
    'signing',
    'session_unavailable',
  ]),
  sessionCheck: Schema.optionalKey(SessionCheckSchema),
});
const issuerCauseTag = (cause: unknown) => {
  if (cause === undefined) {
    return null;
  }
  return Predicate.hasProperty(cause, '_tag') && Schema.is(ShellNativeIssuerCauseTagSchema)(cause._tag)
    ? cause._tag
    : 'other';
};
interface ShellNativeIssuerCauseTags {
  failureCauseTag?: typeof ShellNativeIssuerCauseTagSchema.Type;
  nestedCauseTag?: typeof ShellNativeIssuerCauseTagSchema.Type;
}
export const describeShellNativeIssuerFailure = (failure: GatewayIssuerError) => {
  const failureCauseTag = issuerCauseTag(failure.failureCause);
  const nestedCauseTag = Predicate.hasProperty(failure.failureCause, 'cause')
    ? issuerCauseTag(failure.failureCause.cause)
    : null;
  const tags: ShellNativeIssuerCauseTags = {};
  if (failureCauseTag !== null) {
    tags.failureCauseTag = failureCauseTag;
  }
  if (nestedCauseTag !== null) {
    tags.nestedCauseTag = nestedCauseTag;
  }
  return {
    code: failure.code,
    ...tags,
    outcome: failure.stage,
  };
};
const appendIssuerOutcome = (
  outcomes: Ref.Ref<readonly (typeof ShellNativeIssuerDiagnosticSchema.Type)[]>,
  outcome: typeof ShellNativeIssuerDiagnosticSchema.Type,
) => Ref.update(outcomes, (previous) => [...previous, outcome].slice(-32));
/** The fixture owns the observation Layer; all production issuer methods remain available. */
export const observeProductionIssuer = (
  outcomes: Ref.Ref<readonly (typeof ShellNativeIssuerDiagnosticSchema.Type)[]>,
) =>
  Layer.effect(
    GatewayIssuer,
    Effect.gen(function* observeActualProductionIssuer() {
      const actual = yield* GatewayIssuer;
      yield* requireShellNativeIssuerContract(actual, 'production');
      const observed = GatewayIssuer.of({
        issue: (input) => {
          const audience = Schema.is(ShellNativeModuleAppIdSchema)(input.audience) ? input.audience : 'other';
          return actual.issue(input).pipe(
            Effect.tap(() => appendIssuerOutcome(outcomes, { audience, outcome: 'success' })),
            Effect.tapError((failure) =>
              appendIssuerOutcome(outcomes, { audience, ...describeShellNativeIssuerFailure(failure) }),
            ),
          );
        },
        issueDocument: actual.issueDocument,
        issueSymmy: actual.issueSymmy,
      });
      yield* requireShellNativeIssuerContract(observed, 'observed');
      return observed;
    }),
  );
export const ShellNativeIssuerDiagnosticsCommandSchema = Schema.TaggedStruct(issuerDiagnosticsTag, {});
export const ShellNativeIssuerDiagnosticsResponseSchema = Schema.TaggedStruct(issuerDiagnosticsTag, {
  outcomes: Schema.Array(ShellNativeIssuerDiagnosticSchema).check(Schema.isMaxLength(32)),
});
export const ShellNativeRequestDiagnosticSchema = Schema.Struct({
  elapsedMillis: Schema.Int.check(Schema.isBetween({ maximum: 60_000, minimum: 0 })),
  phase: Schema.Literals(['dispatch_started', 'dispatch_completed', 'dispatch_failed', 'dispatch_timeout']),
  status: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ maximum: 599, minimum: 100 }))),
  surface: Schema.Literals(['symmy', 'gateway', 'other']),
});
export const ShellNativeRequestDiagnosticsCommandSchema = Schema.TaggedStruct(requestDiagnosticsTag, {});
export const ShellNativeRequestDiagnosticsResponseSchema = Schema.TaggedStruct(requestDiagnosticsTag, {
  outcomes: Schema.Array(ShellNativeRequestDiagnosticSchema).check(Schema.isMaxLength(32)),
});
export const ShellNativeReleaseDiagnosticSchema = Schema.Struct({
  reason: ShellGatewayReleaseDiagnosticSchema,
  stage: Schema.Literal('release'),
});
export const ShellNativeReleaseDiagnosticsCommandSchema = Schema.TaggedStruct(releaseDiagnosticsTag, {});
export const ShellNativeReleaseDiagnosticsResponseSchema = Schema.TaggedStruct(releaseDiagnosticsTag, {
  outcomes: Schema.Array(ShellNativeReleaseDiagnosticSchema).check(Schema.isMaxLength(32)),
});
const appendRequestOutcome = Effect.fn('ShellNativeFixture.recordRequestPhase')(function* recordRequestPhase(
  outcomes: Ref.Ref<readonly (typeof ShellNativeRequestDiagnosticSchema.Type)[]>,
  surface: typeof ShellNativeRequestDiagnosticSchema.Type.surface,
  started: number,
  phase: typeof ShellNativeRequestDiagnosticSchema.Type.phase,
  status?: number,
) {
  const elapsedMillis = Math.min(60_000, Math.max(0, Math.round((yield* Clock.currentTimeMillis) - started)));
  const outcome = status === undefined ? { elapsedMillis, phase, surface } : { elapsedMillis, phase, status, surface };
  yield* Ref.update(outcomes, (previous) => [...previous, outcome].slice(-32));
});

/** The default hang guard of one dispatched request; a suite that composes more owner reads may ask for longer. */
const DEFAULT_DISPATCH_DEADLINE = Duration.seconds(20);
/** The most a suite may ask for: the request diagnostics record at most this many milliseconds. */
const MAX_DISPATCH_DEADLINE_SECONDS = 60;

export const observeShellNativeRequestDispatch = Effect.fn('ShellNativeFixture.observeRequestDispatch')(
  function* observeRequestDispatch<DispatchFailure, TimeoutFailure>(
    dispatch: Effect.Effect<Response, DispatchFailure>,
    onTimeout: Effect.Effect<never, TimeoutFailure>,
    outcomes: Ref.Ref<readonly (typeof ShellNativeRequestDiagnosticSchema.Type)[]>,
    surface: typeof ShellNativeRequestDiagnosticSchema.Type.surface,
    deadline: Duration.Duration = DEFAULT_DISPATCH_DEADLINE,
  ) {
    const started = yield* Clock.currentTimeMillis;
    yield* appendRequestOutcome(outcomes, surface, started, 'dispatch_started');
    return yield* dispatch.pipe(
      Effect.tapError(() => appendRequestOutcome(outcomes, surface, started, 'dispatch_failed')),
      Effect.timeoutOrElse({
        duration: deadline,
        orElse: () =>
          appendRequestOutcome(outcomes, surface, started, 'dispatch_timeout').pipe(Effect.andThen(onTimeout)),
      }),
      Effect.tap((response) => appendRequestOutcome(outcomes, surface, started, 'dispatch_completed', response.status)),
    );
  },
);

export const ShellNativeChildCommandSchema = Schema.Union([
  ShellNativeIssueCommandSchema,
  ShellNativeSessionGatewayCommandSchema,
  ShellNativeBoundCommandSchema,
  ShellNativeRelaySourceProvisionCommandSchema,
  ShellNativeModuleSourceProvisionCommandSchema,
  ShellNativeGatewayDiagnosticsCommandSchema,
  ShellNativeIssuerDiagnosticsCommandSchema,
  ShellNativeRequestDiagnosticsCommandSchema,
  ShellNativeReleaseDiagnosticsCommandSchema,
  ShellNativeSetupKeyIssueCommandSchema,
  ShellNativeSetupKeyBoundCommandSchema,
  ShellNativeTenantSetupGatewayCommandSchema,
  ShellNativeSystemWorkloadEnrollmentCommandSchema,
  ShellNativeHumanSessionCommandSchema,
  ShellNativeCreateSecondOperatorCommandSchema,
  ShellNativeSecondHumanSessionCommandSchema,
  Schema.TaggedStruct('enabled', { enabled: Schema.Boolean }),
]);
export const ShellNativeIssuedResponseSchema = Schema.TaggedStruct('issued', {
  providerKeyId: ProviderSubjectIdSchema,
  secret: Schema.String,
});
export const ShellNativeProvisionedResponseSchema = Schema.TaggedStruct('provisioned', {
  principalId: PrincipalIdSchema,
  providerKeyId: ProviderSubjectIdSchema,
  secret: Schema.String,
});
export const ShellNativeSafeFailureSchema = Schema.Union([
  Schema.Literals([
    'ShellNativeChildUnavailable',
    'InvalidCredentialsError',
    'AuthenticationUnavailableError',
    'PrincipalBindingMissingError',
    'PrincipalBindingAmbiguousError',
    'PrincipalInactiveError',
    'TenantInactiveError',
    'PrincipalResolutionUnavailableError',
    'SqlError',
    'SchemaError',
    'ApiKeyCredentialInvalidError',
    'ApiKeyProviderUnavailableError',
    'ApiKeyRateLimitedError',
    'ApiKeyStateInconsistentError',
    'unclassified',
  ]),
  ...ShellNativeGatewayProblemSchema.members.map((problem) => problem.fields._tag),
]);
const shellNativeRefusalText = Schema.String.check(Schema.isMaxLength(500));
/** The public Problem Details fields of a Shell refusal; a problem body holds no credential. */
export const ShellNativeRefusalProblemSchema = Schema.Struct({
  _tag: Schema.optionalKey(shellNativeRefusalText),
  code: Schema.optionalKey(shellNativeRefusalText),
  detail: Schema.optionalKey(shellNativeRefusalText),
});
/** How the Shell refused one request the child made: its HTTP status and its public problem. */
export const ShellNativeRefusalSchema = Schema.Struct({
  problem: ShellNativeRefusalProblemSchema,
  status: Schema.Int.check(Schema.isGreaterThanOrEqualTo(100), Schema.isLessThanOrEqualTo(599)),
});
export const ShellNativeUnavailableResponseSchema = Schema.TaggedStruct('unavailable', {
  failure: Schema.optionalKey(ShellNativeSafeFailureSchema),
  refusal: Schema.optionalKey(ShellNativeRefusalSchema),
});
/** The Shell's refusal, named in the test failure: one CI run then says which answer it was. */
const refused = (command: string, refusal: typeof ShellNativeRefusalSchema.Type) =>
  new ApiKeyGatewayNativeFixtureError({
    reason: `The Shell refused the ${command} command with ${String(refusal.status)} ${JSON.stringify(refusal.problem)}`,
  });
export const ShellNativeChildResponseSchema = Schema.Union([
  ShellNativeIssuedResponseSchema,
  ShellNativeProvisionedResponseSchema,
  ShellNativeSessionGatewayResponseSchema,
  ShellNativeGatewayDiagnosticsResponseSchema,
  ShellNativeIssuerDiagnosticsResponseSchema,
  ShellNativeRequestDiagnosticsResponseSchema,
  ShellNativeReleaseDiagnosticsResponseSchema,
  ShellNativeSetupKeyIssuedResponseSchema,
  ShellNativeSetupGatewayResponseSchema,
  ShellNativeSystemWorkloadEnrollmentResponseSchema,
  ShellNativeHumanSessionResponseSchema,
  ShellNativeSecondOperatorResponseSchema,
  Schema.TaggedStruct('ack', {}),
  ShellNativeUnavailableResponseSchema,
]);
const publicJwkSchema = Schema.Struct({
  alg: Schema.Literal('EdDSA'),
  crv: Schema.Literal('Ed25519'),
  kid: Schema.String,
  kty: Schema.Literal('OKP'),
  use: Schema.Literal('sig'),
  x: Schema.String,
});
const privateJwkSchema = Schema.Struct({ ...publicJwkSchema.fields, d: Schema.String });
const requestTimeout = Effect.timeoutOrElse({
  duration: Duration.seconds(20),
  orElse: () => Effect.fail(unavailable()),
});
interface FixtureProviderKeyTarget extends Pick<TrustedPrincipalContext, 'principalId' | 'tenantId'> {
  readonly issuerPrincipalId?: TrustedPrincipalContext['principalId'];
}

/** The production Shell decodes this deployment itself; only a production-gate child may carry one. */
const commerceIdentityEnvironment = Effect.fn('ShellNativeFixture.commerceIdentityEnvironment')(
  function* commerceIdentityEnvironment({
    commerceExternalIdentityDeployment,
    productionGate,
  }: ApiKeyGatewayNativeFixtureOptions) {
    if (commerceExternalIdentityDeployment === undefined) {
      return {};
    }
    if (productionGate !== true) {
      return yield* unavailable();
    }
    return { ONTOS_COMMERCE_EXTERNAL_IDENTITY_DEPLOYMENT: JSON.stringify(commerceExternalIdentityDeployment) };
  },
);

/** Only the child receives this schema-checked owner configuration. */
export const decodeShellNativeRegionsEnvironment = Effect.fn('ShellNativeFixture.regionsEnvironment')(
  function* decodeShellNativeRegionsEnvironment(regionsProjectionJson?: string) {
    if (regionsProjectionJson === undefined) {
      return {};
    }
    const configuration = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(SymmyRegionsProjectionConfigurationSchema),
      { onExcessProperty: 'error' },
    )(regionsProjectionJson).pipe(Effect.mapError(unavailable));
    return {
      ONTOS_SYMMY_REGIONS_PROJECTION: yield* Schema.encodeEffect(
        Schema.fromJsonString(SymmyRegionsProjectionConfigurationSchema),
      )(configuration).pipe(Effect.mapError(unavailable)),
    };
  },
);
export { makeCompositionSnapshot as makeApiKeyGatewayNativeComposition } from './application-composition.ts';

/**
 * The Shell release this fixture's gateway process runs as: the identity of the built Shell whose runtime contract
 * the composition names (a kept build keeps its own), or the checkout's when nothing was built.
 */
export const resolveShellFixtureRelease = Effect.fn('ApiKeyGatewayNativeFixture.resolveRelease')(
  function* resolveShellFixtureRelease() {
    const filesystem = yield* FileSystem.FileSystem;
    const generated = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(
        Schema.Struct({
          deliveryUnit: Schema.Struct({
            buildMarker: Schema.String,
            unitId: Schema.String.pipe(Schema.brand('UltramodernDeliveryUnitId')),
          }),
        }),
      ),
    )(yield* filesystem.readFileString(new URL('../../shared/ultramodern-build.json', import.meta.url).pathname));
    return yield* resolveOwnerReleaseIdentity({
      generationBuildMarker: generated.deliveryUnit.buildMarker,
      unitDirectory: 'apps/shell-super-app',
      unitId: generated.deliveryUnit.unitId,
      workspaceRoot: appRoot,
    }).pipe(Effect.mapError(unavailable));
  },
);

const bundleChild = Effect.fn('ApiKeyGatewayNativeFixture.bundle')(function* bundleChild(expectedBuildMarker: string) {
  const filesystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const release = yield* resolveShellFixtureRelease();
  const compiled =
    release.sourceRevision === 'workspace' && release.buildMarker !== expectedBuildMarker
      ? yield* readCompiledNodeShellIdentity(`${appRoot}apps/shell-super-app`).pipe(Effect.mapError(unavailable))
      : Option.none();
  const identity = Option.match(compiled, {
    onNone: () => release,
    onSome: (candidate) =>
      candidate.sourceRevision === release.sourceRevision && candidate.buildMarker === expectedBuildMarker
        ? candidate
        : release,
  });
  const cache = new URL('../../node_modules/.cache/ontos-1250/', import.meta.url).pathname;
  yield* filesystem.makeDirectory(cache, { recursive: true });
  const temporary = yield* filesystem.makeTempDirectoryScoped({ directory: cache, prefix: 'shell-' });
  const artifact = path.join(temporary, 'gateway.mjs');
  const bundle = yield* ChildProcess.make(
    createRequire(`${appRoot}package.json`).resolve('esbuild/bin/esbuild'),
    [
      new URL('../support/api-key-gateway-native-child.ts', import.meta.url).pathname,
      '--bundle',
      '--platform=node',
      '--format=esm',
      '--packages=external',
      `--define:ULTRAMODERN_BUILD_MARKER=${yield* Schema.encodeEffect(Schema.fromJsonString(Schema.String))(identity.buildMarker)}`,
      `--define:ULTRAMODERN_SOURCE_REVISION=${yield* Schema.encodeEffect(Schema.fromJsonString(Schema.String))(identity.sourceRevision)}`,
      '--splitting',
      '--entry-names=gateway',
      '--out-extension:.js=.mjs',
      `--outdir=${temporary}`,
    ],
    { cwd: appRoot, forceKillAfter: Duration.seconds(3), stderr: 'pipe', stdout: 'pipe' },
  );
  const [exit] = yield* Effect.all([bundle.exitCode, Stream.runDrain(bundle.stdout), Stream.runDrain(bundle.stderr)], {
    concurrency: 3,
  });
  if (Number(exit) !== 0) {
    return yield* unavailable();
  }
  const description = yield* ChildProcess.make(process.execPath, [artifact, '--describe'], {
    cwd: appRoot,
    extendEnv: true,
    forceKillAfter: Duration.seconds(3),
    stderr: 'pipe',
    stdin: 'ignore',
    stdout: 'pipe',
  });
  const [descriptionExit, descriptionLines] = yield* Effect.all(
    [
      description.exitCode,
      description.stdout.pipe(Stream.decodeText(), Stream.runCollect),
      Stream.runDrain(description.stderr),
    ],
    { concurrency: 3 },
  ).pipe(requestTimeout);
  if (Number(descriptionExit) !== 0) {
    return yield* unavailable();
  }
  const receiverDeployment = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(Schema.Struct({ appId: Schema.Literal('shell-super-app'), buildMarker: Schema.String })),
    { onExcessProperty: 'error' },
  )(descriptionLines.join('').trim()).pipe(Effect.mapError(unavailable));
  if (receiverDeployment.buildMarker !== identity.buildMarker) {
    return yield* unavailable();
  }
  return { artifact, receiverDeployment };
});

const migrateAuth = Effect.fn('ApiKeyGatewayNativeFixture.migrateAuth')(function* migrateAuth(adminUrl: string) {
  const filesystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const temporary = yield* filesystem.makeTempDirectoryScoped({ prefix: 'ontos-1250-auth-' });
  const configuration = path.join(temporary, 'drizzle.config.mjs');
  yield* filesystem.writeFileString(
    configuration,
    `export default { dialect: 'postgresql', out: process.env.ONTOS_1250_AUTH_MIGRATIONS, schema: process.env.ONTOS_1250_AUTH_SCHEMA, dbCredentials: { url: process.env.DATABASE_ADMIN_URL }, migrations: { schema: 'drizzle', table: '__drizzle_migrations_auth' } };`,
  );
  const child = yield* ChildProcess.make(
    'mise',
    [
      'exec',
      '--',
      'pnpm',
      '--filter',
      '@app/shell-super-app',
      'exec',
      'drizzle-kit',
      'migrate',
      '--config',
      configuration,
    ],
    {
      cwd: appRoot,
      env: {
        DATABASE_ADMIN_URL: adminUrl,
        ONTOS_1250_AUTH_MIGRATIONS: new URL('../../drizzle-auth/', import.meta.url).pathname,
        ONTOS_1250_AUTH_SCHEMA: new URL('../../api/auth/db/schema.ts', import.meta.url).pathname,
      },
      extendEnv: true,
      forceKillAfter: Duration.seconds(3),
      stderr: 'pipe',
      stdout: 'pipe',
    },
  );
  const [exit] = yield* Effect.all([child.exitCode, Stream.runDrain(child.stdout), Stream.runDrain(child.stderr)], {
    concurrency: 3,
  });
  if (Number(exit) !== 0) {
    return yield* unavailable();
  }
  return yield* Effect.void;
});

/** Closed TEST protocol only: the parent owns this listener before starting its Shell child. */
export const openShellNativePrivateChannel = Effect.fn('ShellNativePrivateChannel.open')(
  function* openShellNativePrivateChannel() {
    const fs = yield* FileSystem.FileSystem;
    const temporary = yield* fs.makeTempDirectoryScoped({ directory: '/tmp', prefix: 's1250-' });
    yield* fs.chmod(temporary, 0o700);
    const directory = yield* fs.realPath(temporary);
    const socketPath = `${directory}/native.sock`;
    if (new TextEncoder().encode(socketPath).length > 96) {
      return yield* unavailable();
    }
    const server = yield* NodeSocketServer.make({ path: socketPath }).pipe(Effect.mapError(unavailable));
    const writer = yield* Deferred.make<Socket.Writer>();
    const responses = yield* Queue.unbounded<typeof ShellNativeChildResponseSchema.Type>();
    const failure = yield* Deferred.make<never, ApiKeyGatewayNativeFixtureError>();
    const connected = yield* Ref.make(false);
    const closing = yield* Ref.make(false);
    const exchangeGate = yield* Semaphore.make(1);
    const close = Ref.set(closing, true).pipe(Effect.andThen(Deferred.fail(failure, unavailable())), Effect.asVoid);
    yield* Effect.forkScoped(
      server
        .run((socket) =>
          Effect.scoped(
            Effect.gen(function* readPrivateResponses() {
              if (yield* Ref.getAndSet(connected, true)) {
                return yield* unavailable();
              }
              yield* Deferred.succeed(writer, yield* socket.writer);
              yield* Socket.toStream(socket).pipe(
                Stream.decodeText(),
                Stream.splitLines,
                Stream.mapEffect((line) =>
                  new TextEncoder().encode(line).length > 65_536
                    ? Effect.fail(unavailable())
                    : Schema.decodeUnknownEffect(Schema.fromJsonString(ShellNativeChildResponseSchema))(line).pipe(
                        Effect.mapError(unavailable),
                      ),
                ),
                Stream.runForEach((response) => Queue.offer(responses, response)),
              );
              return yield* Deferred.fail(failure, unavailable());
            }),
          ).pipe(
            Effect.catchIf(
              (error) =>
                Socket.isSocketError(error) &&
                Schema.is(Socket.SocketCloseError)(error.reason) &&
                error.reason.code === 1000,
              (error) =>
                Ref.get(closing).pipe(Effect.flatMap((expected) => (expected ? Effect.void : Effect.fail(error)))),
            ),
            Effect.tapError((error) => Deferred.fail(failure, unavailable(error))),
          ),
        )
        .pipe(Effect.catch((error) => Deferred.fail(failure, unavailable(error)))),
    );
    yield* Effect.addFinalizer(() => close.pipe(Effect.andThen(Queue.shutdown(responses))));
    return Object.freeze({
      close,
      exchange: Effect.fn('ShellNativePrivateChannel.exchange')(function* exchange(
        command: typeof ShellNativeChildCommandSchema.Encoded,
      ) {
        if (yield* Ref.get(closing)) {
          return yield* unavailable();
        }
        const line = yield* Schema.decodeUnknownEffect(ShellNativeChildCommandSchema, { onExcessProperty: 'error' })(
          command,
        ).pipe(
          Effect.flatMap(Schema.encodeEffect(Schema.fromJsonString(ShellNativeChildCommandSchema))),
          Effect.mapError(unavailable),
        );
        const send = Effect.gen(function* sendClosedCommand() {
          const output = yield* Deferred.await(writer);
          yield* output.write(`${line}\n`).pipe(Effect.mapError(unavailable));
          return yield* Queue.take(responses);
        });
        return yield* Semaphore.withPermits(
          exchangeGate,
          1,
        )(Effect.raceFirst(send, Deferred.await(failure))).pipe(
          requestTimeout,
          Effect.tapError((error) => Deferred.fail(failure, error)),
        );
      }),
      socketPath,
    });
  },
);

const resolveAdditionalRelaySources = Effect.fn('ApiKeyGatewayNativeFixture.resolveAdditionalRelaySources')(
  function* resolveAdditionalRelaySources(
    options: ApiKeyGatewayNativeFixtureOptions,
    snapshot: typeof ActiveApplicationCompositionSnapshotSchema.Type,
  ) {
    const additionalInputs = yield* Schema.decodeUnknownEffect(
      Schema.Array(
        Schema.Struct({
          sourceAppId: ShellNativeModuleAppIdSchema,
        }),
      ),
      { onExcessProperty: 'error' },
    )(options.additionalRelaySources ?? []).pipe(Effect.mapError(unavailable));
    if (
      additionalInputs.length > 0 &&
      (options.productionGate !== true ||
        options.relaySource === undefined ||
        new Set([...additionalInputs.map(({ sourceAppId }) => sourceAppId), options.relaySource.sourceAppId]).size !==
          additionalInputs.length + 1)
    ) {
      return yield* unavailable();
    }
    return yield* Effect.forEach(
      additionalInputs,
      (input) => {
        const sourceRelease = snapshot.composition.modules.find(
          ({ deployment }) => deployment.appId === input.sourceAppId,
        )?.deployment;
        return sourceRelease === undefined
          ? Effect.fail(unavailable())
          : Effect.succeed({
              ...input,
              compositionRevision: snapshot.composition.revision,
              sourceBuildMarker: sourceRelease.buildMarker,
            });
      },
      { concurrency: 1 },
    );
  },
);

/** Scope-owned process and private Unix socket protocol; no credentials enter readiness/stdout. */
export const makeApiKeyGatewayNativeFixture = Effect.fn('ApiKeyGatewayNativeFixture.make')(
  function* makeApiKeyGatewayNativeFixture(options: ApiKeyGatewayNativeFixtureOptions) {
    const pair = yield* parseDatabaseConnectionPair({
      DATABASE_ADMIN_URL: options.ownedDatabase.connections.admin.connectionString,
      DATABASE_URL: options.ownedDatabase.connections.runtime.connectionString,
    }).pipe(Effect.mapError(unavailable));
    if (!pair.admin.database.startsWith('ontos_test_party_gateway_') || pair.admin.database !== pair.runtime.database) {
      return yield* unavailable();
    }
    const snapshot = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(ActiveApplicationCompositionSnapshotSchema),
    )(options.snapshotJson).pipe(Effect.mapError(unavailable));
    yield* validateActiveApplicationCompositionSnapshot(snapshot).pipe(Effect.mapError(unavailable));
    const regionsEnvironment = yield* decodeShellNativeRegionsEnvironment(options.regionsProjectionJson);
    const identityEnvironment = yield* commerceIdentityEnvironment(options);
    const additionalRelaySources = yield* resolveAdditionalRelaySources(options, snapshot);
    const { artifact, receiverDeployment } = yield* bundleChild(snapshot.composition.shell.deployment.buildMarker);
    if (
      snapshot.composition.shell.deployment.appId !== receiverDeployment.appId ||
      snapshot.composition.shell.deployment.buildMarker !== receiverDeployment.buildMarker
    ) {
      return yield* unavailable();
    }
    const sourceDeployment =
      options.relaySource === undefined
        ? undefined
        : snapshot.composition.modules.find(({ deployment }) => deployment.appId === options.relaySource?.sourceAppId)
            ?.deployment;
    if (options.relaySource !== undefined && sourceDeployment === undefined) {
      return yield* unavailable();
    }
    const relaySource: typeof ShellNativeRelaySourceSchema.Type | undefined =
      sourceDeployment === undefined || options.relaySource === undefined
        ? undefined
        : {
            compositionRevision: snapshot.composition.revision,
            ...options.relaySource,
            sourceBuildMarker: sourceDeployment.buildMarker,
          };
    const authRuntime = Context.get(
      yield* Layer.build(OwnedAuthRuntimeContractLive(options.ownedDatabase, snapshot.composition.revision)).pipe(
        Effect.mapError(unavailable),
      ),
      OwnedAuthRuntimeContract,
    );
    // A schema-only native clone already includes Auth objects, while its migration journal contains no rows.
    // Existing objects must pass establish's exact inventory checks instead of replaying CREATE SCHEMA.
    if (yield* authRuntime.needsMigration().pipe(Effect.mapError(unavailable))) {
      yield* migrateAuth(Redacted.value(authRuntime.adminConnectionString));
    }
    yield* authRuntime.establish().pipe(Effect.mapError(unavailable));
    const crypto = yield* SecureRandom.SecureRandom;
    const suffix = yield* crypto.uuidV4();
    const secret = `${yield* crypto.uuidV4()}${yield* crypto.uuidV4()}`;
    const source = Context.get(yield* Layer.build(NodeHttpServer.layerTest), HttpServer.HttpServer);
    if (!Schema.is(Schema.Struct({ port: Schema.Int }))(source.address)) {
      return yield* unavailable();
    }
    yield* source.serve(
      Effect.succeed(HttpServerResponse.text(options.snapshotJson, { contentType: 'application/json' })),
    );
    const sourceUrl = `http://127.0.0.1:${source.address.port}/composition`;
    const signing = yield* Effect.tryPromise({
      catch: unavailable,
      try: generateKeyPair.bind(undefined, 'EdDSA', { crv: 'Ed25519', extractable: true }),
    }).pipe(requestTimeout);
    const privateKey = yield* Effect.tryPromise({
      catch: unavailable,
      try: exportJWK.bind(undefined, signing.privateKey),
    }).pipe(requestTimeout);
    const publicKey = yield* Effect.tryPromise({
      catch: unavailable,
      try: exportJWK.bind(undefined, signing.publicKey),
    }).pipe(requestTimeout);
    const kid = `fixture-${suffix}`;
    const issuer = 'https://shell-native.fixture.invalid';
    const privateJwk = yield* Schema.decodeUnknownEffect(privateJwkSchema)({
      ...privateKey,
      alg: 'EdDSA',
      kid,
      use: 'sig',
    }).pipe(Effect.flatMap(Schema.encodeEffect(Schema.fromJsonString(privateJwkSchema))), Effect.mapError(unavailable));
    const publicJwks = yield* Schema.decodeUnknownEffect(Schema.Struct({ keys: Schema.Array(publicJwkSchema) }))({
      keys: [{ ...publicKey, alg: 'EdDSA', kid, use: 'sig' }],
    }).pipe(
      Effect.flatMap(
        Schema.encodeEffect(Schema.fromJsonString(Schema.Struct({ keys: Schema.Array(publicJwkSchema) }))),
      ),
      Effect.mapError(unavailable),
    );
    const privateChannel = yield* openShellNativePrivateChannel();
    yield* authRuntime.assertCurrent().pipe(Effect.mapError(unavailable));
    const childEnvironment = {
      ...regionsEnvironment,
      ...identityEnvironment,
      BETTER_AUTH_SECRET: secret,
      // The Shell's MCP resource accepts only HTTPS or a loopback development origin.
      BETTER_AUTH_URL: 'http://localhost',
      DATABASE_ADMIN_URL: Redacted.value(authRuntime.adminConnectionString),
      DATABASE_URL: Redacted.value(authRuntime.runtimeConnectionString),
      ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: sourceUrl,
      ONTOS_GATEWAY_ISSUER: issuer,
      // As on stage: the Shell verifies with its own signing key and holds no public key set.
      ONTOS_GATEWAY_PRIVATE_JWK: privateJwk,
      ONTOS_SHELL_NATIVE_ADDITIONAL_RELAY_SOURCES: yield* Schema.encodeEffect(
        Schema.fromJsonString(Schema.Array(ShellNativeAdditionalRelaySourceSchema)),
      )(additionalRelaySources),
      ONTOS_SHELL_NATIVE_PRODUCTION_GATE: options.productionGate === true ? 'true' : 'false',
      ONTOS_SHELL_NATIVE_RELAY_SOURCE: yield* Schema.encodeEffect(
        Schema.fromJsonString(Schema.OptionFromNullOr(ShellNativeRelaySourceSchema)),
      )(relaySource === undefined ? Option.none() : Option.some(relaySource)),
      ONTOS_SHELL_NATIVE_REQUEST_DEADLINE_SECONDS: String(
        Math.min(MAX_DISPATCH_DEADLINE_SECONDS, options.requestDeadlineSeconds ?? 20),
      ),
      ONTOS_SHELL_NATIVE_SOCKET: privateChannel.socketPath,
      // The token endpoint of a storefront client answers unavailable without limits. These are far above any suite.
      ONTOS_STOREFRONT_TOKEN_LIMITS: JSON.stringify({
        failedAttemptsPerSource: 1000,
        forwardedForHops: 1,
        maxBodyBytes: 4096,
        requestsPerSource: 1_000_000,
        requestsTotal: 10_000_000,
        windowSeconds: 3600,
      }),
    };
    const issuerConnectionString =
      options.productionGate === true
        ? yield* Config.schema(Schema.URLFromString, 'SHELL_GATEWAY_ISSUER_DATABASE_URL').pipe(
            Effect.map((url) => {
              url.pathname = new URL(pair.runtime.connectionString).pathname;
              return url.href;
            }),
          )
        : undefined;
    // Match the compiled Shell's Better Auth cookie names when issuing a production-gate session.
    const effectiveEnvironment =
      issuerConnectionString === undefined
        ? childEnvironment
        : { ...childEnvironment, NODE_ENV: 'production', SHELL_GATEWAY_ISSUER_DATABASE_URL: issuerConnectionString };
    const child = yield* ChildProcess.make(process.execPath, [artifact], {
      cwd: appRoot,
      env: effectiveEnvironment,
      forceKillAfter: Duration.seconds(3),
      // Inherit the configured native runner's TLS permission environment; every DB/auth destination above is owned.
      extendEnv: true,
      stderr: 'pipe',
      stdin: 'ignore',
      stdout: 'pipe',
    });
    // Register after the process: mark intentional disposal before process/socket finalizers run.
    yield* Effect.addFinalizer(() => privateChannel.close);
    const latestStage = yield* Ref.make<string>('spawning');
    const childFailure = yield* Ref.make<string>('none');
    const observedFailures = new Set<string>();
    yield* Effect.forkScoped(
      child.stderr.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.runForEach((line) =>
          decodeShellNativeChildDiagnostic(line).pipe(
            Effect.flatMap((event) => {
              if (Schema.is(ShellNativeIssuerContractFailureSchema)(event)) {
                const { method, phase } = event;
                return Ref.set(childFailure, `issuer-contract-failure:${phase}:${method}`).pipe(
                  Effect.andThen(Effect.logWarning('Shell native fixture issuer contract failure', { method, phase })),
                );
              }
              return Ref.set(latestStage, event.stage).pipe(
                Effect.andThen(Effect.logInfo('Shell native fixture startup', { stage: event.stage })),
              );
            }),
            Effect.catch(() => {
              const classification = [
                'ERR_MODULE_NOT_FOUND',
                'ERR_PACKAGE_PATH_NOT_EXPORTED',
                'SyntaxError',
                'TypeError',
                'ECONNREFUSED',
                'ETIMEDOUT',
              ].find((name) => line.includes(name));
              if (classification === undefined || observedFailures.has(classification)) {
                return Effect.void;
              }
              observedFailures.add(classification);
              return Ref.set(childFailure, classification).pipe(
                Effect.andThen(Effect.logWarning('Shell native fixture child failure', { classification })),
              );
            }),
          ),
        ),
      ),
    );
    const line = yield* Effect.raceFirst(
      child.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.runHead),
      child.exitCode.pipe(
        Effect.flatMap((code) =>
          Effect.logWarning('Shell native fixture exited before readiness', { exitCode: Number(code) }).pipe(
            Effect.andThen(Effect.fail(unavailable())),
          ),
        ),
      ),
    ).pipe(
      requestTimeout,
      Effect.tapError(() =>
        Effect.gen(function* reportStartupFailure() {
          yield* Effect.logWarning('Shell native fixture startup failed', {
            classification: yield* Ref.get(childFailure),
            stage: yield* Ref.get(latestStage),
          });
        }),
      ),
    );
    if (Option.isNone(line)) {
      return yield* unavailable();
    }
    const ready = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ShellNativeChildReadySchema))(
      line.value,
    ).pipe(Effect.mapError(unavailable));
    const closed = yield* Ref.make(false);
    const issuedOnce = yield* Ref.make(false);
    const sourceIssuedOnce = yield* Ref.make(false);
    const provisionedModuleSources = new Set<typeof ShellNativeModuleAppIdSchema.Type>();
    const setupKeyIssuedOnce = yield* Ref.make(false);
    const fixtureBoundActor = yield* Ref.make(Option.none<Pick<TrustedPrincipalContext, 'principalId' | 'tenantId'>>());
    yield* Effect.addFinalizer(() => Ref.set(closed, true).pipe(Effect.asVoid));
    const ensureOpen = Ref.get(closed).pipe(
      Effect.flatMap((value) => (value ? Effect.fail(unavailable()) : Effect.void)),
    );
    const exchange = Effect.fn('ApiKeyGatewayNativeFixture.exchange')(function* exchange(
      command: typeof ShellNativeChildCommandSchema.Encoded,
    ) {
      yield* ensureOpen;
      const response = yield* Effect.raceFirst(
        privateChannel.exchange(command),
        child.exitCode.pipe(Effect.flatMap(() => Effect.fail(unavailable()))),
      );
      if (Schema.is(ShellNativeUnavailableResponseSchema)(response)) {
        yield* Effect.logWarning('Shell native private command refused', {
          command: command._tag,
          failure: response.failure ?? 'unclassified',
          refusal: response.refusal ?? 'none',
        });
        return yield* response.refusal === undefined ? unavailable() : refused(command._tag, response.refusal);
      }
      return response;
    });
    return Object.freeze({
      baseUrl: ready.baseUrl,
      changeFixtureSystemWorkloadEnrollment: Effect.fn('ApiKeyGatewayNativeFixture.changeSystemWorkloadEnrollment')(
        function* changeFixtureSystemWorkloadEnrollment(
          input: Omit<typeof ShellNativeSystemWorkloadEnrollmentCommandSchema.Encoded, '_tag'>,
        ) {
          yield* ensureOpen;
          const response = yield* exchange({ _tag: systemWorkloadEnrollmentTag, ...input });
          return Schema.is(ShellNativeSystemWorkloadEnrollmentResponseSchema)(response)
            ? response.enrollment
            : yield* unavailable();
        },
      ),
      compositionSourceUrl: sourceUrl,
      /** Signs up a second person; its provider user id is what the parent seeds a Principal of another Tenant for. */
      createSecondFixtureOperator: Effect.fn('ApiKeyGatewayNativeFixture.createSecondFixtureOperator')(
        function* createSecondFixtureOperator() {
          yield* ensureOpen;
          if (options.productionGate !== true || Option.isNone(yield* Ref.get(fixtureBoundActor))) {
            return yield* unavailable();
          }
          const response = yield* exchange({ _tag: 'create-second-operator' });
          return Schema.is(ShellNativeSecondOperatorResponseSchema)(response)
            ? response.providerUserId
            : yield* unavailable();
        },
      ),
      fixtureHumanSession: Effect.fn('ApiKeyGatewayNativeFixture.fixtureHumanSession')(function* fixtureHumanSession() {
        yield* ensureOpen;
        if (options.productionGate !== true || Option.isNone(yield* Ref.get(fixtureBoundActor))) {
          return yield* unavailable();
        }
        const response = yield* exchange({ _tag: humanSessionTag });
        return Schema.is(ShellNativeHumanSessionResponseSchema)(response)
          ? Object.freeze({ cookie: Redacted.make(response.cookie), origin: response.origin })
          : yield* unavailable();
      }),
      gatewayDiagnostics: Effect.fn('ApiKeyGatewayNativeFixture.gatewayDiagnostics')(function* gatewayDiagnostics() {
        yield* ensureOpen;
        if (options.productionGate !== true) {
          return yield* unavailable();
        }
        const response = yield* exchange({ _tag: gatewayDiagnosticsTag });
        return Schema.is(ShellNativeGatewayDiagnosticsResponseSchema)(response)
          ? response.outcomes
          : yield* unavailable();
      }),
      /** How many delegation outcomes the Shell has recorded in all, which a full window cannot show. */
      gatewayDiagnosticTotal: Effect.fn('ApiKeyGatewayNativeFixture.gatewayDiagnosticTotal')(
        function* gatewayDiagnosticTotal() {
          yield* ensureOpen;
          if (options.productionGate !== true) {
            return yield* unavailable();
          }
          const response = yield* exchange({ _tag: gatewayDiagnosticsTag });
          return Schema.is(ShellNativeGatewayDiagnosticsResponseSchema)(response) && response.total !== undefined
            ? response.total
            : yield* unavailable();
        },
      ),
      issueAndBind: Effect.fn('ApiKeyGatewayNativeFixture.issueAndBind')(function* issueAndBind(
        principal: TrustedPrincipalContext,
      ) {
        yield* ensureOpen;
        if (yield* Ref.getAndSet(issuedOnce, true)) {
          return yield* unavailable();
        }
        const issued = yield* exchange({
          _tag: 'issue',
          principalId: principal.principalId,
          tenantId: principal.tenantId,
        });
        if (!Schema.is(ShellNativeIssuedResponseSchema)(issued)) {
          return yield* unavailable();
        }
        const credential = Redacted.make(issued.secret);
        const runtime = yield* ActionRuntime;
        const binding = yield* runtime.runAction({
          payload: { providerSubjectId: issued.providerKeyId },
          principal,
          registration: bindSelfApiKeyAction,
          transport: {
            correlationId: 'native-gateway-bind',
            idempotencyKey: `native-gateway-bind:${issued.providerKeyId}`,
          },
        });
        yield* exchange({ _tag: 'bound' });
        return Object.freeze({
          authBindingId: binding.authBindingId,
          secret: credential,
          setEnabled: (enabled: boolean) => exchange({ _tag: 'enabled', enabled }).pipe(Effect.asVoid),
        });
      }),
      issueFixtureProviderKey: Effect.fn('ApiKeyGatewayNativeFixture.issueFixtureProviderKey')(
        function* issueFixtureProviderKey(principal: FixtureProviderKeyTarget) {
          yield* ensureOpen;
          if (options.productionGate !== true || (yield* Ref.getAndSet(issuedOnce, true))) {
            return yield* unavailable();
          }
          const issued = yield* exchange({
            _tag: 'issue',
            issuerPrincipalId: principal.issuerPrincipalId ?? principal.principalId,
            principalId: principal.principalId,
            tenantId: principal.tenantId,
          });
          if (!Schema.is(ShellNativeIssuedResponseSchema)(issued)) {
            return yield* unavailable();
          }
          return Object.freeze({
            acknowledgeBinding: exchange({ _tag: 'bound' }).pipe(
              Effect.andThen(Ref.set(fixtureBoundActor, Option.some(principal))),
              Effect.asVoid,
            ),
            providerKeyId: issued.providerKeyId,
            secret: Redacted.make(issued.secret),
          });
        },
      ),
      issueFixtureSetupActorKey: Effect.fn('ApiKeyGatewayNativeFixture.issueFixtureSetupActorKey')(
        function* issueFixtureSetupActorKey() {
          yield* ensureOpen;
          if (
            options.productionGate !== true ||
            Option.isNone(yield* Ref.get(fixtureBoundActor)) ||
            (yield* Ref.getAndSet(setupKeyIssuedOnce, true))
          ) {
            return yield* unavailable();
          }
          const issued = yield* exchange({ _tag: 'setup-key-issue' });
          if (!Schema.is(ShellNativeSetupKeyIssuedResponseSchema)(issued)) {
            return yield* unavailable();
          }
          return Object.freeze({
            acknowledgeBinding: exchange({ _tag: 'setup-key-bound' }).pipe(Effect.asVoid),
            providerKeyId: issued.providerKeyId,
          });
        },
      ),
      issueFixtureSetupGateway: Effect.fn('ApiKeyGatewayNativeFixture.issueFixtureSetupGateway')(
        function* issueFixtureSetupGateway(input: typeof ShellNativeSetupGatewayRequestSchema.Encoded) {
          yield* ensureOpen;
          if (options.productionGate !== true || Option.isNone(yield* Ref.get(fixtureBoundActor))) {
            return yield* unavailable();
          }
          const request = yield* Schema.decodeUnknownEffect(ShellNativeSetupGatewayRequestSchema, {
            onExcessProperty: 'error',
          })(input).pipe(Effect.mapError(unavailable));
          if (request.legalEntityId === undefined) {
            const response = yield* exchange({
              _tag: 'tenant-setup-gateway',
              request: { ...request, compositionRevision: snapshot.composition.revision },
            });
            return Schema.is(ShellNativeSetupGatewayResponseSchema)(response) ? response.gateway : yield* unavailable();
          }
          const response = yield* exchange({
            _tag: sessionGatewayTag,
            request: { ...request, compositionRevision: snapshot.composition.revision },
          });
          return Schema.is(ShellNativeSessionGatewayResponseSchema)(response) ? response.gateway : yield* unavailable();
        },
      ),
      issuer,
      issuerDiagnostics: Effect.fn('ApiKeyGatewayNativeFixture.issuerDiagnostics')(function* issuerDiagnostics() {
        yield* ensureOpen;
        if (options.productionGate !== true) {
          return yield* unavailable();
        }
        const response = yield* exchange({ _tag: issuerDiagnosticsTag });
        return Schema.is(ShellNativeIssuerDiagnosticsResponseSchema)(response)
          ? response.outcomes
          : yield* unavailable();
      }),
      providerUserId: ready.providerUserId,
      /** The second person's browser session; the child refuses it unless it resolves to exactly this actor. */
      secondFixtureHumanSession: Effect.fn('ApiKeyGatewayNativeFixture.secondFixtureHumanSession')(
        function* secondFixtureHumanSession(
          input: Omit<typeof ShellNativeSecondHumanSessionCommandSchema.Encoded, '_tag'>,
        ) {
          yield* ensureOpen;
          if (options.productionGate !== true || Option.isNone(yield* Ref.get(fixtureBoundActor))) {
            return yield* unavailable();
          }
          const response = yield* exchange({ ...input, _tag: 'second-human-session' });
          return Schema.is(ShellNativeHumanSessionResponseSchema)(response)
            ? Object.freeze({ cookie: Redacted.make(response.cookie), origin: response.origin })
            : yield* unavailable();
        },
      ),
      /** An additional source module's platform-provisioned credential: its service principal, key id and key. */
      provisionModuleSource: Effect.fn('ApiKeyGatewayNativeFixture.provisionModuleSource')(
        function* provisionModuleSource(sourceAppId: typeof ShellNativeModuleAppIdSchema.Type) {
          yield* ensureOpen;
          const moduleSource = additionalRelaySources.find((candidate) => candidate.sourceAppId === sourceAppId);
          if (moduleSource === undefined || provisionedModuleSources.has(sourceAppId)) {
            return yield* unavailable();
          }
          provisionedModuleSources.add(sourceAppId);
          const provisioned = yield* exchange({ _tag: 'module-source-provision', sourceAppId });
          if (!Schema.is(ShellNativeProvisionedResponseSchema)(provisioned)) {
            return yield* unavailable();
          }
          return Object.freeze({
            ...moduleSource,
            principalId: provisioned.principalId,
            providerKeyId: provisioned.providerKeyId,
            secret: Redacted.make(provisioned.secret),
          });
        },
      ),
      /** The relay source module's platform-provisioned credential: its service principal, key id and key. */
      provisionRelaySource: Effect.fn('ApiKeyGatewayNativeFixture.provisionRelaySource')(
        function* provisionRelaySource() {
          yield* ensureOpen;
          if (relaySource === undefined || (yield* Ref.getAndSet(sourceIssuedOnce, true))) {
            return yield* unavailable();
          }
          const provisioned = yield* exchange({ _tag: 'relay-source-provision' });
          if (!Schema.is(ShellNativeProvisionedResponseSchema)(provisioned)) {
            return yield* unavailable();
          }
          return Object.freeze({
            ...relaySource,
            principalId: provisioned.principalId,
            providerKeyId: provisioned.providerKeyId,
            secret: Redacted.make(provisioned.secret),
          });
        },
      ),
      publicJwks,
      readerProviderUserId: ready.readerProviderUserId,
      releaseDiagnostics: Effect.fn('ApiKeyGatewayNativeFixture.releaseDiagnostics')(function* releaseDiagnostics() {
        yield* ensureOpen;
        if (options.productionGate !== true) {
          return yield* unavailable();
        }
        const response = yield* exchange({ _tag: releaseDiagnosticsTag });
        return Schema.is(ShellNativeReleaseDiagnosticsResponseSchema)(response)
          ? response.outcomes
          : yield* unavailable();
      }),
      requestDiagnostics: Effect.fn('ApiKeyGatewayNativeFixture.requestDiagnostics')(function* requestDiagnostics() {
        yield* ensureOpen;
        if (options.productionGate !== true) {
          return yield* unavailable();
        }
        const response = yield* exchange({ _tag: requestDiagnosticsTag });
        return Schema.is(ShellNativeRequestDiagnosticsResponseSchema)(response)
          ? response.outcomes
          : yield* unavailable();
      }),
      startCompiledShell: Effect.fn('ApiKeyGatewayNativeFixture.startCompiledShell')(function* startCompiledShell() {
        yield* ensureOpen;
        if (issuerConnectionString === undefined) {
          return yield* unavailable();
        }
        const spice = yield* Config.all({
          caCertificate: Config.String('SPICEDB_CA_CERT'),
          endpoint: Config.String('SPICEDB_ENDPOINT'),
          preSharedKey: Config.Redacted('SPICEDB_PRESHARED_KEY'),
        });
        return yield* startCompiledSymmyShell({
          appId: 'shell-super-app',
          authentication: {
            baseUrl: childEnvironment.BETTER_AUTH_URL,
            connectionString: authRuntime.runtimeConnectionString,
            issuerConnectionString: Redacted.make(issuerConnectionString),
            port: yield* allocateLoopbackPort(),
            secret: Redacted.make(secret),
            spice,
          },
          compositionUrl: sourceUrl,
          gateway: { issuer, privateJwk: Redacted.make(privateJwk), publicJwks },
          relativeDirectory: `${appRoot}apps/shell-super-app`,
        });
      }),
    });
  },
);

export { sealComposition as sealApiKeyGatewayNativeComposition } from './application-composition.ts';
