import type { TrustedPrincipalContext } from '@app/core-runtime/actions/principal-context';
import {
  freezeRegisteredGatewayWorkload,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import type {
  RegisteredGatewayWorkload,
  RegisteredGatewayRouteScope,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { localCrypto } from '@app/core-runtime/crypto/local-crypto';
import {
  EXTERNAL_GATEWAY_ASSERTION_VERSION,
  DELEGATED_GATEWAY_ASSERTION_VERSION,
  NATIVE_ROUTE_READ_GATEWAY_ASSERTION_VERSION,
  DELEGATED_NATIVE_ROUTE_READ_GATEWAY_ASSERTION_VERSION,
  STOREFRONT_ACCESS_TOKEN_USE,
  STOREFRONT_API_AUDIENCE,
  decodeGatewayContextProtectedHeader,
  decodeSupportedGatewayContextClaims,
} from '@app/shared-contracts';
import type { GatewayActorClaim, SupportedGatewayContextClaims } from '@app/shared-contracts';
import { Effect, Option, Redacted, Schema } from 'effect';
import { errors, jwtVerify } from 'jose';

import type { RevalidatedSubjectContext } from './external-identity/delegated-session.ts';
import { validateDelegationAuthentication } from './gateway-delegation-authentication.service.ts';
import { GatewayDelegationError, delegationForbidden, delegationUnavailable } from './gateway-delegation-errors.ts';
import { GatewayIssuer } from './gateway-issuer-service.ts';
import { isExternalSessionSubject } from './gateway-delegation-external-session.ts';
import { bindingAttestsSource } from './gateway-delegation-policy.ts';
import type { GatewayModuleBinding } from './gateway-delegation-policy.ts';
import type { ModuleCredentialEnrolmentSource } from './module-credential-enrolment.service.ts';
import { GatewayDelegationVerification } from './gateway-delegation-verification.ts';
import { optionalStorefrontClientAdmission } from './storefront-client/admission.ts';

interface VerifiedAssertionEvidence {
  readonly compositionRevision: string;
  readonly principal: TrustedPrincipalContext;
  readonly providerKeyId: string;
  readonly routeScope: RegisteredGatewayRouteScope | undefined;
  readonly sourceActor: GatewayActorClaim | undefined;
  readonly sourceAppId: string;
  readonly sourceBuildMarker: string;
  readonly sourceKey: string;
  readonly sourceValidity: { readonly expiresAt: number; readonly issuedAt: number };
  readonly workload: RegisteredGatewayWorkload | undefined;
}
const mintKey = Object.freeze({ kind: 'verified_gateway_assertion' });
class VerifiedGatewayAssertionValue {
  readonly #evidence: VerifiedAssertionEvidence | undefined;
  constructor(key: typeof mintKey, evidence: VerifiedAssertionEvidence) {
    const routeScope =
      evidence.routeScope === undefined
        ? undefined
        : {
            ...evidence.routeScope,
            operations: Object.freeze(
              evidence.routeScope.operations.map((operation) => Object.freeze({ ...operation })),
            ),
          };
    if (routeScope?.nativeReadReceiver !== undefined) {
      routeScope.nativeReadReceiver = Object.freeze({ ...routeScope.nativeReadReceiver });
    }
    this.#evidence =
      key === mintKey
        ? Object.freeze({
            ...evidence,
            principal: Object.freeze({ ...evidence.principal }),
            routeScope: routeScope === undefined ? undefined : Object.freeze(routeScope),
            sourceActor: evidence.sourceActor === undefined ? undefined : Object.freeze({ ...evidence.sourceActor }),
            sourceValidity: Object.freeze({ ...evidence.sourceValidity }),
            workload: evidence.workload === undefined ? undefined : freezeRegisteredGatewayWorkload(evidence.workload),
          })
        : undefined;
    Object.freeze(this);
  }
  static read(witness: VerifiedGatewayAssertionValue): VerifiedAssertionEvidence | undefined {
    return #evidence in witness ? witness.#evidence : undefined;
  }
}
export type VerifiedGatewayAssertion = VerifiedGatewayAssertionValue;
const witnessSchema = Schema.instanceOf(VerifiedGatewayAssertionValue);
/** Copies and raw claim objects cannot stand in for official verified assertion evidence. */
export const readVerifiedGatewayAssertion = (
  witness: VerifiedGatewayAssertion,
): VerifiedAssertionEvidence | undefined =>
  Schema.is(witnessSchema)(witness) ? VerifiedGatewayAssertionValue.read(witness) : undefined;

/** The clock every assertion is issued on, for judging the time of one the Shell is shown. */
export const gatewayNow = GatewayIssuer.pipe(
  Effect.flatMap((issuer) => issuer.now()),
  Effect.mapError(delegationUnavailable('subject_authentication_unavailable')),
);

interface ModuleSourceAssertionInput {
  readonly assertion: Redacted.Redacted;
  readonly binding: GatewayModuleBinding;
  readonly currentDate: Date;
  readonly now: number;
  readonly requestedCompositionRevision: string;
}

const expiredAssertionSchema = Schema.instanceOf(errors.JWTExpired);

/**
 * The claims a calling module's assertion was signed with: signature, audience, lifetime and attested release. One that
 * only ran out is the caller's ended authentication, never a failed verification: jose judges its time last.
 */
export const verifyModuleSourceAssertion = Effect.fn('GatewayDelegation.verifySourceAssertion')(
  function* verifySourceAssertion(input: ModuleSourceAssertionInput) {
    const verification = yield* GatewayDelegationVerification;
    const configuration = yield* verification.load;
    const verified = yield* localCrypto({
      catch: (cause) =>
        new GatewayDelegationError({
          cause,
          code: 'authentication_required',
          reason: Schema.is(expiredAssertionSchema)(cause)
            ? 'subject_authentication_ended'
            : 'subject_assertion_unverified',
        }),
      try: jwtVerify.bind(undefined, Redacted.value(input.assertion), configuration.keys, {
        algorithms: ['EdDSA'],
        audience: input.binding.sourceAppId,
        clockTolerance: 0,
        currentDate: input.currentDate,
        issuer: configuration.issuer,
      }),
    });
    yield* decodeGatewayContextProtectedHeader(verified.protectedHeader).pipe(
      Effect.mapError(delegationForbidden('subject_assertion_malformed')),
    );
    const source = yield* decodeSupportedGatewayContextClaims(verified.payload).pipe(
      Effect.mapError(delegationForbidden('subject_assertion_malformed')),
    );
    if (
      source.iat > input.now ||
      source.exp <= input.now ||
      !bindingAttestsSource(input.binding, source, input.requestedCompositionRevision)
    ) {
      return yield* delegationForbidden('subject_assertion_not_attested')();
    }
    if ('privacyDispatch' in source || 'organizationGovernanceRead' in source) {
      return yield* delegationForbidden('subject_assertion_finite')();
    }
    return source;
  },
);

/**
 * An assertion of the storefront edge audience is an application identity only as the token endpoint issued it, and
 * only while its credential and client are still Current. Shell applies this wherever the edge presents the token.
 */
export const admitStorefrontAccessToken = Effect.fn('GatewayDelegation.admitStorefrontAccessToken')(
  function* admitStorefrontAccessToken(source: SupportedGatewayContextClaims, now: number) {
    if (source.aud !== STOREFRONT_API_AUDIENCE || source.ver !== 2 || source.tokenUse !== STOREFRONT_ACCESS_TOKEN_USE) {
      return yield* delegationForbidden('subject_assertion_kind_mismatch')();
    }
    const admission = yield* optionalStorefrontClientAdmission;
    if (Option.isNone(admission)) {
      return yield* delegationUnavailable('subject_authentication_unavailable')();
    }
    yield* admission.value.requireCurrentAccessToken(source.principal, now).pipe(
      Effect.catchTags({
        StorefrontClientRefused: (cause) =>
          Effect.fail(
            cause.reason === 'credential'
              ? new GatewayDelegationError({
                  cause,
                  code: 'authentication_required',
                  reason: 'subject_authentication_ended',
                })
              : delegationForbidden('subject_not_delegable')(cause),
          ),
        StorefrontClientUnavailable: (cause) =>
          cause.pipe(delegationUnavailable('subject_authentication_unavailable'), Effect.fail),
      }),
    );
    return source.principal;
  },
);

/** Rechecks a session Shell does not own, and answers what its scope may be resolved with. */
type ExternalSessionAdmission = (
  source: SupportedGatewayContextClaims,
) => Effect.Effect<
  RevalidatedSubjectContext,
  GatewayDelegationError,
  Effect.Services<ReturnType<typeof validateDelegationAuthentication>> | ModuleCredentialEnrolmentSource
>;

const sourceRouteEvidence = (source: SupportedGatewayContextClaims) => {
  if (source.ver === DELEGATED_GATEWAY_ASSERTION_VERSION && source.membershipAdmission !== undefined) {
    return { routeScope: source.membershipAdmission, sourceActor: source.act };
  }
  return {
    routeScope:
      source.ver === EXTERNAL_GATEWAY_ASSERTION_VERSION ||
      source.ver === NATIVE_ROUTE_READ_GATEWAY_ASSERTION_VERSION ||
      source.ver === DELEGATED_NATIVE_ROUTE_READ_GATEWAY_ASSERTION_VERSION
        ? source.routeScope
        : undefined,
    sourceActor: source.ver === DELEGATED_NATIVE_ROUTE_READ_GATEWAY_ASSERTION_VERSION ? source.act : undefined,
  };
};

/** Verifies a live request's subject assertion exactly as its source module issued it, then rechecks its authentication. */
export const admitAssertionSubject = Effect.fn('GatewayDelegation.admitAssertion')(function* admitAssertionSubject(
  input: ModuleSourceAssertionInput & {
    /** Only live delegation supplies it; without it an external session is refused like any session not Shell's. */
    readonly externalSession?: ExternalSessionAdmission;
    readonly nativeRouteRead?: boolean;
    readonly registeredWorkload?: boolean;
  },
) {
  const source = yield* verifyModuleSourceAssertion(input);
  // An assertion restricted to one owner operation (ADR-0034 amendment of 8 December 2026) is never a delegation subject.
  if ('operation' in source && source.operation !== undefined) {
    return yield* delegationForbidden('subject_assertion_finite')();
  }
  if (
    source.ver === DELEGATED_GATEWAY_ASSERTION_VERSION &&
    source.membershipAdmission !== undefined &&
    input.nativeRouteRead !== true
  ) {
    return yield* delegationForbidden('subject_assertion_finite')();
  }
  let revalidatedContext: RevalidatedSubjectContext | undefined;
  if (
    source.ver === NATIVE_ROUTE_READ_GATEWAY_ASSERTION_VERSION ||
    source.ver === DELEGATED_NATIVE_ROUTE_READ_GATEWAY_ASSERTION_VERSION
  ) {
    if (input.nativeRouteRead !== true || input.registeredWorkload === true) {
      return yield* delegationForbidden('subject_assertion_kind_mismatch')();
    }
    // The dedicated native handoff rechecks the signed receiver and original binding, never API-key fiction.
  } else if (source.ver === 4) {
    if (input.registeredWorkload !== true) {
      return yield* delegationForbidden('subject_assertion_kind_mismatch')();
    }
  } else {
    if (input.registeredWorkload === true) {
      return yield* delegationForbidden('subject_assertion_kind_mismatch')();
    }
    if (source.aud === STOREFRONT_API_AUDIENCE) {
      yield* admitStorefrontAccessToken(source, input.now);
    } else if (input.externalSession !== undefined && isExternalSessionSubject(source.principal)) {
      revalidatedContext = yield* input.externalSession(source);
    } else {
      yield* validateDelegationAuthentication(source.principal, input.now);
    }
  }
  const principal = Object.freeze({ ...source.principal });
  const evidence = {
    compositionRevision: source.compositionRevision,
    expiresAtEpochSeconds: source.exp,
    principal,
    providerKeyId: input.binding.providerKeyId,
    ...sourceRouteEvidence(source),
    scopePrincipal: trustVerifiedGatewayPrincipalContext(principal, source.compositionRevision, {
      assertion: input.assertion,
      audience: input.binding.sourceAppId,
    }),
    sourceAppId: source.aud,
    sourceBuildMarker: source.targetBuildMarker,
    sourceKey: source.jti,
    sourceValidity: Object.freeze({ expiresAt: source.exp, issuedAt: source.iat }),
    workload: source.ver === 4 ? freezeRegisteredGatewayWorkload(source.workload) : undefined,
  };
  return {
    ...evidence,
    revalidatedContext,
    verifiedAssertion: new VerifiedGatewayAssertionValue(mintKey, evidence),
  };
});
