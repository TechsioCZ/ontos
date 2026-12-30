import { Effect, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { makeCommerceStorefrontApiApiRuntime } from '../../api/index.ts';
import { client, decodeJson, json, makeWire } from './storefront-wire-edge.ts';
import type { OwnerRequest, Owners } from './storefront-wire-edge.ts';
import { GROSS_BASIS_EVIDENCE_REF, RECEIPT, TAX_EVIDENCE_REF, evidenceAnswer } from './cart-owner-script.ts';
import type { EvidenceScript } from './cart-owner-script.ts';

/*
 * The edge half of the Cart routes (#1974): the owners answer as scripted, so these tests prove what the edge composes
 * in one request: the holder (a Guest's continuity issued inside the first add, or the customer's own subject), the
 * purchase-purpose context bound to the candidate, the Cart's current revision and the Cart Action itself. What an owner
 * decides is that owner's own proof.
 */

const { tenantId } = client;
const marketId = '10000000-0000-4000-8000-000000000001';
const productId = '11000000-0000-4000-8000-000000000001';
const variantId = '12000000-0000-4000-8000-000000000001';
const unitId = '13000000-0000-4000-8000-000000000001';
const lineId = '14000000-0000-4000-8000-000000000001';
const cartId = '15000000-0000-4000-8000-000000000001';
const profileId = '16000000-0000-4000-8000-000000000001';
const principalId = '17000000-0000-4000-8000-000000000001';
const guestSessionRef = 'ccc:guest-session:18000000-0000-4000-8000-000000000001';
const guestEvidenceRef = 'ccc:guest-evidence:18000000-0000-4000-8000-000000000001';
const instant = '2026-12-21T08:00:00.000Z';
const validUntil = '2026-12-21T08:15:00.000Z';

const ref = (moduleId: string, resourceType: string, resourceId: string) => ({
  moduleId,
  resourceId,
  resourceType,
  tenantId,
});
const cartRef = ref('commerce.cart', 'commerce.cart.cart', cartId);
const productRef = ref('commerce.catalog', 'commerce.catalog.product', productId);
const variantRef = ref('commerce.catalog', 'commerce.catalog.variant', variantId);
const unitRef = ref('commerce.catalog', 'commerce.catalog.product-unit', unitId);

const ownerBase = {
  cart: '/commerce-cart-api',
  customerContext: '/commerce-customer-context-api',
  promotion: '/promotion-api',
};
const path = {
  addCartItem: `${ownerBase.cart}/commerce-cart/actions/add-cart-item`,
  cartChangeCommit: `${ownerBase.cart}/reads/cart-change-commit`,
  changeCartItem: `${ownerBase.cart}/commerce-cart/actions/change-cart-item`,
  confirm: `${ownerBase.cart}/commerce-cart/actions/confirm-cart-price-terms`,
  counterpartySubjects: `${ownerBase.customerContext}/reads/portal-counterparty-subjects`,
  currentCart: `${ownerBase.cart}/reads/current-cart`,
  customerContext: `${ownerBase.customerContext}/reads/customer-purchasing-context`,
  issueContext: `${ownerBase.customerContext}/reads/issue-purchase-purpose-context`,
  issueGuest: `${ownerBase.customerContext}/commerce-customer-context/actions/issue-guest-session`,
  marketContext: `${ownerBase.customerContext}/reads/storefront-purchasing-context`,
  removeCartItem: `${ownerBase.cart}/commerce-cart/actions/remove-cart-item`,
  resolveVoucherCode: `${ownerBase.promotion}/reads/resolve-voucher-code`,
  subjects: `${ownerBase.customerContext}/reads/portal-access-subjects`,
  transferGuestCart: `${ownerBase.cart}/commerce-cart/actions/transfer-guest-cart`,
};

const problem = (tag: string, status: number, extra: Record<string, Schema.Json> = {}) =>
  Response.json(
    { _tag: tag, detail: tag, status, title: tag, type: 'https://ontos.dev/problems/owner', ...extra },
    { headers: { 'content-type': 'application/problem+json' }, status },
  );

const PrincipalIdSchema = Schema.String.pipe(Schema.brand('PrincipalId'));
const ScopeClaimSchema = Schema.Struct({
  holder: Schema.Struct({ kind: Schema.String, principalId: Schema.optionalKey(PrincipalIdSchema) }),
});
/** The body of the Cart verification the edge sent last: the candidate the Cart judged. */
const verifiedWith = (calls: readonly OwnerRequest[]) =>
  calls.findLast(({ pathname }) => pathname.endsWith('/reads/verify-purchase-candidate'))?.body;
const AskedTaxFactsSchema = Schema.Struct({ tax: Schema.Record(Schema.String, Schema.Json) });
const decodeBody = Schema.decodeUnknownSync(
  Schema.Struct({
    candidateDigest: Schema.optionalKey(Schema.String),
    marketContextRef: Schema.optionalKey(Schema.String),
    operation: Schema.optionalKey(Schema.String),
    pricing: Schema.optionalKey(Schema.String),
    scope: Schema.optionalKey(Schema.Json),
  }),
);
const decodeScope = Schema.decodeUnknownSync(ScopeClaimSchema);

interface Script {
  readonly cart?: Schema.Json;
  readonly cartAction?: (request: OwnerRequest) => Response;
  /** What the Cart's own checkout-entry Read answers, whatever readiness the read states; absent: it follows readiness. */
  readonly checkoutEntry?: Schema.Json;
  readonly context?: 'UNAVAILABLE' | 'ISSUED';
  /** The Counterparties the signed-in person may use in the B2B channel. */
  readonly counterparties?: readonly string[];
  /** Pricing's supported currencies: when `UNAVAILABLE`, Customer Context issues no market context and says why. */
  readonly currencySupport?: 'UNAVAILABLE';
  /** What the owners of the candidate answer on their first hop, and what the Cart's verification answers. */
  readonly evidence?: EvidenceScript;
  /** The Guest Cart the Cart reads for a Guest scope; the signed-in customer's is `cart`. */
  readonly guestCart?: Schema.Json;
  /** Answers the context of a Guest session that is no longer Current, from the call on that is counted from 1. */
  readonly guestLostFrom?: number;
  /** The Principal Customer Context states for the signed-in person. */
  readonly principal?: string;
  /** The active Retail profiles of the signed-in person. */
  readonly profiles?: readonly string[];
  /** What Promotion answers a typed Voucher Code with; absent: the Voucher of the code is identified for the target. */
  readonly promotion?: Record<string, Schema.Json>;
  /** What the Cart's own `cart-change-commit` Read answers for the key; absent: nothing is recorded under it. */
  readonly record?: 'COMMITTED' | 'OPEN' | 'OTHER_INTENT' | 'REJECTED' | 'UNAVAILABLE';
}

const openCart = (revision: number) => ({
  cartRef,
  occurrences: [{ occurrenceId: lineId, requested: { amount: '2', unitRef }, selection: { productRef, variantRef } }],
  readiness: { blockers: [], revision, state: 'READY' },
  revision,
  state: 'OPEN_CART',
});

const acknowledged = (outcome: string, revision: number) => json(200, { cartRef, outcome, revision });

const counterpartyRef = (resourceId: string) => ref('party.registry', 'party.registry.counterparty', resourceId);
const profileRef = (resourceId: string) =>
  ref('commerce.customer-context', 'commerce.customer-context.retail-customer-profile', resourceId);

const subjectAuthority = (scope: typeof ScopeClaimSchema.Type) =>
  scope.holder.kind === 'GUEST'
    ? { guestSessionRef, kind: 'GUEST', revision: 1 }
    : {
        kind: 'PROFILE',
        permission: 'retail.cart.manage',
        principalId: scope.holder.principalId ?? principalId,
        subjectResourceId: profileId,
      };

const guestEvidenceOf = (sessionRef: string) => `ccc:guest-evidence:${sessionRef.slice('ccc:guest-session:'.length)}`;

const retailSubjectsAnswer = (script: Script) =>
  json(200, {
    _tag: 'SUBJECTS_AVAILABLE',
    retailProfiles: (script.profiles ?? [profileId]).map((resourceId) => ({
      profileRef: profileRef(resourceId),
      state: 'ACTIVE',
    })),
  });

const counterpartySubjectsAnswer = (script: Script) =>
  json(200, {
    _tag: 'COUNTERPARTY_SUBJECTS_AVAILABLE',
    counterparties: (script.counterparties ?? []).map((resourceId) => ({
      counterpartyRef: counterpartyRef(resourceId),
      permissions: [],
      profileRef: ref(
        'commerce.customer-context',
        'commerce.customer-context.counterparty-purchasing-profile',
        resourceId,
      ),
      state: 'ACTIVE',
    })),
  });

const PresentedSchema = Schema.Struct({
  guestSessionRef: Schema.optionalKey(Schema.String),
  presentedGuestSessionRef: Schema.optionalKey(Schema.String),
});
const decodePresented = Schema.decodeUnknownSync(PresentedSchema);

/** The market context of the storefront, with the Guest's display context when a Guest session is presented. */
const marketContextAnswer = (presented: string | undefined) => {
  const issued = {
    channelId: 'B2C',
    currencyCode: 'CZK',
    marketContextRef: 'sealed-market-context',
    marketId,
    operationTime: instant,
    outcome: 'ISSUED',
    sellingLegalEntityId: client.sellingLegalEntityId,
    validUntil,
  };
  if (presented === undefined) {
    return json(200, issued);
  }
  const guest = { guestEvidenceRef: guestEvidenceOf(presented), guestSessionRef: presented, kind: 'GUEST' };
  return json(200, {
    ...issued,
    purchasingContext: {
      accessDecision: { decisionRef: 'access', decisionRevision: '1' },
      actor: guest,
      commercialSettingsDecision: { decisionRef: 'settings', decisionRevision: '1' },
      contextRef: 'guest-context',
      contextRevision: '1',
      currencyResolution: { currencyCode: 'CZK', resolutionRef: 'currency', resolutionRevision: '1' },
      subject: guest,
    },
  });
};

/** The signed-in customer's own display context, as Customer Context issues it. */
const customerContextAnswer = (script: Script) =>
  json(200, {
    channelId: 'B2C',
    currencyCode: 'CZK',
    marketId,
    operationTime: instant,
    outcome: 'ISSUED',
    purchasingContext: {
      accessDecision: { decisionRef: 'access', decisionRevision: '1' },
      actor: { kind: 'PRINCIPAL', principalId: script.principal ?? principalId },
      commercialSettingsDecision: { decisionRef: 'settings', decisionRevision: '1' },
      contextRef: 'context',
      contextRevision: '1',
      currencyResolution: { currencyCode: 'CZK', resolutionRef: 'currency', resolutionRevision: '1' },
      subject: {
        authorizationSubject: { kind: 'RETAIL' },
        kind: 'PROFILE',
        profileRef: ref('commerce.customer-context', 'commerce.customer-context.retail-customer-profile', profileId),
      },
    },
    sellingLegalEntityId: client.sellingLegalEntityId,
    validUntil,
  });

const issueGuestAnswer = (presented: string | undefined) =>
  json(200, {
    continuity: 'ISSUED',
    expiresAt: validUntil,
    guestSessionRef: presented ?? guestSessionRef,
    issuedAt: instant,
    revision: 1,
  });

/** The Cart a read answers: the Guest's for a Guest scope, the signed-in customer's for any other. */
const currentCartAnswer = (script: Script, asked: typeof ScopeClaimSchema.Type) => {
  const held = asked.holder.kind === 'GUEST' ? (script.guestCart ?? script.cart) : script.cart;
  return json(200, held ?? { state: 'NO_OPEN_CART' });
};

const HeldReadinessSchema = Schema.Struct({
  readiness: Schema.Struct({
    blockers: Schema.Array(Schema.Json),
    state: Schema.Literals(['NOT_READY', 'READY', 'UNVERIFIABLE']),
  }),
  revision: Schema.Number,
});

/** The Cart's own checkout-entry Read: it decides on the readiness it holds for the revision the edge presents. */
const checkoutEntryAnswer = (script: Script) => {
  if (script.checkoutEntry !== undefined) {
    return json(200, script.checkoutEntry);
  }
  const held = Option.getOrUndefined(Schema.decodeUnknownOption(HeldReadinessSchema)(script.cart));
  if (held === undefined) {
    return json(200, { decision: { kind: 'REFUSED', reason: 'NO_OPEN_CART' } });
  }
  const { blockers, state } = held.readiness;
  return json(
    200,
    state === 'READY'
      ? { decision: { kind: 'ENTER', stays: 'OPEN' } }
      : { decision: { blockers, kind: state === 'NOT_READY' ? 'BLOCKED' : 'UNVERIFIABLE' } },
  );
};

const OccurrenceIdSchema = Schema.String.pipe(Schema.brand('OccurrenceId'));
const AskedVoucherCodeSchema = Schema.Struct({
  claim: Schema.Struct({ candidateDigest: Schema.String }),
  target: Schema.Struct({
    kind: Schema.String,
    occurrence: Schema.optionalKey(Schema.Struct({ occurrenceId: OccurrenceIdSchema })),
  }),
});
const decodeAskedVoucherCode = Schema.decodeUnknownSync(AskedVoucherCodeSchema);
const scriptedVoucherId = '44444444-4444-4444-8444-444444444444';

/** Promotion's first hop for a typed code: the Voucher identity for the asked target, or the scripted answer. */
const voucherCodeAnswer = ({ body }: OwnerRequest, script: Script) => {
  const asked = decodeAskedVoucherCode(body);
  const answered = { candidateDigest: asked.claim.candidateDigest, ...script.promotion };
  if (script.promotion !== undefined) {
    return json(200, answered);
  }
  return json(200, {
    ...answered,
    resolvedAt: instant,
    status: 'RESOLVED',
    target:
      asked.target.occurrence === undefined
        ? { kind: asked.target.kind }
        : { kind: 'PRODUCT', occurrenceId: asked.target.occurrence.occurrenceId },
    voucherRef: ref('commerce.promotion', 'commerce.promotion.voucher', scriptedVoucherId),
  });
};

/** The Cart's own record of a change under its Idempotency-Key: nothing is recorded unless the script says so. */
const cartChangeCommitAnswer = ({ pathname }: OwnerRequest, script: Script) => {
  if (!pathname.endsWith(path.cartChangeCommit)) {
    return null;
  }
  if (script.record === 'UNAVAILABLE') {
    return problem('CartChangeCommitUnavailableProblem', 503, { retryable: true });
  }
  return script.record === undefined
    ? problem('CartChangeCommitNotFoundProblem', 404)
    : json(200, { state: script.record });
};

/** The market context, or the reason Customer Context gives when Pricing cannot state its supported currencies. */
const scriptedMarketContextAnswer = ({ currencySupport }: Script, body: OwnerRequest['body']) =>
  currencySupport === 'UNAVAILABLE'
    ? json(200, { outcome: 'PRICING_CURRENCY_SUPPORT_UNAVAILABLE' })
    : marketContextAnswer(decodePresented(body ?? {}).guestSessionRef);

/** Every owner one Cart request may ask, answered as a healthy deployment would. */
const owners = (script: Script = {}): Owners => {
  let contextCalls = 0;
  const answerCart: Owners = (request) => {
    const { body, pathname } = request;
    if (pathname.endsWith(path.marketContext)) {
      return scriptedMarketContextAnswer(script, body);
    }
    if (pathname.endsWith(path.subjects)) {
      return retailSubjectsAnswer(script);
    }
    if (pathname.endsWith(path.counterpartySubjects)) {
      return counterpartySubjectsAnswer(script);
    }
    if (pathname.endsWith(path.customerContext)) {
      return customerContextAnswer(script);
    }
    if (pathname.endsWith(path.issueGuest)) {
      return issueGuestAnswer(decodePresented(body ?? {}).presentedGuestSessionRef);
    }
    if (pathname.endsWith(path.issueContext)) {
      contextCalls += 1;
      if (script.guestLostFrom !== undefined && contextCalls >= script.guestLostFrom) {
        return json(200, { _tag: 'PURCHASE_CONTEXT_NOT_AUTHORIZED', reason: 'GUEST_CONTINUITY_NOT_CURRENT' });
      }
      if (script.context === 'UNAVAILABLE') {
        return json(200, { _tag: 'PURCHASE_CONTEXT_UNAVAILABLE', reason: 'MARKET_UNVERIFIABLE', retryable: true });
      }
      const claim = decodeBody(body);
      const operation = claim.operation ?? 'PREPARE';
      const contextRef = `ccc:purchase:${operation}-0123456789abcdef`;
      return json(200, {
        _tag: 'PURCHASE_CONTEXT_ISSUED',
        contextRef,
        evidence: {
          candidateDigest: claim.candidateDigest ?? '',
          contextRef,
          contextRevision: 'purchase-purpose.v1',
          currentness: { evaluatedAt: instant, validFrom: instant, validTo: validUntil },
          operation,
          purpose: 'PURCHASE',
          scope: claim.scope ?? null,
          subjectAuthority: subjectAuthority(decodeScope(claim.scope)),
        },
      });
    }
    if (pathname.endsWith('/reads/checkout-entry')) {
      return checkoutEntryAnswer(script);
    }
    if (pathname.endsWith(path.currentCart)) {
      return currentCartAnswer(script, decodeScope(decodeBody(body).scope));
    }
    if (script.cartAction !== undefined && pathname.startsWith(`${ownerBase.cart}/commerce-cart/actions/`)) {
      return script.cartAction(request);
    }
    return pathname.endsWith(path.addCartItem) ? acknowledged('CREATED', 1) : acknowledged('UPDATED', 4);
  };
  return (request) =>
    evidenceAnswer(request, script.evidence ?? {}, { tenantId }) ??
    cartChangeCommitAnswer(request, script) ??
    (request.pathname.endsWith(path.resolveVoucherCode) ? voucherCodeAnswer(request, script) : answerCart(request));
};

/** The storefront application the token names is the Cart's Storefront: a UUID, as the Registry states it. */
const cartClient = { ...client, storefrontAppId: '19000000-0000-4000-8000-000000000001' };
const cartWire = (script: Owners) => makeWire(makeCommerceStorefrontApiApiRuntime, script, { holder: cartClient });

const guestHeaders = { 'ontos-customer-session': null } as const;
const add = {
  additions: [{ productId, quantity: { amount: '2', unitId }, variantId }],
};
const queryOf = `marketId=${marketId}`;

const order = (calls: readonly OwnerRequest[]) => calls.map(({ pathname }) => pathname.replace(/^\/[a-z-]+-api/u, ''));

describe('GET /storefront/v1/carts/current', () => {
  it.live('answers no Cart to a visitor with no Guest session, asking no owner and creating nothing', () =>
    Effect.gen(function* readsNothing() {
      const wire = yield* cartWire(owners());
      const answer = yield* wire.send({
        channel: 'B2C',
        headers: guestHeaders,
        method: 'GET',
        path: `/carts/current?${queryOf}`,
      });
      expect(answer.status, answer.text).toBe(200);
      expect(JSON.parse(answer.text)).toStrictEqual({ state: 'NO_OPEN_CART' });
      expect(wire.calls).toStrictEqual([]);
    }).pipe(Effect.scoped),
  );

  it.live(
    'reads a signed-in customer’s Cart with the revision as ETag, under a context issued inside the request',
    () =>
      Effect.gen(function* readsCart() {
        const wire = yield* cartWire(owners({ cart: openCart(3) }));
        const answer = yield* wire.send({ channel: 'B2C', method: 'GET', path: `/carts/current?${queryOf}` });
        expect(answer.status, answer.text).toBe(200);
        expect(answer.etag).toBe('"3"');
        expect(JSON.parse(answer.text)).toMatchObject({
          cartId,
          lines: [{ lineId, productId, quantity: { amount: '2', unitId }, variantId }],
          revision: 3,
          state: 'OPEN_CART',
        });
        expect(order(wire.calls)).toStrictEqual([
          '/reads/storefront-purchasing-context',
          '/reads/portal-access-subjects',
          '/reads/customer-purchasing-context',
          '/reads/issue-purchase-purpose-context',
          '/reads/verify-purchase-candidate',
          '/reads/current-cart',
          // The held candidate: its own READ context, every owner's first hop, the Cart's verification, then the read again.
          '/reads/issue-purchase-purpose-context',
          '/reads/admit-purchase-candidate',
          '/reads/admit-purchase-candidate',
          '/reads/admit-purchase-candidate',
          '/reads/admit-purchase-candidate',
          '/reads/quantity-preparation',
          '/reads/commerce-quantity-resolution',
          '/reads/issue-purchase-eligibility',
          '/reads/current-availability',
          '/reads/purchase-purpose-pricing',
          '/reads/purchase-purpose-tax',
          '/reads/verify-purchase-candidate',
          '/reads/current-cart',
        ]);
        // The first read is opened by the receipt of its READ context alone and states no revision; the verified read
        // states the held one, which the Cart checks against its own state.
        const [first, verified] = wire.calls.filter(({ pathname }) => pathname.endsWith(path.currentCart));
        expect(first?.body).toMatchObject({ candidateReceipt: RECEIPT });
        expect(first?.body).not.toHaveProperty('base');
        expect(verified?.body).toMatchObject({ base: { kind: 'OPEN_CART', revision: 3 }, candidateReceipt: RECEIPT });
        const [discovery, candidate] = wire.calls.filter(({ pathname }) =>
          pathname.endsWith('/reads/verify-purchase-candidate'),
        );
        expect(discovery?.body).toMatchObject({
          base: { kind: 'NO_OPEN_CART' },
          change: { kind: 'READ' },
          ownerEvidence: {},
        });
        expect(candidate?.body).toMatchObject({ base: { kind: 'OPEN_CART', revision: 3 }, change: { kind: 'READ' } });
        // Every READ context of a signed-in holder is issued on the sealed Market of this request.
        expect(
          wire.calls
            .filter(({ pathname }) => pathname.endsWith(path.issueContext))
            .map(({ body }) => decodeBody(body).marketContextRef),
        ).toStrictEqual(['sealed-market-context', 'sealed-market-context']);
      }).pipe(Effect.scoped),
  );

  it.live('refuses the Cart of a Guest session that is no longer Current as no Cart, never as an error', () =>
    Effect.gen(function* lostSession() {
      const wire = yield* cartWire((request) =>
        request.pathname.endsWith(path.issueContext)
          ? json(200, { _tag: 'PURCHASE_CONTEXT_NOT_AUTHORIZED', reason: 'GUEST_CONTINUITY_NOT_CURRENT' })
          : undefined,
      );
      const answer = yield* wire.send({
        channel: 'B2C',
        headers: { ...guestHeaders, 'ontos-guest-session': guestSessionRef },
        method: 'GET',
        path: `/carts/current?${queryOf}`,
      });
      expect(answer.status, answer.text).toBe(200);
      expect(JSON.parse(answer.text)).toStrictEqual({ state: 'NO_OPEN_CART' });
      expect(order(wire.calls)).toStrictEqual(['/reads/issue-purchase-purpose-context']);
    }).pipe(Effect.scoped),
  );

  for (const owner of ['customerContext', 'cart'] as const) {
    it.live(`refuses a held Guest Cart when ${owner} cannot verify the read, never claiming it is empty`, () =>
      Effect.gen(function* unavailable() {
        const healthy = owners({ cart: openCart(3) });
        const wire = yield* cartWire((request) =>
          request.pathname.startsWith(`${ownerBase[owner]}/`) ? new Response(null, { status: 503 }) : healthy(request),
        );
        const answer = yield* wire.send({
          channel: 'B2C',
          headers: { ...guestHeaders, 'ontos-guest-session': guestSessionRef },
          method: 'GET',
          path: `/carts/current?${queryOf}`,
        });
        expect(answer.status, answer.text).toBe(503);
        expect(decodeJson(answer.text)).toMatchObject({ code: 'CUSTOMER_DATA_UNAVAILABLE' });
        expect(order(wire.calls)).toStrictEqual(
          owner === 'customerContext'
            ? ['/reads/issue-purchase-purpose-context']
            : ['/reads/issue-purchase-purpose-context', '/reads/verify-purchase-candidate'],
        );
      }).pipe(Effect.scoped),
    );
  }

  it.live('states the Tax, the display mode and the held choices the Cart holds, and nothing it does not state', () =>
    Effect.gen(function* projected() {
      const termsRef = `pricing:terms:${'b'.repeat(64)}`;
      const voucherId = '44444444-4444-4444-8444-444444444444';
      const wire = yield* cartWire(
        owners({
          cart: {
            ...openCart(3),
            amounts: {
              currencyCode: 'CZK',
              displayMode: 'GROSS',
              lines: [{ amount: '100', occurrenceId: lineId }],
              tax: { amount: '21', currencyCode: 'CZK', kind: 'TAX_AMOUNT' },
              termsRef,
              total: '100',
            },
            choices: {
              paymentTerm: ref('payment.term-catalog', 'payment.term-catalog.payment-term', voucherId),
              vouchers: { cartVoucherId: voucherId, product: [{ occurrenceId: lineId, voucherId }] },
            },
          },
        }),
      );
      const answer = yield* wire.send({ channel: 'B2C', method: 'GET', path: `/carts/current?${queryOf}` });
      expect(answer.status, answer.text).toBe(200);
      const body = JSON.parse(answer.text);
      expect(body.amounts).toStrictEqual({
        currencyCode: 'CZK',
        displayMode: 'GROSS',
        lines: [{ amount: '100', lineId }],
        tax: { amount: '21', currencyCode: 'CZK', kind: 'TAX_AMOUNT' },
        termsRef,
        total: '100',
      });
      expect(body.choices).toStrictEqual({
        paymentTermId: voucherId,
        vouchers: { cartVoucherId: voucherId, product: [{ lineId, voucherId }] },
      });
    }).pipe(Effect.scoped),
  );

  for (const voucher of [
    { discount: { amount: '12.1', amountBasis: 'GROSS', currencyCode: 'CZK' }, kind: 'APPLIED' },
    { kind: 'NOT_APPLIED' },
  ] as const) {
    it.live(`projects the Guest's ${voucher.kind} Cart Voucher only from the verified read, without repricing it`, () =>
      Effect.gen(function* verifiedVoucher() {
        const cartVoucherId = '44444444-4444-4444-8444-444444444444';
        const held = { ...openCart(3), choices: { vouchers: { cartVoucherId, product: [] } } };
        const total = voucher.kind === 'APPLIED' ? '90' : '100';
        const amounts = {
          currencyCode: 'CZK',
          displayMode: 'GROSS',
          lines: [{ amount: total, occurrenceId: lineId }],
          tax: { amount: voucher.kind === 'APPLIED' ? '18.9' : '21', currencyCode: 'CZK', kind: 'TAX_AMOUNT' },
          termsRef: `pricing:terms:${'b'.repeat(64)}`,
          total,
          voucher,
        };
        const discover = owners({ cart: held });
        const wire = yield* cartWire((request) =>
          request.pathname.endsWith(path.currentCart) && Schema.is(Schema.Struct({ base: Schema.Json }))(request.body)
            ? json(200, { ...held, amounts })
            : discover(request),
        );
        const answer = yield* wire.send({
          channel: 'B2C',
          headers: { ...guestHeaders, 'ontos-guest-session': guestSessionRef },
          method: 'GET',
          path: `/carts/current?${queryOf}`,
        });
        expect(answer.status, answer.text).toBe(200);
        expect(answer.etag).toBe('"3"');
        expect(JSON.parse(answer.text).amounts).toStrictEqual({ ...amounts, lines: [{ amount: total, lineId }] });
        expect(order(wire.calls).filter((entry) => entry === '/reads/purchase-purpose-gross-basis')).toHaveLength(1);
        expect(wire.calls.some(({ pathname }) => pathname === path.resolveVoucherCode)).toBe(false);
      }).pipe(Effect.scoped),
    );
  }

  it.live('states no Tax, display mode or choices the Cart does not hold', () =>
    Effect.gen(function* absent() {
      const wire = yield* cartWire(owners({ cart: openCart(3) }));
      const answer = yield* wire.send({ channel: 'B2C', method: 'GET', path: `/carts/current?${queryOf}` });
      const body = JSON.parse(answer.text);
      expect(body).not.toHaveProperty('choices');
      expect(body).not.toHaveProperty('amounts');
    }).pipe(Effect.scoped),
  );

  it.live('is a refusal, not an empty Cart, when Customer Context cannot answer', () =>
    Effect.gen(function* contextDown() {
      const wire = yield* cartWire(owners({ context: 'UNAVAILABLE' }));
      const answer = yield* wire.send({ channel: 'B2C', method: 'GET', path: `/carts/current?${queryOf}` });
      expect(answer.status, answer.text).toBe(503);
      expect(answer.text).toContain('CUSTOMER_DATA_UNAVAILABLE');
      expect(order(wire.calls).includes('/reads/current-cart')).toBe(false);
    }).pipe(Effect.scoped),
  );
});

const audiencesOf = (delegations: readonly Schema.Json[]) =>
  delegations.map((asked) => {
    const entry = Schema.decodeUnknownSync(
      Schema.Struct({
        audience: Schema.String,
        authenticationNamespaceId: Schema.optionalKey(Schema.String.pipe(Schema.brand('AuthenticationNamespaceId'))),
        subject: Schema.optionalKey(Schema.Json),
      }),
    )(asked);
    return `${entry.audience}:${entry.authenticationNamespaceId === undefined ? 'workload' : 'customer'}`;
  });

/** The four owners that admit a signed-in customer's candidate with the customer's own first hop (E29 Q2). */
const ADMITTING_OWNERS = ['assortment', 'availability', 'pricing', 'tax'];
const admissionAudiences = ADMITTING_OWNERS.map((owner) => `${owner}:customer`);
/** The credentials of a signed-in request without the four admissions, which the edge asks together in no fixed order. */
const withoutAdmissions = (audiences: readonly string[]) =>
  audiences.filter((entry) => !admissionAudiences.includes(entry));
const admissionsOf = (audiences: readonly string[]) =>
  audiences.filter((entry) => admissionAudiences.includes(entry)).toSorted((left, right) => left.localeCompare(right));

/** Besides the four admissions, the customer's credential belongs to Customer Context and the Cart only (D2, E29 Q2). */
const customerCredentialOwners = (audiences: readonly string[], withAdmissions = false) =>
  [
    ...new Set(
      (withAdmissions ? audiences : withoutAdmissions(audiences))
        .filter((entry) => entry.endsWith(':customer'))
        .map((entry) => entry.split(':')[0] ?? ''),
    ),
  ].toSorted((left, right) => left.localeCompare(right));

/** How an owner Action can leave its own commit unknown: no typed answer, no answer at all, or its own word for it. */
const unsettled = (action: 'AddCartItemAction' | 'IssueGuestSessionAction') => [
  { answer: () => new Response(null, { status: 503 }), name: 'an untyped 503', retryable: true },
  {
    answer: (): Response => {
      throw new TypeError('fetch failed');
    },
    name: 'a lost connection',
    retryable: true,
  },
  {
    answer: () =>
      problem(`${action}CommitIndeterminateProblem`, 503, {
        invocationId: 'invocation-1',
        resolution: 'RESOLVE_COMMIT',
        retryCommand: false,
      }),
    name: 'its own unknown commit',
    retryable: false,
  },
];
const guestSessionOutages = [
  ...unsettled('IssueGuestSessionAction'),
  {
    answer: () => problem('IssueGuestSessionActionInternalProblem', 500, {}),
    name: 'a declared internal failure',
    retryable: false,
  },
  {
    answer: () =>
      problem('IssueGuestSessionActionAlreadyCommittedProblem', 409, {
        code: 'action_already_committed',
        invocationId: 'invocation-1',
        resolution: 'REFRESH_GOVERNED_READS',
        retryCommand: false,
      }),
    name: 'an already committed session without continuity',
    retryable: false,
  },
  {
    answer: () =>
      problem('IssueGuestSessionActionUnavailableProblem', 503, {
        code: 'GUEST_SESSION_UNAVAILABLE',
        retryable: true,
      }),
    name: 'its typed outage',
    retryable: true,
  },
  {
    answer: () =>
      json(202, {
        _tag: 'ActionProposalAccepted',
        expiresAt: validUntil,
        proposalId: '20000000-0000-4000-8000-000000000001',
      }),
    name: 'a parked proposal',
    retryable: false,
  },
];

describe('POST /storefront/v1/carts/current/lines', () => {
  it.live('issues the Guest continuity inside the first add: one request, no preparatory call', () =>
    Effect.gen(function* firstAdd() {
      const wire = yield* cartWire(owners());
      const answer = yield* wire.send({
        body: add,
        channel: 'B2C',
        headers: { ...guestHeaders, 'idempotency-key': 'first-add-1' },
        method: 'POST',
        path: `/carts/current/lines?${queryOf}`,
      });
      expect(answer.status, answer.text).toBe(200);
      expect(JSON.parse(answer.text)).toMatchObject({
        cartId,
        guest: { continuity: 'ISSUED', guestSessionRef },
        outcome: 'CREATED',
        revision: 1,
      });
      expect(answer.etag).toBe('"1"');
      expect(order(wire.calls)).toStrictEqual([
        '/commerce-customer-context/actions/issue-guest-session',
        '/reads/issue-purchase-purpose-context',
        '/reads/verify-purchase-candidate',
        '/reads/current-cart',
        '/reads/issue-purchase-purpose-context',
        // The holder's display context, every owner's first hop for the exact candidate, then the Cart verifies them.
        '/reads/storefront-purchasing-context',
        '/reads/quantity-preparation',
        '/reads/commerce-quantity-resolution',
        '/reads/issue-purchase-eligibility',
        '/reads/current-availability',
        '/reads/purchase-purpose-pricing',
        '/reads/purchase-purpose-tax',
        '/reads/verify-purchase-candidate',
        '/commerce-cart/actions/add-cart-item',
      ]);
      const tax = wire.calls.find(({ pathname }) => pathname.endsWith('/reads/purchase-purpose-tax'));
      expect(tax?.body).toMatchObject({
        tax: {
          purchase: {
            purchasingSubject: {
              _tag: 'GUEST',
              guestPurchaseRef: expect.stringMatching(/^tax:guest-purchase:[0-9a-f]{64}$/u),
            },
          },
        },
      });
      expect(JSON.stringify((yield* Schema.decodeUnknownEffect(AskedTaxFactsSchema)(tax?.body)).tax)).not.toContain(
        guestSessionRef,
      );
      const contexts = wire.calls.filter(({ pathname }) => pathname.endsWith(path.issueContext));
      const [read, prepare] = contexts.map(({ body }) => decodeBody(body));
      expect([read?.operation, prepare?.operation]).toStrictEqual(['READ', 'PREPARE']);
      // A Guest's context asks the Market owner itself: no sealed Market reference is carried for a visitor.
      expect(contexts.map(({ body }) => decodeBody(body).marketContextRef)).toStrictEqual([undefined, undefined]);
      expect(read?.candidateDigest).toMatch(/^[0-9a-f]{64}$/u);
      expect(prepare?.candidateDigest).toMatch(/^[0-9a-f]{64}$/u);
      // Each candidate has its own digest: the context issued for the read authorizes no change.
      expect(read?.candidateDigest).not.toBe(prepare?.candidateDigest);
      expect(prepare?.scope).toMatchObject({
        channelId: 'B2C',
        holder: { continuity: { guestEvidenceRef, guestSessionRef }, kind: 'GUEST' },
        marketId,
        tenantId,
      });
      const action = wire.calls.find(({ pathname }) => pathname.endsWith(path.addCartItem));
      expect(action?.headers?.['idempotency-key']).toBe('first-add-1');
      expect(action?.body).toMatchObject({
        additions: [{ quantity: { amount: '2', unitRef }, selection: { productRef, variantRef } }],
        base: { kind: 'NO_OPEN_CART' },
        contextRef: 'ccc:purchase:PREPARE-0123456789abcdef',
      });
      // The Guest asks as the storefront's workload; no customer credential is ever issued for it.
      const asked = wire.delegations.map((delegation) => decodeJson(JSON.stringify(delegation)));
      expect(JSON.stringify(asked)).not.toContain('portal-subject-1');
      expect(audiencesOf(wire.delegations).every((entry) => entry.endsWith(':workload'))).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.live(
    'asks as the proven customer when a session is presented, with the customer’s own subject and Principal',
    () =>
      Effect.gen(function* customerAdd() {
        const wire = yield* cartWire(owners());
        const answer = yield* wire.send({
          body: add,
          channel: 'B2C',
          headers: { 'idempotency-key': 'signed-in-1' },
          method: 'POST',
          path: `/carts/current/lines?${queryOf}`,
        });
        expect(answer.status, answer.text).toBe(200);
        expect(JSON.parse(answer.text)).not.toHaveProperty('guest');
        const action = wire.calls.find(({ pathname }) => pathname.endsWith(path.addCartItem));
        expect(action?.body).toMatchObject({
          scope: {
            holder: {
              kind: 'PRINCIPAL',
              principalId,
              purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId: profileId },
            },
          },
        });
        expect(order(wire.calls).includes('/commerce-customer-context/actions/issue-guest-session')).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.live('never serves an unusable customer session as a Guest', () =>
    Effect.gen(function* noDowngrade() {
      const wire = yield* cartWire(owners());
      const answer = yield* wire.send({
        body: add,
        channel: 'B2C',
        headers: {
          'idempotency-key': 'no-downgrade-1',
          'ontos-customer-session': 'some-other-cookie=1',
          'ontos-guest-session': guestSessionRef,
        },
        method: 'POST',
        path: `/carts/current/lines?${queryOf}`,
      });
      expect(answer.status, answer.text).toBe(401);
      expect(answer.text).toContain('CUSTOMER_SESSION_INVALID');
      expect(wire.calls).toStrictEqual([]);
    }).pipe(Effect.scoped),
  );

  it.live('needs an Idempotency-Key and refuses a body naming a context, a holder or a price', () =>
    Effect.gen(function* strictBody() {
      const wire = yield* cartWire(owners());
      const keyless = yield* wire.send({
        body: add,
        channel: 'B2C',
        headers: guestHeaders,
        method: 'POST',
        path: `/carts/current/lines?${queryOf}`,
      });
      expect(keyless.status).toBe(428);
      for (const extra of [
        { contextRef: 'ccc:purchase:forged-0123456789abcdef' },
        { price: '1' },
        { guestSessionRef },
      ]) {
        const refused = yield* wire.send({
          body: { ...add, ...extra },
          channel: 'B2C',
          headers: { ...guestHeaders, 'idempotency-key': 'strict-1' },
          method: 'POST',
          path: `/carts/current/lines?${queryOf}`,
        });
        expect(refused.status, JSON.stringify(extra)).toBe(400);
      }
      expect(wire.calls).toStrictEqual([]);
    }).pipe(Effect.scoped),
  );

  it.live('refuses the change, with nothing sent to the Cart, when Customer Context cannot issue the context', () =>
    Effect.gen(function* contextDown() {
      const wire = yield* cartWire(owners({ context: 'UNAVAILABLE' }));
      const answer = yield* wire.send({
        body: add,
        channel: 'B2C',
        headers: { ...guestHeaders, 'idempotency-key': 'down-1' },
        method: 'POST',
        path: `/carts/current/lines?${queryOf}`,
      });
      expect(answer.status, answer.text).toBe(503);
      expect(answer.text).toContain('ACTION_SERVICE_UNAVAILABLE');
      expect(order(wire.calls).includes('/commerce-cart/actions/add-cart-item')).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.live('maps a Cart that cannot verify an owner to the fail-closed refusal, never to a success', () =>
    Effect.gen(function* cartUnavailable() {
      const wire = yield* cartWire(
        owners({
          cartAction: () =>
            problem('AddCartItemActionUnavailableProblem', 503, { code: 'cart_change_unverifiable', retryable: true }),
        }),
      );
      const answer = yield* wire.send({
        body: add,
        channel: 'B2C',
        headers: { ...guestHeaders, 'idempotency-key': 'unverifiable-1' },
        method: 'POST',
        path: `/carts/current/lines?${queryOf}`,
      });
      expect(answer.status, answer.text).toBe(503);
      expect(answer.text).toContain('ACTION_SERVICE_UNAVAILABLE');
    }).pipe(Effect.scoped),
  );

  for (const { answer: guestAnswer, name, retryable } of guestSessionOutages) {
    it.live(`answers ${name} of the Guest session as an outage, never a Cart commit or an uncertain Cart write`, () =>
      Effect.gen(function* guestSessionDown() {
        const healthy = owners();
        const wire = yield* cartWire((request) =>
          request.pathname.endsWith(path.issueGuest) ? guestAnswer() : healthy(request),
        );
        const answer = yield* wire.send({
          body: add,
          channel: 'B2C',
          headers: { ...guestHeaders, 'idempotency-key': 'guest-down-1' },
          method: 'POST',
          path: `/carts/current/lines?${queryOf}`,
        });
        expect(answer.status, answer.text).toBe(503);
        const body = decodeJson(answer.text);
        expect(body).toMatchObject({ code: 'ACTION_SERVICE_UNAVAILABLE' });
        if (retryable) {
          expect(body).toHaveProperty('retryable', true);
        } else {
          expect(body).not.toHaveProperty('retryable');
        }
        expect(body).not.toHaveProperty('resolution');
        expect(body).not.toHaveProperty('invocationId');
        // Asked once and never retried by the edge; no other owner, the Cart above all, was reached.
        expect(order(wire.calls)).toStrictEqual(['/commerce-customer-context/actions/issue-guest-session']);
      }).pipe(Effect.scoped),
    );
  }

  it.live('keeps a definite refusal of the Guest session a refusal, never an outage to repeat', () =>
    Effect.gen(function* guestSessionRefused() {
      const healthy = owners();
      const wire = yield* cartWire((request) =>
        request.pathname.endsWith(path.issueGuest)
          ? problem('IssueGuestSessionActionForbiddenProblem', 403, { code: 'action_permission_denied' })
          : healthy(request),
      );
      const answer = yield* wire.send({
        body: add,
        channel: 'B2C',
        headers: { ...guestHeaders, 'idempotency-key': 'guest-refused-1' },
        method: 'POST',
        path: `/carts/current/lines?${queryOf}`,
      });
      expect(answer.status, answer.text).toBe(403);
      expect(decodeJson(answer.text)).toMatchObject({ code: 'ACTION_PERMISSION_DENIED' });
      expect(order(wire.calls)).toStrictEqual(['/commerce-customer-context/actions/issue-guest-session']);
    }).pipe(Effect.scoped),
  );

  for (const { answer: cartAnswer, name } of unsettled('AddCartItemAction')) {
    it.live(`keeps the change unconfirmed on ${name} of the Cart Action, which was sent the write`, () =>
      Effect.gen(function* cartWriteUnknown() {
        const wire = yield* cartWire(owners({ cartAction: cartAnswer }));
        const answer = yield* wire.send({
          body: add,
          channel: 'B2C',
          headers: { ...guestHeaders, 'idempotency-key': 'cart-unknown-1' },
          method: 'POST',
          path: `/carts/current/lines?${queryOf}`,
        });
        expect(answer.status, answer.text).toBe(503);
        expect(decodeJson(answer.text)).toMatchObject({
          code: 'ACTION_COMMIT_UNCONFIRMED',
          resolution: 'RETRY_READ',
          retryCommand: true,
        });
        expect(order(wire.calls).filter((call) => call === '/commerce-cart/actions/add-cart-item')).toHaveLength(1);
      }).pipe(Effect.scoped),
    );
  }

  it.live('answers a held voucher choice that the context cannot take as the caller’s error, not the server’s', () =>
    Effect.gen(function* callerError() {
      const wire = yield* cartWire(
        owners({
          cartAction: () => problem('AddCartItemActionIneligibleProblem', 422, { code: 'cart_change_rejected' }),
        }),
      );
      const answer = yield* wire.send({
        body: add,
        channel: 'B2C',
        headers: { ...guestHeaders, 'idempotency-key': 'voucher-1' },
        method: 'POST',
        path: `/carts/current/lines?${queryOf}`,
      });
      expect(answer.status, answer.text).toBe(422);
      expect(answer.text).toContain('ACTION_INVALID_INPUT');
    }).pipe(Effect.scoped),
  );
});

const lineBody = { quantity: { amount: '5', unitId } };

const retrySend = (revision: number) =>
  Effect.gen(function* oneRetrySend() {
    const wire = yield* cartWire(owners({ cart: openCart(revision) }));
    const answer = yield* wire.send({
      body: lineBody,
      channel: 'B2C',
      headers: { 'idempotency-key': 'retry-1', 'if-match': '"3"' },
      method: 'PATCH',
      path: `/carts/current/lines/${lineId}?${queryOf}`,
    });
    expect(answer.status, answer.text).toBe(200);
    const prepare = wire.calls
      .filter(({ pathname }) => pathname.endsWith(path.issueContext))
      .map(({ body }) => decodeBody(body))
      .find(({ operation }) => operation === 'PREPARE');
    const action = wire.calls.find(({ pathname }) => pathname.endsWith(path.changeCartItem));
    return { action: action?.body, digest: prepare?.candidateDigest };
  });

describe('the changes of a held line', () => {
  it.live('needs the revision the caller saw before any owner is asked (428)', () =>
    Effect.gen(function* revisionRequired() {
      const wire = yield* cartWire(owners({ cart: openCart(3) }));
      const patched = yield* wire.send({
        body: lineBody,
        channel: 'B2C',
        headers: { 'idempotency-key': 'needs-revision-1' },
        method: 'PATCH',
        path: `/carts/current/lines/${lineId}?${queryOf}`,
      });
      const removed = yield* wire.send({
        channel: 'B2C',
        headers: { 'idempotency-key': 'needs-revision-2' },
        method: 'DELETE',
        path: `/carts/current/lines/${lineId}?${queryOf}`,
      });
      expect([patched.status, removed.status]).toStrictEqual([428, 428]);
      expect(wire.calls).toStrictEqual([]);
    }).pipe(Effect.scoped),
  );

  it.live('states a change on the revision the caller named, and the Cart owner refuses a stale one with 412', () =>
    Effect.gen(function* stale() {
      const wire = yield* cartWire(
        owners({
          cart: openCart(3),
          cartAction: () => problem('ChangeCartItemActionConflictProblem', 409, { code: 'cart_revision_conflict' }),
        }),
      );
      const answer = yield* wire.send({
        body: lineBody,
        channel: 'B2C',
        headers: { 'idempotency-key': 'stale-1', 'if-match': '"2"' },
        method: 'PATCH',
        path: `/carts/current/lines/${lineId}?${queryOf}`,
      });
      expect(answer.status, answer.text).toBe(412);
      expect(answer.text).toContain('ACTION_REVISION_CONFLICT');
      // The edge does not judge the revision itself: the Cart looks for the recorded reply first, then judges it.
      const action = wire.calls.find(({ pathname }) => pathname.endsWith(path.changeCartItem));
      expect(action?.body).toMatchObject({ base: { cartRef, kind: 'OPEN_CART', revision: 2 } });
    }).pipe(Effect.scoped),
  );

  it.live('repeats an honest retry as the very same request, whatever revision the Cart has moved to', () =>
    Effect.gen(function* retry() {
      // the first send saw the Cart at revision 3; its retry finds the Cart already at 4, moved by that very change
      const first = yield* retrySend(3);
      const repeated = yield* retrySend(4);
      expect(first.digest).toMatch(/^[0-9a-f]{64}$/u);
      expect(repeated.digest).toBe(first.digest);
      expect(repeated.action).toStrictEqual(first.action);
    }).pipe(Effect.scoped),
  );

  it.live('changes one line at the revision read now, as one request', () =>
    Effect.gen(function* changes() {
      const wire = yield* cartWire(owners({ cart: openCart(3) }));
      const answer = yield* wire.send({
        body: lineBody,
        channel: 'B2C',
        headers: { 'idempotency-key': 'change-1', 'if-match': '"3"' },
        method: 'PATCH',
        path: `/carts/current/lines/${lineId}?${queryOf}`,
      });
      expect(answer.status, answer.text).toBe(200);
      expect(answer.etag).toBe('"4"');
      const action = wire.calls.find(({ pathname }) => pathname.endsWith(path.changeCartItem));
      expect(action?.body).toMatchObject({
        base: { cartRef, kind: 'OPEN_CART', revision: 3 },
        occurrenceId: lineId,
        quantity: { amount: '5', unitRef },
      });
    }).pipe(Effect.scoped),
  );

  it.live('removes one line with 204 and the new revision, and a Cart that is not open is not found', () =>
    Effect.gen(function* removes() {
      const wire = yield* cartWire(owners({ cart: openCart(3) }));
      const removed = yield* wire.send({
        channel: 'B2C',
        headers: { 'idempotency-key': 'remove-1', 'if-match': '"3"' },
        method: 'DELETE',
        path: `/carts/current/lines/${lineId}?${queryOf}`,
      });
      expect(removed.status, removed.text).toBe(204);
      expect(removed.etag).toBe('"4"');
      const none = yield* cartWire(owners());
      const missing = yield* none.send({
        channel: 'B2C',
        headers: { 'idempotency-key': 'remove-2', 'if-match': '"3"' },
        method: 'DELETE',
        path: `/carts/current/lines/${lineId}?${queryOf}`,
      });
      expect(missing.status, missing.text).toBe(404);
    }).pipe(Effect.scoped),
  );

  it.live(
    'asks for a signed-in removal alone that Pricing is not needed: the sealed Market and every context issue say so (#2002)',
    () =>
      Effect.gen(function* removalNeedsNoPricing() {
        const wire = yield* cartWire(owners({ cart: openCart(3) }));
        const removed = yield* wire.send({
          channel: 'B2C',
          headers: { 'idempotency-key': 'remove-no-pricing', 'if-match': '"3"' },
          method: 'DELETE',
          path: `/carts/current/lines/${lineId}?${queryOf}`,
        });
        expect(removed.status, removed.text).toBe(204);
        const markets = wire.calls.filter(({ pathname }) => pathname.endsWith(path.marketContext));
        expect(markets.map(({ body }) => decodeBody(body).pricing)).toStrictEqual(['NOT_NEEDED']);
        const issues = wire.calls.filter(({ pathname }) => pathname.endsWith(path.issueContext));
        expect(issues.map(({ body }) => decodeBody(body).operation)).toStrictEqual(['READ', 'PREPARE']);
        expect(issues.map(({ body }) => decodeBody(body).pricing)).toStrictEqual(['NOT_NEEDED', 'NOT_NEEDED']);
      }).pipe(Effect.scoped),
  );

  it.live('never says Pricing is not needed for a signed-in add or quantity change (#2002)', () =>
    Effect.gen(function* changesNeedPricing() {
      const added = yield* cartWire(owners());
      const answer = yield* added.send({
        body: add,
        channel: 'B2C',
        headers: { 'idempotency-key': 'add-needs-pricing' },
        method: 'POST',
        path: `/carts/current/lines?${queryOf}`,
      });
      expect(answer.status, answer.text).toBe(200);
      const asked = [
        ...added.calls.filter(({ pathname }) => pathname.endsWith(path.marketContext)),
        ...added.calls.filter(({ pathname }) => pathname.endsWith(path.issueContext)),
      ];
      expect(asked.length).toBeGreaterThan(0);
      expect(asked.every(({ body }) => decodeBody(body).pricing === undefined)).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.live(
    'names the typed refusal PRICE_TERMS_CHANGED when the Cart owner holds other terms than the confirmed ones (#2000)',
    () =>
      Effect.gen(function* termsChanged() {
        const wire = yield* cartWire(
          owners({
            cart: openCart(3),
            cartAction: () =>
              problem('ConfirmCartPriceTermsActionConflictProblem', 409, { code: 'cart_price_terms_changed' }),
          }),
        );
        const send = (headers: Record<string, string>) =>
          wire.send({
            body: { termsRef: 'terms-7' },
            channel: 'B2C',
            headers: { 'idempotency-key': 'confirm-stale', ...headers },
            method: 'POST',
            path: `/carts/current/price-confirmation?${queryOf}`,
          });
        // The caller named its revision (as the route requires): the stale terms are a precondition failure, typed.
        const versioned = yield* send({ 'if-match': '"3"' });
        expect(versioned.status, versioned.text).toBe(412);
        expect(JSON.parse(versioned.text)).toMatchObject({
          code: 'ACTION_REVISION_CONFLICT',
          refusal: 'PRICE_TERMS_CHANGED',
        });
        // No owner or code of the Cart is named.
        expect(versioned.text).not.toContain('cart_price_terms_changed');
      }).pipe(Effect.scoped),
  );

  it.live('confirms the price terms the caller saw, at the revision it saw', () =>
    Effect.gen(function* confirms() {
      const wire = yield* cartWire(owners({ cart: openCart(3) }));
      const answer = yield* wire.send({
        body: { termsRef: 'terms-7' },
        channel: 'B2C',
        headers: { 'idempotency-key': 'confirm-1', 'if-match': '"3"' },
        method: 'POST',
        path: `/carts/current/price-confirmation?${queryOf}`,
      });
      expect(answer.status, answer.text).toBe(200);
      const action = wire.calls.find(({ pathname }) => pathname.endsWith(path.confirm));
      expect(action?.body).toMatchObject({ base: { revision: 3 }, termsRef: 'terms-7' });
    }).pipe(Effect.scoped),
  );
});

/** The Cart as it is after the change the lost reply was for: it moved on, and the old line is gone. */
const movedOnCart = {
  ...openCart(4),
  occurrences: [
    {
      occurrenceId: '14000000-0000-4000-8000-000000000002',
      requested: { amount: '5', unitRef },
      selection: { productRef, variantRef },
    },
  ],
};

const OWNERS_OF_EVIDENCE = ['assortment', 'availability', 'pricing', 'quantity', 'tax'];
const evidenceCalls = (calls: readonly OwnerRequest[]) =>
  calls.filter(({ pathname }) => OWNERS_OF_EVIDENCE.some((owner) => pathname.includes(owner)));

const repeatOfChange = (script: Script, init: { readonly remove?: boolean } = {}) =>
  Effect.gen(function* oneRepeat() {
    const wire = yield* cartWire(owners({ cart: movedOnCart, ...script }));
    const sent = { channel: 'B2C', headers: { 'idempotency-key': 'lost-reply-1', 'if-match': '"3"' } } as const;
    const target = `/carts/current/lines/${lineId}?${queryOf}`;
    const answer =
      init.remove === true
        ? yield* wire.send({ ...sent, method: 'DELETE', path: target })
        : yield* wire.send({ ...sent, body: lineBody, method: 'PATCH', path: target });
    return { answer, wire };
  });

const tail = (owner: string) => owner.replace(/^\/[a-z-]+-api/u, '');

describe('the repeat of a versioned change whose reply was lost (#1973)', () => {
  it.live('asks the Cart whether it recorded the request, then lets the Action answer its stored reply', () =>
    Effect.gen(function* recorded() {
      const { answer, wire } = yield* repeatOfChange({ record: 'COMMITTED' });
      expect(answer.status, answer.text).toBe(200);
      expect(answer.etag).toBe('"4"');
      expect(answer.replayed).toBe('true');
      // The record is asked as the caller after the right was re-checked, and before the Cart judges anything.
      const asked = order(wire.calls);
      expect(asked.indexOf(tail(path.issueContext))).toBeGreaterThan(-1);
      expect(asked.indexOf(tail(path.cartChangeCommit))).toBeGreaterThan(asked.lastIndexOf(tail(path.issueContext)));
      expect(asked.indexOf(tail(path.cartChangeCommit))).toBeLessThan(asked.indexOf(tail(path.changeCartItem)));
      const lookup = wire.calls.find(({ pathname }) => pathname.endsWith(path.cartChangeCommit));
      expect(lookup?.body).toMatchObject({
        change: { action: 'change-cart-item', payload: { base: { revision: 3 }, occurrenceId: lineId } },
        idempotencyKey: 'lost-reply-1',
      });
      // The Cart verifies the context alone: no owner is asked about a line the Cart no longer holds.
      expect(verifiedWith(wire.calls)).toMatchObject({ replay: true });
      expect(evidenceCalls(wire.calls)).toStrictEqual([]);
      const action = wire.calls.find(({ pathname }) => pathname.endsWith(path.changeCartItem));
      expect(action?.body).toMatchObject({ base: { revision: 3 }, occurrenceId: lineId });
    }).pipe(Effect.scoped),
  );

  it.live('answers the repeat of a recorded removal the same way', () =>
    Effect.gen(function* recordedRemoval() {
      const { answer, wire } = yield* repeatOfChange({ record: 'COMMITTED' }, { remove: true });
      expect(answer.status, answer.text).toBe(204);
      expect(answer.replayed).toBe('true');
      expect(order(wire.calls)).toContain(tail(path.removeCartItem));
      expect(verifiedWith(wire.calls)).toMatchObject({ replay: true });
    }).pipe(Effect.scoped),
  );

  it.live('keeps the recorded refusal a 409 and never a fresh 412', () =>
    Effect.gen(function* refused() {
      const { answer } = yield* repeatOfChange({
        cartAction: () => problem('ChangeCartItemActionConflictProblem', 409, { code: 'cart_revision_conflict' }),
        record: 'REJECTED',
      });
      expect(answer.status, answer.text).toBe(409);
      expect(answer.replayed).toBe('true');
    }).pipe(Effect.scoped),
  );

  it.live('refuses a repeat nothing was recorded for as the stale change it is, without asking the Action', () =>
    Effect.gen(function* unrecorded() {
      const { answer, wire } = yield* repeatOfChange({});
      expect(answer.status, answer.text).toBe(412);
      expect(answer.text).toContain('ACTION_REVISION_CONFLICT');
      expect(answer.replayed).toBeNull();
      expect(order(wire.calls)).not.toContain(tail(path.changeCartItem));
      expect(verifiedWith(wire.calls)).not.toMatchObject({ replay: true });
    }).pipe(Effect.scoped),
  );

  it.live('lets the Action refuse a key the caller sent another request under, as another intent (422)', () =>
    Effect.gen(function* otherIntent() {
      const { answer, wire } = yield* repeatOfChange({
        cartAction: () => problem('ChangeCartItemActionConflictProblem', 409, { code: 'action_request_hash_conflict' }),
        record: 'OTHER_INTENT',
      });
      expect(answer.status, answer.text).toBe(422);
      expect(answer.text).toContain('ACTION_IDEMPOTENCY_CONFLICT');
      expect(answer.replayed).toBeNull();
      expect(order(wire.calls)).toContain(tail(path.changeCartItem));
    }).pipe(Effect.scoped),
  );

  it.live('does not take a send the Cart still holds open for a recorded one', () =>
    Effect.gen(function* open() {
      const { answer, wire } = yield* repeatOfChange({ record: 'OPEN' });
      expect(answer.status, answer.text).toBe(412);
      expect(order(wire.calls)).not.toContain(tail(path.changeCartItem));
    }).pipe(Effect.scoped),
  );

  it.live('never forwards on a record the Cart could not answer', () =>
    Effect.gen(function* unknown() {
      const { answer, wire } = yield* repeatOfChange({ record: 'UNAVAILABLE' });
      expect(answer.status, answer.text).toBe(503);
      expect(order(wire.calls)).not.toContain(tail(path.changeCartItem));
    }).pipe(Effect.scoped),
  );

  it.live('asks nothing more of a change at the revision it names', () =>
    Effect.gen(function* current() {
      const wire = yield* cartWire(owners({ cart: openCart(3), record: 'COMMITTED' }));
      const answer = yield* wire.send({
        body: lineBody,
        channel: 'B2C',
        headers: { 'idempotency-key': 'fresh-1', 'if-match': '"3"' },
        method: 'PATCH',
        path: `/carts/current/lines/${lineId}?${queryOf}`,
      });
      expect(answer.status, answer.text).toBe(200);
      expect(order(wire.calls)).not.toContain(tail(path.cartChangeCommit));
      expect(verifiedWith(wire.calls)).not.toMatchObject({ replay: true });
    }).pipe(Effect.scoped),
  );

  it.live('asks no record of a repeat the caller states without the revision (428 first)', () =>
    Effect.gen(function* unversioned() {
      const wire = yield* cartWire(owners({ cart: movedOnCart, record: 'COMMITTED' }));
      const answer = yield* wire.send({
        body: lineBody,
        channel: 'B2C',
        headers: { 'idempotency-key': 'lost-reply-2' },
        method: 'PATCH',
        path: `/carts/current/lines/${lineId}?${queryOf}`,
      });
      expect(answer.status, answer.text).toBe(428);
      expect(wire.calls).toStrictEqual([]);
    }).pipe(Effect.scoped),
  );
});

const claimOf = (calls: readonly OwnerRequest[], target: string) =>
  decodeBody(calls.find(({ pathname }) => pathname.endsWith(target))?.body);

const buyerRead = (principal: string, counterparties: readonly string[], query = '') =>
  Effect.gen(function* oneBuyer() {
    const wire = yield* cartWire(owners({ cart: openCart(3), counterparties, principal }));
    const answer = yield* wire.send({ channel: 'B2B', method: 'GET', path: `/carts/current?${queryOf}${query}` });
    return { answer, wire };
  });

const guestAdd = (script: Script) =>
  Effect.gen(function* oneGuestAdd() {
    const wire = yield* cartWire(owners(script));
    const answer = yield* wire.send({
      body: add,
      channel: 'B2C',
      headers: { ...guestHeaders, 'idempotency-key': 'revoked-key-0123456789' },
      method: 'POST',
      path: `/carts/current/lines?${queryOf}`,
    });
    return { answer, wire };
  });

describe('who a change is for', () => {
  it.live('names the Guest session by the whole intent, never by the Idempotency-Key alone', () =>
    Effect.gen(function* guestKey() {
      const keyOf = (body: typeof add, key: string) =>
        Effect.gen(function* send() {
          const wire = yield* cartWire(owners());
          const answer = yield* wire.send({
            body,
            channel: 'B2C',
            headers: { ...guestHeaders, 'idempotency-key': key },
            method: 'POST',
            path: `/carts/current/lines?${queryOf}`,
          });
          expect(answer.status, answer.text).toBe(200);
          return wire.calls.find(({ pathname }) => pathname.endsWith(path.issueGuest))?.headers?.['idempotency-key'];
        });
      const other = { additions: [{ productId, quantity: { amount: '3', unitId }, variantId }] };
      const first = yield* keyOf(add, 'visitor-key-0123456789');
      // the same request repeated finds its session again
      expect(yield* keyOf(add, 'visitor-key-0123456789')).toBe(first);
      // a second visitor who sends the same key for another change starts a session of its own
      expect(yield* keyOf(other, 'visitor-key-0123456789')).not.toBe(first);
      expect(yield* keyOf(add, 'visitor-key-9876543210')).not.toBe(first);
      expect(first).toMatch(/^cart-guest-[0-9a-f]{64}$/u);
      // and the key of the session is not the hash of the Idempotency-Key a storefront could compute itself
      expect(first).not.toContain('visitor-key-0123456789');
    }).pipe(Effect.scoped),
  );

  it.live('refuses with SELECTION_REQUIRED, never a guess, when the person holds several subjects', () =>
    Effect.gen(function* several() {
      const second = '16000000-0000-4000-8000-000000000002';
      const wire = yield* cartWire(owners({ profiles: [profileId, second] }));
      const answer = yield* wire.send({ channel: 'B2C', method: 'GET', path: `/carts/current?${queryOf}` });
      expect(answer.status, answer.text).toBe(409);
      expect(JSON.parse(answer.text)).toMatchObject({ code: 'SELECTION_REQUIRED', parameter: 'subject', status: 409 });
      expect(order(wire.calls).includes('/reads/current-cart')).toBe(false);
      // naming one of the person's own subjects serves the request for it
      const chosen = yield* cartWire(owners({ cart: openCart(3), profiles: [profileId, second] }));
      const served = yield* chosen.send({
        channel: 'B2C',
        method: 'GET',
        path: `/carts/current?${queryOf}&subject=${second}`,
      });
      expect(served.status, served.text).toBe(200);
      const request = claimOf(chosen.calls, path.issueContext);
      expect(JSON.stringify(request.scope)).toContain(second);
      // a subject the person does not hold is no access, and a single subject needs no choice
      const stranger = yield* chosen.send({
        channel: 'B2C',
        method: 'GET',
        path: `/carts/current?${queryOf}&subject=16000000-0000-4000-8000-000000000099`,
      });
      expect(stranger.status, stranger.text).toBe(403);
      const sole = yield* cartWire(owners({ cart: openCart(3) }));
      expect((yield* sole.send({ channel: 'B2C', method: 'GET', path: `/carts/current?${queryOf}` })).status).toBe(200);
    }).pipe(Effect.scoped),
  );

  it.live('holds the Cart of each Buyer of one company apart, and chooses between companies only on request', () =>
    Effect.gen(function* buyers() {
      const company = '16000000-0000-4000-8000-0000000000c1';
      const otherCompany = '16000000-0000-4000-8000-0000000000c2';
      const buyerA = '17000000-0000-4000-8000-0000000000a1';
      const buyerB = '17000000-0000-4000-8000-0000000000b1';
      const readA = yield* buyerRead(buyerA, [company]);
      const readB = yield* buyerRead(buyerB, [company]);
      expect(readA.answer.status, `${readA.answer.text} ${JSON.stringify(order(readA.wire.calls))}`).toBe(200);
      expect(readB.answer.status, readB.answer.text).toBe(200);
      const holders = [readA, readB].map(({ wire }) => claimOf(wire.calls, path.issueContext).scope);
      expect(holders).toMatchObject([
        { holder: { kind: 'PRINCIPAL', principalId: buyerA, purchasingSubject: { counterpartyResourceId: company } } },
        { holder: { kind: 'PRINCIPAL', principalId: buyerB, purchasingSubject: { counterpartyResourceId: company } } },
      ]);
      // a Buyer of two companies is asked which one, and the answer names it
      const both = yield* buyerRead(buyerA, [company, otherCompany]);
      expect(both.answer.status, both.answer.text).toBe(409);
      expect(both.answer.text).toContain('SELECTION_REQUIRED');
      const chosen = yield* buyerRead(buyerA, [company, otherCompany], `&subject=${otherCompany}`);
      expect(chosen.answer.status, chosen.answer.text).toBe(200);
      expect(claimOf(chosen.wire.calls, path.issueContext).scope).toMatchObject({
        holder: { purchasingSubject: { counterpartyResourceId: otherCompany } },
      });
    }).pipe(Effect.scoped),
  );

  it.live('answers no stored reply to a retry once the Guest session is no longer Current', () =>
    Effect.gen(function* revoked() {
      const first = yield* guestAdd({});
      expect(first.answer.status, first.answer.text).toBe(200);
      // the session was revoked between the send and its retry: the context is refused, so the Cart is never asked
      const retry = yield* guestAdd({ guestLostFrom: 1 });
      expect(retry.answer.status, retry.answer.text).toBe(403);
      expect(retry.answer.text).toContain('ACTION_PERMISSION_DENIED');
      expect(order(retry.wire.calls).includes('/commerce-cart/actions/add-cart-item')).toBe(false);
      const lostLater = yield* guestAdd({ guestLostFrom: 2 });
      expect(lostLater.answer.status, lostLater.answer.text).toBe(403);
      expect(order(lostLater.wire.calls).includes('/commerce-cart/actions/add-cart-item')).toBe(false);
    }).pipe(Effect.scoped),
  );
});

/*
 * The owner composition of one Cart request (ADR-0041, AD-1): every owner issues its evidence for the exact candidate in
 * its own call, the Cart verifies it as the storefront workload, and only then the customer's own Action runs with the
 * receipt. The owners answer as scripted; what is proven here is the edge's order, credentials and refusals.
 */

const addBody = (key: string, extra: Record<string, string | null> = {}) =>
  ({
    body: add,
    channel: 'B2C',
    headers: { 'idempotency-key': key, ...extra },
    method: 'POST',
    path: `/carts/current/lines?${queryOf}`,
  }) as const;

/** What stops at which owner: the calls made up to and including that owner, and nothing after it. */
const stops = [
  { call: 'quantity-preparation', name: 'Catalog', script: { catalog: 'NOT_READY' } },
  { call: 'quantity-preparation', name: 'Catalog (missing answer)', script: { catalog: 'SHORT' } },
  { call: 'quantity-preparation', name: 'Catalog (reversed purposes)', script: { catalog: 'REVERSED' } },
  { call: 'issue-purchase-eligibility', name: 'Assortment', script: { assortment: 'INDETERMINATE' } },
  { call: 'issue-purchase-eligibility', name: 'Assortment (refused context)', script: { assortment: 'REJECTED' } },
  { call: 'current-availability', name: 'Availability', script: { availability: 'NO_EVIDENCE' } },
  { call: 'purchase-purpose-pricing', name: 'Pricing (not priced)', script: { pricing: 'NOT_PRICED' } },
  { call: 'purchase-purpose-pricing', name: 'Pricing (unavailable)', script: { pricing: 'UNAVAILABLE' } },
] as const satisfies readonly { call: string; name: string; script: EvidenceScript }[];

const HolderOfScopeSchema = Schema.Struct({ scope: Schema.Struct({ holder: Schema.Json }) });
const ReceiptOfActionSchema = Schema.Struct({ candidateReceipt: Schema.optionalKey(Schema.String) });

/** The receipt the Cart Action of a request carried, as the edge sent it. */
const actionReceiptOf = (calls: readonly OwnerRequest[]) => {
  const action = calls.find(({ pathname }) => pathname.endsWith(path.addCartItem));
  return Schema.decodeUnknownSync(ReceiptOfActionSchema)(action?.body).candidateReceipt;
};

const pricingCall = (calls: readonly OwnerRequest[]) =>
  calls.find(({ pathname }) => pathname.endsWith('/reads/purchase-purpose-pricing'));
/** The calls to TAX's GROSS basis Read and to Pricing's purchase-purpose Read, in the order they were made. */
const grossCalls = (calls: readonly OwnerRequest[]) =>
  calls.filter(({ pathname }) => pathname.endsWith('/reads/purchase-purpose-gross-basis'));
const pricingCalls = (calls: readonly OwnerRequest[]) =>
  calls.filter(({ pathname }) => pathname.endsWith('/reads/purchase-purpose-pricing'));
const taxInput = (request: OwnerRequest | undefined) =>
  Schema.decodeUnknownSync(Schema.Struct({ tax: Schema.Json }))(request?.body).tax;

/** The Pricing hop that carries the Voucher choice: the second of a candidate that holds one, after the goods alone. */
const voucherPricingCall = (calls: readonly OwnerRequest[]) =>
  calls.findLast(({ pathname }) => pathname.endsWith('/reads/purchase-purpose-pricing'));

describe('the owner composition of a Cart change', () => {
  it.live(
    'asks each owner in its own call with its own credential, verifies as the workload, then acts as the customer',
    () =>
      Effect.gen(function* composed() {
        const wire = yield* cartWire(owners());
        const answer = yield* wire.send(addBody('composed-1'));
        expect(answer.status, answer.text).toBe(200);
        expect(order(wire.calls)).toStrictEqual([
          '/reads/storefront-purchasing-context',
          '/reads/portal-access-subjects',
          '/reads/customer-purchasing-context',
          '/reads/issue-purchase-purpose-context',
          '/reads/verify-purchase-candidate',
          '/reads/current-cart',
          '/reads/issue-purchase-purpose-context',
          '/reads/admit-purchase-candidate',
          '/reads/admit-purchase-candidate',
          '/reads/admit-purchase-candidate',
          '/reads/admit-purchase-candidate',
          '/reads/quantity-preparation',
          '/reads/commerce-quantity-resolution',
          '/reads/issue-purchase-eligibility',
          '/reads/current-availability',
          '/reads/purchase-purpose-pricing',
          '/reads/purchase-purpose-tax',
          '/reads/verify-purchase-candidate',
          '/commerce-cart/actions/add-cart-item',
        ]);
        // One fresh credential for every owner call. The customer's own goes only where the customer's authority is
        // established or exercised: Customer Context's holder and context issue, and the Cart's read and Action. Every owner
        // fact of the candidate is asked with the storefront workload's credential (D2), for a customer as for a Guest.
        const audiences = audiencesOf(wire.delegations);
        // The first read is verified as the workload and read as the customer, then the Action; the candidate is verified as
        // the workload before the Action runs as the customer.
        expect(audiences.filter((entry) => entry.startsWith('commerce-cart:'))).toStrictEqual([
          'commerce-cart:workload',
          'commerce-cart:customer',
          'commerce-cart:workload',
          'commerce-cart:customer',
        ]);
        // The customer's own first hop at each admitting owner comes after the candidate's context and before any owner is
        // asked for a decision; the four are asked together.
        expect(admissionsOf(audiences)).toStrictEqual(admissionAudiences);
        expect(Math.max(...admissionAudiences.map((entry) => audiences.indexOf(entry)))).toBeLessThan(
          audiences.indexOf('catalog:workload'),
        );
        expect(withoutAdmissions(audiences)).toStrictEqual([
          'storefront-registry:workload',
          'commerce-customer-context:workload',
          'commerce-customer-context:customer',
          'commerce-customer-context:customer',
          'commerce-customer-context:customer',
          'commerce-cart:workload',
          'commerce-cart:customer',
          'commerce-customer-context:customer',
          'catalog:workload',
          'commerce-customer-context:workload',
          'assortment:workload',
          'availability:workload',
          'pricing:workload',
          'tax:workload',
          'commerce-cart:workload',
          'commerce-cart:customer',
        ]);
        expect(customerCredentialOwners(audiences)).toStrictEqual(['commerce-cart', 'commerce-customer-context']);
        for (const owner of ['catalog', 'commerce-customer-context', 'assortment', 'availability', 'pricing']) {
          expect(audiences).toContain(`${owner}:workload`);
        }
        // The Action carries the receipt of the verification, and the verification states no verdict of an owner.
        // The first read verified the READ context alone; the candidate's own verification is the last one.
        const verify = wire.calls.findLast(({ pathname }) => pathname.endsWith('/reads/verify-purchase-candidate'));
        expect(JSON.stringify(verify?.body)).not.toMatch(/verdict|outcome|ELIGIBLE|AVAILABLE/u);
        const action = wire.calls.find(({ pathname }) => pathname.endsWith(path.addCartItem));
        expect(action?.body).toMatchObject({ candidateReceipt: RECEIPT });
        const prepare = decodeBody(wire.calls.filter(({ pathname }) => pathname.endsWith(path.issueContext))[1]?.body);
        expect(verify?.body).toMatchObject({ operation: 'PREPARE', scope: prepare.scope });
        // A signed-in holder's context is issued on the sealed Market of the same request (E29 D2): both the READ and the
        // PREPARE issue carry it, and the edge asks Market nothing for the customer.
        const issues = wire.calls.filter(({ pathname }) => pathname.endsWith(path.issueContext));
        expect(issues.map(({ body }) => decodeBody(body).marketContextRef)).toStrictEqual([
          'sealed-market-context',
          'sealed-market-context',
        ]);
        expect(order(wire.calls).some((call) => call.includes('market-catalog'))).toBe(false);
        // The edge hands the Cart the references each owner issued, and nothing else of theirs: one Assortment and one
        // Availability reference per exact selection, and Pricing's terms of the whole candidate.
        expect(verify?.body).toMatchObject({
          ownerEvidence: {
            assortment: [{ evidenceRef: expect.stringMatching(/^assortment:purchase:/u) }],
            availability: [{ evidenceRef: expect.stringMatching(/^availability:cart:/u) }],
            pricing: { termsRef: expect.stringMatching(/^pricing:terms:/u) },
          },
        });
      }).pipe(Effect.scoped),
  );

  it.live(
    'asks TAX after Pricing with the exact purchase only, hands the Cart its reference, and never stops for a TAX that gives none',
    () =>
      Effect.gen(function* taxHandoff() {
        const taxed = yield* cartWire(owners());
        expect((yield* taxed.send(addBody('tax-handoff-1'))).status).toBe(200);
        const asked = taxed.calls.find(({ pathname }) => pathname.endsWith('/reads/purchase-purpose-tax'));
        // TAX decides the category, the seller's place, the eligibility and the time itself: the request states none.
        expect(
          Object.keys((yield* Schema.decodeUnknownEffect(AskedTaxFactsSchema)(asked?.body)).tax).toSorted(),
        ).toStrictEqual(['decompositionNeed', 'purchase']);
        expect(asked?.body).toMatchObject({ pricing: { termsRef: expect.stringMatching(/^pricing:terms:/u) } });
        expect(verifiedWith(taxed.calls)).toMatchObject({
          ownerEvidence: { tax: { evidenceRef: TAX_EVIDENCE_REF } },
        });
        // A TAX that is down never stops the composition: the Cart verifies with TAX again and states why it has none.
        const down = yield* cartWire(owners({ evidence: { tax: 'UNAVAILABLE' } }));
        expect((yield* down.send(addBody('tax-handoff-2'))).status).toBe(200);
        expect(verifiedWith(down.calls)).toMatchObject({
          ownerEvidence: { tax: { evidenceRef: `tax:merchandise:${'0'.repeat(64)}` } },
        });
        expect(order(down.calls).at(-1)).toBe('/commerce-cart/actions/add-cart-item');
      }).pipe(Effect.scoped),
  );

  it.live(
    'sends the customer credential to an owner that decides a fact only for its admission, whichever owner stops the request',
    () =>
      Effect.gen(function* noLeak() {
        // One edge serves every refusal. The owners and the credential trail are fresh for each request.
        let current = owners();
        const wire = yield* cartWire((request) => current(request));
        for (const { name, script } of stops) {
          current = owners({ evidence: script });
          const before = wire.delegations.length;
          const answer = yield* wire.send(addBody(`no-leak-${name}`));
          expect(answer.status, answer.text).toBeGreaterThanOrEqual(400);
          const asked = audiencesOf(wire.delegations.slice(before));
          expect(customerCredentialOwners(asked)).toStrictEqual(['commerce-cart', 'commerce-customer-context']);
          // A change never takes a shared Current application.
          expect(asked).toContain('storefront-registry:workload');
        }
      }).pipe(Effect.scoped),
  );

  it.live(
    'stops a signed-in add at the owner that refuses the context (another holder’s, as the owner verifies it): nothing later is asked',
    () =>
      Effect.gen(function* substituted() {
        // The owner that verifies the context with Customer Context states a context that is not this holder's.
        const wire = yield* cartWire(owners({ evidence: { assortment: 'REJECTED' } }));
        const answer = yield* wire.send(addBody('substituted-1'));
        expect(answer.status, answer.text).toBeGreaterThanOrEqual(400);
        const asked = order(wire.calls);
        expect(asked.at(-1)).toBe('/reads/issue-purchase-eligibility');
        expect(asked.includes('/reads/current-availability')).toBe(false);
        expect(asked.includes('/reads/purchase-purpose-pricing')).toBe(false);
        expect(asked.includes('/commerce-cart/actions/add-cart-item')).toBe(false);
        const audiences = audiencesOf(wire.delegations);
        expect(audiences).toContain('assortment:workload');
        // The admissions were asked before any decision; no decision of a later owner is.
        expect(audiences).not.toContain('availability:workload');
        expect(audiences).not.toContain('pricing:workload');
      }).pipe(Effect.scoped),
  );

  it.live(
    'stops an add of a Variant Assortment answers INELIGIBLE as a typed refusal of the product: no Pricing, no Availability, no Cart',
    () =>
      Effect.gen(function* ineligible() {
        const wire = yield* cartWire(owners({ evidence: { assortment: 'INELIGIBLE' } }));
        const answer = yield* wire.send(addBody('ineligible-1'));
        expect(answer.status, answer.text).toBe(422);
        expect(answer.text).toContain('ACTION_INVALID_INPUT');
        expect(answer.text).toContain('PRODUCT_NOT_PURCHASABLE');
        expect(answer.text).not.toMatch(/assortment:purchase|candidateReceipt/u);
        const asked = order(wire.calls);
        expect(asked.at(-1)).toBe('/reads/issue-purchase-eligibility');
        expect(asked.includes('/reads/current-availability')).toBe(false);
        expect(asked.includes('/reads/purchase-purpose-pricing')).toBe(false);
        expect(asked.includes('/commerce-cart/actions/add-cart-item')).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.live(
    'refuses a quantity the Quantity Resolution rejects with a typed class: normalization required stays a refusal, never rounded (#1949, #1950)',
    () =>
      Effect.gen(function* normalization() {
        for (const [reason, refusal] of [
          ['NORMALIZATION_REQUIRED', 'QUANTITY_NORMALIZATION_REQUIRED'],
          ['NOT_MULTIPLE', 'QUANTITY_NOT_PERMITTED'],
        ] as const) {
          const wire = yield* cartWire(
            owners({
              evidence: {
                quantity: 'REFUSED',
                quantityReason: reason,
                verify: 'REJECTED',
                verifyOwner: 'QUANTITY_RESOLUTION',
              },
            }),
          );
          const answer = yield* wire.send(addBody(`quantity-${reason}`));
          expect(answer.status, answer.text).toBe(422);
          expect(answer.text).toContain('ACTION_INVALID_INPUT');
          expect(answer.text).toContain(refusal);
          expect(order(wire.calls).includes('/commerce-cart/actions/add-cart-item')).toBe(false);
        }
      }).pipe(Effect.scoped),
  );

  for (const [holder, headers] of [
    ['Guest', guestHeaders],
    ['signed-in customer', {}],
  ] as const) {
    it.live(`answers a ${holder} whose currencies Pricing cannot state as an outage, never a refused Market`, () =>
      Effect.gen(function* currenciesDown() {
        const wire = yield* cartWire(owners({ currencySupport: 'UNAVAILABLE' }));
        const answer = yield* wire.send(addBody('currencies-1', headers));
        expect(answer.status, answer.text).toBe(503);
        expect(answer.text).toContain('CUSTOMER_DATA_UNAVAILABLE');
        expect(order(wire.calls).includes('/commerce-cart/actions/add-cart-item')).toBe(false);
      }).pipe(Effect.scoped),
    );
  }

  it.live('keeps an Assortment that cannot decide a retryable 503, never a refusal of the product', () =>
    Effect.gen(function* undecided() {
      const wire = yield* cartWire(owners({ evidence: { assortment: 'INDETERMINATE' } }));
      const answer = yield* wire.send(addBody('indeterminate-1'));
      expect(answer.status, answer.text).toBe(503);
      expect(answer.text).not.toContain('PRODUCT_NOT_PURCHASABLE');
    }).pipe(Effect.scoped),
  );

  it.live('asks every owner of a repeat with a fresh credential of its own, the workload’s for every owner fact', () =>
    Effect.gen(function* freshPerCall() {
      const wire = yield* cartWire(owners());
      yield* wire.send(addBody('fresh-1'));
      yield* wire.send(addBody('fresh-1'));
      const audiences = audiencesOf(wire.delegations);
      for (const owner of ['assortment', 'availability', 'pricing', 'catalog']) {
        expect(audiences.filter((entry) => entry === `${owner}:workload`)).toHaveLength(2);
        // Only the admitting owners get the customer's own credential, once per request, for the admission.
        expect(audiences.filter((entry) => entry === `${owner}:customer`)).toHaveLength(
          ADMITTING_OWNERS.includes(owner) ? 2 : 0,
        );
      }
      expect(customerCredentialOwners(audiences)).toStrictEqual(['commerce-cart', 'commerce-customer-context']);
    }).pipe(Effect.scoped),
  );

  it.live(
    'gives a signed-in add exactly one customer credential each at Customer Context, the Cart and the four admitting owners',
    () =>
      Effect.gen(function* twoCredentials() {
        const wire = yield* cartWire(owners());
        const answer = yield* wire.send(addBody('admit-1'));
        expect(answer.status, answer.text).toBe(200);
        const audiences = audiencesOf(wire.delegations);
        for (const owner of ADMITTING_OWNERS) {
          expect(
            audiences.filter((entry) => entry === `${owner}:customer`),
            owner,
          ).toHaveLength(1);
          // The same owner's facts are still found with the storefront workload's credential.
          expect(
            audiences.filter((entry) => entry === `${owner}:workload`),
            owner,
          ).toHaveLength(1);
        }
        expect(audiences.filter((entry) => entry === 'catalog:customer')).toHaveLength(0);
        expect(audiences.filter((entry) => entry === 'catalog:workload')).toHaveLength(1);
        expect(customerCredentialOwners(audiences, true)).toStrictEqual([
          'assortment',
          'availability',
          'commerce-cart',
          'commerce-customer-context',
          'pricing',
          'tax',
        ]);
        // Each admission states the candidate and the context the owner is then asked about, and nothing else.
        const asked = wire.calls.find(({ pathname }) => pathname.endsWith('/reads/issue-purchase-eligibility'));
        const claimed = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ claim: Schema.Struct({ candidateDigest: Schema.String }), contextRef: Schema.String }),
        )(asked?.body);
        const admissions = wire.calls.filter(({ pathname }) => pathname.endsWith('/reads/admit-purchase-candidate'));
        expect(
          admissions
            .map(({ pathname }) => pathname.split('/')[1] ?? '')
            .toSorted((left, right) => left.localeCompare(right)),
        ).toStrictEqual(ADMITTING_OWNERS.map((owner) => `${owner}-api`));
        for (const admission of admissions) {
          expect(admission.body).toStrictEqual({
            candidateDigest: claimed.claim.candidateDigest,
            contextRef: claimed.contextRef,
          });
        }
      }).pipe(Effect.scoped),
  );

  it.live('asks no owner for any credential when the customer session is unusable', () =>
    Effect.gen(function* unusable() {
      const wire = yield* cartWire(owners());
      const answer = yield* wire.send({
        ...addBody('admit-invalid-1'),
        headers: { 'idempotency-key': 'admit-invalid-1', 'ontos-customer-session': 'some-other-cookie=1' },
      });
      expect(answer.status, answer.text).toBe(401);
      expect(wire.calls).toStrictEqual([]);
      expect(audiencesOf(wire.delegations).filter((entry) => !entry.startsWith('storefront-registry:'))).toStrictEqual(
        [],
      );
    }).pipe(Effect.scoped),
  );

  for (const owner of ADMITTING_OWNERS) {
    for (const outcome of ['REFUSED', 'UNAVAILABLE'] as const) {
      it.live(`stops a signed-in add when ${owner} does not admit it (${outcome}): no decision is asked`, () =>
        Effect.gen(function* notAdmitted() {
          const wire = yield* cartWire(owners({ evidence: { admission: { [owner]: outcome } } }));
          const answer = yield* wire.send(addBody(`admit-stop-${owner}-${outcome}`));
          expect(answer.status, answer.text).toBeGreaterThanOrEqual(400);
          const asked = order(wire.calls);
          expect(asked.at(-1)).toBe('/reads/admit-purchase-candidate');
          for (const decision of [
            '/reads/quantity-preparation',
            '/reads/commerce-quantity-resolution',
            '/reads/issue-purchase-eligibility',
            '/reads/current-availability',
            '/reads/purchase-purpose-pricing',
            '/reads/purchase-purpose-tax',
            '/commerce-cart/actions/add-cart-item',
          ]) {
            expect(asked.includes(decision), decision).toBe(false);
          }
          expect(asked.filter((entry) => entry === '/reads/verify-purchase-candidate')).toHaveLength(1);
          const audiences = audiencesOf(wire.delegations);
          expect(
            audiences.some(
              (entry) => entry.endsWith(':workload') && ADMITTING_OWNERS.includes(entry.split(':')[0] ?? ''),
            ),
          ).toBe(false);
          expect(audiences).not.toContain('catalog:workload');
        }).pipe(Effect.scoped),
      );
    }
  }

  it.live('makes no admission call and sends no customer credential for a Guest add', () =>
    Effect.gen(function* guestAddsWithoutAdmission() {
      const wire = yield* cartWire(owners());
      const answer = yield* wire.send({
        body: add,
        channel: 'B2C',
        headers: { ...guestHeaders, 'idempotency-key': 'guest-admit-1' },
        method: 'POST',
        path: `/carts/current/lines?${queryOf}`,
      });
      expect(answer.status, answer.text).toBe(200);
      expect(order(wire.calls).includes('/reads/admit-purchase-candidate')).toBe(false);
      expect(audiencesOf(wire.delegations).some((entry) => entry.endsWith(':customer'))).toBe(false);
    }).pipe(Effect.scoped),
  );

  for (const { call, name, script } of stops) {
    it.live(`stops the add at ${name}: no later owner is asked and the Cart is never written`, () =>
      Effect.gen(function* stopped() {
        const wire = yield* cartWire(owners({ evidence: script }));
        const answer = yield* wire.send(addBody(`stop-${name}`));
        expect(answer.status, answer.text).toBeGreaterThanOrEqual(400);
        const asked = order(wire.calls);
        expect(asked.at(-1)).toBe(`/reads/${call}`);
        // Only the first read's verification of the READ context ran: the candidate itself was never verified.
        expect(asked.filter((owner) => owner === '/reads/verify-purchase-candidate')).toHaveLength(1);
        expect(asked.includes('/commerce-cart/actions/add-cart-item')).toBe(false);
        expect(answer.text).not.toMatch(/candidateReceipt|pricing:terms|assortment:purchase|availability:cart/u);
      }).pipe(Effect.scoped),
    );
  }

  const cartRefusals = [
    { expected: 422, script: { verify: 'REJECTED' }, status: 'REJECTED' },
    { expected: 503, script: { verify: 'UNVERIFIABLE' }, status: 'UNVERIFIABLE' },
    { expected: 409, script: { verify: 'CONFLICT' }, status: 'CONFLICT' },
  ] as const;
  for (const { expected, script, status } of cartRefusals) {
    it.live(`answers a Cart that verifies ${status} as ${expected}, never writing and never as a success`, () =>
      Effect.gen(function* refused() {
        const wire = yield* cartWire(owners({ evidence: script }));
        const answer = yield* wire.send(addBody(`cart-${status}`));
        expect(answer.status, answer.text).toBe(expected);
        expect(order(wire.calls).includes('/commerce-cart/actions/add-cart-item')).toBe(false);
      }).pipe(Effect.scoped),
    );
  }

  it.live(
    'asks Catalog for the Cart purpose, Customer Context for the Quantity of every occurrence, and hands the Cart the references',
    () =>
      Effect.gen(function* firstHops() {
        const wire = yield* cartWire(owners());
        const answer = yield* wire.send(addBody('first-hops-1'));
        expect(answer.status, answer.text).toBe(200);
        const catalog = wire.calls.find(({ pathname }) => pathname.endsWith('quantity-preparation'));
        expect(catalog?.body).toMatchObject({ items: [{ purpose: 'CART_VALIDATION' }, { purpose: 'PRICING' }] });
        // Pricing's Catalog equivalence accepts only the Quantity handoffs Catalog issued for the PRICING purpose.
        const priced = wire.calls.find(({ pathname }) => pathname.endsWith('/reads/purchase-purpose-pricing'));
        const pricedPurposes = (yield* Schema.decodeUnknownEffect(
          Schema.Struct({
            decision: Schema.Struct({
              lines: Schema.Array(
                Schema.Struct({ catalog: Schema.Struct({ evidence: Schema.Struct({ purpose: Schema.String }) }) }),
              ),
            }),
          }),
        )(priced?.body)).decision.lines.map(({ catalog: { evidence } }) => evidence.purpose);
        expect(pricedPurposes).toStrictEqual(['PRICING']);
        const quantity = wire.calls.find(({ pathname }) => pathname.endsWith('/reads/commerce-quantity-resolution'));
        const pricing = wire.calls.find(({ pathname }) => pathname.endsWith('/reads/purchase-purpose-pricing'));
        const verify = wire.calls.findLast(({ pathname }) => pathname.endsWith('/reads/verify-purchase-candidate'));
        const lineIds = (yield* Schema.decodeUnknownEffect(
          Schema.Struct({
            lines: Schema.Array(Schema.Struct({ lineId: Schema.String.pipe(Schema.brand('LineIdOfQuantity')) })),
          }),
        )(quantity?.body)).lines.map(({ lineId: id }) => id);
        const pricedIds = (yield* Schema.decodeUnknownEffect(
          Schema.Struct({
            decision: Schema.Struct({
              lines: Schema.Array(
                Schema.Struct({ occurrenceId: Schema.String.pipe(Schema.brand('PricedOccurrence')) }),
              ),
            }),
          }),
        )(pricing?.body)).decision.lines.map(({ occurrenceId }) => occurrenceId);
        // Each Quantity line is named by the occurrence identity the candidate gives it, the very one Pricing and the Cart use.
        expect(lineIds).toStrictEqual(pricedIds);
        expect(quantity?.body).toMatchObject({ candidate: { operation: 'PREPARE' }, subject: { kind: 'RETAIL' } });
        expect(verify?.body).toMatchObject({
          ownerEvidence: { quantity: { evidenceRef: expect.stringMatching(/^ccc:quantity:/u) } },
        });
        // A candidate that holds no choice asks neither Currency nor Payment Terms.
        expect(
          order(wire.calls).some((call) => call.includes('currency-resolution') || call.includes('payment-terms')),
        ).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.live(
    'stops the change at the Quantity owner that cannot answer: no later owner is asked and nothing is written',
    () =>
      Effect.gen(function* quantityStops() {
        const wire = yield* cartWire(owners({ evidence: { quantity: 'UNAVAILABLE' } }));
        const answer = yield* wire.send(addBody('first-hops-2'));
        expect(answer.status, answer.text).toBe(503);
        const asked = order(wire.calls);
        expect(asked.at(-1)).toBe('/reads/commerce-quantity-resolution');
        expect(asked.includes('/commerce-cart/actions/add-cart-item')).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.live('asks Availability for the quantity Catalog resulted in, never the one that was asked', () =>
    Effect.gen(function* resultingDemand() {
      const wire = yield* cartWire(owners({ evidence: { resulting: '5' } }));
      const answer = yield* wire.send(addBody('demand-1'));
      expect(answer.status, answer.text).toBe(200);
      const availability = wire.calls.find(({ pathname }) => pathname.endsWith('/reads/current-availability'));
      expect(availability?.body).toMatchObject({
        demand: [{ quantity: { amount: '5' } }],
        quantity: { amount: '5' },
      });
      // The Quantity owner judges the commercial rule over the value Catalog already prepared, never over the raw ask: a
      // physical normalization Catalog permits is not asked of Customer Context again (#1949, #1950).
      const quantity = wire.calls.find(({ pathname }) => pathname.endsWith('/reads/commerce-quantity-resolution'));
      expect(quantity?.body).toMatchObject({ lines: [{ requestedQuantity: '5' }] });
    }).pipe(Effect.scoped),
  );

  it.live(
    'translates the whole Selection of a held line, the Package Option included, for Assortment and Catalog',
    () =>
      Effect.gen(function* packaged() {
        const packageRef = ref(
          'commerce.catalog',
          'commerce.catalog.package-definition',
          '15000000-0000-4000-8000-000000000001',
        );
        const packagedCart = {
          ...openCart(3),
          occurrences: [
            {
              occurrenceId: lineId,
              requested: { amount: '2', unitRef },
              selection: {
                packageOption: { contentRevision: { resourceRef: packageRef, revision: 4 }, optionRef: packageRef },
                productRef,
                variantRef,
              },
            },
          ],
        };
        const wire = yield* cartWire(owners({ cart: packagedCart }));
        yield* wire.send({ channel: 'B2C', method: 'GET', path: `/carts/current?${queryOf}` });
        const catalog = wire.calls.find(({ pathname }) => pathname.endsWith('quantity-preparation'));
        const selection = { packageOption: { optionRef: { resourceId: packageRef.resourceId } } };
        expect(catalog?.body).toMatchObject({
          items: [
            { purpose: 'CART_VALIDATION', selection },
            { purpose: 'PRICING', selection },
          ],
        });
        const assortment = wire.calls.find(({ pathname }) => pathname.endsWith('/reads/issue-purchase-eligibility'));
        expect(assortment?.body).toMatchObject({
          selection: {
            packageOption: {
              contentRevision: { revision: '4' },
              packageOptionRef: { resourceId: packageRef.resourceId },
            },
            variantKind: 'ATOMIC',
          },
        });
      }).pipe(Effect.scoped),
  );

  describe('a Set candidate (#1953)', () => {
    const compositionRef = ref(
      'commerce.catalog',
      'commerce.catalog.set-composition',
      '16000000-0000-4000-8000-000000000001',
    );
    const setCart = {
      ...openCart(3),
      occurrences: [
        {
          occurrenceId: lineId,
          requested: { amount: '2', unitRef },
          selection: { productRef, setComposition: { resourceRef: compositionRef, revision: 2 }, variantRef },
        },
      ],
    };
    const readSet = (setComposition: NonNullable<EvidenceScript['setComposition']>) =>
      Effect.gen(function* readsSet() {
        const wire = yield* cartWire(owners({ cart: setCart, evidence: { setComposition } }));
        const answer = yield* wire.send({ channel: 'B2C', method: 'GET', path: `/carts/current?${queryOf}` });
        expect(answer.status, answer.text).toBe(200);
        return wire;
      });

    it.live('asks Catalog for the pinned components with the workload credential and states them to Assortment', () =>
      Effect.gen(function* composed() {
        const wire = yield* readSet('COMPOSED');
        const asked = order(wire.calls);
        const composition = wire.calls.find(({ pathname }) =>
          pathname.endsWith('/reads/assortment-set-composition-v1'),
        );
        expect(composition?.body).toMatchObject({
          request: {
            compositionRef: { resourceId: compositionRef.resourceId, tenantId },
            operation: 'OBSERVE',
            productRef: { tenantId },
            requestedRevision: 2,
            variantRef: { tenantId },
          },
        });
        // Catalog's answer is asked before Assortment decides, and the whole candidate then reaches the Cart.
        expect(asked.indexOf('/reads/assortment-set-composition-v1')).toBeLessThan(
          asked.indexOf('/reads/issue-purchase-eligibility'),
        );
        const assortment = wire.calls.find(({ pathname }) => pathname.endsWith('/reads/issue-purchase-eligibility'));
        expect(assortment?.body).toMatchObject({
          selection: { setCompositionRevision: { revision: '2' }, variantKind: 'SET' },
          setComposition: {
            requiredComponents: [
              { catalogSelection: { variantKind: 'ATOMIC' }, role: 'REQUIRED_COMPONENT' },
              { catalogSelection: { variantKind: 'ATOMIC' }, role: 'REQUIRED_COMPONENT' },
            ],
            setCompositionRevision: { revision: '2' },
          },
        });
        expect(asked.filter((call) => call === '/reads/verify-purchase-candidate')).toHaveLength(2);
        const audiences = audiencesOf(wire.delegations);
        expect(audiences.filter((entry) => entry === 'catalog:workload').length).toBeGreaterThanOrEqual(2);
        expect(audiences.some((entry) => entry === 'catalog:customer')).toBe(false);
      }).pipe(Effect.scoped),
    );

    for (const outcome of ['NOT_FOUND', 'ANOTHER_REVISION', 'DUPLICATE_COMPONENT', 'ANOTHER_TENANT'] as const) {
      it.live(
        `refuses a pinned composition that is ${outcome}: Assortment is never asked and nothing is verified`,
        () =>
          Effect.gen(function* refused() {
            const wire = yield* readSet(outcome);
            const asked = order(wire.calls);
            expect(asked.includes('/reads/assortment-set-composition-v1')).toBe(true);
            expect(asked.includes('/reads/issue-purchase-eligibility')).toBe(false);
            // Only the first read's verification of the READ context ran: the candidate itself was never verified.
            expect(asked.filter((call) => call === '/reads/verify-purchase-candidate')).toHaveLength(1);
          }).pipe(Effect.scoped),
      );
    }
  });

  describe('the terms the Cart holds (#898, #1955)', () => {
    const heldTerms = {
      result: {
        candidateRef: 'candidate',
        currencyCode: 'CZK',
        lines: [{ occurrenceId: lineId, publishedLineValue: { amount: '100', currencyCode: 'CZK' } }],
        monetaryBoundary: 'PRE_TAX',
        pricingNetCommercialTotal: { amount: '100', currencyCode: 'CZK' },
      },
      termsRef: `pricing:terms:${'b'.repeat(64)}`,
    };
    it.live('hands Pricing the terms the Cart holds as its previous terms, and the Cart never verifies them', () =>
      Effect.gen(function* previous() {
        const wire = yield* cartWire(owners({ cart: { ...openCart(3), heldTerms } }));
        const answer = yield* wire.send({ channel: 'B2C', method: 'GET', path: `/carts/current?${queryOf}` });
        expect(answer.status, answer.text).toBe(200);
        expect(pricingCall(wire.calls)?.body).toMatchObject({ previousTerms: heldTerms });
        // The Cart verifies the very decision that was priced: no earlier terms ride in its evidence.
        const verifying = wire.calls.filter(({ pathname }) => pathname.endsWith('/reads/verify-purchase-candidate'));
        expect(JSON.stringify(verifying.at(-1)?.body)).not.toContain('previousTerms');
        // The held terms are the Cart-to-edge hop's: the client reads none of them.
        expect(answer.text).not.toMatch(/heldTerms|previousTerms|candidateRef|pricingNetCommercialTotal/u);
      }).pipe(Effect.scoped),
    );

    it.live('states no previous terms to Pricing for a Cart that holds none', () =>
      Effect.gen(function* none() {
        const wire = yield* cartWire(owners({ cart: openCart(3) }));
        yield* wire.send({ channel: 'B2C', method: 'GET', path: `/carts/current?${queryOf}` });
        expect(pricingCall(wire.calls)).toBeDefined();
        expect(JSON.stringify(pricingCall(wire.calls)?.body)).not.toContain('previousTerms');
      }).pipe(Effect.scoped),
    );
  });

  it.live('gives two visitors two receipts of their own and never one visitor’s receipt to the other', () =>
    Effect.gen(function* twoVisitors() {
      const sealed = new Map<string, string>();
      const sealFor = (request: OwnerRequest) => {
        if (!request.pathname.endsWith('/reads/verify-purchase-candidate')) {
          return null;
        }
        const { scope } = Schema.decodeUnknownSync(HolderOfScopeSchema)(request.body);
        const holder = JSON.stringify(scope.holder);
        const receipt = `cart:candidate-receipt:${Buffer.from(holder).toString('base64url').slice(-40)}.${'k'.repeat(43)}`;
        sealed.set(holder, receipt);
        return json(200, { candidateReceipt: receipt, expiresAt: validUntil, status: 'VERIFIED' });
      };
      const visitor = (key: string, session: string) =>
        Effect.gen(function* oneVisitor() {
          const wire = yield* cartWire((request) => sealFor(request) ?? owners()(request));
          const answer = yield* wire.send(addBody(key, { ...guestHeaders, 'ontos-guest-session': session }));
          return { answer, receipt: actionReceiptOf(wire.calls) };
        });
      const first = yield* visitor('visitor-a', guestSessionRef);
      const second = yield* visitor('visitor-b', 'ccc:guest-session:18000000-0000-4000-8000-000000000002');
      expect(first.answer.status, first.answer.text).toBe(200);
      expect(second.answer.status, second.answer.text).toBe(200);
      expect(first.receipt).toBeDefined();
      expect(first.receipt).not.toBe(second.receipt);
      expect(new Set(sealed.values()).size).toBe(2);
    }).pipe(Effect.scoped),
  );

  it.live('goes through the whole composition again on a repeat of the same key, and asks for a receipt again', () =>
    Effect.gen(function* replay() {
      const wire = yield* cartWire(owners());
      const first = yield* wire.send(addBody('replay-1'));
      const repeat = yield* wire.send(addBody('replay-1'));
      expect(first.status, first.text).toBe(200);
      expect(repeat.status, repeat.text).toBe(200);
      const verifications = order(wire.calls).filter((call) => call === '/reads/verify-purchase-candidate');
      const actions = order(wire.calls).filter((call) => call === '/commerce-cart/actions/add-cart-item');
      // A repeat never skips a step: each send verifies the READ context of its first read and every owner of its
      // candidate again, and sends the Action once more under the same key.
      expect(verifications).toHaveLength(4);
      expect(actions).toHaveLength(2);
      const keys = wire.calls
        .filter(({ pathname }) => pathname.endsWith(path.addCartItem))
        .map(({ headers }) => headers?.['idempotency-key']);
      expect(keys).toStrictEqual(['replay-1', 'replay-1']);
    }).pipe(Effect.scoped),
  );

  it.live(
    'keeps every secret and owner reference out of the answer and the headers, on success, refusal and repeat',
    () =>
      Effect.gen(function* redacted() {
        const secrets = [
          'replay-secret-key',
          'portal-session-secret',
          'delegated',
          RECEIPT,
          'pricing:terms:',
          'assortment:purchase:',
          'availability:cart:',
        ];
        const check = (wire: { readonly headers: Readonly<Record<string, string>>; readonly text: string }) => {
          const seen = `${wire.text}\n${JSON.stringify(wire.headers)}`;
          for (const secret of secrets) {
            expect(seen, secret).not.toContain(secret);
          }
        };
        const ok = yield* cartWire(owners());
        check(yield* ok.send(addBody('replay-secret-key')));
        check(yield* ok.send(addBody('replay-secret-key')));
        const refused = yield* cartWire(owners({ evidence: { pricing: 'UNAVAILABLE' } }));
        check(yield* refused.send(addBody('replay-secret-key')));
        const rejected = yield* cartWire(owners({ evidence: { verify: 'REJECTED' } }));
        check(yield* rejected.send(addBody('replay-secret-key')));
      }).pipe(Effect.scoped),
  );

  it.live(
    'states the owner’s own CART_EXPIRED as the typed answer of the read, with no content and no ETag (#1977)',
    () =>
      Effect.gen(function* expired() {
        const wire = yield* cartWire(owners({ cart: { state: 'CART_EXPIRED' } }));
        const answer = yield* wire.send({ channel: 'B2C', method: 'GET', path: `/carts/current?${queryOf}` });
        expect(answer.status, answer.text).toBe(200);
        expect(JSON.parse(answer.text)).toStrictEqual({ state: 'CART_EXPIRED' });
      }).pipe(Effect.scoped),
  );

  it.live('answers the same for a Cart of another holder as for no Cart: the existence of one is never revealed', () =>
    Effect.gen(function* foreign() {
      const stranger = yield* cartWire(owners({ cart: { state: 'NO_OPEN_CART' } }));
      const none = yield* stranger.send({ channel: 'B2C', method: 'GET', path: `/carts/current?${queryOf}` });
      const held = yield* cartWire(owners({ cart: openCart(3) }));
      const mine = yield* held.send({ channel: 'B2C', method: 'GET', path: `/carts/current?${queryOf}` });
      expect(none.status).toBe(200);
      expect(JSON.parse(none.text)).toStrictEqual({ state: 'NO_OPEN_CART' });
      expect(mine.status).toBe(200);
      // The scope of every call states the caller's own holder, so a Cart of another holder is never asked for.
      for (const call of held.calls.filter(({ pathname }) => pathname.endsWith(path.currentCart))) {
        expect(call.body).toMatchObject({
          scope: { holder: { kind: 'PRINCIPAL', principalId } },
        });
      }
    }).pipe(Effect.scoped),
  );

  it.live('reads the Cart unverified when its owners cannot be verified, never with amounts it did not verify', () =>
    Effect.gen(function* unverified() {
      const wire = yield* cartWire(owners({ cart: openCart(3), evidence: { pricing: 'UNAVAILABLE' } }));
      const answer = yield* wire.send({ channel: 'B2C', method: 'GET', path: `/carts/current?${queryOf}` });
      expect(answer.status, answer.text).toBe(200);
      expect(JSON.parse(answer.text)).not.toHaveProperty('amounts');
      // Only the READ context of the first read was verified: no candidate with owner evidence was ever presented.
      expect(order(wire.calls).filter((call) => call === '/reads/verify-purchase-candidate')).toHaveLength(1);
    }).pipe(Effect.scoped),
  );
});

const correlationOf = (call: OwnerRequest) => call.headers?.['x-correlation-id'];

describe('the diagnostics of a Cart request (#1980, #1979)', () => {
  it.live('keeps one correlation behind every owner call of one request, and a new one for its repeat', () =>
    Effect.gen(function* correlated() {
      const wire = yield* cartWire(owners());
      const first = yield* wire.send(addBody('diagnostic-key-1'));
      const firstCalls = wire.calls.length;
      const repeat = yield* wire.send(addBody('diagnostic-key-1'));
      expect(first.status, first.text).toBe(200);
      expect(repeat.status, repeat.text).toBe(200);
      const [firstIds, repeatIds] = [wire.calls.slice(0, firstCalls), wire.calls.slice(firstCalls)].map(
        (calls) => new Set(calls.map(correlationOf)),
      );
      // One effect, one correlation across Customer Context, every owner and the Cart; the repeat is a request of its own
      // (the Action's own invocation is the second identity the Cart records), and neither is ever the key or a secret.
      expect(firstIds?.size).toBe(1);
      expect(repeatIds?.size).toBe(1);
      expect([...(firstIds ?? [])][0]).not.toBe([...(repeatIds ?? [])][0]);
      for (const id of [...(firstIds ?? []), ...(repeatIds ?? [])]) {
        expect(id).not.toContain('diagnostic-key-1');
        expect(id).not.toContain('portal-session-secret');
      }
      expect(first.headers['x-correlation-id']).toBe([...(firstIds ?? [])][0]);
    }).pipe(Effect.scoped),
  );

  it.live('sends the owners no token, session, key or voucher in a place they would log it', () =>
    Effect.gen(function* quiet() {
      const wire = yield* cartWire(owners({ cart: openCart(3) }));
      yield* wire.send({
        body: { kind: 'SET_CART_VOUCHER', voucherId: '44444444-4444-4444-8444-444444444444' },
        channel: 'B2C',
        headers: { 'idempotency-key': 'diagnostic-key-2', 'if-match': '"3"' },
        method: 'POST',
        path: `/carts/current/choices?${queryOf}`,
      });
      for (const call of wire.calls) {
        // Only the Idempotency-Key of the Action itself travels, and only as the header it is declared as.
        const headers = JSON.stringify({ ...call.headers, 'idempotency-key': null });
        expect(headers).not.toContain('portal-session-secret');
        expect(headers).not.toContain('diagnostic-key-2');
        expect(JSON.stringify(call.pathname)).not.toContain('4444');
      }
    }).pipe(Effect.scoped),
  );
});

describe('POST /storefront/v1/carts/current/choices', () => {
  const choicePath = `/carts/current/choices?${queryOf}`;
  const choiceAction = `${ownerBase.cart}/commerce-cart/actions/change-cart-choice`;
  const voucherId = '44444444-4444-4444-8444-444444444444';
  type CartWireOf = Effect.Success<ReturnType<typeof cartWire>>;
  const send = (wire: CartWireOf, body: Schema.Json, headers: Record<string, string | null> = {}) =>
    wire.send({
      body,
      channel: 'B2C',
      headers: { 'idempotency-key': 'choice-1', 'if-match': '"3"', ...headers },
      method: 'POST',
      path: choicePath,
    });

  it.live(
    'sets a Voucher choice through the same composition: owners first, then the Cart verifies, then the Action',
    () =>
      Effect.gen(function* setsVoucher() {
        // A Guest's: a signed-in customer's own Voucher choice is the operator switch's (see below).
        const wire = yield* cartWire(owners({ cart: openCart(3) }));
        const answer = yield* send(wire, { kind: 'SET_CART_VOUCHER', voucherId }, guestHeaders);
        expect(answer.status, answer.text).toBe(200);
        expect(answer.etag).toBe('"4"');
        // A candidate that holds a Voucher is priced for its goods, TAX states the GROSS basis of those terms, and Pricing is
        // asked again with the Voucher and that evidence; TAX's Tax is then asked for the terms that carry the discount.
        expect(order(wire.calls).slice(-11)).toStrictEqual([
          '/reads/quantity-preparation',
          '/reads/commerce-quantity-resolution',
          '/reads/issue-purchase-eligibility',
          '/reads/current-availability',
          '/reads/purchase-currency-resolution',
          '/reads/purchase-purpose-pricing',
          '/reads/purchase-purpose-gross-basis',
          '/reads/purchase-purpose-pricing',
          '/reads/purchase-purpose-tax',
          '/reads/verify-purchase-candidate',
          '/commerce-cart/actions/change-cart-choice',
        ]);
        const action = wire.calls.find(({ pathname }) => pathname === choiceAction);
        expect(action?.body).toMatchObject({
          base: { kind: 'OPEN_CART', revision: 3 },
          candidateReceipt: RECEIPT,
          choice: { kind: 'SET_CART_VOUCHER', voucherId },
        });
        // Pricing is asked with the Voucher choice the candidate holds, and with none that the caller did not state.
        const [goods, withVoucher] = wire.calls.filter(({ pathname }) =>
          pathname.endsWith('/reads/purchase-purpose-pricing'),
        );
        expect(goods?.body).not.toHaveProperty('decision.voucherChoices');
        expect(goods?.body).not.toHaveProperty('grossBasis');
        expect(withVoucher?.body).toMatchObject({
          decision: { voucherChoices: { cartVoucherId: voucherId, product: [] } },
        });
      }).pipe(Effect.scoped),
  );

  describe('hands TAX’s GROSS basis to Pricing for a held Voucher (PO decision H4, #1957, #894, #1808)', () => {
    it.live(
      'asks TAX with the request of its Tax for the goods’ terms and puts TAX’s evidence on the second Pricing hop',
      () =>
        Effect.gen(function* handsEvidence() {
          const wire = yield* cartWire(owners({ cart: openCart(3) }));
          const answer = yield* send(wire, { kind: 'SET_CART_VOUCHER', voucherId }, guestHeaders);
          expect(answer.status, answer.text).toBe(200);
          const [gross] = grossCalls(wire.calls);
          const [goods, withVoucher] = pricingCalls(wire.calls);
          const tax = wire.calls.find(({ pathname }) => pathname.endsWith('/reads/purchase-purpose-tax'));
          // The very request of TAX's Tax, for the terms Pricing issued for the goods.
          expect(gross?.body).toMatchObject({ pricing: { termsRef: `pricing:terms:${'a'.repeat(64)}` } });
          expect(taxInput(gross)).toEqual(taxInput(tax));
          expect(goods?.body).not.toHaveProperty('previousTerms');
          // TAX's own NET, Tax and GROSS of every line and its reference, for the candidate and no other.
          expect(withVoucher?.body).toMatchObject({
            grossBasis: {
              evidenceRef: GROSS_BASIS_EVIDENCE_REF,
              lines: [{ amount: '121', netAmount: '100', taxAmount: '21' }],
              validUntil: '2026-12-21T08:05:00.000Z',
            },
          });
          // The Cart verifies the very request that was priced with the evidence, and TAX's Tax is of those terms.
          const verification = wire.calls.filter(({ pathname }) =>
            pathname.endsWith('/reads/verify-purchase-candidate'),
          );
          expect(verification.at(-1)?.body).toMatchObject({
            ownerEvidence: { pricing: { grossBasis: { evidenceRef: GROSS_BASIS_EVIDENCE_REF } } },
          });
        }).pipe(Effect.scoped),
    );

    it.live('asks again for every Voucher evaluation and never for a candidate without a Voucher', () =>
      Effect.gen(function* repeats() {
        const wire = yield* cartWire(owners({ cart: openCart(3) }));
        yield* send(wire, { kind: 'SET_CART_VOUCHER', voucherId }, guestHeaders);
        yield* send(wire, { kind: 'SET_CART_VOUCHER', voucherId }, { ...guestHeaders, 'idempotency-key': 'choice-2' });
        expect(grossCalls(wire.calls)).toHaveLength(2);
        const plain = yield* cartWire(owners({ cart: openCart(3) }));
        yield* send(plain, { kind: 'CLEAR_CART_VOUCHER' }, guestHeaders);
        expect(grossCalls(plain.calls)).toHaveLength(0);
        expect(pricingCalls(plain.calls)).toHaveLength(1);
      }).pipe(Effect.scoped),
    );

    it.live('sends no evidence when TAX states no GROSS basis, and one for another candidate is never handed on', () =>
      Effect.gen(function* sendsNone() {
        for (const grossBasis of ['NET_BASIS_APPLIES', 'MISSING_FACT', 'OTHER_CANDIDATE'] as const) {
          const wire = yield* cartWire(owners({ cart: openCart(3), evidence: { grossBasis } }));
          const answer = yield* send(wire, { kind: 'SET_CART_VOUCHER', voucherId }, guestHeaders);
          expect(answer.status, `${grossBasis}: ${answer.text}`).toBe(200);
          expect(pricingCalls(wire.calls).at(-1)?.body, grossBasis).not.toHaveProperty('grossBasis');
        }
      }).pipe(Effect.scoped),
    );

    it.live(
      'ends the composition as unavailable when TAX cannot state the basis, never pricing the Voucher as no discount',
      () =>
        Effect.gen(function* stopsWithoutBasis() {
          const wire = yield* cartWire(owners({ cart: openCart(3), evidence: { grossBasis: 'UNAVAILABLE' } }));
          const answer = yield* send(wire, { kind: 'SET_CART_VOUCHER', voucherId }, guestHeaders);
          expect(answer.status, answer.text).toBe(503);
          expect(pricingCalls(wire.calls)).toHaveLength(1);
          expect(order(wire.calls).includes('/reads/purchase-purpose-tax')).toBe(false);
          expect(order(wire.calls).includes('/commerce-cart/actions/change-cart-choice')).toBe(false);
        }).pipe(Effect.scoped),
    );
  });

  it.live('names a held line by its id and a Payment Term by the Payment owner’s reference', () =>
    Effect.gen(function* mapsChoices() {
      const wire = yield* cartWire(owners({ cart: openCart(3) }));
      const product = yield* send(
        wire,
        { kind: 'SET_PRODUCT_VOUCHER', lineId, voucherId },
        { ...guestHeaders, 'idempotency-key': 'choice-2' },
      );
      const term = yield* send(
        wire,
        { kind: 'SET_PAYMENT_TERM', paymentTermId: voucherId },
        { 'idempotency-key': 'choice-3' },
      );
      expect(product.status, product.text).toBe(200);
      expect(term.status, term.text).toBe(200);
      // A candidate that holds a Payment Term has its Currency and its Payment Term resolved by Customer Context, and the Cart
      // is handed both references; the Payment Term is asked with the choice the candidate holds.
      const termAsked = wire.calls.filter(({ pathname }) => pathname.endsWith('/reads/payment-terms-resolution'));
      expect(termAsked).toHaveLength(1);
      expect(termAsked[0]?.body).toMatchObject({
        candidate: { operation: 'PREPARE' },
        explicitChoice: { resourceId: voucherId },
      });
      const verifications = wire.calls.filter(({ pathname }) => pathname.endsWith('/reads/verify-purchase-candidate'));
      expect(verifications.at(-1)?.body).toMatchObject({
        ownerEvidence: {
          currency: { evidenceRef: expect.stringMatching(/^ccc:currency:/u) },
          paymentTerms: { evidenceRef: expect.stringMatching(/^ccc:payment-terms:/u) },
        },
      });
      const [first, second] = wire.calls.filter(({ pathname }) => pathname === choiceAction).map(({ body }) => body);
      expect(first).toMatchObject({ choice: { kind: 'SET_PRODUCT_VOUCHER', occurrenceId: lineId, voucherId } });
      expect(second).toMatchObject({
        choice: {
          kind: 'SET_PAYMENT_TERM',
          paymentTermRef: { moduleId: 'payment.term-catalog', resourceId: voucherId, tenantId },
        },
      });
    }).pipe(Effect.scoped),
  );

  it.live(
    'refuses a typed code as no Voucher identity, and a choice of a line the Cart does not hold, writing nothing',
    () =>
      Effect.gen(function* refusesCode() {
        const wire = yield* cartWire(owners({ cart: openCart(3) }));
        const typed = yield* send(wire, { kind: 'SET_CART_VOUCHER', voucherId: 'SPRING-2027' });
        expect(typed.status).toBeGreaterThanOrEqual(400);
        const foreign = yield* send(
          wire,
          { kind: 'SET_PRODUCT_VOUCHER', lineId: '14000000-0000-4000-8000-0000000000ff', voucherId },
          { 'idempotency-key': 'choice-4' },
        );
        expect(foreign.status, foreign.text).toBe(412);
        expect(order(wire.calls).includes('/commerce-cart/actions/change-cart-choice')).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.live(
    'says a held Voucher whose discount basis Pricing does not hold is not verifiable yet, as a typed refusal and not an opaque 422 (#1957, #1808)',
    () =>
      Effect.gen(function* basisMissing() {
        const wire = yield* cartWire(owners({ cart: openCart(3), evidence: { pricing: 'BASIS_MISSING' } }));
        const answer = yield* send(
          wire,
          { kind: 'SET_CART_VOUCHER', voucherId },
          { ...guestHeaders, 'idempotency-key': 'choice-basis' },
        );
        expect(answer.status, answer.text).toBe(422);
        expect(answer.text).toContain('ACTION_INVALID_INPUT');
        expect(answer.text).toContain('VOUCHER_BASIS_MISSING');
        expect(order(wire.calls).includes('/commerce-cart/actions/change-cart-choice')).toBe(false);
        // Pricing that has no price at all stays the opaque refusal it was: only the missing basis is named.
        const plain = yield* cartWire(owners({ cart: openCart(3), evidence: { pricing: 'NOT_PRICED' } }));
        const unnamed = yield* send(
          plain,
          { kind: 'SET_CART_VOUCHER', voucherId },
          { ...guestHeaders, 'idempotency-key': 'choice-plain' },
        );
        expect(unnamed.text).not.toContain('VOUCHER_BASIS_MISSING');
      }).pipe(Effect.scoped),
  );

  it.live('needs the revision it changes, and stops with the owner that cannot cover the candidate', () =>
    Effect.gen(function* needsRevision() {
      const wire = yield* cartWire(owners({ cart: openCart(3), evidence: { pricing: 'UNAVAILABLE' } }));
      const keyless = yield* send(wire, { kind: 'CLEAR_CART_VOUCHER' }, { 'if-match': null });
      expect(keyless.status, keyless.text).toBe(428);
      const stopped = yield* send(wire, { kind: 'CLEAR_CART_VOUCHER' }, { 'idempotency-key': 'choice-5' });
      expect(stopped.status, stopped.text).toBe(503);
      expect(order(wire.calls).includes('/commerce-cart/actions/change-cart-choice')).toBe(false);
    }).pipe(Effect.scoped),
  );
});

const codeAsked = (calls: readonly OwnerRequest[]) =>
  calls.filter(({ pathname }) => pathname === path.resolveVoucherCode);

describe('POST /storefront/v1/carts/current/choices with a typed Voucher Code (#1957)', () => {
  const choicePath = `/carts/current/choices?${queryOf}`;
  const choiceAction = `${ownerBase.cart}/commerce-cart/actions/change-cart-choice`;
  const typedCode = 'SPRING-2027-SECRET';
  type CartWireOf = Effect.Success<ReturnType<typeof cartWire>>;
  const enter = (wire: CartWireOf, target: Schema.Json, headers?: Record<string, string | null>, key = 'code-1') =>
    wire.send({
      body: { kind: 'ENTER_VOUCHER_CODE', target, voucherCode: typedCode },
      channel: 'B2C',
      headers: { 'idempotency-key': key, 'if-match': '"3"', ...(headers ?? guestHeaders) },
      method: 'POST',
      path: choicePath,
    });

  it.live('identifies the Voucher for the exact target with the context of the visitor, then holds the identity', () =>
    Effect.gen(function* holdsIdentity() {
      const wire = yield* cartWire(owners({ cart: openCart(3) }));
      const answer = yield* enter(wire, { kind: 'CART' });
      expect(answer.status, answer.text).toBe(200);
      expect(answer.etag).toBe('"4"');
      const [asked] = codeAsked(wire.calls);
      expect(asked?.body).toMatchObject({
        claim: { operation: 'READ', purpose: 'PURCHASE', scope: { holder: { kind: 'GUEST' } } },
        contextRef: expect.stringMatching(/^ccc:purchase:READ-/u),
        target: { kind: 'CART' },
        voucherCode: typedCode,
      });
      // The context is the one Customer Context issued for the very digest the claim states.
      const issuedDigests = wire.calls
        .filter(({ pathname }) => pathname === path.issueContext)
        .map(({ body }) => decodeBody(body).candidateDigest);
      expect(issuedDigests).toContain(decodeAskedVoucherCode(asked?.body).claim.candidateDigest);
      expect(wire.calls.filter(({ pathname }) => pathname === choiceAction).map(({ body }) => body)).toMatchObject([
        {
          base: { kind: 'OPEN_CART', revision: 3 },
          choice: { kind: 'SET_CART_VOUCHER', voucherId: scriptedVoucherId },
        },
      ]);
      // Pricing is asked with the identity the candidate holds; the code reaches no owner but Promotion.
      expect(voucherPricingCall(wire.calls)?.body).toMatchObject({
        decision: { voucherChoices: { cartVoucherId: scriptedVoucherId, product: [] } },
      });
      const withCode = wire.calls.filter(({ body }) => JSON.stringify(body ?? null).includes(typedCode));
      expect(withCode.map(({ pathname }) => pathname)).toStrictEqual([path.resolveVoucherCode]);
      expect(answer.text).not.toContain(typedCode);
      expect(JSON.stringify(wire.delegations)).not.toContain(typedCode);
    }).pipe(Effect.scoped),
  );

  it.live(
    'states the held occurrence of a Product Voucher and sets its slot, and the Shipping slot for a Shipping code',
    () =>
      Effect.gen(function* statesTargets() {
        const wire = yield* cartWire(owners({ cart: openCart(3) }));
        const product = yield* enter(wire, { kind: 'PRODUCT', lineId }, undefined, 'code-2');
        const shipping = yield* enter(wire, { kind: 'SHIPPING' }, undefined, 'code-3');
        expect(product.status, product.text).toBe(200);
        expect(shipping.status, shipping.text).toBe(200);
        const [first, second] = codeAsked(wire.calls);
        expect(first?.body).toMatchObject({
          target: { kind: 'PRODUCT', occurrence: { occurrenceId: lineId, selection: { productRef, variantRef } } },
        });
        expect(second?.body).toMatchObject({ target: { kind: 'SHIPPING' } });
        const actions = wire.calls.filter(({ pathname }) => pathname === choiceAction).map(({ body }) => body);
        expect(actions[0]).toMatchObject({
          choice: { kind: 'SET_PRODUCT_VOUCHER', occurrenceId: lineId, voucherId: scriptedVoucherId },
        });
        expect(actions[1]).toMatchObject({ choice: { kind: 'SET_SHIPPING_VOUCHER', voucherId: scriptedVoucherId } });
      }).pipe(Effect.scoped),
  );

  it.live('rejects a resolved Voucher from another tenant, candidate or target without changing the Cart', () =>
    Effect.gen(function* wrongResolution() {
      const voucherRef = ref('commerce.promotion', 'commerce.promotion.voucher', scriptedVoucherId);
      for (const mismatch of [
        { target: { kind: 'SHIPPING' } },
        { candidateDigest: 'a'.repeat(64) },
        { voucherRef: { ...voucherRef, tenantId: '00000000-0000-4000-8000-000000000099' } },
      ]) {
        const wire = yield* cartWire(
          owners({
            cart: openCart(3),
            promotion: { resolvedAt: instant, status: 'RESOLVED', target: { kind: 'CART' }, voucherRef, ...mismatch },
          }),
        );
        const refused = yield* enter(wire, { kind: 'CART' });
        expect(refused.status, Object.keys(mismatch).join(', ')).toBe(500);
        expect(JSON.parse(refused.text)).toMatchObject({ code: 'INTERNAL_ERROR' });
        expect(refused.text).not.toContain(typedCode);
        expect(refused.text).not.toContain(scriptedVoucherId);
        expect(wire.calls.some(({ pathname }) => pathname === choiceAction)).toBe(false);
      }
    }).pipe(Effect.scoped),
  );

  it.live('refuses a code Promotion does not accept for the target alike, naming no code and no existence', () =>
    Effect.gen(function* refusesAlike() {
      const answers = [];
      for (const promotion of [{ status: 'INVALID_CODE' }, { status: 'NOT_APPLICABLE_TO_TARGET' }]) {
        const wire = yield* cartWire(owners({ cart: openCart(3), promotion }));
        const refused = yield* enter(wire, { kind: 'CART' });
        expect(order(wire.calls).includes('/commerce-cart/actions/change-cart-choice')).toBe(false);
        expect(order(wire.calls).includes('/reads/purchase-purpose-pricing')).toBe(false);
        expect(refused.text).not.toContain(typedCode);
        const { correlationId: _correlation, ...stated } = yield* Schema.decodeUnknownEffect(
          Schema.Record(Schema.String, Schema.Json),
        )(JSON.parse(refused.text));
        answers.push({ stated, status: refused.status, text: refused.text });
      }
      expect(answers[0]?.status).toBe(422);
      expect(answers[0]?.stated).toMatchObject({ code: 'ACTION_INVALID_INPUT', status: 422 });
      // An unknown code and a usable code that does not serve the target cannot be told apart.
      expect(answers[1]?.status).toBe(answers[0]?.status);
      expect(answers[1]?.stated).toStrictEqual(answers[0]?.stated);
    }).pipe(Effect.scoped),
  );

  it.live('stops with an owner that cannot answer, retryably, and with a context it may not use, writing nothing', () =>
    Effect.gen(function* stopsClosed() {
      const unavailable = yield* cartWire(
        owners({
          cart: openCart(3),
          promotion: { reason: 'PROMOTION_UNVERIFIABLE', retryable: true, status: 'UNAVAILABLE' },
        }),
      );
      const stopped = yield* enter(unavailable, { kind: 'CART' });
      expect(stopped.status, stopped.text).toBe(503);
      expect(JSON.parse(stopped.text)).toMatchObject({ code: 'ACTION_SERVICE_UNAVAILABLE', retryable: true });
      const rejected = yield* cartWire(
        owners({ cart: openCart(3), promotion: { reason: 'CONTEXT_NOT_AUTHORIZED', status: 'REJECTED' } }),
      );
      const forbidden = yield* enter(rejected, { kind: 'CART' });
      expect(forbidden.status, forbidden.text).toBe(403);
      for (const wire of [unavailable, rejected]) {
        expect(order(wire.calls).includes('/commerce-cart/actions/change-cart-choice')).toBe(false);
      }
      expect(`${stopped.text}${forbidden.text}`).not.toContain(typedCode);
    }).pipe(Effect.scoped),
  );

  it.live('refuses a line the Cart does not hold as the visitor’s stale view, asking Promotion nothing', () =>
    Effect.gen(function* staleLine() {
      const wire = yield* cartWire(owners({ cart: openCart(3) }));
      const stale = yield* enter(wire, { kind: 'PRODUCT', lineId: '14000000-0000-4000-8000-0000000000ff' });
      expect(stale.status, stale.text).toBe(412);
      expect(codeAsked(wire.calls)).toHaveLength(0);
    }).pipe(Effect.scoped),
  );

  it.live('does not admit a signed-in customer’s typed code (H1): refused before any owner is asked', () =>
    Effect.gen(function* signedIn() {
      const wire = yield* cartWire(owners({ cart: openCart(3) }));
      const refused = yield* enter(wire, { kind: 'CART' }, {});
      expect(refused.status, refused.text).toBe(403);
      expect(JSON.parse(refused.text)).toMatchObject({ code: 'ACTION_PERMISSION_DENIED' });
      expect(codeAsked(wire.calls)).toHaveLength(0);
      expect(order(wire.calls).includes('/reads/issue-purchase-purpose-context')).toBe(false);
      expect(refused.text).not.toContain(typedCode);
    }).pipe(Effect.scoped),
  );

  it.live('needs the revision it changes, like every held choice', () =>
    Effect.gen(function* needsRevision() {
      const wire = yield* cartWire(owners({ cart: openCart(3) }));
      const keyless = yield* enter(wire, { kind: 'CART' }, { ...guestHeaders, 'if-match': null });
      expect(keyless.status, keyless.text).toBe(428);
      expect(codeAsked(wire.calls)).toHaveLength(0);
    }).pipe(Effect.scoped),
  );
});

describe('a signed-in customer’s Voucher choice (E29, #1957, behind the operator switch)', () => {
  const choicePath = `/carts/current/choices?${queryOf}`;
  const choiceAction = `${ownerBase.cart}/commerce-cart/actions/change-cart-choice`;
  const SWITCH = 'ONTOS_STOREFRONT_SIGNED_IN_VOUCHERS';
  const voucherId = '44444444-4444-4444-8444-444444444444';
  const withSwitch = (script: Owners, value?: string) =>
    makeWire(makeCommerceStorefrontApiApiRuntime, script, {
      environment: value === undefined ? {} : { [SWITCH]: value },
      holder: cartClient,
    });
  type SwitchWire = Effect.Success<ReturnType<typeof withSwitch>>;
  const setChoice = (wire: SwitchWire, body: Schema.Json, headers: Record<string, string | null> = {}) =>
    wire.send({
      body,
      channel: 'B2C',
      headers: { 'idempotency-key': 'switch-1', 'if-match': '"3"', ...headers },
      method: 'POST',
      path: choicePath,
    });
  const promotionCalls = (wire: SwitchWire) =>
    order(wire.calls).filter((entry) => entry === '/reads/admit-purchase-candidate' || entry.includes('voucher'));
  const decisionHops = new Set([
    '/reads/quantity-preparation',
    '/reads/commerce-quantity-resolution',
    '/reads/issue-purchase-eligibility',
    '/reads/current-availability',
    '/reads/purchase-purpose-pricing',
    '/reads/purchase-purpose-tax',
    '/commerce-cart/actions/change-cart-choice',
  ]);

  for (const value of [undefined, 'false']) {
    it.live(
      `refuses a signed-in direct Voucher choice before any owner decides while the switch is ${value ?? 'unset'}`,
      () =>
        Effect.gen(function* off() {
          const wire = yield* withSwitch(owners({ cart: openCart(3) }), value);
          for (const body of [
            { kind: 'SET_CART_VOUCHER', voucherId },
            { kind: 'SET_PRODUCT_VOUCHER', lineId, voucherId },
            { kind: 'SET_SHIPPING_VOUCHER', voucherId },
          ] as const) {
            const refused = yield* setChoice(wire, body);
            expect(refused.status, refused.text).toBe(403);
            expect(JSON.parse(refused.text)).toMatchObject({ code: 'ACTION_PERMISSION_DENIED' });
          }
          expect(order(wire.calls).filter((entry) => decisionHops.has(entry))).toStrictEqual([]);
          // No admission or confirmation is asked of Promotion, and the customer's credential never reaches it.
          expect(wire.calls.some(({ pathname }) => pathname.startsWith(ownerBase.promotion))).toBe(false);
          expect(audiencesOf(wire.delegations).filter((entry) => entry.startsWith('promotion:'))).toStrictEqual([]);
        }).pipe(Effect.scoped),
    );
  }

  it.live('fails closed on a switch that is not a boolean: no Voucher choice of a customer is asked', () =>
    Effect.gen(function* invalid() {
      const wire = yield* withSwitch(owners({ cart: openCart(3) }), 'maybe');
      const refused = yield* setChoice(wire, { kind: 'SET_CART_VOUCHER', voucherId });
      expect(refused.status, refused.text).toBe(503);
      expect(order(wire.calls).filter((entry) => decisionHops.has(entry))).toStrictEqual([]);
      // A Guest never reads the switch.
      const guest = yield* setChoice(wire, { kind: 'SET_CART_VOUCHER', voucherId }, guestHeaders);
      expect(guest.status, guest.text).toBe(200);
    }).pipe(Effect.scoped),
  );

  it.live(
    'routes a signed-in direct choice through the customer’s own entry, then the workload’s confirmation, before Pricing',
    () =>
      Effect.gen(function* on() {
        const wire = yield* withSwitch(owners({ cart: openCart(3) }), 'true');
        const answer = yield* setChoice(wire, { kind: 'SET_CART_VOUCHER', voucherId });
        expect(answer.status, answer.text).toBe(200);
        const asked = order(wire.calls);
        const admit = wire.calls.findIndex(
          ({ pathname }) => pathname === `${ownerBase.promotion}/reads/admit-purchase-candidate`,
        );
        const confirm = asked.indexOf('/reads/confirm-voucher-choices');
        const pricing = asked.indexOf('/reads/purchase-purpose-pricing');
        expect(admit).toBeGreaterThan(-1);
        expect(confirm).toBeGreaterThan(admit);
        expect(pricing).toBeGreaterThan(confirm);
        // The customer's own credential enters the candidate at Promotion; the workload's confirms and no more.
        const audiences = audiencesOf(wire.delegations);
        expect(audiences.filter((entry) => entry === 'promotion:customer')).toHaveLength(1);
        expect(audiences.filter((entry) => entry === 'promotion:workload')).toHaveLength(1);
        const entered = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ candidateDigest: Schema.String, contextRef: Schema.String }),
        )(
          wire.calls.find(({ pathname }) => pathname === `${ownerBase.promotion}/reads/admit-purchase-candidate`)?.body,
        );
        const confirmed = wire.calls.find(
          ({ pathname }) => pathname === `${ownerBase.promotion}/reads/confirm-voucher-choices`,
        );
        expect(entered.candidateDigest).toMatch(/^[0-9a-f]{64}$/u);
        // The confirmation states the very candidate and the very choices Pricing is then asked about, and no code.
        expect(confirmed?.body).toMatchObject({
          claim: { candidateDigest: entered.candidateDigest, purpose: 'PURCHASE' },
          contextRef: entered.contextRef,
          voucherChoices: { cartVoucherId: voucherId, product: [] },
        });
        expect(voucherPricingCall(wire.calls)?.body).toMatchObject({
          decision: { voucherChoices: { cartVoucherId: voucherId, product: [] } },
        });
        expect(wire.calls.filter(({ pathname }) => pathname === choiceAction)).toHaveLength(1);
      }).pipe(Effect.scoped),
  );

  it.live('asks Promotion nothing for a Guest or for a signed-in candidate that holds no choice, switch on', () =>
    Effect.gen(function* untouched() {
      const guest = yield* withSwitch(owners({ cart: openCart(3) }), 'true');
      expect((yield* setChoice(guest, { kind: 'SET_CART_VOUCHER', voucherId }, guestHeaders)).status).toBe(200);
      expect(guest.calls.some(({ pathname }) => pathname.includes('/reads/confirm-voucher-choices'))).toBe(false);
      expect(
        guest.calls.some(
          ({ pathname }) =>
            pathname.startsWith(ownerBase.promotion) && pathname.endsWith('/reads/admit-purchase-candidate'),
        ),
      ).toBe(false);
      const free = yield* withSwitch(owners({ cart: openCart(3) }), 'true');
      expect((yield* free.send(addBody('free-1'))).status).toBe(200);
      expect(free.calls.some(({ pathname }) => pathname.startsWith(ownerBase.promotion))).toBe(false);
      expect(audiencesOf(free.delegations).filter((entry) => entry.startsWith('promotion:'))).toStrictEqual([]);
    }).pipe(Effect.scoped),
  );

  it.live(
    'stops before Pricing when Promotion does not admit the customer’s entry or does not confirm the choices',
    () =>
      Effect.gen(function* notConfirmed() {
        for (const script of [
          { evidence: { admission: { promotion: 'REFUSED' } } },
          { evidence: { admission: { promotion: 'UNAVAILABLE' } } },
          { evidence: { confirmation: 'REJECTED' } },
          { evidence: { confirmation: 'UNAVAILABLE' } },
        ] as const) {
          const wire = yield* withSwitch(owners({ cart: openCart(3), ...script }), 'true');
          const refused = yield* setChoice(wire, { kind: 'SET_CART_VOUCHER', voucherId });
          expect(refused.status, refused.text).toBeGreaterThanOrEqual(400);
          const asked = order(wire.calls);
          expect(asked.includes('/reads/purchase-purpose-pricing')).toBe(false);
          expect(asked.includes('/commerce-cart/actions/change-cart-choice')).toBe(false);
          // A refused entry is never followed by the workload's confirmation.
          if ('admission' in script.evidence) {
            expect(asked.includes('/reads/confirm-voucher-choices')).toBe(false);
          }
        }
      }).pipe(Effect.scoped),
  );

  it.live('makes no workload call when the customer session is unusable, switch on', () =>
    Effect.gen(function* invalidSession() {
      const wire = yield* withSwitch(owners({ cart: openCart(3) }), 'true');
      const answer = yield* setChoice(
        wire,
        { kind: 'SET_CART_VOUCHER', voucherId },
        { 'ontos-customer-session': 'some-other-cookie=1' },
      );
      expect(answer.status, answer.text).toBe(401);
      expect(wire.calls).toStrictEqual([]);
      expect(audiencesOf(wire.delegations).filter((entry) => entry.startsWith('promotion:'))).toStrictEqual([]);
    }).pipe(Effect.scoped),
  );

  it.live(
    'enters a typed code of a signed-in customer at Promotion with their own credential before the workload resolves it',
    () =>
      Effect.gen(function* typed() {
        const wire = yield* withSwitch(owners({ cart: openCart(3) }), 'true');
        const answer = yield* wire.send({
          body: { kind: 'ENTER_VOUCHER_CODE', target: { kind: 'CART' }, voucherCode: 'SPRING-2027-SECRET' },
          channel: 'B2C',
          headers: { 'idempotency-key': 'typed-1', 'if-match': '"3"' },
          method: 'POST',
          path: choicePath,
        });
        expect(answer.status, answer.text).toBe(200);
        const asked = order(wire.calls);
        const firstAdmit = wire.calls.findIndex(
          ({ pathname }) => pathname === `${ownerBase.promotion}/reads/admit-purchase-candidate`,
        );
        const resolve = asked.indexOf('/reads/resolve-voucher-code');
        expect(firstAdmit).toBeGreaterThan(-1);
        expect(resolve).toBeGreaterThan(firstAdmit);
        expect(asked.indexOf('/reads/confirm-voucher-choices')).toBeGreaterThan(resolve);
        expect(asked.indexOf('/reads/purchase-purpose-pricing')).toBeGreaterThan(
          asked.indexOf('/reads/confirm-voucher-choices'),
        );
        // The code reaches Promotion's resolution alone, and the customer's credential reaches Promotion only to enter.
        const withCode = wire.calls.filter(({ body }) => JSON.stringify(body ?? null).includes('SPRING-2027-SECRET'));
        expect(withCode.map(({ pathname }) => pathname)).toStrictEqual([path.resolveVoucherCode]);
        expect(answer.text).not.toContain('SPRING-2027-SECRET');
        expect(promotionCalls(wire).length).toBeGreaterThan(0);
      }).pipe(Effect.scoped),
  );

  it.live('stops a signed-in typed code whose entry Promotion declines, asking no code resolution', () =>
    Effect.gen(function* declined() {
      const wire = yield* withSwitch(
        owners({ cart: openCart(3), evidence: { admission: { promotion: 'REFUSED' } } }),
        'true',
      );
      const answer = yield* wire.send({
        body: { kind: 'ENTER_VOUCHER_CODE', target: { kind: 'CART' }, voucherCode: 'SPRING-2027-SECRET' },
        channel: 'B2C',
        headers: { 'idempotency-key': 'typed-2', 'if-match': '"3"' },
        method: 'POST',
        path: choicePath,
      });
      expect(answer.status, answer.text).toBe(403);
      expect(order(wire.calls).includes('/reads/resolve-voucher-code')).toBe(false);
      expect(answer.text).not.toContain('SPRING-2027-SECRET');
    }).pipe(Effect.scoped),
  );
});

describe('GET /storefront/v1/carts/current/checkout-entry', () => {
  const entryPath = `/carts/current/checkout-entry?${queryOf}`;
  const termsRef = `pricing:terms:${'a'.repeat(64)}`;
  const priced = {
    ...openCart(3),
    amounts: { currencyCode: 'CZK', lines: [{ amount: '100', occurrenceId: lineId }], termsRef, total: '100' },
  };
  const enter = (script: Script) =>
    Effect.gen(function* entering() {
      const wire = yield* cartWire(owners(script));
      const answer = yield* wire.send({ channel: 'B2C', method: 'GET', path: entryPath });
      return { answer, wire };
    });

  it.live('allows entry only for a Cart that is ready on the evidence the owners verified now', () =>
    Effect.gen(function* allowed() {
      const { answer, wire } = yield* enter({ cart: priced });
      expect(answer.status, answer.text).toBe(200);
      expect(JSON.parse(answer.text)).toStrictEqual({ blockers: [], cartId, entry: 'ALLOWED', revision: 3, termsRef });
      expect(answer.etag).toBe('"3"');
      // The READ context of the first read, then the held candidate with every owner's evidence.
      expect(order(wire.calls).filter((call) => call === '/reads/verify-purchase-candidate')).toHaveLength(2);
      // The Cart decides the entry: its own Read is asked for the revision just verified, under the receipt of that verification.
      const entry = wire.calls.filter(({ pathname }) => pathname.endsWith('/reads/checkout-entry'));
      expect(entry).toHaveLength(1);
      expect(entry[0]?.body).toMatchObject({ candidateReceipt: RECEIPT, presentedRevision: 3 });
    }).pipe(Effect.scoped),
  );

  it.live(
    'leaves the decision to the Cart: a Cart the read states ready is not entered when the Cart says blocked',
    () =>
      Effect.gen(function* cartDecides() {
        const blocker = {
          code: 'PRICE_RECONFIRMATION',
          outcome: 'REJECTED',
          owner: 'PRICING',
          reason: 'PRICE_RECONFIRMATION_REQUIRED',
        };
        const { answer } = yield* enter({
          cart: priced,
          checkoutEntry: { decision: { blockers: [blocker], kind: 'BLOCKED' } },
        });
        expect(answer.status, answer.text).toBe(200);
        const body = JSON.parse(answer.text);
        expect(body).toMatchObject({ blockers: [{ code: 'PRICE_RECONFIRMATION' }], entry: 'NOT_ALLOWED' });
        expect(body).not.toHaveProperty('termsRef');
      }).pipe(Effect.scoped),
  );

  it.live('is a conflict, never an entry, when the Cart says the revision moved', () =>
    Effect.gen(function* moved() {
      const { answer } = yield* enter({
        cart: priced,
        checkoutEntry: { decision: { currentRevision: 4, kind: 'REVISION_CHANGED' } },
      });
      expect(answer.status, answer.text).toBe(409);
    }).pipe(Effect.scoped),
  );

  it.live('never allows entry on a Cart whose owners could not be verified, however ready the Cart says it is', () =>
    Effect.gen(function* notVerified() {
      const { answer } = yield* enter({ cart: priced, evidence: { verify: 'UNVERIFIABLE' } });
      expect(answer.status, answer.text).toBe(200);
      expect(JSON.parse(answer.text)).toMatchObject({ entry: 'NOT_ALLOWED' });
      expect(answer.text).not.toContain(termsRef);
    }).pipe(Effect.scoped),
  );

  it.live('states what blocks a Cart that is not ready, and changes nothing', () =>
    Effect.gen(function* blocked() {
      const blockedCart = {
        ...priced,
        readiness: {
          blockers: [
            {
              code: 'AVAILABILITY',
              occurrenceId: lineId,
              outcome: 'REJECTED',
              owner: 'AVAILABILITY',
              reason: 'NOT_AVAILABLE',
            },
          ],
          revision: 3,
          state: 'NOT_READY',
        },
      };
      const { answer, wire } = yield* enter({ cart: blockedCart });
      expect(JSON.parse(answer.text)).toMatchObject({
        blockers: [{ code: 'AVAILABILITY', lineId, outcome: 'REJECTED', reason: 'NOT_AVAILABLE' }],
        entry: 'NOT_ALLOWED',
      });
      expect(wire.calls.every(({ method }) => method === 'POST' || method === 'GET')).toBe(true);
      expect(order(wire.calls).some((call) => call.includes('/actions/') && !call.includes('issue-guest'))).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.live('answers a caller with no Cart as it answers a Cart that is not theirs: not found', () =>
    Effect.gen(function* none() {
      const { answer } = yield* enter({});
      expect(answer.status, answer.text).toBe(404);
      expect(answer.text).toContain('CUSTOMER_DATA_NOT_FOUND');
    }).pipe(Effect.scoped),
  );
});

const transferred = () =>
  json(200, {
    closedSource: { cartRef, revision: 2 },
    outcome: 'TRANSFERRED',
    target: { cartRef, revision: 1 },
  });

describe('POST /storefront/v1/carts/current/transfer', () => {
  const transferPath = `/carts/current/transfer?${queryOf}`;
  const withGuest = { 'idempotency-key': 'transfer-1', 'ontos-guest-session': guestSessionRef } as const;
  const send = (script: Script, headers: Record<string, string | null> = withGuest, body: Schema.Json = {}) =>
    Effect.gen(function* sendTransfer() {
      const wire = yield* cartWire(owners(script));
      const answer = yield* wire.send({ body, channel: 'B2C', headers, method: 'POST', path: transferPath });
      return { answer, wire };
    });

  it.live(
    'asks both authorities, every owner about the content, and the Cart verifies before its own Action moves it',
    () =>
      Effect.gen(function* moved() {
        const { answer, wire } = yield* send({ cartAction: transferred, guestCart: openCart(2) });
        expect(answer.status, answer.text).toBe(200);
        expect(JSON.parse(answer.text)).toStrictEqual({ cartId, outcome: 'TRANSFERRED', revision: 1 });
        expect(answer.etag).toBe('"1"');
        expect(order(wire.calls)).toStrictEqual([
          '/reads/storefront-purchasing-context',
          '/reads/portal-access-subjects',
          '/reads/customer-purchasing-context',
          // The two reads that learn each Cart's revision: the READ context, its verification, the Cart.
          '/reads/issue-purchase-purpose-context',
          '/reads/verify-purchase-candidate',
          '/reads/current-cart',
          '/reads/issue-purchase-purpose-context',
          '/reads/verify-purchase-candidate',
          '/reads/current-cart',
          // The context of each side of the transfer, then the first hop of every owner for the content, then the Cart.
          '/reads/issue-purchase-purpose-context',
          '/reads/issue-purchase-purpose-context',
          '/reads/admit-purchase-candidate',
          '/reads/admit-purchase-candidate',
          '/reads/admit-purchase-candidate',
          '/reads/admit-purchase-candidate',
          '/reads/quantity-preparation',
          '/reads/commerce-quantity-resolution',
          '/reads/issue-purchase-eligibility',
          '/reads/current-availability',
          '/reads/purchase-purpose-pricing',
          '/reads/purchase-purpose-tax',
          '/reads/verify-purchase-candidate',
          '/commerce-cart/actions/transfer-guest-cart',
        ]);
        const verify = wire.calls.findLast(({ pathname }) => pathname.endsWith('/reads/verify-purchase-candidate'));
        expect(verify?.body).toMatchObject({
          kind: 'TRANSFER',
          ownerEvidence: {
            assortment: [{ evidenceRef: expect.stringMatching(/^assortment:purchase:/u) }],
            availability: [{ evidenceRef: expect.stringMatching(/^availability:cart:/u) }],
          },
          source: { base: { kind: 'OPEN_CART', revision: 2 }, scope: { holder: { kind: 'GUEST' } } },
          target: { base: { kind: 'NO_OPEN_CART' }, scope: { holder: { kind: 'PRINCIPAL' } } },
        });
        const action = wire.calls.find(({ pathname }) => pathname.endsWith(path.transferGuestCart));
        expect(action?.headers?.['idempotency-key']).toBe('transfer-1');
        expect(action?.body).toMatchObject({
          source: { scope: { holder: { kind: 'GUEST' } } },
          target: { candidateReceipt: RECEIPT, scope: { holder: { kind: 'PRINCIPAL' } } },
        });
        // The Guest side is asked as the storefront workload; the customer's credential never reaches it.
        const audiences = audiencesOf(wire.delegations);
        expect(audiences).toContain('commerce-customer-context:workload');
        expect(audiences.filter((entry) => entry === 'commerce-cart:customer')).toHaveLength(2);
      }).pipe(Effect.scoped),
  );

  it.live('moves nothing, and asks no owner, when no Guest session is presented', () =>
    Effect.gen(function* noSession() {
      const { answer, wire } = yield* send({}, { 'idempotency-key': 'transfer-2' });
      expect(answer.status, answer.text).toBe(200);
      expect(JSON.parse(answer.text)).toStrictEqual({ outcome: 'NOTHING_TO_TRANSFER' });
      expect(wire.calls).toStrictEqual([]);
    }).pipe(Effect.scoped),
  );

  it.live('moves nothing, and runs no Action, when the Guest Cart is missing or empty', () =>
    Effect.gen(function* emptyGuest() {
      for (const guestCart of [{ state: 'NO_OPEN_CART' }, { ...openCart(2), occurrences: [] }]) {
        const { answer, wire } = yield* send({ cartAction: transferred, guestCart });
        expect(answer.status, answer.text).toBe(200);
        expect(JSON.parse(answer.text)).toStrictEqual({ outcome: 'NOTHING_TO_TRANSFER' });
        expect(order(wire.calls).includes('/commerce-cart/actions/transfer-guest-cart')).toBe(false);
      }
    }).pipe(Effect.scoped),
  );

  it.live(
    'asks no owner about the content when the customer has to choose, and states the choice as the customer’s',
    () =>
      Effect.gen(function* choiceRequired() {
        const { answer, wire } = yield* send({
          cart: openCart(3),
          cartAction: () =>
            json(200, {
              outcome: 'CHOICE_REQUIRED',
              source: { cartRef, revision: 2 },
              target: { cartRef, revision: 3 },
            }),
          guestCart: openCart(2),
        });
        expect(answer.status, answer.text).toBe(200);
        expect(JSON.parse(answer.text)).toStrictEqual({ cartId, outcome: 'CHOICE_REQUIRED', revision: 3 });
        const asked = order(wire.calls);
        expect(asked.includes('/reads/quantity-preparation')).toBe(false);
        expect(asked.at(-1)).toBe('/commerce-cart/actions/transfer-guest-cart');
      }).pipe(Effect.scoped),
  );

  it.live(
    'stops at the owner that cannot cover the content: the Cart is never asked to verify it and nothing moves',
    () =>
      Effect.gen(function* stopped() {
        const { answer, wire } = yield* send({ evidence: { availability: 'NO_EVIDENCE' }, guestCart: openCart(2) });
        expect(answer.status).toBeGreaterThanOrEqual(400);
        const asked = order(wire.calls);
        expect(asked.at(-1)).toBe('/reads/current-availability');
        expect(asked.filter((call) => call === '/reads/verify-purchase-candidate')).toHaveLength(2);
        expect(asked.includes('/commerce-cart/actions/transfer-guest-cart')).toBe(false);
      }).pipe(Effect.scoped),
  );

  for (const { expected, script } of [
    { expected: 422, script: { verify: 'REJECTED' } },
    { expected: 503, script: { verify: 'UNVERIFIABLE' } },
    { expected: 409, script: { verify: 'CONFLICT' } },
  ] as const) {
    it.live(`answers a transfer the Cart verifies as ${script.verify} with ${expected}, and moves nothing`, () =>
      Effect.gen(function* refused() {
        const { answer, wire } = yield* send({ evidence: script, guestCart: openCart(2) });
        expect(answer.status, answer.text).toBe(expected);
        expect(order(wire.calls).includes('/commerce-cart/actions/transfer-guest-cart')).toBe(false);
      }).pipe(Effect.scoped),
    );
  }

  it.live('refuses a visitor with no customer session, a B2B caller and a repeat sent with no Idempotency-Key', () =>
    Effect.gen(function* refusals() {
      const wire = yield* cartWire(owners({ guestCart: openCart(2) }));
      const visitor = yield* wire.send({
        body: {},
        channel: 'B2C',
        headers: { ...withGuest, 'ontos-customer-session': null },
        method: 'POST',
        path: transferPath,
      });
      expect(visitor.status).toBeGreaterThanOrEqual(400);
      const keyless = yield* wire.send({
        body: {},
        channel: 'B2C',
        headers: { 'ontos-guest-session': guestSessionRef },
        method: 'POST',
        path: transferPath,
      });
      expect(keyless.status).toBe(428);
      expect(wire.calls).toStrictEqual([]);
    }).pipe(Effect.scoped),
  );
});

describe('POST /storefront/v1/carts/current/repeat-order', () => {
  const repeatPath = `/carts/current/repeat-order?${queryOf}`;
  const orderId = 'order-1';
  const orderRef = ref('commerce.order', 'commerce.order.order', orderId);
  const asked = {
    cartAction: `${ownerBase.cart}/commerce-cart/actions/repeat-order-into-cart`,
    ccAction: `${ownerBase.customerContext}/commerce-customer-context/actions/repeat-retail-order`,
    ccBuyerAction: `${ownerBase.customerContext}/commerce-customer-context/actions/repeat-counterparty-order`,
    ccRead: `${ownerBase.customerContext}/reads/repeat-order-preparation`,
  };
  const sourceLine = (sourceLineRef: string, value: string) => ({
    catalogSelection: { configuration: { kind: 'NONE' }, productRef, variantKind: 'ATOMIC', variantRef },
    requestedQuantity: { unitRef, value },
    sourceLineRef,
    status: 'REPEATABLE',
  });
  const orderLines = [sourceLine('l1', '2'), sourceLine('l2', '1')];
  const readyLine = {
    changed: false,
    occurrenceId: lineId,
    requestedQuantity: { amount: '2', unitRef },
    resultingQuantity: { amount: '2', unitRef },
    selection: { productRef, variantRef },
    sourceLineRef: 'l1',
    status: 'READY',
  };
  const skippedLine = { reason: 'CONFIGURATION_CHANGED', sourceLineRef: 'l2', status: 'SKIPPED' };
  const resolved = () => json(200, { lines: [readyLine, skippedLine], status: 'RESOLVED' });
  const IntentSchema = Schema.Struct({
    intent: Schema.Struct({
      lines: Schema.Array(Schema.Json),
      repeatPurchaseIntentId: Schema.String.pipe(Schema.brand('RepeatPurchaseIntentId')),
      replaceOpenCart: Schema.optionalKey(Schema.Json),
    }),
  });
  const RecordSchema = Schema.Struct({
    repeatPurchaseIntentId: Schema.String.pipe(Schema.brand('RepeatPurchaseIntentId')),
  });
  const created = (outcome: 'ALREADY_CREATED' | 'CREATED') => (request: OwnerRequest) =>
    json(200, {
      cartRef,
      cartRevision: 1,
      lines: [
        { cartLineRef: lineId, outcome: 'ADDED', sourceLineRef: 'l1' },
        { outcome: 'SKIPPED', reason: 'CONFIGURATION_CHANGED', sourceLineRef: 'l2' },
      ],
      outcome,
      repeatPurchaseIntentId: Schema.decodeUnknownSync(IntentSchema)(request.body).intent.repeatPurchaseIntentId,
    });
  const recorded = () =>
    json(200, {
      cartRef,
      cartRevision: 1,
      lines: [
        { cartLineRef: lineId, outcome: 'ADDED', sourceLineRef: 'l1' },
        { outcome: 'SKIPPED', reason: 'CONFIGURATION_CHANGED', sourceLineRef: 'l2' },
      ],
      outcome: 'CART_CREATED',
      sourceOrderRef: orderRef,
    });
  interface RepeatScript extends Script {
    readonly cc?: (request: OwnerRequest) => Response;
    readonly lines?: readonly Schema.Json[];
    readonly readOrder?: Response;
    readonly resolve?: Response;
  }
  const repeatOwners = (script: RepeatScript): Owners => {
    const base = owners({ ...script, cartAction: script.cartAction ?? created('CREATED') });
    return (request) => {
      const { pathname } = request;
      if (pathname.endsWith(asked.ccRead)) {
        return (
          script.readOrder ??
          json(200, { lines: script.lines ?? orderLines, outcome: 'PREPARED', sourceOrderRef: orderRef })
        );
      }
      if (
        pathname.endsWith('/reads/verify-purchase-candidate') &&
        Schema.is(Schema.Struct({ kind: Schema.Literal('REPEAT_LINES') }))(request.body)
      ) {
        return script.resolve ?? resolved();
      }
      if (pathname.endsWith(asked.ccAction) || pathname.endsWith(asked.ccBuyerAction)) {
        return (script.cc ?? recorded)(request);
      }
      return base(request);
    };
  };
  const repeatBody = { orderId, profileId };
  const repeatKey = { 'idempotency-key': 'repeat-1' };
  const send = (
    script: RepeatScript,
    body: Schema.Json = repeatBody,
    headers: Record<string, string | null> = repeatKey,
    channel: 'B2B' | 'B2C' = 'B2C',
  ) =>
    Effect.gen(function* sendRepeat() {
      const wire = yield* cartWire(repeatOwners(script));
      const answer = yield* wire.send({ body, channel, headers, method: 'POST', path: repeatPath });
      return { answer, wire };
    });
  const stopped = (calls: readonly OwnerRequest[]) => ({
    cart: calls.some(({ pathname }) => pathname.endsWith(asked.cartAction)),
    record: calls.some(({ pathname }) => pathname.endsWith(asked.ccAction)),
  });

  it.live(
    'authorizes the Order at Customer Context, resolves the lines at the Cart, asks the owners, and records the Cart Action’s answer',
    () =>
      Effect.gen(function* repeated() {
        const { answer, wire } = yield* send({});
        expect(answer.status, answer.text).toBe(200);
        expect(JSON.parse(answer.text)).toStrictEqual({
          cartId,
          lines: [
            { lineId, outcome: 'ADDED', sourceLineId: 'l1' },
            { outcome: 'SKIPPED', reason: 'CONFIGURATION_CHANGED', sourceLineId: 'l2' },
          ],
          outcome: 'CREATED',
          revision: 1,
        });
        expect(answer.etag).toBe('"1"');
        expect(order(wire.calls)).toStrictEqual([
          // The customer's own Order, authorized by Customer Context before anything else is asked about it.
          '/reads/repeat-order-preparation',
          '/reads/storefront-purchasing-context',
          '/reads/portal-access-subjects',
          '/reads/customer-purchasing-context',
          '/reads/issue-purchase-purpose-context',
          // The Cart resolves each line for today, then every owner is asked about the lines that resolved.
          '/reads/verify-purchase-candidate',
          '/reads/admit-purchase-candidate',
          '/reads/admit-purchase-candidate',
          '/reads/admit-purchase-candidate',
          '/reads/admit-purchase-candidate',
          '/reads/quantity-preparation',
          '/reads/commerce-quantity-resolution',
          '/reads/issue-purchase-eligibility',
          '/reads/current-availability',
          '/reads/purchase-purpose-pricing',
          '/reads/purchase-purpose-tax',
          '/reads/verify-purchase-candidate',
          // The Cart's own Action as the customer, then Customer Context records its answer.
          '/commerce-cart/actions/repeat-order-into-cart',
          '/commerce-customer-context/actions/repeat-retail-order',
        ]);
        const [resolve, verify] = wire.calls.filter(({ pathname }) =>
          pathname.endsWith('/reads/verify-purchase-candidate'),
        );
        expect(resolve?.body).toMatchObject({ kind: 'REPEAT_LINES' });
        expect(verify?.body).toMatchObject({
          kind: 'REPEAT',
          ownerEvidence: { assortment: [{ evidenceRef: expect.stringMatching(/^assortment:purchase:/u) }] },
        });
        // Only the exact selection and quantity are carried: no price, discount, tax, address or permission.
        const action = wire.calls.find(({ pathname }) => pathname.endsWith(asked.cartAction));
        expect(action?.headers?.['idempotency-key']).toBe('repeat-1');
        expect(action?.body).toMatchObject({
          candidateReceipt: RECEIPT,
          intent: {
            lines: [
              {
                historicalSelection: { productId, variantId, variantKind: 'ATOMIC' },
                requestedQuantity: { amount: '2' },
                sourceLineRef: 'l1',
                status: 'REPEATABLE',
              },
              { sourceLineRef: 'l2' },
            ],
            sourceOrderRef: orderRef,
          },
        });
        expect(JSON.stringify(action?.body)).not.toMatch(/price|discount|tax|address|payment/iu);
        const record = wire.calls.find(({ pathname }) => pathname.endsWith(asked.ccAction));
        expect(record?.headers?.['idempotency-key']).toBe('repeat-1');
        expect(record?.body).toMatchObject({
          cartResult: { cartRef, cartRevision: 1, outcome: 'CREATED' },
          profileRef: profileRef(profileId),
          sourceOrderRef: orderRef,
        });
        const sent = (yield* Schema.decodeUnknownEffect(IntentSchema)(action?.body)).intent.repeatPurchaseIntentId;
        expect((yield* Schema.decodeUnknownEffect(RecordSchema)(record?.body)).repeatPurchaseIntentId).toBe(sent);
        // Every owner of the first hop is asked as the storefront workload; the customer's own credential goes to
        // Customer Context (the Order, the context, the recording) and to the Cart's Action alone.
        const audiences = audiencesOf(wire.delegations);
        expect(audiences.filter((entry) => entry === 'commerce-cart:customer')).toHaveLength(1);
        expect(audiences.filter((entry) => entry === 'commerce-cart:workload')).toHaveLength(2);
      }).pipe(Effect.scoped),
  );

  it.live(
    'names the same repeat for the same key and another for another key, and states the confirmed replacement',
    () =>
      Effect.gen(function* identity() {
        const body = { orderId, profileId, replaceOpenCart: { cartId, revision: 3 } };
        const intents: string[] = [];
        for (const key of ['repeat-a', 'repeat-a', 'repeat-b']) {
          const { answer, wire } = yield* send({ cart: openCart(3) }, body, { 'idempotency-key': key });
          expect(answer.status, answer.text).toBe(200);
          const action = wire.calls.find(({ pathname }) => pathname.endsWith(asked.cartAction));
          const sent = (yield* Schema.decodeUnknownEffect(IntentSchema)(action?.body)).intent;
          intents.push(sent.repeatPurchaseIntentId);
          expect(sent.replaceOpenCart).toMatchObject({ cartRef: { resourceId: cartId }, revision: 3 });
          expect(wire.calls.find(({ pathname }) => pathname.endsWith(asked.ccAction))?.body).toMatchObject({
            replaceOpenCart: { cartRef: { resourceId: cartId }, revision: 3 },
          });
        }
        expect(intents[0]).toBe(intents[1]);
        expect(intents[0]).not.toBe(intents[2]);
      }).pipe(Effect.scoped),
  );

  it.live(
    'answers the recorded Cart of a repeat whose reply was lost, and records it once more under the same key',
    () =>
      Effect.gen(function* lostReply() {
        const { answer, wire } = yield* send({ cartAction: created('ALREADY_CREATED') });
        expect(answer.status, answer.text).toBe(200);
        expect(JSON.parse(answer.text)).toMatchObject({ cartId, outcome: 'ALREADY_CREATED', revision: 1 });
        expect(stopped(wire.calls)).toStrictEqual({ cart: true, record: true });
      }).pipe(Effect.scoped),
  );

  it.live('inserts nothing, and says why, when no line resolved: no owner is asked and no Cart is made', () =>
    Effect.gen(function* nothing() {
      for (const [reason, expected] of [
        ['CONFIGURATION_CHANGED', 'NO_REPEATABLE_LINES'],
        ['CURRENT_RULE_UNAVAILABLE', 'CURRENT_RULE_UNAVAILABLE'],
      ] as const) {
        const { answer, wire } = yield* send({
          resolve: json(200, {
            lines: [{ reason, sourceLineRef: 'l1', status: 'SKIPPED' }],
            status: 'RESOLVED',
          }),
        });
        expect(answer.status, answer.text).toBe(200);
        expect(JSON.parse(answer.text)).toStrictEqual({
          lines: [{ outcome: 'SKIPPED', reason, sourceLineId: 'l1' }],
          outcome: 'NOTHING_REPEATED',
          reason: expected,
        });
        expect(stopped(wire.calls)).toStrictEqual({ cart: false, record: false });
        expect(order(wire.calls).includes('/reads/quantity-preparation')).toBe(false);
      }
    }).pipe(Effect.scoped),
  );

  it.live('refuses another customer’s Order at Customer Context before any owner is asked about its lines', () =>
    Effect.gen(function* foreign() {
      const { answer, wire } = yield* send({
        readOrder: problem('RepeatOrderPreparationNotFoundProblem', 404, { code: 'history_record_not_found' }),
      });
      expect(answer.status).toBe(404);
      expect(JSON.parse(answer.text)).toMatchObject({ code: 'CUSTOMER_DATA_NOT_FOUND' });
      expect(order(wire.calls)).toStrictEqual(['/reads/repeat-order-preparation']);
    }).pipe(Effect.scoped),
  );

  it.live('stops at the owner that cannot cover the lines, and runs neither the Cart Action nor the recording', () =>
    Effect.gen(function* ownerStopped() {
      const { answer, wire } = yield* send({ evidence: { availability: 'NO_EVIDENCE' } });
      expect(answer.status).toBeGreaterThanOrEqual(400);
      expect(order(wire.calls).at(-1)).toBe('/reads/current-availability');
      expect(stopped(wire.calls)).toStrictEqual({ cart: false, record: false });
    }).pipe(Effect.scoped),
  );

  for (const { expected, script } of [
    { expected: 422, script: { verify: 'REJECTED' } },
    { expected: 503, script: { verify: 'UNVERIFIABLE' } },
    { expected: 409, script: { verify: 'CONFLICT' } },
  ] as const) {
    it.live(`answers a repeat the Cart verifies as ${script.verify} with ${expected}, and writes nothing`, () =>
      Effect.gen(function* refused() {
        const { answer, wire } = yield* send({ evidence: script });
        expect(answer.status, answer.text).toBe(expected);
        expect(stopped(wire.calls)).toStrictEqual({ cart: false, record: false });
      }).pipe(Effect.scoped),
    );
  }

  it.live('does not claim a repeat whose recording Customer Context could not confirm', () =>
    Effect.gen(function* unconfirmed() {
      const { answer, wire } = yield* send({
        cc: () =>
          problem('RepeatRetailOrderActionUnavailableProblem', 503, {
            code: 'history_action_unavailable',
            retryable: true,
          }),
      });
      expect(answer.status).toBeGreaterThanOrEqual(500);
      // The Cart Action ran: the same request repeated with the same key answers the recorded Cart (the lost-reply path).
      expect(stopped(wire.calls)).toStrictEqual({ cart: true, record: true });
    }).pipe(Effect.scoped),
  );

  it.live('refuses a visitor, a missing key and a request whose profile shape does not match its channel', () =>
    Effect.gen(function* refusals() {
      const visitor = yield* send(
        {},
        { orderId, profileId },
        { 'idempotency-key': 'repeat-2', 'ontos-customer-session': null },
      );
      expect(visitor.answer.status).toBeGreaterThanOrEqual(400);
      expect(visitor.wire.calls).toStrictEqual([]);
      const keyless = yield* send({}, { orderId, profileId }, {});
      expect(keyless.answer.status).toBe(428);
      const mismatched = yield* send({}, { counterpartyId: profileId, orderId, profileId });
      expect(mismatched.answer.status).toBe(422);
      expect(mismatched.wire.calls).toStrictEqual([]);
    }).pipe(Effect.scoped),
  );
});
