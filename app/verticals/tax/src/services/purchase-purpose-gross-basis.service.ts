/**
 * TAX's GROSS monetary basis of one purchase candidate, before any discount (#1957, #894, #1808, PO decision H4, E29).
 *
 * The decision of who the holder is, which Pricing terms stand, which Tax applies and whether the customer is shown GROSS
 * is the merchandise Tax's own (`evaluateVerified`): this module reuses that evaluation and only states what follows from
 * it. Each line is its published NET value plus the Tax TAX decided for the Taxable Supply Units of that occurrence, so the
 * GROSS amount is TAX's own and never a caller's. NET is never relabelled: a customer shown NET gets no GROSS basis. The
 * statement is recorded by TAX and named by an evidence reference bound to the candidate, the verified holder, the exact
 * lines and a validity window; a consumer that holds only the reference asks TAX whether it is still what TAX stated.
 */
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import type {
  PurchasePurposePricingVerificationRequest,
  PurchasePurposePricingVerifiedSubject,
} from '@app/pricing-contracts/domain/purchase-purpose-pricing';
import type { ReadHandlerUnavailable } from '@app/core-runtime';
import { trustedNowAtLatest, trustedNowAtEarliest } from '@app/core-runtime';
import {
  TaxGrossBasisStatedSchema,
  TAX_GROSS_BASIS_VALIDITY_SECONDS,
} from '@app/tax-contracts/domain/purchase-purpose-gross-basis-contracts';
import type {
  PurchasePurposeGrossBasisResponse,
  PurchasePurposeGrossBasisVerificationRequest,
  PurchasePurposeGrossBasisVerificationResponse,
  TaxGrossBasisStated,
} from '@app/tax-contracts/domain/purchase-purpose-gross-basis-contracts';
import type { TaxEvaluationResponseContract } from '@app/tax-contracts/domain/tax-evaluation-contracts';
import type { PurchasePurposeTaxResponse } from '@app/tax-contracts/domain/purchase-purpose-tax-contracts';
import { DateTime, Effect, Match, Option, Schema } from 'effect';

import type { FoundGrossBasis, RecordedGrossBasis } from '../persistence/purchase-gross-basis-evidence-persistence.ts';
import { evaluateVerified } from './purchase-purpose-tax.service.ts';
import type {
  PricingCandidateView,
  PricingCurrent,
  PurchasePurposeTaxCandidate,
  PurchasePurposeTaxPorts,
} from './purchase-purpose-tax.service.ts';

type Taxed = Extract<PurchasePurposeTaxResponse, { readonly status: 'TAXED' }>;
type NotTaxed = Exclude<PurchasePurposeTaxResponse, { readonly status: 'TAXED' }>;

export interface GrossBasisEvidencePorts {
  /** The statement TAX recorded under this reference, if any, in the operation's own Tenant and company. */
  readonly find: (evidenceRef: string) => Effect.Effect<Option.Option<FoundGrossBasis>, ReadHandlerUnavailable>;
  readonly record: (recorded: RecordedGrossBasis) => Effect.Effect<void, ReadHandlerUnavailable>;
}

export interface PurchasePurposeGrossBasisPorts<
  Pricing extends PricingCandidateView = PurchasePurposePricingVerificationRequest,
> extends PurchasePurposeTaxPorts<Pricing> {
  readonly evidence: GrossBasisEvidencePorts;
}

/** A canonical decimal: no sign for zero and no trailing zero of the fraction. */
interface Decimal {
  readonly coefficient: bigint;
  readonly scale: number;
}

const decimalOf = (value: string): Decimal => {
  const negative = value.startsWith('-');
  const [integer = '0', fraction = ''] = (negative ? value.slice(1) : value).split('.');
  const coefficient = BigInt(`${integer}${fraction}`);
  return { coefficient: negative ? -coefficient : coefficient, scale: fraction.length };
};

const formatDecimal = ({ coefficient, scale }: Decimal): string => {
  let trimmed = coefficient;
  let places = scale;
  while (places > 0 && trimmed % 10n === 0n) {
    trimmed /= 10n;
    places -= 1;
  }
  if (places === 0) {
    return trimmed.toString();
  }
  const negative = trimmed < 0n;
  const digits = (negative ? -trimmed : trimmed).toString().padStart(places + 1, '0');
  return `${negative ? '-' : ''}${digits.slice(0, digits.length - places)}.${digits.slice(digits.length - places)}`;
};

