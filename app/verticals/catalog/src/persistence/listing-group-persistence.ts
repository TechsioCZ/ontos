import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { Array as Arr, Effect, Match, Schema } from 'effect';
import { ListingGroupSchema } from '../../shared/domain/listing-group-contract.ts';
import type { ListingGroup, ManageListingGroupPayload } from '../../shared/domain/listing-group-contract.ts';
import { ListingGroupRejected, decideListingGroup, listingConflict } from '../../shared/domain/listing-group.ts';
import type { ListingGroupStateRequest, ListingGroupStateResponse } from '../../shared/apis/listing-group-state.ts';
import { normalizeSku } from '../../shared/domain/commercial-code.ts';
import {
  catalogMediaAssignmentSets as sets,
  catalogMediaAssignments as media,
  commercialSkuAssignmentRevisions as revisions,
  commercialSkuReservations as reservations,
  listingGroupCategories as categories,
  listingGroupImages as images,
  listingGroupMembers as members,
  listingGroups as groups,
  listingGroupTexts as texts,
  productCategories,
  productVariants,
  products,
} from '../database/schema.ts';
import { CATALOG_MEDIA_OWNER_MODULE, CATALOG_MEDIA_OWNER_TYPE } from './catalog-media-content.ts';
import { CatalogPersistenceUnavailable } from './errors.ts';
import { assessSkuLookupSnapshot, SkuPersistenceUnavailable } from './sku-persistence.ts';

type Transaction = Parameters<ReadServiceFactory<void>>[0];
export const listingUnavailable = (cause: unknown) =>
  Object.assign(
    new CatalogPersistenceUnavailable({
      code: 'catalog_persistence_unavailable',
      reason: 'Listing groups are unavailable',
    }),
    { cause },
  );
const invalidReference = () => listingConflict('listing_group_reference_conflict');

/** Resolve through the very same attribution history as SKU lookup, never by display label or an ERP parent hint. */
const resolveCodes = Effect.fn('ListingGroup.resolve')(function* resolve(
  transaction: Transaction,
  tenantId: string,
  codes: readonly string[],
) {
  const normalized = codes.map(normalizeSku);
  const [held, history] = yield* Effect.all(
    [
      transaction
        .select({ groupId: members.groupId, reservation: reservations })
        .from(reservations)
        .leftJoin(
          members,
          and(eq(members.tenantId, reservations.tenantId), eq(members.variantId, reservations.variantId)),
        )
        .where(and(eq(reservations.tenantId, tenantId), inArray(reservations.normalizedCode, normalized)))
        .pipe(Effect.mapError(listingUnavailable)),
      transaction
        .select({
          normalizedCode: revisions.normalizedCode,
          packageDefinitionId: revisions.packageDefinitionId,
          revision: revisions.revision,
          state: revisions.state,
          tenantId: revisions.tenantId,
          variantId: revisions.variantId,
        })
        .from(revisions)
        .where(and(eq(revisions.tenantId, tenantId), inArray(revisions.normalizedCode, normalized)))
        .orderBy(desc(revisions.revision))
        .pipe(Effect.mapError(listingUnavailable)),
    ],
    { concurrency: 1 },
  );
  const owners = new Map(held.map((row) => [row.reservation.normalizedCode, row]));
  const histories = Map.groupBy(history, (row) => row.normalizedCode);
  const answers: Extract<ListingGroupStateResponse, { operation: 'RESOLVE' }>['resolutions'][number][] = [];
  for (const code of codes) {
    const key = normalizeSku(code);
    const owner = owners.get(key);
    const answer = assessSkuLookupSnapshot(tenantId, code, owner?.reservation, histories.get(key) ?? []);
    if (Schema.is(SkuPersistenceUnavailable)(answer)) {
      return yield* listingUnavailable(answer);
    }
    const ambiguous = { code, state: 'AMBIGUOUS' as const };
    answers.push(
      Match.value(answer).pipe(
        Match.tag('found', ({ state, target }) => {
          if (target.kind !== 'VARIANT' || owner === undefined) {
            return ambiguous;
          }
          const row = { code, productId: owner.reservation.productId, state, variantId: target.variantId };
          return owner.groupId === null ? row : { ...row, groupId: owner.groupId };
        }),
        Match.tag('not_found', () => ({ code, state: 'MISSING' as const })),
        Match.tag('ambiguous', 'invalid', () => ambiguous),
        Match.exhaustive,
      ),
    );
  }
  return { operation: 'RESOLVE' as const, resolutions: answers };
});

