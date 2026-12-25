import { BigDecimal as Decimal, Equal, Schema } from 'effect';
import { PurchaseSchema } from '../../shared/domain/applicability.ts';
import type { Purchase, Method, Destination } from '../../shared/domain/applicability.ts';

export const FailureSchema = Schema.Literals(['STALE', 'UNAVAILABLE', 'CONFLICT', 'UNVERIFIABLE', 'MISSING_INPUT']);
type Failure = typeof FailureSchema.Type;
type Restriction = Failure | 'RESTRICTED' | null;
interface Measure {
  readonly unit: string;
  readonly value: string;
}
interface Input {
  readonly destination: Destination;
  readonly method: Method;
  readonly now: number;
  readonly payment?: 'PREPAID' | 'COD' | 'ON_SITE';
  readonly preliminary?: boolean;
  readonly purchase: Purchase;
}
const numberOf = Decimal.fromStringUnsafe;
const same = (a: Measure, b: Measure) => a.unit === b.unit && Decimal.Equivalence(numberOf(a.value), numberOf(b.value));
const exceeds = (a: string, b: string) => Decimal.isGreaterThan(numberOf(a), numberOf(b));
const matches = (p: Purchase, b: Pick<Purchase, 'contextRef' | 'purchaseRef' | 'cartRef' | 'cartRevision'>) =>
  p.contextRef === b.contextRef &&
  p.cartRef === b.cartRef &&
  p.cartRevision === b.cartRevision &&
  p.purchaseRef === b.purchaseRef;
const problem = (
  fact: { readonly state: 'CURRENT' | Failure; readonly validUntil: number },
  now: number,
): Failure | undefined => {
  if (fact.state !== 'CURRENT') {
    return fact.state;
  }
  return fact.validUntil <= now ? 'STALE' : undefined;
};
export const validatePurchase = (p: Purchase, now: number): Failure | undefined => {
  if (!Number.isSafeInteger(now) || !Schema.is(PurchaseSchema)(p)) {
    return 'UNVERIFIABLE';
  }
  const failure = problem(p, now) ?? problem(p.priceMode, now);
  if (failure !== undefined) {
    return failure;
  }
  if (!matches(p, p.priceMode) || (p.finalCandidate !== undefined && !matches(p, p.finalCandidate))) {
    return 'STALE';
  }
  const seen = new Set<string>();
  for (const o of p.occurrences) {
    if (seen.has(o.occurrenceRef)) {
      return 'CONFLICT';
    }
    seen.add(o.occurrenceRef);
    if (o.catalog.validUntil <= now || o.selectionRef !== o.catalog.selectionRef) {
      return 'STALE';
    }
    if (!same(o.resulting, o.pricing) || !same(o.resulting, o.availability)) {
      return 'CONFLICT';
    }
    if (!same(o.requested, o.resulting) && o.catalog.reason === undefined) {
      return 'UNVERIFIABLE';
    }
    if (o.requested.unit !== o.resulting.unit && o.catalog.conversionRef === undefined) {
      return 'UNVERIFIABLE';
    }
  }
  return undefined;
};

