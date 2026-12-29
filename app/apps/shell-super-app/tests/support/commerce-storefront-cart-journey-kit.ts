import { randomUUID } from 'node:crypto';

import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer, Schema } from 'effect';
import { expect } from 'effect-rstest';

import type { AccessAdminCase } from './access-admin-real-gate-fixture.ts';
import {
  seedCartPopulationAuthority,
  seedCommerceQuantityRule,
  seedPurchasable,
  seedTaxCategory,
  seedTaxState,
} from './commerce-storefront-cart-fixtures.ts';
import { unitOfVariant } from './commerce-storefront-price.ts';
import { assortmentPolicyOf, seedCatalogProducts } from './commerce-storefront-products.ts';
import type { ShellInterceptor, World } from './commerce-storefront-world.ts';

/*
 * What the composed Cart journeys share (E29, #1906): the composed world's wiring, the trail of Shell-relayed owner calls,
 * the owners' seeds of one purchasable Variant, and the lifecycle a holder of a Cart exercises (read back, same-key retry,
 * conflict, change, remove). Nothing here stubs an owner.
 */
/** Every Shell-relayed owner call of one step, with its answer: what a step really asked, in order. */
export interface OwnerCall {
  readonly body: string;
  readonly owner: string;
  readonly path: string;
  readonly status: number;
}

