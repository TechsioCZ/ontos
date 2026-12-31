/**
 * The Checkout choices of one open Cart revision, judged again on every review (E33 #2125, #2126, #2127, #2128).
 *
 * The Cart checks only what is the customer's own input: a purchase e-mail is always required, a phone only when the
 * verified chosen Delivery service needs it, and the invoice recipient and destination must be given. Whether a
 * destination, an invoice recipient, a Delivery offer or a Payment method is usable is the owners' answer
 * (`CheckoutChoiceOwners`). A choice the owners do not confirm stays as the customer made it and is reported at its
 * field: it is never replaced by another address, offer or method, and an owner that gave no answer is `UNAVAILABLE`,
 * never a pass, a zero price or "not required".
 */
import { CartChangeRejected } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import type { CartCurrentRead } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import type {
  CheckoutChoices,
  CheckoutPayload,
  CheckoutReview,
  CheckoutTerms,
} from '@app/commerce-cart-contracts/domain/checkout';
import type { OperationalScope } from '@app/core-runtime';
import { trustedNow } from '@app/core-runtime';
import { DateTime, Effect, Match, Option, Predicate, Struct } from 'effect';
import { checkoutChoiceOwnersFromEvidence } from './checkout-choices-owners.ts';
import type {
  CheckoutChoiceEvidence,
  CheckoutChoiceOwnerSet,
  CheckoutPurchaseTax,
  CheckoutChoiceRequest,
  CheckoutDeliveryDiscovery,
  CheckoutDeliveryOffer,
  CheckoutDeliverySelection,
} from './checkout-choices-owners.ts';
import type { CheckoutShippingPrice as CheckoutShipping } from './checkout-terms.ts';

type OpenCartRead = Extract<CartCurrentRead, { readonly state: 'OPEN_CART' }>;
type Problem = CheckoutReview['problems'][number];

interface CheckoutChoicesVerification {
  readonly deliveryOffers: CheckoutReview['deliveryOffers'];
  readonly evidence: readonly string[];
  readonly paymentMethods: CheckoutReview['paymentMethods'];
  readonly problems: CheckoutReview['problems'];
  readonly shipping?: CheckoutShipping;
}

const FIELD_ORDER: readonly Problem['field'][] = [
  'cart',
  'authority',
  'contact',
  'invoice',
  'destination',
  'delivery',
  'payment',
  'terms',
];

/** A purchase e-mail as a customer can correct it; whether it reaches anyone is not the Cart's to prove. */
const EMAIL = /^[^\s@]{1,64}@[^\s@.]+(?:\.[^\s@.]+)+$/u;
const PHONE = /^\+?\d(?:[\d ]{4,18}\d)$/u;

/** Exact decimal text of a whole number of hellers: the last two digits are the fraction, no arithmetic. */
const minorToMajor = (minor: number): string => {
  const digits = String(minor).padStart(3, '0');
  return `${digits.slice(0, -2)}.${digits.slice(-2)}`;
};

/** The customer display mode of a Delivery price basis, so goods and shipping are shown in one mode only (#2397). */
const modeOf = (basis: CheckoutDeliveryOffer['displayBasis']): CheckoutTerms['displayMode'] =>
  basis === 'FINAL' ? 'NO_TAX_ADDED' : basis;

const rejected = (code: CartChangeRejected['code'], reason: string) =>
  new CartChangeRejected({ code, reason, verdicts: [] });

const contactProblems = (contact: CheckoutChoices['contact'], phoneRequired: boolean): readonly Problem[] => {
  if (contact === undefined) {
    return [{ field: 'contact', reason: 'REQUIRED' }];
  }
  const email = contact.email.trim();
  if (email.length > 254 || !EMAIL.test(email)) {
    return [{ field: 'contact', reason: 'INVALID' }];
  }
  if (contact.phone !== undefined && !PHONE.test(contact.phone.trim())) {
    return [{ field: 'contact', reason: 'INVALID' }];
  }
  return phoneRequired && contact.phone === undefined ? [{ field: 'contact', reason: 'REQUIRED' }] : [];
};

