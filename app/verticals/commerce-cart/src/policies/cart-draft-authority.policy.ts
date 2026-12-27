import type {
  OwnerAccessFacts,
  OwnerAuthorizationDecision,
  OwnerAuthorizationInput,
  OwnerAuthorizationOverlayService,
  ScopedTransactionExecutor,
} from '@app/core-runtime';
import type { CartDraftRejected } from '@app/commerce-cart-contracts/domain/cart-draft';
import { cartAuthorityForScope } from '../services/cart-population.service.ts';
import {
  AddCartItemPayloadSchema,
  ChangeCartChoicePayloadSchema,
  CartChangeCandidateMaterialSchema,
  ChangeCartItemPayloadSchema,
  ConfirmCartPriceTermsPayloadSchema,
  RemoveCartItemPayloadSchema,
} from '@app/commerce-cart-contracts/domain/cart-evaluation';
import type {
  CartChangeAuthority,
  CartChangeCandidateMaterial,
} from '@app/commerce-cart-contracts/domain/cart-evaluation';
import { cartScopeKey } from '@app/commerce-cart-contracts/domain/cart-scope';
import { and, eq } from 'drizzle-orm';
import { carts } from '../database/schema.ts';
import { Duration, Effect, Match, Option, Result, Schema } from 'effect';
import { Hex } from 'effect/encoding';
import { sha256Bytes } from '@app/core-runtime/crypto/sha256';
import type { CartScope } from '@app/commerce-cart-contracts/domain/cart-scope';
import { cartCandidateReceiptKey, openCartCandidateReceipt } from '../services/cart-candidate-receipt.ts';
import { productionPurchasingContextPort } from '../services/cart-owner-ports.ts';
import type { PurchasingContextAnswer, PurchasingContextPort } from '../services/cart-owner-ports.ts';
import {
  defineMicroverticalPolicy,
  denyPolicy,
  isVerifiedGatewayPrincipalContext,
  readVerifiedGatewayActor,
} from '@app/core-runtime';
import {
  CartRepeatCandidateMaterialSchema,
  CartRepeatPayloadSchema,
  RepeatHistoricalLineSchema,
} from '@app/commerce-cart-contracts/domain/cart-repeat';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import type { CartRepeatPayload } from '@app/commerce-cart-contracts/domain/cart-repeat';
import {
  CartTransferCandidateMaterialSchema,
  CartTransferPayloadSchema,
} from '@app/commerce-cart-contracts/domain/cart-transfer';
import type { CartTransferPayload } from '@app/commerce-cart-contracts/domain/cart-transfer';
import { CheckoutPayloadSchema } from '@app/commerce-cart-contracts/domain/checkout';
import type { CheckoutPayload } from '@app/commerce-cart-contracts/domain/checkout';
import type { CartCandidateAnswers } from '../services/cart-candidate-receipt.ts';
import { authorizeCheckout } from '../services/checkout-authority.ts';
import { InitializePopulationAuthorityPayloadSchema } from '../../shared/actions/initialize-population-authority.ts';
import { CreateCartDraftPayloadSchema } from '../../shared/actions/create-cart-draft.ts';
import { ReviseCartDraftPayloadSchema } from '../../shared/actions/revise-cart-draft.ts';
import { FinalizeCartCandidatePayloadSchema } from '../../shared/actions/finalize-cart-candidate.ts';
import { CloseCartDraftPayloadSchema } from '../../shared/actions/close-cart-draft.ts';

const cartModuleKey = 'commerce.cart';
const populationReadKeys: ReadonlySet<string> = new Set([
  'commerce.cart.api.open-selection-population',
  'commerce.cart.api.open-selection-population-v2',
]);
const initKey = 'commerce.cart.initialize-population-authority';
const sweepKey = 'commerce.cart.sweep-inactive-carts';
const createKey = 'commerce.cart.create-cart-draft';
const reviseKey = 'commerce.cart.revise-cart-draft';
const closeKey = 'commerce.cart.close-cart-draft';
const finalizeKey = 'commerce.cart.finalize-cart-candidate';
const addItemKey = 'commerce.cart.add-cart-item';
const changeChoiceKey = 'commerce.cart.change-cart-choice';
const changeItemKey = 'commerce.cart.change-cart-item';
const removeItemKey = 'commerce.cart.remove-cart-item';
const confirmPriceKey = 'commerce.cart.confirm-cart-price-terms';
const transferKey = 'commerce.cart.transfer-guest-cart';
const repeatKey = 'commerce.cart.repeat-order-into-cart';
const checkoutKey = 'commerce.cart.checkout';
const customerChangeKeys: ReadonlySet<string> = new Set([
  addItemKey,
  changeChoiceKey,
  changeItemKey,
  removeItemKey,
  confirmPriceKey,
  transferKey,
  repeatKey,
]);
const finalReadKey = 'commerce.cart.api.final-cart-candidate';
const preapprovalObservationReadKey = 'commerce.cart.api.preapproval-cart-observation';
/**
 * The reads the Commerce Storefront API edge asks. Each verifies the purchase-purpose context (or the workload) itself inside
 * its handler, so the owner plan only requires the selected company and a verified gateway principal.
 */
