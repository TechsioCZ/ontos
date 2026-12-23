import {
  decodeOpenApiDocument,
  describeStorefrontContract,
  storefrontContractBreaks,
} from '@app/commerce-storefront-api-contracts/contract-baseline';
import type { StorefrontContractBaseline } from '@app/commerce-storefront-api-contracts/contract-baseline';
import { readStorefrontEndpoints } from '@app/commerce-storefront-api-contracts/annotations';
import { storefrontOpenApiDocument } from '@app/commerce-storefront-api-contracts/openapi';
import { Config, Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { readFileSync, writeFileSync } from 'node:fs';

import { commerceStorefrontApiApi, commerceStorefrontApiApiContract } from '../../shared/api.ts';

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

const { endpoints } = readStorefrontEndpoints(commerceStorefrontApiApi);
/** The one path version every published endpoint shares. */
const version = String(Math.max(...endpoints.map((endpoint) => endpoint.version)));

const currentContract = decodeOpenApiDocument(
  storefrontOpenApiDocument(commerceStorefrontApiApi, commerceStorefrontApiApiContract.apiPrefix),
).pipe(Effect.map((document) => describeStorefrontContract(document, version)));

const releasedBaseline = Effect.gen(function* releasedBaseline() {
  if (yield* updateContract) {
    writeFileSync(baselineFile, `${JSON.stringify(yield* currentContract, null, 2)}\n`);
  }
  const released: StorefrontContractBaseline = JSON.parse(readFileSync(baselineFile, 'utf-8'));
  return released;
});

describe('Commerce Storefront released contract baseline', () => {
  it.effect('baselines every endpoint of the definition, and only those', () =>
    Effect.gen(function* baselinedRoutes() {
      const released = yield* releasedBaseline;
      expect(Object.keys(released.routes).toSorted()).toStrictEqual(
        endpoints.map(({ operationId }) => operationId).toSorted(),
      );
      expect(new Set(endpoints.map((endpoint) => endpoint.version))).toStrictEqual(new Set([Number(released.version)]));
    }),
  );

  it.effect('keeps every released request and response field of every route', () =>
    Effect.gen(function* keptFields() {
      expect(storefrontContractBreaks(yield* releasedBaseline, yield* currentContract)).toStrictEqual([]);
    }),
  );

  // An addition reaches the baseline only with the product owner's approval recorded in an ADR amendment:
  // search.preview (ADR-0037, amendment of 20 December 2026).
  it.effect('keeps the complete published interface frozen during ADR-0041 alignment', () =>
    Effect.gen(function* frozenInterface() {
      expect(yield* currentContract).toStrictEqual(yield* releasedBaseline);
    }),
  );

  it.effect('states the method and the path the definition states, without the mount prefix', () =>
    Effect.gen(function* statedRoutes() {
      const released = yield* releasedBaseline;
      for (const { method, operationId, path } of endpoints) {
        expect(released.routes[operationId]).toMatchObject({
          method,
          path: path.replaceAll(/:(?<name>\w+)/gu, '{$<name>}'),
        });
      }
    }),
  );
});
