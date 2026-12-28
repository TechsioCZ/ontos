import { NodeCrypto } from '@effect/platform-node';
import { ReadHandlerNotFound } from '@app/core-runtime';
import { Effect, Result, Schema } from 'effect';
import { assert, describe, expect, it } from 'effect-rstest';

import {
  QuantityPreparationRequestSchema,
  QuantityPreparationResponseSchema,
} from '../../shared/apis/quantity-preparation.ts';
import { CatalogPersistenceUnavailable } from '../../src/persistence/errors.ts';
import type { CatalogQuantityHandoffRequest } from '../../src/persistence/catalog-quantity-handoff.ts';
import { readQuantityPreparation, quantityPreparationRead } from '../../src/api/quantity-preparation.read.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const selection = {
  productRef: {
    moduleId: 'commerce.catalog',
    resourceId: '22222222-2222-4222-8222-222222222222',
    resourceType: 'commerce.catalog.product',
    tenantId,
  },
  variantRef: {
    moduleId: 'commerce.catalog',
    resourceId: '33333333-3333-4333-8333-333333333333',
    resourceType: 'commerce.catalog.variant',
    tenantId,
  },
} as const;
const request = Schema.decodeUnknownSync(QuantityPreparationRequestSchema)({
  items: [{ amount: '2.537', purpose: 'PURCHASE_ACCEPTANCE', selection }],
});

const mustNotRead = () => Effect.die('must not read');

describe('Catalog governed Quantity preparation', () => {
  it.effect('returns the purpose-scoped Catalog handoff without claiming a commercial verdict', () =>
    Effect.gen(function* preparesHandoff() {
      const observed: unknown[] = [];
      const services = {
        prepareTogether: (input: readonly CatalogQuantityHandoffRequest[]) => {
          observed.push(...input);
          return Effect.succeed([
            Result.succeed({
              reason: 'Exact Current quantity basis is unavailable',
              status: 'UNVERIFIABLE',
            } as const),
          ]);
        },
      };
      const result = yield* readQuantityPreparation(request, tenantId, services);
      expect(observed).toEqual(request.items);
      expect(result.items[0]?.status).toBe('UNVERIFIABLE');
      expect(() => Schema.encodeSync(QuantityPreparationResponseSchema)(result)).not.toThrow();
      expect(JSON.stringify(result)).not.toMatch(/allowed|approved|customer/iu);
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );

  it.effect(
    'preserves independent repeated observations around a refusal, without asking about a foreign Product',
    () =>
      Effect.gen(function* mixed() {
        const [own] = request.items;
        assert(own !== undefined);
        const foreign = {
          ...own,
          selection: {
            ...own.selection,
            productRef: { ...own.selection.productRef, tenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
          },
        };
        const first = { reason: 'First observation', status: 'UNVERIFIABLE' as const };
        const last = { reason: 'Last observation', status: 'UNVERIFIABLE' as const };
        const result = yield* readQuantityPreparation({ items: [own, foreign, own, own] }, tenantId, {
          prepareTogether: (questions) => {
            expect(questions).toEqual([own, own, own]);
            return Effect.succeed([
              Result.succeed(first),
              Result.fail(
                new CatalogPersistenceUnavailable({ code: 'catalog_persistence_unavailable', reason: 'unavailable' }),
              ),
              Result.succeed(last),
            ]);
          },
        });
        const refused = { reason: 'Catalog Quantity preparation is temporarily unavailable', status: 'UNVERIFIABLE' };
        expect(result.items).toEqual([first, refused, refused, last]);
      }).pipe(Effect.provide(NodeCrypto.layer)),
  );

  it.effect('rejects a foreign Product before owner-local persistence', () =>
    Effect.gen(function* rejectsForeignProduct() {
      const services = { prepareTogether: mustNotRead };
      const failure = yield* readQuantityPreparation(request, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', services).pipe(
        Effect.flip,
      );
      expect(Schema.is(ReadHandlerNotFound)(failure)).toBe(true);
      // v2: the declaration is the only authority identity; a scope-wide read carries no selectors (O62).
      expect(quantityPreparationRead.descriptor.accessDeclaration?.selectors).toEqual([]);
      expect(quantityPreparationRead.descriptor.accessActor).toMatchObject({
        callers: ['commerce-cart', 'commerce-customer-context', 'commerce-storefront-api'],
        subject: 'identity',
        subjectWorkloads: ['commerce.storefront-client'],
      });
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );
});