/** The exact sum of decimals of any scale. */
export const addDecimals = (left: string, right: string): string => {
  const a = decimalOf(left);
  const b = decimalOf(right);
  const scale = Math.max(a.scale, b.scale);
  return formatDecimal({
    coefficient: a.coefficient * 10n ** BigInt(scale - a.scale) + b.coefficient * 10n ** BigInt(scale - b.scale),
    scale,
  });
};

type Decided = Extract<
  Extract<TaxEvaluationResponseContract, { readonly _tag: 'EVALUATED' }>['outcome'],
  { readonly _tag: 'TAX_DETERMINED' }
>;

/** The Tax TAX decided for each occurrence: the sum of its units' published amounts, joined by unit identity. */
const taxByOccurrence = (outcome: Decided): ReadonlyMap<string, string> => {
  const occurrenceOfUnit = new Map(
    outcome.decision.units.map(({ taxableSupplyUnit }) => [
      taxableSupplyUnit.unitId,
      taxableSupplyUnit.mapping.occurrenceId,
    ]),
  );
  const totals = new Map<string, string>();
  for (const unit of outcome.result.units) {
    const occurrenceId = occurrenceOfUnit.get(unit.taxableSupplyUnitId);
    if (occurrenceId !== undefined) {
      totals.set(occurrenceId, addDecimals(totals.get(occurrenceId) ?? '0', unit.publishedTaxAmount.amount));
    }
  }
  return totals;
};

export const grossBasisHolderHash = (holder: PurchasePurposePricingVerifiedSubject): string =>
  computeCanonicalValueHash(holder);

const evidenceRefOf = (input: {
  readonly candidateDigest: string;
  readonly holder: PurchasePurposePricingVerifiedSubject;
  readonly legalEntityId: string;
  readonly lines: TaxGrossBasisStated['lines'];
  readonly pricingTermsRef: string;
  readonly tenantId: string;
  readonly validUntil: string;
}): string => `tax:gross-basis:${computeCanonicalValueHash(input)}`;

/**
 * The lines TAX states: per occurrence the published NET, the Tax TAX decided for it and their exact sum. The Tax of the
 * lines must add up to the purchase Tax total TAX decided (the same rounded unit amounts), so the GROSS of the lines and
 * TAX's total never differ by a rounding cent; when they do not, TAX states no basis rather than a different one.
 */
const statedLinesOf = (
  pricing: PricingCurrent,
  taxed: Taxed,
  tax: ReadonlyMap<string, string>,
  taxTotal: string,
): Option.Option<TaxGrossBasisStated['lines']> => {
  const lines = pricing.terms.result.lines.map(({ occurrenceId, publishedLineValue }) => {
    const lineTax = taxed.displayMode === 'NO_TAX_ADDED' ? '0' : tax.get(occurrenceId);
    return lineTax === undefined
      ? Option.none()
      : Option.some({
          amount: addDecimals(publishedLineValue.amount, lineTax),
          netAmount: publishedLineValue.amount,
          occurrenceId,
          taxAmount: lineTax,
        });
  });
  return Option.all(lines).pipe(
    Option.filter((stated) => {
      let sum = '0';
      for (const { taxAmount } of stated) {
        sum = addDecimals(sum, taxAmount);
      }
      return sum === formatDecimal(decimalOf(taxTotal));
    }),
  );
};

const unavailableAnswer = (answer: Pick<Taxed, 'candidateDigest' | 'pricingTermsRef'>): NotTaxed => ({
  candidateDigest: answer.candidateDigest,
  pricingTermsRef: answer.pricingTermsRef,
  retryable: true,
  source: 'TAX_STATE',
  status: 'UNAVAILABLE',
});

