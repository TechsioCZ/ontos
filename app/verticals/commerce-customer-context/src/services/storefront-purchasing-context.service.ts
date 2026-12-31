/**
 * The display Commerce Purchasing Context a storefront request uses before a Cart exists (ADR-0036): what it states,
 * and how this owner verifies one again from its own facts. It is display-only, issued by Customer Context for five
 * minutes and bound to the Tenant, selling legal entity, Storefront and Market. An anonymous one without a Guest
 * session names no owner evidence and no owner decision: its references say so. One issued for a Guest session
 * (#895, #1419) names that session, and is verified only while this owner's record of it is Current. A signed-in customer's
 * rights and profile record are read at every verification, so revoking a binding or a grant ends the context;
 * nothing here calls another owner.
 */
import { readVerifiedGatewayActor, trustedNow } from '@app/core-runtime';
import type { OperationalScope, ReadHandlerUnavailable } from '@app/core-runtime';
import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '../../shared/portal-auth-contracts.ts';
import type { IssuedPurchasingContextView } from '@app/commerce-customer-context-contracts/purchasing-context';
import { DateTime, Effect, Match, Option, Predicate, Result, Schema } from 'effect';

import { CustomerProfileReadRequestSchema } from '../../shared/domain/customer-profile-read-request.ts';
import { guestEvidenceRefOf, guestSessionRefOf } from '../../shared/domain/guest-session.ts';
import {
  PricingPurchaseContextVerificationEvidenceSchema,
  PricingPurchaseContextVerificationRequestSchema,
} from '../../shared/apis/pricing-purchase-context-verification.ts';
import type {
  PricingPurchaseContextVerificationRequest,
  PricingPurchaseContextVerificationResponse,
} from '../../shared/apis/pricing-purchase-context-verification.ts';
import type { CustomerProfileReadServices } from '../api/customer-profile-read.read.ts';
import type { PortalAccessSubjectsServices } from '../api/portal-access-subjects.read.ts';
import type { PortalCounterpartySubjectsServices } from '../api/portal-counterparty-subjects.read.ts';
import { counterpartySubjectServicesForTransaction } from '../persistence/counterparty-subject-persistence.ts';
import { guestSessionPersistenceForTransaction } from '../persistence/guest-session-persistence.ts';
import type { GuestSessionPersistence, GuestSessionRecord } from '../persistence/guest-session-persistence.ts';
import { profilePersistenceServicesForTransaction } from '../persistence/profile-persistence.ts';
import type { ProfileScopedRoutineInvoker } from '../persistence/profile-persistence.ts';
import {
  openPurchasingContextReference,
  PURCHASING_CONTEXT_REFERENCE_PREFIX,
  PURCHASING_CONTEXT_REVISION,
  purchasingContextKey,
} from './purchasing-context-reference.service.ts';
import type { PurchasingContextFacts } from './purchasing-context-reference.service.ts';
import { currentGuestSession } from './guest-session.service.ts';
import {
  classifyPricingPurchaseContextOwnerObservation,
  PricingPurchaseContextOwnerUnavailable,
} from './pricing-purchase-context-owner-authority.ts';
import type {
  PricingPurchaseContextOwnerAuthorityPort,
  PricingPurchaseContextOwnerUnavailableError,
  PricingPurchaseContextVerificationServices,
} from './pricing-purchase-context-owner-authority.ts';

/** The Counterparty Permission a representative needs to see what the company is charged. */
export const COUNTERPARTY_PRICE_PERMISSION = 'counterparty.profile.read';

const instantOf = (epochMillis: number): string => DateTime.formatIso(DateTime.makeUnsafe(epochMillis));

/**
 * What an anonymous display context names where Pricing's contract has a Guest session, Guest evidence or an owner
 * decision. Each is display-only and self-issued: none names an owner record, and none is owner proof.
 */
const displayOnlyRef = (kind: string, nonce: string): string => `ccc:display-only:${kind}:${nonce}`;
const NO_OWNER_ACCESS_DECISION = 'ccc:display-only:access:anonymous-not-owner-verified';
const NO_OWNER_COMMERCIAL_SETTINGS = 'ccc:display-only:commercial-settings:not-an-owner-decision';
const CURRENCY_DECIDED_AT_ISSUE = 'ccc:display-only:currency:decided-when-issued';

