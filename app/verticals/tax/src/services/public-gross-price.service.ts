import type { ReadHandlerUnavailable } from '@app/core-runtime';
import { BigDecimal, DateTime, Effect, Option, Order, Result, Schema } from 'effect';

import type {
  ApplicableTaxRuleSetRequest,
  ApplicableTaxRuleSetResponse,
} from '../../shared/apis/applicable-tax-rule-set.ts';
import type { PublicGrossPriceRequest, PublicGrossPriceResponse } from '@app/tax-contracts/public-gross-price';
import type { SellerVatRegimeAtInstantResponse } from '../../shared/apis/seller-vat-regime-at-instant.ts';
import {
  NonNegativeTaxExactRationalSchema,
  taxExactRationalFromDecimal,
} from '@app/tax-contracts/domain/tax-kernel/tax-exact-rational';
import {
  publishedTaxAmountRoundedHalfUp,
  sumTaxMonetaryAmounts,
} from '@app/tax-contracts/domain/tax-kernel/tax-monetary-amount';
import { TaxRelevantTimeSchema } from '@app/tax-contracts/domain/tax-kernel/tax-time';
import { requireLaunchCurrency } from '../domain/launch-coverage.ts';
import {
  LAUNCH_TAX_CATEGORY_FACT_KIND,
  TaxClassificationCodeSchema,
  classifyCatalogSelection,
  launchTaxClassificationInterpretation,
} from '../domain/tax-classification.ts';
import type { TaxClassificationInput } from '../domain/tax-classification.ts';
import { exactTaxOfAmounts } from '../domain/tax-rounding.ts';

type ApplicableRules = Pick<ApplicableTaxRuleSetResponse, 'outcome'> & {
  readonly applicable: readonly Pick<
    ApplicableTaxRuleSetResponse['applicable'][number],
    'effectiveTo' | 'endedEffectiveTo' | 'ratePercent'
  >[];
  readonly completeness: Pick<ApplicableTaxRuleSetResponse['completeness'], 'setFingerprint'>;
};

type RegimeSelection = SellerVatRegimeAtInstantResponse['selection'];
type DeclaredRegimeSelection = Extract<RegimeSelection, { readonly regime: unknown }>;

interface SellerRegimeAtInstant {
  /** When a declared later regime takes over; a price under the regime at the instant is not valid from then. */
  readonly nextChangeAt: Option.Option<DateTime.Utc>;
  readonly selection:
    | Pick<DeclaredRegimeSelection, '_tag' | 'declarationRevisionRef' | 'regime'>
    | Pick<Exclude<RegimeSelection, DeclaredRegimeSelection>, '_tag'>;
}

/** The Tax-owned reads one public gross price is assembled from. */
export interface PublicGrossPriceSources {
  readonly applicableTaxRuleSet: (
    request: ApplicableTaxRuleSetRequest,
  ) => Effect.Effect<ApplicableRules, ReadHandlerUnavailable>;
  /** Whether the regime answering a past instant had been recorded by then. */
  readonly regimeKnownAt: (instant: DateTime.Utc) => Effect.Effect<boolean, ReadHandlerUnavailable>;
  readonly sellerVatRegimeAt: (request: {
    readonly instant: DateTime.Utc;
  }) => Effect.Effect<Option.Option<SellerRegimeAtInstant>, ReadHandlerUnavailable>;
  /** Whether the rules answering a past instant, their corrections and ends had been recorded by then. */
  readonly taxRulesKnownAt: (
    request: Pick<ApplicableTaxRuleSetRequest, 'jurisdiction' | 'taxClassificationCode' | 'taxRelevantTime'>,
  ) => Effect.Effect<boolean, ReadHandlerUnavailable>;
}

type Reason = Extract<PublicGrossPriceResponse, { readonly outcome: 'INDETERMINATE' }>['reason'];

const indeterminate = (reason: Reason): PublicGrossPriceResponse => ({ outcome: 'INDETERMINATE', reason });

const classify = (input: PublicGrossPriceRequest) => {
  if (!Schema.is(TaxClassificationCodeSchema)(input.category)) {
    return Option.none();
  }
  const loose = { productRef: input.productId, variantRef: input.variantId };
  const { packageOption } = input;
  const classification: TaxClassificationInput = {
    catalogSelection:
      packageOption === undefined
        ? loose
        : {
            ...loose,
            packageOption: {
              packageOptionRef: packageOption.packageDefinitionId,
              pinnedContentRevisionRef: `${packageOption.packageDefinitionId}@${packageOption.revision}`,
            },
          },
    evidencePurpose: 'TAX',
    materialCatalogEvidence: [
      {
        _tag: 'CURRENT',
        catalogFactRef: input.factRef,
        catalogFactRevisionRef: input.factRevisionRef,
        factKind: LAUNCH_TAX_CATEGORY_FACT_KIND,
        factValue: input.category,
        ownerEvidenceRef: input.factRevisionRef,
      },
    ],
    materialEvidenceCompleteness: { _tag: 'OWNER_VERIFIED_COMPLETE', ownerEvidenceRef: input.factRevisionRef },
  };
  return Result.getSuccess(classifyCatalogSelection(classification, launchTaxClassificationInterpretation));
};

