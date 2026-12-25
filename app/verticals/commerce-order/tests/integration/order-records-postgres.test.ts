import { PrivacyOwnerScopeSchema } from '@app/shared-contracts';
import { orderPrivacyCoverage } from '../../src/services/order-privacy.ts';
import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { findPostgresFailure } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import type { PgClient } from '@effect/sql-pg';
import { Array as Arr, DateTime, Effect, Option, Order, Schema } from 'effect';
import { OrderRecordsDatabase, inScope, orderRecordsLayer } from '../support/order-records-database.ts';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { OrderAcceptanceBundleSchema } from '../../shared/domain/order-commitment.ts';
import type { AcceptedOrdersRequest } from '../../shared/apis/accepted-orders.ts';
import { RecordKeySchema } from '@app/core-runtime/access/ids';
import { orderDetailRows } from '../../src/services/order-staff-records.ts';
import { orderCancellations } from '../../src/db/order-cancellations.ts';
import { directOrderPersistence } from '../../src/services/direct-order-persistence.ts';
import { directOrderInput } from '../support/direct-order.ts';
import { moduleActor, verifiedScope } from '../support/verified-gateway-scope.ts';
import { readAcceptedOrderPage, readAcceptedOrders } from '../../src/services/accepted-order-export.ts';
import { makeOrderInvoiceImport, readBuyerInvoices } from '../../src/services/order-invoice-persistence.ts';
import {
  computeOrderBundleHash,
  hashOrderIdentity,
  makeOrderCommitmentPersistence,
} from '../../src/services/order-commitment-persistence.ts';
import { allocateOrderNumber } from '../../src/services/order-number.ts';
import {
  storedApprovalEvidence,
  gatewayBuyerPrincipalId,
  gatewayConfirmation,
  gatewayOrderRef,
  gatewayQuotation,
  gatewayTenantId,
  makeGatewayConsumptionState,
} from '../support/order-approval-gateway-state.ts';

const tenantId = gatewayTenantId;
const otherBuyer = '44444444-4444-4444-8444-444444444444';
const fixture = makeGatewayConsumptionState(gatewayQuotation, gatewayConfirmation);

/** Legal Entities that already hold Orders when the numbering migration runs. */
const legacyFirst = '55555555-5555-4555-8555-555555555551';
const legacySecond = '55555555-5555-4555-8555-555555555552';

interface SeededOrder {
  readonly buyerPrincipalId: string;
  readonly committedAt: DateTime.Utc;
  readonly key: string;
  readonly legalEntityId: string;
  /** Absent only for a row written before the numbering migration. */
  readonly orderNumber?: string;
}

