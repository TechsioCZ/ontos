import { Array as Arr, Match, Option, Order, Result, Schema, pipe } from 'effect';

import { isBillingDocumentRecord, originalUnitBaseline } from './accepted-tax-terms.ts';
import type { AcceptedTaxTerms, OriginalUnitBaseline } from './accepted-tax-terms.ts';
import {
  NonNegativeTaxExactRationalSchema,
  addTaxExactRationals,
  divideTaxExactRationals,
  isNonNegativeTaxExactRational,
  multiplyTaxExactRationals,
  subtractTaxExactRationals,
  taxExactRationalFromMinorUnits,
} from '@app/tax-contracts/domain/tax-kernel/tax-exact-rational';
import type { TaxExactRational } from '@app/tax-contracts/domain/tax-kernel/tax-exact-rational';
import { amountInBasis, exactTaxOfAmounts } from './tax-rounding.ts';
import { TAX_HISTORICAL_INPUT_UNRESOLVED } from '../../shared/domain/tax-kernel/tax-historical-input-outcome.ts';
import {
  CZK_MINOR_UNITS_PER_MAJOR_UNIT,
  publishedTaxAmountRoundedHalfUp,
  signedTaxMonetaryAmountFromMinorUnits,
  signedTaxMonetaryAmountMinorUnits,
  sumTaxMonetaryAmounts,
  taxMonetaryAmountMinorUnits,
} from '@app/tax-contracts/domain/tax-kernel/tax-monetary-amount';
import type { TaxMonetaryAmount } from '@app/tax-contracts/domain/tax-kernel/tax-monetary-amount';
import { correctionComponentOf, isUnresolvedUnit } from '../../shared/domain/tax-kernel/tax-correction-delta.ts';
import type {
  AcceptedCumulativeCorrectionState,
  CumulativeUnitTaxState,
  OutOfBoundsUnit,
  TaxCorrectionChange,
  TaxCorrectionOutcome,
  TaxCorrectionRequest,
  TaxCorrectionUnitDelta,
  TaxCorrectionUnitRequest,
  UnresolvedUnit,
} from '../../shared/domain/tax-kernel/tax-correction-delta.ts';

export {
  CumulativeUnitTaxStateSchema,
  HistoryOwnerUnavailableSchema,
  OriginalRecordUnavailableSchema,
  TaxCorrectionDeltaSchema,
  TaxCorrectionHistoricalInputUnresolvedSchema,
  TaxCorrectionOutOfBoundsSchema,
  TaxCorrectionRequestSchema,
} from '../../shared/domain/tax-kernel/tax-correction-delta.ts';
export type {
  AcceptedCumulativeCorrectionState,
  TaxCorrectionChange,
  TaxCorrectionDelta,
  TaxCorrectionOutcome,
  TaxCorrectionRequest,
  TaxCorrectionUnitRequest,
} from '../../shared/domain/tax-kernel/tax-correction-delta.ts';

const isNonNegative = Schema.is(NonNegativeTaxExactRationalSchema);

const exactValueOf = (amount: TaxMonetaryAmount): TaxExactRational =>
  taxExactRationalFromMinorUnits(taxMonetaryAmountMinorUnits(amount), CZK_MINOR_UNITS_PER_MAJOR_UNIT);

const isAtMost = (value: TaxExactRational, limit: TaxExactRational) =>
  isNonNegativeTaxExactRational(subtractTaxExactRationals(limit, value));

/**
 * Revision 2 freezes each unit's allocated shipping hellers. A goods-only correction preserves them exactly.
 * A partial shipping reversal uses the remaining fraction of that original allocation, so it cannot move a
 * heller to another unit. A full reversal removes the recorded amount, including any allocated remainder.
 */
const remainingShippingVat = (baseline: OriginalUnitBaseline, shipping: TaxExactRational) => {
  const original = baseline.originalShippingTax;
  if (original === undefined || baseline.originalShippingBasis.numerator === '0') {
    return original;
  }
  const remaining = Option.getOrThrow(divideTaxExactRationals(shipping, baseline.originalShippingBasis));
  return publishedTaxAmountRoundedHalfUp(
    NonNegativeTaxExactRationalSchema.make(multiplyTaxExactRationals(exactValueOf(original), remaining)),
  );
};

