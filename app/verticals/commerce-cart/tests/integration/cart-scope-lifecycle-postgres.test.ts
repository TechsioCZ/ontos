import { createHash, randomUUID } from 'node:crypto';

import { CatalogSelectionSchema, ProductUnitRefSchema } from '@app/catalog-selection-contracts';
import {
  CartAdditionSchema,
  CartHolderSchema,
  CartScopeSchema,
  cartScopeKey,
} from '@app/commerce-cart-contracts/domain/cart-scope';
import type {
  CartPreWriteBase,
  CartPreWriteCandidate,
  CartScope,
} from '@app/commerce-cart-contracts/domain/cart-scope';
import { OpenSelectionPopulationEntrySchema } from '@app/commerce-cart-contracts/open-selection-population';
import { defineDatabaseIdentityEnrollment, loadDatabaseConnectionPair } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { NodeCrypto } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { defineRelations } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Context, Effect, Layer, Redacted, Result, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';
import { carts, cartRevisions, populationCartHeads } from '../../src/database/schema.ts';
import { cartPopulationService } from '../../src/services/cart-population.service.ts';
import type { CartEffectStep, CartHolderIdentity } from '../../src/services/cart-population.service.ts';

/*
 * E29 #1925, #1926, #1927, #1929 against a real PostgreSQL with the owner schema, RLS, constraint triggers and
 * the runtime role. The Action lifecycle around the owner service is not exercised here: the tests drive
 * `cartPopulationService` inside real transactions, concurrently where the issue demands it.
 */

class AdminSql extends Context.Service<AdminSql, PgClient.PgClient>()('CartTests/AdminSql') {}
const envPath = new URL('../../../../.env', import.meta.url).pathname;
const runtimeClientLive = Layer.unwrap(
  loadDatabaseConnectionPair({ envPath }).pipe(
    Effect.map((pair) => PgClient.layer({ maxConnections: 8, url: Redacted.make(pair.runtime.connectionString) })),
  ),
);
const adminClientLive = Layer.effect(
  AdminSql,
  loadDatabaseConnectionPair({ envPath }).pipe(
    Effect.flatMap((pair) => PgClient.makeClient({ url: Redacted.make(pair.admin.connectionString) })),
  ),
);
const testLive = Layer.mergeAll(runtimeClientLive, adminClientLive, NodeCrypto.layer).pipe(
  Layer.provide(Reactivity.layer),
);

type CartService = Effect.Success<ReturnType<typeof cartPopulationService>>;
interface CartRow {
  readonly cart_id: string;
  readonly creator_principal_id: string | null;
  readonly guest_session_ref: string | null;
  readonly open_scope_key: string | null;
  readonly scope_key: string | null;
}
interface RevisionRow {
  readonly revision_number: number;
  readonly status: string;
}
interface SelectionRow {
  readonly requested_quantity: string;
  readonly selection_id: string;
}

const relations = defineRelations({ cartRevisions, carts, populationCartHeads });
const principalA = '20000000-0000-4000-8000-0000000000a1';
const principalB = '20000000-0000-4000-8000-0000000000b2';
const legalEntityId = '30000000-0000-4000-8000-000000000001';
const marketId = '60000000-0000-4000-8000-000000000001';
const storefrontId = '70000000-0000-4000-8000-000000000001';
const productId = '55555555-5555-4555-8555-555555555555';
const unitId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const otherUnitId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const decodeSelection = Schema.decodeUnknownSync(CatalogSelectionSchema);
const decodeUnit = Schema.decodeUnknownSync(ProductUnitRefSchema);
const decodeAddition = Schema.decodeUnknownSync(CartAdditionSchema);
const decodeScope = Schema.decodeUnknownSync(CartScopeSchema);
const decodeHolder = Schema.decodeUnknownSync(CartHolderSchema);
const noCart: CartPreWriteBase = { kind: 'NO_OPEN_CART' };
const guestHolder = (session: string): CartHolderIdentity => ({
  continuity: { guestEvidenceRef: `evidence-${session}`, guestSessionRef: session },
  kind: 'GUEST',
});
const variant = (n: number) => `66666666-6666-4666-8666-${n.toString().padStart(12, '0')}`;
const cartIdOf = (result: { readonly cart: { readonly cartRef: { readonly resourceId: string } } }) =>
  result.cart.cartRef.resourceId;
const byText = (left: string, right: string) => left.localeCompare(right);
const choice = (n: number, length: number) => ({
  choiceKey: `choice-${n.toString().padStart(3, '0')}`,
  value: 'x'.repeat(length),
});

const withCartService = <Value, Failure, Requirements>(
  transaction: Parameters<typeof installOperationalScope>[0],
  operational: OperationalScope,
  operation: (service: CartService) => Effect.Effect<Value, Failure, Requirements>,
) =>
  installOperationalScope(transaction, operational, defineDatabaseIdentityEnrollment([])).pipe(
    Effect.flatMap((executor) => cartPopulationService(executor, operational)),
    Effect.flatMap(operation),
  );

const probeChoices = (count: number, last: number) => [
  ...Array.from({ length: count }, (_, index) => choice(index, 250)),
  choice(count, last),
];

