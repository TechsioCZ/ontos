import { expect, it } from 'effect-rstest';

import { internalLinkTarget, resolveRouteTarget } from '@app/storefront-foundation/routing';
import type { ProductNavigation } from '@app/storefront-foundation/routing';
import { categoryFactsDouble } from '@app/storefront-foundation/testing';
import { Layer, Context, Effect, Exit } from 'effect';

import {
  application,
  detail,
  disclosed,
  open,
  productRef,
  productTarget,
  recordedOwners,
  requestContext,
  tenantId,
  uuid,
  variantRef,
} from './support/routing-fixtures.ts';

const context = requestContext();
const product = productTarget(10);

const upperVariant = (n: number) => {
  const { resourceId, ...rest } = variantRef(n);
  return { ...rest, resourceId: resourceId.toUpperCase() };
};
const exactUpper = (n: number): ProductNavigation => ({
  kind: 'DEEP_LINK',
  selection: { kind: 'EXACT_VARIANT', variantRef: upperVariant(n) },
});

// A2-H6, IC-c: the channel D24 answers for is the channel asked for
it.effect('is no answer when D24 reads the Product for another channel than the request is in', () =>
  Effect.gen(function* otherChannel() {
    const owners = recordedOwners({
      gate: open,
      product: Effect.succeed(disclosed(detail(10, [20]))),
    });
    const resolution = yield* resolveRouteTarget({ context: { ...context, channel: 'B2B' }, target: product }).pipe(
      Effect.provideContext(yield* Layer.build(owners.layer)),
    );
    expect(resolution).toMatchObject({ diagnostic: { reason: 'OWNER_RESPONSE_MISMATCH' }, outcome: 'UNAVAILABLE' });
  }),
);

// A2-H2, PO-AC2: one Variant has one spelling in an echoed selection, whatever the link carried
it.effect('echoes an exact Variant in its one spelling', () =>
  Effect.gen(function* oneSpelling() {
    const owners = recordedOwners({ gate: open, product: Effect.succeed(disclosed(detail(10, [20]))) });
    const resolution = yield* resolveRouteTarget({ context, navigation: exactUpper(20), target: product }).pipe(
      Effect.provideContext(yield* Layer.build(owners.layer)),
    );
    expect(resolution.outcome).toBe('SAFE');
    if (resolution.outcome === 'SAFE' && resolution.family === 'PRODUCT') {
      expect(resolution.selection?.variantRef.resourceId).toBe(uuid(20));
    }
  }),
);

it('links an exact Variant in its one spelling', () => {
  const link = internalLinkTarget(application, {
    kind: 'VARIANT',
    productRef: productRef(10),
    variantRef: upperVariant(20),
  });
  expect(link).toMatchObject({
    outcome: 'TARGET',
    selection: { kind: 'EXACT_VARIANT', variantRef: { resourceId: uuid(20), tenantId } },
  });
});

// A2-F08, S10: a Category owner that has no public read is not one that publishes it, by default
it.effect('has a Category double with no public read until a test says it has', () =>
  Effect.gen(function* noPublicRead() {
    const exit = yield* Effect.exit(
      Effect.gen(function* probe() {
        const { CategoryFacts } = yield* Effect.promise(() => import('@app/storefront-foundation/resolution'));
        const facts = Context.get(yield* Layer.build(categoryFactsDouble()), CategoryFacts);
        return yield* facts.publicRead;
      }),
    );
    expect(Exit.isFailure(exit)).toBe(true);
  }),
);