/** The GROSS basis of the exact candidate TAX is told, or why TAX states none. */
export const grossPurchasePurposeBasis = Effect.fn('PurchasePurposeGrossBasis.issue')(function* issue<
  Pricing extends PricingCandidateView,
>(
  request: PurchasePurposeTaxCandidate<Pricing>,
  ports: PurchasePurposeGrossBasisPorts<Pricing>,
): Effect.fn.Return<PurchasePurposeGrossBasisResponse> {
  const decided = yield* evaluateVerified(request, ports, 'FIRST_HOP');
  if (decided.kind === 'ANSWER') {
    return decided.answer;
  }
  const { answer, detail } = decided;
  if (answer.status !== 'TAXED') {
    return answer;
  }
  const digested = { candidateDigest: answer.candidateDigest, pricingTermsRef: answer.pricingTermsRef };
  // NET stays NET: the customer is shown NET, so TAX states no GROSS basis and never relabels one.
  if (answer.displayMode === 'NET') {
    return { ...digested, displayMode: 'NET', status: 'NET_BASIS_APPLIES' };
  }
  if (!answer.verifiedForReadiness) {
    return { ...digested, fact: 'TAX_ELIGIBILITY_EVIDENCE', status: 'MISSING_FACT' };
  }
  const { evaluation, pricing } = detail;
  const taxed = Match.value(evaluation).pipe(
    Match.tag('EVALUATED', ({ outcome }) =>
      Match.value(outcome).pipe(
        Match.tag('TAX_DETERMINED', (determined) => ({
          byLine: taxByOccurrence(determined),
          total: determined.result.purchaseTaxTotal.amount,
        })),
        Match.orElse(() => ({ byLine: new Map<string, string>(), total: '0' })),
      ),
    ),
    Match.orElse(() => ({ byLine: new Map<string, string>(), total: '0' })),
  );
  const lines = statedLinesOf(pricing, answer, taxed.byLine, taxed.total);
  if (Option.isNone(lines)) {
    return { ...digested, fact: 'REQUIRED_INPUT', status: 'MISSING_FACT' };
  }
  const clock = yield* trustedNowAtEarliest.pipe(Effect.option);
  if (Option.isNone(clock)) {
    return { ...digested, retryable: true, source: 'TAX_STATE', status: 'UNAVAILABLE' };
  }
  const issuedAt = clock.value;
  const validUntil = DateTime.add(issuedAt, { seconds: TAX_GROSS_BASIS_VALIDITY_SECONDS });
  const evidenceRef = evidenceRefOf({
    candidateDigest: answer.candidateDigest,
    holder: answer.subject,
    legalEntityId: ports.trusted.legalEntityId,
    lines: lines.value,
    pricingTermsRef: answer.pricingTermsRef,
    tenantId: request.pricing.decision.tenantId,
    validUntil: DateTime.formatIso(validUntil),
  });
  const stated: TaxGrossBasisStated = {
    candidateDigest: answer.candidateDigest,
    currencyCode: 'CZK',
    displayMode: answer.displayMode,
    evidenceRef,
    holder: answer.subject,
    lines: lines.value,
    observedAt: issuedAt,
    pricingTermsRef: answer.pricingTermsRef,
    validUntil,
  };
  const recorded = yield* Schema.encodeEffect(TaxGrossBasisStatedSchema)(stated).pipe(
    Effect.flatMap((encoded) =>
      ports.evidence.record({
        candidateDigest: answer.candidateDigest,
        evidenceRef,
        holderHash: grossBasisHolderHash(answer.subject),
        issuedAt,
        stated: encoded,
        validUntil,
      }),
    ),
    Effect.option,
  );
  return Option.isNone(recorded) ? unavailableAnswer(answer) : { ...stated, status: 'GROSS_BASIS' };
});

/**
 * Whether TAX still stands behind the statement a reference names, for exactly the candidate and holder the caller
 * believes. The answer is TAX's own record, never the request's: an unknown reference, another candidate, another holder
 * and another validity are the same answer, and an expired one is told apart only for a statement that matches.
 */
export const verifyGrossPurchasePurposeBasis = Effect.fn('PurchasePurposeGrossBasis.verify')(function* verify(
  request: PurchasePurposeGrossBasisVerificationRequest,
  evidence: GrossBasisEvidencePorts,
): Effect.fn.Return<PurchasePurposeGrossBasisVerificationResponse> {
  const asked = yield* evidence.find(request.evidenceRef).pipe(Effect.option);
  if (Option.isNone(asked)) {
    return { retryable: true, status: 'UNAVAILABLE' };
  }
  const found = asked.value;
  const stated = found.pipe(
    Option.flatMap(({ payload }) => Schema.decodeUnknownOption(TaxGrossBasisStatedSchema)(payload)),
  );
  if (
    Option.isNone(found) ||
    Option.isNone(stated) ||
    found.value.candidateDigest !== request.candidateDigest ||
    found.value.holderHash !== grossBasisHolderHash(request.holder) ||
    stated.value.evidenceRef !== request.evidenceRef ||
    DateTime.toEpochMillis(found.value.validUntil) !== DateTime.toEpochMillis(request.validUntil)
  ) {
    return { reason: 'NOT_ISSUED_FOR_THIS', status: 'NOT_CURRENT' };
  }
  const clock = yield* trustedNowAtLatest.pipe(Effect.option);
  if (Option.isNone(clock)) {
    return { retryable: true, status: 'UNAVAILABLE' };
  }
  return DateTime.isLessThan(clock.value, found.value.validUntil)
    ? { ...stated.value, status: 'CURRENT' }
    : { reason: 'EXPIRED', status: 'NOT_CURRENT' };
});
