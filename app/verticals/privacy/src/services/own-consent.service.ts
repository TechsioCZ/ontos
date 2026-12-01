import type { OperationalScope } from '@app/core-runtime';
import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '@app/commerce-customer-context/portal-auth/contracts';
import type {
  OwnConsent,
  OwnConsentWithdrawPayload,
  OwnConsentsRequest,
  OwnDecidedConsent,
} from '@app/privacy-contracts/domain/own-consent';
import { Effect } from 'effect';

import { isPrivacyInstantBefore } from '../../shared/domain/privacy-subject.ts';
import type { ConsentDecision } from '../../shared/domain/privacy-consent-decision.ts';
import { OwnConsentDenied } from '../../shared/domain/own-consent-denied.ts';
import { OwnConsentUnavailable } from '../../shared/domain/own-consent-unavailable.ts';
import { PrivacyActionRejected } from '../actions/privacy-action-rejected.ts';
import { sameConsentBinding } from '../integrations/commerce-customer-context/commerce-customer-context-consent-binding.ts';
import type {
  CurrentPersonParty,
  OwnConsentAuthority,
} from '../integrations/commerce-customer-context/own-consent-authority.service.ts';
import type {
  PartyCurrentConsent,
  PrivacyOperationRepositoryService,
} from '../persistence/privacy-operation-repository.ts';

/*
 * A storefront customer's own Consent (#332, #1422 RD-06, #1423). The Consent that is the customer's is every scope of
 * the Data Subjects of the Party of their own Retail profile: the customer states no Subject, Party or Permission.
 */

export interface OwnConsentServices {
  readonly authority: OwnConsentAuthority['Service'];
  readonly consents: Pick<PrivacyOperationRepositoryService, 'listCurrentConsentsByParty'>;
}

const consentUnreadable = (cause: unknown) =>
  Object.defineProperty(
    new OwnConsentUnavailable({
      code: 'privacy_own_consent_unavailable',
      reason: 'Retained Consent cannot be read',
    }),
    'cause',
    { value: cause },
  );

/** Only a person a storefront signed in: every other authentication is refused before any owner is asked. */
const requireStorefrontCustomer = (
  scope: OperationalScope,
): Effect.Effect<{ readonly legalEntityId: string; readonly tenantId: string }, OwnConsentDenied> => {
  const { legalEntityId } = scope;
  return legalEntityId !== undefined &&
    scope.authMethod === 'session' &&
    scope.authenticationNamespaceId === COMMERCE_AUTHENTICATION_NAMESPACE_ID &&
    scope.authBindingId !== undefined &&
    scope.authContextRef !== undefined &&
    scope.trustedStorefrontId !== undefined &&
    scope.impersonatedByPrincipalId === undefined
    ? Effect.succeed({ legalEntityId, tenantId: scope.tenantId })
    : Effect.fail(
        new OwnConsentDenied({
          code: 'privacy_own_consent_denied',
          reason: 'Own Consent is served only to a customer signed in through a storefront',
        }),
      );
};

const decided = ({ decision, decisionId, effectiveAt, scope }: ConsentDecision): OwnDecidedConsent => ({
  decisionId,
  effectiveAt,
  materialDimensions: scope.materialDimensions,
  purposeMeaning: scope.purposeMeaning,
  scopeRef: scope.scopeRef,
  state: decision,
});

const ownConsentOf = ({ resolution, scopeRef }: PartyCurrentConsent): readonly OwnConsent[] => {
  if (resolution.outcome === 'ABSENT') {
    return [];
  }
  return [resolution.outcome === 'CURRENT' ? decided(resolution.decision) : { scopeRef, state: 'UNRESOLVED' }];
};

const currentConsentsOf = (
  services: OwnConsentServices,
  customer: { readonly legalEntityId: string; readonly tenantId: string },
  party: CurrentPersonParty,
) =>
  services.consents
    .listCurrentConsentsByParty(customer.tenantId, customer.legalEntityId, party.partyRef.resourceId)
    .pipe(Effect.mapError(consentUnreadable));

/** The Current Consent of the customer, in scope order. A requested reference that is not theirs is simply absent. */
export const listOwnConsents = Effect.fn('OwnConsent.list')(function* listOwnConsents(
  scope: OperationalScope,
  request: OwnConsentsRequest,
  services: OwnConsentServices,
) {
  const customer = yield* requireStorefrontCustomer(scope);
  // The binding comes first: without it no Party is looked up and no Consent is read.
  const binding = yield* services.authority.observeBinding(scope, request.retailProfileId);
  const party = yield* services.authority.observeParty(scope, binding.partyRef);
  const requested = request.scopeRefs === undefined ? undefined : new Set<string>(request.scopeRefs);
  const retained = yield* currentConsentsOf(services, customer, party);
  return {
    consents: retained.flatMap((consent) => (requested?.has(consent.scopeRef) === false ? [] : ownConsentOf(consent))),
  };
});