interface DeliveryOutcome {
  readonly evidence: readonly string[];
  readonly offers: CheckoutReview['deliveryOffers'];
  readonly phoneRequired: boolean;
  readonly problems: readonly Problem[];
  readonly shipping: CheckoutShipping | null;
}

const noOffers = (evidence: readonly string[], problems: readonly Problem[]): DeliveryOutcome => ({
  evidence,
  offers: [],
  phoneRequired: false,
  problems,
  shipping: null,
});

const zeroShipping = (cart: OpenCartRead): CheckoutShipping | null => {
  const { amounts } = cart;
  if (amounts?.displayMode === undefined) {
    return null;
  }
  const price: CheckoutShipping = {
    amount: '0',
    amountBasis: 'NET',
    currencyCode: amounts.currencyCode,
    displayMode: amounts.displayMode,
    sourceAmount: '0',
  };
  return amounts.tax?.kind === 'TAX_AMOUNT'
    ? { ...price, purchaseTaxTotal: amounts.tax.amount, shippingTax: '0.00' }
    : price;
};

const verifiedShipping = (cart: OpenCartRead, offer: CheckoutDeliveryOffer): CheckoutShipping | null => {
  const { amounts } = cart;
  const displayMode = modeOf(offer.displayBasis);
  // A Delivery price in another mode than the goods TAX verified is not converted here (#2284, #2397).
  if (amounts?.displayMode !== displayMode || amounts.currencyCode !== offer.currencyCode) {
    return null;
  }
  return {
    amount: minorToMajor(offer.displayMinor),
    amountBasis: offer.amountBasis,
    currencyCode: offer.currencyCode,
    displayMode,
    sourceAmount: minorToMajor(offer.amountMinor),
  };
};

const notRequired = (
  discovery: Extract<CheckoutDeliveryDiscovery, { _tag: 'DELIVERY_NOT_REQUIRED' }>,
  request: CheckoutChoiceRequest,
  cart: OpenCartRead,
  now: number,
): DeliveryOutcome => {
  if (discovery.validUntil <= now) {
    return noOffers(['delivery:STALE'], [{ field: 'delivery', reason: 'UNAVAILABLE' }]);
  }
  return {
    evidence: [`delivery:NOT_REQUIRED:${discovery.evidenceRef}`],
    offers: [],
    phoneRequired: false,
    // No service to choose: a stated offer is a choice that does not exist for this purchase.
    problems: request.choices.deliveryOfferId === undefined ? [] : [{ field: 'delivery', reason: 'INVALID' }],
    shipping: zeroShipping(cart),
  };
};

