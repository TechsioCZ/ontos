import { randomUUID } from 'node:crypto';

import { CatalogSelectionSchema, ProductUnitRefSchema } from '@app/catalog-selection-contracts';
import type { CatalogSelection } from '@app/catalog-selection-contracts/catalog-selection';
import { candidateDigestOf, newOccurrenceIdsOf } from '@app/commerce-cart-contracts/domain/cart-candidate-verification';
import type {
  CartChangeCandidateMaterial,
  CartOwnerVerdict,
} from '@app/commerce-cart-contracts/domain/cart-evaluation';
import { CartAdditionSchema, CartScopeSchema } from '@app/commerce-cart-contracts/domain/cart-scope';
import type { CartHolder, CartPreWriteBase, CartScope } from '@app/commerce-cart-contracts/domain/cart-scope';
import type { CheckoutChoices, CheckoutIntent, CheckoutPayload } from '@app/commerce-cart-contracts/domain/checkout';
import type { CartRef } from '@app/commerce-cart-contracts/resources/cart';
import { defineDatabaseIdentityEnrollment, loadDatabaseConnectionPair } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { NodeCrypto } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { PricingMaterialChangeClassificationSchema } from '@app/pricing-contracts/domain/material-change';
import { PricingProposedTermsSnapshotSchema } from '@app/pricing-contracts/domain/price-reconfirmation';
import { TaxableSupplyUnitIdSchema } from '@app/tax-contracts/domain/tax-kernel/taxable-supply-unit';
import { defineRelations } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { ConfigProvider, Context, Effect, Layer, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { cartHandoffReadService } from '../../src/api/cart-handoff-read-support.ts';
import { cartRevisions, carts, populationCartHeads } from '../../src/database/schema.ts';
import type { CartChange } from '../../src/services/cart-candidate.ts';
import { catalogEntryKey, sealCartCandidateReceipt } from '../../src/services/cart-candidate-receipt.ts';
import type { CartCandidateAnswers } from '../../src/services/cart-candidate-receipt.ts';
import { cartCustomerChangeService } from '../../src/services/cart-customer-change.service.ts';
import { cartPopulationService } from '../../src/services/cart-population.service.ts';
import { checkoutChoicesDigest } from '../../src/services/checkout-choices-owners.ts';
import type {
  CheckoutChoiceEvidence,
  CheckoutDeliveryOffer,
  CheckoutPurchaseTax,
} from '../../src/services/checkout-choices-owners.ts';
import { checkoutService } from '../../src/services/checkout.service.ts';

/*
 * The local owner-acceptance world of E33 Checkout (#2173–#2176, evidence for #2177).
 *
 * What is real: PostgreSQL with the Cart owner schema, its RLS and the runtime role; the Action's Cart customer-change
 * service (`cartCustomerChangeService`), whose own owner ports are all unavailable, so it writes only on a sealed
 * candidate receipt; the receipt itself (sealed with a deployment key and opened by the Cart, XChaCha20-Poly1305); and
 * `checkoutService(transaction, scope).execute`, which authorizes every call from such a receipt, keeps the one current
 * review, records price consent and freezes exactly one submission while closing the Cart once.
 *
 * What is substituted, and only here, because its owner has not released the operation the Cart would call (#2177 F4):
 * - The owner answers a Storefront edge Read would gather and the Cart would seal (Assortment, Availability, Catalog,
 *   Pricing with TAX's merchandise statement, Quantity Resolution, the purchase-purpose context with its Checkout
 *   authority) are scripted, then sealed with the real receipt code under a test key. Nothing calls Customer Context,
 *   Pricing, TAX or Availability; the receipt says what they would have said.
 * - The answers of the Checkout choice owners (Delivery #1988–#1990/#343, Invoice Recipient #342, Payment
 *   applicability #1147/#2128) and TAX's whole-purchase statement with the chosen delivery (#2132/#2133) are scripted
 *   `CheckoutChoiceEvidence`, bound to the exact Cart, revision and choices and sealed in the same receipt as
 *   `answers.checkoutChoices`, exactly where a Cart Read would seal what it gathered. The Checkout Action is given
 *   nothing else. A receipt without `checkoutChoices` is what production issues today, since no owner releases these
 *   answers yet, and every one of them is UNAVAILABLE then.
 * - Availability's checkout-submission assessment is the sealed `checkoutSubmission: true` flag of the receipt.
 * - A Guest runs under a plain session scope with no redeemed gateway workload; the real Storefront edge identity of a
 *   Guest (#1974/#2171) is not part of this world.
 *
 * Not covered here at all: the Core Action lifecycle (idempotency key hash, saved reply and its replay policy), the D24
 * edge, D25 UI/BFF, Order (#2081), and E34 acceptance, reservation and payment (#2202/#2210). This is no E2E proof.
 */

export class CheckoutAdminSql extends Context.Service<CheckoutAdminSql, PgClient.PgClient>()(
  'CheckoutAcceptance/AdminSql',
) {}

const envPath = new URL('../../../../.env', import.meta.url).pathname;
const runtimeClientLive = Layer.unwrap(
  loadDatabaseConnectionPair({ envPath }).pipe(
    Effect.map((pair) => PgClient.layer({ maxConnections: 8, url: Redacted.make(pair.runtime.connectionString) })),
  ),
);
const adminClientLive = Layer.effect(
  CheckoutAdminSql,
  loadDatabaseConnectionPair({ envPath }).pipe(
    Effect.flatMap((pair) => PgClient.makeClient({ url: Redacted.make(pair.admin.connectionString) })),
  ),
);
export const checkoutAcceptanceLive = Layer.mergeAll(runtimeClientLive, adminClientLive, NodeCrypto.layer).pipe(
  Layer.provide(Reactivity.layer),
);

const keyBytes = new Uint8Array(32).fill(7);
const receiptKey = Redacted.make(keyBytes);
const withKey = ConfigProvider.fromUnknown({
  ONTOS_CART_CANDIDATE_RECEIPT_KEY: Buffer.from(keyBytes).toString('base64'),
});
/** Another deployment's key: a receipt it seals never opens in this Cart. */
const foreignKey = Redacted.make(new Uint8Array(32).fill(9));

export const legalEntityId = '30000000-0000-4000-8000-000000000001';
export const marketId = '60000000-0000-4000-8000-000000000001';
export const storefrontId = '70000000-0000-4000-8000-000000000001';
/** The acting session of a Guest's Storefront request; a Guest has no Principal of their own. */
export const guestActor = '20000000-0000-4000-8000-0000000000c3';
export const contextRef = 'ccc:purchase:checkout-acceptance-context';
const productId = '55555555-5555-4555-8555-555555555555';
const unitId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const COMPOSITION = 'rev-1';
/** Owner statements in these fixtures stay valid for the whole run: 2100-01-01T00:00:00Z. */
const VALID_UNTIL = 4_102_444_800_000;
const relations = defineRelations({ cartRevisions, carts, populationCartHeads });
const decodeSelection = Schema.decodeUnknownSync(CatalogSelectionSchema);
const decodeUnit = Schema.decodeUnknownSync(ProductUnitRefSchema);
const decodeAddition = Schema.decodeUnknownSync(CartAdditionSchema);
const decodeScope = Schema.decodeUnknownSync(CartScopeSchema);
const decodeTerms = Schema.decodeUnknownSync(PricingProposedTermsSnapshotSchema);
const decodeChange = Schema.decodeUnknownSync(PricingMaterialChangeClassificationSchema);

/**
 * Exact CZK amounts are written in minor units here, so no test computes a decimal with floating point. The text is the
 * canonical decimal Pricing requires: no trailing fractional zero.
 */
export const czk = (minor: number) => {
  const whole = Math.trunc(minor / 100);
  const cents = minor % 100;
  if (cents === 0) {
    return String(whole);
  }
  return cents % 10 === 0 ? `${whole}.${cents / 10}` : `${whole}.${String(cents).padStart(2, '0')}`;
};

/** What TAX stated about the merchandise Tax of the priced terms, as the Cart keeps it with them. */
export type MerchandiseTax =
  | { readonly displayMode: 'GROSS' | 'NET'; readonly taxMinor: number }
  | { readonly displayMode: 'NO_TAX_ADDED' };

/**
 * One Pricing proposal for the whole candidate: the pre-tax value of each line, TAX's statement about it, and its
 * identity. `changedFrom` names the proposal the customer accepted before, which Pricing classifies as a material change.
 */
export interface PricePlan {
  readonly changedFrom?: string;
  readonly id: string;
  readonly lineNetMinor: number;
  readonly tax: MerchandiseTax;
}

/** One occurrence the Cart holds: its identity, the exact Catalog selection and the requested amount. */
export interface HeldLine {
  readonly amount: string;
  readonly occurrenceId: string;
  readonly variant: number;
}

/** A Cart as these tests hold it: its identity, the revision shown, and the lines of that revision. */
export interface HeldCart {
  readonly cartId: string;
  readonly lines: readonly HeldLine[];
  readonly revision: number;
}

export interface AuthorityPlan {
  /** The Checkout authority the purchase-purpose context proved (#2113/#2114); `NONE`: the context proved none. */
  readonly checkoutAuthority?: 'NONE' | 'PREPARE' | 'READ' | 'SUBMIT';
  /** Availability's assessment for an actual checkout submission (#2148); absent, it is only a preparation answer. */
  readonly checkoutSubmission?: boolean;
  readonly disclosure?: 'ACKNOWLEDGEMENT_ONLY' | 'CONTENT';
  readonly pricing?: 'UNAVAILABLE';
}

/**
 * How the receipt the edge presents was obtained: a Read of exactly this OPEN Cart revision (`EXACT`), the scope-only
 * Read after closure that recovery uses (`NO_OPEN_CART`, #2170), none at all (`NONE`), or the same answers sealed under
 * another deployment's key (`FOREIGN_KEY`).
 */
export const ProofKindSchema = Schema.Literals(['EXACT', 'NO_OPEN_CART', 'NONE', 'FOREIGN_KEY']);
export type ProofKind = typeof ProofKindSchema.Type;

const verdictsFor = (owner: CartOwnerVerdict['owner'], ids: readonly string[]) => ({
  status: 'ANSWERED' as const,
  verdicts: ids.map((occurrenceId): CartOwnerVerdict => ({ occurrenceId, outcome: 'CURRENT', owner })),
});

const taxStatementOf = (tax: MerchandiseTax) =>
  tax.displayMode === 'NO_TAX_ADDED'
    ? ({ displayMode: 'NO_TAX_ADDED', tax: { kind: 'SELLER_NOT_VAT_PAYER' } } as const)
    : ({
        displayMode: tax.displayMode,
        tax: { amount: czk(tax.taxMinor), currencyCode: 'CZK', kind: 'TAX_AMOUNT' },
      } as const);

/** The Pricing snapshot of one plan for these occurrences, as Pricing would issue it, with TAX's statement. */
const pricedAnswer = (plan: PricePlan, ids: readonly string[]) => {
  const terms = decodeTerms({
    authority: { kind: 'ORDINARY_CURRENT' },
    materialSnapshotId: `snapshot:${plan.id}`,
    result: {
      candidateRef: 'candidate',
      currencyCode: 'CZK',
      lines: ids.map((occurrenceId) => ({
        occurrenceId,
        publishedLineValue: { amount: czk(plan.lineNetMinor), currencyCode: 'CZK' },
      })),
      monetaryBoundary: 'PRE_TAX',
      pricingNetCommercialTotal: { amount: czk(plan.lineNetMinor * ids.length), currencyCode: 'CZK' },
    },
    termsRef: `terms:${plan.id}`,
  });
  const priced = {
    coveredOccurrenceIds: ids,
    currencyCode: 'CZK',
    merchandiseTax: 'VERIFIED',
    status: 'PRICED',
    taxStatement: taxStatementOf(plan.tax),
    terms,
  } as const;
  if (plan.changedFrom === undefined) {
    return priced;
  }
  return {
    ...priced,
    materialChange: decodeChange({
      _tag: 'MATERIAL_CHANGED',
      currentSnapshotId: `snapshot:${plan.id}`,
      previousSnapshotId: `snapshot:${plan.changedFrom}`,
      reasons: ['PRICE_SCHEDULE_BOUNDARY_CROSSED'],
    }),
  };
};

/**
 * TAX's statement about the whole purchase including this Delivery charge (#2132/#2133, ADR-0029).
 * Scripted here; no TAX evaluation runs.
 */
export type PurchaseTaxPlan = Omit<CheckoutPurchaseTax, 'chargeRef' | 'currencyCode'>;

/** TAX states the exact VAT on the single NET merchandise line and the sum with separately rounded delivery VAT. */
export const grossPurchaseTax = (
  evidenceRef: string,
  exactAmount: string,
  purchaseTaxTotal: string,
  shippingTax: string,
): PurchaseTaxPlan => ({
  checkoutNetTax: [{ exactAmount, taxableSupplyUnitId: TaxableSupplyUnitIdSchema.make('tax-unit:1') }],
  displayMode: 'GROSS',
  evidenceRef,
  purchaseTaxTotal,
  shippingTax,
});

export interface DeliveryPlan {
  readonly basis?: CheckoutDeliveryOffer['displayBasis'];
  readonly minor: number;
  /** Sealed only with a VERIFIED selection of the home delivery; absent, TAX stated nothing for the whole purchase. */
  readonly purchaseTax?: PurchaseTaxPlan;
  readonly requiresPhone?: boolean;
  readonly revision?: string;
}

/** The answers of the Checkout choice owners for one choice set; absent fields are owners that stated nothing. */
export interface ChoiceOwnersPlan {
  readonly delivery?: DeliveryPlan | 'UNAVAILABLE' | 'NOT_REQUIRED';
  readonly invoice?: 'RESOLVED' | 'UNAVAILABLE' | 'DENIED';
  readonly payment?: 'ANSWERED' | 'UNAVAILABLE';
  readonly selection?: 'VERIFIED' | 'RECONFIRM' | 'REFUSED' | 'UNAVAILABLE';
}

export const HOME_DELIVERY = 'delivery-offer:home-fixed';
export const CARD = 'payment-method:online-gateway';
export const CASH_ON_DELIVERY = 'payment-method:cash-on-delivery';
const CHARGE_REF = 'delivery-charge:1';

const offerOf = (plan: DeliveryPlan): CheckoutDeliveryOffer => ({
  amountBasis: plan.basis === 'NET' ? 'NET' : 'GROSS',
  amountMinor: plan.minor,
  currencyCode: 'CZK',
  displayBasis: plan.basis ?? 'GROSS',
  displayMinor: plan.minor,
  label: 'Home delivery',
  language: 'cs',
  offerRef: HOME_DELIVERY,
  offerRevision: plan.revision ?? 'offer-revision-1',
  requiresPhone: plan.requiresPhone ?? false,
  validUntil: VALID_UNTIL,
});

const invoiceAnswers = {
  DENIED: { _tag: 'REFUSED', reason: 'DENIED' },
  RESOLVED: { _tag: 'RESOLVED', evidenceRef: 'invoice-recipient:1' },
  UNAVAILABLE: { _tag: 'UNAVAILABLE' },
} as const satisfies Record<NonNullable<ChoiceOwnersPlan['invoice']>, CheckoutChoiceEvidence['invoice']>;

const paymentAnswers = {
  ANSWERED: {
    _tag: 'ANSWERED',
    methods: [
      { id: CARD, label: 'Card', outcome: 'AVAILABLE' },
      { id: CASH_ON_DELIVERY, label: 'Cash on delivery', outcome: 'NOT_APPLICABLE' },
    ],
  },
  UNAVAILABLE: { _tag: 'UNAVAILABLE' },
} as const satisfies Record<NonNullable<ChoiceOwnersPlan['payment']>, CheckoutChoiceEvidence['payment']>;

const discoveryOf = (delivery: NonNullable<ChoiceOwnersPlan['delivery']>): CheckoutChoiceEvidence['delivery'] => {
  if (delivery === 'UNAVAILABLE') {
    return { _tag: 'UNAVAILABLE' };
  }
  if (delivery === 'NOT_REQUIRED') {
    return { _tag: 'DELIVERY_NOT_REQUIRED', evidenceRef: 'delivery:none', validUntil: VALID_UNTIL };
  }
  return { _tag: 'OFFERS', complete: true, offers: [offerOf(delivery)] };
};

const purchaseTaxOf = (plan: PurchaseTaxPlan): CheckoutPurchaseTax => ({
  ...plan,
  chargeRef: CHARGE_REF,
  currencyCode: 'CZK',
});

/** Scripted owner evidence bound to exactly this Cart revision and choice set, as a Read would gather and seal it. */
export const choiceEvidence = (
  target: Pick<HeldCart, 'cartId' | 'revision'>,
  choices: CheckoutChoices,
  plan: ChoiceOwnersPlan,
): CheckoutChoiceEvidence => {
  const { delivery = 'UNAVAILABLE', invoice = 'UNAVAILABLE', payment = 'UNAVAILABLE', selection = 'VERIFIED' } = plan;
  const evidence = {
    binding: { cartId: target.cartId, choicesDigest: checkoutChoicesDigest(choices), revision: target.revision },
    delivery: discoveryOf(delivery),
    invoice: invoiceAnswers[invoice],
    payment: paymentAnswers[payment],
  };
  // Delivery verifies a selection only of an offer it stated and the customer chose.
  if (delivery === 'UNAVAILABLE' || delivery === 'NOT_REQUIRED' || choices.deliveryOfferId !== HOME_DELIVERY) {
    return evidence;
  }
  if (selection !== 'VERIFIED') {
    return { ...evidence, selection: { _tag: selection } };
  }
  const verified = {
    ...evidence,
    selection: { _tag: 'VERIFIED', chargeRef: CHARGE_REF, offer: offerOf(delivery) },
  } as const;
  // TAX states the whole purchase only for a verified Delivery charge, and only when the fixture scripts it.
  return delivery.purchaseTax === undefined
    ? verified
    : { ...verified, purchaseTax: purchaseTaxOf(delivery.purchaseTax) };
};

/**
 * The shared example's fixed home delivery (#2007): 99 CZK GROSS, and TAX's whole-purchase total for 1 210 + 99 GROSS:
 * 210.00 VAT of the goods and 17.18 VAT inside the delivery, adding up to 227.18 CZK.
 */
export const homeDelivery: DeliveryPlan = {
  minor: 9900,
  purchaseTax: grossPurchaseTax('tax:fixture:total', '210', '227.18', '17.18'),
};

/** Every owner of the choices answered and the customer chose the fixed home delivery and the card (#2173). */
export const everyOwnerAnswers = (delivery: DeliveryPlan = homeDelivery): ChoiceOwnersPlan => ({
  delivery,
  invoice: 'RESOLVED',
  payment: 'ANSWERED',
  selection: 'VERIFIED',
});

const address = {
  addressLine1: 'Na Příkopě 1',
  city: 'Praha',
  countryCode: 'CZ',
  postalCode: '11000',
  recipientName: 'Jana Nováková',
};

/** The complete choices of the shared example: contact, invoice recipient, destination, delivery and card. */
export const completeChoices: CheckoutChoices = {
  contact: { email: 'jana@example.test', name: 'Jana Nováková' },
  deliveryOfferId: HOME_DELIVERY,
  destination: address,
  invoice: address,
  paymentMethodId: CARD,
};

/** The shared example's goods (#2173): 1 000.00 CZK pre-tax with 210.00 CZK VAT, shown GROSS as 1 210 CZK. */
export const guestPrice: PricePlan = {
  id: 'gross-1210',
  lineNetMinor: 100_000,
  tax: { displayMode: 'GROSS', taxMinor: 21_000 },
};

const makeDatabase = () => makeWithDefaults({ relations });

/** One isolated Tenant of the acceptance world: its own Cart population, Carts and submissions. */
interface World {
  readonly admin: PgClient.PgClient;
  readonly database: Effect.Success<ReturnType<typeof makeDatabase>>;
  readonly tenantId: string;
}

const operationalOf = (world: World, principalId: string): OperationalScope => ({
  authContextRef: 'checkout-acceptance',
  authMethod: 'session',
  correlationId: 'checkout-acceptance',
  legalEntityId,
  principalId,
  tenantId: world.tenantId,
  trustedStorefrontId: storefrontId,
});

type ScopedExecutor = Parameters<typeof cartPopulationService>[0];

const inTransaction = <Value, Failure, Requirements>(
  world: World,
  actor: string,
  run: (executor: ScopedExecutor, scope: OperationalScope) => Effect.Effect<Value, Failure, Requirements>,
) => {
  const scope = operationalOf(world, actor);
  return world.database.transaction((transaction) =>
    installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([])).pipe(
      Effect.flatMap((executor) => run(executor, scope)),
    ),
  );
};

