import { executeResolveVoucherCodeWithAuthorization } from '@app/promotion-contracts/resolve-voucher-code/client';
import { ResolveVoucherCodeRequestSchema } from '@app/promotion-contracts/resolve-voucher-code';
import type { ResolveVoucherCodeRequest } from '@app/promotion-contracts/resolve-voucher-code';
import { StorefrontCartChoiceRequestSchema } from '@app/commerce-storefront-api-contracts/carts';
import type {
  StorefrontCartChoiceRequest,
  StorefrontVoucherCodeTarget,
} from '@app/commerce-storefront-api-contracts/carts';
import { Effect, Match, Option, Redacted, Schema } from 'effect';

import { issueContextForDigest, purchaseCandidateDigestOf } from './cart-composition.ts';
import { openChange, refuseContext, refuseInvalidChange } from './cart-operations.ts';
import type { ChangeChannel, OpenedChange } from './cart-operations.ts';
import { admitCustomerAtPromotion } from './cart-evidence.ts';
import { callStorefrontOwner } from './channel-gateway.ts';
import { mapOwnerReadFailure } from './owner-outcome-mapping.ts';
import { signedInVoucherChoicesEnabled } from './signed-in-vouchers.ts';

/*
 * A typed Voucher Code of a visitor (#1957, ADR-0041). The code is lookup text: the edge hands it to Promotion once, for the
 * exact target the visitor states, together with the purchase-purpose context that is the visitor's authority, and receives
 * the owner's Voucher identity or the class of a refusal. The identity is what the Cart holds; the code is never held,
 * answered, logged or echoed, and every answer that is not an identity is one that names no code and no existence.
 */

const PROMOTION_AUDIENCE = 'promotion';

type EnteredCode = Extract<StorefrontCartChoiceRequest, { readonly kind: 'ENTER_VOUCHER_CODE' }>;

/** The target as the Promotion request states it, before its schema decodes it. */
type AskedTarget = (typeof ResolveVoucherCodeRequestSchema)['Encoded']['target'];

/** The held occurrence a Product Voucher targets, as the Promotion owner states an occurrence: exactly the one the Cart holds. */
const occurrenceOf = (current: OpenedChange['current'], lineId: string) =>
  Option.fromNullishOr(
    current.state === 'OPEN_CART' ? current.occurrences.find(({ occurrenceId }) => occurrenceId === lineId) : undefined,
  ).pipe(
    Option.map((held) => ({
      occurrenceId: held.occurrenceId,
      quantity: { amount: held.preparation?.resultingAmount ?? held.requested.amount, unitRef: held.requested.unitRef },
      selection: held.selection,
    })),
  );

const targetOf = (current: OpenedChange['current'], target: StorefrontVoucherCodeTarget): Option.Option<AskedTarget> =>
  target.kind === 'PRODUCT'
    ? occurrenceOf(current, target.lineId).pipe(Option.map((occurrence) => ({ kind: 'PRODUCT' as const, occurrence })))
    : Option.some({ kind: target.kind });

/** The Cart choice that holds the Voucher identity Promotion stated for the target the visitor named. */
const choiceOfResolved = (target: StorefrontVoucherCodeTarget, voucherId: string) =>
  Match.value(target).pipe(
    Match.discriminator('kind')('PRODUCT', ({ lineId }) => ({ kind: 'SET_PRODUCT_VOUCHER', lineId, voucherId })),
    Match.discriminator('kind')('CART', () => ({ kind: 'SET_CART_VOUCHER', voucherId })),
    Match.discriminator('kind')('SHIPPING', () => ({ kind: 'SET_SHIPPING_VOUCHER', voucherId })),
    Match.exhaustive,
  );

/** Whether the owner stated its identity for the very target that was asked. */
const isAskedTarget = (
  answered: { readonly kind: 'CART' | 'PRODUCT' | 'SHIPPING'; readonly occurrenceId?: string },
  asked: StorefrontVoucherCodeTarget,
) =>
  asked.kind === 'PRODUCT'
    ? answered.kind === 'PRODUCT' && answered.occurrenceId === asked.lineId
    : answered.kind === asked.kind;

/**
 * The Voucher choice a typed code identifies for its target, or the visitor's refusal. A signed-in customer is refused
 * before any owner is asked unless the operator enabled their Voucher choices (E29, #1957); where enabled, the customer's
 * own session first enters the read candidate at Promotion, and only then does the storefront workload ask Promotion which
 * Voucher the code identifies, so the workload never stands in for the customer. Whatever Promotion does not name a
 * Voucher for, a code it does not know, one that is disabled or no longer usable, and one that does not serve this
 * target, is the same answer: it tells no code from another and no existing code from a missing one.
 */
