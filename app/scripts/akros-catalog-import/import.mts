import { Effect, Schema } from 'effect';
import {
  ListingGroupStateRequestSchema,
  ListingGroupStateResponseSchema,
} from '../../verticals/catalog/shared/apis/listing-group-state.ts';
import {
  ManageListingGroupPayloadSchema,
  ManageListingGroupResultSchema,
} from '../../verticals/catalog/shared/actions/manage-listing-group.ts';
import type { ListingGroup } from '../../verticals/catalog/shared/domain/listing-group-contract.ts';
import { decideListingGroup, ListingGroupRejected } from '../../verticals/catalog/shared/domain/listing-group.ts';
import { normalizeSku } from '../../verticals/catalog/shared/domain/commercial-code.ts';
import { categoriesFor } from '../n1-catalog-import/catalog.mts';
import { fail } from '../n1-catalog-import/owner.mts';
import type { Owners } from '../n1-catalog-import/owner.mts';
import type { Category } from '../n1-catalog-import/source.mts';
import { assignmentId, attachPictures, groupPictures } from './media.mts';
import { planListings, selections } from './plan.mts';
import type { CorrectionsSchema, Resolution, SeedGroup } from './plan.mts';
import type { AkrosManifest } from './manifest.mts';

type SourceCategory = Category & { readonly slug: string };
const read = (api: Owners, input: typeof ListingGroupStateRequestSchema.Encoded) =>
  api.read('catalog', 'listing-group-state', ListingGroupStateRequestSchema, input, ListingGroupStateResponseSchema);
type Groups = ReturnType<typeof planListings>['groups'];
const resolve = Effect.fn('Akros.resolve')(function* resolve(api: Owners, products: readonly SeedGroup[]) {
  const codes = [...new Set(products.flatMap((row) => selections(row).map((item) => normalizeSku(item.sku))))];
  const answers: Resolution[] = [];
  for (let offset = 0; offset < codes.length; offset += 100) {
    const batch = codes.slice(offset, offset + 100);
    const result = yield* read(api, { codes: batch, operation: 'RESOLVE' });
    if (
      result.operation !== 'RESOLVE' ||
      result.resolutions.length !== batch.length ||
      result.resolutions.some((row, index) => row.code !== batch[index])
    ) {
      return yield* fail('Incomplete Catalog SKU lookup');
    }
    answers.push(...result.resolutions);
  }
  return answers;
});
const state = Effect.fn('Akros.state')(function* state(api: Owners, groups: Groups) {
  const current = new Map<string, ListingGroup>();
  for (let offset = 0; offset < groups.length; offset += 24) {
    const groupIds = groups.slice(offset, offset + 24).map((row) => row.groupId);
    const result = yield* read(api, { groupIds, operation: 'STATE' });
    if (result.operation !== 'STATE') {
      return yield* fail('Invalid listing state');
    }
    for (const row of result.groups) {
      if (!groupIds.includes(row.groupId) || current.has(row.groupId)) {
        return yield* fail('Invalid listing identity');
      }
      current.set(row.groupId, row);
    }
  }
  return current;
});
const syncCategories = Effect.fn('Akros.syncCategories')(function* syncCategories(
  api: Owners,
  groups: Groups,
  categories: readonly SourceCategory[],
) {
  const source = new Map(categories.map((row) => [row.id, row]));
  const used = new Map<string, SourceCategory>();
  for (const group of groups) {
    let next: string | null = group.category;
    while (next !== null && !used.has(next)) {
      const node = source.get(next);
      if (!node) {
        return yield* fail(`Missing category ${next}`);
      }
      used.set(next, node);
      next = node.parentId;
    }
  }
  const refs = used.size ? yield* categoriesFor(api, used) : new Map<string, { resourceId: string }>();
  const targets: AkrosManifest['categories'][number][] = [];
  for (const node of used.values()) {
    const categoryId = refs.get(node.id)?.resourceId;
    const parentId = node.parentId === null ? undefined : refs.get(node.parentId)?.resourceId;
    if (categoryId === undefined || (node.parentId !== null && parentId === undefined)) {
      return yield* fail(`Missing category identity ${node.id}`);
    }
    const category = {
      categoryId,
      labels: [{ language: 'cs' as const, locale: 'cs', name: node.name.trim(), slug: node.slug }],
      sourceId: node.id,
    };
    targets.push(parentId === undefined ? category : { ...category, parentId });
  }
  return { refs, targets };
});
export const importListings = Effect.fn('Akros.importListings')(function* importListings(
  api: Owners,
  products: readonly SeedGroup[],
  categories: readonly SourceCategory[],
  corrections: typeof CorrectionsSchema.Type,
) {
  const answers = yield* resolve(api, products);
  const { groups, summary, unresolved } = planListings(products, answers, corrections);
  const current = yield* state(api, groups);
  const { refs, targets } = yield* syncCategories(api, groups, categories);
  const exported: AkrosManifest['groups'][number][] = [];
  const changes = { toChange: 0, toCreate: 0, unchanged: 0 };
  for (const group of groups) {
    const { groupId, name, slug } = group;
    const categoryId = refs.get(group.category)?.resourceId;
    if (categoryId === undefined) {
      return yield* fail(`Missing category for ${groupId}`);
    }
    const previous = current.get(groupId);
    const localized = [{ locale: 'cs', name: name.trim(), slug }];
    const members = group.members.map(({ images, memberId, productId, variantId }) => ({
      imageAssignmentIds: images.map((image) => assignmentId(api, productId, image)),
      memberId,
      productId,
      variantId,
    }));
    const payload = yield* Schema.decodeUnknownEffect(ManageListingGroupPayloadSchema)({
      categoryIds: [categoryId],
      expectedRevision: previous?.revision ?? 0,
      groupId,
      localized: [...localized, ...(previous?.localized.filter((row) => row.locale !== 'cs') ?? [])],
      members,
      operation: previous ? 'CHANGE' : 'CREATE',
      reason: api.reason,
    });
    const decision = decideListingGroup(previous, payload);
    if (Schema.is(ListingGroupRejected)(decision)) {
      unresolved.push({ groupId, name, reason: decision.code, slug });
      continue;
    }
    if (decision.changed) {
      if (previous) {
        changes.toChange += 1;
      } else {
        changes.toCreate += 1;
      }
      const pictures = yield* groupPictures(groupId);
      for (const member of group.members) {
        yield* attachPictures(api, groupId, member.productId, member.images, pictures);
      }
      yield* api.write(
        'catalog',
        'manage-listing-group',
        ManageListingGroupPayloadSchema,
        payload,
        ManageListingGroupResultSchema,
      );
    } else {
      changes.unchanged += 1;
    }
    exported.push({
      categoryIds: [categoryId],
      groupId,
      localized: localized.map((row) => ({ ...row, language: 'cs' as const })),
      members: members.map(({ memberId, productId, variantId }) => ({ memberId, productId, variantId })),
    });
  }
  const manifest: AkrosManifest = {
    categories: targets,
    dryRun: !api.apply,
    groups: exported,
    legalEntityId: api.legalEntityId,
    tenantId: api.tenantId,
    unresolved,
    version: 1,
  };
  return {
    manifest,
    report: {
      ...summary,
      ...changes,
      blockedGroups: products.length - exported.length,
      cutoverReady: unresolved.length === 0,
      dryRun: !api.apply,
      groups: products.length,
    },
  };
});
