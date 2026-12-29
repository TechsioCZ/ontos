/**
 * Judging one exact purchase candidate against the owners (E29 #1946, #1947, #1951, #1955, #1956).
 *
 * `evaluateCandidate` asks each owner port once about the whole candidate and normalizes every answer into the same
 * closed verdicts. `decideAdmission` turns those verdicts into the one decision a change needs before it may be
 * written, and `decideCartReadiness` turns them into the decision a Checkout entry needs. Both read the same verdicts,
 * so what the customer was told when a change was accepted is what the continue check later judges, again.
 *
 * Nothing here invents a positive: a verdict that an owner did not give is `UNVERIFIABLE`, an answer about another
 * occurrence or another owner is ignored, and a candidate whose whole-candidate Pricing does not cover every
 * occurrence in one CZK result with owner-verified merchandise Tax has no price at all.
 */
import type { CartChoices } from '@app/commerce-cart-contracts/domain/cart-choices';
import { CartBlockerSchema, CartVoucherResultSchema } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import type {
  CartAmounts,
  CartBlocker,
  CartOwnerKey,
  CartOwnerVerdict,
  CartQuantityPreparation,
  CartReadiness,
  CartTaxStatement,
  CartVoucherResult,
} from '@app/commerce-cart-contracts/domain/cart-evaluation';
import {
  PricingProposedTermsComparisonRequestSchema,
  comparePricingProposedTerms,
} from '@app/pricing-contracts/domain/price-reconfirmation';
import type { PricingMaterialChangeClassification } from '@app/pricing-contracts/domain/material-change';
import type { PricingProposedTermsSnapshot } from '@app/pricing-contracts/domain/price-reconfirmation';
import { Effect, Schema } from 'effect';
import { amountIsSame, assessCatalogPreparation } from './cart-candidate.ts';
import type { ProjectedOccurrence } from './cart-candidate.ts';
import type {
  CandidateOccurrence,
  CandidateRequest,
  CartOwnerPortSet,
  OccurrenceVerdictsAnswer,
  WholeCandidatePricingAnswer,
  WholeCandidateVerdictAnswer,
} from './cart-owner-ports.ts';

const OCCURRENCE_OWNERS = ['CATALOG', 'QUANTITY_RESOLUTION', 'ASSORTMENT', 'AVAILABILITY'] as const;
type OccurrenceOwner = (typeof OCCURRENCE_OWNERS)[number];

interface PricingJudgement {
  /** Pricing's classification of the change from the terms the customer accepted, when it compared them. */
  readonly materialChange?: PricingMaterialChangeClassification;
  /** What TAX verified for the terms below; absent when it verified nothing. */
  readonly taxStatement?: CartTaxStatement | undefined;
  /** The Pricing terms of the whole candidate when it was priced; the baseline a later change is compared with. */
  readonly terms?: PricingProposedTermsSnapshot;
  readonly verdicts: readonly CartOwnerVerdict[];
  readonly voucher?: CartVoucherResult;
}

export interface CandidateEvaluation extends PricingJudgement {
  readonly preparations: ReadonlyMap<string, CartQuantityPreparation>;
}

/** The owner's published totals already include this benefit. State it separately without repricing. */
export const cartAmountsOf = ({ taxStatement, terms, voucher }: CandidateEvaluation): CartAmounts | undefined => {
  if (terms === undefined) {
    return undefined;
  }
  const priced = {
    currencyCode: terms.result.currencyCode,
    lines: terms.result.lines.map((line) => ({
      amount: line.publishedLineValue.amount,
      occurrenceId: line.occurrenceId,
    })),
    termsRef: terms.termsRef,
    total: terms.result.pricingNetCommercialTotal.amount,
  };
  const withTax =
    taxStatement === undefined ? priced : { ...priced, displayMode: taxStatement.displayMode, tax: taxStatement.tax };
  return voucher === undefined ? withTax : { ...withTax, voucher };
};

type RejectedVerdict = Extract<CartOwnerVerdict, { outcome: 'REJECTED' }>;
type UnverifiableVerdict = Extract<CartOwnerVerdict, { outcome: 'UNVERIFIABLE' }>;