const resolveCode = Effect.fn('CartsIngress.resolveVoucherCode')(function* resolveCodeOf(
  channel: ChangeChannel,
  opened: OpenedChange,
  entered: EnteredCode,
) {
  const { base, current, marketContextRef, scope } = opened;
  const asked = targetOf(current, entered.target);
  if (Option.isNone(asked)) {
    // A line the Cart does not hold is the caller's stale view of it, as for any change of a held line.
    return yield* channel.refuse({ code: 'ACTION_REVISION_CONFLICT', status: 412 });
  }
  const target = asked.value;
  const candidate = { base, change: { kind: 'READ' }, marketContextRef, operation: 'READ' as const, scope };
  const candidateDigest = yield* purchaseCandidateDigestOf(channel, candidate);
  const context = yield* issueContextForDigest(channel, {
    candidateDigest,
    marketContextRef,
    operation: 'READ',
    scope,
  });
  if (context.kind === 'REFUSED') {
    return yield* refuseContext(channel, context, 'change');
  }
  if (channel.customer !== undefined) {
    // The customer's own first hop at Promotion for the candidate the code is read against: a decline is a refusal.
    yield* admitCustomerAtPromotion(channel, channel.customer, {
      candidateDigest,
      contextRef: context.contextRef,
    }).pipe(
      Effect.catchTag('EvidenceStopped', (stopped) =>
        stopped.reason === 'UNAVAILABLE'
          ? channel.refuse({ code: 'ACTION_SERVICE_UNAVAILABLE', retryable: true, status: 503 })
          : channel.refuse({ code: 'ACTION_PERMISSION_DENIED' }),
      ),
    );
  }
  const request: ResolveVoucherCodeRequest = yield* Schema.decodeUnknownEffect(ResolveVoucherCodeRequestSchema)({
    claim: { candidateDigest, operation: 'READ', purpose: 'PURCHASE', scope },
    contextRef: context.contextRef,
    target,
    voucherCode: entered.voucherCode,
  }).pipe(Effect.catchTag('SchemaError', () => refuseInvalidChange(channel)));
  const delegation = yield* channel.delegate(PROMOTION_AUDIENCE);
  const answer = yield* callStorefrontOwner(
    channel,
    executeResolveVoucherCodeWithAuthorization(
      request,
      Redacted.value(delegation.authorization),
      channel.correlationId,
      { baseUrl: delegation.apiBaseUrl, compositionRevision: delegation.compositionRevision },
    ),
    mapOwnerReadFailure,
  );
  if (answer.status === 'UNAVAILABLE') {
    return yield* channel.refuse({ code: 'ACTION_SERVICE_UNAVAILABLE', retryable: true, status: 503 });
  }
  if (answer.status === 'REJECTED') {
    return yield* channel.refuse({ code: 'ACTION_PERMISSION_DENIED' });
  }
  if (answer.status !== 'RESOLVED') {
    return yield* channel.refuse({ code: 'ACTION_INVALID_INPUT', status: 422 });
  }
  // The Cart holds the local identity, so verify its tenant before narrowing the owner reference.
  if (
    answer.voucherRef.tenantId !== channel.tenantId ||
    answer.candidateDigest !== candidateDigest ||
    !isAskedTarget(answer.target, entered.target)
  ) {
    return yield* channel.refuse({ code: 'INTERNAL_ERROR' });
  }
  return yield* Schema.decodeUnknownEffect(StorefrontCartChoiceRequestSchema)(
    choiceOfResolved(entered.target, answer.voucherRef.resourceId),
  ).pipe(Effect.catchTag('SchemaError', () => channel.refuse({ code: 'INTERNAL_ERROR' })));
});

/** The caller's side opened, and the Voucher choice the typed code identifies for its target. */
export const enterVoucherCode = Effect.fn('CartsIngress.enterVoucherCode')(function* enter(
  channel: ChangeChannel,
  query: { readonly marketId: string; readonly subject?: string | undefined },
  entered: EnteredCode,
) {
  if (channel.customer !== undefined) {
    const enabled = yield* signedInVoucherChoicesEnabled.pipe(
      Effect.catchTag('ConfigError', () => channel.refuse({ code: 'STOREFRONT_CONFIGURATION_UNAVAILABLE' })),
    );
    if (!enabled) {
      return yield* channel.refuse({ code: 'ACTION_PERMISSION_DENIED' });
    }
  }
  const opened = yield* openChange(channel, {
    change: { kind: 'ENTER_VOUCHER_CODE', target: entered.target },
    marketId: query.marketId,
    needsOpenCart: true,
    subject: query.subject,
  });
  return { choice: yield* resolveCode(channel, opened, entered), opened };
});