/** A committed Order with the Bundle and Attempt it hangs on, written as the owner's rows. */
const seedOrder = Effect.fn('OrderRecordsTest.seedOrder')(function* seedOrder(
  admin: PgClient.PgClient,
  order: SeededOrder,
  snapshot: Partial<typeof OrderAcceptanceBundleSchema.Encoded> = {},
) {
  const scope = [tenantId, order.legalEntityId];
  const { bundleHash: _originalHash, ...facts } = snapshot;
  const approvalRequestRef = { ...fixture.bundle.approvalRequestRef, resourceId: `request-${order.key}` };
  const bundleRef = { ...fixture.bundle.bundleRef, resourceId: `bundle-${order.key}` };
  const identity = {
    ...facts,
    approvalRequestRef,
    bundleRef,
    bundleVersion: fixture.bundle.bundleVersion,
    buyerPrincipalId: order.buyerPrincipalId,
    legalEntityId: order.legalEntityId,
    orderCommitmentTime: DateTime.formatIso(order.committedAt),
  };
  const bundleHash = yield* hashOrderIdentity(
    yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(JSON.stringify(identity)),
  );
  yield* admin.unsafe(
    'insert into commerce_order.acceptance_bundles(tenant_id,legal_entity_id,bundle_id,buyer_principal_id,approval_request_id,bundle_hash,snapshot) values($1,$2,$3,$4,$5,$6,$7::jsonb)',
    [
      ...scope,
      `bundle-${order.key}`,
      order.buyerPrincipalId,
      `request-${order.key}`,
      bundleHash,
      JSON.stringify({ ...identity, bundleHash }),
    ],
  );
  yield* admin.unsafe(
    "insert into commerce_order.commitment_attempts(tenant_id,legal_entity_id,attempt_id,bundle_id,bundle_hash,buyer_principal_id,commitment_correlation_id,created_at,updated_at,revision,status) values($1,$2,$3,$4,$5,$6,$3,now(),now(),1,'READY')",
    [...scope, `attempt-${order.key}`, `bundle-${order.key}`, bundleHash, order.buyerPrincipalId],
  );
  const binding = {
    attemptRef: { ...fixture.attempt.binding.attemptRef, resourceId: `attempt-${order.key}` },
    bundleHash,
    bundleRef,
    bundleVersion: identity.bundleVersion,
  };
  const columns = order.orderNumber === undefined ? '' : ',order_number,committed_at';
  const parameters = order.orderNumber === undefined ? '' : ',$7,$8';
  yield* admin.unsafe(
    `insert into commerce_order.committed_orders(tenant_id,legal_entity_id,order_id,attempt_id,approval_request_id,snapshot${columns}) values($1,$2,$3,$4,$5,$6::jsonb${parameters})`,
    [
      ...scope,
      `order-${order.key}`,
      `attempt-${order.key}`,
      `request-${order.key}`,
      JSON.stringify({
        acceptedAt: identity.orderCommitmentTime,
        approvalRequestRef,
        binding,
        ...storedApprovalEvidence(order.buyerPrincipalId, `attempt-${order.key}`, approvalRequestRef, binding),
        committedAt: DateTime.formatIso(order.committedAt),
        consumptionIntent: `consume:${order.key}`,
        orderRef: { ...gatewayOrderRef, resourceId: `order-${order.key}` },
      }),
      ...(order.orderNumber === undefined ? [] : [order.orderNumber, DateTime.formatIso(order.committedAt)]),
    ],
  );
  yield* admin.unsafe(
    'insert into commerce_order.consumption_obligations(tenant_id,legal_entity_id,order_id,consumption_intent) values($1,$2,$3,$4)',
    [...scope, `order-${order.key}`, `consume:${order.key}`],
  );
});

const databaseLayer = orderRecordsLayer(
  { makeTestDatabaseFromClient, makeTestPgClient },
  Effect.fn('OrderRecordsTest.seedLegacy')(function* seedLegacy(admin: PgClient.PgClient) {
    // Written in another order than they were committed, as two Legal Entities.
    for (const [key, legalEntityId, committedAt] of [
      ['late', legacyFirst, DateTime.makeUnsafe('2026-10-22T10:00:00.000Z')],
      ['early', legacyFirst, DateTime.makeUnsafe('2026-10-20T10:00:00.000Z')],
      ['middle', legacyFirst, DateTime.makeUnsafe('2026-10-21T10:00:00.000Z')],
      ['alone', legacySecond, DateTime.makeUnsafe('2026-10-19T10:00:00.000Z')],
    ] as const) {
      yield* seedOrder(admin, { buyerPrincipalId: gatewayBuyerPrincipalId, committedAt, key, legalEntityId });
    }
  }),
);

const scopeOf = (legalEntityId: string, principalId = gatewayBuyerPrincipalId): OperationalScope => ({
  authContextRef: 'order-records-test',
  authMethod: 'api_key',
  correlationId: 'order-records-test',
  legalEntityId,
  principalId,
  tenantId,
});

const freshLegalEntity = SecureRandom.SecureRandom.pipe(Effect.flatMap((random) => random.uuidV4()));

const bundleSnapshot = Schema.encodeEffect(OrderAcceptanceBundleSchema)(fixture.bundle);

const variantRef = {
  moduleId: 'commerce.catalog',
  resourceId: '77777777-7777-4777-8777-777777777777',
  resourceType: 'commerce.catalog.variant',
  tenantId,
};
const source = { issuerId: 'abra', recordId: 'record-1', recordNamespace: 'invoice', routeScope: 'symmy' };
const invoice = (orderNumber: string, invoiceNumber: string, amount = '100', issuedAt = '2026-11-01') => ({
  amount,
  currencyCode: 'CZK',
  invoiceNumber,
  issuedAt,
  orderNumber,
  source,
});
const importInvoices = (legalEntityId: string, rows: readonly ReturnType<typeof invoice>[]) =>
  inScope(scopeOf(legalEntityId), (transaction) =>
    makeOrderInvoiceImport(transaction, scopeOf(legalEntityId)).importInvoices(rows),
  ).pipe(Effect.map(({ items }) => items.map(({ outcome }) => outcome)));
