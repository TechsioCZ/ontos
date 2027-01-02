import { ReadHandlerUnavailable } from '@app/core-runtime';
import { executeStorefrontCompanyWithAuthorization } from '@app/party-registry/api/client';
import type { StorefrontCompanyRequest, StorefrontCompanyResponse } from '@app/party-registry/api';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import { Cache, Context, Duration, Effect, Exit, Layer, Predicate, Struct } from 'effect';
import { SecureRandom } from 'effect/crypto';

import type { PortalCounterpartySubjectsResponse } from '../../../shared/apis/portal-counterparty-subjects.ts';
import { attemptUnavailable } from '../../../src/enrollment/attempts/errors.ts';
import { CommerceEnrollmentOwnerTransactionRunner } from '../../../src/enrollment/orchestration/owner-transition-production.ts';
import { readPrincipalCounterpartySubjects } from '../../../src/persistence/counterparty-subject-persistence.ts';
import { COUNTERPARTY_PRICE_PERMISSION } from '../../../src/services/storefront-purchasing-context.service.ts';
import { withRelayingWorkload } from '../own/own-portal-exchange.ts';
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

const REMEMBERED = 4096;
const RETRY = Duration.minutes(1);

type OwnerServices = Effect.Services<ReturnType<typeof readGrants>>;

/**
 * The one answer to "which company is this session?", for the account the shop shows and for the prices it is charged:
 * it reads the grants the account holds and never makes one. Only staff, an invitation or the bootstrap gives a company.
 */
// The deployment's random source. @effect-expect-leaking SecureRandom
export class CommerceSessionCompany extends Context.Service<
  CommerceSessionCompany,
  {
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
      of: (scope: CustomerOwnPortalScope) => of(scope).pipe(withRelayingWorkload(scope.workloadPrincipal)),
    };
  }),
);
