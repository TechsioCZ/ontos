// A company whose catalog Merchandise holds, with Tax configured for it but no VAT rates ever stored (no staff read,
// no write since), sells from its first storefront visit, on PostgreSQL through Core's real read runtime and the
// owner's write path: the storefront catalog read takes Tax's answer over and stores it, so the guest sees gross
// prices and the order placed at them goes through. No staff action is involved anywhere.
import { randomUUID } from 'node:crypto';

import { defineDatabaseIdentityEnrollment, loadDatabaseConnectionPair } from '@app/core-runtime';
import type { TrustedPrincipalContext } from '@app/core-runtime';
import { AccessDecisionGate } from '@app/core-runtime/access/enforcement';
import { makeTestBoundAccessGate } from '@app/core-runtime/testing/access-gate';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { NativeReadTestOwnerRegistration, makeNativeReadTestContext } from '@app/core-runtime/testing/native-reads';
import { NodeCrypto } from '@effect/platform-node';
import { and, eq } from 'drizzle-orm';
import { Layer, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { MerchandiseCommandPayloadSchema } from '../../shared/actions/apply-command.ts';
import type { RecordsRequestEncoded } from '../../shared/apis/records.ts';
import { recordsRead } from '../../src/api/records.read.ts';
import {
  catalogHeads,
  categories,
  merchandiseRelations,
  orders,
  priceTiers,
  productVariants,
  products,
  stockMovements,
} from '../../src/database/schema.ts';
import { replaceSnapshot, whereScope } from '../../src/services/merchandise-store.ts';
import type { StoreScope } from '../../src/services/merchandise-store.ts';
import { persistenceService, prepareCommandTax } from '../../src/services/persistence.service.ts';
import {
  CompanyTaxRatesSchema,
  NO_HELD_RATES,
  NO_SELLABLE_RATES,
  TaxRateSource,
} from '../../src/services/tax-rates.ts';
import { merchandiseRegistration } from '../../vertical.registration.ts';
import { TEST_TAX_BOOK } from '../support/tax-fixtures.ts';
import { catalogState } from './support/merchandise-database.ts';

const companyOf = (principal: TrustedPrincipalContext): Effect.Effect<StoreScope> =>
  principal.legalEntityId === undefined
    ? Effect.die('The native fixture principal names no company')
    : Effect.succeed({ legalEntityId: principal.legalEntityId, tenantId: principal.tenantId });

const gate = makeTestBoundAccessGate({ defaultAnswer: { outcome: 'ALLOWED' } });
const nativeMerchandise = makeNativeReadTestContext({
  accessDecision: gate.bound,
  contextPermissions: [],
  moduleId: 'demo.merchandise',
  ownerFixtureRetention: 'retain-complete-context',
}).pipe(Effect.provideService(NativeReadTestOwnerRegistration, merchandiseRegistration));

/** Tax is configured for the company: it answers the Czech baseline (standard 21 %, reduced 12 %, VAT payer). */
const configuredTax = { read: () => Effect.succeed(TEST_TAX_BOOK) };

/** The storefront's cart read of the screw (net 100, standard rate) and its one variant. */
const cartRead: RecordsRequestEncoded = {
  view: { storefront: true, storefrontCatalog: { fields: 'full', productIds: ['p1'], variantIds: ['v1'] } },
};

it.layer(NodeCrypto.layer, { excludeTestServices: true })((suite) => {
  suite.effect('a company Tax is configured for sells from its first storefront read, without any staff read', () =>
    Effect.scoped(
      Effect.gen(function* firstStorefrontSync() {
        const connections = yield* loadDatabaseConnectionPair();
        const admin = yield* makeTestDatabaseFromClient(
          yield* makeTestPgClient(connections.admin.connectionString, { maxConnections: 1 }),
          merchandiseRelations,
        );
        const runtime = yield* makeTestDatabaseFromClient(
          yield* makeTestPgClient(connections.runtime.connectionString, { maxConnections: 1 }),
          merchandiseRelations,
        );
        const native = yield* nativeMerchandise;
        const readServices = yield* Layer.build(native.layer);
        const company = yield* companyOf(native.principal);
        yield* Effect.addFinalizer(() =>
          Effect.all(
            [products, productVariants, priceTiers, stockMovements, orders, categories, catalogHeads].map((table) =>
              admin.delete(table).where(whereScope(table, company)),
            ),
            { concurrency: 1 },
          ).pipe(Effect.orDie),
        );
        // The catalog arrived before any VAT rate was stored: no rates on the head, no gross on any price.
        yield* admin.transaction((tx) =>
          replaceSnapshot(tx, company, catalogState, { held: NO_HELD_RATES, rates: NO_SELLABLE_RATES }),
        );
        const [fresh] = yield* admin.select().from(catalogHeads).where(whereScope(catalogHeads, company));
        expect(fresh?.taxRates).toBeNull();

        // The guest's cart read is the first read of the company: it stores Tax's answer and prices the screw with it.
        const read = yield* native.runtime
          .runRead({
            input: cartRead,
            principal: native.principal,
            registration: recordsRead,
            transport: { correlationId: 'storefront-first-tax-sync' },
          })
          .pipe(
            Effect.provideContext(readServices),
            Effect.provideService(AccessDecisionGate, gate.accessDecision),
            Effect.provideService(TaxRateSource, configuredTax),
          );
        const screw = read.products.find((product) => product.id === 'p1');
        expect([screw?.vatRate, screw?.grossPriceMinor]).toEqual([21, 121]);
        const [synced] = yield* admin.select().from(catalogHeads).where(whereScope(catalogHeads, company));
        const stored = yield* Schema.decodeUnknownEffect(CompanyTaxRatesSchema)(synced?.taxRates);
        expect([stored.source, stored.book.fingerprint]).toEqual(['TAX', TEST_TAX_BOOK.fingerprint]);

        // The guest checks out at the net price the read showed (net first): the order is placed, its line at 21 %.
        const clientRequestId = `client-${randomUUID()}`;
        const payload = yield* Schema.decodeEffect(MerchandiseCommandPayloadSchema)({
          command: {
            _tag: 'PlaceStorefrontOrder',
            clientRequestId,
            contact: { email: 'host@example.cz', name: 'První Host', phone: '+420777123456' },
            deliveryAddress: { city: 'Praha', postalCode: '11000', street: 'Václavské náměstí 1' },
            lines: [{ expectedUnitPriceMinor: 100, productId: 'p1', quantity: 1, variantId: 'v1' }],
            shippingMethod: 'PPL',
          },
          expectedRevision: 0,
        });
        const scope = { ...native.principal, correlationId: `storefront-first-order-${randomUUID()}` };
        const tax = yield* prepareCommandTax(payload.command, scope).pipe(
          Effect.provideService(TaxRateSource, configuredTax),
        );
        const placed = yield* runtime.transaction((tx) =>
          installOperationalScope(tx, scope, defineDatabaseIdentityEnrollment([])).pipe(
            Effect.flatMap((scoped) =>
              persistenceService(scoped, {
                prepared: { actionInvocationId: scope.correlationId, payload, tax },
                scope,
              }),
            ),
            Effect.flatMap((services) => services.apply(payload.command, 0, scope.correlationId)),
          ),
        );
        const placedOrders = yield* admin
          .select({ channel: orders.channel, totalMinor: orders.totalMinor })
          .from(orders)
          .where(and(whereScope(orders, company), eq(orders.clientRequestId, clientRequestId)));
        expect([placed.revision > (synced?.revision ?? 0), placedOrders]).toEqual([
          true,
          [{ channel: 'STOREFRONT', totalMinor: expect.any(Number) }],
        ]);
      }),
    ),
  );
});