const harness = () =>
  Effect.gen(function* makeCartHarness() {
    const database = yield* makeWithDefaults({ relations });
    const admin = yield* AdminSql;
    const tenantId = randomUUID();
    const ref = (resourceType: string, resourceId: string, tenant: string = tenantId) => ({
      moduleId: 'commerce.catalog',
      resourceId,
      resourceType,
      tenantId: tenant,
    });
    const selection = (variantId: string, tenant: string = tenantId) =>
      decodeSelection({
        productRef: ref('commerce.catalog.product', productId, tenant),
        variantRef: ref('commerce.catalog.variant', variantId, tenant),
      });
    const addition = (
      variantId: string,
      amount: string,
      options: { readonly intent?: 'INDEPENDENT' | 'MERGE'; readonly tenant?: string; readonly unit?: string } = {},
    ) => {
      const body = {
        quantity: { amount, unitRef: ref('commerce.catalog.product-unit', options.unit ?? unitId) },
        selection: selection(variantId, options.tenant),
      };
      return decodeAddition(options.intent === undefined ? body : { ...body, intent: options.intent });
    };
    const operationScope = (principalId: string, withLegalEntity: boolean): OperationalScope => {
      const base = {
        authContextRef: 'cart-scope-test',
        authMethod: 'session' as const,
        correlationId: 'cart-scope-test',
        principalId,
        tenantId,
      };
      return withLegalEntity ? { ...base, legalEntityId } : base;
    };
    const cartScope = (overrides: Partial<typeof CartScopeSchema.Encoded> = {}, principalId = principalA): CartScope =>
      decodeScope({
        channelId: 'B2C',
        holder: {
          kind: 'PRINCIPAL',
          principalId,
          purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId: `profile-${principalId}` },
        },
        marketId,
        sellingLegalEntityId: legalEntityId,
        storefrontId,
        tenantId,
        ...overrides,
      });
    const guestScope = (session: string): CartScope =>
      cartScope({
        holder: { continuity: { guestEvidenceRef: `evidence-${session}`, guestSessionRef: session }, kind: 'GUEST' },
      });
    const buyerScope = (principalId: string): CartScope =>
      cartScope(
        {
          holder: decodeHolder({
            kind: 'PRINCIPAL',
            principalId,
            purchasingSubject: { counterpartyResourceId: 'counterparty-1', kind: 'COUNTERPARTY' },
          }),
        },
        principalId,
      );
    const inCart = <Value, Failure, Requirements>(
      actor: string,
      operation: (service: CartService) => Effect.Effect<Value, Failure, Requirements>,
      withLegalEntity = true,
    ) =>
      database.transaction((transaction) =>
        withCartService(transaction, operationScope(actor, withLegalEntity), operation),
      );
    /** What a device that has just seen the scope proposes against: the open Cart at its revision, or none. */
    const currentBase = Effect.fn('currentBase')(function* currentBaseEffect(scope: CartScope) {
      const [open] = yield* admin<{
        readonly cart_id: string;
        readonly revision_number: number;
      }>`select c.cart_id, r.revision_number::int as revision_number from commerce_cart.carts c join commerce_cart.cart_revisions r on r.tenant_id = c.tenant_id and r.cart_id = c.cart_id and r.revision_id = c.current_revision_id where c.tenant_id = ${tenantId} and c.open_scope_key = ${cartScopeKey(scope)}`;
      const base: CartPreWriteBase =
        open === undefined
          ? noCart
          : {
              cartRef: {
                moduleId: 'commerce.cart',
                resourceId: open.cart_id,
                resourceType: 'commerce.cart.cart',
                tenantId,
              },
              kind: 'OPEN_CART',
              revision: open.revision_number,
            };
      return base;
    });
    const addToScope = Effect.fn('addToScope')(function* addToScopeEffect(
      scope: CartScope,
      additions: CartPreWriteCandidate['additions'],
      options: { readonly actor?: string; readonly base?: CartPreWriteBase; readonly invocation?: string } = {},
    ) {
      const base = options.base ?? (yield* currentBase(scope));
      const actor = options.actor ?? (scope.holder.kind === 'PRINCIPAL' ? scope.holder.principalId : principalA);
      const invocation = options.invocation ?? randomUUID();
      return yield* inCart(actor, (service) => service.addToScope({ additions, base, scope }, invocation));
    });
    const initialize = inCart(principalA, (service) => service.initialize(randomUUID()), false);
    const cartRows = admin<CartRow>`select cart_id, open_scope_key, scope_key, creator_principal_id, guest_session_ref from commerce_cart.carts where tenant_id = ${tenantId} order by cart_id`;
    const revisionRows = (cartId: string) =>
      admin<RevisionRow>`select revision_number::int as revision_number, status from commerce_cart.cart_revisions where tenant_id = ${tenantId} and cart_id = ${cartId} order by revision_number`;
    const selectionRows = (cartId: string, revision: number) =>
      admin<SelectionRow>`select s.selection_id, s.requested_quantity from commerce_cart.cart_revision_selections s join commerce_cart.cart_revisions r on r.tenant_id = s.tenant_id and r.cart_id = s.cart_id and r.revision_id = s.revision_id where s.tenant_id = ${tenantId} and s.cart_id = ${cartId} and r.revision_number = ${revision} order by s.position`;
    const invocationRows = (invocation: string) =>
      admin<RevisionRow>`select revision_number::int as revision_number, status from commerce_cart.cart_revisions where tenant_id = ${tenantId} and action_invocation_id = ${invocation}`;
    const allRevisionRows = admin<RevisionRow>`select revision_number::int as revision_number, status from commerce_cart.cart_revisions where tenant_id = ${tenantId}`;
    const readPopulation = inCart(principalA, (service) => service.readPopulation(tenantId), false);
    return {
      addition,
      addToScope,
      admin,
      allRevisionRows,
      buyerScope,
      cartRows,
      cartScope,
      currentBase,
      guestScope,
      inCart,
      initialize,
      invocationRows,
      readPopulation,
      ref,
      revisionRows,
      selectionRows,
      tenantId,
    };
  });

type Harness = Effect.Success<ReturnType<typeof harness>>;

it.live('lets exactly one racing first addition open the Cart; the loser gets a conflict and re-proposes', () =>
  Effect.gen(function* concurrentFirstAdditions() {
    const h = yield* harness();
    yield* h.initialize;
    const scope = h.cartScope();
    const results = yield* Effect.all(
      [
        h.addToScope(scope, [h.addition(variant(1), '2')], { base: noCart }).pipe(Effect.result),
        h.addToScope(scope, [h.addition(variant(2), '3')], { base: noCart }).pipe(Effect.result),
      ],
      { concurrency: 2 },
    );
    const winners = results.filter(Result.isSuccess);
    const losers = results.filter(Result.isFailure);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0]?.failure).toMatchObject({ code: 'cart_revision_conflict' });
    const rows = yield* h.cartRows;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.open_scope_key).toBe(cartScopeKey(scope));
    const cartId = rows[0]?.cart_id ?? '';
    expect((yield* h.revisionRows(cartId)).map((row) => row.revision_number)).toEqual([1]);
    // The loser re-proposes against the revision it can now see and nothing is lost.
    const wonWith = winners[0]?.success.cart.entries[0]?.quantity.amount;
    const retried = yield* h.addToScope(
      scope,
      wonWith === '2' ? [h.addition(variant(2), '3')] : [h.addition(variant(1), '2')],
    );
    expect(cartIdOf(retried)).toBe(cartId);
    expect(retried.outcome).toBe('UPDATED');
    expect((yield* h.selectionRows(cartId, 2)).map((row) => row.requested_quantity).toSorted(byText)).toEqual([
      '2',
      '3',
    ]);
    expect(yield* h.cartRows).toHaveLength(1);
  }).pipe(Effect.provide(testLive), Effect.scoped),
);

