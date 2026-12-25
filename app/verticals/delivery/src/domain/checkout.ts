import { Effect, Equal, Predicate, Schema } from 'effect';
import type { OperationalScope } from '@app/core-runtime';
import type { CheckoutRequest, CheckoutResponse, DeliveryTerms, MethodIssue } from '../../shared/domain/checkout.ts';
import { CheckoutResponseSchema } from '../../shared/domain/checkout.ts';
import { DestinationSchema } from '../../shared/domain/applicability.ts';
import type { Purchase } from '../../shared/domain/applicability.ts';
import type { Configuration } from '../../shared/domain/configuration.ts';
import { validatePurchase } from './applicability.ts';
import { adoptCharge } from './charge.ts';
import type { DeliverySources, CheckoutFacts, ServiceRequest, ServiceFacts } from './delivery-evidence.ts';
import { evaluateOffer, permitted, serviceIssue } from './offer.ts';
import type { Evaluated } from './offer.ts';

import { inventoryIdentity, shippingIdentity } from './revision.ts';
import { optionalField } from './delivery-evidence.ts';

type Scope = Pick<OperationalScope, 'tenantId' | 'legalEntityId' | 'principalId' | 'trustedStorefrontId'>;
type Reason = Extract<CheckoutResponse, { _tag: 'BLOCKED' }>['reason'];
const blocked = (reason: Reason, issue?: MethodIssue): CheckoutResponse => ({
  _tag: 'BLOCKED',
  reason,
  ...optionalField('issue', issue),
});
const binding = ({ cartRef, cartRevision, finalCandidate, purchaseRef }: Purchase) => ({
  cartRef,
  cartRevision,
  purchaseRef,
  ...optionalField('candidateRef', finalCandidate?.candidateRef),
});
const matches = (scope: Scope, r: CheckoutRequest, p: Purchase) =>
  p.tenantId === scope.tenantId &&
  p.legalEntityId === scope.legalEntityId &&
  (scope.trustedStorefrontId === undefined || scope.trustedStorefrontId === p.storefrontId) &&
  (p.actor.kind === 'PRINCIPAL'
    ? p.actor.principalId === scope.principalId
    : p.channel === 'B2C' && scope.trustedStorefrontId === p.storefrontId) &&
  r.cartRef === p.cartRef &&
  r.cartRevision === p.cartRevision &&
  r.contextRef === p.contextRef &&
  r.purchaseRef === p.purchaseRef &&
  r.candidateRef === p.finalCandidate?.candidateRef;

const finalize = Effect.fn('Delivery.finalize')(function* finalize(
  request: Exclude<CheckoutRequest, { _tag: 'DISCOVER' }>,
  result: Evaluated,
  facts: CheckoutFacts,
  sources: DeliverySources,
  now: number,
) {
  const { collectionTermsRef, input, offer, pickup, price } = result;
  if (request.selection.offerRef !== offer.offerRef) {
    return blocked('MISMATCH');
  }
  if (request.selection.validUntil <= now) {
    return blocked('EXPIRED');
  }
  if (request.selection.offerRevision !== offer.offerRevision || request.selection.validUntil !== offer.validUntil) {
    return { _tag: 'RECONFIRM', offer } as const;
  }
  // Promotion rechecks the exact paid selection without recursively requesting a SHIPPING proof.
  if (Predicate.isTagged(request, 'VERIFY_PRICE')) {
    return { _tag: 'PRICE_VERIFIED', delivery: price.selectedOffer, observedAt: now, offer } as const;
  }
  const { merchandiseProofId, promotionRequired, purchase, voucherRef } = facts;
  const promotion = promotionRequired || voucherRef !== undefined ? yield* sources.promotion(facts, price) : undefined;
  if (promotion?.application?.voucherRef !== undefined && promotion.application.voucherRef !== voucherRef) {
    return blocked('PROMOTION_UNVERIFIED');
  }
  const chargeRef = yield* shippingIdentity({
    offerRevision: offer.offerRevision,
    ...optionalField('promotion', promotion),
    ...optionalField('voucherRef', voucherRef),
  });
  const charge = adoptCharge({
    current: input,
    promotionRequired: promotionRequired || voucherRef !== undefined,
    revision: price.tariff.revision,
    selected: price,
    shippingAmountId: chargeRef,
    ...optionalField('merchandiseProofId', merchandiseProofId),
    ...optionalField('promotion', promotion),
  });
  if (!Predicate.isTagged(charge, 'CURRENT')) {
    return blocked('PROMOTION_UNVERIFIED');
  }
  const terms: DeliveryTerms = {
    ...binding(purchase),
    ...optionalField('carrierRef', result.carrierRef),
    amountBasis: charge.amountBasis,
    amountMinor: charge.amountMinor,
    chargeRef,
    collectionTermsRef,
    currency: charge.currency,
    displayBasis: charge.displayBasis,
    displayMinor: charge.displayMinor,
    offer,
    purchase: charge.purchase,
    shipping: charge.shipping,
    tariffRef: price.tariff.tariffId,
    tariffRevision: price.tariff.revision,
    validUntil: Math.min(offer.validUntil, charge.validUntil),
    ...optionalField('pickup', pickup?.snapshot),
    ...optionalField('promotionProofRef', promotion?.proofId),
    ...optionalField('entitlementRef', promotion?.application?.applicationId),
  };
  if (Predicate.isTagged(request, 'SELECT')) {
    return { _tag: 'SELECTED', terms } as const;
  }
  return request.chargeRef === chargeRef
    ? ({ _tag: 'VERIFIED', terms } as const)
    : ({ _tag: 'RECONFIRM', offer, terms } as const);
});

