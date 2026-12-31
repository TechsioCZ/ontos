import { trustedNow } from '@app/core-runtime';
import type { checkoutCalls } from './delivery-checkout.read.ts';
import { cartDeliveryBasisOperation } from '@app/commerce-cart-contracts/cart-delivery-basis';
import type { CartDeliveryBasisResponse } from '@app/commerce-cart-contracts/cart-delivery-basis';
import type { purchasingContextResolutionOperation } from '@app/commerce-customer-context-contracts/purchasing-context-resolution';
import { deliveryDestinationResolutionOperation } from '@app/commerce-customer-context-contracts/delivery-destination-resolution';
import { callAnswer } from '@app/core-runtime/sdk';
import type { CallOutcome } from '@app/core-runtime/sdk';
import type { NoAccessQuestions, ReadRunContext } from '@app/core-runtime/sdk/read';
import { DateTime, Effect, Option, Predicate, Schema } from 'effect';
import { DeliveryMethodRefSchema } from '../../shared/resources/delivery-method.ts';
import { PickupSnapshotSchema } from '../../shared/domain/pickup.ts';
import type { CheckoutRequest } from '../../shared/domain/checkout.ts';
import type { Purchase } from '../../shared/domain/applicability.ts';
import { DeliveryEvidenceUnavailable, optionalField } from '../domain/delivery-evidence.ts';
import type { CheckoutFacts } from '../domain/delivery-evidence.ts';
import { validatePurchase } from '../domain/applicability.ts';
import { catalogSelectionIdentity, postalIdentity } from '../domain/revision.ts';
import { chargePurchase } from '../domain/offer.ts';

type Owners = Pick<ReadRunContext<unknown, typeof checkoutCalls, NoAccessQuestions>, 'call' | 'scope'>;
type Verified = Extract<CartDeliveryBasisResponse, { verification: 'VERIFIED' }>;
const rejected = (reason: DeliveryEvidenceUnavailable['reason']) => new DeliveryEvidenceUnavailable({ reason });
const answer = <T>(outcome: CallOutcome<T>) =>
  Option.match(callAnswer(outcome), {
    onNone: () => Effect.fail(rejected(Predicate.isTagged(outcome, 'Forbidden') ? 'MISMATCH' : 'UNAVAILABLE')),
    onSome: Effect.succeed,
  });
const instant = (text: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(text));

const sameContext = (
  input: CheckoutRequest,
  scope: Owners['scope'],
  owner: Extract<typeof purchasingContextResolutionOperation.response.Type, { outcome: 'PURCHASE_CONTEXT_VERIFIED' }>,
) => {
  const { evidence, request } = owner;
  const { purchasingContext: c } = request;
  const { verifiedScope: v } = evidence;
  return !(
    c.contextRef !== input.contextRef ||
    request.tenantId !== scope.tenantId ||
    v.tenantId !== scope.tenantId ||
    c.sellingLegalEntityId !== scope.legalEntityId ||
    v.legalEntityId !== scope.legalEntityId ||
    c.channelId !== v.channelId ||
    c.marketId !== v.marketId ||
    evidence.ownerRevisionRef !== c.contextRevision ||
    evidence.ownerRef !== input.contextRef
  );
};
type ContextAnswer = Extract<
  typeof purchasingContextResolutionOperation.response.Type,
  { outcome: 'PURCHASE_CONTEXT_VERIFIED' }