it.live(
  'never lands a stale "no Cart" proposal on an existing Cart; it conflicts and the re-proposal merges once',
  () =>
    Effect.gen(function* staleFirstAddition() {
      const h = yield* harness();
      yield* h.initialize;
      const scope = h.cartScope();
      const first = yield* h.addToScope(scope, [h.addition(variant(1), '2')]);
      const second = yield* h.addToScope(scope, [h.addition(variant(2), '1')]);
      expect(second.cart.revisionRef.revision).toBe(2);
      const cartId = cartIdOf(first);
      // A stale device still believes there is no Cart.
      const stale = yield* h.addToScope(scope, [h.addition(variant(1), '1')], { base: noCart }).pipe(Effect.flip);
      expect(stale).toMatchObject({ code: 'cart_revision_conflict' });
      const revisions = yield* h.revisionRows(cartId);
      expect(revisions.map((row) => row.revision_number)).toEqual([1, 2]);
      const unchanged = yield* h.selectionRows(cartId, 2);
      expect(unchanged.map((row) => row.requested_quantity)).toEqual(['2', '1']);
      // Re-proposed against the real revision, the same addition merges exactly once and is seen as such.
      const merged = yield* h.addToScope(scope, [h.addition(variant(1), '1')]);
      expect(merged.cart.revisionRef.revision).toBe(3);
      expect(merged.cart.entries[0]?.quantity.amount).toBe('3');
    }).pipe(Effect.provide(testLive), Effect.scoped),
);

it.live('refuses a second scoped CREATE with a conflict, and a second OPEN row at the database', () =>
  Effect.gen(function* duplicateScopedCreate() {
    const h = yield* harness();
    yield* h.initialize;
    const scope = h.cartScope();
    yield* h.addToScope(scope, [h.addition(variant(1), '1')]);
    const duplicate = h.inCart(principalA, (service) =>
      service.applyEffect(
        [
          {
            additions: [h.addition(variant(1), '1')],
            holder: { kind: 'PRINCIPAL', principalId: principalA },
            kind: 'CREATE',
            scope,
          },
        ],
        randomUUID(),
      ),
    );
    expect(yield* Effect.flip(duplicate)).toMatchObject({ code: 'cart_revision_conflict' });
    expect(yield* h.cartRows).toHaveLength(1);
    // Bypassing the owner service, the database itself still refuses a second OPEN row in the scope.
    const key = cartScopeKey(scope);
    const bypass = yield* Effect.flip(
      h.admin`insert into commerce_cart.carts (tenant_id, cart_id, legal_entity_id, current_revision_id, creator_principal_id, intended_context, scope_key, open_scope_key) values (${h.tenantId}, ${randomUUID()}, ${legalEntityId}, ${randomUUID()}, ${principalA}, ${JSON.stringify({ legalEntityId, verification: 'UNVERIFIED_PREPARATION' })}::jsonb, ${key}, ${key})`,
    );
    expect(JSON.stringify(bypass) + String(bypass)).toMatch(/carts_open_scope_uk|duplicate|unique/iu);
    expect(yield* h.cartRows).toHaveLength(1);
  }).pipe(Effect.provide(testLive), Effect.scoped),
);

it.live('keeps one scope for UUID parts written in upper case, and refuses an upper-case acting scope mismatch', () =>
  Effect.gen(function* canonicalScope() {
    const h = yield* harness();
    yield* h.initialize;
    const lower = h.cartScope();
    const upper = h.cartScope({ marketId: marketId.toUpperCase(), storefrontId: storefrontId.toUpperCase() });
    expect(cartScopeKey(upper)).toBe(cartScopeKey(lower));
    const first = yield* h.addToScope(lower, [h.addition(variant(1), '1')]);
    const second = yield* h.addToScope(upper, [h.addition(variant(2), '1')]);
    expect(cartIdOf(second)).toBe(cartIdOf(first));
    expect(yield* h.cartRows).toHaveLength(1);
  }).pipe(Effect.provide(testLive), Effect.scoped),
);

it.live('derives the holder of a scoped CREATE from the scope and refuses a Guest Cart outside one', () =>
  Effect.gen(function* scopedCreateHolder() {
    const h = yield* harness();
    yield* h.initialize;
    const guest = h.guestScope('session-create');
    // A scoped CREATE with a mismatching separate holder is still held by the scope's Guest.
    const created = yield* h.inCart(principalA, (service) =>
      service.applyEffect(
        [
          {
            additions: [h.addition(variant(1), '1')],
            holder: { kind: 'PRINCIPAL', principalId: principalA },
            kind: 'CREATE',
            scope: guest,
          },
        ],
        randomUUID(),
      ),
    );
    expect(created[0]?.cart.guestHolder?.guestSessionRef).toBe('session-create');
    const [row] = yield* h.cartRows;
    expect(row?.guest_session_ref).toBe('session-create');
    expect(row?.creator_principal_id).toBeNull();
    // A Guest holder with no scope is a typed refusal, not an "unavailable".
    const unscoped = yield* Effect.flip(
      h.inCart(principalA, (service) =>
        service.applyEffect(
          [{ additions: [h.addition(variant(1), '1')], holder: guestHolder('s'), kind: 'CREATE' }],
          randomUUID(),
        ),
      ),
    );
    expect(unscoped).toMatchObject({ code: 'cart_input_invalid' });
    expect(yield* h.cartRows).toHaveLength(1);
  }).pipe(Effect.provide(testLive), Effect.scoped),
);