const initialize = (world: World) => {
  const { legalEntityId: _company, ...withoutCompany } = operationalOf(world, guestActor);
  return world.database.transaction((transaction) =>
    installOperationalScope(transaction, withoutCompany, defineDatabaseIdentityEnrollment([])).pipe(
      Effect.flatMap((executor) => cartPopulationService(executor, withoutCompany)),
      Effect.flatMap((service) => service.initialize(randomUUID())),
    ),
  );
};

const catalogRef = (world: World, resourceType: string, resourceId: string) =>
  ({ moduleId: 'commerce.catalog', resourceId, resourceType, tenantId: world.tenantId }) as const;

const selectionOf = (world: World, variant: number): CatalogSelection =>
  decodeSelection({
    productRef: catalogRef(world, 'commerce.catalog.product', productId),
    variantRef: catalogRef(
      world,
      'commerce.catalog.variant',
      `66666666-6666-4666-8666-${variant.toString().padStart(12, '0')}`,
    ),
  });

const unitOf = (world: World) => decodeUnit(catalogRef(world, 'commerce.catalog.product-unit', unitId));

/** Catalog's READY preparation of one requested amount of one exact selection, in whole pieces. */
const preparationOf = (world: World, selection: CatalogSelection, amount: string) =>
  ({
    equivalentSelectionKey: `eq:${selection.variantRef.resourceId}`,
    ownerRevision: 'owner-rev-1',
    quantity: {
      changed: false,
      notice: null,
      requested: amount,
      resulting: amount,
      rounding: 'UP',
      step: '1',
      tenantId: world.tenantId,
      unitRuleRevision: 1,
    },
    selection,
    status: 'READY',
    unitRef: unitOf(world),
  }) as const;