const selectionOutcome = (
  selection: CheckoutDeliverySelection,
  chosen: CheckoutDeliveryOffer,
  tax: CheckoutPurchaseTax | undefined,
  base: Pick<DeliveryOutcome, 'evidence' | 'offers'>,
  cart: OpenCartRead,
  now: number,
): DeliveryOutcome => {
  const refused = (tag: string, reason: Problem['reason']): DeliveryOutcome => ({
    evidence: [...base.evidence, `delivery-selection:${tag}`],
    offers: base.offers,
    phoneRequired: false,
    problems: [{ field: 'delivery', reason }],
    shipping: null,
  });
  return Match.valueTags(selection, {
    RECONFIRM: () => refused('RECONFIRM', 'CHANGED'),
    REFUSED: () => refused('REFUSED', 'INVALID'),
    UNAVAILABLE: () => refused('UNAVAILABLE', 'UNAVAILABLE'),
    VERIFIED: ({ chargeRef, offer }): DeliveryOutcome => {
      if (
        offer.offerRef !== chosen.offerRef ||
        offer.offerRevision !== chosen.offerRevision ||
        offer.amountBasis !== chosen.amountBasis ||
        offer.amountMinor !== chosen.amountMinor ||
        offer.displayMinor !== chosen.displayMinor ||
        offer.displayBasis !== chosen.displayBasis ||
        offer.currencyCode !== chosen.currencyCode ||
        offer.label !== chosen.label ||
        offer.language !== chosen.language ||
        offer.validUntil <= now
      ) {
        return refused('STALE', 'CHANGED');
      }
      const price = verifiedShipping(cart, offer);
      const verified =
        price !== null &&
        tax !== undefined &&
        tax.chargeRef === chargeRef &&
        tax.currencyCode === price.currencyCode &&
        tax.displayMode === price.displayMode;
      const shipping = verified
        ? {
            ...price,
            ...Struct.pick(tax, ['checkoutNetTax', 'purchaseTaxTotal', 'shippingTax']),
          }
        : null;
      return {
        evidence: [
          ...base.evidence,
          `delivery-offer:${offer.offerRef}@${offer.offerRevision}`,
          `delivery-charge:${chargeRef}`,
          ...(price === null ? ['delivery-basis:MISMATCH'] : []),
          verified ? `tax:${tax.evidenceRef}` : 'tax:UNAVAILABLE',
        ],
        offers: base.offers,
        phoneRequired: offer.requiresPhone,
        problems: verified ? [] : [{ field: 'terms', reason: 'UNAVAILABLE' }],
        shipping,
      };
    },
  });
};

const judgeOffers = Effect.fn('CheckoutChoices.offers')(function* judgeOffers(
  owners: CheckoutChoiceOwnerSet,
  request: CheckoutChoiceRequest,
  cart: OpenCartRead,
  discovery: Extract<CheckoutDeliveryDiscovery, { _tag: 'OFFERS' }>,
  now: number,
) {
  const { deliveryOfferId, destination } = request.choices;
  const current = discovery.offers.filter((offer) => offer.validUntil > now);
  const complete = discovery.complete && current.length === discovery.offers.length;
  const base = {
    evidence: [complete ? 'delivery:OFFERS' : 'delivery:INCOMPLETE'],
    offers: current.map((offer) => ({
      amount: minorToMajor(offer.displayMinor),
      currencyCode: offer.currencyCode,
      id: offer.offerRef,
      label: offer.label,
    })),
  };
  if (new Set(current.map(({ offerRef }) => offerRef)).size !== current.length) {
    return noOffers(['delivery:AMBIGUOUS'], [{ field: 'delivery', reason: 'UNAVAILABLE' }]);
  }
  const chosen = current.find((offer) => offer.offerRef === deliveryOfferId);
  if (chosen === undefined) {
    let reason: Problem['reason'] = 'INVALID';
    if (deliveryOfferId === undefined) {
      reason = current.length === 0 ? 'UNAVAILABLE' : 'REQUIRED';
    }
    const destinationProblems: readonly Problem[] =
      destination === undefined ? [{ field: 'destination', reason: 'REQUIRED' }] : [];
    return {
      ...base,
      phoneRequired: false,
      problems: [...destinationProblems, { field: 'delivery', reason }],
      shipping: null,
    } satisfies DeliveryOutcome;
  }
  if (destination === undefined) {
    return {
      ...base,
      phoneRequired: false,
      problems: [{ field: 'destination', reason: 'REQUIRED' }],
      shipping: null,
    } satisfies DeliveryOutcome;
  }
  const selection = yield* owners.delivery.verify({ ...request, offer: chosen });
  const tax =
    Predicate.isTagged(selection, 'VERIFIED') && owners.tax !== undefined
      ? Option.getOrUndefined(yield* owners.tax({ ...request, selection }))
      : undefined;
  return selectionOutcome(selection, chosen, tax, base, cart, now);
});

