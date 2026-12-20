import { randomUUID } from 'node:crypto';

import { testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { writeTestTenantScopes } from '@app/core-runtime/testing/tenant-access';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { assert, expect, it } from 'effect-rstest';
import { Effect, Layer, Schema } from 'effect';
import { FetchHttpClient, HttpBody } from 'effect/http';
import { Reactivity } from 'effect/reactivity';

import { executeBuyerInvoicesWithAuthorization } from '../../packages/commerce-order-contracts/src/api/buyer-invoices-client.ts';
import { BuyerInvoicesResponseSchema } from '../../packages/commerce-order-contracts/src/apis/buyer-invoices.ts';
import { ORDER_BUYER_PORTAL_ROLE } from '../../packages/commerce-order-contracts/src/portal-roles.ts';
import { CheckoutPurchaseProposalSchema } from '../../verticals/commerce-customer-context/shared/domain/purchasing-approval.ts';
import { OrderAcceptanceBundleSchema } from '../../verticals/commerce-order/shared/domain/order-commitment.ts';
import {
  gatewayBuyerPrincipalId,
  gatewayConfirmation,
  gatewayLegalEntityId,
  gatewayQuotation,
  gatewayTenantId,
  makeGatewayConsumptionState,
} from '../../verticals/commerce-order/tests/support/order-approval-gateway-state.ts';
import { prepareEnrolledSymmyTenant } from './support/symmy-c14-enrolled-tenant.mts';
import type { EnrolledSymmyTenantScopeInput } from './support/symmy-c14-enrolled-tenant.mts';
import {
  internalProductSource,
  makeInternalC14ProductRouteTemplate,
  makeInternalC14ReplayBody,
} from './support/symmy-c14-product-plan.mts';

/*
 * The orders export and the invoices import through the real Shell, the operator's route enrollment command, the real
 * Symmy, Catalog and Commerce Order owners and worker, Postgres and SpiceDB.
 *
 * The ordered Variant is one the products route imported. The accepted Orders are written as Commerce Order's own rows
 * (Bundle, Attempt, Order) from the module's Acceptance Bundle fixture, with the addresses and instructions of a
 * proposal the checkout rule accepts: this suite does not run a checkout. Their buyers are not ERP customers, so the
 * orders carry no `customerId` and no `ico`.
 */

const catalogModule = 'commerce.catalog';
const orderModule = 'commerce.order';
const orderApp = 'commerce-order';
const sourceIssuer = 'INTERNAL_C14_ORDERS_ERP';
const sourceNamespace = 'INTERNAL_C14_ORDERS';
const services = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(Reactivity.layer),
  Layer.provideMerge(FetchHttpClient.layer),
);
const VariantRowsSchema = Schema.Tuple([
  Schema.Struct({ product_id: Schema.String.check(Schema.isUUID()), variant_id: Schema.String.check(Schema.isUUID()) }),
]);
const InvoiceItemsSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      effects: Schema.Array(Schema.Struct({ status: Schema.String })),
      invoiceNumber: Schema.String,
      orderNumber: Schema.String,
      outcome: Schema.String,
    }),
  ),
});
const StoredInvoicesSchema = Schema.Array(
  Schema.Struct({
    amount: Schema.String,
    currency_code: Schema.String,
    invoice_number: Schema.String,
    issued_at: Schema.String,
    order_number: Schema.String,
    source_issuer_id: Schema.String,
  }),
);
const JsonRecordSchema = Schema.Record(Schema.String, Schema.Json);
const decodeRecord = Schema.decodeUnknownEffect(JsonRecordSchema);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));
const operation = (moduleId: string, entrypointKey: string) => ({ entrypointKey, moduleId, schemaVersion: '1' });
const enrollmentSource = (entityKind: string) => ({
  entityKind,
  issuerId: sourceIssuer,
  sourceNamespace,
  sourceRecordId: `enrollment-${entityKind.toLowerCase()}`,
});
/** The access scopes and Ready fences Core's Tenant bootstrap writes. */
const initializeScopes = ({ admin, legalEntityId, principalId, tenantId }: EnrolledSymmyTenantScopeInput) =>
  testCoreDatabase.pipe(
    Effect.provideService(PgClient.PgClient, admin),
    Effect.flatMap((core) => writeTestTenantScopes(core, { legalEntityIds: [legalEntityId], principalId, tenantId })),
  );

