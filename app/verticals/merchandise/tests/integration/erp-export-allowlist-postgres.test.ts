// The ERP export allowlist on PostgreSQL, through the owner's write path on the runtime role: who leaves for the ERP,
// who waits for it, and whose reports the integrator may send.
import { randomUUID } from 'node:crypto';

import {
  TrustedPrincipalContextSchema,
  defineDatabaseIdentityEnrollment,
  loadDatabaseConnectionPair,
} from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { NodeCrypto } from '@effect/platform-node';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { MerchandiseCommandPayloadSchema } from '../../shared/actions/apply-command.ts';
import type { MerchandiseCommandSchema } from '../../shared/actions/apply-command.ts';
import { DemoOrderExportRequestSchema } from '../../shared/apis/demo-order-export.ts';
import { RecordsViewSchema } from '../../shared/apis/records.ts';
import type { OrderSchema } from '../../shared/apis/records.ts';
import { merchandiseRelations } from '../../src/database/schema.ts';
import { loadHead } from '../../src/services/merchandise-store.ts';
import { orderExportPage, orderPage } from '../../src/services/merchandise-queries.ts';
import { persistenceService } from '../../src/services/persistence.service.ts';
import { TEST_FETCHED_TAX } from '../support/tax-fixtures.ts';
import { at, catalogInput, decodeState, withMerchandise } from './support/merchandise-database.ts';
import type { MerchandiseFixture } from './support/merchandise-database.ts';

type Command = typeof MerchandiseCommandSchema.Encoded;

const approvedCompany = 'party-approved';
const order = (id: string, number: string, fields: Partial<typeof OrderSchema.Encoded>) => ({
  ...catalogInput.orders[0],
  clientRequestId: `request-${id}`,
  id,
  number,
  ...fields,
});
const state = decodeState({
  ...catalogInput,
  orders: [
    order('approved', 'OBJ-2026-0001', { partyId: approvedCompany }),
    // A guest may type the approved company's IČO; only the proven Party counts.
    order('guest', 'OBJ-2026-0002', { billingCompany: { ico: '25579126' }, partyId: 'storefront-guest' }),
    order('other', 'OBJ-2026-0003', { partyId: 'party-other' }),
    order('other-imported', 'OBJ-2026-0004', {
      erpImport: { _tag: 'Imported', documentNumber: 'OPP-1/2026', reportedAt: at },
      partyId: 'party-other',
    }),
  ],
});

const ownerOf = Effect.fn('ErpExportAllowlistTest.ownerOf')(function* ownerOf({
  db,
  scope: company,
}: MerchandiseFixture) {
  const connections = yield* loadDatabaseConnectionPair();
  const runtime = yield* makeTestDatabaseFromClient(
    yield* makeTestPgClient(connections.runtime.connectionString, { maxConnections: 1 }),
    merchandiseRelations,
  );
  const scope: OperationalScope = {
    ...(yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
      authBindingId: randomUUID(),
      authContextRef: 'session:erp-export-allowlist',
      authMethod: 'session',
      ...company,
      principalId: randomUUID(),
    })),
    correlationId: 'erp-export-allowlist',
  };
  const apply = Effect.fn('ErpExportAllowlistTest.apply')(function* apply(command: Command) {
    const expectedRevision = (yield* loadHead(db, company))?.revision ?? 0;
    const payload = yield* Schema.decodeEffect(MerchandiseCommandPayloadSchema)({ command, expectedRevision });
    const resourceId = randomUUID();
    const tax = { fetched: TEST_FETCHED_TAX, refused: false };
    return yield* runtime.transaction((tx) =>
      installOperationalScope(tx, scope, defineDatabaseIdentityEnrollment([])).pipe(
        Effect.flatMap((scoped) =>
          persistenceService(scoped, { prepared: { actionInvocationId: resourceId, payload, tax }, scope }),
        ),
        Effect.flatMap((services) => services.apply(payload.command, expectedRevision, resourceId)),
      ),
    );
  });
  const exported = (input: Partial<typeof DemoOrderExportRequestSchema.Encoded> = {}) =>
    Schema.decodeEffect(DemoOrderExportRequestSchema)({ limit: 100, offset: 0, ...input }).pipe(
      Effect.flatMap((request) => orderExportPage(db, company, request)),
      Effect.map((page) => ({ ids: page.orders.map(({ id }) => id), total: page.total })),
    );
  const staff = (input: typeof RecordsViewSchema.Encoded = {}) =>
    Schema.decodeEffect(RecordsViewSchema)(input).pipe(Effect.flatMap((view) => orderPage(db, company, view)));
  const waiting = staff({ orderErpImport: 'WAITING' }).pipe(
    Effect.map((page) => ({ ids: page.orders.map(({ id }) => id).toSorted(), total: page.total })),
  );
  const blocked = staff().pipe(
    Effect.map((page) => page.orders.flatMap((row) => (row.erpExportBlocked === true ? [row.id] : [])).toSorted()),
  );
  return { apply, blocked, exported, waiting };
});

