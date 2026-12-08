import type { OperationalScope } from '@app/core-runtime';
import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '@app/commerce-customer-context/portal-auth/contracts';
import type {
  OwnConsent,
  OwnConsentChange,
  OwnConsentNotice,
  OwnConsentsRequest,
} from '@app/privacy-contracts/domain/own-consent';
import { Effect, Option } from 'effect';

import { OwnConsentRefused } from '../../shared/domain/own-consent-refused.ts';
import type { ConsentDecision } from '../../shared/domain/privacy-consent-decision.ts';
import type { ConsentScope } from '../../shared/domain/privacy-consent-scope.ts';
import type { ConsentSelfServiceRequest } from '../../shared/domain/privacy-consent-self-service.ts';
import {
  marketingConsentNoticeFacts,
  marketingScopeChannel,
} from '../../shared/domain/privacy-marketing-consent-notice.ts';
import type { MarketingCommunicationChannel } from '../../shared/domain/privacy-marketing-consent.ts';
import type { PrivacyNoticeProvision } from '../../shared/domain/privacy-notice-provision.ts';
import { comparePrivacyNoticeInstants } from '../../shared/domain/privacy-notice-version.ts';
import type { PrivacyNoticeVersion } from '../../shared/domain/privacy-notice-version.ts';
import { isPrivacyInstantBefore } from '../../shared/domain/privacy-subject.ts';
import type { PrivacySubjectRecord } from '../../shared/domain/privacy-subject.ts';
import { resolvePurposeVersionTimeline } from '../../shared/domain/processing-purpose.ts';
import type { ProcessingPurpose, PurposeVersion } from '../../shared/domain/processing-purpose.ts';
import type { ConsentBinding } from '../integrations/commerce-customer-context/commerce-customer-context-consent-binding.ts';
import type { OwnConsentAuthority } from '../integrations/commerce-customer-context/own-consent-authority.service.ts';
import type {
  PrivacyOperationRepositoryService,
  SubjectConsentHistory,
} from '../persistence/privacy-operation-repository.ts';
import type { ProcessingPurposeRepositoryService } from '../persistence/processing-purpose-repository.ts';

/*
 * A signed-in storefront customer's own Consent (#332, #1412).
 *
 * - Own: every Consent scope bound to a Data Subject of the Party behind the customer's Retail profile, as Customer
 *   Context states it for the customer's own Active binding that holds `retail.consent.manage`.
 * - Marketing: a scope with exactly one communication channel dimension (EMAIL, SMS, PHONE or PUSH).
 * - Offered: a channel of a marketing Purpose, an ACTIVE Processing Purpose whose current Purpose Version requires the
 *   communication channel dimension and Consent, for which a marketing Consent Notice is effective now. Its Notice
 *   states the controller, the Purpose Version and the channel.
 *
 * The list shows the customer's own marketing scopes and, for an offered channel the customer has decided nothing on,
 * one scope still to give. The customer gives only an offered marketing scope after seeing its current Notice, and
 * withdraws any own scope whose Current decision is a grant or unresolved. Every scope that is not theirs, unknown or
 * not one they may give is refused with one answer.
 */

export interface OwnConsentServices {
  readonly authority: OwnConsentAuthority['Service'];
  readonly operations: Pick<
    PrivacyOperationRepositoryService,
    'listConsentHistories' | 'listNoticeVersions' | 'listSubjects'
  >;
  readonly purposes: Pick<ProcessingPurposeRepositoryService, 'list'>;
}

interface Customer {
  readonly legalEntityId: string;
  readonly tenantId: string;
}

const refused = (code: OwnConsentRefused['code'], reason: string) => new OwnConsentRefused({ code, reason });
const unavailable = (cause: unknown) =>
  Object.defineProperty(refused('privacy_own_consent_unavailable', 'Retained Consent cannot be read'), 'cause', {
    value: cause,
  });
/** The one answer for a scope that is unknown, another person's or not one the customer may change that way. */
const notFound = () => refused('privacy_own_consent_not_found', 'The customer holds no such Consent to change');

/** Only the person a storefront signed in, never an impersonation or support session and never another subject. */
export const requireStorefrontCustomer = (scope: OperationalScope): Effect.Effect<Customer, OwnConsentRefused> => {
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
        refused(
          'privacy_own_consent_denied',
          'Own Consent is served only to a customer signed in through a storefront',
        ),
      );
};

