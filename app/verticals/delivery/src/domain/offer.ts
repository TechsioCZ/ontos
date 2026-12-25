import { Effect, Predicate, Schema } from 'effect';
import { locationOfferIdentity, offerIdentity, offerTerms, pickupTerms } from './revision.ts';
import type { Destination, Purchase, Method } from '../../shared/domain/applicability.ts';
import type { ChargeInput, PricedCharge } from '../../shared/domain/charge.ts';
import type { Offer, MethodIssue } from '../../shared/domain/checkout.ts';
import type { Configuration, MethodConfiguration } from '../../shared/domain/configuration.ts';
import { PickupSnapshotSchema } from '../../shared/domain/pickup.ts';
import type { PickupSelection, PickupVerification } from '../../shared/domain/pickup.ts';
import type { ProviderRoute } from '../../shared/domain/provider.ts';
import { evaluateApplicability } from './applicability.ts';
import { priceCharge } from './charge.ts';
import { optionalField } from './delivery-evidence.ts';
import type {
  DeliveryEvidenceUnavailable,
  DeliverySources,
  ServiceRequest,
  CheckoutFacts,
  ServiceFacts,
} from './delivery-evidence.ts';
import { verifyPickup } from './pickup.ts';
import { currentProviderRoute, sameProviderRoute } from './provider.ts';

type Scope = Pick<Purchase, 'tenantId' | 'legalEntityId' | 'marketId' | 'storefrontId' | 'channel'>;
export const sameScope = (left: Scope, right: Scope) =>
  left.tenantId === right.tenantId &&
  left.legalEntityId === right.legalEntityId &&
  left.marketId === right.marketId &&
  left.storefrontId === right.storefrontId &&
  left.channel === right.channel;
export const permitted = (method: Method, purchase: Scope) =>
  method.enabled && method.scopes.some((s) => sameScope(s, purchase));
export const routeFor = (
  config: Configuration,
  method: Method,
  scope: Scope,
  country: string,
  family: ProviderRoute['family'],
  now: number,
) => {
  const matches = config.providers.filter(
    ({ route: r }) =>
      r.enabled &&
      sameScope(r, scope) &&
      r.country === country &&
      r.family === family &&
      r.methodRef === method.methodRef &&
      r.kind === method.kind &&
      r.serviceRef === method.serviceRef &&
      r.sourceRef === method.providerRef,
  );
  const route = matches.at(0)?.route;
  return matches.length === 1 && route !== undefined && currentProviderRoute(route, family, now) ? route : undefined;
};
const exactRoute = (request: ServiceRequest, facts: ServiceFacts) =>
  request.route === undefined
    ? facts.route === undefined
    : facts.route !== undefined &&
      sameProviderRoute(request.route, facts.route) &&
      facts.route.validUntil === request.route.validUntil &&
      facts.route.enabled;
const toOccurrence = (o: Purchase['occurrences'][number]) => ({
  occurrenceId: o.occurrenceRef,
  quantity: o.resulting.value,
  requestedQuantity: o.requested.value,
  unitRef: o.resulting.unit,
  ...optionalField(
    'weight',
    o.weight?.meaning === 'TRANSPORT' && o.weight.amount.unit === 'kg'
      ? { kgPerUnit: o.weight.amount.value, unitRef: o.weight.perUnit }
      : undefined,
  ),
});
export const chargePurchase = ({
  actor,
  cartRevision,
  channel,
  legalEntityId,
  marketId,
  purchaseRef,
  tenantId,
}: Purchase) => ({
  cartRevision,
  channel,
  legalEntityId,
  marketId,
  purchaseRef,
  tenantId,
  ...optionalField('counterpartyId', channel === 'B2B' && actor.kind === 'PRINCIPAL' ? actor.subjectId : undefined),
});
const expiry = ({ configuration: { method: m }, destination: d, purchase: p, route }: ServiceRequest) => {
  const limits = [
    p.validUntil,
    p.priceMode.validUntil,
    d.validUntil,
    m.validUntil,
    m.geography.validUntil,
    route?.validUntil ?? m.validUntil,
  ];
  if (m.maxPackedDimensions !== undefined || m.maxPackedWeight !== undefined) {
    limits.push(p.shipment?.validUntil ?? 0);
  }
  for (const o of p.occurrences) {
    limits.push(o.catalog.validUntil);
    if (m.transportWeightUnit !== undefined) {
      limits.push(o.weight?.validUntil ?? 0);
    }
  }
  return Math.min(...limits);
};
const lineMatches = (p: Purchase, s: PickupSelection) =>
  p.occurrences.length === s.occurrences.length &&
  p.occurrences.every((o) =>
    s.occurrences.some(
      (line) =>
        line.occurrenceRef === o.occurrenceRef &&
        line.selectionRef === o.selectionRef &&
        line.variantRef === o.variantRef &&
        line.configurationRevision === o.catalog.revision &&
        line.quantity === o.resulting.value &&
        line.unitOfMeasure === o.resulting.unit,
    ),
  );