export const listingPersistenceForScope = (transaction: Transaction, { tenantId }: OperationalScope) => {
  const load = Effect.fn('ListingGroup.load')(function* load(ids: readonly string[], activeOnly: boolean) {
    const [heads, translations, links, selections, pictures] = yield* Effect.all(
      [
        transaction
          .select()
          .from(groups)
          .where(
            and(
              eq(groups.tenantId, tenantId),
              inArray(groups.groupId, [...ids]),
              activeOnly ? eq(groups.retired, false) : undefined,
            ),
          )
          .orderBy(asc(sql`${groups.groupId} collate "C"`))
          .pipe(Effect.mapError(listingUnavailable)),
        transaction
          .select()
          .from(texts)
          .where(and(eq(texts.tenantId, tenantId), inArray(texts.groupId, [...ids])))
          .pipe(Effect.mapError(listingUnavailable)),
        transaction
          .select()
          .from(categories)
          .where(and(eq(categories.tenantId, tenantId), inArray(categories.groupId, [...ids])))
          .orderBy(asc(categories.position))
          .pipe(Effect.mapError(listingUnavailable)),
        transaction
          .select({
            groupId: members.groupId,
            memberId: members.memberId,
            productId: members.productId,
            variantId: members.variantId,
          })
          .from(members)
          .innerJoin(
            productVariants,
            and(
              eq(productVariants.tenantId, members.tenantId),
              eq(productVariants.productId, members.productId),
              eq(productVariants.variantId, members.variantId),
            ),
          )
          .innerJoin(products, and(eq(products.tenantId, members.tenantId), eq(products.productId, members.productId)))
          .where(
            and(
              eq(members.tenantId, tenantId),
              inArray(members.groupId, [...ids]),
              activeOnly
                ? and(eq(products.lifecycleState, 'ACTIVE'), eq(productVariants.lifecycleState, 'ACTIVE'))
                : undefined,
            ),
          )
          .orderBy(asc(members.position))
          .pipe(Effect.mapError(listingUnavailable)),
        transaction
          .select()
          .from(images)
          .where(and(eq(images.tenantId, tenantId), inArray(images.groupId, [...ids])))
          .orderBy(asc(images.position))
          .pipe(Effect.mapError(listingUnavailable)),
      ],
      { concurrency: 1 },
    );
    const imageIds = Map.groupBy(pictures, (row) => `${row.groupId}:${row.memberId}`);
    const byCategory = Map.groupBy(links, (row) => row.groupId);
    const byLocale = Map.groupBy(translations, (row) => row.groupId);
    const bySelection = Map.groupBy(selections, (row) => row.groupId);
    const assignments = (key: string) => (imageIds.get(key) ?? []).map((row) => row.assignmentId);
    const rows = heads.map(({ groupId, retired, revision }) => ({
      categoryIds: (byCategory.get(groupId) ?? []).map((row) => row.categoryId),
      groupId,
      localized: (byLocale.get(groupId) ?? [])
        .map(({ locale, name, slug }) => ({ locale, name, slug }))
        .toSorted((a, b) => a.locale.localeCompare(b.locale)),
      members: (bySelection.get(groupId) ?? []).map(({ memberId, productId, variantId }) => ({
        imageAssignmentIds: assignments(`${groupId}:${memberId}`),
        memberId,
        productId,
        variantId,
      })),
      retired,
      revision,
    }));
    // Reject torn projections under READ COMMITTED instead of pairing old membership with a newer revision.
    const after = yield* transaction
      .select()
      .from(groups)
      .where(
        and(
          eq(groups.tenantId, tenantId),
          inArray(groups.groupId, [...ids]),
          activeOnly ? eq(groups.retired, false) : undefined,
        ),
      )
      .pipe(Effect.mapError(listingUnavailable));
    if (
      after.length !== rows.length ||
      rows.some((row) => !after.some((head) => head.groupId === row.groupId && head.revision === row.revision))
    ) {
      return yield* listingUnavailable('Concurrent listing update');
    }
    return yield* Schema.decodeUnknownEffect(Schema.Array(ListingGroupSchema))(rows).pipe(
      Effect.mapError(listingUnavailable),
    );
  });
  const assets = Effect.fn('ListingGroup.assets')(function* assets(rows: readonly ListingGroup[]) {
    const assignmentIds = rows.flatMap((row) => row.members.flatMap((member) => member.imageAssignmentIds));
    const batches = yield* Effect.forEach(
      Arr.chunksOf([...new Set(assignmentIds)], 400),
      (batch) =>
        transaction
          .select({ assetId: media.ownerResourceId, assignmentId: media.assignmentId, productId: sets.productId })
          .from(media)
          .innerJoin(sets, and(eq(sets.tenantId, media.tenantId), eq(sets.assignmentSetId, media.assignmentSetId)))
          .where(
            and(
              eq(media.tenantId, tenantId),
              inArray(media.assignmentId, batch),
              eq(media.state, 'ACTIVE'),
              eq(media.resourceKind, 'MEDIA'),
              eq(media.ownerModuleId, CATALOG_MEDIA_OWNER_MODULE),
              eq(media.ownerResourceType, CATALOG_MEDIA_OWNER_TYPE),
              isNull(sets.variantId),
            ),
          )
          .pipe(Effect.mapError(listingUnavailable)),
      { concurrency: 1 },
    );
    return new Map(batches.flat().map((row) => [`${row.productId}:${row.assignmentId}`, row.assetId]));
  });
  const validate = Effect.fn('ListingGroup.validate')(function* validate(group: ListingGroup) {
    const selected = group.members.map((row) => row.variantId);
    const variants = yield* transaction
      .select({ productId: productVariants.productId, variantId: productVariants.variantId })
      .from(productVariants)
      .where(and(eq(productVariants.tenantId, tenantId), inArray(productVariants.variantId, selected)))
      .pipe(Effect.mapError(listingUnavailable));
    const parents = new Map(variants.map((row) => [row.variantId, row.productId]));
    const imagesByProduct = yield* assets([group]);
    if (
      group.members.some(
        (row) =>
          parents.get(row.variantId) !== row.productId ||
          row.imageAssignmentIds.some((id) => !imagesByProduct.has(`${row.productId}:${id}`)),
      )
    ) {
      return yield* invalidReference();
    }
    const matches = yield* transaction
      .select({ id: productCategories.categoryId })
      .from(productCategories)
      .where(
        and(
          eq(productCategories.tenantId, tenantId),
          inArray(productCategories.categoryId, [...group.categoryIds]),
          eq(productCategories.lifecycleState, 'ACTIVE'),
        ),
      )
      .pipe(Effect.mapError(listingUnavailable));
    if (matches.length !== group.categoryIds.length) {
      return yield* invalidReference();
    }
    return yield* Effect.void;
  });
  const save = Effect.fn('ListingGroup.save')(function* save(
    input: ManageListingGroupPayload,
    actionInvocationId: string,
  ) {
    const { groupId } = input;
    const key = { groupId, tenantId };
    const own = and(eq(groups.tenantId, tenantId), eq(groups.groupId, groupId));
    yield* transaction
      .select({ revision: groups.revision })
      .from(groups)
      .where(own)
      .for('update')
      .pipe(Effect.mapError(listingUnavailable));
    const [current] = yield* load([groupId], false);
    const decision = decideListingGroup(current, input);
    if (Schema.is(ListingGroupRejected)(decision)) {
      return yield* decision;
    }
    const { changed, group } = decision;
    const { retired, revision } = group;
    const result = { changed, groupId, retired, revision };
    if (!changed) {
      return result;
    }
    yield* validate(group);
    const head = { actionInvocationId, retired, revision };
    if (current === undefined) {
      const created = yield* transaction
        .insert(groups)
        .values({ ...key, ...head })
        .onConflictDoNothing({ target: [groups.tenantId, groups.groupId] })
        .returning({ id: groups.groupId })
        .pipe(Effect.mapError(listingUnavailable));
      if (created.length === 0) {
        return yield* listingConflict('listing_group_conflict');
      }
    } else {
      yield* transaction.update(groups).set(head).where(own).pipe(Effect.mapError(listingUnavailable));
      yield* transaction
        .delete(images)
        .where(and(eq(images.tenantId, tenantId), eq(images.groupId, groupId)))
        .pipe(Effect.mapError(listingUnavailable));
      yield* transaction
        .delete(members)
        .where(and(eq(members.tenantId, tenantId), eq(members.groupId, groupId)))
        .pipe(Effect.mapError(listingUnavailable));
      yield* transaction
        .delete(categories)
        .where(and(eq(categories.tenantId, tenantId), eq(categories.groupId, groupId)))
        .pipe(Effect.mapError(listingUnavailable));
      yield* transaction
        .delete(texts)
        .where(and(eq(texts.tenantId, tenantId), eq(texts.groupId, groupId)))
        .pipe(Effect.mapError(listingUnavailable));
    }
    const recorded = yield* transaction
      .insert(texts)
      .values(group.localized.map((row) => ({ ...key, ...row })))
      .onConflictDoNothing({ target: [texts.tenantId, texts.locale, texts.slug] })
      .returning({ locale: texts.locale })
      .pipe(Effect.mapError(listingUnavailable));
    if (recorded.length !== group.localized.length) {
      return yield* listingConflict('listing_group_conflict');
    }
    if (group.categoryIds.length > 0) {
      yield* transaction
        .insert(categories)
        .values(group.categoryIds.map((categoryId, position) => ({ ...key, categoryId, position })))
        .pipe(Effect.mapError(listingUnavailable));
    }
    if (group.members.length > 0) {
      const claimed = yield* transaction
        .insert(members)
        .values(
          group.members.map(({ memberId, productId, variantId }, position) => ({
            ...key,
            memberId,
            position,
            productId,
            variantId,
          })),
        )
        .onConflictDoNothing({ target: [members.tenantId, members.variantId] })
        .returning({ id: members.memberId })
        .pipe(Effect.mapError(listingUnavailable));
      if (claimed.length !== group.members.length) {
        return yield* listingConflict('listing_group_conflict');
      }
    }
    const pictures = group.members.flatMap(({ imageAssignmentIds, memberId }) =>
      imageAssignmentIds.map((assignmentId, position) => ({ ...key, assignmentId, memberId, position })),
    );
    if (pictures.length > 0) {
      yield* transaction.insert(images).values(pictures).pipe(Effect.mapError(listingUnavailable));
    }
    return result;
  });
  const state = (
    input: ListingGroupStateRequest,
  ): Effect.Effect<ListingGroupStateResponse, CatalogPersistenceUnavailable> =>
    input.operation === 'STATE'
      ? load(input.groupIds, false).pipe(Effect.map((rows) => ({ groups: rows, operation: 'STATE' as const })))
      : resolveCodes(transaction, tenantId, input.codes);
  return { assets, load, save, state };
};