const cartRefOf = (world: World, cartId: string): CartRef => ({
  moduleId: 'commerce.cart',
  resourceId: cartId,
  resourceType: 'commerce.cart.cart',
  tenantId: world.tenantId,
});

/** The answers the Cart seals for these held lines: every owner current, priced by the plan. */
const answersFor = Effect.fn('checkoutAcceptance.answers')(function* answersFor(
  world: World,
  lines: readonly HeldLine[],
  price: PricePlan,
  authority: AuthorityPlan,
) {
  const ids = lines.map(({ occurrenceId }) => occurrenceId);
  const catalog = yield* Effect.all(
    lines.map((line) =>
      catalogEntryKey(line.amount, selectionOf(world, line.variant)).pipe(
        Effect.map((key) => ({ answer: preparationOf(world, selectionOf(world, line.variant), line.amount), key })),
      ),
    ),
  );
  const availability = verdictsFor('AVAILABILITY', ids);
  const answers: CartCandidateAnswers = {
    assortment: verdictsFor('ASSORTMENT', ids),
    availability: authority.checkoutSubmission === true ? { ...availability, checkoutSubmission: true } : availability,
    catalog,
    disclosure: authority.disclosure ?? 'CONTENT',
    pricing: authority.pricing === 'UNAVAILABLE' ? { status: 'UNAVAILABLE' } : pricedAnswer(price, ids),
    quantityResolution: verdictsFor('QUANTITY_RESOLUTION', ids),
  };
  const checkoutAuthority = authority.checkoutAuthority ?? 'NONE';
  return checkoutAuthority === 'NONE' ? answers : { ...answers, checkoutAuthority };
});

