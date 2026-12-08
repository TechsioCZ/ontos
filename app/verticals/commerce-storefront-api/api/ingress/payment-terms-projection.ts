import type { CustomerPaymentTermsView } from '@app/commerce-customer-context-contracts/customer-payment-terms';
import type { StorefrontProblemCause } from '@app/commerce-storefront-api-contracts';
import type {
  StorefrontPaymentTerm,
  StorefrontPaymentTermPreference,
} from '@app/commerce-storefront-api-contracts/payment-term';
import type { CurrentPaymentTermsResponse } from '@app/payment-term-catalog-contracts/current-payment-terms';
import { Option, Predicate, Result } from 'effect';

/*
 * A customer's payment terms as two owners state them: Customer Context says which terms the profile holds and prefers,
 * and Payment Term Catalog names the meaning that was granted. A held term the catalog cannot name exactly is the whole
 * answer being unavailable, never a shorter list.
 */

export type HeldPaymentTerms = Extract<CustomerPaymentTermsView, { readonly _tag: 'CUSTOMER_PAYMENT_TERMS' }>;
type HeldPaymentTerm = HeldPaymentTerms['currentEntitlements'][number];
type CatalogOutcome = CurrentPaymentTermsResponse['referenceOutcomes'][number];

export const paymentTermsUnavailable: StorefrontProblemCause = { code: 'CUSTOMER_DATA_UNAVAILABLE' };

/**
 * A profile the owner does not answer for. A missing profile, another Counterparty's profile and an inactive one are
 * one public answer, so a selector reveals nothing about a profile the customer may not read.
 */
export const heldPaymentTerms = (
  view: CustomerPaymentTermsView,
): Result.Result<HeldPaymentTerms, StorefrontProblemCause> =>
  Predicate.isTagged(view, 'CUSTOMER_PAYMENT_TERMS')
    ? Result.succeed(view)
    : Result.fail<StorefrontProblemCause>({ code: 'CUSTOMER_DATA_NOT_FOUND' });

const period = ({ effectiveFrom, effectiveTo }: { readonly effectiveFrom: string; readonly effectiveTo?: string }) =>
  effectiveTo === undefined ? { effectiveFrom } : { effectiveFrom, effectiveTo };

/** The catalog's answer for exactly this held term and meaning, in a calculation rule the channel can state. */
const namedTerm = (held: HeldPaymentTerm, outcome: CatalogOutcome): Option.Option<StorefrontPaymentTerm> => {
  if (
    (outcome.kind !== 'USABLE' && outcome.kind !== 'RETIRED') ||
    outcome.requestedPaymentTermRef.resourceId !== held.paymentTermRef.resourceId ||
    outcome.definition.semanticRevisionId !== held.semanticRevisionId ||
    outcome.definition.semantics.calculationRuleVersion !== 2
  ) {
    return Option.none();
  }
  const { name, semantics } = outcome.definition;
  const term = {
    ...period(held),
    kind: semantics.kind,
    name,
    paymentTermId: held.paymentTermRef.resourceId,
    state: outcome.kind === 'USABLE' ? ('ACTIVE' as const) : ('RETIRED' as const),
  };
  return Option.some(semantics.kind === 'NET_DAYS' ? { ...term, days: semantics.days } : term);
};

/** `outcomes` are the catalog's answers in the order of the held terms, one each. */
export const projectPaymentTerms = (
  { currentEntitlements, currentPreference, state }: HeldPaymentTerms,
  outcomes: readonly CatalogOutcome[],
): Result.Result<
  {
    readonly preference?: StorefrontPaymentTermPreference;
    readonly revision: number;
    readonly terms: readonly StorefrontPaymentTerm[];
  },
  StorefrontProblemCause
> => {
  const terms = Option.all(
    currentEntitlements.map((entitlement, index) =>
      Option.flatMap(Option.fromUndefinedOr(outcomes[index]), (outcome) => namedTerm(entitlement, outcome)),
    ),
  );
  if (outcomes.length !== currentEntitlements.length || Option.isNone(terms)) {
    return Result.fail(paymentTermsUnavailable);
  }
  const answer = { revision: state.revision, terms: terms.value };
  if (currentPreference === undefined) {
    return Result.succeed(answer);
  }
  const paymentTermId = currentPreference.paymentTermRef.resourceId;
  return Result.succeed({ ...answer, preference: { ...period(currentPreference), paymentTermId } });
};