export const purchasingContextSubject = (
  facts: PurchasingContextFacts,
  tenantId: string,
): IssuedPurchasingContextView['subject'] => {
  if (facts.audience === 'GUEST') {
    if (facts.guestSessionId !== undefined) {
      return {
        guestEvidenceRef: guestEvidenceRefOf(facts.guestSessionId),
        guestSessionRef: guestSessionRefOf(facts.guestSessionId),
        kind: 'GUEST' as const,
      };
    }
    return {
      guestEvidenceRef: displayOnlyRef('no-owner-evidence', facts.nonce),
      guestSessionRef: displayOnlyRef('no-guest-session', facts.nonce),
      kind: 'GUEST' as const,
    };
  }
  const profileId = facts.profileId ?? '';
  return facts.audience === 'COUNTERPARTY'
    ? {
        authorizationSubject: {
          counterpartyRef: {
            moduleId: 'party.registry',
            resourceId: facts.counterpartyId ?? '',
            resourceType: 'party.registry.counterparty',
            tenantId,
          },
          kind: 'COUNTERPARTY',
        },
        kind: 'PROFILE' as const,
        profileRef: {
          moduleId: 'commerce.customer-context',
          resourceId: profileId,
          resourceType: 'commerce.customer-context.counterparty-purchasing-profile' as const,
          tenantId,
        },
      }
    : {
        authorizationSubject: { kind: 'RETAIL' as const },
        kind: 'PROFILE' as const,
        profileRef: {
          moduleId: 'commerce.customer-context',
          resourceId: profileId,
          resourceType: 'commerce.customer-context.retail-customer-profile' as const,
          tenantId,
        },
      };
};

const subjectAccessDecision = (facts: PurchasingContextFacts) =>
  facts.audience === 'GUEST'
    ? { decisionRef: NO_OWNER_ACCESS_DECISION, decisionRevision: facts.nonce }
    : { decisionRef: `ccc:display-only:access:profile:${facts.profileId ?? ''}`, decisionRevision: facts.nonce };

/** The exact context handed to Pricing for one issued reference. `MARKET` references have none. */
export const issuedPurchasingContext = (
  facts: PurchasingContextFacts,
  contextRef: string,
  tenantId: string,
): IssuedPurchasingContextView => {
  const subject = purchasingContextSubject(facts, tenantId);
  return {
    accessDecision: subjectAccessDecision(facts),
    actor:
      subject.kind === 'GUEST'
        ? { guestEvidenceRef: subject.guestEvidenceRef, guestSessionRef: subject.guestSessionRef, kind: 'GUEST' }
        : { kind: 'PRINCIPAL', principalId: facts.principalId },
    commercialSettingsDecision: {
      decisionRef: NO_OWNER_COMMERCIAL_SETTINGS,
      decisionRevision: facts.nonce,
    },
    contextRef,
    contextRevision: PURCHASING_CONTEXT_REVISION,
    currencyResolution: {
      currencyCode: facts.currencyCode,
      resolutionRef: CURRENCY_DECIDED_AT_ISSUE,
      resolutionRevision: facts.nonce,
    },
    subject,
  };
};

export interface PurchasingContextRightsServices {
  readonly counterparty: PortalCounterpartySubjectsServices;
  /** The owner's record of the Guest sessions it issued. */
  readonly guestSessions: Pick<GuestSessionPersistence, 'read'>;
  /** The owner's durable profile record: it names the profile's Party and states its revision. */
  readonly profiles: CustomerProfileReadServices;
  readonly retail: PortalAccessSubjectsServices;
}

/** A signed-in shop customer another module relays here (ADR-0035), not one calling for themselves. */
export const isRelayedShopCustomer = (scope: OperationalScope): boolean =>
  scope.authenticationNamespaceId === COMMERCE_AUTHENTICATION_NAMESPACE_ID &&
  readVerifiedGatewayActor(scope) !== undefined;

/** The owner's own subject lists of the verified Principal, over the request's transaction. */
export const purchasingContextRightsForTransaction = (
  transaction: ProfileScopedRoutineInvoker & Parameters<typeof counterpartySubjectServicesForTransaction>[0],
  scope: OperationalScope,
): PurchasingContextRightsServices => {
  const persistence = profilePersistenceServicesForTransaction(transaction, {
    legalEntityId: scope.legalEntityId ?? '',
    principalId: scope.principalId,
    tenantId: scope.tenantId,
  });
  return {
    counterparty: counterpartySubjectServicesForTransaction(transaction, scope),
    guestSessions: guestSessionPersistenceForTransaction(transaction),
    profiles: persistence.customerProfileRead,
    retail: persistence.portalAccessSubjects,
  };
};

export type PurchasingContextRights =
  | { readonly profileId: string; readonly status: 'CURRENT' }
  | { readonly status: 'NOT_AVAILABLE' | 'RECONCILIATION_REQUIRED' };

