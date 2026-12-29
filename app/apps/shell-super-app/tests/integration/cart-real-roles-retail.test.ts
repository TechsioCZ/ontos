import { randomUUID } from 'node:crypto';

import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import type { AccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import { addBodyOf, cartCounts, problemCodeOf, seedPurchasableVariant } from '../support/cart-visibility-world.ts';
import { cartWorldOptions, revokeRetailCartPermission } from '../support/commerce-storefront-cart-fixtures.ts';
import { assignedPortalRoles, revokeRetailActivation } from '../support/commerce-storefront-real-roles.ts';
import { expectRetailRoles } from '../support/commerce-storefront-real-roles-expect.ts';
import { makeWorld, signIn } from '../support/commerce-storefront-world.ts';
import type { World } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

/*
 * What a revoked Retail right refuses when the customer's portal roles are the ones Core assigned at the owner's binding
 * (E29, #1906, #2113): revoking `retail.cart.prepare` through Customer Context's own routine refuses add, change, removal
 * and the price confirmation (403 ACTION_PERMISSION_DENIED, nothing written) and not the read; revoking `retail.cart.read`
 * then refuses the read; neither takes a role away (the binding still stands for them), and the person's own revocation
 * of the binding ends every role Core held for it. Real: Shell, D24, Customer Context, the owners, the Cart, Core's access
 * tables, PostgreSQL, SpiceDB. Substituted: the owner seeds (SQL), the transport of the owner's binding service, the
 * customer's sign-in (the realm's own route, an e-mail and a password the world seeds).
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

const platform = Layer.mergeAll(NodeCrypto.layer, NodeServices.layer);

const revoke = (world: World, code: 'retail.cart.prepare' | 'retail.cart.read') =>
  revokeRetailCartPermission(world.accessCase, {
    actorPrincipalId: world.customer.principalId,
    bindingId: world.customer.bindingId,
    code,
    legalEntityId: world.companyA,
    tenantId: world.tenantA,
  });

const retailRevocations = withAccessAdminCase((accessCase: AccessAdminCase) =>
  Effect.scoped(
    Effect.gen(function* revocations() {
      const world = yield* makeWorld(accessCase, composed, cartWorldOptions(true, true));
      const purchase = yield* seedPurchasableVariant(accessCase, world);
      yield* expectRetailRoles(accessCase, world);
      const market = `marketId=${world.marketId}`;
      const bearer = yield* world.accessToken(world.storefront);
      const cookie = yield* signIn(world);
      const call = (request: Omit<Parameters<World['storefrontCall']>[0], 'bearer' | 'cookie'>) =>
        world.storefrontCall({ ...request, bearer, cookie });
      const read = () => call({ path: `carts/current?${market}` });

      const add = yield* call({
        body: addBodyOf(purchase, '2'),
        idempotencyKey: randomUUID(),
        path: `carts/current/lines?${market}`,
      });
      expect(add.status, add.text).toBe(200);
      const held = yield* read();
      const etag = held.headers.get('etag') ?? '';
      const lineId = /"lineId":"(?<id>[^"]+)"/u.exec(held.text)?.groups?.['id'] ?? '';
      expect({ etag: etag === '', line: lineId === '' }, held.text).toEqual({ etag: false, line: false });

      // 1. The prepare right revoked: every change is refused and nothing is written, the read still answers the Cart.
      yield* revoke(world, 'retail.cart.prepare');
      const before = yield* cartCounts(world);
      const refusals = yield* Effect.all({
        add: call({
          body: addBodyOf(purchase, '1'),
          idempotencyKey: randomUUID(),
          path: `carts/current/lines?${market}`,
        }),
        change: call({
          body: { quantity: { amount: '5', unitId: purchase.unitId } },
          idempotencyKey: randomUUID(),
          ifMatch: etag,
          method: 'PATCH',
          path: `carts/current/lines/${lineId}?${market}`,
        }),
        confirm: call({
          body: { termsRef: 'terms-that-were-never-proposed' },
          idempotencyKey: randomUUID(),
          ifMatch: etag,
          method: 'POST',
          path: `carts/current/price-confirmation?${market}`,
        }),
        remove: call({
          idempotencyKey: randomUUID(),
          ifMatch: etag,
          method: 'DELETE',
          path: `carts/current/lines/${lineId}?${market}`,
        }),
      });
      for (const [name, answer] of Object.entries(refusals)) {
        expect({ code: problemCodeOf(answer.text), name, status: answer.status }, answer.text).toEqual({
          code: 'ACTION_PERMISSION_DENIED',
          name,
          status: 403,
        });
      }
      expect(yield* cartCounts(world), 'the refused changes wrote nothing').toEqual(before);
      const stillRead = yield* read();
      expect({ held: stillRead.text.includes(lineId), status: stillRead.status }, stillRead.text).toEqual({
        held: true,
        status: 200,
      });
      yield* expectRetailRoles(accessCase, world);

      // 2. The read right revoked as well: the read is refused. The roles stay: the binding still stands for them.
      yield* revoke(world, 'retail.cart.read');
      expect((yield* read()).status).toBe(403);
      yield* expectRetailRoles(accessCase, world);

      // 3. The person's own revocation of the binding ends every role Core held for its activation.
      yield* revokeRetailActivation(
        accessCase,
        { legalEntityId: world.companyA, tenantId: world.tenantA },
        world.customer.profileId,
        world.customer,
      );
      expect(
        yield* assignedPortalRoles(accessCase, world.customer.principalId),
        'the revoked binding holds no role',
      ).toEqual([]);
      expect((yield* read()).status).not.toBe(200);
    }).pipe(Effect.provide(platform), Effect.orDie),
  ),
);

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '600 seconds' })(
  'the composed Retail revocations on the roles Core assigned',
  (suite) => {
    describe('Retail', () => {
      suite.effect(
        'refuses add, change, removal and price confirmation without the prepare right and not the read, refuses the read without the read right, and holds no role after the binding is revoked',
        () => retailRevocations,
        1_800_000,
      );
    });
  },
);