/** A response bounded by the earliest of the instants at which one of its facts stops holding, when any is known. */
const boundedBy = <Response>(response: Response, boundaries: readonly Option.Option<DateTime.Utc>[]) => {
  const [validUntil] = boundaries
    .flatMap((boundary) => (Option.isSome(boundary) ? [DateTime.formatIso(boundary.value)] : []))
    .toSorted();
  return validUntil === undefined ? response : { ...response, validUntil };
};

/** The amount with Tax of one net amount at one instant, or why Tax cannot establish it then. */
const grossAt = Effect.fnUntraced(function* grossAt(
  netInput: string,
  classification: typeof TaxClassificationCodeSchema.Type,
  now: DateTime.Utc,
  sources: PublicGrossPriceSources,
): Effect.fn.Return<PublicGrossPriceResponse, ReadHandlerUnavailable> {
  // The request schema admits non-negative decimals only, which are exact rationals.
  const net = NonNegativeTaxExactRationalSchema.make(Option.getOrThrow(taxExactRationalFromDecimal(netInput)));
  const netAmount = publishedTaxAmountRoundedHalfUp(net);
  const regime = yield* sources.sellerVatRegimeAt({ instant: now });
  if (Option.isNone(regime) || !('regime' in regime.value.selection)) {
    return indeterminate('SELLER_VAT_REGIME');
  }
  const { declarationRevisionRef, regime: sellerRegime } = regime.value.selection;
  const { nextChangeAt } = regime.value;
  const observedAt = DateTime.formatIso(now);
  if (sellerRegime === 'NON_PAYER') {
    const untaxed = {
      currencyCode: netAmount.currency,
      grossAmount: netAmount.amount,
      observedAt,
      outcome: 'GROSS' as const,
      ownerRevision: `seller-vat-regime:${declarationRevisionRef.revision}`,
    };
    return boundedBy(untaxed, [nextChangeAt]) satisfies PublicGrossPriceResponse;
  }
  const rules = yield* sources.applicableTaxRuleSet({
    jurisdiction: 'CZ_DOMESTIC',
    taxClassificationCode: classification,
    taxRelevantTime: TaxRelevantTimeSchema.make(now),
  });
  const [rule, ...others] = rules.applicable;
  if (rules.outcome !== 'SELECTED' || rule === undefined || others.length > 0) {
    return indeterminate('TAX_RULE');
  }
  const vat = publishedTaxAmountRoundedHalfUp(
    exactTaxOfAmounts([{ amount: net, amountBasis: 'NET' }], { _tag: 'TAXABLE', ratePercent: rule.ratePercent }),
  );
  const gross = {
    currencyCode: netAmount.currency,
    grossAmount: sumTaxMonetaryAmounts([netAmount, vat]).amount,
    observedAt,
    outcome: 'GROSS' as const,
    ownerRevision: `seller-vat-regime:${declarationRevisionRef.revision}:${rules.completeness.setFingerprint}`,
    vatRatePercent: rule.ratePercent,
  };
  const response: PublicGrossPriceResponse = boundedBy(gross, [rule.effectiveTo, rule.endedEffectiveTo, nextChangeAt]);
  return response;
});

const byAmount = Order.mapInput(BigDecimal.Order, (amount: string) => Option.getOrThrow(BigDecimal.fromString(amount)));

/** The most instants one charge is priced at, however often its rules and regimes changed within it. */
const MAXIMUM_INSTANTS_PER_CHARGE = 20;

interface PricedCharge {
  readonly classification: typeof TaxClassificationCodeSchema.Type;
  readonly netAmount: string;
  readonly sources: PublicGrossPriceSources;
  readonly until: DateTime.Utc;
}

/**
 * Whether the facts behind a past amount had been recorded by that instant: a regime, rule, correction or end recorded
 * afterwards states what was not charged then. A seller that paid no VAT rests on no rule.
 */
