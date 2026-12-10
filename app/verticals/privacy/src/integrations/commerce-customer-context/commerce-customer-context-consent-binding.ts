import { executeRetailConsentBindingWithAuthorization } from '@app/commerce-customer-context/api/retail-consent-binding/client';
import type { OperationalScope } from '@app/core-runtime';
import { Effect, Match, Redacted } from 'effect';

import type { PrivacySubjectOwnerEvidence } from '../../../shared/domain/privacy-subject.ts';

/*
 * The one Commerce answer Privacy needs before Consent management or a Notice acknowledgement: the caller's own
 * binding while it may manage Consent. It discloses no profile data and needs no right to read the profile.
 */

export type ConsentBinding = Effect.Success<ReturnType<typeof executeRetailConsentBindingWithAuthorization>>;

interface ConsentBindingFailures<Failure> {
  readonly conflict: () => Failure;
  /** The owner definitely refuses Consent management. */
  readonly denied: () => Failure;
  readonly unavailable: (cause?: unknown) => Failure;
}

export const sameConsentBinding = (left: ConsentBinding, right: ConsentBinding): boolean =>
  left.bindingRef.resourceId === right.bindingRef.resourceId &&
  left.bindingRevision === right.bindingRevision &&
  left.enrollmentEvidenceRef === right.enrollmentEvidenceRef;

/** Every part of the owner's answer is held to the trusted scope. */
const verified = <Failure>(
  binding: ConsentBinding,
  profileId: string,
  scope: OperationalScope,
  failures: ConsentBindingFailures<Failure>,
): Effect.Effect<ConsentBinding, Failure> => {
  const { freshness, principalRef, profileRef, sellingLegalEntityRef } = binding;
  if (
    freshness.status !== 'CURRENT' ||
    freshness.sourceModuleId !== 'commerce.customer-context' ||
    freshness.revision !== String(binding.bindingRevision)
  ) {
    return Effect.fail(failures.unavailable());
  }
  return profileRef.resourceId === profileId &&
    profileRef.tenantId === scope.tenantId &&
    binding.bindingRef.tenantId === scope.tenantId &&
    principalRef.resourceId === scope.principalId &&
    principalRef.tenantId === scope.tenantId &&
    sellingLegalEntityRef.resourceId === scope.legalEntityId &&
    sellingLegalEntityRef.tenantId === scope.tenantId
    ? Effect.succeed(binding)
    : Effect.fail(failures.conflict());
};

interface ConsentBindingAuthority<Failure> {
  readonly acquire: (scope: OperationalScope) => Effect.Effect<
    {
      readonly authorization: Redacted.Redacted;
      readonly baseUrl: string;
      readonly compositionRevision: string;
    },
    Failure
  >;
  /** A prepared caller pins the owner release its later transaction expects. */
  readonly compositionRevision?: string | undefined;
  readonly failures: ConsentBindingFailures<Failure>;
  readonly scope: OperationalScope;
}

/**
 * One fresh observation with a fresh credential: the owner decides the Consent permission each time. With a Party the
 * owner confirms the profile is that Party's; without one it names the profile's Party.
 */
export const observeConsentBinding = Effect.fn('CommerceConsentBinding.observe')(function* observe<Failure>(
  authority: ConsentBindingAuthority<Failure>,
  partyRef: PrivacySubjectOwnerEvidence['partyRef'] | undefined,
  profileId: string,
) {
  const { failures, scope } = authority;
  const transport = yield* authority.acquire(scope);
  // Each observation acquires a fresh transport; a prepared revision must still be the one it targets.
  if (authority.compositionRevision !== undefined && transport.compositionRevision !== authority.compositionRevision) {
    return yield* Effect.fail(failures.unavailable());
  }
  const profileRef = {
    moduleId: 'commerce.customer-context',
    resourceId: profileId,
    resourceType: 'commerce.customer-context.retail-customer-profile',
    tenantId: scope.tenantId,
  } as const;
  const binding = yield* executeRetailConsentBindingWithAuthorization(
    partyRef === undefined ? { profileRef } : { partyRef, profileRef },
    Redacted.value(transport.authorization),
    scope.correlationId,
    { baseUrl: transport.baseUrl, compositionRevision: transport.compositionRevision },
  ).pipe(
    Effect.mapError((failure) =>
      Match.value(failure).pipe(
        Match.tag('RetailConsentBindingForbiddenProblem', failures.denied),
        Match.tag('RetailConsentBindingNotFoundProblem', failures.conflict),
        Match.orElse(failures.unavailable),
      ),
    ),
  );
  if (
    binding.partyRef.tenantId !== scope.tenantId ||
    (partyRef !== undefined && binding.partyRef.resourceId !== partyRef.resourceId)
  ) {
    return yield* Effect.fail(failures.conflict());
  }
  return yield* verified(binding, profileId, scope, failures);
});
