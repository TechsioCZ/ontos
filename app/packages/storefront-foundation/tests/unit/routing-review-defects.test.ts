import { expect, it } from 'effect-rstest';

import { OwnerCapabilityMissingError, OwnerUnavailableError } from '@app/storefront-foundation/resolution';
import {
  claimConflict,
  findClaimConflicts,
  internalLinkTarget,
  qualifiedRouteTargetKey,
  resolveRouteTarget,
  routeTargetKey,
  STOREFRONT_SUPPORTED_CONTENT_SUBJECTS,
} from '@app/storefront-foundation/routing';
import type { AddressClaim, ProductNavigation, ProductTarget } from '@app/storefront-foundation/routing';
import {
  NormalizedHostSchema,
  NormalizedPathSchema,
  StorefrontPublicOutcomeSchema,
} from '@app/storefront-url-contracts';
import type { StorefrontRouteTarget } from '@app/storefront-url-contracts';
import { Layer, Effect, Option, Redacted, Schema } from 'effect';

import {
  application,
  categoryAnswer,
  categoryTarget,
  channelScope,
  content,
  contentTarget,
  detail,
  disclosed,
  open,
  productRef,
  productTarget,
  recordedOwners,
  requestContext,
  secondApplication,
  servedFrom,
  storefrontScope,
  tenantId,
  tenantScope,
  uuid,
  variantRef,
} from './support/routing-fixtures.ts';
import type { RecordedOwners } from './support/routing-fixtures.ts';

const context = requestContext();
const host = NormalizedHostSchema.make('shop.example.test');
const path = (value: string) => NormalizedPathSchema.make(value);
const claim = (target: StorefrontRouteTarget, location = '/cs/a', language = 'cs'): AddressClaim => ({
  application,
  host,
  language,
  path: path(location),
  target,
});

const session = (customerSession?: Redacted.Redacted) => (customerSession === undefined ? {} : { customerSession });

type NotProduct = Exclude<StorefrontRouteTarget, { readonly kind: 'PRODUCT' }>;

const run = (owners: RecordedOwners, target: NotProduct) =>
  Effect.flatMap(Layer.build(owners.layer), (facts) =>
    Effect.provideContext(resolveRouteTarget({ context, target }), facts),
  );

const runProduct = (
  owners: RecordedOwners,
  navigation?: ProductNavigation,
  target: ProductTarget = productTarget(10),
  customerSession?: Redacted.Redacted,
) =>
  Effect.flatMap(Layer.build(owners.layer), (facts) =>
    Effect.provideContext(
      resolveRouteTarget(
        navigation === undefined
          ? { context, ...session(customerSession), target }
          : { context, navigation, ...session(customerSession), target },
      ),
      facts,
    ),
  );

/** The one Product spelled with upper-case hex digits. */
const upperProduct = (n: number) => ({
  kind: 'PRODUCT' as const,
  productRef: { ...productRef(n), resourceId: uuid(n).toUpperCase() },
});

// D1: one identity, one key, whatever the case the identifier was typed in
it('keys the two spellings of one Product identity alike, in every place a key is used', () => {
  expect(uuid(10)).not.toBe(uuid(10).toUpperCase());
  expect(routeTargetKey(upperProduct(10))).toBe(routeTargetKey(productTarget(10)));
  expect(qualifiedRouteTargetKey(application, 'cs', upperProduct(10))).toBe(
    qualifiedRouteTargetKey(application, 'cs', productTarget(10)),
  );
  // the same address kept twice is no conflict, and two spellings of one Product are not two Products
  expect(claimConflict(claim(upperProduct(10)), claim(productTarget(10)))).toBeUndefined();
  expect(findClaimConflicts([claim(upperProduct(10)), claim(productTarget(10))])).toEqual([]);
  // another Product is still another
  expect(claimConflict(claim(upperProduct(10)), claim(productTarget(13)))).toBe('SAME_FAMILY');
});

it('names no Tenant by a spelling of it that is not the application own', () => {
  const foreignCase = {
    kind: 'PRODUCT' as const,
    productRef: { ...productRef(10), tenantId: tenantId.toUpperCase() },
  };
  expect(routeTargetKey(foreignCase)).not.toBe(routeTargetKey(productTarget(10)));
});

