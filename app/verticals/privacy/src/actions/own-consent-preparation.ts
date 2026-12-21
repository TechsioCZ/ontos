import type { ActionServicePreparationContext, OperationalScope } from '@app/core-runtime';
import { OwnConsentChangeSchema } from '@app/privacy-contracts/domain/own-consent';
import type { OwnConsentChange } from '@app/privacy-contracts/domain/own-consent';
import { Clock, DateTime, Effect, Schema } from 'effect';
import {
  ConsentSelfServiceRequestSchema,
  TrustedPortalConsentAuthorityFactSchema,
  authorizeConsentSelfService,
} from '../../shared/domain/privacy-consent-self-service.ts';
import { sameConsentBinding } from '../integrations/commerce-customer-context/commerce-customer-context-consent-binding.ts';
import {
  OwnConsentAuthority,
  ownBindingEvidenceRef,
  ownConsentDenied,
  ownConsentUnavailable,
} from '../integrations/commerce-customer-context/own-consent-authority.service.ts';
import { privacySubjectPreparationScopeMatches } from '../persistence/privacy-subject-preparation.ts';
import { observeOwnConsentBinding, prepareOwnConsentChange, sameParty } from '../services/own-consent.service.ts';
import type { OwnConsentServices, PreparedOwnConsentChange } from '../services/own-consent.service.ts';

type Identity = Pick<ActionServicePreparationContext, 'actionInvocationId' | 'scope' | 'compositionRevision'>;

// Both delegated observations run outside SQL. The second must still authorize the Party and revision read by Privacy.
export const prepareOwnAuthority = Effect.fn('ConsentSelfService.prepareOwnAuthority')(function* prepare<E, R>(
  change: OwnConsentChange,
  context: Identity,
  snapshot: (
    binding: PreparedOwnConsentChange['binding'],
    now: string,
    authority: OwnConsentServices['authority'],
  ) => Effect.Effect<PreparedOwnConsentChange, E, R>,
) {
  const { actionInvocationId, compositionRevision, scope } = context;
  // Delegation requires the original verified scope; only the comparison snapshot may be copied.
  const expectedScope = structuredClone(scope);
  const payload = structuredClone(change);
  const authority = yield* OwnConsentAuthority;
  const start = yield* Clock.currentTimeMillis;
  const observe = Effect.gen(function* observe() {
    const observed = yield* observeOwnConsentBinding(scope, payload.retailProfileId, authority);
    if (
      observed.principalRef.resourceId !== expectedScope.principalId ||
      observed.principalRef.tenantId !== expectedScope.tenantId ||
      observed.sellingLegalEntityRef.resourceId !== expectedScope.legalEntityId ||
      observed.sellingLegalEntityRef.tenantId !== expectedScope.tenantId ||
      observed.profileRef.resourceId !== payload.retailProfileId ||
      observed.profileRef.tenantId !== expectedScope.tenantId ||
      observed.partyRef.tenantId !== expectedScope.tenantId ||
      observed.bindingRef.tenantId !== expectedScope.tenantId
    ) {
      return yield* ownConsentDenied();
    }
    return structuredClone(observed);
  });
  const first = yield* observe;
  const before = yield* snapshot(first, DateTime.formatIso(yield* DateTime.now), { digest: authority.digest });
  const binding = yield* observe;
  if (!sameConsentBinding(first, binding) || !sameParty(first.partyRef, binding.partyRef)) {
    return yield* ownConsentDenied();
  }
  const matches = (candidate: OperationalScope, revision: string) =>
    compositionRevision === revision && privacySubjectPreparationScopeMatches(expectedScope, candidate);
  const checkTime = Effect.gen(function* checkTime() {
    const time = yield* Clock.currentTimeMillis;
    if (time < start || time >= start + 30_000) {
      return yield* ownConsentUnavailable();
    }
    return yield* Effect.void;
  });
  yield* checkTime;
  const resolve = Effect.fn('ConsentSelfService.resolveOwn')(function* resolve(
    candidate: OwnConsentChange,
    identity: Identity,
    services: Omit<OwnConsentServices, 'authority'>,
    now: string,
  ) {
    if (
      !matches(identity.scope, identity.compositionRevision) ||
      identity.actionInvocationId !== actionInvocationId ||
      !Schema.toEquivalence(OwnConsentChangeSchema)(candidate, payload)
    ) {
      return yield* ownConsentDenied();
    }
    yield* checkTime;
    const prepared = yield* prepareOwnConsentChange(
      scope,
      payload,
      binding,
      { actionInvocationId, now },
      { ...services, authority: { digest: authority.digest } },
    );
    const { request } = prepared;
    if (!Schema.toEquivalence(ConsentSelfServiceRequestSchema)(before.request, request)) {
      return yield* ownConsentDenied();
    }
    const principalRef = { principalId: binding.principalRef.resourceId, tenantId: binding.principalRef.tenantId };
    const fact = yield* Schema.decodeUnknownEffect(TrustedPortalConsentAuthorityFactSchema)({
      actorPrincipalRef: principalRef,
      authorizedScope: request.scope,
      binding: {
        bindingRef: binding.bindingRef.resourceId,
        principalRef,
        profileRef: { ...binding.profileRef, kind: 'RETAIL' },
        state: 'ACTIVE',
      },
      bindingFreshness: binding.freshness,
      evidenceRefs: [binding.bindingRef.resourceId, binding.enrollmentEvidenceRef, ownBindingEvidenceRef(binding)],
      kind: 'CURRENT_PROFILE_BINDING',
      operation: request.path.operation,
      operationRef: request.path.operationRef,
      permissionFreshness: binding.freshness,
      permissions: ['retail.consent.manage'],
      scopeRef: request.scope.scopeRef,
      status: 'CURRENT',
      subjectRef: request.scope.privacySubjectRef,
    }).pipe(Effect.mapError(ownConsentUnavailable));
    const authorization = authorizeConsentSelfService({ fact, now, request });
    if (!authorization.allowed) {
      return yield* ownConsentDenied();
    }
    return { ...prepared, authorization };
  });
  return { checkTime, matches, resolve };
});
export type PreparedOwnAuthority = Effect.Success<ReturnType<typeof prepareOwnAuthority>>;
