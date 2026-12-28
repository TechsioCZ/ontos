import { ProductUnitRefSchema } from '@app/catalog-selection-contracts';
import { executeRepeatOrderIntoCartWithAuthorization } from '@app/commerce-cart-contracts/repeat-order-into-cart/client';
import { RepeatOrderIntoCartPayloadSchema } from '@app/commerce-cart-contracts/repeat-order-into-cart';
import { executeVerifyPurchaseCandidateWithAuthorization } from '@app/commerce-cart-contracts/verify-purchase-candidate/client';
import {
  ResolveRepeatLinesRequestSchema,
  VerifyRepeatCandidateRequestSchema,
} from '@app/commerce-cart-contracts/verify-purchase-candidate';
import {
  cartRepeatCandidateDigestOf,
  repeatLinesDigestOf,
  repeatPurchaseIntentIdOf,
} from '@app/commerce-cart-contracts/domain/cart-candidate-verification';
import {
  CartRepeatCandidateMaterialSchema,
  RepeatPurchaseIntentSchema,
  classifyRepeatOutcome,
} from '@app/commerce-cart-contracts/domain/cart-repeat';
import type {
  RepeatHistoricalLine,
  RepeatLineResult,
  RepeatPurchaseResult,
  RepeatResolvedLine,
} from '@app/commerce-cart-contracts/domain/cart-repeat';
import {
  repeatCounterpartyOrderActionClient,
  repeatOrderPreparationClient,
  repeatRetailOrderActionClient,
} from '@app/commerce-customer-context-contracts/retail-customer/client';
import type {
  HistoricalCatalogSelectionView,
  RepeatCartResultView,
  RepeatOrderLineView,
  RepeatOrderSubjectView,
  RepeatRecordRefView,
  RepeatRetailOrderViewRequest,
} from '@app/commerce-customer-context-contracts/repeat-order';
import type {
  StorefrontCartQuery,
  StorefrontCartRepeatOrderRequest,
  StorefrontCartRepeatOrderResponse,
} from '@app/commerce-storefront-api-contracts/carts';
import { Effect, Match, Redacted, Schema } from 'effect';
import type { Types } from 'effect';

import {
  CART,
  ownerOptions as changeOwnerOptions,
  refuseCandidate,
  refuseContext,
  refuseInvalidChange,
} from './cart-operations.ts';
import { ownerOptions } from './product-price-tax.ts';
import type { ChangeChannel } from './cart-operations.ts';
import { displayContextOf, issueContextForDigest, resolveHolder, scopeOf } from './cart-composition.ts';
import type { CandidateOccurrence } from './cart-candidate.ts';
import { collectCandidateEvidence } from './cart-evidence.ts';
import { answerChanged, forwardOwnerIdempotentChange } from './change-semantics.ts';
import { callCustomerOwner, callStorefrontOwner } from './channel-gateway.ts';
import { mapOwnerReadFailure } from './owner-outcome-mapping.ts';
import type { RetailCustomerClientRequest } from '@app/commerce-customer-context-contracts/retail-customer/client';
import { counterpartyRef, purchasingProfileRef } from './counterparty-projection.ts';
import { retailProfileRef } from './retail-projection.ts';

/*
 * Repeat Order in one public request (E29 #1976, #295; the product owner's decision on H3). The edge composes what no
 * single owner can: Customer Context authorizes and reads the customer's own Order, the Cart resolves each line for
 * today, every other owner is asked about the lines that resolved exactly as for an addition, the Cart verifies that
 * evidence and seals a receipt for this very repeat, the Cart's own Action then runs as the customer, and Customer
 * Context records its answer. The edge decides nothing from any answer; it moves them from one owner to the next.
 */

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));

const CART_AUDIENCE = 'commerce-cart';
const OWNER_AUDIENCE = 'commerce-customer-context';

/** The transport of one Customer Context call as the signed-in customer: a fresh single-use credential. */
const customerOwnerRequest = Effect.fn('CartsIngress.repeatOwnerRequest')(function* ownerRequest(
  channel: Pick<ChangeChannel, 'correlationId'>,
  customer: NonNullable<ChangeChannel['customer']>,
) {
  const delegation = yield* customer.delegate(OWNER_AUDIENCE);
  return {
    baseUrl: delegation.apiBaseUrl,
    compositionRevision: delegation.compositionRevision,
    credential: delegation.authorization,
    requestCorrelation: channel.correlationId,
  } satisfies RetailCustomerClientRequest;
});
const ORDER_MODULE = 'commerce.order';
const ORDER_TYPE = 'commerce.order.order';
const CART_MODULE = 'commerce.cart';
const CART_TYPE = 'commerce.cart.cart';

