import type { TrustedPrincipalContext } from '@app/core-runtime/actions/principal-context';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import type { RegisteredGatewayWorkload } from '@app/core-runtime/auth/system-principal-context-provenance';
import {
  STOREFRONT_ACCESS_TOKEN_USE,
  STOREFRONT_API_AUDIENCE,
  decodeGatewayContextProtectedHeader,
  decodeSupportedGatewayContextClaims,
} from '@app/shared-contracts';
import type { SupportedGatewayContextClaims } from '@app/shared-contracts';
import { Effect, Option, Redacted, Schema } from 'effect';
import { jwtVerify } from 'jose';

import type { RevalidatedSubjectContext } from './external-identity/delegated-session.ts';
import { validateDelegationAuthentication } from './gateway-delegation-authentication.service.ts';
import { GatewayDelegationError, delegationForbidden, delegationUnavailable } from './gateway-delegation-errors.ts';
import { isExternalSessionSubject } from './gateway-delegation-external-session.ts';
import { bindingAttestsSource } from './gateway-delegation-policy.ts';
import type { GatewayModuleBinding } from './gateway-delegation-policy.ts';
import { GatewayDelegationVerification } from './gateway-delegation-verification.ts';
import { optionalStorefrontClientAdmission } from './storefront-client/admission.ts';

/** Only scalar facts and the finite nested restrictions cross this private evidence boundary. */
export const snapshotRegisteredGatewayWorkload = (workload: RegisteredGatewayWorkload): RegisteredGatewayWorkload => {
  const snapshot = { ...workload };
  if (workload.invitationHandoff !== undefined) {
    snapshot.invitationHandoff = Object.freeze({ ...workload.invitationHandoff });
  }
  if (workload.organizationProcessingRead !== undefined) {
    snapshot.organizationProcessingRead = Object.freeze({ ...workload.organizationProcessingRead });
  }
  if (workload.recovery !== undefined) {
    snapshot.recovery = Object.freeze({ ...workload.recovery });
  }
  return Object.freeze(snapshot);
};

interface VerifiedAssertionEvidence {
  readonly compositionRevision: string;
  readonly principal: TrustedPrincipalContext;
  readonly providerKeyId: string;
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
    this.#evidence =
      key === mintKey
        ? Object.freeze({
            ...evidence,
            principal: Object.freeze({ ...evidence.principal }),
            sourceValidity: Object.freeze({ ...evidence.sourceValidity }),
            workload:
              evidence.workload === undefined ? undefined : snapshotRegisteredGatewayWorkload(evidence.workload),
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

interface ModuleSourceAssertionInput {
  readonly assertion: Redacted.Redacted;
  readonly binding: GatewayModuleBinding;
  readonly currentDate: Date;
  readonly now: number;
  readonly requestedCompositionRevision: string;
}

/** The claims a calling module's assertion was signed with: signature, audience, lifetime and attested release. */
export const verifyModuleSourceAssertion = Effect.fn('GatewayDelegation.verifySourceAssertion')(
  function* verifySourceAssertion(input: ModuleSourceAssertionInput) {
    const verification = yield* GatewayDelegationVerification;
    const configuration = yield* verification.load;
    const verified = yield* Effect.tryPromise({
      catch: (cause) => new GatewayDelegationError({ cause, code: 'authentication_required' }),
      try: jwtVerify.bind(undefined, Redacted.value(input.assertion), configuration.keys, {
        algorithms: ['EdDSA'],
        audience: input.binding.sourceAppId,
        clockTolerance: 0,
        currentDate: input.currentDate,
        issuer: configuration.issuer,
      }),
    }).pipe(Effect.timeoutOrElse({ duration: '5 seconds', orElse: () => Effect.fail(delegationUnavailable()) }));
    yield* decodeGatewayContextProtectedHeader(verified.protectedHeader).pipe(Effect.mapError(delegationForbidden));
    const source = yield* decodeSupportedGatewayContextClaims(verified.payload).pipe(
      Effect.mapError(delegationForbidden),
    );
    if (
      source.iat > input.now ||
      source.exp <= input.now ||
      !bindingAttestsSource(input.binding, source, input.requestedCompositionRevision)
    ) {
      return yield* delegationForbidden();
    }
    if ('privacyDispatch' in source || 'organizationGovernanceRead' in source) {
      return yield* delegationForbidden();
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
      return yield* delegationForbidden();
    }
    const admission = yield* optionalStorefrontClientAdmission;
    if (Option.isNone(admission)) {
      return yield* delegationUnavailable();
    }
    yield* admission.value.requireCurrentAccessToken(source.principal, now).pipe(
      Effect.catchTags({
        StorefrontClientRefused: (cause) =>
          Effect.fail(
            new GatewayDelegationError({
              cause,
              code: cause.reason === 'credential' ? 'authentication_required' : 'forbidden',
            }),
          ),
        StorefrontClientUnavailable: (cause) => cause.pipe(delegationUnavailable, Effect.fail),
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
  Effect.Services<ReturnType<typeof validateDelegationAuthentication>>
>;

/** Verifies a live request's subject assertion exactly as its source module issued it, then rechecks its authentication. */
export const admitAssertionSubject = Effect.fn('GatewayDelegation.admitAssertion')(function* admitAssertionSubject(
  input: ModuleSourceAssertionInput & {
    /** Only live delegation supplies it; without it an external session is refused like any session not Shell's. */
    readonly externalSession?: ExternalSessionAdmission;
    readonly registeredWorkload?: boolean;
  },
) {
  const source = yield* verifyModuleSourceAssertion(input);
  // An assertion restricted to one owner operation (ADR-0034 amendment of 8 December 2026) is never a delegation subject.
  if ('operation' in source && source.operation !== undefined) {
    return yield* delegationForbidden();
  }
  let revalidatedContext: RevalidatedSubjectContext | undefined;
  if (source.ver === 4) {
    if (input.registeredWorkload !== true) {
      return yield* delegationForbidden();
    }
  } else {
    if (input.registeredWorkload === true) {
      return yield* delegationForbidden();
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
    scopePrincipal: trustVerifiedGatewayPrincipalContext(principal, source.compositionRevision, {
      assertion: input.assertion,
      audience: input.binding.sourceAppId,
    }),
    sourceAppId: source.aud,
    sourceBuildMarker: source.targetBuildMarker,
    sourceKey: source.jti,
    sourceValidity: Object.freeze({ expiresAt: source.exp, issuedAt: source.iat }),
    workload: source.ver === 4 ? snapshotRegisteredGatewayWorkload(source.workload) : undefined,
  };
  return {
    ...evidence,
    revalidatedContext,
    verifiedAssertion: new VerifiedGatewayAssertionValue(mintKey, evidence),
  };
});
