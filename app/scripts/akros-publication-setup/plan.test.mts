import { Effect, Option, Predicate, Record, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { AkrosManifestSchema } from '../akros-catalog-import/manifest.mts';
import { ListingGroupSchema } from '../../verticals/catalog/shared/domain/listing-group-contract.ts';
import { ProductPageResponseSchema } from '../../verticals/catalog/shared/apis/product-page.ts';
import { StorefrontAddressesResponseSchema } from '../../packages/storefront-url-contracts/src/apis/storefront-addresses.ts';
import { StorefrontApplicationIdentitySchema } from '../../packages/storefront-url-contracts/src/identity.ts';
import { planCatalog, validateManifest } from './plan.mts';
import type { Snapshot } from './plan.mts';
import { addressState, planRegistry } from './registry.mts';

const id = (n: number) => `12345678-0000-4000-8000-${String(n).padStart(12, '0')}`;
const tenantId = id(1);
const productId = id(2);
const variantId = id(3);
const categoryId = id(4);
const parentId = id(5);
const target = {
  catalogLocale: 'cs',
  clientPrincipalId: id(7),
  effectiveFrom: '2026-01-01T00:00:00.000Z',
  host: 'shop.example.org',
  language: 'cs',
  productAddresses: false,
  sellerId: id(6),
};
const text = { language: 'cs', locale: 'cs', name: 'Šroub', slug: 'sroub' };
const group = {
  categoryIds: [categoryId],
  groupId: 'screw',
  localized: [text],
  members: [{ memberId: 'member', productId, variantId }],
};
const manifest = Schema.decodeUnknownSync(AkrosManifestSchema)({
  categories: [
    { categoryId, labels: [text], parentId, sourceId: 'a' },
    { categoryId: parentId, labels: [{ ...text, name: 'Spoje', slug: 'spoje' }], sourceId: 'b' },
  ],
  dryRun: false,
  groups: [group],
  legalEntityId: target.sellerId,
  tenantId,
  unresolved: [],
  version: 1,
});
const reference = (kind: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: `commerce.catalog.${kind}`,
  tenantId,
});
const snapshot = (shown = false, active = true): Snapshot => {
  const localized = { description: 'Ocel', kind: 'PRESENT', locale: 'cs', name: 'Šroub' };
  const page = Schema.decodeUnknownSync(ProductPageResponseSchema)({
    count: 1,
    items: [
      {
        catalogReady: true,
        categories: [],
        lifecycle: active ? 'ACTIVE' : 'DRAFT',
        localized,
        media: [],
        productRef: reference('product', productId),
        revision: 1,
        variants: [
          {
            lifecycle: 'ACTIVE',
            localized,
            options: [],
            sku: 'S1',
            variantRef: reference('variant', variantId),
            ...Record.getSomes({
              displayDescription: shown ? Option.some('Ocel') : Option.none(),
              displaySku: shown ? Option.some('S1') : Option.none(),
            }),
          },
          {
            lifecycle: 'ACTIVE',
            localized,
            options: [],
            sku: 'NOT-IN-LISTING',
            variantRef: reference('variant', id(9)),
          },
        ],
      },
    ],
  });
  const current = Schema.decodeUnknownSync(ListingGroupSchema)({
    ...group,
    members: group.members.map((row) => ({ ...row, imageAssignmentIds: [] })),
    retired: false,
    revision: 1,
  });
  return {
    branches: shown
      ? new Map([
          [categoryId, { categoryId, name: text.name, parentId }],
          [parentId, { categoryId: parentId, name: 'Spoje' }],
        ])
      : new Map(),
    categories: new Map(
      manifest.categories.map((row) => [
        row.categoryId,
        {
          categoryId: row.categoryId,
          lifecycleState: 'ACTIVE',
          name: 'untagged',
          parentCategoryId: Option.fromNullishOr(row.parentId),
          revision: 1,
        },
      ]),
    ),
    groups: new Map([[group.groupId, current]]),
    knownIdentities: new Set(),
    products: new Map(page.items.map((row) => [row.productRef.resourceId, row])),
  };
};

it.effect(
  'approves only DISPLAY for selected members and the complete localized ancestry, then plans no repeat writes',
  () =>
    Effect.gen(function* test() {
      const planned = yield* planCatalog(manifest, target, snapshot());
      const changes = planned.batches.flatMap((row) => row.changes);
      expect(changes).toHaveLength(8);
      expect(changes.filter((row) => row.kind === 'FIELD_GRANT').map((row) => row.decision.target.field)).toEqual([
        'SKU',
        'VARIANT_DESCRIPTION',
        'CATEGORY_IDENTITY',
        'CATEGORY_LABEL',
        'CATEGORY_IDENTITY',
        'CATEGORY_LABEL',
      ]);
      expect(changes[0]).toMatchObject({
        decision: { target: { memberVariantId: variantId, resourceId: variantId }, use: 'DISPLAY' },
        expectedRevision: 0,
      });
      expect(changes[1]).toMatchObject({ decision: { target: { language: 'cs' } } });
      expect(changes[7]).toMatchObject({
        decision: { label: 'Spoje', locale: 'cs', resourceId: parentId, state: 'APPROVED' },
      });
      expect(planned.addresses.map((row) => row.kind)).toEqual(['PRODUCT_CATEGORY', 'PRODUCT_CATEGORY']);
      expect((yield* planCatalog(manifest, target, snapshot(true))).batches).toEqual([]);
    }),
);