const seal = (world: World, answers: CartCandidateAnswers, material: CartChangeCandidateMaterial, key = receiptKey) =>
  candidateDigestOf(material).pipe(
    Effect.flatMap((digest) =>
      sealCartCandidateReceipt(
        key,
        { sellingLegalEntityId: legalEntityId, storefrontId, tenantId: world.tenantId },
        { answers, contextRef, digest, operation: material.operation },
      ),
    ),
    Effect.map(({ candidateReceipt }) => candidateReceipt),
  );

const newOccurrenceCount = (change: CartChange) => {
  if (change.kind === 'ADD') {
    return change.additions.length;
  }
  return change.kind === 'CHANGE' ? 1 : 0;
};

/**
 * One customer write of the Cart through the Action's customer-change service: its own owner ports are all unavailable,
 * so it writes only because the sealed receipt states what the owners verified for this candidate.
 */
const write = Effect.fn('checkoutAcceptance.write')(function* write(
  world: World,
  input: {
    readonly actor: string;
    readonly base: CartPreWriteBase;
    readonly change: CartChange;
    readonly price: PricePlan;
    readonly resulting: (newIds: readonly string[]) => readonly HeldLine[];
    readonly scope: CartScope;
  },
) {
  const { actor, base, change, scope } = input;
  const material = {
    base,
    change,
    operation: 'PREPARE',
    scope,
    version: 'cart-change-candidate.v1',
  } as const satisfies CartChangeCandidateMaterial;
  const digest = yield* candidateDigestOf(material);
  const lines = input.resulting(yield* newOccurrenceIdsOf(digest, newOccurrenceCount(change)));
  const receipt = yield* seal(world, yield* answersFor(world, lines, input.price, {}), material);
  const authority = { base, candidateReceipt: receipt, contextRef, scope };
  const acknowledged = yield* inTransaction(world, actor, (executor, operational) =>
    cartCustomerChangeService(executor, operational).pipe(
      Effect.flatMap((service) => service.submit(authority, change, randomUUID(), COMPOSITION)),
    ),
  ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, withKey));
  return { cartId: acknowledged.cartRef.resourceId, lines, revision: acknowledged.revision } satisfies HeldCart;
});