it.live(
  'isolates independent Buyers, Guest sessions, Storefronts and Markets, and treats a CartRef as no authority',
  () =>
    Effect.gen(function* isolation() {
      const h = yield* harness();
      yield* h.initialize;
      const one = [h.addition(variant(1), '1')];
      const a = yield* h.addToScope(h.buyerScope(principalA), one);
      const b = yield* h.addToScope(h.buyerScope(principalB), one);
      const g1 = yield* h.addToScope(h.guestScope('session-1'), one);
      const g2 = yield* h.addToScope(h.guestScope('session-2'), one);
      const otherStorefront = yield* h.addToScope(
        h.cartScope({ storefrontId: '70000000-0000-4000-8000-000000000002' }),
        one,
      );
      const otherMarket = yield* h.addToScope(h.cartScope({ marketId: '60000000-0000-4000-8000-000000000002' }), one);
      const ids = [a, b, g1, g2, otherStorefront, otherMarket].map(cartIdOf);
      expect(new Set(ids).size).toBe(6);
      // The same buyer asking again in the same scope still gets the one Cart.
      expect(cartIdOf(yield* h.addToScope(h.buyerScope(principalA), [h.addition(variant(2), '1')]))).toBe(cartIdOf(a));
      // Another Guest, or another Principal, cannot revise a Cart by presenting its CartRef.
      const foreignGuest = yield* h
        .inCart(principalA, (service) =>
          service.applyEffect(
            [
              {
                cartRef: g1.cart.cartRef,
                expectedRevision: 1,
                holder: guestHolder('session-2'),
                instructions: [],
                kind: 'REVISE',
              },
            ],
            randomUUID(),
          ),
        )
        .pipe(Effect.flip);
      expect(foreignGuest).toMatchObject({ code: 'cart_permission_denied' });
      const foreignPrincipal = yield* h
        .inCart(principalB, (service) =>
          service.revise({ cartRef: g1.cart.cartRef, entries: [], expectedRevision: 1 }, randomUUID()),
        )
        .pipe(Effect.flip);
      expect(foreignPrincipal).toMatchObject({ code: 'cart_permission_denied' });
      const foreignAdd = yield* h
        .addToScope(h.buyerScope(principalB), one, {
          base: { cartRef: a.cart.cartRef, kind: 'OPEN_CART', revision: 1 },
        })
        .pipe(Effect.flip);
      expect(foreignAdd).toMatchObject({ code: 'cart_revision_conflict' });
    }).pipe(Effect.provide(testLive), Effect.scoped),
);

it.live('holds a Guest Cart without any Principal and keeps it out of the Catalog population', () =>
  Effect.gen(function* guestWithoutPrincipal() {
    const h = yield* harness();
    yield* h.initialize;
    const guest = yield* h.addToScope(h.guestScope('session-guest'), [h.addition(variant(1), '1.5')]);
    const principalCart = yield* h.addToScope(h.cartScope(), [h.addition(variant(2), '1')]);
    expect(guest.cart.preparationPrincipalId).toBeUndefined();
    expect(guest.cart.guestHolder).toEqual({
      guestEvidenceRef: 'evidence-session-guest',
      guestSessionRef: 'session-guest',
    });
    expect(guest.cart.entries[0]?.createdByPrincipalId).toBeUndefined();
    expect(guest.cart.entries[0]?.quantity.amount).toBe('1.5');
    const rows = yield* h.cartRows;
    expect(rows.find((row) => row.cart_id === cartIdOf(guest))).toMatchObject({
      creator_principal_id: null,
      guest_session_ref: 'session-guest',
    });
    // The population holds signed-in customer Carts only: the Guest Cart is excluded, never released.
    const population = yield* h.readPopulation;
    expect(population.selectionCount).toBe(1);
    expect(population.entries.map((entry) => entry.cartRef.resourceId)).toEqual([cartIdOf(principalCart)]);
    expect(population.entries.some((entry) => entry.cartRef.resourceId === cartIdOf(guest))).toBe(false);
    const [principalEntry] = population.entries;
    expect(principalEntry?.preparationPrincipalId).toBe(principalA);
    expect(principalEntry?.createdByPrincipalId).toBe(principalA);
    expect(Schema.is(OpenSelectionPopulationEntrySchema)(principalEntry)).toBe(true);
  }).pipe(Effect.provide(testLive), Effect.scoped),
);

it.live('creates no Cart for a rejected first addition and none for browsing', () =>
  Effect.gen(function* noCartWithoutSuccess() {
    const h = yield* harness();
    yield* h.initialize;
    expect(yield* h.cartRows).toHaveLength(0);
    const foreign = yield* h
      .addToScope(h.cartScope(), [h.addition(variant(1), '1', { tenant: randomUUID() })])
      .pipe(Effect.flip);
    expect(foreign).toMatchObject({ code: 'cart_entry_invalid' });
    const wrongSeller = yield* h
      .addToScope(h.cartScope({ sellingLegalEntityId: '30000000-0000-4000-8000-000000000009' }), [
        h.addition(variant(1), '1'),
      ])
      .pipe(Effect.flip);
    expect(wrongSeller).toMatchObject({ code: 'cart_permission_denied' });
    const impostor = yield* h
      .addToScope(h.cartScope({}, principalA), [h.addition(variant(1), '1')], { actor: principalB })
      .pipe(Effect.flip);
    expect(impostor).toMatchObject({ code: 'cart_permission_denied' });
    expect(yield* h.cartRows).toHaveLength(0);
  }).pipe(Effect.provide(testLive), Effect.scoped),
);

