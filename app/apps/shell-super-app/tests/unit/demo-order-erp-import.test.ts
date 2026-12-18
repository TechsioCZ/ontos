import { assert, expect, it } from 'effect-rstest';
import { Effect, Match, Predicate, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { RecordOrderErpImportPayloadSchema } from '@app/merchandise/contracts/record-order-erp-import';
import { RecordOrderErpImportActionConflictProblemSchema } from '@app/merchandise/apis/record-order-erp-import-action';
import { symmyDemoCatalogOwnerOperation } from '../../api/symmy/demo-catalog.ts';
import type { SymmyDemoCatalogContext } from '../../api/symmy/demo-catalog.ts';
import {
  executeSymmyDemoOrderErpImport,
  symmyDemoOrderErpImportOwnerOperation,
} from '../../api/symmy/demo-order-erp-import.ts';
import {
  SymmyDemoOrderErpImportRequestSchema,
  symmyDemoOrderErpImportCommand,
} from '../../api/symmy/demo-orders-contract.ts';
import { OrderErpRejectedSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import type { ErpImportRejectedLine } from '@app/merchandise-storefront-contracts/merchandise-model';
import type { SymmySourceReadScope } from '../../api/symmy/source-read-projections.ts';

const orderId = '00000000-0000-4000-8000-0000000000a1';
const scope: SymmySourceReadScope = {
  allowedOwnerOperations: [symmyDemoOrderErpImportOwnerOperation],
  issuerId: 'issuer-one',
  legalEntityId: '22222222-2222-4222-8222-222222222222',
  mappingVersion: '1',
  routeId: 'products-route',
  routeRevision: '1',
  sourceNamespace: 'orders',
  tenantId: '11111111-1111-4111-8111-111111111111',
};
const context: SymmyDemoCatalogContext = {
  admission: {
    acquireOwnerAssertion: () =>
      Effect.succeed({
        apiBaseUrl: '/shell-super-app-api/module-api/merchandise/installed-release/merchandise-api',
        assertion: Redacted.make('fresh-company-assertion'),
        compositionRevision: 'a'.repeat(64),
      }),
    apiBaseUrl: '/unused-admission-base',
    assertion: Redacted.make('unused-admission-assertion'),
    compositionRevision: 'a'.repeat(64),
  },
  idempotencyKey: 'abra-run-2026-12-17T12:30',
  newRequestIdentifier: Effect.succeed('order-erp-import-request'),
  scope,
};
const decodeRequest = Schema.decodeUnknownSync(SymmyDemoOrderErpImportRequestSchema);

it('the public report names an ERP document or the ERP reason, never both or neither', () => {
  const is = Schema.is(SymmyDemoOrderErpImportRequestSchema);
  expect(is({ documentNumber: 'OPP-37/2025', outcome: 'imported' })).toBe(true);
  expect(is({ outcome: 'rejected', reason: 'Množství není násobkem nedělitelného množství' })).toBe(true);
  for (const invalid of [
    { outcome: 'imported' },
    { outcome: 'rejected' },
    { documentNumber: '', outcome: 'imported' },
    { outcome: 'rejected', reason: 'x'.repeat(1001) },
    { outcome: 'waiting' },
  ]) {
    expect(is(invalid)).toBe(false);
  }
});

it.effect('a report reaches the dedicated owner action with a fresh company assertion and a bound key', () =>
  Effect.gen(function* report() {
    const calls: { payload: typeof RecordOrderErpImportPayloadSchema.Type; request: Request }[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const payload = Schema.decodeUnknownSync(RecordOrderErpImportPayloadSchema)(await request.json());
      calls.push({ payload, request });
      return Response.json({ entityIds: [orderId], revision: 41 });
    };
    const withOwner = <A, E>(effect: Effect.Effect<A, E>) =>
      effect.pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
    const imported = yield* withOwner(
      executeSymmyDemoOrderErpImport(
        context,
        orderId,
        decodeRequest({ documentNumber: 'OPP-47/2025', outcome: 'imported' }),
      ),
    );
    const rejected = yield* withOwner(
      executeSymmyDemoOrderErpImport(
        { ...context, idempotencyKey: 'abra-run-2026-12-17T12:45' },
        orderId,
        decodeRequest({ outcome: 'rejected', reason: 'Skladová karta je zablokovaná' }),
      ),
    );
    expect(imported).toEqual({ orderId, outcome: 'imported', ownerModuleId: 'demo.merchandise', revision: 41 });
    expect(rejected.outcome).toBe('rejected');
    expect(calls.map(({ payload }) => payload.command)).toEqual([
      { _tag: 'RecordOrderErpImport', orderId, result: { _tag: 'Imported', documentNumber: 'OPP-47/2025' } },
      { _tag: 'RecordOrderErpImport', orderId, result: { _tag: 'Rejected', reason: 'Skladová karta je zablokovaná' } },
    ]);
    for (const { request } of calls) {
      assert.equal(request.headers.get('authorization'), 'Bearer fresh-company-assertion');
      assert.equal(
        request.url,
        'https://symmy-owner-relay.invalid/module-api/merchandise/installed-release/merchandise-api/merchandise/actions/record-order-erp-import',
      );
      assert.equal(request.headers.get('idempotency-key')?.length, 64);
    }
    assert.equal(new Set(calls.map(({ request }) => request.headers.get('idempotency-key'))).size, 2);
  }),
);

const ownerConflict: typeof globalThis.fetch = () =>
  Promise.resolve(
    Response.json(
      RecordOrderErpImportActionConflictProblemSchema.make({
        code: 'merchandise_lifecycle_conflict',
        detail: 'Objednávka už je v ERP jako doklad OPP-47/2025',
        status: 409,
        title: 'Conflict',
        type: 'https://ontos.dev/problems/merchandise-lifecycle-conflict',
      }),
      { headers: { 'content-type': 'application/problem+json' }, status: 409 },
    ),
  );

it.effect('an imported order reported under another document stays the owner conflict, never a fake success', () =>
  Effect.gen(function* conflict() {
    const error = yield* executeSymmyDemoOrderErpImport(
      context,
      orderId,
      decodeRequest({ documentNumber: 'OPP-48/2025', outcome: 'imported' }),
    ).pipe(Effect.flip, Effect.provideService(FetchHttpClient.Fetch, ownerConflict));
    assert.equal(Predicate.isTagged(error, 'RecordOrderErpImportActionConflictProblem'), true);
  }),
);

it.effect('a route enrolled only for catalog import cannot report order imports', () =>
  Effect.gen(function* forbidden() {
    let attempts = 0;
    const denied = {
      ...context,
      admission: {
        ...context.admission,
        acquireOwnerAssertion: () => {
          attempts += 1;
          return Effect.die('Unexpected assertion attempt');
        },
      },
      scope: { ...scope, allowedOwnerOperations: [symmyDemoCatalogOwnerOperation] },
    };
    const error = yield* executeSymmyDemoOrderErpImport(
      denied,
      orderId,
      decodeRequest({ documentNumber: 'OPP-47/2025', outcome: 'imported' }),
    ).pipe(Effect.flip);
    assert.equal(Predicate.isTagged(error, 'GatewayForbiddenProblem'), true);
    assert.equal(attempts, 0);
  }),
);

const refusedLine: ErpImportRejectedLine = {
  code: 'QUANTITY_NOT_MULTIPLE',
  detail: 'objednáno 2 ks, prodává se jen po 10 ks',
  orderedQuantity: '2',
  requiredMultiple: '10',
  sku: '10056200030000',
};
const refusalReason = 'Položka SKU 10056200030000: množství 2 ks není násobkem nedělitelného množství 10 ks';

it('a refusal may name its refused lines: one to fifty, each with a sku and a closed code', () => {
  const is = Schema.is(SymmyDemoOrderErpImportRequestSchema);
  expect(is({ lines: [refusedLine], outcome: 'rejected', reason: refusalReason })).toBe(true);
  expect(is({ lines: [{ code: 'OTHER', sku: 'SKU-2' }], outcome: 'rejected', reason: refusalReason })).toBe(true);
  expect(is({ lines: Array.from({ length: 50 }, () => refusedLine), outcome: 'rejected', reason: refusalReason })).toBe(
    true,
  );
  for (const lines of [
    [],
    Array.from({ length: 51 }, () => refusedLine),
    [{ ...refusedLine, code: 'WRONG_CODE' }],
    [{ code: 'OTHER' }],
    [{ ...refusedLine, sku: '' }],
  ]) {
    expect(is({ lines, outcome: 'rejected', reason: refusalReason })).toBe(false);
  }
});

const refusedLinesOf = (payload: ReturnType<typeof symmyDemoOrderErpImportCommand>) =>
  Match.value(payload.command.result).pipe(
    Match.tag('Rejected', ({ lines }) => lines),
    Match.orElse(() => {}),
  );

it('the owner command carries the refused lines only when the report names them', () => {
  const named = symmyDemoOrderErpImportCommand(orderId, {
    lines: [refusedLine],
    outcome: 'rejected',
    reason: refusalReason,
  });
  expect(Schema.is(RecordOrderErpImportPayloadSchema)(named)).toBe(true);
  expect(refusedLinesOf(named)).toEqual([refusedLine]);
  const plain = symmyDemoOrderErpImportCommand(orderId, { outcome: 'rejected', reason: refusalReason });
  expect(Schema.is(RecordOrderErpImportPayloadSchema)(plain)).toBe(true);
  expect(refusedLinesOf(plain)).toBeUndefined();
});

it('a stored refusal without lines still decodes, with no lines', () => {
  const stored = Schema.decodeUnknownSync(OrderErpRejectedSchema)({
    _tag: 'Rejected',
    reason: refusalReason,
    rejectedSince: '2026-12-17T09:00:00Z',
  });
  expect(stored.reason).toBe(refusalReason);
  expect('lines' in stored).toBe(false);
});