const unverifiable = (
  owner: CartOwnerKey,
  reason: UnverifiableVerdict['reason'],
  occurrenceId?: string,
): CartOwnerVerdict =>
  occurrenceId === undefined
    ? { outcome: 'UNVERIFIABLE', owner, reason }
    : { occurrenceId, outcome: 'UNVERIFIABLE', owner, reason };
const rejected = (owner: CartOwnerKey, reason: RejectedVerdict['reason'], occurrenceId?: string): CartOwnerVerdict =>
  occurrenceId === undefined
    ? { outcome: 'REJECTED', owner, reason }
    : { occurrenceId, outcome: 'REJECTED', owner, reason };
const current = (owner: CartOwnerKey, occurrenceId?: string): CartOwnerVerdict =>
  occurrenceId === undefined ? { outcome: 'CURRENT', owner } : { occurrenceId, outcome: 'CURRENT', owner };

/** Exactly one verdict per occurrence from exactly this owner; anything else the owner said is not evidence. */
const occurrenceVerdicts = (
  owner: OccurrenceOwner,
  occurrences: readonly ProjectedOccurrence[],
  answer: OccurrenceVerdictsAnswer,
): readonly CartOwnerVerdict[] => {
  const verdicts: CartOwnerVerdict[] = [];
  for (const { occurrenceId } of occurrences) {
    if (answer.status === 'UNAVAILABLE') {
      verdicts.push(unverifiable(owner, 'OWNER_UNAVAILABLE', occurrenceId));
      continue;
    }
    const answered = answer.verdicts.filter((verdict) => verdict.occurrenceId === occurrenceId);
    const [only] = answered;
    verdicts.push(
      only === undefined || answered.length !== 1
        ? unverifiable(owner, 'EVIDENCE_MISSING', occurrenceId)
        : { ...only, owner },
    );
  }
  return verdicts;
};

/** The verdict of one owner about the whole candidate: exactly its own, never an occurrence's or another owner's. */
const wholeVerdict = (
  owner: 'PAYMENT_TERMS' | 'PURCHASE_CURRENCY',
  answer: WholeCandidateVerdictAnswer,
): CartOwnerVerdict => {
  if (answer.status === 'UNAVAILABLE') {
    return unverifiable(owner, 'OWNER_UNAVAILABLE');
  }
  const { verdict } = answer;
  return verdict.owner === owner && verdict.occurrenceId === undefined
    ? verdict
    : unverifiable(owner, 'EVIDENCE_MISSING');
};

/**
 * What the choices a candidate holds need besides the occurrences: the owner's own resolution of the purchase currency
 * for any held choice, and of the Payment Term for a held Payment Term. A candidate that holds none asks neither, so a
 * Cart without choices is judged exactly as before; a held choice no owner verified is unverifiable, never accepted.
 */
const heldChoiceVerdicts = Effect.fn('cartEvaluation.heldChoiceVerdicts')(function* judgeHeldChoices(
  ports: CartOwnerPortSet,
  request: CandidateRequest,
) {
  const verdicts: CartOwnerVerdict[] = [];
  const { choices } = request;
  if (choices === undefined) {
    return { resolvedCurrency: null, verdicts };
  }
  const currency = yield* ports.purchaseCurrency.verify(request);
  const currencyVerdict = wholeVerdict('PURCHASE_CURRENCY', currency);
  const resolvedCurrency = currency.status === 'ANSWERED' ? (currency.currencyCode ?? null) : null;
  verdicts.push(
    currencyVerdict.outcome === 'CURRENT' && resolvedCurrency === null
      ? unverifiable('PURCHASE_CURRENCY', 'EVIDENCE_MISSING')
      : currencyVerdict,
  );
  if (choices.paymentTerm !== undefined) {
    verdicts.push(wholeVerdict('PAYMENT_TERMS', yield* ports.paymentTerms.verify(request)));
  }
  return { resolvedCurrency, verdicts };
});

/**
 * The Purchase Currency the owner resolved must be the one Pricing priced the candidate in: a candidate priced in another
 * currency is not the one the customer's currency was resolved for, and the verdict of that owner is refused.
 */
