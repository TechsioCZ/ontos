// @rstest-environment happy-dom
// A storefront order's detail as a fulfilment clerk reads it: who is billed (person, company, IČO, DIČ, address,
// e-mail, phone), who receives the goods where (recipient, phone, address), each line's quantity in its unit, and
// the card payment's provider reference. Every value is one the order stores; none hides in the free-text note.
// The detail renders with the module's real i18n and router.
import { text, unmountAll } from '@app/admin-ui/testing/module-ui';
import { CZ_VAT_STANDARD } from '@app/shared-contracts/cz-vat-classifications';
import { browserNetwork, pinTestDocument, shellGatewayIssuer } from '@app/shared-contracts/testing/http-double';
import { Array as EffectArray, DateTime, Effect, Layer, Option, Schema } from 'effect';
import { constVoid } from 'effect/Function';
import { afterEach, expect, it } from 'effect-rstest';
import { MerchandiseCommandSchema } from '../../shared/actions/apply-command.ts';
import { decodeOrderDocument, orderRowOf } from '../../src/services/merchandise-store.ts';
import { evolveMerchandiseState } from '../../src/services/persistence.service.ts';
import { TEST_TAX } from '../support/tax-fixtures.ts';
import { OrderSchema } from '../../shared/apis/records.ts';
import type { Order } from '../../shared/apis/records.ts';
import { OrderDetailContent } from '../../src/routes/[lang]/prodej/objednavky/order-detail-content.tsx';
import type { CustomerDirectory } from '../../src/routes/[lang]/prodej/objednavky/customers-directory.ts';
import { moduleText, mountInRoute } from '../support/module-ui.ts';

const czech = moduleText('cs');
const network = browserNetwork(shellGatewayIssuer({ merchandise: '/merchandise-api' }).application);
const placed = '2026-12-17T11:28:02.213Z';

const billingAddress = { city: 'Praha', country: 'CZ', postalCode: '110 00', street: 'Fakturační 381' };

/** The stored shape of a storefront order (as OBJ-2026-0047 on STABLE), billed in Praha and delivered to Brno. */
const storefrontOrder = (delivery: { readonly city: string; readonly postalCode: string; readonly street: string }) =>
  Schema.decodeUnknownSync(OrderSchema)({
    billingAddress,
    billingCompany: { dic: 'CZ91217393', ico: '91217393', name: 'Strojírna Test s.r.o.' },
    channel: 'STOREFRONT',
    contact: { email: 'nakup@strojirna.example', name: 'Jana Fakturová', phone: '601 038 011' },
    createdAt: placed,
    deliveryAddress: { ...delivery, country: 'CZ' },
    deliveryRecipient: { firstName: 'Petr', lastName: 'Skladník', phone: '702 555 123' },
    id: '5a6916bc-1d63-4f9a-b9cf-a04f336edbcf',
    lines: [
      {
        productId: 'product-20698',
        productName: 'ŠROUB DIN 933',
        quantity: 1003,
        sku: '10093300050040',
        taxClassificationCode: CZ_VAT_STANDARD,
        unit: 'ks',
        unitPriceMinor: 64,
        variantId: 'item-5045',
        variantName: 'M 5 × 40',
        vatRate: 21,
      },
    ],
    market: {
      currency: 'CZK',
      exchangeRate: '1',
      marketCode: 'AKROS-CZ',
      marketId: 'e57c614d-3911-5a52-941e-29168b1db5e4',
      roundingMinor: 1,
    },
    note: 'Strojírna Test s.r.o.; IČ: 91217393; DIČ: CZ91217393',
    number: 'OBJ-2026-0047',
    partyId: 'storefront-guest',
    payment: {
      label: 'Platba kartou (demo)',
      method: 'ONLINE_GATEWAY',
      priceMinor: 0,
      provider: 'MOCK_HOSTED',
      providerRef: 'mock-5ff27fde-c381-2755-d99a-e1a17e27f55c',
      status: 'PAID',
    },
    pricesIncludeVat: true,
    shipping: { label: 'PPL – doručení na adresu', method: 'PPL', priceMinor: 12_900, vatRate: 21 },
    status: 'NEW',
    totalMinor: 77_092,
    totalVatMinor: 13_380,
    updatedAt: placed,
  });