const firstPage = { limit: 100, offset: 0 };
const invoicesOf = (legalEntityId: string, principalId: string, page = firstPage) =>
  inScope(scopeOf(legalEntityId, principalId), (transaction) =>
    readBuyerInvoices(transaction, scopeOf(legalEntityId, principalId), page),
  );
const orderNumbersOf = (legalEntityId: string, request: AcceptedOrdersRequest) =>
  inScope(scopeOf(legalEntityId), (transaction) =>
    readAcceptedOrders(transaction, scopeOf(legalEntityId), request),
  ).pipe(Effect.map((page) => page.orders.map(({ orderNumber }) => orderNumber)));

it.layer(databaseLayer, { excludeTestServices: true, timeout: 120_000 })((suite) => {
  suite.effect('applies record grants before counting and paging mixed orders and isolates Symmy v1', () =>
    Effect.gen(function* mixed() {
      const { admin } = yield* OrderRecordsDatabase;
      const legalEntityId = yield* freshLegalEntity;
      const actor = moduleActor('commerce-order');
      const scope = verifiedScope({ legalEntityId, principalId: actor.principalId, tenantId }, { actor });
      const { commit, prepare } = yield* directOrderInput(scope);
      const operationId = yield* freshLegalEntity;
      yield* inScope(scope, (transaction) =>
        directOrderPersistence(transaction, { operationId, scope })
          .prepare(prepare)
          .pipe(Effect.andThen(directOrderPersistence(transaction, { operationId, scope }).record(commit.proofs))),
      );
      const next = yield* freshLegalEntity;
      const { result } = yield* inScope(scope, (transaction) =>
        directOrderPersistence(transaction, { operationId: next, scope }).commit(commit),
      );
      yield* seedOrder(
        admin,
        {
          buyerPrincipalId: gatewayBuyerPrincipalId,
          committedAt: DateTime.makeUnsafe('2026-11-04T10:00:00Z'),
          key: 'mixed',
          legalEntityId,
          orderNumber: '0000000002',
        },
        yield* bundleSnapshot,
      );
      const page = (access?: Parameters<typeof readAcceptedOrderPage>[3]) =>
        inScope(scope, (tx) => readAcceptedOrderPage(tx, scope, { limit: 1, offset: 0 }, access));
      expect(yield* Effect.isFailure(page())).toBe(true);
      const all = yield* page({ groups: [] });
      expect(all.count).toBe(2);
      expect(all.orders).toEqual([
        {
          acceptedAt: DateTime.makeUnsafe(prepare.bundle.orderCommitmentTime),
          orderNumber: result.orderNumber,
          orderRef: result.orderRef,
        },
      ]);
      const [line] = prepare.bundle.purchase.lines;
      const orderId = result.orderRef.resourceId;
      const detail = (lineId: string) => inScope(scope, (tx) => orderDetailRows(tx, orderId, lineId));
      expect(yield* detail('foreign-line')).toEqual([]);
      const [before] = yield* detail(line.lineId);
      expect(before?.record.lines).toHaveLength(1);
      expect(before?.record.lines[0]).not.toHaveProperty('lastCancellation');
      yield* inScope(scope, (tx) =>
        tx.insert(orderCancellations).values({
          dispatchRevision: 'dispatch-1',
          invocationId: next,
          legalEntityId,
          lineId: line.lineId,
          orderId,
          previouslyCancelled: '0',
          principalId: actor.principalId,
          quantity: line.quantity,
          reason: 'test',
          shipped: '0',
          tenantId,
          unit: line.unit,
        }),
      );
      const [after] = yield* detail(line.lineId);
      expect(after?.record.lines[0]).toMatchObject({
        lastCancellation: { dispatchRevision: 'dispatch-1', remaining: '0', shipped: '0' },
        lineId: line.lineId,
      });
      const key = yield* Schema.decodeUnknownEffect(RecordKeySchema)('order-mixed');
      const restricted = yield* page({
        groups: [{ clauses: [{ conditions: [{ _tag: 'RecordKeyIn', recordKeys: [key] }] }] }],
      });
      expect(restricted.count).toBe(1);
      expect(restricted.orders[0]?.orderNumber).toBe('0000000002');
      expect(yield* orderNumbersOf(legalEntityId, firstPage)).toEqual(['0000000002']);
    }),
  );
  suite.effect(
    'traces approved preparation copies by buyer and correlation even without an Attempt on the intent',
    () =>
      Effect.gen(function* approvedCopies() {
        const { admin } = yield* OrderRecordsDatabase;
        const legalEntityId = yield* freshLegalEntity;
        const key = 'privacy';
        yield* seedOrder(
          admin,
          {
            buyerPrincipalId: gatewayBuyerPrincipalId,
            committedAt: DateTime.makeUnsafe('2026-11-01T10:00:00Z'),
            key,
            legalEntityId,
            orderNumber: '0000000001',
          },
          yield* bundleSnapshot,
        );
        for (const [buyer, intent] of [
          [gatewayBuyerPrincipalId, 'preparation'],
          [otherBuyer, 'unrelated'],
        ] as const) {
          yield* admin`insert into commerce_order.finalization_intents
          (tenant_id,legal_entity_id,buyer_principal_id,stage,business_key,intent_id,input_hash,status,data)
          values (${tenantId},${legalEntityId},${buyer},'PREPARE','attempt-privacy',${intent},repeat('a',64),'PENDING','{}')`;
        }
        yield* importInvoices(legalEntityId, [invoice('0000000001', 'FV1'), invoice('0000000001', 'FV2')]);
        const request = yield* Schema.decodeUnknownEffect(PrivacyOwnerScopeSchema)({
          controllerRef: legalEntityId,
          ownerCapability: 'commerce.order',
          requestedScopePartRefs: ['requests', 'retained'],
          requestedScopeRef: 'order-privacy',
          subject: { _tag: 'RESOLVED_DATA_SUBJECT', subjectRef: 'buyer' },
          tenantId,
          trustedLookupRefs: ['order-privacy'],
        });
        const coverage = yield* inScope(scopeOf(legalEntityId), (tx) => orderPrivacyCoverage(tx, request));
        expect(coverage.coverageParts.map((part) => part.foundContentRefs)).toEqual([
          ['data:preparation'],
          ['invoices:0000000001:FV1', 'invoices:0000000001:FV2', 'consumption:consume:privacy'],
        ]);
      }),
  );
  suite.effect('numbers the Orders committed before the migration in commit order, per Legal Entity', () =>
    Effect.gen(function* backfill() {
      const { admin } = yield* OrderRecordsDatabase;
      const rows = yield* admin.unsafe<{ readonly legal: string; readonly number: string; readonly order: string }>(
        'select legal_entity_id::text as legal, order_number as number, order_id as order from commerce_order.committed_orders where legal_entity_id in ($1,$2) order by legal_entity_id, order_number',
        [legacyFirst, legacySecond],
      );
      expect(rows).toEqual([
        { legal: legacyFirst, number: '0000000001', order: 'order-early' },
        { legal: legacyFirst, number: '0000000002', order: 'order-middle' },
        { legal: legacyFirst, number: '0000000003', order: 'order-late' },
        { legal: legacySecond, number: '0000000001', order: 'order-alone' },
      ]);
      const next = yield* inScope(scopeOf(legacyFirst), (transaction) =>
        allocateOrderNumber(transaction, { legalEntityId: legacyFirst, tenantId }),
      );
      expect(next).toBe('0000000004');
    }),
  );

  suite.effect('gives concurrent commits distinct numbers and returns the number of a rolled back one', () =>
    Effect.gen(function* allocation() {
      const legalEntityId = yield* freshLegalEntity;
      const otherLegalEntity = yield* freshLegalEntity;
      const allocate = (selected: string) =>
        inScope(scopeOf(selected), (transaction) =>
          allocateOrderNumber(transaction, { legalEntityId: selected, tenantId }),
        );
      const numbers = yield* Effect.forEach(Arr.range(1, 6), () => allocate(legalEntityId), { concurrency: 6 });
      expect(Arr.sort(numbers.map(String), Order.String)).toEqual(
        Arr.range(1, 6).map((position) => `000000000${position}`),
      );
      yield* inScope(scopeOf(legalEntityId), (transaction) =>
        allocateOrderNumber(transaction, { legalEntityId, tenantId }).pipe(Effect.andThen(Effect.fail('rollback'))),
      ).pipe(Effect.flip);
      expect(yield* allocate(legalEntityId)).toBe('0000000007');
      expect(yield* allocate(otherLegalEntity)).toBe('0000000001');
    }),
  );

  suite.effect('refuses a second Order with a number its Legal Entity already gave out', () =>
    Effect.gen(function* uniqueness() {
      const { admin } = yield* OrderRecordsDatabase;
      const legalEntityId = yield* freshLegalEntity;
      const order = {
        buyerPrincipalId: gatewayBuyerPrincipalId,
        committedAt: DateTime.makeUnsafe('2026-11-01T10:00:00.000Z'),
        legalEntityId,
        orderNumber: '0000000001',
      };
      yield* seedOrder(admin, { ...order, key: `first-${legalEntityId}` });
      const failure = yield* seedOrder(admin, { ...order, key: `second-${legalEntityId}` }).pipe(Effect.flip);
      expect(Option.map(findPostgresFailure(failure), ({ constraint }) => constraint)).toEqual(
        Option.some('order_orders_number_uk'),
      );
    }),
  );

  suite.effect('exports the accepted Orders of one Legal Entity by order number with their retained facts', () =>
    Effect.gen(function* acceptedOrders() {
      const { admin } = yield* OrderRecordsDatabase;
      const legalEntityId = yield* freshLegalEntity;
      const snapshot = yield* bundleSnapshot;
      // A line as Customer Context states it: its id is the Tax occurrence and its configuration the Catalog selection.
      const checkout = {
        address: {
          addressLine1: 'Ulice 1',
          city: 'Praha',
          companyName: 'Firma s.r.o.',
          countryCode: 'CZ',
          email: 'office@example.test',
          phone: '+420123456789',
          postalCode: '11000',
        },
        instructions: { completeDeliveryOnly: true, customerOrderNumber: 'PO-7', note: 'Ring twice' },
      };
      const selected = {
        ...snapshot,
        proposal: {
          ...snapshot.proposal,
          deliveryDestination: { ...snapshot.proposal.deliveryDestination, address: checkout.address },
          invoiceRecipient: { ...snapshot.proposal.invoiceRecipient, address: checkout.address },
          lines: snapshot.proposal.lines.map((line) => ({
            ...line,
            configuration: { productRef: line.productRef, variantRef },
            lineId: 'o1',
          })),
          orderInstructions: checkout.instructions,
        },
      };
      for (const [position, committedAt] of [
        ['1', DateTime.makeUnsafe('2026-11-01T10:00:00.000Z')],
        ['2', DateTime.makeUnsafe('2026-11-02T10:00:00.000Z')],
        ['3', DateTime.makeUnsafe('2026-11-03T10:00:00.000Z')],
      ] as const) {
        yield* seedOrder(
          admin,
          {
            buyerPrincipalId: gatewayBuyerPrincipalId,
            committedAt,
            key: `export-${position}`,
            legalEntityId,
            orderNumber: `000000000${position}`,
          },
          selected,
        );
      }
      const read = (request: Parameters<typeof readAcceptedOrders>[2], legal = legalEntityId) =>
        inScope(scopeOf(legal), (transaction) => readAcceptedOrders(transaction, scopeOf(legal), request));
      const page = yield* read({
        committedFrom: DateTime.makeUnsafe('2026-11-02T10:00:00.000Z'),
        limit: 1,
        offset: 1,
      });
      expect([page.count, page.limit, page.offset]).toEqual([2, 1, 1]);
      expect(page.orders.map(({ orderNumber }) => orderNumber)).toEqual(['0000000003']);
      const all = yield* read({ limit: 100, offset: 0 });
      expect(all.orders.map(({ orderNumber }) => orderNumber)).toEqual(['0000000001', '0000000002', '0000000003']);
      const [first] = all.orders;
      const [line] = first?.lines ?? [];
      const [proposed] = fixture.bundle.proposal.lines;
      expect(first?.buyer.buyerPrincipalId).toBe(gatewayBuyerPrincipalId);
      expect(first?.buyer.profileRef).toEqual(fixture.bundle.proposal.identity.profileRef);
      expect(first?.totals.total).toEqual(fixture.bundle.proposal.totals.total);
      expect(first?.paymentTermCode).toBe(fixture.bundle.proposal.paymentTerm.code);
      expect(first?.deliveryDestination).toEqual(selected.proposal.deliveryDestination);
      expect(first?.invoiceRecipient.address).toEqual(checkout.address);
      expect(first?.orderInstructions).toEqual(checkout.instructions);
      expect(line?.lineId).toBe('o1');
      expect(line?.productRef).toEqual(proposed?.productRef);
      // The rate is the accepted Tax decision's for this line's occurrence, the Variant the line's selection.
      expect(line?.vatRatePercent).toBe('21');
      expect(line?.variantRef).toEqual(variantRef);
      expect((yield* read({ limit: 100, offset: 0 }, yield* freshLegalEntity)).count).toBe(0);
      // The fixture's own line maps to no Tax occurrence and selects no Variant: both are left out, never guessed.
      const unrated = yield* freshLegalEntity;
      yield* seedOrder(
        admin,
        {
          buyerPrincipalId: gatewayBuyerPrincipalId,
          committedAt: DateTime.makeUnsafe('2026-11-04T10:00:00.000Z'),
          key: `unrated-${unrated}`,
          legalEntityId: unrated,
          orderNumber: '0000000001',
        },
        snapshot,
      );
      const [unratedOrder] = (yield* read({ limit: 100, offset: 0 }, unrated)).orders;
      expect(unratedOrder?.lines.map((entry) => ['vatRatePercent' in entry, 'variantRef' in entry])).toEqual([
        [false, false],
      ]);
    }),
  );

  suite.effect('pages by order number when a lower number holds the later commit time', () =>
    Effect.gen(function* numberCursor() {
      const { admin } = yield* OrderRecordsDatabase;
      const legalEntityId = yield* freshLegalEntity;
      const snapshot = yield* bundleSnapshot;
      // The commit time is read before the number is allocated, so the two can disagree.
      for (const [position, committedAt] of [
        ['1', DateTime.makeUnsafe('2026-11-02T10:00:00.000Z')],
        ['2', DateTime.makeUnsafe('2026-11-01T10:00:00.000Z')],
      ] as const) {
        yield* seedOrder(
          admin,
          {
            buyerPrincipalId: gatewayBuyerPrincipalId,
            committedAt,
            key: `cursor-${position}-${legalEntityId}`,
            legalEntityId,
            orderNumber: `000000000${position}`,
          },
          snapshot,
        );
      }
      const numbers = (request: AcceptedOrdersRequest) => orderNumbersOf(legalEntityId, request);
      expect(yield* numbers({ limit: 1, offset: 0 })).toEqual(['0000000001']);
      expect(yield* numbers({ afterOrderNumber: '0000000001', limit: 1, offset: 0 })).toEqual(['0000000002']);
      expect(yield* numbers({ afterOrderNumber: '0000000002', limit: 1, offset: 0 })).toEqual([]);
      expect(
        yield* numbers({ committedFrom: DateTime.makeUnsafe('2026-11-02T10:00:00.000Z'), limit: 100, offset: 0 }),
      ).toEqual(['0000000001']);
    }),
  );

  suite.effect('answers each invoice row on its own and overwrites with the latest ERP values', () =>
    Effect.gen(function* importRows() {
      const { admin } = yield* OrderRecordsDatabase;
      const legalEntityId = yield* freshLegalEntity;
      yield* seedOrder(admin, {
        buyerPrincipalId: gatewayBuyerPrincipalId,
        committedAt: DateTime.makeUnsafe('2026-11-01T10:00:00.000Z'),
        key: `import-${legalEntityId}`,
        legalEntityId,
        orderNumber: '0000000001',
      });
      expect(
        yield* importInvoices(legalEntityId, [
          invoice('0000000001', 'FV-1', '10.50'),
          invoice('0000000099', 'FV-2'),
          invoice('not-a-number', 'FV-3'),
          invoice('0000000001', 'DOB-1', '-10.50'),
        ]),
      ).toEqual(['CREATED', 'ORDER_NOT_FOUND', 'ORDER_NOT_FOUND', 'CREATED']);
      expect(
        yield* importInvoices(legalEntityId, [
          invoice('0000000001', 'FV-1', '10.5'),
          invoice('0000000001', 'DOB-1', '-11'),
          invoice('0000000001', 'DOB-1', '-11.00'),
        ]),
      ).toEqual(['UNCHANGED', 'UPDATED', 'UNCHANGED']);
      const stored = yield* admin.unsafe<{ readonly amount: string; readonly number: string }>(
        'select invoice_number as number, amount::text as amount from commerce_order.order_invoices where legal_entity_id=$1 order by invoice_number',
        [legalEntityId],
      );
      expect(stored).toEqual([
        { amount: '-11', number: 'DOB-1' },
        { amount: '10.50', number: 'FV-1' },
      ]);
      // Another Legal Entity has no such Order.
      expect(yield* importInvoices(yield* freshLegalEntity, [invoice('0000000001', 'FV-1')])).toEqual([
        'ORDER_NOT_FOUND',
      ]);
    }),
  );

  suite.effect('shows each buyer only the invoices of the Orders they placed, newest first', () =>
    Effect.gen(function* buyerList() {
      const { admin } = yield* OrderRecordsDatabase;
      const legalEntityId = yield* freshLegalEntity;
      for (const [position, buyerPrincipalId] of [
        ['1', gatewayBuyerPrincipalId],
        ['2', otherBuyer],
      ] as const) {
        yield* seedOrder(admin, {
          buyerPrincipalId,
          committedAt: DateTime.makeUnsafe('2026-11-01T10:00:00.000Z'),
          key: `buyer-${position}-${legalEntityId}`,
          legalEntityId,
          orderNumber: `000000000${position}`,
        });
      }
      yield* importInvoices(legalEntityId, [
        invoice('0000000001', 'FV-OLD', '1', '2026-10-01'),
        invoice('0000000001', 'FV-NEW', '2', '2026-12-01'),
        invoice('0000000002', 'FV-OTHER', '3', '2026-11-01'),
      ]);
      const own = yield* invoicesOf(legalEntityId, gatewayBuyerPrincipalId);
      expect(own.count).toBe(2);
      expect(own.invoices.map(({ invoiceNumber }) => invoiceNumber)).toEqual(['FV-NEW', 'FV-OLD']);
      const theirs = yield* invoicesOf(legalEntityId, otherBuyer);
      expect(theirs.invoices).toEqual([
        {
          amount: '3',
          currencyCode: 'CZK',
          invoiceNumber: 'FV-OTHER',
          issuedAt: '2026-11-01',
          orderNumber: '0000000002',
        },
      ]);
      const second = yield* invoicesOf(legalEntityId, gatewayBuyerPrincipalId, { limit: 1, offset: 1 });
      expect([second.count, second.invoices.map(({ invoiceNumber }) => invoiceNumber)]).toEqual([2, ['FV-OLD']]);
      expect((yield* invoicesOf(yield* freshLegalEntity, gatewayBuyerPrincipalId)).count).toBe(0);
    }),
  );

  suite.effect('reloads a stored Bundle whose Quotation holds instants, as the commit path wrote it', () =>
    Effect.gen(function* reload() {
      const { admin } = yield* OrderRecordsDatabase;
      const { binding } = fixture.attempt;
      const { legalEntityId } = fixture.bundle;
      const bundleHash = yield* computeOrderBundleHash(fixture.bundle);
      const stored = yield* Schema.encodeEffect(OrderAcceptanceBundleSchema)({ ...fixture.bundle, bundleHash });
      const rowScope = [tenantId, legalEntityId];
      yield* admin.unsafe(
        'insert into commerce_order.acceptance_bundles(tenant_id,legal_entity_id,bundle_id,buyer_principal_id,approval_request_id,bundle_hash,snapshot) values($1,$2,$3,$4,$5,$6,$7::jsonb)',
        [
          ...rowScope,
          binding.bundleRef.resourceId,
          gatewayBuyerPrincipalId,
          fixture.bundle.approvalRequestRef.resourceId,
          bundleHash,
          JSON.stringify(stored),
        ],
      );
      yield* admin.unsafe(
        "insert into commerce_order.commitment_attempts(tenant_id,legal_entity_id,attempt_id,bundle_id,bundle_hash,buyer_principal_id,commitment_correlation_id,created_at,updated_at,revision,status) values($1,$2,$3,$4,$5,$6,$7,now(),now(),1,'READY')",
        [
          ...rowScope,
          binding.attemptRef.resourceId,
          binding.bundleRef.resourceId,
          bundleHash,
          gatewayBuyerPrincipalId,
          fixture.attempt.commitmentCorrelationId,
        ],
      );
      const scope = scopeOf(legalEntityId);
      const state = yield* inScope(scope, (transaction) =>
        makeOrderCommitmentPersistence(transaction, { operationId: 'order-records-test', scope }).load({
          ...binding,
          bundleHash,
        }),
      );
      expect(state.bundle.finalization.pricing.quotation).toEqual(fixture.bundle.finalization.pricing.quotation);
    }),
  );
});