/** Whether the scope is a signed-in storefront customer's, whatever else it carries. */
export const isStorefrontCustomerScope = (scope: OperationalScope): boolean =>
  scope.authMethod === 'session' && scope.authenticationNamespaceId === COMMERCE_AUTHENTICATION_NAMESPACE_ID;

interface Offer {
  readonly channel: MarketingCommunicationChannel;
  readonly controllerRef: string;
  readonly notices: readonly PrivacyNoticeVersion[];
  readonly purpose: ProcessingPurpose;
  readonly version: PurposeVersion;
}

const isEffectiveAt = (from: string, to: string | null, now: string): boolean =>
  (comparePrivacyNoticeInstants(from, now) ?? 1) <= 0 &&
  (to === null || (comparePrivacyNoticeInstants(now, to) ?? 1) < 0);

const currentVersion = (purpose: ProcessingPurpose, now: string) =>
  resolvePurposeVersionTimeline(purpose.versions).pipe(
    Effect.map((versions) =>
      Option.fromNullishOr(versions.find((version) => isEffectiveAt(version.effectiveFrom, version.effectiveTo, now))),
    ),
    // A Purpose whose timeline cannot be resolved offers nothing.
    Effect.orElseSucceed(() => Option.none<PurposeVersion>()),
  );

const isMarketingVersion = (version: PurposeVersion): boolean =>
  (version.requiredConsentDimensions ?? []).includes('COMMUNICATION_CHANNEL') &&
  (version.materialScope === undefined || version.materialScope === null || version.materialScope.consentRequired);

/** Every offered marketing channel with the Notices effective for it now, in any language. */
const offersOf = Effect.fn('OwnConsent.offers')(function* offersOf(
  purposes: readonly ProcessingPurpose[],
  notices: readonly PrivacyNoticeVersion[],
  now: string,
) {
  const active = purposes.filter((purpose) => purpose.lifecycle === 'ACTIVE');
  // Resolving a timeline is pure; nothing is read.
  const versions = yield* Effect.forEach(active, (purpose) => currentVersion(purpose, now), { concurrency: 1 });
  const offers = new Map<string, Offer>();
  for (const [index, purpose] of active.entries()) {
    const version = Option.getOrUndefined(versions[index] ?? Option.none());
    if (version !== undefined && isMarketingVersion(version)) {
      for (const notice of notices) {
        const facts = marketingConsentNoticeFacts(notice);
        const controllerMatches =
          version.materialScope === undefined ||
          version.materialScope === null ||
          version.materialScope.controllerRef === facts?.controllerRef;
        if (
          facts !== undefined &&
          facts.purposeId === purpose.purposeRef.resourceId &&
          facts.purposeVersionId === version.versionId &&
          controllerMatches &&
          notice.wording !== null &&
          isEffectiveAt(notice.effectiveFrom, notice.effectiveTo, now)
        ) {
          const key = [purpose.purposeRef.resourceId, version.versionId, facts.controllerRef, facts.channel].join(
            '\u0000',
          );
          const offer = offers.get(key);
          offers.set(key, {
            channel: facts.channel,
            controllerRef: facts.controllerRef,
            notices: [...(offer?.notices ?? []), notice],
            purpose,
            version,
          });
        }
      }
    }
  }
  return [...offers.values()];
});

const offerCovers = (offer: Offer, scope: ConsentScope): boolean =>
  offer.purpose.purposeRef.resourceId === scope.processingPurposeRef.resourceId &&
  offer.version.versionId === scope.purposeVersionRef &&
  offer.controllerRef === scope.controllerRef &&
  offer.channel === marketingScopeChannel(scope);

/**
 * The one Notice in that language, or the only Notice where no language is asked; two candidates is no Notice the
 * customer could have been shown.
 */
const noticeIn = (offer: Offer, language: string | undefined): PrivacyNoticeVersion | undefined => {
  const candidates =
    language === undefined ? offer.notices : offer.notices.filter((notice) => notice.language === language);
  return candidates.length === 1 ? candidates[0] : undefined;
};

const noticeView = (notice: PrivacyNoticeVersion | undefined): { readonly notice?: OwnConsentNotice } =>
  notice === undefined || notice.wording === null
    ? {}
    : { notice: { language: notice.language, noticeId: notice.versionId, wording: notice.wording } };

interface OwnWorld {
  readonly binding: ConsentBinding;
  readonly customer: Customer;
  readonly histories: readonly SubjectConsentHistory[];
  readonly offers: readonly Offer[];
  /** The customer's Data Subjects, the one new Consent is recorded for first. */
  readonly subjects: readonly PrivacySubjectRecord[];
}