it.effect('echoes the one canonical target for a Product however its identifier was spelled', () =>
  Effect.gen(function* canonical() {
    const owners = recordedOwners({ gate: open, product: Effect.succeed(disclosed(detail(10, [20]))) });
    const resolution = yield* runProduct(owners, undefined, upperProduct(10));
    expect(resolution.outcome).toBe('SAFE');
    if (resolution.outcome === 'SAFE') {
      expect(resolution.target).toEqual(productTarget(10));
    }
    expect(owners.calls.product[0]?.productRef).toEqual(productRef(10));
    expect(owners.calls.gate[0]?.target).toEqual(productTarget(10));
  }),
);

it('links a Product to the one canonical target', () => {
  expect(internalLinkTarget(application, { kind: 'PRODUCT', productRef: upperProduct(10).productRef })).toEqual({
    outcome: 'TARGET',
    target: productTarget(10),
  });
});

// D2: a Tenant is the same Tenant only when it is spelled the way the application spells it
it.effect('does not take another spelling of the Tenant for a Variant the Product lists', () =>
  Effect.gen(function* tenants() {
    const owners = recordedOwners({ gate: open, product: Effect.succeed(disclosed(detail(10, [20]))) });
    const upperTenant = variantRef(20, tenantId.toUpperCase());
    const exact = yield* runProduct(owners, {
      kind: 'DEEP_LINK',
      selection: { kind: 'EXACT_VARIANT', variantRef: upperTenant },
    });
    expect(exact).toEqual({
      diagnostic: { reason: 'INVALID_SELECTION' },
      outcome: 'INVALID_SELECTION',
      target: productTarget(10),
    });
    const hint = yield* runProduct(owners, { hint: { kind: 'VARIANT', variantRef: upperTenant }, kind: 'HINT' });
    expect(hint.outcome === 'SAFE' && hint.family === 'PRODUCT' ? hint.navigationHint : undefined).toBe('NOT_APPLIED');
  }),
);

it.effect('answers a safe resolution that the public outcome decodes with the same Tenant rule', () =>
  Effect.gen(function* decodes() {
    const owners = recordedOwners({ gate: open, product: Effect.succeed(disclosed(detail(10, [20]))) });
    const resolution = yield* runProduct(owners, {
      kind: 'DEEP_LINK',
      selection: { kind: 'EXACT_VARIANT', variantRef: variantRef(20) },
    });
    expect(resolution.outcome).toBe('SAFE');
    if (resolution.outcome !== 'SAFE' || resolution.family !== 'PRODUCT') {
      throw new Error('expected a safe Product');
    }
    const outcome = Schema.decodeUnknownOption(StorefrontPublicOutcomeSchema)({
      application,
      canonical: 'https://shop.example.test/cs/aku-vrtacka',
      language: 'cs',
      outcome: 'OK',
      revision: 1,
      selection: resolution.selection,
      target: resolution.target,
    });
    expect(Option.isSome(outcome)).toBe(true);
  }),
);

// D3: the scope an answer came from is checked, never taken for granted
it.effect('stops on Tenant text answered for a Storefront target', () =>
  Effect.gen(function* lying() {
    const target = contentTarget(12, { useKey: 'about-us' }, storefrontScope());
    const owners = recordedOwners({
      content: Effect.succeed(servedFrom(content(12, { title: 'Tenant title' }), tenantScope)),
      gate: open,
    });
    expect(yield* run(owners, target)).toEqual({
      diagnostic: { reason: 'OWNER_RESPONSE_MISMATCH' },
      outcome: 'UNAVAILABLE',
    });
  }),
);

it.effect('compares the served scope exactly, in kind, channel and Storefront', () =>
  Effect.gen(function* exact() {
    const asked = storefrontScope();
    const served = [
      channelScope,
      { channel: 'B2B', kind: 'STOREFRONT', storefrontAppId: application.storefrontAppId },
      storefrontScope(secondApplication.storefrontAppId),
    ] as const;
    for (const scope of served) {
      const owners = recordedOwners({
        content: Effect.succeed(servedFrom(content(12), scope)),
        gate: open,
      });
      expect((yield* run(owners, contentTarget(12, { useKey: 'about-us' }, asked))).outcome).toBe('UNAVAILABLE');
    }
    const honest = recordedOwners({ content: Effect.succeed(servedFrom(content(12), asked)), gate: open });
    expect((yield* run(honest, contentTarget(12, { useKey: 'about-us' }, asked))).outcome).toBe('SAFE');
  }),
);

