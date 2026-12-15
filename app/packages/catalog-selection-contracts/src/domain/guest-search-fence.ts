import { DateTime, Option, Schema } from 'effect';

import { ProductRefSchema } from '../resources/product.ts';
import { CatalogSearchBasisSchema, sameCatalogSearchBasis } from './catalog-search-basis.ts';
import type { CatalogSearchBasis } from './catalog-search-basis.ts';
import {
  DiscoveryClassificationRevisionSchema,
  formatDiscoveryClassificationBasis,
} from './discovery-classifications-contract.ts';

/**
 * Catalog's owner-published SQL read function (an approved contract category, see DATABASE_TRUST_BOUNDARIES):
 * `catalog.guest_search_fence_v2(p_source_epoch bigint, p_product_ids uuid[]) RETURNS jsonb`, STABLE, executable by
 * `ontos_runtime`. It reads the session Tenant only. One call is the whole Guest classification fence at one
 * statement instant: the source basis, the inventory epoch, the next effective edge, the classification fence row
 * and, when Products are named, the unapplied impact suffix after `p_source_epoch` with the named Products it
 * touches. Catalog's own Guest fence read and Search's storefront fence statement call the same function and decide
 * with `guestSearchFenceVerdict`, so both give the same verdict, the same catch-up drop list and the same bounds.
 */
export const CATALOG_GUEST_SEARCH_FENCE_FUNCTION = '"catalog"."guest_search_fence_v2"';

/** The Products one Guest fence observation names: at most 30, the size of a verified page. */
export const GuestFenceProductIdsSchema = Schema.Array(ProductRefSchema.fields.resourceId).check(
  Schema.isMaxLength(30),
);

const maxImpactRows = 1000;
const creationEpochs = 3;
const PendingImpactsSchema = Schema.Struct({
  draftInsertCount: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ maximum: Math.floor(maxImpactRows / creationEpochs), minimum: 1 })),
  ),
  oldestImpactAt: Schema.Int,
  productIds: GuestFenceProductIdsSchema,
});

/** The jsonb object the function returns; the function returns null when the session names no Tenant. */
const GuestSearchFenceRowSchema = Schema.Struct({
  fence: Schema.OptionFromNullOr(DiscoveryClassificationRevisionSchema),
  impacts: Schema.OptionFromNullOr(PendingImpactsSchema),
  incarnation: Schema.String,
  inventoryEpoch: Schema.String,
  nextBoundary: Schema.OptionFromNullOr(Schema.String),
  sourceEpoch: Schema.String,
});
type GuestSearchFenceRow = typeof GuestSearchFenceRowSchema.Type;

/** Catalog's fence and its verdict on the presented basis. */
interface GuestSearchFenceVerdict {
  /**
   * Present only for a STALE basis whose unapplied impact suffix is complete and keyed: `productIds` are the
   * presented Products the suffix touches, `oldestImpactAt` the oldest change Search has not applied yet.
   */
  readonly catchUp?: {
    readonly oldestImpactAt: DateTime.Utc;
    readonly productIds: typeof GuestFenceProductIdsSchema.Type;
  };
  readonly classificationBasis: string;
  readonly searchBasis: 'CURRENT' | 'STALE';
}

const strict = { onExcessProperty: 'error' } as const;
/** The function's value as a row; none for null or any other shape (unavailable, never zero). */
export const decodeGuestSearchFenceRow = Schema.decodeUnknownOption(GuestSearchFenceRowSchema, strict);
const decodeBasis = Schema.decodeUnknownOption(CatalogSearchBasisSchema, strict);

/**
 * Catalog's verdict on `expectedBasis` from one `guest_search_fence_v2` row observed at `now`. None when the row is not
 * a valid snapshot (no fence row, an invalid basis): unavailable, never zero. A STALE basis keeps serving (catch-up)
 * only when the owner moved nothing but sources whose complete keyed suffix the row carries, within the same
 * incarnation, inventory epoch and effective edge, before that edge.
 */
export const guestSearchFenceVerdict = (
  row: GuestSearchFenceRow,
  expectedBasis: CatalogSearchBasis,
  now: DateTime.Utc,
): Option.Option<GuestSearchFenceVerdict> => {
  const { fence, impacts, incarnation, inventoryEpoch, nextBoundary, sourceEpoch } = row;
  if (Option.isNone(fence) || Option.isNone(decodeBasis(expectedBasis))) {
    return Option.none();
  }
  const unbounded = {
    incarnation,
    inventoryEpoch,
    locale: expectedBasis.locale,
    schemaVersion: '1',
    sourceEpoch,
    tenantId: expectedBasis.tenantId,
  };
  return decodeBasis(
    Option.match(nextBoundary, {
      onNone: () => unbounded,
      onSome: (boundary) => ({ ...unbounded, nextBoundary: boundary }),
    }),
  ).pipe(
    Option.map((owner): GuestSearchFenceVerdict => {
      const classificationBasis = formatDiscoveryClassificationBasis(fence.value);
      if (
        sameCatalogSearchBasis(owner, expectedBasis) &&
        Option.getOrUndefined(impacts)?.draftInsertCount === undefined
      ) {
        return { classificationBasis, searchBasis: 'CURRENT' };
      }
      const catchingUp =
        Option.isSome(impacts) &&
        owner.incarnation === expectedBasis.incarnation &&
        BigInt(owner.inventoryEpoch) >= BigInt(expectedBasis.inventoryEpoch) &&
        owner.nextBoundary === expectedBasis.nextBoundary &&
        (expectedBasis.nextBoundary === undefined ||
          DateTime.formatIso(now).replace('Z', '000Z') < expectedBasis.nextBoundary);
      // Catalog v2 proves the whole suffix, not just an empty intersection with this page.
      // Reject contradictory creation evidence outright; it is not permission for catch-up.
      if (Option.isSome(impacts) && impacts.value.draftInsertCount !== undefined) {
        const count = BigInt(impacts.value.draftInsertCount);
        const current =
          catchingUp &&
          BigInt(owner.sourceEpoch) - BigInt(expectedBasis.sourceEpoch) === BigInt(creationEpochs) * count &&
          BigInt(owner.inventoryEpoch) - BigInt(expectedBasis.inventoryEpoch) === count &&
          impacts.value.productIds.length === 0 &&
          impacts.value.oldestImpactAt >= 0 &&
          impacts.value.oldestImpactAt <= DateTime.toEpochMillis(now);
        return { classificationBasis, searchBasis: current ? 'CURRENT' : 'STALE' };
      }
      return catchingUp
        ? {
            catchUp: {
              oldestImpactAt: DateTime.makeUnsafe(impacts.value.oldestImpactAt),
              productIds: impacts.value.productIds,
            },
            classificationBasis,
            searchBasis: 'STALE',
          }
        : { classificationBasis, searchBasis: 'STALE' };
    }),
  );
};
