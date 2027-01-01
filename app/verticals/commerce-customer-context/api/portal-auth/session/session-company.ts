import { ActionRuntime, ReadHandlerUnavailable } from '@app/core-runtime';
import { executeStorefrontCompanyWithAuthorization } from '@app/party-registry/api/client';
import type { StorefrontCompanyRequest, StorefrontCompanyResponse } from '@app/party-registry/api';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import { Cache, Context, Duration, Effect, Exit, Layer, Option, Predicate, Redacted, Schema, Struct } from 'effect';
import { SecureRandom } from 'effect/crypto';

import type { PortalCounterpartySubjectsResponse } from '../../../shared/apis/portal-counterparty-subjects.ts';
import { ClaimCompanyByVerifiedEmailPayloadSchema } from '../../../shared/portal-auth/own-session.ts';
import { claimCompanyByVerifiedEmailAction } from '../../../src/actions/claim-company-by-verified-email.action.ts';
import { attemptUnavailable } from '../../../src/enrollment/attempts/errors.ts';
import { CommerceEnrollmentOwnerTransactionRunner } from '../../../src/enrollment/orchestration/owner-transition-production.ts';
import { readPrincipalCounterpartySubjects } from '../../../src/persistence/counterparty-subject-persistence.ts';
import { portalSessionRefDigestOf } from '../../../src/portal-auth/persistence/portal-auth-session-liveness.ts';
import { CommercePortalAuthVerifiedAddressService } from '../../../src/portal-auth/persistence/portal-auth-verified-address.ts';
import { COUNTERPARTY_PRICE_PERMISSION } from '../../../src/services/storefront-purchasing-context.service.ts';
import { failureLogSummary } from '../problems-support.ts';
import { withRelayingWorkload } from '../own/own-portal-exchange.ts';
import { OWN_PORTAL_AUDIENCE, ownPortalTransport } from '../own/own-portal-invocation.ts';
import { RelayingWorkload } from './own-customer-principal.ts';
import type { CustomerOwnPortalScope } from './own-customer-principal.ts';

type Subjects = PortalCounterpartySubjectsResponse;
type Counterparty = Extract<Subjects, { readonly counterparties: readonly unknown[] }>['counterparties'][number];
type Company = Extract<StorefrontCompanyResponse, { readonly _tag: 'STOREFRONT_COMPANY' }>;

/** The company an account acts for: none (a retail customer), exactly one, or one nobody may be priced for now. */
export type SessionCompany =
  | { readonly state: 'NONE' }
  | { readonly state: 'UNUSABLE' }
  | {
      readonly company: Pick<Company, 'companyId' | 'name' | 'partyRef'> &
        Pick<Counterparty, 'counterpartyRef' | 'permissions' | 'profileRef'>;
      readonly state: 'COMPANY';
    };

const NONE = { state: 'NONE' } as const;
const UNUSABLE = { state: 'UNUSABLE' } as const;

const unavailable = (cause: unknown) =>
  Object.defineProperty(
    new ReadHandlerUnavailable({
      code: 'read_handler_unavailable',
      reason: 'The company of the signed-in customer is unavailable',
    }),
    'cause',
    { enumerable: false, value: cause },
  );

/** What the account's own ACTIVE grants say. A shop without a company picker cannot choose between two employers. */
export const grantedCompany = (
  subjects: Subjects,
): typeof NONE | typeof UNUSABLE | { readonly counterparty: Counterparty; readonly state: 'COMPANY' } => {
  if (!('counterparties' in subjects) || subjects.counterparties.length > 1) {
    return UNUSABLE;
  }
  const [counterparty] = subjects.counterparties;
  if (counterparty === undefined || !counterparty.permissions.includes(COUNTERPARTY_PRICE_PERMISSION)) {
    return NONE;
  }
  return counterparty.state === 'ACTIVE' ? { counterparty, state: 'COMPANY' } : UNUSABLE;
};

/**
 * Counterparty-wide grants of the admitted account. The shop's discount routine reads the same ones, so a company is
 * never shown without its discount.
 */
const readGrants = Effect.fn('SessionCompany.grants')(function* readGrants(scope: CustomerOwnPortalScope) {
  const runner = yield* CommerceEnrollmentOwnerTransactionRunner;
  return yield* runner
    .run(scope, (transaction) =>
      readPrincipalCounterpartySubjects(transaction, scope.tenantId, scope.authority.principalId).pipe(
        Effect.mapError((cause) => attemptUnavailable('The company of the customer is unavailable', undefined, cause)),
      ),
    )
    .pipe(Effect.mapError(unavailable));
});

const askParty = Effect.fn('SessionCompany.party')(function* askParty(question: StorefrontCompanyRequest) {
  const crypto = yield* SecureRandom.SecureRandom;
  const requestCorrelation = yield* crypto.uuidV4();
  const issued = yield* acquireDelegatedGatewayContext(
    {
      audience: 'party-registry',
      callingAppId: 'commerce-customer-context',
      legalEntityScope: 'subject',
      requestCorrelation,
      subject: { _tag: 'Assertion', scope: yield* RelayingWorkload },
    },
    crypto,
  );
  return yield* executeStorefrontCompanyWithAuthorization(question, issued.authorization, requestCorrelation, {
    baseUrl: issued.apiBaseUrl,
    compositionRevision: issued.compositionRevision,
  });
});

/** What stays the same for every request of one session: the key under which its claim is tried once. */
const claimantOf = ({ authority, legalEntityId, providerSubjectId, sessionRef, tenantId }: CustomerOwnPortalScope) => ({
  authBindingId: authority.authBindingId,
  customerPrincipalId: authority.principalId,
  legalEntityId,
  partyId: authority.partyId,
  providerSubjectId,
  sessionRef,
  tenantId,
});

