import { isDeepStrictEqual } from "node:util";
import { Schema } from "effect";

// The fields used from a full, anonymous readProducts answer. A listing card is not variant evidence.
const tiers = Schema.Array(
  Schema.Struct({
    minimumQuantity: Schema.Finite,
    priceExcludingVatMinor: Schema.Int,
    priceMinor: Schema.Int,
  }),
);
const CatalogVariantId = Schema.NonEmptyString.pipe(Schema.brand("CatalogVariantId"));
const CatalogProductId = Schema.NonEmptyString.pipe(Schema.brand("CatalogProductId"));
const CategoryId = Schema.String.pipe(Schema.brand("CategoryId"));
const unit = {
  availabilityUnknown: Schema.optionalKey(Schema.Boolean),
  belowPackage: Schema.optionalKey(
    Schema.Struct({
      firstOrderableQuantity: Schema.optionalKey(Schema.Finite),
      stockOnHand: Schema.Finite,
    }),
  ),
  catalogVariantId: Schema.optionalKey(CatalogVariantId),
  id: Schema.NonEmptyString,
  minimumQuantity: Schema.Finite,
  packageQuantity: Schema.optionalKey(Schema.Finite),
  priceMinor: Schema.Int,
  priceUnavailableReason: Schema.optionalKey(Schema.String),
  quantityStep: Schema.optionalKey(Schema.Finite),
  sku: Schema.String,
  stockCount: Schema.Finite,
  unit: Schema.NonEmptyString,
  vatRate: Schema.optionalKey(Schema.Finite),
};
const variant = Schema.Struct({ ...unit, label: Schema.String, priceTiers: tiers });
const product = Schema.Struct({
  ...unit,
  catalogProductId: Schema.optionalKey(CatalogProductId),
  categoryId: CategoryId,
  currency: Schema.NonEmptyString,
  detail: Schema.Struct({ priceTiers: tiers, variants: Schema.Array(variant) }),
  name: Schema.String,
  slug: Schema.NonEmptyString,
  variantSummary: Schema.Struct({ count: Schema.Int }),
});
type Product = typeof product.Encoded;
type Variant = typeof variant.Encoded;

// Neither the SKU nor the slug is an identity: changes to both must be visible in the report.
const productKey = (row: Product) => row.catalogProductId ?? row.id;
const variantKey = (row: Variant) => row.catalogVariantId ?? row.id;
const unique = (keys: readonly string[]) => new Set(keys).size === keys.length;

// readOwnerProducts returns these before prices and stock are joined. Retain the actual
// product of each variant: a native group's catalogProductId only identifies its first link.
const ownerMember = Schema.Struct({
  catalogVariantId: CatalogVariantId,
  id: Schema.NonEmptyString,
  sku: Schema.optionalKey(Schema.String),
});
const ownerGroup = Schema.Struct({
  detail: Schema.Struct({ variants: Schema.Array(ownerMember).check(Schema.isMinLength(1)) }),
  id: Schema.NonEmptyString,
});
type Group = Product | typeof ownerGroup.Encoded;
const members = (group: Group) =>
  "variantSummary" in group && !group.detail.variants.length ? [group] : group.detail.variants;
const uniqueLinks = (groups: readonly Group[]) =>
  unique(groups.flatMap((group) => members(group).flatMap((item) => item.catalogVariantId ?? [])));

export const OwnerGroups = Schema.Struct({ products: Schema.Array(ownerGroup) }).check(
  Schema.makeFilter(
    ({ products }) =>
      (unique(products.map((row) => row.id)) && uniqueLinks(products)) ||
      "Expected each Catalog product and variant exactly once",
  ),
);

export const FullCatalogAnswer = Schema.Struct({
  products: Schema.Array(product),
}).check(
  Schema.makeFilter(({ products }) =>
    unique(products.map(productKey)) &&
    uniqueLinks(products) &&
    unique(products.map((row) => row.id)) &&
    products.every(
      (row) =>
        row.detail.variants.length === row.variantSummary.count &&
        unique(row.detail.variants.map(variantKey)) &&
        unique(row.detail.variants.map((item) => item.id)),
    )
      ? true
      : "Expected full variant lists and unique product and variant identities",
  ),
);

type Answer = typeof FullCatalogAnswer.Encoded;
interface Identity {
  product: string;
  variant?: string;
}
const exampleLimit = 3;

// A native id without a Catalog link is local to its shop group. Never infer a link from equal SKUs.
const membershipKey = (
  group: Group,
  member: { readonly catalogVariantId?: string; readonly id: string },
) =>
  member.catalogVariantId === undefined
    ? `local:${group.id.length}:${group.id}:${member.id}`
    : `catalog:${member.catalogVariantId}`;

const membership = (groups: readonly Group[]) => {
  const index = new Map<string, Group>();
  for (const group of groups) {
    for (const item of members(group)) {
      index.set(membershipKey(group, item), group);
    }
  }
  return index;
};

