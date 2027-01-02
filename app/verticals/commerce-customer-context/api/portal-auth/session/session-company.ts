import { ActionRuntime, ReadHandlerUnavailable } from '@app/core-runtime';
import { executeStorefrontCompanyWithAuthorization } from '@app/party-registry/api/client';
import type { StorefrontCompanyRequest, StorefrontCompanyResponse } from '@app/party-registry/api';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import {
  Cache,
  Context,
  DateTime,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Predicate,
  Redacted,
  Schema,
  Struct,
} from 'effect';
import { SecureRandom } from 'effect/crypto';

import type { PortalCounterpartySubjectsResponse } from '../../../shared/apis/portal-counterparty-subjects.ts';
import {
  CommercePortalAccountSubjectSchema,
  ReadEnrollmentAttemptInputSchema,
  isEnrollmentAttemptTerminal,
} from '../../../shared/enrollment-contracts.ts';
import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '../../../shared/portal-auth-contracts.ts';
import { ClaimCompanyByVerifiedEmailPayloadSchema } from '../../../shared/portal-auth/own-session.ts';
import { claimCompanyByVerifiedEmailAction } from '../../../src/actions/claim-company-by-verified-email.action.ts';
import { attemptUnavailable } from '../../../src/enrollment/attempts/errors.ts';
import { readCurrentRetailEnrollment } from '../../../src/enrollment/attempts/registration-persistence.ts';
import {
  CommerceEnrollmentOwnerTransactionRunner,
  commerceEnrollmentOwnerAttemptStoreForRun,
} from '../../../src/enrollment/orchestration/owner-transition-production.ts';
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

/** The company an account acts for: none (a retail customer), exactly one, or none usable now (it buys for itself). */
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

/** What stays the same for every request of one session: the key under which a finished registration is settled once. */
const claimantOf = ({ authority, legalEntityId, providerSubjectId, sessionRef, tenantId }: CustomerOwnPortalScope) => ({
  authBindingId: authority.authBindingId,
  customerPrincipalId: authority.principalId,
  legalEntityId,
  partyId: authority.partyId,
  providerSubjectId,
  sessionRef,
  tenantId,
});
type Claimant = ReturnType<typeof claimantOf>;