/** Keep raw contributions for the audit adjustment. Revision 1 retains the original combined rounding. */
const publishedTaxOf = (baseline: OriginalUnitBaseline, line: TaxExactRational, shipping: TaxExactRational) => {
  const lineAmount = { amount: NonNegativeTaxExactRationalSchema.make(line), amountBasis: baseline.lineAmountBasis };
  const exact = exactTaxOfAmounts(
    baseline.shippingAmountBasis === undefined
      ? [lineAmount]
      : [
          lineAmount,
          { amount: NonNegativeTaxExactRationalSchema.make(shipping), amountBasis: baseline.shippingAmountBasis },
        ],
    baseline.treatment,
  );
  const shippingVat = remainingShippingVat(baseline, shipping);
  const published =
    shippingVat === undefined
      ? publishedTaxAmountRoundedHalfUp(exact)
      : sumTaxMonetaryAmounts([
          publishedTaxAmountRoundedHalfUp(exactTaxOfAmounts([lineAmount], baseline.treatment)),
          shippingVat,
        ]);
  return { adjustment: subtractTaxExactRationals(exactValueOf(published), exact), exact, published };
};

/** The original record is the initial Accepted state of every unit (#948 F19). */
const initialState = (baseline: OriginalUnitBaseline): CumulativeUnitTaxState => ({
  remainingLineBasis: baseline.originalLineBasis,
  remainingPublishedTax: baseline.originalPublishedTax,
  remainingQuantity: NonNegativeTaxExactRationalSchema.make(baseline.originalQuantity),
  remainingShippingBasis: baseline.originalShippingBasis,
});

const previousStateOf = (baseline: OriginalUnitBaseline, expected: AcceptedCumulativeCorrectionState) =>
  Match.value(expected).pipe(
    Match.tagsExhaustive({
      ACCEPTED: ({ state }) => state,
      NO_ACCEPTED_CORRECTION: () => initialState(baseline),
    }),
  );

/**
 * An Accepted state can only have followed from the original record by this arithmetic: remaining quantity and
 * Shipping share within the original, the remaining Line Commercial Value at most the original value per remaining
 * quantity (quantity reductions keep it pro rata, value reductions only lower it, so no goods value is left once no
 * quantity is left), and published at the original treatment and boundary. Anything else is an unresolved historical input for Billing to recover, not a state TAX repairs
 * (#947 F13-F14, #948 F7).
 */
const followsFromOriginalRecord = (baseline: OriginalUnitBaseline, state: CumulativeUnitTaxState) =>
  isAtMost(state.remainingQuantity, baseline.originalQuantity) &&
  isAtMost(
    multiplyTaxExactRationals(state.remainingLineBasis, baseline.originalQuantity),
    multiplyTaxExactRationals(baseline.originalLineBasis, state.remainingQuantity),
  ) &&
  isAtMost(state.remainingShippingBasis, baseline.originalShippingBasis) &&
  publishedTaxOf(baseline, state.remainingLineBasis, state.remainingShippingBasis).published.amount ===
    state.remainingPublishedTax.amount;

/**
 * Next remaining goods component (quantity and Line Commercial Value) from at most one goods change. A quantity
 * reduction removes the same share of the remaining Line Commercial Value as of the remaining quantity, so earlier
 * value corrections are respected and returning the last quantity leaves no goods value. A Line Commercial Value
 * reduction converts its delta into the baseline's recorded line basis at the unit's own treatment before moving
 * that component, and never touches the quantity (F5; #948 F8, F10-F11, F22, F25).
 */
const nextGoods = (
  baseline: OriginalUnitBaseline,
  previous: CumulativeUnitTaxState,
  change: TaxCorrectionChange | undefined,
): Result.Result<{ line: TaxExactRational; quantity: TaxExactRational }, 'QUANTITY'> => {
  if (change === undefined) {
    return Result.succeed({ line: previous.remainingLineBasis, quantity: previous.remainingQuantity });
  }
  return Match.value(change).pipe(
    Match.tagsExhaustive({
      QUANTITY: ({ quantityDelta }) => {
        const quantity = addTaxExactRationals(previous.remainingQuantity, quantityDelta);
        return isNonNegativeTaxExactRational(quantity)
          ? Result.fromOption(
              divideTaxExactRationals(quantity, previous.remainingQuantity),
              () => 'QUANTITY' as const,
            ).pipe(
              Result.map((share) => ({
                line: multiplyTaxExactRationals(previous.remainingLineBasis, share),
                quantity,
              })),
            )
          : Result.fail('QUANTITY' as const);
      },
      VALUE: ({ amountBasis, valueDelta }) => {
        const delta = amountInBasis(valueDelta, amountBasis, baseline.lineAmountBasis, baseline.treatment);
        return Result.succeed({
          line: addTaxExactRationals(previous.remainingLineBasis, delta),
          quantity: previous.remainingQuantity,
        });
      },
    }),
  );
};

