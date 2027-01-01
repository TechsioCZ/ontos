import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { MerchandiseCommandSchema } from '../../shared/actions/apply-command.ts';
import type { ApplyUpsertSourceProductCommandSchema } from '../../shared/actions/apply-command.ts';
import type { MerchandiseState } from '../../shared/apis/records.ts';
import { evolveMerchandiseState } from '../../src/services/persistence.service.ts';
import type { TakenSourcePrice } from '../../src/services/source-price-order.ts';
import { TEST_TAX } from '../support/tax-fixtures.ts';

// A product the shop has no row of is not created while what the ERP states of its sales could not be read. Every row
// the shop has is copied as it was before the copy said so.
type Upsert = typeof ApplyUpsertSourceProductCommandSchema.Encoded;
type Variant = Upsert['variants'][number];
type Command = typeof MerchandiseCommandSchema.Encoded;

const start = DateTime.makeUnsafe('2026-12-31T05:00:00.000Z');
const instant = (minute: number) => DateTime.formatIso(DateTime.add(start, { minutes: minute }));
/** A variant counted in `unit`, as the copy sends it when the ERP states no terms of it. */
const counted = (minute: number, unit: 'ks' | 'm', stockOnHand: number, id = 'a'): Variant => ({
  catalogVariantId: `catalog-${id}`,
  priceNetMinor: 1000 + minute,
  priceSource: {
    observedAt: instant(minute),
    priceId: '30000000-0000-4000-8000-000000000001',
    priceKey: 'k',
    revision: minute,
  },
  sku: `NEW-${id}`,
  stockObservations: { main: instant(minute) },
  stockOnHand,
  unit,
});
const withTerms = (minute: number, variant: Variant): Variant => ({
  ...variant,
  minimumQuantity: 5,
  priceTiers: [{ minimumQuantity: 10, priceNetMinor: 900 }],
  termsStatedAt: instant(minute),
});
const unread = (variant: Variant): Variant => ({ ...variant, termsUnread: true });
const source = (...variants: Upsert['variants']): Upsert => ({
  _tag: 'UpsertSourceProduct',
  catalogProductId: 'catalog-product',
  erpCode: 'NEW-ERP',
  lifecycle: 'ACTIVE',
  name: 'ERP product',
  sourceRecordId: 'product:erpId:NEW-ERP',
  sourceUpdatedAt: '2026-11-20T10:00:00Z',
  variants,
});
const staffMade = {
  _tag: 'CreateProduct',
  active: true,
  category: 'Synthetic',
  lowStockThreshold: 0,
  name: 'Staff product',
  priceMinor: 1000,
  sku: 'NEW-a',
  taxClassificationCode: 'cz.vat.standard',
  unit: 'ks',
} as const;

const apply = Effect.fnUntraced(function* apply(commands: readonly Command[]) {
  const taken = new Map<string, TakenSourcePrice>();
  const answers: unknown[] = [];
  let state: MerchandiseState = { movements: [], orders: [], products: [] };
  for (const [index, command] of commands.entries()) {
    const change = yield* evolveMerchandiseState(state, yield* Schema.decodeEffect(MerchandiseCommandSchema)(command), {
      actor: {
        principalId: '20000000-0000-4000-8000-000000000002',
        tenantId: '20000000-0000-4000-8000-000000000001',
      },
      now: DateTime.add(start, { hours: -24 + index }),
      resourceId: `step-${String(index)}`,
      takenSourcePrices: taken,
      tax: TEST_TAX,
    });
    ({ state } = change);
    answers.push(change.sourceUpsert);
    for (const row of change.takenSourcePrices ?? []) {
      taken.set(row.catalogVariantId, row);
    }
  }
  return { answers, state, taken: [...taken.values()] };
});
const waits = { outcome: 'REFUSED', reason: 'SOURCE_FIGURES_INCOMPLETE' };