const customers: CustomerDirectory = {
  active: [],
  entries: [],
  nameOf: () => null,
  reload: constVoid,
  status: 'ready',
};

const mountDetail = (order: Order) =>
  Effect.gen(function* mount() {
    yield* pinTestDocument;
    yield* mountInRoute(
      <OrderDetailContent
        busy={false}
        canCleanupDemo={false}
        canEditOrders={false}
        canWrite={false}
        currentPrincipalId={undefined}
        customers={customers}
        detail={{
          movesStock: true,
          order,
          products: [],
          revision: 1,
          status: 'ready',
          vat: { rates: [], regime: 'VAT_PAYER' },
        }}
        editing={false}
        erpReporting={false}
        onClose={constVoid}
        onEdited={constVoid}
        onEditingChange={constVoid}
        revision={1}
      />,
    );
  });

/** The labelled block (`section`) whose heading is `title`, as its text. */
const block = (title: string) =>
  Option.getOrThrow(
    Option.fromNullishOr(
      [...document.querySelectorAll('section')].find(
        (section) => section.querySelector('h3')?.textContent?.trim() === title,
      )?.textContent,
    ),
  );

afterEach(unmountAll);

it.live('shows who is billed and who receives the goods where, in two labelled blocks', () =>
  Effect.gen(function* billedAndDelivered() {
    yield* Layer.build(network);
    yield* mountDetail(storefrontOrder({ city: 'Brno', postalCode: '602 00', street: 'Skladová 7' }));
    const billing = block(czech('merchandise.pages.orders.detail.billing'));
    expect(billing).toContain('Jana Fakturová');
    expect(billing).toContain('Strojírna Test s.r.o.');
    expect(billing).toContain('91217393');
    expect(billing).toContain('CZ91217393');
    expect(billing).toContain('Fakturační 381, 110 00 Praha, CZ');
    expect(billing).toContain('nakup@strojirna.example');
    expect(billing).toContain('601 038 011');
    const delivery = block(czech('merchandise.pages.orders.detail.delivery'));
    expect(delivery).toContain('Petr Skladník');
    expect(delivery).toContain('702 555 123');
    expect(delivery).toContain('Skladová 7, 602 00 Brno, CZ');
    expect(delivery).not.toContain('Jana Fakturová');
  }),
);

it.live('says so when the goods go to the billing address', () =>
  Effect.gen(function* sameAddress() {
    yield* Layer.build(network);
    yield* mountDetail(storefrontOrder(billingAddress));
    expect(block(czech('merchandise.pages.orders.detail.delivery'))).toContain(
      czech('merchandise.pages.orders.detail.sameAsBilling'),
    );
  }),
);

it.live('shows each quantity in its unit and the card payment reference', () =>
  Effect.gen(function* linesAndPayment() {
    yield* Layer.build(network);
    yield* mountDetail(storefrontOrder({ city: 'Brno', postalCode: '602 00', street: 'Skladová 7' }));
    const quantity = [...document.querySelectorAll('td')].map((cell) => cell.textContent?.replaceAll(/\s/gu, ' '));
    expect(quantity).toContain('1 003 ks');
    expect(text()).not.toContain('Při objednání');
    expect(text()).not.toContain('Pokyn k dodání');
    expect(text()).toContain('mock-5ff27fde-c381-2755-d99a-e1a17e27f55c');
  }),
);

it.live('shows the amount and reference for accounting when payment reached a cancelled order', () =>
  Effect.gen(function* paidAfterCancellation() {
    yield* Layer.build(network);
    const order = storefrontOrder(billingAddress);
    const review = {
      ...order,
      payment: {
        label: 'Kartou',
        method: 'ONLINE_GATEWAY',
        priceMinor: 0,
        provider: 'COMGATE',
        providerRef: 'CG-2',
        status: 'PENDING',
      },
      paymentsAfterCancellation: [
        { currency: 'CZK', paidAt: order.createdAt, providerRef: 'CG-LATE', totalMinor: 77_092 },
      ],
      status: 'CANCELLED',
    } as const;
    yield* mountDetail(review);
    expect(text()).toContain('Předat účetní k vrácení');
    expect(text()).toContain('CG-LATE');
    expect(text()).toContain('770,92');
    expect(text()).not.toContain('Čeká na zaplacení');
  }),
);