/**
 * One historical selection as the flat scalar record the Cart hands Catalog's equivalence: identities and revisions
 * only, never a name, a SKU or a price. A configuration value is carried as its canonical text.
 */
export const historicalSelectionOf = Effect.fn('CartsIngress.historicalSelection')(function* flatten(
  selection: HistoricalCatalogSelectionView,
) {
  const flat: Types.Mutable<Extract<RepeatHistoricalLine, { status: 'REPEATABLE' }>['historicalSelection']> = {
    productId: selection.productRef.resourceId,
    variantId: selection.variantRef.resourceId,
    variantKind: selection.variantKind,
  };
  if (selection.packageOption !== undefined) {
    flat['packageOptionId'] = selection.packageOption.packageOptionRef.resourceId;
    flat['packageContentRevision'] = selection.packageOption.contentRevision.revision;
    flat['packageContentSourceId'] = selection.packageOption.contentRevision.sourceRef.resourceId;
  }
  if (selection.setCompositionRevision !== undefined) {
    flat['setCompositionRevision'] = selection.setCompositionRevision.revision;
    flat['setCompositionSourceId'] = selection.setCompositionRevision.sourceRef.resourceId;
  }
  flat['configurationKind'] = selection.configuration.kind;
  if (selection.configuration.kind === 'CONFIGURED') {
    flat['configurationRevision'] = selection.configuration.definitionRevision.revision;
    flat['configurationValue'] = yield* encodeJson(selection.configuration.value);
  }
  return flat;
});

const quantityOfLine = (line: RepeatOrderLineView) => ({
  amount: line.requestedQuantity.value,
  unitRef: line.requestedQuantity.unitRef,
});

/** The source lines of the Order as the Cart's purchase intent: exact selection and quantity, nothing else. */
export const repeatLinesOf = (lines: readonly RepeatOrderLineView[]) =>
  Effect.forEach(
    lines,
    (line): Effect.Effect<RepeatHistoricalLine, Schema.SchemaError> =>
      line.status === 'REPEATABLE'
        ? historicalSelectionOf(line.catalogSelection).pipe(
            Effect.map((historicalSelection): RepeatHistoricalLine => ({
              historicalSelection,
              requestedQuantity: quantityOfLine(line),
              sourceLineRef: line.sourceLineRef,
              status: 'REPEATABLE',
            })),
          )
        : Effect.succeed({
            reason: line.reason,
            requestedQuantity: quantityOfLine(line),
            sourceLineRef: line.sourceLineRef,
            status: line.status,
          }),
    { concurrency: 1 },
  );

type PublicLine = StorefrontCartRepeatOrderResponse['lines'][number];

const publicLineOf = (line: RepeatLineResult): PublicLine =>
  Match.value(line).pipe(
    Match.discriminator('outcome')('ADDED', ({ cartLineRef, sourceLineRef }) => ({
      lineId: cartLineRef,
      outcome: 'ADDED' as const,
      sourceLineId: sourceLineRef,
    })),
    Match.discriminator('outcome')('CHANGED', (changed) => ({
      lineId: changed.cartLineRef,
      outcome: 'CHANGED' as const,
      requestedQuantity: {
        amount: changed.requestedQuantity.amount,
        unitId: changed.requestedQuantity.unitRef.resourceId,
      },
      resultingQuantity: {
        amount: changed.resultingQuantity.amount,
        unitId: changed.resultingQuantity.unitRef.resourceId,
      },
      sourceLineId: changed.sourceLineRef,
    })),
    Match.discriminator('outcome')('SKIPPED', ({ reason, sourceLineRef }) => ({
      outcome: 'SKIPPED' as const,
      reason,
      sourceLineId: sourceLineRef,
    })),
    Match.exhaustive,
  );