const currencyAgreesWithPricing = (
  verdicts: readonly CartOwnerVerdict[],
  resolvedCurrency: string | null,
  pricedIn: string | undefined,
): readonly CartOwnerVerdict[] =>
  resolvedCurrency === null || pricedIn === undefined || resolvedCurrency === pricedIn
    ? verdicts
    : verdicts.map((verdict) =>
        verdict.owner === 'PURCHASE_CURRENCY' && verdict.outcome === 'CURRENT'
          ? rejected('PURCHASE_CURRENCY', 'CURRENCY_UNSUPPORTED')
          : verdict,
      );

const candidateOccurrence = (
  occurrence: ProjectedOccurrence,
  preparation: CartQuantityPreparation | undefined,
): CandidateOccurrence => ({
  material: occurrence.material,
  occurrenceId: occurrence.occurrenceId,
  requested: occurrence.requested,
  resulting:
    preparation === undefined
      ? occurrence.requested
      : { amount: preparation.resultingAmount, unitRef: occurrence.requested.unitRef },
  selection: occurrence.selection,
});

export interface EvaluateInput {
  readonly candidateMaterial: string;
  /** The choices the candidate holds, as the owners bind to them. */
  readonly choices?: CartChoices | undefined;
  readonly contextRef: string;
  readonly occurrences: readonly ProjectedOccurrence[];
  /** `MATERIAL` prepares only new or changed occurrences (admission); `ALL` revalidates every held one (read). */
  readonly prepare: 'ALL' | 'MATERIAL';
  readonly previousTerms?: PricingProposedTermsSnapshot;
  readonly scope: CandidateRequest['scope'];
}

const isVoucherResult = Schema.is(CartVoucherResultSchema);
const coversCartSlot = (choices: CartChoices | undefined, voucher: CartVoucherResult | undefined) =>
  choices?.vouchers?.cartVoucherId === undefined ? voucher === undefined : isVoucherResult(voucher);

const checkWholePricing = (answer: WholeCandidatePricingAnswer, request: CandidateRequest): PricingJudgement => {
  if (answer.status === 'UNAVAILABLE') {
    return { verdicts: [unverifiable('PRICING', 'OWNER_UNAVAILABLE')] };
  }
  if (answer.status === 'REJECTED') {
    return { verdicts: [rejected('PRICING', answer.reason)] };
  }
  const { terms, voucher } = answer;
  if (terms === undefined || !coversCartSlot(request.choices, voucher)) {
    // A price without the terms it rests on cannot be bound to this candidate, compared later or confirmed.
    return { verdicts: [unverifiable('PRICING', 'EVIDENCE_MISSING')] };
  }
  // The terms themselves, not the answer's own summary of them, say which occurrences are priced and in which currency.
  const ids = request.occurrences.map(({ occurrenceId }) => occurrenceId);
  const covered = new Set(terms.result.lines.map((line) => line.occurrenceId));
  if (
    covered.size !== terms.result.lines.length ||
    covered.size !== ids.length ||
    ids.some((id) => !covered.has(id)) ||
    answer.coveredOccurrenceIds.length !== ids.length ||
    answer.coveredOccurrenceIds.some((id) => !covered.has(id))
  ) {
    // A price that does not cover exactly this candidate is a price of another purchase, not a partial success.
    return { verdicts: [unverifiable('PRICING', 'EVIDENCE_MISSING')] };
  }
  // One currency states the whole candidate: the one Pricing priced in, with no currency assumed beforehand.
  const pricedIn = terms.result.currencyCode;
  if (
    answer.currencyCode !== pricedIn ||
    (voucher?.kind === 'APPLIED' && voucher.discount.currencyCode !== pricedIn) ||
    terms.result.pricingNetCommercialTotal.currencyCode !== pricedIn ||
    terms.result.lines.some((line) => line.publishedLineValue.currencyCode !== pricedIn)
  ) {
    return { verdicts: [rejected('PRICING', 'CURRENCY_UNSUPPORTED')] };
  }
  // Tax inputs the owner has not verified are not a refusal: the Cart cannot be continued, but it can be changed.
  const tax = answer.merchandiseTax === 'VERIFIED' ? current('TAX') : unverifiable('TAX', 'EVIDENCE_MISSING');
  const verdicts = [current('PRICING'), tax];
  const statement = {
    taxStatement: tax.outcome === 'CURRENT' ? answer.taxStatement : undefined,
    terms,
    verdicts,
  };
  const priced = voucher === undefined ? statement : { ...statement, voucher };
  return answer.materialChange === undefined ? priced : { ...priced, materialChange: answer.materialChange };
};