const judgeDelivery = Effect.fn('CheckoutChoices.delivery')(function* judgeDelivery(
  owners: CheckoutChoiceOwnerSet,
  request: CheckoutChoiceRequest,
  cart: OpenCartRead,
) {
  const now = yield* trustedNow.pipe(
    Effect.mapError((cause) =>
      Object.defineProperty(
        rejected('cart_population_unavailable', 'The Checkout choices have no trusted time'),
        'cause',
        { value: cause },
      ),
    ),
    Effect.map(DateTime.toEpochMillis),
  );
  const destinationMissing = request.choices.destination === undefined;
  const discovery = yield* owners.delivery.discover(request);
  return yield* Match.valueTags(discovery, {
    DELIVERY_NOT_REQUIRED: (stated) => Effect.succeed(notRequired(stated, request, cart, now)),
    OFFERS: (stated) => judgeOffers(owners, request, cart, stated, now),
    REFUSED: ({ reason }) =>
      Effect.succeed(
        noOffers(
          [`delivery:REFUSED:${reason}`],
          [
            reason === 'DESTINATION'
              ? { field: 'destination', reason: destinationMissing ? 'REQUIRED' : 'INVALID' }
              : { field: 'cart', reason: 'INVALID' },
            { field: 'delivery', reason: 'UNAVAILABLE' },
          ],
        ),
      ),
    UNAVAILABLE: () =>
      Effect.succeed(
        noOffers(
          ['delivery:UNAVAILABLE'],
          [
            { field: 'destination', reason: destinationMissing ? 'REQUIRED' : 'UNAVAILABLE' },
            { field: 'delivery', reason: 'UNAVAILABLE' },
          ],
        ),
      ),
  });
});

interface OwnerOutcome {
  readonly evidence: readonly string[];
  readonly problems: readonly Problem[];
}

const judgeInvoice = Effect.fn('CheckoutChoices.invoice')(function* judgeInvoice(
  owners: CheckoutChoiceOwnerSet,
  request: CheckoutChoiceRequest,
) {
  if (request.choices.invoice === undefined) {
    return {
      evidence: ['invoice:MISSING'],
      problems: [{ field: 'invoice', reason: 'REQUIRED' }],
    } satisfies OwnerOutcome;
  }
  const answer = yield* owners.invoice.resolve(request);
  return Match.valueTags(answer, {
    REFUSED: ({ reason }): OwnerOutcome => ({
      evidence: [`invoice:${reason}`],
      problems: [{ field: 'invoice', reason }],
    }),
    RESOLVED: ({ evidenceRef }): OwnerOutcome => ({ evidence: [`invoice:RESOLVED:${evidenceRef}`], problems: [] }),
    UNAVAILABLE: (): OwnerOutcome => ({
      evidence: ['invoice:UNAVAILABLE'],
      problems: [{ field: 'invoice', reason: 'UNAVAILABLE' }],
    }),
  });
});

interface PaymentMethodAnswer {
  readonly id: string;
  readonly label: string;
  readonly outcome: 'AVAILABLE' | 'NOT_APPLICABLE' | 'UNVERIFIABLE';
}

const methodProblem = (
  chosenId: string | undefined,
  methods: readonly PaymentMethodAnswer[],
): Problem['reason'] | undefined => {
  if (chosenId === undefined) {
    return methods.some((method) => method.outcome === 'AVAILABLE') ? 'REQUIRED' : 'UNAVAILABLE';
  }
  const chosen = methods.find((method) => method.id === chosenId);
  if (chosen === undefined || chosen.outcome === 'NOT_APPLICABLE') {
    return 'INVALID';
  }
  return chosen.outcome === 'UNVERIFIABLE' ? 'UNAVAILABLE' : undefined;
};

interface PaymentOutcome extends OwnerOutcome {
  readonly methods: CheckoutReview['paymentMethods'];
}

