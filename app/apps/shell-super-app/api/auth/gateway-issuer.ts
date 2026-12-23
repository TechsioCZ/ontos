import {
  RegisteredGatewayRouteScopeSchema,
  RegisteredGatewayWorkloadSchema,
  RegisteredGatewayPrivacyDispatchSchema,
  RegisteredGatewayOrganizationGovernanceReadSchema,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import type {
  RegisteredGatewayRouteScope,
  RegisteredGatewayWorkload,
  RegisteredGatewayPrivacyDispatch,
  RegisteredGatewayOrganizationGovernanceRead,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { GatewayScopeGrantRegistrar } from '@app/core-runtime';
import { moduleReleaseApiBaseUrl } from '@app/core-runtime/unit-service-fetch';

import {
  DELEGATED_GATEWAY_ASSERTION_VERSION,
  WORKLOAD_GATEWAY_ASSERTION_VERSION,
  PRIVACY_DISPATCH_GATEWAY_ASSERTION_VERSION,
  ORGANIZATION_GOVERNANCE_GATEWAY_ASSERTION_VERSION,
  VERSIONED_PRIVACY_DISPATCH_GATEWAY_ASSERTION_VERSION,
  VERSIONED_ORGANIZATION_GOVERNANCE_GATEWAY_ASSERTION_VERSION,
  EXTERNAL_GATEWAY_ASSERTION_VERSION,
  GATEWAY_ASSERTION_TTL_SECONDS,
  GATEWAY_ASSERTION_VERSION,
  GatewayActorClaimSchema,
  GatewayContextResponseSchema,
  GatewayDelegatedContextResponseSchema,
  GatewayTrustedPrincipalContextSchema,
  INVITATION_ACCEPTANCE_GATEWAY_AUDIENCE,
  organizationGovernanceReadOperationContract,
  privacyDispatchOperationContract,
  STOREFRONT_ACCESS_TOKEN_USE,
  STOREFRONT_API_AUDIENCE,
  STOREFRONT_SEARCH_READ_AUDIENCE,
  STOREFRONT_SEARCH_READ_TTL_SECONDS,
  STOREFRONT_SEARCH_READ_USE,
} from '@app/shared-contracts';
import type {
  GatewayActorClaim,
  GatewayContextResponse,
  GatewayOperation,
  GatewayTrustedPrincipalContext,
} from '@app/shared-contracts';
import {
  Cache,
  Clock,
  Context,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Predicate,
  Redacted,
  Ref,
  Schema,
  Semaphore,
} from 'effect';
import { Digest, SecureRandom } from 'effect/crypto';
import { Base64Url } from 'effect/encoding';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { SignJWT, importJWK } from 'jose';

import { ShellInstalledModuleCatalog } from '../modules/installed-module-catalog.ts';
import type { InstalledModuleCatalogUnavailableError } from '../modules/installed-module-catalog.ts';
import { admissionFieldsOf, takeDelegatedMint } from './gateway-delegation-authority.ts';
import type { GatewayDelegatedMint, GatewayIssuerAdmissionFields } from './gateway-delegation-authority.ts';
import { loadGatewayIssuerConfig } from './gateway-issuer-config.ts';
import type { GatewayIssuerConfigError, GatewayIssuerConfigValue } from './gateway-issuer-config.ts';
import { readAdmittedPrivacyDispatch } from './gateway-privacy-dispatch-evidence.ts';
import type { AdmittedPrivacyDispatch } from './gateway-privacy-dispatch-evidence.ts';
import { readAdmittedOrganizationGovernanceRead } from './gateway-organization-governance-evidence.ts';
import type { AdmittedOrganizationGovernanceRead } from './gateway-organization-governance-evidence.ts';
import { takeAdmittedOrganizationProcessingRead } from './gateway-registered-assertion.ts';
import type { AdmittedOrganizationProcessingRead } from './gateway-registered-assertion.ts';

const withOptionalProperty = <Base extends object, Key extends PropertyKey, Value, Trailing extends object>(
  base: Base,
  condition: boolean,
  key: Key,
  value: Value,
  trailing: Trailing,
) => (condition ? { ...base, [key]: value, ...trailing } : { ...base, ...trailing });

const SIGNING_CONFIGURATION_REFRESH = Duration.seconds(30);
export const SYMMY_INGRESS_AUDIENCE = 'symmy-integration';
const symmyIngressIssuance = Symbol('Symmy ingress issuance');
const routeScopedIssuance = Symbol('Verified route scoped issuance');
const privacyDispatchIssuance = Symbol('Verified finite Privacy dispatch issuance');
const organizationGovernanceReadIssuance = Symbol('Verified organization governance Read issuance');
const organizationProcessingReadIssuance = Symbol('Verified organization processing Read issuance');
const storefrontAccessTokenIssuance = Symbol('Authenticated storefront client token issuance');
const operationRestrictedIssuance = Symbol('Customer context restricted to one owner operation');
const storefrontSearchReadIssuance = Symbol('Storefront search read delegated to Commerce Search');

const GatewayIssuerFailureCauseSchema = Schema.Defect();
type GatewayIssuerFailureCause = Schema.Schema.Type<typeof GatewayIssuerFailureCauseSchema>;

const gatewayIssuerErrorFields = {
  code: Schema.Literals(['gateway_audience_invalid', 'gateway_issuer_unavailable', 'gateway_revision_unsupported']),
  failureCause: Schema.optionalKey(GatewayIssuerFailureCauseSchema),
  reason: Schema.String,
  stage: Schema.Literals(['audience', 'clock', 'configuration', 'principal', 'scope_grant', 'signing']),
};
const GatewayIssuerErrorSchema = Schema.TaggedStruct('GatewayIssuerError', gatewayIssuerErrorFields);
const GatewayIssuerErrorConstructor = Schema.TaggedError<Schema.Schema.Type<typeof GatewayIssuerErrorSchema>>()(
  'GatewayIssuerError',
  gatewayIssuerErrorFields,
);
export { GatewayIssuerErrorConstructor as GatewayIssuerError };
export type GatewayIssuerError = Schema.Schema.Type<typeof GatewayIssuerErrorSchema>;

export interface IssueGatewayAssertionInput<Principal = GatewayTrustedPrincipalContext> {
  /** The calling module of a delegated or privately attested human call. */
  readonly actor?: GatewayActorClaim;
  readonly audience: string;
  readonly compositionRevision: string;
  /** The one owner operation a customer assertion is restricted to; only the private wrapper below sets it. */
  readonly operation?: GatewayOperation;
  readonly [operationRestrictedIssuance]?: true;
  readonly organizationGovernanceRead?: RegisteredGatewayOrganizationGovernanceRead;
  readonly [organizationGovernanceReadIssuance]?: true;
  readonly [organizationProcessingReadIssuance]?: true;
  readonly principal: Principal;
  readonly privacyDispatch?: RegisteredGatewayPrivacyDispatch;
  readonly [privacyDispatchIssuance]?: true;
  readonly routeScope?: RegisteredGatewayRouteScope;
  readonly [routeScopedIssuance]?: true;
  /** Delegated paths keep the requester's exact signing interval; fresh issuance uses the default window. */
  readonly sourceValidity?: { readonly expiresAt: number; readonly issuedAt: number } | undefined;
  readonly [storefrontAccessTokenIssuance]?: true;
  /** A storefront search read assertion (`STOREFRONT_SEARCH_READ_USE`); only the delegated wrapper below sets it. */
  readonly [storefrontSearchReadIssuance]?: true;
  readonly [symmyIngressIssuance]?: true;
  readonly workload?: RegisteredGatewayWorkload;
}

export interface GatewayIssuerLayerOptions {
  readonly currentTimeSeconds: Effect.Effect<number>;
  readonly generateJti: Effect.Effect<string, GatewayIssuerError>;
  /** The nondelegated issuance's own trusted admission. */
  readonly loadAdmission: Effect.Effect<
    GatewayIssuerAdmissionFields,
    InstalledModuleCatalogUnavailableError | GatewayIssuerError
  >;
  readonly loadConfig: Effect.Effect<GatewayIssuerConfigValue, GatewayIssuerConfigError>;
}

interface GatewaySigningMaterial {
  readonly issuer: string;
  readonly key: CryptoKey;
  readonly kid: string;
}

interface GatewayIssuerService {
  /**
   * One assertion. A delegated mint only (`issueReservedGatewayContextAssertion`) supplies the
   * opaque mint of the Shell delegation authority; without one the issuer loads its own trusted
   * admission and reserves nothing.
   */
  readonly issue: <Principal, ReservationError = never>(
    input: IssueGatewayAssertionInput<Principal>,
    delegation?: GatewayDelegatedMint<ReservationError>,
  ) => Effect.Effect<GatewayContextResponse, GatewayIssuerError | ReservationError>;
}

export class GatewayIssuer extends Context.Service<GatewayIssuer, GatewayIssuerService>()(
  '@app/shell-super-app/api/auth/gateway-issuer/GatewayIssuer',
) {}

const unavailable = (
  stage: 'audience' | 'clock' | 'configuration' | 'principal' | 'scope_grant' | 'signing',
  failureCause?: GatewayIssuerFailureCause,
) =>
  new GatewayIssuerErrorConstructor(
    failureCause === undefined
      ? {
          code: 'gateway_issuer_unavailable',
          reason: 'The gateway assertion issuer is unavailable',
          stage,
        }
      : {
          code: 'gateway_issuer_unavailable',
          failureCause,
          reason: 'The gateway assertion issuer is unavailable',
          stage,
        },
  );

const symmyAudienceForbidden = () =>
  new GatewayIssuerErrorConstructor({
    code: 'gateway_audience_invalid',
    reason: 'The Symmy audience requires the dedicated Integration Principal admission',
    stage: 'audience',
  });

const deniesSymmyAudience = <Principal>(
  input: IssueGatewayAssertionInput<Principal>,
  principal: GatewayTrustedPrincipalContext,
): boolean =>
  input.audience === SYMMY_INGRESS_AUDIENCE &&
  input[privacyDispatchIssuance] !== true &&
  input[organizationGovernanceReadIssuance] !== true &&
  input[organizationProcessingReadIssuance] !== true &&
  (input[symmyIngressIssuance] !== true ||
    input.actor !== undefined ||
    input.sourceValidity !== undefined ||
    principal.authMethod !== 'api_key');

const storefrontAudienceForbidden = () =>
  new GatewayIssuerErrorConstructor({
    code: 'gateway_audience_invalid',
    reason: 'The storefront edge audience is issued only by the Storefront Client token endpoint',
    stage: 'audience',
  });

/**
 * The edge accepts an assertion of its audience as an application identity, so only the token endpoint's private
 * wrapper may sign one, whatever else the request carries; and that wrapper signs no other shape.
 */
const deniesStorefrontAudience = <Principal>(
  input: IssueGatewayAssertionInput<Principal>,
  principal: GatewayTrustedPrincipalContext,
): boolean => {
  if (input[storefrontAccessTokenIssuance] !== true) {
    return input.audience === STOREFRONT_API_AUDIENCE;
  }
  return (
    input.audience !== STOREFRONT_API_AUDIENCE ||
    input.actor !== undefined ||
    input.sourceValidity !== undefined ||
    input.workload !== undefined ||
    input.routeScope !== undefined ||
    input.privacyDispatch !== undefined ||
    input.organizationGovernanceRead !== undefined ||
    principal.authMethod !== 'api_key' ||
    principal.authenticationNamespaceId === undefined ||
    principal.legalEntityId === undefined ||
    principal.trustedStorefrontId === undefined ||
    principal.trustedStorefrontResourceId === undefined
  );
};

const storefrontConsumerAudienceForbidden = () =>
  new GatewayIssuerErrorConstructor({
    code: 'gateway_audience_invalid',
    reason: 'The retired storefront consumer audience cannot receive assertions',
    stage: 'audience',
  });

const fromPromise = <Success, Failure>(
  operation: () => PromiseLike<Success>,
  onFailure: (failureCause: GatewayIssuerFailureCause) => Failure,
  onTimeout: () => Failure,
): Effect.Effect<Success, Failure> =>
  Effect.tryPromise({ catch: onFailure, try: operation }).pipe(
    Effect.timeoutOrElse({
      duration: '5 seconds',
      orElse: () => Effect.fail(onTimeout()),
    }),
  );

const gatewayCrypto = SecureRandom.make((size) => globalThis.crypto.getRandomValues(new Uint8Array(size)));

export const ShellCryptoLive = Layer.merge(
  Layer.succeed(SecureRandom.SecureRandom, gatewayCrypto),
  Digest.layerWebCrypto,
);

/** The calling module of a delegated call, decoded at the signing boundary. */
const decodeDelegatedActor = (actor: GatewayActorClaim) =>
  Schema.decodeUnknownEffect(GatewayActorClaimSchema, { onExcessProperty: 'error' })(actor).pipe(
    Effect.mapError((failureCause) => unavailable('principal', failureCause)),
  );

/** Version 3 is the only version that names a calling module; without one the subject's namespace decides. */
const assertionVersionOf = (
  principal: GatewayTrustedPrincipalContext,
  actor: GatewayActorClaim | undefined,
): number => {
  if (actor !== undefined) {
    return DELEGATED_GATEWAY_ASSERTION_VERSION;
  }
  return principal.authenticationNamespaceId === undefined
    ? GATEWAY_ASSERTION_VERSION
    : EXTERNAL_GATEWAY_ASSERTION_VERSION;
};

/** The route marker can enter signing only through the private route issuance wrapper. */
const decodeRouteScopedIssuance = Effect.fn('GatewayIssuer.decodeRouteScope')(function* decodeRouteScope<Principal>(
  input: IssueGatewayAssertionInput<Principal>,
  principal: GatewayTrustedPrincipalContext,
) {
  if (input.routeScope === undefined) {
    return Option.none<RegisteredGatewayRouteScope>();
  }
  if (
    input[routeScopedIssuance] !== true ||
    input.actor !== undefined ||
    input.workload !== undefined ||
    input.sourceValidity !== undefined
  ) {
    return yield* unavailable('principal');
  }
  const routeScope = yield* Schema.decodeUnknownEffect(RegisteredGatewayRouteScopeSchema, {
    onExcessProperty: 'error',
  })(input.routeScope).pipe(Effect.mapError((cause) => unavailable('principal', cause)));
  if (
    principal.authMethod !== 'api_key' ||
    principal.authenticationNamespaceId === undefined ||
    principal.tenantId !== routeScope.tenantId ||
    principal.principalId !== routeScope.principalId ||
    principal.legalEntityId !== routeScope.legalEntityId
  ) {
    return yield* unavailable('principal');
  }
  return Option.some(routeScope);
});

/**
 * An operation-restricted assertion is a Commerce portal customer's own version 2 assertion for one company and the
 * trusted Storefront, for the operation's audience only, and carries nothing else that widens or relays it.
 */
const decodeOperationRestriction = <Principal>(
  input: IssueGatewayAssertionInput<Principal>,
  principal: GatewayTrustedPrincipalContext,
) => {
  if (input.operation === undefined && input[operationRestrictedIssuance] !== true) {
    return Effect.succeed(Option.none<GatewayOperation>());
  }
  if (
    input.operation === undefined ||
    input[operationRestrictedIssuance] !== true ||
    input.audience !== INVITATION_ACCEPTANCE_GATEWAY_AUDIENCE ||
    input.actor !== undefined ||
    input.workload !== undefined ||
    input.routeScope !== undefined ||
    input.privacyDispatch !== undefined ||
    input.organizationGovernanceRead !== undefined ||
    input.sourceValidity !== undefined ||
    input[storefrontAccessTokenIssuance] === true ||
    principal.authMethod !== 'session' ||
    principal.authenticationNamespaceId === undefined ||
    principal.impersonatedByPrincipalId !== undefined ||
    principal.legalEntityId === undefined ||
    principal.trustedStorefrontId === undefined
  ) {
    return Effect.fail(unavailable('principal'));
  }
  return Effect.succeed(Option.some(input.operation));
};

const decodePrivacyDispatchIssuance = Effect.fn('GatewayIssuer.decodePrivacyDispatch')(
  function* decodePrivacyDispatchIssuance<Principal>(
    input: IssueGatewayAssertionInput<Principal>,
    principal: GatewayTrustedPrincipalContext,
  ) {
    if (input.privacyDispatch === undefined) {
      if (input[privacyDispatchIssuance] === true) {
        return yield* unavailable('principal');
      }
      return Option.none<RegisteredGatewayPrivacyDispatch>();
    }
    const metadata = yield* Schema.decodeUnknownEffect(RegisteredGatewayPrivacyDispatchSchema)(
      input.privacyDispatch,
    ).pipe(Effect.mapError((cause) => unavailable('principal', cause)));
    if (
      input[privacyDispatchIssuance] !== true ||
      input.actor === undefined ||
      input.sourceValidity !== undefined ||
      input.workload !== undefined ||
      input.routeScope !== undefined ||
      input.organizationGovernanceRead !== undefined
    ) {
      return yield* unavailable('principal');
    }
    if (
      (principal.authMethod !== 'session' && principal.authMethod !== 'api_key') ||
      principal.impersonatedByPrincipalId !== undefined ||
      principal.principalId !== metadata.principalId ||
      principal.tenantId !== metadata.tenantId ||
      principal.legalEntityId !== metadata.governanceLegalEntityId ||
      input.audience !== privacyDispatchOperationContract(metadata.operation, metadata.target).appId
    ) {
      return yield* unavailable('principal');
    }
    return Option.some(metadata);
  },
);

const finiteAssertionVersion = (
  principal: GatewayTrustedPrincipalContext,
  actor: GatewayActorClaim | undefined,
  workload: RegisteredGatewayWorkload | undefined,
  privacyDispatch: RegisteredGatewayPrivacyDispatch | undefined,
  organizationGovernanceRead: RegisteredGatewayOrganizationGovernanceRead | undefined,
) => {
  if (organizationGovernanceRead !== undefined) {
    return organizationGovernanceRead.target === undefined
      ? ORGANIZATION_GOVERNANCE_GATEWAY_ASSERTION_VERSION
      : VERSIONED_ORGANIZATION_GOVERNANCE_GATEWAY_ASSERTION_VERSION;
  }
  if (privacyDispatch !== undefined) {
    return privacyDispatch.target === undefined
      ? PRIVACY_DISPATCH_GATEWAY_ASSERTION_VERSION
      : VERSIONED_PRIVACY_DISPATCH_GATEWAY_ASSERTION_VERSION;
  }
  if (workload !== undefined) {
    return WORKLOAD_GATEWAY_ASSERTION_VERSION;
  }
  return assertionVersionOf(principal, actor);
};

const decodeOrganizationGovernanceIssuance = Effect.fn('GatewayIssuer.decodeOrganizationGovernance')(
  function* decodeOrganizationGovernanceIssuance<Principal>(
    input: IssueGatewayAssertionInput<Principal>,
    principal: GatewayTrustedPrincipalContext,
  ) {
    if (input.organizationGovernanceRead === undefined) {
      if (input[organizationGovernanceReadIssuance] === true) {
        return yield* unavailable('principal');
      }
      return Option.none<RegisteredGatewayOrganizationGovernanceRead>();
    }
    const metadata = yield* Schema.decodeUnknownEffect(RegisteredGatewayOrganizationGovernanceReadSchema)(
      input.organizationGovernanceRead,
    ).pipe(Effect.mapError((cause) => unavailable('principal', cause)));
    if (
      input[organizationGovernanceReadIssuance] !== true ||
      input.actor?.appId !== 'privacy' ||
      input.sourceValidity === undefined ||
      input.workload !== undefined ||
      input.routeScope !== undefined ||
      input.privacyDispatch !== undefined
    ) {
      return yield* unavailable('principal');
    }
    if (
      (principal.authMethod !== 'session' && principal.authMethod !== 'api_key') ||
      principal.authenticationNamespaceId === undefined ||
      principal.impersonatedByPrincipalId !== undefined ||
      principal.principalId !== metadata.principalId ||
      principal.tenantId !== metadata.tenantId ||
      principal.legalEntityId !== metadata.governanceLegalEntityId ||
      input.audience !== organizationGovernanceReadOperationContract(metadata.target).appId
    ) {
      return yield* unavailable('principal');
    }
    return Option.some(metadata);
  },
);

const validateProcessingIssuance = Effect.fn('GatewayIssuer.validateProcessingIssuance')(function* validate<Principal>(
  input: IssueGatewayAssertionInput<Principal>,
  workload: RegisteredGatewayWorkload | undefined,
) {
  if (
    (workload?.organizationProcessingRead !== undefined) !== (input[organizationProcessingReadIssuance] === true) ||
    (input[organizationProcessingReadIssuance] === true &&
      (input.audience !== SYMMY_INGRESS_AUDIENCE ||
        input.sourceValidity === undefined ||
        input.actor !== undefined ||
        input.routeScope !== undefined ||
        input.privacyDispatch !== undefined ||
        input.organizationGovernanceRead !== undefined))
  ) {
    return yield* unavailable('principal');
  }
  return yield* Effect.void;
});

/**
 * A storefront search read is the storefront edge's delegated read of Commerce Search for one Storefront Client, one
 * selling company and one Storefront, for at most `STOREFRONT_SEARCH_READ_TTL_SECONDS`, and carries nothing that widens
 * it. Only `issueStorefrontSearchReadGatewayContextAssertion` asks for one.
 */
const decodeStorefrontSearchRead = <Principal>(
  input: IssueGatewayAssertionInput<Principal>,
  principal: GatewayTrustedPrincipalContext,
) => {
  if (input[storefrontSearchReadIssuance] !== true) {
    return Effect.succeed(Option.none<typeof STOREFRONT_SEARCH_READ_USE>());
  }
  const validity = input.sourceValidity;
  if (
    input.audience !== STOREFRONT_SEARCH_READ_AUDIENCE ||
    input.actor?.appId !== STOREFRONT_API_AUDIENCE ||
    validity === undefined ||
    validity.expiresAt - validity.issuedAt > STOREFRONT_SEARCH_READ_TTL_SECONDS ||
    input.operation !== undefined ||
    input.workload !== undefined ||
    input.routeScope !== undefined ||
    input.privacyDispatch !== undefined ||
    input.organizationGovernanceRead !== undefined ||
    input[storefrontAccessTokenIssuance] === true ||
    principal.authMethod !== 'api_key' ||
    principal.legalEntityId === undefined ||
    principal.trustedStorefrontId === undefined
  ) {
    return Effect.fail(unavailable('principal'));
  }
  return Effect.succeed(Option.some(STOREFRONT_SEARCH_READ_USE));
};

const decodeIssuanceIdentity = Effect.fn('GatewayIssuer.decodeIdentity')(function* decodeIdentity<Principal>(
  input: IssueGatewayAssertionInput<Principal>,
) {
  const principal = yield* Schema.decodeUnknownEffect(GatewayTrustedPrincipalContextSchema, {
    onExcessProperty: 'error',
  })(input.principal).pipe(Effect.mapError((failureCause) => unavailable('principal', failureCause)));
  if (deniesSymmyAudience(input, principal)) {
    return yield* symmyAudienceForbidden();
  }
  if (deniesStorefrontAudience(input, principal)) {
    return yield* storefrontAudienceForbidden();
  }
  if (input.audience === 'storefront-address-consumer') {
    // Keep the retired audience reserved even if an old composition lists it.
    return yield* storefrontConsumerAudienceForbidden();
  }
  const routeScope = Option.getOrUndefined(yield* decodeRouteScopedIssuance(input, principal));
  const workload =
    input.workload === undefined
      ? undefined
      : yield* Schema.decodeUnknownEffect(RegisteredGatewayWorkloadSchema)(input.workload).pipe(
          Effect.mapError((cause) => unavailable('principal', cause)),
        );
  yield* validateProcessingIssuance(input, workload);
  const privacyDispatch = Option.getOrUndefined(yield* decodePrivacyDispatchIssuance(input, principal));
  const organizationGovernanceRead = Option.getOrUndefined(
    yield* decodeOrganizationGovernanceIssuance(input, principal),
  );
  if (
    (principal.authMethod === 'system' && workload === undefined) ||
    (workload !== undefined &&
      (principal.authMethod !== 'system' ||
        input.actor !== undefined ||
        (input.sourceValidity !== undefined && input[organizationProcessingReadIssuance] !== true) ||
        principal.authContextRef !== `job:${workload.jobKey}:run:${workload.runReference}`))
  ) {
    return yield* unavailable('principal');
  }
  const actor = input.actor === undefined ? undefined : yield* decodeDelegatedActor(input.actor);
  if (
    actor !== undefined &&
    (actor.principalId === principal.principalId ||
      (privacyDispatch === undefined &&
        organizationGovernanceRead === undefined &&
        principal.authenticationNamespaceId === undefined))
  ) {
    // A version 3 assertion names two different parties, and its subject must carry an explicit namespace.
    return yield* unavailable('principal');
  }
  const operation = Option.getOrUndefined(yield* decodeOperationRestriction(input, principal));
  const readUse = Option.getOrUndefined(yield* decodeStorefrontSearchRead(input, principal));
  return { actor, operation, organizationGovernanceRead, principal, privacyDispatch, readUse, routeScope, workload };
});

const issuanceWindow = (now: number, validity?: IssueGatewayAssertionInput['sourceValidity']) => {
  const issuedAt = validity?.issuedAt ?? now;
  const expiresAt = validity?.expiresAt ?? now + GATEWAY_ASSERTION_TTL_SECONDS;
  return Number.isSafeInteger(now) &&
    now >= 0 &&
    Number.isSafeInteger(issuedAt) &&
    Number.isSafeInteger(expiresAt) &&
    issuedAt <= now &&
    expiresAt > now &&
    (expiresAt - issuedAt === GATEWAY_ASSERTION_TTL_SECONDS ||
      (validity !== undefined && expiresAt - issuedAt <= STOREFRONT_SEARCH_READ_TTL_SECONDS))
    ? Effect.succeed({ expiresAt, issuedAt })
    : Effect.fail(unavailable('clock'));
};

/** The cached signing configuration and the imported private key, shared by every issuance of one Shell. */
const makeSigningKeys = Effect.fn('GatewayIssuer.makeSigningKeys')(function* signingKeys(
  loadConfig: GatewayIssuerLayerOptions['loadConfig'],
) {
  const configurationCache = yield* Cache.makeWith(
    (_key: 'configuration') =>
      loadConfig.pipe(Effect.mapError((failureCause) => unavailable('configuration', failureCause))),
    {
      capacity: 1,
      timeToLive: (exit, _key) => (Exit.isSuccess(exit) ? SIGNING_CONFIGURATION_REFRESH : '0 seconds'),
    },
  );
  const slot = yield* Ref.make<{
    readonly fingerprint: string;
    readonly key: CryptoKey;
  } | null>(null);
  const gate = yield* Semaphore.make(1);

  const loadSigningKey = (
    privateJwk: GatewayIssuerConfigValue['privateJwk'],
  ): Effect.Effect<CryptoKey, GatewayIssuerError> => {
    // Fingerprint all key material without retaining the private scalar separately.
    const fingerprint = Base64Url.encode(sha256(utf8ToBytes(`${privateJwk.kid}\n${privateJwk.x}\n${privateJwk.d}`)));
    return Semaphore.withPermits(
      gate,
      1,
    )(
      Effect.gen(function* loadSigningKeySlot() {
        const cached = yield* Ref.get(slot);
        if (cached?.fingerprint === fingerprint) {
          return cached.key;
        }
        const key = yield* fromPromise(
          importJWK.bind(undefined, privateJwk, 'EdDSA'),
          (failureCause) => unavailable('signing', failureCause),
          () => unavailable('signing', 'Private key import timed out'),
        );
        if (Predicate.isUint8Array(key)) {
          return yield* unavailable('signing', 'Private key import returned a symmetric key');
        }
        yield* Ref.set(slot, { fingerprint, key });
        return key;
      }),
    );
  };
  return { configurationCache, loadSigningKey };
});

/** One signing configuration and key per layer build, however many issuances share it. */
const sharedSigningKeys = (loadConfig: GatewayIssuerLayerOptions['loadConfig']) =>
  loadConfig.pipe(
    makeSigningKeys,
    Effect.cached,
    Effect.flatMap((keys) => keys),
  );

const makeGatewayIssuer = Effect.fn('GatewayIssuer.make')(function* gatewayIssuerService(
  options: GatewayIssuerLayerOptions,
) {
  const scopeGrantRegistrar = yield* GatewayScopeGrantRegistrar;
  const { configurationCache, loadSigningKey } = yield* sharedSigningKeys(options.loadConfig);

  const issue = Effect.fn('GatewayIssuer.issue')(function* issueGatewayAssertion<Principal, ReservationError = never>(
    input: IssueGatewayAssertionInput<Principal>,
    mint?: GatewayDelegatedMint<ReservationError>,
  ) {
    const { actor, operation, organizationGovernanceRead, principal, privacyDispatch, readUse, routeScope, workload } =
      yield* decodeIssuanceIdentity(input);
    const delegated = mint === undefined ? undefined : takeDelegatedMint(mint);
    if (mint !== undefined && delegated === undefined) {
      // Not a mint of the delegation authority, or one an issuance already took.
      return yield* unavailable('principal');
    }
    // A delegated mint signs under the admission its delegation was decided under; any other mint
    // loads its own trusted admission.
    const admission =
      delegated === undefined
        ? yield* options.loadAdmission.pipe(Effect.mapError((failureCause) => unavailable('audience', failureCause)))
        : delegated.admission;
    const targetBuildMarker = admission.audiences.get(input.audience);
    if (targetBuildMarker === undefined) {
      return yield* new GatewayIssuerErrorConstructor({
        code: 'gateway_audience_invalid',
        reason: 'The requested audience and document release are not in the current approved Application Composition',
        stage: 'audience',
      });
    }

    if (input.compositionRevision !== admission.revision) {
      return yield* new GatewayIssuerErrorConstructor({
        code: 'gateway_revision_unsupported',
        reason: 'The document release is no longer admitted. Reload to continue.',
        stage: 'audience',
      });
    }
    // A delegated mint answers a module caller, which calls the approved owner release at its own backend; a document
    // calls through the Shell's module-API relay. The receiving owner checks the signed revision and build either way.
    let apiBaseUrl: string | undefined = '/shell-super-app-api';
    if (input.audience !== 'shell-super-app') {
      apiBaseUrl =
        delegated === undefined
          ? moduleReleaseApiBaseUrl(input.audience, targetBuildMarker)
          : delegated.ownerApiBaseUrls.get(input.audience);
    }
    if (apiBaseUrl === undefined) {
      return yield* new GatewayIssuerErrorConstructor({
        code: 'gateway_audience_invalid',
        reason: 'The requested audience has no approved placement in the current Application Composition',
        stage: 'audience',
      });
    }

    const configuration = yield* Cache.get(configurationCache, 'configuration');
    const now = yield* options.currentTimeSeconds;
    const { expiresAt, issuedAt } = yield* issuanceWindow(now, input.sourceValidity);
    const jti = yield* options.generateJti;
    const preparedSigningMaterial: GatewaySigningMaterial = {
      issuer: configuration.issuer,
      key: yield* loadSigningKey(configuration.privateJwk),
      kid: configuration.privateJwk.kid,
    };
    const claimsBase = withOptionalProperty(
      withOptionalProperty(
        { compositionRevision: admission.revision },
        operation !== undefined,
        'operation',
        operation,
        {
          principal,
        },
      ),
      readUse !== undefined,
      'readUse',
      readUse,
      { targetBuildMarker },
    );
    const signer = new SignJWT(
      withOptionalProperty(
        withOptionalProperty(
          withOptionalProperty(
            withOptionalProperty(
              withOptionalProperty(
                input[storefrontAccessTokenIssuance] === true
                  ? { ...claimsBase, tokenUse: STOREFRONT_ACCESS_TOKEN_USE }
                  : claimsBase,
                organizationGovernanceRead !== undefined,
                'organizationGovernanceRead',
                organizationGovernanceRead,
                {},
              ),
              privacyDispatch !== undefined,
              'privacyDispatch',
              privacyDispatch,
              {},
            ),
            routeScope !== undefined,
            'routeScope',
            routeScope,
            {},
          ),
          workload !== undefined,
          'workload',
          workload,
          {},
        ),
        actor !== undefined,
        'act',
        actor,
        {
          ver: finiteAssertionVersion(principal, actor, workload, privacyDispatch, organizationGovernanceRead),
        },
      ),
    )
      .setProtectedHeader({
        alg: 'EdDSA',
        kid: preparedSigningMaterial.kid,
        typ: 'JWT',
      })
      .setIssuer(preparedSigningMaterial.issuer)
      .setAudience(input.audience)
      .setSubject(principal.principalId)
      .setIssuedAt(issuedAt)
      .setExpirationTime(expiresAt)
      .setJti(jti);

    // Every pre-sign step succeeded: the one exchange reservation of a delegated mint, then signing.
    if (delegated !== undefined) {
      yield* delegated.reserve;
    }
    const token = yield* fromPromise(
      signer.sign.bind(signer, preparedSigningMaterial.key),
      (failureCause) => unavailable('signing', failureCause),
      () => unavailable('signing', 'Assertion signing timed out'),
    );
    // Every audience goes through the registrar; it registers only audiences enrolled for gateway scope grants.
    // A failed registration fails issuance, so no unregistered assertion leaves the issuer.
    yield* scopeGrantRegistrar
      .register(
        withOptionalProperty(
          {
            assertion: Redacted.make(token),
            audience: input.audience,
          },
          (workload?.legalEntityId ?? principal.legalEntityId) !== undefined,
          'legalEntityId',
          workload?.legalEntityId ?? principal.legalEntityId,
          {
            expiresAtEpochSeconds: expiresAt,
            jti,
            principalId: principal.principalId,
            tenantId: principal.tenantId,
          },
        ),
      )
      .pipe(Effect.mapError((failureCause) => unavailable('scope_grant', failureCause)));

    const response = {
      apiBaseUrl,
      compositionRevision: admission.revision,
      expiresAt,
      token,
    };
    const machine =
      workload === undefined
        ? response
        : {
            ...response,
            machineContext: {
              authContextRef: principal.authContextRef,
              bindingIncarnation: workload.bindingIncarnation,
              principalId: principal.principalId,
            },
          };
    const result = workload?.recovery === undefined ? machine : { ...machine, recovery: workload.recovery };
    return yield* Schema.decodeUnknownEffect(
      delegated === undefined ? GatewayContextResponseSchema : GatewayDelegatedContextResponseSchema,
    )(result).pipe(Effect.mapError((cause) => unavailable('principal', cause)));
  });

  return {
    issue,
  } satisfies GatewayIssuerService;
});

export const makeGatewayIssuerLayer = (options: GatewayIssuerLayerOptions) =>
  Layer.effect(GatewayIssuer, makeGatewayIssuer(options));

export const GatewayIssuerLive = Layer.unwrap(
  ShellInstalledModuleCatalog.pipe(
    Effect.map((catalog) =>
      makeGatewayIssuerLayer({
        currentTimeSeconds: Clock.currentTimeMillis.pipe(Effect.map((milliseconds) => Math.floor(milliseconds / 1000))),
        generateJti: gatewayCrypto.uuidV4(),
        loadAdmission: catalog.load.pipe(Effect.map(admissionFieldsOf)),
        loadConfig: loadGatewayIssuerConfig(),
      }),
    ),
  ),
);

/**
 * Shell-private: a delegated mint, prepared and signed under the request-local admission its
 * delegation was decided under, reserving its exchange once immediately before signing.
 */
export const issueReservedGatewayContextAssertion = <Principal, ReservationError>(
  input: IssueGatewayAssertionInput<Principal>,
  delegation: GatewayDelegatedMint<ReservationError>,
): Effect.Effect<GatewayContextResponse, GatewayIssuerError | ReservationError, GatewayIssuer> =>
  GatewayIssuer.pipe(Effect.flatMap((issuer) => issuer.issue(input, delegation)));

/**
 * Shell-private: the storefront edge's delegated read of Commerce Search for its Storefront Client, accepted more than
 * once within its life (`STOREFRONT_SEARCH_READ_USE`). The delegation decided the subject and the interval.
 */
export const issueStorefrontSearchReadGatewayContextAssertion = <ReservationError>(
  input: Pick<
    IssueGatewayAssertionInput,
    'actor' | 'audience' | 'compositionRevision' | 'principal' | 'sourceValidity'
  >,
  delegation: GatewayDelegatedMint<ReservationError>,
): Effect.Effect<GatewayContextResponse, GatewayIssuerError | ReservationError, GatewayIssuer> =>
  issueReservedGatewayContextAssertion({ ...input, [storefrontSearchReadIssuance]: true }, delegation);

export const issueGatewayContextAssertion = Effect.fn('GatewayIssuer.issueGatewayContextAssertion')(
  function* issueGatewayContextAssertionEffect<Principal>(input: IssueGatewayAssertionInput<Principal>) {
    const gatewayIssuer = yield* GatewayIssuer;
    return yield* gatewayIssuer.issue(input);
  },
);

/**
 * Shell-private: a Commerce portal customer's assertion restricted to one owner operation (ADR-0034 amendment of
 * 8 December 2026). The caller has verified the session and the trusted Storefront; the company is not asked about.
 */
export const issueOperationRestrictedGatewayContextAssertion = Effect.fn(
  'GatewayIssuer.issueOperationRestrictedGatewayContextAssertion',
)(function* issueOperationRestricted<Principal>(
  input: Pick<IssueGatewayAssertionInput<Principal>, 'audience' | 'compositionRevision' | 'principal'> & {
    readonly operation: GatewayOperation;
  },
) {
  return yield* (yield* GatewayIssuer).issue({ ...input, [operationRestrictedIssuance]: true });
});

/** Shell-private: only the native evidence module's opaque witness may request finite human issuance. */
export const issuePrivacyDispatchGatewayContextAssertion = <ReservationError>(
  witness: AdmittedPrivacyDispatch,
  input: { readonly actor: GatewayActorClaim; readonly audience: string; readonly compositionRevision: string },
  delegation: GatewayDelegatedMint<ReservationError>,
): Effect.Effect<GatewayContextResponse, GatewayIssuerError | ReservationError, GatewayIssuer> =>
  Effect.suspend(() => {
    const admitted = readAdmittedPrivacyDispatch(witness);
    return admitted === undefined
      ? Effect.fail(unavailable('principal'))
      : issueReservedGatewayContextAssertion(
          {
            ...input,
            principal: admitted.principal,
            privacyDispatch: admitted.privacyDispatch,
            [privacyDispatchIssuance]: true,
          },
          delegation,
        );
  });

/** Shell-private: identity and validity come only from the complete current-human Read witness. */
export const issueOrganizationGovernanceReadGatewayContextAssertion = <ReservationError>(
  witness: AdmittedOrganizationGovernanceRead,
  input: { readonly actor: GatewayActorClaim; readonly audience: string; readonly compositionRevision: string },
  delegation: GatewayDelegatedMint<ReservationError>,
): Effect.Effect<GatewayContextResponse, GatewayIssuerError | ReservationError, GatewayIssuer> =>
  Effect.suspend(() => {
    const admitted = readAdmittedOrganizationGovernanceRead(witness);
    return admitted === undefined
      ? Effect.fail(unavailable('principal'))
      : issueReservedGatewayContextAssertion(
          {
            ...input,
            organizationGovernanceRead: admitted.organizationGovernanceRead,
            [organizationGovernanceReadIssuance]: true,
            principal: admitted.principal,
            sourceValidity: admitted.sourceValidity,
          },
          delegation,
        );
  });

/** Shell-private: the one-use witness is minted only after the exact native V4 conditional admission. */
export const issueOrganizationProcessingReadGatewayContextAssertion = <ReservationError>(
  witness: AdmittedOrganizationProcessingRead,
  delegation: GatewayDelegatedMint<ReservationError>,
): Effect.Effect<GatewayContextResponse, GatewayIssuerError | ReservationError, GatewayIssuer> =>
  Effect.suspend(() => {
    const admitted = takeAdmittedOrganizationProcessingRead(witness);
    return admitted === undefined
      ? Effect.fail(unavailable('principal'))
      : issueReservedGatewayContextAssertion(
          {
            audience: SYMMY_INGRESS_AUDIENCE,
            compositionRevision: admitted.compositionRevision,
            [organizationProcessingReadIssuance]: true,
            principal: admitted.principal,
            sourceValidity: admitted.sourceValidity,
            workload: admitted.workload,
          },
          delegation,
        );
  });

export const issueSymmyGatewayContextAssertion = Effect.fn('GatewayIssuer.issueSymmyGatewayContextAssertion')(
  function* issueSymmyGatewayContextAssertionEffect<Principal>({
    compositionRevision,
    principal,
    principalKind,
  }: Pick<IssueGatewayAssertionInput<Principal>, 'compositionRevision' | 'principal'> & {
    readonly principalKind: string;
  }) {
    if (principalKind !== 'integration') {
      return yield* symmyAudienceForbidden();
    }
    const gatewayIssuer = yield* GatewayIssuer;
    return yield* gatewayIssuer.issue({
      audience: SYMMY_INGRESS_AUDIENCE,
      compositionRevision,
      principal,
      [symmyIngressIssuance]: true,
    });
  },
);

/**
 * Shell-private: only the token endpoint calls this, after it authenticated the client secret and established the
 * client's Current binding. The principal names the one Selling Legal Entity and the trusted Storefront.
 */
export const issueStorefrontAccessTokenAssertion = Effect.fn('GatewayIssuer.issueStorefrontAccessToken')(
  function* issueStorefrontAccessToken<Principal>({
    compositionRevision,
    principal,
  }: Pick<IssueGatewayAssertionInput<Principal>, 'compositionRevision' | 'principal'>) {
    return yield* (yield* GatewayIssuer).issue({
      audience: STOREFRONT_API_AUDIENCE,
      compositionRevision,
      principal,
      [storefrontAccessTokenIssuance]: true,
    });
  },
);

/**
 * Shell-private route scope issuance: the proof owner supplies only its actual protected Read result.
 * The Symmy ingress marker is attached only for the Symmy audience; a Payment route scope never carries it.
 */
export const issueRouteScopedGatewayContextAssertion = Effect.fn('GatewayIssuer.issueRouteScoped')(
  function* issueRouteScoped(input: {
    readonly audience: string;
    readonly compositionRevision: string;
    readonly principal: GatewayTrustedPrincipalContext;
    readonly routeScope: RegisteredGatewayRouteScope;
  }) {
    const gatewayIssuer = yield* GatewayIssuer;
    return yield* gatewayIssuer.issue(
      input.audience === SYMMY_INGRESS_AUDIENCE
        ? { ...input, [routeScopedIssuance]: true, [symmyIngressIssuance]: true }
        : { ...input, [routeScopedIssuance]: true },
    );
  },
);
