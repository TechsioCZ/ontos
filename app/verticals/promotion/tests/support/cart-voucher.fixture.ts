import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { DateTime, Effect, Schema } from 'effect';

import { CartVoucherMeaningSchema } from '../../shared/resources/promotion.ts';
import { createPromotionDraft, publishPromotion } from '../../src/services/lifecycle.service.ts';
import { promotionPersistenceFactory } from '../../src/services/persistence.service.ts';
import { normalizeVoucherCode } from '../../src/services/voucher.service.ts';

const REASON = 'E29 acceptance: a Voucher of a typed code';
const id = () => globalThis.crypto.randomUUID();

/**
 * One ranked, published Cart Voucher (10 percent) of the Seller for the Market, with the typed code provisioned for it.
 * The world supplies no prices or discount basis here: Pricing and TAX decide them for the actual Cart.
 */
export const seedCartVoucherOwner = Effect.fn('PromotionTest.seedCartVoucher')(function* seedCartVoucherOwner(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  input: { readonly code: string; readonly legalEntityId: string; readonly marketId: string },
) {
  const promotionId = id();
  const voucherId = id();
  const service = yield* promotionPersistenceFactory(transaction, scope);
  const generation = yield* service.lockForWrite;
  const at = yield* service.operationAt;
  const meaning = yield* Schema.decodeUnknownEffect(CartVoucherMeaningSchema)({
    activation: 'VOUCHER',
    benefit: { kind: 'PERCENTAGE', percentage: '10' },
    displayName: 'E29 acceptance voucher',
    effectivePeriod: { from: DateTime.formatIso(at) },
    eligibility: {
      commercialScopes: [{ channelId: 'B2C', marketId: input.marketId, sellingLegalEntityId: input.legalEntityId }],
    },
    family: 'CART_VOUCHER',
    target: 'MERCHANDISE_CART',
  });
  const draft = yield* createPromotionDraft({ meaning, promotionId }, at);
  const attribution = { actionInvocationId: id(), reason: REASON };
  yield* service.saveDraft(draft, undefined, attribution);
  // Publication alone makes the code resolvable, not selectable. Even a single offer needs an explicit priority.
  yield* service.setRanking('CART', [promotionId], 0, { actionInvocationId: id(), reason: REASON }, at);
  const published = yield* publishPromotion(draft, { expectedVersion: 1, operationAt: at });
  yield* service.savePublication(published, attribution);
  yield* service.provisionVoucher(
    {
      actionInvocationId: id(),
      normalizedCode: yield* normalizeVoucherCode(input.code),
      promotionId,
      reason: REASON,
      voucherId,
    },
    at,
  );
  yield* service.bump(generation);
  return { promotionId, voucherId };
});