/**
 * Asks every owner about the exact candidate. Catalog is asked first, because the resulting quantity is what every
 * other owner judges; an occurrence Catalog cannot prepare is not offered to the other owners with a made-up quantity.
 */
export const evaluateCandidate = Effect.fn('cartEvaluation.evaluateCandidate')(function* evaluateCandidateEffect(
  ports: CartOwnerPortSet,
  input: EvaluateInput,
) {
  const { assortment, availability, catalog, pricing, quantityResolution } = ports;
  const { occurrences, scope } = input;
  const toPrepare = new Set<string>();
  for (const occurrence of occurrences) {
    if (input.prepare === 'ALL' || occurrence.material) {
      toPrepare.add(occurrence.occurrenceId);
    }
  }
  const assessed = yield* Effect.forEach(
    occurrences.filter(({ occurrenceId }) => toPrepare.has(occurrenceId)),
    (occurrence) =>
      catalog.prepare({ amount: occurrence.requested.amount, selection: occurrence.selection }).pipe(
        Effect.map((answer) => ({
          assessment: assessCatalogPreparation(occurrence, answer, scope.tenantId),
          occurrence,
        })),
      ),
    { concurrency: 4 },
  );
  const preparations = new Map<string, CartQuantityPreparation>();
  const catalogVerdicts: CartOwnerVerdict[] = [];
  for (const { assessment, occurrence } of assessed) {
    if (assessment.kind === 'VERDICT') {
      catalogVerdicts.push(assessment.verdict);
    } else if (
      !occurrence.material &&
      occurrence.preparation !== undefined &&
      !amountIsSame(occurrence.preparation.resultingAmount, assessment.preparation.resultingAmount)
    ) {
      // The Unit rule now yields another quantity than the one the customer was shown: a change, never an overwrite.
      catalogVerdicts.push(rejected('CATALOG', 'QUANTITY_INVALID', occurrence.occurrenceId));
    } else {
      preparations.set(occurrence.occurrenceId, assessment.preparation);
      catalogVerdicts.push(current('CATALOG', occurrence.occurrenceId));
    }
  }
  for (const occurrence of occurrences) {
    if (!toPrepare.has(occurrence.occurrenceId) && occurrence.preparation !== undefined) {
      preparations.set(occurrence.occurrenceId, occurrence.preparation);
    }
  }
  if (catalogVerdicts.some(({ outcome }) => outcome !== 'CURRENT')) {
    return {
      preparations,
      verdicts: [...catalogVerdicts, unverifiable('PRICING', 'EVIDENCE_MISSING')],
    } satisfies CandidateEvaluation;
  }
  const request: CandidateRequest = {
    candidateMaterial: input.candidateMaterial,
    choices: input.choices,
    contextRef: input.contextRef,
    occurrences: occurrences.map((occurrence) =>
      candidateOccurrence(occurrence, preparations.get(occurrence.occurrenceId)),
    ),
    scope,
  };
  const [resolved, decided, assessedAvailability, priced, heldChoices] = yield* Effect.all(
    [
      quantityResolution.resolve(request),
      assortment.decide(request),
      availability.assess(request),
      pricing.evaluate(
        input.previousTerms === undefined ? request : { ...request, previousTerms: input.previousTerms },
      ),
      heldChoiceVerdicts(ports, request),
    ],
    { concurrency: 4 },
  );
  const whole = checkWholePricing(priced, request);
  const verdicts = [
    ...catalogVerdicts,
    ...occurrenceVerdicts('QUANTITY_RESOLUTION', occurrences, resolved),
    ...occurrenceVerdicts('ASSORTMENT', occurrences, decided),
    ...occurrenceVerdicts('AVAILABILITY', occurrences, assessedAvailability),
    ...whole.verdicts,
    ...currencyAgreesWithPricing(heldChoices.verdicts, heldChoices.resolvedCurrency, whole.terms?.result.currencyCode),
  ];
  if (
    whole.voucher !== undefined &&
    !verdicts.some(({ outcome, owner }) => owner === 'PURCHASE_CURRENCY' && outcome === 'CURRENT')
  ) {
    return { preparations, verdicts } satisfies CandidateEvaluation;
  }
  return { ...whole, preparations, verdicts } satisfies CandidateEvaluation;
});