const skippedOnly = (lines: readonly RepeatResolvedLine[]): readonly RepeatLineResult[] =>
  lines.map((line) =>
    line.status === 'SKIPPED'
      ? { outcome: 'SKIPPED', reason: line.reason, sourceLineRef: line.sourceLineRef }
      : { cartLineRef: line.occurrenceId, outcome: 'ADDED', sourceLineRef: line.sourceLineRef },
  );

const notRepeated = (lines: readonly RepeatResolvedLine[]) => {
  const results = skippedOnly(lines);
  const outcome = classifyRepeatOutcome(results);
  return answerChanged<StorefrontCartRepeatOrderResponse>({
    lines: results.map(publicLineOf),
    outcome: 'NOTHING_REPEATED',
    reason: outcome.kind === 'NOTHING' ? outcome.reason : 'NO_REPEATABLE_LINES',
  });
};

const resultBody = (result: Exclude<RepeatPurchaseResult, { outcome: 'NOTHING_INSERTED' }>) => {
  const body: StorefrontCartRepeatOrderResponse = {
    cartId: result.cartRef.resourceId,
    lines: result.lines.map(publicLineOf),
    outcome: result.outcome,
    revision: result.cartRevision,
  };
  return result.closedCart === undefined ? body : { ...body, closedCartId: result.closedCart.cartRef.resourceId };
};

type Customer = NonNullable<ChangeChannel['customer']>;
type RepeatQuery = StorefrontCartQuery;

/** The purchasing subject the Order is repeated for, from the channel and the request: never from anything the owner said. */
const subjectOf = (channel: ChangeChannel, payload: StorefrontCartRepeatOrderRequest) => {
  const { tenantId } = channel;
  const channelScope = { storefrontAppId: channel.storefrontAppId, tenantId };
  const { counterpartyId } = payload;
  if (counterpartyId === undefined) {
    const profileRef = retailProfileRef({ tenantId }, payload.profileId);
    return { profileRef, subject: { kind: 'RETAIL_PROFILE', profileRef } as const };
  }
  const profileRef = purchasingProfileRef(channelScope, payload.profileId);
  return {
    profileRef,
    subject: {
      counterpartyRef: counterpartyRef(channelScope, counterpartyId),
      kind: 'COUNTERPARTY',
      profileRef,
    } as const,
  };
};

/** The exact Cart and revision the customer confirmed replacing, as the Cart states it. */
const replacementOf = (tenantId: string, replace: StorefrontCartRepeatOrderRequest['replaceOpenCart']) =>
  replace === undefined
    ? undefined
    : {
        cartRef: { moduleId: CART_MODULE, resourceId: replace.cartId, resourceType: CART_TYPE, tenantId },
        revision: replace.revision,
      };

/** The Order as the purchase intent: Customer Context authorizes the customer's right to it first. */
const readOrderLines = Effect.fn('CartsIngress.repeatReadOrder')(function* readOrder(
  channel: ChangeChannel,
  customer: Customer,
  input: {
    readonly sourceOrderRef: RepeatRecordRefView;
    readonly subject: RepeatOrderSubjectView;
  },
) {
  const owner = yield* customerOwnerRequest(channel, customer);
  const prepared = yield* callCustomerOwner(
    channel,
    repeatOrderPreparationClient(owner).pipe(
      Effect.flatMap((client) =>
        client.repeatOrderPreparation.execute({ payload: { orderRef: input.sourceOrderRef, subject: input.subject } }),
      ),
    ),
  );
  if (prepared.lines.length === 0 || prepared.sourceOrderRef.resourceId !== input.sourceOrderRef.resourceId) {
    return yield* channel.refuse({ code: 'ACTION_INVALID_INPUT', status: 422 });
  }
  return yield* repeatLinesOf(prepared.lines).pipe(
    Effect.catchTag('SchemaError', () => channel.refuse({ code: 'INTERNAL_ERROR' })),
  );
});