// D4: a Category answer names the Category and the language it is in, as a Product and a Content answer do
it.effect('answers a Category only for the Category and the language asked for', () =>
  Effect.gen(function* echo() {
    const right = recordedOwners({ category: Effect.succeed(categoryAnswer(11)), gate: open });
    expect(yield* run(right, categoryTarget(11))).toEqual({
      category: { categoryId: uuid(11), language: 'cs', name: 'Nářadí' },
      family: 'PRODUCT_CATEGORY',
      outcome: 'SAFE',
      target: categoryTarget(11),
    });
    for (const wrong of [{ categoryId: uuid(12) }, { language: 'en' }]) {
      const owners = recordedOwners({ category: Effect.succeed(categoryAnswer(11, wrong)), gate: open });
      expect(yield* run(owners, categoryTarget(11))).toEqual({
        diagnostic: { reason: 'OWNER_RESPONSE_MISMATCH' },
        outcome: 'UNAVAILABLE',
      });
    }
  }),
);

const noCategoryRead = new OwnerCapabilityMissingError({
  capability: 'PRODUCT_CATEGORY_PUBLIC_READ',
  reason: 'no owner publishes it',
});
const blockedCategories = {
  capability: 'PRODUCT_CATEGORY_PUBLIC_READ',
  diagnostic: { reason: 'OWNER_CAPABILITY_MISSING' },
  outcome: 'CAPABILITY_BLOCKED',
} as const;

it.effect('blocks every Category on the missing read, whatever the gate answers, and never masks it', () =>
  Effect.gen(function* blocked() {
    const gates = [open, Effect.succeed({ outcome: 'NOT_DISCLOSED' } as const), Effect.fail(noCategoryRead)] as const;
    for (const gate of gates) {
      const owners = recordedOwners({ categoryPublicRead: Effect.fail(noCategoryRead), gate });
      expect(yield* run(owners, categoryTarget(11))).toEqual(blockedCategories);
      expect(owners.calls.gate).toHaveLength(1);
      expect(owners.calls.category).toHaveLength(0);
    }
  }),
);

it.effect('masks a hidden Category only when a public Category read exists', () =>
  Effect.gen(function* masked() {
    const owners = recordedOwners({ gate: Effect.succeed({ outcome: 'NOT_DISCLOSED' }) });
    expect(yield* run(owners, categoryTarget(11))).toEqual({
      diagnostic: { reason: 'NOT_DISCLOSED' },
      outcome: 'MASKED',
    });
    expect(owners.calls.categoryPublicRead).toHaveLength(1);
    expect(owners.calls.category).toHaveLength(0);
  }),
);

it.effect('asks the gate of a Category first and reads nothing of one it does not disclose', () =>
  Effect.gen(function* gateFirst() {
    const down = recordedOwners({ gate: Effect.fail(new OwnerUnavailableError({ reason: 'down' })) });
    expect(yield* run(down, categoryTarget(11))).toEqual({
      diagnostic: { reason: 'OWNER_UNAVAILABLE' },
      outcome: 'UNAVAILABLE',
    });
    expect(down.calls.category).toHaveLength(0);
  }),
);

// D5: a scope that is not this request's answers as an unknown path does, and only after the gate
it.effect('answers a Content route bound to another channel or Storefront as the gate answers an unknown path', () =>
  Effect.gen(function* foreign() {
    const scoped = [
      { channel: 'B2B', kind: 'CHANNEL' },
      { channel: 'B2B', kind: 'STOREFRONT', storefrontAppId: application.storefrontAppId },
      storefrontScope(secondApplication.storefrontAppId),
    ] as const;
    const unknown = contentTarget(99, { useKey: 'about-us' });
    for (const scope of scoped) {
      const target = contentTarget(12, { useKey: 'about-us' }, scope);
      const hidden = recordedOwners({ content: Effect.succeed(disclosed(content(12))), gate: open });
      const answer = yield* run(hidden, target);
      expect(answer).toEqual({ diagnostic: { reason: 'NOT_DISCLOSED' }, outcome: 'MASKED' });
      expect(hidden.calls.gate).toHaveLength(1);
      expect(hidden.calls.content).toHaveLength(0);
      // under an outage of the gate it is the same answer as for a path that is bound to nothing
      const down = recordedOwners({ gate: Effect.fail(new OwnerUnavailableError({ reason: 'down' })) });
      expect(yield* run(down, target)).toEqual(yield* run(down, unknown));
      // and a hidden one is masked alike
      const refused = recordedOwners({ gate: Effect.succeed({ outcome: 'NOT_DISCLOSED' }) });
      expect(yield* run(refused, target)).toEqual(yield* run(refused, unknown));
    }
  }),
);