const edgeReadKeys: ReadonlySet<string> = new Set([
  'commerce.cart.api.cart-change-commit',
  'commerce.cart.api.checkout-entry',
  'commerce.cart.api.current-cart',
  'commerce.cart.api.delivery-offer-source',
  'commerce.cart.api.final-candidate-output',
  'commerce.cart.api.order-commitment-context',
  'commerce.cart.api.restore-cart',
  'commerce.cart.api.verify-purchase-candidate',
]);

// This pre-transaction policy checks caller targets only. Stored creator/SLE/CAS
// authorization is checked again by the transaction-scoped durable owner service.
const denied = () => Effect.fail(denyPolicy('cart_target_denied', 'The Cart command does not name its trusted Tenant'));

/**
 * The Cart Scope names the exact Tenant; whether the holder is the caller is proven by the verified purchasing context
 * and again under the Cart lock, never by this claim.
 */
const CustomerChangePayloadSchema = Schema.Union([
  AddCartItemPayloadSchema,
  ChangeCartChoicePayloadSchema,
  ChangeCartItemPayloadSchema,
  ConfirmCartPriceTermsPayloadSchema,
  RemoveCartItemPayloadSchema,
]);
const customerChangeTargetsTenant = (payload: typeof CustomerChangePayloadSchema.Type, tenantId: string): boolean =>
  payload.scope.tenantId === tenantId &&
  (payload.base.kind === 'NO_OPEN_CART' || payload.base.cartRef.tenantId === tenantId);

const CustomerOperationPayloadSchema = Schema.Union([
  CustomerChangePayloadSchema,
  CartTransferPayloadSchema,
  CartRepeatPayloadSchema,
]);
const isCustomerOperationPayload = Schema.is(CustomerOperationPayloadSchema);
const isRepeatPayload = Schema.is(CartRepeatPayloadSchema);
const isTransferPayload = Schema.is(CartTransferPayloadSchema);

/** The one tenant a customer operation names, whichever of the customer changes, the transfer or the repeat it is. */
const customerOperationTargetsTenant = (
  payload: typeof CustomerOperationPayloadSchema.Type,
  tenantId: string,
): boolean => {
  if (isRepeatPayload(payload)) {
    return payload.scope.tenantId === tenantId && payload.intent.sourceOrderRef.tenantId === tenantId;
  }
  if (isTransferPayload(payload)) {
    return payload.target.scope.tenantId === tenantId && payload.source.scope.tenantId === tenantId;
  }
  return customerChangeTargetsTenant(payload, tenantId);
};

const isCheckoutPayload = Schema.is(CheckoutPayloadSchema);
const CustomerWritePayloadSchema = Schema.Union([CustomerOperationPayloadSchema, CheckoutPayloadSchema]);
const isCustomerWritePayload = Schema.is(CustomerWritePayloadSchema);

/** Whether a customer write (a change, the transfer, the repeat or a Checkout step) names only the trusted Tenant. */
const customerWriteTargetsTenant = (
  actionKey: string,
  payload: typeof CustomerWritePayloadSchema.Type,
  tenantId: string,
): boolean => {
  if (customerChangeKeys.has(actionKey) && isCustomerOperationPayload(payload)) {
    return customerOperationTargetsTenant(payload, tenantId);
  }
  return actionKey === checkoutKey && isCheckoutPayload(payload) && payload.scope.tenantId === tenantId;
};

const finalizeTargetsTenant = (payload: typeof FinalizeCartCandidatePayloadSchema.Type, tenantId: string) =>
  payload.cartRef.tenantId === tenantId && payload.requestRef.tenantId === tenantId;