>;
const matchesProfile = (
  subject: Extract<ContextAnswer['request']['subject'], { kind: 'PROFILE' }>,
  a: Extract<ContextAnswer['evidence']['subjectAuthority'], { kind: 'PROFILE' }>,
  channel: Purchase['channel'],
) => {
  const { authorizationSubject: auth, profileRef } = subject;
  const verified = a.subject.authorizationSubject;
  if (auth.kind === 'COUNTERPARTY') {
    if (
      channel !== 'B2B' ||
      profileRef.resourceType !== 'commerce.customer-context.counterparty-purchasing-profile' ||
      auth.counterpartyRef.tenantId !== profileRef.tenantId ||
      verified.kind !== 'COUNTERPARTY' ||
      verified.counterpartyRef.tenantId !== profileRef.tenantId ||
      verified.counterpartyRef.resourceId !== auth.counterpartyRef.resourceId ||
      a.partyAuthorityRef !== auth.counterpartyRef.resourceId
    ) {
      return false;
    }
  } else if (
    channel !== 'B2C' ||
    verified.kind !== 'RETAIL' ||
    profileRef.resourceType !== 'commerce.customer-context.retail-customer-profile'
  ) {
    return false;
  }
  return true;
};
const resolveActor = Effect.fn('Delivery.resolveActor')(function* resolveActor(
  owner: ContextAnswer,
  scope: Owners['scope'],
) {
  const { actor, purchasingContext: c, subject } = owner.request;
  const { subjectAuthority: a } = owner.evidence;
  if (subject.kind === 'PROFILE') {
    const { authorizationSubject: auth, profileRef } = subject;
    if (
      actor.kind !== 'AUTHENTICATED_CUSTOMER' ||
      a.kind !== 'PROFILE' ||
      actor.principalId !== scope.principalId ||
      a.actorPrincipalId !== actor.principalId ||
      profileRef.tenantId !== scope.tenantId ||
      a.subjectAuthorityRef !== profileRef.resourceId ||
      a.subject.profileRef.resourceId !== profileRef.resourceId ||
      a.subject.profileRef.tenantId !== scope.tenantId ||
      a.subject.profileRef.resourceType !== profileRef.resourceType
    ) {
      return yield* rejected('MISMATCH');
    }
    if (!matchesProfile(subject, a, c.channelId)) {
      return yield* rejected('MISMATCH');
    }
    return {
      kind: 'PRINCIPAL',
      principalId: actor.principalId,
      subjectId: auth.kind === 'COUNTERPARTY' ? auth.counterpartyRef.resourceId : profileRef.resourceId,
    } as const;
  }
  if (owner.request.actor.kind !== 'GUEST' || c.channelId !== 'B2C' || a.kind !== 'GUEST') {
    return yield* rejected('UNVERIFIABLE');
  }
  // An anonymous display context also has a subject, but its owner states no session authority.
  if (
    a.guestSessionAuthorityRef !== subject.guestSessionRef ||
    a.guestEvidenceAuthorityRef !== subject.guestEvidenceRef ||
    a.subject.guestSessionRef !== subject.guestSessionRef ||
    a.subject.guestEvidenceRef !== subject.guestEvidenceRef
  ) {
    return yield* rejected('MISMATCH');
  }
  return {
    continuityVerified: true,
    guestContextRef: subject.guestSessionRef,
    guestId: subject.guestEvidenceRef,
    kind: 'GUEST',
  } as const;
});
/** The instant other owners' proofs are held to: every owner stamps them on the one database clock. */
const ownerNow = trustedNow.pipe(
  Effect.mapBoth({
    onFailure: (cause) => new DeliveryEvidenceUnavailable({ cause, reason: 'UNAVAILABLE' }),
    onSuccess: DateTime.toEpochMillis,
  }),
);

const resolveContext = Effect.fn('Delivery.resolveContext')(function* resolveContext(
  input: CheckoutRequest,
  { call, scope }: Owners,
) {
  if (scope.legalEntityId === undefined) {
    return yield* rejected('MISMATCH');
  }
  // Only Customer Context can open this opaque reference for the relayed principal and storefront.
  const owner = yield* answer(yield* call('context', { contextRef: input.contextRef }));
  if (owner.outcome !== 'PURCHASE_CONTEXT_VERIFIED') {
    return yield* rejected('STALE');
  }
  const { purchasingContext: c, subject } = owner.request;
  const { currentness } = owner.evidence;
  if (scope.trustedStorefrontId === undefined || !sameContext(input, scope, owner)) {
    return yield* rejected('MISMATCH');
  }
  const actor = yield* resolveActor(owner, scope);
  const now = yield* ownerNow;
  if (
    currentness.validTo === null ||
    instant(currentness.validFrom) > now ||
    instant(currentness.observedAt) > now ||
    instant(currentness.evaluatedAt) > now ||
    instant(currentness.validTo) <= now
  ) {
    return yield* rejected('EXPIRED');
  }
  return {
    actor,
    context: c,
    storefrontId: scope.trustedStorefrontId,
    subject,
    tenantId: scope.tenantId,
    validUntil: instant(currentness.validTo),
  };
});
type Resolved = Effect.Success<ReturnType<typeof resolveContext>>;