/** The binding comes first: without it no Subject is looked up and no Consent is read. */
const observeOwnWorld = Effect.fn('OwnConsent.observe')(function* observeOwnWorld(
  scope: OperationalScope,
  retailProfileId: string,
  services: OwnConsentServices,
  now: string,
) {
  const customer = yield* requireStorefrontCustomer(scope);
  const binding = yield* services.authority.observeBinding(scope, retailProfileId);
  const [records, purposes, notices] = yield* Effect.all(
    [
      services.operations.listSubjects(customer.tenantId, customer.legalEntityId),
      services.purposes.list(customer.tenantId, customer.legalEntityId),
      services.operations.listNoticeVersions(customer.tenantId, customer.legalEntityId),
    ],
    { concurrency: 1 },
  ).pipe(Effect.mapError(unavailable));
  const subjects = records
    .filter(
      ({ subject, subjectRef }) =>
        subject.kind === 'DATA_SUBJECT' &&
        subject.partyRef.resourceId === binding.partyRef.resourceId &&
        subject.partyRef.tenantId === customer.tenantId &&
        subjectRef.tenantId === customer.tenantId,
    )
    .toSorted((left, right) => left.subjectRef.resourceId.localeCompare(right.subjectRef.resourceId));
  // One transaction serves both, so they run one after the other.
  const [histories, offers] = yield* Effect.all(
    [
      services.operations
        .listConsentHistories(
          customer.tenantId,
          customer.legalEntityId,
          subjects.map(({ subjectRef }) => subjectRef.resourceId),
        )
        .pipe(Effect.mapError(unavailable)),
      offersOf(purposes, notices, now),
    ],
    { concurrency: 1 },
  );
  return { binding, customer, histories, offers, subjects } satisfies OwnWorld;
});

/** The reference of an offered scope the customer has decided nothing on: stable, opaque, unique per Subject. */
const offeredScopeRef = (world: OwnWorld, services: OwnConsentServices, offer: Offer, subject: PrivacySubjectRecord) =>
  services.authority
    .digest(
      [
        'privacy.own-marketing-consent.v1',
        world.customer.tenantId,
        world.customer.legalEntityId,
        subject.subjectRef.resourceId,
        offer.purpose.purposeRef.resourceId,
        offer.version.versionId,
        offer.controllerRef,
        offer.channel,
      ].join('\u0000'),
    )
    .pipe(Effect.map((digest) => `marketing-${offer.channel.toLowerCase()}-${digest.slice(0, 40)}`));

const offeredScope = (offer: Offer, subject: PrivacySubjectRecord, scopeRef: string): ConsentScope => ({
  controllerRef: offer.controllerRef,
  materialDimensions: [{ kind: 'COMMUNICATION_CHANNEL', value: offer.channel }],
  privacySubjectRef: subject.subjectRef,
  processingPurposeRef: offer.purpose.purposeRef,
  purposeMeaning: offer.version.meaning,
  purposeVersionRef: offer.version.versionId,
  scopeRef,
});

/** The scopes the customer has decided nothing on yet, one per offer not covered by an own scope. */
const undecidedOffers = Effect.fn('OwnConsent.undecided')(function* undecidedOffers(
  world: OwnWorld,
  services: OwnConsentServices,
) {
  const [subject] = world.subjects;
  if (subject === undefined) {
    return [];
  }
  const decidedScopes = world.histories.flatMap(({ decisions }) => decisions.map(({ scope }) => scope));
  const open = world.offers.filter((offer) => !decidedScopes.some((scope) => offerCovers(offer, scope)));
  return yield* Effect.forEach(
    open,
    (offer) =>
      offeredScopeRef(world, services, offer, subject).pipe(
        Effect.map((scopeRef) => ({ offer, scope: offeredScope(offer, subject, scopeRef) })),
      ),
    { concurrency: 1 },
  );
});

const lastScope = (history: SubjectConsentHistory): ConsentScope | undefined => history.decisions.at(-1)?.scope;

/** A refusal is not exposed: the customer sees a Consent they refused as not given. */
const stateByDecision = {
  GRANTED: 'GIVEN',
  REFUSED: 'NOT_GIVEN',
  WITHDRAWN: 'WITHDRAWN',
} as const satisfies Record<ConsentDecision['decision'], OwnConsent['state']>;

