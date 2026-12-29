import { D24DisclosureGate } from '@app/storefront-foundation/d24';
import {
  DisclosureGate,
  OwnerResponseMismatchError,
  OwnerUnavailableError,
} from '@app/storefront-foundation/resolution';
import type { StorefrontRouteTarget } from '@app/storefront-url-contracts';
import { Context, Effect, Layer, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  aboutUs,
  categoryRef,
  categoryTarget,
  content,
  contentTarget,
  detail,
  disclosed,
  homepageTarget,
  productRef,
  productTarget,
  recordedOwners,
  refused,
  requestContext,
  secondApplication,
  storefrontScope,
  uuid,
  variantRef,
} from './support/routing-fixtures.ts';
import type { RecordedOwners } from './support/routing-fixtures.ts';

/** The gate over recorded fact ports: what it answers for a target, and what it asked of the owners to answer it. */
const check = (owners: RecordedOwners, target: StorefrontRouteTarget) =>
  Effect.gen(function* ask() {
    const gate = Context.get(yield* Layer.build(D24DisclosureGate.pipe(Layer.provide(owners.layer))), DisclosureGate);
    return yield* gate.check({ context: requestContext(), target });
  });

const askedNothing = (owners: RecordedOwners) =>
  owners.calls.product.length + owners.calls.content.length + owners.calls.category.length === 0;

it.effect('discloses a Product the Product read discloses, asked once, and hides the one it hides', () =>
  Effect.gen(function* products() {
    const shown = recordedOwners({ product: Effect.succeed(disclosed(detail(1, []))) });
    expect(yield* check(shown, productTarget(1))).toEqual({ outcome: 'DISCLOSED' });
    expect(shown.calls.product.map(({ productRef: asked }) => asked)).toEqual([productRef(1)]);

    const hidden = recordedOwners({ product: Effect.succeed(refused('NOT_DISCLOSED')) });
    expect(yield* check(hidden, productTarget(1))).toEqual({ outcome: 'NOT_DISCLOSED' });
  }),
);

it.effect('takes no answer about another Product for a disclosure', () =>
  Effect.gen(function* mismatched() {
    const owners = recordedOwners({ product: Effect.succeed(disclosed(detail(2, []))) });
    const failure = yield* Effect.flip(check(owners, productTarget(1)));
    expect(Schema.is(OwnerResponseMismatchError)(failure)).toBe(true);
  }),
);

it.effect('discloses a Content page its exact use, text and scope disclose, and hides it where the owner does', () =>
  Effect.gen(function* contents() {
    const target = contentTarget(3, aboutUs, storefrontScope());
    const shown = recordedOwners({ content: Effect.succeed(disclosed(content(3))) });
    expect(yield* check(shown, target)).toEqual({ outcome: 'DISCLOSED' });
    expect(shown.calls.content).toEqual([
      { contentRef: target.contentRef, context: requestContext(), pageUse: aboutUs, scope: target.scope },
    ]);

    const unpublished = recordedOwners({ content: Effect.succeed(refused('CONTENT_NOT_PUBLISHED')) });
    expect(yield* check(unpublished, target)).toEqual({ outcome: 'CONTENT_NOT_PUBLISHED' });
  }),
);

/** Content targets the API has no read for: another scope, or a subject it cannot be asked about. */
const unaskable = [
  // Another Channel's and another Storefront's scope are not the caller's to know.
  contentTarget(3, aboutUs, { channel: 'B2B', kind: 'CHANNEL' }),
  contentTarget(3, aboutUs, storefrontScope(secondApplication.storefrontAppId)),
  // The API has no Content read for these subjects (BLOCKED_UPSTREAM).
  contentTarget(3, { subject: variantRef(4), useKey: 'variant-guide' }),
  contentTarget(3, { subject: categoryRef(5), useKey: 'category-intro' }),
];

// final review minor 2: what an unknown Content path costs, so that neither is told apart from the other
it.effect('hides a Content target it cannot ask about, after the one read an unknown path costs', () =>
  Effect.gen(function* hiddenAsUnknown() {
    for (const target of unaskable) {
      const owners = recordedOwners({ content: Effect.succeed(disclosed(content(3))) });
      expect(yield* check(owners, target)).toEqual({ outcome: 'NOT_DISCLOSED' });
      expect(
        owners.calls.content.map(({ contentRef, pageUse, scope }) => ({
          resourceId: contentRef?.resourceId,
          scope,
          useKey: pageUse.useKey,
        })),
      ).toEqual([{ resourceId: '00000000-0000-4000-8000-000000000000', scope: { kind: 'TENANT' }, useKey: 'absent' }]);
      expect(owners.calls.product.length + owners.calls.category.length).toBe(0);
    }
  }),
);

it.effect('fails for a Content target it cannot ask about as it does for any other while the owner is down', () =>
  Effect.gen(function* hiddenInOutage() {
    const outOfService = new OwnerUnavailableError({ reason: 'the Content owner does not answer' });
    for (const target of unaskable) {
      const owners = recordedOwners({ content: Effect.fail(outOfService) });
      expect(yield* Effect.flip(check(owners, target))).toEqual(outOfService);
    }
  }),
);

it.effect('hides every Category, which no read discloses, and shows the homepage, which needs none', () =>
  Effect.gen(function* withoutRead() {
    const owners = recordedOwners();
    expect(yield* check(owners, categoryTarget(6))).toEqual({ outcome: 'NOT_DISCLOSED' });
    expect(yield* check(owners, homepageTarget)).toEqual({ outcome: 'DISCLOSED' });
    expect(askedNothing(owners)).toBe(true);
  }),
);

it.effect('says an owner that did not answer did not answer, never that the target is hidden', () =>
  Effect.gen(function* outage() {
    const outOfService = new OwnerUnavailableError({ reason: `no answer for ${uuid(1)}` });
    const owners = recordedOwners({ product: Effect.fail(outOfService) });
    expect(yield* Effect.flip(check(owners, productTarget(1)))).toEqual(outOfService);
  }),
);
