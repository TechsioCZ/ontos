import { executeRetailConsentBindingWithAuthorization } from '@app/commerce-customer-context/api/retail-consent-binding/client';
import type { OperationalScope } from '@app/core-runtime';
import { Effect, Match, Redacted } from 'effect';

import type { PrivacySubjectOwnerEvidence } from '../../../shared/domain/privacy-subject.ts';

/*
 * The one Commerce answer Privacy needs before Consent management or a Notice acknowledgement: the caller's own
 * binding while it may manage Consent, and the Party of that profile. It discloses no other profile data and needs no
 * right to read the profile.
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

/** Every part of the owner's answer is held to the trusted scope, and to the Party where the caller stated one. */
const verified = <Failure>(
  binding: ConsentBinding,
  {
    partyRef,
    profileId,
  }: { readonly partyRef: PrivacySubjectOwnerEvidence['partyRef'] | undefined; readonly profileId: string },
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
    binding.partyRef.tenantId === scope.tenantId &&
    (partyRef === undefined || partyRef.resourceId === binding.partyRef.resourceId) &&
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
  readonly failures: ConsentBindingFailures<Failure>;
  readonly scope: OperationalScope;
}

/**
 * One fresh observation with a fresh credential: the owner decides the Consent permission each time. Without a Party
 * the owner answers the Party of the profile.
 */
export const observeConsentBinding = Effect.fn('CommerceConsentBinding.observe')(function* observe<Failure>(
  authority: ConsentBindingAuthority<Failure>,
  partyRef: PrivacySubjectOwnerEvidence['partyRef'] | undefined,
  profileId: string,
) {
  const { failures, scope } = authority;
  const transport = yield* authority.acquire(scope);
  const profileRef = {
    moduleId: 'commerce.customer-context' as const,
    resourceId: profileId,
    resourceType: 'commerce.customer-context.retail-customer-profile' as const,
    tenantId: scope.tenantId,
  };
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
  return yield* verified(binding, { partyRef, profileId }, scope, failures);
});
