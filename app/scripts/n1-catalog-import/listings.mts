import { Array as Arr, Effect, Schema } from 'effect';
import {
  ListingGroupStateRequestSchema,
  ListingGroupStateResponseSchema,
} from '../../verticals/catalog/shared/apis/listing-group-state.ts';
import {
  ManageListingGroupPayloadSchema,
  ManageListingGroupResultSchema,
} from '../../verticals/catalog/shared/actions/manage-listing-group.ts';
import { decideListingGroup, ListingGroupRejected } from '../../verticals/catalog/shared/domain/listing-group.ts';
import { ListingIdSchema, ListingSlugSchema } from '../../verticals/catalog/shared/domain/listing-group-contract.ts';
import type { AkrosManifest } from '../akros-catalog-import/manifest.mts';
import type { Imported } from './import.mts';
import { fail } from './owner.mts';
import type { Owners } from './owner.mts';
import { categoryIds, forms } from './source.mts';
import type { Category, snapshot, SourceProduct } from './source.mts';

type Input = Effect.Success<ReturnType<typeof snapshot>>;
const optionalParent = (parentId: string | undefined) => (parentId === undefined ? {} : { parentId });
const labelsOf = (row: Category | SourceProduct) => {
  const labels: AkrosManifest['groups'][number]['localized'][number][] = [];
  if (row.slug !== undefined) {
    labels.push({ language: 'cs', locale: 'cs', name: row.name.trim(), slug: row.slug });
  }
  for (const language of ['en', 'sk'] as const) {
    const text = row.localized?.[language];
    if (text?.slug !== undefined) {
      labels.push({ language, locale: language, name: text.name.trim(), slug: text.slug });
    }
  }
  return labels;
};
/** Both N1 language routes serve the Czech catalog. Do not label its words as English in Catalog. */
const addresses = (labels: ReturnType<typeof labelsOf>) =>
  labels.flatMap((label) => (label.locale === 'cs' ? [label, { ...label, language: 'en' as const }] : []));
/** Refuse an incomplete address book before the first write. A label is not evidence of a URL. */
export const verifyAddresses = (input: Input) =>
  Effect.gen(function* checkAddresses() {
    const taken = new Map<string, string>();
    for (const row of input.products) {
      if (
        row.slug === undefined ||
        !Schema.is(ListingIdSchema)(row.id) ||
        forms(row).some((item) => !Schema.is(ListingIdSchema)(item.id))
      ) {
        return yield* fail(`Missing slug or invalid public identity for ${row.id}.`);
      }
      for (const { slug } of labelsOf(row)) {
        if (!Schema.is(ListingSlugSchema)(slug) || (taken.has(slug) && taken.get(slug) !== row.id)) {
          return yield* fail(`Invalid or ambiguous product slug for ${row.id}.`);
        }
        taken.set(slug, row.id);
      }
    }
    return yield* Effect.void;
  });

export const importGroups = (
  api: Owners,
  input: Input,
  imported: ReadonlyMap<string, Imported>,
  categoryRefs: ReadonlyMap<string, string>,
) =>
  Effect.gen(function* listings() {
    const groups: AkrosManifest['groups'][number][] = [];
    const categories: AkrosManifest['categories'][number][] = [];
    const unresolved: AkrosManifest['unresolved'][number][] = [];
    for (const node of input.categories.values()) {
      const categoryId = categoryRefs.get(node.id);
      const parentId = node.parentId === null ? undefined : categoryRefs.get(node.parentId);
      if (categoryId !== undefined) {
        categories.push({
          categoryId,
          labels: addresses(labelsOf(node)),
          sourceId: node.id,
          ...optionalParent(parentId),
        });
      }
    }
    for (const batch of Arr.chunksOf(input.products, 24)) {
      const groupIds = batch.map((row) => row.id);
      const state = yield* api.read(
        'catalog',
        'listing-group-state',
        ListingGroupStateRequestSchema,
        { groupIds, operation: 'STATE' },
        ListingGroupStateResponseSchema,
      );
      if (
        state.operation !== 'STATE' ||
        state.groups.some((row) => !groupIds.includes(row.groupId)) ||
        new Set(state.groups.map((row) => row.groupId)).size !== state.groups.length
      ) {
        return yield* fail('Invalid Catalog listing state.');
      }
      for (const row of batch) {
        const groupId = row.id;
        const product = imported.get(groupId);
        if (!product) {
          unresolved.push({ groupId, name: row.name, reason: 'FOREIGN_CATALOG_PRODUCT', slug: row.slug ?? '' });
          continue;
        }
        const { productId } = product;
        const localized = labelsOf(row);
        const ids = categoryIds(row).map((key) => categoryRefs.get(key));
        const members = forms(row).map((item) => ({
          imageAssignmentIds:
            (item.imageSrc?.length ?? 0) > 0 ? [api.id(`assignment:${productId}:${item.imageSrc}`)] : [],
          memberId: item.id,
          productId,
          variantId: product.variants.get(item.key),
        }));
        const previous = state.groups.find((group) => group.groupId === groupId);
        if (previous?.members.some((member) => member.productId !== productId) === true) {
          return yield* fail(`Another Catalog product owns ${groupId}.`);
        }
        const payload = yield* Schema.decodeUnknownEffect(ManageListingGroupPayloadSchema)({
          categoryIds: ids,
          expectedRevision: previous?.revision ?? 0,
          groupId,
          localized: localized.map(({ locale, name, slug }) => ({ locale, name, slug })),
          members,
          operation: previous ? 'CHANGE' : 'CREATE',
          reason: api.reason,
        }).pipe(Effect.mapError(() => fail(`Invalid Catalog group ${groupId}.`)));
        const decision = decideListingGroup(previous, payload);
        if (Schema.is(ListingGroupRejected)(decision)) {
          return yield* fail(`${groupId}: ${decision.code}`);
        }
        if (decision.changed) {
          yield* api.write(
            'catalog',
            'manage-listing-group',
            ManageListingGroupPayloadSchema,
            payload,
            ManageListingGroupResultSchema,
          );
        }
        groups.push({
          categoryIds: decision.group.categoryIds,
          groupId,
          localized: addresses(localized),
          members: decision.group.members.map(({ memberId, productId: parent, variantId }) => ({
            memberId,
            productId: parent,
            variantId,
          })),
        });
      }
    }
    const manifest: AkrosManifest = {
      categories,
      dryRun: !api.apply,
      groups,
      legalEntityId: api.legalEntityId,
      tenantId: api.tenantId,
      unresolved,
      version: 1,
    };
    return manifest;
  });