/**
 * Next remaining Shipping share from at most one explicit Shipping-value change, converted into the recorded
 * Shipping basis, NET or GROSS, at the original unit's own treatment (Unit 12 decision 5, 907-Q07). A unit without
 * a recorded Shipping component has nothing to convert into: its remaining Shipping is 0, so any reduction stays
 * negative and is out of bounds. A quantity change never moves it, so arithmetic never invents a Shipping refund
 * ("never 1/quantity", H5).
 */
const nextShipping = (
  baseline: OriginalUnitBaseline,
  previous: CumulativeUnitTaxState,
  change: TaxCorrectionChange | undefined,
): TaxExactRational =>
  change === undefined
    ? previous.remainingShippingBasis
    : Match.value(change).pipe(
        Match.tagsExhaustive({
          QUANTITY: () => previous.remainingShippingBasis,
          VALUE: ({ amountBasis, valueDelta }) =>
            addTaxExactRationals(
              previous.remainingShippingBasis,
              baseline.shippingAmountBasis === undefined
                ? valueDelta
                : amountInBasis(valueDelta, amountBasis, baseline.shippingAmountBasis, baseline.treatment),
            ),
        }),
      );

/**
 * Reports every failing component of a correction instead of the first one (#948 F16, F24): a returned quantity
 * beyond the remaining quantity is `EXCEEDS_REMAINING_QUANTITY`, and a line value or Shipping basis that would go
 * negative is `EXCEEDS_REMAINING_BASIS_COMPONENT`. A unit therefore appears at most twice, once per reason.
 */
const calculateUnit = (
  terms: AcceptedTaxTerms,
  request: TaxCorrectionUnitRequest,
): Result.Result<TaxCorrectionUnitDelta, UnresolvedUnit | readonly OutOfBoundsUnit[]> => {
  const { taxableSupplyUnitId } = request;
  const baselineOption = originalUnitBaseline(terms, taxableSupplyUnitId);
  if (Option.isNone(baselineOption)) {
    return Result.fail({ reason: 'UNIT_NOT_IN_ORIGINAL_RECORD', taxableSupplyUnitId });
  }
  const baseline = baselineOption.value;
  const previous = previousStateOf(baseline, request.expectedPreviousState);
  if (!followsFromOriginalRecord(baseline, previous)) {
    return Result.fail({ reason: 'STATE_INCONSISTENT_WITH_ORIGINAL_RECORD', taxableSupplyUnitId });
  }

  const goodsChange = Arr.findFirst(request.changes, (change) => correctionComponentOf(change) === 'GOODS');
  const shippingChange = Arr.findFirst(request.changes, (change) => correctionComponentOf(change) === 'SHIPPING');

  const goods = nextGoods(baseline, previous, Option.getOrUndefined(goodsChange));
  const shipping = nextShipping(baseline, previous, Option.getOrUndefined(shippingChange));

  const quantityOutOfBounds = Result.isFailure(goods);
  const lineOutOfBounds = Result.isSuccess(goods) && !isNonNegative(goods.success.line);
  const shippingOutOfBounds = !isNonNegative(shipping);

  const outOfBounds: OutOfBoundsUnit[] = [
    ...(quantityOutOfBounds ? [{ reason: 'EXCEEDS_REMAINING_QUANTITY' as const, taxableSupplyUnitId }] : []),
    ...(lineOutOfBounds || shippingOutOfBounds
      ? [{ reason: 'EXCEEDS_REMAINING_BASIS_COMPONENT' as const, taxableSupplyUnitId }]
      : []),
  ];
  if (Arr.isReadonlyArrayNonEmpty(outOfBounds)) {
    return Result.fail(
      Arr.sort(
        outOfBounds,
        Order.mapInput(Order.String, (unit: OutOfBoundsUnit) => unit.reason),
      ),
    );
  }

  // `.make` re-validates and brands each component for `proposedNext`; it cannot throw here because the
  // out-of-bounds check above already rejected every negative one.
  const line = NonNegativeTaxExactRationalSchema.make(
    Result.isSuccess(goods) ? goods.success.line : previous.remainingLineBasis,
  );
  const quantity = NonNegativeTaxExactRationalSchema.make(
    Result.isSuccess(goods) ? goods.success.quantity : previous.remainingQuantity,
  );
  const remainingShipping = NonNegativeTaxExactRationalSchema.make(shipping);
  const tax = publishedTaxOf(baseline, line, remainingShipping);
  return Result.succeed({
    exactTaxContribution: tax.exact,
    expectedPreviousState: request.expectedPreviousState,
    previous,
    proposedNext: {
      remainingLineBasis: line,
      remainingPublishedTax: tax.published,
      remainingQuantity: quantity,
      remainingShippingBasis: remainingShipping,
    },
    taxableSupplyUnitId,
    taxCorrectionDelta: signedTaxMonetaryAmountFromMinorUnits(
      taxMonetaryAmountMinorUnits(tax.published) - taxMonetaryAmountMinorUnits(previous.remainingPublishedTax),
    ),
    taxRoundingAdjustment: tax.adjustment,
    treatment: baseline.treatment,
  });
};