const cartActorMismatch = (owner: Resolved, p: Verified['purchase']) =>
  owner.subject.kind === 'GUEST'
    ? p.guestSessionRef !== owner.subject.guestSessionRef
    : p.principal === undefined ||
      owner.actor.kind !== 'PRINCIPAL' ||
      p.principal.principalId !== owner.actor.principalId ||
      p.principal.profileId !== owner.subject.profileRef.resourceId ||
      p.principal.counterpartyId !== (owner.context.channelId === 'B2B' ? owner.actor.subjectId : undefined);
const exactCart = Effect.fn('Delivery.exactCart')(function* exactCart(
  input: CheckoutRequest,
  owner: Resolved,
  { call }: Owners,
) {
  const { candidateHash, candidateRef, cartRef, cartRevision, cartRevisionId } = input;
  if (
    cartRevisionId === undefined ||
    (candidateRef === undefined) !== (candidateHash === undefined) ||
    !Number.isSafeInteger(Number(cartRevision)) ||
    !/^[1-9]\d*$/u.test(cartRevision)
  ) {
    return yield* rejected('MISSING_INPUT');
  }
  const resource = { moduleId: 'commerce.cart', tenantId: owner.tenantId };
  const request = yield* Schema.decodeUnknownEffect(cartDeliveryBasisOperation.request)({
    purpose: 'DELIVERY_OFFER',
    source: {
      resourceRef: { ...resource, resourceId: cartRef, resourceType: 'commerce.cart.cart' },
      revision: Number(cartRevision),
      revisionId: cartRevisionId,
    },
    ...optionalField(
      'candidate',
      candidateRef === undefined
        ? undefined
        : {
            candidateHash,
            candidateRef: { ...resource, resourceId: candidateRef, resourceType: 'commerce.cart.final-cart-candidate' },
          },
    ),
  }).pipe(Effect.mapError((cause) => new DeliveryEvidenceUnavailable({ cause, reason: 'MISMATCH' })));
  const cart = yield* answer(yield* call('cart', request));
  if (
    !Schema.toEquivalence(cartDeliveryBasisOperation.request)(request, cart) ||
    cart.legalEntityId !== owner.context.sellingLegalEntityId
  ) {
    return yield* rejected('MISMATCH');
  }
  if (cart.verification !== 'VERIFIED') {
    return yield* rejected('UNVERIFIABLE');
  }
  const { purchase: p } = cart;
  if (
    p.contextRef !== input.contextRef ||
    p.contextRevision !== owner.context.contextRevision ||
    p.purchaseRef !== input.purchaseRef ||
    cartActorMismatch(owner, p) ||
    p.storefrontId !== owner.storefrontId ||
    p.marketId !== owner.context.marketId ||
    p.quantities.length !== cart.occurrences.length
  ) {
    return yield* rejected('MISMATCH');
  }
  return cart;
});
const occurrence = (line: Verified['occurrences'][number], prepared: Verified['purchase']['quantities'][number]) => {
  const { quantity, selection, selectionId } = line;
  const { availability, pricing, resulting, selectionRef, weight, ...catalog } = prepared;
  return {
    availability,
    catalog: { ...catalog, selectionRef },
    occurrenceRef: selectionId,
    pricing,
    requested: { unit: quantity.unitRef.resourceId, value: quantity.amount },
    resulting,
    selectionRef,
    variantRef: selection.variantRef.resourceId,
    ...optionalField('weight', weight),
    ...optionalField(
      'package',
      selection.packageOption === undefined
        ? undefined
        : {
            contentRevision: String(selection.packageOption.contentRevision.revision),
            optionRef: selection.packageOption.optionRef.resourceId,
          },
    ),
    ...optionalField(
      'setCompositionRevision',
      selection.setComposition === undefined ? undefined : String(selection.setComposition.revision),
    ),
  };
};
const purchaseOf = Effect.fn('Delivery.purchaseOf')(function* purchaseOf(
  input: CheckoutRequest,
  owner: Resolved,
  cart: Verified,
) {
  const { candidateRef, cartRef, cartRevision, contextRef, purchaseRef } = input;
  const binding = { cartRef, cartRevision, contextRef, purchaseRef };
  const { purchase: p } = cart;
  const lines = yield* Effect.forEach(
    cart.occurrences,
    (line, i) => {
      const prepared = p.quantities[i];
      if (
        prepared?.selectionId !== line.selectionId ||
        line.selection.productRef.tenantId !== owner.tenantId ||
        line.quantity.unitRef.tenantId !== owner.tenantId
      ) {
        return Effect.fail(rejected('MISMATCH'));
      }
      return catalogSelectionIdentity(line.selection).pipe(
        Effect.map((identity) => ({ ...occurrence(line, prepared), catalogSelectionIdentity: identity })),
      );
    },
    { concurrency: 1 },
  );
  const [first, ...rest] = lines;
  return {
    ...binding,
    ...optionalField('finalCandidate', candidateRef === undefined ? undefined : { ...binding, candidateRef }),
    actor: owner.actor,
    cartRevisionId: cart.source.revisionId,
    channel: owner.context.channelId,
    contextRevision: p.contextRevision,
    legalEntityId: cart.legalEntityId,
    marketId: p.marketId,
    occurrences: [first, ...rest],
    preparation: 'VERIFIED',
    priceMode: {
      ...binding,
      mode: p.goods.displayBasis,
      revision: p.goods.revision,
      sourceRef: p.goods.sourceRef,
      state: 'CURRENT',
      validUntil: p.goods.validUntil,
    },
    revision: p.revision,
    ...optionalField('shipment', p.shipment),
    sourceRef: p.sourceRef,
    state: 'CURRENT',
    storefrontId: p.storefrontId,
    tenantId: owner.tenantId,
    validUntil: Math.min(owner.validUntil, p.validUntil),
  } satisfies Purchase;
});
type Bundle = Extract<
  (typeof deliveryDestinationResolutionOperation.response.Type)['resolution'],
  { decisionBundle: object }
