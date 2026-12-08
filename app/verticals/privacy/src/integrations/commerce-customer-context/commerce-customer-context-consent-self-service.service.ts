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
import type { ConsentSelfServiceAuthorityScope } from '../../actions/consent-self-service.action.ts';
import { OwnConsentAuthority } from './own-consent-authority.service.ts';

/*
 * The deployed authority over a Retail customer's Consent change on the CURRENT_PROFILE_BINDING path (#332, #1412).
 * Customer Context states, for the requester's own Active binding to the profile, that the binding holds
 * `retail.consent.manage` and which Party the profile is; the Consent scope's Subject must be a Data Subject of that
 * Party. It gives and withdraws; reading, operation-scoped and support-assisted paths stay unavailable, and so does any
 * impersonation or support session.
 */

const consentPermission = 'retail.consent.manage';

const failure = (code: ConsentSelfServiceAuthorizationError['code'], reason: string, cause?: unknown) => {
  const error = new ConsentSelfServiceAuthorizationError({ code, reason });
  return cause === undefined ? error : Object.defineProperty(error, 'cause', { value: Redacted.make(cause) });
};
const unavailable = (cause?: unknown) =>
  failure('AUTHORITY_UNAVAILABLE', 'Current profile Consent authority cannot be verified', cause);
const conflict = () =>
  failure('AUTHORITY_CONFLICT', 'Profile Consent authority does not match the exact trusted Subject and scope');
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
  { scope, subjects }: ConsentSelfServiceAuthorityScope,
): ConsentSelfServiceAuthorityPorts => ({
  ...consentSelfServiceAuthorityUnavailable.ports,
  resolveCurrentRetailPortalProfileBinding: Effect.fn('ConsentSelfServiceAuthority.resolveProfile')(function* resolve({
    principalRef,
    profileRef: profileId,
    request,
  }) {
    if (!isGiveOrWithdraw(request)) {
      return yield* unavailable();
    }
    const { legalEntityId } = scope;
    if (
      legalEntityId === undefined ||
      principalRef.principalId !== scope.principalId ||
      principalRef.tenantId !== scope.tenantId ||
      scope.authBindingId === undefined ||
      scope.authContextRef === undefined ||
      scope.authenticationNamespaceId === undefined ||
      scope.authMethod !== 'session' ||
      scope.impersonatedByPrincipalId !== undefined
    ) {
      return yield* conflict();
    }
    const { privacySubjectRef } = request.scope;
    const records = yield* subjects.listSubjects(scope.tenantId, legalEntityId).pipe(Effect.mapError(unavailable));
    const matching = records.filter(
      ({ subjectRef }) =>
        subjectRef.moduleId === privacySubjectRef.moduleId &&
        subjectRef.resourceType === privacySubjectRef.resourceType &&
        subjectRef.resourceId === privacySubjectRef.resourceId &&
        subjectRef.tenantId === privacySubjectRef.tenantId,
    );
    const [record] = matching;
    if (matching.length !== 1 || record?.subject.kind !== 'DATA_SUBJECT') {
      return yield* conflict();
    }
    const binding = yield* own.observeBinding(scope, profileId).pipe(Effect.mapError(fromOwnRefusal));
    const { partyRef } = record.subject;
    if (
      partyRef.moduleId !== binding.partyRef.moduleId ||
      partyRef.resourceType !== binding.partyRef.resourceType ||
      partyRef.resourceId !== binding.partyRef.resourceId ||
      partyRef.tenantId !== binding.partyRef.tenantId
    ) {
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
        ...new Set([binding.bindingRef.resourceId, binding.enrollmentEvidenceRef, String(binding.bindingRevision)]),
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
  }),
});

/** The deployed Consent Self-Service authority: give and withdraw on the customer's own current profile binding. */
export const ConsentSelfServiceAuthorityLive = Layer.effect(
  ConsentSelfServiceAuthority,
  OwnConsentAuthority.pipe(
    Effect.map((own) => ({
      forScope: (input: ConsentSelfServiceAuthorityScope) => portsFor(own, input),
      ports: consentSelfServiceAuthorityUnavailable.ports,
    })),
  ),
);