// A partition is unchanged iff every member lands together and the destination has no extra members.
const changedGroups = (groups: readonly Group[], opposite: ReadonlyMap<string, Group>) => {
  let missingVariants = 0;
  let split = 0;
  const changed = groups.flatMap((group) => {
    const destinations = new Set<Group>();
    const variants = members(group).map((item) => {
      const target = opposite.get(membershipKey(group, item));
      if (target) {
        destinations.add(target);
      } else {
        missingVariants += 1;
      }
      return {
        catalogVariantId: item.catalogVariantId ?? null,
        id: item.id,
        oppositeProduct: target?.id ?? null,
        sku: item.sku ?? null,
      };
    });
    const [only] = destinations;
    if (destinations.size > 1) {
      split += 1;
    } else if (
      destinations.size === 1 &&
      members(only).length === variants.length &&
      variants.every((item) => item.oppositeProduct !== null)
    ) {
      return [];
    }
    return [{ product: group.id, variants }];
  });
  return { changed, missingVariants, split };
};

/** Compare whole sibling sets, including flat, one-variant Catalog products and unlinked native rows. */
export const compareOwnerGroups = (
  shop: Answer,
  owners: { readonly products: readonly Group[] },
) => {
  const before = changedGroups(shop.products, membership(owners.products));
  const after = changedGroups(owners.products, membership(shop.products));
  return {
    equal: shop.products.length > 0 && !before.changed.length && !after.changed.length,
    mergedOwnerGroups: after.split,
    missingVariantsFromOwners: before.missingVariants,
    missingVariantsFromShop: after.missingVariants,
    ownerGroups: owners.products.length,
    owners: after.changed,
    shop: before.changed,
    shopGroups: shop.products.length,
    splitShopGroups: before.split,
    unlinkedShopVariants: shop.products.reduce(
      (count, group) =>
        count + members(group).filter((item) => item.catalogVariantId === undefined).length,
      0,
    ),
  };
};

const priceTiers = (row: Product | Variant) =>
  "detail" in row ? row.detail.priceTiers : row.priceTiers;
// As in toProductSummary, match the displayed gross, not necessarily the first tier.
const net = (row: Product | Variant) =>
  priceTiers(row).find((tier) => tier.priceMinor === row.priceMinor)?.priceExcludingVatMinor ??
  null;
const stock = (row: Product | Variant) => ({
  belowPackage: row.belowPackage ?? null,
  count: row.stockCount,
  unknown: row.availabilityUnknown === true,
});
const terms = (row: Product | Variant) => ({
  minimum: row.minimumQuantity,
  package: row.packageQuantity ?? null,
  step: row.quantityStep ?? null,
  unit: row.unit,
});

/** Compare the same market, locale and selection on both sides. Counts are changed fields per product or variant. */
export const compareOwnerReads = (shop: Answer, owners: Answer) => {
  const differences: Record<string, { count: number; examples: Schema.Json[] }> = {};
  const compare = (key: Identity, kind: string, a: Schema.Json, b: Schema.Json) => {
    if (isDeepStrictEqual(a, b)) {
      return;
    }
    const group = differences[kind] ?? { count: 0, examples: [] };
    differences[kind] = group;
    group.count += 1;
    if (group.examples.length < exampleLimit) {
      group.examples.push({ ...key, owners: b, shop: a });
    }
  };
  const compareUnit = (key: Identity, a: Product | Variant, b: Product | Variant) => {
    compare(key, "id", a.id, b.id);
    compare(key, "catalogVariantId", a.catalogVariantId ?? null, b.catalogVariantId ?? null);
    compare(key, "sku", a.sku, b.sku);
    compare(key, "net", net(a), net(b));
    compare(key, "gross", a.priceMinor, b.priceMinor);
    compare(key, "vatRate", a.vatRate ?? null, b.vatRate ?? null);
    compare(
      key,
      "priceUnavailable",
      a.priceUnavailableReason ?? null,
      b.priceUnavailableReason ?? null,
    );
    compare(key, "tiers", priceTiers(a), priceTiers(b));
    compare(key, "terms", terms(a), terms(b));
    compare(key, "stock", stock(a), stock(b));
  };
  const before = new Map(shop.products.map((row) => [productKey(row), row]));
  const after = new Map(owners.products.map((row) => [productKey(row), row]));
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(id);
    const b = after.get(id);
    const key = { product: id };
    if (!a || !b) {
      compare(key, a ? "missingFromOwners" : "missingFromShop", a?.slug ?? null, b?.slug ?? null);
      continue;
    }
    compare(key, "catalogProductId", a.catalogProductId ?? null, b.catalogProductId ?? null);
    compare(key, "name", a.name, b.name);
    compare(key, "slug", a.slug, b.slug);
    compare(key, "category", a.categoryId, b.categoryId);
    compare(key, "currency", a.currency, b.currency);
    compareUnit(key, a, b);
    const oldVariants = new Map(a.detail.variants.map((row) => [variantKey(row), row]));
    const newVariants = new Map(b.detail.variants.map((row) => [variantKey(row), row]));
    for (const variantId of new Set([...oldVariants.keys(), ...newVariants.keys()])) {
      const left = oldVariants.get(variantId);
      const right = newVariants.get(variantId);
      const item = { ...key, variant: variantId };
      if (!left || !right) {
        compare(
          item,
          left ? "variantMissingFromOwners" : "variantMissingFromShop",
          left?.sku ?? null,
          right?.sku ?? null,
        );
        continue;
      }
      compare(item, "variantName", left.label, right.label);
      compareUnit(item, left, right);
    }
  }
  const groups = compareOwnerGroups(shop, owners);
  return {
    differences,
    equal: groups.equal && Object.keys(differences).length === 0,
    groups,
    ownerProducts: after.size,
    shopProducts: before.size,
  };
};
