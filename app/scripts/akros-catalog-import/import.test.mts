import { Effect, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { it, expect, rs } from 'effect-rstest';
import type { SeedClient } from '../demo/seed-client.mts';
import { identity, owners } from '../n1-catalog-import/owner.mts';
import { importListings } from './import.mts';
import { AkrosManifestSchema } from './manifest.mts';
import { planListings } from './plan.mts';

const shop = {
  currency: 'CZK',
  legalEntityId: '71000000-0000-4000-8000-000000000002',
  namespace: 'akros',
  tenantId: '71000000-0000-4000-8000-000000000001',
};
const { id, ref } = identity(shop);
const category = { id: '46', name: 'Šrouby', parentId: null, position: 1, slug: 'srouby' };
const categoryId = id('category');
const base = { categoryId: category.id, id: 'product-1', name: 'Vrut', sku: 'base', slug: 'vrut', variants: [] };
const selection = { productId: id('product'), variantId: id('variant') };
const answer = { code: 'BASE', ...selection, state: 'HISTORICAL' } as const;
const other = { ...base, id: 'product-2', sku: 'other', slug: 'other' };
const corrections = { slugs: {} };

it('quarantines only groups with ambiguous codes and includes both lengths in the report', () => {
  const variants = [
    { id: 'first', name: 'Type (l=60mm)', sku: 'D' },
    { id: 'second', name: 'Type (l=100mm)', sku: 'd' },
  ];
  const result = planListings([base, { ...other, variants }], [answer], corrections);
  expect(result.groups.map((row) => row.groupId)).toEqual([base.id]);
  expect(result.unresolved).toMatchObject([
    { length: '60mm', memberId: 'first', reason: 'AMBIGUOUS', slug: 'other' },
    { length: '100mm', memberId: 'second', reason: 'AMBIGUOUS', slug: 'other' },
  ]);
  expect(result.summary).toEqual({ ambiguous: 2, matched: 1, missing: 0 });
});

it('does not merge historical aliases, steal memberships, guess ambiguous owners or repair a path', () => {
  expect(
    planListings([base, other], [answer, { ...answer, code: 'OTHER', state: 'CURRENT' }], corrections).summary
      .ambiguous,
  ).toBe(2);
  expect(planListings([base], [{ ...answer, groupId: other.id }], corrections).groups).toEqual([]);
  expect(planListings([base], [{ code: answer.code, state: 'AMBIGUOUS' }], corrections).groups).toEqual([]);
  const invalid = { ...base, slug: '/product/38033' };
  expect(planListings([invalid], [answer], corrections).unresolved).toMatchObject([
    { name: base.name, slug: invalid.slug },
  ]);
  expect(planListings([invalid], [answer], { slugs: { [base.id]: base.slug } }).groups).toMatchObject([
    { slug: base.slug },
  ]);
});

const group = {
  categoryIds: [categoryId],
  groupId: base.id,
  localized: [{ locale: 'cs', name: base.name, slug: base.slug }],
  members: [{ ...selection, imageAssignmentIds: [], memberId: base.id }],
  retired: false,
  revision: 1,
};
const scenario = (apply: boolean, existing: boolean) =>
  Effect.gen(function* mockImport() {
    const call = rs.fn<SeedClient['call']>();
    call.mockReturnValueOnce(
      Effect.succeed({ operation: 'RESOLVE', resolutions: [answer, { code: 'OTHER', state: 'MISSING' }] }),
    );
    call.mockReturnValueOnce(
      Effect.succeed({
        groups: existing
          ? [{ ...group, localized: [...group.localized, { locale: 'en', name: 'Screw', slug: 'screw' }] }]
          : [],
        operation: 'STATE',
      }),
    );
    call.mockReturnValueOnce(
      Effect.succeed({
        categories: [
          {
            categoryRef: ref('commerce.catalog', 'commerce.catalog.product-category', categoryId),
            hidden: false,
            lifecycle: 'ACTIVE',
            name: category.name,
            position: 1,
            recordId: category.id,
            revision: 1,
          },
        ],
        hierarchyRevision: 1,
        operation: 'LIST',
      }),
    );
    if (apply && !existing) {
      call.mockReturnValueOnce(Effect.succeed({ changed: true, groupId: base.id, retired: false, revision: 1 }));
    }
    const api = owners({ call }, { call }, apply, shop);
    const result = yield* importListings(api, [base, other], [category], corrections);
    return { ...result, writes: call.mock.calls.filter((args) => args[5] === true) };
  });

it.layer(FetchHttpClient.layer)((suite) => {
  suite.effect(
    'uses the base SKU for groups with no children, plans read-only, writes the complete subset once and preserves additional locales',
    () =>
      Effect.gen(function* check() {
        const dry = yield* scenario(false, false);
        expect(dry.report).toMatchObject({
          blockedGroups: 1,
          cutoverReady: false,
          matched: 1,
          missing: 1,
          toCreate: 1,
        });
        expect(dry.writes).toEqual([]);
        expect(Schema.is(AkrosManifestSchema)(dry.manifest)).toBe(true);
        expect(dry.manifest).toMatchObject({
          categories: [
            { categoryId, labels: [{ language: 'cs', locale: 'cs', name: category.name, slug: category.slug }] },
          ],
          dryRun: true,
          groups: [{ groupId: base.id, members: [{ ...selection, memberId: base.id }] }],
          version: 1,
        });
        const applied = yield* scenario(true, false);
        expect(applied.writes.map((args) => args[1])).toEqual(['/catalog/actions/manage-listing-group']);
        expect(applied.manifest).toEqual({ ...dry.manifest, dryRun: false });
        const rerun = yield* scenario(true, true);
        expect(rerun.writes).toEqual([]);
        expect(rerun.report.unchanged).toBe(1);
      }),
  );
});
