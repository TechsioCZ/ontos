import {
  decodeOpenApiDocument,
  describeStorefrontContract,
  storefrontContractBreaks,
} from '@app/commerce-storefront-api-contracts/contract-baseline';
import type { StorefrontContractBaseline } from '@app/commerce-storefront-api-contracts/contract-baseline';
import { storefrontRouteInventory } from '@app/commerce-storefront-api-contracts/route-inventory';
import { Config, Effect } from 'effect';
import { OpenApi } from 'effect/http-api';
import { describe, expect, it } from 'effect-rstest';
import { readFileSync, writeFileSync } from 'node:fs';

import { commerceStorefrontApiApi } from '../../shared/api.ts';

/*
 * The released request and response schemas of every published route are committed as a baseline. An internal change
 * must not change the public JSON without a review (#1414 API-10, BR-12), so a removed, renamed, retyped or required
 * field fails here, and an added optional field does not.
 *
 * To change the released contract deliberately: decide that the change is compatible or needs a new path version, then
 * run `UPDATE_STOREFRONT_CONTRACT=1 pnpm exec rstest --project unit tests/unit/contract-baseline.test.ts`, and have
 * the resulting diff of the baseline file reviewed with the change. Never update it to make a failure pass unseen.
 */

const baselineFile = new URL(
  '../../../../packages/commerce-storefront-api-contracts/baseline/storefront-v1.json',
  import.meta.url,
);

/** `UPDATE_STOREFRONT_CONTRACT=true` writes the baseline from the mounted API instead of comparing with it. */
const updateContract = Config.Boolean('UPDATE_STOREFRONT_CONTRACT').pipe(Config.withDefault(false));

const currentContract = decodeOpenApiDocument(OpenApi.fromApi(commerceStorefrontApiApi)).pipe(
  Effect.map((document) => describeStorefrontContract(document, storefrontRouteInventory.version)),
);

const releasedBaseline = Effect.gen(function* releasedBaseline() {
  if (yield* updateContract) {
    writeFileSync(baselineFile, `${JSON.stringify(yield* currentContract, null, 2)}\n`);
  }
  const released: StorefrontContractBaseline = JSON.parse(readFileSync(baselineFile, 'utf-8'));
  return released;
});

describe('Commerce Storefront released contract baseline', () => {
  it.effect('baselines every published route of the inventory, and only those', () =>
    Effect.gen(function* baselinedRoutes() {
      const released = yield* releasedBaseline;
      expect(Object.keys(released.routes).toSorted()).toStrictEqual(
        storefrontRouteInventory.routes.map(({ routeKey }) => routeKey).toSorted(),
      );
      expect(released.version).toBe(storefrontRouteInventory.version);
    }),
  );

  it.effect('keeps every released request and response field of every route', () =>
    Effect.gen(function* keptFields() {
      expect(storefrontContractBreaks(yield* releasedBaseline, yield* currentContract)).toStrictEqual([]);
    }),
  );

  it.effect('states the method and the path the inventory states, without the mount prefix', () =>
    Effect.gen(function* statedRoutes() {
      const released = yield* releasedBaseline;
      for (const { method, path, routeKey } of storefrontRouteInventory.routes) {
        expect(released.routes[routeKey]).toMatchObject({
          method,
          path: path.replaceAll(/:(?<name>\w+)/gu, '{$<name>}'),
        });
      }
    }),
  );
});