export const cartDraftAuthorityPolicy = defineMicroverticalPolicy<unknown, typeof cartModuleKey>({
  evaluate: ({ action, payload, principal }) => {
    if (action.owningModuleKey !== cartModuleKey) {
      return denied();
    }
    if (action.actionKey === initKey) {
      return Schema.is(InitializePopulationAuthorityPayloadSchema)(payload) ? Effect.void : denied();
    }
    if (action.actionKey === createKey && Schema.is(CreateCartDraftPayloadSchema)(payload)) {
      return payload.entries.every(
        ({ quantity, selection }) =>
          quantity.unitRef.tenantId === principal.tenantId && selection.productRef.tenantId === principal.tenantId,
      )
        ? Effect.void
        : denied();
    }
    if (action.actionKey === reviseKey && Schema.is(ReviseCartDraftPayloadSchema)(payload)) {
      return payload.cartRef.tenantId === principal.tenantId &&
        payload.entries.every(
          (entry) =>
            entry.kind === 'RETAIN' ||
            (entry.quantity.unitRef.tenantId === principal.tenantId &&
              entry.selection.productRef.tenantId === principal.tenantId),
        )
        ? Effect.void
        : denied();
    }
    if (action.actionKey === finalizeKey && Schema.is(FinalizeCartCandidatePayloadSchema)(payload)) {
      return finalizeTargetsTenant(payload, principal.tenantId) ? Effect.void : denied();
    }
    if (action.actionKey === closeKey && Schema.is(CloseCartDraftPayloadSchema)(payload)) {
      return payload.cartRef.tenantId === principal.tenantId ? Effect.void : denied();
    }
    return isCustomerWritePayload(payload) && customerWriteTargetsTenant(action.actionKey, payload, principal.tenantId)
      ? Effect.void
      : denied();
  },
  owningModuleKey: cartModuleKey,
  policyKey: 'commerce.cart.cart-draft-authority.v1',
});

const deniedOwnerDecision = (failure: CartDraftRejected): OwnerAuthorizationDecision =>
  Match.value(failure.code).pipe(
    Match.whenOr('cart_permission_denied', 'cart_not_found', 'cart_closed', () => 'denied' as const),
    Match.whenOr(
      'cart_authority_unavailable',
      'cart_entry_invalid',
      'cart_input_invalid',
      'cart_population_unavailable',
      'cart_revision_conflict',
      () => 'unavailable' as const,
    ),
    Match.exhaustive,
  );

const cartResourceType = 'commerce.cart.cart';
const targetModuleKey = `${cartModuleKey}.target.moduleKey` as const;
const targetResourceType = `${cartModuleKey}.target.resourceType` as const;
const targetResourceId = `${cartModuleKey}.target.resourceId` as const;

/**
 * The one Cart record a draft command acts on (O70). Facts are never authority: the gate decides the
 * capability, and the transaction-scoped owner service proves that this exact Cart belongs to the
 * acting Client, is OPEN and lives in the selected Legal Entity.
 */
export const cartTargetOwnerFacts = (
  cartRef: Readonly<{ moduleId: string; resourceId: string }>,
): OwnerAccessFacts => ({
  [targetModuleKey]: cartRef.moduleId,
  [targetResourceId]: cartRef.resourceId,
  [targetResourceType]: cartResourceType,
});

const candidateFact = `${cartModuleKey}.candidate.material` as const;
const contextFact = `${cartModuleKey}.candidate.contextRef` as const;
const scopeKeyFact = `${cartModuleKey}.candidate.scopeKey` as const;
const receiptFact = `${cartModuleKey}.candidate.receipt` as const;
const companionContextFact = `${cartModuleKey}.candidate.companionContextRef` as const;

/** The facts of a write, with the receipt it presents when it presents one: the replay opens it, nothing else does. */
const withReceipt = (facts: OwnerAccessFacts, receipt: string | undefined): OwnerAccessFacts =>
  receipt === undefined ? facts : { ...facts, [receiptFact]: receipt };

/**
 * What a customer write is about, stated as owner facts: the canonical candidate, the purchasing context reference and
 * the Cart Scope identity. They grant nothing; the replay check reads them to verify the same candidate again.
 */