/** The material of the Read the edge makes before each Checkout step, built here independently of the Cart. */
const readMaterial = (
  world: World,
  scope: CartScope,
  cart: HeldCart,
  proof: ProofKind,
): CartChangeCandidateMaterial => ({
  base:
    proof === 'NO_OPEN_CART'
      ? { kind: 'NO_OPEN_CART' }
      : { cartRef: cartRefOf(world, cart.cartId), kind: 'OPEN_CART', revision: cart.revision },
  change: { kind: 'READ' },
  operation: 'READ',
  scope,
  version: 'cart-change-candidate.v1',
});

export interface CheckoutCall {
  readonly actor: string;
  readonly authority?: AuthorityPlan;
  readonly cart: HeldCart;
  readonly intent: CheckoutIntent;
  readonly invocation?: string;
  /**
   * The choices the scripted owner evidence was gathered for: a review's own choices by default, else the complete
   * choices of the shared example. Evidence of other choices than the Cart judges is no answer for them.
   */
  readonly judged?: CheckoutChoices;
  /** What the Checkout choice owners answered, sealed as `checkoutChoices`; absent, none, as in production today. */
  readonly owners?: ChoiceOwnersPlan;
  readonly price?: PricePlan;
  readonly proof?: ProofKind;
  readonly scope: CartScope;
}

