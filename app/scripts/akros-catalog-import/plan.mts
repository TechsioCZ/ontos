import { Schema } from 'effect';
import type { ListingGroupStateResponse } from '../../verticals/catalog/shared/apis/listing-group-state.ts';
import { ListingSlugSchema } from '../../verticals/catalog/shared/domain/listing-group-contract.ts';
import { normalizeSku } from '../../verticals/catalog/shared/domain/commercial-code.ts';
import type { AkrosManifest } from './manifest.mts';

export const CorrectionsSchema = Schema.Struct({ slugs: Schema.Record(Schema.String, ListingSlugSchema) });
export interface SeedGroup {
  readonly categoryId?: string;
  readonly id: string;
  readonly images?: readonly string[];
  readonly imageSrc?: string;
  readonly name: string;
  readonly sku: string;
  readonly slug?: string;
  readonly variants?: readonly {
    readonly id: string;
    readonly imageSrc?: string;
    readonly name: string;
    readonly sku: string;
  }[];
}
export type Resolution = Extract<ListingGroupStateResponse, { operation: 'RESOLVE' }>['resolutions'][number];
export const selections = (row: SeedGroup) =>
  row.variants !== undefined && row.variants.length > 0 ? row.variants : [row];
const counts = (values: readonly string[]) => {
  const result = new Map<string, number>();
  for (const key of values) {
    result.set(key, (result.get(key) ?? 0) + 1);
  }
  return result;
};
const gallery = (row: SeedGroup, variantImage: string | undefined) => [
  ...new Set(
    [...(row.images ?? []), row.imageSrc, variantImage].filter(
      (image): image is string => Boolean(image) && image !== '/akros/products/image-unavailable.svg',
    ),
  ),
];

/** A repeated source code or two historical codes for the same Variant is not permission to merge two items. */
export const planListings = (
  products: readonly SeedGroup[],
  answers: readonly Resolution[],
  corrections: typeof CorrectionsSchema.Type,
) => {
  const unresolved: AkrosManifest['unresolved'][number][] = [];
  const byCode = new Map(answers.map((answer) => [normalizeSku(answer.code), answer]));
  const slugFor = (row: SeedGroup) => corrections.slugs[row.id] ?? row.slug ?? '';
  const slugs = counts(products.map(slugFor));
  const requested = products.flatMap((row) => selections(row).map((item) => normalizeSku(item.sku)));
  const usage = counts(requested);
  const claims = counts(
    requested.flatMap((code) => {
      const answer = byCode.get(code);
      return answer && 'variantId' in answer ? [answer.variantId] : [];
    }),
  );
  const summary = { ambiguous: 0, matched: 0, missing: 0 };
  const groups = products.flatMap((row) => {
    const slug = slugFor(row);
    const groupId = row.id;
    const before = unresolved.length;
    if (!Schema.is(ListingSlugSchema)(slug) || slugs.get(slug) !== 1) {
      unresolved.push({ groupId, name: row.name, reason: 'INVALID_OR_DUPLICATE_SLUG', slug });
    }
    const members = selections(row).flatMap((item) => {
      const code = normalizeSku(item.sku);
      const answer = byCode.get(code);
      if (
        answer &&
        'variantId' in answer &&
        usage.get(code) === 1 &&
        claims.get(answer.variantId) === 1 &&
        (answer.groupId === undefined || answer.groupId === groupId)
      ) {
        summary.matched += 1;
        return [
          {
            images: gallery(row, item.imageSrc),
            memberId: item.id,
            productId: answer.productId,
            variantId: answer.variantId,
          },
        ];
      }
      const missing = usage.get(code) === 1 && (!answer || answer.state === 'MISSING');
      if (missing) {
        summary.missing += 1;
      } else {
        summary.ambiguous += 1;
      }
      const length = /\bl\s*=\s*(?<length>\d+(?:[.,]\d+)?\s*mm)/iu.exec(item.name)?.groups?.['length'];
      const issue = {
        groupId,
        memberId: item.id,
        name: item.name,
        reason: missing ? 'MISSING' : 'AMBIGUOUS',
        sku: item.sku,
        slug,
      };
      unresolved.push(length === undefined ? issue : { ...issue, length });
      return [];
    });
    if (row.categoryId === undefined) {
      unresolved.push({ groupId, name: row.name, reason: 'MISSING_CATEGORY', slug });
      return [];
    }
    return unresolved.length === before ? [{ category: row.categoryId, groupId, members, name: row.name, slug }] : [];
  });
  return { groups, summary, unresolved };
};