>['decisionBundle'];
const sameProposal = (input: CheckoutRequest, owner: Resolved, cart: Verified, bundle: Bundle, now: number) => {
  const { proposal, purchasingContext: c, sourceRevisions } = bundle;
  return !(
    instant(c.decidedAt) > now ||
    c.cartId !== input.cartRef ||
    c.storefrontId !== owner.storefrontId ||
    c.tenantId !== owner.tenantId ||
    c.channelId !== owner.context.channelId ||
    c.marketId !== owner.context.marketId ||
    c.sellingLegalEntityRef.resourceId !== cart.legalEntityId ||
    c.proposalRevision !== cart.source.revision ||
    proposal.proposalRevision !== cart.source.revision ||
    (owner.actor.kind === 'GUEST'
      ? c.actor.kind !== 'GUEST' ||
        c.actor.guestSessionRef !== owner.actor.guestContextRef ||
        c.actor.guestEvidenceRef !== owner.actor.guestId
      : c.actor.kind !== 'PRINCIPAL' || c.actor.principalId !== owner.actor.principalId) ||
    sourceRevisions.length !== cart.purchase.sourceRevisions.length ||
    sourceRevisions.some(
      (r) => !cart.purchase.sourceRevisions.some((v) => v.source === r.source && v.revision === r.revision),
    ) ||
    proposal.productQuantities.length !== cart.occurrences.length ||
    proposal.productQuantities.some((line, i) => {
      const item = cart.occurrences[i];
      const q = cart.purchase.quantities[i];
      return (
        item === undefined ||
        q === undefined ||
        line.productRef.resourceId !== item.selection.productRef.resourceId ||
        line.productRef.moduleId !== item.selection.productRef.moduleId ||
        line.productRef.resourceType !== item.selection.productRef.resourceType ||
        line.configurationRevision !== q.revision ||
        line.quantity !== q.resulting.value ||
        line.unitOfMeasure !== q.resulting.unit
      );
    })
  );
};
const outsideValidity = (decidedAt: string, validUntil: string, now: number) =>
  instant(decidedAt) > now || instant(validUntil) <= now;

