import { StockMovementSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import { DateTime, Effect, Schema } from 'effect';
import { assert, expect, it } from 'effect-rstest';

import { MerchandiseCommandSchema } from '../../shared/actions/apply-command.ts';
import type { MerchandiseState } from '../../shared/apis/records.ts';
import { evolveMerchandiseState } from '../../src/services/persistence.service.ts';
import { TEST_TAX } from '../support/tax-fixtures.ts';

// Variants are replaced as a whole. Stock recorded of one that goes, or of a product before its first priced variant,
// would belong to nothing: such a change is refused until the stock is settled.
type Command = typeof MerchandiseCommandSchema.Encoded;

const apply = (state: MerchandiseState, command: Command, step: number) =>
  Schema.decodeEffect(MerchandiseCommandSchema)(command).pipe(
    Effect.flatMap((decoded) =>
      evolveMerchandiseState(state, decoded, {
        actor: {
          principalId: '20000000-0000-4000-8000-000000000002',
          tenantId: '20000000-0000-4000-8000-000000000001',
        },
        now: DateTime.add(DateTime.makeUnsafe('2026-12-31T05:00:00Z'), { minutes: step }),
        resourceId: `step-${String(step)}`,
        tax: TEST_TAX,
      }),
    ),
  );
const priced = (name: string) => ({ attributes: name, name, priceMinor: 1000, sku: `SKU-${name}` });

type Sent = ReturnType<typeof priced> & { readonly id?: string };
/** As the product form sends a variant that has no price. */
const unpriced = ({ priceMinor: _price, ...variant }: Sent) => variant;
const added = (stored: readonly Sent[]) => [...stored, priced('new')];
const REFUSED = 'merchandise_stock_reconciliation_required';

/**
 * What comes of replacing the variants named `before` by those `after` makes of them, with five recorded in stock of
 * each variant of `stocked`, or of the product itself (null).
 */
const replaced = Effect.fnUntraced(function* replaced(
  before: readonly string[],
  stocked: readonly (string | null)[],
  after: (stored: readonly Sent[]) => readonly Partial<Sent>[],
) {
  const created = yield* apply(
    { movements: [], orders: [], products: [] },
    {
      _tag: 'CreateProduct',
      active: true,
      category: 'Synthetic',
      lowStockThreshold: 0,
      name: 'Product',
      priceMinor: 1000,
      sku: 'SKU-PRODUCT',
      taxClassificationCode: 'cz.vat.standard',
      unit: 'ks',
      ...(before.length > 0 && { variants: before.map(priced) }),
    },
    0,
  );
  const [product] = created.state.products;
  assert.isOk(product);
  const stored = (product.variants ?? []).flatMap(({ id, name }) =>
    id === undefined ? [] : [{ ...priced(name), id }],
  );
  const movements = stocked.map((name, index) => {
    const variantId = stored.find((variant) => variant.name === name)?.id;
    return StockMovementSchema.make({
      at: DateTime.makeUnsafe('2026-12-31T05:00:00Z'),
      delta: 5,
      id: StockMovementSchema.fields.id.make(`stock-${String(index)}`),
      productId: product.id,
      reason: 'RECEIPT',
      ...(variantId !== undefined && { variantId }),
    });
  });
  const command = yield* Schema.decodeUnknownEffect(MerchandiseCommandSchema)({
    _tag: 'UpdateProduct',
    id: product.id,
    patch: { variants: after(stored) },
  });
  const encoded = yield* Schema.encodeEffect(MerchandiseCommandSchema)(command);
  return yield* apply({ ...created.state, movements }, encoded, 1).pipe(
    Effect.as('replaced'),
    Effect.catchTag('MerchandiseLifecycleConflict', ({ code }) => Effect.succeed(code)),
  );
});

it.effect('a variant with stock cannot go or lose its price, one without stock can', () =>
  Effect.gen(function* removed() {
    for (const change of [
      (stored: readonly Sent[]) => stored.slice(1),
      (stored: readonly Sent[]) => stored.map((variant, index) => (index === 0 ? unpriced(variant) : variant)),
    ]) {
      expect(yield* replaced(['a', 'b'], ['a'], change)).toBe(REFUSED);
      expect(yield* replaced(['a', 'b'], ['b'], change)).toBe('replaced');
      expect(yield* replaced(['a', 'b'], [], change)).toBe('replaced');
    }
    expect(yield* replaced(['a', 'b'], ['a', 'b'], (stored) => stored)).toBe('replaced');
  }),
);

it.effect('stock of the product itself stops its first priced variant, and no later one', () =>
  Effect.gen(function* unassignedStock() {
    expect(yield* replaced([], [null], added)).toBe(REFUSED);
    expect(yield* replaced([], [], added)).toBe('replaced');
    expect(yield* replaced(['a'], [null], added)).toBe('replaced');
    // A variant without a price is none to sell yet.
    expect(yield* replaced([], [null], () => [unpriced(priced('new'))])).toBe('replaced');
  }),
);