const notAvailable: PurchasingContextRights = { status: 'NOT_AVAILABLE' };
const reconciliationRequired: PurchasingContextRights = { status: 'RECONCILIATION_REQUIRED' };

const currentProfile = (profileId: string | undefined): PurchasingContextRights =>
  profileId === undefined ? notAvailable : { profileId, status: 'CURRENT' };

/**
 * Whether the verified Principal of this request may still be priced, and as which profile: an ACTIVE binding with the
 * profile Permission for Retail, an ACTIVE grant with the profile Permission for a Counterparty, and an ACTIVE
 * profile either way.
 */
export const purchasingContextRights = (
  services: PurchasingContextRightsServices,
  subject: { readonly counterpartyId?: string | undefined; readonly profileId?: string | undefined },
) =>
  subject.counterpartyId === undefined
    ? services.retail.readSubjects().pipe(
        Effect.map((subjects) =>
          Match.value(subjects).pipe(
            Match.tag('SUBJECTS_RECONCILIATION_REQUIRED', () => reconciliationRequired),
            Match.tag('SUBJECTS_AVAILABLE', ({ retailProfiles }) =>
              currentProfile(
                retailProfiles.find(
                  ({ profileRef, state }) => profileRef.resourceId === subject.profileId && state === 'ACTIVE',
                )?.profileRef.resourceId,
              ),
            ),
            Match.exhaustive,
          ),
        ),
      )
    : services.counterparty.readSubjects().pipe(
        Effect.map((subjects) =>
          Match.value(subjects).pipe(
            Match.tag('COUNTERPARTY_SUBJECTS_RECONCILIATION_REQUIRED', () => reconciliationRequired),
            Match.tag('COUNTERPARTY_SUBJECTS_AVAILABLE', ({ counterparties }) =>
              currentProfile(
                counterparties.find(
                  ({ counterpartyRef, permissions, state }) =>
                    counterpartyRef.resourceId === subject.counterpartyId &&
                    permissions.includes(COUNTERPARTY_PRICE_PERMISSION) &&
                    state === 'ACTIVE',
                )?.profileRef.resourceId,
              ),
            ),
            Match.exhaustive,
          ),
        ),
      );

const verificationRequestOf = (
  facts: PurchasingContextFacts,
  contextRef: string,
  scope: { readonly sellingLegalEntityId: string; readonly tenantId: string },
  operationTime: string,
) =>
  Schema.decodeUnknownOption(PricingPurchaseContextVerificationRequestSchema)({
    actor:
      facts.audience === 'GUEST'
        ? { kind: 'GUEST' }
        : { kind: 'AUTHENTICATED_CUSTOMER', principalId: facts.principalId },
    operationTime,
    purchasingContext: {
      channelId: facts.channel,
      contextRef,
      contextRevision: PURCHASING_CONTEXT_REVISION,
      marketId: facts.marketId,
      sellingLegalEntityId: scope.sellingLegalEntityId,
    },
    subject: purchasingContextSubject(facts, scope.tenantId),
    tenantId: scope.tenantId,
  });

export type ProfileSubject = Extract<PricingPurchaseContextVerificationRequest['subject'], { kind: 'PROFILE' }>;

/**
 * The signed-in subject as the owner's Current profile record states it. `none` unless that exact profile is ACTIVE,
 * outside reconciliation and, for a representative, the profile of the named Counterparty.
 */
export const profileSubjectAuthority = (
  services: PurchasingContextRightsServices,
  actorPrincipalId: string,
  subject: ProfileSubject,
  binding: { readonly sellingLegalEntityId: string; readonly tenantId: string },
) => {
  const { authorizationSubject, profileRef } = subject;
  const { kind } = authorizationSubject;
  return Schema.decodeUnknownEffect(CustomerProfileReadRequestSchema)({
    authorizationSubject:
      authorizationSubject.kind === 'COUNTERPARTY'
        ? { counterpartyRef: authorizationSubject.counterpartyRef, kind }
        : {
            kind,
            sellingLegalEntityRef: {
              moduleId: 'core.identity',
              resourceId: binding.sellingLegalEntityId,
              resourceType: 'core.identity.legal-entity',
              tenantId: binding.tenantId,
            },
          },
    profileRef: { ...profileRef, kind },
  }).pipe(
    Effect.orDie,
    Effect.flatMap((input) => services.profiles.readProfile(input, binding.tenantId)),
    Effect.map((read) => {
      if (!Predicate.isTagged(read, 'PROFILE_AVAILABLE')) {
        return Option.none();
      }
      const { profile } = read;
      const partyId =
        profile.subject.kind === 'RETAIL'
          ? profile.subject.partyRef.resourceId
          : profile.subject.counterpartyRef.resourceId;
      if (
        profile.state !== 'ACTIVE' ||
        profile.profileRef.resourceId !== profileRef.resourceId ||
        profile.subject.kind !== kind ||
        (authorizationSubject.kind === 'COUNTERPARTY' && authorizationSubject.counterpartyRef.resourceId !== partyId)
      ) {
        return Option.none();
      }
      const revision = String(profile.revision);
      return Option.some({
        actorPrincipalId,
        kind: 'PROFILE' as const,
        partyAuthorityRef: partyId,
        // The owner's record of the Party is part of the profile, so it is revisioned with it.
        partyAuthorityRevisionRef: revision,
        subject,
        subjectAuthorityRef: profileRef.resourceId,
        subjectAuthorityRevisionRef: revision,
      });
    }),
    Effect.catchTag('ReadHandlerNotFound', () => Effect.succeedNone),
  );
};