/** The exact repeat, its digest, and the purchase-purpose context Customer Context issues for exactly that digest. */
const repeatCandidateFor = Effect.fn('CartsIngress.repeatCandidate')(function* candidateFor(
  channel: ChangeChannel,
  query: RepeatQuery,
  input: {
    readonly lines: readonly RepeatHistoricalLine[];
    readonly replaceOpenCart: ReturnType<typeof replacementOf>;
    readonly sourceOrderRef: RepeatRecordRefView;
  },
) {
  const resolved = yield* resolveHolder(channel, query, 'WRITE', {
    change: { kind: 'REPEAT_ORDER' },
    marketId: query.marketId,
  });
  if (resolved.kind !== 'HOLDER' || resolved.holder.kind !== 'PRINCIPAL') {
    return yield* channel.refuse({ code: 'INTERNAL_ERROR' });
  }
  const scope = scopeOf(channel, query.marketId, resolved.holder);
  const unavailable = channel.refuse({ code: 'AUTHORIZATION_UNAVAILABLE' });
  const repeatPurchaseIntentId = yield* repeatPurchaseIntentIdOf({
    idempotencyKey: channel.change.idempotencyKey,
    principalId: resolved.holder.principalId,
    sourceOrderRef: input.sourceOrderRef,
    tenantId: channel.tenantId,
  }).pipe(Effect.catchTag('PlatformError', () => unavailable));
  const stated = { lines: input.lines, repeatPurchaseIntentId, sourceOrderRef: input.sourceOrderRef };
  const claim = input.replaceOpenCart === undefined ? stated : { ...stated, replaceOpenCart: input.replaceOpenCart };
  const intent = yield* Schema.decodeUnknownEffect(RepeatPurchaseIntentSchema)(claim).pipe(
    Effect.catchTag('SchemaError', () => refuseInvalidChange(channel)),
  );
  const linesDigest = yield* repeatLinesDigestOf(intent.lines).pipe(
    Effect.catchTags({
      PlatformError: () => unavailable,
      SchemaError: () => channel.refuse({ code: 'INTERNAL_ERROR' }),
    }),
  );
  const statedMaterial = {
    linesDigest,
    repeatPurchaseIntentId,
    scope,
    sourceOrderRef: input.sourceOrderRef,
    version: 'cart-repeat-candidate.v2',
  };
  const materialClaim =
    input.replaceOpenCart === undefined
      ? statedMaterial
      : { ...statedMaterial, replaceOpenCart: input.replaceOpenCart };
  const material = yield* Schema.decodeUnknownEffect(CartRepeatCandidateMaterialSchema)(materialClaim).pipe(
    Effect.catchTag('SchemaError', () => channel.refuse({ code: 'INTERNAL_ERROR' })),
  );
  const candidateDigest = yield* cartRepeatCandidateDigestOf(material).pipe(
    Effect.catchTags({
      PlatformError: () => unavailable,
      SchemaError: () => channel.refuse({ code: 'INTERNAL_ERROR' }),
    }),
  );
  const context = yield* issueContextForDigest(channel, {
    candidateDigest,
    marketContextRef: 'marketContextRef' in resolved ? resolved.marketContextRef : undefined,
    operation: 'PREPARE',
    scope,
  });
  if (context.kind === 'REFUSED') {
    return yield* refuseContext(channel, context, 'change');
  }
  const display = yield* displayContextOf(
    channel,
    { display: 'display' in resolved ? resolved.display : undefined },
    query.marketId,
  );
  return { candidateDigest, contextRef: context.contextRef, display, intent, repeatPurchaseIntentId, scope };
});

type RepeatCandidate = Effect.Success<ReturnType<typeof repeatCandidateFor>>;

/** The Cart answers a verification request of a repeat: a refusal is the answer of the request, never a partial success. */
const askCart = Effect.fn('CartsIngress.repeatAskCart')(function* ask(
  channel: ChangeChannel,
  request: Parameters<typeof executeVerifyPurchaseCandidateWithAuthorization>[0],
) {
  const delegation = yield* channel.delegate(CART_AUDIENCE);
  const answer = yield* callStorefrontOwner(
    channel,
    executeVerifyPurchaseCandidateWithAuthorization(
      request,
      Redacted.value(delegation.authorization),
      channel.correlationId,
      ownerOptions(delegation),
    ),
    mapOwnerReadFailure,
  );
  if (answer.status === 'CONFLICT') {
    return yield* refuseCandidate(channel, { kind: 'CONFLICT', step: 'CART' }, false);
  }
  if (answer.status === 'REJECTED' || answer.status === 'UNVERIFIABLE') {
    return yield* refuseCandidate(
      channel,
      {
        kind: 'REFUSED',
        owner: answer.owner,
        reason: answer.status === 'REJECTED' ? 'REFUSED' : 'UNAVAILABLE',
        step: 'CART',
      },
      false,
    );
  }
  return answer;
});