export const recordingInterceptor =
  (calls: OwnerCall[]): ShellInterceptor =>
  (call, forward) =>
    forward.pipe(
      Effect.flatMap((response) =>
        Effect.promise(async () => {
          if (call.pathname.includes('/module-api/')) {
            calls.push({
              body: await response.clone().text(),
              owner: /module-api\/(?<owner>[^/]+)\//u.exec(call.pathname)?.groups?.['owner'] ?? '',
              path: call.pathname.replace(/^.*module-api\/[^/]+\//u, '').replace(/^[^/]+-api\//u, ''),
              status: response.status,
            });
          }
          return response;
        }),
      ),
    );

export const trail = (world: World) =>
  Effect.gen(function* tracing() {
    const calls: OwnerCall[] = [];
    const tap = recordingInterceptor(calls);
    yield* world.intercept(tap);
    return {
      calls,
      reset: () => {
        calls.length = 0;
      },
    };
  });

export const seeded = (
  accessCase: AccessAdminCase,
  world: World,
  options: { readonly additionalMarketIds?: readonly string[] } = {},
) =>
  Effect.gen(function* seed() {
    const [product] = yield* seedCatalogProducts(accessCase, { count: 1, tenantId: world.tenantA });
    const productId = product?.productId ?? '';
    const [row] = yield* accessCase.admin
      .unsafe<{ readonly variant_id: string }>(
        `select variant_id from catalog.product_variants where product_id = '${productId}' and lifecycle_state = 'ACTIVE' and combination_key is not null order by variant_id`,
      )
      .pipe(Effect.orDie);
    const variantId = row?.variant_id ?? '';
    const unitId = yield* unitOfVariant(accessCase, variantId);
    yield* seedCartPopulationAuthority(accessCase, { tenantId: world.tenantA });
    yield* seedTaxCategory(accessCase, { productId, tenantId: world.tenantA, variantId });
    yield* seedTaxState(accessCase, {
      nonPayerCompanyId: world.siblingCompany,
      payerCompanyId: world.companyA,
      tenantId: world.tenantA,
    });
    const visibility = yield* assortmentPolicyOf(accessCase, {
      legalEntityId: world.companyA,
      marketId: world.marketId,
      storefrontApplicationId: world.applicationId,
      tenantId: world.tenantA,
    });
    yield* visibility({ effect: 'ALLOW' }).pipe(Effect.orDie);
    yield* seedPurchasable(accessCase, {
      amount: '100',
      applicationId: world.applicationId,
      legalEntityId: world.companyA,
      marketId: world.marketId,
      onHand: '25',
      productId,
      storefrontAppId: world.storefrontAppId,
      tenantId: world.tenantA,
      unitId,
      variantId,
    });
    yield* seedCommerceQuantityRule(accessCase, {
      actorPrincipalId: world.customer.principalId,
      additionalMarketIds: options.additionalMarketIds,
      legalEntityId: world.companyA,
      marketId: world.marketId,
      tenantId: world.tenantA,
      unitId,
    });
    return { productId, unitId, variantId };
  });

/** Every owner of the candidate answered for real: Pricing priced it, TAX verified its Tax, the Cart verified it. */
export const expectPricedAndVerified = (calls: readonly OwnerCall[]) =>
  Effect.sync(() => {
    const pricing = calls.find(({ path }) => path.endsWith('reads/purchase-purpose-pricing'));
    expect({ body: pricing?.body.includes('"status":"PRICED"'), status: pricing?.status }).toEqual({
      body: true,
      status: 200,
    });
    expect(calls.find(({ path }) => path.endsWith('purchase-purpose-tax-verification'))?.status).toBe(200);
    expect(calls.find(({ path }) => path.endsWith('reads/verify-purchase-candidate'))?.status).toBe(200);
    expect(calls.find(({ path }) => path.endsWith('actions/add-cart-item'))?.status).toBe(200);
  });

export interface CartCaller {
  readonly bearer: string;
  readonly cookie?: string;
  readonly guestSession?: string;
}

export const CartId = Schema.String.pipe(Schema.brand('CartId'));
export const LineId = Schema.String.pipe(Schema.brand('CartLineId'));
export const AddedSchema = Schema.Struct({
  cartId: CartId,
  guest: Schema.optionalKey(Schema.Struct({ guestSessionRef: Schema.String })),
  outcome: Schema.String,
  revision: Schema.Number,
});
export const HeldCartSchema = Schema.Struct({
  cartId: Schema.optionalKey(CartId),
  lines: Schema.optionalKey(
    Schema.Array(Schema.Struct({ lineId: LineId, quantity: Schema.Struct({ amount: Schema.String }) })),
  ),
  revision: Schema.optionalKey(Schema.Number),
  state: Schema.String,
});
export const decodeAdded = Schema.decodeUnknownEffect(Schema.fromJsonString(AddedSchema));
export const decodeHeld = Schema.decodeUnknownEffect(Schema.fromJsonString(HeldCartSchema));

/** What one add of one variant asks, and what it names. */
export interface AddedLine {
  readonly productId: string;
  readonly unitId: string;
  readonly variantId: string;
}

export const addBodyOf = (line: AddedLine, amount: string): Schema.JsonObject => ({
  additions: [{ productId: line.productId, quantity: { amount, unitId: line.unitId }, variantId: line.variantId }],
});

export interface PresentedHeaders {
  bearer: string;
  cookie?: string;
  guestSession?: string;
}

/** The headers a caller presents: only what it holds. */
export const presenting = (caller: CartCaller) => {
  const held: PresentedHeaders = { bearer: caller.bearer };
  if (caller.cookie !== undefined) {
    held.cookie = caller.cookie;
  }
  if (caller.guestSession !== undefined) {
    held.guestSession = caller.guestSession;
  }
  return held;
};

/**
 * What follows the first add, for a caller that holds a Cart: the stored line read back, a retry of the same add under its
 * Idempotency-Key (a lost reply: the retry presents what the first send presented, the edge asks every owner again and the
 * Cart receives a new candidate receipt and context) that answers the stored reply and writes no second revision, another
 * intent under that key refused, a change of the Quantity and the removal of the line. Each call is Core's Action HTTP seam
 * on the Cart and PostgreSQL.
 */
export const exerciseCart = (
  world: World,
  input: {
    readonly added: AddedLine;
    readonly firstSend: CartCaller;
    readonly idempotencyKey: string;
    readonly market: string;
    readonly reply: string;
  },
) =>
  Effect.gen(function* lifecycle() {
    const { market } = input;
    const first = yield* decodeAdded(input.reply);
    expect({ outcome: first.outcome, revision: first.revision }).toEqual({ outcome: 'CREATED', revision: 1 });
    const holding = presenting(input.firstSend);
    if (first.guest !== undefined) {
      holding.guestSession = first.guest.guestSessionRef;
    }
    const read = () => world.storefrontCall({ ...holding, path: `carts/current?${market}` });
    const held = yield* read();
    const cart = yield* decodeHeld(held.text);
    expect({ cartId: cart.cartId, lines: cart.lines?.length, revision: cart.revision, state: cart.state }).toEqual({
      cartId: first.cartId,
      lines: 1,
      revision: 1,
      state: 'OPEN_CART',
    });
    expect(cart.lines?.[0]?.quantity.amount).toBe('2');
    expect(held.headers.get('etag'), 'the read states the revision a change applies to').toBeTruthy();
    const lineId = cart.lines?.[0]?.lineId ?? '';

    // A retry under the same key: the stored reply, no second revision.
    const retry = yield* world.storefrontCall({
      ...presenting(input.firstSend),
      body: addBodyOf(input.added, '2'),
      idempotencyKey: input.idempotencyKey,
      path: `carts/current/lines?${market}`,
    });
    expect(retry.status, retry.text).toBe(200);
    expect(yield* decodeAdded(retry.text)).toMatchObject({ cartId: first.cartId, outcome: 'CREATED', revision: 1 });
    expect((yield* decodeHeld((yield* read()).text)).revision, 'the retry wrote no second revision').toBe(1);

    // Another intent under the same key is the idempotency conflict, not a second write.
    const conflict = yield* world.storefrontCall({
      ...presenting(input.firstSend),
      body: addBodyOf(input.added, '5'),
      idempotencyKey: input.idempotencyKey,
      path: `carts/current/lines?${market}`,
    });
    expect(conflict.status, conflict.text).toBe(422);
    expect(conflict.text).toContain('ACTION_IDEMPOTENCY_CONFLICT');
    expect((yield* decodeHeld((yield* read()).text)).revision, 'the conflict wrote nothing').toBe(1);

    // A change of the Quantity at the revision read, then the removal of the line.
    const changed = yield* world.storefrontCall({
      ...holding,
      body: { quantity: { amount: '3', unitId: input.added.unitId } },
      idempotencyKey: randomUUID(),
      ifMatch: held.headers.get('etag') ?? '',
      method: 'PATCH',
      path: `carts/current/lines/${lineId}?${market}`,
    });
    expect(changed.status, changed.text).toBe(200);
    const afterChangeRead = yield* read();
    const afterChange = yield* decodeHeld(afterChangeRead.text);
    expect({ amount: afterChange.lines?.[0]?.quantity.amount, revision: afterChange.revision }).toEqual({
      amount: '3',
      revision: 2,
    });
    const removed = yield* world.storefrontCall({
      ...holding,
      idempotencyKey: randomUUID(),
      ifMatch: afterChangeRead.headers.get('etag') ?? '',
      method: 'DELETE',
      path: `carts/current/lines/${afterChange.lines?.[0]?.lineId ?? ''}?${market}`,
    });
    expect(removed.status, removed.text).toBe(204);
    const emptied = yield* decodeHeld((yield* read()).text);
    expect({ lines: emptied.lines?.length, state: emptied.state }).toEqual({ lines: 0, state: 'OPEN_CART' });
  });

export const platform = Layer.mergeAll(NodeCrypto.layer, NodeServices.layer);