const delivery = {
  address: {
    addressLine1: 'Skladová 12',
    addressLine2: 'Hala B',
    city: 'Brno',
    companyName: 'Odběratel s.r.o., pobočka Brno',
    countryCode: 'CZ',
    phone: '+420777000111',
    postalCode: '60200',
    recipientName: 'Jan Skladník',
  },
  carrier: 'DPD',
};
const billingAddress = {
  addressLine1: 'Fakturační 1',
  city: 'Praha',
  companyName: 'Odběratel s.r.o.',
  countryCode: 'CZ',
  dic: 'CZ12345678',
  email: 'fakturace@odberatel.example.test',
  phone: '+420222333444',
  postalCode: '11000',
};
const orderInstructions = {
  completeDeliveryOnly: true,
  customerOrderNumber: 'PO-2026-0042',
  note: 'Volat před dodáním',
};
const firstOrder = { committedAt: '2026-11-01T10:00:00.000Z', orderNumber: '0000000001' };
const secondOrder = { committedAt: '2026-11-02T10:00:00.000Z', orderNumber: '0000000002' };
const unknownOrderNumber = '0000000099';
const accepted = 'accepted';
const currency = 'CZK';

/** A committed Order with the Bundle and Attempt it hangs on, written as Commerce Order's own rows. */
const seedAcceptedOrder = Effect.fn('SymmyC14Orders.seedAcceptedOrder')(function* seedAcceptedOrder(
  admin: PgClient.PgClient,
  order: {
    readonly bundle: typeof JsonRecordSchema.Type;
    readonly buyerPrincipalId: string;
    readonly committedAt: string;
    readonly legalEntityId: string;
    readonly orderNumber: string;
    readonly tenantId: string;
  },
) {
  const { buyerPrincipalId, committedAt, legalEntityId, orderNumber, tenantId } = order;
  const hash = 'a'.repeat(64);
  const snapshot = yield* encodeJson(order.bundle);
  const times = yield* encodeJson({ acceptedAt: committedAt, committedAt });
  const [bundleId, attemptId, orderId, requestId] = ['bundle', 'attempt', 'order', 'request'].map(
    (kind) => `${kind}-${orderNumber}`,
  );
  yield* admin`insert into commerce_order.acceptance_bundles(tenant_id,legal_entity_id,bundle_id,buyer_principal_id,approval_request_id,bundle_hash,snapshot)
    values(${tenantId},${legalEntityId},${bundleId},${buyerPrincipalId},${requestId},${hash},${snapshot}::jsonb)`;
  yield* admin`insert into commerce_order.commitment_attempts(tenant_id,legal_entity_id,attempt_id,bundle_id,bundle_hash,buyer_principal_id,commitment_correlation_id,created_at,updated_at,revision,status)
    values(${tenantId},${legalEntityId},${attemptId},${bundleId},${hash},${buyerPrincipalId},${attemptId},now(),now(),1,'READY')`;
  yield* admin`insert into commerce_order.committed_orders(tenant_id,legal_entity_id,order_id,attempt_id,approval_request_id,snapshot,order_number,committed_at)
    values(${tenantId},${legalEntityId},${orderId},${attemptId},${requestId},${times}::jsonb,${orderNumber},${committedAt}::timestamptz)`;
});