export const customerCartChangeOwnerFacts = <Payload extends CartChangeAuthority>(
  payload: Payload,
  changeOf: (payload: Payload) => CartChangeCandidateMaterial['change'],
): OwnerAccessFacts => {
  const material = Result.getOrElse(
    Schema.encodeResult(Schema.fromJsonString(CartChangeCandidateMaterialSchema))({
      base: payload.base,
      change: changeOf(payload),
      operation: 'PREPARE',
      scope: payload.scope,
      version: 'cart-change-candidate.v1',
    }),
    () => '',
  );
  return withReceipt(
    {
      [candidateFact]: material,
      [contextFact]: payload.contextRef,
      [scopeKeyFact]: cartScopeKey(payload.scope),
    },
    payload.candidateReceipt,
  );
};

/**
 * What a transfer is about, stated as owner facts: the exact candidate of the Retail side, its purchasing context
 * reference and its Cart Scope identity. They grant nothing; the service verifies both sides again for every attempt.
 */
export const cartTransferOwnerFacts = (payload: CartTransferPayload): OwnerAccessFacts => {
  const material = {
    base: payload.target.base,
    counterpart: payload.source.base,
    scope: payload.target.scope,
    side: 'TARGET',
    version: 'cart-transfer-candidate.v1',
  } as const;
  const encoded = Result.getOrElse(
    Schema.encodeResult(Schema.fromJsonString(CartTransferCandidateMaterialSchema))(
      payload.choice === undefined ? material : { ...material, choice: payload.choice },
    ),
    () => '',
  );
  return withReceipt(
    {
      [candidateFact]: encoded,
      [companionContextFact]: payload.source.contextRef,
      [contextFact]: payload.target.contextRef,
      [scopeKeyFact]: cartScopeKey(payload.target.scope),
    },
    payload.target.candidateReceipt,
  );
};

const encodeRepeatLinesText = Schema.encodeResult(Schema.fromJsonString(Schema.Array(RepeatHistoricalLineSchema)));

/** What a repeat is about, stated as owner facts; the service verifies the exact repeat material again for every attempt. */
export const cartRepeatOwnerFacts = (payload: CartRepeatPayload): OwnerAccessFacts => {
  const { intent } = payload;
  const linesText = Result.getOrElse(encodeRepeatLinesText(intent.lines), () => '');
  const material = {
    linesDigest: bytesToHex(sha256(utf8ToBytes(linesText))),
    repeatPurchaseIntentId: intent.repeatPurchaseIntentId,
    scope: payload.scope,
    sourceOrderRef: intent.sourceOrderRef,
    version: 'cart-repeat-candidate.v2',
  } as const;
  const encoded = Result.getOrElse(
    Schema.encodeResult(Schema.fromJsonString(CartRepeatCandidateMaterialSchema))(
      intent.replaceOpenCart === undefined ? material : { ...material, replaceOpenCart: intent.replaceOpenCart },
    ),
    () => '',
  );
  return withReceipt(
    { [candidateFact]: encoded, [contextFact]: payload.contextRef, [scopeKeyFact]: cartScopeKey(payload.scope) },
    payload.candidateReceipt,
  );
};

const checkoutProofFact = `${cartModuleKey}.checkout.proof` as const;
const encodeCheckoutProof = Schema.encodeResult(Schema.fromJsonString(CheckoutPayloadSchema));
const decodeCheckoutProof = Schema.decodeUnknownResult(Schema.fromJsonString(CheckoutPayloadSchema));

/**
 * What a Checkout step is about, stated as owner facts: its proofs (scope, purchase-purpose context, receipt, Cart and
 * presented revision) and its intent without the customer's choices, so no contact or address reaches the overlay. They
 * grant nothing; the replay check reads them to verify the Checkout authority again.
 */
export const checkoutOwnerFacts = (payload: CheckoutPayload): OwnerAccessFacts => {
  const proof: CheckoutPayload =
    payload.intent.kind === 'REVIEW' ? { ...payload, intent: { choices: {}, kind: 'REVIEW' } } : payload;
  return {
    [checkoutProofFact]: Result.getOrElse(encodeCheckoutProof(proof), () => ''),
    [scopeKeyFact]: cartScopeKey(payload.scope),
  };
};