const explicitChoice = (choice: CheckoutRequest['destinationChoice']) => {
  if (choice === undefined || choice.kind === 'SAVED_ADDRESS') {
    return choice;
  }
  return choice.pickupDestinationRef === undefined
    ? { ...choice, kind: 'ONE_TIME' }
    : { kind: 'PICKUP', pickupDestinationRef: choice.pickupDestinationRef };
};
const destinationRequest = (input: CheckoutRequest, owner: Resolved, cart: Verified) => {
  const { destinationChoice } = input;
  return Schema.decodeUnknownEffect(deliveryDestinationResolutionOperation.request)({
    purchasingContext: {
      cartId: input.cartRef,
      channelId: owner.context.channelId,
      expectedProposalRevision: cart.source.revision,
      expectedSourceRevisions: cart.purchase.sourceRevisions,
      marketId: owner.context.marketId,
      sellingLegalEntityId: cart.legalEntityId,
      storefrontId: owner.storefrontId,
      tenantId: owner.tenantId,
    },
    subject:
      owner.subject.kind === 'GUEST'
        ? owner.subject
        : { kind: 'PROFILE', profile: { ...owner.subject.authorizationSubject, profileRef: owner.subject.profileRef } },
    ...optionalField('explicitChoice', explicitChoice(destinationChoice)),
  }).pipe(Effect.mapError((cause) => new DeliveryEvidenceUnavailable({ cause, reason: 'MISSING_INPUT' })));
};
type DestinationAnswer = Extract<
  (typeof deliveryDestinationResolutionOperation.response.Type)['resolution'],
  { kind: 'DELIVERY_DESTINATION_RESOLVED' }
>;
const resolvePickup = Effect.fn('Delivery.resolvePickup')(function* resolvePickup(
  snapshot: Extract<DestinationAnswer['decisionBundle']['destination'], { kind: 'PICKUP' }>['pickup'],
  proposal: DestinationAnswer['decisionBundle']['proposal'],
  request: typeof deliveryDestinationResolutionOperation.request.Type,
  choice: CheckoutRequest['destinationChoice'],
  now: number,
  validUntil: number,
  sourceRef: string,
) {
  const pickup = yield* Schema.decodeUnknownEffect(PickupSnapshotSchema)(snapshot).pipe(
    Effect.mapError((cause) => new DeliveryEvidenceUnavailable({ cause, reason: 'UNVERIFIABLE' })),
  );
  if (
    choice !== undefined &&
    (choice.pickupDestinationRef === undefined ||
      !Schema.toEquivalence(deliveryDestinationResolutionOperation.request)(request, {
        ...request,
        explicitChoice: { kind: 'PICKUP', pickupDestinationRef: pickup.pickupDestinationRef },
      }))
  ) {
    return yield* rejected('MISMATCH');
  }
  if (outsideValidity(pickup.validFrom, pickup.validUntil, now)) {
    return yield* rejected('STALE');
  }
  if (choice?.kind === 'MERCHANT' && (proposal.carrierRef !== undefined || proposal.deliveryMethodRef === undefined)) {
    return yield* rejected('MISMATCH');
  }
  return {
    country: pickup.postalAddress.countryCode,
    destinationRef: pickup.pickupDestinationRef.resourceId,
    kind: choice?.kind === 'MERCHANT' ? 'MERCHANT' : 'PICKUP',
    pickup,
    postalCode: pickup.postalAddress.postalCode,
    ...optionalField('proposedMethodRef', proposal.deliveryMethodRef?.resourceId),
    ...optionalField('proposedCarrierRef', proposal.carrierRef?.resourceId),
    revision: pickup.ownerRevision,
    sourceRef,
    state: 'CURRENT',
    validUntil: Math.min(validUntil, instant(pickup.validUntil)),
  } as const;
});
const resolvedDestination = Effect.fn('Delivery.resolvedDestination')(function* resolvedDestination(
  resolution: DestinationAnswer,
  request: typeof deliveryDestinationResolutionOperation.request.Type,
  choice: CheckoutRequest['destinationChoice'],
  now: number,
  end: number,
) {
  const { deliveryEvidence: d, destination, fulfillmentEvidence, proposal } = resolution.decisionBundle;
  if (
    d.owner !== 'DELIVERY_AVAILABILITY' ||
    d.validUntil === undefined ||
    (choice !== undefined && resolution.source !== 'EXPLICIT')
  ) {
    return yield* rejected('UNVERIFIABLE');
  }
  if (outsideValidity(d.decidedAt, d.validUntil, now)) {
    return yield* rejected('STALE');
  }
  if (proposal.deliveryMethodRef !== undefined && !Schema.is(DeliveryMethodRefSchema)(proposal.deliveryMethodRef)) {
    return yield* rejected('MISMATCH');
  }
  const { carrierRef } = proposal;
  if (
    carrierRef !== undefined &&
    (carrierRef.moduleId !== 'commerce.delivery' || carrierRef.resourceType !== 'commerce.delivery.carrier')
  ) {
    return yield* rejected('MISMATCH');
  }
  const validUntil = Math.min(end, instant(d.validUntil));
  if (destination.kind === 'PICKUP') {
    return yield* resolvePickup(destination.pickup, proposal, request, choice, now, validUntil, d.decisionRef);
  }
  if (
    choice !== undefined &&
    (choice.pickupDestinationRef !== undefined ||
      destination.source.kind === 'POLICY' ||
      !Schema.toEquivalence(deliveryDestinationResolutionOperation.request)(request, {
        ...request,
        explicitChoice:
          destination.source.kind === 'SAVED_ADDRESS'
            ? { kind: 'SAVED_ADDRESS', savedAddressRef: destination.source.savedAddressRef }
            : { ...destination.source, postalAddress: destination.postalAddress },
      }))
  ) {
    return yield* rejected('UNVERIFIABLE');
  }
  return {
    country: destination.postalAddress.countryCode,
    destinationRef: d.decisionRef,
    kind: 'HOME',
    postalIdentity: yield* postalIdentity(destination),
    ...optionalField('proposedMethodRef', proposal.deliveryMethodRef?.resourceId),
    ...optionalField('proposedCarrierRef', proposal.carrierRef?.resourceId),
    postalCode: destination.postalAddress.postalCode,
    revision: d.revision,
    sourceRef: fulfillmentEvidence.decisionRef,
    state: 'CURRENT',
    validUntil,
  } as const;
});