it.effect('a product the shop has no row of waits for terms that could not be read, and comes in its unit', () =>
  Effect.gen(function* newProduct() {
    for (const ids of [['a'], ['a', 'b']]) {
      // Inventory counts pieces; only the ERP would say that it sells metres.
      const refused = source(...ids.map((id) => unread(counted(1, 'ks', 40, id))));
      const waiting = yield* apply([refused, refused]);
      expect(waiting.answers).toMatchObject([waits, waits]);
      expect(waiting.state).toEqual({ movements: [], orders: [], products: [] });
      expect(waiting.taken).toEqual([]);

      // Read again, it is exactly what it would have been without the refusal.
      const readable = source(...ids.map((id) => withTerms(3, counted(3, 'm', 12, id))));
      const recovered = yield* apply([refused, readable]);
      const direct = yield* apply([readable]);
      expect(recovered.answers.at(-1)).toMatchObject({ outcome: 'CREATED' });
      const [product] = recovered.state.products;
      const [expected] = direct.state.products;
      const shown = ids.length === 1 ? [product] : product?.variants;
      expect(shown?.map((row) => row?.unit)).toEqual(ids.map(() => 'm'));
      expect({ ...product, createdAt: 0, priceHistory: 0, updatedAt: 0, variants: product?.variants?.length }).toEqual({
        ...expected,
        createdAt: 0,
        priceHistory: 0,
        updatedAt: 0,
        variants: expected?.variants?.length,
      });
    }
    // One variant that could not be read is enough: half of a product is none.
    const half = yield* apply([source(withTerms(1, counted(1, 'm', 4)), unread(counted(1, 'ks', 40, 'b')))]);
    expect(half.answers).toMatchObject([waits]);
  }),
);

it.effect('a product the ERP states no terms of is created as ever', () =>
  Effect.gen(function* ordinaryAbsence() {
    const { answers, state } = yield* apply([source(counted(1, 'ks', 40))]);
    expect(answers).toMatchObject([{ outcome: 'CREATED', stockTaken: ['catalog-a'] }]);
    expect(state.products[0]).toMatchObject({ currentPriceMinor: 1001, unit: 'ks' });
  }),
);

it.effect('every row the shop has is copied as the same write without the mark copies it', () =>
  Effect.gen(function* existingRows() {
    const imported = source(withTerms(1, counted(1, 'm', 40)));
    const group = source(...['a', 'b'].map((id) => withTerms(1, counted(1, 'm', 40, id))));
    const receipt = {
      _tag: 'RecordStockMovement',
      delta: 40,
      productId: 'step-0',
      reason: 'RECEIPT',
    } as const;
    const linked = source(withTerms(1, counted(1, 'ks', 30)));
    for (const [name, before, last] of [
      ['imported, another unit', [imported], [counted(3, 'ks', 7)]],
      ['imported, sold out', [imported], [counted(3, 'ks', 0)]],
      ['imported, its own unit', [imported], [counted(3, 'm', 7)]],
      [
        'imported, a new variant beside',
        [group],
        ['a', 'b', 'c'].map((id) => counted(3, 'ks', id === 'a' ? 0 : 7, id)),
      ],
      ['staff product, linked', [staffMade, receipt, linked], [counted(3, 'm', 7)]],
      ['staff product, linked, sold out', [staffMade, receipt, linked], [counted(3, 'm', 0)]],
      ['staff product, first link', [staffMade, receipt], [counted(3, 'm', 7)]],
      ['staff product, first link, sold out', [staffMade, receipt], [counted(3, 'ks', 0)]],
      ['staff product, tracking off', [staffMade], [counted(3, 'ks', 7)]],
    ] as const satisfies readonly (readonly [string, readonly Command[], readonly Variant[]])[]) {
      const marked = yield* apply([...before, source(...last.map(unread))]);
      const plain = yield* apply([...before, source(...last)]);
      expect({ name, ...marked }).toEqual({ name, ...plain });
      expect(marked.answers.at(-1)).toMatchObject({ outcome: 'UPDATED' });
    }
  }),
);