const sameParty = (left: CurrentPersonParty, right: CurrentPersonParty): boolean =>
  left.partyRef.resourceId === right.partyRef.resourceId &&
  left.ownerRevision === right.ownerRevision &&
  left.typeAssertions.length === right.typeAssertions.length &&
  left.typeAssertions.every(({ assertionId }) =>
    right.typeAssertions.some((other) => other.assertionId === assertionId),
  );

/** One refusal for a foreign, unknown, changed or not withdrawable scope, so none of them can be told apart. */
const notWithdrawable = () =>
  new PrivacyActionRejected({
    code: 'privacy_action_rejected',
    reason: 'The customer holds no granted Consent with that scope and decision',
  });

const grantedDecision = (retained: readonly PartyCurrentConsent[], payload: OwnConsentWithdrawPayload) => {
  const resolution = retained.find(({ scopeRef }) => scopeRef === payload.scopeRef)?.resolution;
  return resolution?.outcome === 'CURRENT' &&
    resolution.decision.decision === 'GRANTED' &&
    resolution.decision.decisionId === payload.expectedDecisionId
    ? Effect.succeed(resolution.decision)
    : Effect.fail(notWithdrawable());
};

interface WithdrawalIdentity {
  readonly actionInvocationId: string;
  readonly now: string;
}

/** One look at the Party and, under it, at the exact granted decision the customer wants to withdraw. */
const observeGranted = (
  services: OwnConsentServices,
  scope: OperationalScope,
  customer: { readonly legalEntityId: string; readonly tenantId: string },
  payload: OwnConsentWithdrawPayload,
  partyRef: CurrentPersonParty['partyRef'],
) =>
  services.authority.observeParty(scope, partyRef).pipe(
    Effect.bindTo('party'),
    Effect.bind('granted', ({ party }) =>
      currentConsentsOf(services, customer, party).pipe(
        Effect.flatMap((retained) => grantedDecision(retained, payload)),
      ),
    ),
  );

/**
 * The WITHDRAWN decision for exactly one granted scope of the customer. Both authorities are observed twice around the
 * retained history, the binding last; a change between the observations withdraws nothing. No atomic snapshot across
 * owners is claimed.
 */
export const prepareOwnConsentWithdrawal = Effect.fn('OwnConsent.prepareWithdrawal')(function* prepare(
  scope: OperationalScope,
  payload: OwnConsentWithdrawPayload,
  { actionInvocationId, now }: WithdrawalIdentity,
  services: OwnConsentServices,
) {
  const customer = yield* requireStorefrontCustomer(scope);
  const binding0 = yield* services.authority.observeBinding(scope, payload.retailProfileId);
  const first = yield* observeGranted(services, scope, customer, payload, binding0.partyRef);
  // The binding is the last external observation.
  const { binding, granted, party } = yield* observeGranted(
    services,
    scope,
    customer,
    payload,
    first.party.partyRef,
  ).pipe(Effect.bind('binding', () => services.authority.observeBinding(scope, payload.retailProfileId)));
  if (
    !sameConsentBinding(binding0, binding) ||
    binding0.partyRef.resourceId !== binding.partyRef.resourceId ||
    !sameParty(first.party, party) ||
    first.granted.decisionId !== granted.decisionId ||
    // A decision effective in the future would stay Current over a withdrawal effective now.
    !isPrivacyInstantBefore(granted.effectiveAt, now)
  ) {
    return yield* notWithdrawable();
  }
  const evidenceRefs = [
    ...new Set([
      granted.decisionId,
      binding.bindingRef.resourceId,
      binding.enrollmentEvidenceRef,
      String(binding.bindingRevision),
      ...party.typeAssertions.map(({ assertionId }) => assertionId),
    ]),
  ];
  const identity = `own-consent-withdrawal:${actionInvocationId}`;
  const decision: ConsentDecision = {
    actorEvidence: {
      actor: { principalId: scope.principalId, tenantId: customer.tenantId },
      attributedAt: now,
      authMethod: scope.authMethod,
      impersonatedBy: null,
    },
    decision: 'WITHDRAWN',
    decisionId: identity,
    effectiveAt: now,
    flowEvidenceRefs: evidenceRefs,
    flowEvidenceTrust: 'TRUSTED_OPERATION_CONTEXT',
    noticeEvidenceRefs: granted.noticeEvidenceRefs,
    provenanceRefs: [...evidenceRefs, identity],
    recordedAt: now,
    scope: granted.scope,
  };
  return { customer, decision, view: decided(decision) };
});