it.effect('refuses provisional IDs and never activates drafts or grants stale listings', () =>
  Effect.gen(function* test() {
    expect(Result.isFailure(yield* Effect.result(validateManifest({ ...manifest, dryRun: true }, true)))).toBe(true);
    const draft = yield* planCatalog(manifest, target, snapshot(false, false));
    expect(draft.batches).toEqual([]);
    expect(draft.addresses).toEqual([]);
    expect(draft.steps.members.blocked).toBe(1);
    const stale = yield* planCatalog(manifest, target, { ...snapshot(), groups: new Map() });
    expect(stale.batches).toEqual([]);
    expect(stale.steps.groups.blocked).toBe(1);
  }),
);

it.effect('does not disclose a partial category branch or duplicate an identity observed in another locale', () =>
  Effect.gen(function* test() {
    const current = snapshot();
    const plan = yield* planCatalog(manifest, target, { ...current, categories: new Map() });
    expect(plan.addresses).toEqual([]);
    expect(plan.steps.category.blocked).toBe(1);
    const known = yield* planCatalog(manifest, target, {
      ...current,
      knownIdentities: new Set([parentId, categoryId]),
    });
    expect(known.batches.flatMap((row) => row.changes)).toHaveLength(6);
  }),
);

const application = Schema.decodeUnknownSync(StorefrontApplicationIdentitySchema)({
  storefrontAppId: 'akros-storefront',
  storefrontApplicationId: id(8),
  tenantId,
});
const profile = Schema.decodeUnknownSync(StorefrontAddressesResponseSchema)({
  _tag: 'PROFILE',
  application,
  hosts: [],
  profileRevision: 4,
  revision: 0,
  routing: { indexable: false, languages: [] },
  siteScopes: [],
});
it.effect(
  'prepares then enables the exact route; invalid paths, reservations and moved canonicals cannot be overwritten',
  () =>
    Effect.gen(function* test() {
      const planned = yield* planRegistry(
        application,
        target,
        [
          { kind: 'PRODUCT_CATEGORY', resourceId: categoryId, slug: 'sroub' },
          { kind: 'PRODUCT_CATEGORY', resourceId: parentId, slug: 'bad_slug' },
        ],
        () => Effect.succeed(profile),
      );
      expect(planned.languages.map((row) => [row.operation, row.expectedRevision])).toEqual([
        ['CREATE', 4],
        ['ENABLE', 5],
      ]);
      expect(planned.languages[1]?.languages[0]).toMatchObject({
        catalogLocale: 'cs',
        enabled: true,
        preferredHost: target.host,
        urlSegment: 'cs',
      });
      expect(planned.steps.addresses.blocked).toBe(1);
      const [address] = planned.addresses;
      if (!address) {
        return yield* Effect.die('Expected one proposed address');
      }
      expect(address.path).toBe('/cs/kategorie/sroub');
      const current = { ...address, expectedRevision: 7 };
      const found = {
        _tag: 'FOUND',
        address: { ...address, disposition: 'CANONICAL', revision: 5 },
        revision: 7,
      } as const;
      expect(addressState(current, found)).toBe('alreadySet');
      expect(addressState(current, { ...found, address: { ...found.address, disposition: 'GONE' } })).toBe('conflict');
      expect(addressState(address, found)).toBe('unavailable');
      expect(addressState(current, { _tag: 'UNKNOWN', revision: 7 })).toBe('missing');
      return yield* Effect.void;
    }),
);

it.effect('never enables a disabled language on a rerun or assigns a group path to one of several products', () =>
  Effect.gen(function* test() {
    const plan = yield* planRegistry(application, target, [], () => Effect.succeed(profile));
    const [create, enable] = plan.languages;
    if (!Predicate.isTagged(profile, 'PROFILE') || create === undefined || enable === undefined) {
      return yield* Effect.die('Expected route creation and activation');
    }
    const rerun = (languages: typeof create.languages) =>
      planRegistry(application, target, [], () =>
        Effect.succeed({ ...profile, routing: { ...profile.routing, languages } }),
      );
    expect(Result.isFailure(yield* Effect.result(rerun(create.languages)))).toBe(true);
    expect((yield* rerun(enable.languages)).languages).toEqual([]);
    const config = { ...target, productAddresses: true };
    const current = snapshot();
    const single = yield* planCatalog(manifest, config, current);
    expect(single.addresses).toContainEqual({ kind: 'PRODUCT', resourceId: productId, slug: text.slug });
    const multiple = {
      ...group,
      members: [...group.members, { memberId: 'other', productId: id(10), variantId: id(11) }],
    };
    const updated = yield* Schema.decodeUnknownEffect(ListingGroupSchema)({
      ...multiple,
      members: multiple.members.map((row) => ({ ...row, imageAssignmentIds: [] })),
      retired: false,
      revision: 2,
    });
    const many = yield* planCatalog(
      yield* Schema.decodeUnknownEffect(AkrosManifestSchema)({ ...manifest, groups: [multiple] }),
      config,
      { ...current, groups: new Map([[group.groupId, updated]]) },
    );
    expect(many.steps.productAddress.blocked).toBe(1);
    expect(many.addresses.some((row) => row.kind === 'PRODUCT')).toBe(false);
    return yield* Effect.void;
  }),
);
