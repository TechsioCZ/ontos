import { randomUUID } from 'node:crypto';

import type { CartTransferPayload } from '@app/commerce-cart-contracts/domain/cart-transfer';
import { Effect } from 'effect';
import type { CartHandoffPortSet } from '../../src/services/cart-handoff-ports.ts';
import { unavailableHandoffPorts } from '../../src/services/cart-handoff-ports.ts';
import { contextRef, l1bHarness, noCart, principalA, variant } from './cart-l1b-harness.ts';
import type { L1bServices } from './cart-l1b-harness.ts';

/*
 * E29 #1925, #1934, #1972: a Cart Scope a caller states is used only after every element of it is checked against what the
 * operation was proven for. The Storefront is the one Shell proved for the acting application (the trusted Storefront);
 * Market and Channel are not part of that proof, so the Cart hands the whole stated scope to the Customer Context owner
 * and writes nothing on its refusal. The foreign Storefront here is a real one: another harness of the same Tenant and
 * selling Legal Entity holds a real Cart of the same Principal in it, so a missing check would find and use that Cart.
 */

export const foreignStorefrontId = '70000000-0000-4000-8000-0000000000f2';
export const foreignMarketId = '60000000-0000-4000-8000-0000000000f2';

/** The operation is proven for the default Storefront; the second world is the same Tenant and company in another one. */
export const worldsOf = (services: L1bServices) =>
  Effect.gen(function* makeWorlds() {
    const trusted = yield* l1bHarness(services);
    yield* trusted.initialize;
    const foreign = yield* l1bHarness(services, { storefrontId: foreignStorefrontId, tenantId: trusted.tenantId });
    return { foreign, trusted };
  });
export type Worlds = Effect.Success<ReturnType<typeof worldsOf>>;

export type CartRefOf = Extract<CartTransferPayload['source']['base'], { kind: 'OPEN_CART' }>['cartRef'];
export const baseOf = (ack: { readonly cartRef: CartRefOf; readonly revision: number }) =>
  ({ cartRef: ack.cartRef, kind: 'OPEN_CART', revision: ack.revision }) as const;
export const session = () => `ccc:guest-session:${randomUUID()}`;

export const portsWith = (overrides: Partial<CartHandoffPortSet>): CartHandoffPortSet => ({
  ...unavailableHandoffPorts,
  ...overrides,
});
export const authorized: Partial<CartHandoffPortSet> = {
  recipient: { verify: () => Effect.succeed({ status: 'AUTHORIZED' }) },
};
export const request = (scope: ReturnType<Worlds['foreign']['principalScope']>) => ({
  compositionRevision: 'rev-1',
  contextRef,
  scope,
});

/** What a Cart holds in the database: every revision of every Cart of the Tenant, so a write anywhere shows. */
export const snapshot = (world: Worlds['trusted']) =>
  world.admin<{
    readonly cart_id: string;
    readonly revision_number: number;
    readonly status: string;
  }>`select cart_id, revision_number::int as revision_number, status from commerce_cart.cart_revisions where tenant_id = ${world.tenantId} order by cart_id, revision_number`;

/** A Cart of the Principal in the foreign Storefront with two revisions, for the operations that act on a held Cart. */
export const foreignCart = (w: Worlds) =>
  Effect.gen(function* holdForeignCart() {
    const scope = w.foreign.principalScope(principalA);
    const first = yield* w.foreign.submit(principalA, scope, noCart, w.foreign.addIndependent(variant(1), '1.5'));
    const ack = yield* w.foreign.submit(principalA, scope, baseOf(first), w.foreign.addIndependent(variant(2), '2'));
    return { ack, scope };
  });