const ownedCartTarget = (
  facts: OwnerAccessFacts | undefined,
): Readonly<{ moduleId: string; resourceId: string; resourceType: string }> | undefined => {
  const moduleId = facts?.[targetModuleKey];
  const resourceId = facts?.[targetResourceId];
  const resourceType = facts?.[targetResourceType];
  return moduleId === undefined || resourceId === undefined || resourceType === undefined
    ? undefined
    : { moduleId, resourceId, resourceType };
};

const matchingOwnerScope = (transaction: ScopedTransactionExecutor, input: OwnerAuthorizationInput) =>
  transaction.scope.tenantId === input.scope.tenantId && transaction.scope.legalEntityId === input.scope.legalEntityId;

export type CartOwnerAuthorityPlan =
  | { readonly kind: 'allowed' }
  | {
      readonly kind: 'cart_write';
      readonly resource: Readonly<{ moduleId: string; resourceId: string; resourceType: string }>;
    }
  | { readonly kind: 'denied' }
  | { readonly kind: 'initialization' }
  | { readonly kind: 'population' };
const deniedPlan: CartOwnerAuthorityPlan = { kind: 'denied' };
const allowedPlan: CartOwnerAuthorityPlan = { kind: 'allowed' };

/**
 * Read authority of the Cart surfaces. Both Cart reads are bound to the verified gateway principal:
 * the transaction-scoped read service enforces exact service grants for consumption and matches the
 * persisted buyer (or an explicit service grant) for source-revision recovery.
 */
const planReadAuthority = (input: OwnerAuthorizationInput): CartOwnerAuthorityPlan => {
  if (input.operationKey === 'commerce.cart.api.direct-submission') {
    const actor = readVerifiedGatewayActor(input.scope);
    return input.scope.legalEntityId !== undefined &&
      isVerifiedGatewayPrincipalContext(input.scope) &&
      actor?.appId === 'commerce-order' &&
      actor.principalId !== input.scope.principalId
      ? allowedPlan
      : deniedPlan;
  }
  if (
    input.operationKey === 'commerce.cart.api.cart-delivery-basis' ||
    input.operationKey === finalReadKey ||
    input.operationKey === preapprovalObservationReadKey ||
    edgeReadKeys.has(input.operationKey)
  ) {
    return input.scope.legalEntityId !== undefined && isVerifiedGatewayPrincipalContext(input.scope)
      ? allowedPlan
      : deniedPlan;
  }
  if (populationReadKeys.has(input.operationKey)) {
    return input.scope.legalEntityId === undefined ? { kind: 'population' } : deniedPlan;
  }
  return deniedPlan;
};

const planWriteAuthority = (input: OwnerAuthorizationInput): CartOwnerAuthorityPlan => {
  if (input.operationKey === initKey) {
    return input.scope.legalEntityId === undefined ? { kind: 'initialization' } : deniedPlan;
  }
  if (input.operationKey === createKey) {
    return input.scope.legalEntityId === undefined ? deniedPlan : { kind: 'population' };
  }
  if (input.operationKey === sweepKey) {
    // The sweep reads its candidates without a lock; the population root is taken by the first close, like a write's.
    return input.scope.legalEntityId === undefined ? deniedPlan : allowedPlan;
  }
  if (customerChangeKeys.has(input.operationKey) || input.operationKey === checkoutKey) {
    // The customer's authority is the purchasing context verified inside the handler; the Cart lock is taken only
    // for the write, never held while the owners are asked.
    return input.scope.legalEntityId === undefined ? deniedPlan : allowedPlan;
  }
  if (input.operationKey !== reviseKey && input.operationKey !== closeKey && input.operationKey !== finalizeKey) {
    return deniedPlan;
  }
  const resource = ownedCartTarget(input.ownerFacts);
  return resource === undefined || input.scope.legalEntityId === undefined
    ? deniedPlan
    : { kind: 'cart_write', resource };
};

/**
 * The pure owner plan of one Cart operation: which Cart-owned state must be proven before the
 * command runs. It names no Core permission - the gate owns the capability (O62, O70).
 */
export const cartOwnerAuthorityPlan = (input: OwnerAuthorizationInput): CartOwnerAuthorityPlan =>
  input.operation === 'read' ? planReadAuthority(input) : planWriteAuthority(input);