/** The order as the ERP reads it. Exact: no `customerId` and no `ico` for a buyer the ERP does not know. */
const expectedOrder = ({ committedAt, orderNumber }: typeof firstOrder) => ({
  billingAddress: {
    city: billingAddress.city,
    company: billingAddress.companyName,
    countryCode: billingAddress.countryCode,
    dic: billingAddress.dic,
    email: billingAddress.email,
    phone: billingAddress.phone,
    postalCode: billingAddress.postalCode,
    street: billingAddress.addressLine1,
  },
  completeDeliveryOnly: true,
  createdAt: committedAt,
  currencyCode: currency,
  customerOrderNumber: orderInstructions.customerOrderNumber,
  deliveryAddress: {
    city: delivery.address.city,
    company: delivery.address.companyName,
    countryCode: delivery.address.countryCode,
    name: delivery.address.recipientName,
    phone: delivery.address.phone,
    postalCode: delivery.address.postalCode,
    street: 'Skladová 12, Hala B',
  },
  dic: billingAddress.dic,
  email: billingAddress.email,
  lines: [
    {
      discount: '0',
      fees: [],
      lineTotal: '10',
      name: 'INTERNAL_C14 native Product',
      quantity: '3',
      sku: internalProductSource.initialVariantIdentifier,
      taxAmount: '0',
      unitPrice: '10',
      vatRate: '21',
    },
  ],
  note: orderInstructions.note,
  orderNumber,
  payment: { method: 'PREPAID' },
  phone: billingAddress.phone,
  shipment: { carrier: delivery.carrier },
  totals: { discount: '0', fees: [], shipping: '0', subtotal: '10', tax: '0', total: '10' },
  updatedAt: committedAt,
});

const firstInvoice = {
  amount: '12.10',
  invoiceNumber: 'FV-2026-0001',
  issuedAt: '2026-11-05',
  orderNumber: firstOrder.orderNumber,
};
const creditNote = {
  amount: '-2.10',
  invoiceNumber: 'DOB-2026-0001',
  issuedAt: '2026-11-20',
  orderNumber: firstOrder.orderNumber,
};
const otherBuyersInvoice = {
  amount: '12.10',
  invoiceNumber: 'FV-2026-0002',
  issuedAt: '2026-11-06',
  orderNumber: secondOrder.orderNumber,
};
const orphanInvoice = {
  amount: '1.00',
  invoiceNumber: 'FV-2026-0099',
  issuedAt: '2026-11-07',
  orderNumber: unknownOrderNumber,
};
type InvoiceRow = typeof firstInvoice;
const invoiceBody = ({ amount, invoiceNumber, issuedAt, orderNumber }: InvoiceRow) => ({
  amount,
  currencyCode: currency,
  invoiceNumber,
  issuedAt,
  orderNumber,
});
const storedInvoice = ({ amount, invoiceNumber, issuedAt, orderNumber }: InvoiceRow) => ({
  amount,
  currency_code: currency,
  invoice_number: invoiceNumber,
  issued_at: issuedAt,
  order_number: orderNumber,
  source_issuer_id: sourceIssuer,
});
const outcomesOf = (answer: typeof InvoiceItemsSchema.Type) =>
  answer.items.map(({ invoiceNumber, orderNumber, outcome }) => [orderNumber, invoiceNumber, outcome]);
const correctedInvoice = { ...firstInvoice, amount: '14.52' };
const invoices = [firstInvoice, creditNote, otherBuyersInvoice, orphanInvoice].map(invoiceBody);
const invoiceOutcomes = [
  [firstInvoice.orderNumber, firstInvoice.invoiceNumber, accepted],
  [creditNote.orderNumber, creditNote.invoiceNumber, accepted],
  [otherBuyersInvoice.orderNumber, otherBuyersInvoice.invoiceNumber, accepted],
  [orphanInvoice.orderNumber, orphanInvoice.invoiceNumber, 'not_accepted'],
];

