import { randomUUID } from 'node:crypto';

import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { Effect, Schema } from 'effect';
import { HttpClient } from 'effect/http';
import { expect } from 'effect-rstest';

import { startDiscoveryLoss } from '../../integration/support/commerce-search-discovery-loss.mts';
import { lossClient, lossInput } from './commerce-search-discovery-loss-wire.spec.mts';
import { attributionReader, catalog } from './commerce-search-discovery-retail.spec.mts';

export const lossFaults = [
  'stale',
  'invalid',
  'keyed',
  'same revoke epoch',
  'same restore epoch',
  'changed fence',
  'switched lane',
  'unadvanced seal',
  'misattribution',
] as const;

export const runLoss = Effect.fnUntraced(function* runLoss(
  projectionRevision: string,
  fault?: (typeof lossFaults)[number],
  priorRevision?: string,
) {
  const initialProjectionRevision = priorRevision ?? `${projectionRevision.split(':')[0]}:1:2:0`;
  const slice = {
    languageTag: 'cs-CZ',
    legalEntityId: randomUUID(),
    marketId: randomUUID(),
    storefrontAppId: randomUUID(),
    tenantId: randomUUID(),
  };
  const initialBasis = yield* Schema.decodeUnknownEffect(CatalogSearchBasisSchema)({
    incarnation: randomUUID(),
    inventoryEpoch: '7',
    locale: slice.languageTag,
    schemaVersion: '1',
    sourceEpoch: '9007199254740992',
    tenantId: slice.tenantId,
  });
  const revokedEpoch = fault === 'same revoke epoch' ? initialBasis.sourceEpoch : '9007199254740993';
  const restoredBasis = {
    ...initialBasis,
    sourceEpoch: fault === 'same restore epoch' ? revokedEpoch : '9007199254740994',
  };
  const { client, count } = lossClient([200, 503, 503, 200]);
  const fences: number[] = [];
  const reads: number[] = [];
  const changes: number[] = [];
  let { sourceEpoch } = initialBasis;
  const revokeSkuLookup = Effect.sync(() => {
    changes.push(count());
    sourceEpoch = revokedEpoch;
    return Effect.sync(() => {
      changes.push(count());
      ({ sourceEpoch } = restoredBasis);
    });
  });
  const observeFence = (epoch: string, productId: string): Effect.Effect<Schema.Json, Error> =>
    Effect.sync(() => {
      const index = fences.length;
      fences.push(count());
      expect(epoch).toBe(index < 6 ? initialBasis.sourceEpoch : restoredBasis.sourceEpoch);
      expect(productId).toBe(catalog.permitted);
      return {
        fence:
          fault === 'invalid' && index === 2
            ? null
            : { assignments: fault === 'changed fence' && index === 3 ? 3 : 2, hierarchy: 1 },
        impacts:
          fault === 'keyed' && index === 2 ? { oldestImpactAt: 1_798_000_000_000, productIds: [productId] } : null,
        incarnation: initialBasis.incarnation,
        inventoryEpoch: initialBasis.inventoryEpoch,
        nextBoundary: null,
        sourceEpoch: fault === 'stale' && index === 0 ? revokedEpoch : sourceEpoch,
      };
    });
  let secondRevision = projectionRevision;
  if (fault === 'switched lane') {
    secondRevision = `${randomUUID()}:2:4:0`;
  }
  if (fault === 'unadvanced seal') {
    secondRevision = `${projectionRevision.split(':')[0]}:1:4:0`;
  }
  const admin = attributionReader((params) => {
    const index = reads.length;
    reads.push(count());
    if (fault === 'misattribution' && index === 5) {
      return false;
    }
    const basis = index < 6 ? initialBasis : restoredBasis;
    const bindings = new Set(params);
    return [
      catalog.permitted,
      `1/v/1/${catalog.permittedVariant}`,
      'sku',
      'current',
      'NATIVE-MUG-CS-001',
      index < 6 ? initialProjectionRevision : secondRevision,
      Schema.encodeSync(Schema.fromJsonString(CatalogSearchBasisSchema))(basis),
    ].every((value) => bindings.has(value));
  });
  const finish = yield* startDiscoveryLoss({
    ...lossInput,
    ...slice,
    admin,
    expectedCatalogBasis: initialBasis,
    observeFence,
    projectionRevision: initialProjectionRevision,
    revokeSkuLookup,
  }).pipe(Effect.provideService(HttpClient.HttpClient, client));
  const lossProof = yield* finish({
    expectedCatalogBasis: restoredBasis,
    projectionRevision: secondRevision,
  }).pipe(Effect.provideService(HttpClient.HttpClient, client));
  expect(count()).toBe(12);
  expect(changes).toEqual([3, 6]);
  expect(fences).toEqual([0, 3, 3, 6, 6, 9, 9, 12]);
  expect(reads).toEqual(fences);
  return { initialProjectionRevision, lossProof };
});