const authorizeCartOwner = Effect.fn('CartDraftAuthorityPolicy.authorizeCartOwner')(
  function* authorizeCartOwnerEffect(transaction: ScopedTransactionExecutor, input: OwnerAuthorizationInput) {
    if (!matchingOwnerScope(transaction, input)) {
      return 'denied' as const;
    }
    const plan = cartOwnerAuthorityPlan(input);
    if (plan.kind === 'denied') {
      return 'denied' as const;
    }
    if (plan.kind === 'allowed') {
      return 'allowed' as const;
    }
    const authority = cartAuthorityForScope(transaction, input.scope);
    if (plan.kind === 'initialization') {
      yield* authority.assertInitializationAuthority();
    } else if (plan.kind === 'population') {
      yield* authority.assertPopulationAuthority();
    } else {
      yield* authority.assertCartWriteAuthority(plan.resource);
    }
    return 'allowed' as const;
  },
  Effect.catchTag('CartDraftRejected', (failure) => failure.pipe(deniedOwnerDecision, Effect.succeed)),
);

/**
 * The current decision for a replay of a committed customer change (E29 #1973). Core does not run the handler for a
 * stored reply, so this is the only place the replay is judged: the purchasing context is verified again for the very
 * candidate the first request stated, and the Cart this scope recorded must still be held by the same holder. A
 * Storefront Client, a key or a Principal alone prove nothing; an owner that cannot answer is `unavailable`, never an
 * allow, so the replay is retried and no stored reply reaches a customer whose authority is gone.
 */
/**
 * The purchasing context of a replay as the receipt of its own send proves it: the Cart cannot ask Customer Context as
 * the customer, so a replay is judged on a receipt the Cart sealed for exactly this candidate and still current. The
 * edge sends a fresh one with every retry, so the context window of the first send is never the retry's.
 */
const verifiedByReceipt = Effect.fn('CartDraftAuthorityPolicy.verifiedByReceipt')(function* verifyByReceipt(input: {
  readonly companionContextRef: string | undefined;
  readonly contextRef: string;
  readonly material: string;
  readonly receipt: string;
  readonly scope: CartScope;
  readonly transfer: boolean;
}) {
  const key = yield* cartCandidateReceiptKey.pipe(Effect.option);
  if (Option.isNone(key)) {
    return { status: 'UNAVAILABLE' } as const satisfies PurchasingContextAnswer;
  }
  const digest = yield* sha256Bytes(
    globalThis.crypto,
    new TextEncoder().encode(input.material),
    Duration.seconds(2),
  ).pipe(Effect.map((bytes) => Hex.encode(bytes)));
  const opened = yield* openCartCandidateReceipt(
    key.value,
    {
      sellingLegalEntityId: input.scope.sellingLegalEntityId,
      storefrontId: input.scope.storefrontId,
      tenantId: input.scope.tenantId,
    },
    {
      companionContextRef: input.transfer ? input.companionContextRef : undefined,
      contextRef: input.contextRef,
      digest,
      operation: 'PREPARE',
      receipt: input.receipt,
    },
  );
  return Option.isSome(opened)
    ? ({ disclosure: opened.value.disclosure, status: 'VERIFIED' } as const satisfies PurchasingContextAnswer)
    : ({ status: 'MISMATCH' } as const satisfies PurchasingContextAnswer);
});

/** The Cart Scope a replayed candidate states, and whether it is the candidate of the Retail side of a transfer or a PREPARE. */
const replayedScopeOf = (transfer: boolean, candidate: string) =>
  transfer
    ? Result.map(
        Schema.decodeUnknownResult(Schema.fromJsonString(CartTransferCandidateMaterialSchema))(candidate),
        (material) => ({ scope: material.scope, valid: material.side === 'TARGET' }),
      )
    : Result.map(
        Schema.decodeUnknownResult(Schema.fromJsonString(CartChangeCandidateMaterialSchema))(candidate),
        (material) => ({ scope: material.scope, valid: material.operation === 'PREPARE' }),
      );

/**
 * Whether the scope a replay states is not the one the acting authority is in. The Storefront is the one Shell proved for
 * the acting application, as in the write itself (#1972): a reply recorded in one Storefront is never replayed to an
 * operation proven for another, and never when none is proven.
 */
const replayScopeRefused = (cartScope: CartScope, input: OwnerAuthorizationInput, factScopeKey: string): boolean =>
  cartScope.tenantId !== input.scope.tenantId ||
  cartScope.sellingLegalEntityId !== input.scope.legalEntityId ||
  input.scope.trustedStorefrontId === undefined ||
  cartScope.storefrontId !== input.scope.trustedStorefrontId ||
  cartScopeKey(cartScope) !== factScopeKey ||
  (cartScope.holder.kind === 'PRINCIPAL' && cartScope.holder.principalId !== input.scope.principalId);