/**
 * Prices exactly this candidate and nothing else: no stock owner is asked. Used to carry the accepted price of the
 * lines that stay when another line is removed.
 */
export const priceCandidate = Effect.fn('cartEvaluation.priceCandidate')(function* priceCandidateEffect(
  ports: CartOwnerPortSet,
  input: Omit<EvaluateInput, 'prepare'>,
) {
  const request: CandidateRequest = {
    candidateMaterial: input.candidateMaterial,
    choices: input.choices,
    contextRef: input.contextRef,
    occurrences: input.occurrences.map((occurrence) => candidateOccurrence(occurrence, occurrence.preparation)),
    scope: input.scope,
  };
  const priced = yield* ports.pricing.evaluate(
    input.previousTerms === undefined ? request : { ...request, previousTerms: input.previousTerms },
  );
  return checkWholePricing(priced, request);
});

/** The lines the customer already accepted a price for, and did not change, are still priced exactly as accepted. */
export const heldLinesKeepTheirPrices = (
  accepted: PricingProposedTermsSnapshot | undefined,
  proposed: PricingProposedTermsSnapshot,
  heldOccurrenceIds: readonly string[],
): boolean => {
  if (heldOccurrenceIds.length === 0) {
    return true;
  }
  if (accepted === undefined) {
    return false;
  }
  return heldOccurrenceIds.every((id) => {
    const before = accepted.result.lines.find((line) => line.occurrenceId === id);
    const after = proposed.result.lines.find((line) => line.occurrenceId === id);
    return (
      before !== undefined &&
      after !== undefined &&
      amountIsSame(before.publishedLineValue.amount, after.publishedLineValue.amount)
    );
  });
};

export type AdmissionDecision =
  | { readonly kind: 'ADMITTED' }
  | { readonly kind: 'REJECTED' | 'UNVERIFIABLE'; readonly verdicts: readonly CartOwnerVerdict[] };

/**
 * A change is accepted only when every required owner result holds for what the change made new or different, and the
 * whole candidate is priced. A held occurrence that is itself not purchasable does not stop an independent addition;
 * it stays, unchanged, and keeps the Cart from Checkout. The price of the whole candidate is never optional.
 */
export const decideAdmission = (
  evaluation: CandidateEvaluation,
  occurrences: readonly ProjectedOccurrence[],
): AdmissionDecision => {
  const material = new Set<string>();
  for (const occurrence of occurrences) {
    if (occurrence.material) {
      material.add(occurrence.occurrenceId);
    }
  }
  const blocking = evaluation.verdicts.filter(
    (verdict) =>
      verdict.outcome !== 'CURRENT' &&
      // Tax is a condition of continuing to Checkout, not of putting a purchase into the Cart (#1958).
      verdict.owner !== 'TAX' &&
      (verdict.occurrenceId === undefined || material.has(verdict.occurrenceId)),
  );
  if (blocking.length === 0) {
    return { kind: 'ADMITTED' };
  }
  return {
    kind: blocking.some(({ outcome }) => outcome === 'REJECTED') ? 'REJECTED' : 'UNVERIFIABLE',
    verdicts: blocking,
  };
};

