/**
 * The Purchase Currency of a display context is decided for the Purchasing Subject that holds it (ADR-0036, #1419
 * CTX-05/BR-04). A storefront request has no signed-in subject yet, so its decision is provisional: it is made for no
 * customer, and the customer's own context decides again for the real subject from the same Current policy and the
 * Pricing support sealed in the storefront reference. A currency that is no longer allowed for that subject is refused.
 */
import { selectPurchaseCurrency } from '../../shared/domain/purchase-currency-resolution.ts';
import type {
  CurrencyPolicyDecision,
  PurchaseCurrencySubject,
} from '../../shared/domain/purchase-currency-resolution.ts';
import type { PurchasingContextFacts } from './purchasing-context-reference.service.ts';

/** The subject a storefront request is decided for before any customer is known: no Guest, no owner record. */
export const NO_SUBJECT_YET_CURRENCY_SUBJECT = {
  guestEvidenceRef: 'ccc:display-only:no-subject-yet',
  guestSessionRef: 'ccc:display-only:no-subject-yet',
  kind: 'GUEST',
} as const satisfies PurchaseCurrencySubject;

/**
 * The storefront reference's currency, decided again over the policy Current for the customer's own subject and the
 * Pricing support sealed in the reference. A choice the policy or Pricing no longer allows is not selected.
 */
export const reselectDisplayCurrency = ({
  policy,
  source,
}: {
  readonly policy: CurrencyPolicyDecision;
  readonly source: Pick<
    PurchasingContextFacts,
    'currencyCode' | 'explicitCurrency' | 'supportUnvalidated' | 'supportedCurrencies'
  >;
}) =>
  selectPurchaseCurrency({
    explicitChoice: source.explicitCurrency === '1' ? source.currencyCode : undefined,
    policy,
    // A reference issued without asking Pricing seals no currency support: the policy alone decides, and the context stays marked.
    pricing: {
      supportedCurrencies:
        source.supportUnvalidated === '1' ? policy.allowedCurrencies : (source.supportedCurrencies?.split(',') ?? []),
    },
  });

/** The mark a customer's context inherits from the storefront reference it is issued on: what was not validated stays so. */
export const inheritedSupportMark = (
  source: Pick<PurchasingContextFacts, 'supportUnvalidated' | 'supportedCurrencies'>,
): Pick<PurchasingContextFacts, 'supportUnvalidated'> =>
  source.supportUnvalidated === '1' ? { supportUnvalidated: '1' } : {};