const stateOf = (history: SubjectConsentHistory): Pick<OwnConsent, 'decisionId' | 'effectiveAt' | 'state'> => {
  const { resolution } = history;
  if (resolution.outcome !== 'CURRENT') {
    return { state: resolution.outcome === 'CONFLICT' ? 'UNRESOLVED' : 'NOT_GIVEN' };
  }
  const { decision, decisionId, effectiveAt } = resolution.decision;
  return { decisionId, effectiveAt, state: stateByDecision[decision] };
};

const channelOrder = ['EMAIL', 'SMS', 'PHONE', 'PUSH'] as const;
const byChannel = (left: OwnConsent, right: OwnConsent): number =>
  channelOrder.indexOf(left.channel) - channelOrder.indexOf(right.channel) ||
  left.scopeRef.localeCompare(right.scopeRef);

/** The customer's own marketing Consent per channel, and the offered channels they decided nothing on. */
export const listOwnConsents = Effect.fn('OwnConsent.list')(function* listOwnConsents(
  scope: OperationalScope,
  request: OwnConsentsRequest,
  services: OwnConsentServices,
  now: string,
) {
  const world = yield* observeOwnWorld(scope, request.retailProfileId, services, now);
  const decided = world.histories.flatMap((history): OwnConsent[] => {
    const scopeOfHistory = lastScope(history);
    const channel = scopeOfHistory === undefined ? undefined : marketingScopeChannel(scopeOfHistory);
    if (scopeOfHistory === undefined || channel === undefined) {
      return [];
    }
    const state = stateOf(history);
    const offer = world.offers.find((candidate) => offerCovers(candidate, scopeOfHistory));
    const giveable = offer !== undefined && (state.state === 'NOT_GIVEN' || state.state === 'WITHDRAWN');
    return [
      {
        ...state,
        channel,
        ...noticeView(giveable ? noticeIn(offer, request.language) : undefined),
        purposeMeaning: scopeOfHistory.purposeMeaning,
        revision: history.decisions.length,
        scopeRef: history.scopeRef,
      },
    ];
  });
  const undecided = (yield* undecidedOffers(world, services)).map(({ offer, scope: offered }): OwnConsent => ({
    channel: offer.channel,
    ...noticeView(noticeIn(offer, request.language)),
    purposeMeaning: offer.version.meaning,
    revision: 0,
    scopeRef: offered.scopeRef,
    state: 'NOT_GIVEN',
  }));
  return { consents: [...decided, ...undecided].toSorted(byChannel) };
});

/** What the Consent Self-Service Action records for a customer's own change. */
export interface PreparedOwnConsentChange {
  readonly binding: ConsentBinding;
  readonly provision?: PrivacyNoticeProvision;
  readonly request: ConsentSelfServiceRequest;
}

interface ChangeIdentity {
  readonly actionInvocationId: string;
  readonly now: string;
}

/** The grant a withdrawal answers: the latest grant of the scope, effective before now. */
const withdrawableGrant = (history: SubjectConsentHistory, now: string): ConsentDecision | undefined => {
  const { resolution } = history;
  const withdrawable =
    (resolution.outcome === 'CURRENT' && resolution.decision.decision === 'GRANTED') ||
    (resolution.outcome === 'CONFLICT' && resolution.reason === 'SAME_EFFECTIVE_TIME');
  const grant = history.decisions.findLast(({ decision }) => decision === 'GRANTED');
  return withdrawable && grant !== undefined && isPrivacyInstantBefore(grant.effectiveAt, now) ? grant : undefined;
};

const selfServiceRequest = (
  change: OwnConsentChange,
  scope: ConsentScope,
  noticeEvidenceRefs: readonly string[],
  { actionInvocationId }: ChangeIdentity,
): ConsentSelfServiceRequest => ({
  decision: change.decision,
  noticeEvidenceRefs,
  path: {
    kind: 'CURRENT_PROFILE_BINDING',
    operation: change.decision === 'GRANTED' ? 'CONSENT_WRITE' : 'CONSENT_WITHDRAW',
    operationRef: `own-consent:${actionInvocationId}`,
    profileRef: change.retailProfileId,
    requestRef: actionInvocationId,
    scopeRef: scope.scopeRef,
    subjectRef: scope.privacySubjectRef,
  },
  scope,
});

/**
 * The Notice Provision a give records: the customer was shown the marketing Consent Notice and gave Consent on it, in
 * this one interaction. It binds the Notice to the customer's Subject and scope; the decision cites it as evidence.
 */