const blockerCodeOfOwner = {
  ASSORTMENT: 'PURCHASE_ELIGIBILITY',
  AVAILABILITY: 'AVAILABILITY',
  CATALOG: 'SELECTION',
  PAYMENT_TERMS: 'MANDATORY_CHOICE',
  PRICING: 'PRICING',
  PURCHASE_CURRENCY: 'CURRENCY',
  PURCHASING_CONTEXT: 'AUTHORITY',
  QUANTITY_RESOLUTION: 'QUANTITY',
  TAX: 'TAX',
} as const satisfies Record<CartOwnerKey, CartBlocker['code']>;
const blockerCodeOfReason = new Map<string, CartBlocker['code']>([
  ['CURRENCY_UNSUPPORTED', 'CURRENCY'],
  ['PRICE_RECONFIRMATION_REQUIRED', 'PRICE_RECONFIRMATION'],
  ['QUANTITY_INVALID', 'QUANTITY'],
  ['QUANTITY_RULE_VIOLATED', 'QUANTITY'],
]);
const blockerCode = (verdict: RejectedVerdict | UnverifiableVerdict): CartBlocker['code'] =>
  (verdict.outcome === 'REJECTED' ? blockerCodeOfReason.get(verdict.reason) : undefined) ??
  blockerCodeOfOwner[verdict.owner];

const isComparisonRequest = Schema.is(PricingProposedTermsComparisonRequestSchema);

/** What a held price confirmation says about the terms Pricing now proposes (#898, #1955). */
export type PriceReconfirmation =
  | { readonly kind: 'NOT_REQUIRED' }
  | { readonly changedOccurrenceIds: readonly string[]; readonly direction: string; readonly kind: 'REQUIRED' }
  | { readonly kind: 'UNVERIFIABLE' };

/**
 * Compares the terms the customer last accepted with the terms Pricing proposes now, with Pricing's own comparison.
 * A change in either direction needs the customer's explicit confirmation; a comparison Pricing could not make blocks
 * even though it reports no confirmation required; a guaranteed Quotation is kept by Pricing, not re-decided here.
 */
export const classifyReconfirmation = (
  confirmed: PricingProposedTermsSnapshot | undefined,
  proposed: PricingProposedTermsSnapshot | undefined,
  materialChange: Parameters<typeof comparePricingProposedTerms>[0]['materialChange'] | undefined,
  assessedAt: Parameters<typeof comparePricingProposedTerms>[0]['assessedAt'],
): PriceReconfirmation => {
  if (confirmed === undefined || proposed === undefined) {
    // A held Cart always has accepted terms; without them nothing is established.
    return { kind: 'UNVERIFIABLE' };
  }
  if (confirmed.termsRef === proposed.termsRef) {
    // The same reference is the same authority, currency, occurrences and published amounts (Pricing's own rule, which it
    // applies the same way): the price did not change, so no classification of a change is needed to say so.
    return { kind: 'NOT_REQUIRED' };
  }
  if (materialChange === undefined) {
    // Another price needs Pricing's own classification of the change; the verification states none, so it is unproven.
    return { kind: 'UNVERIFIABLE' };
  }
  // A Quotation the customer accepted guarantees nothing once it is no longer valid: what was accepted is then only the
  // amounts of an ordinary price, and a different amount now asks for the customer's confirmation again (#898, #2000).
  const previous =
    confirmed.authority.kind === 'VALID_QUOTATION' && assessedAt > confirmed.authority.validUntil
      ? { ...confirmed, authority: { kind: 'ORDINARY_CURRENT' as const } }
      : confirmed;
  const request = { assessedAt, current: proposed, materialChange, previous };
  // Pricing's guards (a Quotation no longer valid, a classification about other snapshots) live in the request schema.
  if (!isComparisonRequest(request)) {
    return { kind: 'UNVERIFIABLE' };
  }
  const comparison = comparePricingProposedTerms(request);
  if (comparison.kind === 'PRICING_RECONFIRMATION_REQUIRED') {
    return { changedOccurrenceIds: comparison.changedOccurrenceIds, direction: comparison.direction, kind: 'REQUIRED' };
  }
  return comparison.kind === 'PRICING_RECONFIRMATION_UNVERIFIABLE'
    ? { kind: 'UNVERIFIABLE' }
    : { kind: 'NOT_REQUIRED' };
};