const destinationOf = Effect.fn('Delivery.destinationOf')(function* destinationOf(
  input: CheckoutRequest,
  owner: Resolved,
  cart: Verified,
  { call }: Owners,
) {
  const { destinationChoice } = input;
  const request = yield* destinationRequest(input, owner, cart);
  const { resolution } = yield* answer(yield* call('destination', request));
  if (!('decisionBundle' in resolution)) {
    if (resolution.kind === 'DELIVERY_DESTINATION_REQUIRED') {
      return yield* rejected('MISSING_INPUT');
    }
    if (resolution.kind === 'STALE_SOURCE') {
      return yield* rejected('STALE');
    }
    return yield* rejected(resolution.kind === 'INCONSISTENT_CONFIGURATION' ? 'CONFLICT' : 'RESTRICTED');
  }
  const now = yield* ownerNow;
  if (
    !Schema.toEquivalence(deliveryDestinationResolutionOperation.request)(request, {
      ...request,
      subject: resolution.decisionBundle.subject,
    }) ||
    !sameProposal(input, owner, cart, resolution.decisionBundle, now)
  ) {
    return yield* rejected('MISMATCH');
  }
  const { fulfillmentEvidence } = resolution.decisionBundle;
  const end = fulfillmentEvidence.validUntil;
  if (end === undefined || fulfillmentEvidence.owner !== 'FULFILLMENT') {
    return yield* rejected('UNVERIFIABLE');
  }
  if (outsideValidity(fulfillmentEvidence.decidedAt, end, now)) {
    return yield* rejected('STALE');
  }
  if (resolution.kind === 'DELIVERY_NOT_REQUIRED') {
    return {
      evidenceRef: fulfillmentEvidence.decisionRef,
      kind: 'DELIVERY_NOT_REQUIRED',
      purchaseRef: input.purchaseRef,
      validUntil: instant(end),
    } as const;
  }
  return yield* resolvedDestination(resolution, request, destinationChoice, now, instant(end));
});

export const checkoutFacts = Effect.fn('Delivery.checkoutFacts')(function* checkoutFacts(
  input: CheckoutRequest,
  owners: Owners,
) {
  const owner = yield* resolveContext(input, owners);
  const cart = yield* exactCart(input, owner, owners);
  const purchase = yield* purchaseOf(input, owner, cart);
  const invalid = validatePurchase(purchase, yield* ownerNow);
  if (invalid !== undefined) {
    return yield* rejected(invalid);
  }
  const destination = yield* destinationOf(input, owner, cart, owners);
  const { goods, merchandiseProofId, voucherRef } = cart.purchase;
  return {
    destination,
    goods: { ...goods, purchase: chargePurchase(purchase) },
    promotionRequired: true,
    purchase,
    ...optionalField('merchandiseProofId', merchandiseProofId),
    ...optionalField('voucherRef', voucherRef),
  } satisfies CheckoutFacts;
});