const allow = (approvedPartyIds: 'ALL' | readonly string[]): Command => ({
  _tag: 'ConfigureErpOrderExport',
  approvedPartyIds,
});
const report = (orderId: string): Command => ({
  _tag: 'RecordOrderErpImport',
  orderId,
  result: { _tag: 'Imported', documentNumber: `OPP-${orderId}` },
});

const unconfigured = { ids: ['approved', 'guest', 'other'], total: 3 };
const everyOrder = { ids: ['approved', 'guest', 'other', 'other-imported'], total: 4 };

const allowlist = Effect.fn('ErpExportAllowlistTest.allowlist')(function* allowlist(fixture: MerchandiseFixture) {
  const { apply, blocked, exported, waiting } = yield* ownerOf(fixture);
  expect(yield* exported()).toEqual(everyOrder);
  expect(yield* exported({ erpImport: 'pending' })).toEqual(unconfigured);
  expect(yield* waiting).toEqual(unconfigured);
  expect(yield* blocked).toEqual([]);

  const guestApproval = yield* apply(allow([approvedCompany, 'storefront-guest'])).pipe(Effect.flip);
  expect(guestApproval).toMatchObject({ code: 'merchandise_lifecycle_conflict' });
  expect(yield* exported()).toEqual(everyOrder);

  yield* apply(allow([approvedCompany]));
  const approvedOnly = { ids: ['approved'], total: 1 };
  expect(yield* exported()).toEqual(approvedOnly);
  expect(yield* exported({ erpImport: 'pending' })).toEqual(approvedOnly);
  for (const orderId of ['guest', 'other', 'other-imported']) {
    expect(yield* exported({ orderId })).toEqual({ ids: [], total: 0 });
    expect(yield* apply(report(orderId)).pipe(Effect.flip)).toMatchObject({ code: 'order_erp_company_not_approved' });
  }
  expect(yield* waiting).toEqual(approvedOnly);
  expect(yield* blocked).toEqual(['guest', 'other', 'other-imported']);
  yield* apply(report('approved'));
  expect(yield* exported({ erpImport: 'imported' })).toEqual(approvedOnly);
  expect(yield* waiting).toEqual({ ids: [], total: 0 });

  // An empty list is still a list: nothing leaves. Only ALL switches the guard off.
  yield* apply(allow([]));
  expect(yield* exported()).toEqual({ ids: [], total: 0 });
  yield* apply(allow('ALL'));
  expect(yield* exported()).toEqual(everyOrder);
  expect(yield* blocked).toEqual([]);
}, Effect.scoped);

it.layer(NodeCrypto.layer, { excludeTestServices: true })((suite) => {
  suite.effect('only approved companies leave for the ERP once an allowlist is configured', () =>
    withMerchandise(state, allowlist),
  );
});