it.live(
  'INTERNAL_C14 accepted Orders are exported with everything the ERP needs, and their ERP invoices are stored once and shown to their buyer',
  () =>
    Effect.scoped(
      Effect.gen(function* ordersAndInvoices() {
        const tenant = yield* prepareEnrolledSymmyTenant({
          // The buyer of the first Order holds what the Order buyer portal role holds.
          administratorCapabilities: [...ORDER_BUYER_PORTAL_ROLE.capabilities],
          initializeScopes,
          integrationWorkloads: [
            'integration.symmy-admit',
            'integration.symmy-poll',
            'commerce.catalog.symmy-product-import',
            'commerce.catalog.symmy-product-read',
            'commerce.catalog.symmy-variant-gtin',
            'commerce.catalog.symmy-variant-gtin-read',
            'commerce.catalog.symmy-variant-localized-facts',
            'commerce.pricing.source-write',
            'commerce.market-catalog.source-read',
            'commerce.order.symmy-order-read',
            'commerce.order.symmy-invoice-import',
          ],
          ownerApps: ['symmy-integration', 'catalog', 'pricing', 'commerce-market-catalog', orderApp],
        });
        const { admin, client, headers, legalEntityId, shell, tenantId } = tenant;
        // The invoice import is the executor's: the enrolled system Principal holds its workload.
        expect(tenant.heldWorkloads).toEqual(expect.arrayContaining(['commerce.order.symmy-invoice-import']));

        const productsRouteId = randomUUID();
        const invoicesRouteId = randomUUID();
        const productPolicy = { policyId: 'INTERNAL_C14_ORDERS_PRODUCTS', revision: 'v1' };
        const invoicePolicy = { policyId: 'INTERNAL_C14_ORDERS_INVOICES', revision: 'v1' };
        const environment = yield* tenant.environmentFor([
          { ...productPolicy, routeId: productsRouteId },
          { ...invoicePolicy, routeId: invoicesRouteId },
        ]);
        const route = {
          legalEntityId,
          mappingVersion: internalProductSource.mappingVersion,
          routeRevision: internalProductSource.routeRevision,
        };
        const enrolled = yield* Effect.all(
          [
            tenant.enroll(environment, {
              ...route,
              configuration: makeInternalC14ProductRouteTemplate({
                marketId: randomUUID(),
                sourceRouteId: randomUUID(),
                unitRef: {
                  moduleId: catalogModule,
                  resourceId: randomUUID(),
                  resourceType: 'commerce.catalog.product-unit',
                  tenantId,
                },
              }),
              lifecyclePolicy: productPolicy,
              routeId: productsRouteId,
              routeKey: 'productsBatch',
            }),
            tenant.enroll(environment, {
              ...route,
              configuration: {
                items: [
                  {
                    effects: [
                      {
                        effectKey: 'accepted-orders-read',
                        operation: operation(orderModule, 'commerce.order.api.accepted-orders'),
                      },
                      {
                        effectKey: 'variant-codes-read',
                        operation: operation(catalogModule, 'commerce.catalog.api.variant-codes'),
                      },
                    ],
                    itemKey: 'accepted-order-read',
                    source: enrollmentSource('ORDER'),
                  },
                ],
              },
              routeId: randomUUID(),
              routeKey: 'adminOrders',
            }),
            tenant.enroll(environment, {
              ...route,
              configuration: {
                items: [
                  {
                    effects: [
                      {
                        effectKey: 'order-invoice',
                        operation: operation(orderModule, 'commerce.order.import-order-invoices'),
                      },
                    ],
                    itemKey: 'invoice',
                    source: enrollmentSource('INVOICE'),
                  },
                ],
              },
              lifecyclePolicy: invoicePolicy,
              routeId: invoicesRouteId,
              routeKey: 'invoicesBatch',
            }),
          ],
          { concurrency: 1 },
        );
        expect(enrolled).toEqual(['enrolled', 'enrolled', 'enrolled']);
        yield* tenant.startOwners(environment, [
          ['catalog', '/catalog-api'],
          [orderApp, '/commerce-order-api'],
          ['symmy-integration', '/symmy-integration-api'],
        ]);
        yield* tenant.startWorker(environment);

        // One Product with one Variant, imported by the real products route and its worker.
        const productJob = yield* tenant.submitJob(
          'products/batch',
          'INTERNAL_C14_ORDERS_PRODUCT',
          makeInternalC14ReplayBody(),
        );
        if (productJob.status !== 'completed_all') {
          yield* tenant.refused(`The product job ended ${productJob.status}`);
        }
        const [variant] =
          yield* admin`select product_id, variant_id from catalog.product_variants where tenant_id=${tenantId}`.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(VariantRowsSchema)),
          );

        // The accepted Orders: the Bundle is the module's own fixture, re-homed to this Tenant, with the addresses and
        // instructions of a proposal the checkout rule accepts and a line that selects the imported Variant.
        const fixtureBundle = yield* Schema.encodeEffect(Schema.fromJsonString(OrderAcceptanceBundleSchema))(
          makeGatewayConsumptionState(gatewayQuotation, gatewayConfirmation).bundle,
        );
        const catalogRef = (resourceType: string, resourceId: string) => ({
          moduleId: catalogModule,
          resourceId,
          resourceType,
          tenantId,
        });
        const productRef = catalogRef('commerce.catalog.product', variant.product_id);
        const variantRef = catalogRef('commerce.catalog.variant', variant.variant_id);
        const bundleFor = Effect.fn('SymmyC14Orders.bundleFor')(function* bundleFor(buyerPrincipalId: string) {
          const rehomed = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(JsonRecordSchema))(
            fixtureBundle
              .replaceAll(gatewayTenantId, tenantId)
              .replaceAll(gatewayLegalEntityId, legalEntityId)
              .replaceAll(gatewayBuyerPrincipalId, buyerPrincipalId),
          );
          const stated = yield* decodeRecord(rehomed['proposal']);
          const lines = yield* Schema.decodeUnknownEffect(Schema.Array(JsonRecordSchema))(stated['lines']);
          const proposal = {
            ...stated,
            deliveryDestination: {
              ...(yield* decodeRecord(stated['deliveryDestination'])),
              address: delivery.address,
              method: delivery.carrier,
            },
            invoiceRecipient: { ...(yield* decodeRecord(stated['invoiceRecipient'])), address: billingAddress },
            lines: lines.map((line) => ({
              ...line,
              configuration: { productRef, variantRef },
              // The line id is the occurrence the accepted Tax decision of the Bundle rates.
              lineId: 'o1',
              productRef,
              quantity: 3,
            })),
            orderInstructions,
          };
          // The stored proposal is one the checkout would have accepted.
          yield* Schema.decodeUnknownEffect(CheckoutPurchaseProposalSchema)(proposal);
          return { ...rehomed, proposal };
        });
        const otherBuyer = yield* tenant.seedHuman();
        for (const [order, buyerPrincipalId] of [
          [firstOrder, tenant.administrator.principalId],
          [secondOrder, otherBuyer.principalId],
        ] as const) {
          yield* seedAcceptedOrder(admin, {
            ...order,
            bundle: yield* bundleFor(buyerPrincipalId),
            buyerPrincipalId,
            legalEntityId,
            tenantId,
          });
        }

        // GET /admin/orders: everything the ERP needs to create the order.
        const ordersUrl = `${shell.baseUrl}/api/symmy/v1/admin/orders`;
        const getOrders = (query: string) => client.get(`${ordersUrl}${query}`, { headers });
        const exported = yield* getOrders('');
        if (exported.status !== 200) {
          yield* tenant.refused(`The orders export answered ${String(exported.status)}: ${yield* exported.text}`);
        }
        const page = yield* exported.json;
        expect(page).toEqual({
          count: 2,
          limit: 50,
          offset: 0,
          orders: [expectedOrder(firstOrder), expectedOrder(secondOrder)],
        });
        // The ERP skips what it already transferred by the order number, and may page and filter by commit time.
        const second = { orders: [{ orderNumber: secondOrder.orderNumber }] };
        const after = yield* (yield* getOrders(`?afterOrderNumber=${firstOrder.orderNumber}`)).json;
        expect(after).toMatchObject({ ...second, count: 1 });
        const drained = yield* (yield* getOrders(`?afterOrderNumber=${secondOrder.orderNumber}`)).json;
        expect(drained).toMatchObject({ count: 0, orders: [] });
        const paged = yield* (yield* getOrders('?limit=1&offset=1')).json;
        expect(paged).toMatchObject({ ...second, count: 2, limit: 1, offset: 1 });
        const since = yield* (yield* getOrders(`?updatedFrom=${encodeURIComponent('2026-11-02T00:00:00.000Z')}`)).json;
        expect(since).toMatchObject({ ...second, count: 1 });
        // Reading again changes nothing and answers the same.
        expect(yield* (yield* getOrders('')).json).toEqual(page);
        expect((yield* getOrders('?limit=101')).status).toBe(400);
        expect((yield* client.get(ordersUrl)).status).toBe(401);

        // PUT /invoices/batch: stored by order number and invoice number; an unknown order number is refused alone.
        const invoicesUrl = `${shell.baseUrl}/api/symmy/v1/invoices/batch`;
        const putInvoices = Effect.fn('SymmyC14Orders.putInvoices')(function* putInvoices(
          idempotencyKey: string,
          rows: readonly ReturnType<typeof invoiceBody>[],
        ) {
          const response = yield* client.put(invoicesUrl, {
            body: yield* HttpBody.json({ invoices: rows }),
            headers: { ...headers, 'idempotency-key': idempotencyKey },
          });
          if (response.status !== 200) {
            yield* tenant.refused(`The invoices import answered ${String(response.status)}: ${yield* response.text}`);
          }
          return yield* response.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(InvoiceItemsSchema)));
        });
        const stored =
          admin`select amount::text as amount, currency_code, invoice_number, issued_at::text as issued_at, order_number, source_issuer_id
          from commerce_order.order_invoices where tenant_id=${tenantId} and legal_entity_id=${legalEntityId} order by order_number, invoice_number`.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(StoredInvoicesSchema)),
          );
        const first = yield* putInvoices('INTERNAL_C14_INVOICES_1', invoices);
        expect(outcomesOf(first)).toEqual(invoiceOutcomes);
        // The first write of each invoice is a change; the unknown order number stores nothing.
        expect(first.items.slice(0, 3).map(({ effects }) => effects.map(({ status }) => status))).toEqual([
          ['accepted_change'],
          ['accepted_change'],
          ['accepted_change'],
        ]);
        const storedRows = [creditNote, firstInvoice, otherBuyersInvoice].map(storedInvoice);
        expect(yield* stored).toEqual(storedRows);
        // The same request again answers the same, and the same invoices under a new key store nothing twice.
        expect(yield* putInvoices('INTERNAL_C14_INVOICES_1', invoices)).toEqual(first);
        const resent = yield* putInvoices('INTERNAL_C14_INVOICES_2', invoices);
        expect(outcomesOf(resent)).toEqual(invoiceOutcomes);
        expect(resent.items.slice(0, 3).map(({ effects }) => effects.map(({ status }) => status))).toEqual([
          ['accepted_no_change'],
          ['accepted_no_change'],
          ['accepted_no_change'],
        ]);
        expect(yield* stored).toEqual(storedRows);
        // A corrected amount overwrites the stored invoice; it does not add one.
        const corrected = yield* putInvoices('INTERNAL_C14_INVOICES_3', [invoiceBody(correctedInvoice)]);
        expect(outcomesOf(corrected)).toEqual([
          [correctedInvoice.orderNumber, correctedInvoice.invoiceNumber, accepted],
        ]);
        expect(yield* stored).toEqual([creditNote, correctedInvoice, otherBuyersInvoice].map(storedInvoice));
        const withoutKey = yield* client.put(invoicesUrl, { body: yield* HttpBody.json({ invoices }), headers });
        expect(withoutKey.status).toBe(428);

        // The buyer of the first Order reads their invoices from Commerce Order with their own gateway assertion and
        // the capability of the Order buyer portal role: the owner read `GET /storefront/v1/me/invoices` makes as the
        // signed-in buyer. Newest first, and nothing of another buyer.
        const orderPort = tenant.ports.get(orderApp);
        assert.isDefined(orderPort);
        const buyerGateway = yield* shell.issueFixtureSetupGateway({ audience: orderApp, legalEntityId });
        const buyerInvoices = yield* executeBuyerInvoicesWithAuthorization(
          { limit: 50, offset: 0 },
          `Bearer ${buyerGateway.token}`,
          randomUUID(),
          {
            baseUrl: `http://127.0.0.1:${orderPort}/commerce-order-api`,
            compositionRevision: tenant.snapshot.composition.revision,
          },
        ).pipe(Effect.catch(({ _tag }) => tenant.refused(`The buyer invoices read answered ${_tag}`)));
        expect(yield* Schema.encodeEffect(BuyerInvoicesResponseSchema)(buyerInvoices)).toEqual({
          count: 2,
          invoices: [creditNote, correctedInvoice].map(invoiceBody),
          limit: 50,
          offset: 0,
        });
      }),
    ).pipe(Effect.provide(services)),
  480_000,
);