/** The Cart resolves each line for today; the owners are asked about exactly the lines that resolved. */
const verifiedReceiptFor = Effect.fn('CartsIngress.repeatVerify')(function* receiptFor(
  channel: ChangeChannel,
  candidate: RepeatCandidate,
  resolution: readonly RepeatResolvedLine[],
) {
  const ready = resolution.flatMap((line) => (line.status === 'READY' ? [line] : []));
  const occurrences = yield* Effect.forEach(
    ready,
    (line) =>
      Schema.decodeUnknownEffect(ProductUnitRefSchema)(line.requestedQuantity.unitRef).pipe(
        Effect.map((unitRef): CandidateOccurrence => ({
          occurrenceId: line.occurrenceId,
          requested: { amount: line.requestedQuantity.amount, unitRef },
          selection: line.selection,
        })),
        Effect.catchTag('SchemaError', () => channel.refuse({ code: 'INTERNAL_ERROR' })),
      ),
    { concurrency: 1 },
  );
  const evidence = yield* collectCandidateEvidence(channel, {
    claim: {
      candidateDigest: candidate.candidateDigest,
      operation: 'PREPARE',
      purpose: 'PURCHASE',
      scope: candidate.scope,
    },
    contextRef: candidate.contextRef,
    display: candidate.display,
    occurrences,
    scope: candidate.scope,
  }).pipe(
    Effect.catchTag('EvidenceStopped', (stopped) =>
      refuseCandidate(
        channel,
        { kind: 'REFUSED', owner: stopped.owner, reason: stopped.reason, step: 'EVIDENCE' },
        false,
      ),
    ),
  );
  const request = yield* Schema.decodeUnknownEffect(VerifyRepeatCandidateRequestSchema)({
    contextRef: candidate.contextRef,
    intent: candidate.intent,
    kind: 'REPEAT',
    ownerEvidence: evidence.ownerEvidence,
    scope: candidate.scope,
  }).pipe(Effect.catchTag('SchemaError', () => refuseInvalidChange(channel)));
  const verification = yield* askCart(channel, request);
  return verification.status === 'VERIFIED'
    ? verification.candidateReceipt
    : yield* channel.refuse({ code: 'INTERNAL_ERROR' });
});

/** Customer Context records what the Cart answered, as the signed-in customer and under the same repeat identity. */
const recordRepeat = Effect.fn('CartsIngress.repeatRecord')(function* record(
  channel: ChangeChannel,
  customer: Customer,
  input: {
    readonly counterpartyId: string | undefined;
    readonly profileRef: RepeatRecordRefView;
    readonly repeatPurchaseIntentId: string;
    readonly replaceOpenCart: ReturnType<typeof replacementOf>;
    readonly result: Exclude<RepeatPurchaseResult, { outcome: 'NOTHING_INSERTED' }>;
    readonly sourceOrderRef: RepeatRecordRefView;
  },
) {
  const { result } = input;
  const cartResult: Types.Mutable<RepeatCartResultView> = {
    cartRef: result.cartRef,
    cartRevision: result.cartRevision,
    lines: result.lines,
    outcome: result.outcome,
    repeatPurchaseIntentId: result.repeatPurchaseIntentId,
  };
  if (result.closedCart !== undefined) {
    cartResult.closedCart = result.closedCart;
  }
  const common: Types.Mutable<RepeatRetailOrderViewRequest> = {
    cartResult,
    profileRef: input.profileRef,
    repeatPurchaseIntentId: input.repeatPurchaseIntentId,
    sourceOrderRef: input.sourceOrderRef,
  };
  if (input.replaceOpenCart !== undefined) {
    common.replaceOpenCart = input.replaceOpenCart;
  }
  const owner = yield* customerOwnerRequest(channel, customer);
  const { counterpartyId } = input;
  if (counterpartyId === undefined) {
    return yield* forwardOwnerIdempotentChange(
      channel,
      repeatRetailOrderActionClient(owner, channel.change.idempotencyKey).pipe(
        Effect.flatMap((client) => client.repeatRetailOrderAction.execute({ payload: common })),
      ),
    );
  }
  const channelScope = { storefrontAppId: channel.storefrontAppId, tenantId: channel.tenantId };
  return yield* forwardOwnerIdempotentChange(
    channel,
    repeatCounterpartyOrderActionClient(owner, channel.change.idempotencyKey).pipe(
      Effect.flatMap((client) =>
        client.repeatCounterpartyOrderAction.execute({
          payload: {
            ...common,
            counterpartyRef: counterpartyRef(channelScope, counterpartyId),
            storefrontId: channel.storefrontAppId,
          },
        }),
      ),
    ),
  );
});

