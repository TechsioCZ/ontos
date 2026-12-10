import { Effect, Layer, Redacted, Schema } from 'effect';

import type { OwnConsentRefused } from '../../../shared/domain/own-consent-refused.ts';
import {
  ConsentSelfServiceAuthorizationError,
  TrustedPortalConsentAuthorityFactSchema,
} from '../../../shared/domain/privacy-consent-self-service.ts';
import type { ConsentSelfServiceAuthorityPorts } from '../../../shared/domain/privacy-consent-self-service.ts';
import {
  ConsentSelfServiceAuthority,
  consentSelfServiceAuthorityUnavailable,
} from '../../actions/consent-self-service.action.ts';
import type { OwnConsentSelfServiceAuthorityScope } from '../../actions/consent-self-service.action.ts';
import { requireStorefrontCustomer, sameParty } from '../../services/own-consent.service.ts';
import { OwnConsentAuthority, ownBindingEvidenceRef } from './own-consent-authority.service.ts';

/*
 * The deployed authority over a signed-in Retail customer's own Consent change (#332, #1412). The Action asks it only
 * for a request it built itself from the customer's own change; the general Self-Service paths, including a stated
 * CURRENT_PROFILE_BINDING request, stay unavailable. Customer Context states, for the requester's own Active binding to
 * the profile, that the binding holds `retail.consent.manage` and which Party the profile is; the Consent scope's
 * Subject must be a Data Subject of that Party. It gives and withdraws, and only for a customer a storefront signed in:
 * never an impersonation, support or other session.
 */

const consentPermission = 'retail.consent.manage';

const failure = (code: ConsentSelfServiceAuthorizationError['code'], reason: string, cause?: unknown) => {
  const error = new ConsentSelfServiceAuthorizationError({ code, reason });
  return cause === undefined ? error : Object.defineProperty(error, 'cause', { value: Redacted.make(cause) });
};
const unavailable = (cause?: unknown) =>
  failure('AUTHORITY_UNAVAILABLE', 'Current profile Consent authority cannot be verified', cause);
const conflict = (cause?: unknown) =>
  failure('AUTHORITY_CONFLICT', 'Profile Consent authority does not match the exact trusted Subject and scope', cause);
const fromOwnRefusal = (refusal: OwnConsentRefused) =>
  refusal.code === 'privacy_own_consent_denied'
    ? failure('MISSING_AUTHORITY', 'The current owner denies Consent management permission', refusal)
    : unavailable(refusal);

const isGiveOrWithdraw = (
  request: Parameters<ConsentSelfServiceAuthorityPorts['resolveCurrentRetailPortalProfileBinding']>[0]['request'],
) =>
  request.path.kind === 'CURRENT_PROFILE_BINDING' &&
  ((request.path.operation === 'CONSENT_WRITE' && request.decision === 'GRANTED') ||
    (request.path.operation === 'CONSENT_WITHDRAW' && request.decision === 'WITHDRAWN'));

const portsFor = (
  own: OwnConsentAuthority['Service'],
  { scope, subjects }: OwnConsentSelfServiceAuthorityScope,
): ConsentSelfServiceAuthorityPorts => ({
  ...consentSelfServiceAuthorityUnavailable.ports,
  resolveCurrentRetailPortalProfileBinding: Effect.fn('ConsentSelfServiceAuthority.resolveOwnProfile')(
    function* resolve({ principalRef, profileRef: profileId, request }) {
      if (!isGiveOrWithdraw(request)) {
        return yield* unavailable();
      }
      if (principalRef.principalId !== scope.principalId || principalRef.tenantId !== scope.tenantId) {
        return yield* conflict();
      }
      const customer = yield* requireStorefrontCustomer(scope).pipe(Effect.mapError(conflict));
      const binding = yield* own.observeBinding(scope, profileId).pipe(Effect.mapError(fromOwnRefusal));
      const { privacySubjectRef } = request.scope;
      const records = yield* subjects
        .listPartySubjects(customer.tenantId, customer.legalEntityId, binding.partyRef.resourceId)
        .pipe(Effect.mapError(unavailable));
      const matching = records.filter(
        ({ subject, subjectRef }) =>
          subject.kind === 'DATA_SUBJECT' &&
          sameParty(subject.partyRef, binding.partyRef) &&
          subjectRef.moduleId === privacySubjectRef.moduleId &&
          subjectRef.resourceType === privacySubjectRef.resourceType &&
          subjectRef.resourceId === privacySubjectRef.resourceId &&
          subjectRef.tenantId === privacySubjectRef.tenantId,
      );
      const [record] = matching;
      if (matching.length !== 1 || record === undefined) {
        return yield* conflict();
      }
      return yield* Schema.decodeUnknownEffect(TrustedPortalConsentAuthorityFactSchema)({
        actorPrincipalRef: principalRef,
        authorizedScope: request.scope,
        binding: {
          bindingRef: binding.bindingRef.resourceId,
          principalRef,
          profileRef: { ...binding.profileRef, kind: 'RETAIL' },
          state: 'ACTIVE',
        },
        bindingFreshness: binding.freshness,
        evidenceRefs: [
          ...new Set([binding.bindingRef.resourceId, binding.enrollmentEvidenceRef, ownBindingEvidenceRef(binding)]),
        ],
        kind: 'CURRENT_PROFILE_BINDING',
        operation: request.path.operation,
        operationRef: request.path.operationRef,
        permissionFreshness: binding.freshness,
        permissions: [consentPermission],
        scopeRef: request.scope.scopeRef,
        status: 'CURRENT',
        subjectRef: record.subjectRef,
      }).pipe(Effect.mapError(unavailable));
    },
  ),
});

/**
 * The deployed Consent Self-Service authority: give and withdraw on the customer's own current profile binding, for an
 * own change only. Every stated request keeps the unavailable authority.
 */
export const ConsentSelfServiceAuthorityLive = Layer.effect(
  ConsentSelfServiceAuthority,
  OwnConsentAuthority.pipe(
    Effect.map((own) => ({
      forOwnScope: (input: OwnConsentSelfServiceAuthorityScope) => portsFor(own, input),
      ports: consentSelfServiceAuthorityUnavailable.ports,
    })),
  ),
);
