import { randomUUID } from 'node:crypto';

import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Layer } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import type { AccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import {
  addBodyOf,
  cartCounts,
  decodeAcknowledgement,
  decodeHeldCart,
  makeSections,
  problemCodeOf,
  seedPurchasableVariant,
} from '../support/cart-visibility-world.ts';
import type { Observed, Purchasable } from '../support/cart-visibility-world.ts';
import { cartWorldOptions, revokeRetailCartPermission } from '../support/commerce-storefront-cart-fixtures.ts';
import { makeWorld, signIn } from '../support/commerce-storefront-world.ts';
import type { World } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

/*
 * E29 lost-reply proofs, Retail Customer part (#1973, #1906): a signed-in Retail Customer repeats a change and a removal
 * whose reply was lost, after the Cart moved on, and is answered the stored reply with no further revision; once Customer
 * Context revokes the right the repeat is refused (403) and shows no content, however current the stored reply is. Real: the
 * production Shell, the real D24 edge, Customer Context (its own revocation routine), the owners, the Cart, PostgreSQL and
 * SpiceDB. Substituted: the owner seeds (SQL), the customer's portal sign-in (the realm's own route).
 */

const composed = {
  makeAuthDatabase,
  makeAuthenticationServiceDouble,
  makeCompositionSnapshot,
  makeExternalIdentityProviderDeployment,
  makeGatewayIssuerLayer,
  makeInstalledModuleCatalogLoader,
  makeShellAuthenticationApiRuntime,
};

const appRoot = new URL('../../../../', import.meta.url).pathname;
const platform = Layer.mergeAll(NodeCrypto.layer, NodeServices.layer);

interface Customer {
  readonly bearer: string;
  readonly cookie: string;
  readonly current: string;
  readonly lines: string;
  readonly market: string;
  readonly observed: Observed;
  readonly purchase: Purchasable;
  readonly world: World;
}

const heldOf = (customer: Customer) =>
  Effect.gen(function* held() {
    const read = yield* customer.world.storefrontCall({
      bearer: customer.bearer,
      cookie: customer.cookie,
      path: customer.current,
    });
    const cart = decodeHeldCart(read.text);
    return {
      amount: cart.lines?.[0]?.quantity.amount,
      etag: read.headers.get('etag') ?? '',
      lineId: cart.lines?.[0]?.lineId ?? '',
      revision: cart.revision,
    };
  });

const changeOf = (
  customer: Customer,
  input: { readonly amount: string; readonly etag: string; readonly key: string; readonly lineId: string },
) =>
  customer.world.storefrontCall({
    bearer: customer.bearer,
    body: { quantity: { amount: input.amount, unitId: customer.purchase.unitId } },
    cookie: customer.cookie,
    idempotencyKey: input.key,
    ifMatch: input.etag,
    method: 'PATCH',
    path: `carts/current/lines/${input.lineId}?${customer.market}`,
  });

const removeOf = (
  customer: Customer,
  input: { readonly etag: string; readonly key: string; readonly lineId: string },
) =>
  customer.world.storefrontCall({
    bearer: customer.bearer,
    cookie: customer.cookie,
    idempotencyKey: input.key,
    ifMatch: input.etag,
    method: 'DELETE',
    path: `carts/current/lines/${input.lineId}?${customer.market}`,
  });

const revoke = (world: World, code: 'retail.cart.prepare' | 'retail.cart.read') =>
  revokeRetailCartPermission(world.accessCase, {
    actorPrincipalId: world.customer.principalId,
    bindingId: world.customer.bindingId,
    code,
    legalEntityId: world.companyA,
    tenantId: world.tenantA,
  });

/** The customer's lost replies: a change and a removal, repeated after the Cart moved on, answered from the stored replies. */
const withTheRights = (customer: Customer) =>
  Effect.gen(function* granted() {
    const { bearer, cookie, lines, observed, purchase, world } = customer;
    const add = yield* world.storefrontCall({
      bearer,
      body: addBodyOf(purchase, '2'),
      cookie,
      idempotencyKey: randomUUID(),
      path: lines,
    });
    expect(add.status, add.text).toBe(200);
    const { cartId } = decodeAcknowledgement(add.text);
    const first = yield* heldOf(customer);
    const key = randomUUID();
    const changed = yield* changeOf(customer, { amount: '3', etag: first.etag, key, lineId: first.lineId });
    expect(changed.status, changed.text).toBe(200);
    const moved = yield* heldOf(customer);
    const further = yield* changeOf(customer, {
      amount: '4',
      etag: moved.etag,
      key: randomUUID(),
      lineId: moved.lineId,
    });
    expect(further.status, further.text).toBe(200);
    const before = yield* cartCounts(world);
    const retry = yield* changeOf(customer, { amount: '3', etag: first.etag, key, lineId: first.lineId });
    observed['changeRetry'] = {
      code: problemCodeOf(retry.text),
      replayed: retry.headers.get('idempotent-replayed'),
      status: retry.status,
    };
    expect(retry.status, retry.text).toBe(200);
    expect(retry.headers.get('idempotent-replayed')).toBe('true');
    expect(decodeAcknowledgement(retry.text)).toMatchObject({ cartId, revision: 2 });
    expect(yield* cartCounts(world), 'the repeat wrote no further revision').toEqual(before);
    const now = yield* heldOf(customer);
    expect({ amount: now.amount, revision: now.revision }).toEqual({ amount: '4', revision: 3 });
    const removeKey = randomUUID();
    const removed = yield* removeOf(customer, { etag: now.etag, key: removeKey, lineId: now.lineId });
    expect(removed.status, removed.text).toBe(204);
    const afterRemoval = yield* cartCounts(world);
    const late = yield* removeOf(customer, { etag: now.etag, key: removeKey, lineId: now.lineId });
    observed['removeRetry'] = {
      code: problemCodeOf(late.text),
      replayed: late.headers.get('idempotent-replayed'),
      status: late.status,
    };
    expect(late.status, late.text).toBe(204);
    expect(late.headers.get('idempotent-replayed')).toBe('true');
    expect(yield* cartCounts(world)).toEqual(afterRemoval);
    return { cartId, first, key, lineId: first.lineId, removal: { ...now, key: removeKey } };
  });

/** The right is gone: the repeat of the stored reply is refused, whatever the Cart's record says, and shows no content. */
const withoutTheRights = (customer: Customer, kept: Effect.Success<ReturnType<typeof withTheRights>>) =>
  Effect.gen(function* revoked() {
    const { observed, world } = customer;
    observed['revokePrepare'] = (yield* revoke(world, 'retail.cart.prepare')) ?? null;
    const before = yield* cartCounts(world);
    const refusedChange = yield* changeOf(customer, {
      amount: '3',
      etag: kept.first.etag,
      key: kept.key,
      lineId: kept.lineId,
    });
    const refusedRemoval = yield* removeOf(customer, kept.removal);
    observed['retriesWithoutPrepareRight'] = {
      change: { code: problemCodeOf(refusedChange.text), status: refusedChange.status },
      removal: { code: problemCodeOf(refusedRemoval.text), status: refusedRemoval.status },
    };
    for (const answer of [refusedChange, refusedRemoval]) {
      expect(answer.status, answer.text).toBe(403);
      expect(answer.text).not.toContain('"lines"');
      expect(answer.text).not.toContain(kept.cartId);
      expect(answer.headers.get('idempotent-replayed')).toBeNull();
      expect(answer.headers.get('cache-control')).toBe('no-store');
      expect(answer.headers.get('etag')).toBeNull();
    }
    observed['revokeRead'] = (yield* revoke(world, 'retail.cart.read')) ?? null;
    const withoutRead = yield* changeOf(customer, {
      amount: '3',
      etag: kept.first.etag,
      key: kept.key,
      lineId: kept.lineId,
    });
    observed['retryWithoutReadRight'] = { code: problemCodeOf(withoutRead.text), status: withoutRead.status };
    expect(withoutRead.status, withoutRead.text).toBe(403);
    expect(withoutRead.text).not.toContain('"lines"');
    expect(withoutRead.text).not.toContain(kept.cartId);
    expect(yield* cartCounts(world), 'the refused repeats wrote nothing').toEqual(before);
  });

const lostReplyRetail = withAccessAdminCase((accessCase: AccessAdminCase) =>
  Effect.scoped(
    Effect.gen(function* retail() {
      const world = yield* makeWorld(accessCase, composed, cartWorldOptions(true, true));
      const purchase = yield* seedPurchasableVariant(accessCase, world);
      const market = `marketId=${world.marketId}`;
      const customer: Customer = {
        bearer: yield* world.accessToken(world.storefront),
        cookie: yield* signIn(world),
        current: `carts/current?${market}`,
        lines: `carts/current/lines?${market}`,
        market,
        observed: {},
        purchase,
        world,
      };
      const { problems, section } = makeSections();
      const kept = yield* withTheRights(customer);
      yield* section('without the rights', withoutTheRights(customer, kept));

      const fileSystem = yield* FileSystem.FileSystem;
      yield* fileSystem.makeDirectory(`${appRoot}.cache/cart-lost-reply`, { recursive: true });
      yield* fileSystem.writeFileString(
        `${appRoot}.cache/cart-lost-reply/retail.json`,
        JSON.stringify({ observed: customer.observed, problems }, undefined, 2),
      );
      expect(problems, 'every section of the proof held').toEqual([]);
    }).pipe(Effect.provide(platform), Effect.orDie),
  ),
);

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '600 seconds' })(
  'the composed lost-reply proofs, Retail Customer',
  (suite) => {
    describe('Retail', () => {
      suite.effect(
        'answers the repeat of a change and of a removal from the stored reply, and refuses it once the right is revoked',
        () => lostReplyRetail,
        1_800_000,
      );
    });
  },
);
