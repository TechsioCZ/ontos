import type { ApplicationComposition } from '@app/core-runtime';
import { OntosModuleDeploymentContractSchema } from '@app/core-runtime/modules/manifest';
import {
  trustRepeatableReadPrincipalContext,
  trustStorefrontSearchReadPrincipalContext,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import type {
  GatewayOriginalAdmissionCustody,
  GatewayReadLease,
  RegisteredGatewayRouteScope,
  RegisteredGatewayPrivacyDispatch,
  RegisteredGatewayOrganizationGovernanceRead,
  RegisteredGatewayWorkload,
  VerifiedGatewayActor,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { GatewayAssertionReplayError } from '@app/core-runtime/auth/gateway-assertion-redemption';
import type { GatewayAssertionRedemption } from '@app/core-runtime/auth/gateway-assertion-redemption';
import { TrustedPrincipalContextSchema } from '@app/core-runtime/actions/principal-context';
import type { TrustedPrincipalContext } from '@app/core-runtime/actions/principal-context';
import { AuthenticationNamespaceIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import {
  ActiveApplicationCompositionService,
  loadActiveApplicationComposition,
} from '@app/core-runtime/modules/active-application-composition';
import type { ActiveApplicationCompositionLoad } from '@app/core-runtime/modules/active-application-composition';
import {
  DELEGATED_GATEWAY_ASSERTION_VERSION,
  WORKLOAD_GATEWAY_ASSERTION_VERSION,
  GATEWAY_ASSERTION_CLOCK_SKEW_SECONDS,
  GATEWAY_ASSERTION_VERSION,
  EXTERNAL_GATEWAY_ASSERTION_VERSION,
  NATIVE_ROUTE_READ_GATEWAY_ASSERTION_VERSION,
  DELEGATED_NATIVE_ROUTE_READ_GATEWAY_ASSERTION_VERSION,
  GatewayAudienceSchema,
  ReferenceGatewayCredentialsSchema,
  REFERENCE_GATEWAY_CREDENTIALS_HEADER,
  GatewayContextClaimsSchema,
  decodeSupportedGatewayContextClaims,
  decodeGatewayContextProtectedHeader,
  organizationGovernanceReadOperationContract,
  originalAdmissionCustodyFromClaims,
  privacyDispatchAuthorityPolicy,
  privacyDispatchOperationContract,
} from '@app/shared-contracts';
import type {
  GatewayOperation,
  STOREFRONT_ACCESS_TOKEN_USE,
  STOREFRONT_SEARCH_READ_USE,
  SupportedGatewayContextClaims,
} from '@app/shared-contracts';
import {
  Config,
  ConfigProvider,
  Context,
  DateTime,
  Duration,
  Effect,
  Layer,
  Option,
  Redacted,
  Ref,
  Schema,
  Semaphore,
} from 'effect';
import { createLocalJWKSet, decodeProtectedHeader, jwtVerify } from 'jose';
import type { LocalJWKSet } from 'jose';
import { HttpServerRequest } from 'effect/http';

export const ACTION_PRINCIPAL_BEARER_CHALLENGE = 'Bearer' as const;

const errorFields = { reason: Schema.String };
export const ActionPrincipalMissingErrorSchema = Schema.TaggedStruct('ActionPrincipalMissingError', errorFields);
export type ActionPrincipalMissingError = typeof ActionPrincipalMissingErrorSchema.Type;
export const ActionPrincipalInvalidErrorSchema = Schema.TaggedStruct('ActionPrincipalInvalidError', errorFields);
export type ActionPrincipalInvalidError = typeof ActionPrincipalInvalidErrorSchema.Type;
export const ActionPrincipalExpiredErrorSchema = Schema.TaggedStruct('ActionPrincipalExpiredError', errorFields);
export type ActionPrincipalExpiredError = typeof ActionPrincipalExpiredErrorSchema.Type;
export const ActionPrincipalScopeErrorSchema = Schema.TaggedStruct('ActionPrincipalScopeError', errorFields);
export type ActionPrincipalScopeError = typeof ActionPrincipalScopeErrorSchema.Type;
export const ActionPrincipalConfigurationErrorSchema = Schema.TaggedStruct(
  'ActionPrincipalConfigurationError',
  errorFields,
);
export type ActionPrincipalConfigurationError = typeof ActionPrincipalConfigurationErrorSchema.Type;
export const ActionPrincipalUnavailableErrorSchema = Schema.TaggedStruct(
  'ActionPrincipalUnavailableError',
  errorFields,
);
export type ActionPrincipalUnavailableError = typeof ActionPrincipalUnavailableErrorSchema.Type;

export type ActionPrincipalError =
  | ActionPrincipalMissingError
  | ActionPrincipalInvalidError
  | ActionPrincipalExpiredError
  | ActionPrincipalScopeError
  | ActionPrincipalConfigurationError
  | ActionPrincipalUnavailableError;

export interface GatewayPrincipalVerificationOptions {
  /**
   * The one owner operation this route performs, when it also accepts a customer assertion restricted to it (ADR-0034
   * amendment of 8 December 2026). Without it, every operation-restricted assertion is refused.
   */
  readonly acceptsOperation?: GatewayOperation;
  readonly environment?: GatewayPrincipalVerificationEnvironment;
}

/** For a verification nothing redeems afterwards: the assertion's time is judged here. */
export interface GatewayPrincipalVerificationWithTimeOptions<
  Requirements = never,
> extends GatewayPrincipalVerificationOptions {
  /** The clock of the database that issues and redeems assertions, never the clock of this process. */
  readonly databaseTimeSeconds: Effect.Effect<number, ActionPrincipalUnavailableError, Requirements>;
}

export interface GatewayPrincipalVerificationWithRedemptionOptions extends GatewayPrincipalVerificationOptions {
  readonly redemption: GatewayAssertionRedemption;
}

type GatewayPrincipalVerificationEnvironmentOptions = GatewayPrincipalVerificationOptions & {
  readonly environment: GatewayPrincipalVerificationEnvironment;
};
type GatewayPrincipalVerificationEnvironmentWithRedemptionOptions =
  GatewayPrincipalVerificationWithRedemptionOptions & {
    readonly environment: GatewayPrincipalVerificationEnvironment;
  };

export interface GatewayPrincipalVerificationEnvironment {
  readonly ONTOS_GATEWAY_ISSUER?: string;
  readonly ONTOS_GATEWAY_PUBLIC_JWKS?: string;
}

/**
 * A deployment-owned mapping for the namespace-less staff gateway assertion.
 *
 * The issuer is checked against the configured gateway issuer before the
 * mapping is retained.  It is deliberately supplied to the verifier layer,
 * rather than to a per-request verification call, so request data cannot
 * choose an authentication namespace.
 */
export interface LegacyGatewayNamespaceMapping {
  readonly authenticationNamespaceId: string;
  readonly issuer: string;
}

export interface GatewayPrincipalVerifierConfigurationInput {
  readonly legacyNamespaceMapping?: LegacyGatewayNamespaceMapping;
}

const configurationError = (): ActionPrincipalConfigurationError =>
  ActionPrincipalConfigurationErrorSchema.make({
    reason: 'Action identity verification is misconfigured',
  });
const invalidError = (): ActionPrincipalInvalidError =>
  ActionPrincipalInvalidErrorSchema.make({
    reason: 'The Bearer assertion is invalid',
  });
const unavailableError = (): ActionPrincipalUnavailableError =>
  ActionPrincipalUnavailableErrorSchema.make({
    reason: 'Action identity verification is unavailable',
  });
const mapRedemptionReplay = () => Effect.fail(invalidError());
const notUsableNow = () => new GatewayAssertionReplayError({ reason: 'The Bearer assertion is no longer usable' });
const mapRedemptionUnavailable = () => Effect.fail(unavailableError());
const mapConfigurationFailure = () => Effect.fail(configurationError());

const PublicVerificationKeySchema = Schema.Struct({
  alg: Schema.Literal('EdDSA'),
  crv: Schema.Literal('Ed25519'),
  d: Schema.optionalKey(Schema.Never),
  key_ops: Schema.optionalKey(Schema.Array(Schema.Literal('verify')).check(Schema.isMinLength(1))),
  kid: Schema.String.check(Schema.isMinLength(1)),
  kty: Schema.Literal('OKP'),
  use: Schema.Literal('sig'),
  x: Schema.String.check(Schema.isMinLength(1)),
});
const PublicVerificationKeysSchema = Schema.Struct({
  keys: Schema.Array(PublicVerificationKeySchema).check(
    Schema.isMinLength(1),
    Schema.makeFilter((keys) =>
      new Set(keys.map(({ kid }) => kid)).size === keys.length
        ? undefined
        : 'Verification key identifiers must be unique',
    ),
  ),
});
const VerificationEnvironmentSchema = Schema.Struct({
  ONTOS_GATEWAY_ISSUER: Schema.String.check(
    Schema.isPattern(/^https?:\/\//u),
    Schema.makeFilter((value) => (URL.canParse(value) ? undefined : 'An absolute HTTP issuer is required')),
  ),
  ONTOS_GATEWAY_PUBLIC_JWKS: Schema.fromJsonString(PublicVerificationKeysSchema),
});

const LegacyGatewayNamespaceMappingSchema = Schema.Struct({
  authenticationNamespaceId: AuthenticationNamespaceIdSchema,
  issuer: Schema.String.check(
    Schema.isPattern(/^https?:\/\//u),
    Schema.makeFilter((value) => (URL.canParse(value) ? undefined : 'An absolute HTTP issuer is required')),
  ),
});

const decodeLegacyGatewayNamespaceMapping = (
  mapping: LegacyGatewayNamespaceMapping | undefined,
): Effect.Effect<Option.Option<LegacyGatewayNamespaceMapping>, ActionPrincipalConfigurationError> =>
  mapping === undefined
    ? Effect.succeed(Option.none<LegacyGatewayNamespaceMapping>())
    : Schema.decodeEffect(LegacyGatewayNamespaceMappingSchema)(mapping).pipe(
        Effect.map((decoded) => Option.some<LegacyGatewayNamespaceMapping>(decoded)),
        // oxlint-disable-next-line effect-native/no-failure-discarding-error-callback -- Configuration input diagnostics are deliberately sanitized at the trust boundary; remove-when: the rule supports security-boundary sanitizers.
        Effect.mapError(() => configurationError()),
      );

const gatewayVerificationEnvironment = Config.all({
  ONTOS_GATEWAY_ISSUER: Config.String('ONTOS_GATEWAY_ISSUER'),
  ONTOS_GATEWAY_PUBLIC_JWKS: Config.String('ONTOS_GATEWAY_PUBLIC_JWKS'),
});
const VERIFY_ASSERTION_TIMEOUT = Duration.seconds(2);

interface VerificationConfiguration {
  readonly issuer: string;
  readonly keySet: LocalJWKSet;
  readonly legacyNamespaceMapping?: LegacyGatewayNamespaceMapping;
}

interface GatewayPrincipalVerifierService {
  readonly configuration: Effect.Effect<VerificationConfiguration, ActionPrincipalConfigurationError>;
}

export class GatewayPrincipalVerifierConfiguration extends Context.Service<
  GatewayPrincipalVerifierConfiguration,
  GatewayPrincipalVerifierService
>()('@app/gateway-principal-verifier/server/GatewayPrincipalVerifierConfiguration') {}

const loadGatewayPrincipalVerificationConfiguration = Effect.fn('GatewayPrincipalVerifier.loadConfiguration')((
  provider?: ConfigProvider.ConfigProvider,
  input: GatewayPrincipalVerifierConfigurationInput = {},
): Effect.Effect<VerificationConfiguration, ActionPrincipalConfigurationError> => {
  const configuration =
    provider === undefined ? gatewayVerificationEnvironment : gatewayVerificationEnvironment.parse(provider);
  const legacyNamespaceMapping = decodeLegacyGatewayNamespaceMapping(input.legacyNamespaceMapping);
  return Effect.gen(function* loadVerificationConfiguration() {
    const { ONTOS_GATEWAY_ISSUER: issuer, ONTOS_GATEWAY_PUBLIC_JWKS: jwks } = yield* configuration.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(VerificationEnvironmentSchema)),
    );
    const mappingOption = yield* legacyNamespaceMapping;
    if (Option.isSome(mappingOption) && mappingOption.value.issuer !== issuer) {
      return yield* Effect.fail(configurationError());
    }
    const mapping = Option.getOrUndefined(mappingOption);
    const keys = jwks.keys.map(({ alg, crv, kid, kty, use, x }) => ({ alg, crv, kid, kty, use, x }));
    const keySet = createLocalJWKSet({ keys });
    return yield* Effect.forEach(
      keys,
      // Validate through the resolver that verifies requests, retaining its imported keys.
      // A separate import discarded each key and forced another import on the first JWT.
      (key) =>
        Effect.tryPromise({
          // oxlint-disable-next-line effect-native/no-failure-discarding-error-callback -- Configuration failures are deliberately sanitized at the trust boundary; remove-when: the rule supports security-boundary sanitizers.
          catch: configurationError,
          try: keySet.bind(undefined, { alg: key.alg, kid: key.kid }, undefined),
        }),
      { concurrency: 8 },
    ).pipe(
      Effect.timeoutOrElse({
        duration: VERIFY_ASSERTION_TIMEOUT,
        orElse: () => Effect.fail(configurationError()),
      }),
      Effect.map((): VerificationConfiguration =>
        mapping === undefined ? { issuer, keySet } : { issuer, keySet, legacyNamespaceMapping: mapping },
      ),
    );
  }).pipe(
    // oxlint-disable-next-line effect-native/no-failure-discarding-error-callback -- Configuration failures are deliberately sanitized at the trust boundary; remove-when: the rule supports security-boundary sanitizers.
    Effect.mapError(() => configurationError()),
  );
});

export const makeGatewayPrincipalVerifierLayer = (
  provider?: ConfigProvider.ConfigProvider,
  input: GatewayPrincipalVerifierConfigurationInput = {},
): Layer.Layer<GatewayPrincipalVerifierConfiguration> =>
  Layer.effect(
    GatewayPrincipalVerifierConfiguration,
    Effect.gen(function* gatewayPrincipalVerifierLayer() {
      const deploymentProvider = provider ?? (yield* ConfigProvider.ConfigProvider);
      const configuration = yield* Effect.cached(
        loadGatewayPrincipalVerificationConfiguration(deploymentProvider, input),
      );
      return { configuration } satisfies GatewayPrincipalVerifierService;
    }),
  );

export const GatewayPrincipalVerifierLive = makeGatewayPrincipalVerifierLayer();

const VerificationFailureSchema = Schema.Struct({
  claim: Schema.optionalKey(Schema.String),
  code: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
});
type VerificationFailure = typeof VerificationFailureSchema.Type;
const decodeVerificationFailure = Schema.decodeUnknownOption(VerificationFailureSchema);

const classifyVerificationFailure = (error: VerificationFailure): ActionPrincipalError => {
  if (error.name === 'JWTExpired') {
    return ActionPrincipalExpiredErrorSchema.make({
      reason: 'The Bearer assertion has expired',
    });
  }
  if (error.name === 'JWTClaimValidationFailed') {
    return error.claim === 'iss' || error.claim === 'aud'
      ? ActionPrincipalScopeErrorSchema.make({
          reason: 'The Bearer assertion has invalid scope',
        })
      : invalidError();
  }
  if (
    error.name === 'SchemaError' ||
    /^(?:JWS|JWT|JOSE)/u.test(error.name ?? '') ||
    /^ERR_(?:JOSE|JWK|JWKS|JWS|JWT)_/u.test(error.code ?? '')
  ) {
    return invalidError();
  }
  return unavailableError();
};

const readBearer = (
  authorization: Redacted.Redacted<string | undefined>,
): Effect.Effect<string, ActionPrincipalError> => {
  const authorizationValue = Redacted.value(authorization);
  if (authorizationValue === undefined) {
    return Effect.fail(
      ActionPrincipalMissingErrorSchema.make({
        reason: 'A Bearer assertion is required',
      }),
    );
  }
  const token = /^Bearer (?<token>[^\s]+)$/iu.exec(authorizationValue)?.groups?.['token'];
  return token === undefined ? Effect.fail(invalidError()) : Effect.succeed(token);
};

interface VerifiedGatewayPrincipal {
  /** The calling module of a delegated (v3) assertion; absent for a subject's own call. */
  readonly actor?: VerifiedGatewayActor | undefined;
  /** The verified token itself; it becomes the scope assertion only after redemption succeeds. */
  readonly assertion: Redacted.Redacted;
  readonly assertionVersion: SupportedGatewayContextClaims['ver'];
  readonly compositionRevision: string;
  readonly expiresAtEpochSeconds: number;
  readonly issuedAtEpochSeconds: number;
  readonly issuer: string;
  readonly jti: string;
  /** The one owner operation a customer assertion is restricted to. */
  readonly operation?: GatewayOperation | undefined;
  readonly organizationGovernanceRead?: RegisteredGatewayOrganizationGovernanceRead | undefined;
  readonly originalAdmissionCustody: GatewayOriginalAdmissionCustody | undefined;
  readonly prerequisiteRoute?: RegisteredGatewayRouteScope | undefined;
  readonly principal: TrustedPrincipalContext;
  readonly privacyDispatch?: RegisteredGatewayPrivacyDispatch | undefined;
  /** Set only for a storefront search read, which is accepted more than once for its whole life. */
  readonly readUse?: typeof STOREFRONT_SEARCH_READ_USE | undefined;
  /** Set only for a repeatable read: until when it is accepted again without redemption. */
  readonly repeatableReadUntil?: number | undefined;
  readonly routeScope?: RegisteredGatewayRouteScope | undefined;
  /** Set only for a storefront access token, which is never an ordinary assertion. */
  readonly tokenUse?: typeof STOREFRONT_ACCESS_TOKEN_USE | undefined;
  readonly workload?: RegisteredGatewayWorkload | undefined;
}

/**
 * What a signed, unredeemed assertion states. Nothing here is trusted provenance: Core accepts the
 * principal only from `verifyAndRedeem`.
 */
export interface GatewayAssertionClaimsVerification {
  readonly actor: VerifiedGatewayActor | undefined;
  readonly assertionVersion: SupportedGatewayContextClaims['ver'];
  /** The signed and currently admitted release; a delegated exchange of this assertion must name it. */
  readonly compositionRevision: string;
  readonly expiresAtEpochSeconds: number;
  readonly issuedAtEpochSeconds: number;
  readonly principal: TrustedPrincipalContext;
  readonly tokenUse: typeof STOREFRONT_ACCESS_TOKEN_USE | undefined;
  readonly workload: RegisteredGatewayWorkload | undefined;
}

const ReceivingGatewayDeploymentSchema = Schema.Struct({
  appId: GatewayAudienceSchema,
  buildMarker: GatewayContextClaimsSchema.fields.targetBuildMarker,
});
type ReceivingGatewayDeployment = typeof ReceivingGatewayDeploymentSchema.Type;

const verifyTargetRelease = (
  revision: string,
  claims: Pick<typeof GatewayContextClaimsSchema.Type, 'compositionRevision' | 'targetBuildMarker'>,
  expectedBuild: string,
  approvedDeployment: Pick<ReceivingGatewayDeployment, 'buildMarker'> | undefined,
): Effect.Effect<void, ActionPrincipalScopeError> =>
  revision === claims.compositionRevision &&
  claims.targetBuildMarker === expectedBuild &&
  approvedDeployment?.buildMarker === expectedBuild
    ? Effect.void
    : Effect.fail(
        ActionPrincipalScopeErrorSchema.make({
          reason: 'The Bearer assertion does not target this approved release',
        }),
      );

const signedSourceBuildIsApproved = (
  deployment: Pick<ReceivingGatewayDeployment, 'buildMarker'> | undefined,
  buildMarker: string,
): boolean => deployment !== undefined && deployment.buildMarker === buildMarker;

const privacyDispatchSourceIsApproved = (
  deployment: Parameters<typeof signedSourceBuildIsApproved>[0],
  sourceBuildMarker: string,
  dispatch: RegisteredGatewayPrivacyDispatch,
  audience: string,
): boolean =>
  signedSourceBuildIsApproved(deployment, sourceBuildMarker) &&
  privacyDispatchOperationContract(dispatch.operation, dispatch.target).appId === audience;

const decodePublishedContract = Schema.decodeUnknownOption(Schema.fromJsonString(OntosModuleDeploymentContractSchema), {
  onExcessProperty: 'error',
});
/** A continuation is the consumer's own message of its own protected human Action, read by its own worker. */
const continuationAuthorityOf = (
  consumer: typeof OntosModuleDeploymentContractSchema.Type,
  consumerModuleKey: string,
  continuation: { readonly actionKey: string; readonly topic: string; readonly workerKey: string },
) => {
  const actions = consumer.manifest.publicSurface.actions.filter(
    ({ actionKey }) => actionKey === continuation.actionKey,
  );
  const subscriptions = consumer.runtime.outboxSubscriptions.filter(
    ({ workerKey }) => workerKey === continuation.workerKey,
  );
  const [action] = actions;
  const [subscription] = subscriptions;
  if (
    actions.length !== 1 ||
    subscriptions.length !== 1 ||
    action?.accessDeclaration === undefined ||
    action.accessWorkload !== undefined ||
    action.entrypoint.access !== 'write' ||
    subscription?.consumerModuleKey !== consumerModuleKey ||
    subscription.producerModuleKey !== consumerModuleKey ||
    subscription.entrypoint.entrypointKey !== continuation.workerKey ||
    subscription.topic !== continuation.topic
  ) {
    return Option.none();
  }
  return Option.some({ actionKey: action.actionKey, topic: subscription.topic, workerKey: subscription.workerKey });
};

/**
 * The derived authority of one dispatch: unchanged without a continuation, and for a continuation only with the
 * consumer's own continuation carrier present in its deployed contract. A continuation without one has no authority.
 */
const withContinuationAuthority = <Authority extends object>(
  consumer: typeof OntosModuleDeploymentContractSchema.Type,
  authority: Authority & { readonly consumerModuleKey: string },
  continuation: { readonly actionKey: string; readonly topic: string; readonly workerKey: string } | undefined,
  sourceMode: RegisteredGatewayPrivacyDispatch['sourceMode'],
) => {
  if (continuation === undefined) {
    return sourceMode === 'continuation' ? Option.none() : Option.some(authority);
  }
  return Option.map(continuationAuthorityOf(consumer, authority.consumerModuleKey, continuation), (derived) => ({
    ...authority,
    continuation: derived,
  }));
};

const privacyDispatchAuthorityFromComposition = (
  composition: ApplicationComposition,
  dispatch: RegisteredGatewayPrivacyDispatch,
) => {
  const approved = privacyDispatchAuthorityPolicy(dispatch);
  if (Option.isNone(approved)) {
    return Option.none();
  }
  const policy = approved.value;
  const contractOf = (moduleId: string) =>
    decodePublishedContract(composition.modules.find((module) => module.moduleId === moduleId)?.contractDocument);
  const producer = contractOf(policy.producerModuleKey);
  const consumer = contractOf(policy.consumerModuleKey);
  if (Option.isNone(producer) || Option.isNone(consumer)) {
    return Option.none();
  }
  const actions = producer.value.manifest.publicSurface.actions.filter(
    ({ actionKey }) => actionKey === policy.originActionKey,
  );
  const subscriptions = consumer.value.runtime.outboxSubscriptions.filter(
    ({ workerKey }) => workerKey === policy.workerKey,
  );
  const [action] = actions;
  const [subscription] = subscriptions;
  if (
    actions.length !== 1 ||
    subscriptions.length !== 1 ||
    action?.accessDeclaration?.key !== policy.originCapabilityKey ||
    action.accessWorkload !== undefined ||
    action.entrypoint.access !== 'write' ||
    action.legalEntityScope !== 'required' ||
    consumer.value.manifest.originatorActions?.includes(action.actionKey) !== true ||
    subscription?.consumerModuleKey !== policy.consumerModuleKey ||
    subscription.producerModuleKey !== policy.producerModuleKey ||
    subscription.entrypoint.entrypointKey !== policy.workerKey ||
    subscription.topic !== policy.topic
  ) {
    return Option.none();
  }
  const authority = {
    consumerModuleKey: subscription.consumerModuleKey,
    originActionKey: action.actionKey,
    originCapabilityKey: action.accessDeclaration.key,
    producerModuleKey: subscription.producerModuleKey,
    subjectResourceType: policy.subjectResourceType,
    targetAccess: policy.targetAccess,
    topic: subscription.topic,
    workerKey: subscription.workerKey,
  };
  return withContinuationAuthority(consumer.value, authority, policy.continuation, dispatch.sourceMode);
};

const legacyMappingMatchesIssuer = (
  mapping: LegacyGatewayNamespaceMapping | undefined,
  configuredIssuer: string,
  signedIssuer: string,
): boolean => mapping === undefined || (mapping.issuer === configuredIssuer && mapping.issuer === signedIssuer);
const organizationGovernanceSourceIsApproved = (
  deployment: Parameters<typeof signedSourceBuildIsApproved>[0],
  sourceBuildMarker: string,
  read: RegisteredGatewayOrganizationGovernanceRead,
  audience: string,
): boolean =>
  signedSourceBuildIsApproved(deployment, sourceBuildMarker) &&
  organizationGovernanceReadOperationContract(read.target).appId === audience;

/**
 * The moment an assertion's signature is checked at. The library compares `exp` with the time it is given; this verifier
 * has no clock an assertion could be measured with, so it is given one no assertion can have outlived. Whoever admits
 * the assertion judges its time on the database's clock (`consume`, `GatewayReadLease`, `assertionTimeHolds`).
 */
const NO_VERIFIER_CLOCK = DateTime.toDateUtc(DateTime.makeUnsafe(0));

/** The time claims of an authenticated assertion at one instant of the database that issued it. */
export const assertionTimeHolds = (
  claims: { readonly expiresAtEpochSeconds: number; readonly issuedAtEpochSeconds: number },
  databaseSeconds: number,
): boolean =>
  claims.issuedAtEpochSeconds <= databaseSeconds + GATEWAY_ASSERTION_CLOCK_SKEW_SECONDS &&
  databaseSeconds < claims.expiresAtEpochSeconds + GATEWAY_ASSERTION_CLOCK_SKEW_SECONDS;

const makeAuthenticatedTokenVerifier = Effect.fn('GatewayPrincipalVerifier.makeAuthenticatedTokenVerifier')(
  function* makeAuthenticatedTokenVerifierEffect() {
    const verifier = yield* GatewayPrincipalVerifierConfiguration;
    return Effect.fn('GatewayPrincipalVerifier.verifyAuthenticatedToken')(function* verifyAuthenticatedTokenEffect<R>(
      expectedAudience: string,
      expectedDeployment: ReceivingGatewayDeployment,
      token: string,
      loadComposition: Effect.Effect<
        Effect.Success<ActiveApplicationCompositionLoad>,
        Effect.Error<ActiveApplicationCompositionLoad>,
        R
      >,
    ): Effect.fn.Return<VerifiedGatewayPrincipal, ActionPrincipalError, R> {
      const audience = yield* Schema.decodeEffect(GatewayAudienceSchema)(expectedAudience).pipe(
        // oxlint-disable-next-line effect-native/no-failure-discarding-error-callback -- Schema diagnostics are deliberately sanitized at the trust boundary; remove-when: the rule supports security-boundary sanitizers.
        Effect.mapError(() => configurationError()),
      );
      const deployment = yield* Schema.decodeEffect(ReceivingGatewayDeploymentSchema)(expectedDeployment).pipe(
        Effect.catchTag('SchemaError', mapConfigurationFailure),
      );
      const configuration = yield* verifier.configuration;
      const unverifiedHeader = yield* Effect.try({
        // oxlint-disable-next-line effect-native/no-failure-discarding-error-callback -- Token parser diagnostics are deliberately sanitized at the trust boundary; remove-when: the rule supports security-boundary sanitizers.
        catch: () => invalidError(),
        try: () => decodeProtectedHeader(token),
      });
      yield* decodeGatewayContextProtectedHeader(unverifiedHeader).pipe(
        // oxlint-disable-next-line effect-native/no-failure-discarding-error-callback -- Header diagnostics are deliberately sanitized at the trust boundary; remove-when: the rule supports security-boundary sanitizers.
        Effect.mapError(() => invalidError()),
      );
      const verified = yield* Effect.tryPromise({
        catch: (cause) =>
          Option.match(decodeVerificationFailure(cause), {
            onNone: unavailableError,
            onSome: classifyVerificationFailure,
          }),
        try: jwtVerify.bind(undefined, token, configuration.keySet, {
          algorithms: ['EdDSA'],
          audience,
          currentDate: NO_VERIFIER_CLOCK,
          issuer: configuration.issuer,
        }),
      }).pipe(
        Effect.timeoutOrElse({
          duration: VERIFY_ASSERTION_TIMEOUT,
          orElse: () => Effect.fail(unavailableError()),
        }),
      );
      const claims = yield* decodeSupportedGatewayContextClaims(verified.payload).pipe(
        // oxlint-disable-next-line effect-native/no-failure-discarding-error-callback -- Claim diagnostics are deliberately sanitized at the trust boundary; remove-when: the rule supports security-boundary sanitizers.
        Effect.mapError(() => invalidError()),
      );
      // The composition is read only after the signature, audience and issuer checks pass, as on main.
      const snapshot = yield* loadComposition.pipe(
        Effect.catchTags({ ActiveApplicationCompositionUnavailableError: mapRedemptionUnavailable }),
      );
      const approvedDeploymentOf = (appId: string) =>
        snapshot.composition.shell.deployment.appId === appId
          ? snapshot.composition.shell.deployment
          : snapshot.composition.modules.find((module) => module.deployment.appId === appId)?.deployment;
      yield* verifyTargetRelease(
        snapshot.composition.revision,
        claims,
        deployment.buildMarker,
        approvedDeploymentOf(deployment.appId),
      );
      let actor: VerifiedGatewayActor | undefined;
      let workload: RegisteredGatewayWorkload | undefined;
      let routeScope: RegisteredGatewayRouteScope | undefined;
      let prerequisiteRoute: RegisteredGatewayRouteScope | undefined;
      let operation: GatewayOperation | undefined;
      let organizationGovernanceRead: RegisteredGatewayOrganizationGovernanceRead | undefined;
      let privacyDispatch: RegisteredGatewayPrivacyDispatch | undefined;
      let tokenUse: typeof STOREFRONT_ACCESS_TOKEN_USE | undefined;
      let readUse: typeof STOREFRONT_SEARCH_READ_USE | undefined;
      let repeatableReadUntil: number | undefined;
      let principalFromClaims: TrustedPrincipalContext;
      if (claims.ver === GATEWAY_ASSERTION_VERSION) {
        // Mapping occurs only after jwtVerify and claim decoding.  The mapping
        // is deployment configuration bound to the verified issuer; it never
        // comes from the request, JWT principal, or persisted binding.
        const { legacyNamespaceMapping } = configuration;
        if (!legacyMappingMatchesIssuer(legacyNamespaceMapping, configuration.issuer, claims.iss)) {
          return yield* Effect.fail(invalidError());
        }
        principalFromClaims =
          legacyNamespaceMapping === undefined
            ? claims.principal
            : yield* Schema.decodeEffect(TrustedPrincipalContextSchema, {
                onExcessProperty: 'error',
              })({
                ...claims.principal,
                authenticationNamespaceId: legacyNamespaceMapping.authenticationNamespaceId,
              }).pipe(
                // oxlint-disable-next-line effect-native/no-failure-discarding-error-callback -- Mapping diagnostics are deliberately sanitized at the trust boundary; remove-when: the rule supports security-boundary sanitizers.
                Effect.mapError(() => invalidError()),
              );
      } else if (claims.ver === EXTERNAL_GATEWAY_ASSERTION_VERSION) {
        // Namespace registration and provider admission happen in Core.  The
        // gateway only authenticates the signed context and preserves the
        // namespace supplied by the issuer, including future namespaces.
        if (claims.principal.authenticationNamespaceId === undefined) {
          return yield* Effect.fail(invalidError());
        }
        principalFromClaims = claims.principal;
        ({ operation, routeScope, tokenUse } = claims);
      } else if (claims.ver === NATIVE_ROUTE_READ_GATEWAY_ASSERTION_VERSION) {
        principalFromClaims = claims.principal;
        ({ routeScope } = claims);
      } else if (claims.ver === DELEGATED_NATIVE_ROUTE_READ_GATEWAY_ASSERTION_VERSION) {
        if (!signedSourceBuildIsApproved(approvedDeploymentOf(claims.act.appId), claims.act.buildMarker)) {
          return yield* Effect.fail(invalidError());
        }
        principalFromClaims = claims.principal;
        ({ routeScope } = claims);
        actor = { appId: claims.act.appId, buildMarker: claims.act.buildMarker, principalId: claims.act.principalId };
      } else if (claims.ver === WORKLOAD_GATEWAY_ASSERTION_VERSION) {
        const sourceDeployment = approvedDeploymentOf(claims.workload.sourceAppId);
        if (!signedSourceBuildIsApproved(sourceDeployment, claims.workload.sourceBuildMarker)) {
          return yield* Effect.fail(invalidError());
        }
        principalFromClaims = claims.principal;
        ({ workload } = claims);
      } else if ('organizationGovernanceRead' in claims) {
        const approvedActor = approvedDeploymentOf(claims.act.appId);
        if (
          !organizationGovernanceSourceIsApproved(
            approvedActor,
            claims.act.buildMarker,
            claims.organizationGovernanceRead,
            expectedAudience,
          )
        ) {
          return yield* Effect.fail(invalidError());
        }
        principalFromClaims = claims.principal;
        organizationGovernanceRead = {
          ...claims.organizationGovernanceRead,
          target: organizationGovernanceReadOperationContract(claims.organizationGovernanceRead.target),
        };
        actor = { appId: claims.act.appId, buildMarker: claims.act.buildMarker, principalId: claims.act.principalId };
      } else if ('privacyDispatch' in claims) {
        const approvedActor = approvedDeploymentOf(claims.act.appId);
        if (
          !privacyDispatchSourceIsApproved(
            approvedActor,
            claims.act.buildMarker,
            claims.privacyDispatch,
            expectedAudience,
          )
        ) {
          return yield* Effect.fail(invalidError());
        }
        principalFromClaims = claims.principal;
        privacyDispatch = {
          ...claims.privacyDispatch,
          authority: yield* Effect.fromOption(
            privacyDispatchAuthorityFromComposition(snapshot.composition, claims.privacyDispatch),
            invalidError,
          ),
          target: privacyDispatchOperationContract(claims.privacyDispatch.operation, claims.privacyDispatch.target),
        };
        actor = { appId: claims.act.appId, buildMarker: claims.act.buildMarker, principalId: claims.act.principalId };
      } else if (claims.ver === DELEGATED_GATEWAY_ASSERTION_VERSION) {
        // The Shell signs `act` only for a calling module it resolved from a bound module key. The calling
        // module must be an installed app whose approved release is the build the Shell recorded for it.
        const approvedActorDeployment = approvedDeploymentOf(claims.act.appId);
        if (!signedSourceBuildIsApproved(approvedActorDeployment, claims.act.buildMarker)) {
          return yield* Effect.fail(
            ActionPrincipalScopeErrorSchema.make({
              reason: 'The Bearer assertion names a calling module that is not an approved release',
            }),
          );
        }
        principalFromClaims = claims.principal;
        ({ membershipAdmission: prerequisiteRoute, readUse, repeatableReadUntil } = claims);
        actor = {
          appId: claims.act.appId,
          buildMarker: claims.act.buildMarker,
          principalId: claims.act.principalId,
        };
      } else {
        return yield* Effect.fail(invalidError());
      }
      return {
        actor,
        assertion: Redacted.make(token),
        assertionVersion: claims.ver,
        compositionRevision: claims.compositionRevision,
        expiresAtEpochSeconds: claims.exp,
        issuedAtEpochSeconds: claims.iat,
        issuer: claims.iss,
        jti: claims.jti,
        operation,
        organizationGovernanceRead,
        originalAdmissionCustody: originalAdmissionCustodyFromClaims(claims),
        prerequisiteRoute,
        principal: principalFromClaims,
        privacyDispatch,
        readUse,
        repeatableReadUntil,
        routeScope,
        tokenUse,
        workload,
      };
    });
  },
);

const verifyAuthenticatedToken = Effect.fn('GatewayPrincipalVerifier.verifyAuthenticatedToken')(
  function* verifyWithRuntimeServices(
    expectedAudience: string,
    expectedDeployment: ReceivingGatewayDeployment,
    token: string,
  ) {
    const verifyToken = yield* makeAuthenticatedTokenVerifier();
    return yield* verifyToken(
      expectedAudience,
      expectedDeployment,
      token,
      ActiveApplicationCompositionService.pipe(Effect.flatMap(loadActiveApplicationComposition)),
    );
  },
);

/**
 * A storefront access token identifies a channel client for repeated use at the Commerce Storefront API edge, which
 * reads it through `verifyAssertionClaims`. It is never an ordinary, redeemable assertion.
 */
const refuseStorefrontAccessToken = (
  verified: VerifiedGatewayPrincipal,
): Effect.Effect<VerifiedGatewayPrincipal, ActionPrincipalError> =>
  verified.tokenUse === undefined
    ? Effect.succeed(verified)
    : Effect.fail(
        ActionPrincipalScopeErrorSchema.make({
          reason: 'A storefront access token is not an assertion for this operation',
        }),
      );

/**
 * An assertion restricted to one owner operation authenticates only the route that names that operation: every other
 * route, and every verification that names none, refuses it before anything trusts or redeems it.
 */
const refuseOperationOutsideItsRoute = (
  verified: VerifiedGatewayPrincipal,
  acceptsOperation: GatewayOperation | undefined,
): Effect.Effect<VerifiedGatewayPrincipal, ActionPrincipalError> =>
  verified.operation === undefined || verified.operation === acceptsOperation
    ? Effect.succeed(verified)
    : Effect.fail(
        ActionPrincipalScopeErrorSchema.make({
          reason: 'This assertion is restricted to another operation',
        }),
      );

/** A repeatable assertion this verifier accepted, with what its acceptance depended on. */
interface RememberedVerification {
  readonly compositionRevision: string;
  readonly configuration: VerificationConfiguration;
  readonly verified: VerifiedGatewayPrincipal;
}
/** How many remembered assertions one verifier keeps before the oldest makes room. */
const REMEMBERED_VERIFICATION_LIMIT = 1024;

/**
 * The assertions presented again and again: a storefront's access token at the edge on every request, its search read
 * at Commerce Search for five seconds, and a module's repeatable read for its window. One accepted under the same verifier configuration
 * and the same active composition is the same verification, so it is not verified again; its time is judged at every
 * presentation by whoever admits it. Every other assertion is verified each time it is presented; nothing refused is kept.
 */
const makeRememberedVerifications = () => {
  const remembered = new Map<string, RememberedVerification>();
  return {
    get: (token: string, configuration: VerificationConfiguration, compositionRevision: string) => {
      const kept = remembered.get(token);
      return kept !== undefined &&
        kept.configuration === configuration &&
        kept.compositionRevision === compositionRevision
        ? kept.verified
        : undefined;
    },
    has: (token: string) => remembered.has(token),
    keep: (token: string, entry: RememberedVerification) => {
      const [oldest] = remembered.keys();
      if (oldest !== undefined && remembered.size >= REMEMBERED_VERIFICATION_LIMIT) {
        remembered.delete(oldest);
      }
      remembered.set(token, entry);
    },
  };
};

/**
 * The time of one presentation of an assertion accepted more than once, judged at the database instant Core states
 * before its read runs. A storefront search read is accepted within its life, without any skew. A repeatable read is
 * accepted within its window; after it, it is an ordinary assertion the ledger redeems once. Every step of the read
 * asks, and the first answer stands for the whole presentation: a long read is not redeemed again half way.
 */
const makeReadLease = Effect.fnUntraced(function* makeReadLease(
  verified: VerifiedGatewayPrincipal,
  redeem: ReturnType<GatewayAssertionRedemption['consume']>,
): Effect.fn.Return<GatewayReadLease> {
  const admitted = yield* Ref.make(false);
  const judging = yield* Semaphore.make(1);
  const { expiresAtEpochSeconds, issuedAtEpochSeconds, readUse, repeatableReadUntil } = verified;
  const repeatedUntil = readUse === undefined ? repeatableReadUntil : expiresAtEpochSeconds;
  const judge = (databaseSeconds: number) => {
    if (!assertionTimeHolds({ expiresAtEpochSeconds, issuedAtEpochSeconds }, databaseSeconds)) {
      return Effect.fail(notUsableNow());
    }
    if (repeatedUntil !== undefined && databaseSeconds < repeatedUntil) {
      return Effect.void;
    }
    return readUse === undefined ? redeem : Effect.fail(notUsableNow());
  };
  return {
    admit: (databaseNow) =>
      Ref.get(admitted).pipe(
        Effect.flatMap((already) =>
          already
            ? Effect.void
            : judge(DateTime.toEpochMillis(databaseNow) / 1000).pipe(Effect.andThen(Ref.set(admitted, true))),
        ),
        (step) => judging.withPermit(step),
      ),
    admitted: Ref.get(admitted),
  };
});

const claimsOf = ({
  actor,
  assertionVersion,
  compositionRevision,
  expiresAtEpochSeconds,
  issuedAtEpochSeconds,
  principal,
  tokenUse,
  workload,
}: VerifiedGatewayPrincipal): GatewayAssertionClaimsVerification => ({
  actor,
  assertionVersion,
  compositionRevision,
  expiresAtEpochSeconds,
  issuedAtEpochSeconds,
  principal,
  tokenUse,
  workload,
});

export const bindGatewayPrincipalVerifier = <const Audience extends string>(
  expectedAudience: Audience,
  expectedDeployment: ReceivingGatewayDeployment,
) => {
  const receivingDeployment = Object.freeze({ ...expectedDeployment });
  const remembered = makeRememberedVerifications();
  /** What a remembered or newly verified assertion is checked against: the configuration and release now. */
  const currentBasis = Effect.gen(function* currentBasis() {
    const configuration = yield* (yield* GatewayPrincipalVerifierConfiguration).configuration;
    const snapshot = yield* loadActiveApplicationComposition(yield* ActiveApplicationCompositionService).pipe(
      Effect.catchTags({ ActiveApplicationCompositionUnavailableError: mapRedemptionUnavailable }),
    );
    return { compositionRevision: snapshot.composition.revision, configuration };
  });
  // Only a token this verifier remembers reads its basis first; any other is verified exactly as before.
  const verifyRemembering = Effect.fnUntraced(function* verifyRemembering(token: string) {
    if (remembered.has(token)) {
      const basis = yield* currentBasis;
      const kept = remembered.get(token, basis.configuration, basis.compositionRevision);
      if (kept !== undefined) {
        return kept;
      }
    }
    const verified = yield* verifyAuthenticatedToken(expectedAudience, receivingDeployment, token);
    if (
      verified.readUse !== undefined ||
      verified.tokenUse !== undefined ||
      verified.repeatableReadUntil !== undefined
    ) {
      remembered.keep(token, { ...(yield* currentBasis), verified });
    }
    return verified;
  });
  function verifyPrincipal(
    authorization: Redacted.Redacted<string | undefined>,
    options: GatewayPrincipalVerificationEnvironmentOptions,
  ): Effect.Effect<VerifiedGatewayPrincipal, ActionPrincipalError, ActiveApplicationCompositionService>;
  function verifyPrincipal(
    authorization: Redacted.Redacted<string | undefined>,
    options?: GatewayPrincipalVerificationOptions,
  ): Effect.Effect<
    VerifiedGatewayPrincipal,
    ActionPrincipalError,
    GatewayPrincipalVerifierConfiguration | ActiveApplicationCompositionService
  >;
  function verifyPrincipal(
    authorization: Redacted.Redacted<string | undefined>,
    options: GatewayPrincipalVerificationOptions = {},
  ): Effect.Effect<
    VerifiedGatewayPrincipal,
    ActionPrincipalError,
    GatewayPrincipalVerifierConfiguration | ActiveApplicationCompositionService
  > {
    const verification = readBearer(authorization).pipe(
      Effect.flatMap(verifyRemembering),
      Effect.flatMap((verified) => refuseOperationOutsideItsRoute(verified, options.acceptsOperation)),
    );
    return options.environment === undefined
      ? verification
      : verification.pipe(
          // oxlint-disable-next-line effect-native/no-effect-provide-in-library -- Compatibility input for generated owner bindings; remove-when: callers inject ConfigProvider at runtime roots.
          Effect.provideService(GatewayPrincipalVerifierConfiguration, {
            configuration: loadGatewayPrincipalVerificationConfiguration(
              ConfigProvider.fromUnknown(options.environment),
            ),
          }),
        );
  }

  /** Judges the time of an authenticated assertion on the database clock its caller asked. */
  const requireTime = Effect.fnUntraced(function* requireTime<Requirements>(
    verified: VerifiedGatewayPrincipal,
    { databaseTimeSeconds }: GatewayPrincipalVerificationWithTimeOptions<Requirements>,
  ): Effect.fn.Return<VerifiedGatewayPrincipal, ActionPrincipalError, Requirements> {
    if (!assertionTimeHolds(verified, yield* databaseTimeSeconds)) {
      return yield* Effect.fail(
        ActionPrincipalExpiredErrorSchema.make({ reason: 'The Bearer assertion is not valid now' }),
      );
    }
    return verified;
  });

  function verify(
    authorization: Redacted.Redacted<string | undefined>,
    options: GatewayPrincipalVerificationEnvironmentOptions & GatewayPrincipalVerificationWithTimeOptions,
  ): Effect.Effect<TrustedPrincipalContext, ActionPrincipalError, ActiveApplicationCompositionService>;
  function verify(
    authorization: Redacted.Redacted<string | undefined>,
    options: GatewayPrincipalVerificationWithTimeOptions,
  ): Effect.Effect<
    TrustedPrincipalContext,
    ActionPrincipalError,
    GatewayPrincipalVerifierConfiguration | ActiveApplicationCompositionService
  >;
  function verify(
    authorization: Redacted.Redacted<string | undefined>,
    options: GatewayPrincipalVerificationWithTimeOptions,
  ): Effect.Effect<
    TrustedPrincipalContext,
    ActionPrincipalError,
    GatewayPrincipalVerifierConfiguration | ActiveApplicationCompositionService
  > {
    return verifyPrincipal(authorization, options).pipe(
      Effect.flatMap((verified) => requireTime(verified, options)),
      Effect.flatMap(refuseStorefrontAccessToken),
      Effect.map(({ principal }) => principal),
    );
  }

  /**
   * What an authenticated assertion states: its version, its actor, workload and token-use claims and its time. It
   * neither redeems the assertion nor judges its time, so it admits nobody: its caller redeems the assertion next, or
   * judges its time on the database clock (`assertionTimeHolds`).
   */
  const readAssertionClaims = (
    authorization: Redacted.Redacted<string | undefined>,
    options: GatewayPrincipalVerificationOptions = {},
  ) => verifyPrincipal(authorization, options).pipe(Effect.map(claimsOf));

  /**
   * The checks of `verify`, also stating the assertion version and its actor, workload and token-use claims, so a
   * consumer can require one exact assertion shape. It never redeems the assertion.
   */
  function verifyAssertionClaims<Requirements>(
    authorization: Redacted.Redacted<string | undefined>,
    options: GatewayPrincipalVerificationEnvironmentOptions & GatewayPrincipalVerificationWithTimeOptions<Requirements>,
  ): Effect.Effect<
    GatewayAssertionClaimsVerification,
    ActionPrincipalError,
    ActiveApplicationCompositionService | Requirements
  >;
  function verifyAssertionClaims<Requirements>(
    authorization: Redacted.Redacted<string | undefined>,
    options: GatewayPrincipalVerificationWithTimeOptions<Requirements>,
  ): Effect.Effect<
    GatewayAssertionClaimsVerification,
    ActionPrincipalError,
    GatewayPrincipalVerifierConfiguration | ActiveApplicationCompositionService | Requirements
  >;
  function verifyAssertionClaims<Requirements>(
    authorization: Redacted.Redacted<string | undefined>,
    options: GatewayPrincipalVerificationWithTimeOptions<Requirements>,
  ): Effect.Effect<
    GatewayAssertionClaimsVerification,
    ActionPrincipalError,
    GatewayPrincipalVerifierConfiguration | ActiveApplicationCompositionService | Requirements
  > {
    return verifyPrincipal(authorization, options).pipe(
      Effect.flatMap((verified) => requireTime(verified, options)),
      Effect.map(claimsOf),
    );
  }

  function verifyAndRedeem(
    authorization: Redacted.Redacted<string | undefined>,
    options: GatewayPrincipalVerificationEnvironmentWithRedemptionOptions,
  ): Effect.Effect<TrustedPrincipalContext, ActionPrincipalError, ActiveApplicationCompositionService>;
  function verifyAndRedeem(
    authorization: Redacted.Redacted<string | undefined>,
    options: GatewayPrincipalVerificationWithRedemptionOptions,
  ): Effect.Effect<
    TrustedPrincipalContext,
    ActionPrincipalError,
    GatewayPrincipalVerifierConfiguration | ActiveApplicationCompositionService
  >;
  function verifyAndRedeem(
    authorization: Redacted.Redacted<string | undefined>,
    options: GatewayPrincipalVerificationWithRedemptionOptions,
  ): Effect.Effect<
    TrustedPrincipalContext,
    ActionPrincipalError,
    GatewayPrincipalVerifierConfiguration | ActiveApplicationCompositionService
  > {
    return verifyPrincipal(authorization, options).pipe(
      Effect.flatMap(refuseStorefrontAccessToken),
      // The ledger redeems an assertion exactly once and judges its time. One accepted more than once is not redeemed
      // here: Core has its lease judged on the database clock before the read it admits.
      Effect.flatMap(
        Effect.fnUntraced(function* redeemOrLease(verified: VerifiedGatewayPrincipal) {
          const { expiresAtEpochSeconds, issuedAtEpochSeconds, issuer, jti, readUse, repeatableReadUntil } = verified;
          const redeem = options.redemption.consume({
            audience: expectedAudience,
            expiresAtEpochSeconds,
            issuedAtEpochSeconds,
            issuer,
            jti,
          });
          let lease: GatewayReadLease | undefined;
          if (readUse === undefined && repeatableReadUntil === undefined) {
            yield* redeem.pipe(
              Effect.catchTags({
                GatewayAssertionRedemptionUnavailableError: mapRedemptionUnavailable,
                GatewayAssertionReplayError: mapRedemptionReplay,
              }),
            );
          } else {
            lease = yield* makeReadLease(verified, redeem);
          }
          return { ...verified, lease };
        }),
      ),
      Effect.map(
        ({
          actor,
          assertion,
          compositionRevision,
          expiresAtEpochSeconds,
          jti,
          lease,
          organizationGovernanceRead,
          originalAdmissionCustody,
          prerequisiteRoute,
          principal,
          privacyDispatch,
          readUse,
          routeScope,
          workload,
        }) => {
          const trusted = trustVerifiedGatewayPrincipalContext(
            principal,
            compositionRevision,
            prerequisiteRoute === undefined
              ? { assertion, audience: expectedAudience }
              : { assertion, audience: expectedAudience, prerequisiteRoute },
            actor,
            workload,
            routeScope,
            privacyDispatch,
            organizationGovernanceRead,
            originalAdmissionCustody,
          );
          if (lease === undefined) {
            return trusted;
          }
          return readUse === undefined
            ? trustRepeatableReadPrincipalContext(trusted, lease)
            : trustStorefrontSearchReadPrincipalContext(trusted, { expiresAtEpochSeconds, jti }, lease);
        },
      ),
    );
  }

  return {
    expectedAudience,
    readAssertionClaims,
    verify,
    verifyAndRedeem,
    verifyAssertionClaims,
  } as const;
};

/** Request-scoped forwarding of fresh provider assertions. No receiving deployment signs tokens. */
export const makeReferenceGatewayCredentialSource = Effect.fn('GatewayPrincipalVerifier.referenceCredentialSource')(
  function* makeReferenceGatewayCredentialSourceEffect(scope: TrustedPrincipalContext) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const encoded = request.headers[REFERENCE_GATEWAY_CREDENTIALS_HEADER];
    const credentials =
      encoded === undefined
        ? []
        : yield* Schema.decodeEffect(Schema.fromJsonString(ReferenceGatewayCredentialsSchema))(encoded).pipe(
            Effect.mapError((cause) => Object.defineProperty(invalidError(), 'cause', { value: cause })),
          );
    const pending = yield* Ref.make(credentials);
    const composition = yield* ActiveApplicationCompositionService;
    const verifyToken = yield* makeAuthenticatedTokenVerifier();
    return {
      issue: Effect.fn('GatewayPrincipalVerifier.issueReferenceCredential')(function* issueReferenceCredential(
        audience: string,
      ) {
        const credential = yield* Ref.modify(pending, (entries) => {
          const index = entries.findIndex((entry) => entry.audience === audience);
          return [entries[index], entries.filter((_, position) => position !== index)] as const;
        });
        if (credential === undefined) {
          return yield* Effect.fail(unavailableError());
        }
        const snapshot = yield* loadActiveApplicationComposition(composition).pipe(
          Effect.mapError((cause) => Object.defineProperty(unavailableError(), 'cause', { value: cause })),
        );
        const module = snapshot.composition.modules.find((entry) => entry.deployment.appId === audience);
        if (module === undefined) {
          return yield* Effect.fail(invalidError());
        }
        const token = yield* readBearer(credential.authorization);
        // Forwarded, not admitted here: the module it is for redeems it and judges its time.
        const { principal } = yield* verifyToken(
          audience,
          module.deployment,
          token,
          loadActiveApplicationComposition(composition),
        );
        if (
          principal.tenantId !== scope.tenantId ||
          principal.principalId !== scope.principalId ||
          principal.legalEntityId !== scope.legalEntityId ||
          principal.authBindingId !== scope.authBindingId ||
          principal.authMethod !== scope.authMethod ||
          principal.authContextRef !== scope.authContextRef ||
          principal.impersonatedByPrincipalId !== scope.impersonatedByPrincipalId ||
          principal.authenticationNamespaceId !== scope.authenticationNamespaceId ||
          principal.trustedStorefrontId !== scope.trustedStorefrontId
        ) {
          return yield* Effect.fail(invalidError());
        }
        // Owner-to-owner reads go straight to the referenced module's approved release origin. The Shell runtime
        // contract URL is the Shell's static asset release, which does not serve the module API.
        const apiBaseUrl = new URL(`/${audience}-api`, module.backend.baseUrl).href;
        return {
          apiBaseUrl,
          authorization: Redacted.value(credential.authorization),
          compositionRevision: snapshot.composition.revision,
        };
      }),
    };
  },
);