/**
 * The whole request. A visitor has no Order history, so only a signed-in customer repeats; the channel decides which
 * purchasing profile the Order is repeated for, and Customer Context proves the customer's right to it every time.
 */
export const answerRepeatOrder = Effect.fn('CartsIngress.repeatOrder')(function* repeatOrder(
  { payload, query }: { readonly payload: StorefrontCartRepeatOrderRequest; readonly query: StorefrontCartQuery },
  channel: ChangeChannel,
) {
  const { customer } = channel;
  if (customer === undefined) {
    return yield* channel.refuse({ code: 'ACTION_AUTHENTICATION_REQUIRED' });
  }
  const { counterpartyId } = payload;
  if ((channel.channel === 'B2B') !== (counterpartyId !== undefined)) {
    return yield* refuseInvalidChange(channel);
  }
  const { tenantId } = channel;
  const sourceOrderRef: RepeatRecordRefView = {
    moduleId: ORDER_MODULE,
    resourceId: payload.orderId,
    resourceType: ORDER_TYPE,
    tenantId,
  };
  const { profileRef, subject } = subjectOf(channel, payload);
  const replaceOpenCart = replacementOf(tenantId, payload.replaceOpenCart);

  // 1. Customer Context authorizes the customer's own Order and states its lines as the purchase intent.
  const lines = yield* readOrderLines(channel, customer, { sourceOrderRef, subject });
  // 2. The holder, the exact repeat and the purchase-purpose context bound to its digest.
  const candidate = yield* repeatCandidateFor(channel, query, { lines, replaceOpenCart, sourceOrderRef });
  // 3. The Cart resolves each line for today; a line that did not resolve is a reported skip and asks no owner.
  const resolveRequest = yield* Schema.decodeUnknownEffect(ResolveRepeatLinesRequestSchema)({
    contextRef: candidate.contextRef,
    intent: candidate.intent,
    kind: 'REPEAT_LINES',
    scope: candidate.scope,
  }).pipe(Effect.catchTag('SchemaError', () => refuseInvalidChange(channel)));
  const resolution = yield* askCart(channel, resolveRequest);
  if (resolution.status !== 'RESOLVED') {
    return yield* channel.refuse({ code: 'INTERNAL_ERROR' });
  }
  if (!resolution.lines.some((line) => line.status === 'READY')) {
    return notRepeated(resolution.lines);
  }
  // 4-5. The owners are asked about exactly the resolved selections; the Cart verifies and seals the receipt.
  const candidateReceipt = yield* verifiedReceiptFor(channel, candidate, resolution.lines);
  // 6. The Cart's own Action, as the customer, creates the Cart (and replaces the confirmed one) as one effect.
  const action = yield* Schema.decodeUnknownEffect(RepeatOrderIntoCartPayloadSchema)({
    candidateReceipt,
    contextRef: candidate.contextRef,
    intent: candidate.intent,
    scope: candidate.scope,
  }).pipe(Effect.catchTag('SchemaError', () => refuseInvalidChange(channel)));
  const cartDelegation = yield* customer.delegate(CART);
  const result = yield* forwardOwnerIdempotentChange(
    channel,
    executeRepeatOrderIntoCartWithAuthorization(
      action,
      Redacted.value(cartDelegation.authorization),
      channel.correlationId,
      changeOwnerOptions(cartDelegation, channel.change.idempotencyKey),
    ),
  );
  if (result.outcome === 'NOTHING_INSERTED') {
    return notRepeated(resolution.lines);
  }
  // 7. Customer Context records what the Cart answered, under the same repeat identity.
  yield* recordRepeat(channel, customer, {
    counterpartyId,
    profileRef,
    repeatPurchaseIntentId: candidate.repeatPurchaseIntentId,
    replaceOpenCart,
    result,
    sourceOrderRef,
  });
  const body = resultBody(result);
  return answerChanged(body, body.revision);
});