const authorizeCustomerChangeReplay = Effect.fn('CartDraftAuthorityPolicy.authorizeCustomerChangeReplay')(
  function* authorizeCustomerChangeReplayEffect(
    transaction: ScopedTransactionExecutor,
    input: OwnerAuthorizationInput,
    purchasingContext: PurchasingContextPort,
  ) {
    const facts = input.ownerFacts;
    const candidate = facts?.[candidateFact];
    const contextRef = facts?.[contextFact];
    const factScopeKey = facts?.[scopeKeyFact];
    if (candidate === undefined || contextRef === undefined || factScopeKey === undefined) {
      return 'denied' as const;
    }
    const transfer = input.operationKey === transferKey;
    const stated = replayedScopeOf(transfer, candidate);
    if (
      Result.isFailure(stated) ||
      !stated.success.valid ||
      replayScopeRefused(stated.success.scope, input, factScopeKey)
    ) {
      return 'denied' as const;
    }
    const cartScope = stated.success.scope;
    const receipt = facts?.[receiptFact];
    const answer =
      receipt === undefined
        ? yield* purchasingContext.verify({
            candidateMaterial: candidate,
            contextRef,
            operation: 'PREPARE',
            scope: cartScope,
          })
        : yield* verifiedByReceipt({
            companionContextRef: facts?.[companionContextFact],
            contextRef,
            material: candidate,
            receipt,
            scope: cartScope,
            transfer,
          });
    if (answer.status === 'UNAVAILABLE') {
      return 'unavailable' as const;
    }
    if (answer.status !== 'VERIFIED') {
      return 'denied' as const;
    }
    const recorded = yield* transaction
      .select({ creatorPrincipalId: carts.creatorPrincipalId, guestSessionRef: carts.guestSessionRef })
      .from(carts)
      .where(and(eq(carts.tenantId, input.scope.tenantId), eq(carts.scopeKey, factScopeKey)));
    const { holder } = cartScope;
    // The scope key already names the holder; this states it again on the stored rows. A Guest session never replays
    // for a Principal's Cart (and the reverse), and a scope that recorded nothing has no reply to give.
    const sameHolder =
      recorded.length > 0 &&
      recorded.every((row) =>
        holder.kind === 'PRINCIPAL'
          ? row.creatorPrincipalId === holder.principalId && row.guestSessionRef === null
          : row.creatorPrincipalId === null && row.guestSessionRef === holder.continuity.guestSessionRef,
      );
    return sameHolder ? ('allowed' as const) : ('denied' as const);
  },
  Effect.orElseSucceed(() => 'unavailable' as const),
);

/**
 * Whether a freshly verified Checkout authority may receive the saved reply of a step (E33 #2153, #2113). It is stricter
 * than running the step: a saved reply of any intent may carry the customer's choices or terms, so the read right alone
 * never releases one (a fresh step with a new key decides what a reader sees), and the result of a submission is
 * released only to a caller who may still submit for this purchase.
 */
const checkoutReplayReleases = (intent: CheckoutPayload['intent']['kind'], answers: CartCandidateAnswers): boolean => {
  if (answers.disclosure !== 'CONTENT') {
    return false;
  }
  return intent === 'SUBMIT' || intent === 'RECOVER'
    ? answers.checkoutAuthority === 'SUBMIT'
    : answers.checkoutAuthority === 'PREPARE' || answers.checkoutAuthority === 'SUBMIT';
};

export type CheckoutReplayVerdict =
  | { readonly kind: 'denied' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'verified'; readonly payload: CheckoutPayload; readonly scopeKey: string };
const deniedReplay: CheckoutReplayVerdict = { kind: 'denied' };
const unavailableReplay: CheckoutReplayVerdict = { kind: 'unavailable' };

/**
 * The Checkout authority of a replay, judged on the fresh proofs of the retry exactly as a new step judges it, and then
 * the stricter release rule. It reads no Cart state; a denied authority is `denied` and an owner that cannot answer is
 * `unavailable`, and neither releases a reply.
 */