export interface ReadinessInput {
  readonly authority: CartOwnerVerdict;
  readonly occurrenceIds: readonly string[];
  readonly reconfirmation: PriceReconfirmation;
  readonly revision: number;
  readonly status: 'CLOSED' | 'OPEN';
  readonly verdicts: readonly CartOwnerVerdict[];
}

const sameBlocker = Schema.toEquivalence(CartBlockerSchema);

const blockerOf = (verdict: RejectedVerdict | UnverifiableVerdict): CartBlocker => {
  const code = blockerCode(verdict);
  return verdict.occurrenceId === undefined
    ? { code, outcome: verdict.outcome, owner: verdict.owner, reason: verdict.reason }
    : {
        code,
        occurrenceId: verdict.occurrenceId,
        outcome: verdict.outcome,
        owner: verdict.owner,
        reason: verdict.reason,
      };
};

const reconfirmationBlocker = (reconfirmation: PriceReconfirmation): CartBlocker | undefined => {
  if (reconfirmation.kind === 'REQUIRED') {
    return {
      code: 'PRICE_RECONFIRMATION',
      outcome: 'REJECTED',
      owner: 'PRICING',
      reason: 'PRICE_RECONFIRMATION_REQUIRED',
    };
  }
  return reconfirmation.kind === 'UNVERIFIABLE'
    ? { code: 'PRICE_RECONFIRMATION', outcome: 'UNVERIFIABLE', owner: 'PRICING', reason: 'EVIDENCE_INDETERMINATE' }
    : undefined;
};

/**
 * The Cart Readiness of one exact revision. It needs a non-empty OPEN Cart, current authority and, for every held
 * occurrence, a current result from Catalog, Quantity Resolution, Assortment and Availability, plus one CZK Pricing of
 * the whole candidate with owner-verified merchandise Tax. A condition no owner answered for is unverifiable. A
 * Payment Term the customer has not chosen and a delivery not yet selected are not conditions of this check.
 */
export const decideCartReadiness = (input: ReadinessInput): CartReadiness => {
  const blockers: CartBlocker[] = [];
  const add = (blocker: CartBlocker | undefined) => {
    if (blocker !== undefined && !blockers.some((other) => sameBlocker(other, blocker))) {
      blockers.push(blocker);
    }
  };
  const fromVerdict = (verdict: CartOwnerVerdict) => {
    add(verdict.outcome === 'CURRENT' ? undefined : blockerOf(verdict));
  };
  if (input.status === 'CLOSED') {
    add({ code: 'CART_CLOSED', outcome: 'REJECTED', reason: 'NOT_PURCHASABLE' });
  }
  if (input.status === 'OPEN' && input.occurrenceIds.length === 0) {
    add({ code: 'EMPTY_CART', outcome: 'REJECTED', reason: 'NOT_PURCHASABLE' });
  }
  fromVerdict(input.authority);
  const has = (owner: CartOwnerKey, occurrenceId?: string) =>
    input.verdicts.some((verdict) => verdict.owner === owner && verdict.occurrenceId === occurrenceId);
  for (const verdict of input.verdicts) {
    fromVerdict(verdict);
  }
  for (const occurrenceId of input.occurrenceIds) {
    for (const owner of OCCURRENCE_OWNERS) {
      if (!has(owner, occurrenceId)) {
        fromVerdict(unverifiable(owner, 'EVIDENCE_MISSING', occurrenceId));
      }
    }
  }
  if (input.occurrenceIds.length > 0) {
    for (const owner of ['PRICING', 'TAX'] as const) {
      if (!has(owner)) {
        fromVerdict(unverifiable(owner, 'EVIDENCE_MISSING'));
      }
    }
  }
  add(reconfirmationBlocker(input.reconfirmation));
  if (blockers.some(({ outcome }) => outcome === 'REJECTED')) {
    return { blockers, revision: input.revision, state: 'NOT_READY' };
  }
  if (blockers.length > 0) {
    return { blockers, revision: input.revision, state: 'UNVERIFIABLE' };
  }
  return { blockers, revision: input.revision, state: 'READY' };
};