const locationOf = (destination: Destination) =>
  destination.point?.locationRef ?? destination.pickup?.pickupDestinationRef.resourceId;
const pickupMatches = (
  request: ServiceRequest,
  s: PickupSelection,
  price: PricedCharge,
  route: ProviderRoute | undefined,
) => {
  const {
    configuration: { method },
    destination,
    purchase,
  } = request;
  return (
    sameScope(s, purchase) &&
    s.purchaseRef === purchase.purchaseRef &&
    s.kind === method.kind &&
    s.country === destination.country &&
    s.destinationRef === destination.destinationRef &&
    s.destinationRevision === destination.revision &&
    (destination.postalCode === undefined || s.postalAddress.postalCode === destination.postalCode) &&
    s.methodRef === method.methodRef &&
    s.serviceRef === method.serviceRef &&
    s.offerRef === price.selectedOffer.offerRef &&
    s.offerRevision === price.selectedOffer.ownerRevision &&
    (s.kind === 'MERCHANT'
      ? s.destinationRef === method.locationRef
      : route !== undefined &&
        s.sourceSystem === route.sourceRef &&
        s.accountRef === route.accountRef &&
        s.environment === route.environment &&
        locationOf(destination) === s.destinationRef) &&
    lineMatches(purchase, s)
  );
};
export interface Evaluated {
  readonly carrierRef?: string;
  readonly collectionTermsRef: string;
  readonly input: ChargeInput;
  readonly offer: Offer;
  readonly pickup?: Extract<PickupVerification, { _tag: 'VERIFIED' }>;
  readonly price: PricedCharge;
}
interface Evaluation {
  readonly configuration: Configuration;
  readonly destination: Destination;
  readonly facts: CheckoutFacts;
  readonly now: number;
  readonly sources: DeliverySources;
}
const issue = (methodRef: string, status: MethodIssue['status'], reason: MethodIssue['reason']): MethodIssue => ({
  methodRef,
  reason,
  status,
});
const termsPrice = ({ amountBasis, amountMinor, currency, displayBasis, displayMinor }: PricedCharge) => ({
  amountBasis,
  amountMinor,
  currency,
  displayBasis,
  displayMinor,
});
const checkPoint = Effect.fn('Delivery.checkPoint')(function* checkPoint(
  e: Evaluation,
  request: ServiceRequest,
  price: PricedCharge,
  route: ProviderRoute | undefined,
) {
  const { method } = request.configuration;
  const { destination } = request;
  if (method.kind === 'MERCHANT' && destination.pickup !== undefined) {
    const snapshot = destination.pickup;
    const { resourceId } = snapshot.pickupDestinationRef;
    if (
      resourceId !== method.locationRef ||
      destination.proposedMethodRef !== method.methodRef ||
      snapshot.pickupDestinationRef.tenantId !== request.purchase.tenantId ||
      destination.proposedCarrierRef !== undefined
    ) {
      return issue(method.methodRef, 'UNVERIFIABLE', 'PICKUP');
    }
    return {
      _tag: 'VERIFIED',
      identity: snapshot.pickupDestinationRef,
      snapshot,
      validUntil: destination.validUntil,
    } as const;
  }
  const { proof, selection } = yield* e.sources.pickup({ ...request, ...optionalField('route', route) }, price);
  if (!pickupMatches(request, selection, price, route)) {
    return issue(method.methodRef, 'UNVERIFIABLE', 'PICKUP');
  }
  const point = verifyPickup(selection, proof, e.now);
  if (Predicate.isTagged(point, 'VERIFIED')) {
    const expected = request.destination.pickup;
    if (
      expected !== undefined &&
      !Schema.toEquivalence(PickupSnapshotSchema)(expected, {
        ...point.snapshot,
        validFrom: expected.validFrom,
        validUntil: expected.validUntil,
      })
    ) {
      return issue(method.methodRef, 'STALE', 'PICKUP');
    }
    return {
      ...point,
      identity: selection.identity,
      validUntil: Math.min(point.validUntil, route?.validUntil ?? point.validUntil),
    };
  }
  if (Predicate.isTagged(point, 'RETRY')) {
    return issue(method.methodRef, 'UNAVAILABLE', 'PICKUP');
  }
  return issue(
    method.methodRef,
    Predicate.isTagged(point, 'RECONFIRM') || Predicate.isTagged(point, 'STALE') ? 'STALE' : 'RESTRICTED',
    'PICKUP',
  );
});
const commercialReference = ({ configuration: { method }, destination, purchase, targetRef }: ServiceRequest) => {
  if (method.kind === 'HOME' || destination.pickup === undefined) {
    return Effect.succeed(targetRef);
  }
  const { finalCandidate: _, ...original } = purchase;
  return locationOfferIdentity({
    kind: method.kind,
    methodRef: method.methodRef,
    pickupDestinationRef: destination.pickup.pickupDestinationRef,
    purchase: original,
    serviceRef: method.serviceRef,
  });
};
const priceMethod = Effect.fn('Delivery.priceMethod')(function* priceMethod(e: Evaluation, request: ServiceRequest) {
  const { configuration, destination, purchase, route, targetRef } = request;
  const { language, method, requiresPhone, shortName, tariffs } = configuration;
  const { kind, methodRef, prepaymentOnly, serviceRef } = method;
  const { country, destinationRef } = destination;
  if (destinationRef === undefined) {
    return issue(methodRef, 'MISSING_INPUT', 'DESTINATION');
  }
  const directory =
    kind === 'PICKUP' ? routeFor(e.configuration, method, purchase, country, 'DIRECTORY', e.now) : undefined;
  if (kind === 'PICKUP' && directory === undefined) {
    return issue(methodRef, 'UNAVAILABLE', 'PICKUP');
  }
  const facts = yield* e.sources.service(request);
  const { collectionTermsRef, service, tax } = facts;
  if (
    !exactRoute(request, facts) ||
    facts.targetRef !== targetRef ||
    (service.kind === 'WEIGHT') !== (method.transportWeightUnit !== undefined) ||
    (service.kind === 'WEIGHT' && method.transportWeightUnit !== 'kg')
  ) {
    return issue(methodRef, 'UNVERIFIABLE', 'SERVICE');
  }
  const { goods } = e.facts;
  if (goods !== undefined && goods.displayBasis !== purchase.priceMode.mode) {
    return issue(methodRef, 'CONFLICT', 'BASIS_CONFLICT');
  }
  const [first, ...rest] = purchase.occurrences;
  const offerRef = yield* commercialReference(request);
  const input: ChargeInput = {
    country,
    methodRef,
    now: e.now,
    purchase: chargePurchase(purchase),
    service,
    tariffs,
    ...optionalField('goods', goods),
    ...optionalField('tax', tax),
    b2bVerified: true,
    occurrences: [toOccurrence(first), ...rest.map(toOccurrence)],
    offerRef,
    ownerRevision: method.revision,
    validUntil: expiry(request),
  };
  const priced = priceCharge(input);
  if (!Predicate.isTagged(priced, 'PRICED')) {
    return issue(methodRef, Predicate.isTagged(priced, 'EXCLUDED') ? 'RESTRICTED' : 'UNVERIFIABLE', priced.reason);
  }
  const serviceRevision = yield* offerTerms({
    collectionTermsRef,
    ...optionalField('directory', directory),
    language,
    method,
    price: priced,
    requiresPhone,
    shortName,
    ...optionalField('route', route),
    targetRef,
  });
  const initialPrice = { ...priced, selectedOffer: { ...priced.selectedOffer, ownerRevision: serviceRevision } };
  const pickup = kind === 'HOME' ? undefined : yield* checkPoint(e, request, initialPrice, directory);
  if (pickup !== undefined && 'status' in pickup) {
    return pickup;
  }
  // Check point eligibility against the priced service, then seal its independently verified location.
  const offerRevision =
    pickup === undefined
      ? serviceRevision
      : yield* pickupTerms({
          identity: pickup.identity,
          serviceRevision,
          snapshot: pickup.snapshot,
        });
  // The selected price, Promotion evidence and TAX adoption share the shortest proof lifetime.
  const validUntil = Math.min(priced.validUntil, pickup?.validUntil ?? priced.validUntil);
  const price = {
    ...initialPrice,
    selectedOffer: { ...initialPrice.selectedOffer, ownerRevision: offerRevision, validUntil },
    validUntil,
  };
  const offer: Offer = {
    ...termsPrice(price),
    destinationRef,
    destinationRevision: destination.revision,
    kind,
    language,
    methodRef,
    offerRef,
    offerRevision,
    prepaymentOnly,
    requiresPhone,
    serviceRef,
    shortName,
    validUntil,
  };
  return {
    collectionTermsRef,
    ...optionalField('carrierRef', method.providerRef),
    input: { ...input, ownerRevision: offerRevision, validUntil },
    offer,
    price,
    ...optionalField('pickup', pickup),
  } satisfies Evaluated;
});
const assess = Effect.fn('Delivery.evaluateOffer')(function* assess(e: Evaluation, configuration: MethodConfiguration) {
  const { method } = configuration;
  const { methodRef } = method;
  const {
    destination,
    facts: { purchase },
    now,
  } = e;
  const applicability = evaluateApplicability({ destination, method, now, purchase });
  if (applicability.status !== 'ELIGIBLE') {
    return issue(
      methodRef,
      applicability.status === 'HIDDEN' ? 'RESTRICTED' : applicability.status,
      applicability.reason === 'SUPPORTED' ? 'SERVICE' : applicability.reason,
    );
  }
  const route = routeFor(e.configuration, method, purchase, destination.country, 'SERVICE', now);
  if (method.kind !== 'MERCHANT' && route === undefined) {
    return issue(methodRef, 'UNAVAILABLE', 'SERVICE');
  }
  // Closing Cart adds a candidate binding, without replacing the purchase on which the offer was issued.
  const { finalCandidate: _, ...original } = purchase;
  const targetRef = yield* offerIdentity({
    destination,
    methodRef,
    methodRevision: method.revision,
    purchase: original,
    serviceRef: method.serviceRef,
  });
  return yield* priceMethod(e, {
    configuration,
    destination,
    purchase,
    targetRef,
    ...optionalField('route', route),
    ...optionalField('weight', applicability.weight),
  });
});
export const serviceIssue = (methodRef: string, reason: DeliveryEvidenceUnavailable['reason']) => {
  const status = reason === 'EXPIRED' ? 'STALE' : reason;
  return issue(methodRef, status === 'MISMATCH' ? 'UNVERIFIABLE' : status, 'SERVICE');
};
export const evaluateOffer = (
  e: Evaluation,
  configuration: MethodConfiguration,
): Effect.Effect<MethodIssue | Evaluated> =>
  assess(e, configuration).pipe(
    Effect.catchTag('DeliveryEvidenceUnavailable', ({ reason }) =>
      Effect.succeed(serviceIssue(configuration.method.methodRef, reason)),
    ),
  );
