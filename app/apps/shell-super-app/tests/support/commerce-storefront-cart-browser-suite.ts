import { fileURLToPath } from 'node:url';

import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Layer } from 'effect';
import { expect, it } from 'effect-rstest';

import { accessAdminTemplateLayer, withAccessAdminCase } from './access-admin-real-gate-fixture.ts';
import { cartWorldOptions } from './commerce-storefront-cart-fixtures.ts';
import type { makeWorld, WorldComposition } from './commerce-storefront-world.ts';
import { signIn } from './commerce-storefront-world.ts';
import { bootBrowserWorld } from './storefront-acceptance/cart/browser-world.ts';
import { runJourneys, selectedJourneyIds } from './storefront-acceptance/cart/browser-journeys.ts';
import { checkoutRevision } from './storefront-acceptance/repository.ts';

/*
 * The browser journeys of E29 Cart (#1906, #1915): the reference Storefront Application, served by its own `modern serve`
 * with its real BFF, reads and writes the Cart of the real D24 of the composed world, and Chromium drives it as a visitor:
 * a Guest or a signed-in Retail customer. What each journey saw is recorded in
 * a lane-specific journey file for the commit it ran on, which the acceptance harness of the Cart reads. A journey
 * fails this test only when the page or the owners do something no scenario expects; where the owner chain stops, the
 * journey asserts the exact words on the page and the typed refusal, and records who owes the missing piece.
 *
 * The application must be built (`pnpm build`, or `ONTOS_STOREFRONT_ACCEPTANCE_BUILD=build`); `reuse` serves the build
 * output of the checkout.
 */

const appRoot = fileURLToPath(new URL('../../../../', import.meta.url));

export const cartBrowserSuite = (
  lane: 'base' | 'recovery',
  expected: readonly string[],
  composed: WorldComposition & { readonly makeWorld: typeof makeWorld },
) => {
  const directory = lane === 'base' ? 'cart-browser' : 'cart-browser-recovery';
  const journeyRun = withAccessAdminCase((accessCase) =>
    Effect.scoped(
      Effect.gen(function* browserJourneys() {
        const world = yield* composed.makeWorld(accessCase, composed, cartWorldOptions(true));
        const browserWorld = yield* bootBrowserWorld(accessCase, world);
        const session = yield* signIn(world);
        const records = yield* runJourneys(browserWorld, session, lane);
        const fileSystem = yield* FileSystem.FileSystem;
        const sha = (yield* checkoutRevision).trim();
        yield* fileSystem.makeDirectory(`${appRoot}.cache/${directory}`, { recursive: true });
        yield* fileSystem.writeFileString(
          `${appRoot}.cache/${directory}/journeys.json`,
          JSON.stringify({ journeys: records, sha }, undefined, 2),
        );
        const failed = records.filter(({ outcome }) => outcome === 'FAILED');
        expect(
          failed.map(({ firstFailingStep, id }) => `${id}: ${firstFailingStep ?? ''}`),
          JSON.stringify(failed),
        ).toEqual([]);
        expect(records.length).toBeGreaterThan(0);
        expect(records.map(({ id }) => id)).toEqual(selectedJourneyIds(expected));
      }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
    ),
  );

  it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '1800 seconds' })(
    `the composed Cart browser journeys: ${directory}`,
    (suite) => {
      suite.effect(
        'drives the reference Storefront and its BFF over the real D24 and records what each journey saw',
        () => journeyRun,
        1_800_000,
      );
    },
  );
};
