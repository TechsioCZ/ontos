import {
  decodeOpenApiDocument,
  describeStorefrontContract,
  storefrontContractBreaks,
} from '@app/commerce-storefront-api-contracts/contract-baseline';
import type { StorefrontContractBaseline } from '@app/commerce-storefront-api-contracts/contract-baseline';
import { readStorefrontEndpoints } from '@app/commerce-storefront-api-contracts/annotations';
import { storefrontOpenApiDocument } from '@app/commerce-storefront-api-contracts/openapi';
import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { readFileSync } from 'node:fs';

import { commerceStorefrontApiApi, commerceStorefrontApiApiContract } from '../../shared/api.ts';

const baselineFile = new URL(
  '../../../../packages/commerce-storefront-api-contracts/baseline/storefront-v1.json',
  import.meta.url,
);

const { endpoints } = readStorefrontEndpoints(commerceStorefrontApiApi);
/** The one path version every published endpoint shares. */
const version = String(Math.max(...endpoints.map((endpoint) => endpoint.version)));

const currentContract = decodeOpenApiDocument(
  storefrontOpenApiDocument(commerceStorefrontApiApi, commerceStorefrontApiApiContract.apiPrefix),
).pipe(Effect.map((document) => describeStorefrontContract(document, version)));

const releasedBaseline = Effect.sync(() => {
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
  // On-hand display and catalogue warehouseDisplay (ADR-0037, amendment of 25 December 2026).
  // Demo catalogue owner reads (ADR-0037, amendment of 26 December 2026).
  // Demo AKROS checkout and payment fields (ADR-0037, amendment of 29 December 2026).
  // Demo Cart read: optional verified Voucher outcome (ADR-0037, amendment of 29 December 2026).
  // Demo header-search suggestions (ADR-0037, amendment of 30 December 2026).
  // Demo homepage sections (ADR-0037, amendment of 1 January 2027).
  // Demo parcel measurements from the ERP (ADR-0037, amendment of 1 January 2027).
  // Demo category SEO texts, feed settings and feed runs (ADR-0037, amendment of 1 January 2027).
  // Demo portal account: the company the customer buys for (product owner's one-shop decision, #2526).
  // Demo staff sign-in as a customer (ADR-0037, amendment of 2 January 2027).
  // Demo publication time and order-time availability (ADR-0037, amendment of 2 January 2027, awaiting confirmation).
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