const byUnitId = Order.mapInput(
  Order.String,
  ({ taxableSupplyUnitId }: TaxCorrectionUnitRequest) => taxableSupplyUnitId,
);

/**
 * Calculates the next Tax Correction Delta of a supported return/correction from the Authoritative Original Accepted
 * Record and each unit's Accepted Cumulative Correction State only. Per unit, the new cumulative published Tax is
 * calculated under the recorded rounding revision, and the delta is that minus the previous
 * Accepted published Tax, so partial corrections never drift and full exhaustion of the original basis leaves exactly
 * 0.00 CZK. Units are calculated independently: no remainder or balancing amount crosses units. Pure and
 * order-independent; it consumes no Accepted state (#948 F17-F24, #946 F16, F19, #907 F186-F192).
 */
export const calculateTaxCorrectionDelta = (request: TaxCorrectionRequest): TaxCorrectionOutcome => {
  // H10: the original record of a correction is the accepted Billing Document. `TaxCorrectionRequestSchema`'s
  // decode-time filter guarantees this at every public boundary, so `Option.getOrThrow` here cannot fail
  // (the same "cannot fail" idiom `tax-rounding.ts` uses for its own decode-guaranteed invariants).
  const authoritativeRecord = Option.getOrThrow(
    Option.liftPredicate(request.acceptedTaxTerms.authoritativeRecord, isBillingDocumentRecord),
  );
  const calculations = pipe(
    Arr.sort(request.units, byUnitId),
    Arr.map((unit) => calculateUnit(request.acceptedTaxTerms, unit)),
  );
  const issues = Arr.getFailures(calculations);
  const unresolved = issues.filter(isUnresolvedUnit);
  const outOfBounds = issues.flatMap((issue) => (isUnresolvedUnit(issue) ? [] : issue));
  const { decision, result } = request.acceptedTaxTerms.finalTax;
  return Result.match(Result.all(calculations), {
    onFailure: (): TaxCorrectionOutcome =>
      Arr.isReadonlyArrayNonEmpty(unresolved)
        ? { _tag: TAX_HISTORICAL_INPUT_UNRESOLVED, unresolved: { _tag: 'UNITS', units: unresolved } }
        : { _tag: 'TAX_CORRECTION_OUT_OF_BOUNDS', units: outOfBounds },
    onSuccess: (units): TaxCorrectionOutcome => ({
      _tag: 'TAX_CORRECTION_DELTA',
      correctionEventRef: request.correctionEventRef,
      correctionReason: request.correctionReason,
      correctionTaxDelta: signedTaxMonetaryAmountFromMinorUnits(
        units.reduce((total, unit) => total + signedTaxMonetaryAmountMinorUnits(unit.taxCorrectionDelta), 0n),
      ),
      currency: result.currency,
      originalOrderLineage: request.acceptedTaxTerms.orderLineage,
      originalRecord: authoritativeRecord,
      originalTaxDecisionId: decision.decisionId,
      taxRoundingPolicy: result.taxRoundingPolicy,
      units,
    }),
  });
};