/** A grant for the one company whose ERP e-mail the session's account verified. */
const claimCompany = Effect.fn('SessionCompany.claim')(function* claimCompany({
  authBindingId,
  customerPrincipalId,
  partyId,
  providerSubjectId,
  sessionRef,
}: ReturnType<typeof claimantOf>) {
  const addresses = yield* CommercePortalAuthVerifiedAddressService;
  const email = yield* addresses.ofSession(sessionRef);
  if (Option.isNone(email)) {
    return false;
  }
  const match = yield* askParty({ verifiedEmail: Redacted.value(email.value) });
  if (!Predicate.isTagged(match, 'STOREFRONT_COMPANY')) {
    return false;
  }
  const payload = yield* Schema.decodeUnknownEffect(ClaimCompanyByVerifiedEmailPayloadSchema)({
    counterpartyRef: match.counterpartyRef,
    session: {
      authBindingId,
      customerPrincipalId,
      partyId,
      providerSubjectId,
      sessionRefDigest: yield* portalSessionRefDigestOf(sessionRef),
    },
  }).pipe(Effect.flatMap(Schema.encodeEffect(ClaimCompanyByVerifiedEmailPayloadSchema)));
  const { outcome } = yield* (yield* ActionRuntime).runAction({
    audience: OWN_PORTAL_AUDIENCE,
    payload,
    principal: yield* RelayingWorkload,
    registration: claimCompanyByVerifiedEmailAction,
    transport: yield* ownPortalTransport(),
  });
  return outcome === 'GRANTED';
});

const CLAIM_FAILED = 'The company of a signed-in customer could not be claimed';
const REMEMBERED = 4096;
/** A page waits this long for the claim; a claim that failed is tried again after the same pause as a changed name. */
const CLAIM_TIMEOUT = Duration.seconds(5);
const RETRY = Duration.minutes(1);
const CLAIMED_FOR = Duration.hours(1);

/**
 * The one answer to "which company is this session?", for the account the shop shows and for the prices it is charged.
 * An account without a company is matched by its verified e-mail on the first use of each session: that is after every
 * sign-in, and after an enrolment that finished while its owner was signed in.
 */
export class CommerceSessionCompany extends Context.Service<
  CommerceSessionCompany,
  {
    readonly of: (
      scope: CustomerOwnPortalScope,
    ) => Effect.Effect<
      SessionCompany,
      ReadHandlerUnavailable,
      | Exclude<Effect.Services<ReturnType<typeof claimCompany>>, RelayingWorkload>
      | Effect.Services<ReturnType<typeof readGrants>>
    >;
  }
>()('@app/commerce-customer-context/api/portal-auth/session/session-company/CommerceSessionCompany') {}

export const commerceSessionCompanyLive = Layer.effect(
  CommerceSessionCompany,
  Effect.gen(function* makeSessionCompany() {
    const claims = yield* Cache.makeWith(
      Effect.fnUntraced(function* claimOnce(claimant: ReturnType<typeof claimantOf>) {
        // The sign-in stands whatever the claim does; the person stays a retail customer until it succeeds.
        const claimed = yield* claimCompany(claimant).pipe(
          Effect.timeout(CLAIM_TIMEOUT),
          Effect.tapError((failure) => Effect.logWarning(CLAIM_FAILED, failureLogSummary(failure))),
          Effect.tapDefect(() => Effect.logError(CLAIM_FAILED)),
          Effect.exit,
        );
        if (Exit.isSuccess(claimed)) {
          return claimed.value ? ('GRANTED' as const) : ('NO_COMPANY' as const);
        }
        return 'FAILED' as const;
      }),
      {
        capacity: REMEMBERED,
        requireServicesAt: 'lookup',
        timeToLive: (exit) => (Exit.isSuccess(exit) && exit.value !== 'FAILED' ? CLAIMED_FOR : RETRY),
      },
    );
    const companies = yield* Cache.makeWith(
      (counterpartyRef: Counterparty['counterpartyRef'] & { readonly legalEntityId: string }) =>
        askParty({ counterpartyRef: Struct.omit(counterpartyRef, ['legalEntityId']) }).pipe(
          Effect.mapError(unavailable),
        ),
      {
        capacity: REMEMBERED,
        requireServicesAt: 'lookup',
        timeToLive: (exit) => (Exit.isSuccess(exit) ? RETRY : Duration.zero),
      },
    );
    const of = Effect.fn('SessionCompany.of')(function* sessionCompany(scope: CustomerOwnPortalScope) {
      let granted = grantedCompany(yield* readGrants(scope));
      if (granted.state === 'NONE' && (yield* Cache.get(claims, claimantOf(scope))) === 'GRANTED') {
        granted = grantedCompany(yield* readGrants(scope));
      }
      if (granted.state !== 'COMPANY') {
        return granted;
      }
      const { counterpartyRef, permissions, profileRef } = granted.counterparty;
      const company = yield* Cache.get(companies, { ...counterpartyRef, legalEntityId: scope.legalEntityId });
      // Party no longer holds it as a current customer: nobody is priced as that company.
      if (!Predicate.isTagged(company, 'STOREFRONT_COMPANY')) {
        return UNUSABLE;
      }
      const { companyId, name, partyRef } = company;
      const named = { counterpartyRef, name, partyRef, permissions, profileRef };
      return {
        company: companyId === undefined ? named : { ...named, companyId },
        state: 'COMPANY',
      } satisfies SessionCompany;
    });
    return {
      of: (scope: CustomerOwnPortalScope) => of(scope).pipe(withRelayingWorkload(scope.workloadPrincipal)),
    };
  }),
);
