import { CartHolderSchema, CartScopeSchema } from '@app/commerce-cart-contracts/domain/cart-scope';
import { CartRefSchema } from '@app/commerce-cart-contracts/resources/cart';
import {
  CartTransferPayloadSchema,
  cartTransferScopeRefusal,
  decideCartTransfer,
} from '@app/commerce-cart-contracts/domain/cart-transfer';
import type { CartTransferSide } from '@app/commerce-cart-contracts/domain/cart-transfer';
import {
  RepeatPurchaseResultSchema,
  classifyRepeatOutcome,
  isEvidencedRepeatChange,
} from '@app/commerce-cart-contracts/domain/cart-repeat';
import { Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { cartId, guestHolder, retailHolder, tenantId } from '../support/cart-draft-fixture.ts';

const cartRef = Schema.decodeUnknownSync(CartRefSchema)({
  moduleId: 'commerce.cart',
  resourceId: cartId,
  resourceType: 'commerce.cart.cart',
  tenantId,
});
const open = (occurrenceCount: number, revision = 1): CartTransferSide => ({
  occurrenceCount,
  state: 'OPEN',
  version: { cartRef, revision },
});
const absent: CartTransferSide = { state: 'ABSENT' };

const scope = (overrides: Partial<typeof CartScopeSchema.Encoded> = {}) =>
  Schema.decodeUnknownSync(CartScopeSchema)({
    channelId: 'B2C',
    holder: Schema.encodeSync(CartHolderSchema)(guestHolder),
    marketId: '60000000-0000-4000-8000-000000000001',
    sellingLegalEntityId: '30000000-0000-4000-8000-000000000001',
    storefrontId: '70000000-0000-4000-8000-000000000001',
    tenantId,
    ...overrides,
  });
const retail = Schema.encodeSync(CartHolderSchema)(retailHolder);
const counterparty = {
  kind: 'PRINCIPAL',
  principalId: '20000000-0000-4000-8000-000000000001',
  purchasingSubject: { counterpartyResourceId: 'c', kind: 'COUNTERPARTY' },
} as const;

describe('Guest-to-Retail transfer decision (#1934)', () => {
  it('transfers into a missing or empty target on its own and never merges', () => {
    expect(decideCartTransfer({ source: open(2), target: absent })).toEqual({ into: 'NEW_TARGET', kind: 'TRANSFER' });
    expect(decideCartTransfer({ source: open(2), target: open(0) })).toEqual({
      into: 'EMPTY_TARGET',
      kind: 'TRANSFER',
    });
    // a choice that was not needed does not turn an empty target into a replacement
    expect(decideCartTransfer({ choice: 'KEEP_RETAIL', source: open(2), target: open(0) })).toEqual({
      into: 'EMPTY_TARGET',
      kind: 'TRANSFER',
    });
  });

  it('asks the customer when both Carts hold content and decides nothing alone', () => {
    expect(decideCartTransfer({ source: open(1), target: open(3) })).toEqual({ kind: 'CHOICE_REQUIRED' });
    expect(decideCartTransfer({ choice: 'KEEP_RETAIL', source: open(1), target: open(3) })).toEqual({
      kind: 'KEEP_TARGET',
    });
    expect(decideCartTransfer({ choice: 'USE_GUEST', source: open(1), target: open(3) })).toEqual({
      into: 'REPLACED_TARGET',
      kind: 'TRANSFER',
    });
  });

  it('never lets an empty or missing Guest Cart touch the Retail Cart, whatever was chosen', () => {
    for (const target of [absent, open(0), open(4)]) {
      for (const source of [absent, open(0)]) {
        expect(decideCartTransfer({ choice: 'USE_GUEST', source, target })).toEqual({ kind: 'NOTHING_TO_TRANSFER' });
      }
    }
  });

  it('moves intent only inside one Tenant, seller, Channel, Storefront and Market, from Guest to Retail', () => {
    const source = scope();
    const target = scope({ holder: retail });
    expect(cartTransferScopeRefusal(source, target)).toBeUndefined();
    expect(
      cartTransferScopeRefusal(source, scope({ holder: retail, tenantId: '10000000-0000-4000-8000-000000000002' })),
    ).toBe('TENANT_DIFFERS');
    expect(
      cartTransferScopeRefusal(
        source,
        scope({ holder: retail, sellingLegalEntityId: '30000000-0000-4000-8000-000000000002' }),
      ),
    ).toBe('SELLER_DIFFERS');
    expect(
      cartTransferScopeRefusal(source, scope({ holder: retail, storefrontId: '70000000-0000-4000-8000-000000000002' })),
    ).toBe('STOREFRONT_DIFFERS');
    expect(
      cartTransferScopeRefusal(source, scope({ holder: retail, marketId: '60000000-0000-4000-8000-000000000002' })),
    ).toBe('MARKET_DIFFERS');
    expect(cartTransferScopeRefusal(source, scope({ channelId: 'B2B', holder: retail }))).toBe('CHANNEL_DIFFERS');
    expect(cartTransferScopeRefusal(source, source)).toBe('HOLDER_KINDS');
    expect(cartTransferScopeRefusal(source, scope({ holder: counterparty }))).toBe('HOLDER_KINDS');
  });

  it('requires each side to state its own purchasing context and exact base', () => {
    const decoded = Schema.decodeUnknownOption(CartTransferPayloadSchema)({ source: {}, target: {} });
    expect(Option.isNone(decoded)).toBe(true);
  });
});

const quantity = (amount: string, unit = 'u-1') => ({
  amount,
  unitRef: { moduleId: 'commerce.catalog', resourceId: unit, resourceType: 'commerce.catalog.product-unit', tenantId },
});

const skipped = (reason: 'CURRENT_RULE_UNAVAILABLE' | 'NOT_PURCHASABLE') => ({
  outcome: 'SKIPPED' as const,
  reason,
  sourceLineRef: 's',
});

describe('Repeat Order Cart side (#1976)', () => {
  it('admits a CHANGED line only with the Normalization evidence of both quantities', () => {
    const changed = (requested: string, resulting: string, unit = 'u-1') => ({
      cartLineRef: 'l1',
      changeReason: 'QUANTITY_NORMALIZATION' as const,
      outcome: 'CHANGED' as const,
      requestedQuantity: quantity(requested, unit),
      resultingQuantity: quantity(resulting),
      sourceLineRef: 's1',
    });
    expect(isEvidencedRepeatChange(quantity('1.50'), changed('1.5', '2'))).toBe(true);
    // requested is not the historical one
    expect(isEvidencedRepeatChange(quantity('1.5'), changed('2', '3'))).toBe(false);
    // nothing changed
    expect(isEvidencedRepeatChange(quantity('1.5'), changed('1.5', '1.50'))).toBe(false);
    // another unit
    expect(isEvidencedRepeatChange(quantity('1.5'), changed('1.5', '2', 'u-2'))).toBe(false);
  });

  it('separates a proven absence of repeatable lines from a rule that could not be read', () => {
    expect(classifyRepeatOutcome([skipped('NOT_PURCHASABLE'), skipped('NOT_PURCHASABLE')])).toEqual({
      kind: 'NOTHING',
      reason: 'NO_REPEATABLE_LINES',
    });
    expect(classifyRepeatOutcome([skipped('NOT_PURCHASABLE'), skipped('CURRENT_RULE_UNAVAILABLE')])).toEqual({
      kind: 'NOTHING',
      reason: 'CURRENT_RULE_UNAVAILABLE',
    });
    expect(
      classifyRepeatOutcome([
        skipped('CURRENT_RULE_UNAVAILABLE'),
        { cartLineRef: 'c', outcome: 'ADDED', sourceLineRef: 's2' },
      ]),
    ).toEqual({ kind: 'INSERT' });
  });

  it('has no result shape that can carry a price, discount, address, permission or approval', () => {
    const declaration = JSON.stringify(RepeatPurchaseResultSchema.ast);
    expect(declaration).not.toMatch(/price|discount|address|permission|approval|tax/iu);
  });
});
