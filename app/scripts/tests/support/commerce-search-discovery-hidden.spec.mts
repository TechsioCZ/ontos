import { randomUUID } from 'node:crypto';

import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { PgClient } from '@effect/sql-pg';
import { Effect, Redacted, Schema, Stream } from 'effect';
import { FetchHttpClient, HttpClient } from 'effect/http';
import { Statement } from 'effect/sql';
import { expect } from 'effect-rstest';

import { runDiscoveryHidden } from '../../integration/support/commerce-search-discovery-hidden.mts';
import { discoveryOwnerActionLayer } from '../../integration/support/commerce-search-discovery-owner-facts.mts';
import { groupFixture } from './commerce-search-discovery-groups.spec.mts';
import { hiddenPairClient } from './commerce-search-discovery-hidden-wire.spec.mts';

type Basis = Pick<
  Parameters<typeof runDiscoveryHidden>[0],
  'axis' | 'composition' | 'groupsProof' | 'projectionRevision' | 'tenants'
>;
export const hiddenDraft = { name: 'Kameninová sada skrytá', productId: randomUUID(), variantId: randomUUID() };
const { name: hiddenName, productId, variantId } = hiddenDraft;
const unexpected = () => Effect.die('Unexpected hidden pair statement');
export const runHidden = Effect.fnUntraced(function* runHidden(
  input: Basis,
  fault?: 'touched' | 'missing count' | 'changed seal' | 'changed manifest' | 'draft leaked',
) {
  const {
    composition,
    projectionRevision,
    tenants: { first },
  } = input;
  const { tenantId } = first;
  const expectedCatalogBasis = Schema.decodeUnknownSync(CatalogSearchBasisSchema)({
    incarnation: randomUUID(),
    inventoryEpoch: '7',
    locale: 'cs-CZ',
    schemaVersion: '1',
    sourceEpoch: '40',
    tenantId,
  });
  const ref = (type: string, resourceId: string) => ({
    moduleId: 'commerce.catalog',
    resourceId,
    resourceType: `commerce.catalog.${type}`,
    tenantId,
  });
  const productRef = ref('product', productId);
  const variantRef = ref('variant', variantId);
  const classification = { kind: 'INDEPENDENT_PRODUCT' };
  const createdAt = '2026-12-01T10:00:00.000Z';
  const requests: unknown[] = [];
  let created = false;
  const send: typeof fetch = async (url, init) => {
    const request = new Request(url, init);
    expect(request.method).toBe('POST');
    expect(request.url).toBe('https://catalog.invalid/catalog/actions/create-product');
    expect(request.headers.get('x-ontos-composition-revision')).toBe(composition.revision);
    expect(await request.json()).toMatchObject({ classification, name: hiddenName });
    expect(requests).toHaveLength(4);
    expect(created).toBe(false);
    created = true;
    return Response.json({
      classification,
      initialVariantRevision: 1,
      product: {
        catalogReady: false,
        createdAt,
        lifecycle: 'DRAFT',
        name: hiddenName,
        productRef,
        revision: 1,
        updatedAt: createdAt,
        variants: [{ lifecycle: 'WORK_IN_PROGRESS', productRef, variantId, variantRef }],
      },
      variantId,
    });
  };
  const snapshot = {
    fingerprint: randomUUID(),
    generation: randomUUID(),
    manifest: randomUUID(),
    projectionRevision,
    scope: randomUUID(),
  };
  const admin = Statement.make(
    Effect.succeed({
      execute: (sql, params) =>
        Effect.sync(() => {
          expect(params).toContain(projectionRevision);
          if (sql.includes('as attributed')) {
            return [{ attributed: !created || fault !== 'changed seal' }];
          }
          expect(params).toContain(hiddenName);
          if (created) {
            expect(params).toContain(productRef.resourceId);
            expect(params).toContain(variantId);
            if (requests.length === 11) {
              if (fault === 'changed manifest') {
                return [{ ...snapshot, manifest: randomUUID() }];
              }
              if (fault === 'draft leaked') {
                return [];
              }
            }
          }
          return [snapshot];
        }),
      executeRaw: unexpected,
      executeStream: () => Stream.die('Unexpected stream'),
      executeUnprepared: unexpected,
      executeValues: unexpected,
      executeValuesUnprepared: unexpected,
    }),
    PgClient.makeCompiler(),
    [],
    (rows) => rows,
  );
  return yield* runDiscoveryHidden({
    ...groupFixture,
    ...input,
    ...first,
    admin,
    compositionRevision: composition.revision,
    expectedCatalogBasis,
    languageTag: 'cs-CZ',
    observeFence: (epoch, id) =>
      Effect.sync(() => {
        expect(epoch).toBe(expectedCatalogBasis.sourceEpoch);
        expect(id).toBe(groupFixture.catalog.permitted);
        const impacts = { oldestImpactAt: 0, productIds: fault === 'touched' ? [id] : [] };
        const suffix = fault === 'missing count' ? impacts : { ...impacts, draftInsertCount: 1 };
        return {
          fence: { assignments: 2, hierarchy: 1 },
          impacts: created ? suffix : null,
          incarnation: expectedCatalogBasis.incarnation,
          inventoryEpoch: created ? '8' : '7',
          nextBoundary: null,
          sourceEpoch: created ? '43' : '40',
        };
      }),
    ownerBaseUrl: () => 'https://catalog.invalid',
    signBuyer: () => Effect.succeed(Redacted.make('Bearer offline-catalog')),
  }).pipe(
    Effect.provide(discoveryOwnerActionLayer),
    Effect.provideService(FetchHttpClient.Fetch, send),
    Effect.provideService(
      HttpClient.HttpClient,
      hiddenPairClient(input.axis, groupFixture, { changed: () => created, requests }),
    ),
  );
});