const transport = (p: Purchase, unit: string, now: number): Measure | Failure => {
  const amounts = [];
  for (const o of p.occurrences) {
    const w = o.weight;
    if (w === undefined) {
      return 'MISSING_INPUT';
    }
    const issue = problem(w, now);
    if (issue !== undefined) {
      return issue;
    }
    if (w.selectionRef !== o.selectionRef) {
      return 'STALE';
    }
    if (w.meaning !== 'TRANSPORT' || w.amount.unit !== unit || w.perUnit !== o.resulting.unit) {
      return 'UNVERIFIABLE';
    }
    amounts.push(Decimal.multiply(numberOf(w.amount.value), numberOf(o.resulting.value)));
  }
  return { unit, value: Decimal.format(Decimal.sumAll(amounts)) };
};
const packed = ({ method: m, now, purchase: p }: Input): Restriction => {
  if (m.maxPackedDimensions === undefined && m.maxPackedWeight === undefined) {
    return null;
  }
  const s = p.shipment;
  if (s === undefined) {
    return 'MISSING_INPUT';
  }
  if (!matches(p, s)) {
    return 'STALE';
  }
  const issue = problem(s, now);
  if (issue !== undefined) {
    return issue;
  }
  if (m.maxPackedWeight !== undefined) {
    if (s.weight === undefined) {
      return 'MISSING_INPUT';
    }
    if (s.weight.unit !== m.maxPackedWeight.unit) {
      return 'UNVERIFIABLE';
    }
    if (exceeds(s.weight.value, m.maxPackedWeight.value)) {
      return 'RESTRICTED';
    }
  }
  const limit = m.maxPackedDimensions;
  if (limit !== undefined) {
    const d = s.dimensions;
    if (d === undefined) {
      return 'MISSING_INPUT';
    }
    if (d.unit !== limit.unit) {
      return 'UNVERIFIABLE';
    }
    if (exceeds(d.length, limit.length) || exceeds(d.width, limit.width) || exceeds(d.height, limit.height)) {
      return 'RESTRICTED';
    }
  }
  return null;
};
const products = ({ method: m, purchase: p }: Input): Restriction => {
  const selections = new Set(m.excludedSelections);
  const variants = new Set(m.excludedVariants);
  if (p.occurrences.some((o) => selections.has(o.selectionRef) || variants.has(o.variantRef))) {
    return 'RESTRICTED';
  }
  for (const limit of m.quantityLimits) {
    const lines = p.occurrences.filter((o) => o.variantRef === limit.variantRef);
    if (lines.some((o) => o.resulting.unit !== limit.maximum.unit)) {
      return 'UNVERIFIABLE';
    }
    if (
      Decimal.isGreaterThan(
        Decimal.sumAll(lines.map((o) => numberOf(o.resulting.value))),
        numberOf(limit.maximum.value),
      )
    ) {
      return 'RESTRICTED';
    }
  }
  return null;
};
const matchesProposal = (d: Destination, m: Method) =>
  (d.proposedMethodRef === undefined || d.proposedMethodRef === m.methodRef) &&
  (d.proposedCarrierRef === undefined || d.proposedCarrierRef === m.providerRef);