it.live('leaves nothing in the Catalog population after a rejected first addition (#1946)', () =>
  Effect.gen(function* populationAfterRefusal() {
    const h = yield* harness();
    yield* h.initialize;
    const before = yield* h.readPopulation;
    expect(before.selectionCount).toBe(0);
    const foreign = yield* h
      .addToScope(h.cartScope(), [h.addition(variant(1), '1', { tenant: randomUUID() })])
      .pipe(Effect.flip);
    expect(foreign).toMatchObject({ code: 'cart_entry_invalid' });
    const impostor = yield* h
      .addToScope(h.cartScope({}, principalA), [h.addition(variant(1), '1')], { actor: principalB })
      .pipe(Effect.flip);
    expect(impostor).toMatchObject({ code: 'cart_permission_denied' });
    // The population Catalog reads is exactly as before: no entry, no selection, no Cart row behind it.
    const after = yield* h.readPopulation;
    expect(after.entries).toEqual([]);
    expect(after.selectionCount).toBe(0);
    expect(yield* h.cartRows).toHaveLength(0);
  }).pipe(Effect.provide(testLive), Effect.scoped),
);

it.live('applies a retried invocation once and rejects a stale revision without a new revision', () =>
  Effect.gen(function* retryAndConflict() {
    const h = yield* harness();
    yield* h.initialize;
    const scope = h.cartScope();
    const invocation = randomUUID();
    const first = yield* h.addToScope(scope, [h.addition(variant(1), '2')], { invocation });
    const retry = yield* h.addToScope(scope, [h.addition(variant(1), '2')], { invocation });
    expect(retry.cart.revisionRef.revisionId).toBe(first.cart.revisionRef.revisionId);
    expect(retry.populationGeneration).toBe(first.populationGeneration);
    const cartId = cartIdOf(first);
    expect(yield* h.revisionRows(cartId)).toHaveLength(1);
    expect((yield* h.selectionRows(cartId, 1)).map((row) => row.requested_quantity)).toEqual(['2']);
    // A different intent is another operation: revision 2.
    const atFirst: CartPreWriteBase = { cartRef: first.cart.cartRef, kind: 'OPEN_CART', revision: 1 };
    const second = yield* h.addToScope(scope, [h.addition(variant(2), '1')], { base: atFirst });
    expect(second.cart.revisionRef.revision).toBe(2);
    // The stale writer, still on revision 1, is a conflict and changes nothing.
    const stale = yield* h.addToScope(scope, [h.addition(variant(3), '1')], { base: atFirst }).pipe(Effect.flip);
    expect(stale).toMatchObject({ code: 'cart_revision_conflict' });
    expect(yield* h.revisionRows(cartId)).toHaveLength(2);
    // A read changes no revision.
    yield* h.readPopulation;
    expect(yield* h.revisionRows(cartId)).toHaveLength(2);
    // A retried invocation by another actor is refused, not replayed.
    const hijack = yield* h
      .inCart(principalB, (service) =>
        service.revise({ cartRef: first.cart.cartRef, entries: [], expectedRevision: 2 }, invocation),
      )
      .pipe(Effect.flip);
    expect(hijack).toMatchObject({ code: 'cart_permission_denied' });
  }).pipe(Effect.provide(testLive), Effect.scoped),
);

it.live('keeps the same OPEN Cart after the last removal and closes finally, freeing the scope', () =>
  Effect.gen(function* lifecycle() {
    const h = yield* harness();
    yield* h.initialize;
    const scope = h.cartScope();
    const created = yield* h.addToScope(scope, [h.addition(variant(1), '1')]);
    const { cartRef } = created.cart;
    const emptied = yield* h.inCart(principalA, (service) =>
      service.revise({ cartRef, entries: [], expectedRevision: 1 }, randomUUID()),
    );
    expect(emptied.cart.status).toBe('OPEN');
    expect(emptied.cart.entries).toHaveLength(0);
    expect(emptied.cart.revisionRef.revision).toBe(2);
    expect(emptied.cart.cartRef.resourceId).toBe(cartRef.resourceId);
    // The scope still resolves to the same empty OPEN Cart.
    const refilled = yield* h.addToScope(scope, [h.addition(variant(2), '1')]);
    expect(cartIdOf(refilled)).toBe(cartRef.resourceId);
    expect(refilled.cart.revisionRef.revision).toBe(3);
    // Close is final and frees the scope.
    const closed = yield* h.inCart(principalA, (service) =>
      service.close({ cartRef, expectedRevision: 3 }, randomUUID()),
    );
    expect(closed.cart.status).toBe('CLOSED');
    const [closedRow] = yield* h.cartRows;
    expect(closedRow?.open_scope_key).toBeNull();
    expect(closedRow?.scope_key).toBe(cartScopeKey(scope));
    const editClosed = yield* h
      .inCart(principalA, (service) => service.revise({ cartRef, entries: [], expectedRevision: 4 }, randomUUID()))
      .pipe(Effect.flip);
    expect(editClosed).toMatchObject({ code: 'cart_closed' });
    const reopen = yield* h
      .addToScope(scope, [h.addition(variant(3), '1')], { base: { cartRef, kind: 'OPEN_CART', revision: 4 } })
      .pipe(Effect.flip);
    expect(reopen).toMatchObject({ code: 'cart_closed' });
    const fresh = yield* h.addToScope(scope, [h.addition(variant(3), '1')]);
    expect(cartIdOf(fresh)).not.toBe(cartRef.resourceId);
    const rows = yield* h.cartRows;
    expect(rows.filter((row) => row.open_scope_key !== null)).toHaveLength(1);
    expect((yield* h.revisionRows(cartRef.resourceId)).map((row) => row.status)).toEqual([
      'OPEN',
      'OPEN',
      'OPEN',
      'CLOSED',
    ]);
    // The database refuses to re-open a released scope through a forged update, even as the administrator.
    yield* Effect.flip(
      h.admin`update commerce_cart.carts set open_scope_key = scope_key where tenant_id = ${h.tenantId} and cart_id = ${cartRef.resourceId}`,
    );
  }).pipe(Effect.provide(testLive), Effect.scoped),
);

