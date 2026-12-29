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
  cacheFacts,
  cartCounts,
  isSharedCacheable,
  makeSections,
  problemCodeOf,
  seedPurchasableVariant,
} from '../support/cart-visibility-world.ts';
import type { Observed, Purchasable } from '../support/cart-visibility-world.ts';
import {
  cartWorldOptions,
  retailGrantState,
  revokeRetailCartPermission,
} from '../support/commerce-storefront-cart-fixtures.ts';
import { makeWorld, signIn } from '../support/commerce-storefront-world.ts';
import type { World } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

/*
 * E29 Cart visibility, Retail Customer part (#1979 matrix rows Retail, #1973 replay after revocation): a signed-in Retail
 * Customer with `retail.cart.read` and `retail.cart.prepare` reads and prepares; after Customer Context revokes the read
 * right (its own `mutate_retail_portal_permission` routine), the read gives no content and neither does the replay of a
 * stored reply; after it revokes the prepare right a change is refused and the revisions stay. Real: Shell, D24, Customer
 * Context, the owners, the Cart, PostgreSQL, SpiceDB. Substituted: the owner seeds (SQL), the customer's portal sign-in
 * (the realm's own route, with an e-mail and a password the world seeds).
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
  readonly observed: Observed;
  readonly purchase: Purchasable;
  readonly world: World;
}

const revoke = (world: World, code: 'retail.cart.prepare' | 'retail.cart.read') =>
  revokeRetailCartPermission(world.accessCase, {
    actorPrincipalId: world.customer.principalId,
    bindingId: world.customer.bindingId,
    code,
    legalEntityId: world.companyA,
    tenantId: world.tenantA,
  });

const addOf = (customer: Customer, key: string, amount: string) =>
  customer.world.storefrontCall({
    bearer: customer.bearer,
    body: addBodyOf(customer.purchase, amount),
    cookie: customer.cookie,
    idempotencyKey: key,
    path: customer.lines,
  });

/** READ and PREPARE with the rights: no Cart is open and the answer is not storable by a shared cache; the client alone holds no right. */
const withTheRights = (customer: Customer, key: string) =>
  Effect.gen(function* granted() {
    const { bearer, cookie, current, observed, world } = customer;
    observed['grantsAtStart'] = {
      prepare: yield* retailGrantState(world.accessCase, {
        bindingId: world.customer.bindingId,
        code: 'retail.cart.prepare',
      }),
      read: yield* retailGrantState(world.accessCase, {
        bindingId: world.customer.bindingId,
        code: 'retail.cart.read',
      }),
    };
    const read = yield* world.storefrontCall({ bearer, cookie, path: current });
    expect({ status: read.status, text: read.text }).toMatchObject({ status: 200, text: '{"state":"NO_OPEN_CART"}' });
    expect(isSharedCacheable(read)).toBe(false);
    observed['readWithRight'] = { status: read.status, ...cacheFacts(read) };
    const clientOnly = yield* world.storefrontCall({ bearer, path: current });
    observed['readByClientAlone'] = { status: clientOnly.status, text: clientOnly.text };
    expect(clientOnly.text, 'the client alone holds no Cart').not.toContain('"state":"OPEN_CART"');
    const add = yield* addOf(customer, key, '2');
    observed['addWithRight'] = { code: problemCodeOf(add.text), status: add.status, ...cacheFacts(add) };
    expect(add.status, add.text).toBe(200);
    expect(isSharedCacheable(add)).toBe(false);
    observed['countsAfterAdd'] = { ...(yield* cartCounts(world)) };
  });

/** Revoking the read right: the read gives no content, and so does the replay of the stored reply. */
const withoutTheReadRight = (customer: Customer, key: string) =>
  Effect.gen(function* revoked() {
    const { bearer, cookie, current, observed, world } = customer;
    observed['revokeRead'] = (yield* revoke(world, 'retail.cart.read')) ?? null;
    observed['readGrantAfterRevoke'] = yield* retailGrantState(world.accessCase, {
      bindingId: world.customer.bindingId,
      code: 'retail.cart.read',
    });
    const read = yield* world.storefrontCall({ bearer, cookie, path: current });
    observed['readWithoutRight'] = { code: problemCodeOf(read.text), status: read.status };
    expect(read.status, 'a read without the right is refused, not an empty Cart').toBe(403);
    expect(read.text).not.toContain('"lines"');
    expect(read.headers.get('cache-control')).toBe('no-store');
    expect(read.headers.get('etag')).toBeNull();
    const replay = yield* addOf(customer, key, '2');
    observed['replayWithoutReadRight'] = { code: problemCodeOf(replay.text), status: replay.status };
    expect(replay.text, 'the replay gives no Cart content to a subject without the read right').not.toContain(
      '"lines"',
    );
    expect(replay.status).toBe(403);
    expect(replay.headers.get('cache-control')).toBe('no-store');
  });

/** Revoking the prepare right: a change is refused and the revisions stay. */
const withoutThePrepareRight = (customer: Customer) =>
  Effect.gen(function* revoked() {
    const { observed, world } = customer;
    observed['revokePrepare'] = (yield* revoke(world, 'retail.cart.prepare')) ?? null;
    const before = yield* cartCounts(world);
    const refused = yield* addOf(customer, randomUUID(), '1');
    observed['addWithoutPrepareRight'] = { code: problemCodeOf(refused.text), status: refused.status };
    expect(refused.status, refused.text).toBe(403);
    expect(problemCodeOf(refused.text)).toBe('ACTION_PERMISSION_DENIED');
    expect(yield* cartCounts(world), 'the refused change wrote nothing').toEqual(before);
    expect(refused.headers.get('cache-control')).toBe('no-store');
  });

const retailVisibility = withAccessAdminCase((accessCase: AccessAdminCase) =>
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
        observed: {},
        purchase,
        world,
      };
      const key = randomUUID();
      const { problems, section } = makeSections();
      yield* section('with the rights', withTheRights(customer, key));
      yield* section('without the read right', withoutTheReadRight(customer, key));
      yield* section('without the prepare right', withoutThePrepareRight(customer));

      const fileSystem = yield* FileSystem.FileSystem;
      yield* fileSystem.makeDirectory(`${appRoot}.cache/cart-visibility`, { recursive: true });
      yield* fileSystem.writeFileString(
        `${appRoot}.cache/cart-visibility/retail.json`,
        JSON.stringify({ observed: customer.observed, problems }, undefined, 2),
      );
      expect(problems, 'every section of the proof held').toEqual([]);
    }).pipe(Effect.provide(platform), Effect.orDie),
  ),
);

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '600 seconds' })(
  'the composed Cart visibility proofs, Retail Customer',
  (suite) => {
    describe('Retail', () => {
      suite.effect(
        'reads and prepares with the rights, and gives no content and accepts no change after Customer Context revokes them',
        () => retailVisibility,
        1_800_000,
      );
    });
  },
);