const place = (d: Destination, m: Method, preliminary = false): Restriction => {
  if (!preliminary && (d.state !== 'CURRENT' || d.destinationRef === undefined)) {
    return 'MISSING_INPUT';
  }
  if (!matchesProposal(d, m)) {
    return 'RESTRICTED';
  }
  if (m.kind === 'MERCHANT') {
    if (m.locationRef === undefined) {
      return 'CONFLICT';
    }
    if (d.destinationRef !== m.locationRef) {
      return 'RESTRICTED';
    }
  }
  if (m.kind === 'PICKUP') {
    if (m.providerRef === undefined) {
      return 'CONFLICT';
    }
    if (d.point === undefined && d.pickup !== undefined) {
      // The exact service and all occurrences still require checkPoint before publication.
      return d.pickup.pickupDestinationRef.resourceId === d.destinationRef ? null : 'RESTRICTED';
    }
    if (d.point === undefined) {
      return 'MISSING_INPUT';
    }
    if (!d.point.compatible || d.point.providerRef !== m.providerRef || d.point.serviceRef !== m.serviceRef) {
      return 'RESTRICTED';
    }
  }
  return null;
};
const geography = ({ destination: d, method: m, now, preliminary }: Input): Restriction => {
  if (d.state === 'INVALID' || d.kind !== m.kind) {
    return 'RESTRICTED';
  }
  if (d.state !== 'CURRENT' && d.state !== 'CANDIDATE') {
    return d.state;
  }
  if (d.validUntil <= now) {
    return 'STALE';
  }
  if (!m.countries.includes(d.country)) {
    return 'RESTRICTED';
  }
  const g = m.geography;
  const issue = problem(g, now);
  if (issue !== undefined) {
    return issue;
  }
  if (g.serviceRef !== m.serviceRef || g.carrierProvidesRules !== (g.authority === 'CARRIER')) {
    return 'CONFLICT';
  }
  if (g.requirement === 'POSTAL') {
    if (d.postalCode === undefined) {
      return 'MISSING_INPUT';
    }
    if (g.postalCodes === undefined) {
      return 'UNVERIFIABLE';
    }
    if (!g.postalCodes.includes(d.postalCode)) {
      return 'RESTRICTED';
    }
  }
  if (g.requirement === 'EXACT') {
    if (d.destinationRef === undefined) {
      return 'MISSING_INPUT';
    }
    if (g.destinationRefs === undefined) {
      return 'UNVERIFIABLE';
    }
    if (!g.destinationRefs.includes(d.destinationRef)) {
      return 'RESTRICTED';
    }
  }
  return place(d, m, preliminary);
};
type Status = Failure | 'ELIGIBLE' | 'HIDDEN' | 'RESTRICTED';
export const ReasonSchema = Schema.Literals([
  'PURCHASE',
  'SCOPE',
  'DESTINATION',
  'PRODUCT',
  'SHIPMENT',
  'PAYMENT',
  'TRANSPORT_WEIGHT',
  'SUPPORTED',
]);
type Reason = typeof ReasonSchema.Type;
export interface Applicability {
  readonly methodRef: string;
  readonly reason: Reason;
  readonly status: Status;
  readonly weight?: Measure;
}
export const evaluateApplicability = (input: Input): Applicability => {
  const { method: m, now, payment, purchase: p } = input;
  const result = (status: Status, reason: Reason) => ({ methodRef: m.methodRef, reason, status });
  if (
    !m.enabled ||
    !m.scopes.some(
      (s) =>
        s.tenantId === p.tenantId &&
        s.legalEntityId === p.legalEntityId &&
        s.storefrontId === p.storefrontId &&
        s.marketId === p.marketId &&
        s.channel === p.channel,
    )
  ) {
    return result('HIDDEN', 'SCOPE');
  }
  const config = problem(m, now);
  if (config !== undefined) {
    return result(config, 'SCOPE');
  }
  const purchase = validatePurchase(p, now);
  if (purchase !== undefined) {
    return result(purchase, 'PURCHASE');
  }
  const destination = geography(input);
  if (destination !== null) {
    return result(destination, 'DESTINATION');
  }
  if (m.prepaymentOnly && payment !== undefined && payment !== 'PREPAID') {
    return result('RESTRICTED', 'PAYMENT');
  }
  const product = products(input);
  if (product !== null) {
    return result(product, 'PRODUCT');
  }
  const shipment = packed(input);
  if (shipment !== null) {
    return result(shipment, 'SHIPMENT');
  }
  const eligible = result('ELIGIBLE', 'SUPPORTED');
  if (m.transportWeightUnit === undefined) {
    return eligible;
  }
  const weight = transport(p, m.transportWeightUnit, now);
  return Schema.is(FailureSchema)(weight) ? result(weight, 'TRANSPORT_WEIGHT') : { ...eligible, weight };
};

export const evaluateMethods = (inputs: readonly Input[], inventory: 'CURRENT' | Failure) => {
  const first = inputs.at(0);
  const refs = new Set(inputs.map((i) => i.method.methodRef));
  const conflict =
    refs.size !== inputs.length ||
    inputs.some(
      (i) =>
        i.now !== first?.now ||
        i.preliminary !== first.preliminary ||
        i.payment !== first.payment ||
        !Equal.equals(i.purchase, first.purchase),
    );
  const outcomes: readonly Applicability[] = conflict
    ? inputs.map((i) => ({ methodRef: i.method.methodRef, reason: 'SCOPE', status: 'CONFLICT' }))
    : inputs.map(evaluateApplicability);
  return {
    complete:
      inventory === 'CURRENT' &&
      outcomes.every((o) => o.status === 'ELIGIBLE' || o.status === 'HIDDEN' || o.status === 'RESTRICTED'),
    outcomes,
  };
};