const shownNoticeProvision = (
  scope: ConsentScope,
  notice: PrivacyNoticeVersion,
  { actionInvocationId, now }: ChangeIdentity,
): PrivacyNoticeProvision => {
  const evidenceRef = `own-consent-notice:${actionInvocationId}`;
  const businessInteractionRef = `own-consent:${actionInvocationId}`;
  const channel = 'STOREFRONT';
  const shown = {
    anonymousContextRef: null,
    businessInteractionRef,
    channel,
    controllerRef: scope.controllerRef,
    noticeVersionRef: notice.versionId,
    privacySubjectRef: scope.privacySubjectRef.resourceId,
    processingPurposeRef: scope.processingPurposeRef.resourceId,
    processingScopeRef: scope.scopeRef,
    providedLanguage: notice.language,
  };
  return {
    ...shown,
    actionRef: actionInvocationId,
    channelProof: {
      ...shown,
      authorityRef: 'privacy.core.consent-self-service',
      evidenceRef,
      observedAt: now,
      proofKind: 'INTERACTIVE_ACKNOWLEDGEMENT',
    },
    evidenceRef,
    failureReason: null,
    outcome: 'PROVEN_PROVISION',
    provisionedAt: now,
    provisionId: evidenceRef,
    recordedAt: now,
    supersedesProvisionRef: null,
  };
};

const prepareGive = (
  world: OwnWorld,
  change: OwnConsentChange,
  target: { readonly history?: SubjectConsentHistory; readonly scope: ConsentScope },
  identity: ChangeIdentity,
): Effect.Effect<Omit<PreparedOwnConsentChange, 'binding'>, OwnConsentRefused> => {
  const offer = world.offers.find((candidate) => offerCovers(candidate, target.scope));
  const giveable =
    target.history === undefined || ['NOT_GIVEN', 'WITHDRAWN', 'GIVEN'].includes(stateOf(target.history).state);
  if (offer === undefined || !giveable) {
    return Effect.fail(notFound());
  }
  const notice = offer.notices.find(({ versionId }) => versionId === change.noticeId);
  if (change.noticeId === undefined || notice === undefined) {
    return Effect.fail(
      refused(
        'privacy_own_consent_notice_invalid',
        'Giving Consent requires the current Notice the customer was shown',
      ),
    );
  }
  const provision = shownNoticeProvision(target.scope, notice, identity);
  return Effect.succeed({
    provision,
    request: selfServiceRequest(change, target.scope, [provision.provisionId], identity),
  });
};

const prepareWithdrawal = (
  change: OwnConsentChange,
  history: SubjectConsentHistory | undefined,
  identity: ChangeIdentity,
): Effect.Effect<Omit<PreparedOwnConsentChange, 'binding'>, OwnConsentRefused> => {
  const grant = history === undefined ? undefined : withdrawableGrant(history, identity.now);
  return grant === undefined
    ? Effect.fail(notFound())
    : Effect.succeed({ request: selfServiceRequest(change, grant.scope, grant.noticeEvidenceRefs, identity) });
};

/**
 * The exact Self-Service request for the customer's own change, built from Privacy's own records: the customer states
 * a scope they were listed, the revision they saw and, to give, the Notice they were shown.
 */
export const prepareOwnConsentChange = Effect.fn('OwnConsent.prepareChange')(function* prepareOwnConsentChange(
  scope: OperationalScope,
  change: OwnConsentChange,
  identity: ChangeIdentity,
  services: OwnConsentServices,
) {
  const world = yield* observeOwnWorld(scope, change.retailProfileId, services, identity.now);
  const history = world.histories.find(({ scopeRef }) => scopeRef === change.scopeRef);
  const offered =
    history === undefined
      ? (yield* undecidedOffers(world, services)).find(({ scope: candidate }) => candidate.scopeRef === change.scopeRef)
      : undefined;
  const target = history === undefined ? offered?.scope : lastScope(history);
  if (target === undefined) {
    return yield* notFound();
  }
  if ((history?.decisions.length ?? 0) !== change.expectedRevision) {
    return yield* refused('privacy_own_consent_stale', 'The Consent changed since the customer saw it');
  }
  const prepared =
    change.decision === 'GRANTED'
      ? prepareGive(world, change, history === undefined ? { scope: target } : { history, scope: target }, identity)
      : prepareWithdrawal(change, history, identity);
  return { ...(yield* prepared), binding: world.binding } satisfies PreparedOwnConsentChange;
});
