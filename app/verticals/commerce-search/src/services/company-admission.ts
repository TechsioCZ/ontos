import type { StorefrontCompanySelection } from '@app/commerce-search-contracts/domain/company-selection';
import { STOREFRONT_SEARCH_PARSE_OPTIONS } from '@app/commerce-search-contracts/domain/storefront-search';
import { CounterpartyStorefrontDiscoveryContextSchema } from '@app/commerce-customer-context-contracts/signed-in-storefront-discovery-context';
import type {
  CounterpartyStorefrontDiscoveryContext,
  signedInStorefrontDiscoveryContextOperation,
} from '@app/commerce-customer-context-contracts/signed-in-storefront-discovery-context';
import { ReadPermissionDenied } from '@app/core-runtime';
import { readVerifiedStorefrontSearchRead } from '@app/core-runtime/auth/system-principal-context-provenance';
import { CallForbiddenSchema, callAnswer } from '@app/core-runtime/sdk';
import type { DeclaredCall } from '@app/core-runtime/sdk';
import type { NoAccessQuestions, ReadRunContext } from '@app/core-runtime/sdk/read';
import { DateTime, Effect, Option, Schema } from 'effect';

import { readNow } from '../query/read-clock.ts';
import { QueryUnavailable } from '../query/outcome.ts';
import { storefrontEdgeRelay } from './guest-admission.ts';

type CompanyRunContext = Pick<
  ReadRunContext<
    unknown,
    { signedIn: DeclaredCall<typeof signedInStorefrontDiscoveryContextOperation> },
    NoAccessQuestions
  >,
  'call' | 'scope'
>;
type CompanyFailure = InstanceType<typeof QueryUnavailable> | ReadPermissionDenied;

/**
 * A person Customer Context admits now as acting for exactly one company, on this storefront, B2B channel, Market and
 * seller. It is fresh for every request and never memoized, so a revoked access or a switched company takes effect on
 * the next search. `discoveryProof` re-admits the same person when Assortment verifies a page.
 */
export interface CompanyAdmission {
  readonly context: CounterpartyStorefrontDiscoveryContext;
  readonly counterpartyId: string;
  readonly discoveryProof: string;
}

const unavailable = () => new QueryUnavailable({ code: 'commerce_search_unavailable', retryable: true });
const denied = () =>
  new ReadPermissionDenied({
    code: 'read_permission_denied',
    reason: 'Storefront discovery is outside the trusted scope',
  });

const readCompanyAdmission = Schema.decodeUnknownEffect(
  Schema.toType(CounterpartyStorefrontDiscoveryContextSchema),
  STOREFRONT_SEARCH_PARSE_OPTIONS,
);

const admissionCurrent = (context: CounterpartyStorefrontDiscoveryContext, now: DateTime.Utc) =>
  DateTime.Order(now, context.evaluatedAt) >= 0 && DateTime.Order(now, context.nextApplicabilityBoundary) < 0;

/**
 * The admission names exactly the relayed tenant, seller and storefront, the B2B channel and the requested Market and
 * language, and is current now. A company Search cannot key an index for (its id is not the canonical lowercase
 * spelling) does not match either.
 */
const admissionMatches = (
  context: CounterpartyStorefrontDiscoveryContext,
  request: { readonly languageTag: string; readonly marketId: string; readonly now: DateTime.Utc },
  relay: { readonly legalEntityId: string; readonly storefrontAppId: string },
  scope: CompanyRunContext['scope'],
) =>
  context.tenantId === scope.tenantId &&
  context.sellingLegalEntityId === relay.legalEntityId &&
  context.storefrontAppId === relay.storefrontAppId &&
  (scope.trustedStorefrontResourceId === undefined ||
    context.storefrontApplicationId === scope.trustedStorefrontResourceId) &&
  context.channel === 'B2B' &&
  context.marketId === request.marketId &&
  context.languageTag === request.languageTag &&
  context.subject.counterpartyId === context.subject.counterpartyId.toLowerCase() &&
  admissionCurrent(context, request.now);

/**
 * The relay is a storefront client, not the buyer: only Customer Context binds the proof to a Current person acting for
 * the named company. A denial is a refusal; a proof for another company is a refusal too, so a company switch needs the
 * new company's own proof. A company Search cannot key an index for (its stored id is not the canonical spelling) has
 * no lane: unavailable, never an empty answer.
 */
export const admitStorefrontCompany = Effect.fn('CommerceSearch.admitStorefrontCompany')(function* admit(
  languageTag: string,
  { counterpartyId, discoveryProof, marketId }: StorefrontCompanySelection,
  { call, scope }: CompanyRunContext,
): Effect.fn.Return<CompanyAdmission, CompanyFailure> {
  const relay = storefrontEdgeRelay(scope);
  // A reusable search assertion is Guest-only, even on first use with a matching correlation.
  if (
    relay === undefined ||
    scope.authBindingId === undefined ||
    scope.impersonatedByPrincipalId !== undefined ||
    readVerifiedStorefrontSearchRead(scope) !== undefined
  ) {
    return yield* denied();
  }
  const [language] = Intl.getCanonicalLocales(languageTag);
  if (language === undefined) {
    return yield* unavailable();
  }
  const outcome = yield* call('signedIn', {
    channel: 'B2B',
    discoveryProof,
    languageTag: language,
    marketId,
    storefrontAppId: relay.storefrontAppId,
    tenantId: scope.tenantId,
  });
  const answer = Option.getOrUndefined(callAnswer(outcome));
  if (answer === undefined) {
    return yield* Schema.is(CallForbiddenSchema)(outcome) ? denied() : unavailable();
  }
  if (answer.outcome !== 'ADMITTED') {
    return yield* answer.outcome === 'DENIED' ? denied() : unavailable();
  }
  if (!Schema.is(CounterpartyStorefrontDiscoveryContextSchema)(answer.context)) {
    return yield* denied();
  }
  const context = yield* readCompanyAdmission(answer.context).pipe(
    Effect.catchTag('SchemaError', () => Effect.fail(unavailable())),
  );
  const admitted: string = context.subject.counterpartyId;
  if (admitted !== counterpartyId) {
    return yield* denied();
  }
  if (!admissionMatches(context, { languageTag: language, marketId, now: yield* readNow }, relay, scope)) {
    return yield* unavailable();
  }
  return { context, counterpartyId: admitted, discoveryProof };
});

/**
 * The customer a continuation is bound to: the admitted person acting for the admitted company. A cursor of another
 * person or company, or of the Guest, never continues this one; it restarts.
 */
export const companyCustomer = ({ context: { principalId, tenantId }, counterpartyId }: CompanyAdmission) =>
  ({
    counterpartyRef: {
      moduleId: 'party.registry',
      resourceId: counterpartyId,
      resourceType: 'party.registry.counterparty',
      tenantId,
    },
    kind: 'b2b',
    principal: { principalId, tenantId },
  }) as const;