/**
 * A signed-in subject is stated from its profile record and a Guest with a session from that session's record; an
 * anonymous one without a session names only display-only placeholders.
 */
const subjectAuthorityOf = (
  services: PurchasingContextRightsServices,
  facts: PurchasingContextFacts,
  { subject }: PricingPurchaseContextVerificationRequest,
  binding: { readonly sellingLegalEntityId: string; readonly tenantId: string },
  guestSession: Option.Option<GuestSessionRecord>,
): Effect.Effect<
  Option.Option<(typeof PricingPurchaseContextVerificationEvidenceSchema)['Encoded']['subjectAuthority']>,
  ReadHandlerUnavailable
> => {
  if (subject.kind === 'PROFILE') {
    return profileSubjectAuthority(services, facts.principalId, subject, binding);
  }
  return Effect.succeedSome({
    ...Option.match(guestSession, {
      onNone: () => ({
        guestEvidenceAuthorityRef: displayOnlyRef('self-issued-no-owner-authority:evidence', facts.nonce),
        guestSessionAuthorityRef: displayOnlyRef('self-issued-no-owner-authority:session', facts.nonce),
        subjectAuthorityRevisionRef: PURCHASING_CONTEXT_REVISION,
      }),
      onSome: ({ revision }) => ({
        guestEvidenceAuthorityRef: subject.guestEvidenceRef,
        guestSessionAuthorityRef: subject.guestSessionRef,
        subjectAuthorityRevisionRef: String(revision),
      }),
    }),
    kind: 'GUEST' as const,
    subject,
  });
};

/**
 * The owner authority of the storefront contexts, over one owner transaction. Pricing verifies a request through
 * `readCurrent`; Availability, which holds only the reference, through `resolve`. It answers storefront references
 * only; the caller keeps every other kind with its own authority.
 */
export interface StorefrontPurchasingContextAuthority extends PricingPurchaseContextOwnerAuthorityPort {
  /** `none`: not a context that is Current for this caller. The request is rebuilt from the sealed facts. */
  readonly resolve: (input: {
    readonly contextRef: string;
    readonly operationTime?: string | undefined;
  }) => Effect.Effect<
    Option.Option<Extract<PricingPurchaseContextVerificationResponse, { outcome: 'PURCHASE_CONTEXT_VERIFIED' }>>,
    PricingPurchaseContextOwnerUnavailableError
  >;
}

/**
 * Routes a verification to the display-only authority for a reference this owner issued as a display context, and to
 * the owner-backed reader for every other reference. That reader is the one production lacks: until it exists, such a
 * reference is unavailable, never verified by the display authority.
 */
export const displayContextVerificationRouter = (
  display: PricingPurchaseContextVerificationServices,
  ownerBacked: PricingPurchaseContextVerificationServices,
): PricingPurchaseContextVerificationServices => ({
  verify: (request, scope) =>
    request.purchasingContext.contextRef.startsWith(PURCHASING_CONTEXT_REFERENCE_PREFIX)
      ? display.verify(request, scope)
      : ownerBacked.verify(request, scope),
});

const unavailableReason = 'The storefront purchasing context cannot currently be verified';
const unavailable = (cause: unknown) =>
  Object.defineProperty(new PricingPurchaseContextOwnerUnavailable({ reason: unavailableReason }), 'cause', {
    value: cause,
  });

