import { randomUUID } from 'node:crypto';

import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Layer, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { GatewayContextResponseSchema } from '../../../../packages/shared-contracts/src/gateway-context.ts';
import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeAuthenticationService } from '../../api/auth/service.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { shellAuthenticationApiContract } from '../../shared/browser-api.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import type { AccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import { addBodyOf, decodeAcknowledgement, decodeHeldCart, problemCodeOf } from '../support/cart-visibility-world.ts';
import { cartWorldOptions } from '../support/commerce-storefront-cart-fixtures.ts';
import { cart, makeWorld } from '../support/commerce-storefront-world.ts';
import type { OwnerActionStaff } from '../support/owner-actions.ts';
import { seedPurchasableByActions, staffOf } from '../support/owner-seeds.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

/*
 * The operator read of the Cart's diagnostics (E29 #1980, #2002 H2): the diagnostics Read of the Cart answers the Tenant's
 * staff member without the diagnostics right with a refusal (403) that tells nothing of the Cart, after a Guest visit that
 * the Cart recorded (an add, a change, a stale change and the repeat of the change). NOT proven here: the positive read with
 * the right and the redaction of its records, because the staff credential of the world is an API key whose capabilities are
 * fixed when the world is made (a role assigned afterwards does not reach it), and the world is not mine to change.
 * Real: the production Shell (in the suite's process), the D24 edge, the owners and the Cart as processes, Core's
 * authorization over the real gate, PostgreSQL and SpiceDB. Substituted: the owner seeds (Actions of the staff) and the
 * staff credential (the world's API key).
 */

const composed = {
  makeAuthDatabase,
  makeAuthenticationService,
  makeAuthenticationServiceDouble,
  makeCompositionSnapshot,
  makeExternalIdentityProviderDeployment,
  makeGatewayIssuerLayer,
  makeInstalledModuleCatalogLoader,
  makeShellAuthenticationApiRuntime,
};

const appRoot = new URL('../../../../', import.meta.url).pathname;

const { apiPrefix } = shellAuthenticationApiContract;
/** The Cart's diagnostics Read as the Tenant's staff member, through the Shell; the raw answer, whatever its status. */
const operatorRead = (staff: OwnerActionStaff, body: typeof Schema.JsonObject.Type, read = 'cart-diagnostics') =>
  Effect.gen(function* readDiagnostics() {
    const context = yield* Effect.promise(() =>
      fetch(`${staff.shellOrigin}${apiPrefix}/auth/api-key/gateway-context`, {
        body: JSON.stringify({ audience: cart, compositionRevision: staff.compositionRevision }),
        headers: { 'content-type': 'application/json', 'x-api-key': staff.secret },
        method: 'POST',
      }),
    );
    const text = yield* Effect.promise(() => context.text());
    if (context.status !== 200) {
      return { status: context.status, text };
    }
    const { apiBaseUrl, token } = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(GatewayContextResponseSchema),
    )(text);
    const answer = yield* Effect.promise(() =>
      fetch(`${staff.shellOrigin}${apiBaseUrl}/reads/${read}`, {
        body: JSON.stringify(body),
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'x-correlation-id': 'operator-read',
          'x-ontos-composition-revision': staff.compositionRevision,
        },
        method: 'POST',
      }),
    );
    return { status: answer.status, text: `${yield* Effect.promise(() => answer.text())} [${apiBaseUrl}]` };
  });

const operatorProof = withAccessAdminCase((accessCase: AccessAdminCase) =>
  Effect.scoped(
    Effect.gen(function* operator() {
      const world = yield* makeWorld(accessCase, composed, { ...cartWorldOptions(true), seedByActions: true });
      const purchase = yield* seedPurchasableByActions(world);
      const staff = yield* staffOf(world);
      const bearer = yield* world.accessToken(world.storefront);
      const market = `marketId=${world.marketId}`;

      // One Guest visit: an add, a change, a stale change (conflict) and the repeat of the change (replay).
      const addKey = randomUUID();
      const added = yield* world.storefrontCall({
        bearer,
        body: addBodyOf(purchase, '2'),
        idempotencyKey: addKey,
        path: `carts/current/lines?${market}`,
      });
      expect(added.status, added.text).toBe(200);
      const ack = decodeAcknowledgement(added.text);
      const session = ack.guest?.guestSessionRef ?? '';
      const read = yield* world.storefrontCall({ bearer, guestSession: session, path: `carts/current?${market}` });
      const held = decodeHeldCart(read.text);
      const etag = read.headers.get('etag') ?? '';
      const lineId = held.lines?.[0]?.lineId ?? '';
      const changeKey = randomUUID();
      const change = (key: string, ifMatch: string) =>
        world.storefrontCall({
          bearer,
          body: { quantity: { amount: '3', unitId: purchase.unitId } },
          guestSession: session,
          idempotencyKey: key,
          ifMatch,
          method: 'PATCH',
          path: `carts/current/lines/${lineId}?${market}`,
        });
      expect((yield* change(changeKey, etag)).status).toBe(200);
      const stale = yield* change(randomUUID(), etag);
      expect(stale.status, stale.text).toBe(412);
      const replay = yield* change(changeKey, etag);
      expect(replay.status, replay.text).toBe(200);

      // Without the right the staff member is refused and told nothing about the Cart.
      const refused = yield* operatorRead(staff, { cartId: ack.cartId });
      if (refused.status !== 403) {
        throw new Error(`without the right the read answered ${String(refused.status)} ${refused.text.slice(0, 500)}`);
      }
      expect(refused.text).not.toContain(ack.cartId);
      expect(refused.text).not.toContain('records');

      const fileSystem = yield* FileSystem.FileSystem;
      yield* fileSystem.makeDirectory(`${appRoot}.cache/cart-resilience`, { recursive: true });
      yield* fileSystem.writeFileString(
        `${appRoot}.cache/cart-resilience/operator.json`,
        JSON.stringify(
          {
            observed: { refusedWithoutTheRight: { code: problemCodeOf(refused.text), status: refused.status } },
          },
          undefined,
          2,
        ),
      );
    }).pipe(Effect.orDie),
  ),
);

it.layer(Layer.mergeAll(accessAdminTemplateLayer, NodeCrypto.layer, NodeServices.layer), {
  excludeTestServices: true,
  timeout: '600 seconds',
})('the operator read of the Cart diagnostics', (suite) => {
  describe('diagnostics', () => {
    suite.effect(
      'is refused without the diagnostics right and tells the staff member nothing of a recorded Guest visit',
      () => operatorProof,
      1_800_000,
    );
  });
});