it.effect('still answers a Content route of another Tenant without asking any owner', () =>
  Effect.gen(function* tenant() {
    const owners = recordedOwners({ content: Effect.succeed(disclosed(content(12))), gate: open });
    const target = {
      ...contentTarget(12),
      contentRef: { ...contentTarget(12).contentRef, tenantId: uuid(900) },
    };
    expect(yield* run(owners, target)).toEqual({ diagnostic: { reason: 'NOT_DISCLOSED' }, outcome: 'MASKED' });
    expect(owners.calls.gate).toHaveLength(0);
  }),
);

// D6: D24 reads Content of no subject, of a Product, and of a Variant of a Product: nothing else is asked
it('declares the Content subjects D24 can answer', () => {
  expect(STOREFRONT_SUPPORTED_CONTENT_SUBJECTS).toEqual({
    reads: ['NONE', 'PRODUCT'],
    unsupported: [
      { capability: 'CONTENT_VARIANT_SUBJECT_READ', subject: 'VARIANT' },
      { capability: 'CONTENT_CATEGORY_SUBJECT_READ', subject: 'PRODUCT_CATEGORY' },
    ],
  });
});

it.effect('blocks a Content use about a Variant or a Category on the read D24 lacks, after the gate', () =>
  Effect.gen(function* subjects() {
    const cases = [
      [variantRef(20), 'CONTENT_VARIANT_SUBJECT_READ'],
      [
        { ...variantRef(30), resourceType: 'commerce.catalog.product-category' } as const,
        'CONTENT_CATEGORY_SUBJECT_READ',
      ],
    ] as const;
    for (const [subject, capability] of cases) {
      const target = contentTarget(12, { subject, useKey: 'about-us' });
      const owners = recordedOwners({ content: Effect.succeed(disclosed(content(12))), gate: open });
      expect(yield* run(owners, target)).toEqual({
        capability,
        diagnostic: { reason: 'OWNER_CAPABILITY_MISSING' },
        outcome: 'CAPABILITY_BLOCKED',
      });
      expect(owners.calls.gate).toHaveLength(1);
      expect(owners.calls.content).toHaveLength(0);
      const hidden = recordedOwners({ gate: Effect.succeed({ outcome: 'NOT_DISCLOSED' }) });
      expect((yield* run(hidden, target)).outcome).toBe('MASKED');
    }
  }),
);

it.effect('reads Content of a Product and of no subject', () =>
  Effect.gen(function* supported() {
    for (const pageUse of [{ useKey: 'about-us' }, { subject: productRef(10), useKey: 'about-us' }] as const) {
      const owners = recordedOwners({
        content: Effect.succeed(
          disclosed(content(12, pageUse.subject === undefined ? {} : { subject: { productId: uuid(10) } })),
        ),
        gate: open,
      });
      expect((yield* run(owners, contentTarget(12, pageUse))).outcome).toBe('SAFE');
      expect(owners.calls.content).toHaveLength(1);
    }
  }),
);

// D7: the key b1, b2 and d1 store and compare says which application and language it is for
it('qualifies a target key with the application and the language', () => {
  const home = { kind: 'HOMEPAGE' } as const;
  expect(routeTargetKey(home)).toBe(routeTargetKey(home));
  expect(qualifiedRouteTargetKey(application, 'cs', home)).not.toBe(
    qualifiedRouteTargetKey(secondApplication, 'cs', home),
  );
  expect(qualifiedRouteTargetKey(application, 'cs', home)).not.toBe(qualifiedRouteTargetKey(application, 'en', home));
  expect(qualifiedRouteTargetKey(application, 'cs', productTarget(10))).not.toBe(
    qualifiedRouteTargetKey(secondApplication, 'cs', productTarget(10)),
  );
  expect(qualifiedRouteTargetKey(application, 'cs', productTarget(10))).toBe(
    qualifiedRouteTargetKey(application, 'cs', productTarget(10)),
  );
});

// The public mapping has no FORBIDDEN for a visitor with no session
it.effect('answers a Guest a refusal that is not a sign-in prompt as masked', () =>
  Effect.gen(function* forbidden() {
    const owners = recordedOwners({ gate: Effect.succeed({ outcome: 'FORBIDDEN' }) });
    expect(yield* runProduct(owners)).toEqual({
      diagnostic: { reason: 'FORBIDDEN' },
      outcome: 'MASKED',
    });
    const signedIn = yield* runProduct(owners, undefined, productTarget(10), Redacted.make('token'));
    expect(signedIn).toEqual({ diagnostic: { reason: 'FORBIDDEN' }, outcome: 'FORBIDDEN' });
  }),
);
