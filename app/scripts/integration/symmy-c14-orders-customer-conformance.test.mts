import { bindFixtureRoutes, validateFixtureRoute } from './support/symmy-c14-route-identities.mts';
import { randomUUID } from 'node:crypto';

import { testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { writeTestTenantScopes } from '@app/core-runtime/testing/tenant-access';
import { PgClient } from '@effect/sql-pg';
import { expect, it } from 'effect-rstest';
import { Effect, Redacted, Schema } from 'effect';
import { HttpClient } from 'effect/http';

import { CheckoutPurchaseProposalSchema } from '../../verticals/commerce-customer-context/shared/domain/purchasing-approval.ts';
import {
  makeAcceptedOrderBundle,
  seedAcceptedOrder,
} from '../../verticals/commerce-order/tests/support/accepted-order-rows.ts';
import {
  gatewayConfirmation,
  gatewayQuotation,
  makeGatewayConsumptionState,
} from '../../verticals/commerce-order/tests/support/order-approval-gateway-state.ts';
import {
  customerFixtureServices,
  makeSymmyC14CustomerFixture,
} from './support/symmy-c14-customer-assignment-fixture.mts';
import { internalCustomerSource } from './support/symmy-c14-customer-plan.mts';
import { logOwnerDiagnostics, SymmyC14ProductFixtureUnavailable } from './support/symmy-c14-product-runtime.mts';
import { runRouteEnrollmentCommand } from './support/symmy-c14-route-enrollment-command.mts';

/*
 * The orders export names the buyer's ERP customer. The buyer is a customer the real `POST /customers/batch` imported
 * (Party Registry, Privacy, Commerce Customer Context and the Symmy worker), and the export reads its ERP key from
 * Commerce Customer Context in the scope of the customers route, through the real Shell and the real Commerce Order.
 *
 * The accepted Order is written as Commerce Order's own rows, as in the orders and invoices suite. The customer is a
 * person without an ICO and the composition has no Catalog, so the order carries no `ico` and its line no `sku`.
 */

const customerModule = 'commerce.customer-context';
const orderModule = 'commerce.order';
const orderNumber = '0000000001';
const committedAt = '2026-11-01T10:00:00.000Z';
const billingAddress = {
  addressLine1: 'Fakturační 1',
  city: 'Praha',
  countryCode: 'CZ',
  email: 'internal.customer@example.test',
  postalCode: '11000',
  recipientName: 'Internal Customer',
};
/** Commerce Order's own Acceptance Bundle fixture, which every seeded Order restates for this Tenant. */
const gatewayBundle = makeGatewayConsumptionState(gatewayQuotation, gatewayConfirmation).bundle;
const operation = (moduleId: string, entrypointKey: string) => ({ entrypointKey, moduleId, schemaVersion: '1' });
const OrdersSchema = Schema.Struct({
  count: Schema.Int,
  orders: Schema.Array(
    Schema.Struct({
      customerId: Schema.optionalKey(Schema.String.pipe(Schema.brand('ErpCustomerId'))),
      ico: Schema.optionalKey(Schema.String.pipe(Schema.brand('ErpCustomerIco'))),
      lines: Schema.Array(
        Schema.Struct({ sku: Schema.optionalKey(Schema.String), skuUnresolved: Schema.optionalKey(Schema.Boolean) }),
      ),
      orderNumber: Schema.String,
    }),
  ),
});

it.live(
  'INTERNAL_C14 an accepted Order of an imported ERP customer is exported with that customer’s ERP id',
  () =>
    Effect.scoped(
      Effect.gen(function* ordersOfErpCustomer() {
        const fixture = yield* makeSymmyC14CustomerFixture({
          additionalOwners: [['commerce-order', '/commerce-order-api']],
          initializeScopes: ({ admin, legalEntityId, principalId, tenantId }) =>
            testCoreDatabase.pipe(
              Effect.provideService(PgClient.PgClient, admin),
              Effect.flatMap((core) =>
                writeTestTenantScopes(core, { legalEntityIds: [legalEntityId], principalId, tenantId }),
              ),
            ),
        });
        const { admin, legalEntityId, shell, tenantId } = fixture;

        // The operator enrolls the orders export with the buyer's ERP key read; the customers route is the fixture's.
        const request = {
          configuration: {
            items: [
              {
                effects: [
                  {
                    effectKey: 'accepted-orders-read',
                    operation: operation(orderModule, 'commerce.order.api.accepted-orders'),
                  },
                  {
                    effectKey: 'customer-source-facts-read',
                    operation: operation(customerModule, 'commerce.customer-context.api.customer-profile-source-facts'),
                  },
                ],
                itemKey: 'accepted-order-read',
                source: {
                  entityKind: 'ORDER',
                  issuerId: internalCustomerSource.issuerId,
                  sourceNamespace: 'INTERNAL_C14_ORDERS',
                  sourceRecordId: 'enrollment-order',
                },
              },
            ],
          },
          legalEntityId,
          mappingVersion: internalCustomerSource.mappingVersion,
          principalId: fixture.integration.principalId,
          routeId: randomUUID(),
          routeKey: 'adminOrders',
          routeRevision: internalCustomerSource.routeRevision,
          tenantId,
        } as const;
        yield* bindFixtureRoutes(fixture, [yield* validateFixtureRoute(request)], 'orders');
        const enrolled = yield* runRouteEnrollmentCommand(fixture.environment, request);
        expect(enrolled.outcome).toBe('enrolled');

        const buyerPrincipalId = fixture.governancePrincipalId;
        const bundle = yield* makeAcceptedOrderBundle(gatewayBundle, {
          billingAddress,
          buyerPrincipalId,
          carrier: 'DPD',
          deliveryAddress: billingAddress,
          legalEntityId,
          line: { lineId: 'o1' },
          orderInstructions: {},
          // The buyer is the profile the customers import created.
          profileRef: yield* Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Json))(
            fixture.profileReceipt.profileRef,
          ),
          tenantId,
        });
        // The stored proposal is one the checkout would have accepted.
        yield* Schema.decodeUnknownEffect(CheckoutPurchaseProposalSchema)(bundle.proposal);
        yield* seedAcceptedOrder(admin, {
          bundle,
          buyerPrincipalId,
          committedAt,
          legalEntityId,
          orderNumber,
          tenantId,
        });

        const client = yield* HttpClient.HttpClient;
        const exported = yield* client.get(`${shell.baseUrl}/api/symmy/v1/admin/orders`, {
          headers: { 'x-api-key': Redacted.value(fixture.providerKey.secret) },
        });
        if (exported.status !== 200) {
          yield* logOwnerDiagnostics(shell.gatewayDiagnostics(), fixture.ownerDiagnostics);
          yield* new SymmyC14ProductFixtureUnavailable({
            message: `The orders export answered ${String(exported.status)}: ${yield* exported.text}`,
          });
        }
        const page = yield* exported.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(OrdersSchema)));
        // The ERP's own customer id, exactly as `POST /customers/batch` received it; a person states no ICO.
        expect(page).toEqual({
          count: 1,
          orders: [{ customerId: fixture.recordId, lines: [{ skuUnresolved: true }], orderNumber }],
        });
      }),
    ).pipe(Effect.provide(customerFixtureServices)),
  480_000,
);