/** A grant for the one company whose ERP e-mail the session's account verified. */
const claimCompany = Effect.fn('SessionCompany.claim')(function* claimCompany({
  authBindingId,
  customerPrincipalId,
  partyId,
  providerSubjectId,
  sessionRef,
}: Claimant) {
  const addresses = yield* CommercePortalAuthVerifiedAddressService;
  const email = yield* addresses.ofSession(sessionRef);
  if (Option.isNone(email)) {
    return;
  }
  const match = yield* askParty({ verifiedEmail: Redacted.value(email.value) });
  if (!Predicate.isTagged(match, 'STOREFRONT_COMPANY')) {
    return;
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
  yield* (yield* ActionRuntime).runAction({
    audience: OWN_PORTAL_AUDIENCE,
    payload,
    principal: yield* RelayingWorkload,
    registration: claimCompanyByVerifiedEmailAction,
    transport: yield* ownPortalTransport(),
  });
});

/**
 * Whether the account's registration finished after its owner signed in: `PENDING` while it still runs. Every later
 * sign-in of a finished registration claims by itself.
 */
const enrollmentOf = Effect.fn('SessionCompany.enrollment')(function* enrollmentOf(
  { legalEntityId, providerSubjectId, tenantId }: Claimant,
  authenticatedAtMillis: number,
) {
  const runner = yield* CommerceEnrollmentOwnerTransactionRunner;
  const subject = yield* Schema.decodeEffect(CommercePortalAccountSubjectSchema)({
    authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
    providerSubjectId,
    subjectType: 'user',
  });
  const { principalId: storefrontPrincipalId } = yield* RelayingWorkload;
  const attemptId = yield* runner.run({ legalEntityId, tenantId }, (transaction) =>
    readCurrentRetailEnrollment(transaction, storefrontPrincipalId, subject),
  );
  if (Option.isNone(attemptId)) {
    return 'FINISHED_BEFORE' as const;
  }
  const identity = yield* Schema.decodeEffect(ReadEnrollmentAttemptInputSchema)({
    portalEnrollmentAttemptId: attemptId.value,
    tenantId,
  });
  const attempt = yield* commerceEnrollmentOwnerAttemptStoreForRun({ tenantId }, runner.run).read(identity);
  if (!isEnrollmentAttemptTerminal(attempt.state)) {
    return 'PENDING' as const;
  }
  return attempt.state === 'COMPLETE' && DateTime.toEpochMillis(attempt.updatedAt) > authenticatedAtMillis
    ? ('FINISHED_SIGNED_IN' as const)
    : ('FINISHED_BEFORE' as const);
});

const CLAIM_FAILED = 'The company of a signed-in customer could not be claimed';
const REMEMBERED = 4096;
/** A sign-in or a page waits this long for the claim. */
const CLAIM_TIMEOUT = Duration.seconds(5);
const RETRY = Duration.minutes(1);

/** The sign-in stands whatever the claim does: the person stays a retail customer, and the failure is logged. */
const claimExit = <Answer, Failure, Requirements>(claim: Effect.Effect<Answer, Failure, Requirements>) =>
  claim.pipe(
    Effect.timeout(CLAIM_TIMEOUT),
    Effect.tapError((failure) => Effect.logWarning(CLAIM_FAILED, failureLogSummary(failure))),
    Effect.tapDefect(() => Effect.logError(CLAIM_FAILED)),
    Effect.exit,
  );

type ClaimServices = Exclude<Effect.Services<ReturnType<typeof claimCompany>>, RelayingWorkload>;
type OwnerServices = Effect.Services<ReturnType<typeof readGrants>>;

/**
 * The one answer to "which company is this session?", for the account the shop shows and for the prices it is charged:
 * `of` reads the grants the account holds and never makes one. The verified e-mail is matched at two moments only, a
 * successful sign-in and a registration that finished while its owner was signed in.
 */
// The deployment's random source, which the claim Action asks of its caller too. @effect-expect-leaking SecureRandom
export class CommerceSessionCompany extends Context.Service<
  CommerceSessionCompany,
  {
    /**
     * The claim of a registration the hosted worker finished for a signed-in owner. That worker holds neither the session
     * nor the storefront's credential, so the account read that first admits the customer settles it, once per session.
     */
    readonly claimAfterEnrollment: (
      scope: CustomerOwnPortalScope,
      authenticatedAt: DateTime.Utc,
    ) => Effect.Effect<void, never, ClaimServices | OwnerServices>;
    readonly claimAtSignIn: (scope: CustomerOwnPortalScope) => Effect.Effect<void, never, ClaimServices>;
    readonly of: (
      scope: CustomerOwnPortalScope,
    ) => Effect.Effect<
      SessionCompany,
      ReadHandlerUnavailable,
      Exclude<Effect.Services<ReturnType<typeof askParty>>, RelayingWorkload> | OwnerServices
    >;
  }
>()('@app/commerce-customer-context/api/portal-auth/session/session-company/CommerceSessionCompany') {}

export const commerceSessionCompanyLive = Layer.effect(
  CommerceSessionCompany,
  Effect.gen(function* makeSessionCompany() {
    const enrollmentClaims = yield* Cache.makeWith(
      Effect.fnUntraced(function* settleEnrollmentClaim({
        authenticatedAtMillis,
        claimant,
      }: {
        readonly authenticatedAtMillis: number;
        readonly claimant: Claimant;
      }) {
        const settled = yield* claimExit(
          Effect.gen(function* settle() {
            const enrollment = yield* enrollmentOf(claimant, authenticatedAtMillis);
            if (enrollment === 'FINISHED_SIGNED_IN') {
              yield* claimCompany(claimant);
            }
            return enrollment;
          }),
        );
        return Exit.isSuccess(settled) ? settled.value : ('FAILED' as const);
      }),
      {
        capacity: REMEMBERED,
        requireServicesAt: 'lookup',
        timeToLive: (exit) => {
          if (Exit.isFailure(exit) || exit.value === 'PENDING') {
            return Duration.zero;
          }
          return exit.value === 'FAILED' ? RETRY : Duration.infinity;
        },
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
      const granted = grantedCompany(yield* readGrants(scope));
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
      claimAfterEnrollment: (scope: CustomerOwnPortalScope, authenticatedAt: DateTime.Utc) =>
        Cache.get(enrollmentClaims, {
          authenticatedAtMillis: DateTime.toEpochMillis(authenticatedAt),
          claimant: claimantOf(scope),
        }).pipe(withRelayingWorkload(scope.workloadPrincipal), Effect.asVoid),
      claimAtSignIn: (scope: CustomerOwnPortalScope) =>
        claimExit(claimCompany(claimantOf(scope))).pipe(withRelayingWorkload(scope.workloadPrincipal), Effect.asVoid),
      of: (scope: CustomerOwnPortalScope) => of(scope).pipe(withRelayingWorkload(scope.workloadPrincipal)),
    };
  }),
);