export const storefrontPurchasingContextAuthority = (
  services: PurchasingContextRightsServices,
  scope: OperationalScope,
): StorefrontPurchasingContextAuthority => {
  /** `none`: this owner never sealed the reference for this scope, or it is no longer usable. */
  const observe = Effect.fn('StorefrontPurchasingContext.observe')(function* observe(
    contextRef: string,
    operationTime: Option.Option<string>,
  ) {
    const { legalEntityId, trustedStorefrontId } = scope;
    if (legalEntityId === undefined || trustedStorefrontId === undefined) {
      return Option.none();
    }
    const key = yield* purchasingContextKey.pipe(Effect.mapError(unavailable));
    const binding = {
      sellingLegalEntityId: legalEntityId,
      storefrontAppId: trustedStorefrontId,
      tenantId: scope.tenantId,
    };
    const opened = yield* openPurchasingContextReference(key, binding, contextRef);
    // A reference issued without asking Pricing (the removal of a Cart line, #2002) is no context anything prices on.
    if (Option.isNone(opened) || opened.value.audience === 'MARKET' || opened.value.supportUnvalidated === '1') {
      return Option.none();
    }
    const facts = opened.value;
    const now = DateTime.toEpochMillis(yield* trustedNow.pipe(Effect.mapError(unavailable)));
    if (now >= facts.expiresAt || facts.principalId !== scope.principalId) {
      return Option.none();
    }
    // A context of a Guest session holds only as long as that session is Current at the owner.
    const guestSession =
      facts.guestSessionId === undefined
        ? Option.none()
        : yield* currentGuestSession(
            services.guestSessions.read({ guestSessionId: facts.guestSessionId, storefrontAppId: trustedStorefrontId }),
          ).pipe(Effect.mapError(unavailable));
    if (facts.guestSessionId !== undefined && Option.isNone(guestSession)) {
      return Option.none();
    }
    if (facts.audience !== 'GUEST') {
      const rights = yield* purchasingContextRights(services, facts).pipe(Effect.mapError(unavailable));
      if (rights.status !== 'CURRENT' || rights.profileId !== facts.profileId) {
        return Option.none();
      }
    }
    const evaluatedAt = Option.getOrElse(operationTime, () => instantOf(now));
    const evaluatedAtMillis = Result.try(() => DateTime.toEpochMillis(DateTime.makeUnsafe(evaluatedAt)));
    if (
      Result.isFailure(evaluatedAtMillis) ||
      evaluatedAtMillis.success < facts.issuedAt ||
      evaluatedAtMillis.success >= facts.expiresAt
    ) {
      return Option.none();
    }
    const stated = verificationRequestOf(facts, contextRef, binding, evaluatedAt);
    if (Option.isNone(stated)) {
      return Option.none();
    }
    const request = stated.value;
    const subjectAuthority = yield* subjectAuthorityOf(services, facts, request, binding, guestSession).pipe(
      Effect.mapError(unavailable),
    );
    if (Option.isNone(subjectAuthority)) {
      return Option.none();
    }
    return Option.map(
      Schema.decodeUnknownOption(PricingPurchaseContextVerificationEvidenceSchema)({
        currentness: {
          evaluatedAt,
          observedAt: instantOf(now),
          validFrom: instantOf(facts.issuedAt),
          validTo: instantOf(facts.expiresAt),
        },
        ownerRef: contextRef,
        ownerRevisionRef: PURCHASING_CONTEXT_REVISION,
        subjectAuthority: subjectAuthority.value,
        verificationRef: displayOnlyRef('verification', facts.nonce),
        verifiedScope: {
          channelId: request.purchasingContext.channelId,
          legalEntityId,
          marketId: request.purchasingContext.marketId,
          tenantId: request.tenantId,
        },
      }),
      (evidence) => ({
        actor: request.actor,
        evidence,
        legalEntityId,
        purchasingContext: request.purchasingContext,
        request,
        subject: request.subject,
        tenantId: request.tenantId,
      }),
    );
  });

  const readCurrent: StorefrontPurchasingContextAuthority['readCurrent'] = ({ request }) =>
    observe(request.purchasingContext.contextRef, Option.some(request.operationTime)).pipe(
      Effect.map(Option.map(({ request: _sealed, ...observation }) => observation)),
    );

  const resolve: StorefrontPurchasingContextAuthority['resolve'] = ({ contextRef, operationTime }) =>
    observe(contextRef, Option.fromUndefinedOr(operationTime)).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeed(Option.none()),
          onSome: ({ request, ...observation }) =>
            classifyPricingPurchaseContextOwnerObservation(
              request,
              {
                callingPrincipalId: scope.principalId,
                legalEntityId: observation.legalEntityId,
                tenantId: scope.tenantId,
              },
              observation,
            ).pipe(
              Effect.map((response) =>
                response.outcome === 'PURCHASE_CONTEXT_VERIFIED' ? Option.some(response) : Option.none(),
              ),
            ),
        }),
      ),
    );

  return { readCurrent, resolve };
};