it.live('shows the original card receipt separately from COD, without implying a refund or changing collection', () =>
  Effect.gen(function* reviewPayment() {
    yield* Layer.build(network);
    const order = storefrontOrder(billingAddress);
    const review = {
      ...order,
      payment: { label: 'Dobírka', method: 'CASH_ON_DELIVERY', priceMinor: 4000, status: 'UNPAID' },
      paymentsForReview: [{ currency: 'CZK', paidAt: order.createdAt, providerRef: 'CG-REVIEW', totalMinor: 113_000 }],
      status: 'SHIPPED',
      totalMinor: 117_000,
    } as const;
    yield* mountDetail(review);
    expect(text()).toContain('CG-REVIEW');
    expect(text()).toContain('Dobírka');
    expect(text()).toContain('peníze nebyly vráceny');
    expect(text()).not.toContain('Předat účetní k vrácení');
  }),
);

const stockImport = (stock: readonly number[], sourceUpdatedAt: string) =>
  ({
    _tag: 'UpsertSourceProduct',
    catalogProductId: 'adhesive',
    erpCode: 'TEST-001',
    lifecycle: 'ACTIVE',
    name: 'Lepidlo',
    sourceRecordId: 'product:erpId:TEST-001',
    sourceUpdatedAt,
    variants: stock.map((stockOnHand, index) => ({
      catalogVariantId: `variant-${index}`,
      priceNetMinor: 1000,
      sku: `SKU-${index}`,
      stockOnHand,
    })),
  }) as const;

for (const [shipTogether, instruction] of [
  [false, 'Částečné dodání povoleno'],
  [true, 'Odeslat objednávku najednou'],
] as const) {
  it.live(`keeps each AKROS variant's checkout availability after restocking with ${instruction}`, () =>
    Effect.gen(function* orderAvailability() {
      yield* Layer.build(network);
      const input = {
        actor: {
          principalId: '20000000-0000-4000-8000-000000000002',
          tenantId: '20000000-0000-4000-8000-000000000001',
        },
        akrosStorefront: true,
        now: DateTime.makeUnsafe(placed),
        resourceId: 'order-availability',
        tax: TEST_TAX,
      };
      const command = Schema.decodeUnknownEffect(MerchandiseCommandSchema);
      const stock = stockImport([6, 150, 0], placed);
      const imported = yield* evolveMerchandiseState(
        { movements: [], orders: [], products: [] },
        yield* command(stock),
        input,
      );
      const checkout = yield* evolveMerchandiseState(
        imported.state,
        yield* command({
          _tag: 'PlaceStorefrontOrder',
          clientRequestId: 'availability-submission',
          contact: { email: 'orders@example.test', name: 'Test' },
          deliveryAddress: billingAddress,
          lines: stock.variants.map(({ catalogVariantId }) => ({
            expectedUnitPriceMinor: 1000,
            productId: 'symmy-adhesive',
            quantity: 100,
            variantId: `symmy-${catalogVariantId}`,
          })),
          paymentMethod: 'CASH_ON_DELIVERY',
          shippingMethod: 'PPL',
          shipTogether,
        }),
        input,
      );
      expect(checkout.storefrontOrder).toMatchObject({ issues: [], outcome: 'PLACED' });
      const later = '2026-12-18T12:00:00.000Z';
      const changed = yield* evolveMerchandiseState(checkout.state, yield* command(stockImport([100, 0, 100], later)), {
        ...input,
        now: DateTime.makeUnsafe(later),
        resourceId: 'restock',
      });
      expect(changed.sourceUpsert?.outcome).toBe('UPDATED');
      const row = yield* orderRowOf(
        { legalEntityId: 'company', tenantId: input.actor.tenantId },
        EffectArray.getUnsafe(changed.state.orders, 0),
      );
      yield* mountDetail(yield* decodeOrderDocument(row.document));
      expect(block(czech('merchandise.pages.orders.detail.delivery'))).toContain(instruction);
      const rows = [...document.querySelectorAll('tbody tr')].map((line) => line.textContent);
      expect(rows).toEqual([
        expect.stringContaining('100 ks celkem · 6 ks skladem · 94 ks na objednání'),
        expect.stringContaining('100 ks celkem · 100 ks skladem · 0 ks na objednání'),
        expect.stringContaining('100 ks celkem · 0 ks skladem · 100 ks na objednání'),
      ]);
    }),
  );
}