const knownThen = Effect.fnUntraced(function* knownThen(
  { classification, sources }: PricedCharge,
  instant: DateTime.Utc,
  { vatRatePercent }: { readonly vatRatePercent?: string | undefined },
) {
  if (!(yield* sources.regimeKnownAt(instant))) {
    return false;
  }
  return (
    vatRatePercent === undefined ||
    (yield* sources.taxRulesKnownAt({
      jurisdiction: 'CZ_DOMESTIC',
      taxClassificationCode: classification,
      taxRelevantTime: TaxRelevantTimeSchema.make(instant),
    }))
  );
});

/**
 * The amounts with Tax of one charge, at `instant` and at every later instant of it where a rule or regime changes, or
 * none when Tax cannot establish one of them.
 */
const amountsFrom = Effect.fnUntraced(function* amountsFrom(
  charge: PricedCharge,
  instant: DateTime.Utc,
  remaining: number,
): Effect.fn.Return<Option.Option<readonly string[]>, ReadHandlerUnavailable> {
  const stated = yield* grossAt(charge.netAmount, charge.classification, instant, charge.sources);
  if (stated.outcome !== 'GROSS' || remaining === 0 || !(yield* knownThen(charge, instant, stated))) {
    return Option.none<readonly string[]>();
  }
  const next = Option.fromUndefinedOr(stated.validUntil).pipe(
    Option.flatMap((bound) => DateTime.make(bound)),
    Option.map(DateTime.toUtc),
    Option.filter((bound) => DateTime.isLessThan(bound, charge.until) && DateTime.isGreaterThan(bound, instant)),
  );
  if (Option.isNone(next)) {
    return Option.some<readonly string[]>([stated.grossAmount]);
  }
  const later = yield* amountsFrom(charge, next.value, remaining - 1);
  return later.pipe(Option.map((rest): readonly string[] => [stated.grossAmount, ...rest]));
});

/**
 * The lowest amount with Tax anybody was charged in the prior period, none when Tax cannot establish it for every
 * instant of that period or the category was stated only during it.
 */
const lowestPriorGross = Effect.fnUntraced(function* lowestPriorGross(
  priorPrice: NonNullable<PublicGrossPriceRequest['priorPrice']>,
  classification: typeof TaxClassificationCodeSchema.Type,
  sources: PublicGrossPriceSources,
) {
  const statedSince = DateTime.make(priorPrice.categoryStatedSince);
  const amounts = yield* Effect.forEach(
    priorPrice.charges,
    ({ from, netAmount, to }) => {
      const period = Option.all({ from: DateTime.make(from), since: statedSince, until: DateTime.make(to) });
      return Option.isNone(period) || DateTime.isGreaterThan(period.value.since, period.value.from)
        ? Effect.succeed(Option.none<readonly string[]>())
        : amountsFrom(
            { classification, netAmount, sources, until: DateTime.toUtc(period.value.until) },
            DateTime.toUtc(period.value.from),
            MAXIMUM_INSTANTS_PER_CHARGE,
          );
    },
    { concurrency: 1 },
  );
  return Option.all(amounts).pipe(
    Option.flatMap((established) => Option.fromUndefinedOr(established.flat().toSorted(byAmount)[0])),
  );
});

/**
 * The amount a consumer pays for one publicly stated net price of an ordinary Czech domestic sale at `now`: the rate of
 * the seller's one applicable Tax Rule for the classification Tax derives, rounded as Tax rounds a Taxable Supply Unit.
 * A seller that does not pay VAT is charged none. Anything Tax cannot establish is stated, never a default rate. For a
 * declared reduction it also states the lowest amount of the prior period, computed the same way at each past instant.
 */
export const resolvePublicGrossPrice = Effect.fn('PublicGrossPrice.resolve')(function* resolve(
  input: PublicGrossPriceRequest,
  now: DateTime.Utc,
  sources: PublicGrossPriceSources,
) {
  if (Result.isFailure(requireLaunchCurrency(input.currencyCode))) {
    return indeterminate('CURRENCY');
  }
  const classification = classify(input);
  if (Option.isNone(classification)) {
    return indeterminate('CLASSIFICATION');
  }
  const { classificationCode } = classification.value;
  const current = yield* grossAt(input.netAmount, classificationCode, now, sources);
  if (current.outcome !== 'GROSS' || input.priorPrice === undefined) {
    return current;
  }
  const lowest = yield* Effect.option(lowestPriorGross(input.priorPrice, classificationCode, sources));
  const reference = Option.flatten(lowest);
  return Option.isSome(reference) && Order.isGreaterThan(byAmount)(reference.value, current.grossAmount)
    ? { ...current, referenceGrossAmount: reference.value }
    : current;
});