/** The receipt of the Read before this step, sealed by the Cart; `NONE` presents none. */
const presented = Effect.fn('checkoutAcceptance.receipt')(function* presented(
  world: World,
  call: CheckoutCall,
  proof: Exclude<ProofKind, 'NONE'>,
) {
  const authority: AuthorityPlan = { checkoutAuthority: 'SUBMIT', ...call.authority };
  const owned = yield* answersFor(world, call.cart.lines, call.price ?? guestPrice, authority);
  const judged = call.judged ?? (call.intent.kind === 'REVIEW' ? call.intent.choices : completeChoices);
  const answers: CartCandidateAnswers =
    call.owners === undefined ? owned : { ...owned, checkoutChoices: choiceEvidence(call.cart, judged, call.owners) };
  return yield* seal(
    world,
    answers,
    readMaterial(world, call.scope, call.cart, proof),
    proof === 'FOREIGN_KEY' ? foreignKey : receiptKey,
  );
});

/** One Checkout step: a fresh receipt for exactly this step, then the actual Checkout service in one transaction. */
const checkout = Effect.fn('checkoutAcceptance.checkout')(function* runCheckout(world: World, call: CheckoutCall) {
  const proof = call.proof ?? 'EXACT';
  const bare = {
    cartId: call.cart.cartId,
    contextRef,
    intent: call.intent,
    presentedRevision: call.cart.revision,
    scope: call.scope,
  };
  const payload: CheckoutPayload =
    proof === 'NONE' ? bare : { ...bare, candidateReceipt: yield* presented(world, call, proof) };
  const invocation = call.invocation ?? randomUUID();
  return yield* inTransaction(world, call.actor, (executor, scope) =>
    checkoutService(executor, scope).pipe(
      Effect.flatMap((service) => service.execute(payload, invocation, COMPOSITION)),
    ),
  ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, withKey));
});

