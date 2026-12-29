import {
  CART_DIAGNOSTIC_PAGE_MAX,
  CartDiagnosticRecordSchema,
} from '@app/commerce-cart-contracts/domain/cart-diagnostics';
import { ReadPermissionDenied, TrustedPrincipalContextSchema } from '@app/core-runtime';
import { makeReadTestHarness } from '@app/core-runtime/testing/reads';
import type { TestAccessOutcome } from '@app/core-runtime/testing/access-gate';
import { NodeCrypto } from '@effect/platform-node';
import { getTableColumns } from 'drizzle-orm';
import { DateTime, Effect, Exit, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { cartDiagnosticRecords } from '../../src/database/schema.ts';
import { addCartItemAction } from '../../src/actions/add-cart-item.action.ts';
import { changeCartItemAction } from '../../src/actions/change-cart-item.action.ts';
import { confirmCartPriceTermsAction } from '../../src/actions/confirm-cart-price-terms.action.ts';
import { removeCartItemAction } from '../../src/actions/remove-cart-item.action.ts';
import { cartDiagnosticsRead } from '../../src/api/cart-diagnostics.read.ts';
import { currentCartRead } from '../../src/api/current-cart.read.ts';
import { restoreCartRead } from '../../src/api/restore-cart.read.ts';
import { commerceCartRegistration } from '../../vertical.registration.ts';

/*
 * E29 #1980: who may read the stored Cart diagnostics (the Core gate answers for the diagnostics right alone, never for a
 * Cart right), what the Read can return (a bounded page of the Tenant, retention undecided) and what the table can hold
 * (no field for a token, session, voucher code, price or free text).
 */

const diagnosticsKey = 'commerce.cart.cart-diagnostics.read';
const tenantId = '11111111-1111-4111-8111-111111111111';
const principal = Schema.decodeSync(TrustedPrincipalContextSchema)({
  authBindingId: '55555555-5555-4555-8555-555555555555',
  authContextRef: 'better-auth-session:cart-diagnostics',
  authMethod: 'session',
  principalId: '77777777-7777-4777-8777-777777777777',
  tenantId,
});
const operationTime = DateTime.toDateUtc(DateTime.makeUnsafe('2026-12-22T10:00:00.000Z'));

/** Every capability of the Cart as a customer or the Storefront API uses it, allowed; only the diagnostics right is varied. */
const otherCartKeys = () =>
  [
    addCartItemAction,
    changeCartItemAction,
    removeCartItemAction,
    confirmCartPriceTermsAction,
    currentCartRead,
    restoreCartRead,
  ].flatMap((registration) => {
    const declaration = registration.descriptor.accessDeclaration;
    return declaration === undefined ? [] : [declaration.key];
  });
const accessWith = (diagnostics: TestAccessOutcome): Readonly<Record<string, TestAccessOutcome>> =>
  Object.fromEntries([[diagnosticsKey, diagnostics], ...otherCartKeys().map((key) => [key, 'allowed' as const])]);

const runWith = (
  diagnostics: TestAccessOutcome,
  input: Readonly<Record<string, number | string>>,
  onQuery: (sql: string, params: readonly unknown[]) => void,
) =>
  Effect.gen(function* runDiagnostics() {
    const harness = yield* makeReadTestHarness({
      access: accessWith(diagnostics),
      executeOwnerQuery: (query) => {
        onQuery(query.sql, query.params);
        return Effect.succeed([]);
      },
      operationTime,
      ownerAuthorizationDecision: 'allowed',
      ownerRegistration: commerceCartRegistration,
      scope: { ...principal, correlationId: 'cart-diagnostics-test' },
    });
    const run = harness.runtime.runRead({
      input,
      principal,
      registration: cartDiagnosticsRead,
      transport: { correlationId: 'cart-diagnostics-test' },
    });
    return { harness, run: run.pipe(Effect.provide(NodeCrypto.layer)) };
  }).pipe(Effect.provide(NodeCrypto.layer));

describe('the diagnostics right is its own', () => {
  it('declares one Tenant-scoped sensitive right that no Cart customer capability shares', () => {
    const { descriptor } = cartDiagnosticsRead;
    expect(descriptor.accessDeclaration).toMatchObject({
      key: diagnosticsKey,
      kind: 'read',
      meaningVersion: 'scope.forbidden',
      modes: ['run'],
      risk: 'sensitive',
      selectors: [],
    });
    expect(descriptor.legalEntityScope).toBe('forbidden');
    // No workload or caller is admitted by name: a customer, the Storefront API and a Guest storefront client hold no way in.
    expect(descriptor.accessActor).toBeUndefined();
    expect(otherCartKeys()).not.toContain(diagnosticsKey);
  });

  it.effect('refuses a caller whose customer rights are all allowed but who holds no diagnostics right', () =>
    Effect.gen(function* refused() {
      const queries: string[] = [];
      const { harness, run } = yield* runWith('denied', {}, (sql) => {
        queries.push(sql);
      });
      const failure = yield* Effect.flip(run);
      expect(Schema.is(ReadPermissionDenied)(failure)).toBe(true);
      expect(queries).toEqual([]);
      expect(harness.snapshot().stages).not.toContain('handler_executed');
    }),
  );

  it.effect('keeps an undecidable right fail closed: nothing is read', () =>
    Effect.gen(function* unavailable() {
      const queries: string[] = [];
      const { run } = yield* runWith('unavailable', {}, (sql) => {
        queries.push(sql);
      });
      expect(Exit.isFailure(yield* Effect.exit(run))).toBe(true);
      expect(queries).toEqual([]);
    }),
  );
});

describe('what an operator with the right reads', () => {
  it.effect('reads one bounded page of the Tenant and says retention is undecided', () =>
    Effect.gen(function* allowed() {
      const seen: { params: readonly unknown[]; sql: string }[] = [];
      const { run } = yield* runWith('allowed', { correlationId: 'req-1' }, (sql, params) => {
        seen.push({ params, sql });
      });
      const outcome = yield* Effect.exit(run);
      expect(Exit.isSuccess(outcome)).toBe(true);
      const [query] = seen;
      expect(query?.sql).toContain('"cart_diagnostic_records"');
      // The Tenant is always a predicate, and the page is the bound plus the one row that tells whether another page follows.
      expect(query?.params).toContain(tenantId);
      expect(query?.params).toContain('req-1');
      expect(query?.params).toContain(CART_DIAGNOSTIC_PAGE_MAX + 1);
      expect(JSON.stringify(outcome)).toContain('"state":"UNDECIDED"');
      expect(JSON.stringify(outcome)).toContain('commerce.cart.diagnostics');
    }),
  );

  it.effect('never asks for more than the bound, whatever limit is sent', () =>
    Effect.gen(function* bounded() {
      const seen: (readonly unknown[])[] = [];
      const { run } = yield* runWith('allowed', { limit: 7 }, (_sql, params) => {
        seen.push(params);
      });
      expect(Exit.isSuccess(yield* Effect.exit(run))).toBe(true);
      expect(seen[0]).toContain(8);
      const tooMany = yield* runWith('allowed', { limit: CART_DIAGNOSTIC_PAGE_MAX + 1 }, (_sql, params) => {
        seen.push(params);
      });
      expect(Exit.isFailure(yield* Effect.exit(tooMany.run))).toBe(true);
      expect(seen).toHaveLength(1);
    }),
  );
});

describe('what the table can hold (redaction)', () => {
  it('has exactly the columns of the redacted record and one key, so no secret or free text has a place', () => {
    const recordFields = Object.keys(CartDiagnosticRecordSchema.fields);
    const columns = Object.keys(getTableColumns(cartDiagnosticRecords));
    // cartRef is stored as its resource id; the record key is the identity an effect is recorded once under.
    const expected = [...recordFields.map((field) => (field === 'cartRef' ? 'cartId' : field)), 'recordKey'];
    expect(columns.toSorted()).toEqual(expected.toSorted());
    for (const forbidden of ['token', 'session', 'voucher', 'price', 'content', 'message', 'payload', 'text']) {
      expect(columns.filter((column) => column.toLowerCase().includes(forbidden))).toEqual([]);
    }
  });

  it('refuses a record carrying any field it does not define', () => {
    const decode = Schema.decodeUnknownExit(CartDiagnosticRecordSchema, { onExcessProperty: 'error' });
    const record = {
      actorKind: 'RETAIL',
      classification: 'ACCEPTED',
      observedAt: '2026-12-22T10:00:00.000Z',
      operation: 'ADD',
      reason: 'NONE',
      requestRef: 'req-1',
      tenantId,
    };
    expect(Exit.isSuccess(decode(record))).toBe(true);
    for (const extra of ['sessionToken', 'voucherCode', 'price', 'message']) {
      expect(Exit.isFailure(decode({ ...record, [extra]: 'x' }))).toBe(true);
    }
    expect(Exit.isFailure(decode({ ...record, reason: 'the customer wrote this' }))).toBe(true);
  });
});