const judgePayment = Effect.fn('CheckoutChoices.payment')(function* judgePayment(
  owners: CheckoutChoiceOwnerSet,
  request: CheckoutChoiceRequest,
  cart: OpenCartRead,
) {
  const { paymentMethodId, paymentTermId } = request.choices;
  // The Payment Term is the one the Cart holds, which Customer Context resolves; Checkout never chooses another.
  const termProblems: readonly Problem[] =
    paymentTermId !== undefined && paymentTermId !== cart.choices?.paymentTerm?.resourceId
      ? [{ field: 'payment', reason: 'INVALID' }]
      : [];
  const answer = yield* owners.payment.applicability(request);
  return Match.valueTags(answer, {
    ANSWERED: ({ methods }): PaymentOutcome => {
      const reason = methodProblem(paymentMethodId, methods);
      return {
        evidence: ['payment:ANSWERED', ...methods.map((method) => `payment-method:${method.id}:${method.outcome}`)],
        methods: methods.flatMap(({ id, label, outcome }) => (outcome === 'AVAILABLE' ? [{ id, label }] : [])),
        problems: reason === undefined ? termProblems : [...termProblems, { field: 'payment', reason }],
      };
    },
    UNAVAILABLE: (): PaymentOutcome => ({
      evidence: ['payment:UNAVAILABLE'],
      methods: [],
      problems: [...termProblems, { field: 'payment', reason: 'UNAVAILABLE' }],
    }),
  });
});

const ordered = (problems: readonly Problem[]): readonly Problem[] => {
  const seen = new Set<string>();
  return problems
    .filter((problem) => {
      const key = `${problem.field}:${problem.reason}`;
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    })
    .toSorted((left, right) => FIELD_ORDER.indexOf(left.field) - FIELD_ORDER.indexOf(right.field));
};

/**
 * Judges the complete choices of one review against the exact open Cart revision the parent verified. It fails only
 * when the call itself is inconsistent (another Cart, revision, Tenant or company); every customer-correctable
 * condition is a problem at its field.
 */
export const verifyCheckoutChoices = Effect.fn('CheckoutChoices.verify')(function* verifyCheckoutChoices(input: {
  readonly cart: OpenCartRead;
  readonly choices: CheckoutChoices;
  readonly compositionRevision: string;
  readonly evidence?: CheckoutChoiceEvidence | undefined;
  readonly payload: CheckoutPayload;
  readonly scope: Pick<OperationalScope, 'legalEntityId' | 'tenantId'>;
}) {
  const { cart, choices, compositionRevision, payload, scope } = input;
  if (
    payload.scope.tenantId !== scope.tenantId ||
    payload.scope.sellingLegalEntityId !== scope.legalEntityId ||
    cart.cartRef.tenantId !== scope.tenantId
  ) {
    return yield* rejected('cart_authority_denied', 'The Checkout choices belong to another Tenant or company');
  }
  if (cart.cartRef.resourceId !== payload.cartId || cart.revision !== payload.presentedRevision) {
    return yield* rejected('cart_input_invalid', 'The Checkout choices are judged only on the presented Cart revision');
  }
  const owners = checkoutChoiceOwnersFromEvidence(input.evidence);
  const request: CheckoutChoiceRequest = { cartId: cart.cartRef.resourceId, choices, revision: cart.revision };
  // Each owner answers on its own; one outage never hides another owner's answer.
  const { delivery, invoice, payment } = yield* Effect.all(
    {
      delivery: judgeDelivery(owners, request, cart),
      invoice: judgeInvoice(owners, request),
      payment: judgePayment(owners, request, cart),
    },
    { concurrency: 3 },
  );
  const verification: CheckoutChoicesVerification = {
    deliveryOffers: delivery.offers,
    evidence: [
      'checkout-choices.v1',
      `composition:${compositionRevision}`,
      `cart:${cart.cartRef.resourceId}@${cart.revision}`,
      ...delivery.evidence,
      ...invoice.evidence,
      ...payment.evidence,
    ],
    paymentMethods: payment.methods,
    problems: ordered([
      ...contactProblems(choices.contact, delivery.phoneRequired),
      ...invoice.problems,
      ...delivery.problems,
      ...payment.problems,
    ]),
  };
  return delivery.shipping === null ? verification : { ...verification, shipping: delivery.shipping };
});