interface RecoveryCall {
  readonly actor: string;
  readonly authority?: AuthorityPlan;
  readonly cart: HeldCart;
  readonly proof?: 'NONE' | 'NO_OPEN_CART';
  readonly revision: number;
  readonly scope: CartScope;
  readonly submissionRef: string;
}

const recoverSubmission = Effect.fn('checkoutAcceptance.recoverSubmission')(function* recoverSubmission(
  world: World,
  call: RecoveryCall,
) {
  const candidateReceipt =
    call.proof === 'NONE'
      ? undefined
      : yield* seal(
          world,
          yield* answersFor(world, call.cart.lines, guestPrice, { checkoutAuthority: 'SUBMIT', ...call.authority }),
          readMaterial(world, call.scope, call.cart, 'NO_OPEN_CART'),
        );
  const target = {
    cartRef: cartRefOf(world, call.cart.cartId),
    revision: call.revision,
    submissionRef: call.submissionRef,
  };
  return yield* inTransaction(world, call.actor, (executor, scope) =>
    cartHandoffReadService(executor, scope, COMPOSITION).pipe(
      Effect.flatMap((services) =>
        services.handoff.recoverSubmission(
          services.requestOf({ candidateReceipt, contextRef, scope: call.scope }),
          target,
        ),
      ),
    ),
  ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, withKey));
});

/** What the Cart owner schema holds for one Cart, read as the table owner. */
const stored = (world: World, cartId: string) =>
  Effect.all({
    cart: world.admin<{ readonly revision: number; readonly status: string }>`
      select c.status, r.revision_number::int as revision
      from commerce_cart.carts c
      join commerce_cart.cart_revisions r
        on r.tenant_id = c.tenant_id and r.cart_id = c.cart_id and r.revision_id = c.current_revision_id
      where c.tenant_id = ${world.tenantId} and c.cart_id = ${cartId}`,
    reviews: world.admin<{ readonly review_id: string }>`
      select review_id::text from commerce_cart.cart_checkout_reviews
      where tenant_id = ${world.tenantId} and cart_id = ${cartId}`,
    submissions: world.admin<{
      readonly action_invocation_id: string;
      readonly closing_revision: number;
      readonly closing_revision_id: string;
      readonly holder_guest_session_ref: string | null;
      readonly holder_principal_id: string | null;
      readonly order_commitment_time: Date;
      readonly payable: string | null;
      readonly review_id: string;
      readonly source_revision: number;
      readonly source_revision_id: string;
      readonly submission_id: string;
    }>`
      select s.submission_id::text, s.action_invocation_id::text, s.review_id::text, s.order_commitment_time,
        s.holder_guest_session_ref, s.holder_principal_id::text, s.review #>> '{terms,payable}' as payable,
        source.revision_id::text as source_revision_id, closing.revision_id::text as closing_revision_id,
        source.revision_number::int as source_revision, closing.revision_number::int as closing_revision
      from commerce_cart.cart_checkout_submissions s
      join commerce_cart.cart_revisions source
        on source.tenant_id = s.tenant_id and source.cart_id = s.cart_id and source.revision_id = s.source_revision_id
      join commerce_cart.cart_revisions closing
        on closing.tenant_id = s.tenant_id and closing.cart_id = s.cart_id and closing.revision_id = s.closing_revision_id
      where s.tenant_id = ${world.tenantId} and s.cart_id = ${cartId}`,
  });