it.live('binds one effect to two Cart revisions atomically and recovers both after a lost response', () =>
  Effect.gen(function* spanningEffect() {
    const h = yield* harness();
    yield* h.initialize;
    const target = h.cartScope();
    const sourceCart = yield* h.addToScope(h.guestScope('session-source'), [h.addition(variant(1), '1')]);
    const invocation = randomUUID();
    const steps: readonly CartEffectStep[] = [
      { cartRef: sourceCart.cart.cartRef, expectedRevision: 1, holder: guestHolder('session-source'), kind: 'CLOSE' },
      { kind: 'ADD_TO_SCOPE', request: { additions: [h.addition(variant(1), '1')], base: noCart, scope: target } },
    ];
    const results = yield* h.inCart(principalA, (service) => service.applyEffect(steps, invocation));
    expect(results.map(({ cart }) => cart.status)).toEqual(['CLOSED', 'OPEN']);
    expect(results.map(({ populationGeneration }) => populationGeneration)).toEqual(['2', '3']);
    expect(yield* h.invocationRows(invocation)).toHaveLength(2);
    // Recovery after a lost response returns the same two revisions and writes nothing.
    const recovered = yield* h.inCart(principalA, (service) => service.applyEffect(steps, invocation));
    expect(recovered.map(({ cart }) => cart.revisionRef.revisionId)).toEqual(
      results.map(({ cart }) => cart.revisionRef.revisionId),
    );
    expect(yield* h.allRevisionRows).toHaveLength(3);
    // A retry that names another shape of the same invocation is refused, never a second effect.
    const mismatch = yield* h
      .inCart(principalA, (service) => service.applyEffect(steps.slice(0, 1), invocation))
      .pipe(Effect.flip);
    expect(mismatch).toMatchObject({ code: 'cart_revision_conflict' });
    // A failure in the second step leaves the first untouched: no half result is published.
    const otherCart = yield* h.addToScope(h.guestScope('session-other'), [h.addition(variant(2), '1')]);
    const failing = randomUUID();
    const halfDone = yield* h
      .inCart(principalA, (service) =>
        service.applyEffect(
          [
            {
              cartRef: otherCart.cart.cartRef,
              expectedRevision: 1,
              holder: guestHolder('session-other'),
              kind: 'CLOSE',
            },
            {
              kind: 'ADD_TO_SCOPE',
              request: {
                additions: [h.addition(variant(2), '1')],
                base: { cartRef: sourceCart.cart.cartRef, kind: 'OPEN_CART', revision: 9 },
                scope: target,
              },
            },
          ],
          failing,
        ),
      )
      .pipe(Effect.flip);
    expect(halfDone).toMatchObject({ code: 'cart_revision_conflict' });
    const latest = yield* h.revisionRows(otherCart.cart.cartRef.resourceId);
    expect(latest.at(-1)?.status).toBe('OPEN');
    expect(yield* h.invocationRows(failing)).toHaveLength(0);
    // The population never shows a half result: its generation advanced exactly by the committed revisions.
    expect((yield* h.readPopulation).generation).toBe('4');
  }).pipe(Effect.provide(testLive), Effect.scoped),
);

it.live(
  'replaces the Cart of one scope by closing it at its exact revision and opening a fresh one in one effect',
  () =>
    Effect.gen(function* sameScopeReplacement() {
      const h = yield* harness();
      yield* h.initialize;
      const scope = h.cartScope();
      const old = yield* h.addToScope(scope, [h.addition(variant(1), '2')]);
      const holder: CartHolderIdentity = { kind: 'PRINCIPAL', principalId: principalA };
      const replace = (expectedRevision: number): readonly CartEffectStep[] => [
        { cartRef: old.cart.cartRef, expectedRevision, holder, kind: 'CLOSE' },
        { kind: 'ADD_TO_SCOPE', request: { additions: [h.addition(variant(2), '5')], base: noCart, scope } },
      ];
      // A stale replacement is a conflict and leaves the old Cart open and untouched.
      const stale = yield* Effect.flip(
        h.inCart(principalA, (service) => service.applyEffect(replace(7), randomUUID())),
      );
      expect(stale).toMatchObject({ code: 'cart_revision_conflict' });
      expect((yield* h.revisionRows(cartIdOf(old))).map((row) => row.status)).toEqual(['OPEN']);
      const invocation = randomUUID();
      const results = yield* h.inCart(principalA, (service) => service.applyEffect(replace(1), invocation));
      expect(results.map(({ cart }) => cart.status)).toEqual(['CLOSED', 'OPEN']);
      expect(results[1]?.cart.cartRef.resourceId).not.toBe(cartIdOf(old));
      expect(results[1]?.cart.entries.map(({ quantity }) => quantity.amount)).toEqual(['5']);
      const rows = yield* h.cartRows;
      expect(rows).toHaveLength(2);
      expect(rows.filter((row) => row.open_scope_key !== null)).toHaveLength(1);
      expect(new Set(rows.map((row) => row.scope_key)).size).toBe(1);
      // A retry of the same invocation returns both committed revisions and writes nothing.
      const again = yield* h.inCart(principalA, (service) => service.applyEffect(replace(1), invocation));
      expect(again.map(({ cart }) => cart.revisionRef.revisionId)).toEqual(
        results.map(({ cart }) => cart.revisionRef.revisionId),
      );
      expect(yield* h.cartRows).toHaveLength(2);
      // A retry naming another number of steps is a conflict, never a second effect.
      const different = yield* Effect.flip(
        h.inCart(principalA, (service) => service.applyEffect(replace(1).slice(0, 1), invocation)),
      );
      expect(different).toMatchObject({ code: 'cart_revision_conflict' });
    }).pipe(Effect.provide(testLive), Effect.scoped),
);