const run = Effect.fn('Delivery.assess')(function* run(
  scope: Scope,
  request: CheckoutRequest,
  configuration: Configuration,
  sources: DeliverySources,
  now: number,
  facts: CheckoutFacts,
) {
  const { destination, purchase } = facts;
  const invalid = validatePurchase(purchase, now);
  if (invalid !== undefined) {
    return blocked(invalid);
  }
  if (!matches(scope, request, purchase)) {
    return blocked('MISMATCH');
  }
  if (destination.kind === 'DELIVERY_NOT_REQUIRED') {
    if (destination.purchaseRef !== purchase.purchaseRef || !Predicate.isTagged(request, 'DISCOVER')) {
      return blocked('MISMATCH');
    }
    if (destination.validUntil <= now) {
      return blocked('EXPIRED');
    }
    return {
      _tag: 'DELIVERY_NOT_REQUIRED',
      ...binding(purchase),
      evidenceRef: destination.evidenceRef,
      validUntil: Math.min(
        purchase.validUntil,
        purchase.priceMode.validUntil,
        destination.validUntil,
        ...purchase.occurrences.map((o) => o.catalog.validUntil),
      ),
    } as const;
  }
  if (!Schema.is(DestinationSchema)(destination)) {
    return blocked('UNVERIFIABLE');
  }
  const methods = configuration.methods.filter((c) => permitted(c.method, purchase));
  if (new Set(methods.map((c) => c.method.methodRef)).size !== methods.length) {
    return blocked('CONFLICT');
  }
  const evaluation = { configuration, destination, facts, now, sources };
  if (Predicate.isTagged(request, 'DISCOVER')) {
    const inventoryRevision = yield* inventoryIdentity({
      methods: methods.map(({ method }) => [method.methodRef, method.revision]),
      scope: purchase.contextRef,
    });
    const results = yield* Effect.forEach(methods, (c) => evaluateOffer(evaluation, c), { concurrency: 4 });
    const issues = results.filter((item) => 'status' in item);
    return {
      _tag: 'DISCOVERY',
      complete: issues.every((i) => i.status === 'RESTRICTED'),
      inventoryRevision,
      issues,
      offers: results.flatMap((item) => ('offer' in item ? [item.offer] : [])),
    } as const;
  }
  const current = methods.find((c) => c.method.methodRef === request.selection.methodRef);
  if (current === undefined) {
    return blocked('RESELECT');
  }
  const result = yield* evaluateOffer(evaluation, current);
  if ('status' in result) {
    if (result.reason === 'PICKUP' && result.status === 'RESTRICTED') {
      return blocked('RESELECT', result);
    }
    return blocked(result.status, result);
  }
  return yield* finalize(request, result, facts, sources, now);
});

const returnedOffers = (result: CheckoutResponse) => {
  if ('offers' in result) {
    return result.offers;
  }
  if ('offer' in result) {
    return [result.offer];
  }
  return 'terms' in result && result.terms !== undefined ? [result.terms.offer] : [];
};

const assessCurrentPurchase = Effect.fn('Delivery.assessCurrentPurchase')(function* assessCurrentPurchase(
  scope: Scope,
  request: CheckoutRequest,
  configuration: Configuration,
  sources: DeliverySources,
  now: number,
) {
  const facts = yield* sources.checkout(request);
  const decisions = new Map<string, { evidence: ServiceFacts; request: ServiceRequest }>();
  const observed: DeliverySources = {
    ...sources,
    service: (target) =>
      sources.service(target).pipe(
        Effect.tap((evidence) =>
          Effect.sync(() => {
            decisions.set(target.configuration.method.methodRef, { evidence, request: target });
          }),
        ),
      ),
  };
  const result = yield* run(scope, request, configuration, observed, now, facts);
  // The Cart or destination can change while service evidence is being read.
  if (!Predicate.isTagged(result, 'BLOCKED') && !Equal.equals(facts, yield* sources.checkout(request))) {
    return blocked('STALE');
  }
  // A later rejection supersedes an unexpired decision even when configuration did not change.
  const checks = yield* Effect.forEach(
    returnedOffers(result),
    ({ methodRef }) => {
      const decision = decisions.get(methodRef);
      const stale = serviceIssue(methodRef, 'STALE');
      if (decision === undefined) {
        return Effect.succeed(stale);
      }
      const check = sources
        .service(decision.request)
        .pipe(Effect.map((latest) => (Equal.equals(decision.evidence, latest) ? undefined : stale)));
      return Predicate.isTagged(result, 'DISCOVERY')
        ? check.pipe(
            Effect.catchTag('DeliveryEvidenceUnavailable', ({ reason }) =>
              Effect.succeed(serviceIssue(methodRef, reason)),
            ),
          )
        : check;
    },
    { concurrency: 4 },
  );
  const issues = checks.filter((check) => check !== undefined);
  if (issues.length === 0) {
    return result;
  }
  if (!Predicate.isTagged(result, 'DISCOVERY')) {
    return blocked('STALE');
  }
  return {
    ...result,
    complete: false,
    issues: [...result.issues, ...issues],
    offers: result.offers.filter((_, index) => checks[index] === undefined),
  };
});

export const checkoutDelivery = (
  scope: Scope,
  request: CheckoutRequest,
  configuration: Configuration,
  sources: DeliverySources,
  now: number,
): Effect.Effect<CheckoutResponse> =>
  assessCurrentPurchase(scope, request, configuration, sources, now).pipe(
    Effect.map((response) => (Schema.is(CheckoutResponseSchema)(response) ? response : blocked('UNVERIFIABLE'))),
    Effect.catchTag('DeliveryEvidenceUnavailable', ({ reason }) => Effect.succeed(blocked(reason))),
  );
