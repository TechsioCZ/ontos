import { getVerticalRuntimeActions } from '@app/core-runtime';
import type { OperationalScope, OwnerAccessFacts } from '@app/core-runtime';
import { Predicate, Schema } from 'effect';

import { getVerticalRuntimeReads } from '../../../../packages/core-runtime/src/modules/runtime-registration.ts';
import { commerceCustomerContextRegistration } from '../../vertical.registration.ts';

/*
 * Runs every registered Action's and Read's real owner-facts resolver against one payload that has the
 * subject fields of all of them, so a test sees which record and which Retail Portal Permission each
 * entrypoint publishes without restating the list by hand.
 */

const decodeFacts = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.String));

export const probeCounterpartyId = 'counterparty-one';
const probeProfileId = 'profile-one';
/** What a resolver echoes when the permission it needs is chosen by the request itself. */
export const probeRequestedPermission = 'retail.requested-by-input';

const subjectFields = (kind: 'COUNTERPARTY' | 'RETAIL', clientStorefrontId: string, tenantId: string) => {
  const counterpartyRef = { resourceId: probeCounterpartyId };
  const profileRef = { kind, resourceId: probeProfileId, tenantId };
  const authorizationSubject = { counterpartyRef, kind };
  const profile = { counterpartyRef, kind, profileRef, resourceId: probeProfileId };
  return {
    authorizationSubject,
    counterpartyId: probeCounterpartyId,
    counterpartyRef,
    hierarchy: { selector: { counterpartyRef, storefrontId: clientStorefrontId } },
    profile,
    profileRef,
    proposal: { context: { storefrontId: clientStorefrontId }, identity: { counterpartyRef } },
    purchasingContext: { storefrontId: clientStorefrontId },
    requiredPermission: probeRequestedPermission,
    scope: { kind: 'storefront', storefrontKey: clientStorefrontId },
    // The admitted portal session the portal self-service carriers name.
    session: {
      authBindingId: 'binding-one',
      customerPrincipalId: 'principal-one',
      partyId: 'party-one',
      providerSubjectId: 'subject-one',
      sessionRefDigest: 'session-digest-one',
    },
    storefrontId: clientStorefrontId,
    subject: {
      authorizationSubject,
      counterpartyId: probeCounterpartyId,
      counterpartyRef,
      kind: kind === 'RETAIL' ? 'RETAIL_PROFILE' : kind,
      profile,
      profileId: probeProfileId,
      profileRef,
    },
  };
};

const registrations = () => [
  ...getVerticalRuntimeActions(commerceCustomerContextRegistration).map(({ descriptor }) => ({
    descriptor,
    entrypoint: descriptor.actionKey,
  })),
  ...getVerticalRuntimeReads(commerceCustomerContextRegistration).map(({ descriptor }) => ({
    descriptor,
    entrypoint: descriptor.readKey,
  })),
];

export const registeredEntrypoints: ReadonlySet<string> = new Set(registrations().map(({ entrypoint }) => entrypoint));

/** Every entrypoint that publishes owner facts for this kind of subject, by entrypoint key. */
export const publishedOwnerFacts = (
  kind: 'COUNTERPARTY' | 'RETAIL',
  scope: OperationalScope,
  clientStorefrontId: string,
): ReadonlyMap<string, OwnerAccessFacts> => {
  const input = subjectFields(kind, clientStorefrontId, scope.tenantId);
  return new Map(
    // The type-erased runtime registrations do not name their resolver, so it is read off the descriptor.
    registrations().flatMap(({ descriptor, entrypoint }) =>
      'accessOwnerFacts' in descriptor && Predicate.isFunction(descriptor.accessOwnerFacts)
        ? [[entrypoint, decodeFacts(descriptor.accessOwnerFacts(input, scope))]]
        : [],
    ),
  );
};