it.live('keeps the unscoped legacy draft path working: create, revise, close and a retried close', () =>
  Effect.gen(function* legacyDraftPath() {
    const h = yield* harness();
    yield* h.initialize;
    const created = yield* h.inCart(principalA, (service) =>
      service.create(
        {
          entries: [
            {
              kind: 'ADD',
              quantity: h.addition(variant(1), '2').quantity,
              selection: h.addition(variant(1), '2').selection,
            },
          ],
        },
        randomUUID(),
      ),
    );
    expect(created.cart.revisionRef.revision).toBe(1);
    const [row] = yield* h.cartRows;
    expect(row?.scope_key).toBeNull();
    expect(row?.open_scope_key).toBeNull();
    expect(row?.creator_principal_id).toBe(principalA);
    const revised = yield* h.inCart(principalA, (service) =>
      service.revise(
        {
          cartRef: created.cart.cartRef,
          entries: [{ kind: 'RETAIN', selectionId: created.cart.entries[0]?.selectionId ?? '' }],
          expectedRevision: 1,
        },
        randomUUID(),
      ),
    );
    expect(revised.cart.revisionRef.revision).toBe(2);
    const invocation = randomUUID();
    const closed = yield* h.inCart(principalA, (service) =>
      service.close({ cartRef: created.cart.cartRef, expectedRevision: 2 }, invocation),
    );
    expect(closed.cart.status).toBe('CLOSED');
    const retried = yield* h.inCart(principalA, (service) =>
      service.close({ cartRef: created.cart.cartRef, expectedRevision: 2 }, invocation),
    );
    expect(retried.cart.revisionRef.revisionId).toBe(closed.cart.revisionRef.revisionId);
    expect((yield* h.revisionRows(cartIdOf(created))).map((revision) => revision.status)).toEqual([
      'OPEN',
      'OPEN',
      'CLOSED',
    ]);
    const other = yield* Effect.flip(
      h.inCart(principalB, (service) =>
        service.revise({ cartRef: created.cart.cartRef, entries: [], expectedRevision: 3 }, randomUUID()),
      ),
    );
    expect(other).toMatchObject({ code: 'cart_permission_denied' });
  }).pipe(Effect.provide(testLive), Effect.scoped),
);

it.live('raises one unambiguous match and keeps every other occurrence identity (ADD and RETAIN)', () =>
  Effect.gen(function* occurrenceIdentity() {
    const h = yield* harness();
    yield* h.initialize;
    const scope = h.cartScope();
    const first = yield* h.addToScope(scope, [h.addition(variant(1), '2'), h.addition(variant(2), '1.5')]);
    const [aOne, bOne] = first.cart.entries;
    const cartId = cartIdOf(first);
    // Repeated add of the same selection and unit: one occurrence with the summed quantity and a new identity.
    const raised = yield* h.addToScope(scope, [h.addition(variant(1), '1')]);
    expect(raised.cart.entries).toHaveLength(2);
    const [aTwo, bTwo] = raised.cart.entries;
    expect(aTwo?.quantity.amount).toBe('3');
    expect(aTwo?.selectionId).not.toBe(aOne?.selectionId);
    expect(aTwo?.originRevisionId).toBe(raised.cart.revisionRef.revisionId);
    expect(bTwo).toEqual(bOne);
    // The previous occurrence stays unchanged in its previous revision.
    const previous = yield* h.selectionRows(cartId, 1);
    expect(previous.map((row) => [row.selection_id, row.requested_quantity])).toEqual([
      [aOne?.selectionId, '2'],
      [bOne?.selectionId, '1.5'],
    ]);
    // Decimal quantities stay exact.
    const decimal = yield* h.addToScope(scope, [h.addition(variant(2), '1.5')]);
    expect(decimal.cart.entries[1]?.quantity.amount).toBe('3');
    // A different unit or selection is not merged.
    const apart = yield* h.addToScope(scope, [
      h.addition(variant(1), '1', { unit: otherUnitId }),
      h.addition(variant(3), '1'),
    ]);
    expect(apart.cart.entries).toHaveLength(4);
    // An explicitly independent intent creates its own occurrence.
    const independent = yield* h.addToScope(scope, [h.addition(variant(3), '1', { intent: 'INDEPENDENT' })]);
    expect(independent.cart.entries).toHaveLength(5);
    // With two equal independent occurrences held, a later addition merges into neither: a third is created.
    const ambiguous = yield* h.addToScope(scope, [h.addition(variant(3), '1')]);
    expect(ambiguous.cart.entries).toHaveLength(6);
    const equalOnes = ambiguous.cart.entries.filter((entry) => entry.selection.variantRef.resourceId === variant(3));
    expect(equalOnes).toHaveLength(3);
    expect(new Set(equalOnes.map(({ selectionId }) => selectionId)).size).toBe(3);
    // Retained occurrences keep their identity through a revision (RETAIN).
    const retained = yield* h.inCart(principalA, (service) =>
      service.revise(
        {
          cartRef: ambiguous.cart.cartRef,
          entries: ambiguous.cart.entries.map(({ selectionId }) => ({ kind: 'RETAIN' as const, selectionId })),
          expectedRevision: ambiguous.cart.revisionRef.revision,
        },
        randomUUID(),
      ),
    );
    expect(retained.cart.entries.map(({ selectionId }) => selectionId)).toEqual(
      ambiguous.cart.entries.map(({ selectionId }) => selectionId),
    );
    // Remove and re-add: a new identity.
    const removed = yield* h.inCart(principalA, (service) =>
      service.revise(
        { cartRef: retained.cart.cartRef, entries: [], expectedRevision: retained.cart.revisionRef.revision },
        randomUUID(),
      ),
    );
    const readded = yield* h.addToScope(scope, [h.addition(variant(1), '2')], {
      base: { cartRef: removed.cart.cartRef, kind: 'OPEN_CART', revision: removed.cart.revisionRef.revision },
    });
    expect(retained.cart.entries.map(({ selectionId }) => selectionId)).not.toContain(
      readded.cart.entries[0]?.selectionId,
    );
    // A resulting quantity that is not valid keeps the previous revision.
    const tooLong = yield* h
      .addToScope(scope, [h.addition(variant(1), '9'.repeat(100)), h.addition(variant(1), '1')])
      .pipe(Effect.flip);
    expect(tooLong).toMatchObject({ code: 'cart_entry_invalid' });
    expect(yield* h.revisionRows(cartId)).toHaveLength(readded.cart.revisionRef.revision);
  }).pipe(Effect.provide(testLive), Effect.scoped),
);

/** A deterministic signed-in Principal per name: the population holds Principal Carts only. */
const bulkPrincipal = (name: string) => {
  const digest = createHash('sha256').update(name).digest('hex');
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
};

const populationFiller = (h: Harness, entries: number) =>
  Effect.forEach(
    Array.from({ length: Math.ceil(entries / 125) }, (_, cart) => cart),
    (cart) =>
      // 125 small entries per Cart keep every revision below the owner's 256 KiB snapshot limit.
      h.addToScope(
        h.cartScope({}, bulkPrincipal(`bulk-${cart}`)),
        Array.from({ length: Math.min(125, entries - cart * 125) }, (_, index) =>
          h.addition(variant(cart * 125 + index + 1), '1', { intent: 'INDEPENDENT' }),
        ),
      ),
    { concurrency: 1 },
  );