export const verifyCheckoutReplay = Effect.fn('CartDraftAuthorityPolicy.verifyCheckoutReplay')(
  function* verifyCheckoutReplayEffect(input: OwnerAuthorizationInput) {
    const facts = input.ownerFacts;
    const proof = facts?.[checkoutProofFact];
    const scopeKey = facts?.[scopeKeyFact];
    if (proof === undefined || scopeKey === undefined) {
      return deniedReplay;
    }
    const decoded = decodeCheckoutProof(proof);
    if (Result.isFailure(decoded) || replayScopeRefused(decoded.success.scope, input, scopeKey)) {
      return deniedReplay;
    }
    const payload = decoded.success;
    return yield* authorizeCheckout(payload, input.scope).pipe(
      Effect.map(({ answers }): CheckoutReplayVerdict =>
        checkoutReplayReleases(payload.intent.kind, answers) ? { kind: 'verified', payload, scopeKey } : deniedReplay,
      ),
      Effect.catchTag('CartChangeRejected', (failure) =>
        Effect.succeed(failure.code === 'cart_authority_denied' ? deniedReplay : unavailableReplay),
      ),
    );
  },
  Effect.orElseSucceed(() => unavailableReplay),
);

export interface RecordedCartHolder {
  readonly creatorPrincipalId: string | null;
  readonly guestSessionRef: string | null;
}

/** Whether exactly one Cart is recorded under the step's Cart and scope, and for the very holder the scope names. */
export const recordedForHolder = (holder: CartScope['holder'], recorded: readonly RecordedCartHolder[]): boolean => {
  const [row] = recorded;
  return (
    recorded.length === 1 &&
    row !== undefined &&
    (holder.kind === 'PRINCIPAL'
      ? row.creatorPrincipalId === holder.principalId && row.guestSessionRef === null
      : row.creatorPrincipalId === null && row.guestSessionRef === holder.continuity.guestSessionRef)
  );
};

/**
 * The current decision for a replay of a committed Checkout step. Core does not run the handler for a saved reply, so
 * this is the only place the replay is judged: the Checkout authority is verified again (`verifyCheckoutReplay`), and the
 * very Cart the step named must still be recorded for the same holder, OPEN or CLOSED.
 */
const authorizeCheckoutReplay = Effect.fn('CartDraftAuthorityPolicy.authorizeCheckoutReplay')(
  function* authorizeCheckoutReplayEffect(transaction: ScopedTransactionExecutor, input: OwnerAuthorizationInput) {
    const verdict = yield* verifyCheckoutReplay(input);
    if (verdict.kind !== 'verified') {
      return verdict.kind;
    }
    const recorded = yield* transaction
      .select({ creatorPrincipalId: carts.creatorPrincipalId, guestSessionRef: carts.guestSessionRef })
      .from(carts)
      .where(
        and(
          eq(carts.tenantId, input.scope.tenantId),
          eq(carts.cartId, verdict.payload.cartId),
          eq(carts.scopeKey, verdict.scopeKey),
        ),
      );
    return recordedForHolder(verdict.payload.scope.holder, recorded) ? ('allowed' as const) : ('denied' as const);
  },
  Effect.orElseSucceed(() => 'unavailable' as const),
);

/**
 * The Cart owner rule over its own state (O67-Q1, O70). A Cart deployment registers only its own
 * module, so an entrypoint of another module is answered by the gate alone. Only a customer change and a Checkout step
 * opt into the replay recheck; every other Cart action keeps the earlier behaviour of never being judged again on replay.
 */
export const makeCartOwnerAuthorizationOverlay = (
  purchasingContext: PurchasingContextPort,
): OwnerAuthorizationOverlayService => ({
  authorize: (transaction, input) =>
    input.owningModuleKey === cartModuleKey
      ? authorizeCartOwner(transaction, input)
      : Effect.succeed('allowed' as const),
  authorizeReplay: (transaction, input) => {
    if (input.owningModuleKey !== cartModuleKey) {
      return Effect.succeed('allowed' as const);
    }
    if (input.operationKey === checkoutKey) {
      return authorizeCheckoutReplay(transaction, input);
    }
    return customerChangeKeys.has(input.operationKey)
      ? authorizeCustomerChangeReplay(transaction, input, purchasingContext)
      : Effect.succeed('allowed' as const);
  },
});
export const cartOwnerAuthorizationOverlay: OwnerAuthorizationOverlayService = makeCartOwnerAuthorizationOverlay(
  productionPurchasingContextPort,
);