const scopeOf = (world: World, channelId: 'B2B' | 'B2C', holder: CartHolder): CartScope =>
  decodeScope({
    channelId,
    holder,
    marketId,
    sellingLegalEntityId: legalEntityId,
    storefrontId,
    tenantId: world.tenantId,
  });

/** The customer's first real addition opens their own Cart (#1931/#1997/#2112): one piece of one stock product. */
const openCart = (world: World, actor: string, scope: CartScope, price: PricePlan, amount: string) =>
  write(world, {
    actor,
    base: { kind: 'NO_OPEN_CART' },
    change: {
      additions: [decodeAddition({ quantity: { amount, unitRef: unitOf(world) }, selection: selectionOf(world, 1) })],
      kind: 'ADD',
    },
    price,
    resulting: (ids) => ids.map((occurrenceId) => ({ amount, occurrenceId, variant: 1 })),
    scope,
  });

/** A quantity edit of the Cart's one line, as another tab makes it; the line gets a new identity. */
export interface QuantityEdit {
  readonly actor: string;
  readonly amount: string;
  readonly cart: HeldCart;
  readonly price: PricePlan;
  readonly scope: CartScope;
}

const changeQuantity = (world: World, edit: QuantityEdit) => {
  const [line] = edit.cart.lines;
  if (line === undefined) {
    return Effect.die('the Cart holds no line');
  }
  return write(world, {
    actor: edit.actor,
    base: { cartRef: cartRefOf(world, edit.cart.cartId), kind: 'OPEN_CART', revision: edit.cart.revision },
    change: {
      kind: 'CHANGE',
      occurrenceId: line.occurrenceId,
      quantity: { amount: edit.amount, unitRef: unitOf(world) },
    },
    price: edit.price,
    resulting: (ids) => ids.map((occurrenceId) => ({ amount: edit.amount, occurrenceId, variant: line.variant })),
    scope: edit.scope,
  });
};

export const checkoutWorld = () =>
  Effect.gen(function* makeCheckoutWorld() {
    const world: World = { admin: yield* CheckoutAdminSql, database: yield* makeDatabase(), tenantId: randomUUID() };
    yield* initialize(world);
    return {
      changeQuantity: (edit: QuantityEdit) => changeQuantity(world, edit),
      checkout: (call: CheckoutCall) => checkout(world, call),
      /** A Counterparty Buyer acting for one company. */
      firmScope: (principalId: string, counterpartyResourceId: string) =>
        scopeOf(world, 'B2B', {
          kind: 'PRINCIPAL',
          principalId,
          purchasingSubject: { counterpartyResourceId, kind: 'COUNTERPARTY' },
        }),
      /** A new Guest: a fresh continuity, no account, no profile, no Principal. */
      guestScope: (session: string = randomUUID()) =>
        scopeOf(world, 'B2C', {
          continuity: {
            guestEvidenceRef: `ccc:guest-evidence:${session}`,
            guestSessionRef: `ccc:guest-session:${session}`,
          },
          kind: 'GUEST',
        }),
      openCart: (actor: string, scope: CartScope, price: PricePlan = guestPrice, amount = '1') =>
        openCart(world, actor, scope, price, amount),
      recoverSubmission: (call: RecoveryCall) => recoverSubmission(world, call),
      /** A signed-in Retail Portal Principal acting for one of their Commerce Retail Customer Profiles. */
      retailScope: (principalId: string, profileResourceId: string) =>
        scopeOf(world, 'B2C', {
          kind: 'PRINCIPAL',
          principalId,
          purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId },
        }),
      stored: (cartId: string) => stored(world, cartId),
      tenantId: world.tenantId,
    };
  });

export type CheckoutWorld = Effect.Success<ReturnType<typeof checkoutWorld>>;

type CheckoutOutcome = Effect.Success<ReturnType<CheckoutWorld['checkout']>>;

/** The review a step answered; any other answer is a failed expectation of the test, not a result to go on with. */
export const reviewOf = (result: CheckoutOutcome) =>
  result.kind === 'REVIEW'
    ? Effect.succeed(result)
    : Effect.die(new Error(`expected a Checkout review, got ${JSON.stringify(result)}`));