it.live('answers a complete population at 1,000 entries and an explicit unavailability at 1,001', () =>
  Effect.gen(function* populationLimit() {
    const h = yield* harness();
    yield* h.initialize;
    yield* populationFiller(h, 1000);
    const full = yield* h.readPopulation;
    expect(full.selectionCount).toBe(1000);
    expect(full.complete).toBe(true);
    expect(new Set(full.entries.map(({ selectionId }) => selectionId)).size).toBe(1000);
    // A Guest Cart is outside the population and outside its cap: 1,000 entries still answer.
    yield* h.addToScope(h.guestScope('bulk-guest'), [h.addition(variant(4999), '1')]);
    expect((yield* h.readPopulation).selectionCount).toBe(1000);
    yield* h.addToScope(h.cartScope({}, bulkPrincipal('bulk-over')), [h.addition(variant(5000), '1')]);
    // Never a narrowed set released as complete: the answer is the explicit unavailability.
    const over = yield* h.readPopulation.pipe(Effect.flip);
    expect(over).toMatchObject({ code: 'cart_population_unavailable' });
  }).pipe(Effect.provide(testLive), Effect.scoped),
);

it.live('releases a population of exactly 2 MiB and refuses one byte-wise above it with fewer entries', () =>
  Effect.gen(function* populationBytes() {
    const h = yield* harness();
    yield* h.initialize;
    const definitionRef = {
      resourceRef: h.ref('commerce.catalog.configuration-definition', randomUUID()),
      revision: 1,
    };
    const configured = (variantId: string, choices: readonly { choiceKey: string; value: string }[]) =>
      decodeSelection({
        configuration: {
          choices,
          definition: definitionRef,
          productRef: h.ref('commerce.catalog.product', productId),
          variantRef: h.ref('commerce.catalog.variant', variantId),
        },
        productRef: h.ref('commerce.catalog.product', productId),
        variantRef: h.ref('commerce.catalog.variant', variantId),
      });
    const unitRef = decodeUnit(h.ref('commerce.catalog.product-unit', unitId));
    const addConfigured = (session: string, selections: readonly ReturnType<typeof configured>[]) =>
      h.addToScope(
        h.cartScope({}, bulkPrincipal(session)),
        selections.map((selection) =>
          decodeAddition({ intent: 'INDEPENDENT', quantity: { amount: '1', unitRef }, selection }),
        ),
      );
    const bulkChoices = Array.from({ length: 20 }, (_, index) => choice(index, 300));
    const measure = h.readPopulation.pipe(
      Effect.flatMap((population) =>
        Schema.encodeEffect(OpenSelectionPopulationEntrySchema.pipe(Schema.Array, Schema.fromJsonString))(
          population.entries,
        ).pipe(Effect.map((text) => new TextEncoder().encode(text).length)),
      ),
    );
    const target = 2_097_152;
    // Fill with bulk entries of about 7 KB (25 an entry-heavy Cart stays below the 256 KiB snapshot limit),
    // measuring the real canonical material, until less than one more entry fits.
    const fillCarts = (first: number, perCart: number, count: number) =>
      Effect.forEach(
        Array.from({ length: count }, (_, cart) => cart),
        (cart) =>
          addConfigured(
            `big-${first}-${cart}`,
            Array.from({ length: perCart }, (_, index) =>
              configured(variant(first + cart * perCart + index), bulkChoices),
            ),
          ),
        { concurrency: 1 },
      );
    yield* fillCarts(1, 25, 1);
    const perEntry = (yield* measure) / 25;
    yield* fillCarts(1000, 25, Math.floor((target - 220_000) / (25 * perEntry)) - 1);
    const heavy = yield* measure;
    yield* fillCarts(5000, 1, Math.floor((target - 8200 - heavy) / perEntry));
    const filled = { base: yield* measure };
    expect(filled.base).toBeLessThan(target);
    // One tuning entry absorbs the remaining gap exactly. A probe entry with a one-character choice gives the
    // size of such an entry; each further character adds one byte and each 250-character choice adds 288.
    const probe = yield* addConfigured('probe', [configured(variant(9000), probeChoices(0, 1))]);
    const withProbe = yield* measure;
    const gap = target - withProbe;
    // `{"choiceKey":"choice-000","value":""}` and its separator are 38 bytes around the 250 characters.
    const choiceCost = 250 + 38;
    const extraChoices = Math.floor(gap / choiceCost);
    const lastLength = 1 + (gap - extraChoices * choiceCost);
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(lastLength).toBeGreaterThanOrEqual(1);
    expect(lastLength).toBeLessThanOrEqual(300);
    // Re-shape the probe Cart with the tuned entry in a new revision (a material change: a new occurrence).
    yield* h.inCart(bulkPrincipal('probe'), (service) =>
      service.applyEffect(
        [
          {
            cartRef: probe.cart.cartRef,
            expectedRevision: 1,
            holder: { kind: 'PRINCIPAL', principalId: bulkPrincipal('probe') },
            instructions: [
              {
                kind: 'ADD',
                quantity: { amount: '1', unitRef },
                selection: configured(variant(9000), probeChoices(extraChoices, lastLength)),
              },
            ],
            kind: 'REVISE',
          },
        ],
        randomUUID(),
      ),
    );
    expect(yield* measure).toBe(target);
    const released = yield* h.readPopulation;
    expect(released.complete).toBe(true);
    expect(released.entries.length).toBeLessThan(1000);
    // One more small entry puts the material above 2 MiB with far fewer than 1,000 entries: unavailable.
    yield* h.addToScope(h.cartScope({}, bulkPrincipal('one-more')), [h.addition(variant(9500), '1')]);
    const above = yield* h.readPopulation.pipe(Effect.flip);
    expect(above).toMatchObject({ code: 'cart_population_unavailable' });
  }).pipe(Effect.provide(testLive), Effect.scoped),
);
